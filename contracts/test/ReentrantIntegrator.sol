// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import { IMerchantTerminalLinks } from "../interfaces/IMerchantTerminalLinks.sol";

/**
 * @title ReentrantIntegrator
 * @notice A hostile integrator, for proving the Router's reentrancy guard.
 *
 * WHY THIS IS WORTH TESTING RATHER THAN ASSUMING
 * `place` cannot follow checks-effects-interactions: the orderId it must record
 * only exists after the external call returns, so the write happens last. That
 * is exactly the shape reentrancy exploits. The guard is what makes it safe,
 * and a guard nobody has seen fire is a guard nobody knows works.
 *
 * A real integrator would not do this. But the Router is deployed against ONE
 * integrator address forever, and "our integrator is honest" is an assumption
 * worth not depending on — a future facet, an upgrade, or a mistake in the
 * Diamond's callback ordering could re-enter without anyone intending it.
 *
 * Test fixture. Nothing here ships.
 */
contract ReentrantIntegrator is IMerchantTerminalLinks {
    address public router;
    address public linkOwner;
    uint256 public nextOrderId = 1;

    /// @dev The call to make on the Router the next time the Router calls this contract.
    bytes public reentry;
    /// @dev What came of it: whether it was made, whether it went through, and its answer.
    bool public reentered;
    bool public succeeded;
    bytes public answer;

    function setRouter(address r) external {
        router = r;
    }

    function setLinkOwner(address o) external {
        linkOwner = o;
    }

    /// @notice In the middle of the Router's next call, call the Router again with
    ///         `data`. The Router sees this contract as the caller, so make it the link's
    ///         agent: otherwise that check refuses the call, and nothing is proven.
    function reenterWith(bytes calldata data) external {
        reentry = data;
        reentered = false;
        succeeded = false;
        answer = "";
    }

    function _reenter() private {
        bytes memory data = reentry;
        if (data.length == 0) return;
        delete reentry; // once only
        reentered = true;
        (succeeded, answer) = router.call(data);
    }

    /// @dev Before the Router has recorded the order: its id only exists after this.
    function relayerPlaceOrder(
        bytes32,
        address,
        uint256,
        uint256,
        bytes32,
        uint256,
        string calldata
    ) external returns (uint256 orderId) {
        _reenter();
        return nextOrderId++;
    }

    function relayerMarkPaid(bytes32, uint256) external {
        _reenter();
    }

    function relayerCancelOrder(bytes32, uint256) external {
        _reenter();
    }

    function linkDispute(bytes32, uint256, uint256, bool) external {
        _reenter();
    }

    function getLink(
        bytes32
    ) external view returns (address, uint96, bytes32, uint64, uint32, uint8, uint32, uint16) {
        return (linkOwner, 0, bytes32(0), 0, 0, 0, 0, 0);
    }
}
