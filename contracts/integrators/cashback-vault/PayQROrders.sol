// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import { Clones } from "@openzeppelin/contracts/proxy/Clones.sol";

/// @notice Who really placed an integrator's order. The proxyImpl is a
///         parameter: CashbackVault reads it from the Diamond config once, at
///         deploy, so a later config change (a new layout, a cleared proxyImpl,
///         a deactivation) cannot stop link-order payouts. If PayQR's proxies
///         ever come from a different (non-zero) implementation, their orders
///         resolve to the proxy itself and pay nothing (fails closed), so such
///         a change needs a vault switch, like a PayQR upgrade.
library PayQROrders {
    error UnknownConfigLayout();
    error ConfigUnreadable();
    error NotEnoughGas();

    /// @dev Gas given to each call into an order's user when reading proxy
    ///      args. The caller must have enough left that the callee really gets
    ///      it (63/64 rule), so a claimer cannot starve the call to change the
    ///      answer.
    uint256 internal constant PROBE_GAS = 50_000;

    /// @dev order.user, or the owner of the integrator's real UserProxy. A
    ///      proxy is real only if its address is the CREATE2 clone of `impl`
    ///      (the Diamond-registered proxyImpl) for (owner, integrator); what
    ///      the contract claims about itself is never trusted alone. `impl`
    ///      and `integrator` must not be zero (the caller checks at deploy).
    function resolveUser(
        address impl,
        address integrator,
        address orderUser
    ) internal view returns (address) {
        if (orderUser.code.length == 0) return orderUser;
        (bool okI, uint256 wi) = probe(orderUser, abi.encodeWithSignature("integrator()"));
        if (!okI || wi > type(uint160).max || address(uint160(wi)) != integrator) return orderUser;
        (bool okO, uint256 wo) = probe(orderUser, abi.encodeWithSignature("owner()"));
        if (!okO || wo > type(uint160).max) return orderUser;
        address proxyOwner = address(uint160(wo));
        address predicted = Clones.predictDeterministicAddressWithImmutableArgs(
            impl,
            abi.encodePacked(proxyOwner, integrator),
            bytes32(uint256(uint160(proxyOwner))),
            integrator
        );
        return predicted == orderUser ? proxyOwner : orderUser;
    }

    /// @dev getIntegratorConfig is 5 words: [isActive, usdcThrough, cancelCb,
    ///      activeCount, proxyImpl]. Any other size is refused: a layout this
    ///      code does not know must never be misread.
    function integratorConfig(
        address diamond,
        address integrator
    ) internal view returns (bool active, address proxyImpl) {
        (bool ok, bytes memory ret) = diamond.staticcall(
            abi.encodeWithSignature("getIntegratorConfig(address)", integrator)
        );
        // Fail closed: a broken config read must never change who gets paid.
        if (!ok) revert ConfigUnreadable();
        if (ret.length != 160) revert UnknownConfigLayout();
        (active, , , , proxyImpl) = abi.decode(ret, (bool, bool, bool, uint256, address));
    }

    /// @dev Gas-capped static call that only accepts exactly one 32-byte word
    ///      and never copies more (no return-data bombs).
    function probe(
        address target,
        bytes memory data
    ) internal view returns (bool ok, uint256 word) {
        if (gasleft() < (PROBE_GAS * 64) / 63 + 5_000) revert NotEnoughGas();
        assembly ("memory-safe") {
            let success := staticcall(PROBE_GAS, target, add(data, 0x20), mload(data), 0, 0)
            if and(success, eq(returndatasize(), 0x20)) {
                let p := mload(0x40)
                returndatacopy(p, 0, 0x20)
                word := mload(p)
                ok := 1
            }
        }
    }
}
