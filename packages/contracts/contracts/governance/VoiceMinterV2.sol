// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {SignedActions} from "./SignedActions.sol";
import {IVoice369} from "./VoiceMinter.sol";

interface IBoardSteward {
    function steward() external view returns (address);
}

/// @title VoiceMinter v2: Earned Voice (design doc "Earned Voice — proof of participation for 369 Voice")
/// @notice Voice is earned by taking part, not handed out on arrival:
///         - Welcome: 3.69 Voice on join (signed by the joining wallet), enough to vote, not to propose.
///         - Ladder: 6.9, then 9.69 Voice, each claimed by the person (signed) after 3 first votes on 3 different
///           verified proposals and at least 7 days since the previous step. The board's vote hook counts the votes.
///         - Taking part: 0.369 per first vote on a proposal (daily caps), 36.9 for an adopted proposal (a budget).
///         - Use it or lose it: 90 days after a wallet's last vote, anyone can `sweep` it. Its Voice above the
///           stake-backed part is burned and its ladder closes until it votes again (which needs Voice: stake).
///         - Stake: mirrored from Base LockStaking as in v1 (capped, with a debt when an unstake cannot burn in full).
///           Stake-backed Voice is never swept.
///         - The steward (people, signed in their wallet) can hold a wallet's next ladder steps while a flag is looked
///           at; holding never removes Voice and never stops voting.
///         v1's mirrored stake, debts and joins are imported once by the admin, then the import is sealed.
contract VoiceMinterV2 is SignedActions {
    bytes32 public constant JOIN_TYPEHASH = keccak256("Join(address account,uint256 chain,uint256 nonce,uint256 deadline)");
    bytes32 public constant STEP_TYPEHASH = keccak256("Step(address account,uint256 chain,uint256 nonce,uint256 deadline)");
    bytes32 public constant HOLD_TYPEHASH = keccak256("Hold(address account,bool held,uint256 chain,uint256 nonce,uint256 deadline)");
    bytes32 private constant STAKE = "stake";
    bytes32 private constant JOIN = "join";
    bytes32 private constant STEP = "step";
    bytes32 private constant VOTE = "vote";
    bytes32 private constant ADOPTED = "adopted";
    bytes32 private constant SWEEP = "sweep";

    uint256 public constant VOTES_PER_STEP = 3;
    uint256 public constant STEP_WAIT = 7 days;
    uint256 public constant DORMANT_AFTER = 90 days;

    IVoice369 public immutable voice;
    address public admin;
    /// @dev The steward before a board is set; once it is, the board's steward (people decide in one place).
    address private _steward;
    address public mirrorer;
    address public board;
    bool public importSealed;

    uint256 public welcome = 3.69 ether;
    uint256[2] public steps = [uint256(6.9 ether), 9.69 ether];
    uint256 public joinBudget;
    uint256 public voteReward = 0.369 ether;
    uint256 public dailyPerAccount = 3.69 ether;
    uint256 public dailyNetwork = 3690 ether;
    uint256 public adoptedReward = 36.9 ether;
    uint256 public adoptedBudget = 36_900 ether;
    uint256 public mirrorCap = 369_000 ether;
    /// @notice What the ladder's steps may still mint in all (imported members are not counted against it).
    uint256 public ladderBudget = 369_000 ether;

    struct Member {
        bool joined;
        bool held;
        bool dormant;
        uint8 step; // 0 not joined, 1 welcomed, 2 and 3 the ladder's steps
        uint16 votesSinceStep;
        uint40 stepAt;
        uint40 lastActive;
        uint32 xpVotes;
        uint32 xpAdopted;
        // the day's participation, in the same storage slot (a vote writes one slot, so its reward fits its gas)
        uint32 rewardDay;
        uint32 rewardMilli; // Voice earned that day, in thousandths
    }

    mapping(address => Member) public members;
    mapping(address => uint256) public mirrored;
    mapping(address => uint256) public debt;
    uint64 public lastBaseBlock;
    mapping(uint256 => uint256) public networkOnDay;

    event Joined(address indexed account, uint256 amount);
    event Stepped(address indexed account, uint8 step, uint256 amount);
    event Swept(address indexed account, uint256 burned);
    event Held(address indexed account, bool held);
    event Mirrored(address indexed account, uint256 weight, uint64 baseBlock);
    event Rewarded(address indexed account, uint256 amount, bytes32 indexed kind);
    event DebtPaid(address indexed account, uint256 amount);
    event Imported(uint256 accounts, uint64 baseBlock);

    error NotAdmin();
    error NotMirrorer();
    error NotBoard();
    error AlreadyJoined();
    error NotJoined();
    error JoinBudgetSpent();
    error StaleBaseBlock(uint64 last);
    error LengthMismatch();
    error BadParams();
    error OverCap(uint256 cap);
    error OnHold();
    error Dormant();
    error LadderDone();
    error NeedVotes(uint256 have, uint256 need);
    error TooSoon(uint256 at);
    error NotDormantYet(uint256 at);
    error ImportSealed();
    error LadderBudgetSpent();

    constructor(IVoice369 voice_, address admin_, address steward_, address mirrorer_, uint256 joinBudget_) SignedActions("DRIVE 369 DAO", "1") {
        if (address(voice_) == address(0) || admin_ == address(0) || steward_ == address(0)) revert BadParams();
        voice = voice_;
        admin = admin_;
        _steward = steward_;
        mirrorer = mirrorer_;
        joinBudget = joinBudget_;
    }

    // ── welcome and the ladder (signed by the person) ────────────────────────────────────────────────────────────

    function join(address account, uint256 chain, uint256 nonce, uint256 deadline, bytes calldata sig) external {
        _signed(account, keccak256(abi.encode(JOIN_TYPEHASH, account, chain, nonce, deadline)), chain, nonce, deadline, sig);
        Member storage m = members[account];
        if (m.joined) revert AlreadyJoined();
        uint256 a = welcome;
        if (joinBudget < a) revert JoinBudgetSpent();
        joinBudget -= a;
        m.joined = true;
        m.step = 1;
        m.votesSinceStep = 0; // votes cast before joining do not count toward the first step
        m.stepAt = uint40(block.timestamp);
        m.lastActive = uint40(block.timestamp);
        _pay(account, a, JOIN);
        emit Joined(account, a);
    }

    /// @notice The next ladder step, once the person has voted enough since the last one and waited long enough.
    function claimStep(address account, uint256 chain, uint256 nonce, uint256 deadline, bytes calldata sig) external {
        _signed(account, keccak256(abi.encode(STEP_TYPEHASH, account, chain, nonce, deadline)), chain, nonce, deadline, sig);
        Member storage m = members[account];
        if (!m.joined) revert NotJoined();
        if (m.held) revert OnHold();
        if (m.dormant) revert Dormant();
        if (m.step >= 3) revert LadderDone();
        if (m.votesSinceStep < VOTES_PER_STEP) revert NeedVotes(m.votesSinceStep, VOTES_PER_STEP);
        uint256 at = uint256(m.stepAt) + STEP_WAIT;
        if (block.timestamp < at) revert TooSoon(at);
        uint256 a = steps[m.step - 1];
        if (ladderBudget < a) revert LadderBudgetSpent();
        ladderBudget -= a;
        m.step += 1;
        m.votesSinceStep = 0;
        m.stepAt = uint40(block.timestamp);
        _pay(account, a, STEP);
        emit Stepped(account, m.step, a);
    }

    /// @notice When a wallet's next ladder step opens: the votes it still needs and the time it can claim.
    function nextStep(address account) external view returns (uint8 step, uint256 votesNeeded, uint256 at, uint256 amount) {
        Member storage m = members[account];
        if (!m.joined || m.step >= 3) return (0, 0, 0, 0); // nothing to claim: not joined, or the ladder is done
        step = m.step + 1;
        votesNeeded = m.votesSinceStep >= VOTES_PER_STEP ? 0 : VOTES_PER_STEP - m.votesSinceStep;
        at = uint256(m.stepAt) + STEP_WAIT;
        amount = steps[m.step - 1];
    }

    // ── use it or lose it ────────────────────────────────────────────────────────────────────────────────────────

    /// @notice 90 days after a wallet's last vote, its Voice above the stake-backed part is burned and its ladder
    ///         closes until it votes again. Anyone can call it; before the deadline it refuses.
    function sweep(address account) external {
        Member storage m = members[account];
        uint256 at = uint256(m.lastActive) + DORMANT_AFTER;
        if (m.lastActive == 0 || block.timestamp < at) revert NotDormantYet(at);
        uint256 have = voice.balanceOf(account);
        uint256 backed = mirrored[account];
        uint256 burn = have > backed ? have - backed : 0;
        m.dormant = true;
        if (burn > 0) voice.burn(account, burn, SWEEP);
        emit Swept(account, burn);
    }

    // ── the steward (people) ─────────────────────────────────────────────────────────────────────────────────────

    /// @notice Hold or release a wallet's next ladder steps, signed in the steward's own wallet.
    function hold(address account, bool held, uint256 chain, uint256 nonce, uint256 deadline, bytes calldata sig) external {
        _signed(steward(), keccak256(abi.encode(HOLD_TYPEHASH, account, held, chain, nonce, deadline)), chain, nonce, deadline, sig);
        members[account].held = held;
        emit Held(account, held);
    }

    /// @notice The steward who holds ladder steps: the board's own steward once a board is set.
    function steward() public view returns (address) {
        if (board != address(0)) {
            try IBoardSteward(board).steward() returns (address s) { if (s != address(0)) return s; } catch {}
        }
        return _steward;
    }

    // ── stake mirror (the DAO gateway) ───────────────────────────────────────────────────────────────────────────

    function mirror(address[] calldata accounts, uint256[] calldata weights, uint64 baseBlock) external {
        if (msg.sender != mirrorer) revert NotMirrorer();
        if (accounts.length != weights.length) revert LengthMismatch();
        if (baseBlock < lastBaseBlock) revert StaleBaseBlock(lastBaseBlock);
        lastBaseBlock = baseBlock;
        for (uint256 i = 0; i < accounts.length; i++) {
            address a = accounts[i];
            uint256 was = mirrored[a];
            uint256 now_ = weights[i];
            if (now_ > mirrorCap) revert OverCap(mirrorCap);
            if (now_ == was) continue;
            mirrored[a] = now_;
            if (now_ > was) {
                _pay(a, now_ - was, STAKE);
            } else {
                uint256 fall = was - now_;
                uint256 have = voice.balanceOf(a);
                uint256 burned = fall < have ? fall : have;
                voice.burn(a, burned, STAKE);
                if (burned < fall) debt[a] += fall - burned;
            }
            emit Mirrored(a, now_, baseBlock);
        }
    }

    // ── the board's hooks ────────────────────────────────────────────────────────────────────────────────────────

    /// @notice A first vote on a verified proposal: it counts toward the next ladder step and as XP, wakes a dormant
    ///         wallet, and pays 0.369 within the day's caps (0 past a cap, never a revert).
    function rewardVote(address account) external returns (uint256) {
        if (msg.sender != board) revert NotBoard();
        Member storage m = members[account];
        if (m.votesSinceStep < type(uint16).max) m.votesSinceStep += 1;
        m.xpVotes += 1;
        m.lastActive = uint40(block.timestamp);
        m.dormant = false;
        uint32 day = uint32(block.timestamp / 1 days);
        if (m.rewardDay != day) { m.rewardDay = day; m.rewardMilli = 0; }
        uint256 r = voteReward;
        if (uint256(m.rewardMilli) * 1e15 + r > dailyPerAccount || networkOnDay[day] + r > dailyNetwork) return 0;
        m.rewardMilli += uint32(r / 1e15);
        networkOnDay[day] += r;
        _pay(account, r, VOTE);
        emit Rewarded(account, r, VOTE);
        return r;
    }

    function rewardAdopted(address author) external returns (uint256) {
        if (msg.sender != board) revert NotBoard();
        members[author].xpAdopted += 1;
        uint256 r = adoptedReward;
        if (adoptedBudget < r) return 0;
        adoptedBudget -= r;
        _pay(author, r, ADOPTED);
        emit Rewarded(author, r, ADOPTED);
        return r;
    }

    function refund(address account, uint256 amount) external {
        if (msg.sender != board) revert NotBoard();
        _pay(account, amount, "refund");
    }

    function _pay(address account, uint256 amount, bytes32 reason) private {
        // the 90-day clock starts with the first Voice a wallet receives, not only with its first vote
        if (members[account].lastActive == 0) members[account].lastActive = uint40(block.timestamp);
        uint256 d = debt[account];
        if (d > 0) {
            uint256 paid = d < amount ? d : amount;
            debt[account] = d - paid;
            amount -= paid;
            emit DebtPaid(account, paid);
        }
        voice.mint(account, amount, reason);
    }

    // ── admin: the one-time import from v1, roles and budgets ────────────────────────────────────────────────────

    /// @notice Copies v1's state for these accounts (no Voice is minted: they already hold it). Joined wallets count as
    ///         welcomed now; their ladder starts from here.
    function importFromV1(address[] calldata accounts, uint256[] calldata mirroredV1, uint256[] calldata debtV1, bool[] calldata joinedV1, uint64 baseBlock) external {
        if (msg.sender != admin) revert NotAdmin();
        if (importSealed) revert ImportSealed();
        if (accounts.length != mirroredV1.length || accounts.length != debtV1.length || accounts.length != joinedV1.length) revert LengthMismatch();
        for (uint256 i = 0; i < accounts.length; i++) {
            mirrored[accounts[i]] = mirroredV1[i];
            debt[accounts[i]] = debtV1[i];
            Member storage m = members[accounts[i]];
            m.lastActive = uint40(block.timestamp); // every imported wallet's 90-day clock starts now
            if (joinedV1[i]) {
                m.joined = true;
                m.step = 1;
                m.stepAt = uint40(block.timestamp);
            }
            if (mirroredV1[i] > 0) emit Mirrored(accounts[i], mirroredV1[i], baseBlock); // findable from events later
        }
        if (baseBlock > lastBaseBlock) lastBaseBlock = baseBlock;
        emit Imported(accounts.length, baseBlock);
    }

    function sealImport() external {
        if (msg.sender != admin) revert NotAdmin();
        importSealed = true;
    }

    function setRoles(address mirrorer_, address board_, address steward_) external {
        if (msg.sender != admin) revert NotAdmin();
        if (steward_ == address(0)) revert BadParams();
        mirrorer = mirrorer_;
        board = board_;
        _steward = steward_;
    }

    function setBudgets(uint256 joinBudget_, uint256 adoptedBudget_, uint256 mirrorCap_, uint256 dailyNetwork_, uint256 ladderBudget_) external {
        if (msg.sender != admin) revert NotAdmin();
        joinBudget = joinBudget_;
        adoptedBudget = adoptedBudget_;
        mirrorCap = mirrorCap_;
        dailyNetwork = dailyNetwork_;
        ladderBudget = ladderBudget_;
    }

    function setAmounts(uint256 welcome_, uint256 step2_, uint256 step3_, uint256 voteReward_, uint256 dailyPerAccount_, uint256 adoptedReward_) external {
        if (msg.sender != admin) revert NotAdmin();
        if (welcome_ > 100 ether || step2_ > 100 ether || step3_ > 100 ether || voteReward_ > dailyPerAccount_ || adoptedReward_ > 1000 ether) revert BadParams();
        welcome = welcome_;
        steps = [step2_, step3_];
        voteReward = voteReward_;
        dailyPerAccount = dailyPerAccount_;
        adoptedReward = adoptedReward_;
    }
}
