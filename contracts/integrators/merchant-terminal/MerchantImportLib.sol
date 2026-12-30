// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import { MerchantTypes } from "./MerchantTypes.sol";

/**
 * @title MerchantImportLib
 * @notice Carries a merchant's registration over from a PREVIOUS integrator, so
 *         a contract upgrade never makes merchants register again.
 *
 * WHY
 * Every upgrade deploys a fresh integrator with an empty registry. Without this,
 * every merchant had to register again — and a merchant FROZEN on the old
 * contract could simply register fresh on the new one and walk out of the
 * freeze. Here the new integrator reads the merchant's record from the previous
 * integrators (newest first) and copies it, INCLUDING the frozen flag.
 *
 * WHAT IS COPIED
 *   shop name, currency, encrypted payout handle, business sector, frozen flag.
 * NOT copied: balances (funds stay on the old contract and are withdrawn there),
 * daily counters, the merchant's own daily limit, in-flight withdrawals. Links are
 * looked up one by one instead (PaymentLinksLib). A frozen merchant's `frozenAt`
 * restarts at import time, so the escheat window on the new contract is
 * measured from when it first knew about them.
 *
 * WHICH FREEZE COUNTS (V4)
 * Support freezes on the version that is in use, also a shop whose record is still on
 * an older one. So a shop arrives frozen if the version its record comes from has it
 * frozen, or ANY NEWER one. An older version's freeze does not count: a newer one has
 * lifted it. (It does if the newer record cannot be taken over, see _isCurrencyCode.) An
 * address that is registered nowhere keeps a freeze too. Once a merchant is registered
 * here, only this contract's own switch counts.
 *
 * TRUST
 * The previous addresses are fixed when the integrator is created (see its
 * constructor) and are OUR OWN earlier deployments. Reads are raw
 * staticcalls that never revert this call: a contract that reverts or returns
 * something unexpected is simply skipped. One exception: if it says the merchant IS
 * registered there, but the record cannot be read, the call reverts
 * (UnreadableRecord) and can be tried again.
 *
 * VERSION TOLERANCE
 * `merchants(address)` is decoded as its leading six fields, which have the
 * same shape on every integrator version. The business sector exists only on
 * newer versions; on the oldest one `getMerchantInfo` returns five values, so
 * the sixth word is garbage. The sector is therefore validated with the same
 * rule registration uses, and replaced with "Unspecified" when it fails — the
 * merchant can correct it later with updateProfile.
 *
 * Reached by DELEGATECALL (public functions), so every storage reference is
 * the integrator's and events are emitted from the integrator's address.
 */
library MerchantImportLib {
    /// @notice A merchant's record was copied from a previous integrator. `frozen`: whether
    ///         the merchant is frozen here now, whoever froze them.
    event MerchantImported(address indexed merchant, address indexed fromIntegrator, bool frozen);

    event PreviousIntegratorsSet(address[] previous);

    /// @dev The integrator's own event, for a freeze taken over without a record.
    event MerchantFrozen(address indexed merchant);

    error InvalidAddress();
    /// @notice `previous` has a record of this merchant, but it could not be read.
    error UnreadableRecord(address previous);

    bytes32 internal constant UNSPECIFIED_SECTOR = bytes32("Unspecified");

    /// @notice Store the previous integrators, newest first: at most 5, each one a
    ///         contract. Only the integrator's constructor calls this. The list can
    ///         never change afterwards, so a mistyped address has to fail here.
    function setPrevious(address[] storage previous, address[] calldata list) public {
        if (list.length > 5) revert InvalidAddress();
        for (uint256 i = 0; i < list.length; i++) {
            // 23 bytes: a normal wallet that has delegated itself (EIP-7702).
            if (list[i].code.length <= 23) revert InvalidAddress();
            previous.push(list[i]);
        }
        emit PreviousIntegratorsSet(list);
    }

    /**
     * @notice Copy `merchant` from the newest previous integrator that has them.
     * @return imported true if a record was copied; false if the merchant is
     *         already registered here or on none of `previous`.
     */
    function importFrom(
        mapping(address => MerchantTypes.Merchant) storage merchants,
        mapping(address => bool) storage registered,
        address[] storage previous,
        address merchant
    ) public returns (bool imported) {
        if (registered[merchant]) return false;
        MerchantTypes.Merchant storage m = merchants[merchant];
        uint256 n = previous.length;
        bool frozen; // on the version the record comes from, or on a newer one
        for (uint256 i = 0; i < n; i++) {
            address prev = previous[i];
            (bool ok, bytes memory ret) = prev.staticcall(
                abi.encodeWithSignature("merchants(address)", merchant)
            );
            if (!ok || ret.length < 6 * 32) {
                if (_isRegisteredOn(prev, merchant)) revert UnreadableRecord(prev);
                continue;
            }
            // The freeze first, and raw: it counts even if the shop is not registered
            // there, and an answer that is no record must not revert this call.
            uint256 flag;
            assembly {
                flag := mload(add(ret, 192)) // 32 (length) + 5 * 32
            }
            if (flag == 1) frozen = true;
            if (!_isRegisteredOn(prev, merchant)) continue;

            (, bytes memory encPayoutId, string memory shopName, bytes32 currency, , ) = abi.decode(
                ret,
                (address, bytes, string, bytes32, uint256, bool)
            );

            // PR #108 review: carried-over currencies are re-checked against the
            // uppercase A-Z rule. "inr" is fixed by uppercasing; a code that is
            // still invalid ("US$") is NOT carried over — currency can't be
            // edited later, so the merchant registers fresh with a valid one.
            // Except when frozen: that record is imported as-is so a freeze can
            // never be escaped by re-registering.
            currency = _upper(currency);
            if (!frozen && !_isCurrencyCode(currency)) continue;

            m.merchantAddr = merchant;
            m.encPayoutId = encPayoutId;
            m.shopName = shopName;
            m.currency = currency;
            m.businessSector = _sectorOn(prev, merchant);
            if (frozen) _freeze(m);
            registered[merchant] = true;
            emit MerchantImported(merchant, prev, m.isFrozen);
            return true;
        }
        // Registered nowhere, but frozen all the same: signing up here is no way out.
        if (frozen && _freeze(m)) emit MerchantFrozen(merchant);
        return false;
    }

    /// @dev Freezes `m` unless it is frozen here already: the 90 days of a running
    ///      freeze never start again.
    function _freeze(MerchantTypes.Merchant storage m) private returns (bool changed) {
        if (m.isFrozen) return false;
        m.isFrozen = true;
        m.frozenAt = block.timestamp;
        return true;
    }

    /// @dev Lowercase a-z → A-Z, so a record imported from an integrator that
    ///      predates the uppercase rule ("inr") lands as "INR" and gets INR's
    ///      hold for a withdrawal that comes back. Anything else is left as it was.
    function _upper(bytes32 c) private pure returns (bytes32 out) {
        bytes memory b = abi.encodePacked(c);
        for (uint256 i = 0; i < 32; i++) {
            if (b[i] >= 0x61 && b[i] <= 0x7a) b[i] = bytes1(uint8(b[i]) - 32);
        }
        out = bytes32(b);
    }

    /// @dev Non-empty, left-aligned uppercase A-Z, zero-padded — the rule
    ///      registration applies (same as PaymentLinksLib._isCurrencyCode).
    function _isCurrencyCode(bytes32 c) private pure returns (bool) {
        if (c == bytes32(0)) return false;
        bool seenNul = false;
        for (uint256 i = 0; i < 32; i++) {
            bytes1 x = c[i];
            if (x == 0) seenNul = true;
            else if (seenNul || x < 0x41 || x > 0x5A) return false;
        }
        return true;
    }

    function _isRegisteredOn(address prev, address merchant) private view returns (bool) {
        (bool ok, bytes memory ret) = prev.staticcall(
            abi.encodeWithSignature("registered(address)", merchant)
        );
        // Exactly one word holding 1 — anything else (no code, revert, junk)
        // counts as "not registered there".
        return ok && ret.length == 32 && uint256(bytes32(ret)) == 1;
    }

    /// @dev The sector from getMerchantInfo's sixth word, if it is a valid label.
    ///      Read raw rather than abi-decoded: on the oldest version there is no
    ///      sixth value and a strict decode could revert the whole call.
    function _sectorOn(address prev, address merchant) private view returns (bytes32 sector) {
        (bool ok, bytes memory ret) = prev.staticcall(
            abi.encodeWithSignature("getMerchantInfo(address)", merchant)
        );
        if (ok && ret.length >= 6 * 32) {
            assembly {
                sector := mload(add(ret, 192)) // 32 (length) + 5 * 32
            }
            if (_isLabel(sector)) return sector;
        }
        return UNSPECIFIED_SECTOR;
    }

    /// @dev Registration's own rule for a bytes32 label (non-empty, left-aligned,
    ///      nothing after the first NUL) plus printable bytes. Offsets and
    ///      lengths — what the garbage word actually is — always fail it.
    function _isLabel(bytes32 b) private pure returns (bool) {
        if (b == bytes32(0) || b[0] == 0) return false;
        bool seenNul = false;
        for (uint256 i = 0; i < 32; i++) {
            bytes1 c = b[i];
            if (c == 0) {
                seenNul = true;
            } else if (seenNul || uint8(c) < 0x20 || uint8(c) == 0x7f) {
                return false;
            }
        }
        return true;
    }
}
