// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { MerkleProof } from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import { ReentrancyGuardTransient } from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import { IB2BGateway } from "../../interfaces/IB2BGateway.sol";
import { IOrderFlow } from "../../interfaces/IOrderFlow.sol";
import { DateMath } from "./DateMath.sol";
import { IPayQRIntegrator } from "./IPayQRIntegrator.sol";
import { PayQROrders } from "./PayQROrders.sol";

/**
 * @title  CashbackVault
 * @notice Pays PayQR merchants 0.1%-1% USDC cashback on completed p2p.me
 *         onramp (BUY) payments. Eligibility and limits are enforced here:
 *         `_check` alone decides whether an order pays, and `claim` pays it
 *         within the limits. A rate above 0.1% comes from the root of that
 *         day, which ROLE_BOT posts.
 *
 *         Not upgradeable. The owner (team Safe) sets limits and undoes
 *         blocks, links, voids and pauses; role holders can only add them.
 *         Adding a link is not always a restriction: a new account linked
 *         under a lead that has the normal month cap (launch-listed, or past
 *         its own new-account months) moves from the new-account month cap
 *         to a share of the lead's month cap (its own 7-day wait still
 *         applies). No link lifts any group above the caps.
 *         Limit raises wait LIMIT_RAISE_DELAY, which guards against mistakes,
 *         not against a stolen owner key: `rescue`, `setLaunchList`,
 *         `setCountry`, `unblockWallet`, `restoreOrder` and `unpause` all act
 *         at once. The real backstop is keeping the vault's balance small.
 *
 *         A block or a freeze covers a whole group: if any linked account is
 *         blocked in the vault, or frozen in PayQR, none of the group is paid.
 *         A block on an LP's group also stops every order that LP completes,
 *         whichever merchant it served.
 */
contract CashbackVault is Ownable2Step, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    // ─── Constants ────────────────────────────────────────────────────

    uint256 public constant MIN_PAYMENT = 10e6;
    uint256 public constant MAX_PAYMENT = 300e6;
    uint256 public constant BASE_RATE_BPS = 10;
    uint256 public constant MAX_RATE_BPS = 100;
    uint256 public constant HOLD = 14 days;
    /// @notice How long a payment can be claimed after it unlocks.
    uint256 public constant CLAIM_WINDOW = 30 days;
    uint256 public constant NEW_ACCOUNT_WAIT = 7 days;
    uint64 public constant MIN_CLAIM = 100_000; // $0.10 in USDC (6 decimals)
    uint64 public constant MAX_CLAIM_FEE = 50_000; // $0.05
    uint64 public constant LIMIT_RAISE_DELAY = 48 hours;
    /// @notice How long after its delay a waiting raise can still be applied.
    uint64 public constant RAISE_APPLY_WINDOW = 7 days;
    /// @notice How many days ahead a day's rates can be posted: tomorrow and the day after.
    uint32 public constant MAX_POST_AHEAD_DAYS = 2;
    /// @notice Most members a group can have, besides its root.
    uint256 public constant MAX_GROUP_MEMBERS = 20;
    /// @notice Diamond order type BUY.
    uint8 public constant BUY = 0;
    /// @notice Diamond order status COMPLETED.
    uint8 public constant COMPLETED = 3;
    uint256 internal constant BPS = 10_000;

    uint8 public constant ROLE_BOT = 1;
    uint8 public constant ROLE_FRAUD = 2;
    uint8 public constant ROLE_GUARDIAN = 4;

    // ─── Types ────────────────────────────────────────────────────────

    /// @notice Why an order is, or is not, payable. Listed in the order the
    ///         checks run: the first failure wins.
    enum Reason {
        OK,
        NotPayQROrder, // not placed through the PayQR integrator (includes unknown ids)
        NotCompleted, // not COMPLETED, or completed at 0 or in the future
        NotBuy,
        OutsideProgram, // before programStart, or completed after endedAt
        NotJoined, // not joined when it completed, or still in the new-account wait (see _clockStart)
        AmountOutOfRange,
        CountryOff, // not the merchant's registered currency, or switched off
        Voided,
        LPLinked, // no LP, or the LP is the merchant, the order's user, or in the merchant's group
        LPBlocked, // the LP, or an account of its group, is blocked
        MerchantNotEligible, // not registered, or anyone in its group is frozen or blocked
        AlreadyPaid,
        OnHold,
        Expired,
        BadRate
    }

    /// @dev USDC (6 decimals), counted per payment date, never per claim date.
    struct Limits {
        uint64 dayCap; // per merchant group per UTC day
        uint64 monthCap; // per merchant group per UTC month
        uint64 newAccountMonthCap; // per merchant group per month while its account is new
        uint64 globalMonthCap; // all merchants together per UTC month
    }

    /// @dev One order in a claim: the rate for the day it completed, with its proof.
    struct ClaimItem {
        uint256 orderId;
        uint16 rateBps;
        bytes32[] proof;
    }

    /// @dev Merchant-level reads, kept across the items of one claim: for a
    ///      group of full PayQR profiles they cost far more than the order
    ///      itself, and nothing in a claim can change them. Each is made the
    ///      first time its check is reached, and for one merchant at a time:
    ///      an item of another merchant starts afresh.
    struct MerchantMemo {
        address merchant; // whose reads these are
        bool infoRead; // getMerchantInfo(merchant) below
        bytes32 currency;
        bool registered;
        bool frozen;
        bool eligibleRead; // `eligible` below
        bool eligible; // registered, not frozen, and no block or freeze in its group
    }

    // ─── Storage ──────────────────────────────────────────────────────

    address public immutable diamond;
    IERC20 public immutable usdc;
    IPayQRIntegrator public immutable integrator;
    /// @notice The integrator's UserProxy implementation, used to recompute a
    ///         payment-link proxy's CREATE2 address. Read from the Diamond
    ///         config once, at deploy: a later change to that config (a new
    ///         layout, a cleared proxyImpl, a deactivation) cannot stop or
    ///         redirect link-order payouts. If PayQR's proxies ever come from
    ///         a different (non-zero) implementation, their orders resolve to
    ///         the proxy itself and pay nothing (fails closed), so such a
    ///         change needs a vault switch, like a PayQR upgrade.
    address public immutable proxyImpl;
    uint64 public immutable programStart;

    address public gasAccount;
    uint64 public claimFee;
    bool public paused;
    uint64 public endedAt;

    Limits internal _limits;
    Limits public pendingLimits;
    uint64 public pendingEta; // 0 = nothing pending

    /// @notice Bitmask of ROLE_BOT | ROLE_FRAUD | ROLE_GUARDIAN. The owner needs none.
    mapping(address => uint8) public roles;
    mapping(address => uint64) public joinedAt;
    mapping(address => bool) public onLaunchList;
    mapping(bytes32 => bool) public countryOn;
    /// @notice Member => root of its group. 0 = not a member (a root, or alone).
    ///         Always points at a root, never at another member, so every
    ///         account of a group shares exactly one `groupKey`.
    mapping(address => address) public groupOf;
    /// @dev Root => its members (every account whose `groupOf` is the root),
    ///      in no set order; at most MAX_GROUP_MEMBERS.
    // Written through storage pointers in _addMember and _removeMember, which Slither misses.
    // slither-disable-next-line uninitialized-state
    mapping(address => address[]) private _members;
    /// @dev Member => its 1-based position in its root's `_members` (0 = none),
    ///      so it can be removed by swapping the last member into its place.
    mapping(address => uint256) private _memberPos;
    mapping(address => bool) public blocked;
    /// @notice Root => how many blocked accounts have it as their `groupKey`
    ///         (the root itself included). Kept exact by block, unblock, link
    ///         and unlink, so one read says whether anyone in a group is blocked.
    mapping(address => uint256) public blockedInGroup;
    /// @notice UTC day => Merkle root of that day's merchant rates. 0 = not posted.
    mapping(uint32 => bytes32) public rootOf;
    /// @notice Orders already paid out. Set by `claim`, never cleared.
    mapping(uint256 => bool) public paid;
    /// @notice Orders the fraud team has taken out of the program.
    mapping(uint256 => bool) public voided;
    /// @notice Paid so far (USDC, 6 decimals) by group key and UTC day of the
    ///         payment's completion, never of the claim.
    mapping(address => mapping(uint32 => uint256)) public spentDay;
    /// @notice The same by UTC month of the payment's completion.
    mapping(address => mapping(uint32 => uint256)) public spentMonth;
    /// @notice All merchants together, by UTC month of the payment's completion.
    mapping(uint32 => uint256) public spentGlobal;

    // ─── Events ───────────────────────────────────────────────────────

    event Joined(address indexed merchant, uint64 at);
    event RolesSet(address indexed who, uint8 bits);
    event LaunchListSet(address indexed account, bool on);
    event CountrySet(bytes32 indexed currency, bool on);
    event Linked(address indexed account, address indexed root);
    event Unlinked(address indexed account, address indexed oldRoot);
    event BlockedSet(address indexed wallet, bool blocked);
    event PausedSet(bool paused);
    event DayPosted(uint32 indexed day, bytes32 root);
    event LimitsSet(Limits applied);
    event LimitsProposed(Limits proposed, uint64 eta);
    event ClaimFeeSet(uint64 fee);
    event GasAccountSet(address indexed account);
    event ProgramEnded(uint64 at);
    /// @param merchant `merchantOf(orderId)`: address(0) when the order was
    ///        voided before the Diamond knew it (or it is not a PayQR order).
    event OrderVoided(uint256 indexed orderId, address indexed merchant);
    event OrderRestored(uint256 indexed orderId);
    event Rescued(address indexed token, address indexed to, uint256 amount);
    /// @param earned The order's cashback before limits.
    /// @param amountPaid What the limits left of it (0 when its limits were used up).
    event CashbackPaid(
        uint256 indexed orderId,
        address indexed merchant,
        uint16 rateBps,
        uint256 earned,
        uint256 amountPaid
    );
    /// @param total The sum of `amountPaid` over the claim, fee included.
    event Claimed(address indexed merchant, address indexed to, uint256 total, uint256 fee);

    // ─── Errors ───────────────────────────────────────────────────────

    error BadParams();
    error NotAuthorized();
    error NotEligible();
    error AlreadyJoined();
    error Paused();
    error TooEarly();
    error NothingPending();
    error FeeTooHigh();
    error AlreadyEnded();
    error RenounceDisabled();
    error DayStarted();
    error AlreadyPosted();
    error TooFarAhead();
    error AlreadyPaid();
    error NotClaimable(uint256 orderId, Reason reason);
    error NotYourOrder(uint256 orderId);
    error BadRecipient();
    error ClaimTooSmall(uint256 total);
    error HoldOver(uint256 orderId);
    error GroupFull();
    error RaiseExpired();
    error IntegratorNotActive();

    // ─── Setup ────────────────────────────────────────────────────────

    constructor(
        address diamond_,
        address usdc_,
        address integrator_,
        address owner_,
        address gasAccount_,
        uint64 programStart_
    ) Ownable(_nonZero(owner_)) {
        if (
            diamond_ == address(0) ||
            usdc_ == address(0) ||
            integrator_ == address(0) ||
            gasAccount_ == address(0) ||
            programStart_ < block.timestamp
        ) revert BadParams();
        diamond = diamond_;
        usdc = IERC20(usdc_);
        integrator = IPayQRIntegrator(integrator_);
        // Fails closed on a config it cannot read or decode. Without an
        // active integrator and its proxyImpl no link order could be resolved.
        (bool active, address impl) = PayQROrders.integratorConfig(diamond_, integrator_);
        if (!active || impl == address(0)) revert IntegratorNotActive();
        proxyImpl = impl;
        programStart = programStart_;
        gasAccount = gasAccount_;

        _limits = Limits({
            dayCap: 20e6,
            monthCap: 60e6,
            newAccountMonthCap: 10e6,
            globalMonthCap: 300e6
        });
        claimFee = 10_000; // 1 cent
        emit LimitsSet(_limits);
        emit ClaimFeeSet(10_000);
        emit GasAccountSet(gasAccount_);
    }

    /// @dev The owner passes every role check.
    modifier onlyRole(uint8 bits) {
        if (msg.sender != owner() && (roles[msg.sender] & bits) == 0) revert NotAuthorized();
        _;
    }

    // ─── Merchants ────────────────────────────────────────────────────

    /// @notice A registered, unfrozen PayQR merchant joins the program, once.
    ///         It may join before programStart, but its new-account clock
    ///         (7-day wait, new-account months) still starts at programStart.
    function join() external {
        if (paused) revert Paused();
        if (joinedAt[msg.sender] != 0) revert AlreadyJoined();
        (, , , bool isRegistered, bool isFrozen, ) = integrator.getMerchantInfo(msg.sender);
        if (!isRegistered || isFrozen) revert NotEligible();
        joinedAt[msg.sender] = uint64(block.timestamp);
        emit Joined(msg.sender, uint64(block.timestamp));
    }

    /// @notice Pays the caller's cashback on `items` (one entry per order, each
    ///         with the rate for the day its payment completed), minus the
    ///         claim fee, to `to`. Every order must pass `_check`; if any does
    ///         not, or is not the caller's, the whole claim reverts.
    ///
    ///         Each order is marked paid before the next is looked at, so an
    ///         order listed twice reverts `NotClaimable(orderId, AlreadyPaid)`.
    ///         An order's cashback is cut to what is left under the day cap,
    ///         the group's month cap and the global month cap, counted by the
    ///         day and month the payment completed in, never the day it is
    ///         claimed. So, within one group and while the limits do not
    ///         change, the total paid for a set of orders does not depend on
    ///         the order they are claimed in, or on which member claims first,
    ///         provided each claim reaches MIN_CLAIM (next paragraph). Across
    ///         merchants the global month cap is first come, first served.
    ///         Cashback above a limit is dropped: the order is still marked
    ///         paid, even when it is cut to 0, and what was cut off is gone
    ///         for good.
    ///
    ///         MIN_CLAIM is checked on the claim's total after the caps, not
    ///         on what the orders earned before them: otherwise a claim made
    ///         when a cap is nearly or fully used up could mark its orders
    ///         paid for little or nothing.
    ///         So an order that a cap has cut below MIN_CLAIM cannot be
    ///         claimed alone (ClaimTooSmall, and it stays unpaid). It waits
    ///         to be claimed together with another order while its claim
    ///         window is open.
    ///
    ///         Limits are counted under `groupKey`, and a group's month cap
    ///         follows its lead (root): lead a group with its oldest merchant
    ///         account, since a lead that is new, or never joined, gives the
    ///         whole group the new-account cap. The other exception to the
    ///         claim-order rule: counters are never merged or split, so an
    ///         account linked in the middle of a month keeps what it earned
    ///         earlier under its old key, and a member that is unlinked counts
    ///         under its own key again, on top of what was booked there before
    ///         the link. That is inherent to counting by key, not a bug.
    /// @return total What the orders earned after the caps (the fee is taken
    ///         from it), at least MIN_CLAIM.
    function claim(
        ClaimItem[] calldata items,
        address to
    ) external nonReentrant returns (uint256 total) {
        if (paused) revert Paused();
        if (to == address(0) || to == address(this)) revert BadRecipient();

        Limits memory lim = _limits;
        address key = groupKey(msg.sender);
        MerchantMemo memory memo;
        for (uint256 i; i < items.length; ++i) {
            total += _payOrder(items[i], key, lim, memo);
        }
        if (total < MIN_CLAIM) revert ClaimTooSmall(total);

        // total >= MIN_CLAIM >= MAX_CLAIM_FEE >= fee: the subtraction cannot underflow.
        uint256 fee = claimFee;
        if (fee != 0) usdc.safeTransfer(gasAccount, fee);
        usdc.safeTransfer(to, total - fee);
        emit Claimed(msg.sender, to, total, fee);
    }

    // ─── Daily rates (bot) ────────────────────────────────────────────

    /// @notice Posts the Merkle root of one day's merchant rates, before that
    ///         day starts, at most MAX_POST_AHEAD_DAYS ahead, and only once.
    ///         Leaf = (merchant, day, rateBps), as built by
    ///         `StandardMerkleTree.of(rows, ["address","uint32","uint16"])`.
    ///         The window keeps a bad bot key from locking far-off days.
    ///         Post one leaf per (merchant, day): a second leaf would let the
    ///         merchant pick either rate. The contract cannot enforce that,
    ///         so whoever checks the posted root must.
    function postDay(uint32 day, bytes32 root) external onlyRole(ROLE_BOT) {
        uint32 today = DateMath.dayOf(block.timestamp);
        if (day <= today) revert DayStarted();
        if (day > today + MAX_POST_AHEAD_DAYS) revert TooFarAhead();
        if (rootOf[day] != bytes32(0)) revert AlreadyPosted();
        // An empty root would read as "not posted" and allow a second post.
        if (root == bytes32(0)) revert BadParams();
        rootOf[day] = root;
        emit DayPosted(day, root);
    }

    // ─── Roles: bot, fraud, guardian (add, the owner undoes) ──────────

    /// @notice Merchants and LPs of one owner share one set of limits.
    ///         `lead` names the group; if it is itself linked, its root is
    ///         used. Lead a group with its oldest joined merchant account,
    ///         never an LP or an address that never joined: the group's month
    ///         cap follows its lead. LP addresses may be linked as members.
    ///         A blocked account carries its block into the group (and a
    ///         frozen one its freeze, read from PayQR at claim time). Counters
    ///         already spent stay under the account's old key on a link, and a
    ///         member that is unlinked counts under its own key again. At
    ///         most MAX_GROUP_MEMBERS members per group (GroupFull). An
    ///         account that already leads members cannot be made a member
    ///         (that would strand them under another key): move its members
    ///         first. Role holders only attach accounts that are not linked
    ///         yet; moving an account out of its group, like unlinking, is
    ///         owner only. A link can lift a new account's month cap: under
    ///         a lead that has the normal month cap (launch-listed, or past
    ///         its own new-account months) it shares the lead's cap instead
    ///         of its own new-account cap (its 7-day wait stays). No link
    ///         lifts a group above the caps.
    function linkAccounts(
        address[] calldata accounts,
        address lead
    ) external onlyRole(ROLE_FRAUD | ROLE_GUARDIAN) {
        // A zero lead would be an unlink, which only the owner may do.
        if (lead == address(0)) revert BadParams();
        address root = groupKey(lead);
        for (uint256 i; i < accounts.length; ++i) {
            address account = accounts[i];
            if (account == address(0)) revert BadParams();
            if (account == root) continue; // the root is in its own group already
            address current = groupOf[account];
            if (current == root) continue; // already linked here: nothing to count
            // A move would undo the old link (an unlink in disguise): owner only.
            if (current != address(0) && msg.sender != owner()) revert NotAuthorized();
            if (_members[account].length > 0) revert BadParams();
            if (blocked[account]) {
                // Its block now counts against the new group, not the old one.
                blockedInGroup[groupKey(account)] -= 1;
                blockedInGroup[root] += 1;
            }
            if (current != address(0)) _removeMember(current, account);
            groupOf[account] = root;
            _addMember(root, account);
            emit Linked(account, root);
        }
    }

    /// @notice Blocks a wallet, and with it every account in its group. A
    ///         blocked LP wallet (or any blocked account of an LP's group)
    ///         also stops the cashback on every order that LP completes, for
    ///         every merchant (LPBlocked), so one call stops self-dealing
    ///         through an LP of one's own. `voidOrder` stays the tool for a
    ///         single order.
    function blockWallet(address wallet) external onlyRole(ROLE_FRAUD | ROLE_GUARDIAN) {
        if (!blocked[wallet]) {
            blocked[wallet] = true;
            blockedInGroup[groupKey(wallet)] += 1;
        }
        emit BlockedSet(wallet, true);
    }

    /// @notice Fraud team: takes one order out of the program during the
    ///         hold (or before the order completes). An order that has
    ///         already been paid cannot be voided (AlreadyPaid), nor one whose
    ///         hold is over (HoldOver, from `completedTimestamp + HOLD` on).
    ///         Voiding twice, or an id the Diamond does not know yet, is
    ///         allowed. The owner undoes it.
    function voidOrder(uint256 orderId) external onlyRole(ROLE_FRAUD) {
        if (paid[orderId]) revert AlreadyPaid();
        uint256 completed = IOrderFlow(diamond).getOrdersById(orderId).completedTimestamp;
        if (completed != 0 && block.timestamp >= completed + HOLD) revert HoldOver(orderId);
        voided[orderId] = true;
        emit OrderVoided(orderId, merchantOf(orderId));
    }

    /// @notice Stops `join` and `claim` at once. Only the owner unpauses.
    function pause() external onlyRole(ROLE_GUARDIAN) {
        paused = true;
        emit PausedSet(true);
    }

    // ─── Owner (team Safe) ────────────────────────────────────────────

    /// @notice Replaces `who`'s roles with `bits` (0 revokes them all). Bits
    ///         other than ROLE_BOT | ROLE_FRAUD | ROLE_GUARDIAN are refused.
    function setRoles(address who, uint8 bits) external onlyOwner {
        if ((bits & ~(ROLE_BOT | ROLE_FRAUD | ROLE_GUARDIAN)) != 0) revert BadParams();
        roles[who] = bits;
        emit RolesSet(who, bits);
    }

    /// @notice Puts accounts on or off the launch list: no 7-day wait, and the
    ///         normal month cap from the start.
    function setLaunchList(address[] calldata accounts, bool on) external onlyOwner {
        for (uint256 i; i < accounts.length; ++i) {
            onLaunchList[accounts[i]] = on;
            emit LaunchListSet(accounts[i], on);
        }
    }

    /// @notice Switches cashback on or off for orders in `currency`.
    function setCountry(bytes32 currency, bool on) external onlyOwner {
        countryOn[currency] = on;
        emit CountrySet(currency, on);
    }

    /// @notice Takes a member out of its group. Does nothing if it is not a
    ///         member. It counts under its own key again, on top of what was
    ///         booked there before the link. The group's counters stay as they are.
    function unlink(address account) external onlyOwner {
        address root = groupOf[account];
        if (root == address(0)) return;
        if (blocked[account]) {
            // Its block counts against its own (now single-account) group again.
            blockedInGroup[root] -= 1;
            blockedInGroup[account] += 1;
        }
        _removeMember(root, account);
        delete groupOf[account];
        emit Unlinked(account, root);
    }

    /// @notice Undoes `blockWallet`.
    function unblockWallet(address wallet) external onlyOwner {
        if (blocked[wallet]) {
            blocked[wallet] = false;
            blockedInGroup[groupKey(wallet)] -= 1;
        }
        emit BlockedSet(wallet, false);
    }

    /// @notice Undoes `voidOrder`.
    function restoreOrder(uint256 orderId) external onlyOwner {
        voided[orderId] = false;
        emit OrderRestored(orderId);
    }

    /// @notice Undoes `pause`.
    function unpause() external onlyOwner {
        paused = false;
        emit PausedSet(false);
    }

    /// @notice Lowering is instant, raising waits. If no field rises, `next`
    ///         applies now (and drops any waiting raise). If any field rises,
    ///         the fields that fall still apply now (the limits become the
    ///         field-wise minimum of the current ones and `next`, with
    ///         `LimitsSet` only if something fell), and the whole of `next`
    ///         waits LIMIT_RAISE_DELAY, replacing any earlier proposal.
    function setLimits(Limits calldata next) external onlyOwner {
        Limits memory cur = _limits;
        bool rises = next.dayCap > cur.dayCap ||
            next.monthCap > cur.monthCap ||
            next.newAccountMonthCap > cur.newAccountMonthCap ||
            next.globalMonthCap > cur.globalMonthCap;
        if (!rises) {
            _limits = next;
            delete pendingLimits;
            pendingEta = 0;
            emit LimitsSet(next);
            return;
        }
        if (
            next.dayCap < cur.dayCap ||
            next.monthCap < cur.monthCap ||
            next.newAccountMonthCap < cur.newAccountMonthCap ||
            next.globalMonthCap < cur.globalMonthCap
        ) {
            Limits memory low = Limits({
                dayCap: uint64(_min(cur.dayCap, next.dayCap)),
                monthCap: uint64(_min(cur.monthCap, next.monthCap)),
                newAccountMonthCap: uint64(_min(cur.newAccountMonthCap, next.newAccountMonthCap)),
                globalMonthCap: uint64(_min(cur.globalMonthCap, next.globalMonthCap))
            });
            _limits = low;
            emit LimitsSet(low);
        }
        uint64 eta = uint64(block.timestamp) + LIMIT_RAISE_DELAY;
        pendingLimits = next;
        pendingEta = eta;
        emit LimitsProposed(next, eta);
    }

    /// @notice Anyone applies the waiting proposal once its delay is over,
    ///         for RAISE_APPLY_WINDOW after that. Later it is stale
    ///         (RaiseExpired): the owner clears or replaces it with `setLimits`.
    function applyPendingLimits() external {
        uint64 eta = pendingEta;
        if (eta == 0) revert NothingPending();
        if (block.timestamp < eta) revert TooEarly();
        if (block.timestamp > eta + RAISE_APPLY_WINDOW) revert RaiseExpired();
        Limits memory next = pendingLimits;
        _limits = next;
        delete pendingLimits;
        pendingEta = 0;
        emit LimitsSet(next);
    }

    /// @notice Claim fee (USDC, 6 decimals).
    function setClaimFee(uint64 fee) external onlyOwner {
        if (fee > MAX_CLAIM_FEE) revert FeeTooHigh();
        claimFee = fee;
        emit ClaimFeeSet(fee);
    }

    /// @notice Sets the account that receives the claim fees.
    function setGasAccount(address account) external onlyOwner {
        if (account == address(0)) revert BadParams();
        gasAccount = account;
        emit GasAccountSet(account);
    }

    /// @notice Marks the program as over, once. Payments completed after the
    ///         end earn nothing. An order whose claim window is still open at
    ///         the end stays claimable until at least 30 days (CLAIM_WINDOW)
    ///         after it, and one still in its hold keeps its own unlock + 30
    ///         days. The Safe must keep enough USDC in the vault for those
    ///         claims before any `rescue`.
    function endProgram() external onlyOwner {
        if (endedAt != 0) revert AlreadyEnded();
        endedAt = uint64(block.timestamp);
        emit ProgramEnded(endedAt);
    }

    /// @notice Sends any token out of the vault, its USDC included.
    function rescue(address token, address to, uint256 amount) external onlyOwner nonReentrant {
        if (to == address(0)) revert BadParams();
        IERC20(token).safeTransfer(to, amount);
        emit Rescued(token, to, amount);
    }

    /// @notice Disabled: without an owner, unpause, unblock and unlink would be gone for good.
    function renounceOwnership() public pure override {
        revert RenounceDisabled();
    }

    // ─── Views ────────────────────────────────────────────────────────

    /// @notice The limits in force now.
    function limits() external view returns (Limits memory) {
        return _limits;
    }

    /// @notice The account that limits are counted under: its group's root, or itself.
    function groupKey(address account) public view returns (address) {
        address lead = groupOf[account];
        return lead == address(0) ? account : lead;
    }

    /// @notice How many members point at `root` (the root itself not counted).
    function memberCount(address root) public view returns (uint256) {
        return _members[root].length;
    }

    /// @notice The members of `root`'s group (the root itself not included),
    ///         in no set order: removing one moves the last into its place.
    function membersOf(address root) external view returns (address[] memory) {
        return _members[root];
    }

    /// @notice The month cap that applies to `merchant` for payments completed
    ///         in `month` (a month index, see DateMath): the new-account cap in
    ///         the month its new-account clock starts and the next, and for an
    ///         account that never joined, unless it is on the launch list;
    ///         otherwise the normal one. The clock starts when the account
    ///         joined, or at programStart if it joined before that. `claim`
    ///         asks it about the group's key, so a group's cap follows its lead.
    function monthCapFor(address merchant, uint32 month) public view returns (uint64) {
        uint256 joined = joinedAt[merchant];
        if (
            !onLaunchList[merchant] &&
            (joined == 0 || month <= DateMath.monthOf(_clockStart(joined)) + 1)
        ) {
            return _limits.newAccountMonthCap;
        }
        return _limits.monthCap;
    }

    /// @notice Whether `rateBps` is the merchant's rate for `day`. The base rate
    ///         needs no proof. Anything else must be within MAX_RATE_BPS and
    ///         proven against that day's root. Never reverts.
    function rateValid(
        address merchant,
        uint32 day,
        uint16 rateBps,
        bytes32[] calldata proof
    ) public view returns (bool) {
        if (rateBps < BASE_RATE_BPS || rateBps > MAX_RATE_BPS) return false;
        if (rateBps == BASE_RATE_BPS) return true;
        bytes32 root = rootOf[day];
        if (root == bytes32(0)) return false;
        // Double hash: a leaf can never be read as an inner node.
        bytes32 leaf = keccak256(bytes.concat(keccak256(abi.encode(merchant, day, rateBps))));
        return MerkleProof.verifyCalldata(proof, root, leaf);
    }

    /// @notice The merchant an order belongs to: the owner of its user if that
    ///         is a CREATE2-verified PayQR proxy, otherwise the user itself.
    ///         address(0) when the order was not placed through the PayQR
    ///         integrator (or does not exist), or when the Diamond answers it
    ///         with another id.
    function merchantOf(uint256 orderId) public view returns (address) {
        if (IB2BGateway(diamond).getOrderIntegrator(orderId) != address(integrator))
            return address(0);
        IOrderFlow.OrderView memory o = IOrderFlow(diamond).getOrdersById(orderId);
        // An order that does not carry its own id cannot be read: see _check.
        if (o.id != orderId) return address(0);
        return PayQROrders.resolveUser(proxyImpl, address(integrator), o.user);
    }

    /// @notice Dry run of a payout: why this order is or is not payable at
    ///         `rateBps` now, who earns, and what. `earned` ignores limits.
    ///         It is 0 for an amount so large that amount * rate could
    ///         overflow: a garbage amount from the Diamond must give its
    ///         reason here (AmountOutOfRange, unless an earlier check fails
    ///         first), not an arithmetic panic.
    ///         `unlockAt` is when its hold ends (0 if the order has no
    ///         completion time yet). Never pays; `claim` uses the same checks.
    function cashbackOf(
        uint256 orderId,
        uint16 rateBps,
        bytes32[] calldata proof
    ) external view returns (Reason reason, address merchant, uint256 earned, uint64 unlockAt) {
        IOrderFlow.OrderView memory o;
        MerchantMemo memory memo;
        (reason, merchant, o) = _check(orderId, rateBps, proof, memo);
        // Left at 0 when amount * rate might not fit, whatever the rate (a uint16).
        if (o.amount <= type(uint256).max / type(uint16).max) earned = (o.amount * rateBps) / BPS;
        uint256 completed = o.completedTimestamp;
        if (completed != 0 && completed <= block.timestamp) unlockAt = uint64(completed + HOLD);
    }

    // ─── Internals ────────────────────────────────────────────────────

    /// @dev The one place that decides whether an order may be paid. Checks run
    ///      in `Reason` order and the first failure wins. For an order that is
    ///      not a PayQR order (or does not carry its own id) nothing of it is
    ///      used (`o` stays empty). `memo` carries the merchant-level reads
    ///      from one item of a claim to the next; pass a fresh one otherwise.
    function _check(
        uint256 orderId,
        uint16 rateBps,
        bytes32[] calldata proof,
        MerchantMemo memory memo
    ) internal view returns (Reason, address merchant, IOrderFlow.OrderView memory o) {
        if (IB2BGateway(diamond).getOrderIntegrator(orderId) != address(integrator)) {
            return (Reason.NotPayQROrder, address(0), o);
        }
        IOrderFlow.OrderView memory got = IOrderFlow(diamond).getOrdersById(orderId);
        // `id` sits in the middle of OrderView. If the Diamond's layout ever
        // changes (a field added before it), the id moves and every field we
        // read may be wrong: such an order is treated as not ours, unread.
        if (got.id != orderId) return (Reason.NotPayQROrder, address(0), o);
        o = got;
        merchant = PayQROrders.resolveUser(proxyImpl, address(integrator), o.user);

        uint256 completed = o.completedTimestamp;
        if (o.status != COMPLETED || completed == 0 || completed > block.timestamp) {
            return (Reason.NotCompleted, merchant, o);
        }
        if (o.orderType != BUY) return (Reason.NotBuy, merchant, o);
        if (completed < programStart || (endedAt != 0 && completed > endedAt)) {
            return (Reason.OutsideProgram, merchant, o);
        }
        uint256 joined = joinedAt[merchant];
        if (
            joined == 0 ||
            completed < joined ||
            (!onLaunchList[merchant] && completed < _clockStart(joined) + NEW_ACCOUNT_WAIT)
        ) return (Reason.NotJoined, merchant, o);
        if (o.amount < MIN_PAYMENT || o.amount > MAX_PAYMENT)
            return (Reason.AmountOutOfRange, merchant, o);

        // Read once per claim and merchant (MerchantMemo).
        if (memo.merchant != merchant || !memo.infoRead) {
            (, , memo.currency, memo.registered, memo.frozen, ) = integrator.getMerchantInfo(
                merchant
            );
            memo.merchant = merchant;
            memo.infoRead = true;
            memo.eligibleRead = false;
        }
        if (o.currency != memo.currency || !countryOn[o.currency])
            return (Reason.CountryOff, merchant, o);
        if (voided[orderId]) return (Reason.Voided, merchant, o);

        address key = groupKey(merchant);
        address lp = o.acceptedMerchant;
        address lpKey = groupKey(lp);
        // No LP at all is unexpected for a completed order: fail closed.
        if (lp == address(0) || lp == merchant || lp == o.user || lpKey == key) {
            return (Reason.LPLinked, merchant, o);
        }
        // A block on the LP's group stops all of its orders, whichever
        // merchant they were for: blocking an LP must not be a no-op.
        if (blockedInGroup[lpKey] > 0) return (Reason.LPBlocked, merchant, o);
        if (!memo.eligibleRead) {
            memo.eligible =
                memo.registered &&
                !memo.frozen &&
                blockedInGroup[key] == 0 &&
                !_groupFrozen(key, merchant);
            memo.eligibleRead = true;
        }
        if (!memo.eligible) return (Reason.MerchantNotEligible, merchant, o);
        if (paid[orderId]) return (Reason.AlreadyPaid, merchant, o);

        uint256 unlockAt = completed + HOLD;
        if (block.timestamp < unlockAt) return (Reason.OnHold, merchant, o);
        // A window still open when the program ended lasts at least
        // CLAIM_WINDOW after the end. One that had closed stays closed, and
        // one that opens after the end keeps its own length.
        uint256 deadline = unlockAt + CLAIM_WINDOW;
        uint256 ended = endedAt;
        if (ended != 0 && deadline >= ended && ended + CLAIM_WINDOW > deadline)
            deadline = ended + CLAIM_WINDOW;
        if (block.timestamp > deadline) return (Reason.Expired, merchant, o);
        if (!rateValid(merchant, DateMath.dayOf(completed), rateBps, proof))
            return (Reason.BadRate, merchant, o);
        return (Reason.OK, merchant, o);
    }

    /// @dev Whether any account of `root`'s group other than `skip` (the root,
    ///      or any member) is frozen in PayQR. Accounts PayQR does not know,
    ///      such as LPs, read as not frozen.
    function _groupFrozen(address root, address skip) private view returns (bool) {
        if (root != skip && _isFrozen(root)) return true;
        address[] storage list = _members[root];
        uint256 n = list.length;
        for (uint256 i; i < n; ++i) {
            address a = list[i];
            if (a != skip && _isFrozen(a)) return true;
        }
        return false;
    }

    function _isFrozen(address account) private view returns (bool isFrozen) {
        (, , , , isFrozen, ) = integrator.getMerchantInfo(account);
    }

    /// @dev Appends `account` to `root`'s members (GroupFull past MAX_GROUP_MEMBERS).
    function _addMember(address root, address account) private {
        address[] storage list = _members[root];
        if (list.length >= MAX_GROUP_MEMBERS) revert GroupFull();
        list.push(account);
        _memberPos[account] = list.length;
    }

    /// @dev Removes `account` from `root`'s members: the last member takes its place.
    function _removeMember(address root, address account) private {
        address[] storage list = _members[root];
        uint256 pos = _memberPos[account];
        uint256 last = list.length;
        if (pos != last) {
            address moved = list[last - 1];
            list[pos - 1] = moved;
            _memberPos[moved] = pos;
        }
        list.pop();
        delete _memberPos[account];
    }

    /// @dev Checks one order, marks it paid, cuts its cashback to the room left
    ///      under the three caps, books it in the three counters and returns
    ///      what is to be paid. `key` is the caller's `groupKey`; `memo` is the
    ///      claim's merchant-level reads (see MerchantMemo).
    function _payOrder(
        ClaimItem calldata it,
        address key,
        Limits memory lim,
        MerchantMemo memory memo
    ) private returns (uint256 x) {
        (Reason reason, address merchant, IOrderFlow.OrderView memory o) = _check(
            it.orderId,
            it.rateBps,
            it.proof,
            memo
        );
        if (reason != Reason.OK) revert NotClaimable(it.orderId, reason);
        if (merchant != msg.sender) revert NotYourOrder(it.orderId);
        paid[it.orderId] = true;

        uint32 day = DateMath.dayOf(o.completedTimestamp);
        uint32 month = DateMath.monthOf(o.completedTimestamp);
        uint256 earned = (o.amount * it.rateBps) / BPS;

        // A cap lowered below what was already spent leaves no room (never negative).
        x = earned;
        x = _min(x, _room(lim.dayCap, spentDay[key][day]));
        x = _min(x, _room(monthCapFor(key, month), spentMonth[key][month]));
        x = _min(x, _room(lim.globalMonthCap, spentGlobal[month]));

        spentDay[key][day] += x;
        spentMonth[key][month] += x;
        spentGlobal[month] += x;
        emit CashbackPaid(it.orderId, msg.sender, it.rateBps, earned, x);
    }

    /// @dev When an account's new-account clock (the 7-day wait and the two
    ///      new-account months) starts: when it joined, but never before
    ///      programStart. Joining before the program starts must not age an
    ///      account; the launch list is what marks an existing merchant.
    function _clockStart(uint256 joined) private view returns (uint256) {
        return joined > programStart ? joined : programStart;
    }

    function _room(uint256 cap, uint256 spent) private pure returns (uint256) {
        return cap > spent ? cap - spent : 0;
    }

    function _min(uint256 a, uint256 b) private pure returns (uint256) {
        return a < b ? a : b;
    }

    function _nonZero(address a) private pure returns (address) {
        if (a == address(0)) revert BadParams();
        return a;
    }
}
