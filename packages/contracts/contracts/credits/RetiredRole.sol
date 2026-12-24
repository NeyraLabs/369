// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

interface IRetirable {
    function acceptIssuer() external;
    function proposeIssuer(address issuer_) external;
    function pause() external;
    function paused() external view returns (bool);
    function totalSupply() external view returns (uint256);
}

/**
 * @title RetiredRole
 * @notice Where an old credits contract's issuer role goes when that contract is retired (audit V1-1). AgencyCredits
 * (v1) and AgencyCreditsV2 cannot renounce the issuer role: each only hands it to an address that accepts it. This
 * contract accepts it and can do nothing else, so once it holds the role nobody can issue, revoke, refund, create an
 * agency or name a meter on that contract again. It has no owner, no other function and no way to pass the role on.
 * Anyone may call `take`: it only completes a handover the old contract's own keys already offered, and only while the
 * old contract holds no credit: with no issuer left, a credit still there could never be revoked or moved to the new one.
 * On v2 the guardian must be retired too (`RetiredGuardian`): v2's guardian alone can propose a new issuer, and with
 * no issuer left to veto it, that issuer could take the role after the lost-key wait.
 */
contract RetiredRole {
    event Took(address indexed credits);

    error CreditsLeft(uint256 amount);

    /// Accepts the issuer role `credits` offered this contract (v1 `offerIssuer`, v2 `approveIssuer` + `proposeIssuer`).
    function take(address credits) external {
        uint256 left = IRetirable(credits).totalSupply();
        if (left != 0) revert CreditsLeft(left);
        IRetirable(credits).acceptIssuer();
        emit Took(credits);
    }
}

/**
 * @title RetiredGuardian
 * @notice Where AgencyCreditsV2's guardian role goes when v2 is retired. As guardian it can do two things: propose
 * `retired` (a RetiredRole) as v2's next issuer, and pause v2 if it is not paused (`freeze`). Once that RetiredRole
 * holds the issuer role, the proposal is refused for good (`RoleIsMember`: it is the issuer already), so v2 has no live
 * guardian and no live issuer: nobody can resume, propose an issuer or issue on it again, and it stays paused.
 * Why `freeze`: v2 lets its issuer lift a guardian's pause once changeDelay has passed and no issuer handover is open.
 * Between the issuer setting this contract as guardian and `hand` opening the handover, a copied issuer key could lift
 * the pause, and no live guardian would be left to pause again. `freeze` is that pause, by the guardian role, so the
 * issuer cannot lift it for changeDelay, nor at all once `hand` has run (an issuer handover is then open).
 */
contract RetiredGuardian {
    address public immutable retired;

    event Handed(address indexed credits, address indexed retired);

    constructor(address retired_) {
        require(retired_ != address(0), "RetiredGuardian: zero");
        retired = retired_;
    }

    event Frozen(address indexed credits);

    /// Pauses `credits` as its guardian, if it is not paused. Anyone may call it: a retired contract should be paused,
    /// and this contract can never resume it.
    function freeze(address credits) external {
        if (IRetirable(credits).paused()) return;
        IRetirable(credits).pause();
        emit Frozen(credits);
    }

    /// Proposes the RetiredRole as `credits`' next issuer (the issuer key approved it first). Anyone may call it.
    function hand(address credits) external {
        IRetirable(credits).proposeIssuer(retired);
        emit Handed(credits, retired);
    }
}
