import { expect } from "chai";
import hre, { ethers } from "hardhat";
import { SignerWithAddress } from "@nomicfoundation/hardhat-ethers/signers";
import {
  SnapshotRestorer,
  getStorageAt,
  loadFixture,
  setCode,
  setStorageAt,
  takeSnapshot,
  time,
} from "@nomicfoundation/hardhat-network-helpers";
import { JOB, actAs, deployTerminal, linkIdOf } from "./helpers/merchantTerminal";

/**
 * The money part of the merchant terminal (V4), to the unit and to the second:
 *
 *   1. how long a sale is held             5. sales that come back after a cancel
 *   2. a busy shop over 45 days            6. bank payouts, however they end
 *   3. changing the hold, and a full list  7. what the Safe may take
 *   4. free money: where it is kept, and taking it out
 *   8. two calls in one transaction: one after the other, and one inside the other
 *
 * Every story ends with the same look at the books (checkBooks): the contract owes
 * exactly what all shops own together, and holds exactly that plus what the story put
 * on top of it (fees and stray USDC).
 */

const SECTOR = ethers.encodeBytes32String("Retail");
const INR = ethers.encodeBytes32String("INR");
const BRL = ethers.encodeBytes32String("BRL");
const PK = "04" + "ab".repeat(64);
const MINUTE = 60n;
const HOUR = 3600n;
const DAY = 86400n;
const usd = (n: number | string) => ethers.parseUnits(n.toString(), 6);

/** With a gas limit there is no estimate first, and a refused call is mined at its second. */
const GAS = { gasLimit: 10_000_000 };

// ─── The rule for the hold, written down a second time ───────────────────

const stepOf = (hold: bigint) => hold / 64n + 1n;

/** The last second in which money credited at `at` is still locked. */
function unlockOf(at: bigint, hold: bigint): bigint {
  const step = stepOf(hold);
  const extra = (step - ((at + hold) % step)) % step; // up to the next step
  return at + hold + extra;
}

/** A second, a few from now, at which a hold ends `offset` seconds after a step. */
async function secondAt(hold: bigint, offset: bigint) {
  const step = stepOf(hold);
  const soon = (await now()) + 5n;
  return soon + ((step + offset - ((soon + hold) % step)) % step);
}

type Bucket = [amount: bigint, unlock: bigint];
const byUnlock = (a: Bucket, b: Bucket) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);
const sum = (list: Bucket[]) => list.reduce((s, [amount]) => s + amount, 0n);

/** What a shop's list has to say: every amount under its own second, minus what was taken. */
class Ledger {
  readonly entries = new Map<bigint, bigint>(); // unlock second -> amount
  taken = 0n;

  add(amount: bigint, unlock: bigint) {
    this.entries.set(unlock, (this.entries.get(unlock) ?? 0n) + amount);
  }
  locked(now: bigint): Bucket[] {
    const open = [...this.entries].filter(([unlock]) => unlock >= now);
    return open.map(([unlock, amount]): Bucket => [amount, unlock]).sort(byUnlock);
  }
  free(now: bigint): bigint {
    const due = [...this.entries].filter(([unlock]) => unlock < now);
    return due.reduce((s, [, amount]) => s + amount, 0n) - this.taken;
  }
}

// ─── Set-up ──────────────────────────────────────────────────────────────

async function world(token = "MockUSDC") {
  const [, shop, other, stranger, relayer, staff, treasury] = await ethers.getSigners();
  const usdc: any = await (await ethers.getContractFactory(token)).deploy();
  const diamond: any = await (await ethers.getContractFactory("MockDiamond")).deploy(usdc.target);
  const { integrator, safe } = await deployTerminal(diamond.target, usdc.target);
  // Costs 0.000001 USDC a unit, so the quantity of an order is its amount.
  const client: any = await (await ethers.getContractFactory("TerminalPriceClient")).deploy();
  await diamond.registerIntegrator(integrator.target, await integrator.proxyImpl());
  await usdc.mint(diamond.target, usd(10_000_000));
  await integrator.setTrustedRelayer(relayer.address);
  // Every job there is, on a wallet that is not the Safe.
  await integrator.setRoles(staff.address, JOB.ALL);
  // These stories are about money, so the limits stay out of the way.
  await integrator.setLimitBounds(1, 10_000, 1, usd(100_000));
  await integrator.setDailyLimit(10_000);
  await integrator.setPerTxCap(INR, usd(100_000));
  await integrator.setPerTxCap(BRL, usd(100_000));
  await integrator.connect(shop).registerMerchant("0x01", "Shop", "INR", SECTOR);
  await integrator.connect(other).registerMerchant("0x02", "Other shop", "BRL", SECTOR);
  return {
    usdc,
    diamond,
    integrator,
    safe,
    client,
    shop,
    other,
    stranger,
    relayer,
    staff,
    treasury,
    /** What a story put on the contract that no shop owns: fees and stray USDC. */
    surplus: 0n,
  };
}
type World = Awaited<ReturnType<typeof world>>;

/** One test, and after it the books must be right, whatever happened in it. */
function story<W extends World>(
  title: string,
  body: (w: W) => Promise<void>,
  fixture: () => Promise<W> = world as any
) {
  it(title, async function () {
    const w = { ...(await loadFixture(fixture)), surplus: 0n };
    await body(w);
    await checkBooks(w);
  });
}

async function checkBooks(w: World) {
  let shops = 0n;
  for (const who of [w.shop, w.other]) {
    const { locked, free } = await money(w, who);
    expect(sum(await buckets(w, who))).to.equal(locked + free);
    shops += locked + free;
  }
  const owed: bigint = await w.integrator.totalOwed();
  const held: bigint = await w.usdc.balanceOf(w.integrator.target);
  expect(owed, "totalOwed is what all shops own together").to.equal(shops);
  expect(held >= owed, `the contract holds ${held} and owes ${owed}`).to.equal(true);
  expect(held - owed, "on top of that: only what the story put there").to.equal(w.surplus);
}

// ─── Reading ─────────────────────────────────────────────────────────────

const now = async () => BigInt(await time.latest());

async function money(w: World, who: SignerWithAddress) {
  const [locked, free] = await w.integrator.getMerchantBalance(who.address);
  return { locked: locked as bigint, free: free as bigint };
}

/** The shop's list, in the order the contract keeps it. */
async function buckets(w: World, who: SignerWithAddress): Promise<Bucket[]> {
  const list = await w.integrator.getMerchantBuckets(who.address);
  return list.map((b: any): Bucket => [b.amount, b.unlockTimestamp]);
}

/** The contract's list against the ledger, in the latest block (mined at `at`). */
async function checkList(w: World, who: SignerWithAddress, ledger: Ledger, at?: bigint) {
  at ??= await now();
  const list = await buckets(w, who);
  const locked = list.filter(([, unlock]) => unlock >= at).sort(byUnlock);
  const free = list.filter(([, unlock]) => unlock < at);
  // As text: comparing 65 pairs with deep.equal after each of 1,125 sales is slow.
  expect(locked.join(" | "), "every locked amount, under its own second").to.equal(
    ledger.locked(at).join(" | ")
  );
  expect(sum(free), "free money").to.equal(ledger.free(at));
  return { list, locked, free };
}

const onProxy = async (w: World, who: SignerWithAddress): Promise<bigint> =>
  w.usdc.balanceOf(await w.integrator.proxyAddress(who.address));

/** How many sales of today count against the shop's daily limit. */
const soldToday = async (w: World): Promise<bigint> =>
  (await w.integrator.getDailyTxInfo(w.shop.address))[0];

/** This contract's own events in a transaction, and the second it was mined. */
async function eventsOf(w: World, sent: Promise<any>) {
  const receipt = await (await sent).wait();
  const events = receipt.logs
    .filter((l: any) => l.address === w.integrator.target)
    .map((l: any) => w.integrator.interface.parseLog(l));
  const block = await ethers.provider.getBlock(receipt.blockNumber);
  return {
    at: BigInt(block!.timestamp),
    named: (name: string) => events.filter((e: any) => e.name === name).map((e: any) => e.args),
  };
}

// ─── Doing ───────────────────────────────────────────────────────────────

/** The next transaction is mined at exactly this second. */
const nextAt = (second: bigint) => time.setNextBlockTimestamp(second);

/** An hour into the next day, so that a story about one day does not run past midnight. */
const nextMorning = async () => time.increaseTo(((await now()) / DAY + 1n) * DAY + HOUR);

/** A counter sale is placed. */
async function place(w: World, who: SignerWithAddress, amount: bigint, currency = INR) {
  const id: bigint = await w.diamond.nextOrderId();
  await w.integrator.connect(who).userPlaceOrder(w.client.target, 1, amount, currency, 1, PK, GAS);
  return id;
}

/** A customer opens a payment link: the Router places the order. */
async function placeByLink(w: World, linkId: string, amount: bigint, currency = INR) {
  const id: bigint = await w.diamond.nextOrderId();
  await w.integrator
    .connect(w.relayer)
    .relayerPlaceOrder(linkId, w.client.target, 1, amount, currency, 1, PK, GAS);
  return id;
}

/** p2p.me completes an order, at `second` if given. */
async function complete(w: World, id: bigint, second?: bigint) {
  if (second !== undefined) await nextAt(second);
  const tx = await eventsOf(w, w.diamond.simulateOrderComplete(id, GAS));
  const [done] = tx.named("OrderCompleted");
  if (!done) throw new Error(`order ${id}: the completion callback failed`);
  return { id, at: tx.at, amount: done.amount as bigint, unlock: done.unlockTimestamp as bigint };
}

async function sell(w: World, who: SignerWithAddress, amount: bigint, second?: bigint) {
  return complete(w, await place(w, who, amount), second);
}

/** A sale that is free the next time anybody looks. */
async function sellAndWait(w: World, who: SignerWithAddress, amount: bigint) {
  const sale = await sell(w, who, amount);
  await time.increaseTo(sale.unlock + 1n);
}

/**
 * p2p.me completes an order while our callback fails. The proxy's code is taken away for
 * that one transaction, so the real callback runs and reverts: p2p.me swallows that, the
 * USDC stays on the shop's proxy and nothing is credited.
 */
async function completeButCallbackFails(w: World, id: bigint) {
  const impl: string = await w.integrator.proxyImpl();
  const code = await ethers.provider.getCode(impl);
  await setCode(impl, "0x60006000fd"); // revert
  await expect(w.diamond.simulateOrderComplete(id, GAS)).to.emit(
    w.diamond,
    "MockIntegratorCallbackFailed"
  );
  await setCode(impl, code);
}

/** p2p.me sends its cancel callback once more. */
async function cancelCallback(w: World, id: bigint) {
  return w.integrator.connect(await actAs(w.diamond.target)).onOrderCancel(id, GAS);
}

// ─────────────────────────────────────────────────────────────────────────

describe("Merchant terminal: the money", function () {
  this.timeout(300_000);

  // The stories run through weeks. Put the clock back for the test files after this one.
  let untouched: SnapshotRestorer;
  before(async () => (untouched = await takeSnapshot()));
  after(async () => untouched.restore());

  // ─── 1 ─────────────────────────────────────────────────────────────────

  describe("1. how long a sale is held", function () {
    const HOLDS: [string, bigint][] = [
      ["1 minute", MINUTE],
      ["10 minutes", 10n * MINUTE],
      ["36 hours", 36n * HOUR],
      ["15 days", 15n * DAY],
      ["30 days", 30n * DAY],
    ];

    for (const [name, hold] of HOLDS) {
      for (const own of [true, false]) {
        story(`${name}, set for ${own ? "its currency" : "everyone"}: to the second`, async (w) => {
          // The other of the two settings says 7 minutes, so a mix-up would show.
          await w.integrator.setLockPeriod(own ? INR : BRL, own ? hold : 7n * MINUTE);
          await w.integrator.setSettlementPeriod(own ? 7n * MINUTE : hold);
          expect(await w.integrator.lockPeriod(INR)).to.equal(hold);

          // Unlock times sit on steps, so what a sale waits on top of the hold depends on
          // where the end of its hold falls: ON a step nothing, one second later the most.
          const step = stepOf(hold);
          let before: Bucket[] = []; // the bucket of the sale before, paid out and empty
          for (const offset of new Set([0n, 1n % step, step / 2n, step - 1n])) {
            const amount = usd("12.345678") + offset;
            const id = await place(w, w.shop, amount);
            const second = await secondAt(hold, offset);
            const sale = await complete(w, id, second);

            const extra = (step - offset) % step;
            expect(sale.unlock, "the event").to.equal(second + hold + extra);
            expect(await buckets(w, w.shop), "the bucket").to.deep.equal([
              ...before,
              [amount, sale.unlock],
            ]);

            // The last locked second: not one unit moves.
            await nextAt(sale.unlock);
            await expect(
              w.integrator.connect(w.shop).withdrawUSDC(1, GAS)
            ).to.be.revertedWithCustomError(w.integrator, "InsufficientAvailableBalance");
            expect(await money(w, w.shop)).to.deep.equal({ locked: amount, free: 0n });

            // One second later all of it does.
            await nextAt(sale.unlock + 1n);
            await expect(w.integrator.connect(w.shop).withdrawUSDC(amount, GAS))
              .to.emit(w.integrator, "WithdrawalUSDC")
              .withArgs(w.shop.address, amount);
            before = [[0n, sale.unlock]];

            // In plain words: never before the full hold, never more than one step late.
            const waited = sale.unlock + 1n - second;
            expect(waited > hold && waited <= hold + step, `waited ${waited} s`).to.equal(true);
          }
        });
      }
    }
  });

  // ─── 1b ────────────────────────────────────────────────────────────────

  describe("1b. a shop that sells in several currencies", function () {
    const LONG = 15n * DAY; // INR
    const SHORT = 36n * HOUR; // BRL
    async function twoHolds() {
      const w = await world();
      await w.integrator.setLockPeriod(INR, LONG);
      await w.integrator.setLockPeriod(BRL, SHORT);
      return w;
    }
    const link = async (w: World, who: SignerWithAddress, salt: number, currency: string) => {
      await w.integrator.connect(who).createLink(salt, 0, currency, 0, 0, "0x");
      return linkIdOf(who.address, salt);
    };

    story(
      "each sale waits as long as the currency it was paid in, in every shop, at the counter and by link",
      async (w) => {
        for (const who of [w.shop, w.other]) {
          for (const [salt, currency, hold] of [
            [1, INR, LONG],
            [2, BRL, SHORT],
          ] as const) {
            const counter = await complete(w, await place(w, who, usd(5), currency));
            expect(counter.unlock).to.equal(unlockOf(counter.at, hold));

            const id = await placeByLink(w, await link(w, who, salt, currency), usd(6), currency);
            await w.diamond.simulateOrderAccepted(id);
            await w.integrator
              .connect(w.relayer)
              .relayerMarkPaid(await linkIdOf(who.address, salt), id);
            const online = await complete(w, id);
            expect(online.unlock).to.equal(unlockOf(online.at, hold));
          }
        }
      },
      twoHolds
    );

    story(
      "one shop, two currencies: the short one comes free alone, the long one to the second",
      async (w) => {
        const long = await complete(w, await place(w, w.other, usd(90), INR));
        const short = await complete(w, await place(w, w.other, usd(200), BRL));
        const shop = w.integrator.connect(w.other);

        await nextAt(short.unlock);
        await expect(shop.withdrawUSDC(1, GAS)).to.be.revertedWithCustomError(
          w.integrator,
          "InsufficientAvailableBalance"
        );
        await time.increaseTo(short.unlock + 1n);
        expect(await money(w, w.other)).to.deep.equal({ locked: usd(90), free: usd(200) });
        await expect(shop.withdrawUSDC(usd(200) + 1n, GAS)).to.be.revertedWithCustomError(
          w.integrator,
          "InsufficientAvailableBalance"
        );
        await shop.withdrawUSDC(usd(200));

        await nextAt(long.unlock);
        await expect(shop.withdrawUSDC(1, GAS)).to.be.revertedWithCustomError(
          w.integrator,
          "InsufficientAvailableBalance"
        );
        await nextAt(long.unlock + 1n);
        await shop.withdrawUSDC(usd(90), GAS);
        expect(await w.usdc.balanceOf(w.other.address)).to.equal(usd(290));
      },
      twoHolds
    );

    story(
      "a link cannot be paid in another currency than its own to change the hold",
      async (w) => {
        const id = await link(w, w.other, 1, INR);
        await expect(placeByLink(w, id, usd(5), BRL)).to.be.revertedWithCustomError(
          w.integrator,
          "InvalidCurrency"
        );
      },
      twoHolds
    );

    story(
      "a currency nobody set a hold for waits as long as the general rule says",
      async (w) => {
        await w.integrator.setSettlementPeriod(7n * HOUR);
        const ars = ethers.encodeBytes32String("ARS");
        const sale = await complete(w, await place(w, w.other, usd(5), ars));
        expect(sale.unlock).to.equal(unlockOf(sale.at, 7n * HOUR));
      },
      twoHolds
    );

    story(
      "cancelled and completed later, or brought in by hand: still the currency it was paid in",
      async (w) => {
        const late = await place(w, w.other, usd(5), INR);
        await w.diamond.simulateOrderCancelled(late, GAS);
        const back = await complete(w, late);
        expect(back.unlock).to.equal(unlockOf(back.at, LONG));

        const stranded = await place(w, w.other, usd(6), INR);
        await completeButCallbackFails(w, stranded);
        const swept = await eventsOf(w, w.integrator.sweepStrandedBuy(stranded));
        expect(swept.named("OrderCompleted")[0].unlockTimestamp).to.equal(unlockOf(swept.at, LONG));
      },
      twoHolds
    );

    story(
      "a payout that comes back locked waits as long as the shop's own currency",
      async (w) => {
        // Paid in INR, and free. The payout can hold money of many sales, so there is no
        // single payment whose currency could decide.
        const sale = await complete(w, await place(w, w.other, usd(9), INR));
        await time.increaseTo(sale.unlock + 1n);
        const payout: bigint = await w.diamond.nextOrderId();
        await w.integrator.connect(w.other).withdrawFiat(usd(9), 1, PK, "");
        await w.diamond.cancelSellOrder(payout);
        await w.integrator.freezeMerchant(w.other.address);
        const { at } = await eventsOf(w, w.integrator.reconcileWithdrawal(payout));
        const list = (await buckets(w, w.other)).filter(([amount]) => amount !== 0n);
        expect(list).to.deep.equal([[usd(9), unlockOf(at, SHORT)]]);
      },
      twoHolds
    );

    story(
      "the longest list: 65 locked amounts for each length of hold, and one free",
      async (w) => {
        const ledger = new Ledger();
        const sale = async (currency: string, hold: bigint) => {
          const made = await complete(w, await place(w, w.shop, usd(1), currency));
          ledger.add(made.amount, unlockOf(made.at, hold));
          return checkList(w, w.shop, ledger);
        };
        let longest = 0;
        const track = ({ list, locked }: { list: Bucket[]; locked: Bucket[] }) => {
          longest = Math.max(longest, locked.length);
          expect(locked.length).to.be.at.most(130);
          expect(list.length).to.be.at.most(131);
        };
        // INR in every step of its hold for 15 days, then both: BRL in every step of its
        // own, which is ten times shorter, and INR whenever its next step begins.
        for (let n = 0; n < 65; n++) {
          track(await sale(INR, LONG));
          await time.increase(stepOf(LONG));
        }
        for (let n = 0; n < 90; n++) {
          track(await sale(BRL, SHORT));
          if (n % 9 === 0) track(await sale(INR, LONG));
          await time.increase(stepOf(SHORT));
        }
        expect(longest, "both lists were really full").to.be.at.least(127);
      },
      twoHolds
    );
  });

  // ─── 2 ─────────────────────────────────────────────────────────────────

  describe("2. a busy shop: 25 sales a day under a 15-day hold", function () {
    const hold = 15n * DAY;
    const step = stepOf(hold); // 5 h 37 min 31 s
    type Sale = { at: bigint; amount: bigint };

    /** 25 sales a day from the next midnight on, one every 57 minutes. */
    async function trade(
      w: World,
      days: bigint,
      afterSale: (sale: Sale) => Promise<void>,
      afterDay: (day: bigint, sales: Sale[]) => Promise<void>
    ) {
      const midnight = ((await now()) / DAY + 1n) * DAY;
      const shop = w.integrator.connect(w.shop);
      let id: bigint = await w.diamond.nextOrderId();
      const sales: Sale[] = [];
      for (let day = 0n; day < days; day++) {
        for (let n = 0n; n < 25n; n++) {
          const sale = { at: midnight + day * DAY + n * 57n * MINUTE + 60n, amount: usd(1) + n };
          await nextAt(sale.at - 30n);
          await shop.userPlaceOrder(w.client.target, 1, sale.amount, INR, 1, PK, GAS);
          await nextAt(sale.at);
          await w.diamond.simulateOrderComplete(id++, GAS);
          sales.push(sale);
          await afterSale(sale);
        }
        await time.increaseTo(midnight + (day + 1n) * DAY - 1n);
        await afterDay(day, sales);
      }
      return sales;
    }

    const total = (sales: Sale[]) => sales.reduce((s, x) => s + x.amount, 0n);

    // Coverage traces every call and is several times slower, so fewer days have to do there.
    const days = (hre as any).__SOLIDITY_COVERAGE_RUNNING ? 20n : 45n;
    story(`${days} days: every day all money older than the hold is free`, async (w) => {
      await w.integrator.setLockPeriod(INR, hold);
      await w.integrator.setMerchantDailyLimit(w.shop.address, 25); // after the face check
      const ledger = new Ledger();

      const sales = await trade(
        w,
        days,
        async (sale) => {
          ledger.add(sale.amount, unlockOf(sale.at, hold));
          // After EVERY sale each locked amount is still under its own second: a new sale
          // pushes nothing later and merges nothing that does not belong together.
          const { list, locked } = await checkList(w, w.shop, ledger, sale.at);
          expect(locked.length).to.be.at.most(65); // the steps in one hold, and one
          // Nothing is withdrawn in all this time, so only the sales keep the list short.
          expect(list.length).to.be.at.most(66);
        },
        async (day, all) => {
          await checkList(w, w.shop, ledger);
          const evening = await now();
          const due = all.filter((s) => s.at + hold + step <= evening);
          expect((await money(w, w.shop)).free >= total(due), `day ${day}`).to.equal(true);
          // From day 15 on (the first is day 0) a new day's sales come free every day.
          if (day >= 15n) expect(due.length).to.be.at.least(Number(day - 15n) * 25 + 1);
        }
      );
      expect(sales.length).to.equal(Number(days) * 25);

      // And the shop can have it: first what is free today, then the rest a hold later.
      const { free, locked } = await money(w, w.shop);
      expect(free + locked).to.equal(total(sales));
      await w.integrator.connect(w.shop).withdrawUSDC(free);
      await time.increase(hold + step);
      await w.integrator.connect(w.shop).withdrawUSDC(locked);
      expect(await w.usdc.balanceOf(w.shop.address)).to.equal(total(sales));
    });

    story("the longest list, and a shop that was closed for ten days", async (w) => {
      await w.integrator.setLockPeriod(INR, hold);
      const ledger = new Ledger();
      let amount = usd(1);
      /** One sale in the next step of the hold, one second into it. */
      const nextSale = async () => {
        const id = await place(w, w.shop, ++amount);
        const sale = await complete(w, id, await secondAt(hold, 1n));
        ledger.add(amount, unlockOf(sale.at, hold));
        return checkList(w, w.shop, ledger);
      };

      // A bucket for every step of the hold, and one: 65. The first of them is free when
      // the 66th sale comes. One free bucket is left alone, so the list grows once more.
      // From then on every new sale finds two free ones and takes the place of one.
      for (let n = 1; n <= 100; n++) {
        const { list, locked, free } = await nextSale();
        const lengths = [list.length, locked.length, free.length];
        expect(lengths).to.deep.equal(n <= 65 ? [n, n, 0] : [66, 65, 1]);
      }

      // Closed for 42 steps: 42 more free ones. The next sales take their places.
      await time.increase(42n * step);
      for (let n = 1; n <= 20; n++) {
        const { list, locked, free } = await nextSale();
        const lengths = [list.length, locked.length, free.length];
        expect(lengths).to.deep.equal([66, 23, 43]);
      }

      // A withdrawal puts the free money into one bucket. That makes the list short again.
      await w.integrator.connect(w.shop).withdrawUSDC(1);
      ledger.taken += 1n;
      const { list, locked, free } = await checkList(w, w.shop, ledger);
      expect([list.length, locked.length, free.length]).to.deep.equal([24, 23, 1]);
    });
  });

  // ─── 3 ─────────────────────────────────────────────────────────────────

  describe("3. changing the hold while money is locked", function () {
    story("shorter, longer and back: every sale keeps the hold it was made under", async (w) => {
      const ledger = new Ledger();
      const holds = [10n * MINUTE, 36n * HOUR, MINUTE, 15n * DAY, 2n * HOUR, 30n * DAY];
      holds.push(10n * MINUTE, 36n * HOUR, MINUTE);
      const sale = async (hold: bigint, amount: bigint) => {
        const made = await sell(w, w.shop, amount);
        expect(made.unlock).to.equal(unlockOf(made.at, hold));
        ledger.add(amount, made.unlock);
        await checkList(w, w.shop, ledger);
      };
      for (const [i, hold] of holds.entries()) {
        await w.integrator.setLockPeriod(INR, hold);
        await sale(hold, usd(10) + BigInt(i));
      }
      const order = (await buckets(w, w.shop)).map(([, unlock]) => unlock);
      expect(order, "this list must not be in time order").to.not.deep.equal(
        [...order].sort((a, b) => Number(a - b))
      );

      // Walk through every unlock time: the last locked second and the first free one. A
      // sale after each of the first six takes the place of free money, and a withdrawal
      // after each puts all free money into one bucket.
      for (let round = 0; ; round++) {
        const [next] = ledger.locked((await now()) + 1n);
        if (!next) break;
        const unlock = next[1];
        await time.increaseTo(unlock);
        await checkList(w, w.shop, ledger);
        await time.increaseTo(unlock + 1n);
        await checkList(w, w.shop, ledger);
        if (round < 6) await sale(MINUTE, usd(1) + BigInt(round));
        const part = ledger.free(unlock + 1n) / 3n + 1n;
        await w.integrator.connect(w.shop).withdrawUSDC(part);
        ledger.taken += part;
        expect((await checkList(w, w.shop, ledger)).free.length).to.equal(1);
      }

      // Nothing was lost on the way.
      const { free, locked } = await money(w, w.shop);
      expect(locked).to.equal(0n);
      await w.integrator.connect(w.shop).withdrawUSDC(free);
      const made = [...ledger.entries.values()].reduce((s, x) => s + x, 0n);
      expect(await w.usdc.balanceOf(w.shop.address)).to.equal(made);
    });

    // A list this long needs about 190 changes of the hold within one hold. It is not
    // expected to happen; these stories prove that nothing breaks if it does.
    describe("a full list: 256 different unlock times", function () {
      async function fullList() {
        const w = await world();
        // A payout of 7 USDC is open the whole time; it comes back in one of the stories.
        // To open it the shop needed free money, and from then on one bucket is kept for
        // that. Only adminEscheat takes it away again, so that all 256 can be locked ones.
        await w.integrator.setLockPeriod(INR, MINUTE);
        await sellAndWait(w, w.shop, usd(8));
        const payout: bigint = await w.diamond.nextOrderId();
        await w.integrator.connect(w.shop).withdrawFiat(usd(7), 1, PK, "");
        await w.integrator.freezeMerchant(w.shop.address);
        await time.increase(90n * DAY);
        await w.integrator.adminEscheat(w.shop.address, w.treasury.address);
        await w.integrator.unfreezeMerchant(w.shop.address);
        expect(await buckets(w, w.shop)).to.deep.equal([]);

        // 256 sales, each under a hold of its own between 1 and 28 days, in mixed order.
        const ledger = new Ledger();
        for (let i = 0n; i < 256n; i++) {
          const at = (await now()) + 30n; // two transactions run on the real clock first
          let hold = DAY + ((i * 97n) % 256n) * 9000n;
          while (ledger.entries.has(unlockOf(at, hold))) hold += 64n;
          await w.integrator.setLockPeriod(INR, hold, GAS);
          const sale = await sell(w, w.shop, usd(1) + i, at);
          ledger.add(sale.amount, sale.unlock);
        }
        const { list, locked } = await checkList(w, w.shop, ledger);
        expect([list.length, locked.length]).to.deep.equal([256, 256]);
        return { ...w, payout, full: list, holds: ledger };
      }
      type Full = Awaited<ReturnType<typeof fullList>>;
      const fullStory = (title: string, body: (w: Full) => Promise<void>) =>
        story(title, body, fullList);

      const sorted = (list: Bucket[]) => [...list].sort(byUnlock);
      /** The next bucket that unlocks after `unlock`. */
      const laterThan = (list: Bucket[], unlock: bigint) =>
        sorted(list).find(([, u]) => u > unlock);

      fullStory(
        "a sale joins the nearest bucket that unlocks later; nothing else moves",
        async (w) => {
          for (const days of [2n, 9n, 20n]) {
            const list = await buckets(w, w.shop);
            await w.integrator.setLockPeriod(INR, days * DAY);
            const sale = await sell(w, w.shop, usd("3.000003"));
            expect(sale.unlock, "the sale's own time").to.equal(unlockOf(sale.at, days * DAY));
            const host = laterThan(list, sale.unlock)!;
            expect(list.some(([, u]) => u === sale.unlock)).to.equal(false);

            const expected = list.map(
              ([amount, u]): Bucket => [u === host[1] ? amount + sale.amount : amount, u]
            );
            expect(await buckets(w, w.shop)).to.deep.equal(expected);
          }
        }
      );

      fullStory("a sale with the same unlock time as a bucket joins that one", async (w) => {
        // An hour, because the clock may be ahead: when loadFixture goes back to its snapshot,
        // Hardhat adds twice the time that the tests before this one took.
        const at = (await now()) + HOUR;
        /** The hold that ends exactly on this second. Not every second has one. */
        const holdUntil = (unlock: bigint) => {
          for (let h = unlock - at; at + h + stepOf(h) > unlock; h--) {
            if (unlockOf(at, h) === unlock) return h;
          }
          return 0n;
        };
        const host = w.full.find(([, u]) => holdUntil(u) > 0n);
        expect(host, "a bucket on whose second a hold ends").to.not.equal(undefined);
        const [amount, unlock] = host!;
        await w.integrator.setLockPeriod(INR, holdUntil(unlock));
        const sale = await sell(w, w.shop, usd(2), at);
        expect(sale.unlock).to.equal(unlock);
        const expected = w.full.map(([a, u]): Bucket => [u === unlock ? amount + usd(2) : a, u]);
        expect(await buckets(w, w.shop)).to.deep.equal(expected);
      });

      fullStory(
        "the latest sale of all joins the last bucket, which takes over its time",
        async (w) => {
          await w.integrator.setLockPeriod(INR, 30n * DAY);
          const sale = await sell(w, w.shop, usd(4));
          const last = sorted(w.full)[255];
          expect(sale.unlock > last[1]).to.equal(true);
          const expected = w.full.map(
            ([amount, u]): Bucket => (u === last[1] ? [amount + usd(4), sale.unlock] : [amount, u])
          );
          expect(await buckets(w, w.shop)).to.deep.equal(expected);
        }
      );

      fullStory("free money comes on top, and a sale never takes its place", async (w) => {
        await w.diamond.cancelSellOrder(w.payout);
        await w.integrator.reconcileWithdrawal(w.payout);
        const top = (await now()) - 1n;
        expect(await buckets(w, w.shop)).to.deep.equal([...w.full, [usd(7), top]]);
        expect((await money(w, w.shop)).free).to.equal(usd(7));

        // Neither while there is money in it, nor when it is empty: there are never more
        // than 256 locked buckets, and never more than these 257.
        await w.integrator.setLockPeriod(INR, 9n * DAY);
        let locked = w.full;
        for (const free of [usd(7), 0n]) {
          const sale = await sell(w, w.shop, usd(3));
          const host = laterThan(w.full, sale.unlock)!;
          locked = locked.map(
            ([amount, u]): Bucket => [u === host[1] ? amount + usd(3) : amount, u]
          );
          expect(await buckets(w, w.shop)).to.deep.equal([...locked, [free, top]]);
          if (free) await w.integrator.connect(w.shop).withdrawUSDC(free);
        }
        expect(await w.usdc.balanceOf(w.shop.address)).to.equal(usd(7));
      });

      fullStory("no money is ever early, and all of it comes free", async (w) => {
        // What each sale's own hold says, whatever bucket it went into.
        const own = new Ledger();
        for (const [unlock, amount] of w.holds.entries) own.add(amount, unlock);

        for (const days of [2n, 30n, 9n, 30n, 5n]) {
          await w.integrator.setLockPeriod(INR, days * DAY);
          const sale = await sell(w, w.shop, usd(11));
          own.add(usd(11), unlockOf(sale.at, days * DAY));
          expect((await buckets(w, w.shop)).length).to.equal(256);
        }
        const everything = [...own.entries.values()].reduce((s, x) => s + x, 0n);

        let earlier = 0n;
        for (let i = 0; i < 125; i++) {
          await time.increase(6n * HOUR);
          const { free, locked } = await money(w, w.shop);
          expect(free + locked).to.equal(everything);
          expect(free <= own.free(await now()), `early: ${free}`).to.equal(true);
          expect(free >= earlier, "money that was free is locked again").to.equal(true);
          earlier = free;
        }
        expect(await money(w, w.shop)).to.deep.equal({ locked: 0n, free: everything });
      });

      fullStory("one free bucket makes no room, two do", async (w) => {
        const [first, second] = sorted(w.full);
        await w.integrator.setLockPeriod(INR, 9n * DAY);

        // One: the sale joins a locked one, and the free money stays free.
        await time.increaseTo(first[1] + 1n);
        const early = await sell(w, w.shop, usd(3));
        expect((await money(w, w.shop)).free).to.equal(first[0]);
        const host = laterThan(w.full, early.unlock)!;
        const before = w.full.map(([a, u]): Bucket => [u === host[1] ? a + usd(3) : a, u]);
        expect(await buckets(w, w.shop)).to.deep.equal(before);

        // Two: the money of the one further back joins the other, and the sale takes its
        // place. The list is as long as before, and every other bucket is where it was.
        await time.increaseTo(second[1] + 1n);
        const late = await sell(w, w.shop, usd(4));
        const places = [first, second].map(([, u]) => before.findIndex((b) => b[1] === u));
        const [front, back] = places.sort((a, b) => a - b);
        const after = [...before];
        after[front] = [first[0] + second[0], before[front][1]];
        after[back] = [usd(4), late.unlock];
        expect(await buckets(w, w.shop)).to.deep.equal(after);
      });
    });
  });

  // ─── 4 ─────────────────────────────────────────────────────────────────

  describe("4. free money: where it is kept, and taking it out", function () {
    /** Free and locked money in turns: [2 free, 30 locked, 3 free, 50 locked, 5 free]. */
    async function mixedList() {
      const w = await world();
      const plan: [string, bigint][] = [
        ["2", MINUTE],
        ["30", 30n * DAY],
        ["3", MINUTE],
        ["50", 15n * DAY],
        ["5", MINUTE],
      ];
      const list: Bucket[] = [];
      for (const [amount, hold] of plan) {
        await w.integrator.setLockPeriod(INR, hold);
        const sale = await sell(w, w.shop, usd(amount));
        list.push([usd(amount), sale.unlock]);
        // A second apart, so that no two of the short ones share an unlock time.
        await time.increase(1);
      }
      await time.increase(2n * MINUTE);
      expect(await buckets(w, w.shop)).to.deep.equal(list);
      expect(await money(w, w.shop)).to.deep.equal({ locked: usd(80), free: usd(10) });
      return { ...w, list };
    }
    type Mixed = Awaited<ReturnType<typeof mixedList>>;
    const mixedStory = (title: string, body: (w: Mixed) => Promise<void>) =>
      story(title, body, mixedList);
    const listIs = async (w: World, expected: Bucket[]) =>
      expect(await buckets(w, w.shop)).to.deep.equal(expected);

    mixedStory("a sale takes the place of free money while there are two of them", async (w) => {
      const [[, t0], locked30, free3, locked50] = w.list;
      const hold = 36n * HOUR;
      await w.integrator.setLockPeriod(INR, hold);
      /** Each sale one second into the next step of the hold: an unlock time of its own. */
      const sale = async (amount: bigint) =>
        complete(w, await place(w, w.shop, amount), await secondAt(hold, 1n));

      // Three free: the last one, 5, joins the first, 2, and the sale takes its place.
      const a = await sale(usd(7));
      await listIs(w, [[usd(7), t0], locked30, free3, locked50, [usd(7), a.unlock]]);
      // Two free: the same with the 3.
      const b = await sale(usd(8));
      const full: Bucket[] = [
        [usd(10), t0],
        locked30,
        [usd(8), b.unlock],
        locked50,
        [usd(7), a.unlock],
      ];
      await listIs(w, full);
      // One free: it stays as it is, and the sale gets a new place at the end.
      const c = await sale(usd(9));
      await listIs(w, [...full, [usd(9), c.unlock]]);

      // The same unlock time as one that is there: the amounts share its place.
      const again = await complete(w, await place(w, w.shop, usd("0.5")), c.unlock - hold);
      expect(again.unlock).to.equal(c.unlock);
      await listIs(w, [...full, [usd("9.5"), c.unlock]]);
      expect((await money(w, w.shop)).free).to.equal(usd(10));
    });

    mixedStory("a withdrawal makes one free bucket of all, and pays from it", async (w) => {
      const [[, t0], locked30, , locked50] = w.list;
      const shop = w.integrator.connect(w.shop);
      const refused = async (amount: bigint) =>
        expect(shop.withdrawUSDC(amount, GAS)).to.be.revertedWithCustomError(
          w.integrator,
          "InsufficientAvailableBalance"
        );
      // One unit more than there is: refused, and the list is as it was.
      await refused(usd(10) + 1n);
      await listIs(w, w.list);

      // The 2, the 3 and the 5 become one, and the last bucket fills the gap.
      await shop.withdrawUSDC(usd(4));
      await listIs(w, [[usd(6), t0], locked30, locked50]);
      await refused(usd(6) + 1n);
      await listIs(w, [[usd(6), t0], locked30, locked50]);

      // Exactly all of it, and not one unit more after that. The empty bucket stays.
      await shop.withdrawUSDC(usd(6));
      await listIs(w, [[0n, t0], locked30, locked50]);
      await refused(1n);
      expect(await w.usdc.balanceOf(w.shop.address)).to.equal(usd(10));

      // It is the only free one, so the next sale leaves it alone. Once that sale is free
      // too, a withdrawal drops the empty bucket.
      const sale = await sell(w, w.shop, usd(1));
      await listIs(w, [[0n, t0], locked30, locked50, [usd(1), sale.unlock]]);
      await time.increaseTo(sale.unlock + 1n);
      await shop.withdrawUSDC(1);
      await listIs(w, [[usd(1) - 1n, sale.unlock], locked30, locked50]);
    });

    story("money that is free at once: the first free bucket, or the same second", async (w) => {
      const shop = w.integrator.connect(w.shop);
      const waitFor = (sale: { unlock: bigint }) => time.increaseTo(sale.unlock + 1n);
      const openPayout = async (amount: bigint) => {
        const id: bigint = await w.diamond.nextOrderId();
        await shop.withdrawFiat(amount, 1, PK, "");
        return id;
      };
      await w.integrator.setLockPeriod(INR, MINUTE);
      const first = await sell(w, w.shop, usd(10));
      await waitFor(first);
      const payout = await openPayout(usd(4));

      // Three free buckets around a locked one: 6, 3 and 5.
      const second = await sell(w, w.shop, usd(3));
      await w.integrator.setLockPeriod(INR, 30n * DAY);
      const long = await sell(w, w.shop, usd(50));
      await w.integrator.setLockPeriod(INR, MINUTE);
      const third = await sell(w, w.shop, usd(5));
      await waitFor(third);
      const rest: Bucket[] = [
        [usd(3), second.unlock],
        [usd(50), long.unlock],
        [usd(5), third.unlock],
      ];
      await listIs(w, [[usd(6), first.unlock], ...rest]);

      // p2p.me cancels the payout, and its 4 come back.
      await w.diamond.cancelSellOrder(payout);
      await w.integrator.reconcileWithdrawal(payout);
      await listIs(w, [[usd(10), first.unlock], ...rest]);
      expect(await money(w, w.shop)).to.deep.equal({ locked: usd(50), free: usd(18) });

      // The same once more, but in the first free second of another bucket. Money that is
      // free at once carries the second before it, so here it has that bucket's time.
      const again = await openPayout(usd(2));
      const fourth = await sell(w, w.shop, usd(1));
      const list: Bucket[] = [
        [usd(16), first.unlock],
        [usd(50), long.unlock],
      ];
      await listIs(w, [...list, [usd(1), fourth.unlock]]);
      await w.diamond.cancelSellOrder(again);
      await nextAt(fourth.unlock + 1n);
      await w.integrator.reconcileWithdrawal(again, GAS);
      await listIs(w, [...list, [usd(3), fourth.unlock]]);
    });

    mixedStory("many small withdrawals, down to the last unit", async (w) => {
      const shop = w.integrator.connect(w.shop);
      let left = usd(10);
      let out = 0n;
      for (let i = 1n; left > 0n; i++) {
        const part = i * 7_919n > left ? left : i * 7_919n; // uneven amounts, growing
        await shop.withdrawUSDC(part, GAS);
        left -= part;
        out += part;
        expect(await money(w, w.shop)).to.deep.equal({ locked: usd(80), free: left });
        expect(await w.usdc.balanceOf(w.shop.address)).to.equal(out);
      }
      expect(out).to.equal(usd(10));
      expect(await w.integrator.totalOwed()).to.equal(usd(80));
    });

    story("a shop without a single bucket", async (w) => {
      const shop = w.integrator.connect(w.shop);
      const refused = async (call: Promise<any>, error: string) =>
        expect(call).to.be.revertedWithCustomError(w.integrator, error);
      expect(await buckets(w, w.shop)).to.deep.equal([]);
      expect(await money(w, w.shop)).to.deep.equal({ locked: 0n, free: 0n });
      await refused(shop.withdrawUSDC(1, GAS), "InsufficientAvailableBalance");
      await refused(shop.withdrawUSDC(0, GAS), "NothingToWithdraw");
      await refused(shop.withdrawFiat(1, 1, PK, "", GAS), "InsufficientAvailableBalance");

      // The same once it has sold something and taken everything out again.
      const first = await sell(w, w.shop, usd(3));
      await time.increaseTo(first.unlock + 1n);
      await shop.withdrawUSDC(usd(3));
      await listIs(w, [[0n, first.unlock]]);
      await refused(shop.withdrawUSDC(1, GAS), "InsufficientAvailableBalance");
      const sale = await sell(w, w.shop, usd(8));
      await listIs(w, [
        [0n, first.unlock],
        [usd(8), sale.unlock],
      ]);
    });

    story("one shop's withdrawal never reaches another shop's money", async (w) => {
      await sellAndWait(w, w.shop, usd(3));
      await sellAndWait(w, w.other, usd(500));
      await expect(
        w.integrator.connect(w.shop).withdrawUSDC(usd(3) + 1n, GAS)
      ).to.be.revertedWithCustomError(w.integrator, "InsufficientAvailableBalance");
      await w.integrator.connect(w.shop).withdrawUSDC(usd(3));
      expect(await money(w, w.other)).to.deep.equal({ locked: 0n, free: usd(500) });
    });

    story("money in its last locked second is not free: a sale leaves it alone", async (w) => {
      await w.integrator.setLockPeriod(INR, MINUTE);
      const a = await sell(w, w.shop, usd(2));
      await time.increaseTo(a.unlock + 1n); // free from here on
      const b = await sell(w, w.shop, usd(3));
      await w.integrator.setLockPeriod(INR, 36n * HOUR);
      const c = await sell(w, w.shop, usd(5), b.unlock);
      expect(await buckets(w, w.shop)).to.deep.equal([
        [usd(2), a.unlock],
        [usd(3), b.unlock],
        [usd(5), c.unlock],
      ]);
    });
  });

  // ─── 5 ─────────────────────────────────────────────────────────────────

  describe("5. cancelled at p2p.me, completed there later, and our callback fails", function () {
    const HOLD = 36n * HOUR;

    /** A cancelled order of 20 USDC with a fee of 2.5%, now completed without a credit. */
    async function stranded(w: World) {
      await w.integrator.setLockPeriod(INR, HOLD);
      await w.integrator.setFee(w.shop.address, 250);
      const id = await place(w, w.shop, usd(20));
      await w.integrator.setFee(w.shop.address, 5000); // too late for this order
      await w.diamond.simulateOrderCancelled(id);
      await completeButCallbackFails(w, id);
      expect(await onProxy(w, w.shop)).to.equal(usd(20));
      expect(await w.integrator.totalOwed()).to.equal(0n);
      return id;
    }

    const sweep = (w: World, who: SignerWithAddress, id: bigint) =>
      w.integrator.connect(who).sweepStrandedBuy(id, GAS);
    const refused = (w: World, call: Promise<any>, error: string) =>
      expect(call).to.be.revertedWithCustomError(w.integrator, error);

    // Anybody may call it, because the money can only go to the shop it belongs to.
    for (const by of ["shop", "safe", "stranger"] as const) {
      story(
        `called by the ${by}: the shop gets it, once, with the order's own fee and a full hold`,
        async (w) => {
          const id = await stranded(w);
          const tx = await eventsOf(w, sweep(w, w[by], id));
          const unlock = unlockOf(tx.at, HOLD);
          // The same event as for every completed sale, and one that says how it came.
          expect(tx.named("OrderCompleted").map((e: any) => [...e])).to.deep.equal([
            [id, w.shop.address, usd("19.5"), unlock],
          ]);
          expect(tx.named("StrandedBuyRecovered").map((e: any) => [...e])).to.deep.equal([
            [id, w.shop.address, usd("19.5")],
          ]);
          expect(tx.named("FeeTaken").map((e: any) => [...e])).to.deep.equal([
            [id, w.shop.address, usd("0.5")],
          ]);
          w.surplus = usd("0.5");
          expect(await buckets(w, w.shop)).to.deep.equal([[usd("19.5"), unlock]]);
          expect(await onProxy(w, w.shop)).to.equal(0n);
          expect(await w.usdc.balanceOf(w[by].address), "the caller gets nothing").to.equal(0n);

          // Once. Not again by anybody, nor by a late callback of p2p.me.
          for (const who of [w.shop, w.safe, w.stranger]) {
            await refused(w, sweep(w, who, id), "UnknownWithdrawal");
          }
          const late = w.integrator.connect(await actAs(w.diamond.target));
          const proxy = await w.integrator.proxyAddress(w.shop.address);
          await refused(
            w,
            late.onOrderComplete(id, w.shop.address, usd(20), proxy, GAS),
            "WithdrawalAlreadySettled"
          );
          expect(await money(w, w.shop)).to.deep.equal({ locked: usd("19.5"), free: 0n });
        }
      );
    }

    story("refused: still cancelled, never placed, completed as usual", async (w) => {
      const cancelled = await place(w, w.shop, usd(20));
      await w.diamond.simulateOrderCancelled(cancelled);
      const usual = await sell(w, w.shop, usd(30));
      const back = await place(w, w.shop, usd(40));
      await w.diamond.simulateOrderCancelled(back);
      await complete(w, back); // comes back, and the callback works
      await w.usdc.mint(await w.integrator.proxyAddress(w.shop.address), usd(100)); // something to take
      for (const who of [w.shop, w.safe, w.stranger]) {
        await refused(w, sweep(w, who, cancelled), "WithdrawalNotCancellable");
        await refused(w, sweep(w, who, usual.id), "UnknownWithdrawal");
        await refused(w, sweep(w, who, back), "UnknownWithdrawal");
        await refused(w, sweep(w, who, 999_999n), "UnknownWithdrawal");
      }
      expect(await w.integrator.totalOwed()).to.equal(usd(70));
      expect(await onProxy(w, w.shop)).to.equal(usd(100));
    });

    story("the day's count is given back once, however often the cancel comes", async (w) => {
      await nextMorning();
      await place(w, w.shop, usd(1));
      const id = await place(w, w.shop, usd(20));
      expect(await soldToday(w)).to.equal(2n);
      await expect(w.diamond.simulateOrderCancelled(id))
        .to.emit(w.integrator, "OrderCancelled")
        .withArgs(id, w.shop.address);
      expect(await soldToday(w)).to.equal(1n);
      await expect(cancelCallback(w, id)).to.not.emit(w.integrator, "OrderCancelled");
      expect(await soldToday(w)).to.equal(1n);

      await completeButCallbackFails(w, id);
      await sweep(w, w.shop, id);
      expect(await soldToday(w)).to.equal(1n);
      await expect(cancelCallback(w, id)).to.not.emit(w.integrator, "OrderCancelled");
      expect(await soldToday(w)).to.equal(1n);
      expect((await money(w, w.shop)).locked).to.equal(usd(20));
    });

    story("a link's use and its place in the day are given back once", async (w) => {
      await nextMorning();
      await w.integrator.setDailyLimit(2);
      await w.integrator.connect(w.shop).createLink(1, 0, INR, 0, 5, "0x");
      const link = linkIdOf(w.shop.address, 1);
      const uses = async () => (await w.integrator.getLink(link)).uses;
      const proxy = await w.integrator.proxyAddress(w.shop.address);
      const throughProxy = await ethers.getContractAt("UserProxy", proxy);
      const dayIsFull = w.integrator.interface.getError("DailyLimitReached")!.selector;
      const full = async () =>
        // The limit counts link orders that wait for their payment, too.
        expect(placeByLink(w, link, usd(1)))
          .to.be.revertedWithCustomError(throughProxy, "CallFailed")
          .withArgs(dayIsFull);

      const first = await placeByLink(w, link, usd(20));
      await placeByLink(w, link, usd(30));
      expect(await uses()).to.equal(2n);
      await full();

      await w.diamond.simulateOrderCancelled(first);
      expect(await uses()).to.equal(1n);
      await cancelCallback(w, first);
      expect(await uses(), "the second order still has its own use").to.equal(1n);
      await placeByLink(w, link, usd(40)); // exactly one place came back
      await full();

      await completeButCallbackFails(w, first);
      await sweep(w, w.shop, first);
      expect(await uses()).to.equal(2n);
      await full();
      expect((await money(w, w.shop)).locked).to.equal(usd(20));
    });

    story("a link order marked paid: its use stays taken, its strike goes away", async (w) => {
      await w.integrator.connect(w.shop).createLink(1, usd(20), INR, 0, 1, "0x");
      const link = linkIdOf(w.shop.address, 1);
      const state = async () => {
        const l = await w.integrator.getLink(link);
        return [l.uses, l.strikes];
      };
      const id = await placeByLink(w, link, usd(20));
      await w.diamond.simulateOrderAccepted(id);
      await w.integrator.connect(w.relayer).relayerMarkPaid(link, id);
      expect(await state()).to.deep.equal([1n, 1n]);
      await w.diamond.simulateOrderCancelled(id);
      await cancelCallback(w, id);
      expect(await state(), "it may come back, so it keeps its use").to.deep.equal([1n, 1n]);
      await completeButCallbackFails(w, id);
      await sweep(w, w.shop, id);
      expect(await state()).to.deep.equal([1n, 0n]);
      expect((await money(w, w.shop)).locked).to.equal(usd(20));
    });

    story("a link order nobody marked paid: its place in the day comes back with it", async (w) => {
      await nextMorning();
      await w.integrator.setDailyLimit(1);
      await w.integrator.connect(w.shop).createLink(1, 0, INR, 0, 0, "0x");
      const link = linkIdOf(w.shop.address, 1);
      const relayer = w.integrator.connect(w.relayer);
      const pay = () =>
        relayer.relayerPlaceOrder(link, w.client.target, 1, usd(1), INR, 1, PK, GAS);
      const proxy = await w.integrator.proxyAddress(w.shop.address);
      const throughProxy = await ethers.getContractAt("UserProxy", proxy);
      const dayIsFull = w.integrator.interface.getError("DailyLimitReached")!.selector;
      const full = () =>
        expect(pay()).to.be.revertedWithCustomError(throughProxy, "CallFailed").withArgs(dayIsFull);

      // It waits for its payment, so it holds the only place there is.
      const id = await placeByLink(w, link, usd(1));
      await completeButCallbackFails(w, id);
      await full();

      await sweep(w, w.shop, id);
      await expect(pay())
        .to.emit(w.integrator, "LinkOrderPlaced")
        .withArgs(link, id + 1n, w.shop.address, usd(1));
      await full();
      expect(await money(w, w.shop)).to.deep.equal({ locked: usd(1), free: 0n });
    });

    story("stray USDC on the proxy is not credited with it", async (w) => {
      const id = await stranded(w);
      await w.usdc.mint(await w.integrator.proxyAddress(w.shop.address), usd(5));
      await sweep(w, w.shop, id);
      w.surplus = usd("0.5");
      expect((await money(w, w.shop)).locked).to.equal(usd("19.5"));
      expect(await onProxy(w, w.shop)).to.equal(usd(5));
    });

    story("p2p.me says the USDC went elsewhere: nobody can bring the sale in", async (w) => {
      const id = await place(w, w.shop, usd(20));
      await completeButCallbackFails(w, id);
      // The mock's own record: mapping `orders` in slot 5, the recipient in word 4.
      const words = ethers.AbiCoder.defaultAbiCoder();
      const record = ethers.keccak256(words.encode(["uint256", "uint256"], [id, 5]));
      const word = BigInt(await getStorageAt(w.diamond.target, BigInt(record) + 4n));
      const flags = (word >> 160n) << 160n; // what else is in that word stays as it is
      await setStorageAt(w.diamond.target, BigInt(record) + 4n, flags | BigInt(w.treasury.address));
      expect((await w.diamond.getOrdersById(id)).recipientAddr).to.equal(w.treasury.address);

      for (const by of [w.shop, w.safe, w.stranger]) {
        await expect(
          w.integrator.connect(by).sweepStrandedBuy(id, GAS)
        ).to.be.revertedWithCustomError(w.integrator, "InvalidAddress");
      }
      expect(await money(w, w.shop)).to.deep.equal({ locked: 0n, free: 0n });
      expect(await onProxy(w, w.shop)).to.equal(usd(20));
    });
  });

  // ─── 6 ─────────────────────────────────────────────────────────────────

  describe("6. a bank payout, however it ends", function () {
    // p2p.me takes 0.25 USDC + 0.3% for a payout: 0.37 on 40.
    const A = usd(40);
    const F = usd("0.37");
    const HOLD = 36n * HOUR;

    /**
     * A shop with 100 USDC free takes 40 of it to the bank. PayQR's own fee is 10% by
     * then: it is for new sales, so not one unit of it may show up in these stories.
     */
    async function payout() {
      const w = await world();
      await w.integrator.setLockPeriod(INR, HOLD);
      await sellAndWait(w, w.shop, usd(100));
      await sellAndWait(w, w.other, usd(1000)); // somebody else's money is around
      await w.diamond.setSellFee(usd("0.25"));
      await w.diamond.setSellFeeBps(30);
      await w.integrator.setFee(w.shop.address, 1000);
      const id: bigint = await w.diamond.nextOrderId();
      await expect(w.integrator.connect(w.shop).withdrawFiat(A, 1, PK, ""))
        .to.emit(w.integrator, "WithdrawalFiat")
        .withArgs(w.shop.address, id, INR, A);
      expect(await money(w, w.shop)).to.deep.equal({ locked: 0n, free: usd(60) });
      expect(await onProxy(w, w.shop)).to.equal(A);
      return { ...w, id };
    }
    type Payout = Awaited<ReturnType<typeof payout>>;
    const payoutStory = (title: string, body: (w: Payout) => Promise<void>) =>
      story(title, body, payout);

    const accept = (w: Payout) => w.diamond.acceptSellOrder(w.id, "lp");
    const deliver = (w: Payout) => w.integrator.connect(w.shop).deliverFiatPayout(w.id, "enc", GAS);
    /** p2p.me has taken the USDC, principal and fee, and the shop has paid that fee. */
    async function paid(w: Payout) {
      await accept(w);
      await expect(deliver(w))
        .to.emit(w.integrator, "WithdrawalUpiDelivered")
        .withArgs(w.id, A + F);
      expect(await money(w, w.shop)).to.deep.equal({ locked: 0n, free: usd(60) - F });
      expect(await onProxy(w, w.shop)).to.equal(0n);
      expect(await taken(w)).to.equal(A + F);
    }
    /** What p2p.me took when the payout was delivered. */
    const taken = async (w: Payout) => (await w.integrator.withdrawals(w.id)).taken;

    const ENDINGS = [
      "finalizeWithdrawal",
      "reconcileWithdrawal",
      "adminAbortWithdrawal",
      "adminForceSettle",
      "adminForceUnwedge",
      "adminForceAbandonWedge",
    ];

    /** Closes the payout with one of the ENDINGS, which must credit exactly `credited`. */
    async function close(w: Payout, ending: string, credited: bigint) {
      const free = ending === "finalizeWithdrawal" || ending === "reconcileWithdrawal";
      const by = free ? w.stranger : w.staff; // the first two are for everybody
      const tx = await eventsOf(w, w.integrator.connect(by)[ending](w.id, GAS));
      const event =
        ending === "finalizeWithdrawal" ? "WithdrawalFinalized" : "WithdrawalReconciled";
      expect(tx.named(event).map((e: any) => [...e])).to.deep.equal([
        [w.shop.address, w.id, credited],
      ]);
      expect(tx.named("FeeTaken")).to.deep.equal([]);
      return tx.at;
    }
    /** What an ending says to a closed payout. Null: it goes through, and finds nothing. */
    async function answer(w: Payout, ending: string): Promise<string | null> {
      const record = await w.integrator.withdrawals(w.id);
      const allBack = record.returned === record.amount + record.feeAdvanced;
      if (allBack || ending === "finalizeWithdrawal") return "WithdrawalAlreadySettled";
      if (ending === "adminAbortWithdrawal") return "FiatAlreadyDelivered";
      if (ending === "adminForceUnwedge" || ending === "adminForceAbandonWedge") {
        const { isFrozen } = await w.integrator.merchants(w.shop.address);
        return isFrozen ? null : "MerchantNotFrozen";
      }
      const order = await w.diamond.getOrdersById(w.id);
      const cancelled = order.status === 4n;
      const dispute = order.disputeInfo.status !== 0n || order.disputeInfo.raisedBy !== 0n;
      if (ending === "reconcileWithdrawal" && dispute) return "WithdrawalNotCancellable";
      return cancelled ? null : "WithdrawalNotCancellable";
    }
    const refused = (w: Payout, ending: string, error: string) =>
      expect(w.integrator[ending](w.id, GAS)).to.be.revertedWithCustomError(w.integrator, error);
    const slotTaken = async (w: Payout) =>
      expect(
        w.integrator.connect(w.shop).withdrawFiat(1, 1, PK, "", GAS)
      ).to.be.revertedWithCustomError(w.integrator, "WithdrawalInFlight");

    /**
     * The payout is over: exact balance, nothing to be had twice, slot free, and on the
     * proxy only what never belonged to the payout (`notOurs`).
     */
    async function ended(w: Payout, free: bigint, locked: bigint, closedAt?: bigint, notOurs = 0n) {
      expect(await money(w, w.shop)).to.deep.equal({ locked, free });
      if (locked !== 0n) {
        const held = (await buckets(w, w.shop)).filter(([, u]) => u >= closedAt!);
        expect(held, "a full new hold").to.deep.equal([[locked, unlockOf(closedAt!, HOLD)]]);
      }
      expect(await onProxy(w, w.shop)).to.equal(notOurs);
      const record = await w.integrator.withdrawals(w.id);
      expect([record.settled, record.slotFreed]).to.deep.equal([true, true]);
      expect((await w.integrator.merchants(w.shop.address)).inFlightWithdrawals).to.equal(0n);

      const owed = await w.integrator.totalOwed();
      for (const ending of ENDINGS) {
        const error = await answer(w, ending);
        if (error) await refused(w, ending, error);
        else await close(w, ending, 0n);
      }
      expect(await money(w, w.shop)).to.deep.equal({ locked, free });
      expect(await w.integrator.totalOwed()).to.equal(owed);

      await w.integrator.unfreezeMerchant(w.shop.address);
      const next: bigint = await w.diamond.nextOrderId();
      await expect(w.integrator.connect(w.shop).withdrawFiat(usd(1), 1, PK, ""))
        .to.emit(w.integrator, "WithdrawalFiat")
        .withArgs(w.shop.address, next, INR, usd(1));
      expect(await money(w, w.other)).to.deep.equal({ locked: 0n, free: usd(1000) });
    }

    payoutStory("paid out: 40 and p2p.me's fee are gone, and nothing comes back", async (w) => {
      await slotTaken(w);
      await refused(w, "finalizeWithdrawal", "WithdrawalNotCancellable");
      await paid(w);
      await refused(w, "finalizeWithdrawal", "WithdrawalNotCancellable");
      await w.diamond.completeSellOrder(w.id);
      await slotTaken(w);
      await refused(w, "reconcileWithdrawal", "WithdrawalNotCancellable");
      await refused(w, "adminForceSettle", "WithdrawalNotCancellable");
      await refused(w, "adminAbortWithdrawal", "FiatAlreadyDelivered");
      await refused(w, "adminForceUnwedge", "MerchantNotFrozen");
      await refused(w, "adminForceAbandonWedge", "MerchantNotFrozen");
      await close(w, "finalizeWithdrawal", 0n);
      await ended(w, usd(60) - F, 0n);
    });

    payoutStory("p2p.me takes less than it announced: the rest comes back, locked", async (w) => {
      await accept(w);
      await w.diamond.setActualUsdtAmountOverride(w.id, A + F + usd(1));
      await expect(deliver(w))
        .to.emit(w.integrator, "WithdrawalUpiDelivered")
        .withArgs(w.id, A + F + usd(1));
      expect((await money(w, w.shop)).free).to.equal(usd(59) - F);
      await w.diamond.completeSellOrder(w.id);
      const at = await close(w, "finalizeWithdrawal", usd(1));
      await ended(w, usd(59) - F, usd(1), at);
    });

    payoutStory("p2p.me asks for less than the 40: refused. For exactly 40: paid", async (w) => {
      await w.diamond.setSellFee(0);
      await w.diamond.setSellFeeBps(0);
      await accept(w);
      // One unit less, and that unit would stay behind on the proxy for good.
      await w.diamond.setActualUsdtAmountOverride(w.id, A - 1n);
      await expect(deliver(w)).to.be.revertedWithCustomError(w.integrator, "OfframpFeeNotReady");
      expect(await money(w, w.shop)).to.deep.equal({ locked: 0n, free: usd(60) });
      expect(await onProxy(w, w.shop)).to.equal(A);

      await w.diamond.setActualUsdtAmountOverride(w.id, A);
      await expect(deliver(w)).to.emit(w.integrator, "WithdrawalUpiDelivered").withArgs(w.id, A);
      expect((await w.integrator.withdrawals(w.id)).feeAdvanced).to.equal(0n);
      expect(await money(w, w.shop)).to.deep.equal({ locked: 0n, free: usd(60) });
      expect(await onProxy(w, w.shop)).to.equal(0n);
      await w.diamond.completeSellOrder(w.id);
      await close(w, "finalizeWithdrawal", 0n);
      await ended(w, usd(60), 0n);
    });

    payoutStory("USDC sent to the proxy by mistake is not a part of the payout", async (w) => {
      const proxy = await w.integrator.proxyAddress(w.shop.address);
      await w.usdc.mint(proxy, usd(5)); // before the payment
      await accept(w);
      await deliver(w);
      expect(await taken(w)).to.equal(A + F);
      await w.usdc.mint(proxy, usd(3)); // and after it
      await w.diamond.completeSellOrder(w.id);
      await close(w, "finalizeWithdrawal", 0n);
      await ended(w, usd(60) - F, 0n, undefined, usd(8));
    });

    const PAID = 2n;
    const COMPLETED = 3n;
    /** Where the mock keeps the status of a payout. */
    function statusSlot(id: bigint) {
      const sellOrders = 6n; // where the mock's storage has this mapping
      const words = ethers.AbiCoder.defaultAbiCoder();
      const record = ethers.keccak256(words.encode(["uint256", "uint256"], [id, sellOrders]));
      return BigInt(record) + 3n;
    }
    /** For what the mock has no call for: this writes the status into its record. */
    async function setStatus(w: Payout, status: bigint) {
      await setStorageAt(w.diamond.target, statusSlot(w.id), status);
      expect((await w.diamond.getOrdersById(w.id)).status).to.equal(status);
    }
    /** The mock itself completes only what it was paid for. */
    const completeUnpaid = (w: Payout) => setStatus(w, COMPLETED);

    /**
     * From now on p2p.me completes the payout in the same call in which it takes the USDC. The
     * mock cannot, so its code moves to another address and this stands in its place: it passes
     * every call on to that code, and when setSellOrderUpi went through it sets the status.
     */
    async function completesAtOnce(w: Payout) {
      const mock = ethers.getAddress("0x" + "d1a".padStart(40, "0"));
      await setCode(mock, await ethers.provider.getCode(w.diamond.target));
      const code = [
        "0x365f5f37", // the call's data
        "5f5f365f73" + mock.slice(2) + "5af4", // delegatecall: the code there, the storage here
        "3d5f5f3e", // its answer
        "6029573d5ffd", // it failed: so does this
        "5b5f3560e01c63" + w.diamond.interface.getFunction("setSellOrderUpi").selector.slice(2),
        "1415605d57", // another function: that was all
        "60037f" + ethers.toBeHex(statusSlot(w.id), 32).slice(2) + "55", // status = 3, COMPLETED
        "5b3d5ff3", // the answer
      ];
      await setCode(w.diamond.target, code.join("").toLowerCase());
    }

    payoutStory(
      "p2p.me completes it in the payout call: delivered, nothing comes back",
      async (w) => {
        await accept(w);
        await completesAtOnce(w);
        await expect(deliver(w))
          .to.emit(w.integrator, "WithdrawalUpiDelivered")
          .withArgs(w.id, A + F);
        expect((await w.diamond.getOrdersById(w.id)).status).to.equal(COMPLETED);
        expect((await w.integrator.withdrawals(w.id)).upiDelivered).to.equal(true);
        expect(await taken(w)).to.equal(A + F);
        expect(await money(w, w.shop)).to.deep.equal({ locked: 0n, free: usd(60) - F });
        expect(await onProxy(w, w.shop)).to.equal(0n);

        // Enough USDC for all of it lies on the proxy. It is not the payout's, so it stays there.
        await w.usdc.mint(await w.integrator.proxyAddress(w.shop.address), usd(50));
        await close(w, "finalizeWithdrawal", 0n);
        await ended(w, usd(60) - F, 0n, undefined, usd(50));
      }
    );

    for (const tried of [false, true]) {
      payoutStory(
        `p2p.me completes it without taking the USDC, payment ${tried ? "failed" : "not tried"}`,
        async (w) => {
          await accept(w);
          if (tried) {
            await w.diamond.setForceSellUpiAutoCancel(true);
            await deliver(w);
          }
          await completeUnpaid(w);
          // Everything is still on the proxy, so everything comes back.
          const all = tried ? A + F : A;
          expect(await onProxy(w, w.shop)).to.equal(all);
          const at = await close(w, "finalizeWithdrawal", all);
          await ended(w, usd(100) - all, all, at);
        }
      );
    }

    for (const accepted of [false, true]) {
      payoutStory(
        `cancelled ${accepted ? "after" : "before"} an LP took it: all 40 are free again at once`,
        async (w) => {
          if (accepted) await accept(w);
          await refused(w, "reconcileWithdrawal", "WithdrawalNotCancellable");
          await w.diamond.cancelSellOrder(w.id);
          await slotTaken(w);
          await close(w, "reconcileWithdrawal", A);
          await ended(w, usd(100), 0n);
        }
      );
    }

    payoutStory(
      "p2p.me cancels inside the payout call: 40 and the fee, free at once",
      async (w) => {
        await accept(w);
        await w.diamond.setForceSellUpiAutoCancel(true);
        await expect(deliver(w)).to.not.emit(w.integrator, "WithdrawalUpiDelivered");
        expect((await money(w, w.shop)).free).to.equal(usd(60) - F);
        expect(await onProxy(w, w.shop)).to.equal(A + F);
        await expect(deliver(w), "the fee is not taken twice").to.be.revertedWithCustomError(
          w.integrator,
          "WithdrawalNotDeliverable"
        );
        await close(w, "reconcileWithdrawal", A + F);
        await ended(w, usd(100), 0n);
      }
    );

    payoutStory("cancelled after the payment: 40 and the fee, under a full new hold", async (w) => {
      await paid(w);
      await w.diamond.cancelSellOrder(w.id);
      const at = await close(w, "reconcileWithdrawal", A + F);
      await ended(w, usd(60) - F, A + F, at);
    });

    payoutStory(
      "cancelled after the payment, and p2p.me keeps its fee: 40 come back",
      async (w) => {
        await paid(w);
        await w.diamond.setSellFee(0);
        await w.diamond.setSellFeeBps(0);
        await w.diamond.cancelSellOrder(w.id);
        const at = await close(w, "reconcileWithdrawal", A);
        await ended(w, usd(60) - F, A, at);
      }
    );

    // p2p.me keeps two numbers about a dispute: who raised it (0 is the user) and how far it
    // is (1 is open). Each of them alone has to close the way that is open to everybody.
    for (const [raisedBy, status] of [
      [0, 1],
      [1, 0],
      [1, 1],
    ]) {
      payoutStory(
        `cancelled after a dispute (${raisedBy}, ${status}): only FINANCE can close it, once`,
        async (w) => {
          await paid(w);
          await w.diamond.setSellDispute(w.id, raisedBy, status);
          await w.diamond.cancelSellOrder(w.id);
          await expect(
            w.integrator.connect(w.stranger).reconcileWithdrawal(w.id, GAS)
          ).to.be.revertedWithCustomError(w.integrator, "WithdrawalNotCancellable");
          await refused(w, "finalizeWithdrawal", "WithdrawalNotCancellable");
          await expect(w.integrator.connect(w.shop).adminForceSettle(w.id, GAS))
            .to.be.revertedWithCustomError(w.integrator, "MissingRole")
            .withArgs(JOB.FINANCE);
          const at = await close(w, "adminForceSettle", A + F);
          await ended(w, usd(60) - F, A + F, at);
        }
      );
    }

    payoutStory("a frozen shop: the refund is locked, not free at once", async (w) => {
      await w.integrator.freezeMerchant(w.shop.address);
      await w.diamond.cancelSellOrder(w.id);
      const at = await close(w, "reconcileWithdrawal", A);
      await ended(w, usd(60), A, at);
    });

    payoutStory("a frozen shop: FINANCE takes the payout back before it was made", async (w) => {
      await accept(w);
      await w.integrator.freezeMerchant(w.shop.address);
      await expect(deliver(w)).to.be.revertedWithCustomError(w.integrator, "MerchantIsFrozen");
      const at = await close(w, "adminAbortWithdrawal", A);
      await ended(w, usd(60), A, at);
    });

    payoutStory("taken back by FINANCE: a newer payout's money cannot pay for it", async (w) => {
      await accept(w);
      await w.integrator.freezeMerchant(w.shop.address);
      await close(w, "adminAbortWithdrawal", A);
      await w.integrator.unfreezeMerchant(w.shop.address);
      await w.integrator.connect(w.shop).withdrawFiat(usd(50), 1, PK, "");

      // p2p.me still waits for the old payout, so only our own record can say no.
      expect((await w.diamond.getOrdersById(w.id)).status).to.equal(1n); // accepted
      await expect(deliver(w)).to.be.revertedWithCustomError(
        w.integrator,
        "WithdrawalAlreadySettled"
      );
      expect(await money(w, w.shop)).to.deep.equal({ locked: A, free: usd(10) });
      expect(await onProxy(w, w.shop)).to.equal(usd(50));
    });

    payoutStory("stuck for good: nothing comes back, but the slot is free again", async (w) => {
      await paid(w);
      await w.integrator.freezeMerchant(w.shop.address);
      await close(w, "adminForceUnwedge", 0n); // nothing there yet, so it stays open
      expect((await w.integrator.withdrawals(w.id)).settled).to.equal(false);
      await close(w, "adminForceAbandonWedge", 0n);
      await ended(w, usd(60) - F, 0n);
    });

    payoutStory("stuck, then refunded after all: 40 and the fee, once", async (w) => {
      await paid(w);
      await w.integrator.freezeMerchant(w.shop.address);
      await close(w, "adminForceUnwedge", 0n);
      await w.diamond.cancelSellOrder(w.id);
      const at = await close(w, "adminForceUnwedge", A + F);
      await ended(w, usd(60) - F, A + F, at);
    });

    // p2p.me's last word on a payout is not "completed". It can still take one back, or its
    // insurance can pay for one, days after anybody has closed it here. Both send USDC to the
    // shop's proxy, and the shop has to get it: all of it, once.

    /**
     * p2p.me takes a completed payout back. There it is one transaction, the ruling on a
     * dispute: the order is cancelled, and what was taken for it goes back, fee included.
     */
    async function reverse(w: Payout) {
      expect((await w.diamond.getOrdersById(w.id)).status).to.equal(COMPLETED);
      const before = await onProxy(w, w.shop);
      await setStatus(w, PAID); // the mock cancels, and pays back, only from here
      await w.diamond.cancelSellOrder(w.id);
      expect(await onProxy(w, w.shop)).to.equal(before + A + F);
    }
    /** Its insurance pays for a payout that stays completed: the 40, less one unit. */
    const INSURED = A - 1n;
    async function insure(w: Payout) {
      expect((await w.diamond.getOrdersById(w.id)).status).to.equal(COMPLETED);
      await w.usdc.mint(await w.integrator.proxyAddress(w.shop.address), INSURED);
    }

    for (const closed of [true, false]) {
      for (const ruling of [true, false]) {
        const how = ruling ? "by a ruling on a dispute" : "without a dispute";
        payoutStory(
          `completed${closed ? " and closed" : ""}, then reversed ${how}: 40 and the fee, once`,
          async (w) => {
            await paid(w);
            await w.diamond.completeSellOrder(w.id);
            if (closed) await close(w, "finalizeWithdrawal", 0n);
            await reverse(w);
            if (ruling) {
              await w.diamond.setSellDispute(w.id, 0, 2); // raised by the user, and settled
              await refused(w, "reconcileWithdrawal", "WithdrawalNotCancellable");
            }
            await refused(
              w,
              "finalizeWithdrawal",
              closed ? "WithdrawalAlreadySettled" : "WithdrawalNotCancellable"
            );
            await refused(w, "adminAbortWithdrawal", "FiatAlreadyDelivered");
            const ending = ruling ? "adminForceSettle" : "reconcileWithdrawal";
            const at = await close(w, ending, A + F);
            await ended(w, usd(60) - F, A + F, at);
          }
        );
      }
    }

    for (const nextOne of ["is paid out", "is cancelled"]) {
      payoutStory(
        `reversed while the next payout is open, which ${nextOne}: each keeps its own USDC`,
        async (w) => {
          await paid(w);
          await w.diamond.completeSellOrder(w.id);
          await close(w, "finalizeWithdrawal", 0n);
          const next = { ...w, id: await w.diamond.nextOrderId() };
          await w.integrator.connect(w.shop).withdrawFiat(usd(10), 1, PK, "");
          await reverse(w);

          // 10 of the next payout lie next to the 40.37. Nobody can take them for the old one.
          expect(await onProxy(w, w.shop)).to.equal(usd(10) + A + F);
          for (const ending of ENDINGS) await refused(w, ending, "WithdrawalInFlight");

          await accept(next);
          let free = usd(60) - F;
          if (nextOne === "is paid out") {
            await deliver(next);
            await w.diamond.completeSellOrder(next.id);
            await close(next, "finalizeWithdrawal", 0n);
            free -= usd("10.28"); // p2p.me's fee on 10 is 0.25 + 0.03
          } else {
            await w.diamond.cancelSellOrder(next.id);
            await close(next, "reconcileWithdrawal", usd(10));
          }
          expect(await money(w, w.shop)).to.deep.equal({ locked: 0n, free });
          expect(await onProxy(w, w.shop), "the old payout's money is all there").to.equal(A + F);

          const at = await close(w, "reconcileWithdrawal", A + F);
          await ended(w, free, A + F, at);
        }
      );
    }

    payoutStory("insurance pays after the payout was closed: FINANCE brings it in", async (w) => {
      await paid(w);
      await w.diamond.completeSellOrder(w.id);
      await close(w, "finalizeWithdrawal", 0n);
      await insure(w);
      await refused(w, "finalizeWithdrawal", "WithdrawalAlreadySettled");
      await refused(w, "reconcileWithdrawal", "WithdrawalNotCancellable");
      await refused(w, "adminForceSettle", "WithdrawalNotCancellable");
      await refused(w, "adminForceUnwedge", "MerchantNotFrozen");
      await w.integrator.freezeMerchant(w.shop.address);
      const at = await close(w, "adminForceUnwedge", INSURED);
      await ended(w, usd(60) - F, INSURED, at);
    });

    payoutStory(
      "insurance pays before the payout was closed: closing it adds nothing",
      async (w) => {
        await paid(w);
        await w.diamond.completeSellOrder(w.id);
        await insure(w);
        await w.integrator.freezeMerchant(w.shop.address);
        const at = await close(w, "adminForceUnwedge", INSURED);
        expect((await w.integrator.withdrawals(w.id)).settled).to.equal(false);
        await close(w, "finalizeWithdrawal", 0n);
        await ended(w, usd(60) - F, INSURED, at);
      }
    );

    payoutStory("given up as lost, then refunded after all: 40 and the fee, once", async (w) => {
      await paid(w);
      await w.integrator.freezeMerchant(w.shop.address);
      await close(w, "adminForceAbandonWedge", 0n);
      await w.integrator.unfreezeMerchant(w.shop.address);
      await w.diamond.cancelSellOrder(w.id);
      const at = await close(w, "reconcileWithdrawal", A + F);
      await ended(w, usd(60) - F, A + F, at);
    });

    payoutStory("a refund in two parts: all of it, and not one unit more", async (w) => {
      await paid(w);
      await w.diamond.setSellFee(0);
      await w.diamond.setSellFeeBps(0);
      await w.diamond.cancelSellOrder(w.id); // 40, without the fee
      await close(w, "reconcileWithdrawal", A);
      await close(w, "reconcileWithdrawal", 0n);
      // The fee comes later, and with it 5 USDC that have nothing to do with the payout.
      await w.usdc.mint(await w.integrator.proxyAddress(w.shop.address), F + usd(5));
      await close(w, "reconcileWithdrawal", F);
      for (const ending of ENDINGS) await refused(w, ending, "WithdrawalAlreadySettled");
      expect(await money(w, w.shop)).to.deep.equal({ locked: A + F, free: usd(60) - F });
      expect(await onProxy(w, w.shop)).to.equal(usd(5));
    });

    /** A sale gets stranded: its USDC lands on the payout's proxy (section 5). */
    async function strand(w: Payout, amount = usd(20)) {
      const sale = await place(w, w.shop, amount);
      const before = await onProxy(w, w.shop);
      await completeButCallbackFails(w, sale);
      expect(await onProxy(w, w.shop)).to.equal(before + amount);
      return sale;
    }
    const sweep = (w: Payout, sale: bigint) => w.integrator.sweepStrandedBuy(sale, GAS);

    payoutStory("a sale stranded next to an open payout still arrives as a sale", async (w) => {
      const sale = await strand(w);
      await expect(sweep(w, sale)).to.be.revertedWithCustomError(
        w.integrator,
        "WithdrawalInFlight"
      );

      // The payout goes through: p2p.me takes everything that belongs to it.
      await accept(w);
      await deliver(w);
      await w.diamond.completeSellOrder(w.id);
      expect(await onProxy(w, w.shop), "what is left is the sale").to.equal(usd(20));
      await close(w, "finalizeWithdrawal", 0n);

      // So the sale is credited like every sale: once, minus its 10% fee.
      const tx = await eventsOf(w, sweep(w, sale));
      expect(tx.named("OrderCompleted").map((e: any) => [...e])).to.deep.equal([
        [sale, w.shop.address, usd(18), unlockOf(tx.at, HOLD)],
      ]);
      expect(tx.named("StrandedBuyRecovered").map((e: any) => [...e])).to.deep.equal([
        [sale, w.shop.address, usd(18)],
      ]);
      w.surplus = usd(2);
      expect(await money(w, w.shop)).to.deep.equal({ locked: usd(18), free: usd(60) - F });
    });

    payoutStory("a stranded sale and a payout with a rest: each gets its own part", async (w) => {
      const sale = await strand(w);
      await accept(w);
      await w.diamond.setActualUsdtAmountOverride(w.id, A + F + usd(1));
      await deliver(w);
      expect(await onProxy(w, w.shop)).to.equal(usd(21));
      expect(await taken(w), "1 less than it announced").to.equal(A + F);
      await w.diamond.completeSellOrder(w.id);
      await close(w, "finalizeWithdrawal", usd(1));
      await expect(sweep(w, sale))
        .to.emit(w.integrator, "StrandedBuyRecovered")
        .withArgs(sale, w.shop.address, usd(18));
      w.surplus = usd(2);
      expect(await money(w, w.shop)).to.deep.equal({ locked: usd(19), free: usd(59) - F });
      expect(await onProxy(w, w.shop)).to.equal(0n);
    });

    payoutStory("a stranded sale and a reversed payout: each gets its own part", async (w) => {
      await paid(w);
      await w.diamond.completeSellOrder(w.id);
      await close(w, "finalizeWithdrawal", 0n);
      const sale = await strand(w);
      await reverse(w);
      await close(w, "reconcileWithdrawal", A + F);
      expect(await onProxy(w, w.shop), "what is left is the sale").to.equal(usd(20));
      await expect(w.integrator.connect(w.stranger).sweepStrandedBuy(sale, GAS))
        .to.emit(w.integrator, "StrandedBuyRecovered")
        .withArgs(sale, w.shop.address, usd(18));
      w.surplus = usd(2);
      expect(await money(w, w.shop)).to.deep.equal({ locked: A + F + usd(18), free: usd(60) - F });
      expect(await onProxy(w, w.shop)).to.equal(0n);
    });

    payoutStory("a rest that FINANCE brought in is not given a second time", async (w) => {
      await accept(w);
      await w.diamond.setActualUsdtAmountOverride(w.id, A + F + usd(1));
      await deliver(w); // 1 USDC stays on the proxy
      await w.integrator.freezeMerchant(w.shop.address);
      await close(w, "adminForceUnwedge", usd(1));
      await w.integrator.unfreezeMerchant(w.shop.address);
      const sale = await strand(w);
      await w.diamond.completeSellOrder(w.id);
      await close(w, "finalizeWithdrawal", 0n);
      await expect(sweep(w, sale)) // so the sale is still whole
        .to.emit(w.integrator, "StrandedBuyRecovered")
        .withArgs(sale, w.shop.address, usd(18));
      w.surplus = usd(2);
      expect(await money(w, w.shop)).to.deep.equal({ locked: usd(19), free: usd(59) - F });
    });

    payoutStory(
      "p2p.me keeps its fee of a cancelled payout, next to a stranded sale",
      async (w) => {
        await paid(w);
        const sale = await strand(w);
        await w.diamond.setSellFee(0);
        await w.diamond.setSellFeeBps(0);
        await w.diamond.cancelSellOrder(w.id);
        expect(await onProxy(w, w.shop)).to.equal(usd(60)); // 40 came back, 20 are the sale's

        // On the proxy it is all the same USDC, so the payout is filled up to 40.37 first.
        await close(w, "reconcileWithdrawal", A + F);
        const left = usd(20) - F;
        expect(await onProxy(w, w.shop)).to.equal(left);

        // Less than the whole sale is there now, so only the shop or the Safe can bring it.
        await expect(
          w.integrator.connect(w.stranger).sweepStrandedBuy(sale, GAS)
        ).to.be.revertedWithCustomError(w.integrator, "OnlySuperAdmin");
        const fee = left / 10n;
        await expect(w.integrator.connect(w.shop).sweepStrandedBuy(sale, GAS))
          .to.emit(w.integrator, "StrandedBuyRecovered")
          .withArgs(sale, w.shop.address, left - fee);
        w.surplus = fee;
        expect(await money(w, w.shop)).to.deep.equal({
          locked: usd(60) - fee,
          free: usd(60) - F,
        });
      }
    );

    // For a payout that is stuck, by hand: p2p.me may send money back while the order still
    // says PAID, so these two credit what is on the proxy, up to the size of the payout.
    for (const how of ["adminForceUnwedge", "adminForceAbandonWedge"]) {
      payoutStory(`${how} next to a stranded sale: the shop gets it, without a fee`, async (w) => {
        await paid(w);
        const sale = await strand(w);
        await w.integrator.freezeMerchant(w.shop.address);
        const tx = await eventsOf(w, w.integrator.connect(w.staff)[how](w.id, GAS));
        expect(tx.named("WithdrawalReconciled").map((e: any) => [...e])).to.deep.equal([
          [w.shop.address, w.id, usd(20)],
        ]);
        // Not as a sale: no fee is taken, and there is no event of a sale.
        for (const event of ["FeeTaken", "OrderCompleted", "StrandedBuyRecovered"]) {
          expect(tx.named(event), event).to.deep.equal([]);
        }
        expect(await money(w, w.shop)).to.deep.equal({ locked: usd(20), free: usd(60) - F });
        expect(await onProxy(w, w.shop)).to.equal(0n);

        // It is credited once: the sale's own way finds nothing any more.
        if (how === "adminForceUnwedge") {
          await w.diamond.completeSellOrder(w.id);
          await close(w, "finalizeWithdrawal", 0n);
        }
        await expect(sweep(w, sale)).to.be.revertedWithCustomError(
          w.integrator,
          "NothingToWithdraw"
        );
        expect(await money(w, w.shop)).to.deep.equal({ locked: usd(20), free: usd(60) - F });
      });

      payoutStory(`${how} next to a bigger sale: what it leaves comes as a sale`, async (w) => {
        await paid(w);
        const sale = await strand(w, usd(50));
        await w.integrator.freezeMerchant(w.shop.address);
        await close(w, how, A + F); // never more than the whole payout
        const left = usd(10) - F;
        expect(await onProxy(w, w.shop)).to.equal(left);

        // That is less than the sale brought in. Taking less for good is up to the shop or
        // the Safe, nobody else.
        for (const who of [w.stranger, w.staff, w.other]) {
          await expect(
            w.integrator.connect(who).sweepStrandedBuy(sale, GAS)
          ).to.be.revertedWithCustomError(w.integrator, "OnlySuperAdmin");
        }
        const by = how === "adminForceUnwedge" ? w.shop : w.safe;
        const tx = await eventsOf(w, w.integrator.connect(by).sweepStrandedBuy(sale, GAS));
        const fee = left / 10n;
        expect(tx.named("OrderCompleted").map((e: any) => [...e])).to.deep.equal([
          [sale, w.shop.address, left - fee, unlockOf(tx.at, HOLD)],
        ]);
        w.surplus = fee;
        expect(await money(w, w.shop)).to.deep.equal({
          locked: usd(50) - fee,
          free: usd(60) - F,
        });
        expect(await onProxy(w, w.shop)).to.equal(0n);
      });
    }

    payoutStory("adminForceUnwedge keeps it open until p2p.me's fee is back as well", async (w) => {
      await paid(w);
      await w.integrator.freezeMerchant(w.shop.address);
      const proxy = await w.integrator.proxyAddress(w.shop.address);
      const state = async () => {
        const { settled, slotFreed, returned } = await w.integrator.withdrawals(w.id);
        const { inFlightWithdrawals } = await w.integrator.merchants(w.shop.address);
        return [settled, slotFreed, returned, inFlightWithdrawals];
      };
      // The 40 come back first, then the fee up to its last unit, then that unit.
      await w.usdc.mint(proxy, A);
      await close(w, "adminForceUnwedge", A);
      expect(await state()).to.deep.equal([false, false, A, 1n]);
      await w.usdc.mint(proxy, F - 1n);
      await close(w, "adminForceUnwedge", F - 1n);
      expect(await state()).to.deep.equal([false, false, A + F - 1n, 1n]);
      await w.usdc.mint(proxy, 1n);
      await close(w, "adminForceUnwedge", 1n);
      expect(await state()).to.deep.equal([true, true, A + F, 0n]);
      expect(await money(w, w.shop)).to.deep.equal({ locked: A + F, free: usd(60) - F });
    });
  });

  // ─── 7 ─────────────────────────────────────────────────────────────────

  describe("7. what the Safe may take", function () {
    story("fees and stray USDC, and not one unit of a shop's money", async (w) => {
      const to = w.treasury.address;
      await w.integrator.setFee(w.shop.address, 333);
      await sellAndWait(w, w.shop, usd("12.345678")); // 3.33% of it is 0.4111110774
      await sell(w, w.other, usd(500));
      await w.usdc.mint(w.integrator.target, usd(3));
      await expect(w.integrator.skimExcess(to))
        .to.emit(w.integrator, "ExcessSkimmed")
        .withArgs(to, usd("3.411111"));
      expect(await w.usdc.balanceOf(to)).to.equal(usd("3.411111"));
      await expect(w.integrator.skimExcess(to, GAS)).to.be.revertedWithCustomError(
        w.integrator,
        "NothingToSkim"
      );
      await w.integrator.connect(w.shop).withdrawUSDC(usd("11.934567"));
      expect(await money(w, w.shop)).to.deep.equal({ locked: 0n, free: 0n });
    });

    story("a shop frozen for 90 days: its money and no more, and later sales arrive", async (w) => {
      await w.integrator.setFee(w.shop.address, 1000);
      const early = await place(w, w.shop, usd(20));
      const late = await place(w, w.shop, usd(40));
      await sellAndWait(w, w.shop, usd(10));
      await sell(w, w.other, usd(500));
      await w.integrator.freezeMerchant(w.shop.address);
      const due = (await now()) + 90n * DAY;
      await w.integrator.setLockPeriod(INR, 30n * DAY);
      await complete(w, early, due - DAY); // an order that was open still arrives
      expect(await money(w, w.shop)).to.deep.equal({ locked: usd(18), free: usd(9) });

      const to = w.treasury.address;
      const take = () => w.integrator.adminEscheat(w.shop.address, to, GAS);
      await nextAt(due - 1n);
      await expect(take()).to.be.revertedWithCustomError(w.integrator, "NotEscheatable");
      await nextAt(due);
      await expect(take())
        .to.emit(w.integrator, "MerchantEscheated")
        .withArgs(w.shop.address, to, usd(27));
      expect(await w.usdc.balanceOf(to)).to.equal(usd(27));
      expect(await buckets(w, w.shop)).to.deep.equal([]);
      await expect(take()).to.be.revertedWithCustomError(w.integrator, "NothingToEscheat");

      const sale = await complete(w, late);
      expect(await buckets(w, w.shop)).to.deep.equal([[usd(36), sale.unlock]]);
      expect(await money(w, w.other)).to.deep.equal({ locked: 0n, free: usd(500) });
      w.surplus = usd(7); // the fees: 10% of 10, 20 and 40
    });
  });

  // ─── 8 ─────────────────────────────────────────────────────────────────

  // The contract has two locks: one for its own functions, one for p2p.me's callbacks. Each
  // is shut while a call is running, and open again as soon as that call is over.
  describe("8. two calls in one transaction", function () {
    const HOLD = 10n * MINUTE; // what a new contract starts with
    const lockedOut = (w: World): string => w.integrator.interface.getError("Reentrancy")!.selector;
    const completed = (tx: Awaited<ReturnType<typeof eventsOf>>) =>
      tx.named("OrderCompleted").map((e: any) => [...e]);

    /** p2p.me does the same with several orders, one after the other, in ONE transaction. */
    async function forAll(w: World, what: string, orders: bigint[]) {
      // This wallet contract obeys its "entry point". Here that is a test wallet.
      const wallet = await ethers.getContractFactory("SimpleAccount");
      const batcher: any = await wallet.connect(w.stranger).deploy(w.stranger.address);
      return batcher.executeBatch(
        orders.map(() => w.diamond.target),
        [],
        orders.map((id) => w.diamond.interface.encodeFunctionData(what, [id])),
        GAS
      );
    }

    story("one after the other: p2p.me completes two sales, and both are credited", async (w) => {
      const a = await place(w, w.shop, usd(5));
      const b = await place(w, w.shop, usd(6));
      const sent = forAll(w, "simulateOrderComplete", [a, b]);
      await expect(sent).to.not.emit(w.diamond, "MockIntegratorCallbackFailed");
      const tx = await eventsOf(w, sent);
      const unlock = unlockOf(tx.at, HOLD);
      expect(completed(tx)).to.deep.equal([
        [a, w.shop.address, usd(5), unlock],
        [b, w.shop.address, usd(6), unlock],
      ]);
      for (const id of [a, b]) expect(await w.integrator.orderCompleted(id)).to.equal(true);
      expect(await buckets(w, w.shop)).to.deep.equal([[usd(11), unlock]]);
      expect(await onProxy(w, w.shop)).to.equal(0n);
    });

    story("one after the other: p2p.me cancels two sales, and both places come back", async (w) => {
      await nextMorning();
      const a = await place(w, w.shop, usd(5));
      const b = await place(w, w.shop, usd(6));
      expect(await soldToday(w)).to.equal(2n);
      const tx = await eventsOf(w, forAll(w, "simulateOrderCancelled", [a, b]));
      expect(tx.named("OrderCancelled").map((e: any) => [...e])).to.deep.equal([
        [a, w.shop.address],
        [b, w.shop.address],
      ]);
      expect(await soldToday(w)).to.equal(0n);
    });

    /** The same world, but its USDC can make a call of our choice in the middle of a transfer. */
    const callbackWorld = () => world("MockCallbackUSDC");

    story(
      "inside a withdrawal: every function that moves money or places an order is locked",
      async (w) => {
        await sellAndWait(w, w.shop, usd(100));
        const payout: bigint = await w.diamond.nextOrderId();
        await w.integrator.connect(w.shop).withdrawFiat(usd(40), 1, PK, "");

        // The second call comes from the token. Here the token is the Safe as well, which holds
        // every job, so nothing but the lock can stand in its way.
        const token = await actAs(w.usdc.target);
        await w.integrator.transferSuperAdmin(token.address);
        await w.integrator.connect(token).acceptSuperAdmin();

        const link = linkIdOf(w.shop.address, 1);
        const client = w.client.target;
        const to = w.treasury.address;
        // Last in each line: what the token is told when no other call is running.
        const functions: [name: string, args: any[], otherwise: string][] = [
          ["withdrawUSDC", [1], "NotRegistered"],
          ["withdrawFiat", [1, 1, PK, ""], "NotRegistered"],
          ["withdrawFiatIn", [1, 1, INR, PK], "NotRegistered"],
          ["deliverFiatPayout", [payout, "enc"], "OnlyMerchant"],
          ["reconcileWithdrawal", [payout], "WithdrawalNotCancellable"],
          ["finalizeWithdrawal", [payout], "WithdrawalNotCancellable"],
          ["adminAbortWithdrawal", [payout], "MerchantNotFrozen"],
          ["adminForceSettle", [payout], "WithdrawalNotCancellable"],
          ["adminForceUnwedge", [payout], "MerchantNotFrozen"],
          ["adminForceAbandonWedge", [payout], "MerchantNotFrozen"],
          ["sweepStrandedBuy", [payout], "UnknownWithdrawal"],
          ["skimExcess", [to], "NothingToSkim"],
          ["adminEscheat", [w.shop.address, to], "NotEscheatable"],
          ["userPlaceOrder", [client, 1, 0, INR, 1, PK], "InvalidQuantity"],
          ["relayerPlaceOrder", [link, client, 1, usd(1), INR, 1, PK], "OnlyTrustedRelayer"],
          ["relayerMarkPaid", [link, payout], "OnlyTrustedRelayer"],
          ["relayerCancelOrder", [link, payout], "OnlyTrustedRelayer"],
          ["linkDispute", [link, payout, 0, true], "NotALinkOrder"],
        ];
        for (const [name, args, otherwise] of functions) {
          const data = w.integrator.interface.encodeFunctionData(name, args);
          await w.usdc.callOnNextTransfer(w.integrator.target, data);
          await expect(w.integrator.connect(w.shop).withdrawUSDC(1, GAS))
            .to.emit(w.integrator, "WithdrawalUSDC")
            .withArgs(w.shop.address, 1);
          // A proxy has a lock with the same error, but a withdrawal in USDC uses no proxy: it
          // goes straight to the shop's wallet. So this is the contract's own answer.
          const heard = [await w.usdc.called(), await w.usdc.succeeded(), await w.usdc.answer()];
          expect(heard, name).to.deep.equal([true, false, lockedOut(w)]);
          await expect(
            w.integrator.connect(token)[name](...args, GAS),
            name
          ).to.be.revertedWithCustomError(w.integrator, otherwise);
        }

        // The withdrawals themselves went through, one unit each.
        const out = BigInt(functions.length);
        expect(await w.usdc.balanceOf(w.shop.address)).to.equal(out);
        expect(await money(w, w.shop)).to.deep.equal({ locked: 0n, free: usd(60) - out });
      },
      callbackWorld
    );

    /**
     * The token will call p2p.me in the middle of a completion callback. Before the callback
     * p2p.me pays the proxy, and in it the proxy pays the contract. So the call has to wait
     * for the second transfer: in the first one the token only gets itself ready.
     */
    async function insideTheCallback(w: World, what: string, id: bigint) {
      const call = w.diamond.interface.encodeFunctionData(what, [id]);
      const getReady = [w.diamond.target, call];
      await w.usdc.callOnNextTransfer(
        w.usdc.target,
        w.usdc.interface.encodeFunctionData("callOnNextTransfer", getReady)
      );
    }

    story(
      "inside a sale's callback, a second sale: refused, and brought in later, once",
      async (w) => {
        const a = await place(w, w.shop, usd(5));
        const b = await place(w, w.shop, usd(6));
        await insideTheCallback(w, "simulateOrderComplete", b);
        const sent = w.diamond.simulateOrderComplete(a, GAS);
        await expect(sent)
          .to.emit(w.diamond, "MockIntegratorCallbackFailed")
          .withArgs(b, w.integrator.target, lockedOut(w));

        // The first sale is credited as always. The money of the second is on the proxy.
        const first = await eventsOf(w, sent);
        const unlock = unlockOf(first.at, HOLD);
        expect(completed(first)).to.deep.equal([[a, w.shop.address, usd(5), unlock]]);
        expect(await buckets(w, w.shop)).to.deep.equal([[usd(5), unlock]]);
        expect(await w.integrator.totalOwed()).to.equal(usd(5));
        expect(await onProxy(w, w.shop)).to.equal(usd(6));

        const sweep = () => w.integrator.connect(w.stranger).sweepStrandedBuy(b, GAS);
        const second = await eventsOf(w, sweep());
        expect(completed(second)).to.deep.equal([
          [b, w.shop.address, usd(6), unlockOf(second.at, HOLD)],
        ]);
        await expect(sweep()).to.be.revertedWithCustomError(w.integrator, "UnknownWithdrawal");
        expect(await money(w, w.shop)).to.deep.equal({ locked: usd(11), free: 0n });
        expect(await onProxy(w, w.shop)).to.equal(0n);
      },
      callbackWorld
    );

    story(
      "inside a sale's callback, a cancel: refused, and it counts when it comes again",
      async (w) => {
        await nextMorning();
        const a = await place(w, w.shop, usd(5));
        const b = await place(w, w.shop, usd(6));
        await insideTheCallback(w, "simulateOrderCancelled", b);
        await expect(w.diamond.simulateOrderComplete(a, GAS))
          .to.emit(w.diamond, "MockIntegratorCallbackFailed")
          .withArgs(b, w.integrator.target, lockedOut(w));
        expect(await soldToday(w)).to.equal(2n);
        await expect(cancelCallback(w, b))
          .to.emit(w.integrator, "OrderCancelled")
          .withArgs(b, w.shop.address);
        expect(await soldToday(w)).to.equal(1n);
        expect(await money(w, w.shop)).to.deep.equal({ locked: usd(5), free: 0n });
      },
      callbackWorld
    );
  });
});
