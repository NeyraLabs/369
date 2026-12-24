// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";

/// @title EpochAnchor
/// @notice On Base: the record of every DRIVE 369 Network epoch, in order, so anyone can check an operation of 369
///         against Base alone (docs/ledger/EPOCH-ANCHORS.md). Append-only for the publisher: no gap, no overlap, no
///         epoch before it has ended. Governance (the owner's multisig) can pause publishing and replace a wrong record
///         after a 24-hour timelock; the original stays in the event history.
/// @dev Holds no funds. The publisher (the epoch service) appends; governance rotates the publisher, pauses, and
///      corrects records. The publisher can never correct.
contract EpochAnchor {
    /// @notice The leaf scheme this contract's roots use (the leaf encoding in the design doc).
    uint8 public constant TREE_VERSION = 1;
    /// @notice An epoch is this many seconds of 369 block time: epoch e holds the blocks with timestamps in
    ///         [e * EPOCH_SECONDS, (e + 1) * EPOCH_SECONDS).
    uint64 public constant EPOCH_SECONDS = 600;
    /// @notice How far ahead of Base's clock the end of a published epoch may be (369 and Base clocks differ a little).
    uint64 public constant CLOCK_SKEW = 120;
    /// @notice A correction may be applied this long after it is proposed.
    uint256 public constant CORRECTION_DELAY = 24 hours;
    /// @notice Most epochs one `publishMany` may append (6 hours of 10-minute epochs).
    uint256 public constant MAX_BATCH = 36;
    /// @notice Most epochs one correction run may replace (about 21 hours of 10-minute epochs): a wrong block range that
    ///         shifted every later epoch is repaired in one run, so it must cover them all. In the worst case (every
    ///         field of every record goes from zero to non-zero) a run of 128 needs a gas limit of about 14.4M, under the
    ///         16.7M per-transaction cap (EIP-7825); a longer shift moves to a new contract (docs/ledger/EPOCH-ANCHORS.md).
    uint256 public constant MAX_CORRECTION_RUN = 128;
    /// @notice A correction not applied within this long after it became applicable lapses and must be proposed again.
    uint256 public constant CORRECTION_WINDOW = 7 days;

    /// @notice The DRIVE 369 Network chain id the records are of.
    uint64 public immutable chainId369;
    /// @notice Governance: pauses, rotates the publisher and corrects records (the owner's multisig).
    address public immutable governance;

    address public publisher;
    /// @notice A publisher governance has proposed; it takes over when it accepts.
    address public pendingPublisher;
    /// @notice While true, nothing is published (governance stops a publisher it no longer trusts).
    bool public paused;

    struct Record {
        bytes32 root;
        uint32 leafCount;
        uint64 firstBlock;
        uint64 lastBlock;
        bytes32 lastBlockHash;
        bytes32 fileHash;
    }

    /// @notice The epoch the next publish must carry.
    uint64 public nextEpoch;
    /// @notice The 369 block the next epoch must start at.
    uint64 public nextFirstBlock;
    /// @notice The first epoch this contract holds.
    uint64 public immutable firstEpoch;
    mapping(uint64 => Record) private records;
    /// @dev When each epoch was first anchored and last corrected, in one slot: anchoredAt is set at publish, so a
    ///      correction writes a non-zero slot (about 5k gas) instead of filling a fresh one (about 22k).
    struct Times {
        uint64 anchoredAt;
        uint64 correctedAt;
    }
    mapping(uint64 => Times) private times;

    struct Correction {
        Record record;
        bytes32 reasonHash;
        uint64 applicableAt;
    }
    /// @notice A correction waiting for its timelock, by epoch (applicableAt 0: none).
    mapping(uint64 => Correction) private pending;

    event Anchored(
        uint64 indexed epoch, uint8 treeVersion, bytes32 root, uint32 leafCount, uint64 firstBlock, uint64 lastBlock,
        bytes32 lastBlockHash, bytes32 fileHash
    );
    /// @notice The whole proposed record, so a monitor reading logs alone sees every field that would change.
    event CorrectionProposed(
        uint64 indexed epoch, bytes32 currentRoot, bytes32 root, uint32 leafCount, uint64 firstBlock, uint64 lastBlock,
        bytes32 lastBlockHash, bytes32 fileHash, bytes32 reasonHash, uint64 applicableAt
    );
    event CorrectionCancelled(uint64 indexed epoch);
    /// @notice The epoch's record in force from now on (verifiers take the newest of Anchored and CorrectionApplied).
    event CorrectionApplied(
        uint64 indexed epoch, bytes32 supersededRoot, bytes32 root, uint32 leafCount, uint64 firstBlock, uint64 lastBlock,
        bytes32 lastBlockHash, bytes32 fileHash, bytes32 reasonHash
    );
    event Paused(bool paused);
    event PublisherProposed(address indexed next);
    event PublisherChanged(address indexed previous, address indexed next);

    error NotPublisher();
    error NotGovernance();
    error NotPending();
    error IsPaused();
    error WrongEpoch(uint64 expected, uint64 got);
    error WrongFirstBlock(uint64 expected, uint64 got);
    error EpochNotOver(uint64 epoch);
    error BadRange(uint64 firstBlock, uint64 lastBlock);
    error EmptyWithLeaves();
    error RootLeafMismatch();
    error BadBatch(uint256 count);
    error NotAnchored(uint64 epoch);
    error NoCorrection(uint64 epoch);
    error TooEarly(uint64 applicableAt);
    error Lapsed(uint64 applicableAt);
    error BreaksContinuity();
    error BadStart();
    error ZeroAddress();

    /// @param chainId369_   The DRIVE 369 Network chain id.
    /// @param governance_   The key that pauses, rotates the publisher and corrects records.
    /// @param publisher_    The epoch service's key.
    /// @param firstEpoch_   The first epoch this contract anchors (not one in the future: it could never be published
    ///                      until then; a successor takes its predecessor's nextEpoch).
    /// @param firstBlock    The 369 block that epoch starts at (at least 1: block 0, the genesis, is in no epoch).
    constructor(uint64 chainId369_, address governance_, address publisher_, uint64 firstEpoch_, uint64 firstBlock) {
        if (governance_ == address(0) || publisher_ == address(0)) revert ZeroAddress();
        if (firstBlock == 0 || uint256(firstEpoch_) * EPOCH_SECONDS > block.timestamp + CLOCK_SKEW) revert BadStart();
        chainId369 = chainId369_;
        governance = governance_;
        publisher = publisher_;
        firstEpoch = firstEpoch_;
        nextEpoch = firstEpoch_;
        nextFirstBlock = firstBlock;
        emit PublisherChanged(address(0), publisher_);
    }

    // ───────────────────────── appending ─────────────────────────

    /// @notice Appends the next epoch, once it is over. An epoch with no 369 block (the chain stood still) has
    ///         `lastBlock == firstBlock - 1`, no leaves and a zero root.
    function publish(
        uint64 epoch, bytes32 root, uint32 leafCount, uint64 firstBlock, uint64 lastBlock, bytes32 lastBlockHash, bytes32 fileHash
    ) external {
        _gate();
        _append(epoch, Record(root, leafCount, firstBlock, lastBlock, lastBlockHash, fileHash));
    }

    /// @notice Appends the records of consecutive epochs from `first` on (a service catching up), at most MAX_BATCH, all
    ///         or nothing.
    function publishMany(uint64 first, Record[] calldata rs) external {
        _gate();
        uint256 n = rs.length;
        if (n == 0 || n > MAX_BATCH) revert BadBatch(n);
        for (uint256 i = 0; i < n; i++) _append(first + uint64(i), rs[i]);
    }

    function _gate() private view {
        if (msg.sender != publisher) revert NotPublisher();
        if (paused) revert IsPaused();
    }

    function _append(uint64 epoch, Record memory r) private {
        if (epoch != nextEpoch) revert WrongEpoch(nextEpoch, epoch);
        // only an epoch that is over (by Base's clock, with a little skew): no epoch can be anchored ahead of time
        if ((uint256(epoch) + 1) * EPOCH_SECONDS > block.timestamp + CLOCK_SKEW) revert EpochNotOver(epoch);
        if (r.firstBlock != nextFirstBlock) revert WrongFirstBlock(nextFirstBlock, r.firstBlock);
        _checkShape(r);
        records[epoch] = r;
        times[epoch].anchoredAt = uint64(block.timestamp);
        nextEpoch = epoch + 1;
        nextFirstBlock = r.lastBlock + 1;
        emit Anchored(epoch, TREE_VERSION, r.root, r.leafCount, r.firstBlock, r.lastBlock, r.lastBlockHash, r.fileHash);
    }

    /// @dev A record covers firstBlock..lastBlock; none at all is lastBlock == firstBlock - 1, with no leaves and a zero root.
    ///      A zero root goes with no leaves and only with no leaves, so the on-chain and off-chain checks agree.
    function _checkShape(Record memory r) private pure {
        if (r.firstBlock == 0 || r.lastBlock == type(uint64).max || uint256(r.lastBlock) + 1 < r.firstBlock) revert BadRange(r.firstBlock, r.lastBlock);
        bool empty = uint256(r.lastBlock) + 1 == r.firstBlock;
        if (empty && (r.leafCount != 0 || r.root != bytes32(0))) revert EmptyWithLeaves();
        if ((r.leafCount == 0) != (r.root == bytes32(0))) revert RootLeafMismatch();
    }

    // ───────────────────────── reading and verifying ─────────────────────────

    /// @notice When the epoch was first anchored (0: not anchored).
    function anchoredAt(uint64 epoch) public view returns (uint64) {
        return times[epoch].anchoredAt;
    }

    /// @notice When the epoch's record in force was last replaced by a correction (0: never corrected).
    function correctedAt(uint64 epoch) external view returns (uint64) {
        return times[epoch].correctedAt;
    }

    /// @notice The epoch's record in force (the published one, or a correction applied since).
    function recordOf(uint64 epoch) public view returns (Record memory) {
        if (anchoredAt(epoch) == 0) revert NotAnchored(epoch);
        return records[epoch];
    }

    /// @notice The leaf of one operation, as the design doc defines it (OpenZeppelin StandardMerkleTree, double hash).
    function leafOf(uint8 kind, address writer, bytes32 commitment, uint64 blockNumber, bytes32 txHash, uint32 logIndex) public pure returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(TREE_VERSION, kind, writer, commitment, blockNumber, txHash, logIndex))));
    }

    /// @notice Whether this operation is in the epoch's tree in force: the leaf is built here from its fields, so an
    ///         inner node of the tree or the root can never pass for a leaf. An epoch with no leaves holds nothing.
    function verifyLeaf(
        uint64 epoch, uint8 kind, address writer, bytes32 commitment, uint64 blockNumber, bytes32 txHash, uint32 logIndex, bytes32[] calldata proof
    ) external view returns (bool) {
        Record memory r = recordOf(epoch);
        if (r.leafCount == 0) return false;
        if (blockNumber < r.firstBlock || blockNumber > r.lastBlock) return false;
        return MerkleProof.verifyCalldata(proof, r.root, leafOf(kind, writer, commitment, blockNumber, txHash, logIndex));
    }

    // ───────────────────────── governance ─────────────────────────

    /// @notice Proposes a whole corrected record for an anchored epoch; anyone may apply it CORRECTION_DELAY later, for
    ///         CORRECTION_WINDOW. Until then the record in force is unchanged. A newer proposal replaces a pending one and
    ///         restarts the delay. Pause publishing first whenever a block range changes (docs/ledger/EPOCH-ANCHORS.md).
    ///         The reason text whose hash is `reasonHash` is published next to the corrected epoch file.
    function proposeCorrection(uint64 epoch, Record calldata r, bytes32 reasonHash) external {
        if (msg.sender != governance) revert NotGovernance();
        if (anchoredAt(epoch) == 0) revert NotAnchored(epoch);
        _checkShape(r);
        uint64 at = uint64(block.timestamp + CORRECTION_DELAY);
        pending[epoch] = Correction(r, reasonHash, at);
        emit CorrectionProposed(epoch, records[epoch].root, r.root, r.leafCount, r.firstBlock, r.lastBlock, r.lastBlockHash, r.fileHash, reasonHash, at);
    }

    /// @notice Governance withdraws a correction that has not been applied.
    function cancelCorrection(uint64 epoch) external {
        if (msg.sender != governance) revert NotGovernance();
        if (pending[epoch].applicableAt == 0) revert NoCorrection(epoch);
        delete pending[epoch];
        emit CorrectionCancelled(epoch);
    }

    /// @notice Applies a correction whose timelock has passed (anyone may); see applyCorrections.
    function applyCorrection(uint64 epoch) external {
        uint64[] memory one = new uint64[](1);
        one[0] = epoch;
        _apply(one);
    }

    /// @notice Applies the corrections of consecutive epochs at once, at most MAX_CORRECTION_RUN (anyone may, once each
    ///         timelock has passed and before it lapses). The
    ///         chain of blocks must stay whole across the whole run and with its neighbours, so a wrong `lastBlock` that
    ///         shifted every later epoch is repaired in one go; for the newest epoch, the next epoch then starts after
    ///         its corrected last block.
    function applyCorrections(uint64[] calldata epochs) external {
        _apply(epochs);
    }

    function _apply(uint64[] memory epochs) private {
        uint256 n = epochs.length;
        if (n == 0 || n > MAX_CORRECTION_RUN) revert BadBatch(n);
        for (uint256 i = 0; i < n; i++) {
            uint64 epoch = epochs[i];
            if (i > 0 && epoch != epochs[i - 1] + 1) revert BadBatch(n);
            Correction memory c = pending[epoch];
            if (c.applicableAt == 0) revert NoCorrection(epoch);
            if (block.timestamp < c.applicableAt) revert TooEarly(c.applicableAt);
            if (block.timestamp > uint256(c.applicableAt) + CORRECTION_WINDOW) revert Lapsed(c.applicableAt);
            bytes32 superseded = records[epoch].root;
            records[epoch] = c.record;
            times[epoch].correctedAt = uint64(block.timestamp);
            delete pending[epoch];
            Record memory r = c.record;
            emit CorrectionApplied(epoch, superseded, r.root, r.leafCount, r.firstBlock, r.lastBlock, r.lastBlockHash, r.fileHash, c.reasonHash);
        }
        // the blocks stay one unbroken run: before the first corrected epoch, inside the run, and after the last
        uint64 lo = epochs[0];
        uint64 hi = epochs[n - 1];
        if (lo > firstEpoch && records[lo - 1].lastBlock + 1 != records[lo].firstBlock) revert BreaksContinuity();
        for (uint64 e = lo + 1; e <= hi; e++) if (records[e - 1].lastBlock + 1 != records[e].firstBlock) revert BreaksContinuity();
        if (hi + 1 == nextEpoch) nextFirstBlock = records[hi].lastBlock + 1;
        else if (records[hi].lastBlock + 1 != records[hi + 1].firstBlock) revert BreaksContinuity();
    }

    /// @notice The correction waiting for an epoch, if any. A lapsed one is still returned until replaced or cancelled:
    ///         it is applicable only while applicableAt <= now <= applicableAt + CORRECTION_WINDOW.
    function pendingCorrection(uint64 epoch) external view returns (Correction memory) {
        return pending[epoch];
    }

    /// @notice Governance stops or resumes publishing (a publisher key it no longer trusts, a bad service release).
    function setPaused(bool p) external {
        if (msg.sender != governance) revert NotGovernance();
        paused = p;
        emit Paused(p);
    }

    /// @notice Governance proposes the next publisher (zero cancels a proposal); it takes over when it accepts.
    function proposePublisher(address next) external {
        if (msg.sender != governance) revert NotGovernance();
        pendingPublisher = next;
        emit PublisherProposed(next);
    }

    /// @notice The proposed publisher takes over (proving it holds its key).
    function acceptPublisher() external {
        if (msg.sender != pendingPublisher || msg.sender == address(0)) revert NotPending();
        emit PublisherChanged(publisher, msg.sender);
        publisher = msg.sender;
        pendingPublisher = address(0);
    }
}
