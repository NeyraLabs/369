// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {SignedActions} from "./SignedActions.sol";

interface IVoiceAt {
    function balanceAt(address account, uint256 timepoint) external view returns (uint256);
}

/// @title The founding kernel on the DRIVE 369 Network
/// @notice The 369 founding entries (src/content/kernel/founding.json, committed by `kernelHash`: keccak256 of the
///         canonical UTF-8 JSON [{sphere, title, body}], the same form as the v3 board on Base) are voted on here, by
///         signature (no gas, no network switch; SignedActions), for `period` from deploy. An entry stays in the kernel
///         unless people strike it: Against above For with at least `minVoices` Against. People are addresses holding
///         at least 1 Voice the second before they vote; the network's nodes are counted apart, may only vote For or
///         Abstain (an operator's machines never strike what the network founded), and never decide.
contract FoundingKernel is SignedActions {
    enum Choice { None, For, Against, Abstain }

    struct Tally {
        uint32 forVotes;
        uint32 against;
        uint32 abstain;
    }

    bytes32 public constant VOTE_TYPEHASH = keccak256("KernelVote(address voter,uint256 id,uint8 choice,uint256 chain,uint256 nonce,uint256 deadline)");
    uint256 public constant MIN_VOICE = 1 ether;

    bytes32 public immutable kernelHash;
    uint256 public immutable count;
    uint40 public immutable opened;
    uint40 public immutable closes;
    uint32 public immutable minVoices;
    IVoiceAt public immutable voice;
    address public steward;

    mapping(uint256 => Tally) private _people;
    mapping(uint256 => Tally) private _nodes;
    mapping(uint256 => mapping(address => Choice)) public choiceOf;
    mapping(uint256 => mapping(address => bool)) public votedAsNode;
    mapping(address => bool) public isNode;

    event Founded(bytes32 indexed kernelHash, uint256 count, uint40 closes, string uri);
    event Voted(uint256 indexed id, address indexed voter, bool node, Choice choice, Choice previous);
    event NodeSet(address indexed account, bool node);

    error UnknownEntry();
    error Closed();
    error NoVoice();
    error NoChoice();
    error NodesDoNotStrike();
    error NotSteward();
    error BadParams();

    constructor(bytes32 kernelHash_, uint256 count_, uint32 period, uint32 minVoices_, IVoiceAt voice_, address steward_, address[] memory nodes_, string memory uri) SignedActions("DRIVE 369 DAO", "1") {
        if (kernelHash_ == bytes32(0) || count_ == 0 || count_ > 1000 || period < 1 hours || minVoices_ == 0 || address(voice_) == address(0) || steward_ == address(0)) revert BadParams();
        kernelHash = kernelHash_;
        count = count_;
        opened = uint40(block.timestamp);
        closes = uint40(block.timestamp + period);
        minVoices = minVoices_;
        voice = voice_;
        steward = steward_;
        for (uint256 i = 0; i < nodes_.length; i++) {
            isNode[nodes_[i]] = true;
            emit NodeSet(nodes_[i], true);
        }
        emit Founded(kernelHash_, count_, closes, uri);
    }

    function vote(uint256 id, Choice choice) external {
        _vote(msg.sender, id, choice);
    }

    function voteSigned(address voter, uint256 id, Choice choice, uint256 chain, uint256 nonce, uint256 deadline, bytes calldata sig) external {
        _signed(voter, keccak256(abi.encode(VOTE_TYPEHASH, voter, id, uint8(choice), chain, nonce, deadline)), chain, nonce, deadline, sig);
        _vote(voter, id, choice);
    }

    function _vote(address voter, uint256 id, Choice choice) private {
        if (id >= count) revert UnknownEntry();
        if (block.timestamp >= closes) revert Closed();
        if (choice == Choice.None) revert NoChoice();
        Choice previous = choiceOf[id][voter];
        bool node = previous == Choice.None ? isNode[voter] : votedAsNode[id][voter];
        if (node && choice == Choice.Against) revert NodesDoNotStrike();
        if (!node && voice.balanceAt(voter, block.timestamp - 1) < MIN_VOICE) revert NoVoice();
        if (previous == choice) return;
        if (previous == Choice.None) votedAsNode[id][voter] = node;
        Tally storage t = node ? _nodes[id] : _people[id];
        if (previous == Choice.For) t.forVotes -= 1;
        else if (previous == Choice.Against) t.against -= 1;
        else if (previous == Choice.Abstain) t.abstain -= 1;
        if (choice == Choice.For) t.forVotes += 1;
        else if (choice == Choice.Against) t.against += 1;
        else t.abstain += 1;
        choiceOf[id][voter] = choice;
        emit Voted(id, voter, node, choice, previous);
    }

    /// @notice List or unlist a network node (its votes are shown apart and never strike or keep an entry).
    function setNode(address account, bool node) external {
        if (msg.sender != steward) revert NotSteward();
        isNode[account] = node;
        emit NodeSet(account, node);
    }

    /// @notice Struck: Against above For among people, with at least `minVoices` Against. Open entries are kept.
    function struck(uint256 id) public view returns (bool) {
        if (id >= count) revert UnknownEntry();
        Tally memory t = _people[id];
        return t.against > t.forVotes && t.against >= minVoices;
    }

    function inKernel(uint256 id) external view returns (bool) {
        return !struck(id);
    }

    /// @notice People's and nodes' tallies of a range of entries in one call (the 369 fit in one).
    function tallies(uint256 start, uint256 limit) external view returns (Tally[] memory people, Tally[] memory nodes) {
        uint256 end = start + limit > count ? count : start + limit;
        if (start >= end) return (new Tally[](0), new Tally[](0));
        people = new Tally[](end - start);
        nodes = new Tally[](end - start);
        for (uint256 i = start; i < end; i++) {
            people[i - start] = _people[i];
            nodes[i - start] = _nodes[i];
        }
    }
}
