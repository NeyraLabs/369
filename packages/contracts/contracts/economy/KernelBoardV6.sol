// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {SignedActions} from "../governance/SignedActions.sol";
import {Checkpoints} from "@openzeppelin/contracts/utils/structs/Checkpoints.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

interface IVoice {
    function mint(address to, uint256 amount, bytes32 reason) external;
    function burn(address from, uint256 amount, bytes32 reason) external;
    function balanceOf(address account) external view returns (uint256);
    function balanceAt(address account, uint256 timepoint) external view returns (uint256);
    function totalSupplyAt(uint256 timepoint) external view returns (uint256);
}

interface IVoiceRewards {
    function rewardVote(address account) external returns (uint256);
    function rewardAdopted(address author) external returns (uint256);
    function refund(address account, uint256 amount) external;
    function touch(address account) external;
}

/// @title Kernel board v6: v5 with a movable governance, a node snapshot and the activity hook (pre-audit item 11).
///        - Governance moves by a two-step handover (propose, accept), meant for the DAO's TimelockController (72 h,
///          owned by the Safe); v5's governance could never be moved (audit CN1).
///        - Whether a voter votes as a node is read as it stood the second before the vote opened (audit C6): listing
///          a person as a node mid-vote no longer moves their vote out of the people's tally, and unlisting a node
///          mid-vote does not let it vote as a person.
///        - An author's first vote on their own proposal still earns nothing and counts nothing toward the ladder (v5),
///          but it is activity: the minter's `touch` hook moves its 90-day clock (audit run-5 F4-02). So is a node's
///          first vote on a proposal, which earns nothing either.
///        - `firstOpenedAfter`: when the first vote after a given time opened, so the minter counts a wallet's 90 days
///          from the first vote it missed, and sweeps no one while there was nothing to vote on.
///        - A steward named by governance cannot be overwritten by the sitting one (outside report #395), text must be
///          well-formed UTF-8, so bytes cannot hide from the length limits (#419), and `page` takes any limit (#190).
///        - `claimAdopted` is not used up when the minter pays nothing (its adoption budget spent).
///        Everything else is v5 (v4 + the author's vote rule), line for line.
/// @notice Community proposals for the DRIVE 369 DAO (the founding kernel stays on the v3 board on Base). Each proposal names a track
///         and a clock (Quick 3 days, Medium 6, Major 9; a track sets the shortest it allows) and waits in review until
///         the reviewer (the AI review service, one key) verifies, returns or refuses it. Only verified proposals are
///         voted on. A refusal or a split between the AI reviewers goes to the steward (people), who opens the vote or
///         confirms the refusal; only a confirmed refusal is a strike, and strikes pause posting, never voting.
///
///         People and network nodes vote in separate tallies. Nodes are listed by the steward, publicly; their votes are
///         shown but never count toward quorum or the result, and a node cannot vote on its own proposal. If the side
///         leading among people changes in the last day, the vote runs one more day (Medium once, Major twice).
///
///         Posting takes a review deposit in 369 Voice (burned, minted back when the proposal is verified, returned or
///         opened by the steward; gone only on a confirmed refusal).
///
///         Two houses: people (one voice per address that held at least 1 Voice when the vote opened) and Voice
///         (weighted by the Voice held then). Quick and Medium are decided by people; Major must pass in both houses.
///         People act by signing in their own wallet (SignedActions): the DAO gateway or any allowlisted node submits, gas is zero.
/// @dev The reviewer can never ban, change a result or move funds: it only moves a proposal out of review. Reasons
///      live off-chain under `verdictHash` (the review service publishes them); the chain keeps the hash and the rule.
contract KernelBoardV6 is SignedActions {
    using Checkpoints for Checkpoints.Trace208;

    enum Choice { None, For, Against, Abstain }
    /// @dev Review: waiting for the AI reviewers. Returned: fixable, back with its author. Escalated: refused or split,
    ///      waiting for the steward. Refused: confirmed by the steward. Voting: verified (the result reads from `status`).
    enum Stage { Review, Returned, Escalated, Refused, Voting, Withdrawn }
    enum Status { Review, Returned, Escalated, Refused, Open, Adopted, NotAdopted, Withdrawn }

    struct Tally {
        uint32 forVotes;
        uint32 against;
        uint32 abstain;
    }

    struct WeightedTally {
        uint256 forVotes;
        uint256 against;
        uint256 abstain;
    }

    struct Entry {
        address author;
        uint40 posted;
        uint40 opened;
        uint40 closes;
        uint8 track;
        uint8 tier;
        uint8 extensions;
        uint8 lastLeader;
        Stage stage;
        bool depositHeld;
        bool appealed;
        uint8 rule;
        uint32 quorum;
        bool rewarded;
        uint128 deposit;
        uint256 voiceQuorum;
        bytes32 verdictHash;
        string title;
        string body;
        string link;
    }

    struct View {
        uint256 id;
        address author;
        uint40 posted;
        uint40 opened;
        uint40 closes;
        uint8 track;
        uint8 tier;
        uint8 extensions;
        uint8 rule;
        Status status;
        Tally people;
        Tally nodes;
        WeightedTally voices;
        uint256 voiceQuorum;
        bytes32 verdictHash;
        string title;
        string body;
        string link;
    }

    uint8 public constant TRACKS = 6; // 0 Protocol and network, 1 Tokenomics and utility, 2 Safety and AI framework,
    //                                   3 Airdrops and rewards, 4 Product, 5 Community and docs
    uint8 public constant TIERS = 3; //  0 Quick, 1 Medium, 2 Major
    uint8 public constant RULES = 4; //  1 abuse, 2 scam or keys, 3 personal data, 4 manipulation (0: split or overdue)
    uint256 public constant TITLE_MAX = 80;
    uint256 public constant BODY_MAX = 2048;
    uint256 public constant LINK_MAX = 200;
    uint256 public constant REVIEWS_OPEN_MAX = 3;
    uint256 public constant STRIKE_WINDOW = 90 days;
    uint256 public constant APPEAL_WINDOW = 7 days;
    uint256 public constant LATE_WINDOW = 1 days;
    uint256 public constant EXTENSION = 1 days;
    /// @notice The Voice an address must have held when a vote opened to count among people (and to propose).
    uint256 public constant MIN_VOICE = 1 ether;
    /// @dev Gas kept for the participation reward, so whoever submits a vote cannot starve it: the vote reverts instead.
    uint256 private constant REWARD_GAS = 150_000;
    bytes32 private constant DEPOSIT = "deposit";
    bytes32 private constant REFUND = "refund";

    bytes32 public constant PROPOSE_TYPEHASH = keccak256("Propose(address author,uint8 track,uint8 tier,string title,string body,string link,uint256 chain,uint256 nonce,uint256 deadline)");
    bytes32 public constant RESUBMIT_TYPEHASH = keccak256("Resubmit(address author,uint256 id,uint8 tier,string title,string body,string link,uint256 chain,uint256 nonce,uint256 deadline)");
    bytes32 public constant VOTE_TYPEHASH = keccak256("Vote(address voter,uint256 id,uint8 choice,uint256 chain,uint256 nonce,uint256 deadline)");
    bytes32 public constant WITHDRAW_TYPEHASH = keccak256("Withdraw(address author,uint256 id,uint256 chain,uint256 nonce,uint256 deadline)");
    /// @dev `action`: 1 open the vote, 2 return to the author, 3 confirm the refusal (with `rule`).
    bytes32 public constant STEWARD_TYPEHASH = keccak256("Steward(uint8 action,uint256 id,uint8 rule,uint256 chain,uint256 nonce,uint256 deadline)");
    bytes32 public constant APPEAL_TYPEHASH = keccak256("Appeal(address author,uint256 id,uint256 chain,uint256 nonce,uint256 deadline)");

    IVoice public immutable voice;
    IVoiceRewards public rewards;
    address public governance;
    address public pendingGovernance;
    /// @dev When each vote opened, in order (the key and the value are the same second).
    Checkpoints.Trace208 private _openings;
    address public steward;
    address public pendingSteward;
    /// @notice Governance named the pending steward: the sitting steward cannot replace that choice.
    bool public pendingStewardByGovernance;
    address public reviewer;

    uint32[3] public periods;
    uint32[3] public quorums;
    uint32 public reviewWindow;
    uint32 public cooldown;
    uint128 public reviewDeposit;
    /// @notice The Voice house's quorum for Major, in basis points of all Voice when the vote opens (369 = 3.69%).
    uint16 public voiceQuorumBps;

    Entry[] private _entries;
    mapping(uint256 => Tally) private _people;
    mapping(uint256 => Tally) private _nodes;
    mapping(uint256 => WeightedTally) private _voices;
    /// @dev The Voice weight a person's vote carries on a proposal, fixed at their first vote.
    mapping(uint256 => mapping(address => uint256)) public weightOf;
    /// @dev A voter is paid for taking part at most once per proposal, however often they change their vote.
    mapping(uint256 => mapping(address => bool)) private _rewardedVote;
    mapping(uint256 => mapping(address => Choice)) public choiceOf;
    /// @dev Which tally a voter's vote sits in, fixed by their first vote on a proposal: listing or unlisting a node
    ///      mid-vote never moves or erases a vote already counted.
    mapping(uint256 => mapping(address => bool)) public votedAsNode;
    mapping(address => bool) public isNode;
    /// @dev Each address's node listing over time (1 listed, 0 not), so a vote reads it as it stood when it opened.
    mapping(address => Checkpoints.Trace208) private _nodeHistory;
    mapping(address => uint40) public lastProposal;
    mapping(address => uint32) public inReview;
    mapping(address => uint40[3]) private _strikes;
    mapping(address => uint40) public pausedUntil;
    mapping(uint256 => uint40) public settledAt;

    event Proposed(uint256 indexed id, address indexed author, uint8 indexed track, uint8 tier, string title);
    event Resubmitted(uint256 indexed id);
    /// @dev `note`: the reviewers' public reasons, short (the full record is published under `verdictHash`).
    event Verified(uint256 indexed id, uint8 track, uint8 tier, bytes32 verdictHash, uint40 closes, string note);
    event Returned(uint256 indexed id, bytes32 verdictHash, string note);
    event Escalated(uint256 indexed id, uint8 rule, bytes32 verdictHash, string note);
    event Appealed(uint256 indexed id, address indexed author);
    event Opened(uint256 indexed id, address indexed steward, uint40 closes);
    event Refused(uint256 indexed id, address indexed steward, uint8 rule, uint40 pausedUntil);
    event Withdrawn(uint256 indexed id);
    event Voted(uint256 indexed id, address indexed voter, bool node, Choice choice, Choice previous);
    event Extended(uint256 indexed id, uint40 closes);
    event NodeSet(address indexed account, bool node);
    event ReviewerSet(address indexed reviewer);
    event StewardProposed(address indexed next);
    event StewardSet(address indexed previous, address indexed next);
    event ParamsSet(uint32[3] periods, uint32[3] quorums, uint32 reviewWindow, uint32 cooldown, uint128 reviewDeposit, uint16 voiceQuorumBps);
    event RewardsSet(address rewards);
    event GovernanceProposed(address indexed next);
    event GovernanceSet(address indexed previous, address indexed next);

    error NotGovernance();
    error NotSteward();
    error NotReviewer();
    error NotAuthor();
    error NoVoice();
    error Paused(uint256 until);
    error BadTrack();
    error BadTier();
    error BadText();
    error TooLong(uint256 max);
    error TooSoon(uint256 nextAt);
    error TooManyInReview();
    error UnknownProposal();
    error WrongStage();
    error Closed();
    error OwnProposal();
    error TooLate();
    error BadParams();
    error ZeroAddress();
    error Stale();
    error BadRule();
    error AlreadyAppealed();
    error NotAdopted();
    error AlreadyRewarded();
    error NoChoice();
    error ReviewerCannotVote();
    error NotEnoughGas();
    error NoRewards();
    error NothingPaid();
    error StewardNamedByGovernance();

    constructor(
        IVoice voice_,
        IVoiceRewards rewards_,
        address governance_,
        address steward_,
        address reviewer_,
        uint32[3] memory periods_,
        uint32[3] memory quorums_,
        uint32 reviewWindow_,
        uint32 cooldown_,
        uint128 reviewDeposit_,
        uint16 voiceQuorumBps_,
        address[] memory nodes_
    ) SignedActions("DRIVE 369 DAO", "1") {
        if (address(voice_) == address(0) || governance_ == address(0) || steward_ == address(0) || reviewer_ == address(0)) revert ZeroAddress();
        voice = voice_;
        rewards = rewards_;
        governance = governance_;
        steward = steward_;
        reviewer = reviewer_;
        _setParams(periods_, quorums_, reviewWindow_, cooldown_, reviewDeposit_, voiceQuorumBps_);
        emit GovernanceSet(address(0), governance_);
        emit StewardSet(address(0), steward_);
        emit ReviewerSet(reviewer_);
        for (uint256 i = 0; i < nodes_.length; i++) {
            if (nodes_[i] == address(0)) revert ZeroAddress();
            _setNode(nodes_[i], true);
        }
    }

    /// @notice The shortest clock a track allows: protocol, tokenomics and safety are Major; airdrops Medium.
    function minTier(uint8 track) public pure returns (uint8) {
        if (track >= TRACKS) revert BadTrack();
        if (track <= 2) return 2;
        if (track == 3) return 1;
        return 0;
    }

    // ── authors: directly (allowlisted senders) or by a signature from their own wallet ───────────────────────

    function propose(uint8 track, uint8 tier, string calldata title, string calldata body, string calldata link) external returns (uint256) {
        return _propose(msg.sender, track, tier, title, body, link);
    }

    function proposeSigned(address author, uint8 track, uint8 tier, string calldata title, string calldata body, string calldata link, uint256 chain, uint256 nonce, uint256 deadline, bytes calldata sig) external returns (uint256) {
        _signed(author, keccak256(abi.encode(PROPOSE_TYPEHASH, author, track, tier, keccak256(bytes(title)), keccak256(bytes(body)), keccak256(bytes(link)), chain, nonce, deadline)), chain, nonce, deadline, sig);
        return _propose(author, track, tier, title, body, link);
    }

    function resubmit(uint256 id, uint8 tier, string calldata title, string calldata body, string calldata link) external {
        _resubmit(msg.sender, id, tier, title, body, link);
    }

    function resubmitSigned(address author, uint256 id, uint8 tier, string calldata title, string calldata body, string calldata link, uint256 chain, uint256 nonce, uint256 deadline, bytes calldata sig) external {
        _signed(author, keccak256(abi.encode(RESUBMIT_TYPEHASH, author, id, tier, keccak256(bytes(title)), keccak256(bytes(body)), keccak256(bytes(link)), chain, nonce, deadline)), chain, nonce, deadline, sig);
        _resubmit(author, id, tier, title, body, link);
    }

    function withdraw(uint256 id) external {
        _withdraw(msg.sender, id);
    }

    function withdrawSigned(address author, uint256 id, uint256 chain, uint256 nonce, uint256 deadline, bytes calldata sig) external {
        _signed(author, keccak256(abi.encode(WITHDRAW_TYPEHASH, author, id, chain, nonce, deadline)), chain, nonce, deadline, sig);
        _withdraw(author, id);
    }

    function appeal(uint256 id) external {
        _appeal(msg.sender, id);
    }

    function appealSigned(address author, uint256 id, uint256 chain, uint256 nonce, uint256 deadline, bytes calldata sig) external {
        _signed(author, keccak256(abi.encode(APPEAL_TYPEHASH, author, id, chain, nonce, deadline)), chain, nonce, deadline, sig);
        _appeal(author, id);
    }

    function _propose(address author, uint8 track, uint8 tier, string calldata title, string calldata body, string calldata link) private returns (uint256 id) {
        if (!hasVoice(author)) revert NoVoice();
        if (block.timestamp < pausedUntil[author]) revert Paused(pausedUntil[author]);
        if (tier >= TIERS) revert BadTier();
        if (tier < minTier(track)) revert BadTier();
        uint256 next = uint256(lastProposal[author]) + cooldown;
        if (lastProposal[author] != 0 && block.timestamp < next) revert TooSoon(next);
        if (inReview[author] >= REVIEWS_OPEN_MAX) revert TooManyInReview();
        _checkText(title, body, link);

        id = _entries.length;
        Entry storage e = _entries.push();
        e.author = author;
        e.posted = uint40(block.timestamp);
        e.track = track;
        e.tier = tier;
        e.stage = Stage.Review;
        e.title = title;
        e.body = body;
        e.link = link;
        lastProposal[author] = uint40(block.timestamp);
        inReview[author] += 1;
        _takeDeposit(e);
        emit Proposed(id, author, track, tier, title);
    }

    /// @dev A returned proposal, edited, goes back to review with a fresh deposit (the first came back on return).
    function _resubmit(address author, uint256 id, uint8 tier, string calldata title, string calldata body, string calldata link) private {
        Entry storage e = _entry(id);
        if (author != e.author) revert NotAuthor();
        if (e.stage != Stage.Returned) revert WrongStage();
        if (!hasVoice(author)) revert NoVoice();
        if (block.timestamp < pausedUntil[author]) revert Paused(pausedUntil[author]);
        uint256 next = uint256(lastProposal[author]) + cooldown;
        if (lastProposal[author] != 0 && block.timestamp < next) revert TooSoon(next);
        if (tier >= TIERS || tier < minTier(e.track)) revert BadTier();
        if (inReview[author] >= REVIEWS_OPEN_MAX) revert TooManyInReview();
        _checkText(title, body, link);
        e.tier = tier;
        e.title = title;
        e.body = body;
        e.link = link;
        e.posted = uint40(block.timestamp);
        e.verdictHash = bytes32(0);
        e.appealed = false;
        e.stage = Stage.Review;
        lastProposal[author] = uint40(block.timestamp);
        inReview[author] += 1;
        _takeDeposit(e);
        emit Resubmitted(id);
    }

    /// @dev Withdraw a proposal still in review or returned; the deposit comes back.
    function _withdraw(address author, uint256 id) private {
        Entry storage e = _entry(id);
        if (author != e.author) revert NotAuthor();
        if (e.stage == Stage.Review) inReview[e.author] -= 1;
        else if (e.stage != Stage.Returned) revert WrongStage();
        e.stage = Stage.Withdrawn;
        _refund(e);
        emit Withdrawn(id);
    }

    /// @dev Ask people to look again at a returned proposal, once, within 7 days of the verdict. An appealed proposal
    ///      can be opened or returned by the steward, never refused: asking for a second look is never a strike.
    function _appeal(address author, uint256 id) private {
        Entry storage e = _entry(id);
        if (author != e.author) revert NotAuthor();
        if (e.stage != Stage.Returned) revert WrongStage();
        if (e.appealed) revert AlreadyAppealed();
        if (block.timestamp > uint256(settledAt[id]) + APPEAL_WINDOW) revert TooLate();
        e.appealed = true;
        e.stage = Stage.Escalated;
        e.rule = 0;
        emit Appealed(id, author);
    }

    // ── the reviewer (the AI review service): moves a proposal out of review, nothing more ─────────────────────

    /// @notice Both AI reviewers passed it. `track` may be moved to a stricter one (its clock rises to fit).
    /// @dev `posted` names the version reviewed: a verdict on text that was since returned and resubmitted is refused.
    function verify(uint256 id, uint40 posted, uint8 track, bytes32 verdictHash, string calldata note) external {
        if (msg.sender != reviewer) revert NotReviewer();
        _checkNote(note);
        Entry storage e = _reviewing(id, posted);
        if (track >= TRACKS) revert BadTrack();
        if (track != e.track && minTier(track) <= minTier(e.track)) revert BadTrack();
        e.track = track;
        if (e.tier < minTier(track)) e.tier = minTier(track);
        e.verdictHash = verdictHash;
        inReview[e.author] -= 1;
        _open(id, e);
        emit Verified(id, track, e.tier, verdictHash, e.closes, note);
    }

    /// @notice Fixable: back to the author with reasons (under `verdictHash`). The deposit comes back; no strike.
    function returnToAuthor(uint256 id, uint40 posted, bytes32 verdictHash, string calldata note) external {
        if (msg.sender != reviewer) revert NotReviewer();
        _checkNote(note);
        Entry storage e = _reviewing(id, posted);
        e.stage = Stage.Returned;
        e.verdictHash = verdictHash;
        inReview[e.author] -= 1;
        settledAt[id] = uint40(block.timestamp);
        _refund(e);
        emit Returned(id, verdictHash, note);
    }

    /// @notice A hard rule broke (`rule` > 0), or the reviewers split (`rule` 0): the steward decides.
    function escalate(uint256 id, uint40 posted, uint8 rule, bytes32 verdictHash, string calldata note) external {
        if (msg.sender != reviewer) revert NotReviewer();
        if (rule > RULES) revert BadRule();
        _checkNote(note);
        Entry storage e = _reviewing(id, posted);
        _escalate(id, e, rule, verdictHash, note);
    }

    // ── the steward (people): decides what the AI may not ──────────────────────────────────────────────────────

    /// @notice A proposal the reviewer did not settle within `reviewWindow` goes to the steward; anyone can move it.
    function overdue(uint256 id) external {
        Entry storage e = _entry(id);
        if (e.stage != Stage.Review || block.timestamp < uint256(e.posted) + reviewWindow) revert WrongStage();
        _escalate(id, e, 0, bytes32(0), "review window passed");
    }

    /// @notice Open the vote on an escalated proposal (a reversed refusal, a split decided, an appeal granted).
    function stewardOpen(uint256 id) external {
        if (msg.sender != steward) revert NotSteward();
        _stewardOpen(id);
    }

    function _stewardOpen(uint256 id) private {
        Entry storage e = _entry(id);
        if (e.stage != Stage.Escalated) revert WrongStage();
        _refund(e);
        _open(id, e);
        emit Opened(id, steward, e.closes);
    }

    /// @notice Send an escalated proposal back to its author as fixable (no strike, deposit returned).
    function stewardReturn(uint256 id) external {
        if (msg.sender != steward) revert NotSteward();
        _stewardReturn(id);
    }

    function _stewardReturn(uint256 id) private {
        Entry storage e = _entry(id);
        if (e.stage != Stage.Escalated) revert WrongStage();
        e.stage = Stage.Returned;
        settledAt[id] = uint40(block.timestamp);
        _refund(e);
        emit Returned(id, e.verdictHash, "returned by the steward");
    }

    /// @notice Confirm a refusal: a strike for the author, the deposit stays burned. Two strikes in 90 days pause
    ///         posting for 7 days, three or more for 30. Voting is never paused.
    function confirmRefusal(uint256 id, uint8 rule) external {
        if (msg.sender != steward) revert NotSteward();
        _confirmRefusal(id, rule);
    }

    /// @notice The steward's decision, signed in the steward's own wallet (a person or a Safe owner on Base) and
    ///         submitted by the gateway: the steward needs no key on this network.
    function stewardSigned(uint8 action, uint256 id, uint8 rule, uint256 chain, uint256 nonce, uint256 deadline, bytes calldata sig) external {
        _signed(steward, keccak256(abi.encode(STEWARD_TYPEHASH, action, id, rule, chain, nonce, deadline)), chain, nonce, deadline, sig);
        if (action == 1) _stewardOpen(id);
        else if (action == 2) _stewardReturn(id);
        else if (action == 3) _confirmRefusal(id, rule);
        else revert BadParams();
    }

    function _confirmRefusal(uint256 id, uint8 rule) private {
        if (rule == 0 || rule > RULES) revert BadRule();
        Entry storage e = _entry(id);
        if (e.stage != Stage.Escalated) revert WrongStage();
        if (e.appealed) revert AlreadyAppealed();
        e.stage = Stage.Refused;
        e.rule = rule;
        settledAt[id] = uint40(block.timestamp);
        e.depositHeld = false; // burned when posted; never minted back
        uint256 n = _strike(e.author);
        uint40 until = pausedUntil[e.author];
        uint40 fresh = n >= 3 ? uint40(block.timestamp + 30 days) : (n == 2 ? uint40(block.timestamp + 7 days) : 0);
        if (fresh > until) until = fresh; // a later strike never shortens a pause already running
        pausedUntil[e.author] = until;
        emit Refused(id, steward, rule, until);
    }

    /// @notice List or unlist a network node's voting address (shown as a node; its votes never make quorum).
    /// @dev A vote that opened before this change still reads the listing as it stood then (audit C6).
    function setNode(address account, bool node) external {
        if (msg.sender != steward) revert NotSteward();
        if (account == address(0)) revert ZeroAddress();
        _setNode(account, node);
    }

    function _setNode(address account, bool node) private {
        isNode[account] = node;
        _nodeHistory[account].push(SafeCast.toUint48(block.timestamp), node ? 1 : 0);
        emit NodeSet(account, node);
    }

    /// @notice Whether `account` was listed as a node at the end of second `timepoint`.
    function isNodeAt(address account, uint256 timepoint) public view returns (bool) {
        return _nodeHistory[account].upperLookupRecent(SafeCast.toUint48(timepoint)) != 0;
    }

    /// @notice When the first vote after second `timepoint` opened (zero: none has).
    function firstOpenedAfter(uint256 timepoint) external view returns (uint40) {
        return uint40(_openings.lowerLookup(SafeCast.toUint48(timepoint + 1)));
    }

    /// @notice The first half of the governance handover: the next governance (the DAO's timelock) accepts with
    ///         `acceptGovernance`. Proposing again replaces the proposal; governance stays until the next one accepts.
    function proposeGovernance(address next) external {
        if (msg.sender != governance) revert NotGovernance();
        if (next == address(0)) revert ZeroAddress();
        pendingGovernance = next;
        emit GovernanceProposed(next);
    }

    function acceptGovernance() external {
        if (msg.sender != pendingGovernance) revert NotGovernance();
        emit GovernanceSet(governance, msg.sender);
        governance = msg.sender;
        pendingGovernance = address(0);
    }

    /// @notice The steward hands over, or governance names a new one; the next steward accepts. Once governance has named
    ///         one, only governance can name another: a steward it replaces cannot block that by proposing itself again.
    function proposeSteward(address next) external {
        bool byGovernance = msg.sender == governance;
        if (msg.sender != steward && !byGovernance) revert NotSteward();
        if (next == address(0)) revert ZeroAddress();
        if (!byGovernance && pendingStewardByGovernance) revert StewardNamedByGovernance();
        pendingSteward = next;
        pendingStewardByGovernance = byGovernance;
        emit StewardProposed(next);
    }

    function acceptStewardship() external {
        if (msg.sender != pendingSteward) revert NotSteward();
        emit StewardSet(steward, msg.sender);
        steward = msg.sender;
        pendingSteward = address(0);
        pendingStewardByGovernance = false;
    }

    /// @notice The steward can replace or pause the reviewer (zero address: everything waits for people).
    function setReviewer(address next) external {
        if (msg.sender != steward && msg.sender != governance) revert NotSteward();
        reviewer = next;
        emit ReviewerSet(next);
    }

    function setParams(
        uint32[3] calldata periods_,
        uint32[3] calldata quorums_,
        uint32 reviewWindow_,
        uint32 cooldown_,
        uint128 reviewDeposit_,
        uint16 voiceQuorumBps_
    ) external {
        if (msg.sender != governance) revert NotGovernance();
        _setParams(periods_, quorums_, reviewWindow_, cooldown_, reviewDeposit_, voiceQuorumBps_);
    }

    /// @notice Where participation rewards come from (VoiceMinter); zero turns them off.
    function setRewards(IVoiceRewards rewards_) external {
        if (msg.sender != governance) revert NotGovernance();
        if (address(rewards_) != address(0) && address(rewards_).code.length == 0) revert BadParams();
        rewards = rewards_;
        emit RewardsSet(address(rewards_));
    }

    // ── voting ───────────────────────────────────────────────────────────────────────────────────────────────

    function vote(uint256 id, Choice choice) external {
        _vote(msg.sender, id, choice);
    }

    function voteSigned(address voter, uint256 id, Choice choice, uint256 chain, uint256 nonce, uint256 deadline, bytes calldata sig) external {
        _signed(voter, keccak256(abi.encode(VOTE_TYPEHASH, voter, id, uint8(choice), chain, nonce, deadline)), chain, nonce, deadline, sig);
        _vote(voter, id, choice);
    }

    /// @notice After an adopted vote closes, its author receives the adoption reward once; anyone can call.
    /// @dev v6: a minter that pays nothing (its adoption budget spent) does not use up the claim (v4/v5 marked it paid
    ///      anyway, Slither triage 2026-12-20): the call reverts, and the author claims again once the budget is refilled.
    function claimAdopted(uint256 id) external {
        Entry storage e = _entry(id);
        if (status(id) != Status.Adopted) revert NotAdopted();
        if (e.rewarded) revert AlreadyRewarded();
        if (address(rewards) == address(0)) revert NoRewards();
        e.rewarded = true;
        if (rewards.rewardAdopted(e.author) == 0) revert NothingPaid();
    }

    function _vote(address voter, uint256 id, Choice choice) private {
        Entry storage e = _entry(id);
        if (e.stage != Stage.Voting) revert WrongStage();
        if (block.timestamp >= e.closes) revert Closed();
        if (choice == Choice.None) revert NoChoice(); // a vote can change, not be taken back
        if (voter == reviewer) revert ReviewerCannotVote();
        Choice previous = choiceOf[id][voter];
        // v6: node or person as listed the second before the vote opened (a snapshot, like the Voice it weighs)
        bool node = previous == Choice.None ? isNodeAt(voter, uint256(e.opened) - 1) : votedAsNode[id][voter];
        if ((node || isNode[voter]) && voter == e.author) revert OwnProposal();
        uint256 weight = previous == Choice.None ? (node ? 0 : voice.balanceAt(voter, uint256(e.opened) - 1)) : weightOf[id][voter];
        if (!node && previous == Choice.None && weight < MIN_VOICE) revert NoVoice();
        // the same choice again changes no tally; it only tries a failed hook again
        if (previous == choice) return _countVote(voter, id, node, e.author);
        if (previous == Choice.None) {
            votedAsNode[id][voter] = node;
            weightOf[id][voter] = weight;
        }
        Tally storage t = node ? _nodes[id] : _people[id];
        if (previous == Choice.For) t.forVotes -= 1;
        else if (previous == Choice.Against) t.against -= 1;
        else if (previous == Choice.Abstain) t.abstain -= 1;
        if (choice == Choice.For) t.forVotes += 1;
        else if (choice == Choice.Against) t.against += 1;
        else if (choice == Choice.Abstain) t.abstain += 1;
        if (!node) {
            WeightedTally storage w = _voices[id];
            if (previous == Choice.For) w.forVotes -= weight;
            else if (previous == Choice.Against) w.against -= weight;
            else if (previous == Choice.Abstain) w.abstain -= weight;
            if (choice == Choice.For) w.forVotes += weight;
            else if (choice == Choice.Against) w.against += weight;
            else if (choice == Choice.Abstain) w.abstain += weight;
        }
        choiceOf[id][voter] = choice;
        emit Voted(id, voter, node, choice, previous);
        if (!node) _lateFlip(id, e);
        _countVote(voter, id, node, e.author);
    }

    /// @dev Tells the minter about a vote, once per voter and proposal. Taking part earns a little Voice; its gas is reserved
    ///      so a submitter cannot starve it, and a hook that fails for any other reason never blocks the vote. A failed call
    ///      changed nothing at the minter, so casting any vote again (the same choice too) while the proposal is open tries
    ///      it again; a call that succeeded is never repeated.
    ///      v5: no reward and no ladder count for voting on your own proposal, nor for a node's vote (v4); v6: both still
    ///      count as activity.
    function _countVote(address voter, uint256 id, bool node, address author) private {
        if (_rewardedVote[id][voter] || address(rewards) == address(0)) return;
        _rewardedVote[id][voter] = true;
        if (gasleft() < (REWARD_GAS * 64) / 63 + 10_000) revert NotEnoughGas();
        if (!node && voter != author) {
            try rewards.rewardVote{gas: REWARD_GAS}(voter) {} catch { _rewardedVote[id][voter] = false; }
        } else {
            try rewards.touch{gas: REWARD_GAS}(voter) {} catch { _rewardedVote[id][voter] = false; }
        }
    }

    // ── reading ──────────────────────────────────────────────────────────────────────────────────────────────

    function count() external view returns (uint256) {
        return _entries.length;
    }

    function hasVoice(address account) public view returns (bool) {
        return voice.balanceOf(account) >= MIN_VOICE;
    }

    /// @notice Whether `account` counts among people on proposal `id`: at least 1 Voice the second before it opened.
    function hasVoiceOn(uint256 id, address account) public view returns (bool) {
        Entry storage e = _entry(id);
        if (e.opened == 0) return false;
        return voice.balanceAt(account, uint256(e.opened) - 1) >= MIN_VOICE;
    }

    function strikesOf(address account) public view returns (uint256 n) {
        uint40[3] storage s = _strikes[account];
        for (uint256 i = 0; i < 3; i++) if (s[i] != 0 && block.timestamp < uint256(s[i]) + STRIKE_WINDOW) n++;
    }

    function status(uint256 id) public view returns (Status) {
        Entry storage e = _entry(id);
        if (e.stage == Stage.Review) return Status.Review;
        if (e.stage == Stage.Returned) return Status.Returned;
        if (e.stage == Stage.Escalated) return Status.Escalated;
        if (e.stage == Stage.Refused) return Status.Refused;
        if (e.stage == Stage.Withdrawn) return Status.Withdrawn;
        if (block.timestamp < e.closes) return Status.Open;
        Tally memory t = _people[id];
        uint256 voices = uint256(t.forVotes) + t.against + t.abstain;
        bool people = t.forVotes > t.against && voices >= e.quorum;
        if (e.tier < 2) return people ? Status.Adopted : Status.NotAdopted;
        WeightedTally memory w = _voices[id];
        bool weighted = w.forVotes > w.against && w.forVotes + w.against + w.abstain >= e.voiceQuorum;
        return (people && weighted) ? Status.Adopted : Status.NotAdopted;
    }

    function get(uint256 id) public view returns (View memory v) {
        Entry storage e = _entry(id);
        v.id = id;
        v.author = e.author;
        v.posted = e.posted;
        v.opened = e.opened;
        v.closes = e.closes;
        v.track = e.track;
        v.tier = e.tier;
        v.extensions = e.extensions;
        v.rule = e.rule;
        v.status = status(id);
        v.people = _people[id];
        v.nodes = _nodes[id];
        v.voices = _voices[id];
        v.voiceQuorum = e.voiceQuorum;
        v.verdictHash = e.verdictHash;
        v.title = e.title;
        v.body = e.body;
        v.link = e.link;
    }

    function page(uint256 start, uint256 limit) external view returns (View[] memory list) {
        uint256 n = _entries.length;
        if (start >= n) return new View[](0);
        uint256 end = limit > n - start ? n : start + limit; // start < n: neither side can overflow
        list = new View[](end - start);
        for (uint256 i = start; i < end; i++) list[i - start] = get(i);
    }

    // ── internals ────────────────────────────────────────────────────────────────────────────────────────────

    function _entry(uint256 id) private view returns (Entry storage) {
        if (id >= _entries.length) revert UnknownProposal();
        return _entries[id];
    }

    function _reviewing(uint256 id, uint40 posted) private view returns (Entry storage e) {
        e = _entry(id);
        if (e.stage != Stage.Review) revert WrongStage();
        if (e.posted != posted) revert Stale();
    }

    function _open(uint256 id, Entry storage e) private {
        e.stage = Stage.Voting;
        e.opened = uint40(block.timestamp);
        _openings.push(uint48(block.timestamp), uint208(block.timestamp));
        e.closes = uint40(block.timestamp + periods[e.tier]);
        e.quorum = quorums[e.tier]; // fixed when the vote opens: a later setParams cannot rewrite a result
        if (e.tier == 2) e.voiceQuorum = (voice.totalSupplyAt(block.timestamp - 1) * voiceQuorumBps) / 10_000;
        settledAt[id] = uint40(block.timestamp);
        if (e.depositHeld) _refund(e);
    }

    function _escalate(uint256 id, Entry storage e, uint8 rule, bytes32 verdictHash, string memory note) private {
        e.stage = Stage.Escalated;
        e.rule = rule;
        if (verdictHash != bytes32(0)) e.verdictHash = verdictHash;
        inReview[e.author] -= 1;
        settledAt[id] = uint40(block.timestamp);
        emit Escalated(id, rule, verdictHash, note);
    }

    function _takeDeposit(Entry storage e) private {
        uint128 d = reviewDeposit;
        if (d == 0) return;
        e.deposit = d;
        e.depositHeld = true;
        voice.burn(e.author, d, DEPOSIT);
    }

    /// @dev The deposit goes back through the minter, which first pays down a debt from an unstake. A broken or missing
    ///      minter never traps a deposit or blocks a verdict: the board then returns it itself.
    function _refund(Entry storage e) private {
        if (!e.depositHeld) return;
        e.depositHeld = false;
        if (address(rewards) != address(0)) {
            try rewards.refund(e.author, e.deposit) { return; } catch {}
        }
        voice.mint(e.author, e.deposit, REFUND);
    }

    /// @dev Records a strike in the oldest slot and returns how many fall within the window.
    function _strike(address account) private returns (uint256) {
        uint40[3] storage s = _strikes[account];
        uint256 oldest = 0;
        for (uint256 i = 1; i < 3; i++) if (s[i] < s[oldest]) oldest = i;
        s[oldest] = uint40(block.timestamp);
        return strikesOf(account);
    }

    /// @dev Medium may run one extra day, Major two: when the side leading among people changes in the last day.
    function _lateFlip(uint256 id, Entry storage e) private {
        Tally memory t = _people[id];
        uint8 leader = t.forVotes > t.against ? 1 : (t.against > t.forVotes ? 2 : 0);
        if (leader == 0) return;
        uint8 before = e.lastLeader;
        e.lastLeader = leader;
        if (before == 0 || before == leader) return;
        if (block.timestamp + LATE_WINDOW < e.closes) return;
        if (e.extensions >= e.tier) return;
        e.extensions += 1;
        e.closes += uint40(EXTENSION);
        emit Extended(id, e.closes);
    }

    function _setParams(
        uint32[3] memory periods_,
        uint32[3] memory quorums_,
        uint32 reviewWindow_,
        uint32 cooldown_,
        uint128 reviewDeposit_,
        uint16 voiceQuorumBps_
    ) private {
        for (uint256 i = 0; i < 3; i++) {
            if (periods_[i] < 10 minutes || periods_[i] > 90 days) revert BadParams();
            if (i > 0 && periods_[i] < periods_[i - 1]) revert BadParams();
            if (quorums_[i] == 0 || quorums_[i] > 1_000_000) revert BadParams();
        }
        if (reviewWindow_ < 10 minutes || reviewWindow_ > 7 days) revert BadParams();
        if (cooldown_ > 30 days) revert BadParams();
        if (reviewDeposit_ > 1_000_000 ether) revert BadParams();
        if (voiceQuorumBps_ > 10_000) revert BadParams();
        periods = periods_;
        quorums = quorums_;
        reviewWindow = reviewWindow_;
        cooldown = cooldown_;
        reviewDeposit = reviewDeposit_;
        voiceQuorumBps = voiceQuorumBps_;
        emit ParamsSet(periods_, quorums_, reviewWindow_, cooldown_, reviewDeposit_, voiceQuorumBps_);
    }

    uint256 public constant NOTE_MAX = 600;

    function _checkNote(string calldata note) private pure {
        if (_chars(bytes(note), true) > NOTE_MAX) revert TooLong(NOTE_MAX);
    }

    function _checkText(string calldata title, string calldata body, string calldata link) private pure {
        uint256 t = _chars(bytes(title), false);
        if (t == 0) revert BadText();
        if (t > TITLE_MAX) revert TooLong(TITLE_MAX);
        uint256 b = _chars(bytes(body), true);
        if (b == 0) revert BadText();
        if (b > BODY_MAX) revert TooLong(BODY_MAX);
        if (_chars(bytes(link), false) > LINK_MAX) revert TooLong(LINK_MAX);
    }

    /// @dev Characters in well-formed UTF-8 (Unicode table 3-7: no stray, missing or overlong bytes, no surrogates);
    ///      refuses anything else and control characters (a newline only where `multiline`).
    function _chars(bytes memory s, bool multiline) private pure returns (uint256 n) {
        uint256 need; // continuation bytes still due
        uint8 lo = 0x80;
        uint8 hi = 0xbf;
        for (uint256 i = 0; i < s.length; i++) {
            uint8 c = uint8(s[i]);
            if (need != 0) {
                if (c < lo || c > hi) revert BadText();
                (lo, hi) = (0x80, 0xbf);
                need--;
                continue;
            }
            n++;
            if (c < 0x80) {
                if ((c < 0x20 && !(multiline && c == 0x0a)) || c == 0x7f) revert BadText();
            } else {
                if (c < 0xc2 || c > 0xf4) revert BadText();
                need = c < 0xe0 ? 1 : c < 0xf0 ? 2 : 3;
                if (c == 0xe0) lo = 0xa0;
                else if (c == 0xed) hi = 0x9f;
                else if (c == 0xf0) lo = 0x90;
                else if (c == 0xf4) hi = 0x8f;
            }
        }
        if (need != 0) revert BadText();
    }
}
