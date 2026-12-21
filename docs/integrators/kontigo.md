# KontigoRampIntegrator

Kontigo wallet users deposit bolívares by Pago Móvil through the public VEN market.
The Diamond pays USDC directly to the wallet that authorized the deposit. The
integrator supports BUY orders only. Deployment is pending internal approval.
P2P.me accepted the user-signed relay pattern and the mainnet fork test plan
on 21 December 2026. Contract review and registration are still pending.

## Deposit flow

1. The app shows an exact bolívar amount. Core must round the live BUY quote up
   to a whole céntimo. The wallet signs the amount in millionths of a bolívar. For
   example, at 100.123456 Bs per USDC, a 3 USDC quote gives 300.370368 Bs.
   The wallet must sign `300380000` for the displayed 300.38 Bs.
   Verify the same amount on the order before displaying instructions.
   The contract rejects zero or fractional céntimos for VEN. Each céntimo
   is 10,000 units of the signed field. If small orders are enabled, read the live fee
   and threshold before computing fiat. The fee applies at the threshold too.
2. The wallet signs a `RampIntent` for this chain and integrator, domain version
   `1`, kind `1`, with a single-use nonce and a deadline. The existing client sets
   the reserved `payoutCommit` field to zero. Kontigo performs its own KYC
   and fraud checks.
   Check VEN availability, circle status and per-order capacity for
   `userProxy(wallet)` before calling `placeBuyFor`. Route the pilot to VEN
   circle 7 with Pago Móvil configuration 49. Circle 14 is paused. Check
   `getExchangeStatus`, `isCurrencySupported` and `getCircle`, then call
   `getAssignableMerchantsFromCircle` with the proxy and fee-adjusted fiat
   amount. If no merchant qualifies, skip placement. Repeat the same check
   for each retry, including circle 7 when it remains eligible.
3. The wallet's canonical `UserProxy` is the order user. The Diamond must call
   `validateOrder` during placement. It checks the wallet, amount, currency and
   the original wallet's blacklist status in ReputationManager. The contract
   fixes `recipientAddr` to the signing wallet.
4. After the merchant accepts, the user transfers the exact amount through
   their bank. The wallet can call `markPaid(orderId)` directly with gas.
   An operator can relay `markPaidFor(orderId, deadline, signature)`
   after a distinct wallet authorization. Its EIP-712 type is
   `MarkPaid(uint256 orderId,uint256 deadline)`, with the same
   `KontigoRampIntegrator` domain, version `1`, chain and verifying contract.
   Each order ID can be placed once and marked paid once. The Diamond enforces
   order state. The operator pays gas. The placement signature cannot authorize
   this step. Test the separate authorization across all clients before launch.
5. The merchant confirms receipt. The Diamond should deliver USDC to the wallet
   and call `onOrderComplete`. Verify the actual USDC transfer on-chain against
   the original wallet, order and amount before recording a completed deposit.
   Payment notices and completion events alone cannot establish delivery.

The Kontigo keeper reads the live order windows. When an order stays PLACED,
call `assignMerchants` once in the permitted window. After expiry, close the
order and verify closure. Only replace an order that was never accepted and
still fits the retry and volume limits. Never replace an accepted order.
A user who paid before cancellation may need recovery. For a BUY marked
PAID and then cancelled, the wallet or operator can forward `raiseDispute`
and `appealDispute` through the original proxy when the Diamond allows it.

## Limits and recovery

Kontigo uses USDC volume limits per order, per wallet per UTC day and globally per
UTC day. The owner sets operating limits within immutable ceilings. All three
amounts use six decimals. The limits apply independently of reputation points.
At most one deposit can be open per wallet. A placement reserves the amount
against the day of placement, indexed by `floor(block.timestamp / 86400)`.

- Completion and cancellation release the open slot. Both keep the amount
  counted for the original UTC day, even when the user never reported payment.
  Until VEN can guarantee cancellation is final, the user may exhaust a daily
  allowance through expired attempts. This includes automatic retries.
- After cancellation, `recs` returns zeroes. Track the original order ID in the
  backend. A later completion validates the original proxy, recipient and amount
  without charging the limit again or clearing a newer deposit. The limits
  constrain placement days. Funds from different days can arrive on the same day.
- Only the Diamond may send callbacks. If a callback is missed, anyone can call
  `reconcile(orderId)` to read the final status. A VEN recovery can occur
  after cancellation. Callbacks are best effort. Watch `B2BOrderCompleted`
  and `B2BIntegratorCallbackFailed` by original order ID and integrator.
  Check order status and the actual USDC transfer even when `paidTimestamp`
  is zero. A maximum reopening time has not been specified.
- `BuyCompletionObserved` reports the original day, amount and whether a
  cancellation was previously recorded. If the route is unreadable or indirect
  at completion, the contract pauses new deposits and emits `BuyRouteReview`.
  A later route read cannot prove where an earlier transfer went. The provider
  has agreed to keep routing and cancellation settings unchanged unless
  Kontigo requests a change. Keep direct delivery enabled through any migration.

## Manual review of a completed BUY

Confirm the exception process with P2P.me before deployment. Keep the deposit
in manual review until the actual USDC transfers have been matched. For both
paths the owner must match the finalized Base receipt to the original order,
integrator, proxy, signing wallet, token and signed amount. Check all prior
wallet credits. Use the transaction hash and the USDC Transfer log index in
the block. The contract checks order identity and terminal status against the
Diamond and rejects reuse of that pair. Only the Safe can attest to the receipt
contents after handoff. The EVM cannot read historical logs by hash.

- **Incorrect reported amount.** A mismatched callback or getter fails the
  automatic path. Ask P2P.me to correct the Diamond first. If corrected, call
  `reconcile`. If it still differs and the original wallet received the full
  signed amount, the Safe may call `resolveAmountMismatch` with that credit
  and its transfer reference. This emits `BuyAmountReviewed` and closes the
  original record once. It moves no tokens, preserves daily usage and leaves
  any newer order alone.
- **USDC delivered to the integrator.** Pause new buys and coordinate the
  restoration of direct routing with P2P.me. Reconcile every affected order,
  including cancelled orders and completions without a callback. An unexplained
  balance at reconciliation can trigger `BuyRouteReview` even after restoration.
  A balance is shared across orders and cannot prove a particular delivery.
  Verify the USDC transfer *to the integrator* for this order, confirm there is
  no parallel reimbursement, and document the actual amount already received
  by the original wallet. Only if the remaining shortfall matches the diverted
  funds may the Safe call `recoverMisroutedBuy` with the amount previously
  credited and the diverted transfer reference. The contract requires a pause,
  restored direct routing and a matching completed BUY. It sends the difference
  once to the original wallet, capped by the signed amount and the balance
  observed at review. Verify the resulting transfer and `BuyShortfallPaid`
  before closing the case. There is no general withdrawal function.

If either the attribution or amount remains unclear, keep the case open and
contact P2P.me. Never infer payment from an event or balance alone. A combined
amount mismatch and misroute requires correcting the Diamond before a payout.

## Operations

- The owner manages operators, allowed circles and limits. Ownership transfers
  require acceptance and cannot be renounced. Start with `pilot=true`. Only
  the owner can add verified wallets during the pilot. After Safe handoff,
  approve internal wallets individually with `setVerified` after KYC.
  The operator can revoke verification. Only the owner can call
  `setSuspended(wallet, enabled)`.
  Suspension blocks new orders regardless of later attestations. Existing
  orders can progress.
- An operator or the owner can pause new deposits with `setPaused(true)`.
  Only the owner can resume. Existing orders can still progress.
- Request registration of the unmodified `UserProxy` implementation deployed by
  the constructor, `usdcThroughIntegrator=false` and `cancelCallbackEnabled=true`.
  Placements revert when the Diamond reports routing through the integrator.
- After internal authorization, deploy and verify the source on Base mainnet.
  Run reproducible tests against that deployed address on a local Base fork.
  Cover placement, payment, completion, cancellation, disputes, appeals,
  recovery and callbacks. Attach the logs to the pull request. The reference
  workflow is `scripts/local/fork-showdown-disputes.ts`. Start the limited
  internal pilot at about 5 USDC only after review, registration and readback.
- Base Sepolia is optional and outside the agreed pilot path. If using the
  optional test network, supply the addresses and the independently confirmed
  `P2PME_SEPOLIA_DEPLOYMENT` value as `diamond,token,reputationManager`.
  The script compares the three addresses and reads `getReputationManager()`.
  It cannot discover the settlement token from the Diamond. A zero
  ReputationManager disables the blacklist check and is reserved for a
  test network where the getter returns zero.

| Dependency        | Base mainnet (8453)                          | Base Sepolia (84532) |
| ----------------- | -------------------------------------------- | -------------------- |
| P2P Diamond       | `0x4cad6eC90e65baBec9335cAd728DDC610c316368` | `DIAMOND_ADDRESS`    |
| USDC              | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` | `USDC_ADDRESS`       |
| ReputationManager | `0xCF613e08EE1B4c2669DdCf06A7d22c9856f6Aa1D` | `REPUTATION_MANAGER` |

See [the deployment script](../../scripts/deploy-kontigo.ts) for parameters.
The requested network must match the RPC chain ID in every mode. Set
`PER_TX_CAP_USDC`, `PER_USER_DAY_CAP_USDC` and `GLOBAL_DAY_CAP_USDC`
explicitly. The initial deployment and verification require `CIRCLE_IDS=7`,
VEN, channel 49 and a maximum of 5 USDC per order and per wallet per UTC
day. The global daily cap must be agreed separately. The immutable ceilings
are separate from these operating caps. A cancelled 5 USDC test can use the
entire daily allowance of a pilot wallet.

After internal approval to open access, the Safe can call `finishPilot()`
once to allow new operator attestations. Leaving pilot mode is permanent,
does not increase limits and makes the pilot verification script fail.
The Safe can separately raise operating caps within the immutable ceilings.
The intended product limits are 250 USDC per order and 500 USDC per wallet
per UTC day. For a later market, the Safe can change the currency and channel
with `setMarket` and update the circle allowlist with `setCircle` while
entries are paused. Keep the payment route direct for existing orders.

Mainnet requires `OWNER_SAFE`. Whenever this address is supplied, set
`OWNER_SAFE_SIGNERS` to the approved comma-separated addresses and
`OWNER_SAFE_THRESHOLD` to the approved threshold (at least two). The script
checks the Safe before deployment, before offering ownership and during
the final read-only check. It compares the latest signer set and threshold
with those inputs. Confirm those inputs independently before use.
After the Safe accepts ownership, check the deployment with
`CHECK_INTEGRATOR` and `DEPLOY_TX` from the same build. Use `PRE_WHITELIST=1`
only before registration, then repeat without it. The integrator address,
proxy implementation, operator and Safe are pending.
