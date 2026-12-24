// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {SignedActions} from "./SignedActions.sol";

interface IVoice369 {
    function mint(address to, uint256 amount, bytes32 reason) external;
    function burn(address from, uint256 amount, bytes32 reason) external;
    function balanceOf(address account) external view returns (uint256);
}

/// @title VoiceMinter: how people earn 369 Voice
/// @notice Three sources, each with a public cap:
///         - Stake: DRIVE staked in LockStaking on Base, times its term weight. The mirror (the DAO gateway) posts each
///           account's weight with the Base block it read; the minter mints or burns the difference. Anyone can check
///           a mirrored weight against LockStaking at that block.
///         - Join: 36.9 Voice once per address, signed in the person's wallet, within the join budget.
///         - Taking part: 0.369 Voice per vote on a verified proposal (at most 3.69 a day per address and a daily cap
///           for the network), and 36.9 to the author of an adopted proposal within a budget; on the board's call.
///         When an unstake should burn more Voice than the account holds (it spent some on a review deposit), the rest
///         is a debt, paid first out of anything minted to that account later, review deposits returned included (the
///         board returns deposits through `refund`): no Voice outlives the stake behind it.
///         A mirrored weight is capped per account, so the gateway's key cannot mint without limit.
contract VoiceMinter is SignedActions {
    bytes32 public constant JOIN_TYPEHASH = keccak256("Join(address account,uint256 chain,uint256 nonce,uint256 deadline)");
    bytes32 private constant STAKE = "stake";
    bytes32 private constant JOIN = "join";
    bytes32 private constant VOTE = "vote";
    bytes32 private constant ADOPTED = "adopted";

    IVoice369 public immutable voice;
    address public admin;
    address public mirrorer;
    address public board;

    uint256 public joinAmount = 36.9 ether;
    uint256 public joinBudget;
    uint256 public voteReward = 0.369 ether;
    uint256 public dailyPerAccount = 3.69 ether;
    uint256 public dailyNetwork = 3690 ether;
    uint256 public adoptedReward = 36.9 ether;

    mapping(address => bool) public joined;
    /// @notice The stake weight last mirrored for an account (in Voice, 18 decimals).
    mapping(address => uint256) public mirrored;
    /// @notice Voice an unstake should have burned but the account no longer held; taken from its next mints.
    mapping(address => uint256) public debt;
    /// @notice The most stake weight one account can be mirrored at (testnet: 369,000 Voice, 0.1% of DRIVE).
    uint256 public mirrorCap = 369_000 ether;
    uint256 public adoptedBudget = 36_900 ether;
    uint64 public lastBaseBlock;
    mapping(address => mapping(uint256 => uint256)) public earnedOnDay;
    mapping(uint256 => uint256) public networkOnDay;

    event Joined(address indexed account, uint256 amount);
    event Mirrored(address indexed account, uint256 weight, uint64 baseBlock);
    event Rewarded(address indexed account, uint256 amount, bytes32 indexed kind);
    event DebtPaid(address indexed account, uint256 amount);
    event RolesSet(address mirrorer, address board);
    event ParamsSet(uint256 joinAmount, uint256 joinBudget, uint256 voteReward, uint256 dailyPerAccount, uint256 dailyNetwork, uint256 adoptedReward);

    error NotAdmin();
    error NotMirrorer();
    error NotBoard();
    error AlreadyJoined();
    error JoinBudgetSpent();
    error StaleBaseBlock(uint64 last);
    error LengthMismatch();
    error BadParams();
    error OverCap(uint256 cap);

    constructor(IVoice369 voice_, address admin_, address mirrorer_, uint256 joinBudget_) SignedActions("DRIVE 369 DAO", "1") {
        if (address(voice_) == address(0) || admin_ == address(0)) revert BadParams();
        voice = voice_;
        admin = admin_;
        mirrorer = mirrorer_;
        joinBudget = joinBudget_;
    }

    // ── join ─────────────────────────────────────────────────────────────────────────────────────────────────

    /// @notice A join signed by `account` in its wallet; anyone (the gateway) submits it.
    function join(address account, uint256 chain, uint256 nonce, uint256 deadline, bytes calldata sig) external {
        _signed(account, keccak256(abi.encode(JOIN_TYPEHASH, account, chain, nonce, deadline)), chain, nonce, deadline, sig);
        _join(account);
    }

    function _join(address account) private {
        if (joined[account]) revert AlreadyJoined();
        uint256 a = joinAmount;
        if (joinBudget < a) revert JoinBudgetSpent();
        joined[account] = true;
        joinBudget -= a;
        _pay(account, a, JOIN);
        emit Joined(account, a);
    }

    // ── stake mirror ─────────────────────────────────────────────────────────────────────────────────────────

    /// @notice Each account's stake weight on Base as read at `baseBlock` (never older than a block posted before; one
    ///         read may arrive in several batches). Mints the rise, burns the fall (never more than the account holds:
    ///         Voice it spent on a deposit is gone).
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

    // ── taking part (the board calls) ────────────────────────────────────────────────────────────────────────

    /// @notice 0.369 for a vote, within the day's caps; returns what was minted (0 past a cap, never a revert).
    function rewardVote(address account) external returns (uint256) {
        if (msg.sender != board) revert NotBoard();
        uint256 day = block.timestamp / 1 days;
        uint256 r = voteReward;
        if (earnedOnDay[account][day] + r > dailyPerAccount || networkOnDay[day] + r > dailyNetwork) return 0;
        earnedOnDay[account][day] += r;
        networkOnDay[day] += r;
        _pay(account, r, VOTE);
        emit Rewarded(account, r, VOTE);
        return r;
    }

    /// @notice 36.9 to an adopted proposal's author, within the adoption budget; 0 once it is spent.
    function rewardAdopted(address author) external returns (uint256) {
        if (msg.sender != board) revert NotBoard();
        uint256 r = adoptedReward;
        if (adoptedBudget < r) return 0;
        adoptedBudget -= r;
        _pay(author, r, ADOPTED);
        emit Rewarded(author, r, ADOPTED);
        return r;
    }

    /// @notice A review deposit going back to its author, less any debt from an unstake.
    function refund(address account, uint256 amount) external {
        if (msg.sender != board) revert NotBoard();
        _pay(account, amount, "refund");
    }

    /// @dev Mints `amount` to `account`, first paying down its debt.
    function _pay(address account, uint256 amount, bytes32 reason) private {
        uint256 d = debt[account];
        if (d > 0) {
            uint256 paid = d < amount ? d : amount;
            debt[account] = d - paid;
            amount -= paid;
            emit DebtPaid(account, paid);
        }
        voice.mint(account, amount, reason);
    }

    // ── admin ────────────────────────────────────────────────────────────────────────────────────────────────

    function setRoles(address mirrorer_, address board_) external {
        if (msg.sender != admin) revert NotAdmin();
        mirrorer = mirrorer_;
        board = board_;
        emit RolesSet(mirrorer_, board_);
    }

    function setCaps(uint256 mirrorCap_, uint256 adoptedBudget_) external {
        if (msg.sender != admin) revert NotAdmin();
        mirrorCap = mirrorCap_;
        adoptedBudget = adoptedBudget_;
    }

    function setParams(uint256 joinAmount_, uint256 joinBudget_, uint256 voteReward_, uint256 dailyPerAccount_, uint256 dailyNetwork_, uint256 adoptedReward_) external {
        if (msg.sender != admin) revert NotAdmin();
        if (joinAmount_ > 1000 ether || voteReward_ > dailyPerAccount_ || adoptedReward_ > 1000 ether) revert BadParams();
        joinAmount = joinAmount_;
        joinBudget = joinBudget_;
        voteReward = voteReward_;
        dailyPerAccount = dailyPerAccount_;
        dailyNetwork = dailyNetwork_;
        adoptedReward = adoptedReward_;
        emit ParamsSet(joinAmount_, joinBudget_, voteReward_, dailyPerAccount_, dailyNetwork_, adoptedReward_);
    }
}
