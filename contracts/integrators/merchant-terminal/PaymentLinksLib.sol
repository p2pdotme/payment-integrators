// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import { MerchantTypes } from "./MerchantTypes.sol";
import { MerchantRegistryLib } from "./MerchantRegistryLib.sol";

/// @dev The two views this library reads from the PREVIOUS integrator (V3), for
///      links that were made there. Same signatures as on this version.
interface IPreviousIntegrator {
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
        );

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
        );
}

/**
 * @title PaymentLinksLib
 * @notice Payment-link storage and lifecycle, extracted from
 *         `MerchantTerminalIntegrator` into an external (delegatecall) library.
 *
 * WHY THIS IS A LIBRARY, NOT INLINE CODE
 * The integrator sat against the 24,576-byte EIP-170 ceiling: with the link
 * feature inline it measured 24,296 bytes, and the fix that makes link orders
 * actually reach PAID needed ~1,125 more. It did not fit at ANY optimizer
 * setting (measured: 24,714 bytes even at `runs: 1`). Moving the first four entry
 * points out reclaimed roughly 1.4KB.
 *
 * Because these are `public` library functions they are reached by DELEGATECALL,
 * so every `storage` reference below resolves in the INTEGRATOR's storage, and
 * every event is emitted with the INTEGRATOR's address as the emitter. Nothing
 * about custody, accounting, or the observable event stream moves.
 *
 * LINKS OF THE PREVIOUS INTEGRATOR
 * Printed QR codes and shop websites carry a link's id and cannot be reissued, so
 * a link made on the previous integrator (V3) keeps working here. While this
 * contract has no record of such an id, it is read LIVE from there. The first
 * payment (or revocation, or strike reset) here copies it; from then on only this
 * contract's record counts. Not copied in bulk, because a copy goes stale: V3 can
 * still take a payment on the link, or revoke it, until everyone uses this contract.
 *
 * An id made here ends in ID_MARK. Such an id is looked up in this contract only;
 * every other id is looked up here first and then on the previous integrator.
 *
 * Only the NEWEST previous integrator is asked. Links of the versions before it did
 * not carry over to it either.
 *
 * KNOWN LIMIT, for links with a maximum number of uses: uses are copied once, and
 * each contract counts on for itself. Until V3 stops taking link payments
 * (setLinkOrdersEnabled), such a link can be paid on both. And if a V3 payment that
 * was open at the copy is cancelled later, that use comes back on V3 only, so the
 * link is full one payment early here.
 */
library PaymentLinksLib {
    // ─── Types ────────────────────────────────────────────────────────

    /// @dev ACTIVE = payable; REVOKED is terminal (a revoked link never
    ///      returns to ACTIVE — the merchant creates a new one instead).
    enum LinkStatus {
        ACTIVE,
        REVOKED
    }

    struct PaymentLink {
        address owner; //      20 ─┐
        uint96 amount; //      12 ─┘ slot 0 — 0 = customer enters the amount
        uint64 expiresAt; //    8 ─┐ 0 = never expires
        uint32 uses; //         4  │ orders placed, minus the uses given back after a cancel
        uint32 maxUses; //      4  │ 0 = unlimited; 1 = the old `singleUse`
        uint16 strikes; //      2  │ marked paid and not completed, i.e. open or false claims
        LinkStatus status; //   1 ─┘ slot 1 — 19 of 32 bytes used
        bytes32 currency; //        slot 2 — pinned at creation
    }

    /// @dev Integrator state that `create` depends on, read by the caller and
    ///      passed in. A library cannot see `merchants`/`registered`/`perTxCap`
    ///      on its own. `isActive` needs more of it (a merchant may not have moved
    ///      here yet), so it takes the storage itself.
    struct MerchantView {
        bool registered;
        bool frozen;
        uint256 perTxCap; // keyed off the merchant's REGISTERED currency
    }

    // ─── Errors ───────────────────────────────────────────────────────

    error LinkExists();
    error LinkNotFound();
    error LinkNotActive();
    error LinkExpired();
    error LinkAlreadyUsed();
    error LinkAmountMismatch();
    error NotLinkOwner();
    error NotRegistered();
    error MerchantIsFrozen();
    error InvalidCurrency();
    error ExceedsPerTxCap();
    error FieldTooLong();
    error DailyLimitReached();

    /// @dev Cap on the emitted encrypted description (audit 2026-09 L-3). The
    ///      merchant's transaction is sponsored, so an unbounded blob was log
    ///      data the operator paid for. 1 KB is an encrypted text of ~250 characters.
    uint256 internal constant MAX_CONFIG_BYTES = 1024;

    // ─── Events ───────────────────────────────────────────────────────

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
    event LinkStrikesReset(bytes32 indexed linkId, uint16 clearedCount);
    /// @notice A link of the previous integrator was copied here.
    event LinkImported(bytes32 indexed linkId, address indexed owner);

    // ─── Ids ──────────────────────────────────────────────────────────

    /// @dev The last 4 bytes of every id made here: 00000004, for V4. The next version
    ///      needs a mark of its own.
    uint256 private constant ID_MARK = 4;

    /// @notice The id `create` gives a link: the last 28 bytes of
    ///         keccak256(abi.encode(merchant, salt)), then ID_MARK. The merchant's own
    ///         address is in it, so the same salt gives every merchant another id.
    function computeLinkId(address merchant, bytes32 salt) public pure returns (bytes32) {
        return bytes32((uint256(keccak256(abi.encode(merchant, salt))) << 32) | ID_MARK);
    }

    /// @dev Whether `linkId` ends in ID_MARK, like every id made here.
    function _isMadeHere(bytes32 linkId) private pure returns (bool) {
        return uint32(uint256(linkId)) == ID_MARK;
    }

    /// @dev Non-empty, left-aligned uppercase A-Z, zero-padded — the same rule
    ///      registration applies (audit 2026-09 L-2), so a link cannot be pinned
    ///      to "inr" when every circle and cap is keyed on "INR".
    function _isCurrencyCode(bytes32 currency) private pure returns (bool) {
        if (currency == bytes32(0)) return false;
        bool seenNul = false;
        for (uint256 i = 0; i < 32; i++) {
            bytes1 c = currency[i];
            if (c == 0) seenNul = true;
            else if (seenNul || c < 0x41 || c > 0x5A) return false;
        }
        return true;
    }

    // ─── Look-up, with the previous integrator behind it ─────────────

    /// @dev This contract's record of a link, else the previous integrator's live
    ///      one (never for an id made here), else an empty record (owner 0). Strikes
    ///      are not carried over: V3 may still be holding a provisional one for an
    ///      order in flight, and would clear it in its own record only.
    function _find(
        mapping(bytes32 => PaymentLink) storage links,
        address[] storage previous,
        bytes32 linkId
    ) private view returns (PaymentLink memory rec) {
        rec = links[linkId];
        if (rec.owner != address(0) || previous.length == 0 || _isMadeHere(linkId)) return rec;
        try IPreviousIntegrator(previous[0]).getLink(linkId) returns (
            address owner,
            uint96 amount,
            bytes32 currency,
            uint64 expiresAt,
            uint32 maxUses,
            LinkStatus status,
            uint32 uses,
            uint16
        ) {
            rec.owner = owner;
            rec.amount = amount;
            rec.currency = currency;
            rec.expiresAt = expiresAt;
            rec.maxUses = maxUses;
            rec.status = status;
            rec.uses = uses;
        } catch {
            // Unknown there too (LinkNotFound): the empty record says so, and
            // every caller that needs a link refuses it.
            return rec;
        }
    }

    /// @notice The link's current record, or LinkNotFound.
    function read(
        mapping(bytes32 => PaymentLink) storage links,
        address[] storage previous,
        bytes32 linkId
    ) public view returns (PaymentLink memory rec) {
        rec = _find(links, previous, linkId);
        if (rec.owner == address(0)) revert LinkNotFound();
    }

    /// @dev The link's record HERE, for changing it. Copies it from the previous
    ///      integrator first if this contract has none.
    function _load(
        mapping(bytes32 => PaymentLink) storage links,
        mapping(address => bytes32[]) storage ownerLinks,
        address[] storage previous,
        bytes32 linkId
    ) private returns (PaymentLink storage link) {
        link = links[linkId];
        if (link.owner == address(0)) {
            PaymentLink memory rec = read(links, previous, linkId);
            links[linkId] = rec;
            ownerLinks[rec.owner].push(linkId);
            emit LinkImported(linkId, rec.owner);
        }
    }

    // ─── Daily limit for link orders ─────────────────────────────────
    //
    // A link order is PLACED the moment a customer opens the pay page, but it is
    // only a sale once marked paid. Counting it at placement let abandoned taps
    // fill the merchant's daily limit and lock out their own counter sales;
    // counting it only at mark-paid removed the ceiling on link sales entirely
    // (orders placed while under the limit could all complete past it).
    //
    // So link orders take a PENDING reservation for the day: placement requires
    // paid-today + pending-today < dailyLimit, mark-paid turns the reservation
    // into a counted sale, and a cancel (or completion without mark-paid)
    // releases it. Counter (POS) sales only look at paid-today, so pending link
    // orders never block the till. Pending resets with the UTC day.
    //
    // Packed per merchant: (day << 128) | count.

    /// @notice Reserve a pending link order for `merchant` today, or revert.
    function reservePending(
        mapping(address => uint256) storage pending,
        address merchant,
        uint256 paidToday,
        uint256 dailyLimit
    ) public {
        uint256 today = block.timestamp / 86400;
        uint256 p = pending[merchant];
        uint256 count = (p >> 128) == today ? uint128(p) : 0;
        if (paidToday + count >= dailyLimit) revert DailyLimitReached();
        pending[merchant] = (today << 128) | (count + 1);
    }

    /// @notice Release one pending reservation taken on `day` (no-op once the
    ///         day has rolled over — the reservation died with it).
    function releasePending(
        mapping(address => uint256) storage pending,
        address merchant,
        uint256 day
    ) public {
        uint256 p = pending[merchant];
        if ((p >> 128) == day && uint128(p) != 0) pending[merchant] = p - 1;
    }

    // ─── Lifecycle ────────────────────────────────────────────────────

    /**
     * @notice Create a shareable payment link and return its id.
     * @param salt Makes the id, together with the caller's address
     *        (computeLinkId). One salt works once per merchant.
     * @param amount Total in USDC (6dp). 0 = customer-entered, bounded at pay
     *        time by the merchant's per-tx cap.
     * @param maxUses How many SUCCESSFUL payments this link may take. 0 =
     *        unlimited. A cancelled order gives its use back, at once or through the
     *        integrator's releaseLinkClaim if it was marked paid.
     */
    function create(
        mapping(bytes32 => PaymentLink) storage links,
        mapping(address => bytes32[]) storage ownerLinks,
        uint256 salt,
        uint96 amount,
        bytes32 currency,
        uint64 expiresAt,
        uint32 maxUses,
        MerchantView memory mv,
        bytes calldata encryptedConfig
    ) public returns (bytes32 linkId) {
        if (!mv.registered) revert NotRegistered();
        // A frozen merchant cannot be paid (validateOrder blocks it), so letting
        // them mint links would only produce ones that fail in front of a
        // customer. Keeps the freeze switch meaning the same thing everywhere.
        if (mv.frozen) revert MerchantIsFrozen();
        linkId = computeLinkId(msg.sender, bytes32(salt));
        if (links[linkId].owner != address(0)) revert LinkExists();
        if (!_isCurrencyCode(currency)) revert InvalidCurrency();
        if (encryptedConfig.length > MAX_CONFIG_BYTES) revert FieldTooLong();
        // A link already expired at creation could never be paid.
        if (expiresAt != 0 && expiresAt <= block.timestamp) revert LinkExpired();
        // A fixed amount above the per-tx cap would create a link that always
        // reverts at PAY time — in front of the customer, with the merchant
        // absent. Fail here instead, where the merchant can see and fix it.
        // The cap is keyed off the merchant's REGISTERED currency because that
        // is what `validateOrder` enforces at pay time (an INR merchant keeps
        // their INR cap even on a BRL link).
        if (amount != 0 && uint256(amount) > mv.perTxCap) revert ExceedsPerTxCap();

        links[linkId] = PaymentLink({
            owner: msg.sender,
            amount: amount,
            expiresAt: expiresAt,
            uses: 0,
            maxUses: maxUses,
            strikes: 0,
            status: LinkStatus.ACTIVE,
            currency: currency
        });

        // Reverse index: owner → their link ids, so `getMerchantLinks` can answer
        // "which links does this merchant own" directly.
        //
        // The mapping above cannot answer that — a Solidity mapping keeps no
        // record of which keys were written — so the only on-chain source was the
        // LinkCreated log, and reading it meant a backward eth_getLogs scan.
        // Providers cap that range (Base's public endpoint ~10,000 blocks, an
        // Alchemy free-tier key TEN), so the scan had to stop at a request
        // ceiling and return a SHORT LIST WITH NO ERROR. A merchant who cannot
        // see a link cannot revoke it.
        //
        // APPEND-ONLY, DELIBERATELY. Nothing removes an id on revoke: removal
        // from a Solidity array is either O(n) or swap-and-pop, and swap-and-pop
        // reorders the tail under a caller paginating by offset, which would make
        // them skip a link entirely between two pages. A revoked link stays in
        // the array and reads as REVOKED through `getLink` — the merchant's list
        // is built from live reads, so status is never stale.
        //
        // The cost is two storage writes per link (the id and the list's length), in
        // the call that creates it. That is the price of the read being trustless
        // rather than served by an indexer.
        ownerLinks[msg.sender].push(linkId);

        emit LinkCreated(linkId, msg.sender, amount, currency, expiresAt, maxUses, encryptedConfig);
    }

    /**
     * @notice Permanently deactivate a link. Owner or admin only — deliberately
     *         NOT the relayer, which has no authority over link lifecycle.
     * @dev Allows revoking an EXPIRED or used-up link: those are unpayable
     *      anyway, and a merchant tidying their list should not hit an error for
     *      closing something already closed. Only a SECOND revoke is rejected,
     *      so the event stream never reports the same revocation twice.
     */
    function revoke(
        mapping(bytes32 => PaymentLink) storage links,
        mapping(address => bytes32[]) storage ownerLinks,
        address[] storage previous,
        bytes32 linkId,
        bool callerIsAdmin
    ) public {
        PaymentLink storage link = _load(links, ownerLinks, previous, linkId);
        if (link.owner != msg.sender && !callerIsAdmin) revert NotLinkOwner();
        if (link.status == LinkStatus.REVOKED) revert LinkNotActive();

        link.status = LinkStatus.REVOKED;
        emit LinkRevoked(linkId, msg.sender);
    }

    /**
     * @notice Clear a link's false-claim strikes. Owner or admin only.
     *
     * Strikes exist so a merchant can SEE that a link is attracting false
     * "I have paid" claims. They deliberately do NOT block the link on-chain:
     * if two strikes froze a link, anyone could kill any merchant's link with
     * two taps, which is a worse griefing surface than the one it closes.
     * Throttling the person making the claims belongs in the relayer service,
     * which can see an IP and a session; the chain cannot.
     */
    function resetStrikes(
        mapping(bytes32 => PaymentLink) storage links,
        mapping(address => bytes32[]) storage ownerLinks,
        address[] storage previous,
        bytes32 linkId,
        bool callerIsAdmin
    ) public {
        PaymentLink storage link = _load(links, ownerLinks, previous, linkId);
        if (link.owner != msg.sender && !callerIsAdmin) revert NotLinkOwner();

        uint16 cleared = link.strikes;
        link.strikes = 0;
        emit LinkStrikesReset(linkId, cleared);
    }

    // ─── Views ────────────────────────────────────────────────────────

    /**
     * @notice Whether a link can be paid right now — the pay page's precheck. The
     *         integrator adds its own two switches (link orders on, not paused).
     *
     * Deliberately checks MORE than the link's own fields. The link's state can
     * be perfect while the payment is still guaranteed to fail: the merchant may
     * have been frozen since creation, or the per-tx cap may have been lowered
     * below a fixed link's amount. Every one of those reverts inside
     * `relayerPlaceOrder` — in front of a customer, with no merchant present to
     * explain.
     *
     * A merchant who has not moved here yet moves with their link's first payment,
     * so for them the answer uses what the previous integrator says today.
     *
     * Not covered: the merchant's daily count, which is only knowable against
     * the current UTC day and is better surfaced to the merchant than guessed at;
     * p2p.me's user blacklist; and whether the LinkRouter is set and knows a wallet
     * for this link.
     */
    function isActive(
        mapping(bytes32 => PaymentLink) storage links,
        address[] storage previous,
        mapping(address => MerchantTypes.Merchant) storage merchants,
        mapping(address => bool) storage registered,
        mapping(bytes32 => uint256) storage capOverrides,
        MerchantTypes.LimitBounds storage bounds,
        bytes32 linkId
    ) public view returns (bool) {
        PaymentLink memory link = _find(links, previous, linkId);
        if (link.owner == address(0)) return false;
        if (link.status != LinkStatus.ACTIVE) return false;
        if (link.expiresAt != 0 && block.timestamp > link.expiresAt) return false;
        if (link.maxUses != 0 && link.uses >= link.maxUses) return false;

        MerchantTypes.Merchant storage m = merchants[link.owner];
        if (m.isFrozen) return false; // also when frozen here ahead of the move
        bytes32 currency = m.currency;
        if (!registered[link.owner]) {
            // Not moved yet, so the link came from the previous integrator.
            bool known;
            bool frozen;
            (, , currency, known, frozen, ) = IPreviousIntegrator(previous[0]).getMerchantInfo(
                link.owner
            );
            if (!known || frozen) return false;
        }
        return
            link.amount == 0 ||
            uint256(link.amount) <= MerchantRegistryLib.capOf(capOverrides, bounds, currency);
    }

    // ─── Pay-time guard ───────────────────────────────────────────────

    /**
     * @notice Validate a link at payment time and consume one use.
     * @dev Consumes the use BEFORE the caller's external call (CEI), so the
     *      allowance is spent the moment it is committed — independent of any
     *      reentrancy guard.
     */
    function consume(
        mapping(bytes32 => PaymentLink) storage links,
        mapping(address => bytes32[]) storage ownerLinks,
        address[] storage previous,
        bytes32 linkId,
        bytes32 currency,
        uint256 total
    ) public returns (address merchant, uint96 fixedAmount) {
        PaymentLink storage link = _load(links, ownerLinks, previous, linkId);
        if (link.status != LinkStatus.ACTIVE) revert LinkNotActive();
        if (link.expiresAt != 0 && block.timestamp > link.expiresAt) revert LinkExpired();
        if (link.maxUses != 0 && link.uses >= link.maxUses) revert LinkAlreadyUsed();
        // Pinned at creation: even a compromised relayer cannot place the link's
        // orders in another currency.
        if (currency != link.currency) revert InvalidCurrency();

        fixedAmount = link.amount;
        // A fixed-amount link must match EXACTLY. A variable link (amount == 0)
        // is bounded by the merchant's per-tx cap in validateOrder.
        if (fixedAmount != 0 && total != uint256(fixedAmount)) revert LinkAmountMismatch();

        unchecked {
            link.uses++;
        }
        merchant = link.owner;
    }
}
