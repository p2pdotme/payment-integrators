// SPDX-License-Identifier: Apache-2.0
// ^0.8.28 (not .20): this contract deploys UserProxy, which uses `transient`
// storage — requires solc >= 0.8.28 and evmVersion cancun (see hardhat.config).
pragma solidity ^0.8.28;

import { IP2PIntegrator } from "../../interfaces/IP2PIntegrator.sol";
import { IB2BGateway } from "../../interfaces/IB2BGateway.sol";
import { IOrderFlow } from "../../interfaces/IOrderFlow.sol";
import { ICheckoutClient } from "../../interfaces/ICheckoutClient.sol";
import { UserProxy } from "../../base/UserProxy.sol";
import { PaymentLinksLib } from "./PaymentLinksLib.sol";
import { MerchantRegistryLib } from "./MerchantRegistryLib.sol";
import { MerchantTypes } from "./MerchantTypes.sol";
import { SettlementLib } from "./SettlementLib.sol";
import { MerchantImportLib } from "./MerchantImportLib.sol";
import { LinkDisputeLib } from "./LinkDisputeLib.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import { Clones } from "@openzeppelin/contracts/proxy/Clones.sol";

/**
 * @title MerchantTerminalIntegrator
 * @notice P2P merchant terminal: merchants accept local-currency payments from
 *         customers and receive USDC on Base under a settlement lock, then
 *         withdraw either as local fiat to their saved payout id (SELL offramp
 *         via the merchant proxy, TradeStars/Marketplace pattern) or as USDC to
 *         their wallet. The offramp currency is chosen per merchant at
 *         registration, so any country (INR/UPI, BRL/PIX, ARS, …) is supported
 *         — adding a new one needs only a funded circle, no contract change.
 *
 *         BUY flow: the merchant places the order (msg.sender), the order is
 *         routed through the merchant's UserProxy clone (B2BGatewayFacet is
 *         proxy-only), recipientAddr = the merchant's proxy and the
 *         integrator registers with usdcThroughIntegrator = false — the
 *         Diamond sends USDC to the proxy at completion and onOrderComplete
 *         pulls it into this contract, where it sits in settlement buckets
 *         (lockPeriod).
 *
 *         SELL flow (fiat withdrawal): the merchant's own proxy places the sell
 *         order; this contract funds that proxy with the USDC at placement and
 *         passes the merchant's RELAY PUBKEY (secp256k1, the same identity used
 *         for BUY) as userPubKey, in the merchant's own currency or another one
 *         (withdrawFiatIn). The actual payout handle (UPI/PIX) is NOT placed on-chain
 *         here: it is delivered later, encrypted for the LP, via `deliverFiatPayout` →
 *         `setSellOrderUpi`. If a sell order is cancelled on the Diamond, the
 *         USDC is refunded to the proxy; `reconcileWithdrawal` sweeps it back and
 *         re-credits the merchant so no funds are stranded.
 *
 *         Limits enforced in validateOrder: a per-transaction cap of 50 USDC for
 *         payments in INR / 100 USDC default (perTxCap, tunable via setPerTxCap) and
 *         a number of orders per merchant per UTC day: 5 to start with, 25 once the
 *         owner passed a face check (confirmFace), or the merchant's own number
 *         (setMerchantDailyLimit). A fiat withdrawal is a SELL order of the
 *         merchant's own proxy and never counts against these limits.
 *
 *         CONTROL (V4): no single person controls this contract. The super-admin
 *         is a Safe (multisig) set at creation; the deploying wallet never has any
 *         power. Everyone else holds separate JOBS the Safe gives and takes away
 *         (setRoles). Both emergency stops end by themselves: anyone with the
 *         PAUSER job can stop NEW PAYMENTS for 72 hours, and only the Safe can stop
 *         WITHDRAWALS, for 72 hours at most.
 *
 *         EARLIER VERSIONS: every version is a new contract, and the old ones stay
 *         live with their own balances. This one is told their addresses at creation:
 *         it carries merchants over on first use (MerchantImportLib), and it answers
 *         and takes payments for links made on the version just before it
 *         (PaymentLinksLib).
 */
contract MerchantTerminalIntegrator is IP2PIntegrator {
    using SafeERC20 for IERC20;

    // ─── Errors ───────────────────────────────────────────────────────
    error OnlyDiamond();
    /// @dev Only the merchant themself may do this — not even the Safe.
    error OnlyMerchant();
    /// @dev A Safe-only action was called by someone who isn't the super-admin.
    error OnlySuperAdmin();
    /// @dev The caller does not hold the job this action needs. `role` is its bit
    ///      (1 PAUSER, 2 SUPPORT, 4 MANAGER, 8 FINANCE, 16 FACE_CHECK). A new name
    ///      on purpose: V3's NotAuthorized carried levels 0-4, which mean other
    ///      things.
    error MissingRole(uint8 role);
    /// @dev setRoles was given a bit that is no job.
    error UnknownRole();
    error InvalidAddress();
    error AlreadyRegistered();
    error NotRegistered();
    /// @dev Withdrawal attempted before a payout handle was set. The handle is
    ///      optional at registration and required for a fiat payout — see _withdrawFiat.
    error PayoutHandleNotSet();
    /// @dev Thrown by MerchantRegistryLib via delegatecall. Declared here as
    ///      well so it appears in THIS contract's ABI: a library revert bubbles
    ///      up with the library's selector, and a caller holding only the
    ///      integrator ABI could not otherwise name it — it would surface as an
    ///      undecodable 4-byte blob in front of a merchant.
    error BusinessSectorRequired();
    /// @dev Raised in MerchantImportLib: `previous` has this shop, but its record could
    ///      not be read. The call needs more gas.
    error UnreadableRecord(address previous);
    /// @dev Named MerchantIsFrozen because events and errors share one
    ///      identifier namespace and the event MerchantFrozen keeps the
    ///      canonical name (the backend indexes events).
    error MerchantIsFrozen();
    /// @dev p2p.me has blacklisted `user` (the merchant, or the merchant's
    ///      proxy for a link order): it may not buy here, as it may not buy on
    ///      p2p.me. Raised in MerchantRegistryLib.revertIfBlacklisted.
    error UserBlacklisted(address user);
    error ExceedsPerTxCap();
    error DailyLimitReached();
    error InsufficientAvailableBalance();
    error NothingToWithdraw();
    error InvalidQuantity();
    error ProductNotFound();
    /// @dev A shop name or payout blob over its length cap (audit 2026-09 L-3).
    ///      Merchant transactions are paymaster-sponsored, so an unbounded field
    ///      was storage the operator paid for.
    error FieldTooLong();

    // ─── Payment links ────────────────────────────────────────────────
    // Link lifecycle is implemented in PaymentLinksLib, but these are declared
    // HERE as well so they stay in this contract's ABI. A custom-error selector
    // is the hash of its signature, not of the declaring contract, so a revert
    // raised inside the library decodes identically against this ABI — and a
    // declared-but-unreverted error costs no bytecode.
    error LinkExists();
    error LinkNotFound();
    error LinkNotActive();
    error LinkExpired();
    error LinkAlreadyUsed();
    error LinkAmountMismatch();
    error NotLinkOwner();
    error LinkOrdersDisabled();
    error OnlyTrustedRelayer();
    /// @dev Disputes through this contract are for LINK orders only (review #118,
    ///      finding 1). A fiat withdrawal belongs to the merchant's proxy too. If p2p.me
    ///      gives one back, FINANCE collects it with adminForceSettle (_openWithdrawal).
    error NotALinkOrder();
    /// @dev The merchant's own dispute opens MERCHANT_DISPUTE_DELAY after
    ///      placement, so the customer gets the first chance (finding 2).
    error DisputeTooEarly();
    /// @dev releaseLinkClaim while the order can still be disputed: p2p.me's
    ///      window is open, a dispute is open, or the order is not cancelled.
    error ClaimStillDisputable();
    error Reentrancy();
    error UnknownWithdrawal();
    error WithdrawalNotCancellable();
    error WithdrawalAlreadySettled();
    error InvalidCircle();
    error OfframpFeeNotReady();
    error OfframpInsufficientPool();
    error WithdrawalNotFound();
    error InvalidCurrency();
    /// @dev A limit outside the allowed [min, max] range, a range with
    ///      min > max / min = 0, or a fee above 100%.
    error LimitOutOfBounds();
    /// @dev confirmFace on a merchant who already passed it, or who has a limit of
    ///      their own.
    error LimitAlreadySet();
    /// @dev Raised by MerchantRegistryLib: setMerchantDailyLimit on address(0).
    error InvalidMerchant();
    error WithdrawalInFlight();
    error FiatAlreadyDelivered();
    /// @dev deliverFiatPayout called on an order the Diamond does not hold in
    ///      ACCEPTED — e.g. a retry after an auto-cancel. Blocks the retry window
    ///      where the fee could be debited a second time (feeAdvanced overwrite).
    error WithdrawalNotDeliverable();
    /// @dev An admin-set settlement lock fell outside [MIN,MAX]_SETTLEMENT_PERIOD.
    error InvalidLockPeriod();
    /// @dev A new payment or a new link was attempted while payments are paused.
    error Paused();
    /// @dev A withdrawal was attempted while the Safe has withdrawals stopped.
    error WithdrawalsStopped();
    /// @dev A pause or a withdrawal stop that is already in that state, or a stop
    ///      with none of its 72 hours left.
    error PauseUnchanged();
    /// @dev adminEscheat called on a merchant that is NOT frozen, or that has not
    ///      been continuously frozen for the full ESCHEAT_PERIOD (90 days) yet.
    error NotEscheatable();
    /// @dev adminEscheat called for a merchant with a zero balance (nothing to move).
    error NothingToEscheat();
    /// @dev An admin recovery action that only applies to FROZEN merchants was
    ///      called for a merchant who is not frozen.
    error MerchantNotFrozen();
    /// @dev skimExcess called when the contract holds no USDC above totalOwed.
    error NothingToSkim();
    /// @dev acceptSuperAdmin called after the pending handoff's TTL elapsed — the
    ///      proposal must be re-issued by the current super-admin.
    error HandoffExpired();

    // ─── Events ───────────────────────────────────────────────────────
    event OrderPlaced(uint256 indexed orderId, address indexed user, uint256 amount);

    // ─── Payment links ────────────────────────────────────────────────
    // Emitted from PaymentLinksLib, which runs by DELEGATECALL — so the emitter
    // address is THIS contract and topic0 is unchanged. Declared here too so the
    // events remain in this contract's ABI for indexers and the relayer.
    /// @param encryptedConfig Opaque blob, encrypted client-side to the
    ///        merchant's own relay key: their internal order reference and
    ///        free-form description. Emitted, never stored — the merchant's
    ///        own client reads it back from logs.
    event LinkCreated(
        bytes32 indexed linkId,
        address indexed owner,
        uint96 amount,
        bytes32 currency,
        uint64 expiresAt,
        uint32 maxUses,
        bytes encryptedConfig
    );
    event LinkRevoked(bytes32 indexed linkId, address indexed revokedBy);
    /// @notice A link made on the previous integrator was copied here, at its first
    ///         payment, revocation or strike reset on this contract.
    event LinkImported(bytes32 indexed linkId, address indexed owner);
    event LinkStrikesReset(bytes32 indexed linkId, uint16 clearedCount);
    /// @dev Emitted alongside `OrderPlaced`, giving indexers a genuine on-chain
    ///      linkId → orderId correlation for webhook delivery.
    event LinkOrderPlaced(
        bytes32 indexed linkId,
        uint256 indexed orderId,
        address indexed merchant,
        uint256 amount
    );
    event LinkOrdersEnabledSet(bool enabled);
    event LinkOrderPaid(bytes32 indexed linkId, uint256 indexed orderId);
    event LinkOrderCancelled(bytes32 indexed linkId, uint256 indexed orderId);
    event UserProxyDeployed(address indexed user, address proxy);
    // NOTE: the payout handle is intentionally NOT in these events. It is PII
    // (a real UPI/PIX/bank id); emitting it — even encrypted — would bloat logs
    // and, if ever plaintext, permanently leak it. The app already knows the
    // handle it just set; indexers key off `merchant`.
    event MerchantRegistered(
        address indexed merchant,
        string shopName,
        bytes32 currency,
        bytes32 businessSector
    );
    event MerchantProfileUpdated(address indexed merchant, string shopName);
    /// @notice Emitted from MerchantImportLib (by delegatecall, so from this
    ///         address): a merchant's record was copied from a previous integrator.
    event MerchantImported(address indexed merchant, address indexed fromIntegrator, bool frozen);
    event PreviousIntegratorsSet(address[] previous);
    /// @param amount What the merchant was credited: the sale minus PayQR's fee.
    event OrderCompleted(
        uint256 indexed orderId,
        address indexed merchant,
        uint256 amount,
        uint256 unlockTimestamp
    );
    /// @notice The Safe set the fee `merchant` pays on orders placed from now on.
    event FeeSet(address indexed merchant, uint256 bps);
    /// @notice PayQR's fee on one completed sale. Not emitted when it is 0.
    event FeeTaken(uint256 indexed orderId, address indexed merchant, uint256 fee);
    event OrderCancelled(uint256 indexed orderId, address indexed merchant);
    event WithdrawalFiat(
        address indexed merchant,
        uint256 indexed orderId,
        bytes32 currency,
        uint256 amount
    );
    event WithdrawalUpiDelivered(uint256 indexed orderId, uint256 actualUsdtAmount);
    event WithdrawalUSDC(address indexed merchant, uint256 amount);
    event WithdrawalReconciled(address indexed merchant, uint256 indexed orderId, uint256 amount);
    /// @dev Emitted when a COMPLETED SELL withdrawal is finalised and its in-flight
    ///      slot freed. `recredit` is what the payout did not use, swept back (0 on the
    ///      clean path). Emitted unconditionally so the freed slot is observable off-chain.
    event WithdrawalFinalized(address indexed merchant, uint256 indexed orderId, uint256 recredit);
    /// @notice A COMPLETED BUY whose onOrderComplete callback had reverted (leaving
    ///         the merchant's USDC stranded on their proxy, uncredited) was recovered
    ///         via sweepStrandedBuy: the order's own USDC was swept into custody and
    ///         credited to the merchant. `amount` is what was credited, after PayQR's fee.
    event StrandedBuyRecovered(uint256 indexed orderId, address indexed merchant, uint256 amount);
    event MerchantFrozen(address indexed merchant);
    event MerchantUnfrozen(address indexed merchant);
    /// @notice A dormant (90-day continuously-frozen) merchant's entire remaining
    ///         balance was withdrawn by the super-admin to `to`. `amount` is the full
    ///         balance moved; totalOwed drops by exactly this and the merchant's
    ///         buckets are zeroed so the funds can never be double-claimed.
    event MerchantEscheated(address indexed merchant, address indexed to, uint256 amount);
    /// @notice USDC held ABOVE totalOwed (PayQR's fees, and USDC sent straight to this
    ///         contract) was skimmed by the Safe to `to`. This can never touch
    ///         merchant-owed funds: the amount is bounded by
    ///         `balanceOf(this) - totalOwed`, so the solvency invariant is preserved
    ///         by construction.
    event ExcessSkimmed(address indexed to, uint256 amount);
    event PerTxCapSet(bytes32 indexed currency, uint256 cap);
    event DailyLimitSet(uint256 newLimit);
    /// @notice `merchant` got their own daily order limit, from a MANAGER or from
    ///         confirmFace, or a MANAGER cleared it (limit 0 = back on the global
    ///         `dailyLimit`). For a MANAGER, MerchantRegistryLib emits it.
    event MerchantDailyLimitSet(address indexed merchant, uint256 limit);
    /// @notice The per-merchant ceiling changed. Emitted by MerchantRegistryLib;
    ///         declared here for the ABI.
    event MerchantDailyCeilingSet(uint256 ceiling);
    /// @notice The Safe changed the range the limits must stay within.
    event LimitBoundsSet(uint256 minDaily, uint256 maxDaily, uint256 minCap, uint256 maxCap);
    /// @notice The GLOBAL settlement lock (default for currencies with no override)
    ///         was changed. `newPeriod` is in seconds.
    event SettlementPeriodSet(uint256 newPeriod);
    /// @notice A per-currency settlement-lock override was set (or cleared with
    ///         period==0, falling back to the global default). `period` is seconds.
    event LockPeriodSet(bytes32 indexed currency, uint256 period);
    event TrustedRelayerSet(address indexed relayer);
    /// @notice `who` now holds exactly these jobs (the sum of their bits; 0 = none).
    ///         Also emitted when a pause uses up the caller's PAUSER job.
    event RolesSet(address indexed who, uint8 roles);
    /// @notice The super-admin (the Safe, the single root of access control) was set
    ///         at creation or handed off from `previous` to `next`.
    event SuperAdminTransferred(address indexed previous, address indexed next);
    /// @notice AUDIT FIX B: a two-step super-admin handoff was PROPOSED (`next`
    ///         must call acceptSuperAdmin to complete it). `next`==0 cancels.
    event SuperAdminTransferStarted(address indexed current, address indexed next);
    /// @notice `by` stopped new payments and new links for 72 hours (see pause).
    event PausedSet(address indexed by);
    event UnpausedSet(address indexed by);
    /// @notice The Safe stopped withdrawals until `until`, or ended the stop early
    ///         (`until` = now).
    event WithdrawalsStoppedSet(uint256 until);

    // ─── Immutables ───────────────────────────────────────────────────
    address public immutable diamond;
    /// @notice Exposed as a public getter so the canonical UserProxy can
    ///         resolve which token to block from user-initiated sweep —
    ///         UserProxy.sweepERC20 calls `IUsdcSource(integrator()).usdc()`.
    IERC20 public immutable usdc;
    /// @notice THE SUPER-ADMIN: a Safe (multisig), the single root of access
    ///         control. Set at creation, so the deploying wallet never holds any
    ///         power, and passes every job check below. It gives and removes jobs,
    ///         sets fees and everything that touches all merchants, ends a pause and
    ///         can stop withdrawals. It only ever moves by the two-step handoff
    ///         (transferSuperAdmin, acceptSuperAdmin), and only to a contract.
    address public superAdmin;
    /// @notice AUDIT FIX B: the proposed next super-admin in a two-step handoff.
    ///         transferSuperAdmin sets this; the role only moves when this address
    ///         calls acceptSuperAdmin (proving key control). address(0) = none pending.
    address public pendingSuperAdmin;
    /// @notice UNIX time the pending handoff expires (transferSuperAdmin sets it to
    ///         now + SUPER_ADMIN_HANDOFF_TTL). A stale, forgotten proposal must not
    ///         remain acceptable forever — the pending key could be compromised long
    ///         after the operator forgot the handoff was open. 0 = none pending.
    uint256 public pendingSuperAdminExpiry;
    /// @notice Pinned at deploy. Submit this address alongside the integrator
    ///         address when filing the whitelist request — the Diamond's
    ///         `registerIntegrator` records it for the CREATE2-auth path that
    ///         authorizes proxy calls.
    address public immutable proxyImpl;

    // ─── Constants ────────────────────────────────────────────────────
    /// @dev The per-transaction cap depends on the currency of the PAYMENT: rupees
    ///      (INR) are capped lower than the others. `perTxCap(currency)` resolves it.
    ///      PER_TX_CAP is kept as the INR cap for source compatibility.
    uint256 internal constant PER_TX_CAP = MerchantRegistryLib.PER_TX_CAP_INR; // INR: 50 USDC
    uint256 internal constant PER_TX_CAP_INR = MerchantRegistryLib.PER_TX_CAP_INR; // INR: 50 USDC
    uint256 internal constant PER_TX_CAP_DEFAULT = MerchantRegistryLib.PER_TX_CAP_DEFAULT; // others: 100 USDC
    /// @dev Orders a day for a merchant with no limit of their own. The LIVE number
    ///      is the mutable `dailyLimit` below (setDailyLimit), which starts at this.
    uint256 internal constant START_DAILY_LIMIT = 25;
    /// @dev Orders a day once the owner passed the optional face check (confirmFace).
    ///      Also the starting maximum of both daily limits (limitBounds,
    ///      merchantDailyCeiling).
    uint256 internal constant DAILY_TX_LIMIT = 30;
    /// @dev DEFAULT settlement lock. The LIVE lock is the mutable `settlementPeriod`
    ///      (super-admin-settable via setSettlementPeriod), optionally overridden
    ///      per-currency via setLockPeriod — so hold times are tunable per country
    ///      from the dashboard with NO redeploy. This constant is the initial global
    ///      default.
    uint256 internal constant SETTLEMENT_PERIOD = 10 minutes;
    /// @dev Safety bounds on any admin-set settlement lock. The lock is the
    ///      solvency/fraud window: too short collapses it (funds unlock before a
    ///      dispute can surface), too long strands merchants' funds. Any value set
    ///      via setSettlementPeriod / setLockPeriod must fall within [MIN,MAX].
    uint256 internal constant MIN_SETTLEMENT_PERIOD = 1 minutes;
    uint256 internal constant MAX_SETTLEMENT_PERIOD = 30 days;

    /// @dev Length caps (audit 2026-09 L-3). 128 bytes fits a long shop name in
    ///      any script (~40 Devanagari characters); the payout blob is an ECIES
    ///      ciphertext stored as text, 514 to 546 bytes for a typical UPI id.
    uint256 internal constant MAX_SHOP_NAME = 128;
    uint256 internal constant MAX_PAYOUT_BLOB = 1024;
    uint256 internal constant MAX_PUBKEY = 256;

    /// @dev Dormant-account escheat window. A merchant frozen CONTINUOUSLY for at
    ///      least this long (see Merchant.frozenAt, reset on any unfreeze) can have
    ///      their remaining balance withdrawn by the super-admin via adminEscheat,
    ///      so funds behind a permanently-abandoned/blocked account are never lost.
    ///      90 days gives ample time for a legitimate merchant to be unfrozen first.
    uint256 internal constant ESCHEAT_PERIOD = 90 days;

    /// @dev How long a proposed super-admin handoff stays acceptable. Long enough
    ///      for any real multisig/HSM ceremony, short enough that a forgotten
    ///      proposal can't be redeemed months later by a since-compromised key.
    uint256 internal constant SUPER_ADMIN_HANDOFF_TTL = 7 days;

    /// @dev Both emergency stops end by themselves after this long at most.
    uint256 internal constant MAX_STOP = 72 hours;
    /// @dev Withdrawals must have been open this long before the Safe can use
    ///      another full MAX_STOP. Without a gap, "72 hours at most" could be
    ///      repeated without end.
    uint256 internal constant STOP_GAP = 7 days;

    /// @dev Mirrors OrderProcessorStorage.OrderStatus on the Diamond — used
    ///      by reconcileWithdrawal to read the authoritative terminal state.
    ///      Enum order: PLACED=0, ACCEPTED=1, PAID=2, COMPLETED=3, CANCELLED=4.
    uint8 internal constant STATUS_ACCEPTED = 1;
    uint8 internal constant STATUS_PAID = 2;
    uint8 internal constant STATUS_COMPLETED = 3;
    uint8 internal constant STATUS_CANCELLED = 4;
    /// @dev Diamond `Dispute.status` while a dispute is open (0 = none).
    uint8 internal constant DISPUTE_OPEN = 1;

    /// @dev The merchant may file their own link dispute only this long after
    ///      placement. The customer can file from 15 min, so they go first and
    ///      the merchant cannot use up the order's one dispute with wrong digits.
    uint256 internal constant MERCHANT_DISPUTE_DELAY = 6 hours;
    /// @dev p2p.me's dispute window: up to 24 h after placement, that second included.
    ///      After it a paid-then-cancelled link order can no longer be disputed, so its
    ///      use may be released (p2p.me's admin can still reopen it: releaseLinkClaim).
    uint256 internal constant DISPUTE_WINDOW = 24 hours;

    // ─── State ────────────────────────────────────────────────────────

    // SettlementBucket and Merchant now live in MerchantTypes so the external
    // libraries can name them. Same fields, same order, same storage slots.

    /// @dev Tracks a fiat withdrawal (SELL order) so a Diamond-side
    ///      cancellation can be reconciled: USDC refunded to the merchant's proxy
    ///      is swept back and re-credited to the merchant. `settled` means closed: the
    ///      slot is free. Money can still come back after that (_openWithdrawal).
    struct PendingWithdrawal {
        address merchant;
        uint256 amount; // principal escrowed for THIS order (excludes fee)
        bool settled;
        bool upiDelivered; // setSellOrderUpi (fund+approve) has run for this SELL
        uint256 feeAdvanced; // fee of THIS order, charged to the merchant (for exact recovery)
        // AUDIT FIX #10/#11: whether this withdrawal's in-flight slot has been
        // RELEASED (inFlightWithdrawals decremented). Tracked as its own flag so the
        // decrement is IDEMPOTENT across every settle/recovery path (_releaseSlot no-
        // ops if already freed) — the slot is released exactly once no matter which
        // of reconcile / finalize / adminAbort / adminForceSettle / adminForceUnwedge
        // / adminForceAbandonWedge runs. It becomes true together with `settled`. A
        // closed withdrawal can open again for money that comes late, and be closed
        // again: its slot was given back the first time.
        bool slotFreed;
        uint256 taken; // what the Diamond took from the proxy when this was delivered
        // What has come back to the merchant's balance so far. Never more than was put
        // in, `amount + feeAdvanced`, however often and in however many parts.
        uint256 returned;
    }

    /// @notice Running sum of every merchant's bucket balance. The contract's
    ///         hard solvency invariant is `usdc.balanceOf(this) >= totalOwed`
    ///         at all times: protocol fees are charged to the withdrawing
    ///         merchant, never sourced from the commingled pool, so the pool
    ///         can never go under-collateralized against what merchants are owed.
    uint256 public totalOwed;

    /// @notice PayQR's fee per merchant, in basis points (1 = 0.01%). 0 for
    ///         everyone until the Safe sets it (setFee).
    mapping(address => uint256) public feeBps;
    /// @notice BUY order id => the fee it was PLACED under. A later setFee never
    ///         changes an order that already exists, nor money already credited.
    mapping(uint256 => uint256) public orderFeeBps;
    /// @dev BUY order id => the currency the customer pays it in. The hold of the
    ///      money it brings in follows this (_creditSale).
    mapping(uint256 => bytes32) internal orderCurrency;

    mapping(address => MerchantTypes.Merchant) public merchants;
    mapping(address => bool) public registered;
    /// @notice BUY order id => the merchant it is for. Kept when the order is
    ///         cancelled, because p2p.me can still reopen and complete it;
    ///         cleared once its money is credited.
    mapping(uint256 => address) public orderToMerchant;
    /// @notice BUY order id => whether it has ALREADY been credited here.
    ///         Defense-in-depth idempotency (audit Finding 2): the Diamond
    ///         guarantees a B2B order completes exactly once, but this makes a
    ///         double completion a no-op regardless — a second onOrderComplete for
    ///         the same id reverts instead of double-crediting. It ALSO doubles as
    ///         the "was this BUY ever processed?" flag for sweepStrandedBuy: if the
    ///         completion callback reverted (funds stranded on the proxy), this
    ///         stayed false, so the stranded-recovery path knows the credit is owed.
    mapping(uint256 => bool) public orderCompleted;
    /// @notice BUY order id => the UTC day it was placed, or for a link order the day
    ///         it was marked paid (LINK_PENDING until then), so onOrderCancel only
    ///         releases a daily-count slot for the CURRENT day (a stale cross-day
    ///         cancel must not decrement a freshly-rolled counter). 0 = nothing
    ///         left to release: already cancelled or credited, or not a BUY.
    mapping(uint256 => uint256) internal orderPlacementDay;

    // ─── Payment links ────────────────────────────────────────────────
    //
    // A link lets a merchant be paid while absent: they create it with their
    // own signer, share the URL, and a walletless customer pays through it.
    // The customer has no key to sign the order with, so `trustedRelayer`
    // places it on the merchant's behalf — bounded entirely by what the
    // merchant committed to here at creation time.
    //
    // Everything except the description is PLAINTEXT BY DESIGN: an anonymous
    // customer's browser must be able to verify amount/currency/status
    // trustlessly, straight from chain, with no merchant signature available
    // to check at read time. The private description is emitted in
    // `LinkCreated` (encrypted client-side to the merchant's own relay key,
    // mirroring the payout handle) rather than stored — the customer never
    // reads it, and an event costs a fraction of a storage write.

    /// @dev Internal, not public: `getLink` is the read API, and an auto-
    ///      generated getter for an 8-field struct is pure duplicate bytecode
    ///      in a contract that is at the EIP-170 ceiling.
    mapping(bytes32 => PaymentLinksLib.PaymentLink) internal links;

    /// @dev owner => every link id of theirs recorded here: made here, or copied (LinkImported).
    ///      `links` above answers "who owns THIS link" and cannot answer the
    ///      reverse — a mapping keeps no record of which keys were written — so
    ///      without this the only source was the LinkCreated log, read by a
    ///      backward eth_getLogs scan that providers range-cap and that
    ///      therefore truncated silently. See `getMerchantLinks`.
    ///
    ///      Internal, not public, for the same reason `links` is: the
    ///      auto-generated getter for an array mapping is indexed-access only
    ///      (one id per call) and pure duplicate bytecode next to the paginated
    ///      read below, in a contract at the EIP-170 ceiling.
    mapping(address => bytes32[]) internal merchantLinkIds;

    /// @notice orderId => the link it was placed through (0 for POS orders).
    ///         Lets `onOrderCancel` give a use back and `relayerMarkPaid`
    ///         prove an order really belongs to the link it names.
    mapping(uint256 => bytes32) public orderToLink;

    /// @dev True ONLY for the duration of our own SELL placement inside
    ///      `_withdrawFiat`. Replaces the blanket `proxyMerchant` carve-out in
    ///      `validateOrder`: link BUY orders now also place with the proxy as
    ///      `order.user`, and without this they would inherit the carve-out and
    ///      silently skip the per-tx cap, the daily count and the freeze check.
    ///      Transient (EIP-1153) — costs nothing beyond the transaction.
    bool transient _sellPlacement;

    /// @notice Kill switch for `relayerPlaceOrder` and `relayerCancelOrder`. The
    ///         relayer key lives on an internet-facing service, so operations needs a
    ///         lever that stops link orders WITHOUT clearing `trustedRelayer`, which
    ///         would also stop customers from marking orders in flight as paid.
    ///         Defaults open; the Safe switches it (setLinkOrdersEnabled).
    bool public linkOrdersEnabled = true;
    mapping(uint256 => PendingWithdrawal) public withdrawals;
    /// @notice proxy address => the merchant it was deployed for. Set in
    ///         _ensureProxy. Lets validateOrder and onOrderComplete turn one of our
    ///         own proxies back into its merchant, without trusting a caller-supplied
    ///         address.
    mapping(address => address) public proxyMerchant;

    /// @notice Optional per-currency per-tx cap override set by the Safe. 0 =
    ///         no override (fall back to the INR/default rule). This lets a NEW
    ///         country get its own cap inside limitBounds, on-chain and WITHOUT a
    ///         contract change or redeploy — adding a country never touches code.
    mapping(bytes32 => uint256) internal perTxCapOverride;

    /// @notice Live GLOBAL settlement lock (super-admin-settable via
    ///         setSettlementPeriod — no redeploy). Initialised to SETTLEMENT_PERIOD
    ///         (10 min). Used for any currency without a per-currency override.
    uint256 public settlementPeriod;

    /// @notice Optional per-currency settlement-lock override (super-admin-settable
    ///         via setLockPeriod). 0 = no override (fall back to the global
    ///         `settlementPeriod`). Lets each country hold funds for a different
    ///         duration (e.g. INR 10 min, BRL 30 min) entirely from the dashboard —
    ///         onboarding or re-tuning a country never needs a contract change.
    ///         Resolved per payment via `lockPeriod(currency)`.
    mapping(bytes32 => uint256) internal lockPeriodOverride;

    /// @notice Live daily order limit of every merchant without a limit of their own
    ///         (setDailyLimit). Starts at START_DAILY_LIMIT (25).
    uint256 public dailyLimit;

    /// @notice The range the limits must stay within (PR #108 review #4):
    ///         (minDaily, maxDaily, minCap, maxCap), caps in USDC 6-decimals for
    ///         every currency. The Safe sets the range with setLimitBounds and the
    ///         limits inside it with setDailyLimit / setPerTxCap.
    MerchantTypes.LimitBounds public limitBounds;

    /// @notice One merchant's own daily order limit, set by a MANAGER
    ///         (setMerchantDailyLimit) or by the face check (confirmFace). 0 = none:
    ///         the merchant follows the global `dailyLimit`. The limit that APPLIES
    ///         (this, pulled inside its range, or the global one) is
    ///         `getDailyTxInfo(m).limit`.
    mapping(address => uint256) public merchantDailyLimit;

    /// @notice The ceiling every merchant's OWN daily limit must stay under —
    ///         apart from `limitBounds.maxDaily`, the global limit's (review
    ///         round 3, note 1): a busy website can be given more than the global
    ///         maximum. Starts at DAILY_TX_LIMIT. Only the Safe changes it
    ///         (setMerchantDailyCeiling); lowering it applies at once.
    uint256 public merchantDailyCeiling;

    /// @notice Whether `merchant` already used confirmFace. It works once per
    ///         merchant, so it can never undo a limit a MANAGER set afterwards.
    mapping(address => bool) public faceChecked;

    /// @notice The link relayer (the LinkRouter): the only caller of
    ///         relayerPlaceOrder / relayerMarkPaid / relayerCancelOrder.
    ///         address(0) = link orders off. Set by the super-admin only
    ///         (setTrustedRelayer). It has NO payout authority — see H-1 there.
    address public trustedRelayer;

    // ─── Jobs ─────────────────────────────────────────────────────────
    //
    // A job is a SWITCH, not a level: it gives its own actions and nothing else,
    // and one person can hold several. What each one can do:
    //
    //   PAUSER      1  pause new payments for 72 hours, once
    //   SUPPORT     2  freeze a merchant, clear a link's strikes
    //   MANAGER     4  a merchant's own daily limit, unfreeze a merchant
    //   FINANCE     8  close a stuck fiat withdrawal
    //   FACE_CHECK 16  raise a merchant to 30 orders a day after the face check, once
    //
    // Off-chain the relayer reads the same jobs (live keys and websites: MANAGER).
    uint8 internal constant PAUSER = 1;
    uint8 internal constant SUPPORT = 2;
    uint8 internal constant MANAGER = 4;
    uint8 internal constant FINANCE = 8;
    uint8 internal constant FACE_CHECK = 16;
    uint8 internal constant ALL_ROLES = 31;

    /// @notice The jobs `who` holds, as the sum of their bits (0 = none). Starts
    ///         empty: nobody is carried over from an earlier contract.
    ///         It replaces V3's roleOf, whose levels 0-4 were compared with >=.
    ///         Test ONE BIT of this (rolesOf & 4 != 0), never compare it.
    mapping(address => uint8) public rolesOf;

    /// @notice Earlier integrators, newest first, whose merchants are carried over
    ///         on first use — so an upgrade never makes a merchant register again,
    ///         and a merchant frozen there arrives frozen here. The first one also
    ///         answers for its own payment links (PaymentLinksLib). Fixed at
    ///         creation; see MerchantImportLib.
    address[] public previousIntegrators;

    /// @dev Pending link orders per merchant for the current UTC day, packed
    ///      (day << 128) | count. See PaymentLinksLib.reservePending.
    mapping(address => uint256) internal linkPending;

    /// @dev Set on orderPlacementDay for a link order that is still PENDING
    ///      (placed, not yet marked paid): the low bits hold the day it reserved.
    ///      Never collides with a real day number, so onOrderCancel's same-day
    ///      check can't mistake it for a counted sale.
    uint256 internal constant LINK_PENDING = 1 << 255;

    // ─── Reentrancy guard ─────────────────────────────────────────────
    uint256 private _locked = 1;

    modifier nonReentrant() {
        _enter();
        _;
        _locked = 1;
    }

    /// @dev The guard's check-and-take, out of line: a modifier body is copied
    ///      into every function that uses it, and this one guards every function that
    ///      moves money or places an order (the callbacks have their own, below).
    function _enter() private {
        if (_locked != 1) revert Reentrancy();
        _locked = 2;
    }

    /// @dev A SECOND, independent guard for the Diamond's callbacks.
    ///
    ///      The two protect different things. `nonReentrant` stops a caller
    ///      re-entering one of OUR entrypoints. This one stops a callback that
    ///      arrives inside another callback. Sharing one flag conflates them,
    ///      and that conflation is a live bug the moment an entrypoint calls the
    ///      Diamond in a way that calls straight back:
    ///
    ///        relayerCancelOrder -> Diamond.cancelOrder -> onOrderCancel
    ///
    ///      With one flag the callback reverts on a lock its own caller is
    ///      holding — and the Diamond SWALLOWS callback failures, so the
    ///      merchant's daily slot and the link's use would be silently lost with
    ///      no revert to notice. Both callbacks are `onlyDiamond`, so nothing
    ///      untrusted can reach this guard.
    ///
    ///      Transient (EIP-1153): costs no storage slot, and few bytes.
    bool transient _cbLocked;

    modifier nonReentrantCallback() {
        _enterCallback();
        _;
        _cbLocked = false;
    }

    function _enterCallback() private {
        if (_cbLocked) revert Reentrancy();
        _cbLocked = true;
    }

    // ─── Emergency stops ──────────────────────────────────────────────
    //
    // Two separate switches, and both end by themselves. Neither touches what is
    // already under way: completion and cancel callbacks, "I have paid", customer
    // cancels, disputes, payouts already placed and every recovery path go on.

    /// @notice New payments and new links are paused until this time (pause).
    uint256 public pausedUntil;
    /// @notice Withdrawals are stopped until this time (stopWithdrawals). Once it is
    ///         past, it is when the last stop ended.
    uint256 public withdrawalsStoppedUntil;
    /// @notice Seconds that an early end (resumeWithdrawals) left of the last stop's
    ///         72 hours. A new stop within the next 7 days gets only these.
    uint256 public stopLeft;

    /// @notice Whether new payments and new links are paused right now.
    function paused() public view returns (bool) {
        return block.timestamp < pausedUntil;
    }

    /// @dev Gate NEW payments and links. Withdrawals have their own stop, checked
    ///      in _checkWithdraw.
    modifier whenNotPaused() {
        _whenNotPaused();
        _;
    }

    function _whenNotPaused() private view {
        if (paused()) revert Paused();
    }

    // ─── Access modifiers ─────────────────────────────────────────────

    modifier onlyDiamond() {
        _onlyDiamond();
        _;
    }

    function _onlyDiamond() private view {
        if (msg.sender != diamond) revert OnlyDiamond();
    }

    /// @dev Restricts an action to the Safe.
    modifier onlySuperAdmin() {
        _onlySuperAdmin();
        _;
    }

    function _onlySuperAdmin() private view {
        if (msg.sender != superAdmin) revert OnlySuperAdmin();
    }

    /// @dev Restricts an action to the holders of one job, and the Safe.
    modifier onlyRole(uint8 role) {
        _onlyRole(role);
        _;
    }

    function _onlyRole(uint8 role) private view {
        if (!_has(msg.sender, role)) revert MissingRole(role);
    }

    /// @dev The Safe can do everything any job can.
    function _has(address who, uint8 role) private view returns (bool) {
        return who == superAdmin || rolesOf[who] & role != 0;
    }

    /// @dev Root control may only sit on a contract. 23 bytes is the code of a
    ///      normal wallet that has delegated itself (EIP-7702), so that is refused
    ///      as well. That the contract really is a Safe with the right owners is
    ///      checked by the deploy script: a chain cannot tell who a person is.
    function _requireContract(address who) private view {
        if (who.code.length <= 23) revert InvalidAddress();
    }

    // ─── Constructor ──────────────────────────────────────────────────

    /**
     * @param _diamond   the p2p Diamond.
     * @param _usdc      USDC token. This contract custodies all merchant USDC
     *                   itself (internal custody) — there is no external vault.
     * @param _safe      the super-admin: a Safe that already exists. It has full
     *                   control from the first block; the deployer has none.
     * @param _previous  the earlier integrators, newest first (at most 5). Given
     *                   here so there is no moment in which a merchant frozen on an
     *                   old contract could sign up fresh, and never changed after.
     *                   Empty for a first deployment.
     */
    constructor(address _diamond, address _usdc, address _safe, address[] memory _previous) {
        if (_diamond == address(0) || _usdc == address(0)) revert InvalidAddress();
        _requireContract(_safe);
        diamond = _diamond;
        usdc = IERC20(_usdc);
        superAdmin = _safe;
        emit SuperAdminTransferred(address(0), _safe);
        if (_previous.length != 0) MerchantImportLib.setPrevious(previousIntegrators, _previous);
        dailyLimit = START_DAILY_LIMIT;
        // Starting range: 1-30 orders a day, 1-100 USDC a sale. The Safe widens or
        // narrows it any time.
        limitBounds = MerchantTypes.LimitBounds(
            1,
            uint64(DAILY_TX_LIMIT),
            1e6,
            uint64(PER_TX_CAP_DEFAULT)
        );
        merchantDailyCeiling = DAILY_TX_LIMIT; // own limits start under the same 30
        settlementPeriod = SETTLEMENT_PERIOD; // live lock starts at the default (10 min)
        // Deploy the canonical UserProxy implementation. Every per-user clone
        // is a `cloneDeterministicWithImmutableArgs` of this address, with
        // `(user, address(this))` packed as the immutable args.
        proxyImpl = address(new UserProxy());
    }

    // ─── Currency naming (string ⇄ bytes32) ──────────────────────────
    //
    // The offramp currency is stored as a `bytes32` because that's what the p2p
    // Diamond expects on every order. But a bytes32 like
    // 0x494e520000…00 is unreadable, so this contract speaks plain ISO-4217
    // currency CODES ("INR", "BRL", "ARS", "MXN", "NGN", …):
    //
    //   • `registerMerchant(encPayoutId, shopName, "BRL", sector)` ← currency as a string
    //   • `getMerchantCurrency(addr)` → "BRL"            ← read it back as text
    //
    // Any country is supported as long as the p2p protocol has a circle for that
    // currency code — adding one needs NO contract change.

    // (The string ⇄ bytes32 codecs live in MerchantRegistryLib — toCurrency /
    // fromCurrency — and are called directly; the public wrappers were removed
    // for size, and nothing outside tests read them.)

    // ─── Carry-over from previous integrators ─────────────────────────

    /// @notice Copy `merchant` from a previous integrator now. Permissionless:
    ///         it only ever copies that merchant's own record from our own
    ///         earlier contracts, and it happens anyway on their first action.
    ///         Lets the app (or an admin) import ahead of time so views are
    ///         populated. No-op if already registered here, or unknown and not frozen there.
    function importMerchant(address merchant) external returns (bool) {
        return MerchantImportLib.importFrom(merchants, registered, previousIntegrators, merchant);
    }

    function _requireRegistered(address merchant) private view {
        if (!registered[merchant]) revert NotRegistered();
    }

    /// @dev A registered merchant who is not frozen.
    function _activeMerchant(
        address merchant
    ) private view returns (MerchantTypes.Merchant storage m) {
        _requireRegistered(merchant);
        m = merchants[merchant];
        if (m.isFrozen) revert MerchantIsFrozen();
    }

    function _ensureMerchant(address merchant) internal {
        if (!registered[merchant] && previousIntegrators.length != 0) {
            MerchantImportLib.importFrom(merchants, registered, previousIntegrators, merchant);
        }
    }

    // ─── Merchant registration ────────────────────────────────────────

    /// @notice Register the calling merchant with a human-readable currency
    ///         CODE ("INR", "BRL", "ARS", …). This is the recommended entry
    ///         point — any country picks its ISO currency code and is supported
    ///         as long as the protocol has a circle for it.
    /// @param encPayoutId  The merchant's payout handle (UPI/PIX/CBU/…),
    ///        ENCRYPTED CLIENT-SIDE to the merchant's relay pubkey. The contract
    ///        stores it as an opaque blob and NEVER decodes it — the raw handle
    ///        must never be sent here in plaintext (public-chain PII).
    ///        OPTIONAL: pass empty to register without one. `withdrawFiat` then
    ///        requires it, since that is where an empty handle would mean money
    ///        with nowhere to land.
    /// @param shopName  Display name.
    /// @param currencyCode ISO-4217-style code, e.g. "INR", "BRL". Non-empty.
    /// @param businessSector REQUIRED, non-zero. A short label packed into bytes32
    ///        (up to 31 chars) — use `fromCurrency` to decode it for display.
    ///        Note this is PUBLIC and PERMANENT like every other field here —
    ///        it must not be used to carry anything sensitive.
    function registerMerchant(
        bytes calldata encPayoutId,
        string calldata shopName,
        string calldata currencyCode,
        bytes32 businessSector
    ) external {
        _register(
            encPayoutId,
            shopName,
            MerchantRegistryLib.toCurrency(currencyCode),
            businessSector
        );
    }

    /// @notice Same as above but takes the packed bytes32 currency directly, for
    ///         callers that already have it (e.g. tooling). Most integrations
    ///         should use the string overload above.
    /// @param currency bytes32 offramp currency, e.g. bytes32("INR"). Non-zero.
    function registerMerchantRaw(
        bytes calldata encPayoutId,
        string calldata shopName,
        bytes32 currency,
        bytes32 businessSector
    ) external {
        _register(encPayoutId, shopName, currency, businessSector);
    }

    /// @notice Update the caller's editable profile fields: the encrypted payout
    ///         handle, shop name and business sector. The offramp CURRENCY is
    ///         intentionally NOT editable: it's locked at registration because the
    ///         merchant's cap and hold follow it, and changing it mid-flight could
    ///         route a settlement to the wrong circle. To change currency, a
    ///         merchant uses a fresh wallet/registration.
    /// @param encPayoutId New payout handle, client-side ENCRYPTED. Empty keeps the current one.
    /// @param shopName New display name.
    function updateProfile(
        bytes calldata encPayoutId,
        string calldata shopName,
        bytes32 businessSector
    ) external {
        // Not imported here: the app imports a returning merchant on login
        // (importMerchant), before any profile edit is possible.
        MerchantTypes.Merchant storage m = _activeMerchant(msg.sender); // frozen: no edit
        _checkLengths(encPayoutId, shopName);
        // Empty = keep the current handle (audit 2026-09 I-1). It used to revert,
        // which left a merchant who registered without a payout rail unable to
        // fix a typo in their shop name without also choosing one. A handle,
        // once set, still can never be blanked back out (keepEmptyPayout).
        //
        // The sector is editable for the same reason shopName is. It is
        // REQUIRED at registration, so without this a merchant who mistyped
        // their sector was stuck with it permanently and could not blank it
        // either — an asymmetry with shopName that had no justification.
        MerchantRegistryLib.validateSector(businessSector);
        MerchantRegistryLib.writeProfile(m, encPayoutId, shopName, businessSector, true);
        emit MerchantProfileUpdated(msg.sender, shopName);
    }

    function _register(
        bytes calldata encPayoutId,
        string calldata shopName,
        bytes32 currency,
        bytes32 businessSector
    ) internal {
        // A merchant who exists on a previous integrator is IMPORTED, never
        // registered fresh — otherwise a frozen merchant could register again
        // here and walk out of their freeze. The import makes them registered,
        // so the check below then refuses the fresh registration.
        _ensureMerchant(msg.sender);
        if (registered[msg.sender]) revert AlreadyRegistered();
        _checkLengths(encPayoutId, shopName);
        // Field validation (canonical currency form, sector present) lives in
        // MerchantRegistryLib — pure, no state, and out of the integrator's
        // bytecode, which is at the EIP-170 ceiling. So does the copy of the
        // profile fields into storage (writeProfile, for size); everything
        // about custody stays here.
        MerchantRegistryLib.validateRegistration(currency, businessSector);

        MerchantTypes.Merchant storage m = merchants[msg.sender];
        m.merchantAddr = msg.sender;
        // OPTIONAL at registration, unlike before. A merchant can sign up
        // without having decided where fiat should land, which is the common
        // case for someone taking crypto first and cashing out later.
        //
        // The check did not disappear, it MOVED to `withdrawFiat` — the point at
        // which an empty handle actually means something (money with nowhere to
        // go). Requiring it here instead only meant a merchant who had not
        // chosen a payout rail could not open an account at all. Requiring it
        // there means they cannot withdraw until they do, which is the real
        // constraint. `updateProfile` keeps the old handle when it gets an empty
        // one, so this can be filled in later but never blanked back out.
        MerchantRegistryLib.writeProfile(m, encPayoutId, shopName, businessSector, false);
        m.currency = currency;
        registered[msg.sender] = true;
        emit MerchantRegistered(msg.sender, shopName, currency, businessSector);
    }

    function _checkLengths(bytes calldata encPayoutId, string calldata shopName) internal pure {
        if (bytes(shopName).length > MAX_SHOP_NAME || encPayoutId.length > MAX_PAYOUT_BLOB)
            revert FieldTooLong();
    }

    // ─── IP2PIntegrator ───────────────────────────────────────────────

    /// @notice Per-transaction USDC cap for a payment in `currency`, whatever currency
    ///         the merchant registered with. If the Safe has set an override for this
    ///         currency, that wins; otherwise INR is 50 USDC and every other currency
    ///         is 100 USDC. This means a NEW country works with no contract change:
    ///         it gets 100 USDC by default, or any amount set via setPerTxCap — never
    ///         a redeploy.
    ///         View (reads the override mapping), so the UI can preview it.
    ///         Always inside the super-admin's [minCap, maxCap]: narrowing the
    ///         range takes effect at once for defaults and existing overrides.
    function perTxCap(bytes32 currency) public view returns (uint256) {
        return MerchantRegistryLib.perTxCap(perTxCapOverride, limitBounds, currency);
    }

    /// @notice Settlement lock (seconds) for a given currency. A per-currency
    ///         override wins; otherwise the global `settlementPeriod` applies. This
    ///         is how funds' hold time is tuned per country from the dashboard with
    ///         no redeploy. View, so the UI can preview the hold. A sale is held by the
    ///         currency it was PAID in, whatever currency the merchant registered with.
    ///         The time a credit is actually free is rounded up a little (_unlockAt).
    function lockPeriod(bytes32 currency) public view returns (uint256) {
        uint256 ov = lockPeriodOverride[currency];
        return ov != 0 ? ov : settlementPeriod;
    }

    /// @dev When money credited NOW becomes free: the hold of `currency`, rounded UP to
    ///      the next step of hold/64 + 1 seconds. Single source of truth for every
    ///      locked credit, and for the time the events report. A sale passes the
    ///      currency it was paid in. A re-credit (a withdrawal that came back) passes
    ///      the merchant's registered one: that money can come from many sales.
    ///
    ///      The rounding is what keeps a merchant's list of locked amounts short: at
    ///      most 65 for one length of hold, however many sales they make (SettlementLib,
    ///      "THE LIST OF BUCKETS"). It never frees money early, and adds at most one
    ///      step: 10 seconds on a 10-minute hold, 34 minutes on 36 hours, 5 h 38 min on
    ///      15 days.
    function _unlockAt(bytes32 currency) private view returns (uint256 t) {
        uint256 hold = lockPeriod(currency);
        uint256 step = hold / 64 + 1;
        t = block.timestamp + hold + step - 1;
        // Rounding, not a random number:
        // slither-disable-next-line weak-prng
        t -= t % step;
    }

    function validateOrder(
        address user,
        uint256 amount,
        bytes32 currency
    ) external onlyDiamond returns (bool allowed) {
        // order.user is one of our own proxies in TWO different situations now,
        // and they must not be treated the same:
        //
        //   SELL  — the merchant's proxy is the placer for a fiat withdrawal.
        //           Withdrawal limits were already enforced at the withdraw
        //           entry point, so buy-side limits do not apply. `_sellPlacement`
        //           is true only for the duration of that placement.
        //   BUY   — a payment-link order, which places with the proxy as
        //           order.user so the absent merchant's order can still reach
        //           PAID. This one MUST take the merchant's full limits: it is
        //           the one flow reachable by an anonymous customer.
        //
        // Resolving (rather than returning true) is what keeps the per-tx cap,
        // the daily count and the frozen-merchant switch on link payments.
        address subject = user;
        address proxyOwner = proxyMerchant[user];
        if (proxyOwner != address(0)) {
            if (_sellPlacement) return true;
            subject = proxyOwner;
        }
        // Every BUY, POS or link: p2p.me's blacklist, which the Diamond does
        // not apply to integrator orders. Withdrawals (SELL) returned above.
        MerchantRegistryLib.revertIfBlacklisted(diamond, user, subject);
        // Link BUYs take a PENDING reservation instead of a counted slot: a link
        // order is placed the moment a visitor opens the pay page, and counting
        // it then let abandoned taps lock the merchant out of their own counter
        // sales (audit M-1). The reservation keeps link sales under the daily
        // limit (paid + pending < dailyLimit) and becomes a counted sale at
        // mark-paid; POS sales never look at it. See PaymentLinksLib.reservePending.
        bool isLinkOrder = proxyOwner != address(0);

        MerchantTypes.Merchant storage m = _activeMerchant(subject);
        // The cap is the one of the currency the customer pays in, and so is the
        // hold (_creditSale): both belong to the payment method, not to where the
        // merchant signed up. The currency given here is the real one: the Diamond only
        // takes a circle of the order's currency, so the customer really pays in it, and
        // a link's currency is fixed.
        if (amount > perTxCap(currency)) revert ExceedsPerTxCap();

        _rollDay(m);
        // The merchant's own limit if they have one, else the global one.
        uint256 limit = _dailyLimitOf(subject);
        if (isLinkOrder) {
            // Reserve against the day's room; counted at mark-paid.
            PaymentLinksLib.reservePending(linkPending, subject, m.dailyTxCount, limit);
            return true;
        }
        if (m.dailyTxCount >= limit) revert DailyLimitReached();
        m.dailyTxCount++;
        return true;
    }

    /// @dev Reset a merchant's daily count when the UTC day has rolled over.
    ///      Returns today's day number.
    function _rollDay(MerchantTypes.Merchant storage m) internal returns (uint256 today) {
        today = block.timestamp / 86400;
        if (m.lastTxDate != today) {
            m.dailyTxCount = 0;
            m.lastTxDate = today;
        }
    }

    /// @dev If `placedDay` marks a PENDING link order, release its reservation
    ///      and return true; otherwise false (a counted sale, or not a link order).
    function _releasePending(address merchant, uint256 placedDay) internal returns (bool) {
        if (placedDay & LINK_PENDING == 0) return false;
        PaymentLinksLib.releasePending(linkPending, merchant, placedDay ^ LINK_PENDING);
        return true;
    }

    function onOrderComplete(
        uint256 orderId,
        address user,
        uint256 amount,
        address /* recipientAddr */
    ) external onlyDiamond nonReentrantCallback {
        // Idempotency (audit Finding 2): a given BUY completes exactly once. If the
        // Diamond ever delivered a duplicate completion for the same id, credit it
        // only the first time — a repeat reverts rather than double-crediting. (The
        // repeated principal would be physically backed anyway, so this is defense-
        // in-depth, not a solvency fix; but reverting keeps the books unambiguous.)
        if (orderCompleted[orderId]) revert WithdrawalAlreadySettled();
        orderCompleted[orderId] = true;

        // A link order places with the proxy as order.user, so `user` may be a
        // proxy rather than the merchant. Resolve it BEFORE anything touches
        // money: proxyAddress(proxy) is an address that was never deployed, so
        // the transfer below would revert on its extcodesize check, and
        // merchants[proxy] is an empty record that would swallow the credit.
        address subject = proxyMerchant[user];
        if (subject == address(0)) subject = user;

        // A completed order proves the "I have paid" claim was true, so release
        // the provisional strike taken in relayerMarkPaid.
        _clearPaidLinkClaim(orderId);

        // recipientAddr = the merchant's proxy (usdcThroughIntegrator =
        // false): the Diamond just sent USDC there. Pull it into this integrator,
        // which holds it until the settlement bucket unlocks.
        UserProxy(proxyAddress(subject)).transferERC20ToIntegrator(address(usdc), amount);
        _toVault(amount);

        _creditSale(orderId, subject, amount);

        // AUDIT FIX #4: a completed order is terminal — clear its cancel
        // bookkeeping so a later out-of-order or duplicate onOrderCancel for the
        // SAME id is a no-op (placement day 0), exactly like the second cancel of an
        // order already is. Without this, a stray cancel callback after
        // completion would wrongly decrement the merchant's daily-tx count.
        // A link order that completed WITHOUT our mark-paid (e.g. the Diamond's
        // dispute path) still holds a pending reservation — release it.
        _releasePending(subject, orderPlacementDay[orderId]);
        delete orderToMerchant[orderId];
        delete orderPlacementDay[orderId];
    }

    /// @dev The ONE place a completed sale becomes a merchant's money, shared by
    ///      onOrderComplete and sweepStrandedBuy: take PayQR's fee, lock the rest,
    ///      count it, announce it. So the fee is taken exactly once per order, never
    ///      from a balance, a withdrawal or a refund, and a sale credited late looks
    ///      the same to everyone who follows OrderCompleted.
    ///
    ///      The hold is the one of the currency the order was PLACED in, also when it
    ///      completes late or after a cancellation. Every order placed here has one; the
    ///      merchant's registered currency only stands in for a missing one, so no sale
    ///      can fall through to a currency nobody set a hold for.
    ///
    ///      The rate is the one the order was PLACED under. The fee is rounded down,
    ///      in the merchant's favour, and is not sent anywhere: it stays here above
    ///      `totalOwed`, where the Safe collects it with skimExcess.
    /// @param gross The USDC this order brought in, already on this contract.
    /// @return credited What the merchant got.
    function _creditSale(
        uint256 orderId,
        address merchant,
        uint256 gross
    ) private returns (uint256 credited) {
        uint256 fee = (gross * orderFeeBps[orderId]) / 10_000;
        if (fee != 0) emit FeeTaken(orderId, merchant, fee);
        credited = gross - fee;

        MerchantTypes.Merchant storage m = merchants[merchant];
        bytes32 currency = orderCurrency[orderId];
        uint256 unlockAt = _unlockAt(currency == 0 ? m.currency : currency);
        _creditBucket(m, credited, unlockAt);
        m.totalDeposited += credited;
        emit OrderCompleted(orderId, merchant, credited, unlockAt);
    }

    /// @dev A link order COMPLETED, so its "I have paid" claim was true: release
    ///      the provisional strike relayerMarkPaid took, and drop the order→link
    ///      binding. No-op for POS orders.
    function _clearPaidLinkClaim(uint256 orderId) internal {
        bytes32 linkId = orderToLink[orderId];
        if (linkId != bytes32(0)) {
            PaymentLinksLib.PaymentLink storage cl = links[linkId];
            if (cl.strikes != 0) cl.strikes--;
            delete orderToLink[orderId];
        }
    }

    /// @notice Best-effort: releases the daily-count slot (or the reservation) the
    ///         order took. Tolerates unknown orderIds; deletes the placement day
    ///         so a repeated cancellation cannot double-decrement.
    function onOrderCancel(uint256 orderId) external onlyDiamond nonReentrantCallback {
        // Give the link's use back. Without this a single tap that never became
        // a payment would consume the allowance permanently, and the next real
        // customer would be told the link was "already paid" — with the merchant
        // absent and unable to see why. The strike taken in relayerMarkPaid is
        // deliberately NOT released here: a marked-then-cancelled order is
        // exactly the false claim the counter exists to record.
        //
        // Only for a link order the customer never marked paid (its placement day
        // still carries LINK_PENDING). A marked-paid one may be disputed and come
        // back COMPLETED, so it keeps its use and its order→link binding: a won
        // dispute then completes it through onOrderComplete (the use stays
        // counted, the strike is released), and releaseLinkClaim gives the use
        // back once the dispute window has passed. Releasing it here let a
        // single-use link be paid twice while a dispute was open (review #118, 3).
        bytes32 linkId = orderToLink[orderId];
        if (linkId != bytes32(0) && orderPlacementDay[orderId] & LINK_PENDING != 0) {
            PaymentLinksLib.PaymentLink storage cl = links[linkId];
            if (cl.uses != 0) cl.uses--;
            delete orderToLink[orderId];
        }

        uint256 placedDay = orderPlacementDay[orderId];
        // SELL, unknown, or cancelled once already — nothing (left) to release.
        if (placedDay == 0) return;
        address merchant = orderToMerchant[orderId];
        MerchantTypes.Merchant storage m = merchants[merchant];
        // MED-4: only release a slot for the CURRENT day. A day-N order cancelled
        // on day N+1 must NOT decrement N+1's freshly-rolled counter (that slot
        // was never consumed today). If the day already rolled, today's count is
        // effectively 0 for the stale order, so we skip the decrement.
        if (
            !_releasePending(merchant, placedDay) && m.lastTxDate == placedDay && m.dailyTxCount > 0
        ) {
            m.dailyTxCount--;
        }
        // orderToMerchant STAYS. A cancelled order can come back: p2p.me reopens and
        // completes it after a dispute. If our completion callback then fails,
        // sweepStrandedBuy needs to know whose money it is.
        delete orderPlacementDay[orderId];
        emit OrderCancelled(orderId, merchant);
    }

    // ─── Order entry point (merchant-driven POS flow) ─────────────────

    function userPlaceOrder(
        address client,
        uint256 productId,
        uint256 quantity,
        bytes32 currency,
        uint256 circleId,
        string calldata pubKey
    ) external whenNotPaused nonReentrant returns (uint256 orderId) {
        // AUDIT NOTE (informational, by design): `client` is caller-supplied and
        // NOT allowlisted, so `total = unitPrice * quantity` is effectively
        // merchant-chosen — the on-chain "product price" is an app convention, not
        // a trusted integrity source. This is SAFE for this integrator: it never
        // calls the client's onCheckoutPayment (no NFT mint / price re-check), the
        // Diamond escrows real USDC equal to `total`, `totalOwed` tracks exactly
        // what is credited, and the per-tx cap (validateOrder) + settlement lock
        // are the real bounds. A merchant's order can only ever add to their OWN
        // balance, out of USDC the Diamond really sent: no cross-merchant or pool
        // impact. If authoritative product pricing is ever needed, allowlist
        // `client` (or pin it) and re-verify price*quantity at completion.
        _ensureMerchant(msg.sender);
        uint256 total = _quote(client, productId, quantity);
        orderId = _placeOrder(msg.sender, total, currency, circleId, pubKey);
    }

    /// @dev Price lookup shared by every order entry point. Reverts identically
    ///      to the inline logic `userPlaceOrder` used before the extraction.
    function _quote(
        address client,
        uint256 productId,
        uint256 quantity
    ) internal view returns (uint256 total) {
        uint256 unitPrice = ICheckoutClient(client).getProductPrice(productId);
        if (unitPrice == 0) revert ProductNotFound();
        if (quantity == 0) revert InvalidQuantity();
        total = unitPrice * quantity; // checked mul (0.8 default) — reverts on overflow
    }

    /// @dev The single BUY-placement path: proxy resolution, the Diamond call,
    ///      and the bookkeeping `onOrderCancel`/`onOrderComplete` depend on.
    ///      Extracted verbatim from `userPlaceOrder` so every entry point shares
    ///      one implementation and the paths cannot drift apart. `merchant` is
    ///      the account credited — `msg.sender` for the POS flow.
    ///
    ///      Who the Diamond records as `order.user` follows from the caller. In the
    ///      POS flow the merchant calls, and is the user, so their own device can
    ///      still call `paidBuyOrder` directly and the shipped widget keeps
    ///      working. For a link order the Router calls and the merchant is absent:
    ///      the user is their proxy, which only this contract can speak through.
    function _placeOrder(
        address merchant,
        uint256 total,
        bytes32 currency,
        uint256 circleId,
        string calldata pubKey
    ) internal returns (uint256 orderId) {
        // A secp256k1 public key is 128-132 hex chars. Capped because the link
        // path is sponsored and pubKey is forwarded (and stored) by the Diamond.
        if (bytes(pubKey).length > MAX_PUBKEY) revert FieldTooLong();
        address proxy = _ensureProxy(merchant);
        address orderUser = msg.sender == merchant ? merchant : proxy;
        // recipientAddr = the merchant's proxy: with usdcThroughIntegrator =
        // false the Diamond sends USDC there at completion and
        // onOrderComplete pulls it into this contract.
        bytes memory data = abi.encodeCall(
            IB2BGateway.placeB2BOrder,
            (orderUser, total, currency, proxy, pubKey, circleId, 0, 0)
        );
        bytes memory result = UserProxy(proxy).execute(diamond, data, address(usdc), 0);
        orderId = abi.decode(result, (uint256));

        // validateOrder receives no orderId (the Diamond assigns it after
        // validation) — record the merchant here so onOrderCancel can
        // release the daily-count slot. Record the placement day too so a
        // stale cross-day cancellation can't decrement a different day's count.
        orderToMerchant[orderId] = merchant;
        orderPlacementDay[orderId] = block.timestamp / 86400;
        orderCurrency[orderId] = currency; // decides the hold (_creditSale)
        // Pin the fee now: whatever the Safe sets later, this order keeps it.
        uint256 bps = feeBps[merchant];
        if (bps != 0) orderFeeBps[orderId] = bps;

        emit OrderPlaced(orderId, merchant, total);
    }

    // ─── Payment links ────────────────────────────────────────────────
    //
    // Lifecycle, validation and views live in PaymentLinksLib — see the header
    // there for why. What stays here is everything that needs this contract's
    // own state: merchant limits, the Diamond call, and the relayer gate.

    /// @notice Create a shareable payment link. One sponsored transaction, the
    ///         same as every other merchant write.
    ///         The link's id is made HERE, from the caller's own address and `salt`
    ///         (PaymentLinksLib.computeLinkId).
    /// @param salt Any number this merchant has not used before; the app picks a
    ///        random one.
    /// @param amount Total in USDC (6dp). 0 = customer-entered, bounded at pay
    ///        time by the currency's per-tx cap.
    /// @param currency Pinned here so a compromised relayer cannot place the link's
    ///        orders in another currency later. Any currency p2p.me has, not only the
    ///        one the merchant registered with: it decides the cap and the hold.
    /// @param expiresAt Unix seconds; 0 = never expires.
    /// @param maxUses How many SUCCESSFUL payments this link accepts. 0 =
    ///        unlimited. A cancelled order gives its use back: at once, or through
    ///        releaseLinkClaim if the customer had marked it paid.
    /// @param encryptedConfig Encrypted client-side to the merchant's own relay
    ///        key. Emitted only — never stored, never read on-chain.
    /// @return linkId The new link's id.
    function createLink(
        uint256 salt,
        uint96 amount,
        bytes32 currency,
        uint64 expiresAt,
        uint32 maxUses,
        bytes calldata encryptedConfig
    ) external whenNotPaused returns (bytes32 linkId) {
        _ensureMerchant(msg.sender);
        return
            PaymentLinksLib.create(
                links,
                merchantLinkIds,
                merchants,
                registered,
                perTxCapOverride,
                limitBounds,
                salt,
                amount,
                currency,
                expiresAt,
                maxUses,
                encryptedConfig
            );
    }

    /// @notice The ids of `owner`'s links recorded here (made or copied), one page at a time.
    ///
    /// @dev The reverse lookup the `links` mapping cannot do. Before this, a
    ///      merchant's list came from scanning `LinkCreated` logs backwards,
    ///      which RPC providers range-cap — so the scan hit a request ceiling
    ///      and returned a short list with NO error. A merchant who cannot see
    ///      a link cannot revoke it.
    ///
    ///      Paginated, not whole: the array is append-only and unbounded, and
    ///      returning all of it would run out of gas for exactly the merchants
    ///      with the most links. `getMerchantLinkCount` sizes the walk.
    ///
    ///      Ids only, and revoked links are still listed — status is not implied
    ///      by membership. Callers read each id's live state through `getLink`,
    ///      so a revoked or expired link can never render as active.
    function getMerchantLinks(
        address owner,
        uint256 offset,
        uint256 limit
    ) external view returns (bytes32[] memory) {
        bytes32[] storage all = merchantLinkIds[owner];
        uint256 total = all.length;
        if (offset >= total) return new bytes32[](0);
        uint256 size = total - offset;
        if (limit < size) size = limit;
        bytes32[] memory page = new bytes32[](size);
        for (uint256 i = 0; i < size; i++) {
            page[i] = all[offset + i];
        }
        return page;
    }

    /// @notice How many links of `owner` are recorded here, revoked ones included.
    function getMerchantLinkCount(address owner) external view returns (uint256) {
        return merchantLinkIds[owner].length;
    }

    /// @notice Permanently deactivate a link. Its owner or the Safe, no job: a revoked
    ///         link cannot be brought back (freezeMerchant is the reversible stop).
    ///         Deliberately NOT the relayer either.
    ///         Works for a link of the previous integrator too: it is copied here as
    ///         revoked, so it can no longer be paid here.
    function revokeLink(bytes32 linkId) external {
        PaymentLinksLib.revoke(
            links,
            merchantLinkIds,
            previousIntegrators,
            linkId,
            msg.sender == superAdmin
        );
    }

    /// @notice Clear a link's false-claim strikes. Its owner or SUPPORT.
    function resetLinkStrikes(bytes32 linkId) external {
        PaymentLinksLib.resetStrikes(
            links,
            merchantLinkIds,
            previousIntegrators,
            linkId,
            _has(msg.sender, SUPPORT)
        );
    }

    /// @notice Place an order against a link on the merchant's behalf.
    ///
    /// The merchant credited is resolved from the LINK, never from calldata, so
    /// the relayer cannot direct funds anywhere the merchant did not choose. It
    /// also cannot reach `withdrawUSDC` / `withdrawFiat` / `updateProfile` —
    /// those require `msg.sender` to be the merchant, and the relayer is never a
    /// registered merchant.
    ///
    /// Places with the merchant's PROXY as `order.user` (see _placeOrder).
    /// That is what makes the payment completable at all: the Diamond gates
    /// `paidBuyOrder` on `order.user`, and the merchant is absent by
    /// construction, so only this contract — speaking through their proxy — can
    /// advance the order. `validateOrder` resolves the proxy back to the
    /// merchant, so the per-tx cap, daily count and freeze switch still apply.
    ///
    /// A link made on the previous integrator is paid here too: its first payment
    /// copies the link and, if needed, moves the merchant (frozen flag included).
    function relayerPlaceOrder(
        bytes32 linkId,
        address client,
        uint256 productId,
        uint256 quantity,
        bytes32 currency,
        uint256 circleId,
        string calldata pubKey
    ) external whenNotPaused nonReentrant returns (uint256 orderId) {
        if (msg.sender != trustedRelayer) revert OnlyTrustedRelayer();
        if (!linkOrdersEnabled) revert LinkOrdersDisabled();

        uint256 total = _quote(client, productId, quantity);
        // Validates status / expiry / uses / currency / amount and consumes one
        // use BEFORE the external call (CEI).
        (address merchant, ) = PaymentLinksLib.consume(
            links,
            merchantLinkIds,
            previousIntegrators,
            linkId,
            currency,
            total
        );
        _ensureMerchant(merchant);

        orderId = _placeOrder(merchant, total, currency, circleId, pubKey);
        orderToLink[orderId] = linkId;
        // PENDING until marked paid: it holds a reservation (taken in
        // validateOrder), not a counted slot.
        orderPlacementDay[orderId] = LINK_PENDING | (block.timestamp / 86400);
        emit LinkOrderPlaced(linkId, orderId, merchant, total);
    }

    /// @notice Mark a link order paid, on the absent merchant's behalf.
    ///
    /// The Diamond accepts `paidBuyOrder` only from `order.user`. For a link
    /// order that is the merchant's proxy, which only this contract can drive —
    /// so without this function a link payment can never reach PAID, and the
    /// customer's fiat is stranded.
    ///
    /// `orderToLink` binds the order to the link the caller names, so a
    /// compromised relayer cannot mark arbitrary orders paid. The worst it can
    /// do is claim payment on a genuine link order that was not in fact paid —
    /// which the LP rejects, because the LP settles against their own bank, not
    /// against this flag.
    ///
    /// Takes a provisional strike, released in `onOrderComplete` when the claim
    /// proves true. A marked-then-cancelled order therefore leaves exactly one
    /// strike (until resetLinkStrikes), with no extra per-order storage.
    /// @dev Gated by NEITHER `whenNotPaused` NOR `linkOrdersEnabled`, and that
    ///      is deliberate. Both switches exist to stop NEW activity; this call
    ///      finishes activity already in flight. A customer whose bank transfer
    ///      has already left cannot un-send it, so refusing them here strands
    ///      real money: the LP holds the fiat, the order expires, and nobody
    ///      present can explain it. `pause()`'s own documentation says in-flight
    ///      completion keeps working, `linkOrdersEnabled` leaves "I have paid"
    ///      alone on purpose, and the POS path does not pause-gate `paidBuyOrder`
    ///      either. The code now matches all three.
    function relayerMarkPaid(bytes32 linkId, uint256 orderId) external nonReentrant {
        // Forward FIRST. `_relayForward` is what proves this order actually came
        // from this link; taking the strike before that check let a bogus orderId
        // mark a link the caller never paid through.
        _relayForward(linkId, orderId, abi.encodeCall(IOrderFlow.paidBuyOrder, (orderId)));

        // Saturate rather than wrap. `strikes` is a uint16 and this was unchecked,
        // so 65,536 claims against one link reset the counter to zero — hiding the
        // fraud signal at exactly the point it mattered most. Reaching that needs a
        // compromised key or volume the relayer throttles long before, but a
        // counter that silently reads clean when it should read alarming is not
        // worth the gas it saves.
        PaymentLinksLib.PaymentLink storage lk = links[linkId];
        if (lk.strikes < type(uint16).max) {
            unchecked {
                lk.strikes++;
            }
        }

        // Take the daily slot now (audit 2026-09 M-1): placement only reserved
        // it. Deliberately NOT a revert at the limit: the customer's money has
        // already left their bank, and refusing the claim would strand it. The
        // limit is enforced at placement, so it can only be exceeded by orders
        // already in flight when it was reached.
        MerchantTypes.Merchant storage m = merchants[lk.owner];
        _releasePending(lk.owner, orderPlacementDay[orderId]);
        orderPlacementDay[orderId] = _rollDay(m);
        m.dailyTxCount++;

        emit LinkOrderPaid(linkId, orderId);
    }

    /// @dev Shared body of both relayer forwarders: the relayer gate, the proof
    ///      that this order really came from this link, and the proxy hop that
    ///      satisfies the Diamond's `order.user` check.
    function _relayForward(bytes32 linkId, uint256 orderId, bytes memory data) internal {
        if (msg.sender != trustedRelayer) revert OnlyTrustedRelayer();
        if (linkId == bytes32(0) || orderToLink[orderId] != linkId) revert LinkNotFound();
        _viaProxy(links[linkId].owner, data);
    }

    /// @dev Calls the Diamond as `merchant`'s proxy — the `order.user` of every
    ///      link order of theirs, and the only caller the Diamond accepts for it.
    function _viaProxy(address merchant, bytes memory data) internal {
        LinkDisputeLib.callDiamond(proxyAddress(merchant), diamond, address(usdc), data);
    }

    /// @notice Cancel a link order, on the absent merchant's behalf.
    /// @dev Same `order.user` gate as `paidBuyOrder`, so the customer's own
    ///      "cancel" needs the same proxy route. No `whenNotPaused`: letting a
    ///      customer abandon a stuck order must keep working while paused.
    ///
    ///      This is the entrypoint that made the callback guard have to be
    ///      separate from the entrypoint guard: cancelling calls the Diamond,
    ///      which calls straight back into `onOrderCancel`. On one shared flag
    ///      that callback reverts on a lock its own caller holds — and the
    ///      Diamond swallows callback failures, so the merchant's daily slot and
    ///      the link's use vanish with no revert to notice. See
    ///      `nonReentrantCallback`.
    /// @dev Gated on `linkOrdersEnabled` — the opposite way round from
    ///      `relayerMarkPaid`. Cancelling destroys an in-flight order, so it is
    ///      the direction a compromised relayer key would abuse: with the kill
    ///      switch closed it could otherwise still cancel every link order in
    ///      flight. Abandoned orders expire on the Diamond's own TTL regardless,
    ///      so making the switch cover this costs a little latency and closes
    ///      the one lever built for exactly that incident.
    function relayerCancelOrder(bytes32 linkId, uint256 orderId) external nonReentrant {
        if (!linkOrdersEnabled) revert LinkOrdersDisabled();
        _relayForward(linkId, orderId, abi.encodeCall(IOrderFlow.cancelOrder, (orderId)));
        emit LinkOrderCancelled(linkId, orderId);
    }

    /// @notice Raise, or appeal, the Diamond's dispute on a link order — the one
    ///         dispute entry point, for both the customer and the merchant.
    ///         (p2p.me's dispute ladder: circle -> country admin -> operations;
    ///         an appeal moves a raised dispute up one tier.)
    /// @param linkId The order's link — read only when the Router calls.
    /// @param redactTransId Raise only: the last 4 digits of the customer's
    ///        bank transfer. Ignored for an appeal.
    /// @param appeal False to raise the dispute, true to appeal it.
    /// @dev One function, not three, to keep the integrator under EIP-170.
    ///
    ///      WHO
    ///        - The Router (`trustedRelayer`) acts for `linkId`'s owner, after
    ///          checking the order's own customer signed it (LinkRouter.dispute
    ///          / LinkRouter.appeal).
    ///        - Any other caller acts as ITSELF, through its own proxy, so
    ///          `linkId` is ignored and another merchant's order reverts on the
    ///          Diamond. A frozen merchant cannot.
    ///      The Diamond accepts both calls only from `order.user`, which for a
    ///      link order is the merchant's proxy: this is the one route to it.
    ///
    ///      Not `_relayForward`: a dispute is for a CANCELLED order, and
    ///      `orderToLink` is gone by then if the order was never marked paid or its
    ///      claim was released. The Router's own record matches order and link
    ///      instead, and the Diamond refuses any proxy but the order's own.
    ///
    ///      A merchant RAISE only from MERCHANT_DISPUTE_DELAY after placement:
    ///      the Diamond takes one dispute per order, and the customer — who can
    ///      file from 15 min — must not lose theirs to a merchant filing first
    ///      with other digits (review #118, finding 2). No delay on an appeal:
    ///      it does not use up the order's one dispute.
    ///
    ///      Like mark-paid, neither paused nor kill-switch gated: it protects a
    ///      customer who paid. Link orders only (withdrawals refused). The Diamond
    ///      enforces the rest (cancelled after being marked paid, 15 min to 24 h
    ///      after placement; an appeal only while one is due, never past tier 3).
    ///      No event of its own: the Diamond records and emits it, and the Router
    ///      emits `OrderDisputed` / `OrderAppealed`.
    function linkDispute(
        bytes32 linkId,
        uint256 orderId,
        uint256 redactTransId,
        bool appeal
    ) external nonReentrant {
        address merchant = msg.sender;
        if (merchant == trustedRelayer) {
            merchant = links[linkId].owner;
            if (merchant == address(0)) revert LinkNotFound();
        } else {
            if (merchants[merchant].isFrozen) revert MerchantIsFrozen();
            if (
                !appeal &&
                block.timestamp < _diamondOrder(orderId).placedTimestamp + MERCHANT_DISPUTE_DELAY
            ) revert DisputeTooEarly();
        }
        // Link orders only (review #118, finding 1). A fiat withdrawal (SELL) is also
        // owned by the merchant's proxy, so the Diamond would accept a dispute on it.
        // If p2p.me gives a payout back, FINANCE collects it with adminForceSettle
        // (_openWithdrawal). Withdrawal records are never deleted.
        if (withdrawals[orderId].merchant != address(0)) revert NotALinkOrder();
        _viaProxy(
            merchant,
            appeal
                ? abi.encodeCall(IOrderFlow.appealDispute, (orderId))
                : abi.encodeCall(IOrderFlow.raiseDispute, (orderId, redactTransId))
        );
    }

    /// @notice Give back the link use a paid-then-cancelled order still holds,
    ///         once that order can no longer be disputed: it is CANCELLED, p2p.me's
    ///         dispute window has passed, and no dispute is open on it.
    /// @dev Permissionless: it frees only what the rules already say is free. A
    ///      won dispute never reaches here — it completes the order, and
    ///      onOrderComplete clears the binding with the use still counted.
    ///      The relayer's housekeeping calls it once a judged order stays
    ///      cancelled, finalizing a lost dispute on the Diamond first (a USER
    ///      ruling keeps the dispute RAISED until finalized).
    ///
    ///      KNOWN EDGE (review #118, round 2): p2p.me's admin can reopen a
    ///      cancelled order with no time limit. A reopen AFTER this release
    ///      completes the order with the binding already gone, so the merchant
    ///      is credited but the link reads one use fewer and keeps the strike:
    ///      a single-use link could take one more payment. It needs a manual
    ///      admin action past p2p.me's window; support then revokes the link and
    ///      the merchant makes a new one. Likewise a dispute nobody ever
    ///      settles keeps holding the use; the merchant can revoke the link.
    function releaseLinkClaim(uint256 orderId) external {
        bytes32 linkId = orderToLink[orderId];
        if (linkId == bytes32(0)) revert LinkNotFound();
        SettlementLib.OrderFacts memory o = _diamondOrder(orderId);
        if (
            o.status != STATUS_CANCELLED ||
            block.timestamp <= o.placedTimestamp + DISPUTE_WINDOW ||
            o.disputeStatus == DISPUTE_OPEN
        ) revert ClaimStillDisputable();
        PaymentLinksLib.PaymentLink storage cl = links[linkId];
        if (cl.uses != 0) cl.uses--;
        delete orderToLink[orderId];
    }

    /// @dev The Diamond's record of `orderId`, reduced to the six values used here.
    ///      One call site for every read of it, and the large record is decoded in
    ///      SettlementLib: both for size.
    function _diamondOrder(uint256 orderId) private view returns (SettlementLib.OrderFacts memory) {
        return SettlementLib.orderFacts(diamond, orderId);
    }

    /// @notice Whether a link can be paid right now — the pay page's precheck.
    ///         Also right for a link of the previous integrator that has not been
    ///         paid here yet, and for a merchant who has not moved yet.
    function isLinkActive(bytes32 linkId) external view returns (bool) {
        return
            linkOrdersEnabled &&
            !paused() &&
            PaymentLinksLib.isActive(
                links,
                previousIntegrators,
                merchants,
                registered,
                perTxCapOverride,
                limitBounds,
                linkId
            );
    }

    /// @notice Full link record for the pay page and the merchant's list. A link of
    ///         the previous integrator is read live from there until it is copied
    ///         here; its strikes start again at 0.
    function getLink(
        bytes32 linkId
    )
        external
        view
        returns (
            address owner,
            uint96 amount,
            bytes32 currency,
            uint64 expiresAt,
            uint32 maxUses,
            PaymentLinksLib.LinkStatus status,
            uint32 uses,
            uint16 strikes
        )
    {
        PaymentLinksLib.PaymentLink memory rec = PaymentLinksLib.read(
            links,
            previousIntegrators,
            linkId
        );
        return (
            rec.owner,
            rec.amount,
            rec.currency,
            rec.expiresAt,
            rec.maxUses,
            rec.status,
            rec.uses,
            rec.strikes
        );
    }

    /// @notice Safe only: stop or resume link orders. Counter sales and withdrawals
    ///         keep working while link orders are halted, and customers can still
    ///         mark an order in flight as paid (but not cancel it).
    function setLinkOrdersEnabled(bool enabled) external onlySuperAdmin {
        linkOrdersEnabled = enabled;
        emit LinkOrdersEnabledSet(enabled);
    }

    // ─── Withdrawals ──────────────────────────────────────────────────

    /// @notice Withdraw unlocked USDC as local fiat in the merchant's REGISTERED
    ///         currency. Places a SELL order through the merchant's own proxy,
    ///         funded at placement. The payout handle (UPI/PIX) is delivered
    ///         LATER, encrypted, via `deliverFiatPayout` — so this call carries
    ///         the relay `pubKey` (secp256k1), NOT the payout string. The last
    ///         arg is retained for source/ABI compatibility but is unused on-chain.
    /// @param circleId The offramp circle on the Diamond for this currency,
    ///        resolved off-chain via the subgraph.
    /// @param pubKey Relay public key (the same identity used for BUY orders).
    function withdrawFiat(
        uint256 amount,
        uint256 circleId,
        string calldata pubKey,
        string calldata /* payoutOverride */
    ) external nonReentrant returns (uint256 orderId) {
        MerchantTypes.Merchant storage m = _checkWithdraw(amount);
        return _withdrawFiat(m, amount, circleId, m.currency, pubKey);
    }

    /// @notice Withdraw unlocked USDC as local fiat in ANY currency the protocol
    ///         supports — not just the merchant's registered one. This lets a
    ///         merchant cash out funds they ACCEPTED in another currency (e.g. a
    ///         BRL payment) as that currency. Generic: the currency + payout are
    ///         caller-supplied; the contract enforces only that funds are the
    ///         merchant's own (per-merchant escrow + balance cap) and that the
    ///         Diamond accepts the currency/circle pair (else the whole call reverts
    ///         and no USDC has moved).
    /// @param currency The offramp currency (bytes32, e.g. "INR"|"BRL"). Non-zero.
    /// @param pubKey   Relay public key (secp256k1), which the Diamond stores on the
    ///        SELL order. The actual payout handle is delivered later, encrypted for
    ///        the LP, via `deliverFiatPayout`, NOT here.
    function withdrawFiatIn(
        uint256 amount,
        uint256 circleId,
        bytes32 currency,
        string calldata pubKey
    ) external nonReentrant returns (uint256 orderId) {
        if (currency == bytes32(0)) revert InvalidCurrency();
        if (bytes(pubKey).length == 0) revert InvalidAddress();
        MerchantTypes.Merchant storage m = _checkWithdraw(amount);
        return _withdrawFiat(m, amount, circleId, currency, pubKey);
    }

    /// @dev Shared core for both fiat-withdrawal entry points. Currency + the
    ///      relay pubKey are passed in; everything else — per-merchant proxy
    ///      isolation, balance debit, serialization, escrow tracking — is
    ///      identical and currency-independent.
    /// @param pubKey The merchant's relay public key (secp256k1, the same
    ///        identity used for BUY). The Diamond stores this on the SELL order.
    ///        The actual payout handle is delivered later, encrypted to the LP's
    ///        key and not to this one, via `deliverFiatPayout`. This field is
    ///        NOT the payout id — passing a plain UPI/PIX string here makes the
    ///        LP reject the order ("invalid user pubkey").
    function _withdrawFiat(
        MerchantTypes.Merchant storage m,
        uint256 amount,
        uint256 circleId,
        bytes32 currency,
        string memory pubKey
    ) internal returns (uint256 orderId) {
        // The payout handle is OPTIONAL at registration and required HERE — the
        // one place an empty one means something. A SELL placed without it
        // produces fiat with nowhere to land: the order reaches the circle, the
        // LP has no handle to pay, and the merchant's funds sit locked in an
        // in-flight withdrawal until someone reconciles by hand.
        //
        // In the shared fiat internal, NOT in _checkWithdraw, because
        // withdrawUSDC shares that helper and sends USDC to the merchant's OWN
        // wallet — it has nothing to do with a fiat rail. Checking there locked
        // merchants out of their own crypto until they set a payout handle they
        // may never want, and since registration now starts empty that was every
        // new merchant. Here it covers withdrawFiat and withdrawFiatIn, which
        // both funnel through this function, and nothing else.
        if (m.encPayoutId.length == 0) revert PayoutHandleNotSet();
        if (circleId == 0) revert InvalidCircle(); // friendly local guard
        if (bytes(pubKey).length == 0) revert InvalidAddress(); // need a real relay key
        if (bytes(pubKey).length > MAX_PUBKEY) revert FieldTooLong();
        // MED-1: serialize a merchant's fiat withdrawals. The merchant has ONE
        // proxy, so two concurrent SELLs would commingle principals on it and the
        // recovery of one (which takes up to its own cap from whatever the proxy
        // holds) could take the other's escrow.
        if (m.inFlightWithdrawals != 0) revert WithdrawalInFlight();
        _deductUnlocked(m, amount);

        // Per-merchant proxy: funds for THIS merchant's SELL sit only on the
        // merchant's own proxy, never commingled with other merchants'. The
        // principal leaves this contract for the proxy at the SELL placement.
        address merchantProxy = _ensureProxy(m.merchantAddr);
        _vaultPull(merchantProxy, amount);
        // userPubKey = the relay pubkey (NOT the payout). The payout/UPI is set
        // later, encrypted, via deliverFiatPayout -> setSellOrderUpi.
        bytes memory data = abi.encodeCall(
            IB2BGateway.placeB2BSellOrder,
            (merchantProxy, amount, currency, pubKey, circleId, 0, 0)
        );
        _sellPlacement = true;
        bytes memory result = UserProxy(merchantProxy).execute(diamond, data, address(usdc), 0);
        _sellPlacement = false;
        orderId = abi.decode(result, (uint256));

        // The rest of the record starts at zero: the Diamond gives every order a new id.
        PendingWithdrawal storage w = withdrawals[orderId];
        w.merchant = m.merchantAddr;
        w.amount = amount;
        m.inFlightWithdrawals++;

        emit WithdrawalFiat(m.merchantAddr, orderId, currency, amount);
    }

    /// @notice Second step of a fiat withdrawal: after the LP accepts the SELL
    ///         order, the Diamond pulls `actualUsdtAmount` (= principal + fee)
    ///         from the merchant proxy via transferFrom during setSellOrderUpi.
    ///         The proxy was funded with principal-only at withdrawFiat, so this
    ///         tops it up by the FEE from the merchant's free balance, grants the
    ///         allowance, and calls setSellOrderUpi so the Diamond can pull and
    ///         settle. Without this the Diamond auto-cancels the SELL (the
    ///         "fee bug"). Currency-agnostic — works for any offramp.
    ///
    ///         AUDIT-MED (griefing fix): this step is AUTHORIZED, not permissionless.
    ///         `encPayout` is the payout payload the LP decrypts — if any caller
    ///         could supply it, an attacker could front-run the real merchant,
    ///         mark upiDelivered with a bogus/attacker payload, brick the fiat
    ///         channel (FINANCE-only recovery), and burn the merchant's fee. Only
    ///         the recorded merchant may deliver — not the relayer (removed in audit
    ///         2026-09 H-1), and since V4 nobody else at all, the Safe included.
    /// @param encPayout The payout payload for this order, encrypted for the LP
    ///        (built off-chain from the order's pubkey + the merchant's saved
    ///        payout id), same as the BUY flow supplies a pubkey.
    function deliverFiatPayout(uint256 orderId, string calldata encPayout) external nonReentrant {
        PendingWithdrawal storage w = withdrawals[orderId];
        if (w.merchant == address(0)) revert WithdrawalNotFound();
        // The merchant only. The caller supplies `encPayout`, which is what the LP
        // decrypts to learn where the fiat goes, so nobody else may ever supply it.
        if (msg.sender != w.merchant) revert OnlyMerchant();
        if (w.settled) revert WithdrawalAlreadySettled();
        if (w.upiDelivered) revert WithdrawalAlreadySettled();

        // HIGH-2: a frozen merchant's in-flight withdrawal must not settle.
        // Freeze is the fraud kill-switch, so this step has to honour it just
        // like the withdraw entry point does.
        MerchantTypes.Merchant storage m = merchants[w.merchant];
        if (m.isFrozen) revert MerchantIsFrozen();

        // The Diamond pulls actualUsdtAmount (principal + fee) from order.user
        // (the merchant proxy) during setSellOrderUpi. Read it; refuse to run
        // until the Diamond has computed it (0 = not ready) rather than fall
        // back to principal-only, which re-introduces the fee bug.
        IOrderFlow.AdditionalOrderDetailsView memory aod = IOrderFlow(diamond)
            .getAdditionalOrderDetails(orderId);
        uint256 needed = aod.actualUsdtAmount;
        if (needed == 0) revert OfframpFeeNotReady();
        // AUDIT FIX #1 (trust-boundary guard): the Diamond documents
        // actualUsdtAmount as principal + fee, so it must be >= the principal we
        // escrowed (`w.amount`). If it ever reports LESS (a re-price / partial
        // fill / fee-model change), do NOT proceed: the merchant would be paid for
        // less than they asked, and the Diamond would be breaking its own documented
        // rule. finalizeWithdrawal would give the unused rest back, but a payout
        // that is not what was ordered must not go out at all. Revert instead so the
        // mismatch surfaces loudly. The principal stays on the proxy, recoverable
        // afterwards via the CANCELLED paths.
        if (needed < w.amount) revert OfframpFeeNotReady();

        // AUDIT (retry double-debit guard): only an ACCEPTED SELL is deliverable.
        // After a Diamond auto-cancel we roll back `upiDelivered` (below), because
        // nothing was delivered. That also re-opens this function for the same
        // orderId. Without this check a redundant retry against the now-CANCELLED
        // order would debit the merchant's fee a SECOND time (and overwrite
        // `feeAdvanced`, so reconcile could only ever re-credit one of them),
        // relying solely on the Diamond to reject the stale setSellOrderUpi.
        // Enforce it here instead of trusting the facet's internal state checks.
        uint8 preStatus = _diamondOrder(orderId).status;
        if (preStatus != STATUS_ACCEPTED) revert WithdrawalNotDeliverable();

        // CEI: set the replay flag before the external call; a revert rolls it
        // back so a legitimate retry still works.
        w.upiDelivered = true;

        address merchantProxy = _ensureProxy(w.merchant);
        // The proxy was funded with exactly this order's principal (`w.amount`) at
        // withdrawFiat. The Diamond needs `needed` = principal + fee, so we top up
        // the fee delta — but HIGH-1: that fee is CHARGED TO THE WITHDRAWING
        // MERCHANT (debited from their own unlocked buckets), never sourced from
        // the commingled pool. The contract only physically forwards it; `totalOwed`
        // drops by the fee, so `usdc.balanceOf(this) >= totalOwed` is preserved.
        //
        // AUDIT FIX C: size the top-up from the RECORDED escrow (`w.amount`), NOT
        // the live `balanceOf(proxy)`. Keying off the live balance let a stray /
        // self-seeded USDC balance on the deterministic proxy silently cover the
        // fee — so the fee wasn't debited from the merchant's buckets, feeAdvanced
        // stayed 0, and on a later cancel the merchant's surplus was swept back to
        // custody without a matching re-credit (a self-inflicted loss). Charging
        // `needed - w.amount` makes fee sourcing independent of any stray balance:
        // the merchant always pays their own fee from their buckets, and the proxy
        // still ends up holding at least `needed` for the Diamond to pull.
        if (needed > w.amount) {
            uint256 topUp = needed - w.amount; // = the offramp fee for this order
            // Debit the fee from the merchant's own unlocked balance. Reverts
            // InsufficientAvailableBalance if they can't cover it — the merchant
            // pays their own offramp fee, exactly like any real withdrawal.
            _deductUnlocked(m, topUp);
            if (_pool() < topUp) revert OfframpInsufficientPool();
            w.feeAdvanced = topUp; // recorded so reconcile attributes it exactly
            _vaultPull(merchantProxy, topUp); // fee comes out of custody
        }

        // Grant the Diamond an allowance of exactly `needed` and call
        // setSellOrderUpi. UserProxy.execute does NOT auto-sweep the USDC
        // remainder; what this order leaves on the proxy comes back when it is
        // closed (finalizeWithdrawal, or reconcileWithdrawal after a cancel).
        bytes memory data = abi.encodeCall(IOrderFlow.setSellOrderUpi, (orderId, encPayout, 0));
        uint256 held = usdc.balanceOf(merchantProxy);
        UserProxy(merchantProxy).execute(diamond, data, address(usdc), needed);

        // #2 (event integrity vs the real Diamond): the live OrderFlowFacet wraps
        // its USDC pull in try/catch and, on failure (or a re-price/liquidity
        // branch), AUTO-CANCELS the order and returns success — it does NOT revert.
        // So a returned `execute` is not proof of delivery. Read the order status
        // back: only latch upiDelivered / emit WithdrawalUpiDelivered when the
        // Diamond actually moved the order to PAID. If it auto-cancelled, roll the
        // latch back so reconcileWithdrawal treats it as never delivered, and the
        // event stream never reports a delivery that didn't happen.
        uint8 postStatus = _diamondOrder(orderId).status;
        // COMPLETED counts as delivered too: a Diamond that settles in the same
        // call has certainly delivered, and treating it as "moved nothing"
        // (the M-2 revert below) would make the withdrawal undeliverable
        // forever. finalizeWithdrawal then closes it out as usual.
        if (postStatus == STATUS_PAID || postStatus == STATUS_COMPLETED) {
            w.taken = held - usdc.balanceOf(merchantProxy);
            emit WithdrawalUpiDelivered(orderId, needed);
        } else if (postStatus == STATUS_CANCELLED) {
            // Not delivered: undo the optimistic replay latch. The order is now
            // (auto-)cancelled; its USDC is on the proxy and is recovered by
            // reconcileWithdrawal, which re-credits the merchant.
            w.upiDelivered = false;
        } else {
            // Audit 2026-09 M-2: neither PAID nor CANCELLED (the Diamond returned
            // success but moved nothing). Keeping the state would leave the fee
            // debited and the order still ACCEPTED, so a retry charged the fee a
            // SECOND time and overwrote feeAdvanced. Revert the whole call
            // instead: nothing is debited, and a retry starts clean.
            revert WithdrawalNotDeliverable();
        }
    }

    /// @notice Withdraw unlocked USDC straight to the merchant's wallet.
    ///         Funds are custodied in this contract and transferred to the merchant.
    function withdrawUSDC(uint256 amount) external nonReentrant {
        MerchantTypes.Merchant storage m = _checkWithdraw(amount);
        _deductUnlocked(m, amount);

        _vaultPull(msg.sender, amount);

        emit WithdrawalUSDC(msg.sender, amount);
    }

    /// @notice Recover a fiat withdrawal whose SELL order the Diamond
    ///         cancelled WITHOUT the merchant receiving fiat. Reads the
    ///         authoritative order from the Diamond (not a caller argument),
    ///         sweeps the refunded USDC off the MERCHANT'S OWN proxy, and
    ///         re-credits that merchant. Permissionless on purpose — anyone
    ///         can trigger recovery; the merchant is the only beneficiary.
    ///
    ///         Two safety properties vs. a naive "status == CANCELLED" check:
    ///         (1) funds are read from the merchant's own proxy, so attribution
    ///         is exact — no other merchant's parked funds can be swept; and
    ///         (2) we refuse to re-credit an order that shows evidence of fiat
    ///         delivery (an open/closed dispute), which would otherwise let a
    ///         merchant keep the fiat AND reclaim USDC.
    /// @notice Recover a fiat withdrawal whose SELL the Diamond CANCELLED. This
    ///         covers BOTH the never-accepted (PLACED→CANCELLED) case AND the
    ///         accepted-then-clawed-back (PAID→CANCELLED) case — in the latter
    ///         the Diamond refunds principal+fee to the merchant's proxy, so the
    ///         merchant did NOT keep fiat and must be made whole (NEW-1 fix: the
    ///         old `upiDelivered` hard-block left PAID→CANCELLED unrecoverable
    ///         and permanently stuck the in-flight slot).
    ///
    ///         Double-spend safety (the MED-2 concern) is enforced STRUCTURALLY,
    ///         not by trusting a flag: we re-credit ONLY what is physically on
    ///         the proxy. If fiat was truly delivered to the merchant, the Diamond
    ///         did not refund the proxy, so proxyBal ≈ 0 and the re-credit is 0 —
    ///         the merchant cannot reclaim USDC they already converted to fiat.
    function reconcileWithdrawal(uint256 orderId) external nonReentrant {
        (PendingWithdrawal storage w, MerchantTypes.Merchant storage m) = _openWithdrawal(orderId);

        SettlementLib.OrderFacts memory order = _diamondOrder(orderId);
        if (order.status != STATUS_CANCELLED) revert WithdrawalNotCancellable();
        // Refuse on any recorded dispute — a disputed order may have had fiat
        // delivered; leave those to off-chain/admin resolution.
        if (order.disputeStatus != 0 || order.disputeRaisedBy != 0)
            revert WithdrawalNotCancellable();

        w.settled = true;
        _releaseSlot(w, m); // idempotent: it can have been closed before

        // Sweep only THIS order's own capped amount (M-1) — see _recoverWithdrawal.
        //
        // AUDIT NOTE (informational): if the Diamond keeps the offramp fee on a
        // clawback (refunds principal only, not principal+fee), the proxy holds less
        // than was put in and the merchant is not re-credited that fee: the CORRECT
        // outcome, the fee was genuinely spent on the offramp attempt. If instead
        // the Diamond refunds principal+fee, the proxy covers all of it and the full
        // amount is re-credited. The cap self-adjusts to whatever the Diamond did.
        //
        // Re-lock under a fresh settlement window when the SELL had reached PAID
        // (fiat attempted) OR the merchant is FROZEN — a frozen account must not
        // get instantly-spendable funds back (mirrors adminAbortWithdrawal's
        // intent), otherwise this permissionless path would undermine the freeze.
        // Only the never-delivered, not-frozen case unlocks immediately.
        uint256 recredit = _recoverWithdrawal(
            w,
            m,
            (w.upiDelivered || m.isFrozen) ? _unlockAt(m.currency) : block.timestamp - 1,
            false
        );

        emit WithdrawalReconciled(w.merchant, orderId, recredit);
    }

    /// @notice Mark a fiat withdrawal as successfully completed (frees the
    ///         tracking slot). Permissionless; only flips a withdrawal whose
    ///         Diamond status is COMPLETED, so it cannot be abused to block
    ///         a legitimate reconciliation.
    ///
    ///         AUDIT LOW (stranded proxy leftover): a COMPLETED SELL normally
    ///         leaves nothing of its own on the proxy (the Diamond pulled the full
    ///         principal+fee allowance). If the Diamond pulled LESS than granted,
    ///         finalize gives the rest back: exactly what was put in minus what the
    ///         Diamond took (`taken`) and what came back before, so the whole
    ///         principal if the Diamond completed the order without ever taking
    ///         it. Anything else on the proxy is not this payout's: a stranded sale
    ///         stays there for sweepStrandedBuy. Re-locked under a fresh settlement
    ///         window (fiat was delivered — mirror the reconcile rule).
    ///
    ///         This is not always the end: p2p.me can still reverse a COMPLETED payout,
    ///         or its insurance can pay for it (_openWithdrawal).
    function finalizeWithdrawal(uint256 orderId) external nonReentrant {
        (PendingWithdrawal storage w, MerchantTypes.Merchant storage m) = _openWithdrawal(orderId);
        if (w.settled) revert WithdrawalAlreadySettled(); // it completes once
        uint8 status = _diamondOrder(orderId).status;
        if (status != STATUS_COMPLETED) revert WithdrawalNotCancellable();
        w.settled = true;
        _releaseSlot(w, m);

        // A zero recredit credits nothing (SettlementLib.creditBucket no-ops on 0).
        uint256 recredit = _recoverWithdrawal(w, m, _unlockAt(m.currency), true);
        // #4: emit unconditionally — the clean (proxy-empty) COMPLETED case still
        // flips w.settled and frees the in-flight slot, a state change the backend
        // must be able to observe. recredit is 0 on the clean path.
        emit WithdrawalFinalized(w.merchant, orderId, recredit);
    }

    /// @notice RECOVER a COMPLETED BUY whose onOrderComplete callback reverted,
    ///         leaving the customer's USDC stranded on the merchant's proxy and the
    ///         merchant uncredited (audit Finding 1). The Diamond finalises a BUY
    ///         protocol-side even if the integrator callback reverts (its callback
    ///         is wrapped in try/catch), and no other path credits a sale late. So
    ///         without this those funds would sit unrecoverable (UserProxy.sweepERC20
    ///         blocks USDC, so the merchant can't self-rescue). This sweeps the
    ///         stranded USDC into custody and credits the merchant, so the money the
    ///         customer paid always reaches the merchant even if the callback failed.
    ///
    ///         SAFETY:
    ///           • Only for an order the Diamond reports COMPLETED (real settlement),
    ///             and only if `orderCompleted[orderId]` is still false — i.e. the
    ///             normal credit genuinely never happened. A successful completion
    ///             set the flag, so this refuses (no double-credit).
    ///           • The credit is capped by BOTH the order's own `amount` and what is
    ///             PHYSICALLY on the proxy (`min`), the same structural guard every
    ///             recovery path uses — a merchant pre-seeding their proxy with stray
    ///             USDC cannot inflate the credit beyond the order's real value, and
    ///             nothing is credited that wasn't swept in.
    ///           • `recipientAddr` must be this merchant's proxy, tying the swept
    ///             funds to exactly this order. Credited like a normal deposit: the
    ///             order's own fee, a fresh settlement lock. Idempotent: it sets
    ///             orderCompleted so a second call reverts.
    ///         Callable by ANYONE while the whole sale is on the proxy: the merchant is
    ///         the sole beneficiary, and a failed callback should not have to wait for
    ///         them. If less is there, only the merchant or the Safe can close the order
    ///         with what is left. Works for an order that was cancelled first and
    ///         completed later, too (see onOrderCancel).
    /// @param orderId The COMPLETED BUY order whose funds are stranded on the proxy.
    function sweepStrandedBuy(uint256 orderId) external nonReentrant {
        address merchant = orderToMerchant[orderId];
        // orderToMerchant is set for BUYs at placement and DELETED on a successful
        // completion; a cancel or a reverted completion leaves it set. Zero ⇒ not a
        // recoverable stranded BUY (never placed here, or already cleanly completed).
        if (merchant == address(0)) revert UnknownWithdrawal();
        if (orderCompleted[orderId]) revert WithdrawalAlreadySettled();

        // The Diamond must report this BUY COMPLETED — proof it really sent the
        // funds and finalised. Anything else is not a stranded-completion case.
        SettlementLib.OrderFacts memory order = _diamondOrder(orderId);
        if (order.status != STATUS_COMPLETED) revert WithdrawalNotCancellable();

        MerchantTypes.Merchant storage m = merchants[merchant];
        // M-1 (serialization): refuse while a SELL withdrawal is in flight. An
        // in-flight withdrawal parks its principal on this same shared proxy. The
        // capped sweep below protects it only while the whole sale is there: if less
        // is left of the sale, it would take the missing part from that principal.
        // This gate keeps an in-flight payout's principal out of a sale's recovery.
        if (m.inFlightWithdrawals != 0) revert WithdrawalInFlight();

        address merchantProxy = _ensureProxy(merchant);
        // The completion must have paid THIS merchant's proxy — ties the swept
        // balance to this order and blocks recovering against any other proxy.
        if (order.recipientAddr != merchantProxy) revert InvalidAddress();

        // Mark processed BEFORE the external sweep (CEI) — a revert rolls it back so
        // a legitimate retry still works; after success a second call reverts.
        orderCompleted[orderId] = true;
        _releasePending(merchant, orderPlacementDay[orderId]);
        delete orderToMerchant[orderId];
        delete orderPlacementDay[orderId];
        // The order completed, so a link order's mark-paid claim was TRUE: clear
        // its strike exactly as onOrderComplete would have (audit 2026-09 I-3).
        _clearPaidLinkClaim(orderId);

        uint256 proxyBal = usdc.balanceOf(merchantProxy);
        if (proxyBal == 0) revert NothingToWithdraw(); // nothing stranded to recover
        if (proxyBal < order.amount && msg.sender != merchant) _onlySuperAdmin();

        // M-1: sweep only this order's own capped amount, never the whole proxy.
        // Structural cap: credit at most the order's real amount, and never more
        // than what was physically on the proxy. Sweeping exactly what is recorded
        // leaves any co-resident funds on the proxy for their own path, so one
        // order's recovery can never absorb another's into surplus.
        uint256 swept = _sweepCapped(merchantProxy, order.amount, proxyBal);

        // Fee and lock exactly as a normal on-time completion would have had.
        emit StrandedBuyRecovered(orderId, merchant, _creditSale(orderId, merchant, swept));
    }

    function _checkWithdraw(
        uint256 amount
    ) internal view returns (MerchantTypes.Merchant storage m) {
        // The Safe's withdrawal stop. The one check all three withdraw functions
        // share; a pause of new payments never reaches here.
        if (block.timestamp < withdrawalsStoppedUntil) revert WithdrawalsStopped();
        // No import here: a merchant never imported has no balance on this
        // contract, so there is nothing a withdrawal could take.
        m = _activeMerchant(msg.sender);
        if (amount == 0) revert NothingToWithdraw();
    }

    /// @dev Adds `amount` to the merchant's balance, free after `unlockTimestamp`.
    ///      A credit never fails, however full the merchant's list is (SettlementLib,
    ///      "THE LIST OF BUCKETS").
    function _creditBucket(
        MerchantTypes.Merchant storage m,
        uint256 amount,
        uint256 unlockTimestamp
    ) internal {
        // Bucket mechanics live in SettlementLib (delegatecall) — the integrator
        // was at the EIP-170 ceiling. The library returns what it credited and
        // the global owed total is updated HERE, because `totalOwed` is the
        // number the solvency invariant (balanceOf(this) >= totalOwed) is written
        // against and it stays in the contract that owns it.
        totalOwed += SettlementLib.creditBucket(m, amount, unlockTimestamp);
    }

    /// @dev Takes `amount` out of the merchant's free money, or reverts if it is short.
    function _deductUnlocked(MerchantTypes.Merchant storage m, uint256 amount) internal {
        // Bucket mechanics in SettlementLib; the global owed total is decremented
        // HERE, for the same reason creditBucket adds it here — `totalOwed` is
        // what the solvency invariant is written against and stays in the
        // contract that owns it. The library reverts if the merchant is short,
        // so totalOwed is only touched once the deduction is known to succeed.
        SettlementLib.deductUnlocked(m, amount);
        totalOwed -= amount;
    }

    /// @dev The withdrawal `orderId`, if money can still come back for it, and its merchant.
    ///
    ///      That can be after it was closed. p2p.me can cancel a payout it had COMPLETED:
    ///      the refund, principal and fee, comes with the ruling on a dispute
    ///      (adminForceSettle). Or its insurance pays for one that stays COMPLETED
    ///      (adminForceUnwedge). Both send it to `order.user`, the merchant's proxy.
    ///
    ///      So a closed one opens again until everything that was put in is back. Not while
    ///      another payout is in flight, though: its USDC lies on the same proxy.
    function _openWithdrawal(
        uint256 orderId
    ) private view returns (PendingWithdrawal storage w, MerchantTypes.Merchant storage m) {
        w = withdrawals[orderId];
        if (w.merchant == address(0)) revert UnknownWithdrawal();
        m = merchants[w.merchant];
        if (w.settled) {
            if (w.returned >= w.amount + w.feeAdvanced) revert WithdrawalAlreadySettled();
            if (m.inFlightWithdrawals != 0) revert WithdrawalInFlight();
        }
    }

    /// @dev AUDIT FIX #10: release a withdrawal's in-flight slot exactly once.
    ///      Idempotent via `w.slotFreed`: a withdrawal that is closed again after it
    ///      took in late money (_openWithdrawal) decrements inFlightWithdrawals only
    ///      the first time.
    function _releaseSlot(PendingWithdrawal storage w, MerchantTypes.Merchant storage m) internal {
        if (w.slotFreed) return;
        w.slotFreed = true;
        if (m.inFlightWithdrawals > 0) m.inFlightWithdrawals--;
    }

    // ─── Admin ────────────────────────────────────────────────────────

    /// @notice SAFE ONLY: set the jobs of `who`. The single entry point for access.
    /// @dev REPLACES everything `who` held: to add one job, read rolesOf first and
    ///      send the full new set. 0 takes every job away. The Safe itself needs no
    ///      job. See the list at `PAUSER`.
    /// @param roles Sum of the job bits (1 PAUSER, 2 SUPPORT, 4 MANAGER, 8 FINANCE,
    ///        16 FACE_CHECK).
    function setRoles(address who, uint8 roles) external onlySuperAdmin {
        if (who == address(0)) revert InvalidAddress();
        if (roles > ALL_ROLES) revert UnknownRole();
        _setRoles(who, roles);
    }

    function _setRoles(address who, uint8 roles) private {
        rolesOf[who] = roles;
        emit RolesSet(who, roles);
    }

    /// @notice SUPER-ADMIN-ONLY: BEGIN a super-admin handoff to `next`. This is the
    ///         ONLY way the super-admin ever changes — there is no removal path.
    ///
    ///         AUDIT FIX B — TWO-STEP handoff: this only PROPOSES `next`; the role
    ///         does not move until `next` itself calls `acceptSuperAdmin`. This
    ///         makes a fat-fingered / uncontrolled target non-fatal — an address
    ///         that can't call accept never becomes super-admin, so root governance
    ///         can't be permanently orphaned by a single mistyped handoff. Re-call
    ///         with a different `next` to change the pending target, or address(0)
    ///         to cancel a pending handoff. This is how the Safe moves to a new Safe;
    ///         changing its signers happens inside the Safe and needs nothing here.
    /// @param next The proposed new super-admin (address(0) cancels a pending one).
    function transferSuperAdmin(address next) external onlySuperAdmin {
        if (next == superAdmin) revert InvalidAddress(); // no-op handoff
        pendingSuperAdmin = next;
        // AUDIT LOW (stale-handoff): a proposal is only acceptable for the TTL.
        // A forgotten pending target must not be able to seize root months later
        // (its key could be compromised by then). Cancelling clears the window.
        pendingSuperAdminExpiry = next == address(0)
            ? 0
            : block.timestamp + SUPER_ADMIN_HANDOFF_TTL;
        emit SuperAdminTransferStarted(superAdmin, next);
    }

    /// @notice Called by the PENDING super-admin to complete the handoff, proving
    ///         it controls the key. Only then does root actually move. Must run
    ///         within SUPER_ADMIN_HANDOFF_TTL of the proposal — an expired proposal
    ///         reverts and must be re-issued by the current super-admin. Only a
    ///         contract can accept, so root control never lands on one person's
    ///         wallet by mistake. The previous super-admin keeps nothing, not even
    ///         the jobs it had given itself.
    function acceptSuperAdmin() external {
        if (msg.sender != pendingSuperAdmin) revert OnlySuperAdmin();
        if (block.timestamp > pendingSuperAdminExpiry) revert HandoffExpired();
        _requireContract(msg.sender);
        address prev = superAdmin;
        superAdmin = msg.sender;
        pendingSuperAdmin = address(0);
        pendingSuperAdminExpiry = 0;
        _setRoles(prev, 0);
        emit SuperAdminTransferred(prev, msg.sender);
    }

    /// @notice SAFE ONLY: set the fee `merchant` pays on orders placed FROM NOW ON.
    ///         0 for everyone until it is set. Orders that already exist keep the fee
    ///         they were placed under, and money already credited is never touched.
    /// @param bps Basis points of the sale: 100 = 1%. At most 10,000 (100%): above
    ///        that a sale could not be credited.
    function setFee(address merchant, uint256 bps) external onlySuperAdmin {
        if (bps > 10_000) revert LimitOutOfBounds();
        feeBps[merchant] = bps;
        emit FeeSet(merchant, bps);
    }

    // ─── Fund helpers (INTERNAL custody) ──────────────────────────────
    // This integrator custodies ALL merchant USDC itself — there is no separate
    // vault. USDC swept from a merchant proxy (BUY completion / SELL refund) lands
    // directly on this contract's own balance, and withdrawals pay out from that
    // same balance. `_pool()` is simply our own USDC balance. Keeping funds and
    // accounting (totalOwed, buckets) in ONE contract is deliberate: it makes the
    // solvency invariant `usdc.balanceOf(this) >= totalOwed` a local property, and
    // it makes upgrades safe — a replacement integrator is a fresh deployment; the
    // OLD one stays live holding its own funds + records so merchants drain it
    // normally (dormant leftovers are recoverable via adminEscheat). No cross-
    // contract fund migration is ever required, so funds can never be stranded by
    // a custody handoff. All money movement in the contract goes through these.

    /// @dev Historically forwarded a just-received deposit into an external vault.
    ///      With internal custody the USDC already sits on this contract, so there
    ///      is nothing to forward — this is a no-op kept so the sweep/credit call
    ///      sites read unchanged. (An explicit helper, not an inlined delete, so
    ///      the deposit path's intent — "this USDC is now custodied" — stays legible.)
    function _toVault(uint256 amount) internal pure {
        amount; // no-op: funds are already custodied on this contract
    }

    /// @dev THE single capped-sweep primitive for EVERY proxy recovery path
    ///      (M-1). A merchant has ONE shared proxy on which a second pot of funds
    ///      can legitimately sit (a stranded-BUY payout, or another order's
    ///      leftover). Sweeping the FULL proxy balance while re-crediting only the
    ///      order's own cap silently absorbs that other pot into unattributed
    ///      surplus — the exact M-1 loss. So every path must sweep EXACTLY what it
    ///      credits: `min(cap, proxyBal)`. This helper computes that amount, sweeps
    ///      only it off the proxy (leaving any remainder for its own recovery
    ///      path), and returns it for the caller to credit. Routing all seven
    ///      recovery paths through here keeps sweep == credit and stops the pattern
    ///      from drifting out of sync (which is how the admin paths first missed it).
    function _sweepCapped(
        address merchantProxy,
        uint256 cap,
        uint256 proxyBal
    ) internal returns (uint256 swept) {
        swept = cap < proxyBal ? cap : proxyBal;
        if (swept > 0) {
            UserProxy(merchantProxy).transferERC20ToIntegrator(address(usdc), swept);
            _toVault(swept); // sweep proxy → integrator (custody)
        }
    }

    /// @dev The body every withdrawal recovery path shares: sweep THIS order's
    ///      own capped refund (never more than the proxy holds) off the merchant's
    ///      proxy and re-credit exactly that, unlocking at `unlockAt`. Six paths used
    ///      to inline these lines; one copy keeps sweep == credit in every one of them
    ///      and frees the bytes the audit fixes needed under EIP-170.
    ///
    ///      The cap is what the merchant put in, `w.amount + w.feeAdvanced`, minus what
    ///      has come back before. For finalizeWithdrawal (`completed`) it is also minus
    ///      what the Diamond took. The other paths may take that in, if it came back.
    ///
    ///      Below the cap a proxy cannot tell a refund from a sale stranded there. If
    ///      a stranded sale lies next to a cancelled or stuck payout, that money may
    ///      come back here: the merchant has it either way, but with `unlockAt` instead
    ///      of the hold of the sale's currency, without its fee and without
    ///      OrderCompleted.
    function _recoverWithdrawal(
        PendingWithdrawal storage w,
        MerchantTypes.Merchant storage m,
        uint256 unlockAt,
        bool completed
    ) internal returns (uint256 recredit) {
        address merchantProxy = _ensureProxy(w.merchant);
        uint256 cap = w.amount + w.feeAdvanced;
        uint256 gone = w.returned;
        if (completed) gone += w.taken;
        recredit = _sweepCapped(
            merchantProxy,
            cap > gone ? cap - gone : 0,
            usdc.balanceOf(merchantProxy)
        );
        w.returned += recredit;
        _creditBucket(m, recredit, unlockAt);
    }

    /// @dev Move `amount` USDC out of custody to `to`, straight from this
    ///      contract's own balance. The sole outward fund primitive.
    function _vaultPull(address to, uint256 amount) internal {
        if (amount > 0) usdc.safeTransfer(to, amount);
    }

    /// @dev The pool backing merchant funds is exactly the USDC this contract
    ///      holds. The solvency invariant is `_pool() >= totalOwed` at all times.
    function _pool() internal view returns (uint256) {
        return usdc.balanceOf(address(this));
    }

    // NOTE: there is intentionally NO setVault / flushToVault / migrateState.
    // Custody lives inside this contract, so there is no external vault to point
    // at and no cross-contract fund migration primitive to get wrong. An upgrade
    // is a fresh deployment: the OLD integrator stays live holding its own USDC +
    // buckets, merchants drain it normally, and any dormant leftovers are recovered
    // via adminEscheat — so a replacement never has to (and never can) strand funds
    // by adopting someone else's custody. See docs/integrators/merchant-terminal.md.

    /// @notice Set (or clear) the per-transaction USDC cap for a currency. Lets
    ///         the team onboard a NEW country and tune its cap with one Safe
    ///         transaction: no contract change, no redeploy. Pass cap = 0 to
    ///         clear the override and fall back to the INR/default rule.
    /// @param currency The currency customers pay in (bytes32, e.g. bytes32("MXN")).
    /// @param cap      Per-tx cap in USDC 6-decimals (e.g. 75 * 1e6). 0 = clear.
    ///                 Otherwise must be within limitBounds [minCap, maxCap].
    /// @dev Safe only, like setDailyLimit: it applies to every merchant at once.
    function setPerTxCap(bytes32 currency, uint256 cap) external onlySuperAdmin {
        MerchantRegistryLib.setPerTxCap(perTxCapOverride, limitBounds, currency, cap);
    }

    /// @notice Safe only: set the live daily order limit of every merchant without a
    ///         limit of their own. Must be within limitBounds [minDaily, maxDaily]; minDaily
    ///         is at least 1, so 0 (which would block all orders) never passes.
    ///         Applies from the next order; a merchant already at/over the new
    ///         lower limit simply can't place more today.
    /// @param newLimit New max orders per merchant per UTC day.
    function setDailyLimit(uint256 newLimit) external onlySuperAdmin {
        MerchantRegistryLib.checkDailyLimit(limitBounds, newLimit);
        dailyLimit = newLimit;
        emit DailyLimitSet(newLimit);
    }

    /// @notice MANAGER: give one merchant their own daily order limit, or clear it
    ///         (limit = 0) so they follow the global `dailyLimit` again. Inside
    ///         [minDaily, merchantDailyCeiling]: a MANAGER can move it but never past
    ///         the ceiling the Safe set. Applies from the next order. Works before
    ///         the merchant has moved here, so limits can be written ahead of a
    ///         switch. The library emits `MerchantDailyLimitSet(merchant, limit)`.
    function setMerchantDailyLimit(address merchant, uint256 limit) external onlyRole(MANAGER) {
        MerchantRegistryLib.setMerchantDailyLimit(
            merchantDailyLimit,
            limitBounds,
            merchantDailyCeiling,
            merchant,
            limit
        );
    }

    /// @notice FACE_CHECK: the owner of `merchant` passed the optional face check,
    ///         so the merchant gets 30 orders a day.
    /// @dev Works ONCE per merchant. It never lowers a limit: a merchant who has 30
    ///      or more keeps it. An own limit under the start limit was put there on
    ///      purpose by a MANAGER, so the call is refused and can be made later.
    ///      The 30 stays under `merchantDailyCeiling` like every own limit. A
    ///      merchant still on a previous version moves here with it; an address that
    ///      is no merchant at all is refused, so a mistyped one never looks done.
    function confirmFace(address merchant) external onlyRole(FACE_CHECK) {
        _ensureMerchant(merchant);
        _requireRegistered(merchant);
        uint256 own = merchantDailyLimit[merchant];
        if (faceChecked[merchant] || (own != 0 && own < START_DAILY_LIMIT))
            revert LimitAlreadySet();
        faceChecked[merchant] = true;
        uint256 current = _dailyLimitOf(merchant);
        if (current < DAILY_TX_LIMIT && current <= merchantDailyCeiling) {
            merchantDailyLimit[merchant] = DAILY_TX_LIMIT;
            emit MerchantDailyLimitSet(merchant, DAILY_TX_LIMIT);
        }
    }

    /// @notice Safe only: set the ceiling for merchants' own daily limits. Lowering
    ///         it applies to every own limit at once. Never below minDaily. Emits
    ///         `MerchantDailyCeilingSet(ceiling)`.
    function setMerchantDailyCeiling(uint256 ceiling) external onlySuperAdmin {
        merchantDailyCeiling = MerchantRegistryLib.setMerchantCeiling(limitBounds, ceiling);
    }

    /// @notice Safe only: set the range the limits must stay within (review #4).
    ///         The live daily limit is pulled into the new range at once; per-tx
    ///         caps are clamped on read (see perTxCap), so narrowing the range
    ///         takes effect immediately. A merchant's OWN daily limit follows only
    ///         minDaily: what holds it down is setMerchantDailyCeiling.
    /// @param minDaily Lowest allowed daily order limit: at least 1, and not above
    ///        `merchantDailyCeiling`, or no merchant's own limit would fit.
    /// @param maxDaily Highest global daily limit (own limits: setMerchantDailyCeiling).
    /// @param minCap   Lowest allowed per-tx cap, USDC 6-decimals (at least 1 unit).
    /// @param maxCap   Highest allowed per-tx cap, USDC 6-decimals.
    function setLimitBounds(
        uint256 minDaily,
        uint256 maxDaily,
        uint256 minCap,
        uint256 maxCap
    ) external onlySuperAdmin {
        if (minDaily > merchantDailyCeiling) revert LimitOutOfBounds();
        uint256 d = MerchantRegistryLib.setBounds(
            limitBounds,
            minDaily,
            maxDaily,
            minCap,
            maxCap,
            dailyLimit
        );
        if (d != dailyLimit) {
            dailyLimit = d;
            emit DailyLimitSet(d);
        }
    }

    /// @notice SUPER-ADMIN-ONLY: set the GLOBAL settlement lock (the default hold
    ///         used for any currency without a per-currency override). Lets the team
    ///         tune the base hold time from the dashboard with NO redeploy. Must fall
    ///         within [MIN_SETTLEMENT_PERIOD, MAX_SETTLEMENT_PERIOD] — the lock is the
    ///         solvency/fraud window, so it can't be set to ~0 (funds unlock before a
    ///         dispute surfaces) or absurdly long (funds stranded).
    ///
    ///         Restricted to the super-admin (not every MANAGER) because it changes
    ///         how long EVERY merchant's funds are held — a fund-sensitive global.
    ///         Applies to NEW credits only; buckets already created
    ///         keep their original unlock timestamp (no retroactive re-lock/unlock).
    /// @param newPeriod New global lock in seconds (e.g. 10 minutes = 600).
    function setSettlementPeriod(uint256 newPeriod) external onlySuperAdmin {
        if (newPeriod < MIN_SETTLEMENT_PERIOD || newPeriod > MAX_SETTLEMENT_PERIOD)
            revert InvalidLockPeriod();
        settlementPeriod = newPeriod;
        emit SettlementPeriodSet(newPeriod);
    }

    /// @notice SUPER-ADMIN-ONLY: set (or clear) the per-currency settlement lock so
    ///         each country can hold funds for a different duration (e.g. INR 10 min,
    ///         BRL 30 min) — all from the dashboard, no redeploy. Pass period = 0 to
    ///         CLEAR the override and fall back to the global `settlementPeriod`. A
    ///         non-zero period must fall within [MIN,MAX]_SETTLEMENT_PERIOD.
    ///
    ///         Applies to NEW credits only; existing buckets keep their timestamp.
    /// @param currency The currency customers pay in (bytes32, e.g. bytes32("BRL")), capital
    ///        letters only: "brl" would be another currency, and nobody's.
    /// @param period   Lock in seconds, or 0 to clear the override.
    function setLockPeriod(bytes32 currency, uint256 period) external onlySuperAdmin {
        MerchantRegistryLib.setLockPeriod(
            lockPeriodOverride,
            currency,
            period,
            MIN_SETTLEMENT_PERIOD,
            MAX_SETTLEMENT_PERIOD
        );
    }

    /// @notice Set (or clear via address(0)) the link relayer — the LinkRouter.
    ///
    ///         SUPER-ADMIN ONLY (audit 2026-09 H-1). This was MANAGER, a tier
    ///         documented as "config". But this address is the only gate on
    ///         relayerPlaceOrder / relayerMarkPaid / relayerCancelOrder, so a
    ///         MANAGER could point it at its own key and bypass LinkRouter's
    ///         customer-signature check on every link order in flight. Changing
    ///         who may drive link orders is a root-of-trust decision.
    ///
    ///         It has no say over payouts: deliverFiatPayout admits only the
    ///         merchant, because whoever calls it chooses the payload that tells the
    ///         LP where to send the merchant's fiat.
    function setTrustedRelayer(address relayer) external onlySuperAdmin {
        trustedRelayer = relayer;
        emit TrustedRelayerSet(relayer);
    }

    /// @dev SUPPORT — freezing is the baseline safety action. Only a MANAGER can
    ///      undo it. It works on this contract only: a merchant with money left on
    ///      an earlier integrator has to be frozen there as well.
    ///      Stamps `frozenAt` (only on a fresh freeze, so re-calling while already
    ///      frozen does NOT extend the dormancy clock) to start the 90-day escheat
    ///      window. A subsequent unfreeze clears it, so escheat needs a CONTINUOUS
    ///      90-day freeze.
    function freezeMerchant(address merchant) external onlyRole(SUPPORT) {
        MerchantTypes.Merchant storage m = merchants[merchant];
        // Idempotent: re-freezing an already-frozen merchant is a silent no-op —
        // no event, so indexers see exactly one MerchantFrozen per freeze episode
        // (and the dormancy clock is never restarted, per the escheat rules).
        if (!m.isFrozen) {
            m.isFrozen = true;
            m.frozenAt = block.timestamp; // start the dormancy clock
            emit MerchantFrozen(merchant);
        }
    }

    /// @dev MANAGER. Clears `frozenAt` so any freeze/unfreeze cycle
    ///      RESETS the 90-day dormancy clock (escheat requires continuous freeze).
    ///      Idempotent — unfreezing a not-frozen merchant is a silent no-op.
    function unfreezeMerchant(address merchant) external onlyRole(MANAGER) {
        MerchantTypes.Merchant storage m = merchants[merchant];
        if (m.isFrozen) {
            m.isFrozen = false;
            m.frozenAt = 0; // reset the dormancy clock
            emit MerchantUnfrozen(merchant);
        }
    }

    /// @notice The UNIX time at which `merchant` becomes escheatable, or 0 if they
    ///         are not currently frozen (not on the dormancy clock at all). Lets the
    ///         dashboard show a countdown. `block.timestamp >= this (and != 0)` ⇒
    ///         adminEscheat is callable.
    function escheatableAt(address merchant) external view returns (uint256) {
        MerchantTypes.Merchant storage m = merchants[merchant];
        if (!m.isFrozen || m.frozenAt == 0) return 0;
        return m.frozenAt + ESCHEAT_PERIOD;
    }

    /// @notice SUPER-ADMIN-ONLY, DORMANT-ACCOUNT ESCHEAT: withdraw the ENTIRE
    ///         remaining balance of a merchant who has been frozen CONTINUOUSLY for
    ///         at least ESCHEAT_PERIOD (90 days) to `to`. This exists so funds behind
    ///         a permanently-abandoned or indefinitely-blocked account are never lost
    ///         in the contract — after a long grace period, the super-admin can
    ///         recover them (e.g. to a treasury / the rightful party off-chain).
    ///
    ///         GUARANTEES / SAFETY:
    ///           • Gated on isFrozen AND (block.timestamp - frozenAt) >= 90 days. Any
    ///             unfreeze resets frozenAt, so a merchant only reaches this after a
    ///             genuinely continuous 90-day freeze — an unfreeze at any point
    ///             (e.g. the merchant returns / the block is lifted) cancels it.
    ///           • Moves ONLY this merchant's own funds: it sums and ZEROES this
    ///             merchant's buckets and decrements totalOwed by exactly that amount,
    ///             so the solvency invariant usdc.balanceOf(this) >= totalOwed is
    ///             preserved and no other merchant is touched.
    ///           • Buckets are zeroed BEFORE the external pull (CEI + nonReentrant),
    ///             so the balance can never be escheated twice.
    ///         This is a deliberate, audited exception to "funds move only by the
    ///         merchant's own action" — bounded by the 90-day continuous-freeze gate
    ///         and restricted to the single super-admin root.
    /// @param merchant The dormant (90-day frozen) merchant whose funds to recover.
    /// @param to       Destination for the recovered USDC (non-zero).
    function adminEscheat(address merchant, address to) external onlySuperAdmin nonReentrant {
        if (to == address(0)) revert InvalidAddress();
        MerchantTypes.Merchant storage m = merchants[merchant];
        // Must be frozen AND continuously so for the full window.
        if (!m.isFrozen || m.frozenAt == 0 || block.timestamp < m.frozenAt + ESCHEAT_PERIOD)
            revert NotEscheatable();

        // The merchant's ENTIRE balance (locked + unlocked), taken out of their list
        // so the funds are accounted out exactly once.
        uint256 amount = SettlementLib.takeAll(m);
        if (amount == 0) revert NothingToEscheat();

        // Decrement the global owed by exactly what we removed (solvency preserved),
        // then transfer the funds out of custody to the chosen destination.
        totalOwed -= amount;
        _vaultPull(to, amount);

        emit MerchantEscheated(merchant, to, amount);
    }

    /// @notice SUPER-ADMIN-ONLY: withdraw USDC the contract holds ABOVE totalOwed.
    ///         This is how PayQR's fees are collected. USDC that somebody sent straight
    ///         to this contract is surplus too (a refund of the Diamond never is: it
    ///         goes to the merchant's proxy). Without this it would be stuck forever.
    ///
    ///         SAFE BY CONSTRUCTION: the amount is exactly
    ///         `balanceOf(this) - totalOwed`, so after the transfer
    ///         `balanceOf(this) == totalOwed` — the solvency invariant cannot be
    ///         violated and merchant-owed funds cannot be touched, no matter when
    ///         or how often this is called. nonReentrant + computed-then-transfer
    ///         ordering keeps the read and the send atomic.
    /// @param to Destination for the surplus USDC (non-zero).
    function skimExcess(address to) external onlySuperAdmin nonReentrant {
        if (to == address(0)) revert InvalidAddress();
        uint256 pool = _pool();
        if (pool <= totalOwed) revert NothingToSkim();
        uint256 excess = pool - totalOwed;
        _vaultPull(to, excess);
        emit ExcessSkimmed(to, excess);
    }

    /// @notice PAUSER: stop NEW PAYMENTS (counter and link) and new links for 72
    ///         hours. It ends by itself, or earlier when the Safe calls unpause.
    ///         Merchants can still withdraw, and everything already under way
    ///         goes on (see "Emergency stops").
    /// @dev Uses up the caller's PAUSER job, so one person can never keep PayQR
    ///      paused by calling it again and again: the Safe gives the job back
    ///      (setRoles) once it has looked at what happened. A running pause cannot be
    ///      made longer. The Safe needs no job, so it can pause again.
    function pause() external onlyRole(PAUSER) {
        if (paused()) revert PauseUnchanged();
        _setRoles(msg.sender, rolesOf[msg.sender] & ~PAUSER);
        pausedUntil = block.timestamp + MAX_STOP;
        emit PausedSet(msg.sender);
    }

    /// @notice SAFE ONLY: end a pause early.
    function unpause() external onlySuperAdmin {
        if (!paused()) revert PauseUnchanged();
        pausedUntil = 0;
        emit UnpausedSet(msg.sender);
    }

    /// @notice SAFE ONLY: stop all three withdraw functions, for 72 hours at most.
    ///         Sales go on, and a bank payout already placed can still finish.
    /// @dev The 72 hours are a budget. Ending a stop early keeps the rest for later
    ///      (a false alarm must not leave the Safe without a stop when the real
    ///      attack comes a day later), and the full 72 hours are back once
    ///      withdrawals have been open for 7 days in a row. So there are never more
    ///      than 72 hours of stop without 7 open days before the next.
    function stopWithdrawals() external onlySuperAdmin {
        uint256 ended = withdrawalsStoppedUntil;
        if (block.timestamp < ended) revert PauseUnchanged(); // still running
        uint256 left = block.timestamp >= ended + STOP_GAP ? MAX_STOP : stopLeft;
        if (left == 0) revert PauseUnchanged(); // used up: wait for the 7 days
        stopLeft = 0;
        _setStop(block.timestamp + left);
    }

    /// @notice SAFE ONLY: end a withdrawal stop early.
    function resumeWithdrawals() external onlySuperAdmin {
        uint256 until = withdrawalsStoppedUntil;
        if (block.timestamp >= until) revert PauseUnchanged();
        stopLeft = until - block.timestamp;
        _setStop(block.timestamp);
    }

    function _setStop(uint256 until) private {
        withdrawalsStoppedUntil = until;
        emit WithdrawalsStoppedSet(until);
    }

    /// @notice HIGH-2 admin recovery: claw a FROZEN merchant's in-flight, not-yet-
    ///         delivered fiat withdrawal back into the pool, independent of the
    ///         Diamond's order status. Only callable while the merchant is frozen
    ///         and only for a withdrawal whose fiat was never delivered
    ///         (upiDelivered == false) — so it can never reverse a real payout.
    ///         Sweeps the merchant's proxy USDC back, re-credits their principal
    ///         (locked again under a fresh settlement period so a frozen account
    ///         can't immediately re-extract), and frees the in-flight slot.
    function adminAbortWithdrawal(uint256 orderId) external onlyRole(FINANCE) nonReentrant {
        (PendingWithdrawal storage w, MerchantTypes.Merchant storage m) = _openWithdrawal(orderId);
        if (w.upiDelivered) revert FiatAlreadyDelivered();
        if (!m.isFrozen) revert MerchantNotFrozen(); // only for frozen accounts

        // Pre-PAID only (upiDelivered==false guard above): the principal still
        // sits on the proxy, so this closes fully — settle AND release the slot.
        w.settled = true;
        _releaseSlot(w, m);

        // M-1 (admin path): sweep only THIS order's own capped amount off the
        // shared proxy — never the whole balance — so a co-resident stranded BUY
        // (itself an incident artifact, MORE likely to be present exactly when an
        // incident tool runs) is left for its own recovery path instead of being
        // absorbed into unattributed surplus. Re-locked under a fresh settlement
        // window — a frozen merchant shouldn't get instantly-available funds back.
        uint256 recredit = _recoverWithdrawal(w, m, _unlockAt(m.currency), false);

        emit WithdrawalReconciled(w.merchant, orderId, recredit);
    }

    /// @notice FINAL-AUDIT fix (disputed-clawback channel-brick): a FINANCE-gated
    ///         recovery for a withdrawal that no other path can close while the
    ///         merchant is not frozen: a PAID→disputed→CANCELLED order, where
    ///         reconcileWithdrawal refuses the dispute, finalizeWithdrawal needs
    ///         COMPLETED, and adminAbortWithdrawal refuses upiDelivered. Without
    ///         this, inFlightWithdrawals stays stuck (bricking the merchant's
    ///         whole fiat channel) and the Diamond's proxy refund is stranded.
    ///
    ///         Double-spend safety is structural and unconditional: we re-credit
    ///         ONLY what is physically refunded to the proxy. If fiat actually
    ///         reached the merchant, the Diamond did not refund the proxy, so
    ///         proxyBal ≈ 0 and recredit ≈ 0. FINANCE-gated and requires the
    ///         Diamond status to be CANCELLED (a real clawback), so it cannot be
    ///         used to reverse a COMPLETED payout. It does take in the refund when
    ///         p2p.me itself reversed one, also after finalizeWithdrawal.
    function adminForceSettle(uint256 orderId) external onlyRole(FINANCE) nonReentrant {
        (PendingWithdrawal storage w, MerchantTypes.Merchant storage m) = _openWithdrawal(orderId);

        // Only for orders the Diamond clawed back — never a completed payout.
        uint8 status = _diamondOrder(orderId).status;
        if (status != STATUS_CANCELLED) revert WithdrawalNotCancellable();

        w.settled = true;
        _releaseSlot(w, m); // idempotent: it can have been closed before

        // M-1 (admin path): capped sweep. What is above this order's cap stays on
        // the shared proxy for its own recovery path (sweep == credit).
        // Re-locked under a fresh settlement window (the order had reached PAID).
        uint256 recredit = _recoverWithdrawal(w, m, _unlockAt(m.currency), false);

        emit WithdrawalReconciled(w.merchant, orderId, recredit);
    }

    /// @notice AUDIT FIX #9 / #10 — RECOVER a wedged in-flight SELL whose refund has
    ///         landed on the proxy. A SELL that reached PAID (upiDelivered==true) but
    ///         that the Diamond NEVER terminalises (neither COMPLETED nor CANCELLED —
    ///         e.g. an LP that vanishes mid-flight) can be closed by NO status-gated
    ///         path: finalizeWithdrawal needs COMPLETED, reconcile/adminForceSettle
    ///         need CANCELLED, adminAbortWithdrawal refuses upiDelivered.
    ///
    ///         This call sweeps up to this order's own cap and re-credits it (never more
    ///         than is really on the proxy, the structural double-spend guard). It then
    ///         FINALISES (settles + frees the slot) ONLY when the FULL refund has
    ///         landed (returned >= amount + feeAdvanced): the order is genuinely done.
    ///         If the refund has NOT fully arrived yet (e.g. still escrowed on the
    ///         Diamond), it does NOT settle and does NOT free the slot
    ///         — leaving reconcile/adminForceSettle able to recover the eventual
    ///         PAID→CANCELLED refund without a NEW withdrawal's principal being
    ///         mis-swept off the shared proxy (AUDIT FIX #10: never strand a late
    ///         refund, never mis-attribute across orders).
    ///
    ///         IMPORTANT: because this does NOT free the slot when no refund landed,
    ///         it CANNOT by itself un-brick a channel wedged by an order the Diamond
    ///         will never refund (proxyBal stays 0 forever). For that operator-
    ///         confirmed never-refund case use `adminForceAbandonWedge`, which
    ///         unconditionally frees the channel. This split keeps the double-spend/
    ///         cross-order guarantees here while guaranteeing the channel is ALWAYS
    ///         admin-recoverable there. (AUDIT FIX #11: FIX #10 had gated the slot
    ///         free on a landed refund, which reintroduced the very brick FIX #9
    ///         removed for the proxyBal==0 wedge — the abandon path restores it.)
    ///
    ///         It is also the way to take in what p2p.me's insurance paid for a payout
    ///         that stays COMPLETED, before or after finalizeWithdrawal.
    ///
    ///         Gated on the merchant being FROZEN (incident tool). Re-locked under a
    ///         fresh settlement window so a frozen account never gets instantly-
    ///         spendable funds back.
    function adminForceUnwedge(uint256 orderId) external onlyRole(FINANCE) nonReentrant {
        (PendingWithdrawal storage w, MerchantTypes.Merchant storage m) = _openWithdrawal(orderId);
        // Frozen-only, like adminAbortWithdrawal — the safety gate that makes this
        // an incident tool, not a routine one. Unlike adminAbort, it does NOT
        // refuse upiDelivered: the whole point is to close a PAID-but-never-
        // terminalised order that adminAbort cannot touch.
        if (!m.isFrozen) revert MerchantNotFrozen();

        // M-1 (admin path): capped sweep. What the proxy holds above this order's
        // cap stays there for its own recovery path. Below the cap a refund and a
        // stranded BUY cannot be told apart (_recoverWithdrawal). The cap does NOT
        // get in the way of the finalize decision below: a full refund brings
        // `returned` up to what was put in (amount + feeAdvanced), and what the cap
        // leaves out is SURPLUS above that, which was never this order's to credit
        // anyway.
        uint256 recredit = _recoverWithdrawal(w, m, _unlockAt(m.currency), false);

        // AUDIT FIX #10: only finalise (settle + free the slot) when the FULL refund
        // has already landed and been re-credited — then nothing more is owed back
        // and the order is genuinely done. If the refund hasn't fully arrived yet
        // (classically the proxy is empty because the USDC is still escrowed on the
        // Diamond), we DO NOT settle and DO NOT free the slot:
        //   • Not settling leaves reconcileWithdrawal / adminForceSettle able to
        //     sweep and re-credit the eventual PAID→CANCELLED refund later, so the
        //     merchant's principal+fee is never permanently stranded (the bug this
        //     fixes). Previously this always settled, sealing off that recovery.
        //   • Not freeing the slot KEEPS the channel serialized on this one order.
        //     Freeing it early would let the merchant place a NEW withdrawal that
        //     funds the SAME proxy, and a later recovery on THIS order would then
        //     sweep the new order's principal too (cross-order mis-attribution).
        //     Keeping the one-in-flight invariant makes each recovery sweep attribute
        //     the proxy balance to exactly one order. The channel un-wedges the
        //     moment the refund lands and a recovery path settles this order.
        // So: the "wedge" is fully cleared for a landed refund; for a not-yet-landed
        // refund the order stays open and safely recoverable rather than sealed.
        if (w.returned >= w.amount + w.feeAdvanced) {
            w.settled = true;
            _releaseSlot(w, m);
        }

        emit WithdrawalReconciled(w.merchant, orderId, recredit);
    }

    /// @notice AUDIT FIX #11 — GUARANTEED channel un-brick for a wedged SELL the
    ///         Diamond will NEVER refund. adminForceUnwedge deliberately does NOT
    ///         free the slot when no refund has landed (so a late refund stays
    ///         recoverable and can't be mis-attributed). But if the operator has
    ///         CONFIRMED the order is dead — a PAID SELL the Diamond leaves non-
    ///         terminal forever AND never refunds the proxy (proxyBal stays 0) —
    ///         that leaves inFlightWithdrawals stuck at 1 and the merchant's entire
    ///         fiat-withdraw channel permanently bricked, which no other path can
    ///         clear (finalize needs COMPLETED, reconcile/adminForceSettle need
    ///         CANCELLED, adminAbort refuses upiDelivered, unwedge won't free without
    ///         a refund). This is the explicit escape: it UNCONDITIONALLY settles the
    ///         order and frees the slot, un-bricking the channel regardless of Diamond
    ///         status — restoring FIX #9's original guarantee that an admin can always
    ///         recover a wedged channel.
    ///
    ///         SAFETY: same structural double-spend guard — it re-credits ONLY what is
    ///         physically on the proxy right now, up to this order's own cap; if fiat
    ///         actually reached the merchant, the Diamond did not refund the proxy so
    ///         proxyBal ≈ 0 → recredit ≈ 0, and the merchant cannot reclaim USDC they
    ///         already converted to fiat. If a refund somehow arrives AFTER, nothing is
    ///         lost: the paths for a CANCELLED order still take it in (_openWithdrawal).
    ///         FROZEN-gated + FINANCE-gated, like the other incident tools; re-locked
    ///         under a fresh window.
    function adminForceAbandonWedge(uint256 orderId) external onlyRole(FINANCE) nonReentrant {
        (PendingWithdrawal storage w, MerchantTypes.Merchant storage m) = _openWithdrawal(orderId);
        if (!m.isFrozen) revert MerchantNotFrozen();

        // Unconditionally close the order and free the channel — this is the whole
        // point (guarantee an admin can always un-brick a dead wedge).
        w.settled = true;
        _releaseSlot(w, m);

        // M-1 (admin path): capped sweep (fiat delivered → no refund → recredit ≈ 0).
        // If a sale is stranded on the same proxy, its USDC comes back here up to this
        // order's cap, and the rest stays for sweepStrandedBuy (_recoverWithdrawal).
        uint256 recredit = _recoverWithdrawal(w, m, _unlockAt(m.currency), false);

        emit WithdrawalReconciled(w.merchant, orderId, recredit);
    }

    // ─── Views ────────────────────────────────────────────────────────

    /// @notice Balances derived from buckets at the current timestamp —
    ///         `pending` counts only still-locked buckets, `available` only
    ///         unlocked ones.
    function getMerchantBalance(
        address merchant
    )
        external
        view
        returns (uint256 pending, uint256 available, uint256 totalDeposited, bool isFrozen)
    {
        MerchantTypes.Merchant storage m = merchants[merchant];
        uint256 len = m.buckets.length;
        for (uint256 i = 0; i < len; i++) {
            if (m.buckets[i].unlockTimestamp < block.timestamp) {
                available += m.buckets[i].amount;
            } else {
                pending += m.buckets[i].amount;
            }
        }
        return (pending, available, m.totalDeposited, m.isFrozen);
    }

    /// @notice The public `merchants` auto-getter omits the buckets array —
    ///         this exposes it for tests and the dashboard.
    function getMerchantBuckets(
        address merchant
    ) external view returns (MerchantTypes.SettlementBucket[] memory) {
        return merchants[merchant].buckets;
    }

    /// @notice On-chain merchant profile, so the UI needs no off-chain store.
    ///         Returns the ENCRYPTED payout handle (opaque ciphertext — only the
    ///         merchant can decrypt it; the raw handle is never on-chain in the
    ///         clear), shop name, offramp currency, registration + freeze status.
    function getMerchantInfo(
        address merchant
    )
        external
        view
        returns (
            bytes memory encPayoutId,
            string memory shopName,
            bytes32 currency,
            bool isRegistered,
            bool isFrozen,
            bytes32 businessSector
        )
    {
        MerchantTypes.Merchant storage m = merchants[merchant];
        return (
            m.encPayoutId,
            m.shopName,
            m.currency,
            registered[merchant],
            m.isFrozen,
            m.businessSector
        );
    }

    function getDailyTxInfo(
        address merchant
    ) external view returns (uint256 usedToday, uint256 limit) {
        MerchantTypes.Merchant storage m = merchants[merchant];
        uint256 today = block.timestamp / 86400;
        usedToday = m.lastTxDate == today ? m.dailyTxCount : 0;
        return (usedToday, _dailyLimitOf(merchant));
    }

    /// @dev The daily order limit that applies to `merchant` (MerchantRegistryLib).
    function _dailyLimitOf(address merchant) private view returns (uint256) {
        return
            MerchantRegistryLib.dailyLimitOf(
                merchantDailyLimit,
                limitBounds,
                merchantDailyCeiling,
                merchant,
                dailyLimit
            );
    }

    /// @notice The merchant's offramp currency as a readable code ("INR",
    ///         "BRL", …) — so the UI never has to decode a bytes32.
    function getMerchantCurrency(address merchant) external view returns (string memory) {
        return MerchantRegistryLib.fromCurrency(merchants[merchant].currency);
    }

    // ─── Proxy helpers (ExampleIntegrator's, plus proxyMerchant) ──────

    /// @notice Predicts the deterministic UserProxy address for `user`.
    ///         The clone may not yet be deployed — check `code.length` if
    ///         you need to know.
    function proxyAddress(address user) public view returns (address) {
        return
            Clones.predictDeterministicAddressWithImmutableArgs(
                proxyImpl,
                _proxyArgs(user),
                _salt(user),
                address(this)
            );
    }

    /// @dev Salt is the user's address only. The "deployer" component of the
    ///      CREATE2 address derivation is the integrator (this contract),
    ///      so a (integrator, user) pair maps to exactly one proxy address.
    function _salt(address user) internal pure returns (bytes32) {
        return bytes32(uint256(uint160(user)));
    }

    /// @dev Immutable args layout: [owner(20)][integrator(20)] — 40 bytes.
    ///      UserProxy.owner() and UserProxy.integrator() read these slots
    ///      via `Clones.fetchCloneArgs(address(this))`. The Diamond's
    ///      CREATE2-auth path reconstructs the same args from the registered
    ///      proxyImpl + user salt, so DO NOT change the layout.
    function _proxyArgs(address user) internal view returns (bytes memory) {
        return abi.encodePacked(user, address(this));
    }

    function _ensureProxy(address user) internal returns (address proxy) {
        proxy = proxyAddress(user);
        if (proxy.code.length == 0) {
            address deployed = Clones.cloneDeterministicWithImmutableArgs(
                proxyImpl,
                _proxyArgs(user),
                _salt(user)
            );
            assert(deployed == proxy);
            // Record proxy => owner so validateOrder and onOrderComplete can turn
            // one of our own proxies back into its merchant.
            proxyMerchant[proxy] = user;
            emit UserProxyDeployed(user, proxy);
        }
    }
}
