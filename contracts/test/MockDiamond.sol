// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

import { IP2PIntegrator } from "../interfaces/IP2PIntegrator.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import { Clones } from "@openzeppelin/contracts/proxy/Clones.sol";

interface IUserProxyView {
    function owner() external view returns (address);
    function integrator() external view returns (address);
}

/**
 * @title MockDiamond
 * @notice Simulates the P2P Diamond for testing.
 *         - B2BGatewayFacet.placeB2BOrder + onB2BOrderComplete callback (BUY)
 *         - B2BGatewayFacet.placeB2BSellOrder (SELL via the gateway; no
 *           integrator completion callback — integrators reconcile via
 *           polling, matching real Diamond behaviour)
 *         - OrderFlowFacet.placeOrder/acceptOrder/setSellOrderUpi/completeOrder
 *           kept for legacy tests that bypass the gateway.
 *
 *         Sell orders share the same `nextOrderId` counter as buy orders to
 *         match real Diamond behavior; different data shapes live in
 *         separate mappings.
 */
contract MockDiamond {
    using SafeERC20 for IERC20;

    enum SellStatus {
        PLACED,
        ACCEPTED,
        PAID,
        COMPLETED,
        CANCELLED
    }

    IERC20 public usdc;
    uint256 public nextOrderId = 1;

    struct Order {
        address integrator;
        address user;
        uint256 amount;
        bytes32 currency;
        address recipientAddr;
        bool completed;
        bool cancelled;
        bool paid; // set by paidBuyOrder — a claim, not a settlement
        bool accepted; // an LP has taken the order; required before PAID
    }

    struct SellOrder {
        address user; // = order.user (integrator address in our flow)
        uint256 amount;
        bytes32 currency;
        SellStatus status;
        string encUpi; // user's UPI encrypted to merchant
        string merchantPubkey;
        address acceptedMerchant; // set on accept; surfaced via getOrdersById
        uint8 disputeRaisedBy; // test-only: mirror Diamond's Dispute.raisedBy
        uint8 disputeStatus; // test-only: mirror Diamond's Dispute.status
    }

    /// @notice SELL fee in bps, charged on top of principal (real Diamond charges
    ///         a fee; the base mock charged zero, masking the #44 strand). 0 =
    ///         legacy fee-free behaviour, so existing tests are unaffected.
    uint256 public sellFeeBps;

    function setSellFeeBps(uint256 bps) external {
        sellFeeBps = bps;
    }

    /// @dev Integration resolution (#35 -> main): `main` charges a FLAT `sellFee`,
    ///      the Showdown branch added a PROPORTIONAL `sellFeeBps`. Both are
    ///      honoured so either suite's fixtures work unchanged.
    function _sellFee(uint256 amount) internal view returns (uint256) {
        return sellFee + (amount * sellFeeBps) / 10_000;
    }

    mapping(address => bool) public activeIntegrators;
    mapping(address => address) public integratorProxyImpl;
    mapping(uint256 => Order) public orders;
    mapping(uint256 => SellOrder) public sellOrders;

    event MockOrderPlaced(uint256 orderId, address integrator, address user, uint256 amount);
    event MockOrderCompleted(uint256 orderId);
    event MockOrderCancelled(uint256 orderId);
    /// @notice Mirrors B2BGatewayFacet.B2BIntegratorCallbackFailed: protocol-side
    ///         completion / cancellation is best-effort vs the integrator
    ///         callback. Protocol state finalises even if onOrderComplete /
    ///         onOrderCancel reverts.
    event MockIntegratorCallbackFailed(uint256 orderId, address integrator, bytes reason);
    event MockSellOrderPlaced(uint256 orderId, address user, uint256 amount, bytes32 currency);
    event MockSellOrderAccepted(uint256 orderId);
    event MockSellOrderPaid(uint256 orderId);
    event MockSellOrderCompleted(uint256 orderId);
    event MockSellOrderCancelled(uint256 orderId, uint256 refundedAmount);

    constructor(address _usdc) {
        usdc = IERC20(_usdc);
    }

    function registerIntegrator(address integrator, address proxyImpl) external {
        activeIntegrators[integrator] = true;
        integratorProxyImpl[integrator] = proxyImpl;
    }

    /**
     * @notice Simulates B2BGatewayFacet.placeB2BOrder. Proxy-only: the caller MUST
     *         be a UserProxy whose integrator() points to a registered integrator,
     *         and whose address re-derives correctly under CREATE2 against that
     *         integrator's pinned proxyImpl. Mirrors the real
     *         B2BGatewayFacet._resolveIntegrator (no isAuthorizedProxy callback).
     */
    /* ── Adversarial modes ────────────────────────────────────────────────
     *
     * An integrator's own defences against a misbehaving Diamond cannot be
     * tested by a Diamond that always behaves. These switches let a test drive
     * the gateway off the happy path deliberately. All default false, so
     * existing suites are unaffected.
     */

    /// @notice Mirrors `B2BGatewayStorage.IntegratorConfig.usdcThroughIntegrator`.
    ///         The real gateway routes settlement on this but passes
    ///         `recipientAddr` to `onOrderComplete` in BOTH branches — the
    ///         asymmetry an integrator's routing alarm has to survive.
    bool public usdcThroughIntegrator;
    /// @notice Place without ever calling `validateOrder`.
    bool public skipValidation;
    /// @notice Call `validateOrder` twice for one placement.
    bool public doubleValidate;
    /// @notice Call `validateOrder` with an amount the integrator did not ask for.
    bool public tamperValidationAmount;
    /// @notice Hand back an order id that has already been used.
    uint256 public forceOrderId;

    function setUsdcThroughIntegrator(bool v) external {
        usdcThroughIntegrator = v;
    }

    /**
     * @notice Mirrors `B2BGatewayFacet.getIntegratorConfig`, including the
     *         field ORDER of the deployed struct — five words, with the
     *         routing flag at word 1 and `proxyImpl` last.
     * @dev    The order is the point. `cancelCallbackEnabled` was inserted in
     *         the middle, which is what makes a stale typed decode read
     *         `proxyImpl` as zero. An integrator that reads word 1 raw is
     *         unaffected, and this mock has to have the same shape for that to
     *         mean anything in a test.
     */
    struct IntegratorConfigView {
        bool isActive;
        bool usdcThroughIntegrator;
        bool cancelCallbackEnabled;
        uint256 activeOrderCount;
        address proxyImpl;
    }

    /// @notice Set false to simulate a Diamond whose config cannot be read.
    bool public configReadable = true;

    function setConfigReadable(bool v) external {
        configReadable = v;
    }

    function getIntegratorConfig(
        address integrator
    ) external view returns (IntegratorConfigView memory cfg) {
        require(configReadable, "config unreadable");
        cfg.isActive = true;
        cfg.usdcThroughIntegrator = usdcThroughIntegrator;
        cfg.cancelCallbackEnabled = false;
        cfg.activeOrderCount = 0;
        cfg.proxyImpl = integratorProxyImpl[integrator];
    }

    function setSkipValidation(bool v) external {
        skipValidation = v;
    }

    function setDoubleValidate(bool v) external {
        doubleValidate = v;
    }

    function setTamperValidationAmount(bool v) external {
        tamperValidationAmount = v;
    }

    function setForceOrderId(uint256 id) external {
        forceOrderId = id;
    }

    /* ── p2p.me's user blacklist (GetterFacet.getReputationManager) ───────
     *
     * Unset by default (address(0)): an integrator that reads the blacklist
     * finds none, so existing suites are unaffected. `noReputationGetter`
     * makes the getter revert the way a Diamond that does not route it does
     * (Base Sepolia today).
     */
    address public reputationManager;
    bool public noReputationGetter;

    function setReputationManager(address rm) external {
        reputationManager = rm;
    }

    function setNoReputationGetter(bool v) external {
        noReputationGetter = v;
    }

    function getReputationManager() external view returns (address) {
        require(!noReputationGetter, "Diamond: Function does not exist");
        return reputationManager;
    }

    function placeB2BOrder(
        address user,
        uint256 amount,
        bytes32 currency,
        address recipientAddr,
        string calldata pubKey,
        uint256 /* circleId */,
        uint256 /* preferredPaymentChannelConfigId */,
        uint256 /* fiatAmountLimit */
    ) external returns (uint256 orderId) {
        address effectiveIntegrator = _resolveIntegrator();

        if (!skipValidation) {
            bool allowed = IP2PIntegrator(effectiveIntegrator).validateOrder(
                user,
                tamperValidationAmount ? amount + 1 : amount,
                currency
            );
            require(allowed, "Validation failed");
            if (doubleValidate) {
                IP2PIntegrator(effectiveIntegrator).validateOrder(user, amount, currency);
            }
        }

        orderId = forceOrderId != 0 ? forceOrderId : nextOrderId++;
        placedAtOf[orderId] = block.timestamp;
        buyPubKeyOf[orderId] = pubKey;
        // What the real Diamond records as the order's fiatAmount: the USDC
        // principal at the currency's buy price (6 decimals both).
        fiatAmountOf[orderId] = (amount * buyPriceOf[currency]) / 1e6;
        orders[orderId] = Order({
            integrator: effectiveIntegrator,
            user: user,
            amount: amount,
            currency: currency,
            recipientAddr: recipientAddr,
            completed: false,
            cancelled: false,
            paid: false,
            accepted: false
        });
        orderPlacedAt[orderId] = block.timestamp;

        emit MockOrderPlaced(orderId, effectiveIntegrator, user, amount);
    }

    /**
     * @notice Simulates B2BGatewayFacet.placeB2BSellOrder.
     */
    function placeB2BSellOrder(
        address user,
        uint256 amount,
        bytes32 currency,
        string calldata /* userPubKey */,
        uint256 circleId,
        uint256 /* preferredPaymentChannelConfigId */,
        uint256 /* fiatAmountLimit */
    ) external returns (uint256 orderId) {
        // The real Diamond rejects circleId 0 (no such circle). Mirror that so
        // tests catch integrators that forget to pass a valid circle.
        require(circleId != 0, "InvalidCircle");

        address effectiveIntegrator = _resolveIntegrator();

        bool allowed = IP2PIntegrator(effectiveIntegrator).validateOrder(user, amount, currency);
        require(allowed, "Validation failed");

        orderId = nextOrderId++;
        sellOrders[orderId] = SellOrder({
            user: user,
            amount: amount,
            currency: currency,
            status: SellStatus.PLACED,
            encUpi: "",
            merchantPubkey: "",
            acceptedMerchant: address(0),
            disputeRaisedBy: 0,
            disputeStatus: 0
        });
        sellOrderIntegrator[orderId] = effectiveIntegrator;
        orderPlacedAt[orderId] = block.timestamp;
        emit MockSellOrderPlaced(orderId, user, amount, currency);
    }

    /// Mirrors the real B2BGatewayFacet._resolveIntegrator: proxy-only,
    /// facet-side CREATE2 derivation. The integrator only commits to a
    /// proxyImpl at registration; the gateway re-derives clone addresses
    /// itself (no runtime trust on the integrator).
    function _resolveIntegrator() internal view returns (address) {
        if (msg.sender.code.length == 0) revert("Not active integrator");

        address integrator;
        try IUserProxyView(msg.sender).integrator() returns (address ig) {
            integrator = ig;
        } catch {
            revert("Not active integrator");
        }
        if (!activeIntegrators[integrator]) revert("Not active integrator");
        address proxyImpl = integratorProxyImpl[integrator];
        if (proxyImpl == address(0)) revert("Not active integrator");

        address ownerAddr;
        try IUserProxyView(msg.sender).owner() returns (address o) {
            ownerAddr = o;
        } catch {
            revert("Not active integrator");
        }
        if (ownerAddr == address(0)) revert("Not active integrator");

        address expected = Clones.predictDeterministicAddressWithImmutableArgs(
            proxyImpl,
            abi.encodePacked(ownerAddr, integrator),
            bytes32(uint256(uint160(ownerAddr))),
            integrator
        );
        if (expected != msg.sender) revert("Not active integrator");
        return integrator;
    }

    /**
     * @notice Simulates order completion: transfers USDC to recipientAddr and
     *         calls onOrderComplete. Mirrors B2BGatewayFacet.onB2BOrderComplete:
     *         the integrator callback is wrapped in try/catch — protocol-side
     *         completion (USDC routing, status update) finalizes regardless of
     *         whether the integrator's hook succeeds. Caller must fund this
     *         contract with USDC first.
     */
    function simulateOrderComplete(uint256 orderId) external {
        Order storage order = orders[orderId];
        require(!order.completed, "Already completed");
        // A CANCELLED BUY is NOT terminal on the real Diamond: OrderFlowHelper
        // lets an admin re-open a CANCELLED BUY to PAID and complete from there
        // (the dispute path). `orders` here is the BUY mapping, so completing a
        // cancelled order is a faithful transition to model, not an impossible
        // one — the prior `require(!cancelled)` was stricter than the protocol.
        // See #56 (mirror of #41: a mock encoding a belief about the Diamond
        // rather than the Diamond's code).
        order.completed = true;

        // Routing follows the flag, exactly as B2BGatewayFacet does.
        if (usdcThroughIntegrator) {
            usdc.safeTransfer(order.integrator, order.amount);
        } else {
            usdc.safeTransfer(order.recipientAddr, order.amount);
        }

        // ...but the callback carries `recipientAddr` in BOTH branches. This
        // is not an oversight in the mock; it is what the real gateway does,
        // and it is the reason an integrator cannot detect a mis-registration
        // from this argument.
        try
            IP2PIntegrator(order.integrator).onOrderComplete(
                orderId,
                order.user,
                order.amount,
                order.recipientAddr
            )
        {
            // ok
        } catch (bytes memory reason) {
            emit MockIntegratorCallbackFailed(orderId, order.integrator, reason);
        }

        emit MockOrderCompleted(orderId);
    }

    // ─── Buyer-driven transitions (the REAL order.user gate) ──────────
    //
    // These mirror the live Diamond, which authorises `paidBuyOrder` and
    // `cancelOrder` against `order.user` — NOT against the placer, and NOT
    // against `recipientAddr`. Verified by eth_call on both the Base mainnet
    // Diamond (0x4cad6eC90e65baBec9335cAd728DDC610c316368) and the Base Sepolia
    // Diamond (0xeb0BB8E3c014D915D9B2df03aBB130a1Fb44beb9): from `order.user`
    // the call clears the ACL and fails only on a status/expiry check, while
    // every other caller — including the order's own `recipientAddr` — reverts
    // NotAuthorized() (0xea8e4eb5).
    //
    // Their ABSENCE from this mock is why a payment link could be placed and
    // never paid, with the entire test suite green: nothing here could refuse
    // the relayer, so nothing here noticed that the real Diamond does.

    error NotAuthorized();
    error OrderStatusInvalid();

    /// @notice An LP takes the order. Required before it can be marked paid,
    ///         because there is no one to have sent fiat to until then.
    function simulateOrderAccepted(uint256 orderId) external {
        Order storage order = orders[orderId];
        require(order.integrator != address(0), "Unknown order");
        require(!order.completed && !order.cancelled, "Terminal");
        order.accepted = true;
        acceptedAtOf[orderId] = block.timestamp;
        acceptedByOf[orderId] = msg.sender;
    }

    /// @notice An LP takes the order AND shares where to pay: `encUpi` is the
    ///         payout address encrypted to the customer's key (`buyPubKeyOf`),
    ///         as on the real Diamond. Lets the customer's pay-to-UPI screen be
    ///         tested in a browser against a local node.
    function simulateOrderAcceptedWithUpi(uint256 orderId, string calldata encUpi) external {
        Order storage order = orders[orderId];
        require(order.integrator != address(0), "Unknown order");
        require(!order.completed && !order.cancelled && !order.paid, "Terminal");
        order.accepted = true;
        acceptedAtOf[orderId] = block.timestamp;
        acceptedByOf[orderId] = msg.sender;
        encUpiOf[orderId] = encUpi;
        // What the customer is charged once matched: principal plus the
        // small-order fee, at the buy price (the real Diamond's actualFiatAmount).
        uint256 fee = order.amount < smallOrderThresholdOf[order.currency]
            ? smallOrderFixedFeeBuyOf[order.currency]
            : 0;
        actualFiatOf[orderId] = ((order.amount + fee) * buyPriceOf[order.currency]) / 1e6;
    }

    event MockOrderPaid(uint256 orderId, address caller);
    event MockOrderCancelledBy(uint256 orderId, address caller);

    /// @notice Marks a BUY order's fiat leg as sent. PAID is a CLAIM: it moves
    ///         no USDC. Settlement is `simulateOrderComplete`, which on the real
    ///         Diamond only the accepting LP can trigger.
    /// @dev Requires ACCEPTED, matching the live Diamond. A PLACED order has no
    ///      LP yet, so there is nobody the fiat could have been sent to — the
    ///      earlier version of this mock allowed PLACED and let tests exercise
    ///      a transition production would reject.
    function paidBuyOrder(uint256 orderId) external {
        Order storage order = orders[orderId];
        if (order.integrator == address(0)) revert OrderStatusInvalid();
        if (msg.sender != order.user) revert NotAuthorized();
        if (order.completed || order.cancelled || order.paid) revert OrderStatusInvalid();
        if (!order.accepted) revert OrderStatusInvalid();

        order.paid = true;
        paidAtOf[orderId] = block.timestamp;
        emit MockOrderPaid(orderId, msg.sender);
    }

    /// @notice Buyer-driven cancellation, under the same `order.user` gate.
    /// @dev A BUY is user-cancellable in PLACED and ACCEPTED only. Once PAID it
    ///      is out of the buyer's hands — the live Diamond allows that transition
    ///      to self/admin, not to `order.user`, and the refund branch belongs to
    ///      SELL/PAY rather than BUY. Modelling it here let the strike tests
    ///      exercise a path the relayer cannot take in production; the real
    ///      sources of a strike are the keeper's TTL cancel and admin/dispute.
    function cancelOrder(uint256 orderId) external {
        Order storage order = orders[orderId];
        if (order.integrator == address(0)) revert OrderStatusInvalid();
        if (msg.sender != order.user) revert NotAuthorized();
        if (order.completed || order.cancelled) revert OrderStatusInvalid();
        if (order.paid) revert OrderStatusInvalid();

        order.cancelled = true;
        try IP2PIntegrator(order.integrator).onOrderCancel(orderId) {
            // ok
        } catch (bytes memory reason) {
            emit MockIntegratorCallbackFailed(orderId, order.integrator, reason);
        }
        emit MockOrderCancelledBy(orderId, msg.sender);
    }

    // ─── BUY disputes (OrderProcessorFacet.raiseDispute) ──────────────────
    /// @notice Each BUY's dispute state (Diamond's Dispute.status: 0 = none,
    ///         1 = raised) and the transfer's last 4 digits. `raisedBy` stays 0:
    ///         that is the USER value, as the Base Sepolia Diamond records a
    ///         dispute from `order.user` (fork-checked, scripts/fork-dispute.ts).
    mapping(uint256 => uint8) public buyDisputeStatus;
    mapping(uint256 => uint256) public buyDisputeTransId;
    error DisputeNotAllowed();
    event MockDisputeRaised(uint256 orderId, address caller, uint256 redactTransId);

    /// @notice Under the same `order.user` gate as `paidBuyOrder`, and the
    ///         live Diamond's rules: a BUY cancelled after being marked paid,
    ///         15 min to 24 h after placement, once.
    function raiseDispute(uint256 orderId, uint256 redactTransId) external {
        Order storage order = orders[orderId];
        if (order.integrator == address(0)) revert OrderStatusInvalid();
        if (msg.sender != order.user) revert NotAuthorized();
        if (!order.cancelled || paidAtOf[orderId] == 0) revert OrderStatusInvalid();
        uint256 age = block.timestamp - placedAtOf[orderId];
        if (age < 15 minutes || age > 24 hours || buyDisputeStatus[orderId] != 0)
            revert DisputeNotAllowed();
        buyDisputeStatus[orderId] = 1;
        buyDisputeTransId[orderId] = redactTransId;
        emit MockDisputeRaised(orderId, msg.sender, redactTransId);
    }

    /// @notice p2p.me's admin settles a BUY dispute: it is no longer open
    ///         (status 2 here; the integrator only tests for "open" = 1). For a
    ///         MERCHANT-fault ruling the order then completes — call
    ///         simulateOrderComplete, which reopens a cancelled BUY as the real
    ///         Diamond's dispute path does. A USER-fault ruling leaves it cancelled.
    function simulateDisputeSettled(uint256 orderId) external {
        if (buyDisputeStatus[orderId] != 1) revert DisputeNotAllowed();
        buyDisputeStatus[orderId] = 2;
    }

    // ─── Dispute ladder (DisputeFacet.appealDispute, Base mainnet) ────────
    /// @notice Each open dispute's tier: 1 once raised, +1 per appeal, max 3.
    ///         Models the live rules the integrator depends on: `order.user`
    ///         only, an open dispute only, not past tier 3. (The appeal window
    ///         and decision SLA are the Diamond's own; not modelled here.)
    mapping(uint256 => uint8) public disputeTierOf;
    error NotDisputeUser();
    error DisputeNotRaised();
    error DisputeAtFinalTier();
    event MockDisputeAppealed(uint256 orderId, address caller, uint8 toTier);

    function appealDispute(uint256 orderId) external {
        Order storage order = orders[orderId];
        if (msg.sender != order.user) revert NotDisputeUser();
        if (buyDisputeStatus[orderId] != 1) revert DisputeNotRaised();
        uint8 tier = disputeTierOf[orderId] == 0 ? 1 : disputeTierOf[orderId];
        if (tier >= 3) revert DisputeAtFinalTier();
        disputeTierOf[orderId] = tier + 1;
        emit MockDisputeAppealed(orderId, msg.sender, tier + 1);
    }

    /**
     * @notice Simulates B2BGatewayFacet.onB2BOrderCancelled: gateway-side
     *         cancellation calls the integrator's onOrderCancel under
     *         try/catch (best-effort). Used in tests to verify the
     *         integrator's daily-count slot is released on cancellation.
     */
    function simulateOrderCancelled(uint256 orderId) external {
        Order storage order = orders[orderId];
        require(!order.completed, "Already completed");
        require(!order.cancelled, "Already cancelled");
        order.cancelled = true;

        try IP2PIntegrator(order.integrator).onOrderCancel(orderId) {
            // ok
        } catch (bytes memory reason) {
            emit MockIntegratorCallbackFailed(orderId, order.integrator, reason);
        }

        emit MockOrderCancelled(orderId);
    }

    // ─── Disputes: OrderProcessorFacet + B2BGatewayFacet ────────────
    //
    // Mirrors the live ACL on raiseDispute / appealDispute: ONLY `order.user`
    // may call them (contracts-v4 OrderProcessorFacet; raise reverts
    // NotAuthorized(), appeal NotDisputeUser()). On a B2B SELL `order.user` is
    // the seller's proxy, so an integrator that places SELLs through a proxy
    // must forward both itself. The raise windows, status rules and appeal
    // ladder match the live facet, with the INR values: a pending tier-1/2
    // decision is appealable for 4h, and an undecided tier becomes appealable
    // once its SLA (24h at tier 1, 72h at tier 2) lapses. Tier 3 is final.

    error NotDisputeUser();
    error CannotRaiseDisputeTwice();
    error DisputeAlreadySettled();
    error DisputeNotRaised();
    error DisputeAtFinalTier();
    error DisputeAppealNotDue();
    error DisputeAppealWindowClosed();
    error DisputeTimeNotReached();
    error DisputeTimeExpired();
    error InvalidOrderStatusToRaiseDispute();

    /// @notice orderId => integrator a B2B SELL was placed through (BUYs keep
    ///         theirs on `orders[id].integrator`).
    mapping(uint256 => address) public sellOrderIntegrator;
    mapping(uint256 => uint256) public orderPlacedAt;
    mapping(uint256 => uint256) public disputeRedactTransId;
    /// @notice 0 = no dispute, else the tier (1..3) the dispute sits at.
    mapping(uint256 => uint8) public disputeTier;
    /// @notice DisputeStatus for BUY orders (SELL keeps it on the SellOrder):
    ///         0 DEFAULT, 1 RAISED, 2 SETTLED.
    mapping(uint256 => uint8) public buyDisputeStatus;
    mapping(uint256 => uint256) public disputeTierSince;
    /// @notice Non-zero while a tier-1/2 decision is pending appeal.
    mapping(uint256 => uint256) public disputeDecidedAt;

    uint256 public constant DISPUTE_APPEAL_WINDOW = 4 hours;
    uint256 public constant DISPUTE_SLA_TIER1 = 24 hours;
    uint256 public constant DISPUTE_SLA_TIER2 = 72 hours;

    event MockDisputeRaised(uint256 orderId, address caller, uint256 redactTransId);
    event MockDisputeAppealed(uint256 orderId, address caller, uint8 tier);

    /// @notice Mock of B2BGatewayFacet.getOrderIntegrator: address(0) for an
    ///         order that did not come through the gateway.
    function getOrderIntegrator(uint256 orderId) external view returns (address) {
        address b = orders[orderId].integrator;
        return b != address(0) ? b : sellOrderIntegrator[orderId];
    }

    function raiseDispute(uint256 orderId, uint256 redactTransId) external {
        Order storage b = orders[orderId];
        if (b.integrator != address(0)) {
            uint8 st = buyDisputeStatus[orderId];
            if (st == 1) revert CannotRaiseDisputeTwice();
            if (st == 2) revert DisputeAlreadySettled();
            if (msg.sender != b.user) revert NotAuthorized();
            uint256 t0 = orderPlacedAt[orderId];
            if (block.timestamp < t0 + 15 minutes) revert DisputeTimeNotReached();
            if (block.timestamp > t0 + 24 hours) revert DisputeTimeExpired();
            if (!b.cancelled || !b.paid) revert InvalidOrderStatusToRaiseDispute();
            buyDisputeStatus[orderId] = 1;
        } else {
            SellOrder storage o = sellOrders[orderId];
            if (o.disputeStatus == 1) revert CannotRaiseDisputeTwice();
            if (o.disputeStatus == 2) revert DisputeAlreadySettled();
            // An unknown id has user == address(0), so it fails here too, as live.
            if (msg.sender != o.user) revert NotAuthorized();
            uint256 t0 = orderPlacedAt[orderId];
            if (block.timestamp < t0 + 30 minutes) revert DisputeTimeNotReached();
            if (block.timestamp > t0 + 7 days) revert DisputeTimeExpired();
            if (o.status != SellStatus.COMPLETED) revert InvalidOrderStatusToRaiseDispute();
            o.disputeStatus = 1;
        }
        disputeTier[orderId] = 1;
        disputeTierSince[orderId] = block.timestamp;
        disputeDecidedAt[orderId] = 0;
        disputeRedactTransId[orderId] = redactTransId;
        emit MockDisputeRaised(orderId, msg.sender, redactTransId);
    }

    /// @notice Test-only: the current tier (1 or 2) records a decision that is
    ///         pending appeal, as a USER-fault ruling is on the live Diamond.
    function simulateDisputeDecision(uint256 orderId) external {
        uint8 tier = disputeTier[orderId];
        require(tier == 1 || tier == 2, "No appealable tier");
        disputeDecidedAt[orderId] = block.timestamp;
    }

    function appealDispute(uint256 orderId) external {
        Order storage b = orders[orderId];
        bool isBuy = b.integrator != address(0);
        uint8 st = isBuy ? buyDisputeStatus[orderId] : sellOrders[orderId].disputeStatus;
        if (st != 1) revert DisputeNotRaised();
        if (msg.sender != (isBuy ? b.user : sellOrders[orderId].user)) revert NotDisputeUser();
        uint8 tier = disputeTier[orderId];
        uint256 decidedAt = disputeDecidedAt[orderId];
        if (decidedAt != 0) {
            if (block.timestamp >= decidedAt + DISPUTE_APPEAL_WINDOW) {
                revert DisputeAppealWindowClosed();
            }
        } else {
            if (tier >= 3) revert DisputeAtFinalTier();
            uint256 sla = tier == 1 ? DISPUTE_SLA_TIER1 : DISPUTE_SLA_TIER2;
            if (block.timestamp < disputeTierSince[orderId] + sla) revert DisputeAppealNotDue();
        }
        disputeTier[orderId] = tier + 1;
        disputeTierSince[orderId] = block.timestamp;
        disputeDecidedAt[orderId] = 0;
        emit MockDisputeAppealed(orderId, msg.sender, tier + 1);
    }

    // ─── SELL: OrderFlowFacet ────────────────────────────────────────

    /**
     * @notice Mocks OrderFlowFacet.placeOrder. Only SELL (orderType=1)
     *         supported — buy/pay flows go through placeB2BOrder above.
     */
    function placeOrder(
        string calldata /* pubKey */,
        uint256 amount,
        address /* recipientAddr */,
        uint8 orderType,
        string calldata /* userUpi */,
        string calldata /* userPubKey */,
        bytes32 currency,
        uint256 /* preferredPaymentChannelConfigId */,
        uint256 /* circleId */,
        uint256 /* fiatAmountLimit */
    ) external returns (uint256 orderId) {
        require(orderType == 1, "MockDiamond: only SELL");
        orderId = nextOrderId++;
        sellOrders[orderId] = SellOrder({
            user: msg.sender,
            amount: amount,
            currency: currency,
            status: SellStatus.PLACED,
            encUpi: "",
            merchantPubkey: "",
            acceptedMerchant: address(0),
            disputeRaisedBy: 0,
            disputeStatus: 0
        });
        orderPlacedAt[orderId] = block.timestamp;
        emit MockSellOrderPlaced(orderId, msg.sender, amount, currency);
    }

    /// @notice Test-driven merchant accept. Real Diamond restricts to
    ///         registered merchants; mock skips that check.
    function acceptSellOrder(uint256 orderId, string calldata merchantPubkey) external {
        SellOrder storage o = sellOrders[orderId];
        require(o.status == SellStatus.PLACED, "Bad state");
        o.status = SellStatus.ACCEPTED;
        o.merchantPubkey = merchantPubkey;
        o.acceptedMerchant = msg.sender;
        emit MockSellOrderAccepted(orderId);
    }

    /**
     * @notice Mocks OrderFlowFacet.setSellOrderUpi. The LIVE facet wraps its USDC
     *         pull in try/catch and, on a failed pull, AUTO-CANCELS the order and
     *         returns success (it does NOT revert) — so a successful call is not
     *         proof of delivery. This mock mirrors that: it try/catches the pull
     *         via the external `_pullFor` shim, moving to PAID on success and to
     *         CANCELLED (returning normally) on failure. (audit #3)
     */
    function setSellOrderUpi(
        uint256 orderId,
        string calldata encUpi,
        uint256 /* updatedAmount */
    ) external {
        SellOrder storage o = sellOrders[orderId];
        require(o.status == SellStatus.ACCEPTED, "Bad state");
        require(msg.sender == o.user, "Only order.user");
        o.encUpi = encUpi;
        uint256 needed = o.amount + _sellFee(o.amount); // actualUsdtAmount (principal + fee)
        // Test hook: force the live facet's "pull failed → auto-cancel, return
        // success (no revert)" branch even when the proxy is fully funded, so the
        // integrator's deliverFiatPayout status-read-back (#2) can be exercised
        // deterministically without contriving an underfunding.
        if (forceSellUpiAutoCancel) {
            o.status = SellStatus.CANCELLED;
            emit MockSellOrderCancelled(orderId, 0);
            return;
        }
        // Test hook (#96): return success while neither pulling nor changing
        // status — the "neither PAID nor CANCELLED" post-state the integrator's
        // Unsettled branch exists for.
        if (forceSellUpiNoOp) {
            return;
        }
        // try/catch the pull exactly like the live facet. `_pullFor` is external so
        // the failure is caught here instead of bubbling up as a revert.
        try this._pullFor(o.user, needed) {
            o.status = SellStatus.PAID;
            emit MockSellOrderPaid(orderId);
        } catch {
            // Underfunded / failed pull → auto-cancel, return success. Nothing was
            // pulled, so there is nothing to refund; the principal the integrator
            // parked on the proxy stays there for reconcileWithdrawal to recover.
            o.status = SellStatus.CANCELLED;
            emit MockSellOrderCancelled(orderId, 0);
        }
    }

    /// @notice Test-only: when set, setSellOrderUpi takes the live Diamond's
    ///         auto-cancel-and-return-success branch (see #2/#3) regardless of
    ///         proxy funding, so the integrator's post-execute status check can be
    ///         tested directly.
    bool public forceSellUpiAutoCancel;

    function setForceSellUpiAutoCancel(bool v) external {
        forceSellUpiAutoCancel = v;
    }

    /// @notice Test-only (#96): setSellOrderUpi returns success without pulling
    ///         or moving status off ACCEPTED.
    bool public forceSellUpiNoOp;

    function setForceSellUpiNoOp(bool v) external {
        forceSellUpiNoOp = v;
    }

    /// @dev External so setSellOrderUpi can try/catch it (Solidity only catches
    ///      external calls). Reverts if the integrator underfunded/underapproved.
    function _pullFor(address from, uint256 amount) external {
        require(msg.sender == address(this), "internal");
        usdc.safeTransferFrom(from, address(this), amount);
    }

    function completeSellOrder(uint256 orderId) external {
        SellOrder storage o = sellOrders[orderId];
        require(o.status == SellStatus.PAID, "Bad state");
        o.status = SellStatus.COMPLETED;
        emit MockSellOrderCompleted(orderId);
    }

    /**
     * @notice Mocks cancellation. If cancelled while PAID, USDC refunded
     *         to order.user (= integrator).
     */
    function cancelSellOrder(uint256 orderId) external {
        SellOrder storage o = sellOrders[orderId];
        require(o.status != SellStatus.COMPLETED && o.status != SellStatus.CANCELLED, "Bad state");
        bool wasPaid = (o.status == SellStatus.PAID);
        o.status = SellStatus.CANCELLED;
        uint256 refund = 0;
        if (wasPaid) {
            // Refund what was pulled (principal + fee).
            refund = o.amount + _sellFee(o.amount);
            usdc.safeTransfer(o.user, refund);
        }
        emit MockSellOrderCancelled(orderId, refund);
    }

    function getSellOrder(uint256 orderId) external view returns (SellOrder memory) {
        return sellOrders[orderId];
    }

    /// @notice Mocks GetterFacet.getNextOrderId — the integrator reads this
    ///         before placeOrder to capture the orderId Diamond will use.
    function getNextOrderId() external view returns (uint256) {
        return nextOrderId;
    }

    /// @notice Mock of GetterFacet.getAdditionalOrderDetails. The mock has no
    ///         fees, so actualUsdtAmount == sell amount. Real Diamond returns
    ///         principal + fee here for SELL.
    struct AdditionalOrderDetailsView {
        uint64 fixedFeePaid;
        uint64 tipsPaid;
        uint128 acceptedTimestamp;
        uint128 paidTimestamp;
        uint128 reserved2;
        uint256 actualUsdtAmount;
        uint256 actualFiatAmount;
    }
    /// @notice Per-order SELL fee the Diamond pulls ON TOP of principal during
    ///         setSellOrderUpi (so actualUsdtAmount = principal + fee). Lets
    ///         tests exercise the integrator's fee top-up + allowance path.
    uint256 public sellFee;

    function setSellFee(uint256 fee) external {
        sellFee = fee;
    }

    /// @notice Test-only: stamp a dispute onto a SELL order so the integrator's
    ///         reconcile dispute guard (and the disputed-clawback recovery path)
    ///         can be exercised. Real Diamond sets these during dispute flow.
    function setSellDispute(uint256 orderId, uint8 raisedBy, uint8 status) external {
        sellOrders[orderId].disputeRaisedBy = raisedBy;
        sellOrders[orderId].disputeStatus = status;
    }

    // ─── Prices (test-only; for the relayer's checkout-session suites) ───────
    /// @notice The BUY price per currency, 6-dec fiat per USDC, and the
    ///         small-order fee rule — read by the relayer to price a session
    ///         amount in USDC, exactly as it reads the live Diamond's
    ///         PriceConfigFacet. 0 = no price: the relayer then refuses to price.
    mapping(bytes32 => uint256) public buyPriceOf;
    mapping(bytes32 => uint256) public smallOrderThresholdOf;
    mapping(bytes32 => uint256) public smallOrderFixedFeeBuyOf;
    /// @notice When each BUY was placed, its fiat amount, and when it was
    ///         marked paid — the real Diamond's placedTimestamp, fiatAmount
    ///         and paidTimestamp.
    mapping(uint256 => uint256) public placedAtOf;
    mapping(uint256 => uint256) public fiatAmountOf;
    mapping(uint256 => uint256) public paidAtOf;
    /// @notice BUY orders: the customer's key, when an LP accepted, who, and
    ///         the payout address the LP shared (encrypted to that key).
    mapping(uint256 => string) public buyPubKeyOf;
    mapping(uint256 => uint256) public acceptedAtOf;
    mapping(uint256 => address) public acceptedByOf;
    mapping(uint256 => string) public encUpiOf;
    mapping(uint256 => uint256) public actualFiatOf;

    struct PriceConfig {
        uint256 buyPrice;
        uint256 sellPrice;
        int256 buyPriceOffset;
        uint256 baseSpread;
    }

    function setBuyPrice(
        bytes32 currency,
        uint256 price,
        uint256 smallThreshold,
        uint256 smallFee
    ) external {
        buyPriceOf[currency] = price;
        smallOrderThresholdOf[currency] = smallThreshold;
        smallOrderFixedFeeBuyOf[currency] = smallFee;
    }

    function getPriceConfig(bytes32 currency) external view returns (PriceConfig memory) {
        return
            PriceConfig({
                buyPrice: buyPriceOf[currency],
                sellPrice: 0,
                buyPriceOffset: 0,
                baseSpread: 0
            });
    }

    function getSmallOrderThreshold(bytes32 currency) external view returns (uint256) {
        return smallOrderThresholdOf[currency];
    }

    function getSmallOrderFixedFeeBuy(bytes32 currency) external view returns (uint256) {
        return smallOrderFixedFeeBuyOf[currency];
    }

    function getAdditionalOrderDetails(
        uint256 orderId
    ) external view returns (AdditionalOrderDetailsView memory) {
        return
            AdditionalOrderDetailsView({
                fixedFeePaid: uint64(_sellFee(sellOrders[orderId].amount)),
                tipsPaid: 0,
                acceptedTimestamp: uint128(acceptedAtOf[orderId]),
                paidTimestamp: uint128(paidAtOf[orderId]),
                reserved2: 0,
                actualUsdtAmount: additionalOrderDetailsFeeUnready
                    ? 0
                    : actualUsdtAmountOverride[orderId] != 0
                        ? actualUsdtAmountOverride[orderId]
                        : sellOrders[orderId].amount + _sellFee(sellOrders[orderId].amount),
                actualFiatAmount: actualFiatOf[orderId]
            });
    }

    /// @notice When set, `getAdditionalOrderDetails` returns 0 for
    ///         actualUsdtAmount. Showdown's `deliverOfframpUpi` now REVERTS
    ///         `OfframpFeeNotReady` on this rather than falling back to the
    ///         principal — the fallback read as a safety net but is unreachable
    ///         for an ACCEPTED order, since the real Diamond writes
    ///         actualUsdtAmount at placement and only zeroes it on cancel. (#72)
    bool public additionalOrderDetailsFeeUnready;

    function setAdditionalOrderDetailsFeeUnready(bool v) external {
        additionalOrderDetailsFeeUnready = v;
    }

    /// @notice Force a specific `actualUsdtAmount` for one order, so tests can
    ///         express a Diamond that re-prices, partially fills or changes its
    ///         fee model — values the bps fee alone cannot produce (notably any
    ///         amount BELOW the escrowed principal). 0 = use the computed value.
    mapping(uint256 => uint256) public actualUsdtAmountOverride;

    function setActualUsdtAmountOverride(uint256 orderId, uint256 amount) external {
        actualUsdtAmountOverride[orderId] = amount;
    }

    /// @notice Mock of GetterFacet.getOrdersById. Only the `status`,
    ///         `orderType`, and `amount` fields are meaningful for the
    ///         tests that consume this — the integrator's reconcile reads
    ///         only `status`. All other fields are zero-filled.
    ///
    ///         Tests drive a sell order through the mock state machine
    ///         (acceptSellOrder / setSellOrderUpi / completeSellOrder /
    ///         cancelSellOrder) and this getter exposes the resulting
    ///         status so the integrator's reconcile sees the authoritative
    ///         terminal state.
    struct OrderView {
        uint256 amount;
        uint256 fiatAmount;
        uint256 placedTimestamp;
        uint256 completedTimestamp;
        uint256 userCompletedTimestamp;
        address acceptedMerchant;
        address user;
        address recipientAddr;
        string pubkey;
        string encUpi;
        bool userCompleted;
        uint8 status;
        uint8 orderType;
        Dispute disputeInfo;
        uint256 id;
        string userPubKey;
        string encMerchantUpi;
        uint256 acceptedAccountNo;
        uint256[] assignedAccountNos;
        bytes32 currency;
        uint256 preferredPaymentChannelConfigId;
        uint256 circleId;
    }

    struct Dispute {
        uint8 raisedBy;
        uint8 status;
        uint256 redactTransId;
        uint256 accountNumber;
    }

    /// @notice Test-only helper: directly invokes
    ///         `IP2PIntegrator.onOrderComplete` on `integrator_` with the
    ///         supplied arguments. Lets tests exercise the integrator's
    ///         onOrderComplete guards (UnexpectedRecipient / OrderAlreadyFulfilled
    ///         / the delivered-amount re-pin) without manipulating the mock's
    ///         internal `orders` mapping. (Showdown has no `AmountMismatch` guard —
    ///         that is LotPot's; Showdown re-pins instead. #55)
    function adminCallOnOrderComplete(
        address integrator_,
        uint256 orderId,
        address user_,
        uint256 amount,
        address recipientAddr
    ) external {
        IP2PIntegrator(integrator_).onOrderComplete(orderId, user_, amount, recipientAddr);
    }

    function getOrdersById(uint256 orderId) external view returns (OrderView memory o) {
        // BUY orders live in `orders`; SELL orders in `sellOrders`. A BUY id is
        // served as a BUY OrderView (so the integrator's BUY-side reads —
        // sweepStrandedBuy's status/amount/recipientAddr — resolve correctly);
        // otherwise fall through to the SELL view (reconcile/finalize/etc.).
        Order storage b = orders[orderId];
        if (b.integrator != address(0)) {
            // Map the BUY flags to the Diamond's OrderStatus codes (PLACED=0,
            // ACCEPTED=1, PAID=2, COMPLETED=3, CANCELLED=4), as a real BUY reads.
            o.status = b.completed ? 3 : (b.cancelled ? 4 : (b.paid ? 2 : (b.accepted ? 1 : 0)));
            o.pubkey = buyPubKeyOf[orderId];
            o.encUpi = encUpiOf[orderId];
            o.acceptedMerchant = acceptedByOf[orderId];
            o.orderType = 0; // BUY
            o.amount = b.amount;
            o.fiatAmount = fiatAmountOf[orderId];
            o.placedTimestamp = placedAtOf[orderId];
            o.user = b.user;
            o.recipientAddr = b.recipientAddr;
            o.currency = b.currency;
            o.id = orderId;
            o.disputeInfo.status = buyDisputeStatus[orderId];
            o.disputeInfo.redactTransId = buyDisputeTransId[orderId];
            return o;
        }
        SellOrder storage s = sellOrders[orderId];
        // SellStatus enum mirrors Diamond's OrderStatus (0..4) so the cast
        // is a no-op semantically.
        o.status = uint8(s.status);
        o.orderType = 1; // SELL
        o.amount = s.amount;
        o.user = s.user;
        o.currency = s.currency;
        o.acceptedMerchant = s.acceptedMerchant; // 0 until a merchant accepts
        o.id = orderId;
        o.disputeInfo.raisedBy = s.disputeRaisedBy;
        o.disputeInfo.status = s.disputeStatus;
        o.disputeInfo.redactTransId = disputeRedactTransId[orderId];
        o.placedTimestamp = orderPlacedAt[orderId];
        // Remaining strings / arrays default-init to empty.
    }

    /**
     * @notice TEST-ONLY: reproduce the exact end-state of a BUY whose
     *         onOrderComplete callback reverted and was swallowed by the
     *         try/catch in simulateOrderComplete — the USDC is routed to the
     *         proxy and the order is marked COMPLETED protocol-side, but the
     *         integrator callback NEVER runs (so the merchant is never credited
     *         and the funds sit stranded on the proxy). This is the precise
     *         scenario sweepStrandedBuy recovers, without needing to force a
     *         contrived revert inside the real callback.
     */
    /**
     * @notice Cancel a BUY protocol-side WITHOUT invoking the integrator.
     *
     *         THIS IS THE DEFAULT REAL BEHAVIOUR, not an edge case.
     *         B2BGatewayFacet.onB2BOrderCancelled decrements the gateway's own
     *         activeOrderCount and emits, and never calls the integrator — unlike
     *         onB2BOrderComplete, which does call onOrderComplete. Later revisions
     *         add setIntegratorCancelCallback, opt-in and default OFF (this mock's
     *         getIntegratorConfig already reports cancelCallbackEnabled = false).
     *
     *         So an integrator whose accounting depends on onOrderCancel leaks on
     *         every expired or abandoned order. This is what a reconcile path has
     *         to recover, and `simulateOrderCancelled` (which DOES call back)
     *         cannot express it.
     */
    function simulateOrderCancelledNoCallback(uint256 orderId) external {
        Order storage order = orders[orderId];
        require(!order.cancelled, "Already cancelled");
        order.cancelled = true;
        emit MockOrderCancelled(orderId);
    }

    function simulateOrderCompleteNoCallback(uint256 orderId) external {
        Order storage order = orders[orderId];
        require(!order.completed, "Already completed");
        // A CANCELLED BUY is not terminal — see simulateOrderComplete / #56.
        order.completed = true;
        // Route USDC to the proxy exactly like a real completion, but skip the
        // integrator callback (the swallowed-revert end state).
        usdc.safeTransfer(order.recipientAddr, order.amount);
        emit MockOrderCompleted(orderId);
    }
}
