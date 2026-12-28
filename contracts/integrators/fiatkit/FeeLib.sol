// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import { FeeTypes } from "./FeeTypes.sol";

/**
 * @title FeeLib
 * @notice Platform fee configuration and accounting for the terminal integrator.
 *
 * Collection fee: percentage of every completed BUY, accrued to `owed` before
 * the net amount is credited to the merchant's settlement bucket. Withdrawal
 * fee: fixed USDC amount per USDC or fiat withdrawal request, accrued to `owed`
 * before the net amount is transferred or used to fund the SELL order.
 *
 * The solvency invariant is `usdc.balanceOf(integrator) >= totalOwed + owed`.
 * The library is reached by DELEGATECALL, so `feeCfg` storage and emitted
 * events resolve in the integrator.
 */
library FeeLib {
    using SafeERC20 for IERC20;

    uint256 internal constant BPS = 10_000;
    uint256 internal constant MAX_COLLECTION_FEE_BPS = 500;
    uint256 internal constant MAX_WITHDRAWAL_FEE = 100_000_000;

    error InvalidFeeConfig();
    error BelowMinWithdrawal();
    error NotFeeRecipient();
    error NothingToWithdraw();

    event PlatformFeeAccrued(uint256 indexed orderId, address indexed merchant, uint256 fee);
    event WithdrawalFeeCharged(address indexed merchant, uint256 fee, uint256 net);
    event PlatformFeesWithdrawn(address indexed to, uint256 amount);
    event FeeConfigUpdated(
        uint256 collectionFeeBps,
        uint256 withdrawalFeeFixed,
        uint256 minWithdrawal,
        address indexed feeRecipient
    );

    function setFees(
        FeeTypes.FeeConfig storage f,
        uint256 collectionFeeBps,
        uint256 withdrawalFeeFixed,
        uint256 minWithdrawal,
        address feeRecipient
    ) public {
        if (
            collectionFeeBps > MAX_COLLECTION_FEE_BPS ||
            withdrawalFeeFixed > MAX_WITHDRAWAL_FEE ||
            feeRecipient == address(0)
        ) revert InvalidFeeConfig();
        if (withdrawalFeeFixed > 0 && minWithdrawal <= withdrawalFeeFixed)
            revert InvalidFeeConfig();
        f.collectionFeeBps = collectionFeeBps;
        f.withdrawalFeeFixed = withdrawalFeeFixed;
        f.minWithdrawal = minWithdrawal;
        f.feeRecipient = feeRecipient;
        emit FeeConfigUpdated(collectionFeeBps, withdrawalFeeFixed, minWithdrawal, feeRecipient);
    }

    function chargeCollection(
        FeeTypes.FeeConfig storage f,
        uint256 orderId,
        address merchant,
        uint256 amount
    ) public returns (uint256 net) {
        uint256 fee = (amount * f.collectionFeeBps) / BPS;
        if (fee > 0) {
            f.owed += fee;
            emit PlatformFeeAccrued(orderId, merchant, fee);
        }
        net = amount - fee;
    }

    function chargeWithdrawal(
        FeeTypes.FeeConfig storage f,
        address merchant,
        uint256 amount
    ) public returns (uint256 net) {
        if (amount < f.minWithdrawal) revert BelowMinWithdrawal();
        uint256 fee = f.withdrawalFeeFixed;
        if (fee > 0) {
            f.owed += fee;
            net = amount - fee;
            emit WithdrawalFeeCharged(merchant, fee, net);
        } else {
            net = amount;
        }
    }

    function withdrawOwed(
        FeeTypes.FeeConfig storage f,
        IERC20 usdc,
        address caller
    ) public returns (uint256 amount) {
        if (caller != f.feeRecipient) revert NotFeeRecipient();
        amount = f.owed;
        if (amount == 0) revert NothingToWithdraw();
        f.owed = 0;
        usdc.safeTransfer(caller, amount);
        emit PlatformFeesWithdrawn(caller, amount);
    }
}
