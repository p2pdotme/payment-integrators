// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/**
 * @title TerminalPriceClient
 * @notice The merchant terminal's price list: one unit of any product costs
 *         0.000001 USDC, the smallest amount there is. So the `quantity` of an order
 *         IS its price in USDC (6 decimals), and a merchant can charge any amount.
 *
 * WHY IT EXISTS
 * The integrator asks a client contract for the price of a product
 * (`ICheckoutClient.getProductPrice`), and the app and the relayer pass this
 * contract's address with every order. This contract has no owner, no storage and
 * nothing to change.
 *
 * It answers for every product id, because the app and the relayer each set their
 * own. It does not implement the rest of ICheckoutClient: the merchant terminal
 * never calls `onCheckoutPayment` (it sells nothing, it takes payments).
 */
contract TerminalPriceClient {
    /// @notice The price of one unit of any product, in USDC with 6 decimals.
    function getProductPrice(uint256) external pure returns (uint256) {
        return 1;
    }
}
