// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import { Clones } from "@openzeppelin/contracts/proxy/Clones.sol";
import { DateMath } from "../integrators/cashback-vault/DateMath.sol";
import { IOrderFlow } from "../interfaces/IOrderFlow.sol";
import { MockUSDC } from "./MockUSDC.sol";

// Test-only contracts for CashbackVault.

/// @notice Test-only Diamond: stores the order fields the vault reads, and
///         the integrator config.
contract MockOrderDiamond {
    struct StoredOrder {
        uint256 amount;
        uint256 completedTimestamp;
        address user;
        uint8 status;
        uint8 orderType;
        bytes32 currency;
        uint256 id; // what getOrdersById answers as `id`
    }

    mapping(uint256 => StoredOrder) internal orders;
    /// @dev What getOrderIntegrator answers for each order.
    mapping(uint256 => address) internal integratorOf;
    /// @dev Returned as `acceptedMerchant` (the LP) by getOrdersById.
    mapping(uint256 => address) internal lpOf;

    struct Cfg {
        bool isActive;
        address proxyImpl;
    }
    mapping(address => Cfg) internal cfgs;
    /// @dev When non-empty, getIntegratorConfig answers these bytes as they
    ///      are, for layouts the facet never had.
    mapping(address => bytes) internal rawCfgs;

    function setOrder(
        uint256 id,
        uint256 amount,
        uint256 completedTimestamp,
        address user,
        uint8 status,
        uint8 orderType,
        bytes32 currency,
        address integrator
    ) external {
        orders[id] = StoredOrder(amount, completedTimestamp, user, status, orderType, currency, id);
        integratorOf[id] = integrator;
    }

    /// @dev Makes getOrdersById(id) answer with `returned` as its id, as a
    ///      Diamond whose OrderView gained a field before `id` would.
    function setReturnedId(uint256 id, uint256 returned) external {
        orders[id].id = returned;
    }

    function setLP(uint256 id, address lp) external {
        lpOf[id] = lp;
    }

    function setIntegratorConfig(address integrator, bool isActive, address proxyImpl) external {
        cfgs[integrator] = Cfg(isActive, proxyImpl);
        delete rawCfgs[integrator];
    }

    function setRawIntegratorConfig(address integrator, bytes calldata raw) external {
        rawCfgs[integrator] = raw;
    }

    /// @dev Switches, off by default, that make an order read revert for
    ///      every id, as a Diamond whose facet is broken or gone would: they
    ///      show that the vault pays nothing on an answer it cannot get.
    ///      Kept next to each other so that they share one storage slot:
    ///      while they are off, all they add to a read is a look at that slot.
    bool public integratorReadBroken;
    bool public orderReadBroken;

    error OrderIntegratorUnavailable(uint256 orderId);
    error OrderUnavailable(uint256 orderId);

    function setIntegratorReadBroken(bool broken) external {
        integratorReadBroken = broken;
    }

    function setOrderReadBroken(bool broken) external {
        orderReadBroken = broken;
    }

    function getOrderIntegrator(uint256 id) external view returns (address) {
        if (integratorReadBroken) revert OrderIntegratorUnavailable(id);
        return integratorOf[id];
    }

    function getOrdersById(uint256 id) external view returns (IOrderFlow.OrderView memory o) {
        if (orderReadBroken) revert OrderUnavailable(id);
        StoredOrder memory s = orders[id];
        o.amount = s.amount;
        o.completedTimestamp = s.completedTimestamp;
        o.acceptedMerchant = lpOf[id];
        o.user = s.user;
        o.status = s.status;
        o.orderType = s.orderType;
        o.currency = s.currency;
        // The requested id for a set order; 0 (an empty order) otherwise.
        o.id = s.id;
    }

    bool public configBroken;

    /// @dev Simulates a Diamond upgrade that breaks getIntegratorConfig.
    function setConfigBroken(bool broken) external {
        configBroken = broken;
    }

    function getIntegratorConfig(
        address integrator
    )
        external
        view
        returns (
            bool isActive,
            bool usdcThroughIntegrator,
            bool cancelCallbackEnabled,
            uint256 activeOrderCount,
            address proxyImpl
        )
    {
        require(!configBroken, "config facet broken");
        bytes memory raw = rawCfgs[integrator];
        if (raw.length != 0) {
            assembly {
                return(add(raw, 0x20), mload(raw))
            }
        }
        Cfg memory c = cfgs[integrator];
        return (c.isActive, false, true, 7, c.proxyImpl);
    }
}

/// @notice PayQR MerchantTerminalIntegrator stand-in: getMerchantInfo, and
///         proxies at the same CREATE2 addresses as the real one's.
contract MockPayQRIntegrator {
    struct Merchant {
        bool registered;
        bool frozen;
        bytes32 currency;
    }
    mapping(address => Merchant) internal merchants;
    /// @dev The profile fields getMerchantInfo also returns, so a test can
    ///      give them PayQR's full sizes (encPayoutId 1024 B, shopName 128 B).
    mapping(address => bytes) internal encPayoutIds;
    mapping(address => string) internal shopNames;
    /// @dev Accounts getMerchantInfo reverts for (off by default), as a PayQR
    ///      that cannot answer for them would: shows when the vault reads them.
    mapping(address => bool) public infoReverts;

    error MerchantInfoUnavailable(address account);

    function deployProxy(address impl, address user) external returns (address) {
        return
            Clones.cloneDeterministicWithImmutableArgs(
                impl,
                abi.encodePacked(user, address(this)),
                bytes32(uint256(uint160(user)))
            );
    }

    function setMerchant(address m, bool registered, bool frozen, bytes32 currency) external {
        merchants[m] = Merchant(registered, frozen, currency);
    }

    function setProfile(address m, bytes calldata encPayoutId, string calldata shopName) external {
        encPayoutIds[m] = encPayoutId;
        shopNames[m] = shopName;
    }

    function setInfoReverts(address m, bool on) external {
        infoReverts[m] = on;
    }

    function getMerchantInfo(
        address m
    )
        external
        view
        returns (
            bytes memory,
            string memory,
            bytes32 currency,
            bool isRegistered,
            bool isFrozen,
            bytes32
        )
    {
        if (infoReverts[m]) revert MerchantInfoUnavailable(m);
        Merchant memory s = merchants[m];
        return (encPayoutIds[m], shopNames[m], s.currency, s.registered, s.frozen, bytes32(0));
    }
}

/// @notice USDC whose `transfer` first makes a stored call (for example
///         `vault.claim(...)`) and bubbles up its revert: proves the vault
///         cannot be re-entered while it pays out.
contract MockCallbackUSDC is MockUSDC {
    address public callTarget;
    bytes public callData;

    /// @dev Sets the call made on every transfer; target 0 turns it off.
    function arm(address target_, bytes calldata callData_) external {
        callTarget = target_;
        callData = callData_;
    }

    function transfer(address to, uint256 amount) public override returns (bool) {
        if (callTarget != address(0)) {
            (bool ok, bytes memory ret) = callTarget.call(callData);
            if (!ok) {
                assembly {
                    revert(add(ret, 0x20), mload(ret))
                }
            }
        }
        return super.transfer(to, amount);
    }
}

/// @notice UserProxy's clone-args layout, but `owner()` or `integrator()`
///         can answer a word with bits set above the address (`which` 2 or
///         1, OR-ed with `mask`), as a proxy declaring `returns (uint256)`
///         could. Set per clone (the clone's own storage).
contract MockDirtyProxyImpl {
    uint8 public which; // 0: both clean; 1: dirty integrator(); 2: dirty owner()
    uint256 public mask;

    function setDirty(uint8 which_, uint256 mask_) external {
        which = which_;
        mask = mask_;
    }

    function owner() external view returns (uint256 w) {
        w = uint160(_arg(0x20));
        if (which == 2) w |= mask;
    }

    function integrator() external view returns (uint256 w) {
        w = uint160(_arg(0x34));
        if (which == 1) w |= mask;
    }

    function _arg(uint256 offset) private view returns (address a) {
        bytes memory args = Clones.fetchCloneArgs(address(this));
        assembly {
            a := shr(96, mload(add(args, offset)))
        }
    }
}

/// @notice Says it is a proxy of `integrator` owned by `owner`, but is not a clone.
contract MockFakeProxy {
    address public owner;
    address public integrator;

    constructor(address o, address i) {
        owner = o;
        integrator = i;
    }
}

/// @notice Gets past the `integrator()` probe (it names the real integrator),
///         then `owner()` burns all the gas it is given.
contract MockOwnerBurner {
    address private immutable _integrator;

    constructor(address i) {
        _integrator = i;
    }

    function integrator() external view returns (address) {
        return _integrator;
    }

    function owner() external pure returns (address) {
        uint256 i;
        while (true) {
            i++;
        }
        return address(uint160(i));
    }
}

/// @notice `integrator()` itself burns all the gas it is given.
contract MockIntegratorBurner {
    function integrator() external pure returns (address) {
        uint256 i;
        while (true) {
            i++;
        }
        return address(uint160(i));
    }
}

/// @notice Answers every call with 128 kB whose first word is the real
///         integrator. Building that answer costs about 45k gas, so it
///         succeeds inside the 50k probe cap: only the exact 32-byte check
///         keeps the payload from being accepted and copied.
contract MockIntegratorBomb {
    address private immutable _integrator;

    constructor(address i) {
        _integrator = i;
    }

    fallback() external {
        address i = _integrator;
        assembly {
            mstore(0, i)
            return(0, 128000)
        }
    }
}

/// @notice Test-only wrapper exposing DateMath's internal functions.
contract DateMathHarness {
    function dayOf(uint256 ts) external pure returns (uint32) {
        return DateMath.dayOf(ts);
    }

    function monthOf(uint256 ts) external pure returns (uint32) {
        return DateMath.monthOf(ts);
    }

    /// @notice dayOf for many timestamps in one call (keeps sweeps fast).
    function daysOf(uint256[] calldata ts) external pure returns (uint32[] memory out) {
        out = new uint32[](ts.length);
        for (uint256 i; i < ts.length; ++i) out[i] = DateMath.dayOf(ts[i]);
    }

    /// @notice monthOf for many timestamps in one call.
    function monthsOf(uint256[] calldata ts) external pure returns (uint32[] memory out) {
        out = new uint32[](ts.length);
        for (uint256 i; i < ts.length; ++i) out[i] = DateMath.monthOf(ts[i]);
    }
}
