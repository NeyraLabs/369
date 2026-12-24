// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// @title Test DRIVE faucet on DRIVE 369 Network (testnets only)
/// @notice `amount` Test DRIVE per wallet per `interval`, no owner, no withdraw, refuses mainnets, like
///         TestDriveFaucetV2 on Base Sepolia. A wallet signs a typed claim and the relay submits it (people's wallets
///         are not on the network's account allowlist; there is no gas). The tokens go only to the wallet that signed.
/// @dev As in governance/SignedActions.sol the signing domain carries no chainId (wallets refuse typed data for a chain
///      they are not on, and people's wallets are on Base): the claim carries `chain`, checked against block.chainid,
///      and the domain binds this contract. ECDSA only (no ERC-1271), and built for the Shanghai genesis.
contract TestDriveFaucet369 {
    using SafeERC20 for IERC20;

    bytes32 private constant DOMAIN_TYPEHASH = keccak256("EIP712Domain(string name,string version,address verifyingContract)");
    bytes32 public constant CLAIM_TYPEHASH = keccak256("Claim(address to,uint256 chain,uint256 nonce,uint256 deadline)");

    IERC20 public immutable token;
    uint256 public immutable amount;
    uint32 public immutable interval;
    mapping(address => uint64) public lastDrip;
    /// @notice Signed claims used by each wallet: a signature works once.
    mapping(address => uint256) public nonces;

    event Dripped(address indexed to, uint256 amount, address indexed by);

    error NotATestnet();
    error ZeroAddress();
    error TooSoon(uint64 nextAt);
    error Empty();
    error Expired();
    error WrongChain();
    error BadSignature();

    constructor(IERC20 token_, uint256 amount_, uint32 interval_) {
        if (block.chainid == 1 || block.chainid == 8453) revert NotATestnet();
        if (address(token_) == address(0)) revert ZeroAddress();
        token = token_;
        amount = amount_;
        interval = interval_;
    }

    /// @notice Claims for `to` with its signature over Claim(to, chain, nonces[to], deadline).
    function dripFor(address to, uint256 chain, uint256 deadline, bytes calldata sig) external {
        if (chain != block.chainid) revert WrongChain();
        if (block.timestamp > deadline) revert Expired();
        uint256 nonce = nonces[to];
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domainSeparator(), keccak256(abi.encode(CLAIM_TYPEHASH, to, chain, nonce, deadline))));
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(digest, sig);
        if (to == address(0) || err != ECDSA.RecoverError.NoError || signer != to) revert BadSignature();
        nonces[to] = nonce + 1;
        uint64 last = lastDrip[to];
        if (last != 0 && block.timestamp < uint256(last) + interval) revert TooSoon(uint64(uint256(last) + interval));
        if (token.balanceOf(address(this)) < amount) revert Empty();
        lastDrip[to] = uint64(block.timestamp);
        token.safeTransfer(to, amount);
        emit Dripped(to, amount, msg.sender);
    }

    function nextDripAt(address account) external view returns (uint256) {
        uint64 last = lastDrip[account];
        return last == 0 ? 0 : uint256(last) + interval;
    }

    /// @notice The EIP-712 domain separator (name "Ghostdrive Test DRIVE Faucet", version "1", this contract).
    function domainSeparator() public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, keccak256("Ghostdrive Test DRIVE Faucet"), keccak256("1"), address(this)));
    }
}
