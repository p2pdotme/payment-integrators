# Merchant terminal (V4)

Source: [`contracts/integrators/merchant-terminal/`](../../contracts/integrators/merchant-terminal/)

A shop takes local money (UPI, PIX and others) and receives USDC on Base. The customer pays a liquidity provider (LP) of p2p.me. When the LP confirms the payment, p2p.me's Diamond releases USDC. This contract checks every order, holds the USDC for the shop, and pays it out as USDC or as local money.

In the code a shop is called `merchant`. "V3" is the version before this one. "The Safe" is the multi-signature wallet that controls the contract.

## The contracts

| Contract                                                                       | Job                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MerchantTerminalIntegrator`                                                   | Holds all shop money, all limits and all rights.                                                                                                                                                                                                          |
| `LinkRouter`                                                                   | The only address that may place, mark paid and cancel payment-link orders (`trustedRelayer`). It checks the link's wallet, and for every step after the placement also the customer's signature. It holds no money and has no owner.                      |
| `TerminalPriceClient`                                                          | The price list. One unit of any product costs 0.000001 USDC, so the `quantity` of an order is its price in USDC with 6 decimals. No owner, nothing to change. The caller of an order names the price client; the integrator reads only the price from it. |
| `PaymentLinksLib`, `MerchantRegistryLib`, `SettlementLib`, `MerchantImportLib` | Libraries. Each is deployed on its own and linked into the integrator. Their code runs in the integrator's storage.                                                                                                                                       |

`LinkDisputeLib` and `MerchantTypes` are compiled in and not deployed.

The relayer is a separate Node service with its own repository. It drives the wallets of the payment links. It has no rights on the integrator.

## How money moves

### Sale at the counter

1. The shop's wallet calls `userPlaceOrder(client, productId, quantity, currency, circleId, pubKey)`.
2. The integrator places the order on the Diamond through the shop's own `UserProxy`. The Diamond calls `validateOrder`, which applies the limits.
3. The customer pays the LP. The shop's device marks the order paid. The LP confirms.
4. The Diamond sends the USDC to the shop's proxy and calls `onOrderComplete`. The integrator pulls the USDC in, takes the fee (0 now) and credits the rest to the shop, locked for the hold time of the currency the customer paid in.

### Sale through a payment link

1. The customer has no wallet. The link has its own smart wallet, driven by the relayer. That wallet calls `LinkRouter.place`, and the Router calls `relayerPlaceOrder`. The shop that gets the money comes from the link, never from the caller.
2. The customer taps "I have paid". This needs the link's wallet and a signature from the key in the customer's browser, for this one order. The Router checks both and calls `relayerMarkPaid`.
3. The LP confirms. From here on it is the same as a counter sale.

The Diamond lets only the order's user mark it paid, cancel it or dispute it. At the counter that is the shop's wallet. For a link order it is the shop's proxy, because the shop is not there. Only the integrator can speak through that proxy.

### Where the money is

All of it sits on the integrator. There is no separate vault. `totalOwed` is the sum of all shop balances, and this always holds:

```
usdc.balanceOf(integrator) >= totalOwed
```

USDC above `totalOwed` belongs to no shop: fees, and USDC that somebody sent straight to the contract. Only that part can be collected with `skimExcess`.

## Who can do what

`superAdmin` is the Safe. It is set in the constructor and has full control from the first block. A plain wallet is refused: the address must hold more than 23 bytes of code.

Everybody else gets single jobs from the Safe. A job is a switch, not a level: no job includes another one. `rolesOf(who)` is the sum of the bits, and one wallet can hold several.

| Job        | Bit | Allows                                                             |
| ---------- | --- | ------------------------------------------------------------------ |
| PAUSER     | 1   | pause new payments, once                                           |
| SUPPORT    | 2   | freeze a shop, clear a link's strikes                              |
| MANAGER    | 4   | unfreeze a shop, set one shop's daily limit                        |
| FINANCE    | 8   | close a stuck fiat withdrawal                                      |
| FACE_CHECK | 16  | raise a shop to 30 sales a day after its face check, once per shop |

`setRoles(who, roles)` replaces all jobs of that wallet. To add one, read `rolesOf` first and send the full sum. 0 takes all jobs away. The Safe passes every job check without holding a job. A missing job reverts with `MissingRole(bit)`, a Safe-only action with `OnlySuperAdmin()`. Only `revokeLink` (the link's owner or the Safe) and `resetLinkStrikes` revert with `NotLinkOwner()`, because the link's owner can call them too.

| Action                                        | Function                                                                                  | Who                          |
| --------------------------------------------- | ----------------------------------------------------------------------------------------- | ---------------------------- |
| Give and take jobs                            | `setRoles`                                                                                | Safe                         |
| Hand control to another Safe                  | `transferSuperAdmin`, then `acceptSuperAdmin` from the new one                            | Safe                         |
| Set a shop's fee                              | `setFee`                                                                                  | Safe                         |
| Collect fees and other surplus                | `skimExcess`                                                                              | Safe                         |
| Daily limit of all shops without their own    | `setDailyLimit`                                                                           | Safe                         |
| Cap per sale for a currency                   | `setPerTxCap`                                                                             | Safe                         |
| Allowed range for both                        | `setLimitBounds`                                                                          | Safe                         |
| Ceiling for a shop's own daily limit          | `setMerchantDailyCeiling`                                                                 | Safe                         |
| Hold time                                     | `setSettlementPeriod`, `setLockPeriod`                                                    | Safe                         |
| Set the Router                                | `setTrustedRelayer`                                                                       | Safe                         |
| Switch link orders off and on                 | `setLinkOrdersEnabled`                                                                    | Safe                         |
| End a pause early                             | `unpause`                                                                                 | Safe                         |
| Stop withdrawals, end that stop early         | `stopWithdrawals`, `resumeWithdrawals`                                                    | Safe                         |
| Move the balance of a shop frozen for 90 days | `adminEscheat`                                                                            | Safe                         |
| Pause new payments                            | `pause`                                                                                   | PAUSER                       |
| Freeze a shop                                 | `freezeMerchant`                                                                          | SUPPORT                      |
| Revoke a link (final)                         | `revokeLink`                                                                              | the link's owner or the Safe |
| Clear a link's strikes                        | `resetLinkStrikes`                                                                        | SUPPORT or the link's owner  |
| Unfreeze a shop                               | `unfreezeMerchant`                                                                        | MANAGER                      |
| Set one shop's daily limit                    | `setMerchantDailyLimit`                                                                   | MANAGER                      |
| Confirm a face check                          | `confirmFace`                                                                             | FACE_CHECK                   |
| Close a stuck fiat withdrawal                 | `adminAbortWithdrawal`, `adminForceSettle`, `adminForceUnwedge`, `adminForceAbandonWedge` | FINANCE                      |
| Credit a completed sale that was missed       | `sweepStrandedBuy`                                                                        | anyone (see Recovery)        |

### The people

The Safe is planned with four owners, and two of them must sign. That is a setting of the Safe. The integrator sees only the Safe's address.

- One person alone can use only the jobs given to their own wallet. An owner of the Safe who has no job can do nothing alone.
- No job can send USDC to an address of its choice, set a fee, change a limit or a hold time for all shops, change the Router, give jobs, end a pause or stop the withdrawals of all shops. (A freeze stops everything for one shop, see Freezing a shop.)
- Two owners together, through the Safe, can do everything marked "Safe".

Nobody, not even the Safe, can:

- withdraw a shop's balance (one exception: a shop that was frozen for 90 days without a break);
- choose the bank account of a payout, because only the shop can call `deliverFiatPayout`;
- change the fee of an order that is already placed, or take a fee from money that is already credited;
- open a link again that was revoked here;
- change the code, the Diamond, the USDC address or the list of earlier integrators;
- keep the withdrawals of all shops stopped for more than 72 hours without 7 open days before the next stop. (A freeze is for one shop only and does not end by itself.)

The wallet that deploys the contracts has no rights at all. The constructor does not store it.

### Handing control over

`transferSuperAdmin(next)` only proposes. `next` must be a contract and must call `acceptSuperAdmin()` within 7 days. `transferSuperAdmin(address(0))` cancels a proposal. The old Safe keeps nothing, not even jobs it had given itself. The jobs of all other wallets stay: list them with `scripts/list-admins.ts` and take away what is not wanted. Changing the owners of the Safe happens inside the Safe and needs no call here.

### Two emergency stops

Both end by themselves.

|           | New payments                                                                                                                                                      | Withdrawals                                                                                                                                                                             |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Start     | `pause()`: PAUSER or the Safe                                                                                                                                     | `stopWithdrawals()`: the Safe                                                                                                                                                           |
| Stops     | counter sales, link sales, new links                                                                                                                              | `withdrawUSDC`, `withdrawFiat`, `withdrawFiatIn`                                                                                                                                        |
| Lasts     | 72 hours                                                                                                                                                          | at most 72 hours                                                                                                                                                                        |
| End early | `unpause()`: the Safe                                                                                                                                             | `resumeWithdrawals()`: the Safe                                                                                                                                                         |
| Use again | It uses up the caller's PAUSER job, and the Safe must give the job back. The Safe itself needs no job and can pause again. A running pause cannot be made longer. | Ending a stop early keeps the rest of the 72 hours for later. The full 72 hours are back after withdrawals were open for 7 days in a row.                                               |
| Read      | `paused()`, `pausedUntil()`                                                                                                                                       | `withdrawalsStoppedUntil()`. A new stop lasts 72 hours if withdrawals were open for 7 days since then, or never stopped. Else it lasts `stopLeft()` seconds, the rest an early end left |

Neither stop touches what is already under way. Completions, cancels, "I have paid", disputes, bank payouts already placed and every recovery path go on.

A third switch, `setLinkOrdersEnabled(false)`, has no time limit. It stops new link orders and customer cancels of link orders. Counter sales, "I have paid" and withdrawals go on.

### Freezing a shop

A freeze blocks the shop's sales, new links, withdrawals, payout delivery, profile changes and its own disputes. Sales that were already placed still complete and are credited. A freeze can be set before the shop has moved to this contract. It works on this contract only: a shop with money on an older contract has to be frozen there too. When a shop moves, a freeze on the older contract comes with it (see Shops from earlier versions). To unfreeze such a shop, call `importMerchant` first and `unfreezeMerchant` after it. An address that never signed up anywhere can only be unfrozen for good after it has signed up here.

After 90 days without a break the Safe can move the shop's whole balance with `adminEscheat(merchant, to)`. `escheatableAt(merchant)` shows from when. An unfreeze starts the 90 days again.

## Limits

They are checked in `validateOrder`, for counter orders and link orders.

| Limit                                                       | At the start                              | Who changes it                                                        |
| ----------------------------------------------------------- | ----------------------------------------- | --------------------------------------------------------------------- |
| Sales a day for a shop without its own limit (`dailyLimit`) | 5                                         | Safe, `setDailyLimit`, inside the range                               |
| After the optional face check                               | 30, stored as the shop's own limit        | FACE_CHECK, `confirmFace`: once per shop, never lowers a limit        |
| A shop's own limit (`merchantDailyLimit`)                   | none                                      | MANAGER, `setMerchantDailyLimit`, up to the ceiling. 0 clears it      |
| Ceiling for own limits (`merchantDailyCeiling`)             | 25                                        | Safe, `setMerchantDailyCeiling`                                       |
| Cap per sale (`perTxCap(currency)`)                         | 50 USDC for INR, 100 USDC for all others  | Safe, `setPerTxCap`, inside the range. 0 goes back to the start value |
| Range (`limitBounds`)                                       | 1 to 30 sales a day, 1 to 100 USDC a sale | Safe, `setLimitBounds`                                                |

- The face check itself happens outside the contract. `confirmFace` only records the result. It refuses an address that is not a shop (`NotRegistered`), and it moves a shop that is still on an earlier version.
- A day is a UTC day. `getDailyTxInfo(merchant)` gives today's counted sales and the limit that applies. Reserved link orders are not in that number.
- The cap follows the currency of the sale, not the one the shop registered with. The Diamond passes the order's currency to `validateOrder` and accepts only a circle of that currency, so the customer really pays in it. A link's currency is fixed when it is made. `setPerTxCap` and `setLockPeriod` accept only a code in capital letters (`InvalidCurrency`), because a typing mistake would set a value that no shop ever uses.
- Lowering the range works at once for `dailyLimit` and the caps. A shop's own limit, also the 30 from a face check, is held down only by the ceiling (`setMerchantDailyCeiling`), also at once. To lower the limit of every shop, change both.
- The range cannot start above the ceiling for own limits. To raise the minimum above it, raise the ceiling first.
- A counter sale counts when it is placed. A link order only reserves a place when it is placed, and counts when it is marked paid. A new link order needs `counted + reserved < limit`. A counter sale looks only at counted sales, so unpaid link orders never block the till.
- "I have paid" is never refused because of the limit. A day can therefore end above the limit, by the link orders that were already open.
- A cancel on the same day gives the place back.
- If a MANAGER clears the limit of a shop that passed the face check, the shop is back on `dailyLimit`. `confirmFace` does not work a second time, so the MANAGER sets a number instead.
- `confirmFace` never lowers a limit: a shop that has 30 or more keeps it. If a MANAGER gave a shop fewer than 25, the call reverts (`LimitAlreadySet`) until the MANAGER clears that limit. If the Safe has put the ceiling below 30, the shop gets at most the ceiling.

## Fee

The fee is 0 for every shop until the Safe sets one with `setFee(merchant, bps)`. 100 bps is 1%, and 10,000 (100%) is the maximum.

- It is set per shop and applies only to orders placed from then on. Each order keeps the rate it was placed with (`orderFeeBps`).
- It is taken once, when the sale is credited, and rounded down. It is never taken from a balance, a withdrawal or a refund.
- `FeeTaken` reports it. The event is not emitted when the fee is 0. `OrderCompleted.amount` is what the shop got after the fee.
- It is not sent anywhere. It stays on the integrator above `totalOwed` until the Safe calls `skimExcess(to)`, which sends everything above `totalOwed` to `to`.

## Payment links

### Making a link

```solidity
createLink(uint256 salt, uint96 amount, bytes32 currency, uint64 expiresAt, uint32 maxUses, bytes encryptedConfig)
    returns (bytes32 linkId)
```

The contract makes the id itself: the last 28 bytes of `keccak256(abi.encode(merchant, salt))`, then the fixed ending `00000004` (`PaymentLinksLib.computeLinkId`). The app picks a random salt and can work out the id before it sends. A salt works once per shop (`LinkExists`).

The ending marks the version. Ids with this ending belong to V4 and are looked up only here. The next version needs an ending of its own.

| Field             | Meaning                                                                               |
| ----------------- | ------------------------------------------------------------------------------------- |
| `amount`          | 0: the customer types it. Otherwise the payment must match exactly. Not above the cap |
| `currency`        | fixed for the link, letters A to Z. Any currency p2p.me has. Decides cap and hold     |
| `expiresAt`       | 0: never                                                                              |
| `maxUses`         | how many payments the link takes. 0: no maximum                                       |
| `encryptedConfig` | at most 1,024 bytes. Only emitted, not stored                                         |

A link with `amount` 0 and `maxUses` 0 is a printed counter QR code.

The link also needs its wallet. The shop calls `LinkRouter.registerAgent(linkId, wallet)` after `createLink`, best in one batch. **Without it the link looks right but cannot be paid.** It works once per link. If the wallet is lost, revoke the link and make a new one.

### Life of a link

- Placing an order takes one use. A cancel before "I have paid" gives it back at once.
- A cancel after "I have paid" keeps the use, because that order can still be disputed and completed. `releaseLinkClaim(orderId)` gives it back. Anyone can call it, from 24 hours after placement, if no dispute is open.
- Each "I have paid" adds a strike, and a completion removes it. A strike that stays is a claim that did not lead to a completed sale. Strikes are information only. They never block a link.
- `revokeLink` is final. A link revoked here stays revoked, and its id cannot be used again.
- `isLinkActive` is the pay page's first check. It covers the link, the shop, the cap, a pause and the switch for link orders. It does not cover the daily limit, p2p.me's blacklist or a missing link wallet. `getLink` gives the record. `getMerchantLinks(owner, offset, limit)` lists the ids, revoked ones too.

### Links, QR codes and websites from V3

They keep working with the same link id.

1. As long as this contract has no record of an id, it reads the link live from V3 (`previousIntegrators(0)`).
2. The first payment, revocation or strike reset here copies the link (`LinkImported`). From then on only this record counts. The first payment also moves the shop.
3. The link keeps its wallet. `LinkRouter.linkAgent(linkId)` asks the V3 Router if it has no wallet itself. That answer counts only while both integrators name the same owner. Nobody has to register anything again.

Known limits:

- Uses are copied once. If a V3 payment that was open at that moment is cancelled later, V3 gives the use back only in its own record. A link with a maximum number of uses is then full one payment early here.
- After the copy, a payment or a revocation on V3 is not seen here, and V3 never sees one made here. So a link with a maximum number of uses can be paid on both, until V3 stops taking link payments (`setLinkOrdersEnabled(false)` there). While V3 is still in use, revoke on both.
- Strikes start again at 0.
- Only the newest earlier integrator is asked. Links of V2 and V1 are not taken over, so those shops make new ones.
- A link that was revoked on V3 before it was copied reads as revoked here and cannot be paid.
- `getMerchantLinks` lists links made here and links already copied. For the others, read V3's list too and drop doubles.
- An order placed on V3 is finished on V3, through the V3 Router.
- The maximum is the one of the link's currency here, and V3 used the one of the shop's registered currency. A link with a fixed amount above the maximum of its own currency stops working (`isLinkActive` is false), and the shop makes a new one.

### Shops from earlier versions

They do not register again, and `registerMerchant` refuses them (`AlreadyRegistered`). The record is copied on first use: `userPlaceOrder`, `createLink`, a face check, or the first payment on one of their links. Anyone can also call `importMerchant(merchant)`. `updateProfile` does not copy the record, so call `importMerchant` before it.

- Copied: name, currency, encrypted payout handle, business sector, frozen flag.
- Not copied: balances, the day's count, the shop's own limit, open withdrawals. A shop that moves starts with the general limit of 25 sales a day, like a new one.
- Up to five earlier integrators are searched, newest first. The list is fixed in the constructor.
- A shop arrives frozen if the contract its record comes from has it frozen, or any newer one. Staff may have frozen it on V3 while its record was still on V2. A freeze on an older contract than that does not count, because the newer one has lifted it. An address that is registered nowhere, but was frozen on an earlier contract, is frozen when it signs up here.
- Small letters in a currency code become capitals. A shop whose code has other characters registers again. A frozen shop is always copied.
- If an earlier contract knows the shop, but its record cannot be read, the call fails (`UnreadableRecord`). Send it again with more gas.
- Money stays where it was credited. A V3 balance is withdrawn on V3.

### Disputes on link orders

The customer signs, and the Router files it (`LinkRouter.dispute`, `LinkRouter.appeal`). The shop can file one itself with `linkDispute(linkId, orderId, redactTransId, appeal)`, from 6 hours after placement. An appeal has no such wait. This works for link orders only, and no emergency stop blocks it.

p2p.me sets the other rules: only an order that was cancelled after "I have paid", 15 minutes to 24 hours after placement, once per order.

## Hold time

The money of a sale is locked for the hold of the currency it was paid in, whatever currency the shop registered with. So a shop or a website can take several currencies, and each payment waits as long as its own. The contract notes the currency when the order is placed. It stays the same when the sale completes late, comes back after a cancel, or is brought in with `sweepStrandedBuy`.

Money that comes back from a withdrawal and is locked again (see Recovery) waits as long as the shop's registered currency, because it can come from many sales.

`settlementPeriod` is the default, 10 minutes at the start. `setLockPeriod(currency, seconds)` sets one currency, and 0 clears it. Both must be between 1 minute and 30 days. A change applies to new credits only.

The unlock time is rounded up to a step of `hold / 64 + 1` seconds. Money is never free early, and it is free at most one step later:

| Hold       | Step             |
| ---------- | ---------------- |
| 10 minutes | 10 seconds       |
| 36 hours   | about 34 minutes |
| 15 days    | about 5 h 38 min |

Sales with the same unlock time share one entry in the shop's list (`getMerchantBuckets`). A new sale uses an entry again whose money is free, after moving that money to another free entry. So with one hold time the list has at most 66 entries, however many sales the shop makes. A shop with several currencies has up to 65 locked entries for each different length of hold, not for each currency: with 15 days for INR and 36 hours for all others, at most 131 in total. A withdrawal puts all free money into one entry. The list has no order, and an entry is not one sale.

Only many changes of the hold, or four or more different lengths at the same time, can bring the list to its cap of 256 entries. Even then a credit never fails. The new money joins the next later entry and waits a little longer. If there is no later one, it joins the last entry, and that entry waits as long as the new money. Money is never free early.

`getMerchantBalance(merchant)` returns `(pending, available, totalDeposited, isFrozen)`.

## Withdrawals

A shop can withdraw only free money, only while it is not frozen, and only while withdrawals are not stopped.

**USDC.** `withdrawUSDC(amount)` sends it to the shop's wallet.

**Local money.** One withdrawal at a time per shop.

1. The shop calls `withdrawFiat(amount, circleId, pubKey, "")` for its registered currency (the last argument is not used), or `withdrawFiatIn(amount, circleId, currency, pubKey)` for another one. The integrator funds the shop's proxy and places a sell order. The shop needs a saved payout handle.
2. When an LP has accepted, the shop calls `deliverFiatPayout(orderId, encPayout)`. Only the shop can. p2p.me's sell fee is taken from the shop's free money at this step. If too little is free, the call reverts with `InsufficientAvailableBalance`, so the shop must not withdraw its last free USDC. The call also succeeds if the Diamond cancels the order at this moment. Only the event `WithdrawalUpiDelivered` means that the payout was delivered.
3. After the LP has paid and the order is completed on the Diamond, anyone can call `finalizeWithdrawal(orderId)`. This frees the shop for the next withdrawal.

### Recovery

| Function                 | Who                                                                           | When                                                                                                    | Result                                                                                                                 |
| ------------------------ | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `finalizeWithdrawal`     | anyone                                                                        | sell order completed on the Diamond                                                                     | Closed. USDC of this withdrawal that the payout did not use is credited back, locked                                   |
| `reconcileWithdrawal`    | anyone                                                                        | sell order cancelled, and there was no dispute on it                                                    | Closed. The refund is credited: free at once if the payout was never delivered and the shop is not frozen, else locked |
| `adminForceSettle`       | FINANCE                                                                       | sell order cancelled, also with a dispute, and also after it was completed                              | Closed. The refund is credited, locked                                                                                 |
| `adminAbortWithdrawal`   | FINANCE                                                                       | shop frozen, payout not delivered                                                                       | Closed. The money is taken back from the proxy and credited, locked                                                    |
| `adminForceUnwedge`      | FINANCE                                                                       | shop frozen. Meant for an order that does not end on the Diamond, and for money from p2p.me's insurance | What has come back is credited, locked. Closed only when everything that was put in is back                            |
| `adminForceAbandonWedge` | FINANCE                                                                       | shop frozen. Meant for an order whose refund will never come                                            | Closed. What is on the proxy at that moment is credited, locked. A refund that comes later can still be collected      |
| `sweepStrandedBuy`       | anyone while the whole sale is on the shop's proxy, else the shop or the Safe | sale completed on the Diamond but not credited here, and no fiat withdrawal is open                     | Credited once, with the order's fee and a normal hold. Also for an order that was cancelled first and completed later  |
| `releaseLinkClaim`       | anyone                                                                        | link order cancelled, 24 hours after placement, no open dispute                                         | The link gets its use back                                                                                             |
| `adminEscheat`           | Safe                                                                          | shop frozen for 90 days without a break                                                                 | The whole balance goes to the address the Safe names                                                                   |
| `skimExcess`             | Safe                                                                          | USDC above `totalOwed`                                                                                  | It goes to the address the Safe names                                                                                  |

A withdrawal never gives back more than was put into it, the amount plus the sell fee. A recovery takes from the shop's proxy at most that, minus what came back before (`withdrawals(orderId).returned`), and credits exactly what it takes. `finalizeWithdrawal` also subtracts what p2p.me took for the payout (`taken`). So after a payout that really happened there is normally nothing to take, and USDC that somebody else sent to the proxy stays there. The FINANCE functions do not subtract it, because p2p.me can send the money back while its order still says "paid" or "completed".

**Money that comes back after the end.** Two things can send USDC to the shop's proxy after a payout was completed, and even after `finalizeWithdrawal`:

- p2p.me takes the payout back. That is the ruling on a dispute: in one transaction the order becomes cancelled, and the amount plus the fee go to the proxy. FINANCE collects it with `adminForceSettle`.
- p2p.me's insurance pays, and the order stays completed. SUPPORT freezes the shop, FINANCE collects it with `adminForceUnwedge`, MANAGER unfreezes the shop.

This works until everything that was put in is back (then `WithdrawalAlreadySettled`). It has to wait while the shop has another withdrawal open (`WithdrawalInFlight`), because that one's USDC lies on the same proxy.

**A missed sale that is only partly there.** If a withdrawal ended while a missed sale lay on the same proxy, it may have taken part of the sale's USDC. The shop has that part in its balance already, with the hold of that withdrawal instead of the hold of the sale's currency. `sweepStrandedBuy` then closes the sale for good with what is left. Do that only when the withdrawal's order is final at p2p.me. If its refund came afterwards, it would stay on the shop's proxy until FINANCE can collect it through a later withdrawal.

A shop cannot start a dispute or an insurance claim about a fiat withdrawal itself. p2p.me accepts them only from the shop's proxy, and the integrator has no call for it.

## What changed from V3

### Removed

| V3                                                                              | Use in V4                                          |
| ------------------------------------------------------------------------------- | -------------------------------------------------- |
| `setRole`, `roleOf`, `adminRole`, `admins`, `isAdmin`, `isManager`, `isFinance` | `setRoles`, `rolesOf`                              |
| `addOwner`, `removeOwner`, `isOwner`, `ownerCount`                              | nothing: there are no owners. Read `superAdmin`    |
| `setPreviousIntegrators`                                                        | the constructor. Read `previousIntegrators(index)` |
| events `AdminRoleSet`, `AdminAdded`, `AdminRemoved`                             | `RolesSet`                                         |
| events `OwnerAdded`, `OwnerRemoved`, `OwnershipTransferred`                     | `SuperAdminTransferred`                            |
| errors `NotAuthorized`, `OnlyOwner`                                             | `MissingRole`, `OnlySuperAdmin`, `OnlyMerchant`    |
| errors `RaiseNeedsSuperAdmin`, `CannotRemoveSuperAdmin`, `LastOwner`            | nothing                                            |

### New

| V4                                                                                                                                               | For                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| `setRoles(who, roles)`, `rolesOf(who)`, event `RolesSet`, errors `MissingRole(role)`, `UnknownRole`                                              | jobs                                                    |
| `confirmFace(merchant)`, `faceChecked(merchant)`, error `LimitAlreadySet`                                                                        | face check                                              |
| `setFee(merchant, bps)`, `feeBps(merchant)`, `orderFeeBps(orderId)`, events `FeeSet`, `FeeTaken`                                                 | fee                                                     |
| `pausedUntil()`                                                                                                                                  | end of the pause                                        |
| `stopWithdrawals()`, `resumeWithdrawals()`, `withdrawalsStoppedUntil()`, `stopLeft()`, event `WithdrawalsStoppedSet`, error `WithdrawalsStopped` | withdrawal stop                                         |
| last fields `taken` and `returned` of `withdrawals(orderId)`                                                                                     | what p2p.me took, what came back                        |
| `previousIntegrators(index)`, `LinkRouter.previousRouter()`                                                                                      | earlier versions                                        |
| event `LinkImported(linkId, owner)`                                                                                                              | a V3 link was copied                                    |
| error `OnlyMerchant`                                                                                                                             | payout delivery by somebody else                        |
| error `UnreadableRecord(previous)`                                                                                                               | an earlier version's record could not be read: more gas |
| `TerminalPriceClient`                                                                                                                            | price list                                              |

### New arguments

|                                          | V3                                       | V4                                                                            |
| ---------------------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------- |
| constructor `MerchantTerminalIntegrator` | `(diamond, usdc, owners[])`              | `(diamond, usdc, safe, previous[])`                                           |
| constructor `LinkRouter`                 | `(integrator)`                           | `(integrator, previousRouter)`                                                |
| `createLink`                             | `(bytes32 linkId, ...)`, returns nothing | `(uint256 salt, ...)`, returns the `linkId`. The other arguments are the same |

### Same signature, other caller or meaning

| Name                                                                                                                      | V3                                              | V4                                                                             |
| ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------ |
| `pause`                                                                                                                   | any owner, no end, withdrawals too              | PAUSER or the Safe, 72 hours, new payments and new links only, uses up the job |
| `unpause`                                                                                                                 | any owner                                       | the Safe                                                                       |
| `paused`                                                                                                                  | also true for withdrawals                       | says nothing about withdrawals                                                 |
| `setPerTxCap`, `setDailyLimit`, `setLinkOrdersEnabled`                                                                    | MANAGER or higher                               | the Safe                                                                       |
| `setLimitBounds`, `setMerchantDailyCeiling`                                                                               | owners lower, the super-admin raises            | the Safe                                                                       |
| `unfreezeMerchant`                                                                                                        | SUPPORT or higher                               | MANAGER                                                                        |
| `freezeMerchant`, `revokeLink`, `resetLinkStrikes`, `setMerchantDailyLimit` and the four `admin...` withdrawal recoveries | the level or a higher one                       | exactly that job, or the Safe                                                  |
| `deliverFiatPayout`                                                                                                       | the shop or an owner                            | the shop                                                                       |
| `sweepStrandedBuy`                                                                                                        | the shop or an owner                            | anyone, if the whole sale is there. Emits `OrderCompleted` too                 |
| `finalizeWithdrawal`                                                                                                      | credits what is left on the proxy               | only what the payout did not use                                               |
| `reconcileWithdrawal`, `adminForceSettle`, `adminForceUnwedge`, `adminForceAbandonWedge`                                  | closes the withdrawal                           | also after it was closed, until everything that was put in is back             |
| `setPerTxCap`, `setLockPeriod`                                                                                            | any currency code                               | capital letters only                                                           |
| `acceptSuperAdmin`                                                                                                        | any address. The old super-admin stays an owner | contracts only. The old super-admin keeps nothing                              |
| `getLink`, `isLinkActive`, `revokeLink`, `resetLinkStrikes`, `LinkRouter.linkAgent`                                       | own links                                       | V3's links too                                                                 |
| `dailyLimit` at the start                                                                                                 | 25                                              | 5                                                                              |
| `perTxCap`, `lockPeriod`                                                                                                  | by the shop's registered currency               | by the currency of the payment                                                 |
| amount in `OrderCompleted` and `StrandedBuyRecovered`                                                                     | the whole sale                                  | after the fee                                                                  |
| unlock time in `OrderCompleted`                                                                                           | exact                                           | rounded up                                                                     |
| `getMerchantBuckets`                                                                                                      | about one entry per sale, oldest first          | shared entries, no order                                                       |
| `orderToMerchant`                                                                                                         | cleared by a cancel                             | kept after a cancel, cleared when the sale is credited                         |
| `MerchantDailyLimitSet`                                                                                                   | from `setMerchantDailyLimit`                    | from `confirmFace` too                                                         |

### What each part has to do

**Merchant app**

- Send a random `uint256` salt to `createLink`. The id now ends in `00000004`, so the app's own formula has to change (see Making a link).
- Look a link up here only. This contract answers for V3's links too. If it says `LinkNotFound`, do not offer a payment. Any other failed read is not an answer: try again, and do not ask V3 instead.
- Call `registerAgent` on the new Router.
- Pass `TerminalPriceClient` as `client`. Any product id works.
- On the withdraw page read `withdrawalsStoppedUntil()`, not `paused()`.
- Show V3 balances and V3's links as well.
- Show the cap and the hold of the currency that is chosen for the sale or the link, not of the shop's own one: `perTxCap(currency)`, `lockPeriod(currency)`. On V3 it is still the shop's own.
- Call `sweepStrandedBuy` only while the whole sale is on the shop's proxy. If less is there, let support look first (see Recovery).

**Relayer**

- The Router address is part of the EIP-712 domain, so customer signatures need the new address. Orders placed on V3 still need the V3 Router.
- V3 links keep their wallet. Do not make a new wallet for them.
- Staff checks that read `roleOf` must read `rolesOf`.
- Check an amount against `perTxCap` of the link's currency. For V3 it is still that of the shop's registered currency.
- Repair missed credits: if the Diamond says COMPLETED and there is no `OrderCompleted` here, call `sweepStrandedBuy(orderId)`. No right is needed.
- Send enough gas with an order, best from an estimate. On a copy of Base Sepolia a link payment took 1.6 to 1.7 million gas. When a shop moves with its first payment, its whole record is copied in the same transaction: about 0.9 million gas more, and up to 1.3 million more with the longest texts.

**Admin panel**

- Test one bit of `rolesOf`. Do not compare with `>=`.
- The Safe needs no job, so `rolesOf` is normally 0 for it. Check `superAdmin()` as well.
- Actions marked "Safe" have to be sent from the Safe.
- Show `pausedUntil()`, `withdrawalsStoppedUntil()`, `feeBps`, `faceChecked` and the shop's own limit.

**Indexers**

- `LinkImported` carries only the id and the owner. Read the terms with `getLink`.
- `FeeTaken` comes before `OrderCompleted` in the same transaction. The whole sale is the amount in `OrderCompleted` plus the fee.
- A sale that is credited later by `sweepStrandedBuy` emits `OrderCompleted` like any other, and `StrandedBuyRecovered` after it. Count the first one only. Both can come after `OrderCancelled` for the same order.
- `WithdrawalReconciled` can come several times for one order, also with 0. Add the amounts up, do not take the last one.

## Deploying

The scripts are in [`scripts/`](../../scripts/). Deploy from a new clone, made with `git clone -c core.autocrlf=false`, and let a second person check the code from a clone of their own, made the same way (`scripts/v4-compare-code.ts`). A hash of the source text is part of the code, and git on Windows can change the line ends without that setting.

The constructors need this order:

1. The Safe, with its owners.
2. The four libraries.
3. `MerchantTerminalIntegrator(diamond, usdc, safe, previous)`, linked to them. `previous` holds the earlier integrators, newest first: at most five, each one a contract. It can never be changed later. V3 must be first, because links are read from the first one. The constructor also creates `proxyImpl`.
4. `LinkRouter(integrator, previousRouter)`. `previousRouter` is V3's Router, or zero if there is none.
5. `TerminalPriceClient()`.
6. The Safe's first batch, see the table. It comes before the registration: until the hold is set, the money of a new sale would be free after 10 minutes, and a hold that is set later does not lock it again.
7. p2p.me registers the integrator on the Diamond. It takes two of their Safes, in this order: the Marketing Safe proposes the call (`proposeCoSigned(selector, paramsHash, 2)`, where `selector` is that of `registerIntegrator` and `paramsHash` the keccak256 of its ABI-encoded arguments), then the Dev Safe sends `registerIntegrator` itself. `scripts/deploy-merchant-terminal.ts` prints both. It is registered with `proxyImpl`, `usdcThroughIntegrator = false` and the cancel callback switched on. Read it back with `getIntegratorConfig` before the first payment. With `usdcThroughIntegrator = true` the USDC would arrive on the integrator without being credited to a shop, and `skimExcess` would take it.

What the Safe sets in its first batch:

| Setting                                | Why                                                                                                                                                      |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `setTrustedRelayer(router)`            | Without it no link payment works. It must be the `LinkRouter` and nothing else                                                                           |
| `setLockPeriod`, `setSettlementPeriod` | The hold is 10 minutes for every currency until this is set. The contract does not read V3's values, `scripts/v4-safe-setup.ts` puts them into the batch |
| `setPerTxCap`                          | Only where another cap than 50 (INR) or 100 USDC is wanted. Above 100 USDC needs `setLimitBounds` first                                                  |
| `setRoles`                             | Nobody has a job at the start                                                                                                                            |

Do not change or clear the Router while link orders are open. "I have paid", a cancel, and a customer's dispute or appeal work only through the Router that placed the order, and only while it is set here. Switch link orders off first (`setLinkOrdersEnabled(false)`), then wait until no link order is open and no dispute about one is running. The new Router needs the one in use as its `previousRouter`, not V3's. Without that, links made since lose their wallet and cannot be paid. `scripts/deploy-link-router.ts` deploys it that way, and `scripts/v4-safe-setup.ts` refuses any other.

Shops' own daily limits from V3 are not copied. A MANAGER can set them here before the shops move. A limit above 25 needs `setMerchantDailyCeiling` first. `scripts/v4-shop-limits.ts` lists the shops with a limit of their own on V3 and writes the batches for the Safe. The fee needs no setting.

After that the relayer and the apps get the new addresses, and the service that pays the gas of the link wallets must allow the new Router.

Notes for building and checking:

- `MerchantTerminalIntegrator.sol` is compiled with `runs: 50` (see `hardhat.config.ts`) to stay under the limit of 24,576 bytes. A test keeps at least 1,000 bytes free.
- `proxyImpl` is built with the same setting. Its bytecode is the same as V3's and differs from the standard `UserProxy` build (`runs: 200`). Compare it with a `runs: 50` build when checking the whitelist request.
- Verifying the integrator on a block explorer needs the addresses of the four libraries.

## Assumptions about p2p.me's Diamond, and known limits

The Diamond is not in this repository. This contract relies on the following.

- **Cancel callback.** It is off by default and is switched on per integrator. Without it, link uses and day places do not come back after a cancel, and `OrderCancelled` is not emitted. `releaseLinkClaim` still works.
- **Failed callbacks.** The Diamond finishes an order even if our callback fails. A sale that was not credited because of that is recovered with `sweepStrandedBuy`.
- **Sell orders.** The Diamond sends no callback for them, so fiat withdrawals are closed by the calls listed under Recovery.
- **A cancelled sale is not final.** p2p.me can reopen and complete it, with no time limit. If that happens after the link got its use back (a cancel before "I have paid", or `releaseLinkClaim`), the shop is credited, but the link counts one use fewer. A single-use link could then take one more payment. The shop can revoke the link and make a new one, and SUPPORT can freeze the shop meanwhile.
- **Disputes.** A dispute that nobody settles keeps holding the link's use. The shop can revoke the link.
- **Blacklist.** Every sale is checked against p2p.me's blacklist (`UserBlacklisted`). If the Diamond has none, the check is skipped. If one is set but does not answer, sales stop. A counter sale asks about the shop's wallet. A link sale asks about the wallet and about the shop's proxy on this contract. So only a ban of the wallet, or a freeze here, stops both. A freeze also stops withdrawals, a ban does not. A shop has another proxy on each version, so `scripts/v4-compare.ts` lists shops whose proxy is banned on an earlier version and that are neither banned nor frozen here.
- **Sell fee.** The Diamond reports amount plus fee for a sell order. If that number is missing or below the amount, payout delivery is refused (`OfframpFeeNotReady`).

Other limits:

- The relayer could place an order with a customer key it made itself and mark it paid. No USDC moves, because the LP checks their own bank first. It would cost the LP time and use up the shop's daily limit.
- There are no upgrades. Every version is a new contract, and the old one stays live until it is empty.

## Safety properties

- All USDC transfers use `SafeERC20`.
- Every function that moves money or places an order has a reentrancy guard. The Diamond's callbacks have a second one.
- `validateOrder`, `onOrderComplete` and `onOrderCancel` accept only the Diamond.
- The integrator uses `delegatecall` only for its four libraries. Their addresses are fixed when it is deployed.
- USDC on a shop's proxy can only go back to the integrator or into a p2p.me order.
- The payout handle is encrypted in the app. The contract stores the bytes, never reads them, and never puts them in an event. For a payout the app encrypts the handle for the LP. That copy can be seen in the transaction and in the event `Executed` of the shop's proxy.
