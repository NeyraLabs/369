// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IERC5267} from "@openzeppelin/contracts/interfaces/IERC5267.sol";

/// @title Ghostdrive golden-registry anchor, version 3
/// @notice Orders and timestamps golden-registry v2 checkpoints on DRIVE 369 Network (chain 6290369). The recursive
///         proof itself (o1js / Kimchi over the Pasta curves) is verified off-chain by every light client against the
///         pinned verification key; this contract fixes WHICH checkpoints exist, in which order, and when.
/// @dev Replaces RegistryAnchor.sol (deployed 2026-12 at 0x2a19…7888, never anchored a checkpoint; that file stays as
///      the record of that deploy). What changed, by audit finding:
///      - CN2: built for the chain's EVM (hardhat.config.ts override `shanghai`), so `eip712Domain()` (ERC-5267) runs;
///        the deploy script refuses an artifact with a post-Shanghai opcode. OpenZeppelin 5.6's EIP712 cannot be built
///        for shanghai (it reaches utils/Bytes.sol, whose assembly uses MCOPY), so the domain is written out here: the
///        standard EIP-712 domain (name, version, chainId, verifyingContract), the same digest OpenZeppelin computes.
///      - C4: `publisherThreshold` is always between 1 and the number of publishers; a publisher cannot be removed if
///        that would leave fewer publishers than the threshold.
///      - REG-9: every admin change (publisher, publisher threshold, signers) starts a new endorsement generation, and
///        only endorsements of the current generation count. A removed publisher's endorsement is void, and so is one
///        recorded under thresholds or signers that no longer apply; the publishers simply publish again.
///      - REG-1: the admin is set in the constructor (meant to be a TimelockController, minimum delay 72 h, whose only
///        proposer and executor is the owners' Safe: see RegistryTimelock.sol and docs/ops/REGISTRY-ADMIN.md), so the
///        deploying key never holds it. Handover stays two-step.
///      A checkpoint is accepted only if its base (the head/count its proof says it extends) equals the latest anchored
///      checkpoint, the count grows by at most MAX_COUNT_STEP, at least `threshold` of the signer committee signed it
///      (EIP-712), and `publisherThreshold` current publishers published the same arguments. With the circuit's rebase
///      rule this makes the anchored history append-only: a rewritten history has a different base and is rejected.
///      `committeeHash` is the o1js committee commitment that light clients compare with the proof's public input
///      (it is also inside every entry signature in the circuit); `signers` are the same evaluators' EVM keys.
///      The read functions and the Checkpoint layout are those of RegistryAnchor.sol, so readers keep working.
contract RegistryAnchorV3 is IERC5267 {
    struct Checkpoint {
        bytes32 head;
        uint64 count;
        bytes32 baseHead;
        uint64 baseCount;
        bytes32 proofHash;   // sha256 of the proof JSON, so clients can fetch it from anywhere and check it
        uint64 blockNumber;
        uint64 timestamp;
        address publisher;
    }

    uint256 public constant MAX_SIGNERS = 16;
    /// @notice Largest growth of the entry count in one checkpoint; keeps one bad checkpoint from exhausting uint64.
    uint64 public constant MAX_COUNT_STEP = 1 << 32;
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    string private constant NAME = "Ghostdrive RegistryAnchor";
    string private constant VERSION = "3";
    bytes32 public constant CHECKPOINT_TYPEHASH =
        keccak256("Checkpoint(bytes32 head,uint64 count,bytes32 baseHead,uint64 baseCount,bytes32 proofHash)");

    /// @notice Verification-key hash of drive-golden-registry-v2 that clients must use.
    bytes32 public immutable vkHash;
    /// @notice Hash of the evaluator committee whose 2-of-3 signatures every entry carries (o1js commitment).
    bytes32 public immutable committeeHash;

    address public admin;
    address public pendingAdmin;
    mapping(address => bool) public publishers;
    /// @notice How many addresses are publishers now; `publisherThreshold` never exceeds it.
    uint256 public publisherCount;
    /// @notice How many distinct publishers must publish the same checkpoint before it is anchored. One prover node
    ///         is one point of failure and one point of lying; two independent provers reaching the same head is
    ///         the check.
    uint256 public publisherThreshold;
    /// @notice Bumped by every admin change; endorsements of an earlier generation no longer count.
    uint256 public generation;
    // generation → checkpoint id → publisher → endorsed; generation → checkpoint id → count
    mapping(uint256 => mapping(bytes32 => mapping(address => bool))) private _endorsed;
    mapping(uint256 => mapping(bytes32 => uint256)) private _endorsements;
    address[] private _signers;
    mapping(address => bool) public isSigner;
    uint256 public threshold;
    Checkpoint[] private _checkpoints;
    bytes32 public latestHead;
    uint64 public latestCount;

    event AdminTransferStarted(address indexed previousAdmin, address indexed newAdmin);
    event AdminTransferred(address indexed previousAdmin, address indexed newAdmin);
    event PublisherSet(address indexed publisher, bool allowed);
    event SignersSet(address[] signers, uint256 threshold);
    event Anchored(uint256 indexed index, bytes32 indexed head, uint64 count, bytes32 proofHash, address publisher);
    event Endorsed(bytes32 indexed checkpointId, bytes32 indexed head, address publisher, uint256 endorsements, uint256 needed);
    event PublisherThresholdSet(uint256 threshold);
    /// @notice Pending endorsements of earlier generations are void from here on.
    event GenerationStarted(uint256 generation);

    error NotAdmin();
    error NotPendingAdmin();
    error NotPublisher();
    error DoesNotExtend(bytes32 expectedBaseHead, uint64 expectedBaseCount);
    error CountNotIncreasing();
    error CountStepTooLarge();
    error ZeroProofHash();
    error ZeroAddress();
    error BadSigners();
    error TooManySignatures();
    error NotEnoughSignatures(uint256 valid);
    error BadPublisherThreshold();
    error BadPublishers();
    error AlreadyEndorsed();

    /// @param publishers_ The first publishers (at least `publisherThreshold_`, distinct, non-zero).
    /// @param admin_ The admin: the 72 h timelock in front of the owners' Safe. Named here, not taken from msg.sender,
    ///        so the deploying key never holds the admin role, and a CREATE2 factory can deploy this contract.
    constructor(
        bytes32 vkHash_,
        bytes32 committeeHash_,
        address[] memory signers_,
        uint256 threshold_,
        address[] memory publishers_,
        uint256 publisherThreshold_,
        address admin_
    ) {
        if (admin_ == address(0)) revert ZeroAddress();
        vkHash = vkHash_;
        committeeHash = committeeHash_;
        admin = admin_;
        _setSigners(signers_, threshold_);
        for (uint256 i = 0; i < publishers_.length; i++) {
            address p = publishers_[i];
            if (p == address(0) || publishers[p]) revert BadPublishers();
            publishers[p] = true;
            emit PublisherSet(p, true);
        }
        publisherCount = publishers_.length;
        _setPublisherThreshold(publisherThreshold_);
        emit AdminTransferred(address(0), admin_);
    }

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAdmin();
        _;
    }

    /// @notice Step 1 of an admin handover; the new admin must call `acceptAdmin`.
    function transferAdmin(address newAdmin) external onlyAdmin {
        if (newAdmin == address(0)) revert ZeroAddress();
        pendingAdmin = newAdmin;
        emit AdminTransferStarted(admin, newAdmin);
    }

    function acceptAdmin() external {
        if (msg.sender != pendingAdmin) revert NotPendingAdmin();
        emit AdminTransferred(admin, msg.sender);
        admin = msg.sender;
        pendingAdmin = address(0);
    }

    /// @notice Adds or removes a publisher. A removal that would leave fewer publishers than `publisherThreshold`
    ///         reverts: lower the threshold first. Setting the current value changes nothing and reverts too, so a
    ///         scheduled call that has become a no-op is visible.
    function setPublisher(address publisher, bool allowed) external onlyAdmin {
        if (publisher == address(0) || publishers[publisher] == allowed) revert BadPublishers();
        if (allowed) {
            publisherCount += 1;
        } else {
            if (publisherCount - 1 < publisherThreshold) revert BadPublisherThreshold();
            publisherCount -= 1;
        }
        publishers[publisher] = allowed;
        emit PublisherSet(publisher, allowed);
        _newGeneration();
    }

    function setSigners(address[] calldata signers_, uint256 threshold_) external onlyAdmin {
        _setSigners(signers_, threshold_);
        _newGeneration();
    }

    function setPublisherThreshold(uint256 publisherThreshold_) external onlyAdmin {
        _setPublisherThreshold(publisherThreshold_);
        _newGeneration();
    }

    /// @notice The key under which publishers endorse one checkpoint: all of its arguments, so two provers must agree
    ///         on head, count, base and proof alike.
    function checkpointId(bytes32 head, uint64 count, bytes32 baseHead, uint64 baseCount, bytes32 proofHash)
        public
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(head, count, baseHead, baseCount, proofHash));
    }

    /// @notice Whether `publisher` endorsed checkpoint `id` in the current generation (the only ones that count).
    function endorsed(bytes32 id, address publisher) external view returns (bool) {
        return _endorsed[generation][id][publisher];
    }

    /// @notice How many publishers endorsed checkpoint `id` in the current generation: all of them current publishers.
    function endorsements(bytes32 id) external view returns (uint256) {
        return _endorsements[generation][id];
    }

    function signers() external view returns (address[] memory) {
        return _signers;
    }

    /// @notice The EIP-712 domain separator, computed on every call so it follows the chain id.
    function domainSeparator() public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, keccak256(bytes(NAME)), keccak256(bytes(VERSION)), block.chainid, address(this)));
    }

    /// @notice ERC-5267: the domain wallets and libraries read to build the typed data.
    function eip712Domain()
        external
        view
        returns (
            bytes1 fields,
            string memory name,
            string memory version,
            uint256 chainId,
            address verifyingContract,
            bytes32 salt,
            uint256[] memory extensions
        )
    {
        // 0x0f: name, version, chainId and verifyingContract are set; no salt, no extensions
        return (hex"0f", NAME, VERSION, block.chainid, address(this), bytes32(0), new uint256[](0));
    }

    /// @notice The EIP-712 digest the signer committee signs for one checkpoint.
    function digest(bytes32 head, uint64 count, bytes32 baseHead, uint64 baseCount, bytes32 proofHash)
        public
        view
        returns (bytes32)
    {
        bytes32 structHash = keccak256(abi.encode(CHECKPOINT_TYPEHASH, head, count, baseHead, baseCount, proofHash));
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
    }

    /// @notice Publish the next checkpoint. Its base must be the latest anchored checkpoint (zero for the first). It is
    ///         anchored once `publisherThreshold` distinct current publishers have published the same arguments in the
    ///         current generation; until then each call records an endorsement.
    function publish(
        bytes32 head,
        uint64 count,
        bytes32 baseHead,
        uint64 baseCount,
        bytes32 proofHash,
        bytes[] calldata signatures
    ) external {
        if (!publishers[msg.sender]) revert NotPublisher();
        if (baseHead != latestHead || baseCount != latestCount) revert DoesNotExtend(latestHead, latestCount);
        if (count <= latestCount) revert CountNotIncreasing();
        if (count - latestCount > MAX_COUNT_STEP) revert CountStepTooLarge();
        if (proofHash == bytes32(0)) revert ZeroProofHash();
        if (signatures.length > _signers.length) revert TooManySignatures();

        bytes32 message = digest(head, count, baseHead, baseCount, proofHash);
        uint256 valid;
        address[] memory seen = new address[](signatures.length);
        for (uint256 i = 0; i < signatures.length; i++) {
            (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(message, signatures[i]);
            if (err != ECDSA.RecoverError.NoError || !isSigner[signer]) continue;
            bool dup;
            for (uint256 j = 0; j < valid; j++) if (seen[j] == signer) dup = true;
            if (dup) continue;
            seen[valid++] = signer;
        }
        if (valid < threshold) revert NotEnoughSignatures(valid);

        bytes32 id = checkpointId(head, count, baseHead, baseCount, proofHash);
        uint256 g = generation;
        if (_endorsed[g][id][msg.sender]) revert AlreadyEndorsed();
        _endorsed[g][id][msg.sender] = true;
        uint256 n = ++_endorsements[g][id];
        emit Endorsed(id, head, msg.sender, n, publisherThreshold);
        if (n < publisherThreshold) return;

        _checkpoints.push(Checkpoint({
            head: head, count: count, baseHead: baseHead, baseCount: baseCount, proofHash: proofHash,
            blockNumber: uint64(block.number), timestamp: uint64(block.timestamp), publisher: msg.sender
        }));
        latestHead = head;
        latestCount = count;
        emit Anchored(_checkpoints.length - 1, head, count, proofHash, msg.sender);
    }

    function checkpointCount() external view returns (uint256) {
        return _checkpoints.length;
    }

    function checkpointAt(uint256 index) external view returns (Checkpoint memory) {
        return _checkpoints[index];
    }

    function _newGeneration() private {
        emit GenerationStarted(++generation);
    }

    function _setPublisherThreshold(uint256 publisherThreshold_) private {
        if (publisherThreshold_ == 0 || publisherThreshold_ > publisherCount) revert BadPublisherThreshold();
        publisherThreshold = publisherThreshold_;
        emit PublisherThresholdSet(publisherThreshold_);
    }

    function _setSigners(address[] memory signers_, uint256 threshold_) private {
        if (threshold_ == 0 || threshold_ > signers_.length || signers_.length > MAX_SIGNERS) revert BadSigners();
        for (uint256 i = 0; i < _signers.length; i++) isSigner[_signers[i]] = false;
        for (uint256 i = 0; i < signers_.length; i++) {
            if (signers_[i] == address(0) || isSigner[signers_[i]]) revert BadSigners();
            isSigner[signers_[i]] = true;
        }
        _signers = signers_;
        threshold = threshold_;
        emit SignersSet(signers_, threshold_);
    }
}
