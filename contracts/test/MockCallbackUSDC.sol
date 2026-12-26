// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import { MockUSDC } from "./MockUSDC.sol";

/**
 * @title MockCallbackUSDC
 * @notice A USDC that makes one call of the test's choice in the middle of its next
 *         transfer, and keeps the answer. With it a test can try to enter a contract
 *         again while that contract is still moving money. Real USDC never does this.
 */
contract MockCallbackUSDC is MockUSDC {
    address public callee;
    bytes public data;
    bool public called;
    bool public succeeded;
    bytes public answer;

    /// @notice The next transfer calls `callee_` with `data_` before it moves anything.
    function callOnNextTransfer(address callee_, bytes calldata data_) external {
        callee = callee_;
        data = data_;
        called = false;
        succeeded = false;
        answer = "";
    }

    function transfer(address to, uint256 amount) public override returns (bool) {
        _callBack();
        return super.transfer(to, amount);
    }

    function transferFrom(address from, address to, uint256 amount) public override returns (bool) {
        _callBack();
        return super.transferFrom(from, to, amount);
    }

    function _callBack() private {
        address c = callee;
        if (c == address(0)) return;
        callee = address(0); // once only
        called = true;
        (succeeded, answer) = c.call(data);
    }
}
