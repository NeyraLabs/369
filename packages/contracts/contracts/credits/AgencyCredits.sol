// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

/**
 * @title AgencyCredits
 * @notice Service credits for agencies on DRIVE 369 Network (the private QBFT chain, Shanghai EVM): an accounting
 * unit for storage, AI, notary and signatures, not a currency. Credits are issued only by the operator (after an agency
 * pays its invoice in rupiah, or as a trial), move only between accounts of the same agency, can be taken back by that
 * agency's admin, and are spent only by the operator's metering service, once per usage record. There is no
 * `transfer`, no `approve` and no way out of an agency, so credits cannot be sold, listed or exchanged; every issue,
 * move, use and correction is an event anyone can audit (with ERC-20 `Transfer` events beside them so indexers can
 * follow balances).
 *
 * Roles: the issuer (operator) creates agencies, names and replaces their admins, issues and, to correct a mistake,
 * revokes credits or refunds a wrong charge, and names the meter; each agency's admin invites (and withdraws invitations), removes its members and moves or takes back
 * its credits; an invited account joins only by accepting; the meter consumes credits for use. The issuer role changes
 * hands in two steps (offer, accept), and an offer can be withdrawn.
 */
contract AgencyCredits {
    /// Display name and symbol for wallets and the explorer; credits are whole units.
    string public name;
    string public symbol;
    uint8 public constant decimals = 0;

    address public issuer;
    address public pendingIssuer;
    /// The operator's metering service: the only account that can spend credits for use.
    address public meter;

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
    /// Open invitations, per agency: the account accepts one itself; each agency's admin can withdraw its own.
    mapping(bytes32 => mapping(address => bool)) public invited;
    mapping(address => uint256) public balanceOf;

    struct Charge {
        bytes32 agency;
        address account;
        uint256 amount; // what is still charged after refunds
    }

    /// Usage records already charged (account zero: never): the meter can charge each one once, whatever it retries.
    mapping(bytes32 => Charge) public charges;
    uint256 public totalSupply;

    /// ERC-20 shaped, for indexers and wallets that follow balances; there is no transfer function behind it.
    event Transfer(address indexed from, address indexed to, uint256 value);
    event AgencyCreated(bytes32 indexed agency, address indexed admin, string label);
    event AgencyAdminChanged(bytes32 indexed agency, address indexed from, address indexed to);
    event MemberInvited(bytes32 indexed agency, address indexed account);
    event InviteWithdrawn(bytes32 indexed agency, address indexed account);
    event MemberAdded(bytes32 indexed agency, address indexed account);
    event MemberRemoved(bytes32 indexed agency, address indexed account);
    event Issued(bytes32 indexed agency, address indexed to, uint256 amount, string memo);
    event Revoked(bytes32 indexed agency, address indexed from, uint256 amount, string memo);
    event Moved(bytes32 indexed agency, address indexed from, address indexed to, uint256 amount);
    event Consumed(bytes32 indexed agency, address indexed account, uint256 amount, string service, bytes32 ref);
    event Refunded(bytes32 indexed agency, address indexed to, uint256 amount, bytes32 indexed ref, string memo);
    event IssuerOffered(address indexed to);
    event IssuerChanged(address indexed from, address indexed to);
    event MeterChanged(address indexed from, address indexed to);

    error NotIssuer();
    error NotPendingIssuer();
    error NotMeter();
    error NotAgencyAdmin();
    error ZeroAddress();
    error ZeroAmount();
    error ZeroRef();
    error UnknownAgency();
    error AgencyExists();
    error AlreadyMember();
    error NotMember();
    error NotInvited();
    error OtherAgency();
    error HasCredits();
    error InsufficientCredits();
    error AdminIsMember();
    error AlreadyCharged();
    error NotCharged();
    error RoleIsMember();

    modifier onlyIssuer() {
        if (msg.sender != issuer) revert NotIssuer();
        _;
    }

    modifier onlyAdmin(bytes32 agency) {
        if (agencies[agency].admin == address(0)) revert UnknownAgency();
        if (msg.sender != agencies[agency].admin) revert NotAgencyAdmin();
        _;
    }

    constructor(string memory name_, string memory symbol_, address issuer_, address meter_) {
        if (issuer_ == address(0) || meter_ == address(0)) revert ZeroAddress();
        name = name_;
        symbol = symbol_;
        issuer = issuer_;
        meter = meter_;
        emit IssuerChanged(address(0), issuer_);
        emit MeterChanged(address(0), meter_);
    }

    // ── issuer ─────────────────────────────────────────────────────────────────────────────────────────────────────

    /// A new agency with its admin, who is its first member.
    function createAgency(bytes32 agency, address admin, string calldata label) external onlyIssuer {
        if (agency == bytes32(0)) revert UnknownAgency();
        if (admin == address(0)) revert ZeroAddress();
        if (agencies[agency].admin != address(0)) revert AgencyExists();
        if (agencyOf[admin] != bytes32(0)) revert AlreadyMember();
        agencies[agency] = Agency({admin: admin, label: label, issued: 0, consumed: 0, revoked: 0});
        _enrol(agency, admin);
        emit AgencyCreated(agency, admin, label);
    }

    /**
     * Names a new admin for an agency (a lost key, a new head of department): a member of the agency, or an account
     * in no agency, which joins it. The former admin stays a member, holding what it holds, until the new admin takes
     * its credits back and removes it.
     */
    function setAgencyAdmin(bytes32 agency, address admin) external onlyIssuer {
        Agency storage a = agencies[agency];
        if (a.admin == address(0)) revert UnknownAgency();
        if (admin == address(0)) revert ZeroAddress();
        bytes32 current = agencyOf[admin];
        if (current == bytes32(0)) _enrol(agency, admin);
        else if (current != agency) revert OtherAgency();
        emit AgencyAdminChanged(agency, a.admin, admin);
        a.admin = admin;
    }

    /// Credits into an agency account: after the agency paid its invoice, or as a trial (the memo says which).
    function issue(bytes32 agency, address to, uint256 amount, string calldata memo) external onlyIssuer {
        if (amount == 0) revert ZeroAmount();
        if (agencies[agency].admin == address(0)) revert UnknownAgency();
        if (agencyOf[to] != agency) revert NotMember();
        agencies[agency].issued += amount;
        balanceOf[to] += amount;
        totalSupply += amount;
        emit Issued(agency, to, amount, memo);
        emit Transfer(address(0), to, amount);
    }

    /**
     * Gives back credits the meter charged in error (a wrong amount, a failed job), up to what the record still holds,
     * to the account it charged, or to the agency's admin if that account has left. Use goes down; nothing is issued.
     */
    function refund(bytes32 ref, uint256 amount, string calldata memo) external onlyIssuer {
        if (amount == 0) revert ZeroAmount();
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

    /// Corrects an issue made in error (a wrong amount, a wrong agency): an explicit event, never a fake use.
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

    function setMeter(address meter_) external onlyIssuer {
        if (meter_ == address(0)) revert ZeroAddress();
        if (agencyOf[meter_] != bytes32(0) || meter_ == issuer) revert RoleIsMember();
        emit MeterChanged(meter, meter_);
        meter = meter_;
    }

    /// Offers the issuer role; offering the zero address withdraws an open offer.
    function offerIssuer(address to) external onlyIssuer {
        pendingIssuer = to;
        emit IssuerOffered(to);
    }

    function acceptIssuer() external {
        if (msg.sender != pendingIssuer || msg.sender == address(0)) revert NotPendingIssuer();
        if (agencyOf[msg.sender] != bytes32(0) || msg.sender == meter) revert RoleIsMember();
        emit IssuerChanged(issuer, msg.sender);
        issuer = msg.sender;
        pendingIssuer = address(0);
    }

    // ── agency admin ───────────────────────────────────────────────────────────────────────────────────────────────

    /// Invites an account to the agency; it joins only when it accepts, so no agency can claim someone else's account.
    function inviteMember(bytes32 agency, address account) external onlyAdmin(agency) {
        if (account == address(0)) revert ZeroAddress();
        if (agencyOf[account] != bytes32(0)) revert AlreadyMember();
        invited[agency][account] = true;
        emit MemberInvited(agency, account);
    }

    /// Withdraws this agency's open invitation (sent in error, or by a former admin).
    function withdrawInvite(bytes32 agency, address account) external onlyAdmin(agency) {
        if (!invited[agency][account]) revert NotInvited();
        delete invited[agency][account];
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
    function reclaim(bytes32 agency, address from, uint256 amount) external onlyAdmin(agency) {
        if (agencyOf[from] != agency) revert NotMember();
        _move(agency, from, msg.sender, amount);
    }

    // ── members ────────────────────────────────────────────────────────────────────────────────────────────────────

    /// Accepts an open invitation: the sender joins the agency that invited it.
    function acceptInvite(bytes32 agency) external {
        if (agency == bytes32(0) || !invited[agency][msg.sender]) revert NotInvited();
        if (agencyOf[msg.sender] != bytes32(0)) revert AlreadyMember();
        if (agencies[agency].admin == address(0)) revert UnknownAgency();
        _enrol(agency, msg.sender);
    }

    /// Moves credits to another account of the sender's own agency; never outside it.
    function move(address to, uint256 amount) external {
        bytes32 agency = agencyOf[msg.sender];
        if (agency == bytes32(0)) revert NotMember();
        if (agencyOf[to] != agency) revert OtherAgency();
        _move(agency, msg.sender, to, amount);
    }

    // ── meter ──────────────────────────────────────────────────────────────────────────────────────────────────────

    /**
     * Spends an account's credits for use of a service (`service` names it, `ref` identifies the usage record). Each
     * record is charged once: a retry after a lost receipt fails instead of charging twice.
     */
    function consume(address account, uint256 amount, string calldata service, bytes32 ref) external {
        if (msg.sender != meter) revert NotMeter();
        if (amount == 0) revert ZeroAmount();
        if (ref == bytes32(0)) revert ZeroRef();
        if (charges[ref].account != address(0)) revert AlreadyCharged();
        bytes32 agency = agencyOf[account];
        if (agency == bytes32(0)) revert NotMember();
        if (balanceOf[account] < amount) revert InsufficientCredits();
        charges[ref] = Charge({agency: agency, account: account, amount: amount});
        balanceOf[account] -= amount;
        totalSupply -= amount;
        agencies[agency].consumed += amount;
        emit Consumed(agency, account, amount, service, ref);
        emit Transfer(account, address(0), amount);
    }

    /// The operator's own roles stay outside every agency, so the issuer or meter never holds or moves credits.
    function _enrol(bytes32 agency, address account) private {
        if (account == issuer || account == meter) revert RoleIsMember();
        agencyOf[account] = agency;
        delete invited[agency][account];
        emit MemberAdded(agency, account);
    }

    function _move(bytes32 agency, address from, address to, uint256 amount) private {
        if (amount == 0) revert ZeroAmount();
        if (balanceOf[from] < amount) revert InsufficientCredits();
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Moved(agency, from, to, amount);
        emit Transfer(from, to, amount);
    }
}
