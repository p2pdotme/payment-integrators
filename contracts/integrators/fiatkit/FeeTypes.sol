// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

library FeeTypes {
    struct FeeConfig {
        uint256 collectionFeeBps;
        uint256 withdrawalFeeFixed;
        uint256 minWithdrawal;
        address feeRecipient;
        uint256 owed;
    }
}
