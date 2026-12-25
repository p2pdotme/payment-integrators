# CashbackVault

`contracts/integrators/cashback-vault/CashbackVault.sol`

## What it serves

PayQR merchants, the ones on the
[Merchant Terminal Integrator](merchant-terminal.md), get 0.1% to 1% USDC cashback
on completed BUY orders of 10 to 300 USDC.

**It is not an integrator.** It places no orders, gets no callbacks from the Diamond
and needs no whitelisting. It reads orders from the Diamond and merchant status from
the integrator, and pays from USDC that the team sends to it. It never touches
merchant balances, and the integrator does not know that it exists.

## How a merchant gets paid

1. The merchant calls `join()` once.
2. Customers pay as always. Each completed BUY order earns cashback at the
   merchant's rate for that UTC day.
3. The cashback is on hold for 14 days, then open to claim for 30 days.
4. The merchant calls `claim(items, to)` for one or more orders. Any order that does
   not qualify reverts the whole claim. A claim must come to at least 0.10 USDC after
   the limits. A small fee (1 cent, at most 5) goes to `gasAccount`, which pays for
   sponsored gas.

`cashbackOf(orderId, rateBps, proof)` is the dry run: it returns why an order is or is
not payable, for whom, how much before the limits and from when. `claim` uses the same checks.

## Which orders pay

`_check` is the only place that decides. The first check that fails gives the
`Reason`:

- placed through this integrator, COMPLETED, and a BUY
- completed while the program ran and after the merchant joined. A merchant that is not
  on the launch list also waits 7 days, counted from joining or from the program start,
  whichever is later
- 10 to 300 USDC, in the merchant's registered currency, with that country switched on
- not voided
- the LP is not the merchant or an account linked to it, and neither the LP nor an
  account linked to it is blocked
- neither the merchant nor an account linked to it is blocked here or frozen in the
  integrator
- not paid before, after the hold, inside the claim window, with a valid rate

Payment-link orders have the merchant's `UserProxy` as `order.user`. The vault finds
the owner by recomputing the proxy's CREATE2 address from the `proxyImpl` registered on
the Diamond, so a contract that only claims to be a proxy is never paid as one.

## Rates

0.1% needs no proof. A higher rate, up to 1%, needs a Merkle proof against the root of
the day the payment completed. `postDay` sets a day's root once, before that day starts
and at most 2 days ahead. After that nobody can change it, the owner included.

Leaf: `(address merchant, uint32 day, uint16 rateBps)`, in OpenZeppelin's
`StandardMerkleTree` format. `day` is days since 1970-01-01.

## Limits

Counted by the date of the payment, not of the claim. What is above a limit is dropped.

| Limit                                         | Default  |
| --------------------------------------------- | -------- |
| Per merchant and day                          | 20 USDC  |
| Per merchant and month                        | 60 USDC  |
| Per new merchant and month (first two months) | 10 USDC  |
| All merchants together per month              | 300 USDC |

Linked accounts share one set of limits. The owner lowers a limit at once. A raise waits
48 hours. After that anyone can apply it with `applyPendingLimits()`, for 7 days.

## Roles

| Role            | Can                                                                                                                                                                                       |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Owner (a Safe)  | everything below, set roles, limits, the launch list, the claim fee and `gasAccount`, switch countries on and off, undo blocks, links, voids and pauses, end the program, `rescue` tokens |
| `ROLE_BOT`      | post a day's rates                                                                                                                                                                        |
| `ROLE_FRAUD`    | void an order during its hold, block wallets, link accounts                                                                                                                               |
| `ROLE_GUARDIAN` | pause, block wallets, link accounts                                                                                                                                                       |

`renounceOwnership` is disabled, and ownership moves in two steps.

## What to know before relying on it

- **The owner can take the USDC out** (`rescue`). The 48 hour delay guards against
  mistakes, not against a stolen owner key. Keep only a small balance in the vault.
- **A stolen bot key** can post wrong rates for coming days, at most 2 days ahead, until
  the owner revokes it. They are at most 1% and stay under the limits. It cannot move money.
- **If the Diamond changes** its order layout, the vault is built to stop paying, not to
  pay wrongly: an order that does not carry its own id is refused.
- **Not upgradeable.** `diamond`, `usdc`, `integrator` and `proxyImpl` are immutable. A new
  integrator version needs a new vault. End the old one first (`endProgram`), and start
  the new one after its `endedAt`: a vault cannot see what another one paid.

## External contracts

|                              | Base mainnet                                 | Base Sepolia                                              |
| ---------------------------- | -------------------------------------------- | --------------------------------------------------------- |
| P2P Diamond                  | `0x4cad6eC90e65baBec9335cAd728DDC610c316368` | `0xeb0BB8E3c014D915D9B2df03aBB130a1Fb44beb9`              |
| USDC                         | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` | `0x4095fE4f1E636f11A95820BA2bB87F335Bd1040d` (test token) |
| Merchant Terminal Integrator | `0x1441d981B27392157d0670Fad43A0e3316d88409` | —                                                         |

The vault is not deployed yet.

## Deploy

`scripts/deploy-cashback-vault.ts` is a dry run unless `DRY_RUN=0`. The env vars are listed
at the top of the file. On Base mainnet it accepts only the three addresses above.
Afterwards the Safe calls `setRoles`, `setCountry` and `setLaunchList`, and sends USDC to
the vault.

## Tests

`npx hardhat test test/cashback-vault-*.test.ts`
