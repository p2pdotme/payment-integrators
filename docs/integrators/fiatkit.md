# FiatKitTerminalIntegrator

Multi-merchant payment terminal for **fiatkit** (`fiatkit.app`). Merchants create
payment links and receive local-currency payments from their customers; the
Diamond settles **USDC on Base** into the integrator's internal per-merchant
settlement buckets under a settlement lock. Merchants can then withdraw USDC or
sell to local fiat through the protocol rails.

- **Source:** `contracts/integrators/fiatkit/FiatKitTerminalIntegrator.sol`
- **Base:** fork of `MerchantTerminalIntegrator` (`contracts/integrators/merchant-terminal/`)
  with platform fees, fee accounting and withdrawal extraction added.
- **Registration:** `usdcThroughIntegrator = false` (funds are routed to the
  merchant's `UserProxy` and swept into the integrator on completion);
  cancellation callback requested enabled.
- **Networks:** Base Sepolia (84532) for testing first; Base mainnet after
  validation.
- **Diamond:** `0xd1a6F249440E6159f108EdE4Eeb0128b3539676F` (Base Sepolia P2PKit)
- **Test settlement token:** `0xd7F62Cf49239E099C73F4e8C60845A04158e36c6`
  (`GG` mock, 6 decimals — not Circle USDC)

## Base Sepolia deployment

- **Integrator:** `0x56628bb16Ba2eaB77168c08a0850169ef8D82585` (24,524 bytes)
- **`proxyImpl` (canonical UserProxy):** `0xD35A7B63B803cABAB369Cc47e7E3Aacb34B212D7`
  (runtime keccak `0x9b09a2a66a8b1ce96dab98a1ebf1b50e35c8934bb1a6b4ff9d6b10780eabba63`)
- **`FiatKitLinkRouter`:** `0x0964B12d0607324e5a0dF580f33d1830EE24e987`
  (configured as `trustedRelayer`)
- **Price client:** `0x4a15ed748b09115239de4131E2Ee5B2454651Ab1`
- **Fee recipient / super-admin / owner:** Safe 2-of-3
  `0x9774ac8b0A27940e499D8D8f93EE6094ceEc0d7a`
- **Deployer:** `0xd79947c53c74BE5526022C7940262DEc72374376` (no privileges after
  the super-admin handoff; `pendingSuperAdmin = 0`, `ownerCount = 1`)
- **Deploy tx:** `0x2be33a96f735be8c68ba13365a11c2cf0bc982e3d68d0583151e2c554d7bfecb`
- **Runtime bytecode hash (integrator):**
  `0x0b1b5280ed2bee5181cdfa54845af1e86e1c3edc947b6346ca20e359af762143`

### Linked libraries (Base Sepolia deployment)

- `PaymentLinksLib`: `0x6bf5Bc46ADe169c1d4D78823865407Af0D6c601e`
- `MerchantRegistryLib`: `0x00A7fEdD8773E69EfB2494FC5038417F705DEC13`
- `SettlementLib`: `0xAE1Ee3f3ce9f07e4670e2AA64f2cF27E37a2672C`
- `MerchantImportLib`: `0xCFd78fDEF2070ac62a2eE6C31dD015d8520D69A9`
- `FeeLib`: `0xEC7C9FAA7cf89c1C2b637b775FE7033A0364B1a9`
- `PayoutLib`: `0xe623666bB5892D6697Cd1eC51447F2711f356Cf8`

## Fees

- **Collection fee:** `200 bps` (2 %) deducted from each completed BUY before
  crediting the merchant's net balance.
- **Withdrawal fee:** fixed `1 USDC` per withdrawal (USDC or fiat local,
  covering blockchain fees).
- **Minimum withdrawal:** `10 USDC` gross (minimum net `9 USDC`).
- **Fee recipient:** separate `feeRecipient` (the Safe), can withdraw accrued
  platform fees; `skimExcess` never touches merchant `totalOwed` or platform
  fees.

Fees are `0` on a fresh deployment until an owner calls `setFees`. The
Base Sepolia deployment has `setFees(200, 1_000_000, 10_000_000, Safe)` applied
and verified on-chain.

## Architecture

- **Internal custody:** the integrator custodies all merchant USDC itself.
  BUY proceeds land on the merchant's `UserProxy` and `onOrderComplete` sweeps
  them into the integrator, where they sit in per-merchant buckets subject to
  `SETTLEMENT_PERIOD`.
- **Fees (`FeeLib` + `FeeTypes`):** `FeeConfig` holds the collection bps,
  withdrawal fixed fee and minimum. Platform fees accrue separately in
  `platformOwed`; solvency invariant remains
  `usdc.balanceOf(integrator) >= totalOwed + platformOwed`.
- **Payouts (`PayoutLib`):** extracts `deliverFiatPayout` / `PendingWithdrawal`
  handling out of the integrator (size budget; the contract sits at 24,524 of
  24,576 bytes).
- **Link routing (`FiatKitLinkRouter`):** the relayer-less `trustedRelayer`
  for payment links; EIP-712 domain name remains `"P2P LinkRouter"`, version `"1"`.
- **Limits:** default `DAILY_TX_LIMIT = 25` orders per merchant per UTC day
  (owner-tunable through `setDailyLimit`) and per-tx caps (`PER_TX_CAP_INR = 50 USDC`,
  `PER_TX_CAP_DEFAULT = 100 USDC`); `settlementPeriod = 600` seconds on testnet.
- **No upgradeability:** the integrator is immutable; `superAdmin` is the Safe
  and `owner`/`finance` roles are managed through the existing role system.

## Differences from `MerchantTerminalIntegrator`

1. Adds `contracts/integrators/fiatkit/FeeLib.sol`, `FeeTypes.sol` and
   `PayoutLib.sol`.
2. Adds `struct PendingWithdrawal` to `MerchantTypes` (used by `PayoutLib` and
   the integrator).
3. Standard merchant-terminal libraries (`PaymentLinksLib`,
   `MerchantRegistryLib`, `SettlementLib`, `MerchantImportLib`) and interfaces
   (`IP2PIntegrator`, `IB2BGateway`, `IOrderFlow`, `ICheckoutClient`,
   `UserProxy`) are reused from `contracts/integrators/merchant-terminal/` and
   `contracts/`.
4. Adds `FiatKitLinkRouter` (renamed copy of `LinkRouter` with the same
   `LinkRouter` EIP-712 domain) so it can be contributed in its own directory
   without altering the existing `LinkRouter`.

## Files

- `contracts/integrators/fiatkit/FiatKitTerminalIntegrator.sol`
- `contracts/integrators/fiatkit/FeeLib.sol`
- `contracts/integrators/fiatkit/FeeTypes.sol`
- `contracts/integrators/fiatkit/PayoutLib.sol`
- `contracts/integrators/fiatkit/FiatKitLinkRouter.sol`
- `contracts/integrators/merchant-terminal/MerchantTypes.sol` (+ `PendingWithdrawal`)
- `test/fiatkit-*.test.ts`
- `scripts/deploy-fiatkit.ts`
- `scripts/deploy-fiatkit-link-router.ts`

## Tests

```bash
npx hardhat test test/fiatkit-*.test.ts
```

Covers fee configuration, 2 % collection rounding, withdrawal fee and minimum,
fee withdrawal/surplus, registration, limits, settlements, withdrawals, link
lifecycle, router behaviour, imports, audit regressions, super-admin handoff and
stress invariants.

## Verification note

The Base Sepolia integrator was deployed from the fiatkit fork of this source.
Compiling the source in this repository produces the same runtime bytecode
modulo Solidity metadata and constructor immutables (source paths moved from
`contracts/integrators/merchant-terminal/` to `contracts/integrators/fiatkit/`,
and the contract is linked against the deployed library addresses listed above).
