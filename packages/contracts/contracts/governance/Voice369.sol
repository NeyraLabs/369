// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {Checkpoints} from "@openzeppelin/contracts/utils/structs/Checkpoints.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

/// @title 369 Voice: the DAO's governance credit on the DRIVE 369 Network
/// @notice How much say an address has, and nothing else. It cannot be sent, approved, sold or bridged: there is no
///         transfer at all. Only listed minters mint (VoiceMinter for stake, join and participation; the board to
///         return a review deposit) and only listed burners burn (the board takes a review deposit, VoiceMinter
///         follows an unstake). Balances are checkpointed by timestamp, so a vote reads the Voice an address held when
///         the vote opened, not what it holds now.
/// @dev Built for Shanghai (the network's EVM until its Cancun fork). Governance (the admin) lists minters and burners.
contract Voice369 {
    using Checkpoints for Checkpoints.Trace208;

    string public constant name = "369 Voice";
    string public constant symbol = "V369";
    uint8 public constant decimals = 18;

    address public admin;
    address public pendingAdmin;
    mapping(address => bool) public isMinter;
    mapping(address => bool) public isBurner;

    mapping(address => Checkpoints.Trace208) private _balances;
    Checkpoints.Trace208 private _supply;

    /// @dev ERC-20-shaped so wallets and explorers show balances; `from`/`to` zero for mint/burn only.
    event Transfer(address indexed from, address indexed to, uint256 value);
    event Minted(address indexed to, uint256 amount, bytes32 indexed reason);
    event Burned(address indexed from, uint256 amount, bytes32 indexed reason);
    event RoleSet(address indexed account, bool minter, bool burner);
    event AdminProposed(address indexed next);
    event AdminSet(address indexed previous, address indexed next);

    error NotAdmin();
    error NotMinter();
    error NotBurner();
    error NotTransferable();
    error Insufficient(uint256 balance);
    error ZeroAddress();
    error FutureLookup(uint256 timepoint);

    constructor(address admin_) {
        if (admin_ == address(0)) revert ZeroAddress();
        admin = admin_;
        emit AdminSet(address(0), admin_);
    }

    // ── minting and burning, by listed contracts only ─────────────────────────────────────────────────────────

    function mint(address to, uint256 amount, bytes32 reason) external {
        if (!isMinter[msg.sender]) revert NotMinter();
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0) return;
        _write(_balances[to], _balances[to].latest() + amount);
        _write(_supply, _supply.latest() + amount);
        emit Transfer(address(0), to, amount);
        emit Minted(to, amount, reason);
    }

    function burn(address from, uint256 amount, bytes32 reason) external {
        if (!isBurner[msg.sender]) revert NotBurner();
        if (amount == 0) return;
        uint256 have = _balances[from].latest();
        if (have < amount) revert Insufficient(have);
        _write(_balances[from], have - amount);
        _write(_supply, _supply.latest() - amount);
        emit Transfer(from, address(0), amount);
        emit Burned(from, amount, reason);
    }

    // ── no transfers ─────────────────────────────────────────────────────────────────────────────────────────

    function transfer(address, uint256) external pure returns (bool) {
        revert NotTransferable();
    }

    function transferFrom(address, address, uint256) external pure returns (bool) {
        revert NotTransferable();
    }

    function approve(address, uint256) external pure returns (bool) {
        revert NotTransferable();
    }

    function allowance(address, address) external pure returns (uint256) {
        return 0;
    }

    // ── admin ────────────────────────────────────────────────────────────────────────────────────────────────

    function setRoles(address account, bool minter, bool burner) external {
        if (msg.sender != admin) revert NotAdmin();
        if (account == address(0)) revert ZeroAddress();
        isMinter[account] = minter;
        isBurner[account] = burner;
        emit RoleSet(account, minter, burner);
    }

    function proposeAdmin(address next) external {
        if (msg.sender != admin) revert NotAdmin();
        if (next == address(0)) revert ZeroAddress();
        pendingAdmin = next;
        emit AdminProposed(next);
    }

    function acceptAdmin() external {
        if (msg.sender != pendingAdmin) revert NotAdmin();
        emit AdminSet(admin, msg.sender);
        admin = msg.sender;
        pendingAdmin = address(0);
    }

    // ── reading ──────────────────────────────────────────────────────────────────────────────────────────────

    function balanceOf(address account) external view returns (uint256) {
        return _balances[account].latest();
    }

    function totalSupply() external view returns (uint256) {
        return _supply.latest();
    }

    /// @notice The balance at the end of `timepoint` (a past second).
    /// @dev Only past seconds: the current one can still change within its block.
    function balanceAt(address account, uint256 timepoint) external view returns (uint256) {
        if (timepoint >= block.timestamp) revert FutureLookup(timepoint);
        return _balances[account].upperLookupRecent(SafeCast.toUint48(timepoint));
    }

    function totalSupplyAt(uint256 timepoint) external view returns (uint256) {
        if (timepoint >= block.timestamp) revert FutureLookup(timepoint);
        return _supply.upperLookupRecent(SafeCast.toUint48(timepoint));
    }

    function _write(Checkpoints.Trace208 storage t, uint256 value) private {
        t.push(SafeCast.toUint48(block.timestamp), SafeCast.toUint208(value));
    }
}
