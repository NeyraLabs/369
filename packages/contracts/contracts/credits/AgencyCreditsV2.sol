// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

/**
 * @title AgencyCreditsV2
 * @notice Service credits for agencies on DRIVE 369 Network (the private QBFT chain, Shanghai EVM): an accounting
 * unit for storage, AI, notary and signatures, not a currency. As AgencyCredits (v1): credits are issued only by the
 * operator, move only between accounts of the same agency, can be taken back by that agency's admin, are spent only by
 * the operator's metering service once per usage record, and cannot be sold, listed or exchanged (no `transfer`, no
 * `approve`, no way out of an agency).
 *
 * What v2 adds, so that a stolen key or a bug cannot do lasting harm before anyone can act:
 * - Pause. The issuer or the guardian (an emergency key kept apart) stops issuing, refunding, moving, reclaiming,
 *   joining and spending at once. A guardian's pause is lifted by the guardian (whoever holds the role then), or by the
 *   issuer only `changeDelay` after it began and while no issuer handover is open, so a copied issuer key cannot undo it.
 *   The issuer's revoke still works while paused: a correction that only takes credits away.
 * - Ceilings in the contract itself: the meter spends at most `meterCap` credits per account per CAP_WINDOW, and the
 *   issuer issues and refunds at most `maxIssue` credits per ISSUE_WINDOW in all. Windows are fixed and start with their
 *   first use, so any stretch of one window's length sees at most twice the ceiling. A stolen meter key cannot empty an
 *   agency; a stolen issuer key cannot mint at will.
 * - Delayed changes. A new meter, agency admin or ceiling takes effect only `changeDelay` (at least an hour) after the
 *   issuer proposes it, a new guardian only LOST_KEY_FACTOR times that, each with an event that carries the proposed
 *   values, and only within PROPOSAL_LIFE after that. Meanwhile the issuer can cancel it and so can the guardian, except
 *   its own replacement (so a guardian gone wrong can be replaced). A change can be carried out while paused, so a stolen
 *   key is replaced without resuming.
 * - The issuer role takes both keys. Only the guardian proposes a new issuer, one handover at a time: a new proposal
 *   waits until the open one is cancelled, and cancelling an approved one spends its approval. If the issuer approved
 *   that address, the handover can be accepted `changeDelay` after the proposal and the issuer can no longer cancel it;
 *   otherwise (the issuer key is lost) only LOST_KEY_FACTOR times later, and the issuer may cancel it. While an approved
 *   handover is open the guardian cannot be replaced, and a proposed issuer can join no agency. So against a copied
 *   issuer key the guardian pauses first (no agency can be created or joined, so the safe key cannot be spoiled), the
 *   operator approves a safe key with the issuer key, the guardian proposes it, and the copy can neither stop nor
 *   outrun that, provided it has no guardian change of its own that has waited out
 *   its LOST_KEY_FACTOR delay: every proposal is public, and the operator cancels one it did not make with the issuer
 *   key. A copied guardian key alone can never take the issuer role. The limit: an issuer key stolen and no longer held
 *   by the operator vetoes every handover (the contract cannot tell it from the operator vetoing a guardian gone wrong);
 *   then the guardian keeps the contract paused, the key comes off the validators' allowlist, and the agencies' balances
 *   are carried to a new contract.
 * - An audit trail that can be filtered: a charge's usage reference is indexed, an admin's take-back has its own event,
 *   and an account has at most one open invitation, gone once it joins.
 *
 * Roles: the issuer (operator) creates agencies, issues and corrects credits and proposes changes; the guardian pauses,
 * cancels and proposes the next issuer; each agency's admin invites and removes members and moves or takes back its credits; an invited account
 * joins only by accepting, or declines; the meter consumes credits for use. The issuer role changes hands with both
 * keys (above): proposed by the guardian, approved by the issuer, accepted by the new issuer. The issuer, guardian and
 * meter are never members of an agency.
 */
contract AgencyCreditsV2 {
    string public name;
    string public symbol;
    uint8 public constant decimals = 0;
    /// The window of the meter's ceiling, and of the issuer's.
    uint256 public constant CAP_WINDOW = 1 hours;
    uint256 public constant ISSUE_WINDOW = 1 days;
    /// How long a proposed change can still be carried out after its delay.
    uint256 public constant PROPOSAL_LIFE = 7 days;
    /// The shortest delay a contract can be made with.
    uint256 public constant MIN_DELAY = 1 hours;
    /// The longest: an approved handover must be able to finish within its approval's PROPOSAL_LIFE.
    uint256 public constant MAX_DELAY = 2 days;
    /// An issuer handover the issuer did not approve (its key lost) waits this many times changeDelay.
    uint256 public constant LOST_KEY_FACTOR = 7;

    address public issuer;
    /// The one open issuer handover (zero: none), proposed by the guardian at issuerProposedAt.
    address public pendingIssuer;
    uint256 public issuerProposedAt;
    /// When the issuer approved an address as the next issuer (zero: never); an approval counts for PROPOSAL_LIFE.
    mapping(address => uint256) public issuerApprovedAt;
    /// Whether the guardian paused (not the issuer), and when: a guardian's pause outlasts the issuer.
    bool public pausedByGuardian;
    uint256 public pausedAt;
    address public guardian;
    address public meter;
    bool public paused;

    /// Credits the meter may spend per account per CAP_WINDOW, and the issuer may issue or refund per ISSUE_WINDOW in all.
    uint256 public meterCap;
    uint256 public maxIssue;
    /// How long a proposed change waits before it can be carried out.
    uint256 public immutable changeDelay;

    struct Agency {
        address admin;
        string label;
        uint256 issued;
        uint256 consumed;
        uint256 revoked;
    }

    mapping(bytes32 => Agency) public agencies;
    /// Which agency an account belongs to (zero: none). An account belongs to one agency at most.
    mapping(address => bytes32) public agencyOf;
    /// The one agency that has an open invitation for an account (zero: none).
    mapping(address => bytes32) public inviteOf;
    mapping(address => uint256) public balanceOf;

    struct Charge {
        bytes32 agency;
        address account;
        uint256 amount; // what is still charged after refunds
    }

    /// Usage records already charged (account zero: never): the meter can charge each one once, whatever it retries.
    mapping(bytes32 => Charge) public charges;
    uint256 public totalSupply;

    /// The meter's spending in the current window, per account.
    mapping(address => uint256) public capWindowStart;
    mapping(address => uint256) public capUsed;

    /// What the issuer issued in the current day.
    uint256 public issueWindowStart;
    uint256 public issuedInWindow;

    /// Proposed changes: id → the time from which it can be carried out (zero: none).
    mapping(bytes32 => uint256) public readyAt;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event AgencyCreated(bytes32 indexed agency, address indexed admin, string label);
    event AgencyAdminChanged(bytes32 indexed agency, address indexed from, address indexed to);
    event MemberInvited(bytes32 indexed agency, address indexed account);
    event InviteDeclined(bytes32 indexed agency, address indexed account);
    event InviteWithdrawn(bytes32 indexed agency, address indexed account);
    event MemberAdded(bytes32 indexed agency, address indexed account);
    event MemberRemoved(bytes32 indexed agency, address indexed account);
    event Issued(bytes32 indexed agency, address indexed to, uint256 amount, string memo);
    event Revoked(bytes32 indexed agency, address indexed from, uint256 amount, string memo);
    event Moved(bytes32 indexed agency, address indexed from, address indexed to, uint256 amount);
    event Reclaimed(bytes32 indexed agency, address indexed from, address indexed admin, uint256 amount);
    event Consumed(bytes32 indexed agency, address indexed account, bytes32 indexed ref, uint256 amount, string service);
    event Refunded(bytes32 indexed agency, address indexed to, uint256 amount, bytes32 indexed ref, string memo);
    event IssuerChanged(address indexed from, address indexed to);
    event MeterChanged(address indexed from, address indexed to);
    event GuardianChanged(address indexed from, address indexed to);
    event LimitsChanged(uint256 meterCap, uint256 maxIssue);
    event Paused(address indexed by);
    event Unpaused(address indexed by);
    event ChangeProposed(bytes32 indexed id, string what, bytes data, uint256 readyAt);
    event ChangeCancelled(bytes32 indexed id, address indexed by);
    event ChangeCarriedOut(bytes32 indexed id);

    error NotIssuer();
    error NotMeter();
    error NotGuardian();
    error NotAgencyAdmin();
    error ZeroAddress();
    error ZeroAmount();
    error ZeroRef();
    error UnknownAgency();
    error AgencyExists();
    error AlreadyMember();
    error NotMember();
    error NotInvited();
    error InvitedElsewhere();
    error OtherAgency();
    error HasCredits();
    error InsufficientCredits();
    error AdminIsMember();
    error AlreadyCharged();
    error NotCharged();
    error RoleIsMember();
    error IsPaused();
    error NotPaused();
    error OverMeterCap();
    error OverMaxIssue();
    error NotProposed();
    error TooEarly();
    error AlreadyProposed();
    error Expired();
    error BadDelay();
    error NotYours();

    modifier onlyIssuer() {
        if (msg.sender != issuer) revert NotIssuer();
        _;
    }

    modifier onlyAdmin(bytes32 agency) {
        if (agencies[agency].admin == address(0)) revert UnknownAgency();
        if (msg.sender != agencies[agency].admin) revert NotAgencyAdmin();
        _;
    }

    modifier whenNotPaused() {
        if (paused) revert IsPaused();
        _;
    }

    constructor(
        string memory name_, string memory symbol_, address issuer_, address guardian_, address meter_,
        uint256 meterCap_, uint256 maxIssue_, uint256 changeDelay_
    ) {
        if (issuer_ == address(0) || guardian_ == address(0) || meter_ == address(0)) revert ZeroAddress();
        if (issuer_ == guardian_ || issuer_ == meter_ || guardian_ == meter_) revert RoleIsMember();
        if (meterCap_ == 0 || maxIssue_ == 0) revert ZeroAmount();
        if (changeDelay_ < MIN_DELAY || changeDelay_ > MAX_DELAY) revert BadDelay();
        name = name_;
        symbol = symbol_;
        issuer = issuer_;
        guardian = guardian_;
        meter = meter_;
        meterCap = meterCap_;
        maxIssue = maxIssue_;
        changeDelay = changeDelay_;
        emit IssuerChanged(address(0), issuer_);
        emit GuardianChanged(address(0), guardian_);
        emit MeterChanged(address(0), meter_);
        emit LimitsChanged(meterCap_, maxIssue_);
    }

    // ── pause ──────────────────────────────────────────────────────────────────────────────────────────────────────

    /// Stops issuing, moving, reclaiming, joining and spending; the issuer or the guardian.
    function pause() external {
        if (msg.sender != issuer && msg.sender != guardian) revert NotGuardian();
        if (paused) revert IsPaused();
        paused = true;
        pausedByGuardian = msg.sender == guardian;
        pausedAt = block.timestamp;
        emit Paused(msg.sender);
    }

    /// Resumes: the guardian, or the issuer (a guardian's pause only changeDelay after it began, with no handover open).
    function unpause() external {
        if (!paused) revert NotPaused();
        if (msg.sender != guardian) {
            if (msg.sender != issuer) revert NotIssuer();
            if (pausedByGuardian && (block.timestamp < pausedAt + changeDelay || pendingIssuer != address(0))) revert TooEarly();
        }
        paused = false;
        pausedByGuardian = false;
        emit Unpaused(msg.sender);
    }

    // ── delayed changes ────────────────────────────────────────────────────────────────────────────────────────────

    function _propose(bytes32 id, string memory what, bytes memory data) private { _propose(id, what, data, changeDelay); }

    function _propose(bytes32 id, string memory what, bytes memory data, uint256 delay) private {
        if (readyAt[id] != 0 && block.timestamp < readyAt[id] + PROPOSAL_LIFE) revert AlreadyProposed();
        uint256 at = block.timestamp + delay;
        readyAt[id] = at;
        emit ChangeProposed(id, what, data, at);
    }

    function _carryOut(bytes32 id) private {
        uint256 at = readyAt[id];
        if (at == 0) revert NotProposed();
        if (block.timestamp < at) revert TooEarly();
        if (block.timestamp >= at + PROPOSAL_LIFE) revert Expired();
        delete readyAt[id];
        emit ChangeCarriedOut(id);
    }

    function meterChangeId(address meter_) public pure returns (bytes32) { return keccak256(abi.encode('meter', meter_)); }
    function guardianChangeId(address guardian_) public pure returns (bytes32) { return keccak256(abi.encode('guardian', guardian_)); }
    function adminChangeId(bytes32 agency, address admin) public pure returns (bytes32) { return keccak256(abi.encode('admin', agency, admin)); }
    function limitsChangeId(uint256 meterCap_, uint256 maxIssue_) public pure returns (bytes32) { return keccak256(abi.encode('limits', meterCap_, maxIssue_)); }
    function issuerChangeId(address issuer_) public pure returns (bytes32) { return keccak256(abi.encode('issuer', issuer_)); }

    /// Withdraws a proposed change before it is carried out: the issuer, or the guardian (but not its own replacement).
    function cancelChange(bytes32 id) external {
        if (msg.sender != issuer && msg.sender != guardian) revert NotGuardian();
        if (readyAt[id] == 0) revert NotProposed();
        if (msg.sender == guardian && guardianProposed[id]) revert NotYours();
        delete readyAt[id];
        emit ChangeCancelled(id, msg.sender);
    }

    /// Whether the open issuer handover was approved by the issuer (then the issuer cannot cancel it).
    function issuerHandoverApproved() public view returns (bool) {
        uint256 at = issuerApprovedAt[pendingIssuer];
        return pendingIssuer != address(0) && at != 0 && block.timestamp < at + PROPOSAL_LIFE;
    }

    /// Withdraws the open issuer handover: the guardian, or the issuer if it did not approve it.
    function cancelIssuer() external {
        if (pendingIssuer == address(0)) revert NotProposed();
        if (msg.sender != guardian) {
            if (msg.sender != issuer) revert NotGuardian();
            if (issuerHandoverApproved()) revert NotYours();
        }
        emit ChangeCancelled(issuerChangeId(pendingIssuer), msg.sender);
        delete issuerApprovedAt[pendingIssuer];
        pendingIssuer = address(0);
        issuerProposedAt = 0;
    }

    /// Ids of proposed guardian changes: the guardian cannot cancel these (the issuer can).
    mapping(bytes32 => bool) private guardianProposed;

    /// The issuer's half of a handover: this address may become the issuer if the guardian proposes it. Cannot be undone.
    function approveIssuer(address issuer_) external onlyIssuer {
        if (issuer_ == address(0)) revert ZeroAddress();
        if (agencyOf[issuer_] != bytes32(0) || issuer_ == meter || issuer_ == guardian || issuer_ == issuer) revert RoleIsMember();
        if (issuerApprovedAt[issuer_] != 0 && block.timestamp < issuerApprovedAt[issuer_] + PROPOSAL_LIFE) revert AlreadyProposed();
        issuerApprovedAt[issuer_] = block.timestamp;
        emit ChangeProposed(issuerChangeId(issuer_), 'issuer-approved', abi.encode(issuer_), 0);
    }

    /// The guardian's half: proposes the next issuer (an open handover is cancelled first, with cancelIssuer).
    function proposeIssuer(address issuer_) external {
        if (msg.sender != guardian) revert NotGuardian();
        if (issuer_ == address(0)) revert ZeroAddress();
        if (pendingIssuer != address(0)) revert AlreadyProposed();
        if (agencyOf[issuer_] != bytes32(0) || issuer_ == meter || issuer_ == guardian || issuer_ == issuer) revert RoleIsMember();
        pendingIssuer = issuer_;
        issuerProposedAt = block.timestamp;
        emit ChangeProposed(issuerChangeId(issuer_), 'issuer', abi.encode(issuer_), block.timestamp + changeDelay);
    }

    /// The new issuer takes the role: changeDelay after the proposal if the issuer approved it, else LOST_KEY_FACTOR times that.
    function acceptIssuer() external {
        if (msg.sender != pendingIssuer) revert NotProposed();
        uint256 ready = issuerProposedAt + (issuerHandoverApproved() ? changeDelay : LOST_KEY_FACTOR * changeDelay);
        if (block.timestamp < ready) revert TooEarly();
        if (block.timestamp >= ready + PROPOSAL_LIFE) revert Expired();
        if (agencyOf[msg.sender] != bytes32(0) || msg.sender == meter || msg.sender == guardian) revert RoleIsMember();
        pendingIssuer = address(0);
        issuerProposedAt = 0;
        delete issuerApprovedAt[msg.sender];
        emit ChangeCarriedOut(issuerChangeId(msg.sender));
        emit IssuerChanged(issuer, msg.sender);
        issuer = msg.sender;
    }

    function proposeMeter(address meter_) external onlyIssuer {
        if (meter_ == address(0)) revert ZeroAddress();
        _propose(meterChangeId(meter_), 'meter', abi.encode(meter_));
    }

    function setMeter(address meter_) external onlyIssuer {
        _carryOut(meterChangeId(meter_));
        if (agencyOf[meter_] != bytes32(0) || meter_ == issuer || meter_ == guardian || meter_ == pendingIssuer) revert RoleIsMember();
        emit MeterChanged(meter, meter_);
        meter = meter_;
    }

    function proposeGuardian(address guardian_) external onlyIssuer {
        if (guardian_ == address(0)) revert ZeroAddress();
        bytes32 id = guardianChangeId(guardian_);
        _propose(id, 'guardian', abi.encode(guardian_), LOST_KEY_FACTOR * changeDelay);
        guardianProposed[id] = true;
    }

    /// Carries out a guardian change; not while an issuer handover the issuer approved is open (it is the guardian's to finish).
    function setGuardian(address guardian_) external onlyIssuer {
        if (issuerHandoverApproved()) revert TooEarly();
        bytes32 id = guardianChangeId(guardian_);
        _carryOut(id);
        delete guardianProposed[id];
        if (agencyOf[guardian_] != bytes32(0) || guardian_ == issuer || guardian_ == meter || guardian_ == pendingIssuer) revert RoleIsMember();
        emit GuardianChanged(guardian, guardian_);
        guardian = guardian_;
    }

    function proposeLimits(uint256 meterCap_, uint256 maxIssue_) external onlyIssuer {
        if (meterCap_ == 0 || maxIssue_ == 0) revert ZeroAmount();
        _propose(limitsChangeId(meterCap_, maxIssue_), 'limits', abi.encode(meterCap_, maxIssue_));
    }

    function setLimits(uint256 meterCap_, uint256 maxIssue_) external onlyIssuer {
        _carryOut(limitsChangeId(meterCap_, maxIssue_));
        meterCap = meterCap_;
        maxIssue = maxIssue_;
        emit LimitsChanged(meterCap_, maxIssue_);
    }

    /// Proposes a new admin for an agency (a lost key, a new head of department).
    function proposeAgencyAdmin(bytes32 agency, address admin) external onlyIssuer {
        if (agencies[agency].admin == address(0)) revert UnknownAgency();
        if (admin == address(0)) revert ZeroAddress();
        _propose(adminChangeId(agency, admin), 'admin', abi.encode(agency, admin));
    }

    /**
     * Carries out a proposed admin change: a member of the agency, or an account in no agency, which joins it. The
     * former admin stays a member, holding what it holds, until the new admin takes its credits back and removes it.
     */
    function setAgencyAdmin(bytes32 agency, address admin) external onlyIssuer {
        _carryOut(adminChangeId(agency, admin));
        Agency storage a = agencies[agency];
        bytes32 current = agencyOf[admin];
        if (current == bytes32(0)) _enrol(agency, admin);
        else if (current != agency) revert OtherAgency();
        emit AgencyAdminChanged(agency, a.admin, admin);
        a.admin = admin;
    }

    // ── issuer ─────────────────────────────────────────────────────────────────────────────────────────────────────

    /// A new agency with its admin, who is its first member.
    function createAgency(bytes32 agency, address admin, string calldata label) external onlyIssuer whenNotPaused {
        if (agency == bytes32(0)) revert UnknownAgency();
        if (admin == address(0)) revert ZeroAddress();
        if (agencies[agency].admin != address(0)) revert AgencyExists();
        if (agencyOf[admin] != bytes32(0)) revert AlreadyMember();
        agencies[agency] = Agency({admin: admin, label: label, issued: 0, consumed: 0, revoked: 0});
        _enrol(agency, admin);
        emit AgencyCreated(agency, admin, label);
    }

    /// Credits into an agency account (after an invoice is paid, or a trial; the memo says which), at most maxIssue a day.
    function issue(bytes32 agency, address to, uint256 amount, string calldata memo) external onlyIssuer whenNotPaused {
        if (amount == 0) revert ZeroAmount();
        _countIssue(amount);
        if (agencies[agency].admin == address(0)) revert UnknownAgency();
        if (agencyOf[to] != agency) revert NotMember();
        agencies[agency].issued += amount;
        balanceOf[to] += amount;
        totalSupply += amount;
        emit Issued(agency, to, amount, memo);
        emit Transfer(address(0), to, amount);
    }

    /**
     * Gives back credits the meter charged in error, up to what the record still holds, to the account it charged, or
     * to the agency's admin if that account has left. Credits brought back count toward maxIssue like issued ones, and
     * wait while paused.
     */
    function refund(bytes32 ref, uint256 amount, string calldata memo) external onlyIssuer whenNotPaused {
        if (amount == 0) revert ZeroAmount();
        _countIssue(amount);
        Charge storage c = charges[ref];
        if (c.account == address(0)) revert NotCharged();
        if (amount > c.amount) revert InsufficientCredits();
        bytes32 agency = c.agency;
        address to = agencyOf[c.account] == agency ? c.account : agencies[agency].admin;
        c.amount -= amount;
        agencies[agency].consumed -= amount;
        balanceOf[to] += amount;
        totalSupply += amount;
        emit Refunded(agency, to, amount, ref, memo);
        emit Transfer(address(0), to, amount);
    }

    /// Corrects an issue made in error: an explicit event, never a fake use. Works while paused.
    function revoke(bytes32 agency, address from, uint256 amount, string calldata memo) external onlyIssuer {
        if (amount == 0) revert ZeroAmount();
        if (agencyOf[from] != agency || agency == bytes32(0)) revert NotMember();
        if (balanceOf[from] < amount) revert InsufficientCredits();
        balanceOf[from] -= amount;
        totalSupply -= amount;
        agencies[agency].revoked += amount;
        emit Revoked(agency, from, amount, memo);
        emit Transfer(from, address(0), amount);
    }

    // ── agency admin ───────────────────────────────────────────────────────────────────────────────────────────────

    /// Invites an account; it joins only when it accepts. One open invitation per account, from one agency.
    function inviteMember(bytes32 agency, address account) external onlyAdmin(agency) whenNotPaused {
        if (account == address(0)) revert ZeroAddress();
        if (agencyOf[account] != bytes32(0)) revert AlreadyMember();
        bytes32 open = inviteOf[account];
        if (open != bytes32(0) && open != agency) revert InvitedElsewhere();
        inviteOf[account] = agency;
        emit MemberInvited(agency, account);
    }

    /// Clears an account's open invitation, whichever agency sent it (one left open would bar every other agency).
    function clearInvite(address account) external onlyIssuer {
        bytes32 open = inviteOf[account];
        if (open == bytes32(0)) revert NotInvited();
        delete inviteOf[account];
        emit InviteWithdrawn(open, account);
    }

    /// Withdraws this agency's open invitation (sent in error, or by a former admin).
    function withdrawInvite(bytes32 agency, address account) external onlyAdmin(agency) {
        if (inviteOf[account] != agency) revert NotInvited();
        delete inviteOf[account];
        emit InviteWithdrawn(agency, account);
    }

    /// Removes a member whose credits were taken back first, so no credit is ever left outside an agency.
    function removeMember(bytes32 agency, address account) external onlyAdmin(agency) {
        if (agencyOf[account] != agency) revert NotMember();
        if (account == agencies[agency].admin) revert AdminIsMember();
        if (balanceOf[account] != 0) revert HasCredits();
        agencyOf[account] = bytes32(0);
        emit MemberRemoved(agency, account);
    }

    /// The admin takes credits back from a member of the same agency (a budget moved, a person leaving).
    function reclaim(bytes32 agency, address from, uint256 amount) external onlyAdmin(agency) whenNotPaused {
        if (agencyOf[from] != agency) revert NotMember();
        _shift(from, msg.sender, amount);
        emit Reclaimed(agency, from, msg.sender, amount);
        emit Transfer(from, msg.sender, amount);
    }

    // ── members ────────────────────────────────────────────────────────────────────────────────────────────────────

    /// Accepts the open invitation: the sender joins the agency that invited it.
    function acceptInvite(bytes32 agency) external whenNotPaused {
        if (agency == bytes32(0) || inviteOf[msg.sender] != agency) revert NotInvited();
        if (agencyOf[msg.sender] != bytes32(0)) revert AlreadyMember();
        if (agencies[agency].admin == address(0)) revert UnknownAgency();
        _enrol(agency, msg.sender);
    }

    /// Declines the open invitation.
    function declineInvite() external {
        bytes32 open = inviteOf[msg.sender];
        if (open == bytes32(0)) revert NotInvited();
        delete inviteOf[msg.sender];
        emit InviteDeclined(open, msg.sender);
    }

    /// Moves credits to another account of the sender's own agency; never outside it.
    function move(address to, uint256 amount) external whenNotPaused {
        bytes32 agency = agencyOf[msg.sender];
        if (agency == bytes32(0)) revert NotMember();
        if (agencyOf[to] != agency) revert OtherAgency();
        _shift(msg.sender, to, amount);
        emit Moved(agency, msg.sender, to, amount);
        emit Transfer(msg.sender, to, amount);
    }

    // ── meter ──────────────────────────────────────────────────────────────────────────────────────────────────────

    /**
     * Spends an account's credits for use of a service (`service` names it, `ref` identifies the usage record). Each
     * record is charged once; at most meterCap per account per CAP_WINDOW.
     */
    function consume(address account, uint256 amount, string calldata service, bytes32 ref) external whenNotPaused {
        if (msg.sender != meter) revert NotMeter();
        if (amount == 0) revert ZeroAmount();
        if (ref == bytes32(0)) revert ZeroRef();
        if (charges[ref].account != address(0)) revert AlreadyCharged();
        bytes32 agency = agencyOf[account];
        if (agency == bytes32(0)) revert NotMember();
        if (balanceOf[account] < amount) revert InsufficientCredits();
        if (block.timestamp >= capWindowStart[account] + CAP_WINDOW) {
            capWindowStart[account] = block.timestamp;
            capUsed[account] = 0;
        }
        if (capUsed[account] + amount > meterCap) revert OverMeterCap();
        capUsed[account] += amount;
        charges[ref] = Charge({agency: agency, account: account, amount: amount});
        balanceOf[account] -= amount;
        totalSupply -= amount;
        agencies[agency].consumed += amount;
        emit Consumed(agency, account, ref, amount, service);
        emit Transfer(account, address(0), amount);
    }

    /// Counts credits the issuer brings into being (issued or refunded) toward this ISSUE_WINDOW's maxIssue.
    function _countIssue(uint256 amount) private {
        if (block.timestamp >= issueWindowStart + ISSUE_WINDOW) {
            issueWindowStart = block.timestamp;
            issuedInWindow = 0;
        }
        if (issuedInWindow + amount > maxIssue) revert OverMaxIssue();
        issuedInWindow += amount;
    }

    /// The operator's own roles stay outside every agency, so they never hold or move credits.
    function _enrol(bytes32 agency, address account) private {
        if (account == issuer || account == meter || account == guardian || account == pendingIssuer) revert RoleIsMember();
        agencyOf[account] = agency;
        delete inviteOf[account];
        emit MemberAdded(agency, account);
    }

    function _shift(address from, address to, uint256 amount) private {
        if (amount == 0) revert ZeroAmount();
        if (balanceOf[from] < amount) revert InsufficientCredits();
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
    }
}
