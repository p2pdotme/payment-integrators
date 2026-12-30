// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import { MerchantTypes } from "./MerchantTypes.sol";
import { IReputationManager, IReputationManagerGetter } from "../../interfaces/IReputationManager.sol";

/**
 * @title MerchantRegistryLib
 * @notice Currency packing and registration validation, extracted from
 *         `MerchantTerminalIntegrator` into an external (delegatecall) library.
 *
 * WHY THIS IS A LIBRARY, NOT INLINE CODE
 * Same reason as PaymentLinksLib, one step further along. The integrator sat at
 * 24,515 of the 24,576-byte EIP-170 ceiling — 61 bytes of headroom — and
 * hardhat.config.ts already recorded the prediction that "the next change to
 * this contract will hit the ceiling again". It did: adding the merchant→links
 * index put it 533 bytes over, and lowering the optimizer to `runs: 1` still
 * left it 258 over while raising gas on every function in the contract.
 *
 * So the pure, self-contained parts of registration moved out here. They were
 * good candidates because they touch NO custody state: two `pure` codecs and
 * one `pure` validator. The withdrawal and fund-helper sections were the larger
 * prize (~44% of the contract), but they are audited custody code: of those, only
 * the bucket helpers have moved (SettlementLib).
 *
 * Because these are `public` library functions they are reached by DELEGATECALL,
 * so behaviour is identical and only the code's location changes.
 */
library MerchantRegistryLib {
    error InvalidCurrency();
    error BusinessSectorRequired();
    error LimitOutOfBounds();
    error InvalidLockPeriod();
    error InvalidMerchant();
    error UserBlacklisted(address user);

    event PerTxCapSet(bytes32 indexed currency, uint256 cap);
    /// @dev limit 0 = cleared: the merchant follows the global `dailyLimit`.
    event MerchantDailyLimitSet(address indexed merchant, uint256 limit);
    /// @dev The ceiling every merchant's own daily limit must stay under.
    event MerchantDailyCeilingSet(uint256 ceiling);
    event LimitBoundsSet(uint256 minDaily, uint256 maxDaily, uint256 minCap, uint256 maxCap);
    event LockPeriodSet(bytes32 indexed currency, uint256 period);

    // ─── Merchant limits and their range (PR #108 review #4) ──────────
    //
    // The Safe sets a [min, max] range (setBounds, setMerchantCeiling) and the
    // limits that apply to every merchant (setPerTxCap, checkDailyLimit). A MANAGER
    // sets one merchant's own daily limit inside the range (setMerchantDailyLimit).
    // Who may call what is checked in the integrator; this code is here rather than
    // there for size only.

    /// @dev Per-tx cap when no override is set: India 50 USDC, elsewhere 100.
    uint256 internal constant PER_TX_CAP_INR = 50 * 1e6;
    uint256 internal constant PER_TX_CAP_DEFAULT = 100 * 1e6;

    /// @notice The per-tx cap for `currency`: the override if set, else the
    ///         default — always pulled inside [minCap, maxCap], so narrowing the
    ///         range takes effect at once for defaults and existing overrides.
    function perTxCap(
        mapping(bytes32 => uint256) storage overrides,
        MerchantTypes.LimitBounds storage b,
        bytes32 currency
    ) public view returns (uint256) {
        return capOf(overrides, b, currency);
    }

    /// @dev perTxCap for other libraries: internal, so they need no link to this one.
    function capOf(
        mapping(bytes32 => uint256) storage overrides,
        MerchantTypes.LimitBounds storage b,
        bytes32 currency
    ) internal view returns (uint256 cap) {
        cap = overrides[currency];
        if (cap == 0) cap = currency == bytes32("INR") ? PER_TX_CAP_INR : PER_TX_CAP_DEFAULT;
        if (cap > b.maxCap) cap = b.maxCap;
        if (cap < b.minCap) cap = b.minCap;
    }

    /// @notice Set (cap > 0) or clear (cap = 0) a currency's per-tx cap. A set
    ///         cap must be inside [minCap, maxCap].
    function setPerTxCap(
        mapping(bytes32 => uint256) storage overrides,
        MerchantTypes.LimitBounds storage b,
        bytes32 currency,
        uint256 cap
    ) public {
        _checkCurrency(currency);
        if (cap != 0 && (cap < b.minCap || cap > b.maxCap)) revert LimitOutOfBounds();
        overrides[currency] = cap;
        emit PerTxCapSet(currency, cap);
    }

    /// @notice Set (period > 0) or clear (0) a currency's own hold, in seconds. A set
    ///         period must be inside [min, max].
    function setLockPeriod(
        mapping(bytes32 => uint256) storage overrides,
        bytes32 currency,
        uint256 period,
        uint256 min,
        uint256 max
    ) public {
        _checkCurrency(currency);
        if (period != 0 && (period < min || period > max)) revert InvalidLockPeriod();
        overrides[currency] = period;
        emit LockPeriodSet(currency, period);
    }

    /// @notice Reverts unless `limit` is inside [minDaily, maxDaily]. minDaily is
    ///         at least 1, so a 0 limit (which would block every order) never passes.
    function checkDailyLimit(MerchantTypes.LimitBounds storage b, uint256 limit) public view {
        if (limit < b.minDaily || limit > b.maxDaily) revert LimitOutOfBounds();
    }

    /// @notice Give one merchant their own daily order limit (limit > 0), or
    ///         clear it (0) so they follow the global `dailyLimit` again. A set
    ///         limit must be inside [minDaily, ceiling]: a MANAGER can move a
    ///         merchant's limit but never past the ceiling the Safe set.
    /// @param ceiling The per-merchant ceiling (`merchantDailyCeiling`), its OWN
    ///        maximum, apart from `maxDaily` (the contract PR's review, round 3,
    ///        note 1): one merchant can be given more than the global maximum
    ///        without widening the global limit's range.
    function setMerchantDailyLimit(
        mapping(address => uint256) storage overrides,
        MerchantTypes.LimitBounds storage b,
        uint256 ceiling,
        address merchant,
        uint256 limit
    ) public {
        if (merchant == address(0)) revert InvalidMerchant();
        if (limit != 0 && (limit < b.minDaily || limit > ceiling)) revert LimitOutOfBounds();
        overrides[merchant] = limit;
        emit MerchantDailyLimitSet(merchant, limit);
    }

    /// @notice `merchant`'s daily order limit: their own if one is set, else the
    ///         global limit. An own limit is pulled inside [minDaily, ceiling] on
    ///         read, so the Safe lowering the ceiling in an emergency (or raising
    ///         minDaily) takes effect at once for every merchant.
    function dailyLimitOf(
        mapping(address => uint256) storage overrides,
        MerchantTypes.LimitBounds storage b,
        uint256 ceiling,
        address merchant,
        uint256 globalLimit
    ) public view returns (uint256 limit) {
        limit = overrides[merchant];
        if (limit == 0) return globalLimit;
        if (limit > ceiling) limit = ceiling;
        if (limit < b.minDaily) limit = b.minDaily;
    }

    /// @notice Validate a new per-merchant ceiling and return it (the caller
    ///         stores it). Never below minDaily.
    function setMerchantCeiling(
        MerchantTypes.LimitBounds storage b,
        uint256 ceiling
    ) public returns (uint256) {
        if (ceiling < b.minDaily || ceiling > type(uint64).max) revert LimitOutOfBounds();
        emit MerchantDailyCeilingSet(ceiling);
        return ceiling;
    }

    /// @notice Set the range, and return `dailyLimit` pulled inside it (the
    ///         caller stores it if it changed).
    function setBounds(
        MerchantTypes.LimitBounds storage b,
        uint256 minDaily,
        uint256 maxDaily,
        uint256 minCap,
        uint256 maxCap,
        uint256 dailyLimit
    ) public returns (uint256) {
        if (
            minDaily == 0 ||
            minDaily > maxDaily ||
            maxDaily > type(uint64).max ||
            minCap == 0 ||
            minCap > maxCap ||
            maxCap > type(uint64).max
        ) revert LimitOutOfBounds();
        b.minDaily = uint64(minDaily);
        b.maxDaily = uint64(maxDaily);
        b.minCap = uint64(minCap);
        b.maxCap = uint64(maxCap);
        emit LimitBoundsSet(minDaily, maxDaily, minCap, maxCap);
        if (dailyLimit > maxDaily) return maxDaily;
        if (dailyLimit < minDaily) return minDaily;
        return dailyLimit;
    }

    /**
     * @notice Pack a currency code string ("INR") into the bytes32 the Diamond
     *         uses. Reverts on empty / >31 chars.
     */
    function toCurrency(string memory code) public pure returns (bytes32 out) {
        bytes memory b = bytes(code);
        if (b.length == 0 || b.length > 31) revert InvalidCurrency();
        // Reject interior NUL bytes so the value always round-trips through
        // fromCurrency (which truncates at the first NUL). Otherwise "IN\0R"
        // would store distinctly yet display as "IN", and two merchants could
        // register codes that render identically but route to different circles.
        for (uint256 i = 0; i < b.length; i++) {
            if (b[i] == 0) revert InvalidCurrency();
        }
        assembly {
            out := mload(add(b, 32))
        }
    }

    /// @notice Unpack a bytes32 currency back to its readable code string.
    function fromCurrency(bytes32 cur) public pure returns (string memory) {
        uint256 len = 0;
        while (len < 32 && cur[len] != 0) {
            len++;
        }
        bytes memory out = new bytes(len);
        for (uint256 i = 0; i < len; i++) {
            out[i] = cur[i];
        }
        return string(out);
    }

    /**
     * @notice Validate the fields a registration supplies, or revert.
     *
     * @dev Pure: it reads and writes no state. The caller does the storage
     *      writes, so nothing about custody or accounting moves out of the
     *      integrator.
     *
     *      Currency bytes must be uppercase A-Z (ISO-4217 style): see _checkCurrency.
     *
     *      AUDIT (MED), preserved verbatim from the inline version: enforce
     *      CANONICAL bytes32 form on BOTH entry points — left-aligned code,
     *      zero-padded, no non-zero byte after the first NUL. `toCurrency`
     *      already guarantees this; without the same check here,
     *      `registerMerchantRaw` could smuggle "INR\0<junk>": it displays as
     *      "INR" via fromCurrency but fails the `== bytes32("INR")` compare in
     *      perTxCap and has no setLockPeriod("INR") override. Sales follow the
     *      currency of the payment, but a withdrawal that comes back is held by the
     *      registered one, so it still has to be the real code.
     *
     *      NOTE what is NOT checked here: `encPayoutId` being non-empty. It used
     *      to be required at registration. It is now optional — see
     *      `MerchantTerminalIntegrator.withdrawFiat`, which requires it at the
     *      point the money actually needs somewhere to land.
     */
    function validateRegistration(bytes32 currency, bytes32 businessSector) public pure {
        _checkCurrency(currency);
        validateSector(businessSector);
    }

    /// @dev Reverts unless `currency` is a code in canonical form: capital letters A-Z
    ///      from the left, then zeros. The same rule for a registration, a cap and a
    ///      hold, so a setting can never miss the merchants it is meant for.
    function _checkCurrency(bytes32 currency) private pure {
        if (currency == bytes32(0)) revert InvalidCurrency();

        bool seenNul = false;
        for (uint256 i = 0; i < 32; i++) {
            bytes1 c = currency[i];
            if (c == 0) {
                seenNul = true;
            } else if (seenNul || c < 0x41 || c > 0x5A) {
                // Uppercase A-Z only (audit 2026-09 L-2). "inr" used to register
                // as its own currency, distinct from "INR" — and perTxCap's
                // == bytes32("INR") compare then fell through to the 100 USDC
                // default instead of INR's 50.
                revert InvalidCurrency();
            }
        }
    }

    /**
     * @notice Write a merchant's profile — payout handle, shop name, sector —
     *         for registration and profile edits, after the integrator has
     *         checked who may and validated the fields.
     * @param keepEmptyPayout True for a profile edit: an empty handle keeps the
     *        current one (a handle, once set, can never be blanked). False at
     *        registration, where the handle is optional and stored as given.
     * @dev Here rather than in the integrator for size only: the bytes/string
     *      storage copy is one of its larger routines and these are its only two
     *      callers. Reached by DELEGATECALL, so it writes the integrator's own
     *      `merchants[...]` record exactly as the inline code did. No funds and
     *      no checks move — only these three assignments.
     */
    function writeProfile(
        MerchantTypes.Merchant storage m,
        bytes calldata encPayoutId,
        string calldata shopName,
        bytes32 businessSector,
        bool keepEmptyPayout
    ) public {
        if (!keepEmptyPayout || encPayoutId.length != 0) m.encPayoutId = encPayoutId;
        m.shopName = shopName;
        m.businessSector = businessSector;
    }

    /**
     * @notice The business-sector rule, shared by registration and profile edits.
     * @dev Required, and canonical-form checked for the same reason the currency
     *      is: "Retail" followed by a NUL and junk renders as "Retail" via
     *      fromCurrency while comparing unequal to bytes32("Retail"), so two
     *      merchants could hold sectors that look identical and are not.
     *
     *      bytes32, not string: a dynamic string measured ~550 bytes of bytecode
     *      across the storage write, the generated getter and the event, on a
     *      contract that had 61 bytes of headroom. 31 characters covers every
     *      real label, and fromCurrency already decodes it for display.
     */
    function validateSector(bytes32 businessSector) public pure {
        if (businessSector == bytes32(0)) revert BusinessSectorRequired();
        bool sectorNul = false;
        for (uint256 i = 0; i < 32; i++) {
            if (businessSector[i] == 0) {
                sectorNul = true;
            } else if (sectorNul) {
                revert BusinessSectorRequired();
            }
        }
    }

    /// @dev p2p.me's user blacklist, for `validateOrder`. The Diamond checks
    ///      it before a consumer BUY but skips it for integrator orders ("the
    ///      integrator owns those checks via validateOrder",
    ///      OrderFlowFacet.placeOrderForB2B), so without this a wallet p2p.me
    ///      has blacklisted could keep buying through the integrator. It reads
    ///      the record the Diamond reads (libOrderProcessorFacet.isUserBlacklisted),
    ///      live, so a blacklisting or a lift on p2p.me applies from the next
    ///      order. Here rather than inline for the integrator's EIP-170 ceiling.
    ///
    ///      `user` is order.user: the merchant for a POS sale, the merchant's
    ///      proxy for a link order. Both it and `merchant` are checked.
    ///
    ///      A Diamond without the getter (Base Sepolia today) or with no
    ///      ReputationManager set has no blacklist to apply: skipped. The catch
    ///      cannot be forced by starving the getter of gas: it needs a few
    ///      thousand, and the 1/64 left after it could not pay for the
    ///      placement that follows. A ReputationManager that is set but does
    ///      not answer stops the order, as it stops p2p.me's own BUYs.
    function revertIfBlacklisted(address diamond, address user, address merchant) public view {
        address rm;
        try IReputationManagerGetter(diamond).getReputationManager() returns (address r) {
            rm = r;
        } catch {
            return;
        }
        if (rm == address(0)) return;
        if (IReputationManager(rm).rmusers(user).isBlacklisted) revert UserBlacklisted(user);
        if (merchant != user && IReputationManager(rm).rmusers(merchant).isBlacklisted) {
            revert UserBlacklisted(merchant);
        }
    }
}
