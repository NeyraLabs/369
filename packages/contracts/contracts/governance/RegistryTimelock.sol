// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

/// @title The admin of RegistryAnchorV3: OpenZeppelin's TimelockController with a fixed 72 h delay
/// @notice Every admin call on the anchor (signers, publishers, thresholds, admin handover) is scheduled by the owners'
///         Safe, waits at least 72 hours in public view, and is then executed by the Safe. Any canceller can stop it
///         while it waits: the Safe, and each Safe owner's own address, so one holder can veto without the others.
/// @dev Unchanged OpenZeppelin code (5.6.1); this wrapper only fixes the arguments so the deploy cannot get them wrong:
///      - minDelay 72 h (the timelock can change it only through itself, so with the delay);
///      - proposer and executor: the Safe only (OpenZeppelin also makes the proposer a canceller);
///      - no admin besides the timelock itself, granted in the same transaction, so there is no renounce step to forget.
///      Built for `shanghai` (hardhat.config.ts override) because it lives on DRIVE 369 Network.
contract RegistryTimelock is TimelockController {
    uint256 public constant DELAY = 72 hours;

    error ZeroAddress();

    constructor(address safe, address[] memory cancellers)
        TimelockController(DELAY, _one(safe), _one(safe), address(0))
    {
        for (uint256 i = 0; i < cancellers.length; i++) {
            if (cancellers[i] == address(0)) revert ZeroAddress();
            _grantRole(CANCELLER_ROLE, cancellers[i]);
        }
    }

    function _one(address a) private pure returns (address[] memory list) {
        if (a == address(0)) revert ZeroAddress();
        list = new address[](1);
        list[0] = a;
    }
}
