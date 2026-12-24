// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title EpochLeaves
/// @notice On DRIVE 369 Network: where a writer commits to the operations an epoch anchor will cover (docs/ledger/
///         EPOCH-ANCHORS.md). Each commitment becomes one `Leaf` event; the epoch service turns every Leaf of an epoch,
///         with its writer, block, transaction hash and log index, into one leaf of that epoch's tree.
/// @dev Holds no funds. Only a writer governance has admitted may submit, and only the kinds it was admitted for, so no
///      other allowlisted key on the network (a relay, a meter) can emit look-alike leaves, and a public kind (0x04)
///      can be held to its one named writer. The write gateway (docs/ledger/WRITE-GATEWAY.md) is one such writer;
///      the person behind each of its leaves is inside the commitment, not in `writer`. The cap per call keeps one
///      transaction small on a zero-gas chain. Seals and Proof of Origin anchors are not written here: the epoch
///      service reads them from their own transactions (types 0x10 and 0x11).
contract EpochLeaves {
    /// @notice Most commitments one call may carry.
    uint256 public constant MAX_PER_CALL = 256;

    /// @notice Governance: admits and removes writers (the owner's key or multisig on the network).
    address public immutable governance;

    /// @notice The kinds each writer may submit, one bit per kind (bit 1 = 0x01 … bit 4 = 0x04); zero = not a writer.
    mapping(address => uint8) public kindsOf;
    /// @notice Kinds governance has proposed for a writer; they apply when that writer accepts.
    mapping(address => uint8) public pendingKindsOf;

    /// @notice One commitment of `writer`, of a leaf `kind` (0x01 Drive notary, 0x02 agent action, 0x03 resource receipt,
    ///         0x04 storage proof outcome).
    event Leaf(uint8 indexed kind, address indexed writer, bytes32 commitment);
    event WriterProposed(address indexed writer, uint8 kinds);
    event WriterChanged(address indexed writer, uint8 kinds);

    error UnknownKind(uint8 kind);
    error BadCount(uint256 count);
    error BadKinds(uint8 kinds);
    error NotGovernance();
    error NotPending();
    error NotWriter(address sender, uint8 kind);
    error ZeroAddress();

    constructor(address governance_) {
        // a zero governance could never name a writer: the contract would be dead on arrival (Slither missing-zero-check)
        if (governance_ == address(0)) revert ZeroAddress();
        governance = governance_;
    }

    /// @notice Commits to `commitments`, all of one `kind`, as `msg.sender`.
    function submit(uint8 kind, bytes32[] calldata commitments) external {
        if (kind == 0 || kind > 0x04) revert UnknownKind(kind);
        if (kindsOf[msg.sender] & (uint8(1) << (kind - 1)) == 0) revert NotWriter(msg.sender, kind);
        uint256 n = commitments.length;
        if (n == 0 || n > MAX_PER_CALL) revert BadCount(n);
        for (uint256 i = 0; i < n; i++) emit Leaf(kind, msg.sender, commitments[i]);
    }

    // ───────────────────────── governance ─────────────────────────

    /// @notice Governance proposes `kinds` for `writer` (zero cancels a proposal); they apply when the writer accepts,
    ///         which proves it holds its key. A change of kinds for an existing writer takes the same two steps.
    function proposeWriter(address writer, uint8 kinds) external {
        if (msg.sender != governance) revert NotGovernance();
        if (kinds > 0x0f) revert BadKinds(kinds);
        pendingKindsOf[writer] = kinds;
        emit WriterProposed(writer, kinds);
    }

    /// @notice The proposed writer takes up the kinds governance proposed for it.
    function acceptWriter() external {
        uint8 kinds = pendingKindsOf[msg.sender];
        if (kinds == 0) revert NotPending();
        delete pendingKindsOf[msg.sender];
        kindsOf[msg.sender] = kinds;
        emit WriterChanged(msg.sender, kinds);
    }

    /// @notice Governance removes a writer at once, in one transaction (and drops any proposal for it).
    function removeWriter(address writer) external {
        if (msg.sender != governance) revert NotGovernance();
        delete pendingKindsOf[writer];
        delete kindsOf[writer];
        emit WriterChanged(writer, 0);
    }
}
