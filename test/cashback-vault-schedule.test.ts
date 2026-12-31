import { expect } from "chai";
import { ethers } from "hardhat";
import {
  loadFixture,
  takeSnapshot,
  time,
  type SnapshotRestorer,
} from "@nomicfoundation/hardhat-toolbox/network-helpers";
import {
  ARS,
  DAY,
  DEFAULT_LIMITS,
  HOUR,
  buildRates,
  deployCashbackFixture,
  makeOrder,
} from "./_cashback-vault-shared";

/**
 * Claim order and timing never change the total paid. For one fixed set of
 * payable orders, three claim schedules
 * (other batches, other order, other times) run from the same snapshot and
 * must pay the same totals.
 *
 * What a schedule cannot change, and why. `_payOrder` cuts each order to the
 * room left under three caps and books what it paid under all three, by the
 * day and month the payment completed in. The caps are nested: a group's day
 * lies inside the group's month, which lies inside the global month. So once
 * every order has been claimed, a bucket (one cap, for one day or month) is
 * either full, or it never cut anything and holds all that the buckets
 * inside it allowed. Either way it paid min(its cap, what is allowed inside
 * it), in whatever order the claims came:
 *  - the global total of a month: always, and so the total paid;
 *  - a group's total in a month: unless the global cap cuts that month and
 *    another merchant shares it. That split is first come, first served
 *    (documented at `claim`); only the sum is fixed;
 *  - a group's total on a day: only if neither its month cap nor the global
 *    cap cuts that month. If one does, the days claimed first get the room.
 * What one order or one member is paid does depend on the schedule, and so
 * does the number of claims (and fees): none of that is compared.
 *
 * MIN_CLAIM: a claim worth less than MIN_CLAIM after the caps
 * is refused and its orders stay unpaid, so a schedule that claims an order
 * cut to a few cents alone pays less than one that bundles it. The property
 * holds provided every claim reaches MIN_CLAIM. Here that is true by
 * construction: every cashback, and every cap that ever cuts one, is a
 * whole number of `unit`s, and a unit is at least MIN_CLAIM. So an order is
 * cut to nothing or to whole units, and a claim is worth either nothing or
 * at least MIN_CLAIM. A claim worth nothing is refused as ClaimTooSmall(0),
 * the only refusal `runSchedule` accepts; its orders lose nothing by staying
 * unpaid, because room under a cap never comes back.
 *
 * So an order that a cap cuts to between nothing and MIN_CLAIM never occurs
 * in this file. That such an order is refused alone and paid in a bundle is
 * pinned in cashback-vault-claim.test.ts, by the test "the $0.10 minimum is
 * checked on the claim's total after the caps: ...".
 */

const SEEDS = Array.from({ length: 20 }, (_, i) => i + 1);
const HOLD = 14 * DAY;
const CLAIM_WINDOW = 30 * DAY;
const MIN_CLAIM = 100_000n;
const MAX_PAYMENT = 300_000_000n;
const BPS = 10_000n;

// A fixed calendar, so that a seed is the same run whatever today's date is.
const JAN_1 = Date.UTC(2040, 0, 1) / 1000 / DAY;
const FEB_1 = Date.UTC(2040, 1, 1) / 1000 / DAY;
/** The payments of a seed fall on this many days in a row. */
const PAYMENT_DAYS = 8;

/** Index of the merchant outside the group; 0 is the group's lead. */
const OUTSIDER = 3;

const sum = (xs: readonly bigint[]) => xs.reduce((a, b) => a + b, 0n);
const min = (a: bigint, b: bigint) => (a < b ? a : b);
const uniq = (xs: readonly number[]) => [...new Set(xs)];
/** UTC month index, written independently of the contract's DateMath. */
const monthOf = (day: number) => {
  const d = new Date(day * DAY * 1000);
  return d.getUTCFullYear() * 12 + d.getUTCMonth();
};

/** Seeded PRNG (mulberry32): picks scenarios and schedules. */
function makeRng(seed: number) {
  let a = seed;
  const int = (n: number) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * n);
  };
  return {
    /** A whole number from 0 to n - 1. */
    int,
    /** A whole number from `lo` to `hi`, both included. */
    between: (lo: number, hi: number) => lo + int(hi - lo + 1),
    shuffle: <T>(xs: readonly T[]): T[] => {
      const out = [...xs];
      for (let i = out.length - 1; i > 0; i--) {
        const j = int(i + 1);
        [out[i], out[j]] = [out[j], out[i]];
      }
      return out;
    },
  };
}
type Rng = ReturnType<typeof makeRng>;

// ─── The scenario: orders and limits (no chain involved) ─────────────────

interface Order {
  id: number;
  /** Its merchant: an index into the fixture's `merchants`. */
  who: number;
  completedAt: number;
  day: number;
  rate: number;
  amount: bigint;
  /** amount * rate / 10,000: a whole number of units. */
  earned: bigint;
}

function buildScenario(seed: number) {
  const r = makeRng(seed);
  // The low bits of the seed say what it is about, so that the 20 seeds
  // cover all 16 combinations. The day cap binds in every seed.
  const across = (seed & 1) !== 0; // payments on both sides of a month end
  const withOutsider = (seed & 2) !== 0;
  const bindMonth = (seed & 4) !== 0;
  const bindGlobal = (seed & 8) !== 0;

  const unit = MIN_CLAIM + BigInt(r.int(25_000));
  const group = r.int(2) === 0 ? [0, 1] : [0, 1, 2];
  // From January 10th on: an account that joined on the 1st waits 7 days.
  const firstDay = across ? FEB_1 - r.between(2, 6) : JAN_1 + 9 + r.int(14);
  const orders: Order[] = [];
  for (let day = firstDay; day < firstDay + PAYMENT_DAYS; day++) {
    for (const who of withOutsider ? [...group, OUTSIDER] : group) {
      const rate = r.between(10, 100);
      const mostUnits = Number((MAX_PAYMENT * BigInt(rate)) / BPS / unit);
      for (let n = r.int(3); n > 0; n--) {
        const earned = BigInt(Math.min(r.between(1, 6), mostUnits)) * unit;
        orders.push({
          id: orders.length + 1,
          who,
          completedAt: day * DAY + r.int(DAY),
          day,
          rate,
          // The largest amount that earns `earned` once rounded down. It
          // loses as much to rounding as it can, so a vault that rounded
          // per claim, not per order, would pay more for a bigger batch.
          amount: min(((earned + 1n) * BPS - 1n) / BigInt(rate), MAX_PAYMENT),
          earned,
        });
      }
    }
  }

  // From the inside out, each cap that has to bind is set below the largest
  // total that reaches it: from half of that total to one unit under it. No
  // limit may rise above its default (a raise waits 48 hours): the orders of
  // a seed earn under 50 USDC in all, a day's under 6, so only
  // newAccountMonthCap needs care.
  const limits = { ...DEFAULT_LIMITS };
  const under = (buckets: Bucket[]) => {
    const most = Math.max(...buckets.map((b) => Number(b.inside / unit)));
    return BigInt(r.between(Math.ceil(most / 2), most - 1)) * unit;
  };
  const ofGroup = (b: Bucket) => b.orders[0].who !== OUTSIDER;
  limits.dayCap = under(bucketsOf(orders, limits).days.filter(ofGroup));
  if (bindMonth) {
    const { months } = bucketsOf(orders, limits);
    limits.monthCap = under(months.filter(ofGroup));
    // At most the group's cap: a claim held to its sender's own month cap,
    // not to the lead's, would make the total depend on who claims first.
    const most = min(limits.monthCap, DEFAULT_LIMITS.newAccountMonthCap);
    limits.newAccountMonthCap = BigInt(r.between(1, Number(most / unit))) * unit;
    // It is the outsider's cap, so it has to cut the outsider too: a cap
    // looked up for the month of the claim, by when the outsider may no
    // longer be new, would make the total depend on the time.
    const outsiders = months.filter((b) => !ofGroup(b));
    if (outsiders.length > 0) {
      limits.newAccountMonthCap = min(limits.newAccountMonthCap, under(outsiders));
    }
  }
  if (bindGlobal) {
    limits.globalMonthCap = under(bucketsOf(orders, limits).globals);
  }
  return { across, bindMonth, bindGlobal, group, orders, limits };
}
type Scenario = ReturnType<typeof buildScenario>;

// ─── The nested caps, worked out from the scenario alone ─────────────────

/** One cap for one day or month, with the orders that count against it. */
interface Bucket {
  name: string;
  orders: Order[];
  /** What the buckets inside it allow together (a day: what it earned). */
  inside: bigint;
  /** The cap is below that. */
  binds: boolean;
  /** min(cap, inside): what is paid in it, if `fixed`. */
  total: bigint;
  /** No schedule can change its total (see the top of the file). */
  fixed: boolean;
  /** The vault's counter for it. */
  booked: (f: Fx) => Promise<bigint>;
}

function bucketsOf(orders: Order[], limits: typeof DEFAULT_LIMITS) {
  const bucket = (
    b: Pick<Bucket, "name" | "orders" | "inside" | "booked">,
    cap: bigint
  ): Bucket => ({
    ...b,
    binds: b.inside > cap,
    total: min(b.inside, cap),
    fixed: true,
  });
  const allowed = (buckets: Bucket[]) => sum(buckets.map((b) => b.total));

  const days: Bucket[] = [];
  const months: Bucket[] = [];
  const globals: Bucket[] = [];
  for (const month of uniq(orders.map((o) => monthOf(o.day)))) {
    const inMonth = orders.filter((o) => monthOf(o.day) === month);
    const daysHere: Bucket[] = [];
    const monthsHere: Bucket[] = [];
    // Limits are counted under the group's lead, and under the outsider.
    for (const key of [0, OUTSIDER]) {
      const mine = inMonth.filter((o) => (o.who === OUTSIDER ? OUTSIDER : 0) === key);
      if (mine.length === 0) continue;
      const whose = key === 0 ? "the group" : "the outsider";
      const itsDays = uniq(mine.map((o) => o.day)).map((day) => {
        const onDay = mine.filter((o) => o.day === day);
        return bucket(
          {
            name: `${whose} on day ${day}`,
            orders: onDay,
            inside: sum(onDay.map((o) => o.earned)),
            booked: (f) => f.vault.spentDay(f.merchants[key], day),
          },
          limits.dayCap
        );
      });
      const itsMonth = bucket(
        {
          name: `${whose} in month ${month}`,
          orders: mine,
          inside: allowed(itsDays),
          booked: (f) => f.vault.spentMonth(f.merchants[key], month),
        },
        // The lead is on the launch list, so its group has the normal cap;
        // the outsider is a new account in both payment months.
        key === 0 ? limits.monthCap : limits.newAccountMonthCap
      );
      if (itsMonth.binds) for (const d of itsDays) d.fixed = false;
      daysHere.push(...itsDays);
      monthsHere.push(itsMonth);
    }
    const everyone = bucket(
      {
        name: `everyone in month ${month}`,
        orders: inMonth,
        inside: allowed(monthsHere),
        booked: (f) => f.vault.spentGlobal(month),
      },
      limits.globalMonthCap
    );
    if (everyone.binds) {
      for (const d of daysHere) d.fixed = false;
      // Alone in the month, a group gets all of the global cap.
      if (monthsHere.length === 1) monthsHere[0].total = everyone.total;
      else for (const m of monthsHere) m.fixed = false;
    }
    days.push(...daysHere);
    months.push(...monthsHere);
    globals.push(everyone);
  }
  return { days, months, globals };
}

// ─── Chain side ──────────────────────────────────────────────────────────

/**
 * The base fixture with four merchants who joined on 2040-01-01: the group's
 * lead (on the launch list), two members for it, and the outsider.
 */
async function scheduleFixture() {
  const f = await deployCashbackFixture();
  const signers = await ethers.getSigners();
  const merchants = [f.merchant, f.merchant2, signers[9], signers[10]];
  await f.vault.connect(f.safe).setLaunchList([f.merchant.address], true);
  await time.increaseTo(JAN_1 * DAY);
  for (const m of merchants) {
    await f.payqr.setMerchant(m.address, true, false, ARS);
    await f.vault.connect(m).join();
  }
  return { ...f, merchants };
}
type Fx = Awaited<ReturnType<typeof scheduleFixture>>;

/** Puts a scenario on the chain. Returns how to claim each of its orders. */
async function setUp(f: Fx, { group, limits, orders }: Scenario) {
  const addr = (who: number) => f.merchants[who].address;
  const [lead, ...members] = group.map(addr);
  await f.vault.connect(f.fraud).linkAccounts(members, lead);
  // No limit rises (see `buildScenario`), so they apply at once.
  await f.vault.connect(f.safe).setLimits(limits);

  // One rate per merchant and day; one tree, posted for each of the days.
  const rows = new Map<string, [string, number, number]>();
  for (const o of orders) {
    rows.set(`${o.who}|${o.day}`, [addr(o.who), o.day, o.rate]);
  }
  const rates = buildRates([...rows.values()]);
  for (const day of uniq(orders.map((o) => o.day))) {
    await time.increaseTo(day * DAY - HOUR);
    await f.vault.connect(f.bot).postDay(day, rates.root);
  }
  for (const o of orders) {
    await makeOrder(f, o.id, {
      amount: o.amount,
      completedAt: o.completedAt,
      user: addr(o.who),
    });
  }
  return (o: Order) => ({
    orderId: o.id,
    rateBps: o.rate,
    proof: rates.proof(addr(o.who), o.day, o.rate),
  });
}
type ToItem = Awaited<ReturnType<typeof setUp>>;

/** The schedules differ in how many orders go into one claim. */
const STYLES: { style: string; size: (r: Rng) => number }[] = [
  { style: "one by one", size: () => 1 },
  { style: "random batches", size: (r) => r.between(1, 5) },
  { style: "all at once", size: () => Infinity },
];

/**
 * Splits each merchant's orders, shuffled, into claims, and gives each claim
 * a second in which all its orders are claimable: the first, the last, or
 * any other. No two claims share a second, since each is a block of its own.
 */
function planClaims(orders: Order[], size: (r: Rng) => number, r: Rng) {
  const claimAt = new Map<number, Order[]>();
  for (const who of uniq(orders.map((o) => o.who))) {
    const left = r.shuffle(orders.filter((o) => o.who === who));
    while (left.length > 0) {
      const batch = left.splice(0, size(r));
      const completed = batch.map((o) => o.completedAt);
      const first = Math.max(...completed) + HOLD;
      const last = Math.min(...completed) + HOLD + CLAIM_WINDOW;
      let at: number;
      do {
        at = [first, last, r.between(first, last)][r.int(3)];
      } while (claimAt.has(at));
      claimAt.set(at, batch);
    }
  }
  return [...claimAt].sort(([a], [b]) => a - b);
}

/** Runs one schedule from the snapshot and reads back what it did. */
async function runSchedule(f: Fx, plan: [number, Order[]][], toItem: ToItem, buckets: Bucket[]) {
  const vault = await f.vault.getAddress();
  const before = await f.usdc.balanceOf(vault);
  const fromBlock = (await time.latestBlock()) + 1;
  for (const [at, batch] of plan) {
    const merchant = f.merchants[batch[0].who];
    await time.setNextBlockTimestamp(at);
    const claim = f.vault.connect(merchant).claim(batch.map(toItem), merchant.address);
    const refused = await claim.then(
      () => false,
      () => true
    );
    // The only good reason: no room was left for any of its orders.
    if (refused) {
      await expect(claim).to.be.revertedWithCustomError(f.vault, "ClaimTooSmall").withArgs(0n);
    }
  }

  const paid = new Map<number, bigint>();
  for (const { args } of await f.vault.queryFilter(f.vault.filters.CashbackPaid(), fromBlock)) {
    paid.set(Number(args.orderId), args.amountPaid);
  }
  const booked = new Map<Bucket, bigint>();
  for (const b of buckets) booked.set(b, await b.booked(f));
  return {
    /** What the vault paid on these orders. */
    paidOn: (orders: Order[]) => sum(orders.map((o) => paid.get(o.id) ?? 0n)),
    booked,
    usdcOut: before - (await f.usdc.balanceOf(vault)),
  };
}

describe("CashbackVault: claim order and timing never change the total paid, provided every claim reaches MIN_CLAIM", function () {
  this.timeout(120_000);

  // These tests move the clock to 2040. Put the chain back afterwards, so
  // that whatever runs next is not stuck there.
  let beforeSchedules: SnapshotRestorer;
  before(async () => {
    beforeSchedules = await takeSnapshot();
  });
  after(async () => {
    await beforeSchedules.restore();
  });

  /** Per seed: whether the schedules paid some bucket that is not `fixed` differently. */
  const openSplits: { days: boolean; months: boolean }[] = [];

  for (const seed of SEEDS) {
    it(`seed ${seed}: three schedules of the same orders pay the same totals`, async () => {
      const f = await loadFixture(scheduleFixture);
      const sc = buildScenario(seed);
      const { days, months, globals } = bucketsOf(sc.orders, sc.limits);
      const buckets = [...globals, ...months, ...days];

      // The scenario is what its seed says: these caps really cut.
      const binds = (bs: Bucket[]) => bs.some((b) => b.binds);
      expect(binds(days), "a day cap binds").to.equal(true);
      expect(binds(months), "a month cap binds").to.equal(sc.bindMonth);
      expect(binds(globals), "the global cap binds").to.equal(sc.bindGlobal);
      expect(globals.length, "payment months").to.equal(sc.across ? 2 : 1);

      const toItem = await setUp(f, sc);
      const start = await takeSnapshot();
      const runs = [];
      for (const [i, { style, size }] of STYLES.entries()) {
        const plan = planClaims(sc.orders, size, makeRng(seed * 100 + i));
        runs.push({ style, ...(await runSchedule(f, plan, toItem, buckets)) });
        await start.restore();
      }
      const [first, ...others] = runs;

      // 1. Every schedule pays the same totals...
      for (const run of others) {
        for (const b of buckets.filter((x) => x.fixed)) {
          expect(
            run.paidOn(b.orders),
            `${run.style} against ${first.style}: paid to ${b.name}`
          ).to.equal(first.paidOn(b.orders));
        }
      }
      // 2. ...and they are what the caps allow. Schedules that all break a
      // cap in the same way would pass 1.
      for (const b of buckets.filter((x) => x.fixed)) {
        expect(
          first.paidOn(b.orders),
          `${first.style}: paid to ${b.name}, against what the caps allow`
        ).to.equal(b.total);
      }
      // What a bucket that is not `fixed` gets depends on the schedule, but
      // it is never more than its own cap and the buckets inside it allow.
      for (const run of runs) {
        for (const b of buckets.filter((x) => !x.fixed)) {
          expect(
            run.paidOn(b.orders),
            `${run.style}: paid to ${b.name}, at most what its caps allow`
          ).to.be.lte(b.total);
        }
      }
      // 3. Whenever and by whichever member an order was claimed, it is
      // booked under its group's key, by its payment day and month: every
      // counter, fixed or not, holds what was paid there. And that is the
      // USDC that left the vault.
      for (const run of runs) {
        for (const b of buckets) {
          expect(run.booked.get(b), `${run.style}: booked for ${b.name}`).to.equal(
            run.paidOn(b.orders)
          );
        }
        expect(run.usdcOut, `${run.style}: USDC out`).to.equal(run.paidOn(sc.orders));
      }

      const splitDiffers = (bs: Bucket[]) =>
        bs.some(
          (b) => !b.fixed && others.some((o) => o.paidOn(b.orders) !== first.paidOn(b.orders))
        );
      openSplits.push({
        days: splitDiffers(days),
        months: splitDiffers(months),
      });
    });
  }

  it("the schedules really differ: they split the totals that may depend on them differently", function () {
    // Counted over all the seeds, so not when --grep left some out.
    if (openSplits.length < SEEDS.length) this.skip();
    // The days of a month that an outer cap cuts, and the months of the
    // group and the outsider under a global cap that cuts: what the seeds
    // above leave out because it does depend on the schedule.
    expect(openSplits.filter((s) => s.days).length, "days").to.be.gte(1);
    expect(openSplits.filter((s) => s.months).length, "months").to.be.gte(1);
  });
});
