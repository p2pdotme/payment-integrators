# KontigoRampIntegrator

Kontigo wallet users deposit bolívares by Pago Móvil through the public VEN market.
The Diamond pays USDC directly to the wallet that authorized the deposit. The
integrator supports BUY orders only. Contract review, deployment and registration
are pending.

## Deposit flow

1. The app shows an exact bolívar amount. The backend must round the live BUY quote up
   to a whole céntimo. The wallet signs the amount in millionths of a bolívar. For
   example, at 100.123456 Bs per USDC, a 3 USDC quote gives 300.370368 Bs.
   The wallet must sign `300380000` for the displayed 300.38 Bs.
   Verify the same amount on the order before displaying instructions.
   The contract rejects zero or fractional céntimos for VEN. Each céntimo
   is 10,000 units of the signed field.
   Quote only amounts above the Diamond's live `getSmallOrderThreshold(currency)`.
   At or below it the Diamond adds a fee, so the merchant would expect more fiat
   than the wallet signed. The contract reads the threshold in the placement
   transaction and reverts with `SmallOrderNotSupported(amount, threshold)`.
   A threshold of zero means the Diamond adds no such fee. If it cannot be read,
   placement reverts with `ConfigUnreadable`. The contract never calculates a fee
   or adjusts the signed amount.
2. The wallet signs a `RampIntent` for this chain and integrator, domain version
   `1`, kind `1`, with a single-use nonce and a deadline. The existing client sets
   the reserved `payoutCommit` field to zero. Kontigo performs its own KYC
   and fraud checks.
   The contract accepts the signature until its deadline and does not limit how far
   away that is, so the client must sign short deadlines. The wallet can stop a signature
   earlier: see [Cancel a signed deposit](#cancel-a-signed-deposit).
   For every signature below, the contract accepts the wallet's own key first and
   then ERC-1271. A wallet with an EIP-7702 delegation can therefore keep signing
   with its key, even if its delegate does not implement ERC-1271.
   Check VEN availability, circle status and per-order capacity for
   `userProxy(wallet)` before calling `placeBuyFor`. Route the pilot to VEN
   circle 7 with Pago Móvil configuration 49. Circle 14 is paused. Check
   `getExchangeStatus`, `isCurrencySupported` and `getCircle`, then call
   `getAssignableMerchantsFromCircle` with the proxy and the signed fiat
   amount. If no merchant qualifies, skip placement. Repeat the same check
   for each retry, including circle 7 when it remains eligible.
3. The wallet's canonical `UserProxy` is the order user. The Diamond must call
   `validateOrder` during placement. It checks the wallet, amount and currency, and
   P2P.me's user blacklist for both the original wallet and its proxy. The contract
   asks the Diamond for its ReputationManager at every placement. It refuses the order
   with `Blacklisted(address)` if either is flagged, and with `ConfigUnreadable` if there
   is no ReputationManager or it does not answer. The contract
   fixes `recipientAddr` to the signing wallet.
   These refusals happen inside the call the proxy makes to the Diamond, so
   `placeBuyFor` reverts with the proxy's `CallFailed(bytes reason)` and the error is
   ABI-encoded in `reason`. The Diamond's own errors arrive the same way, here and in
   payment notices, cancellations, disputes and appeals. Decode `reason` before
   classifying a failure.
4. After the merchant accepts, the user transfers the exact amount through
   their bank. The wallet can call `markPaid(orderId)` directly with gas.
   An operator can relay `markPaidFor(orderId, deadline, signature)`
   after a distinct wallet authorization. Its EIP-712 type is
   `MarkPaid(uint256 orderId,uint256 deadline)`, with the same
   `KontigoRampIntegrator` domain, version `1`, chain and verifying contract.
   Each order ID can be placed once and marked paid once. The Diamond enforces
   order state. Kontigo covers gas and its operator relays the user's signed actions.
   The placement signature cannot authorize
   this step. Test the separate authorization across all clients before launch.
5. The merchant confirms receipt. The Diamond should deliver USDC to the wallet
   and call `onOrderComplete`. Verify the actual USDC transfer on-chain against
   the original wallet, order and amount before recording a completed deposit.
   Payment notices and completion events alone cannot establish delivery.

The Kontigo keeper reads the live order windows. When an order stays PLACED,
call `assignMerchants` once in the permitted window. After expiry, close the
order and verify closure. Only replace an order that was never accepted and
still fits the retry and volume limits. Never replace an accepted order.

An operator can call `cancel(orderId)` only while the Diamond reports the order as
PLACED. Once a merchant accepts, it reverts with `OperatorCannotCancel(status)`,
because the user may have sent the bolívares without being marked paid yet, and
cancelling then would lose the dispute. The wallet can still cancel until it is
marked paid. An accepted order that nobody pays closes when it expires on the
Diamond.

A user who paid before cancellation may need recovery. For a BUY marked PAID and
then cancelled, the wallet can call `raiseDispute(orderId, redactTransId)` directly
with gas, where `redactTransId` is the last 4 digits of the bank transfer. An
operator can only relay `raiseDisputeFor(orderId, redactTransId, deadline, signature)`
with the wallet's signature over those digits. Its EIP-712 type is
`RaiseDispute(uint256 orderId,uint256 redactTransId,uint256 deadline)`, in the same
domain as the other two. Both calls revert with `InvalidTransferDigits` above 9999, so a
wrong entry does not spend the order's only dispute. This does not keep a full bank
reference private: calldata is public even if the transaction reverts. The client must
check that it has exactly four digits, and nothing else, before signing or sending. The
Diamond stores a number: `0042` is recorded as 42 and `0000` as 0, so always display it
padded to four digits. The digits cannot be corrected, so show them to the user before
signing. The Diamond accepts a BUY dispute from 15 minutes to
24 hours after placement. The wallet or an operator can forward `appealDispute`,
which carries no details.

### Diamond upgrades

Cancellation, reconciliation, disputes and `releaseFinishedOrder` read only the order's
amount, user, recipient and status, by position. They keep working if a Diamond upgrade
adds a field after those, for example in the dispute.

The manual review functions (`recoverMisroutedBuy`, `resolveDeliveredBuy` and
`resolveAmountMismatch`) also compare the ID, type and currency that `getOrdersById`
returns. The ID and currency come after the dispute, so the contract takes their position
from the offsets and lengths in the reply. It works after an upgrade that:

- adds fixed-size fields at the end of the dispute, or between the dispute and the ID;
- adds fields of any type at the end of the order.

With any other layout, or a short or inconsistent reply, they revert with
`ConfigUnreadable` and change nothing. That includes a text or list field in the dispute,
a new field between the ID and the currency, and a removed field.

This relies on P2P.me never inserting, removing or reordering anything in the first 13
words of the order, up to its type. A new field placed right before the type and equal to
zero would read as a BUY, and the reply alone cannot reveal it. Other changes need a
separate getter that leaves the reply of `getOrdersById` as it is.

## Cancel a signed deposit

Until an order uses the nonce of a signed `RampIntent`, its wallet can call
`cancelIntent(nonce)`. Placement then reverts with `IntentCancelled`, for good, and
`NonceCancelled(user, nonce)` is emitted once.

- Only the wallet can cancel its own nonces, by making the call itself. There is no
  signed or relayed version, and no operator, verifier or owner can do it for a user.
  It also works while deposits are paused and for a suspended or unverified wallet.
- It opens or closes no order and changes no limit. To cancel an open order, use
  `cancel(orderId)`.
- `nonceUsed(user, nonce)` is true only after a placement, so it remains evidence that an
  order exists. A cancelled nonce reads false there and true in
  `nonceCancelled(user, nonce)`. Read both before classifying an unknown placement.
- If the placement is mined first, `cancelIntent` reverts with `IntentUsed` and the order
  stays open. If the cancellation is mined first, the placement reverts. A cancellation
  that has not been mined protects nothing.
- A wallet without ETH needs someone else to pay for gas while it remains the caller: a
  sponsored call through its EIP-7702 delegate or its smart account. The client has to
  build and send that call. A relayer that calls `cancelIntent` itself only cancels its
  own nonce.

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
  Cancelled volume also stays in the global daily cap, so unpaid orders can stop
  deposits for everyone until the next UTC day. The Safe can raise that cap with
  `setCaps`, up to the immutable global ceiling. Choose the ceiling with that in mind.
- `BuyCancelled` reports each recorded cancellation once, whether it came from the
  callback, from `reconcile` or from `releaseFinishedOrder`. It does not mean the order
  is final.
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
- `BuyCompletionObserved` reports the original day, amount and whether the slot had
  already been released, normally by a cancellation. If the route is unreadable or indirect
  at completion, the contract pauses new deposits and emits `BuyRouteReview`.
  A later route read cannot prove where an earlier transfer went, so `reconcile`
  also checks whether any USDC reached the integrator after the order was placed.
  If none did, the order completes normally, whatever balance was already there.
  If some did and a balance remains, the order goes to manual review. The provider
  has agreed to keep routing and cancellation settings unchanged unless
  Kontigo requests a change. Keep direct delivery enabled through any migration.

## Manual review of a completed BUY

Each `BuyRouteReview` opens one record in `routeReviews(orderId)`. Its `limit` is
the most USDC that could belong to the order. It is not evidence that the order
settled in the integrator. Keep the deposit in manual review until the actual
USDC transfers have been matched with P2P.me.

| Checked by the contract                                                                                                             | Verified off-chain by the Safe                                                 |
| ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| The Diamond reports that order ID as a completed BUY from this integrator, with the original proxy, wallet, currency and amount[^1] | The finalized receipt contains the USDC transfer, with its token and recipient |
| The caller is the owner, and the order and receipt reference have not been resolved before                                          | The transfer belongs to this order and not to another one                      |
| A payment goes only to the original wallet, within the signed amount and the review limit                                           | Every amount already credited to the wallet, including parallel reimbursements |

[^1]: For an incorrect reported amount, the contract requires the difference instead.

The receipt reference is the transaction hash and the USDC Transfer log index in
the block. The EVM cannot read historical logs, so the contract stores the
reference and rejects its reuse on every path below. It does not validate it.

- **Full delivery to the wallet.** If the original wallet received the full signed
  amount, the Safe calls `resolveDeliveredBuy` with that credit and its transfer
  reference. This emits `BuyDeliveryReviewed` and closes the review once. It moves
  no tokens and changes no daily usage, open slot or newer order. It is final. The
  order can no longer be paid by `recoverMisroutedBuy`. Close these reviews
  promptly, because an open one still allows a payment.
- **USDC delivered to the integrator.** Pause new buys and coordinate the
  restoration of direct routing with P2P.me. Reconcile every affected order,
  including cancelled orders and completions without a callback. Verify the USDC
  transfer _to the integrator_ for this order, confirm there is no parallel
  reimbursement, and document the amount already received by the original wallet.
  Only if the remaining shortfall matches the diverted funds may the Safe call
  `recoverMisroutedBuy` with the amount previously credited and the diverted
  transfer reference. The contract requires a pause, restored direct routing and
  a matching completed BUY. It sends the difference once to the original wallet,
  capped by the signed amount and the review limit. Verify the resulting transfer
  and `BuyShortfallPaid` before closing the case.
- **Incorrect reported amount.** The Diamond writes a BUY amount once, at
  placement, and P2P.me cannot correct it afterwards. A mismatch is not expected
  with the current Diamond. If a callback or getter still differs from the signed
  amount, the automatic path fails and the slot stays open. If the original wallet
  received the full signed amount, the Safe may call `resolveAmountMismatch` with
  that credit and its transfer reference. This emits `BuyAmountReviewed` and closes
  the original record once. It moves no tokens, preserves daily usage and leaves
  any newer order alone.

- **Finished order that nothing else can close.** `reconcile` reverts if the Diamond
  reports another user, recipient or amount than the ones placed, and the wallet
  cannot deposit again. P2P.me expects none of them to change. If one does, the Safe
  can call `releaseFinishedOrder`, only once the Diamond reports the order as
  completed or cancelled. This emits `BuySlotReleased` and frees the wallet's slot. It
  moves no tokens and keeps the daily usage and the order's record, so `reconcile` and
  the paths above still work if the order can be matched later. Verify what the wallet
  received before treating the deposit as settled.

`reconcile` sends an order to review when USDC reached the integrator after its
placement and a balance remains, even if that USDC belongs to another order or is
an unsolicited transfer. The contract cannot tell these apart, so anyone can cause a
review by sending it USDC after a missed callback. That moves no funds and does not hold
the wallet's slot, and the Safe closes it with `resolveDeliveredBuy`. USDC that was
already there at placement does not open a review by itself. There is no general withdrawal function, so USDC that
matches no verified shortfall stays in the integrator.

If either the attribution or amount remains unclear, keep the case open and
contact P2P.me. Never infer payment from an event or balance alone. The contract
has no payout for a misrouted transfer when the order also reports another amount,
user or recipient.

## Operations

- The owner manages operators, the verifier, allowed circles and limits. Ownership
  transfers require acceptance and cannot be renounced. Start with `pilot=true`.
- An operator can never verify a wallet. Only the owner calls
  `setVerified([wallet], true)` during the pilot. After Safe handoff, approve
  internal wallets individually after KYC. After the pilot, the owner may give that
  right to one separate key with `setVerifier(address)`. That key can only verify
  wallets or withdraw their verification, and only the owner sets, replaces or
  removes it. The contract refuses an operator that is also the verifier or the owner
  with `RoleConflict(address)`, and an operator cannot accept ownership. With no verifier
  set, only the owner verifies.
- An operator can block a wallet at once: `setVerified([wallet], false)` withdraws its
  verification, and `setSuspended(wallet, true)` blocks new orders whatever later
  verifications say. Only the owner can lift a suspension. Orders already open can
  progress. A user with more than one wallet needs one call for each.
- An operator or the owner can pause new deposits with `setPaused(true)`.
  Only the owner can resume. Existing orders can still progress.
- Request registration of the unmodified `UserProxy` implementation deployed by
  the constructor, `usdcThroughIntegrator=false` and `cancelCallbackEnabled=true`.
  Placements revert when the Diamond reports routing through the integrator.
- After internal authorization, deploy and verify the source on Base mainnet.
  Run reproducible tests against that deployed address on a local Base fork.
  Cover placement, the blacklist, roles, payment, completion, cancellation, disputes,
  appeals, recovery, slot release and callbacks with `scripts/local/fork-kontigo.ts`, passing the
  deployed address as `INTEGRATOR`. Attach the logs to the pull request. Without
  that variable the script only rehearses this build. Start the limited
  internal pilot at about 5 USDC only after review, registration and readback.
- Base Sepolia is optional and outside the agreed pilot path. If using the
  optional test network, supply the addresses and the independently confirmed
  `P2PME_SEPOLIA_DEPLOYMENT` value as `diamond,token`.
  The script compares both addresses. It cannot discover the settlement
  token from the Diamond. Placement needs a Diamond that answers
  `getReputationManager()`.

| Dependency  | Base mainnet (8453)                          | Base Sepolia (84532) |
| ----------- | -------------------------------------------- | -------------------- |
| P2P Diamond | `0x4cad6eC90e65baBec9335cAd728DDC610c316368` | `DIAMOND_ADDRESS`    |
| USDC        | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` | `USDC_ADDRESS`       |

See [the deployment script](../../scripts/deploy-kontigo.ts) for parameters.
The requested network must match the RPC chain ID in every mode. Set
`PER_TX_CAP_USDC`, `PER_USER_DAY_CAP_USDC` and `GLOBAL_DAY_CAP_USDC`
explicitly. On every network the script stops if the Diamond does not lead to a
readable user blacklist, because the contract would refuse every order. The initial
deployment and verification require `CIRCLE_IDS=7`, VEN, channel 49 and a
maximum of 5 USDC per order and per wallet per UTC day. Set the pilot global cap
to 25 USDC per UTC day. Set the immutable ceilings at deployment to 200 USDC per
order, 1,000 per wallet per UTC day and 50,000 globally per UTC day.
The script refuses a per-order cap at or
below the Diamond's live small-order threshold, or a Diamond that does not report
one. A cancelled 5 USDC test can use the entire daily allowance of a pilot wallet.
Tests of 2.50 USDC leave room for one retry while they stay above the threshold.

Keep the pilot caps until both teams confirm the test succeeded.
After both teams approve opening access, the Safe can call `finishPilot()`
once, which lets the verifier verify wallets if one is set. Leaving pilot mode is
permanent, does not increase limits and makes the pilot verification script fail.
The script also fails if a verifier is set during the pilot.
The Safe can separately raise operating caps within the immutable ceilings.
Launch caps are 200 USDC per order, 1,000 per wallet per UTC day and 2,500
globally per UTC day. The contract rejects `INR`. After agreeing on a new market
with P2P.me, the Safe can change the currency and channel
with `setMarket` and update the circle allowlist with `setCircle` while
entries are paused. The whole-céntimo check applies only to the code `VEN`.
Keep the payment route direct for existing orders.

Mainnet requires `OWNER_SAFE`. Whenever this address is supplied, set
`OWNER_SAFE_SIGNERS` to the approved comma-separated addresses and
`OWNER_SAFE_THRESHOLD` to the approved threshold (at least two). The script
checks the Safe before deployment, before offering ownership and during
the final read-only check. It compares the latest signer set and threshold
with those inputs. Confirm those inputs independently before use.
After the Safe accepts ownership, check the deployment with
`CHECK_INTEGRATOR` and `DEPLOY_TX` from the same build. It also lists every wallet
already verified: confirm each one. Use `PRE_WHITELIST=1`
only before registration, then repeat without it. The integrator address,
proxy implementation, operator and Safe are pending.
