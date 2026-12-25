// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import { IOrderFlow } from "../interfaces/IOrderFlow.sol";

/// @dev A Diamond upgraded in place whose `Dispute` record gained a field at the end. It sits
///      inside the order, so every later word of `getOrdersById` moves. Install this code over
///      a mock Diamond, with `previous` holding that mock's code.
contract MockGrownOrderDiamond {
    struct Reply {
        bool isSet;
        bytes data;
    }
    /// @dev Away from the storage of the mock Diamond this code runs over.
    bytes32 private constant REPLIES = keccak256("MockGrownOrderDiamond.replies");
    address private immutable previous;

    constructor(address previous_) {
        previous = previous_;
    }

    /// @dev Answer `getOrdersById(orderId)` with exactly these bytes from now on.
    function setOrderReply(uint256 orderId, bytes calldata data) external {
        _replies()[orderId] = Reply(true, data);
    }

    fallback() external {
        if (msg.sig == IOrderFlow.getOrdersById.selector) {
            Reply memory reply = _replies()[abi.decode(msg.data[4:], (uint256))];
            bytes memory data = reply.data;
            if (reply.isSet) {
                assembly ("memory-safe") {
                    return(add(data, 0x20), mload(data))
                }
            }
        }
        (bool ok, bytes memory out) = previous.delegatecall(msg.data);
        if (ok && msg.sig == IOrderFlow.getOrdersById.selector) out = _grow(out);
        assembly ("memory-safe") {
            switch ok
            case 0 {
                revert(add(out, 0x20), mload(out))
            }
            default {
                return(add(out, 0x20), mload(out))
            }
        }
    }

    function _replies() private pure returns (mapping(uint256 => Reply) storage replies) {
        bytes32 slot = REPLIES;
        assembly {
            replies.slot := slot
        }
    }

    /// @dev Word 0 is the offset of the order. The dispute takes its words 13 to 16.
    function _grow(bytes memory out) private pure returns (bytes memory grown) {
        grown = new bytes(out.length + 32);
        for (uint256 i = 0; i < out.length / 32; i++) {
            // The strings and the array are stored as offsets, now one word further.
            bool isOffset = i == 9 || i == 10 || i == 19 || i == 20 || i == 22;
            uint256 to = i < 18 ? i : i + 1;
            assembly ("memory-safe") {
                let value := mload(add(add(out, 0x20), mul(i, 0x20)))
                if isOffset {
                    value := add(value, 0x20)
                }
                mstore(add(add(grown, 0x20), mul(to, 0x20)), value)
            }
        }
    }
}
