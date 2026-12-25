// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { MockDiamond } from "./MockDiamond.sol";
import { IP2PIntegrator } from "../interfaces/IP2PIntegrator.sol";

/// @dev Model a completed BUY with inconsistent reporting or a missing callback, and a
///      small-order threshold that cannot be read.
contract MockKontigoDiamond is MockDiamond {
    using SafeERC20 for IERC20;

    enum ThresholdFault {
        None,
        Reverts,
        ReturnsNothing
    }
    ThresholdFault public thresholdFault;
    error FunctionNotFound();

    constructor(address token) MockDiamond(token) {}

    function setThresholdFault(ThresholdFault fault) external {
        thresholdFault = fault;
    }

    function getSmallOrderThreshold(bytes32 currency) external view override returns (uint256) {
        if (thresholdFault == ThresholdFault.Reverts) revert FunctionNotFound();
        if (thresholdFault == ThresholdFault.ReturnsNothing) {
            assembly ("memory-safe") {
                return(0, 0)
            }
        }
        return smallOrderThresholdOf[currency];
    }

    function completeWithReport(
        uint256 id,
        uint256 reported,
        uint256 sentToWallet,
        bool notify
    ) external {
        Order storage order = orders[id];
        if (order.completed) revert OrderStatusInvalid();
        order.completed = true;
        if (sentToWallet != 0) usdc.safeTransfer(order.recipientAddr, sentToWallet);
        uint256 diverted = order.amount - sentToWallet;
        if (diverted != 0) usdc.safeTransfer(order.integrator, diverted);
        order.amount = reported;
        if (notify) {
            try
                IP2PIntegrator(order.integrator).onOrderComplete(
                    id,
                    order.user,
                    reported,
                    order.recipientAddr
                )
            {
                // As in MockDiamond, completion stands even if the callback fails.
            } catch (bytes memory reason) {
                emit MockIntegratorCallbackFailed(id, order.integrator, reason);
            }
        }
        emit MockOrderCompleted(id);
    }

    function correctAmount(uint256 id, uint256 amount) external {
        orders[id].amount = amount;
    }

    function setReportedUser(uint256 id, address user) external {
        orders[id].user = user;
    }

    function setReportedIntegrator(uint256 id, address integrator) external {
        orders[id].integrator = integrator;
    }

    function setReportedRecipient(uint256 id, address recipient) external {
        orders[id].recipientAddr = recipient;
    }
}
