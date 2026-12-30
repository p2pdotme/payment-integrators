// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import { IP2PIntegrator } from "../../interfaces/IP2PIntegrator.sol";
import { IB2BGateway } from "../../interfaces/IB2BGateway.sol";
import { IOrderFlow } from "../../interfaces/IOrderFlow.sol";
import { IReputationManager, IReputationManagerGetter } from "../../interfaces/IReputationManager.sol";
import { UserProxy } from "../../base/UserProxy.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import { Clones } from "@openzeppelin/contracts/proxy/Clones.sol";
import { Ownable, Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { ReentrancyGuard } from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import { ECDSA } from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import { EIP712 } from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import { SignatureChecker } from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";

/// @title KontigoRampIntegrator
/// @notice Pago Móvil deposits through the public VEN liquidity pool.
/// @dev The operator submits the wallet's signed placement. The Diamond sends USDC
///      directly to that wallet. The canonical proxy only acts as the order user.
contract KontigoRampIntegrator is IP2PIntegrator, Ownable2Step, ReentrancyGuard, EIP712 {
    using SafeERC20 for IERC20;

    uint256 internal constant PILOT_CAP = 5e6;
    uint8 internal constant KIND_BUY = 1;
    uint8 internal constant ST_PLACED = 0;
    uint8 internal constant ST_COMPLETED = 3;
    uint8 internal constant ST_CANCELLED = 4;
    /// @dev Fixed words of the Diamond's order today: 13, the dispute's 4, then 8 more.
    uint256 internal constant ORDER_WORDS = 25;

    /// @notice EIP-712 type of a placement the user signs (interface v1).
    bytes32 public constant INTENT_TYPEHASH =
        keccak256(
            "RampIntent(address user,uint8 kind,uint256 usdcAmount,bytes32 currency,uint256 fiatAmountLimit,bytes32 pubKeyHash,bytes32 payoutCommit,uint256 nonce,uint256 deadline)"
        );
    /// @notice V1 payment message authorized by the wallet. Its domain binds the chain and this deployment.
    bytes32 public constant MARK_PAID_TYPEHASH =
        keccak256("MarkPaid(uint256 orderId,uint256 deadline)");
    /// @notice V1 dispute authorized by the wallet, with the last 4 digits of its bank transfer.
    bytes32 public constant RAISE_DISPUTE_TYPEHASH =
        keccak256("RaiseDispute(uint256 orderId,uint256 redactTransId,uint256 deadline)");

    // ─── Types ───────────────────────────────────────────────────────
    struct PlaceParams {
        uint256 usdcAmount; // 6 decimals
        bytes32 currency; // e.g. bytes32("VEN"), right-padded
        uint256 circleId; // chosen by the liquidity orchestrator, must be allow-listed
        uint256 pcConfigId; // preferredPaymentChannelConfigId, 49 for Pago Móvil
        // Exact signed fiat amount, expressed in millionths of a bolívar.
        uint256 fiatAmountLimit;
        string pubKey; // relay public key: 128 hex chars, no 0x04 prefix
        // Reserved by the wallet's existing RampIntent schema. Always zero for deposits.
        bytes32 payoutCommit;
    }

    struct Signed {
        address user;
        uint256 nonce;
        uint256 deadline;
        bytes sig;
    }

    struct Buy {
        address user;
        uint64 day;
        bool paid;
        bool released; // slot already free: cancelled, or released by the owner
        uint256 amount;
        bytes32 currency;
        uint256 receivedBefore; // total USDC this contract had received at placement
    }

    struct RouteReview {
        address wallet;
        bytes32 currency;
        uint256 expected;
        uint256 limit; // most USDC that could belong to this order, not proof that it does
    }

    // ─── Errors ──────────────────────────────────────────────────────
    error OnlyDiamond();
    error NotAuthorized();
    error EntryPaused();
    error NotVerified(address user);
    /// @dev An operator can never be the owner or the verifier too.
    error RoleConflict(address who);
    error Suspended(address user);
    error AlreadyMarkedPaid();
    /// @dev Only the wallet may cancel once a merchant has accepted.
    error OperatorCannotCancel(uint8 status);
    error Blacklisted(address user);
    error CircleNotAllowed(uint256 circleId);
    error OverPerTxCap();
    /// @dev The Diamond adds a fee to orders at or below this threshold.
    error SmallOrderNotSupported(uint256 amount, uint256 threshold);
    error OverUserDailyCap();
    error OverGlobalDailyCap();
    error TooManyOpenOrders();
    error UnexpectedValidate();
    error RoutesThroughIntegrator();
    error ConfigUnreadable();
    error BadIntent();
    error IntentExpired();
    error IntentUsed();
    /// @dev The wallet cancelled this nonce before any placement used it.
    error IntentCancelled();
    error UnknownOrder();
    error OrderNotFinished(uint8 status);
    error CapAboveCeiling();
    error ZeroAddress();
    error OrderIdInUse(uint256 orderId);
    error ZeroFiatAmount();
    error RenounceDisabled();
    error InvalidEvidence();
    /// @dev A dispute takes only the last 4 digits of the transfer, never the full reference.
    error InvalidTransferDigits();
    error PauseRequired();
    error InvalidMarket();
    error FractionalCent();
    // ─── Events ──────────────────────────────────────────────────────
    event UserProxyDeployed(address indexed user, address proxy);
    event BuyPlaced(
        uint256 indexed orderId,
        address indexed user,
        uint256 usdcAmount,
        uint256 circleId
    );
    /// @notice The wallet cancelled a signed placement. No order was opened with this nonce.
    event NonceCancelled(address indexed user, uint256 indexed nonce);
    event BuyPaidMarked(uint256 indexed orderId, address indexed by);
    /// @notice The Diamond reported completion. Actual wallet credit must be verified separately.
    event BuyCompletionObserved(
        uint256 indexed orderId,
        address indexed user,
        uint64 day,
        uint256 amount,
        bool recovered
    );
    event BuyRouteReview(uint256 indexed orderId, address indexed user, uint256 amount);
    event BuyAmountReviewed(
        uint256 indexed orderId,
        address indexed wallet,
        uint256 verifiedCredit,
        uint256 reported,
        bytes32 indexed completionTx,
        uint256 transferLogIndex
    );
    /// @notice The owner attested full delivery to the wallet. No USDC moved.
    event BuyDeliveryReviewed(
        uint256 indexed orderId,
        address indexed wallet,
        uint256 verifiedCredit,
        bytes32 indexed completionTx,
        uint256 transferLogIndex
    );
    event BuyShortfallPaid(
        uint256 indexed orderId,
        address indexed wallet,
        uint256 paid,
        uint256 previouslyCredited,
        bytes32 indexed completionTx,
        uint256 transferLogIndex
    );
    event CancelRequested(uint256 indexed orderId, address indexed by);
    /// @notice The order was recorded as cancelled and its slot released. Emitted once per order,
    ///         by the callback, by reconcile or by the owner's release.
    event BuyCancelled(uint256 indexed orderId, address indexed user);
    /// @notice The owner freed the wallet's slot. No USDC moved and the order's record stays.
    event BuySlotReleased(uint256 indexed orderId, address indexed user, uint8 status);
    event Reconciled(uint256 indexed orderId, uint8 status);
    event LateCallback(uint256 indexed orderId, bool completed);
    event DisputeForwarded(uint256 indexed orderId, address indexed by, bytes4 selector);

    event PilotFinished();
    event MarketSet(bytes32 currency, uint256 paymentChannel);
    event SuspendedSet(address indexed user, bool enabled);
    event CapsSet(uint256 perTx, uint256 perUserDay, uint256 globalDay, uint8 buys);
    event PausedSet(bool buyPaused);
    event OperatorSet(address indexed operator, bool enabled);
    event VerifierSet(address indexed verifier);
    event VerifiedSet(address indexed user, bool enabled);
    event CircleSet(uint256 indexed circleId, bool enabled);
    // ─── Immutables ──────────────────────────────────────────────────
    /// @notice The P2P Diamond this integrator places orders on.
    address public immutable diamond;
    /// @notice USDC. Public getter is required: UserProxy.sweepERC20 reads integrator().usdc().
    IERC20 public immutable usdc;
    /// @notice The canonical UserProxy implementation, deployed by the constructor.
    address public immutable proxyImpl;
    /// @notice Maximum operating limits set at construction.
    uint256 public immutable perTxCeiling;
    uint256 public immutable perUserDayCeiling;
    /// @notice Maximum daily amount across all wallets.
    uint256 public immutable globalDayCeiling;

    // ─── Config ──────────────────────────────────────────────────────
    uint256 public perTxCapUsdc;
    uint256 public perUserDayCapUsdc;
    uint256 public globalDayCapUsdc;
    uint8 public maxInFlightBuys;
    bool public buyPaused;
    bool public pilot = true;
    bytes32 public marketCurrency = "VEN";
    uint256 public paymentChannel = 49;
    mapping(address => bool) public operator;
    /// @notice The only key besides the owner that may verify wallets, and only after the pilot.
    address public verifier;
    /// @notice Kontigo's KYC attestation per user wallet (interface v1 view).
    mapping(address => bool) public verified;
    /// @notice Wallets blocked from new deposits. Only the owner may lift a suspension.
    mapping(address => bool) public suspended;
    mapping(uint256 => bool) public circleAllowed;

    // A signed payment notice names one unique order, including after settlement.
    mapping(uint256 => bool) private _seenOrder;
    // Cancelled orders remain identifiable for administrative recovery after expiry.
    mapping(uint256 => Buy) private _buys;
    /// @notice A candidate for manual review. The balance alone cannot establish entitlement.
    mapping(uint256 => RouteReview) public routeReviews;
    /// @dev Recovery is the only USDC outflow. Balance plus this sum never decreases.
    uint256 private _recoveredUsdc;
    mapping(bytes32 => bool) private _usedTransfers;
    mapping(address => address) public proxyOwner;
    mapping(address => uint256) public inFlightBuys;
    /// @notice Committed volume includes open, settled and still recoverable cancelled orders.
    /// @dev Accounted to the UTC placement day (Unix time divided by 86400).
    mapping(address => mapping(uint256 => uint256)) public spentOf;
    mapping(uint256 => uint256) public globalSpentOf;
    /// @notice True only once a placement used the nonce, so it is evidence of an order.
    mapping(address => mapping(uint256 => bool)) public nonceUsed;
    /// @notice True only if the wallet cancelled the nonce, so no order can ever use it.
    mapping(address => mapping(uint256 => bool)) public nonceCancelled;
    bytes32 private _placing;

    modifier onlyOperator() {
        if (!operator[msg.sender]) revert NotAuthorized();
        _;
    }

    /**
     * @param diamond_            P2P Diamond.
     * @param usdc_               USDC on the same chain.
     * @param owner_              Owner (Kontigo's Safe in production). Ownable2Step.
     * @param perTxCeiling_       Immutable ceiling for perTxCapUsdc (6 decimals).
     * @param perUserDayCeiling_  Immutable ceiling for perUserDayCapUsdc (6 decimals).
     * @param globalDayCeiling_   Immutable ceiling for globalDayCapUsdc (6 decimals).
     */
    constructor(
        address diamond_,
        address usdc_,
        address owner_,
        uint256 perTxCeiling_,
        uint256 perUserDayCeiling_,
        uint256 globalDayCeiling_
    ) Ownable(owner_) EIP712("KontigoRampIntegrator", "1") {
        if (diamond_ == address(0) || usdc_ == address(0)) revert ZeroAddress();
        diamond = diamond_;
        usdc = IERC20(usdc_);
        perTxCeiling = perTxCeiling_;
        perUserDayCeiling = perUserDayCeiling_;
        globalDayCeiling = globalDayCeiling_;
        // The canonical UserProxy, unmodified. Its address goes in the whitelist request.
        proxyImpl = address(new UserProxy());
    }

    /// @notice Open one deposit authorized by the user. Only a configured operator can relay it.
    function placeBuyFor(
        PlaceParams calldata p,
        Signed calldata s
    ) external nonReentrant onlyOperator returns (uint256 orderId) {
        _useIntent(s, p);
        address user = s.user;
        uint64 day = uint64(block.timestamp / 1 days);
        if (buyPaused) revert EntryPaused();
        if (suspended[user]) revert Suspended(user);
        if (!verified[user]) revert NotVerified(user);
        if (!circleAllowed[p.circleId] || (pilot && p.circleId != 7))
            revert CircleNotAllowed(p.circleId);
        if (p.currency != marketCurrency || p.pcConfigId != paymentChannel) revert InvalidMarket();
        if (p.usdcAmount == 0 || p.usdcAmount > perTxCapUsdc) revert OverPerTxCap();
        if (spentOf[user][day] + p.usdcAmount > perUserDayCapUsdc) revert OverUserDailyCap();
        if (globalSpentOf[day] + p.usdcAmount > globalDayCapUsdc) revert OverGlobalDailyCap();
        if (inFlightBuys[user] >= maxInFlightBuys) revert TooManyOpenOrders();
        (bool readable, bool direct) = _readRoute();
        if (!readable) revert ConfigUnreadable();
        if (!direct) revert RoutesThroughIntegrator();
        _requireNoSmallOrderFee(p.usdcAmount, p.currency);
        address proxy = _ensureProxy(user);

        _placing = keccak256(abi.encode(user, p.usdcAmount, p.currency));
        // recipientAddr is the proxy owner, never an argument: it is where the USDC lands.
        bytes memory ret = UserProxy(proxy).execute(
            diamond,
            abi.encodeCall(
                IB2BGateway.placeB2BOrder,
                (
                    proxy,
                    p.usdcAmount,
                    p.currency,
                    user,
                    p.pubKey,
                    p.circleId,
                    p.pcConfigId,
                    p.fiatAmountLimit
                )
            ),
            address(usdc),
            0
        );
        // validateOrder clears the placement only after checking the wallet.
        if (_placing != bytes32(0)) revert UnexpectedValidate();
        orderId = abi.decode(ret, (uint256));

        if (_seenOrder[orderId]) revert OrderIdInUse(orderId);
        _seenOrder[orderId] = true;
        _buys[orderId] = Buy(
            user,
            day,
            false,
            false,
            p.usdcAmount,
            p.currency,
            usdc.balanceOf(address(this)) + _recoveredUsdc
        );
        inFlightBuys[user] = 1;
        spentOf[user][day] += p.usdcAmount;
        globalSpentOf[day] += p.usdcAmount;
        emit BuyPlaced(orderId, user, p.usdcAmount, p.circleId);
    }

    /// @notice Cancel your own signed placement before it is used. Open orders are not affected.
    /// @dev Only the wallet itself, by calling, also while deposits are paused. A signature has
    ///      no maximum age: until its deadline this is the wallet's only way to stop it.
    /// @param  nonce The nonce of the RampIntent the caller signed.
    function cancelIntent(uint256 nonce) external {
        _requireUnusedNonce(msg.sender, nonce);
        nonceCancelled[msg.sender][nonce] = true;
        emit NonceCancelled(msg.sender, nonce);
    }

    /// @notice A wallet with gas may report its own payment directly.
    function markPaid(uint256 orderId) external nonReentrant {
        Buy storage order = _active(orderId);
        if (msg.sender != order.user) revert NotAuthorized();
        _markPaid(orderId, order);
    }

    /// @notice Relay the wallet's distinct authorization to report this order paid.
    /// @dev The Diamond checks acceptance and expiry.
    ///      An operator cannot use the placement intent as a payment notice.
    function markPaidFor(
        uint256 orderId,
        uint256 deadline,
        bytes calldata signature
    ) external nonReentrant onlyOperator {
        Buy storage order = _active(orderId);
        bytes32 message = keccak256(abi.encode(MARK_PAID_TYPEHASH, orderId, deadline));
        _requireSigned(order.user, message, deadline, signature);
        _markPaid(orderId, order);
    }

    function _markPaid(uint256 orderId, Buy storage order) internal {
        if (order.paid) revert AlreadyMarkedPaid();
        order.paid = true;
        _exec(order.user, abi.encodeCall(IOrderFlow.paidBuyOrder, (orderId)));
        emit BuyPaidMarked(orderId, msg.sender);
    }

    function _active(uint256 orderId) internal view returns (Buy storage order) {
        order = _buys[orderId];
        if (order.user == address(0) || order.released) revert UnknownOrder();
    }

    /// @notice Request cancellation before payment. The Diamond decides whether the order can close.
    /// @dev An operator can only cancel before a merchant accepts. After that the user may have
    ///      sent the bolívares, and cancelling an order not marked paid would lose the dispute.
    function cancel(uint256 orderId) external nonReentrant {
        Buy storage order = _active(orderId);
        if (msg.sender != order.user) {
            if (!operator[msg.sender]) revert NotAuthorized();
            (, , , uint8 status) = _readOrder(orderId);
            if (status != ST_PLACED) revert OperatorCannotCancel(status);
        }
        _exec(order.user, abi.encodeCall(IOrderFlow.cancelOrder, (orderId)));
        emit CancelRequested(orderId, msg.sender);
    }

    /// @notice Close a deposit or account for a recovered order if the callback was missed.
    function reconcile(uint256 orderId) external nonReentrant {
        Buy memory order = _buys[orderId];
        if (order.user == address(0)) return;
        (uint256 amount, address proxy, address recipient, uint8 status) = _readOrder(orderId);
        if (status == ST_COMPLETED) {
            _complete(orderId, order, proxy, amount, recipient, true);
        } else if (status == ST_CANCELLED && !order.released) {
            if (proxy != userProxy(order.user)) revert ConfigUnreadable();
            _cancel(orderId, order);
        } else return;
        emit Reconciled(orderId, status);
    }

    /// @notice A wallet with gas may raise a dispute on its own order directly.
    /// @param  orderId The order.
    /// @param  redactTransId Last 4 digits of the bank transfer, 9999 at most.
    function raiseDispute(uint256 orderId, uint256 redactTransId) external nonReentrant {
        address u = _disputeOwner(orderId);
        if (msg.sender != u) revert NotAuthorized();
        _raiseDispute(orderId, redactTransId, u);
    }

    /// @notice Relay a dispute the wallet signed. A dispute lost on wrong details is final, so
    ///         an operator cannot choose them. The Diamond accepts one dispute per order.
    function raiseDisputeFor(
        uint256 orderId,
        uint256 redactTransId,
        uint256 deadline,
        bytes calldata signature
    ) external nonReentrant onlyOperator {
        address u = _disputeOwner(orderId);
        bytes32 message = keccak256(
            abi.encode(RAISE_DISPUTE_TYPEHASH, orderId, redactTransId, deadline)
        );
        _requireSigned(u, message, deadline, signature);
        _raiseDispute(orderId, redactTransId, u);
    }

    /// @dev The Diamond accepts any number, and neither it nor a second dispute can correct one.
    function _raiseDispute(uint256 orderId, uint256 redactTransId, address user) internal {
        if (redactTransId > 9999) revert InvalidTransferDigits();
        _exec(user, abi.encodeCall(IOrderFlow.raiseDispute, (orderId, redactTransId)));
        emit DisputeForwarded(orderId, msg.sender, IOrderFlow.raiseDispute.selector);
    }

    /// @notice Appeal an open dispute to the next tier, as order.user.
    /// @dev An appeal carries no details, so an operator may send it before the window closes.
    /// @param  orderId The order.
    function appealDispute(uint256 orderId) external nonReentrant {
        address u = _disputeOwner(orderId);
        if (msg.sender != u && !operator[msg.sender]) revert NotAuthorized();
        _exec(u, abi.encodeCall(IOrderFlow.appealDispute, (orderId)));
        emit DisputeForwarded(orderId, msg.sender, IOrderFlow.appealDispute.selector);
    }

    /// @notice Check the signed terms, and P2P.me's blacklist for both the wallet and its proxy.
    function validateOrder(address user, uint256 amount, bytes32 currency) external returns (bool) {
        if (msg.sender != diamond) revert OnlyDiamond();
        address wallet = proxyOwner[user];
        if (wallet == address(0) || _placing != keccak256(abi.encode(wallet, amount, currency)))
            revert UnexpectedValidate();
        _requireNotBlacklisted(wallet, user);
        delete _placing;
        return true;
    }

    /// @notice Account for a completed deposit, including an order recovered by a VEN admin.
    function onOrderComplete(
        uint256 orderId,
        address user,
        uint256 amount,
        address recipientAddr
    ) external {
        if (msg.sender != diamond) revert OnlyDiamond();
        Buy memory order = _buys[orderId];
        if (order.user == address(0)) {
            emit LateCallback(orderId, true);
            return;
        }
        _complete(orderId, order, user, amount, recipientAddr, false);
    }

    /// @notice Release the active slot. A cancelled BUY may still be completed by a VEN admin.
    function onOrderCancel(uint256 orderId) external {
        if (msg.sender != diamond) revert OnlyDiamond();
        Buy memory order = _buys[orderId];
        if (order.user == address(0) || order.released) {
            emit LateCallback(orderId, false);
            return;
        }
        _cancel(orderId, order);
    }

    function _cancel(uint256 orderId, Buy memory order) internal {
        delete inFlightBuys[order.user];
        // There is no confirmed finality deadline for B4. The order already consumes its
        // placement-day budget. Never give that budget to another order on cancellation.
        _buys[orderId].released = true;
        emit BuyCancelled(orderId, order.user);
    }

    function _close(uint256 orderId, Buy memory order) internal {
        delete _buys[orderId];
        // An order that already released its slot may have a successor.
        if (!order.released) delete inFlightBuys[order.user];
    }

    function _complete(
        uint256 orderId,
        Buy memory order,
        address proxy,
        uint256 amount,
        address recipient,
        bool reconciling
    ) internal {
        if (proxy != userProxy(order.user) || recipient != order.user || amount != order.amount)
            revert ConfigUnreadable();
        _close(orderId, order);

        (, bool direct) = _readRoute();
        if (!direct) {
            buyPaused = true;
            emit PausedSet(true);
        }
        // Reconciliation can run after the original route has been restored. If no USDC has
        // arrived here since placement, this order did not settle here. Any arrival is a
        // reason to review, never proof: it may belong to another order or be a stray transfer.
        if (!direct || reconciling) {
            uint256 balance = usdc.balanceOf(address(this));
            uint256 arrived = balance + _recoveredUsdc - order.receivedBefore;
            uint256 limit = Math.min(amount, Math.min(arrived, balance));
            if (!direct || limit != 0) {
                routeReviews[orderId] = RouteReview(order.user, order.currency, amount, limit);
                emit BuyRouteReview(orderId, order.user, amount);
                return;
            }
        }
        emit BuyCompletionObserved(orderId, order.user, order.day, amount, order.released);
    }

    /// @notice Clear a completed BUY only after the owner verifies full delivery to the wallet.
    /// @dev The Safe attests the USDC transfer off-chain. No funds move or daily limits change.
    function resolveAmountMismatch(
        uint256 orderId,
        uint256 verifiedCredit,
        bytes32 completionTx,
        uint256 transferLogIndex
    ) external onlyOwner nonReentrant {
        Buy memory order = _buys[orderId];
        if (order.user == address(0)) revert UnknownOrder();
        uint256 reported = _completedAmount(orderId, order.user, order.currency);
        if (reported == order.amount || verifiedCredit != order.amount) revert InvalidEvidence();
        _consumeTransfer(completionTx, transferLogIndex);
        _close(orderId, order);
        emit BuyAmountReviewed(
            orderId,
            order.user,
            verifiedCredit,
            reported,
            completionTx,
            transferLogIndex
        );
    }

    /// @notice Free a wallet's slot when a finished order cannot be closed by any other path,
    ///         for example if the Diamond reports another user or recipient for it.
    /// @dev No funds move and no daily limit changes. The record stays, so `reconcile` and the
    ///      manual review still work if the order can be matched later.
    function releaseFinishedOrder(uint256 orderId) external onlyOwner nonReentrant {
        Buy storage order = _active(orderId);
        (, , , uint8 status) = _readOrder(orderId);
        if (status != ST_COMPLETED && status != ST_CANCELLED) revert OrderNotFinished(status);
        order.released = true;
        delete inFlightBuys[order.user];
        emit BuySlotReleased(orderId, order.user, status);
        // A released order skips `reconcile` and the callback, so its cancellation is recorded here.
        if (status == ST_CANCELLED) emit BuyCancelled(orderId, order.user);
    }

    /// @notice Close a route review once, after the owner verifies full delivery to the wallet.
    /// @dev The contract checks the order and the unused reference. The Safe checks the receipt
    ///      off-chain. No funds move and no limit, slot or later order changes. This is final:
    ///      the order can no longer be paid by `recoverMisroutedBuy`.
    function resolveDeliveredBuy(
        uint256 orderId,
        uint256 verifiedCredit,
        bytes32 completionTx,
        uint256 transferLogIndex
    ) external onlyOwner nonReentrant {
        RouteReview memory review = _matchedReview(orderId);
        if (verifiedCredit != review.expected) revert InvalidEvidence();
        _consumeTransfer(completionTx, transferLogIndex);
        delete routeReviews[orderId];
        emit BuyDeliveryReviewed(
            orderId,
            review.wallet,
            verifiedCredit,
            completionTx,
            transferLogIndex
        );
    }

    /// @notice Send a reviewed BUY shortfall once, only to its original signing wallet.
    /// @dev While paused and after restoring direct routing, the Safe attests the completion
    ///      transfer to this integrator and all amounts already credited to the wallet.
    function recoverMisroutedBuy(
        uint256 orderId,
        uint256 previouslyCredited,
        bytes32 completionTx,
        uint256 transferLogIndex
    ) external onlyOwner nonReentrant {
        RouteReview memory review = _matchedReview(orderId);
        if (!buyPaused) revert PauseRequired();
        (bool readable, bool direct) = _readRoute();
        if (!readable) revert ConfigUnreadable();
        if (!direct) revert RoutesThroughIntegrator();
        if (previouslyCredited >= review.expected) revert InvalidEvidence();
        uint256 shortfall = review.expected - previouslyCredited;
        if (shortfall > review.limit) revert InvalidEvidence();
        _consumeTransfer(completionTx, transferLogIndex);
        delete routeReviews[orderId];
        _recoveredUsdc += shortfall;
        usdc.safeTransfer(review.wallet, shortfall);
        emit BuyShortfallPaid(
            orderId,
            review.wallet,
            shortfall,
            previouslyCredited,
            completionTx,
            transferLogIndex
        );
    }

    /// @dev An open review whose order still reads as completed with the same terms.
    function _matchedReview(uint256 orderId) internal view returns (RouteReview memory review) {
        review = routeReviews[orderId];
        if (review.wallet == address(0)) revert UnknownOrder();
        if (_completedAmount(orderId, review.wallet, review.currency) != review.expected)
            revert ConfigUnreadable();
    }

    /// @dev The amount of a completed BUY, once every term of the returned order matches. What
    ///      this contract placed is not proof of what the Diamond returned, so both are compared.
    ///      Whole words are compared, so an order with unexpected bits is refused.
    function _completedAmount(
        uint256 orderId,
        address wallet,
        bytes32 currency
    ) internal view returns (uint256) {
        bytes memory call = abi.encodeCall(IOrderFlow.getOrdersById, (orderId));
        bytes memory out = _read(diamond, call, (1 + ORDER_WORDS) * 32);
        uint256 added = _wordsBeforeId(out);
        // The Diamond encodes BUY as 0. RampIntent uses 1 for the same direction.
        if (
            _word(out, 17 + added) != orderId ||
            _word(out, 11) != ST_COMPLETED ||
            _word(out, 12) != 0 ||
            _word(out, 6) != uint160(userProxy(wallet)) ||
            _word(out, 7) != uint160(wallet) ||
            bytes32(_word(out, 22 + added)) != currency ||
            IB2BGateway(diamond).getOrderIntegrator(orderId) != address(this)
        ) revert ConfigUnreadable();
        return _word(out, 0);
    }

    /// @dev How many words a Diamond upgrade added between the order's type and its ID, for
    ///      example in the dispute. The reply itself says so: its text and list fields follow the
    ///      fixed words one after another, so the length of each gives the offset of the next,
    ///      and the offsets of the last three sit at known distances from the ID and currency.
    ///      Any reply where they do not fit in exactly one place is refused, never guessed.
    function _wordsBeforeId(bytes memory out) internal pure returns (uint256 added) {
        uint256 start;
        assembly ("memory-safe") {
            start := mload(add(out, 0x20))
        }
        uint256 pubkey = _word(out, 8);
        uint256 encUpi = _fieldEnd(out, pubkey, 1);
        uint256 userPubKey = _fieldEnd(out, encUpi, 1);
        uint256 encMerchantUpi = _fieldEnd(out, userPubKey, 1);
        uint256 accounts = _fieldEnd(out, encMerchantUpi, 1);
        _fieldEnd(out, accounts, 32);
        if (start != 32 || pubkey < ORDER_WORDS * 32 || _word(out, 9) != encUpi)
            revert ConfigUnreadable();
        uint256 places;
        for (uint256 i = 0; i <= pubkey / 32 - ORDER_WORDS; i++) {
            if (
                _word(out, 18 + i) == userPubKey &&
                _word(out, 19 + i) == encMerchantUpi &&
                _word(out, 21 + i) == accounts
            ) {
                added = i;
                places++;
            }
        }
        if (places != 1) revert ConfigUnreadable();
    }

    /// @dev Where the text or list at `offset` ends, given the bytes each element takes.
    function _fieldEnd(
        bytes memory out,
        uint256 offset,
        uint256 size
    ) internal pure returns (uint256 end) {
        uint256 length = _word(out, offset / 32);
        if (offset % 32 != 0 || length > out.length) revert ConfigUnreadable();
        end = offset + 32 + ((length * size + 31) / 32) * 32;
        if (end > out.length - 32) revert ConfigUnreadable();
    }

    /// @dev Word `i` of the order. The first word of the reply is the offset of the order.
    function _word(bytes memory out, uint256 i) internal pure returns (uint256 value) {
        if (i >= out.length / 32 - 1) revert ConfigUnreadable();
        assembly ("memory-safe") {
            value := mload(add(add(out, 0x40), mul(i, 0x20)))
        }
    }

    /// @dev A receipt reference prevents reuse. The contract cannot read transaction logs.
    function _consumeTransfer(bytes32 completionTx, uint256 transferLogIndex) internal {
        bytes32 key = keccak256(abi.encode(completionTx, transferLogIndex));
        if (completionTx == bytes32(0) || _usedTransfers[key]) revert InvalidEvidence();
        _usedTransfers[key] = true;
    }

    /// @notice Read the active order in the nine-word format used by the deposit client.
    /// @dev A cancellation closes the slot. Its amount remains reserved against its placement day.
    function recs(
        uint256 orderId
    )
        external
        view
        returns (
            address user,
            uint8 kind,
            uint64 day,
            bool paid,
            uint64 reserved0,
            uint256 amount,
            uint256 reserved1,
            uint256 reserved2,
            bytes32 currency
        )
    {
        Buy storage order = _buys[orderId];
        if (order.user == address(0) || order.released)
            return (address(0), 0, 0, false, 0, 0, 0, 0, bytes32(0));
        return (order.user, KIND_BUY, order.day, order.paid, 0, order.amount, 0, 0, order.currency);
    }

    /// @notice Set operating limits within the immutable ceilings. Each wallet can open at most one BUY.
    function setCaps(
        uint256 perTx,
        uint256 perUserDay,
        uint256 globalDay,
        uint8 buys
    ) external onlyOwner {
        if (
            (pilot && (perTx > PILOT_CAP || perUserDay > PILOT_CAP)) ||
            perTx > perTxCeiling ||
            perUserDay > perUserDayCeiling ||
            globalDay > globalDayCeiling ||
            buys > 1
        ) revert CapAboveCeiling();
        perTxCapUsdc = perTx;
        perUserDayCapUsdc = perUserDay;
        globalDayCapUsdc = globalDay;
        maxInFlightBuys = buys;
        emit CapsSet(perTx, perUserDay, globalDay, buys);
    }

    /// @notice Retain an owner to manage the caps, operator and pause.
    function renounceOwnership() public pure override {
        revert RenounceDisabled();
    }

    /// @dev An operator cannot become the owner. The constructor also sets the first owner here.
    function _transferOwnership(address newOwner) internal override {
        if (operator[newOwner]) revert RoleConflict(newOwner);
        super._transferOwnership(newOwner);
    }

    /// @notice Enable or disable an operator (Kontigo's backend signer).
    /// @dev Never the owner or the verifier, so the key that relays orders cannot verify wallets.
    function setOperator(address who, bool enabled) external onlyOwner {
        if (enabled && (who == owner() || who == verifier)) revert RoleConflict(who);
        operator[who] = enabled;
        emit OperatorSet(who, enabled);
    }

    /// @notice Set the key that verifies wallets after the pilot. Zero leaves it to the owner.
    /// @dev Never an operator, so the key that places orders cannot approve who places them.
    function setVerifier(address who) external onlyOwner {
        if (operator[who]) revert RoleConflict(who);
        verifier = who;
        emit VerifierSet(who);
    }

    /// @notice Allow or disallow a P2P circle.
    function setCircle(uint256 circleId, bool enabled) external onlyOwner {
        circleAllowed[circleId] = enabled;
        emit CircleSet(circleId, enabled);
    }

    /// @notice End the internal pilot after approval. This does not increase any limits.
    function finishPilot() external onlyOwner {
        pilot = false;
        emit PilotFinished();
    }

    /// @notice Configure a later market without changing the wallet proxies.
    function setMarket(bytes32 currency, uint256 channel) external onlyOwner {
        if (pilot || currency == bytes32(0) || currency == "INR" || channel == 0)
            revert InvalidMarket();
        marketCurrency = currency;
        paymentChannel = channel;
        emit MarketSet(currency, channel);
    }

    /// @notice Verify wallets after Kontigo's KYC, or withdraw their verification.
    /// @dev Only the owner verifies during the pilot. The verifier may do it afterwards.
    ///      An operator can only withdraw.
    function setVerified(address[] calldata users, bool enabled) external {
        bool allowed = msg.sender == owner() ||
            (msg.sender == verifier && !(pilot && enabled)) ||
            (operator[msg.sender] && !enabled);
        if (!allowed) revert NotAuthorized();
        for (uint256 i = 0; i < users.length; i++) {
            verified[users[i]] = enabled;
            emit VerifiedSet(users[i], enabled);
        }
    }

    /// @notice Block a wallet's new deposits independently of KYC. Only the owner may lift it.
    function setSuspended(address user, bool enabled) external {
        if (msg.sender != owner() && (!operator[msg.sender] || !enabled)) revert NotAuthorized();
        if (user == address(0)) revert ZeroAddress();
        suspended[user] = enabled;
        emit SuspendedSet(user, enabled);
    }

    /// @notice Pause new deposits. Only the owner may resume them. Existing orders can still settle.
    function setPaused(bool paused) external {
        if (msg.sender != owner() && (!operator[msg.sender] || !paused)) revert NotAuthorized();
        buyPaused = paused;
        emit PausedSet(paused);
    }

    /// @notice The user's canonical UserProxy (CREATE2), deployed or not (interface v1 view).
    function userProxy(address user) public view returns (address) {
        return
            Clones.predictDeterministicAddressWithImmutableArgs(
                proxyImpl,
                abi.encodePacked(user, address(this)),
                bytes32(uint256(uint160(user))),
                address(this)
            );
    }

    /// @notice EIP-712 digest of a RampIntent, for off-chain cross-checks.
    function intentDigest(
        address user,
        uint8 kind,
        PlaceParams calldata p,
        uint256 nonce,
        uint256 deadline
    ) public view returns (bytes32) {
        return
            _hashTypedDataV4(
                keccak256(
                    abi.encode(
                        INTENT_TYPEHASH,
                        user,
                        kind,
                        p.usdcAmount,
                        p.currency,
                        p.fiatAmountLimit,
                        keccak256(bytes(p.pubKey)),
                        p.payoutCommit,
                        nonce,
                        deadline
                    )
                )
            );
    }

    function _exec(address user, bytes memory data) internal {
        UserProxy(userProxy(user)).execute(diamond, data, address(usdc), 0);
    }

    /// @dev Disputes open after an order is terminal, when its record may be gone, so
    ///      ownership is read from the Diamond: the order came through this integrator
    ///      and its order.user is a proxy this contract deployed.
    function _disputeOwner(uint256 orderId) internal view returns (address user) {
        if (IB2BGateway(diamond).getOrderIntegrator(orderId) != address(this))
            revert UnknownOrder();
        (, address proxy, , ) = _readOrder(orderId);
        user = proxyOwner[proxy];
        if (user == address(0)) revert UnknownOrder();
    }

    function _useIntent(Signed calldata s, PlaceParams calldata p) internal {
        if (block.timestamp > s.deadline) revert IntentExpired();
        _requireUnusedNonce(s.user, s.nonce);
        nonceUsed[s.user][s.nonce] = true;
        bytes32 digest = intentDigest(s.user, KIND_BUY, p, s.nonce, s.deadline);
        if (!_isSignedBy(s.user, digest, s.sig)) revert BadIntent();
        // After the signature, so a fiat the user did not sign is always BadIntent. The
        // Diamond reads a limit of 0 as "no limit": the order would be placed at whatever
        // the live price gives, and every Kontigo order carries the exact amount quoted.
        if (p.fiatAmountLimit == 0) revert ZeroFiatAmount();
        if (p.currency == "VEN" && p.fiatAmountLimit % 10_000 != 0) revert FractionalCent();
    }

    function _requireUnusedNonce(address wallet, uint256 nonce) internal view {
        if (nonceUsed[wallet][nonce]) revert IntentUsed();
        if (nonceCancelled[wallet][nonce]) revert IntentCancelled();
    }

    /// @dev `message` is the EIP-712 struct hash the wallet signed, valid until `deadline`.
    function _requireSigned(
        address wallet,
        bytes32 message,
        uint256 deadline,
        bytes calldata signature
    ) internal view {
        if (block.timestamp > deadline) revert IntentExpired();
        if (!_isSignedBy(wallet, _hashTypedDataV4(message), signature)) revert BadIntent();
    }

    /// @dev Accepts the wallet's own key first, then ERC-1271. A wallet with an EIP-7702
    ///      delegation has code, and SignatureChecker alone would ask only that code, so a
    ///      delegate without ERC-1271 would block a key that still controls the wallet.
    function _isSignedBy(
        address wallet,
        bytes32 digest,
        bytes calldata signature
    ) internal view returns (bool) {
        (address signer, ECDSA.RecoverError err, ) = ECDSA.tryRecoverCalldata(digest, signature);
        if (err == ECDSA.RecoverError.NoError && signer == wallet) return true;
        return SignatureChecker.isValidERC1271SignatureNow(wallet, digest, signature);
    }

    /// @dev Word 1 of getIntegratorConfig is usdcThroughIntegrator. Read raw, so a struct
    ///      that grows at the end does not break this contract (hype-house).
    function _readRoute() internal view returns (bool readable, bool direct) {
        (bool ok, bytes memory out) = diamond.staticcall(
            abi.encodeWithSignature("getIntegratorConfig(address)", address(this))
        );
        if (!ok || out.length < 64) return (false, false);
        uint256 word1;
        assembly ("memory-safe") {
            word1 := mload(add(out, 0x40))
        }
        return (true, word1 == 0);
    }

    /// @dev Words 0, 6, 7 and 11 of the order. Read raw (hype-house), so a Diamond upgrade that
    ///      adds a field after them, such as in the dispute, cannot block a cancellation, a
    ///      reconciliation, a dispute or the release of a finished order.
    function _readOrder(
        uint256 orderId
    ) internal view returns (uint256 amount, address user, address recipient, uint8 status) {
        // The offset of the order, then its first 12 words.
        bytes memory call = abi.encodeCall(IOrderFlow.getOrdersById, (orderId));
        bytes memory out = _read(diamond, call, 13 * 32);
        uint256[3] memory words;
        assembly ("memory-safe") {
            amount := mload(add(out, 0x40))
            mstore(words, mload(add(out, 0x100)))
            mstore(add(words, 0x20), mload(add(out, 0x120)))
            mstore(add(words, 0x40), mload(add(out, 0x1a0)))
        }
        return (amount, address(uint160(words[0])), address(uint160(words[1])), uint8(words[2]));
    }

    /// @dev At or below its threshold the Diamond adds a fee, so the merchant would expect more
    ///      fiat than the wallet signed. Read in the placement transaction. Zero means no fee.
    function _requireNoSmallOrderFee(uint256 amount, bytes32 currency) internal view {
        bytes memory call = abi.encodeWithSignature("getSmallOrderThreshold(bytes32)", currency);
        uint256 threshold = abi.decode(_read(diamond, call, 32), (uint256));
        if (amount <= threshold) revert SmallOrderNotSupported(amount, threshold);
    }

    /// @dev P2P.me's user blacklist. The Diamond leaves this check to the integrator. Its
    ///      ReputationManager is read at every placement, so a replacement applies at once.
    ///      The order stops if there is none or it does not answer.
    function _requireNotBlacklisted(address wallet, address proxy) internal view {
        bytes memory call = abi.encodeCall(IReputationManagerGetter.getReputationManager, ());
        address manager = abi.decode(_read(diamond, call, 32), (address));
        if (_isBlacklisted(manager, wallet)) revert Blacklisted(wallet);
        if (_isBlacklisted(manager, proxy)) revert Blacklisted(proxy);
    }

    function _isBlacklisted(address manager, address user) internal view returns (bool) {
        bytes memory call = abi.encodeCall(IReputationManager.rmusers, (user));
        return abi.decode(_read(manager, call, 96), (IReputationManager.RmUser)).isBlacklisted;
    }

    /// @dev A failed call, an address without code or a short answer all stop the order.
    function _read(
        address target,
        bytes memory data,
        uint256 minLength
    ) internal view returns (bytes memory out) {
        bool ok;
        (ok, out) = target.staticcall(data);
        if (!ok || out.length < minLength) revert ConfigUnreadable();
    }

    function _ensureProxy(address user) internal returns (address proxy) {
        proxy = userProxy(user);
        if (proxy.code.length == 0) {
            address deployed = Clones.cloneDeterministicWithImmutableArgs(
                proxyImpl,
                abi.encodePacked(user, address(this)),
                bytes32(uint256(uint160(user)))
            );
            assert(deployed == proxy);
            proxyOwner[proxy] = user;
            emit UserProxyDeployed(user, proxy);
        }
    }
}
