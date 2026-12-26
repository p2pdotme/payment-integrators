// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import { EIP712 } from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import { ECDSA } from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import { IMerchantTerminalLinks } from "../../interfaces/IMerchantTerminalLinks.sol";

/**
 * @title LinkRouter
 * @notice The integrator's `trustedRelayer` for payment links, replacing the
 *         funded relayer EOA.
 *
 * WHY THIS CONTRACT EXISTS
 * A customer paying a link has no wallet and no gas, so something must sign the
 * on-chain steps for them. Before the Router that was a single funded key: a single
 * point of failure, with no spending limits, and one nonce sequence that blocks
 * under load. A pool of such keys was rejected for the same reason — it
 * multiplies the funding problem instead of removing it.
 *
 * The observation that removes it entirely: `relayerPlaceOrder` resolves the
 * merchant from `link.owner`, never from `msg.sender`. The caller therefore
 * needs no merchant authority and no balance — it only needs to be the
 * *expected* address for that link. So each link gets its own account-abstraction
 * wallet which holds nothing, ever, and whose gas is paid by a paymaster.
 * Stealing that wallet's key yields the key to an empty box.
 *
 * WHAT THIS CONTRACT CANNOT DO — and these are structural, not policy:
 *   • It has no `receive`, no `fallback`, and no `payable` function, so it
 *     cannot accept native value. A call carrying value reverts.
 *   • It holds no token balance and contains no token interface, so it has no
 *     instruction able to transfer, approve, or permit anything.
 *   • It has no `delegatecall`, no `selfdestruct`, and no arbitrary-call entry
 *     point, so its behaviour cannot be redirected after deployment.
 *   • It has no owner, no admin, no proxy and no upgrade path. The integrator
 *     address is immutable.
 *   • Its entire reach into custody code is `IMerchantTerminalLinks` — four
 *     link calls. It cannot name a withdrawal, a profile edit, or the Diamond.
 *
 * TWO CREDENTIALS, NEITHER SUFFICIENT ALONE
 * Placing an order needs the link's wallet key, which our backend holds.
 * Marking paid or cancelling needs BOTH that key and a signature from the
 * customer who placed that specific order — a key generated in their browser
 * which we never hold. So a total compromise of our backend cannot advance or
 * cancel a REAL customer's payment, and cannot move any asset.
 *
 * What it CAN still do (audit 2026-09 L-5), stated plainly: place orders whose
 * `customer` is a key it made up, and then mark those paid or cancel them. That
 * yields false "I have paid" claims against LPs (a reputation and strike cost,
 * never funds) and place/cancel churn. Both are bounded off-chain by the
 * relayer's per-link sponsorship ceiling, and on-chain by the link's own
 * limits and the merchant's per-transaction cap.
 */
contract LinkRouter is EIP712 {
    // ─── Immutable wiring ─────────────────────────────────────────────

    /// @notice The integrator this Router speaks for. Immutable: a Router is
    ///         deployed per integrator rather than re-pointed, so there is no
    ///         setter and therefore no admin to compromise.
    IMerchantTerminalLinks public immutable integrator;

    /// @notice The Router of the previous integrator, whose links keep the wallet
    ///         they already have (see linkAgent). Zero if there is none. Immutable,
    ///         for the same reason.
    LinkRouter public immutable previousRouter;

    // ─── Storage ──────────────────────────────────────────────────────

    /// @dev linkId => the account-abstraction wallet allowed to drive it, for links
    ///      registered HERE. Read it through linkAgent, which also answers for the
    ///      previous Router's links.
    ///
    ///      This binding is what makes scoping exact. The wallet for link A is
    ///      a different address from the wallet for link B, so a leaked key
    ///      cannot act on any other link — not because a permission list
    ///      forbids it, but because it is the wrong address.
    ///
    ///      Write-once. Re-pointing a live link would let a merchant (or anyone
    ///      who compromised a merchant) swap the signer out from under orders
    ///      already in flight. Recovery from a suspected key leak is to revoke
    ///      the link and issue a new one, which is a single tap and costs the
    ///      merchant nothing.
    mapping(bytes32 => address) private _agents;

    /// @dev orderId => the customer key that placed it, and the link it belongs
    ///      to. `customer` is the gate on mark-paid and cancel; `linkId` gives a
    ///      clear revert when an order and link are mismatched, ahead of the
    ///      integrator's own `orderToLink` check.
    struct Order {
        address customer;
        bytes32 linkId;
    }
    mapping(uint256 => Order) public orders;

    /// @notice orderId => how many customer appeals this Router has filed on it.
    /// @dev An appeal is the one customer action that is NOT one-shot: the
    ///      Diamond allows two (tier 1 -> 2, tier 2 -> 3). The customer signs
    ///      the appeal's NUMBER, so the link wallet cannot replay the first
    ///      appeal's signature to push the dispute on to tier 3 by itself.
    mapping(uint256 => uint8) public appealsFiled;

    /// @dev Reentrancy flag. `place` cannot follow checks-effects-interactions
    ///      because the orderId it must record only exists after the external
    ///      call. Transient storage (EIP-1153) rather than a storage slot: the
    ///      flag never needs to outlive the transaction.
    bool private transient _locked;

    // ─── Typed data ───────────────────────────────────────────────────

    /// @dev Distinct type hashes per action, each binding the order. A
    ///      signature authorising a cancel therefore cannot be replayed as a
    ///      mark-paid, nor moved to another order. The EIP-712 domain binds the
    ///      chain id and this contract's address, so it cannot be replayed on
    ///      another chain or against another deployment. No nonce is needed:
    ///      every action is one-shot for an order, so a replay reverts
    ///      downstream on state that has already moved (the Diamond accepts one
    ///      dispute per order). The exception is an appeal, which can happen
    ///      twice; it binds its own number instead (`appealsFiled`).
    bytes32 private constant MARK_PAID_TYPEHASH =
        keccak256("MarkPaid(bytes32 linkId,uint256 orderId)");
    bytes32 private constant CANCEL_TYPEHASH = keccak256("Cancel(bytes32 linkId,uint256 orderId)");
    /// @dev Also binds the last 4 digits, so the link wallet cannot file the
    ///      customer's dispute with digits they did not give.
    bytes32 private constant DISPUTE_TYPEHASH =
        keccak256("Dispute(bytes32 linkId,uint256 orderId,uint256 redactTransId)");
    /// @dev Binds which appeal this is (1 = first, 2 = second), so each
    ///      signature escalates the dispute at most once.
    bytes32 private constant APPEAL_TYPEHASH =
        keccak256("Appeal(bytes32 linkId,uint256 orderId,uint8 appealNumber)");

    // ─── Events ───────────────────────────────────────────────────────

    event AgentRegistered(bytes32 indexed linkId, address indexed agent, address indexed merchant);
    event OrderPlaced(bytes32 indexed linkId, uint256 indexed orderId, address customer);
    event OrderMarkedPaid(bytes32 indexed linkId, uint256 indexed orderId);
    event OrderCancelled(bytes32 indexed linkId, uint256 indexed orderId);
    event OrderDisputed(bytes32 indexed linkId, uint256 indexed orderId);
    event OrderAppealed(bytes32 indexed linkId, uint256 indexed orderId, uint8 appealNumber);

    // ─── Errors ───────────────────────────────────────────────────────

    error ZeroAddress();
    error NotLinkOwner();
    error AgentAlreadySet();
    error NotLinkAgent();
    error UnknownOrder();
    error OrderLinkMismatch();
    error BadCustomerSignature();
    error Reentrancy();

    // ─── Guard ────────────────────────────────────────────────────────

    modifier nonReentrant() {
        if (_locked) revert Reentrancy();
        _locked = true;
        _;
        _locked = false;
    }

    // ─── Construction ─────────────────────────────────────────────────

    /// @param previousRouter_ The previous integrator's Router, or zero.
    constructor(address integrator_, LinkRouter previousRouter_) EIP712("P2P LinkRouter", "1") {
        if (integrator_ == address(0)) revert ZeroAddress();
        integrator = IMerchantTerminalLinks(integrator_);
        previousRouter = previousRouter_;
    }

    // ─── Registration ─────────────────────────────────────────────────

    /**
     * @notice The wallet allowed to drive a link, or zero if it has none. Reverts
     *         LinkNotFound if only the previous Router knows the id and the integrator
     *         does not take that link over.
     * @dev A link of the previous integrator keeps its wallet: nobody has to register
     *      a printed QR code or a website's link again. The previous Router's answer
     *      counts only while BOTH integrators name the same owner for the link, so a
     *      wallet never speaks for somebody else's link.
     */
    function linkAgent(bytes32 linkId) public view returns (address agent) {
        agent = _agents[linkId];
        if (agent != address(0) || address(previousRouter) == address(0)) return agent;
        agent = previousRouter.linkAgent(linkId);
        if (agent == address(0)) return agent;
        (address ownerNow, , , , , , , ) = integrator.getLink(linkId);
        (address ownerThen, , , , , , , ) = previousRouter.integrator().getLink(linkId);
        if (ownerNow != ownerThen) return address(0);
    }

    /**
     * @notice Bind a link to the wallet allowed to drive it.
     * @dev Called by the MERCHANT, batched into the same operation that creates
     *      the link, so it costs them no extra step. Authorisation is the link's
     *      own owner as recorded on-chain — we read it from the integrator
     *      rather than trusting the caller's claim.
     *
     *      Note what this does NOT require: the wallet does not have to exist
     *      yet. Account-abstraction addresses are deterministic, so the merchant
     *      registers a computed address and the wallet is deployed lazily on the
     *      first payment. A link nobody ever pays deploys nothing.
     */
    function registerAgent(bytes32 linkId, address agent) external {
        if (agent == address(0)) revert ZeroAddress();
        (address owner, , , , , , , ) = integrator.getLink(linkId);
        if (msg.sender != owner) revert NotLinkOwner();
        if (linkAgent(linkId) != address(0)) revert AgentAlreadySet();
        _agents[linkId] = agent;
        emit AgentRegistered(linkId, agent, owner);
    }

    // ─── Payment path ─────────────────────────────────────────────────

    /**
     * @notice Place an order on this link, on the absent merchant's behalf.
     * @param customer The customer's own key, generated in their browser. It is
     *        recorded here and is the ONLY key that can later mark this order
     *        paid or cancel it.
     * @dev Every link rule — status, expiry, use count, currency, exact amount,
     *      merchant registered, not frozen, per-transaction cap, daily count —
     *      is enforced by the integrator on the call below. This function
     *      deliberately re-checks none of them: duplicating those rules here
     *      would create a second place for them to drift.
     */
    function place(
        bytes32 linkId,
        address client,
        uint256 productId,
        uint256 quantity,
        bytes32 currency,
        uint256 circleId,
        string calldata pubKey,
        address customer
    ) external nonReentrant returns (uint256 orderId) {
        if (msg.sender != linkAgent(linkId)) revert NotLinkAgent();
        if (customer == address(0)) revert ZeroAddress();

        orderId = integrator.relayerPlaceOrder(
            linkId,
            client,
            productId,
            quantity,
            currency,
            circleId,
            pubKey
        );

        orders[orderId] = Order({ customer: customer, linkId: linkId });
        emit OrderPlaced(linkId, orderId, customer);
    }

    /**
     * @notice Mark an order paid — the customer's "I have paid" tap.
     * @param signature The customer's signature over this exact action and
     *        order. Without it the link wallet's key alone can do nothing here.
     * @dev This is the check that makes a compromised backend harmless on the
     *      settlement path. Whoever holds every link wallet key still cannot
     *      advance a payment, because the authorising key was generated in the
     *      customer's browser and never left it.
     */
    function markPaid(
        bytes32 linkId,
        uint256 orderId,
        bytes calldata signature
    ) external nonReentrant {
        _authorise(
            linkId,
            orderId,
            keccak256(abi.encode(MARK_PAID_TYPEHASH, linkId, orderId)),
            signature
        );
        integrator.relayerMarkPaid(linkId, orderId);
        emit OrderMarkedPaid(linkId, orderId);
    }

    /**
     * @notice Cancel an order the customer abandoned.
     * @dev Also customer-signed, and for a sharper reason than mark-paid: cancel
     *      destroys an in-flight order. Left open to the link wallet alone, a
     *      leaked key could cancel a genuine customer's order out from under
     *      them after their bank transfer had already left. Requiring the
     *      order's own customer to sign closes that.
     */
    function cancel(
        bytes32 linkId,
        uint256 orderId,
        bytes calldata signature
    ) external nonReentrant {
        _authorise(
            linkId,
            orderId,
            keccak256(abi.encode(CANCEL_TYPEHASH, linkId, orderId)),
            signature
        );
        integrator.relayerCancelOrder(linkId, orderId);
        emit OrderCancelled(linkId, orderId);
    }

    /**
     * @notice Raise the Diamond's dispute on an order — the customer paid but
     *         the order was cancelled.
     * @param redactTransId The last 4 digits of the customer's bank transfer.
     * @dev Customer-signed like the others: a dispute is the customer's claim,
     *      so the link wallet alone cannot file one. The order's link comes from
     *      this contract's own record, which cancellation does not clear. The
     *      Diamond enforces when a dispute is allowed.
     */
    function dispute(
        bytes32 linkId,
        uint256 orderId,
        uint256 redactTransId,
        bytes calldata signature
    ) external nonReentrant {
        _authorise(
            linkId,
            orderId,
            keccak256(abi.encode(DISPUTE_TYPEHASH, linkId, orderId, redactTransId)),
            signature
        );
        integrator.linkDispute(linkId, orderId, redactTransId, false);
        emit OrderDisputed(linkId, orderId);
    }

    /**
     * @notice Appeal the Diamond's dispute on an order to the next tier — a
     *         tier decided against the customer, or did not decide in time.
     * @dev Customer-signed over (link, order, appeal number). The number is
     *      this Router's count of appeals already filed plus one, so a used
     *      signature never works again (see `appealsFiled`). The Diamond
     *      decides whether an appeal is due and refuses it at tier 3.
     */
    function appeal(
        bytes32 linkId,
        uint256 orderId,
        bytes calldata signature
    ) external nonReentrant {
        uint8 n = appealsFiled[orderId] + 1;
        _authorise(
            linkId,
            orderId,
            keccak256(abi.encode(APPEAL_TYPEHASH, linkId, orderId, n)),
            signature
        );
        appealsFiled[orderId] = n;
        integrator.linkDispute(linkId, orderId, 0, true);
        emit OrderAppealed(linkId, orderId, n);
    }

    // ─── Views ────────────────────────────────────────────────────────

    /// @notice The customer key that placed an order, or zero if unknown.
    function orderCustomer(uint256 orderId) external view returns (address) {
        return orders[orderId].customer;
    }

    /// @notice The EIP-712 digest a customer signs to mark an order paid.
    ///         Exposed so the pay page and tests derive it from the contract
    ///         rather than reimplementing the encoding.
    function markPaidDigest(bytes32 linkId, uint256 orderId) external view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(MARK_PAID_TYPEHASH, linkId, orderId)));
    }

    /// @notice The EIP-712 digest a customer signs to cancel an order.
    function cancelDigest(bytes32 linkId, uint256 orderId) external view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(CANCEL_TYPEHASH, linkId, orderId)));
    }

    /// @notice The EIP-712 digest a customer signs to dispute an order.
    function disputeDigest(
        bytes32 linkId,
        uint256 orderId,
        uint256 redactTransId
    ) external view returns (bytes32) {
        return
            _hashTypedDataV4(
                keccak256(abi.encode(DISPUTE_TYPEHASH, linkId, orderId, redactTransId))
            );
    }

    /// @notice The EIP-712 digest a customer signs for the NEXT appeal on an
    ///         order (appeal number = appeals already filed + 1).
    function appealDigest(bytes32 linkId, uint256 orderId) external view returns (bytes32) {
        return
            _hashTypedDataV4(
                keccak256(abi.encode(APPEAL_TYPEHASH, linkId, orderId, appealsFiled[orderId] + 1))
            );
    }

    // ─── Internal ─────────────────────────────────────────────────────

    /// @dev The three checks shared by every customer action: the caller is
    ///      this link's wallet, the order really belongs to this link, and the
    ///      order's own customer signed this exact action (`structHash`).
    function _authorise(
        bytes32 linkId,
        uint256 orderId,
        bytes32 structHash,
        bytes calldata signature
    ) private view {
        if (msg.sender != linkAgent(linkId)) revert NotLinkAgent();

        Order storage o = orders[orderId];
        if (o.customer == address(0)) revert UnknownOrder();
        if (o.linkId != linkId) revert OrderLinkMismatch();

        bytes32 digest = _hashTypedDataV4(structHash);
        // ECDSA.recover reverts on a malformed or malleable (high-s) signature
        // rather than returning a junk address, so a bad signature can never be
        // mistaken for a valid one from an unexpected signer.
        if (ECDSA.recover(digest, signature) != o.customer) revert BadCustomerSignature();
    }
}
