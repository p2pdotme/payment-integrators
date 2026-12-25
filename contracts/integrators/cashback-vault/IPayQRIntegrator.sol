// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @notice The one PayQR MerchantTerminalIntegrator view CashbackVault reads.
/// @dev    Same signature as MerchantTerminalIntegrator.getMerchantInfo.
interface IPayQRIntegrator {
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
