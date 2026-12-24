// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// @title Signed actions for the DRIVE 369 Network's DAO contracts
/// @notice People act on the DRIVE 369 Network by signing EIP-712 typed data in the wallet they already use; an
///         allowlisted gateway (or any Spark) submits it, and the contract acts as the signer. Gas is zero on the
///         network, so the person pays nothing and never switches networks.
/// @dev The signing domain carries no chainId: wallets refuse typed data whose domain chain differs from the one they
///      are on, and people sign from Base. Every message instead carries `chain`, checked against block.chainid, and
///      the domain binds the verifying contract; a per-signer nonce and a deadline stop replay.
abstract contract SignedActions {
    bytes32 private constant DOMAIN_TYPEHASH = keccak256("EIP712Domain(string name,string version,address verifyingContract)");
    bytes32 private immutable _nameHash;
    bytes32 private immutable _versionHash;

    mapping(address => uint256) public nonces;

    error BadSignature();
    error Expired();
    error WrongChain();
    error BadNonce(uint256 expected);

    constructor(string memory name_, string memory version_) {
        _nameHash = keccak256(bytes(name_));
        _versionHash = keccak256(bytes(version_));
    }

    function domainSeparator() public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, _nameHash, _versionHash, address(this)));
    }

    /// @dev Checks the chain, the deadline and the nonce, then returns the signer (who must equal `who`).
    function _signed(address who, bytes32 structHash, uint256 chain, uint256 nonce, uint256 deadline, bytes calldata sig) internal {
        if (chain != block.chainid) revert WrongChain();
        if (block.timestamp > deadline) revert Expired();
        if (nonce != nonces[who]) revert BadNonce(nonces[who]);
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(digest, sig);
        if (err != ECDSA.RecoverError.NoError || signer != who || who == address(0)) revert BadSignature();
        nonces[who] = nonce + 1;
    }
}
