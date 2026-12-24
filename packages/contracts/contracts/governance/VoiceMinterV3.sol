// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {SignedActions} from "./SignedActions.sol";
import {IVoice369} from "./VoiceMinter.sol";

interface IBoardV6 {
    function steward() external view returns (address);
    function firstOpenedAfter(uint256 timepoint) external view returns (uint40);
}

/// @title VoiceMinter v3: Earned Voice with a movable admin and bounded minting (pre-audit items 11 and 14)
/// @notice Everything v2 does (design doc "Earned Voice"), with these changes:
///         - The admin moves by a two-step handover (propose, accept), meant for the DAO's TimelockController (72 h,
///           owned by the Safe). v2's admin could never be moved (audit CN1).
///         - Stake mirroring is bounded in all, not only per account (audit run-5 F4-L1): the stake-backed Voice
///           outstanding is at most `mirrorTotalCap`, and what the mirror adds in one day at most `mirrorDailyCap`. An
///           increase past a ceiling is skipped (event `MirrorSkipped`; the mirror sends it again next round) and never
///           blocks a decrease in the same call, so unstakes land (unless the steward's brake stops the whole mirror).
///         - A brake outside the timelock: the steward (people, signed in their wallet) can stop the stake mirror and
///           new joins at once, and lift that again. Votes, the ladder and sweeps go on.
///         - The Base block a mirror round names is bounded by a clock (`baseBlockLimit`): at most a day of Base blocks
///           ahead of where Base is, computed from a known Base block and its Base timestamp, so one call from a stolen
///           mirrorer key cannot name a far-future block that every honest round after it would be refused against.
///         - Joining is rate-bounded (audit CN4): at most `joinsPerDay` joins a day, and, when `joinRelayer` is set,
///           only that sender may submit them (the DAO gateway, which checks the admissions council's answer first).
///         - "90 days after a wallet's last vote" counts every first vote, the author's on its own proposal and a node's included
///           (the board's `touch` hook; audit run-5 F4-02), and the 90 days count from the first vote that opened
///           after the wallet's last activity: nothing to vote on is not dormancy, and the first vote after a quiet
///           time makes no one sweepable at once.
///         - v2's whole member state is imported once (the ladder step, votes toward it, XP, mirrored stake, debt) and
///           every imported wallet's 90-day clock starts at the import, then the import is sealed.
///         - Every admin setter emits an event, and the roles cannot be set to zero (audit CODE-1).
contract VoiceMinterV3 is SignedActions {
    bytes32 public constant JOIN_TYPEHASH = keccak256("Join(address account,uint256 chain,uint256 nonce,uint256 deadline)");
    bytes32 public constant STEP_TYPEHASH = keccak256("Step(address account,uint256 chain,uint256 nonce,uint256 deadline)");
    bytes32 public constant HOLD_TYPEHASH = keccak256("Hold(address account,bool held,uint256 chain,uint256 nonce,uint256 deadline)");
    bytes32 public constant BRAKE_TYPEHASH = keccak256("Brake(bool on,uint256 chain,uint256 nonce,uint256 deadline)");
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
    address public pendingAdmin;
    /// @dev The steward before a board is set; once it is, the board's steward (people decide in one place).
    address private _steward;
    address public mirrorer;
    address public board;
    bool public importSealed;
    /// @notice The steward's brake: no stake mirror round (up or down) and no joins while it is on.
    bool public braked;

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

    /// @notice Stake-backed Voice outstanding in all (the sum of `mirrored`), and its ceiling.
    uint256 public mirroredTotal;
    uint256 public mirrorTotalCap;
    /// @notice What the mirror may add in one day (UTC) in all, and what it added per day.
    uint256 public mirrorDailyCap;
    mapping(uint256 => uint256) public mirroredOnDay;

    /// @notice Joins a day in all; the only sender that may submit a join (zero: any allowlisted sender).
    uint256 public joinsPerDay;
    address public joinRelayer;
    mapping(uint256 => uint256) public joinsOnDay;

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

    /// @notice The Base clock that bounds `mirror`'s baseBlock: Base block `baseAnchorBlock` has the Base timestamp
    ///         `baseAnchorAt`, and Base makes `baseBlocksPerDay` blocks a day (432,000 in December 2026: one every
    ///         200 ms; it was 43,200 at 2 s). A fact about Base, not about when it was set: a setBaseClock that waits 72 h
    ///         in the timelock is still right when it executes. Set by the admin only, never by the mirror, so the bound
    ///         does not ratchet with calls. A round may name at most one day of Base blocks past the clock.
    uint64 public baseAnchorBlock;
    uint40 public baseAnchorAt;
    uint32 public baseBlocksPerDay = 432_000;

    event Joined(address indexed account, uint256 amount);
    event Stepped(address indexed account, uint8 step, uint256 amount);
    event Swept(address indexed account, uint256 burned);
    event Held(address indexed account, bool held);
    event Mirrored(address indexed account, uint256 weight, uint64 baseBlock);
    event MirrorSkipped(address indexed account, uint256 weight, uint64 baseBlock);
    event Rewarded(address indexed account, uint256 amount, bytes32 indexed kind);
    event DebtPaid(address indexed account, uint256 amount);
    event Imported(uint256 accounts, uint64 baseBlock);
    event ImportSealed();
    event Touched(address indexed account);
    event Braked(bool on, address indexed by);
    event AdminProposed(address indexed next);
    event AdminSet(address indexed previous, address indexed next);
    event RolesSet(address mirrorer, address board, address steward);
    event BudgetsSet(uint256 joinBudget, uint256 adoptedBudget, uint256 mirrorCap, uint256 dailyNetwork, uint256 ladderBudget);
    event AmountsSet(uint256 welcome, uint256 step2, uint256 step3, uint256 voteReward, uint256 dailyPerAccount, uint256 adoptedReward);
    event MirrorCapsSet(uint256 total, uint256 daily);
    event JoinRulesSet(address relayer, uint256 perDay);
    event BaseClockSet(uint64 anchorBlock, uint40 anchorTime, uint256 blocksPerDay);

    error NotAdmin();
    error NotMirrorer();
    error NotBoard();
    error NotRelayer();
    error AlreadyJoined();
    error NotJoined();
    error JoinBudgetSpent();
    error JoinsToday(uint256 max);
    error IsBraked();
    error StaleBaseBlock(uint64 last);
    error BaseBlockAhead(uint256 limit);
    error LengthMismatch();
    error BadParams();
    error OnHold();
    error Dormant();
    error LadderDone();
    error NeedVotes(uint256 have, uint256 need);
    error TooSoon(uint256 at);
    error NotDormantYet(uint256 at);
    error NothingToVoteOn();
    error ImportSealedAlready();
    error LadderBudgetSpent();

    constructor(
        IVoice369 voice_, address admin_, address steward_, address mirrorer_, uint256 joinBudget_,
        uint256 mirrorTotalCap_, uint256 mirrorDailyCap_, uint256 joinsPerDay_
    ) SignedActions("DRIVE 369 DAO", "1") {
        if (address(voice_) == address(0) || admin_ == address(0) || steward_ == address(0) || mirrorer_ == address(0)) revert BadParams();
        voice = voice_;
        admin = admin_;
        _steward = steward_;
        mirrorer = mirrorer_;
        joinBudget = joinBudget_;
        mirrorTotalCap = mirrorTotalCap_;
        mirrorDailyCap = mirrorDailyCap_;
        joinsPerDay = joinsPerDay_;
        baseAnchorAt = uint40(block.timestamp); // block 0 "now" until setBaseClock names a real Base block (the switch does)
        emit AdminSet(address(0), admin_);
        emit MirrorCapsSet(mirrorTotalCap_, mirrorDailyCap_);
        emit JoinRulesSet(address(0), joinsPerDay_);
    }

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAdmin();
        _;
    }

    // ── welcome and the ladder (signed by the person) ────────────────────────────────────────────────────────────

    /// @notice The welcome, signed by the joining wallet. Bounded per day, and only from `joinRelayer` when it is set.
    function join(address account, uint256 chain, uint256 nonce, uint256 deadline, bytes calldata sig) external {
        if (joinRelayer != address(0) && msg.sender != joinRelayer) revert NotRelayer();
        if (braked) revert IsBraked();
        _signed(account, keccak256(abi.encode(JOIN_TYPEHASH, account, chain, nonce, deadline)), chain, nonce, deadline, sig);
        Member storage m = members[account];
        if (m.joined) revert AlreadyJoined();
        uint256 day = block.timestamp / 1 days;
        if (joinsOnDay[day] >= joinsPerDay) revert JoinsToday(joinsPerDay);
        joinsOnDay[day] += 1;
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

    /// @notice 90 days after the first vote a wallet missed (the first to open after its last activity), its Voice
    ///         above the stake-backed part is burned and its ladder closes until it votes again. Anyone can call it. It
    ///         refuses before that, and while the board has opened no vote since the wallet's last activity (or cannot
    ///         say: a broken board sweeps no one).
    function sweep(address account) external {
        Member storage m = members[account];
        uint256 at = uint256(m.lastActive) + DORMANT_AFTER;
        if (m.lastActive == 0 || block.timestamp < at) revert NotDormantYet(at);
        uint256 missed = _firstOpenedAfter(m.lastActive);
        if (missed <= m.lastActive) revert NothingToVoteOn();
        at = missed + DORMANT_AFTER;
        if (block.timestamp < at) revert NotDormantYet(at);
        uint256 have = voice.balanceOf(account);
        uint256 backed = mirrored[account];
        uint256 burn = have > backed ? have - backed : 0;
        m.dormant = true;
        if (burn > 0) voice.burn(account, burn, SWEEP);
        emit Swept(account, burn);
    }

    function _firstOpenedAfter(uint256 timepoint) private view returns (uint256) {
        if (board == address(0)) return 0;
        try IBoardV6(board).firstOpenedAfter(timepoint) returns (uint40 t) { return t; } catch { return 0; }
    }

    // ── the steward (people) ─────────────────────────────────────────────────────────────────────────────────────

    /// @notice Hold or release a wallet's next ladder steps, signed in the steward's own wallet.
    function hold(address account, bool held, uint256 chain, uint256 nonce, uint256 deadline, bytes calldata sig) external {
        _signed(steward(), keccak256(abi.encode(HOLD_TYPEHASH, account, held, chain, nonce, deadline)), chain, nonce, deadline, sig);
        members[account].held = held;
        emit Held(account, held);
    }

    /// @notice The brake, signed in the steward's own wallet: on, no mirror round and no joins; off again.
    ///         It acts at once, so a stolen mirrorer or relayer key can be stopped without waiting for the timelock.
    function brake(bool on, uint256 chain, uint256 nonce, uint256 deadline, bytes calldata sig) external {
        address s = steward();
        _signed(s, keccak256(abi.encode(BRAKE_TYPEHASH, on, chain, nonce, deadline)), chain, nonce, deadline, sig);
        braked = on;
        emit Braked(on, s);
    }

    /// @notice The steward who holds ladder steps: the board's own steward once a board is set.
    function steward() public view returns (address) {
        if (board != address(0)) {
            try IBoardV6(board).steward() returns (address s) { if (s != address(0)) return s; } catch {}
        }
        return _steward;
    }

    // ── stake mirror (its own key: docs/ops/DAO-MIRROR-KEY.md) ───────────────────────────────────────────────────

    /// @notice Mirrors stake weights read from Base. Decreases apply; an increase past the per-account, total or daily
    ///         ceiling is skipped (event MirrorSkipped) and sent again by the next round.
    ///         While the steward's brake is on, the whole call is refused, decreases included: the brake is pulled when
    ///         the mirrorer key is in doubt, and then a "decrease" is as untrustworthy as an increase (a stolen key could
    ///         burn every staker's Voice). Weights are absolute, so the first round after the brake is lifted applies
    ///         every unstake that happened meanwhile; until then an unstaked wallet keeps its stake-backed Voice.
    ///         The brake is checked before anything else, the Base block next: never older than the last round's, and
    ///         never past `baseBlockLimit()`.
    function mirror(address[] calldata accounts, uint256[] calldata weights, uint64 baseBlock) external {
        if (msg.sender != mirrorer) revert NotMirrorer();
        if (braked) revert IsBraked();
        if (accounts.length != weights.length) revert LengthMismatch();
        if (baseBlock < lastBaseBlock) revert StaleBaseBlock(lastBaseBlock);
        uint256 limit = baseBlockLimit();
        if (baseBlock > limit) revert BaseBlockAhead(limit);
        lastBaseBlock = baseBlock;
        uint256 day = block.timestamp / 1 days;
        for (uint256 i = 0; i < accounts.length; i++) {
            address a = accounts[i];
            uint256 was = mirrored[a];
            uint256 now_ = weights[i];
            if (now_ == was) continue;
            if (now_ > was) {
                uint256 rise = now_ - was;
                if (now_ > mirrorCap || mirroredTotal + rise > mirrorTotalCap || mirroredOnDay[day] + rise > mirrorDailyCap) {
                    emit MirrorSkipped(a, now_, baseBlock);
                    continue;
                }
                mirroredOnDay[day] += rise;
                mirroredTotal += rise;
                mirrored[a] = now_;
                _pay(a, rise, STAKE);
            } else {
                uint256 fall = was - now_;
                mirroredTotal -= fall; // never underflows: the total is the sum of every account's mirrored
                mirrored[a] = now_;
                uint256 have = voice.balanceOf(a);
                uint256 burned = fall < have ? fall : have;
                voice.burn(a, burned, STAKE);
                if (burned < fall) debt[a] += fall - burned;
            }
            emit Mirrored(a, now_, baseBlock);
        }
    }

    /// @notice The highest Base block a mirror round may name now: where the clock says Base is, plus a day of blocks.
    function baseBlockLimit() public view returns (uint256) {
        uint256 elapsed = block.timestamp > baseAnchorAt ? block.timestamp - baseAnchorAt : 0;
        return uint256(baseAnchorBlock) + (elapsed + 1 days) * baseBlocksPerDay / 1 days;
    }

    // ── the board's hooks ────────────────────────────────────────────────────────────────────────────────────────

    /// @notice A first vote on a verified proposal by someone other than its author: it counts toward the next ladder
    ///         step and as XP, wakes a dormant wallet, and pays 0.369 within the day's caps (0 past a cap, never a revert).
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

    /// @notice A first vote that earns nothing (the author's on its own proposal, or a node's) still counts as
    ///         activity: it moves the 90-day clock and wakes a dormant wallet (audit run-5 F4-02). No Voice, no ladder count.
    function touch(address account) external {
        if (msg.sender != board) revert NotBoard();
        Member storage m = members[account];
        m.lastActive = uint40(block.timestamp);
        m.dormant = false;
        emit Touched(account);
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

    // ── admin (the DAO's timelock once handed over): the one-time import from v2, roles and budgets ─────────────────

    /// @notice Copies v2's state for these accounts (no Voice is minted: they already hold it). Every imported wallet's
    ///         90-day clock starts now: wallets that voted only where no hook reached (the founding kernel, an author's
    ///         own proposal on board v5) are not swept for v2's blind spot. A wallet v2 already swept stays dormant.
    function importFromV2(address[] calldata accounts, Member[] calldata ms, uint256[] calldata mirroredV2, uint256[] calldata debtV2, uint64 baseBlock) external onlyAdmin {
        if (importSealed) revert ImportSealedAlready();
        if (accounts.length != ms.length || accounts.length != mirroredV2.length || accounts.length != debtV2.length) revert LengthMismatch();
        for (uint256 i = 0; i < accounts.length; i++) {
            address a = accounts[i];
            // an account imported twice is counted once in the total
            mirroredTotal = mirroredTotal - mirrored[a] + mirroredV2[i];
            mirrored[a] = mirroredV2[i];
            debt[a] = debtV2[i];
            // the clock restarts, but a wallet v2 swept stays swept: its ladder reopens only when it votes again
            Member memory m = ms[i];
            m.lastActive = uint40(block.timestamp);
            members[a] = m;
            if (mirroredV2[i] > 0) emit Mirrored(a, mirroredV2[i], baseBlock); // findable from events later
        }
        if (baseBlock > lastBaseBlock) lastBaseBlock = baseBlock;
        emit Imported(accounts.length, baseBlock);
    }

    function sealImport() external onlyAdmin {
        importSealed = true;
        emit ImportSealed();
    }

    /// @notice The first half of the handover: the next admin (the DAO's timelock) accepts with `acceptAdmin`.
    ///         Proposing again replaces the proposal; the current admin stays until the next one accepts.
    function proposeAdmin(address next) external onlyAdmin {
        if (next == address(0)) revert BadParams();
        pendingAdmin = next;
        emit AdminProposed(next);
    }

    function acceptAdmin() external {
        if (msg.sender != pendingAdmin) revert NotAdmin();
        emit AdminSet(admin, msg.sender);
        admin = msg.sender;
        pendingAdmin = address(0);
    }

    function setRoles(address mirrorer_, address board_, address steward_) external onlyAdmin {
        if (mirrorer_ == address(0) || board_ == address(0) || steward_ == address(0)) revert BadParams();
        if (board_.code.length == 0) revert BadParams(); // steward() asks the board: an address without code would break it
        mirrorer = mirrorer_;
        board = board_;
        _steward = steward_;
        emit RolesSet(mirrorer_, board_, steward_);
    }

    function setBudgets(uint256 joinBudget_, uint256 adoptedBudget_, uint256 mirrorCap_, uint256 dailyNetwork_, uint256 ladderBudget_) external onlyAdmin {
        joinBudget = joinBudget_;
        adoptedBudget = adoptedBudget_;
        mirrorCap = mirrorCap_;
        dailyNetwork = dailyNetwork_;
        ladderBudget = ladderBudget_;
        emit BudgetsSet(joinBudget_, adoptedBudget_, mirrorCap_, dailyNetwork_, ladderBudget_);
    }

    function setAmounts(uint256 welcome_, uint256 step2_, uint256 step3_, uint256 voteReward_, uint256 dailyPerAccount_, uint256 adoptedReward_) external onlyAdmin {
        if (welcome_ > 100 ether || step2_ > 100 ether || step3_ > 100 ether || voteReward_ > 100 ether || voteReward_ > dailyPerAccount_ || adoptedReward_ > 1000 ether) revert BadParams();
        // a day's rewards are counted in thousandths of a Voice: a finer reward would be paid but not counted in full
        if (voteReward_ % 1e15 != 0) revert BadParams();
        welcome = welcome_;
        steps = [step2_, step3_];
        voteReward = voteReward_;
        dailyPerAccount = dailyPerAccount_;
        adoptedReward = adoptedReward_;
        emit AmountsSet(welcome_, step2_, step3_, voteReward_, dailyPerAccount_, adoptedReward_);
    }

    /// @notice The mirror's ceilings in all: stake-backed Voice outstanding, and what may be added in one day.
    function setMirrorCaps(uint256 total, uint256 daily) external onlyAdmin {
        mirrorTotalCap = total;
        mirrorDailyCap = daily;
        emit MirrorCapsSet(total, daily);
    }

    /// @notice Sets the Base clock from a Base block, its Base timestamp and Base's blocks a day (read from Base when
    ///         the call is made: the pack does). Also the way back from a poisoned round: the last Base block becomes
    ///         `anchorBlock`, a block Base has passed, so a round a stolen key sent ahead of Base is forgotten. And the
    ///         step when Base changes its block time. Through the timelock once handed over, so in public view.
    function setBaseClock(uint64 anchorBlock, uint40 anchorTime, uint32 blocksPerDay) external onlyAdmin {
        // at most 100 blocks a second; a timestamp Base cannot have reached yet is refused
        if (blocksPerDay == 0 || blocksPerDay > 8_640_000 || anchorTime > block.timestamp + 1 hours) revert BadParams();
        baseAnchorBlock = anchorBlock;
        baseAnchorAt = anchorTime;
        baseBlocksPerDay = blocksPerDay;
        lastBaseBlock = anchorBlock;
        emit BaseClockSet(anchorBlock, anchorTime, blocksPerDay);
    }

    /// @notice Who may submit joins (zero: any sender the network allows) and how many a day.
    function setJoinRules(address relayer, uint256 perDay) external onlyAdmin {
        joinRelayer = relayer;
        joinsPerDay = perDay;
        emit JoinRulesSet(relayer, perDay);
    }
}
