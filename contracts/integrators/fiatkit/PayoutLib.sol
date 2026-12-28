// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import { IOrderFlow } from "../../interfaces/IOrderFlow.sol";
import { UserProxy } from "../../base/UserProxy.sol";
import { MerchantTypes } from "../merchant-terminal/MerchantTypes.sol";

interface IPayoutTerminal {
    function isOwner(address who) external view returns (bool);
    function usdc() external view returns (IERC20);
    function diamond() external view returns (address);
    function proxyAddress(address user) external view returns (address);
}

/**
 * @title PayoutLib
 * @notice Second step of a fiat withdrawal (SELL): tops up the protocol
 *         offramp fee from the merchant's own unlocked buckets when the
 *         Diamond's actualUsdtAmount exceeds the escrowed principal, then
 *         delivers the encrypted payout payload through the merchant proxy.
 *
 * Extracted from the integrator to keep it under the EIP-170 limit. Runs by
 * DELEGATECALL so storage and emitted events resolve in the integrator. The
 * integrator decrements totalOwed by the returned `feeDebited`.
 */
library PayoutLib {
    using SafeERC20 for IERC20;

    uint8 internal constant STATUS_ACCEPTED = 1;
    uint8 internal constant STATUS_PAID = 2;
    uint8 internal constant STATUS_COMPLETED = 3;
    uint8 internal constant STATUS_CANCELLED = 4;

    error OnlyOwner();
    error WithdrawalNotFound();
    error WithdrawalAlreadySettled();
    error MerchantIsFrozen();
    error OfframpFeeNotReady();
    error OfframpInsufficientPool();
    error WithdrawalNotDeliverable();
    error InsufficientAvailableBalance();

    event WithdrawalUpiDelivered(uint256 indexed orderId, uint256 actualUsdtAmount);

    function deliverFiatPayout(
        mapping(uint256 => MerchantTypes.PendingWithdrawal) storage withdrawals,
        mapping(address => MerchantTypes.Merchant) storage merchants,
        uint256 orderId,
        string calldata encPayout
    ) public returns (uint256 feeDebited) {
        MerchantTypes.PendingWithdrawal storage w = withdrawals[orderId];
        if (w.merchant == address(0)) revert WithdrawalNotFound();
        if (msg.sender != w.merchant && !IPayoutTerminal(address(this)).isOwner(msg.sender))
            revert OnlyOwner();
        if (w.settled) revert WithdrawalAlreadySettled();
        if (w.upiDelivered) revert WithdrawalAlreadySettled();

        MerchantTypes.Merchant storage m = merchants[w.merchant];
        if (m.isFrozen) revert MerchantIsFrozen();

        IPayoutTerminal terminal = IPayoutTerminal(address(this));
        IERC20 usdc = terminal.usdc();
        address diamond = terminal.diamond();

        IOrderFlow.AdditionalOrderDetailsView memory aod = IOrderFlow(diamond)
            .getAdditionalOrderDetails(orderId);
        uint256 needed = aod.actualUsdtAmount;
        if (needed == 0) revert OfframpFeeNotReady();
        if (needed < w.amount) revert OfframpFeeNotReady();

        uint8 preStatus = IOrderFlow(diamond).getOrdersById(orderId).status;
        if (preStatus != STATUS_ACCEPTED) revert WithdrawalNotDeliverable();

        w.upiDelivered = true;

        address merchantProxy = terminal.proxyAddress(w.merchant);
        if (needed > w.amount) {
            uint256 topUp = needed - w.amount;
            _deductUnlocked(m, topUp);
            if (usdc.balanceOf(address(this)) < topUp) revert OfframpInsufficientPool();
            w.feeAdvanced = topUp;
            feeDebited = topUp;
            usdc.safeTransfer(merchantProxy, topUp);
        }

        bytes memory data = abi.encodeCall(IOrderFlow.setSellOrderUpi, (orderId, encPayout, 0));
        UserProxy(merchantProxy).execute(diamond, data, address(usdc), needed);

        uint8 postStatus = IOrderFlow(diamond).getOrdersById(orderId).status;
        if (postStatus == STATUS_PAID || postStatus == STATUS_COMPLETED) {
            emit WithdrawalUpiDelivered(orderId, needed);
        } else if (postStatus == STATUS_CANCELLED) {
            w.upiDelivered = false;
        } else {
            revert WithdrawalNotDeliverable();
        }
    }

    function _deductUnlocked(MerchantTypes.Merchant storage m, uint256 amount) private {
        uint256 unlocked = 0;
        uint256 len = m.buckets.length;
        for (uint256 i = 0; i < len; i++) {
            if (m.buckets[i].unlockTimestamp < block.timestamp) {
                unlocked += m.buckets[i].amount;
            }
        }
        if (unlocked < amount) revert InsufficientAvailableBalance();
        uint256 remaining = amount;
        for (uint256 i = 0; i < len && remaining > 0; i++) {
            MerchantTypes.SettlementBucket storage b = m.buckets[i];
            if (b.unlockTimestamp >= block.timestamp || b.amount == 0) continue;
            uint256 take = b.amount < remaining ? b.amount : remaining;
            b.amount -= take;
            remaining -= take;
        }
    }
}
