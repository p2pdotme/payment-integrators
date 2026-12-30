import { expect } from "chai";
import hre, { ethers } from "hardhat";
import {
  SnapshotRestorer,
  loadFixture,
  takeSnapshot,
  time,
} from "@nomicfoundation/hardhat-network-helpers";
import { JOB, actAs, deployTerminal, deployV3, linkIdOf } from "./helpers/merchantTerminal";

/**
 * How much gas the merchant terminal (V4) needs to record a completed sale.
 *
 * Why this has a file of its own: onOrderComplete runs inside p2p.me's own transaction, and
 * that transaction pays for its gas. So the call has to need little gas, however many amounts
 * the shop has on its list.
 *
 *   1. it needs no more than in the previous version (a little more on an empty list),
 *      and "estimate plus 20%" is enough
 *   2. the longest list one hold can make, and two holds of a shop with several currencies
 *   3. if the callback fails after all, anybody can bring the sale in
 *   4. the cancel callback
 *   5. how long the list gets in 40 days, and what a withdrawal leaves of it
 *
 * Why plus 20%: it is a small margin, so this is a strict test.
 */

const SECTOR = ethers.encodeBytes32String("Retail");
const INR = ethers.encodeBytes32String("INR");
const BRL = ethers.encodeBytes32String("BRL");
const PK = "04" + "ab".repeat(64);
const MINUTE = 60n;
const HOUR = 3600n;
const DAY = 86400n;
const usd = (n: number | string) => ethers.parseUnits(n.toString(), 6);
const range = (n: number) => [...Array(n).keys()].map(BigInt);
const commas = (gas: bigint) => gas.toLocaleString("en-US");

/** What each sale brings, unless a test says otherwise. */
const SALE = usd(5);

/** More than any call here needs. With a limit there is no estimate first. */
const PLENTY = { gasLimit: 10_000_000 };

// ─── The limits these tests hold the contract to ─────────────────────────

/**
 * V4 also reads the order's fee and rounds the unlock time. From the second sale on it
 * saves more than that costs, so only on an empty list may it need more: 2,255 gas, and
 * the search below is 250 gas precise.
 */
const EXTRA_ON_EMPTY = 2_600n;

/** The most a sale at the counter may need, as long as the hold stays the same. */
const MOST_COUNTER = 370_000n;

/** The same for the dearest kind of sale: see part 2. */
const MOST_OF_ALL = 390_000n;

/** A sale at the counter in a shop that sells in currencies with two different holds. */
const MOST_TWO_HOLDS = 500_000n;

/** p2p.me gives the cancel callback this much. It may need a fifth of it. */
const CANCEL_CAP = 250_000n;

// ─── The hold, written down a second time ────────────────────────────────

const HOURS_36 = 36n * HOUR;
const DAYS_15 = 15n * DAY;
const stepOf = (hold: bigint) => hold / 64n + 1n;

/** The last second in which money credited at `at` is still locked: on a step, rounded up. */
function unlockOf(at: bigint, hold: bigint): bigint {
  const step = stepOf(hold);
  return ((at + hold + step - 1n) / step) * step;
}

// ─── Finding the smallest gas limit ──────────────────────────────────────

/** The smallest limit that works, at most 250 gas too high. `low` must fail, `high` must work. */
async function smallest(low: bigint, high: bigint, works: (gasLimit: bigint) => Promise<boolean>) {
  expect(await works(low), `${commas(low)} gas is too little`).to.equal(false);
  expect(await works(high), `${commas(high)} gas is enough`).to.equal(true);
  while (high - low > 250n) {
    const middle = (low + high) / 2n;
    if (await works(middle)) high = middle;
    else low = middle;
  }
  return high;
}

/**
 * Running out of gas is an answer here, any other failure is a mistake in the test. If it
 * runs out inside a library, Hardhat only says that there was no reason.
 */
function onlyOutOfGas(error: Error) {
  // The third text is for the same thing: which one Hardhat takes depends on the compiled code.
  const texts = /out of gas|without a reason|reverted and Hardhat couldn't infer the reason\./i;
  if (!texts.test(error.message)) throw error;
}

// ─── Set-up ──────────────────────────────────────────────────────────────

async function world() {
  const [, shop, stranger, relayer, staff] = await ethers.getSigners();
  const usdc: any = await (await ethers.getContractFactory("MockUSDC")).deploy();
  const diamond: any = await (await ethers.getContractFactory("MockDiamond")).deploy(usdc.target);
  // Costs 0.000001 USDC a unit, so the quantity of an order is its amount.
  const client: any = await (await ethers.getContractFactory("TerminalPriceClient")).deploy();
  await usdc.mint(diamond.target, usd(10_000));
  const { integrator: v4, safe } = await deployTerminal(diamond.target, usdc.target);
  const v3 = await deployV3(diamond.target, usdc.target);
  await v4.setTrustedRelayer(relayer.address);
  for (const terminal of [v3, v4]) {
    await diamond.registerIntegrator(terminal.target, await terminal.proxyImpl());
    await terminal.connect(shop).registerMerchant("0x01", "Shop", "INR", SECTOR);
    // The first order makes the shop's proxy. It is cancelled, so nothing is sold yet.
    const id: bigint = await diamond.nextOrderId();
    await terminal.connect(shop).userPlaceOrder(client.target, 1, SALE, INR, 1, PK, PLENTY);
    await diamond.simulateOrderCancelled(id, PLENTY);
  }
  return { usdc, diamond, client, shop, stranger, relayer, staff, safe, v3, v4 };
}

type Bucket = [amount: bigint, unlock: bigint];
const byUnlock = (a: Bucket, b: Bucket) => Number(a[1] - b[1]);
const sum = (list: Bucket[]) => list.reduce((s, [amount]) => s + amount, 0n);

/** One measured sale. `enough`: with the plain estimate plus 20% the shop is credited. */
type Need = { moment: string; entries: number; need: bigint; estimate: bigint; enough: boolean };
const inWords = ({ moment, entries, need, estimate }: Need) =>
  `${moment}, a list of ${entries}: needs ${commas(need)}, estimate ${commas(estimate)}`;

/** The same shop, with nothing sold yet, on one of the two versions and with this hold. */
async function openShop(version: "v3" | "v4", hold: bigint) {
  const w = await loadFixture(world);
  const { diamond, usdc, client, shop, relayer } = w;
  const terminal = w[version];
  await terminal.setLockPeriod(INR, hold);
  const proxy: string = await terminal.proxyAddress(shop.address);

  // A midnight on which a step of this hold begins. Unlock times sit on steps, so from
  // here the same sales make the same list in every run, whatever day it is today.
  const period = DAY * stepOf(hold);
  const midnight = (BigInt(await time.latest()) / period + 1n) * period;

  /** The shop's list, in the order the contract keeps it. */
  const list = async (): Promise<Bucket[]> => {
    const buckets = await terminal.getMerchantBuckets(shop.address);
    return buckets.map((b: any): Bucket => [b.amount, b.unlockTimestamp]);
  };

  /** How long the list is: the second word of the answer, so nothing else is decoded. */
  const entries = async () => {
    const data = terminal.interface.encodeFunctionData("getMerchantBuckets", [shop.address]);
    const answer = await ethers.provider.call({ to: terminal.target, data });
    return Number(ethers.dataSlice(answer, 32, 64));
  };

  /** A sale at the counter is placed, one minute before `second`. */
  const placedBefore = async (second: bigint, amount = SALE, currency = INR) => {
    await time.setNextBlockTimestamp(second - MINUTE);
    const id: bigint = await diamond.nextOrderId();
    await terminal.connect(shop).userPlaceOrder(client.target, 1, amount, currency, 1, PK, PLENTY);
    return id;
  };

  /** A customer pays through a payment link: the Router places the order. */
  const placedByLink = async (link: string) => {
    const id: bigint = await diamond.nextOrderId();
    const order = [link, client.target, 1, SALE, INR, 1, PK] as const;
    await terminal.connect(relayer).relayerPlaceOrder(...order, PLENTY);
    return id;
  };

  /** Earlier sales, completed at these seconds. For the list only p2p.me's call counts. */
  let earlier = 1_000_000n; // order ids that nobody else uses
  const sold = async (seconds: bigint[], afterEach?: (second: bigint) => Promise<void>) => {
    await usdc.mint(proxy, SALE * BigInt(seconds.length));
    for (const second of seconds) {
      const order = [earlier++, shop.address, SALE, proxy] as const;
      await time.setNextBlockTimestamp(second);
      await diamond.adminCallOnOrderComplete(terminal.target, ...order, PLENTY);
      await afterEach?.(second);
    }
  };

  /** The smallest limit with which p2p.me's completion of `id` at `second` credits the shop. */
  const needOf = async (id: bigint, second: bigint) => {
    const here = await takeSnapshot();
    const works = async (gasLimit: bigint): Promise<boolean> => {
      await here.restore();
      await time.setNextBlockTimestamp(second);
      await diamond.simulateOrderComplete(id, { gasLimit }).catch(onlyOutOfGas);
      return terminal.orderCompleted(id);
    };
    await time.setNextBlockTimestamp(second);
    const estimate: bigint = await diamond.simulateOrderComplete.estimateGas(id);
    // Hardhat's estimate can be up to 1,000 gas too high. A limit below that never works.
    const need = await smallest(estimate - 1_000n, (estimate * 3n) / 2n, works);
    const enough = await works((estimate * 12n) / 10n);
    await here.restore();
    return { need, estimate, enough };
  };

  /** Measures a sale at the counter that is completed at `second`, and completes it. */
  const needs: Need[] = [];
  const measure = async (moment: string, second: bigint) => {
    const id = await placedBefore(second);
    needs.push({ moment, entries: await entries(), ...(await needOf(id, second)) });
    await time.setNextBlockTimestamp(second);
    const unlock = version === "v4" ? unlockOf(second, hold) : second + hold;
    await expect(diamond.simulateOrderComplete(id, PLENTY))
      .to.emit(terminal, "OrderCompleted")
      .withArgs(id, shop.address, SALE, unlock);
  };

  const reading = { list, entries, needOf, measure, needs };
  return { ...w, terminal, proxy, midnight, placedBefore, placedByLink, sold, ...reading };
}
type Shop = Awaited<ReturnType<typeof openShop>>;

/** `n` sales under the 36-hour hold, one in each step, `late` seconds into it. */
const inEachStep = (s: Shop, n: number, late: bigint) =>
  range(n).map((k) => s.midnight + k * stepOf(HOURS_36) + late);

// ─── The stories of part 1 ───────────────────────────────────────────────

/** 25 sales, from 10:00 to 20:00. */
const busyDay = (midnight: bigint) =>
  range(25).map((n) => midnight + 10n * HOUR + n * 25n * MINUTE);

type Story = { title: string; hold: bigint; play: (s: Shop) => Promise<void> };
const STORIES: Story[] = [
  ...[0, 5, 10, 20, 37, 65].map((n) => ({
    title: `${n} amounts that became free at once`,
    hold: HOURS_36,
    play: async (s: Shop) => {
      await s.sold(inEachStep(s, n, MINUTE));
      await s.measure("days later", s.midnight + 4n * DAY);
    },
  })),
  {
    title: "the first sale of the morning, two days after a busy day",
    hold: HOURS_36,
    play: async (s) => {
      await s.sold(busyDay(s.midnight));
      await s.measure("10:00", s.midnight + 2n * DAY + 10n * HOUR);
    },
  },
  ...[false, true].map((withdraws) => ({
    title: `five busy days in a row, ${withdraws ? "free money withdrawn every morning" : "nothing withdrawn"}`,
    hold: HOURS_36,
    play: async (s: Shop) => {
      for (const day of range(5)) {
        const [first, ...rest] = busyDay(s.midnight + day * DAY);
        if (withdraws && day >= 2n) {
          await time.increaseTo(first - HOUR);
          const [, free] = await s.terminal.getMerchantBalance(s.shop.address);
          await s.terminal.connect(s.shop).withdrawUSDC(free, PLENTY);
        }
        await s.measure(`first sale of day ${day + 1n}`, first);
        await s.sold(rest);
      }
    },
  })),
  {
    title: "a 15-day hold",
    hold: DAYS_15,
    play: async (s) => {
      for (const day of range(16)) {
        await s.sold(busyDay(s.midnight + day * DAY));
        if ([3n, 11n, 15n].includes(day)) {
          await s.measure(`evening of day ${day}`, s.midnight + day * DAY + 21n * HOUR);
        }
      }
      await s.measure("back after 40 days", s.midnight + 55n * DAY);
    },
  },
];

// ─────────────────────────────────────────────────────────────────────────

describe("Merchant terminal: the gas of a completed sale", function () {
  this.timeout(300_000);

  // The stories run through years. Put the clock back for the test files after this one.
  let untouched: SnapshotRestorer;
  before(async () => (untouched = await takeSnapshot()));
  after(async () => untouched.restore());

  // solidity-coverage puts its own instructions into every line, so under it every number
  // in this file would be about other code.
  before(function () {
    if ((hre as any).__SOLIDITY_COVERAGE_RUNNING) this.skip();
  });

  // ─── 1 ─────────────────────────────────────────────────────────────────

  // Every story runs twice, to the same seconds: with the code of the previous version as
  // it is live, and on V4.
  describe("1. what a completed sale needs", function () {
    for (const { title, hold, play } of STORIES) {
      describe(title, function () {
        const run = async (version: "v3" | "v4") => {
          const s = await openShop(version, hold);
          await play(s);
          return s.needs;
        };
        let previous: Need[];
        let needs: Need[];
        before(async () => {
          previous = await run("v3");
          needs = await run("v4");
        });

        it(`not more gas than in the previous version (${commas(EXTRA_ON_EMPTY)} more on an empty list)`, function () {
          expect(needs.length).to.equal(previous.length);
          for (const [i, n] of needs.entries()) {
            const most = previous[i].need + (n.entries === 0 ? EXTRA_ON_EMPTY : 0n);
            expect(n.need <= most, `${inWords(n)}, may need ${commas(most)}`).to.equal(true);
          }
        });

        it("the plain estimate plus 20% is enough", function () {
          for (const n of needs) expect(n.enough, inWords(n)).to.equal(true);
        });
      });
    }
  });

  // ─── 2 ─────────────────────────────────────────────────────────────────

  describe("2. the longest list one hold can make: 66 amounts", function () {
    // Half a step late, a sale is free only at the 65th step after it: 65 locked ones, and
    // one that is free.
    const HALF = stepOf(HOURS_36) / 2n;

    it(`a sale at the counter needs at most ${commas(MOST_COUNTER)} gas`, async function () {
      const s = await openShop("v4", HOURS_36);
      const seconds = inEachStep(s, 67, HALF);
      await s.sold(seconds.slice(0, 65));
      await s.measure("the sale that makes it 66", seconds[65]);
      await s.measure("the next one", seconds[66]);
      await s.measure("one more in the same step", seconds[66] + 2n * MINUTE);
      await s.measure("when all of it is free", s.midnight + 10n * DAY);

      for (const n of s.needs) {
        expect(n.need <= MOST_COUNTER, inWords(n)).to.equal(true);
        expect(n.enough, inWords(n)).to.equal(true);
      }
      expect(s.needs.map((n) => n.entries)).to.deep.equal([65, 66, 66, 66]);
      expect(await s.entries()).to.equal(66);
    });

    it(`the dearest kind of sale needs at most ${commas(MOST_OF_ALL)} gas`, async function () {
      const s = await openShop("v4", HOURS_36);
      const { terminal: v4, diamond, shop, relayer } = s;
      // The hold is set for everyone, not for the currency: the contract looks up both.
      await v4.setSettlementPeriod(HOURS_36);
      await v4.setLockPeriod(INR, 0);
      // The shop pays a fee, and its link has a strike: one customer says "I have paid".
      await v4.setFee(shop.address, 250);
      await v4.connect(shop).createLink(1, 0, INR, 0, 0, "0x");
      const link = linkIdOf(shop.address, 1);
      const waiting = await s.placedByLink(link);
      await diamond.simulateOrderAccepted(waiting);
      await v4.connect(relayer).relayerMarkPaid(link, waiting);
      expect((await v4.getLink(link)).strikes).to.equal(1n);

      // Another payment on the link completes without that, and makes the list 66.
      const seconds = inEachStep(s, 66, HALF);
      await s.sold(seconds.slice(0, 65));
      await time.setNextBlockTimestamp(seconds[65] - MINUTE);
      const id = await s.placedByLink(link);
      const n = {
        moment: "the payment",
        entries: await s.entries(),
        ...(await s.needOf(id, seconds[65])),
      };
      expect(n.entries).to.equal(65);
      expect(n.need <= MOST_OF_ALL, inWords(n)).to.equal(true);
      expect(n.enough, inWords(n)).to.equal(true);

      // It was that sale: with a fee, and a new amount on the list, under the hold for everyone.
      await time.setNextBlockTimestamp(seconds[65]);
      const tx = await diamond.simulateOrderComplete(id, PLENTY);
      await expect(tx).to.emit(v4, "FeeTaken").withArgs(id, shop.address, usd("0.125"));
      await expect(tx)
        .to.emit(v4, "OrderCompleted")
        .withArgs(id, shop.address, usd("4.875"), unlockOf(seconds[65], HOURS_36));
      expect(await s.entries()).to.equal(66);
    });
  });

  // A shop that takes INR (15 days) and BRL (36 hours) has a set of amounts for each.
  describe("2b. a full list for each of two holds: 130 amounts", function () {
    const long = stepOf(DAYS_15);
    const short = stepOf(HOURS_36);

    /** INR in each step of 15 days and BRL in each step of the last 36 hours, then one more BRL. */
    async function fullOfBoth(version: "v3" | "v4") {
      const s = await openShop(version, DAYS_15);
      const { terminal, diamond } = s;
      const start = s.midnight + long / 2n;
      const end = start + 65n * long;
      const sales = [
        ...range(65).map((k) => ({ at: start + k * long, hold: DAYS_15 })),
        ...range(65).map((k) => ({ at: end - (65n - k) * short + 5n * MINUTE, hold: HOURS_36 })),
      ].sort((a, b) => Number(a.at - b.at));
      // These sales go straight to the callback, without an order that knows its currency,
      // so they take the shop's own one. Its hold is switched for them instead.
      let set = DAYS_15;
      for (const { at, hold } of sales) {
        if (hold !== set) await terminal.setLockPeriod(INR, (set = hold));
        await s.sold([at]);
      }
      await terminal.setLockPeriod(INR, DAYS_15);
      await terminal.setLockPeriod(BRL, HOURS_36);

      const second = end + 5n * MINUTE;
      const id = await s.placedBefore(second, SALE, BRL);
      const n: Need = {
        moment: `BRL on ${version}`,
        entries: await s.entries(),
        ...(await s.needOf(id, second)),
      };
      await time.setNextBlockTimestamp(second);
      await diamond.simulateOrderComplete(id, PLENTY);
      return { n, second, list: await s.list() };
    }

    it(`a sale at the counter needs at most ${commas(MOST_TWO_HOLDS)} gas, and less than on V3`, async function () {
      const v3 = await fullOfBoth("v3");
      const { n, second, list } = await fullOfBoth("v4");
      expect(n.need <= MOST_TWO_HOLDS, inWords(n)).to.equal(true);
      expect(n.need < v3.n.need, `${inWords(n)}; ${inWords(v3.n)}`).to.equal(true);
      expect(n.enough, inWords(n)).to.equal(true);
      // It was the BRL hold, and both sets are full.
      expect(list.map(([, unlock]) => unlock)).to.include(unlockOf(second, HOURS_36));
      expect(list.length).to.equal(130);
    });
  });

  // ─── 3 ─────────────────────────────────────────────────────────────────

  describe("3. if the callback fails after all", function () {
    /** A shop with a long list and a fee of 2.5%, and a sale of 20 USDC that was not credited. */
    async function notCredited() {
      const s = await openShop("v4", HOURS_36);
      const { terminal: v4, diamond, usdc, shop, proxy } = s;
      await s.sold(inEachStep(s, 65, MINUTE));
      await v4.setFee(shop.address, 250);
      const second = s.midnight + 4n * DAY;
      const id = await s.placedBefore(second, usd(20));

      const books = async () => {
        const [locked, free, total] = (await v4.getMerchantBalance(shop.address)) as bigint[];
        const owed: bigint = await v4.totalOwed();
        const held: bigint = await usdc.balanceOf(v4.target);
        return { locked, free, total, owed, held };
      };
      const all = 65n * SALE;
      const start = { locked: 0n, free: all, total: all, owed: all, held: all };
      expect(await books()).to.deep.equal(start);

      // The callback fails here, and the order is completed all the same.
      const { need } = await s.needOf(id, second);
      await time.setNextBlockTimestamp(second);
      const tx = await diamond.simulateOrderComplete(id, { gasLimit: need - 1_000n });
      await expect(tx)
        .to.emit(diamond, "MockIntegratorCallbackFailed")
        .withArgs(id, v4.target, "0x");
      expect((await diamond.getOrdersById(id)).status, "COMPLETED on the Diamond").to.equal(3n);
      expect(await v4.orderCompleted(id)).to.equal(false);
      expect(await books(), "the shop has nothing for it").to.deep.equal(start);
      expect(await usdc.balanceOf(proxy), "the money waits on the shop's proxy").to.equal(usd(20));
      return { ...s, v4, id, second, books, start };
    }

    it("the order is completed without a credit, and anybody can bring it in, once", async function () {
      const { v4, usdc, shop, stranger, proxy, id, second, books, start } = await notCredited();

      // Somebody who is not the shop and has no job.
      expect(await v4.rolesOf(stranger.address)).to.equal(0n);
      await time.setNextBlockTimestamp(second + HOUR);
      const rescue = await (await v4.connect(stranger).sweepStrandedBuy(id, PLENTY)).wait();
      const events = rescue.logs
        .filter((l: any) => l.address === v4.target)
        .map((l: any) => v4.interface.parseLog(l))
        .map((e: any) => [e.name, ...e.args]);
      expect(events).to.have.deep.members([
        ["FeeTaken", id, shop.address, usd("0.5")],
        ["OrderCompleted", id, shop.address, usd("19.5"), unlockOf(second + HOUR, HOURS_36)],
        ["StrandedBuyRecovered", id, shop.address, usd("19.5")],
      ]);
      const end = {
        locked: usd("19.5"),
        free: start.free,
        total: start.total + usd("19.5"),
        owed: start.owed + usd("19.5"),
        held: start.held + usd(20), // the fee stays here for the Safe
      };
      expect(await v4.orderCompleted(id)).to.equal(true);
      expect(await books(), "the sale minus its fee").to.deep.equal(end);
      expect(await usdc.balanceOf(proxy)).to.equal(0n);
      expect(await usdc.balanceOf(stranger.address)).to.equal(0n);

      // Once: neither the same person nor the shop gets it a second time.
      for (const who of [stranger, shop]) {
        const again = v4.connect(who).sweepStrandedBuy(id, PLENTY);
        await expect(again).to.be.revertedWithCustomError(v4, "UnknownWithdrawal");
      }
      expect(await books()).to.deep.equal(end);
    });

    it("while a part of the sale is missing on the proxy, only the shop or the Safe can bring it in", async function () {
      const w = await notCredited();
      const { v4, usdc, shop, safe, stranger, staff, relayer, proxy, id, books, start } = w;
      await v4.setRoles(staff.address, JOB.ALL);

      // The smallest part there is: 0.000001 USDC.
      await usdc.connect(await actAs(proxy)).transfer(relayer.address, 1);
      for (const who of [stranger, staff]) {
        const early = v4.connect(who).sweepStrandedBuy(id, PLENTY);
        await expect(early).to.be.revertedWithCustomError(v4, "OnlySuperAdmin");
      }
      expect(await v4.orderCompleted(id)).to.equal(false);
      expect(await books()).to.deep.equal(start);

      // The shop, or the Safe, closes the order with what is there. The fee is rounded down.
      const missing = await takeSnapshot();
      for (const who of [shop, safe]) {
        const tx = await v4.connect(who).sweepStrandedBuy(id, PLENTY);
        await expect(tx).to.emit(v4, "FeeTaken").withArgs(id, shop.address, usd("0.499999"));
        await expect(tx)
          .to.emit(v4, "StrandedBuyRecovered")
          .withArgs(id, shop.address, usd("19.5"));
        expect((await books()).held - start.held).to.equal(usd("19.999999"));
        await missing.restore();
      }

      // It is back, and now anybody can.
      await usdc.connect(relayer).transfer(proxy, 1);
      const tx = await v4.connect(stranger).sweepStrandedBuy(id, PLENTY);
      await expect(tx).to.emit(v4, "FeeTaken").withArgs(id, shop.address, usd("0.5"));
      expect((await books()).held - start.held).to.equal(usd(20));
    });
  });

  // ─── 4 ─────────────────────────────────────────────────────────────────

  describe("4. the cancel callback", function () {
    it(`needs at most a fifth of the ${commas(CANCEL_CAP)} gas p2p.me gives it, whatever is cancelled`, async function () {
      const s = await openShop("v4", HOURS_36);
      const { terminal: v4, diamond, shop, relayer } = s;
      await v4.connect(shop).createLink(1, 0, INR, 0, 3, "0x");
      const link = linkIdOf(shop.address, 1);
      const counter = await s.placedBefore(s.midnight + DAY);
      const unpaid = await s.placedByLink(link); // the dearest: it gives back a use and a place
      const paid = await s.placedByLink(link);
      await diamond.simulateOrderAccepted(paid);
      await v4.connect(relayer).relayerMarkPaid(link, paid);

      const orders = Object.entries({ counter, unpaid, paid });
      const callback = v4.connect(await actAs(diamond.target)).onOrderCancel;
      for (const [what, id] of orders) {
        // What every transaction pays before the called function starts.
        const data = ethers.getBytes(v4.interface.encodeFunctionData("onOrderCancel", [id]));
        const entry = data.reduce((gas, byte) => gas + (byte ? 16n : 4n), 21_000n);
        const works = async (gasLimit: bigint) => {
          try {
            await callback.staticCall(id, { gasLimit });
            return true;
          } catch (error) {
            onlyOutOfGas(error as Error);
            return false;
          }
        };
        const need = (await smallest(entry, entry + CANCEL_CAP, works)) - entry;
        expect(need <= CANCEL_CAP / 5n, `${what}: needs ${commas(need)}`).to.equal(true);
      }

      // And it does its work when the Diamond calls it.
      expect((await v4.getLink(link)).uses).to.equal(2n);
      for (const [, id] of orders) {
        await expect(diamond.simulateOrderCancelled(id, PLENTY))
          .to.emit(v4, "OrderCancelled")
          .withArgs(id, shop.address);
      }
      expect((await v4.getLink(link)).uses, "marked paid keeps its use").to.equal(1n);
    });
  });

  // ─── 5 ─────────────────────────────────────────────────────────────────

  describe("5. how long the list gets", function () {
    /** Numbers that look random and are the same in every run. */
    const dice = (seed: number) => (sides: number) => (seed = (seed * 48271) % 2147483647) % sides;

    it("40 days without a withdrawal: at most 66 amounts; then the locked ones and one more", async function () {
      const s = await openShop("v4", HOURS_36);
      const roll = dice(7);

      /** Closed, quiet, normal or busy; and for two days open day and night. */
      const salesOf = (day: bigint): bigint[] => {
        const nonstop = day === 12n || day === 13n;
        const seconds = nonstop
          ? range(57).map((n) => n * 25n * MINUTE + BigInt(roll(600)))
          : range([0, 3, 12, 25][roll(4)]).map(() => 8n * HOUR + BigInt(roll(14 * 3600)));
        if (day === 39n) seconds.push(23n * HOUR); // so that something is locked at the end
        const midnight = s.midnight + day * DAY;
        return [...new Set(seconds)].sort((a, b) => Number(a - b)).map((t) => midnight + t);
      };

      const sales = new Map<bigint, bigint>(); // the last second it is locked -> amount
      let longest = 0;
      for (const day of range(40)) {
        await s.sold(salesOf(day), async (second) => {
          const unlock = unlockOf(second, HOURS_36);
          sales.set(unlock, (sales.get(unlock) ?? 0n) + SALE);
          const length = await s.entries();
          expect(length, `day ${day}`).to.be.at.most(66);
          longest = Math.max(longest, length);
        });
      }
      expect(longest, "it did get as long as it can").to.equal(66);

      // The morning after: what is free by now, and what is not.
      const morning = s.midnight + 40n * DAY + 9n * HOUR;
      const all = [...sales].map(([unlock, amount]): Bucket => [amount, unlock]);
      const locked = all.filter(([, unlock]) => unlock >= morning).sort(byUnlock);
      const free = sum(all) - sum(locked);
      const before = await s.list();
      expect(sum(before), "nothing was lost on the way").to.equal(sum(all));
      expect(locked.length).to.be.above(0);
      expect(before.length).to.be.above(locked.length + 1);

      /** Withdraws, and returns the free amounts that are left on the list. */
      const withdraw = async (amount: bigint, second: bigint) => {
        await time.setNextBlockTimestamp(second);
        await s.terminal.connect(s.shop).withdrawUSDC(amount, PLENTY);
        const list = await s.list();
        const stillLocked = list.filter(([, unlock]) => unlock >= second).sort(byUnlock);
        expect(stillLocked, "every locked amount, under its own second").to.deep.equal(locked);
        return list.filter(([, unlock]) => unlock < second).map(([amount]) => amount);
      };
      expect(await withdraw(usd(7), morning), "one with the rest").to.deep.equal([free - usd(7)]);
      expect(await withdraw(free - usd(7), morning + 1n), "it stays, at 0").to.deep.equal([0n]);
      expect(await s.usdc.balanceOf(s.shop.address)).to.equal(free);
    });
  });
});
