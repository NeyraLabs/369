// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

/// @dev Rehearsals and tests only: stands in for a Safe (owners, threshold, and one owner executing a call when the
///      threshold is 1). It proves nothing about a real Safe's signature checks; the packs check a real Safe's owners
///      and threshold through the same two getters.
contract SafeMock {
    address[] private _owners;
    uint256 private _threshold;

    constructor(address[] memory owners_, uint256 threshold_) {
        _owners = owners_;
        _threshold = threshold_;
    }

    function getOwners() external view returns (address[] memory) { return _owners; }
    function getThreshold() external view returns (uint256) { return _threshold; }

    function exec(address to, bytes calldata data) external returns (bytes memory) {
        bool owner;
        for (uint256 i = 0; i < _owners.length; i++) if (_owners[i] == msg.sender) owner = true;
        require(owner && _threshold == 1, "SafeMock: one owner, threshold 1");
        (bool ok, bytes memory ret) = to.call(data);
        if (!ok) assembly { revert(add(ret, 32), mload(ret)) }
        return ret;
    }
}
