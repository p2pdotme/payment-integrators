# Showdown integrator

A two-way fiat ↔ USDC ramp for [Showdown](https://showdown.gg) whose user-facing asset lives on **Solana**, bridged with Circle's [Cross-Chain Transfer Protocol V2](https://www.circle.com/cross-chain-transfer-protocol).

## What it does

- **Onramp (fiat → USDC on Solana).** The user pays local fiat on the P2P network. The Diamond delivers the purchased USDC to the integrator, which immediately burns it via CCTP and authorizes a mint to the user's Solana USDC account. The final product the user holds is native USDC on Solana — no wrapped asset, no third-party bridge.

  > **The mint is `amount − fee`, not `amount`.** Circle deducts its attestation fee from the burned amount, so the recipient receives less than was burned whenever a fee applies. On the shipped defaults this is a distinction without a difference — `bridgeMinFinalityThreshold = 2000` (Standard) costs **0 bps** on Base → Solana, verified against Circle's live fee API, so the mint equals the burn exactly. It stops being free the moment anyone calls `setBridgeMinFinalityThreshold(1000)` (Fast, 1.3 bps) and raises `bridgeMaxFeeBps` to match. The widget must quote the **net** amount rather than the order amount if Fast is ever enabled.

- **Offramp (USDC on Solana → fiat).** The user burns USDC on Solana with CCTP, naming their Base-side `UserProxy` as the `mintRecipient`. Once it lands there, they place a SELL on the Diamond funded from that proxy balance and receive fiat.

Both directions are gated by tiered simple-kyc attestations, because both convert between fiat and USDC the user actually controls.

## Limits

The per-tx cap is a function of the KYC tier **and** the settlement region:

| Tier | Attestation         | India (INR) | Abroad   |
| ---- | ------------------- | ----------- | -------- |
| 0    | none                | blocked     | blocked  |
| 1    | liveness            | **$20**     | **$50**  |
| 2    | passport + liveness | **$100**    | **$200** |

Plus **5 orders per user per UTC day**, budgeted _separately_ for each direction — 5 onramps and, independently, 5 offramps.

The effective cap is `min(attested limit, tierCap[tier][region])`. The simple-kyc service signs a dollar limit into the attestation, and the contract clamps it to its own per-(tier, region) ceiling. `grantedLimit` is keyed per tier, so a sub-cap signed at one tier cannot be inflated by a limit attested at another. The same matrix applies to onramp and offramp.

> **A signed downgrade is advisory, not binding.** Claiming a _lower_ limit at the same tier does reduce the cap — but it only takes effect if the user chooses to claim it, and it can be undone. The EIP-712 digest binds `wallet = msg.sender`, so the service cannot push a downgrade onto a flagged user; they can simply never submit it. And because the replay guard is per-nullifier rather than per-user, any **other** still-unexpired higher-limit attestation re-raises the cap after a downgrade has been claimed. Reproduced: claim $100 → claim a $5 downgrade → claim a second unexpired $100 → `effectiveLimit` reads $100 again.
>
> So a risk downgrade is a cooperative mechanism for tightening a compliant user's own limit. **The only lever that binds a flagged user is `setUserBlocked`**, which gates placement outright and cannot be reversed by any attestation. Exposure in the meantime is bounded by the immutable ceilings ($200/tx max) and the 5/day count. Treat the signed downgrade as a nudge and the block as the control.

### The ceilings are immutable

Each of those five numbers is _also_ fixed in the bytecode as a `MAX_*` constant:

| Constant                       | Value   |
| ------------------------------ | ------- |
| `MAX_TIER_CAP_LIVENESS_INDIA`  | `20e6`  |
| `MAX_TIER_CAP_LIVENESS_ABROAD` | `50e6`  |
| `MAX_TIER_CAP_KYC_INDIA`       | `100e6` |
| `MAX_TIER_CAP_KYC_ABROAD`      | `200e6` |
| `MAX_DAILY_TX_COUNT_LIMIT`     | `5`     |

`setTierCap(tier, region, cap)` and `setDailyTxCountLimit(count)` revert with `CapExceedsCeiling` above these, and so does the constructor. **The owner can tighten policy but never loosen it past what the bytecode commits to** — so the limits hold against a compromised _owner_ key, not just a compromised attestor key. That matters because a whitelisted integrator bypasses the protocol's own RP / daily / monthly / yearly volume limits and is trusted to enforce its own in `validateOrder` (see `IB2BGateway`).

Setting a cell to `0` disables that (tier, region) lane without touching anyone's attestation — the per-lane kill switch. `setDailyTxCountLimit(0)` is rejected: it used to mean "unlimited", which would have been a way around the ceiling.

### Region comes from the order's currency

`regionFor(currency)` returns India for `INR` and Abroad for everything else. This is a **payment-rail gate, not a nationality gate**: the user chooses the currency, so the real constraint is which fiat rail they can actually settle on. `validateOrder` receives the currency from the Diamond, so the region resolves at the authoritative gate, not just at the entrypoint. If a nationality gate is ever needed it belongs in the attestation, which would mean a new EIP-712 typehash and coordinated simple-kyc work.

### Blocking

`setUserBlocked(user, bool)` zeroes a wallet's effective limit in both directions. It is a **binary gate only** — limits themselves come solely from the KYC tier and the region ceiling, never from a per-user owner setting.

A block deliberately does **not** gate the three fund exits — `userBridgeBackToSolana`, `userRescueStuckBridge`, or `userRescueProxyUsdc` (#74): those move only the user's own already-paid-for funds back out. A block stops new conversions; it never seizes or strands anything.

One caveat (#86): while a SELL the user placed is still outstanding, its principal plus a $1 `SELL_FEE_HEADROOM` is escrowed and the exits refuse to touch it — that protects the accepted merchant, not the protocol. The escrow releases through the permissionless `reconcile(orderId)` once the order is terminal; an abandoned order reaches terminal by the Diamond's own expiry (minutes) plus the permissionless `autoCancelExpiredOrders`.

### Daily counts are placements, not settlements

`onOrderCancel` **is** live on the mainnet Diamond as of contracts-v4 #362 (deployed 2026-08-05) — but it is a **per-integrator opt-in that defaults to OFF**, so until a super-admin calls `setIntegratorCancelCallback(<integrator>, true)` a cancelled or expired order still **keeps its slot**. That call is deploy gate D9 and happens _after_ registration; skip it and daily limits silently stay placements-per-day.

Two caveats even once it is enabled. It is **BUY-only** — `onB2BOrderCancelled` is gated on `orderType == BUY`, so the offramp side always relies on `reconcile` to release its own slot. And the callback is capped at **250k gas**, because cancellation runs inside the permissionless `autoCancelExpiredOrders` keeper; this integrator's hook measures 27,860 gas, comfortably inside.

Keeping the slot is the safe direction (it can never be freed early, so the cap can't be exceeded), but a user whose orders keep failing is locked out until the next UTC day — and 00:00 UTC is 05:30 IST, mid-morning in India. Worth surfacing in the UI at 5/day either way.

Attestation intake (`submitLivenessAttestation` / `submitKycAttestation`) is byte-compatible with `UsdcDirectCheckoutIntegrator` — same EIP-712 typehashes, `KycVerifier` / `LivenessVerifier` domains, and per-(tenant, human) single-use nullifiers.

## Custody flow

**Onramp.** The order is placed with `recipientAddr = address(this)`, so completion routes USDC to the integrator, which burns it. The user's proxy is only the authenticated caller — it never touches the onramp's USDC.

**Offramp.** The SELL is placed with `order.user` = the seller's own proxy. The Diamond pulls USDC from that proxy at `setSellOrderUpi`, and a cancel-while-PAID refunds straight back to it. The seller's funds never transit the integrator.

The integrator only ever custodies USDC in one narrow window: between an onramp's completion and its burn. That balance is tracked in `unbridgedTotal`, and `withdrawUsdc` is hard-bounded by it — **the owner cannot touch a buyer's in-flight funds**, only genuine surplus.

Unbridged onramps share that one pooled balance, so the invariant `usdc.balanceOf(integrator) >= unbridgedTotal` is what keeps `withdrawUsdc`, `retryBridge` and `userRescueStuckBridge` safe against each other. Two guards in `onOrderComplete` hold it:

- **`recipientAddr` must be the integrator.** The onramp pins it at placement; if a routing change ever sent the USDC elsewhere, reverting is correct — nothing arrived here, so nothing should be reserved here.
- **The session is re-pinned to the amount actually delivered** (emitting `OnrampAmountAdjusted`). Here a revert would be _wrong_: the USDC did arrive, and the gateway swallows integrator reverts, so it would be left with no session record — i.e. sweepable by the owner as "surplus". Sibling integrators (LotPot, Investabl) revert with `AmountMismatch` instead; they can, because they don't pool user funds.

## Solana recipients are token accounts, not wallets

`solanaRecipient` must be the user's USDC **associated token account (ATA)**, encoded as bytes32 — _not_ their wallet address — and it must already exist on Solana. Circle's docs: _"the `mintRecipient` should be a hex encoded USDC token account address. The token account must exist at the time `receiveMessage` is called on Solana or else this instruction will revert."_

A wallet address here produces a burn on Base whose mint can never be executed on Solana. The address is pinned at order time and cannot be changed afterwards by anyone, including the owner.

For the offramp direction, use `offrampMintRecipient(user)` — it returns the user's proxy already encoded as the bytes32 the Solana-side burn expects.

## Bridge failure is fail-closed, not fund-loss

The burn runs inside `onOrderComplete` through an external self-call under `try/catch`. The gateway also try/catches the callback, so a revert here would silently strand the delivered USDC with no session record. Instead the order stays `fulfilled` but `bridged == false`, its USDC reserved in `unbridgedTotal`, and recovery is available:

- **`retryBridge(orderId)`** — permissionless. The destination and amount were pinned at order time, so the caller can't redirect anything; they only pay gas. Reverts bubble so you can see why CCTP refused.
- **`userRescueStuckBridge(orderId)`** — buyer-only, and only after `BRIDGE_RESCUE_DELAY` (7 days). Pulls the USDC to the buyer's own wallet. This is never an owner power. It hands the buyer Base-side USDC rather than the Solana USDC they ordered — a deliberate trade against permanent loss, bounded by their tier cap and unreachable while CCTP is healthy. Note the bound is now up to $200 per order rather than $50 — this is the one path where USDC reaches a user's EOA, so it is the one place the `UserProxy` USDC-trap is deliberately relaxed.
- **`userBridgeBackToSolana(amount, ata)`** — returns bridged-in funds sitting on a proxy back to Solana instead of offramping them.
- **`userRescueProxyUsdc(amount)`** (#74) — withdraws proxy USDC straight to the user's Base wallet with no CCTP involvement at all. This is the exit that still works when Circle's messenger is paused or migrated — the case where `userBridgeBackToSolana` reverts inside the burn — and it is ungated by `blocked[]`, `offrampEnabled` and KYC tier. Both proxy exits leave the SELL escrow + `SELL_FEE_HEADROOM` untouched (#90).

## Bridge configuration

| Setting                      | Default | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bridgeMinFinalityThreshold` | `2000`  | Standard Transfer — finalized, free, ~13–19 min from Base. `1000` = Fast Transfer (seconds, charges a fee).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `bridgeMaxFeeBps`            | `0`     | `maxFee = 0` is valid while Circle's `minimumFee` is 0. Verified against the live fee schedule for **Base → Solana on mainnet** (2026-07-27): `0` at finality 2000, `1.3` bps at 1000 — so the shipped defaults work on mainnet. Fast Transfer needs **two** setters — `setBridgeMaxFeeBps(≥ 2)` **and** `setBridgeMinFinalityThreshold(1000)`; raising only the fee leaves every burn on Standard (#54). Bounded by `MAX_BRIDGE_MAX_FEE_BPS = 100` (1%), ~77× the live Fast fee — ample headroom while ruling out an owner routing an arbitrary share of every burn to the attestation service. |

Both are owner-settable. **Do not treat a burn-time fee revert as the safety net** (#88): Circle's docs say an insufficient `maxFee` reverts the burn at source, but the deployed Base messenger exposes none of the minimum-fee surface (`minFee()` etc. all revert — #75's probe), so the deployed build likely predates that enforcement and the claim has never been verified by simulating a burn. Today it is moot — the live minimum fee at Standard is 0, so there is nothing to revert on. If Fast is ever enabled, order the two setters correctly (fee first, then threshold) rather than counting on a revert to catch a mistake.

## Disputes on cash-outs

On an offramp SELL the Diamond records `order.user` = the seller's proxy, and it accepts `raiseDispute` / `appealDispute` from `order.user` only. The proxy obeys only this contract, so the seller reaches the Diamond through two forwarders:

| Function                                          | Forwards                               | Who may call                   |
| ------------------------------------------------- | -------------------------------------- | ------------------------------ |
| `userRaiseOfframpDispute(orderId, redactTransId)` | `raiseDispute(orderId, redactTransId)` | the owner of the order's proxy |
| `userAppealOfframpDispute(orderId)`               | `appealDispute(orderId)`               | the owner of the order's proxy |

Each checks that `getOrderIntegrator(orderId)` is this contract (else `NotOrderIntegrator`) and that `proxyOwner[order.user] == msg.sender` (else `NotOrderOwner`), then calls through `UserProxy.execute(diamond, …, usdc, 0)` and emits `OfframpDisputeForwarded(orderId, user, selector)`. The Diamond keeps its own rules (SELL: 30 min to 7 days after placement, order COMPLETED; appeal ladder and windows), and its revert comes back wrapped in `UserProxy.CallFailed(reason)`.

- **Not gated by `blocked[]`, `offrampEnabled` or the KYC tier.** It is the seller's remedy against a merchant, and a block stops new conversions without taking it away. A ruling the seller wins cancels the SELL and refunds principal + fee to their proxy, where `userBridgeBackToSolana` or `userRescueProxyUsdc` gets it out.
- **The integrator's own record does not follow a dispute.** `reconcile` latches at the first terminal status (#55), so a cash-out reconciled as COMPLETED keeps reading COMPLETED after a refund. Read the Diamond for disputed orders.
- **BUY orders need no forwarder.** Their `order.user` is the buyer's own wallet, which raises and appeals on the Diamond directly.
- **`finalizeDispute` is not forwarded.** It is permissionless on the Diamond.
- **Orders placed on a previous integrator are out of reach.** Their `order.user` is that integrator's proxy, which only that integrator can drive.

`scripts/local/fork-showdown-disputes.ts` rehearses the whole path on a local fork of Base mainnet: deploy from the owner EOA, dual-sign registration, a real cash-out through a live merchant, raise, a tier-1 ruling, and appeal.

## Token model, and the Base Sepolia caveat

`usdc` is simultaneously the token the Diamond settles in **and** the token CCTP burns. These coincide on Base mainnet, where the Diamond settles in Circle USDC.

**They do not coincide on Base Sepolia.** That Diamond settles in a mock token (`GoofyGoober`, `0x4095fE…`), and Circle's TokenMinter reports `burnLimitsPerMessage(GG) == 0` — it will not burn it. On Sepolia the order flow, KYC tiers, proxy auth, and full lifecycle are live and exercisable, but every bridge attempt fails closed into fulfilled-but-unbridged. The CCTP leg itself is covered by the unit tests — noting (#88) that `MockTokenMessengerV2` models Circle's **master-branch** require ladder, which is stricter than the deployed Base build (the live messenger has no minimum-fee surface), so the tests confirm a fail-closed property the chain may not provide. Deploy against a Diamond that settles in real USDC to bridge for real.

`scripts/local/deploy-showdown.ts` reports whether the configured token is CCTP-burnable before deploying.

## Registration

Register with **`usdcThroughIntegrator = false`** and the cancel callback **on**: on mainnet that is the 4-argument `registerIntegrator(integrator, false, proxyImpl, true)`, proposed by the Marketing Safe and executed by the Dev Safe. The onramp pins `recipientAddr = address(this)`, so completion routes USDC to the integrator without needing the flag; the offramp SELL pulls from `order.user` (the seller's proxy) and never routes completion USDC back through the integrator.

## Reference

|                                         |                                              |
| --------------------------------------- | -------------------------------------------- |
| CCTP domain — Base                      | `6`                                          |
| CCTP domain — Solana                    | `5`                                          |
| TokenMessengerV2 (all EVM testnets)     | `0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA` |
| MessageTransmitterV2 (all EVM testnets) | `0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275` |
| Circle USDC, Base Sepolia               | `0x036CbD53842c5426634e7929541eC2318f3dCF7e` |

Domain IDs are identical on mainnet and testnet.
