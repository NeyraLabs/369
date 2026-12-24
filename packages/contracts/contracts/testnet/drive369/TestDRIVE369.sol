// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// @title Test DRIVE on DRIVE 369 Network (testnets only)
/// @notice The test unit City and Office pay with: 369,000,000 units, 18 decimals, minted once in the constructor to
///         the genesis account. No mint, no burn, no owner, no pause, no value, no bridge: it is not DRIVE and not the
///         Test DRIVE on Base Sepolia. EIP-2612 permit, so a payer signs and an allowlisted facilitator settles
///         (src/components/city/x402.ts); the network has no gas, and people's wallets need no allowlist.
/// @dev Built for the network's Shanghai genesis (hardhat.config.ts), so OpenZeppelin's ERC20Permit is not used: its
///      EIP712 pulls in code that needs MCOPY. Permit is written out here with the standard EIP-712 domain
///      (name, version "1", chainId, this contract) and the standard Permit struct, so any EIP-2612 client signs it.
contract TestDRIVE369 is ERC20 {
    uint256 public constant SUPPLY = 369_000_000e18;
    string private constant NAME = "Test DRIVE (testnet only, no value)";
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 public constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");

    mapping(address => uint256) public nonces;

    error ZeroAddress();
    error NotATestnet();
    error ERC2612ExpiredSignature(uint256 deadline);
    error ERC2612InvalidSigner(address signer, address owner);

    constructor(address genesis) ERC20(NAME, "tDRIVE") {
        if (genesis == address(0)) revert ZeroAddress();
        if (block.chainid == 1 || block.chainid == 8453) revert NotATestnet();
        _mint(genesis, SUPPLY);
    }

    // solhint-disable-next-line func-name-mixedcase
    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, keccak256(bytes(NAME)), keccak256("1"), block.chainid, address(this)));
    }

    function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s) external {
        if (block.timestamp > deadline) revert ERC2612ExpiredSignature(deadline);
        bytes32 structHash = keccak256(abi.encode(PERMIT_TYPEHASH, owner, spender, value, nonces[owner]++, deadline));
        address signer = ECDSA.recover(keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), structHash)), v, r, s);
        if (signer != owner) revert ERC2612InvalidSigner(signer, owner);
        _approve(owner, spender, value);
    }
}
