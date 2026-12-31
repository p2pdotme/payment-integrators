// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @notice UTC calendar helpers. Day index = days since 1970-01-01.
///         Month index = year * 12 + (month - 1) of the UTC calendar date.
library DateMath {
    /// @notice UTC day index of `ts` (timestamp / 1 days).
    function dayOf(uint256 ts) internal pure returns (uint32) {
        return uint32(ts / 1 days);
    }

    /// @notice UTC month index of `ts` (Howard Hinnant's civil-from-days).
    function monthOf(uint256 ts) internal pure returns (uint32) {
        uint256 z = ts / 1 days + 719468;
        uint256 era = z / 146097;
        uint256 doe = z - era * 146097;
        uint256 yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
        uint256 y = yoe + era * 400;
        uint256 doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        uint256 mp = (5 * doy + 2) / 153;
        uint256 m = mp < 10 ? mp + 3 : mp - 9;
        if (m <= 2) y += 1;
        return uint32(y * 12 + (m - 1));
    }
}
