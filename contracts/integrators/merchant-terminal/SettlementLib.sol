// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import { MerchantTypes } from "./MerchantTypes.sol";
import { IOrderFlow } from "../../interfaces/IOrderFlow.sol";

/**
 * @title SettlementLib
 * @notice The settlement-bucket fund helpers, extracted from
 *         MerchantTerminalIntegrator into an external (delegatecall) library.
 *
 * WHY THIS MOVED
 * hardhat.config.ts named this exact refactor as the structural answer to the
 * integrator's EIP-170 problem: "move the withdrawal / fund-helper sections into
 * their own library". The integrator had 61 bytes of headroom and the two
 * requested features (a merchant->links index, a required business sector) need
 * roughly 700 more.
 *
 * Two earlier attempts are recorded so nobody retries them. Lowering the
 * optimizer to runs: 1 left it 258 bytes over while raising gas on every
 * function in the contract. Moving the merchant VIEW functions out made it WORSE
 * by 330 bytes: they return bytes, string and dynamic arrays, and encoding those
 * across a delegatecall boundary costs more than reading them inline. The
 * helpers here are the right shape for the opposite reason — simple value
 * arguments, and nothing dynamic crossing the boundary.
 *
 * WHAT DID NOT MOVE, AND WHY
 * totalOwed. Solidity cannot pass a uint256 storage pointer to a plain state
 * variable, and wrapping it in a struct to make it passable would relocate the
 * one number the solvency invariant is written against. So creditBucket RETURNS
 * what it credited and the integrator adds it to totalOwed itself: the global
 * accounting stays in the contract that owns it, and this library changes only
 * the bucket array.
 *
 * Because these are public library functions they are reached by DELEGATECALL,
 * so every storage reference resolves in the INTEGRATOR's storage.
 *
 * THE LIST OF BUCKETS (V4)
 * Every sale is recorded inside the Diamond's completion call, so a credit has to be
 * cheap and may never fail, and it must not touch money that was credited before:
 *   1. unlock times sit on a grid of about 1/64 of the hold (the integrator's
 *      _unlockAt), so sales close together share a bucket and one length of hold
 *      needs at most 65 locked ones. A merchant who sells in several currencies has
 *      one such set per different length, not per currency: with two lengths (15
 *      days for INR, 36 hours for all others) at most 130;
 *   2. a new sale reuses a bucket whose money is already free, after moving that
 *      money into another free bucket. So a credit reads one storage slot per
 *      bucket, changes at most two buckets and deletes nothing;
 *   3. withdrawals clean up (_compact), in the merchant's own transaction;
 *   4. only four or more lengths of hold at the same time, or changing the hold again
 *      and again, can still fill the list. Even then a credit is not refused: the
 *      amount joins a locked bucket (_joinLater).
 */
library SettlementLib {
    error InsufficientAvailableBalance();

    /// @dev Cap on a merchant's LOCKED buckets, which bounds every loop here. One
    ///      bucket of free money may come on top.
    uint256 internal constant MAX_BUCKETS = 256;

    /// @dev "No such bucket".
    uint256 private constant NONE = type(uint256).max;

    /// @dev What the integrator needs from the Diamond's order record. The full
    ///      record is large, and decoding it in the integrator cost more bytes than
    ///      this call: `orderFacts` decodes it here and returns six plain values.
    struct OrderFacts {
        uint256 amount;
        uint256 placedTimestamp;
        address recipientAddr;
        uint8 status;
        uint8 disputeStatus;
        uint8 disputeRaisedBy;
    }

    /// @notice The Diamond's own record of `orderId`, reduced to OrderFacts.
    function orderFacts(address diamond, uint256 orderId) public view returns (OrderFacts memory) {
        IOrderFlow.OrderView memory o = IOrderFlow(diamond).getOrdersById(orderId);
        return
            OrderFacts({
                amount: o.amount,
                placedTimestamp: o.placedTimestamp,
                recipientAddr: o.recipientAddr,
                status: o.status,
                disputeStatus: o.disputeInfo.status,
                disputeRaisedBy: o.disputeInfo.raisedBy
            });
    }

    /// @notice Record `amount` for the merchant, free after `unlockTimestamp`.
    ///         Refuses nothing and drops nothing. Returns what it credited, for the
    ///         caller's `totalOwed`.
    /// @dev Money never crosses the locked/free line, in either direction: free
    ///      money is not locked again, and locked money is never free early.
    function creditBucket(
        MerchantTypes.Merchant storage m,
        uint256 amount,
        uint256 unlockTimestamp
    ) public returns (uint256 credited) {
        if (amount == 0) return 0;
        MerchantTypes.SettlementBucket[] storage b = m.buckets;
        uint256 len = b.length;

        // Only the unlock times are read here: one storage slot per bucket.
        uint256 free = NONE; // the first bucket whose money is free
        uint256 spare = NONE; // the last one, if there are two or more
        for (uint256 i = 0; i < len; i++) {
            uint256 ts = b[i].unlockTimestamp;
            if (ts == unlockTimestamp) {
                b[i].amount += amount;
                return amount;
            }
            if (ts < block.timestamp) {
                if (free == NONE) free = i;
                else spare = i;
            }
        }

        if (unlockTimestamp < block.timestamp) {
            // Free at once: it joins the free money.
            if (free != NONE) {
                b[free].amount += amount;
                return amount;
            }
        } else if (spare != NONE) {
            // Two free buckets become one, and the other takes the sale.
            b[free].amount += b[spare].amount;
            b[spare].amount = amount;
            b[spare].unlockTimestamp = unlockTimestamp;
            return amount;
        } else if (len >= MAX_BUCKETS) {
            _joinLater(b, amount, unlockTimestamp);
            return amount;
        }
        b.push(
            MerchantTypes.SettlementBucket({ amount: amount, unlockTimestamp: unlockTimestamp })
        );
        return amount;
    }

    /// @dev The list is full (see the header, 4). `amount` joins the nearest bucket
    ///      that unlocks later: it waits longer, and nobody else's money moves. If it
    ///      would unlock last of all, it joins the last bucket, which takes over its
    ///      time: the money in that one bucket then waits as long as the new amount.
    function _joinLater(
        MerchantTypes.SettlementBucket[] storage b,
        uint256 amount,
        uint256 unlockTimestamp
    ) private {
        uint256 len = b.length;
        uint256 host = NONE; // the nearest bucket that unlocks later
        uint256 last = 0; // the one that unlocks last of all
        for (uint256 i = 0; i < len; i++) {
            uint256 ts = b[i].unlockTimestamp;
            if (ts > unlockTimestamp && (host == NONE || ts < b[host].unlockTimestamp)) host = i;
            if (ts > b[last].unlockTimestamp) last = i;
        }
        if (host == NONE) {
            host = last;
            b[host].unlockTimestamp = unlockTimestamp;
        }
        b[host].amount += amount;
    }

    /// @dev Pours all free money into one bucket and drops every other free or empty
    ///      one. The gap a dropped bucket leaves is filled with the last one, so the
    ///      list is in NO particular order.
    /// @return free Where the free money is, or NONE if there is none.
    function _compact(MerchantTypes.Merchant storage m) private returns (uint256 free) {
        MerchantTypes.SettlementBucket[] storage b = m.buckets;
        free = NONE;
        uint256 i = 0;
        while (i < b.length) {
            uint256 amount = b[i].amount;
            if (amount != 0) {
                if (b[i].unlockTimestamp >= block.timestamp) {
                    i++; // still locked: stays as it is
                    continue;
                }
                if (free == NONE) {
                    free = i++; // the first free bucket collects the others
                    continue;
                }
                b[free].amount += amount;
            }
            uint256 end = b.length - 1;
            if (i != end) b[i] = b[end];
            b.pop();
        }
    }

    /**
     * @notice Take `amount` out of a merchant's free money.
     * @dev Reverts `InsufficientAvailableBalance` if there is not enough. Cleans up
     *      the list first, so it is short again for the sales that follow.
     *
     *      Does not touch `totalOwed` — see this file's header. The caller
     *      decrements it after this returns, which is safe because a shortfall
     *      reverts here.
     */
    function deductUnlocked(MerchantTypes.Merchant storage m, uint256 amount) public {
        uint256 free = _compact(m);
        uint256 available = free == NONE ? 0 : m.buckets[free].amount;
        if (available < amount) revert InsufficientAvailableBalance();
        if (free != NONE) m.buckets[free].amount = available - amount;
    }

    /// @notice Empty the merchant's list, locked and free (adminEscheat).
    /// @return amount Everything that was in it.
    function takeAll(MerchantTypes.Merchant storage m) public returns (uint256 amount) {
        uint256 len = m.buckets.length;
        for (uint256 i = 0; i < len; i++) amount += m.buckets[i].amount;
        delete m.buckets;
    }
}
