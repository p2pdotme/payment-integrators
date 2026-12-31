import { expect } from "chai";
import hre, { ethers } from "hardhat";
import {
  loadFixture,
  takeSnapshot,
  time,
  type SnapshotRestorer,
} from "@nomicfoundation/hardhat-toolbox/network-helpers";
import {
  ARS,
  CANCELLED,
  DAY,
  DEFAULT_LIMITS,
  HOUR,
  ROLE_BOT,
  Reason,
  SELL,
  buildRates,
  deployCashbackFixture,
  makeOrder,
  type CashbackFixture,
  type OrderOpts,
} from "./_cashback-vault-shared";

const ZERO = ethers.ZeroAddress;
const BRL = ethers.encodeBytes32String("BRL");
const HOLD = 14 * DAY;
const FEE = 10_000n; // the default claim fee: 1 cent

// ─── UTC calendar, written independently of the contract's DateMath ──────

const dayIndex = (ts: number) => Math.floor(ts / DAY);
const monthIndex = (ts: number) => {
  const d = new Date(ts * 1000);
  return d.getUTCFullYear() * 12 + d.getUTCMonth();
};
/** 00:00 UTC on the 1st of the month `add` months after the one holding `ts`. */
const monthStart = (ts: number, add = 0) => {
  const d = new Date(ts * 1000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + add, 1) / 1000;
};

// ─── Fixtures and helpers ────────────────────────────────────────────────

/**
 * The base fixture, and both merchants join on the 10th (00:00 UTC) of
 * next month, so the calendar is the same whatever day the tests run on:
 * M0 = the join month, M1 = the month after (both under the new-account
 * month cap), M2 = the one after that (the full cap). Each is the timestamp
 * of that month's first second.
 */
async function calendarFixture() {
  const f = await deployCashbackFixture();
  await time.increaseTo(monthStart(await time.latest(), 1) + 9 * DAY);
  await f.vault.connect(f.merchant).join();
  await f.vault.connect(f.merchant2).join();
  const joined = Number(await f.vault.joinedAt(f.merchant.address));
  return {
    ...f,
    joined,
    M0: monthStart(joined),
    M1: monthStart(joined, 1),
    M2: monthStart(joined, 2),
  };
}
/** UTC unix seconds of a calendar date and time (months 1-12). */
const utc = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0) =>
  Date.UTC(y, mo - 1, d, h, mi, s) / 1000;

/**
 * The base fixture on a fixed calendar, whatever day the tests run on:
 * `merchant` joins at 2035-10-10 00:00:00 UTC, so October and November 2035
 * are its new-account months and December 2035 is its first full one.
 * (Hardhat's clock starts at the wall clock, so the date is set, not assumed.)
 */
async function fixed2035Fixture() {
  const f = await deployCashbackFixture();
  const joined = utc(2035, 10, 10);
  await time.setNextBlockTimestamp(joined);
  await f.vault.connect(f.merchant).join();
  return { ...f, joined };
}

/**
 * A second vault on the base fixture's contracts, whose program starts at
 * 00:00 UTC on the 1st of the month three months after deploy: so the month
 * an account joins in now, and the next, are both over before the program's
 * first month. `merchant` (not on the launch list) and `merchant2` (on it)
 * join it at once, long before the start. It replaces `vault`.
 */
async function earlyJoinFixture() {
  const f = await deployCashbackFixture();
  const start = monthStart(await time.latest(), 3);
  const vault = await ethers.deployContract("CashbackVault", [
    await f.diamond.getAddress(),
    await f.usdc.getAddress(),
    await f.payqr.getAddress(),
    f.safe.address,
    f.gas.address,
    start,
  ]);
  await vault.connect(f.safe).setRoles(f.bot.address, ROLE_BOT);
  await vault.connect(f.safe).setCountry(ARS, true);
  await vault.connect(f.safe).setLaunchList([f.merchant2.address], true);
  await f.usdc.mint(await vault.getAddress(), 10_000_000_000n);
  await vault.connect(f.merchant).join();
  await vault.connect(f.merchant2).join();
  const joined = Number(await vault.joinedAt(f.merchant.address));
  return { ...f, vault, start, joined };
}

/**
 * The base fixture with `merchant` on the launch list and joined before the
 * program starts. On the list it has no 7-day wait, so any order completed
 * after it joined is past the NotJoined check, even one from before the
 * program's start. `completed` is one day into the program.
 */
async function launchListFixture() {
  const f = await deployCashbackFixture();
  await f.vault.connect(f.safe).setLaunchList([f.merchant.address], true);
  await f.vault.connect(f.merchant).join();
  const joined = Number(await f.vault.joinedAt(f.merchant.address));
  return { ...f, joined, completed: f.start + DAY };
}

/** What the helpers need: the base fixture, which the fixtures above extend. */
type F = CashbackFixture;

type Item = { orderId: number | bigint; rateBps: number; proof: string[] };
const item = (orderId: number, rateBps = 10, proof: string[] = []): Item => ({
  orderId,
  rateBps,
  proof,
});

/**
 * Posts one tree of rates for every day in `rows` (`[merchant, day, rate]`),
 * each just before its day starts. Moves the chain forward, so call it in
 * date order.
 */
async function postRates(f: F, rows: [string, number, number][]) {
  const rates = buildRates(rows);
  const days = [...new Set(rows.map((r) => r[1]))].sort((a, b) => a - b);
  for (const day of days) {
    await time.increaseTo(day * DAY - HOUR);
    await f.vault.connect(f.bot).postDay(day, rates.root);
  }
  return rates;
}

/** A COMPLETED 300 USDC BUY (earns 3 USDC at 100 bps) unless told otherwise. */
async function put(
  f: F,
  id: number,
  completedAt: number,
  o: { amount?: number; user?: string } = {}
) {
  await makeOrder(f, id, {
    amount: o.amount ?? 300e6,
    completedAt,
    user: o.user ?? f.merchant.address,
  });
}

/** `n` orders, ids `from`..`from+n-1`, all completed at noon on `day`. */
async function putMany(f: F, from: number, n: number, day: number, user = f.merchant.address) {
  for (let i = 0; i < n; i++) {
    await put(f, from + i, day * DAY + 12 * HOUR, { user });
  }
}

/** Items at 100 bps for ids `from`..`from+n-1`, all on `day`. */
function items100(
  f: F,
  rates: ReturnType<typeof buildRates>,
  from: number,
  n: number,
  day: number,
  who = f.merchant.address
) {
  const proof = rates.proof(who, day, 100);
  return Array.from({ length: n }, (_, i) => item(from + i, 100, proof));
}

/** The first second at which every order completed on `day` can be claimed. */
const unlockedAfter = (day: number) => day * DAY + 12 * HOUR + HOLD + HOUR;

const claimFrom = (f: F, who: F["merchant"], items: Item[], to?: string) =>
  f.vault.connect(who).claim(items, to ?? who.address);

describe("CashbackVault: claim", () => {
  describe("payout", () => {
    it("pays earned minus fee to chosen address; fee to gas account", async () => {
      const f = await loadFixture(calendarFixture);
      const d = dayIndex(f.M2) + 5;
      const rates = await postRates(f, [[f.merchant.address, d, 80]]);
      const proof = rates.proof(f.merchant.address, d, 80);
      await put(f, 1, d * DAY + 12 * HOUR, { amount: 50e6 });
      await put(f, 2, d * DAY + 12 * HOUR, { amount: 50e6 });
      await time.increaseTo(unlockedAfter(d));
      const items = [item(1, 80, proof), item(2, 80, proof)];

      // 50 USDC * 80 bps = 0.40 USDC each.
      expect(await f.vault.connect(f.merchant).claim.staticCall(items, f.other.address)).to.equal(
        800_000n
      );

      const tx = f.vault.connect(f.merchant).claim(items, f.other.address);
      await expect(tx).to.changeTokenBalances(
        f.usdc,
        [f.vault, f.other, f.gas, f.merchant],
        [-800_000n, 790_000n, 10_000n, 0n]
      );
      await expect(tx)
        .to.emit(f.vault, "CashbackPaid")
        .withArgs(1, f.merchant.address, 80, 400_000n, 400_000n);
      await expect(tx)
        .to.emit(f.vault, "CashbackPaid")
        .withArgs(2, f.merchant.address, 80, 400_000n, 400_000n);
      await expect(tx)
        .to.emit(f.vault, "Claimed")
        .withArgs(f.merchant.address, f.other.address, 800_000n, FEE);

      expect(await f.vault.paid(1)).to.equal(true);
      expect(await f.vault.paid(2)).to.equal(true);
    });

    it("the fee follows claimFee at claim time: 0 skips the transfer, 5 cents on a minimum claim leaves 5 cents", async () => {
      const f = await loadFixture(calendarFixture);
      const d = dayIndex(f.M2) + 5;
      await put(f, 1, d * DAY + 12 * HOUR, { amount: 100e6 }); // 0.10 USDC at 10 bps
      await put(f, 2, d * DAY + 12 * HOUR, { amount: 100e6 });
      await time.increaseTo(unlockedAfter(d));
      const usdcAddr = await f.usdc.getAddress();
      /** How many USDC logs (one Transfer each) a mined claim emitted. */
      const transfers = async (hash: string) => {
        const receipt = await ethers.provider.getTransactionReceipt(hash);
        return (receipt?.logs ?? []).filter((l) => l.address === usdcAddr).length;
      };

      await f.vault.connect(f.safe).setClaimFee(0);
      const tx0 = f.vault.connect(f.merchant).claim([item(1)], f.other.address);
      await expect(tx0).to.changeTokenBalances(f.usdc, [f.other, f.gas], [100_000n, 0n]);
      await expect(tx0)
        .to.emit(f.vault, "Claimed")
        .withArgs(f.merchant.address, f.other.address, 100_000n, 0n);
      expect(await transfers((await tx0).hash)).to.equal(1); // no fee transfer

      await f.vault.connect(f.safe).setClaimFee(50_000);
      const tx1 = f.vault.connect(f.merchant).claim([item(2)], f.other.address);
      await expect(tx1).to.changeTokenBalances(f.usdc, [f.other, f.gas], [50_000n, 50_000n]);
      expect(await transfers((await tx1).hash)).to.equal(2);
    });

    it("total below 0.10 reverts ClaimTooSmall and marks nothing paid", async () => {
      const f = await loadFixture(calendarFixture);
      const d = dayIndex(f.M2) + 5;
      await put(f, 1, d * DAY + 12 * HOUR, { amount: 10e6 }); // 10 USDC * 10 bps = 10_000
      await put(f, 2, d * DAY + 12 * HOUR, { amount: 100e6 }); // exactly 100_000
      await time.increaseTo(unlockedAfter(d));

      await expect(claimFrom(f, f.merchant, [item(1)]))
        .to.be.revertedWithCustomError(f.vault, "ClaimTooSmall")
        .withArgs(10_000n);
      expect(await f.vault.paid(1)).to.equal(false);
      expect(await f.vault.spentDay(f.merchant.address, d)).to.equal(0n);

      // An empty claim is too small as well.
      await expect(claimFrom(f, f.merchant, []))
        .to.be.revertedWithCustomError(f.vault, "ClaimTooSmall")
        .withArgs(0n);

      // The minimum itself is enough (0.10 USDC, less the 1 cent fee).
      await expect(claimFrom(f, f.merchant, [item(2)])).to.changeTokenBalance(
        f.usdc,
        f.merchant,
        90_000n
      );
      // Order 1 is still unpaid after all those reverts; next to the already
      // paid order 2 the claim fails as a whole and order 1 stays unpaid.
      await expect(claimFrom(f, f.merchant, [item(1), item(2)]))
        .to.be.revertedWithCustomError(f.vault, "NotClaimable")
        .withArgs(2, Reason.AlreadyPaid);
      expect(await f.vault.paid(1)).to.equal(false);
    });

    it("an order that is not payable reverts NotClaimable(reason) and the whole claim pays nothing", async () => {
      const f = await loadFixture(calendarFixture);
      const d = dayIndex(f.M2) + 5;
      await put(f, 1, d * DAY + 12 * HOUR, { amount: 100e6 });
      await time.increaseTo(unlockedAfter(d));
      // Order 2 completed a day ago: 13 days of its hold are left.
      await put(f, 2, (await time.latest()) - DAY, { amount: 100e6 });

      // An id the Diamond does not know never pays.
      for (const id of [0, 12345]) {
        await expect(claimFrom(f, f.merchant, [item(1), item(id)]))
          .to.be.revertedWithCustomError(f.vault, "NotClaimable")
          .withArgs(id, Reason.NotPayQROrder);
      }
      await expect(claimFrom(f, f.merchant, [item(1), item(2)]))
        .to.be.revertedWithCustomError(f.vault, "NotClaimable")
        .withArgs(2, Reason.OnHold);
      // The good order in front of the bad one was rolled back with it.
      expect(await f.vault.paid(1)).to.equal(false);
      await expect(claimFrom(f, f.merchant, [item(1)])).to.changeTokenBalance(
        f.usdc,
        f.merchant,
        90_000n
      );
    });

    it("same orderId twice in one claim reverts NotClaimable(AlreadyPaid)", async () => {
      const f = await loadFixture(calendarFixture);
      const d = dayIndex(f.M2) + 5;
      const rates = await postRates(f, [[f.merchant.address, d, 100]]);
      await put(f, 1, d * DAY + 12 * HOUR);
      await time.increaseTo(unlockedAfter(d));
      const one = items100(f, rates, 1, 1, d);

      await expect(claimFrom(f, f.merchant, [...one, ...one]))
        .to.be.revertedWithCustomError(f.vault, "NotClaimable")
        .withArgs(1, Reason.AlreadyPaid);
      expect(await f.vault.paid(1)).to.equal(false);
      expect(await f.usdc.balanceOf(f.merchant.address)).to.equal(0n);

      // Once is fine; claiming it again later is refused for the same reason.
      await expect(claimFrom(f, f.merchant, one)).to.changeTokenBalance(
        f.usdc,
        f.merchant,
        3_000_000n - FEE
      );
      await expect(claimFrom(f, f.merchant, one))
        .to.be.revertedWithCustomError(f.vault, "NotClaimable")
        .withArgs(1, Reason.AlreadyPaid);
    });

    it("someone else's order reverts NotYourOrder", async () => {
      const f = await loadFixture(calendarFixture);
      const d = dayIndex(f.M2) + 5;
      await put(f, 1, d * DAY + 12 * HOUR, { amount: 100e6 });
      await put(f, 2, d * DAY + 12 * HOUR, {
        amount: 100e6,
        user: f.merchant2.address,
      });
      await time.increaseTo(unlockedAfter(d));

      // merchant claims merchant2's order, and a stranger claims merchant's.
      await expect(claimFrom(f, f.merchant, [item(2)]))
        .to.be.revertedWithCustomError(f.vault, "NotYourOrder")
        .withArgs(2);
      await expect(claimFrom(f, f.merchant, [item(1), item(2)]))
        .to.be.revertedWithCustomError(f.vault, "NotYourOrder")
        .withArgs(2);
      await expect(claimFrom(f, f.other, [item(1)]))
        .to.be.revertedWithCustomError(f.vault, "NotYourOrder")
        .withArgs(1);
      expect(await f.vault.paid(1)).to.equal(false);
      expect(await f.vault.paid(2)).to.equal(false);

      // Each is fine for its own merchant.
      await claimFrom(f, f.merchant, [item(1)]);
      await claimFrom(f, f.merchant2, [item(2)]);
    });

    it("a linked member cannot claim a sibling's order, either way", async () => {
      const f = await loadFixture(calendarFixture);
      const [m, m2] = [f.merchant.address, f.merchant2.address];
      const d = dayIndex(f.M2) + 5;
      // One group: one set of limits, but each order still has one owner.
      await f.vault.connect(f.fraud).linkAccounts([m2], m);
      await put(f, 1, d * DAY + 12 * HOUR, { amount: 100e6 });
      await put(f, 2, d * DAY + 12 * HOUR, { amount: 100e6, user: m2 });
      await time.increaseTo(unlockedAfter(d));

      await expect(claimFrom(f, f.merchant, [item(2)]))
        .to.be.revertedWithCustomError(f.vault, "NotYourOrder")
        .withArgs(2);
      await expect(claimFrom(f, f.merchant2, [item(1)]))
        .to.be.revertedWithCustomError(f.vault, "NotYourOrder")
        .withArgs(1);
      // Its own order in front does not help: the whole claim reverts.
      await expect(claimFrom(f, f.merchant2, [item(2), item(1)]))
        .to.be.revertedWithCustomError(f.vault, "NotYourOrder")
        .withArgs(1);
      expect(await f.vault.paid(1)).to.equal(false);
      expect(await f.vault.paid(2)).to.equal(false);
      expect(await f.vault.spentDay(m, d)).to.equal(0n);

      // Each sibling claims its own, and both count under the group's key.
      await expect(claimFrom(f, f.merchant, [item(1)])).to.changeTokenBalance(
        f.usdc,
        f.merchant,
        90_000n
      );
      await expect(claimFrom(f, f.merchant2, [item(2)])).to.changeTokenBalance(
        f.usdc,
        f.merchant2,
        90_000n
      );
      expect(await f.vault.spentDay(m, d)).to.equal(200_000n);
      expect(await f.vault.spentDay(m2, d)).to.equal(0n);
    });

    it("a rate proof is bound to the day the payment completed", async () => {
      const f = await loadFixture(calendarFixture);
      const [m, m2] = [f.merchant.address, f.merchant2.address];
      const D = dayIndex(f.M2) + 5;
      // A different tree, so a different root, on each of two days in a row.
      const ratesD = buildRates([
        [m, D, 80],
        [m2, D, 30],
        [f.other.address, D, 50],
      ]);
      const ratesD1 = buildRates([
        [m, D + 1, 80],
        [m2, D + 1, 60],
      ]);
      expect(ratesD.root).to.not.equal(ratesD1.root);
      await time.increaseTo(D * DAY - HOUR);
      await f.vault.connect(f.bot).postDay(D, ratesD.root);
      await time.increaseTo((D + 1) * DAY - HOUR);
      await f.vault.connect(f.bot).postDay(D + 1, ratesD1.root);
      await put(f, 1, D * DAY + 12 * HOUR, { amount: 50e6 });
      await put(f, 2, (D + 1) * DAY + 12 * HOUR, { amount: 50e6 });
      await time.increaseTo(unlockedAfter(D + 1));
      const proofD = ratesD.proof(m, D, 80);

      // Day D's order with day D's proof pays: 50 USDC at 80 bps.
      await expect(claimFrom(f, f.merchant, [item(1, 80, proofD)]))
        .to.emit(f.vault, "CashbackPaid")
        .withArgs(1, m, 80, 400_000n, 400_000n);
      // Day D+1's order cannot reuse it, at the same rate.
      await expect(claimFrom(f, f.merchant, [item(2, 80, proofD)]))
        .to.be.revertedWithCustomError(f.vault, "NotClaimable")
        .withArgs(2, Reason.BadRate);
      expect(await f.vault.paid(2)).to.equal(false);
      // With its own day's proof it pays.
      await expect(claimFrom(f, f.merchant, [item(2, 80, ratesD1.proof(m, D + 1, 80))]))
        .to.emit(f.vault, "CashbackPaid")
        .withArgs(2, m, 80, 400_000n, 400_000n);
    });

    it("a token that calls back into claim cannot re-enter: the claim reverts and nothing is paid", async () => {
      const f = await loadFixture(calendarFixture);
      const m = f.merchant.address;
      const token = await ethers.deployContract("MockCallbackUSDC");
      const start = (await time.latest()) + HOUR;
      const vault = await ethers.deployContract("CashbackVault", [
        await f.diamond.getAddress(),
        await token.getAddress(),
        await f.payqr.getAddress(),
        f.safe.address,
        f.gas.address,
        start,
      ]);
      const vaultAddr = await vault.getAddress();
      await vault.connect(f.safe).setCountry(ARS, true);
      await vault.connect(f.safe).setLaunchList([m], true); // no 7-day wait
      await time.increaseTo(start);
      await vault.connect(f.merchant).join();
      await token.mint(vaultAddr, 10_000_000n);
      // 100 USDC at the base rate: exactly MIN_CLAIM.
      const completed = (await time.latest()) + DAY;
      await put(f, 1, completed, { amount: 100e6 });
      await time.increaseTo(completed + HOLD + HOUR);
      const items = [item(1)];

      // The token's transfer (the fee goes first) calls vault.claim again.
      await token.arm(vaultAddr, vault.interface.encodeFunctionData("claim", [items, m]));
      await expect(vault.connect(f.merchant).claim(items, m)).to.be.revertedWithCustomError(
        vault,
        "ReentrancyGuardReentrantCall"
      );
      expect(await vault.paid(1)).to.equal(false);
      expect(await token.balanceOf(vaultAddr)).to.equal(10_000_000n);

      // Disarmed, the very same claim pays.
      await token.arm(ZERO, "0x");
      await expect(vault.connect(f.merchant).claim(items, m)).to.changeTokenBalances(
        token,
        [f.merchant, f.gas],
        [90_000n, FEE]
      );
      expect(await vault.paid(1)).to.equal(true);
    });

    it("gas per claimed item stays flat: under 250k, and items 14-25 cost what items 2-13 do", async function () {
      // Coverage counters cost gas of their own, so the ceiling says nothing there.
      if ("__SOLIDITY_COVERAGE_RUNNING" in hre) this.skip();
      const f = await loadFixture(calendarFixture);
      const m = f.merchant.address;
      const d = dayIndex(f.M2) + 5;
      // A tree with other rows, so each proof has a few levels to check.
      const rates = await postRates(f, [
        [m, d, 40],
        [f.merchant2.address, d, 60],
        [f.other.address, d, 70],
        [f.lp.address, d, 20],
        [f.gas.address, d, 90],
      ]);
      const proof = rates.proof(m, d, 40);
      expect(proof.length).to.be.gte(2);
      // 25 orders of 100 USDC: 0.40 USDC each at 40 bps, 10 USDC in all,
      // under every cap, so no item is cut.
      for (let id = 1; id <= 25; id++) {
        await put(f, id, d * DAY + 12 * HOUR, { amount: 100e6 });
      }
      await time.increaseTo(unlockedAfter(d));
      /** Gas of claiming orders 1..n, each time from the very same state. */
      const gasOf = async (n: number) => {
        const snapshot = await takeSnapshot();
        const items = Array.from({ length: n }, (_, i) => item(i + 1, 40, proof));
        const receipt = await (await claimFrom(f, f.merchant, items)).wait();
        if (receipt === null) throw new Error("no receipt");
        expect(await f.vault.spentDay(m, d)).to.equal(BigInt(n) * 400_000n);
        await snapshot.restore();
        return receipt.gasUsed;
      };
      const [one, half, all] = [await gasOf(1), await gasOf(13), await gasOf(25)];
      const early = (half - one) / 12n; // per item, items 2-13
      const late = (all - half) / 12n; // per item, items 14-25
      expect(early).to.be.lt(250_000n);
      expect(late).to.be.lt(250_000n);
      // The two halves differ only by memory expansion (memory is never
      // freed, and its cost grows with the square of its size). Work that
      // grows with the number of earlier items adds 12 times its cost per
      // earlier item: with about 500 of memory growth, 1,000 catches anything
      // above ~40 gas each, less than one warm storage read (100).
      expect(late - early).to.be.lt(1_000n);
    });

    it("a claim reads the merchant and its group once, not per item: with 20 full-size members, an item costs what a lone merchant's does", async () => {
      const f = await loadFixture(calendarFixture);
      const m = f.merchant.address;
      const m2 = f.merchant2.address;
      const d = dayIndex(f.M2) + 5;
      // PayQR's own caps: a 1024-byte encrypted payout id, a 128-char name.
      const payout = "0x" + "ab".repeat(1024);
      const shop = "s".repeat(128);
      const members = Array.from({ length: 20 }, () => ethers.Wallet.createRandom().address);
      for (const a of [m, m2, ...members]) {
        await f.payqr.setProfile(a, payout, shop);
      }
      for (const a of members) await f.payqr.setMerchant(a, true, false, ARS);
      await f.vault.connect(f.fraud).linkAccounts(members, m);
      expect(await f.vault.memberCount(m)).to.equal(20n);
      // 25 orders of 100 USDC each for `merchant` (the group) and for
      // `merchant2` (alone): 0.10 USDC each at the base rate, under every cap.
      for (let i = 0; i < 25; i++) {
        await put(f, 1 + i, d * DAY + 12 * HOUR, { amount: 100e6 });
        await put(f, 101 + i, d * DAY + 12 * HOUR, { amount: 100e6, user: m2 });
      }
      await time.increaseTo(unlockedAfter(d));
      /** Gas of `who` claiming ids from..from+n-1, each time from the same state. */
      const gasOf = async (who: F["merchant"], from: number, n: number) => {
        const snapshot = await takeSnapshot();
        const items = Array.from({ length: n }, (_, i) => item(from + i));
        const receipt = await (await claimFrom(f, who, items)).wait();
        if (receipt === null) throw new Error("no receipt");
        expect(await f.vault.spentDay(who.address, d)).to.equal(BigInt(n) * 100_000n);
        await snapshot.restore();
        return receipt.gasUsed;
      };
      const g1 = await gasOf(f.merchant, 1, 1);
      const g25 = await gasOf(f.merchant, 1, 25);
      const a1 = await gasOf(f.merchant2, 101, 1);
      const a25 = await gasOf(f.merchant2, 101, 25);
      const group = (g25 - g1) / 24n; // per item, in the 20-member group
      const lone = (a25 - a1) / 24n; // per item, alone
      const diff = group > lone ? group - lone : lone - group;
      expect(diff).to.be.lt(10_000n);
    });

    it("a lone merchant's own PayQR profile is read once per claim, not per item: an item costs the same with a full-size profile and an empty one", async () => {
      const f = await loadFixture(calendarFixture);
      const m = f.merchant.address;
      const m2 = f.merchant2.address;
      const d = dayIndex(f.M2) + 5;
      // `merchant` gets PayQR's full sizes (a 1024-byte encrypted payout id,
      // a 128-char name); `merchant2` keeps an empty profile. Both are alone.
      await f.payqr.setProfile(m, "0x" + "ab".repeat(1024), "s".repeat(128));
      const [fullPayout, fullName] = await f.payqr.getMerchantInfo(m);
      const [emptyPayout, emptyName] = await f.payqr.getMerchantInfo(m2);
      expect(ethers.dataLength(fullPayout)).to.equal(1024);
      expect(fullName.length).to.equal(128);
      expect(emptyPayout).to.equal("0x");
      expect(emptyName).to.equal("");
      expect(await f.vault.memberCount(m)).to.equal(0n);
      expect(await f.vault.memberCount(m2)).to.equal(0n);
      // 25 orders of 100 USDC each for each merchant: 0.10 USDC each at the
      // base rate, under every cap.
      const completedAt = d * DAY + 12 * HOUR;
      for (let i = 0; i < 25; i++) {
        await makeOrder(f, 1 + i, {
          amount: 100_000_000n,
          completedAt,
          user: m,
        });
        await makeOrder(f, 101 + i, {
          amount: 100_000_000n,
          completedAt,
          user: m2,
        });
      }
      await time.increaseTo(unlockedAfter(d));
      /** Gas of `who` claiming ids from..from+n-1, each time from the same state. */
      const gasOf = async (who: F["merchant"], from: number, n: number) => {
        const snapshot = await takeSnapshot();
        const items = Array.from({ length: n }, (_, i) => item(from + i));
        const receipt = await (await claimFrom(f, who, items)).wait();
        if (receipt === null) throw new Error("no receipt");
        expect(await f.vault.spentDay(who.address, d)).to.equal(BigInt(n) * 100_000n);
        await snapshot.restore();
        return receipt.gasUsed;
      };
      const f1 = await gasOf(f.merchant, 1, 1);
      const f25 = await gasOf(f.merchant, 1, 25);
      const e1 = await gasOf(f.merchant2, 101, 1);
      const e25 = await gasOf(f.merchant2, 101, 25);
      const full = (f25 - f1) / 24n; // per item, full-size profile
      const empty = (e25 - e1) / 24n; // per item, empty profile
      // Read once, the profile's size is in the first item only, and the
      // two per-item costs differ by a few dozen gas. Read again on every
      // item, the full profile costs about 9k more per item than the empty one.
      const diff = full > empty ? full - empty : empty - full;
      expect(diff).to.be.lt(3_000n);
    });

    it("reads are kept per merchant: another merchant's order in the claim still fails on its own reads, before NotYourOrder", async () => {
      const f = await loadFixture(calendarFixture);
      const d = dayIndex(f.M2) + 5;
      const m2 = f.merchant2.address;
      await put(f, 1, d * DAY + 12 * HOUR, { amount: 100e6 });
      await put(f, 2, d * DAY + 12 * HOUR, { amount: 100e6, user: m2 });
      await time.increaseTo(unlockedAfter(d));
      // Order 1 (the caller's, payable) is read first, then order 2.
      const items = [item(1), item(2)];

      // merchant2 is fine: order 2 is payable, just not the caller's.
      await expect(claimFrom(f, f.merchant, items))
        .to.be.revertedWithCustomError(f.vault, "NotYourOrder")
        .withArgs(2);
      // Registered in another currency: merchant's ARS must not be reused.
      await f.payqr.setMerchant(m2, true, false, BRL);
      await expect(claimFrom(f, f.merchant, items))
        .to.be.revertedWithCustomError(f.vault, "NotClaimable")
        .withArgs(2, Reason.CountryOff);
      // Frozen: merchant's eligibility must not be reused.
      await f.payqr.setMerchant(m2, true, true, ARS);
      await expect(claimFrom(f, f.merchant, items))
        .to.be.revertedWithCustomError(f.vault, "NotClaimable")
        .withArgs(2, Reason.MerchantNotEligible);
      // Blocked in the vault: the same.
      await f.payqr.setMerchant(m2, true, false, ARS);
      await f.vault.connect(f.fraud).blockWallet(m2);
      await expect(claimFrom(f, f.merchant, items))
        .to.be.revertedWithCustomError(f.vault, "NotClaimable")
        .withArgs(2, Reason.MerchantNotEligible);
      // Order 1 alone still pays.
      await expect(claimFrom(f, f.merchant, [item(1)])).to.changeTokenBalance(
        f.usdc,
        f.merchant,
        100_000n - FEE
      );
    });

    it("to = 0 or the vault itself reverts BadRecipient", async () => {
      const f = await loadFixture(calendarFixture);
      const d = dayIndex(f.M2) + 5;
      await put(f, 1, d * DAY + 12 * HOUR, { amount: 100e6 });
      await time.increaseTo(unlockedAfter(d));

      for (const to of [ZERO, await f.vault.getAddress()]) {
        await expect(claimFrom(f, f.merchant, [item(1)], to)).to.be.revertedWithCustomError(
          f.vault,
          "BadRecipient"
        );
      }
      expect(await f.vault.paid(1)).to.equal(false);
      await claimFrom(f, f.merchant, [item(1)], f.other.address);
      expect(await f.vault.paid(1)).to.equal(true);
    });

    it("paused reverts Paused; unpausing allows the claim", async () => {
      const f = await loadFixture(calendarFixture);
      const d = dayIndex(f.M2) + 5;
      await put(f, 1, d * DAY + 12 * HOUR, { amount: 100e6 });
      await time.increaseTo(unlockedAfter(d));

      await f.vault.connect(f.guardian).pause();
      await expect(claimFrom(f, f.merchant, [item(1)])).to.be.revertedWithCustomError(
        f.vault,
        "Paused"
      );
      expect(await f.vault.paid(1)).to.equal(false);

      await f.vault.connect(f.safe).unpause();
      await claimFrom(f, f.merchant, [item(1)]);
      expect(await f.vault.paid(1)).to.equal(true);
    });

    it("vault without enough USDC reverts and marks nothing paid", async () => {
      const f = await loadFixture(calendarFixture);
      const d = dayIndex(f.M2) + 5;
      await put(f, 1, d * DAY + 12 * HOUR, { amount: 100e6 });
      await put(f, 2, d * DAY + 12 * HOUR, { amount: 100e6 });
      await time.increaseTo(unlockedAfter(d));

      // Total 200_000: the fee (10_000) can be paid, the 190_000 cannot.
      const bal = await f.usdc.balanceOf(await f.vault.getAddress());
      await f.vault
        .connect(f.safe)
        .rescue(await f.usdc.getAddress(), f.safe.address, bal - 199_999n);
      await expect(claimFrom(f, f.merchant, [item(1), item(2)])).to.be.revertedWithCustomError(
        f.usdc,
        "ERC20InsufficientBalance"
      );
      expect(await f.vault.paid(1)).to.equal(false);
      expect(await f.vault.paid(2)).to.equal(false);
      expect(await f.vault.spentDay(f.merchant.address, d)).to.equal(0n);
      expect(await f.usdc.balanceOf(f.gas.address)).to.equal(0n);

      // Topped up by one µUSDC, the very same claim goes through.
      await f.usdc.mint(await f.vault.getAddress(), 1n);
      await expect(claimFrom(f, f.merchant, [item(1), item(2)])).to.changeTokenBalances(
        f.usdc,
        [f.merchant, f.gas],
        [190_000n, 10_000n]
      );
    });
  });

  describe("nothing is paid: one order that fails a check stops the whole claim", () => {
    // Each case puts one bad order of `merchant` next to a valid one. The
    // bad order has exactly one thing wrong with it, so only the check under
    // test stands between it and a payout.
    const VALID = 1;
    const BAD = 2;
    type LF = Awaited<ReturnType<typeof launchListFixture>>;

    /** A 100 USDC BUY of `merchant`, completed at `f.completed`, unless told otherwise. */
    const order = (f: LF, id: number, o: Partial<OrderOpts> = {}) =>
      makeOrder(f, id, {
        amount: 100_000_000n,
        completedAt: f.completed,
        user: f.merchant.address,
        ...o,
      });

    const cases: {
      reason: keyof typeof Reason;
      what: string;
      /** Writes order BAD, and whatever else the case needs. */
      arrange: (f: LF) => Promise<void>;
    }[] = [
      {
        reason: "NotCompleted",
        what: "an order CANCELLED on the Diamond before it ever completed",
        arrange: (f) => order(f, BAD, { status: CANCELLED, completedAt: 0 }),
      },
      {
        reason: "NotCompleted",
        what: "an order CANCELLED on the Diamond that still carries a completion time",
        arrange: (f) => order(f, BAD, { status: CANCELLED }),
      },
      {
        reason: "NotBuy",
        what: "an offramp (SELL) order",
        arrange: (f) => order(f, BAD, { orderType: SELL }),
      },
      {
        reason: "OutsideProgram",
        what: "an order completed one second before programStart",
        arrange: async (f) => {
          // The merchant had joined by then: only the start is in the way.
          expect(f.joined).to.be.lt(f.start - 1);
          await order(f, BAD, { completedAt: f.start - 1 });
        },
      },
      {
        reason: "OutsideProgram",
        what: "an order completed one second after endProgram",
        arrange: async (f) => {
          // The program ends in the very second the valid order completed.
          await time.setNextBlockTimestamp(f.completed);
          await f.vault.connect(f.safe).endProgram();
          expect(await f.vault.endedAt()).to.equal(BigInt(f.completed));
          await order(f, BAD, { completedAt: f.completed + 1 });
        },
      },
      {
        reason: "AmountOutOfRange",
        what: "an order of 9.999999 USDC, just under the $10 minimum",
        arrange: (f) => order(f, BAD, { amount: 9_999_999n }),
      },
      {
        reason: "AmountOutOfRange",
        what: "an order of 300.000001 USDC, just over the $300 maximum",
        arrange: (f) => order(f, BAD, { amount: 300_000_001n }),
      },
      {
        reason: "Voided",
        what: "an order the fraud role voided during the hold",
        arrange: async (f) => {
          await order(f, BAD);
          // One day into its 14-day hold.
          await time.increaseTo(f.completed + DAY);
          expect((await f.vault.cashbackOf(BAD, 10, [])).reason).to.equal(Reason.OnHold);
          await f.vault.connect(f.fraud).voidOrder(BAD);
        },
      },
    ];

    for (const c of cases) {
      it(`${c.what} → ${c.reason}: the claim reverts whole and nothing is paid; the valid order alone still pays`, async () => {
        const f = await loadFixture(launchListFixture);
        const m = f.merchant.address;
        const reason = Reason[c.reason];
        await order(f, VALID);
        await c.arrange(f);
        // Both holds are over: but for the one reason, the bad order could
        // be claimed now.
        await time.increaseTo(f.completed + HOLD + HOUR);

        expect((await f.vault.cashbackOf(VALID, 10, [])).reason).to.equal(Reason.OK);
        const bad = await f.vault.cashbackOf(BAD, 10, []);
        expect(bad.reason).to.equal(reason);
        expect(bad.merchant).to.equal(m);

        const holders = [await f.vault.getAddress(), m, f.gas.address];
        const balances = () => Promise.all(holders.map((a) => f.usdc.balanceOf(a)));
        const before = await balances();
        // The valid order goes first: it is marked paid, then rolled back
        // with the rest when the bad one is refused.
        await expect(claimFrom(f, f.merchant, [item(VALID), item(BAD)]))
          .to.be.revertedWithCustomError(f.vault, "NotClaimable")
          .withArgs(BAD, reason);
        // Alone, the bad order is refused for the same reason.
        await expect(claimFrom(f, f.merchant, [item(BAD)]))
          .to.be.revertedWithCustomError(f.vault, "NotClaimable")
          .withArgs(BAD, reason);
        expect(await f.vault.paid(VALID)).to.equal(false);
        expect(await f.vault.paid(BAD)).to.equal(false);
        expect(await balances()).to.deep.equal(before);
        expect(await f.vault.spentDay(m, dayIndex(f.completed))).to.equal(0n);

        // The valid order alone pays: 100 USDC at the base rate, less the fee.
        await expect(claimFrom(f, f.merchant, [item(VALID)])).to.changeTokenBalances(
          f.usdc,
          [f.vault, f.merchant, f.gas],
          [-100_000n, 100_000n - FEE, FEE]
        );
        expect(await f.vault.paid(VALID)).to.equal(true);
        expect(await f.vault.paid(BAD)).to.equal(false);
      });
    }
  });

  describe("a fixed calendar (2035-2036): edges counted by payment date", () => {
    // These tests move the clock to 2035-2036. Put the chain back afterwards,
    // so that whatever runs next (in any order or filter) is not stuck there.
    let beforeCalendar: SnapshotRestorer;
    before(async () => {
      beforeCalendar = await takeSnapshot();
    });
    after(async () => {
      await beforeCalendar.restore();
    });

    /**
     * With every cap at 4 USDC, a 3 USDC payment fits once in a bucket and a
     * second one in the same bucket would be cut to 1. Two payments one second
     * apart, either side of `first` (the first second of a day and month), are
     * both paid in full, each in its own day, month and global bucket, and the
     * day they are claimed on (after both holds) has no bucket.
     */
    async function edgeOfMonth(first: number) {
      const f = await loadFixture(fixed2035Fixture);
      const m = f.merchant.address;
      const last = first - 1;
      expect(new Date(first * 1000).getUTCDate()).to.equal(1);
      const [dA, dB] = [dayIndex(last), dayIndex(first)];
      const [monA, monB] = [monthIndex(last), monthIndex(first)];
      expect([dB, monB]).to.deep.equal([dA + 1, monA + 1]);
      await f.vault.connect(f.safe).setLimits({
        dayCap: 4_000_000n,
        monthCap: 4_000_000n,
        newAccountMonthCap: 4_000_000n,
        globalMonthCap: 4_000_000n,
      });
      const rates = await postRates(f, [
        [m, dA, 100],
        [m, dB, 100],
      ]);
      await put(f, 1, last);
      await put(f, 2, first);

      const claimAt = first + HOLD + HOUR;
      await time.increaseTo(claimAt);
      expect(monthIndex(claimAt)).to.equal(monB);
      const tx = claimFrom(f, f.merchant, [
        item(1, 100, rates.proof(m, dA, 100)),
        item(2, 100, rates.proof(m, dB, 100)),
      ]);
      await expect(tx).to.emit(f.vault, "CashbackPaid").withArgs(1, m, 100, 3_000_000n, 3_000_000n);
      await expect(tx).to.emit(f.vault, "CashbackPaid").withArgs(2, m, 100, 3_000_000n, 3_000_000n);
      for (const [day, month] of [
        [dA, monA],
        [dB, monB],
      ]) {
        expect(await f.vault.spentDay(m, day)).to.equal(3_000_000n);
        expect(await f.vault.spentMonth(m, month)).to.equal(3_000_000n);
        expect(await f.vault.spentGlobal(month)).to.equal(3_000_000n);
      }
      expect(await f.vault.spentDay(m, dayIndex(claimAt))).to.equal(0n);
      return { dA, monA };
    }

    it("year end: 2035-12-31 23:59:59 and 2036-01-01 00:00:00 land in their own buckets, claimed in January 2036", async () => {
      const { dA, monA } = await edgeOfMonth(utc(2036, 1, 1));
      // Computed apart from the helpers: 2035-12-31 is day 24105, December 2035.
      expect(dA).to.equal(24105);
      expect(monA).to.equal(2035 * 12 + 11);
    });

    it("leap February: 2036-02-29 23:59:59 and 2036-03-01 00:00:00 land in their own buckets", async () => {
      expect(new Date(utc(2036, 3, 1) * 1000 - 1000).getUTCDate()).to.equal(29);
      const { dA, monA } = await edgeOfMonth(utc(2036, 3, 1));
      expect(dA).to.equal(24165);
      expect(monA).to.equal(2036 * 12 + 1);
    });

    it("new-account tier edge: joined 2035-10-10, November is cut to the $10 cap and December pays in full", async () => {
      const f = await loadFixture(fixed2035Fixture);
      const m = f.merchant.address;
      const lastOfNov = utc(2035, 11, 30, 23, 59, 59);
      const firstOfDec = utc(2035, 12, 1);
      const [nov, dec] = [monthIndex(lastOfNov), monthIndex(firstOfDec)];
      expect(await f.vault.joinedAt(m)).to.equal(BigInt(f.joined));
      expect(await f.vault.monthCapFor(m, monthIndex(f.joined))).to.equal(
        DEFAULT_LIMITS.newAccountMonthCap
      );
      expect(await f.vault.monthCapFor(m, nov)).to.equal(DEFAULT_LIMITS.newAccountMonthCap);
      expect(await f.vault.monthCapFor(m, dec)).to.equal(DEFAULT_LIMITS.monthCap);

      const [dN, dD] = [dayIndex(lastOfNov), dayIndex(firstOfDec)];
      const rates = await postRates(f, [
        [m, dN, 100],
        [m, dD, 100],
      ]);
      // 12 USDC of cashback on each side of the edge. One order earns at most
      // 3 USDC (300 USDC at 1%), so it takes four orders on each side.
      for (let i = 0; i < 4; i++) {
        await put(f, 1 + i, lastOfNov);
        await put(f, 5 + i, firstOfDec);
      }
      await time.increaseTo(firstOfDec + HOLD + HOUR);
      const proofN = rates.proof(m, dN, 100);
      const proofD = rates.proof(m, dD, 100);
      const tx = claimFrom(f, f.merchant, [
        ...[1, 2, 3, 4].map((id) => item(id, 100, proofN)),
        ...[5, 6, 7, 8].map((id) => item(id, 100, proofD)),
      ]);
      // November: 3 + 3 + 3, then the fourth is cut to the 1 left of $10.
      await expect(tx).to.emit(f.vault, "CashbackPaid").withArgs(3, m, 100, 3_000_000n, 3_000_000n);
      await expect(tx).to.emit(f.vault, "CashbackPaid").withArgs(4, m, 100, 3_000_000n, 1_000_000n);
      // December: all four in full.
      await expect(tx).to.emit(f.vault, "CashbackPaid").withArgs(8, m, 100, 3_000_000n, 3_000_000n);
      await expect(tx).to.emit(f.vault, "Claimed").withArgs(m, m, 22_000_000n, FEE);
      expect(await f.vault.spentMonth(m, nov)).to.equal(10_000_000n);
      expect(await f.vault.spentMonth(m, dec)).to.equal(12_000_000n);
      expect(await f.vault.spentDay(m, dN)).to.equal(10_000_000n);
      expect(await f.vault.spentDay(m, dD)).to.equal(12_000_000n);
    });
  });

  describe("an account that joined before programStart: its new-account clock starts at programStart", () => {
    // These tests move the clock months ahead: put it back afterwards, so
    // whatever runs next is not left there.
    let beforeEarlyJoin: SnapshotRestorer;
    before(async () => {
      beforeEarlyJoin = await takeSnapshot();
    });
    after(async () => {
      await beforeEarlyJoin.restore();
    });

    it("off the launch list, it waits 7 days from programStart: NotJoined until programStart + 7 days, then OK", async () => {
      const f = await loadFixture(earlyJoinFixture);
      // Joined long enough before the start that a wait counted from the
      // join would be long over.
      expect(f.start - f.joined).to.be.gt(7 * DAY);
      const wait = 7 * DAY;
      // 100 USDC at the base rate: exactly MIN_CLAIM each.
      await put(f, 1, f.start, { amount: 100e6 });
      await put(f, 2, f.start + wait - 1, { amount: 100e6 });
      await put(f, 3, f.start + wait, { amount: 100e6 });
      await time.increaseTo(f.start + wait + HOLD + HOUR);

      expect((await f.vault.cashbackOf(1, 10, [])).reason).to.equal(Reason.NotJoined);
      expect((await f.vault.cashbackOf(2, 10, [])).reason).to.equal(Reason.NotJoined);
      expect((await f.vault.cashbackOf(3, 10, [])).reason).to.equal(Reason.OK);
      await expect(claimFrom(f, f.merchant, [item(2)]))
        .to.be.revertedWithCustomError(f.vault, "NotClaimable")
        .withArgs(2, Reason.NotJoined);
      await expect(claimFrom(f, f.merchant, [item(3)])).to.changeTokenBalance(
        f.usdc,
        f.merchant,
        90_000n
      );
    });

    it("off the launch list, it gets the new-account cap in the program's first month and the next, then the normal cap", async () => {
      const f = await loadFixture(earlyJoinFixture);
      const m = f.merchant.address;
      const s = monthIndex(f.start);
      // Counted from the join, both new-account months would be over by now.
      expect(s).to.be.gt(monthIndex(f.joined) + 1);
      expect(await f.vault.monthCapFor(m, s)).to.equal(DEFAULT_LIMITS.newAccountMonthCap);
      expect(await f.vault.monthCapFor(m, s + 1)).to.equal(DEFAULT_LIMITS.newAccountMonthCap);
      expect(await f.vault.monthCapFor(m, s + 2)).to.equal(DEFAULT_LIMITS.monthCap);

      // A claim in the first month is cut to it: four 3 USDC orders, 12
      // earned, pay 10.
      const d = dayIndex(f.start) + 10; // past the wait, still the first month
      expect(monthIndex(d * DAY)).to.equal(s);
      const rates = await postRates(f, [[m, d, 100]]);
      await putMany(f, 1, 4, d);
      await time.increaseTo(unlockedAfter(d));
      await expect(claimFrom(f, f.merchant, items100(f, rates, 1, 4, d)))
        .to.emit(f.vault, "Claimed")
        .withArgs(m, m, 10_000_000n, FEE);
      expect(await f.vault.spentMonth(m, s)).to.equal(10_000_000n);
    });

    it("on the launch list, it has no wait and the normal cap from programStart on", async () => {
      const f = await loadFixture(earlyJoinFixture);
      const m2 = f.merchant2.address;
      const s = monthIndex(f.start);
      expect(await f.vault.onLaunchList(m2)).to.equal(true);
      expect(await f.vault.monthCapFor(m2, s)).to.equal(DEFAULT_LIMITS.monthCap);
      await put(f, 1, f.start - 1, { amount: 100e6, user: m2 });
      await put(f, 2, f.start, { amount: 100e6, user: m2 });
      await time.increaseTo(f.start + HOLD + HOUR);
      // The first second of the program pays; the one before it is outside.
      expect((await f.vault.cashbackOf(1, 10, [])).reason).to.equal(Reason.OutsideProgram);
      expect((await f.vault.cashbackOf(2, 10, [])).reason).to.equal(Reason.OK);
      await expect(claimFrom(f, f.merchant2, [item(2)])).to.changeTokenBalance(
        f.usdc,
        f.merchant2,
        90_000n
      );
    });
  });

  describe("limits", () => {
    it("day cap: excess dropped", async () => {
      const f = await loadFixture(calendarFixture);
      const m = f.merchant.address;
      const d = dayIndex(f.M2) + 5;
      const rates = await postRates(f, [
        [m, d, 100],
        [m, d + 1, 100],
      ]);
      await putMany(f, 1, 8, d); // ids 1..8, 3 USDC each, all on day d
      await put(f, 9, (d + 1) * DAY + 12 * HOUR); // the next day
      await time.increaseTo(unlockedAfter(d + 1));
      const month = monthIndex(f.M2);

      // Six orders: 18 USDC earned, under the 20 USDC day cap.
      const first = claimFrom(f, f.merchant, items100(f, rates, 1, 6, d));
      await expect(first).to.changeTokenBalance(f.usdc, f.merchant, 18_000_000n - FEE);
      await expect(first)
        .to.emit(f.vault, "CashbackPaid")
        .withArgs(6, m, 100, 3_000_000n, 3_000_000n);
      expect(await f.vault.spentDay(m, d)).to.equal(18_000_000n);

      // A seventh the same day only gets the remaining 2 USDC: the order is
      // paid, and the other USDC is gone.
      const seventh = claimFrom(f, f.merchant, items100(f, rates, 7, 1, d));
      await expect(seventh)
        .to.emit(f.vault, "CashbackPaid")
        .withArgs(7, m, 100, 3_000_000n, 2_000_000n);
      await expect(seventh).to.emit(f.vault, "Claimed").withArgs(m, m, 2_000_000n, FEE);
      expect(await f.vault.paid(7)).to.equal(true);
      expect(await f.vault.spentDay(m, d)).to.equal(20_000_000n);

      // An eighth the same day earns nothing, but is still marked paid; the
      // claim as a whole pays what the next day's order gives.
      const mixed = claimFrom(f, f.merchant, [
        ...items100(f, rates, 8, 1, d),
        ...items100(f, rates, 9, 1, d + 1),
      ]);
      await expect(mixed).to.emit(f.vault, "CashbackPaid").withArgs(8, m, 100, 3_000_000n, 0n);
      await expect(mixed)
        .to.emit(f.vault, "CashbackPaid")
        .withArgs(9, m, 100, 3_000_000n, 3_000_000n);
      await expect(mixed).to.emit(f.vault, "Claimed").withArgs(m, m, 3_000_000n, FEE);
      expect(await f.vault.paid(8)).to.equal(true);
      expect(await f.vault.spentDay(m, d)).to.equal(20_000_000n);
      expect(await f.vault.spentDay(m, d + 1)).to.equal(3_000_000n);
      expect(await f.vault.spentMonth(m, month)).to.equal(23_000_000n);
      expect(await f.vault.spentGlobal(month)).to.equal(23_000_000n);
    });

    it("month cap $60 across days", async () => {
      const f = await loadFixture(calendarFixture);
      const m = f.merchant.address;
      const d0 = dayIndex(f.M2) + 2;
      const days = [d0, d0 + 1, d0 + 2, d0 + 3];
      const rates = await postRates(
        f,
        days.map((d) => [m, d, 100] as [string, number, number])
      );
      await putMany(f, 1, 7, days[0]); // 21 earned: the day cap takes it to 20
      await putMany(f, 8, 7, days[1]); // 20
      await putMany(f, 15, 4, days[2]); // 12
      await putMany(f, 19, 4, days[3]); // 12: only 8 left in the month
      await time.increaseTo(unlockedAfter(days[3]));
      const month = monthIndex(f.M2);
      expect(await f.vault.monthCapFor(m, month)).to.equal(60_000_000n);

      const claim = async (from: number, n: number, day: number) => {
        const items = items100(f, rates, from, n, day);
        const total = await f.vault.connect(f.merchant).claim.staticCall(items, m);
        await claimFrom(f, f.merchant, items);
        return total;
      };
      expect(await claim(1, 7, days[0])).to.equal(20_000_000n);
      expect(await claim(8, 7, days[1])).to.equal(20_000_000n);
      expect(await claim(15, 4, days[2])).to.equal(12_000_000n);
      // The month cap binds, not the day cap (12 < 20).
      expect(await claim(19, 4, days[3])).to.equal(8_000_000n);
      expect(await f.vault.spentMonth(m, month)).to.equal(60_000_000n);
      expect(await f.vault.spentDay(m, days[3])).to.equal(8_000_000n);
      expect(await f.vault.spentGlobal(month)).to.equal(60_000_000n);
    });

    it("new account: $10 for the join month and the next, then $60", async () => {
      const f = await loadFixture(calendarFixture);
      const m = f.merchant.address;
      const [m0, m1, m2] = [f.M0, f.M1, f.M2].map(monthIndex);
      expect(await f.vault.monthCapFor(m, m0)).to.equal(10_000_000n);
      expect(await f.vault.monthCapFor(m, m1)).to.equal(10_000_000n);
      expect(await f.vault.monthCapFor(m, m2)).to.equal(60_000_000n);
      expect(await f.vault.monthCapFor(m, m2 + 1)).to.equal(60_000_000n);

      // Four orders (12 USDC earned) in each of the three months, on days
      // far enough apart to be claimed in turn.
      const phase = async (day: number, id: number) => {
        const rates = await postRates(f, [[m, day, 100]]);
        await putMany(f, id, 4, day);
        await time.increaseTo(unlockedAfter(day));
        const items = items100(f, rates, id, 4, day);
        const total = await f.vault.connect(f.merchant).claim.staticCall(items, m);
        await claimFrom(f, f.merchant, items);
        return total;
      };
      // Completed after the 7-day wait (join is on the 10th), still in M0.
      expect(await phase(dayIndex(f.M1) - 3, 1)).to.equal(10_000_000n);
      expect(await phase(dayIndex(f.M1) + 15, 5)).to.equal(10_000_000n);
      expect(await phase(dayIndex(f.M2) + 7, 9)).to.equal(12_000_000n);
      expect(await f.vault.spentMonth(m, m0)).to.equal(10_000_000n);
      expect(await f.vault.spentMonth(m, m1)).to.equal(10_000_000n);
      expect(await f.vault.spentMonth(m, m2)).to.equal(12_000_000n);
    });

    it("launch list gets $60 in the join month and the next", async () => {
      const f = await loadFixture(calendarFixture);
      const [m, m2] = [f.merchant.address, f.merchant2.address];
      await f.vault.connect(f.safe).setLaunchList([m2], true);
      const month = monthIndex(f.M1);
      expect(await f.vault.monthCapFor(m, month)).to.equal(10_000_000n);
      expect(await f.vault.monthCapFor(m2, month)).to.equal(60_000_000n);
      expect(await f.vault.monthCapFor(m2, monthIndex(f.M0))).to.equal(60_000_000n);

      const d = dayIndex(f.M1) + 5;
      const rates = await postRates(f, [
        [m, d, 100],
        [m2, d, 100],
      ]);
      await putMany(f, 1, 4, d, m);
      await putMany(f, 5, 4, d, m2);
      await time.increaseTo(unlockedAfter(d));

      // 12 USDC earned each: the new account is cut to 10, the launch one is not.
      const a = claimFrom(f, f.merchant, items100(f, rates, 1, 4, d, m));
      await expect(a).to.emit(f.vault, "Claimed").withArgs(m, m, 10_000_000n, FEE);
      const b = claimFrom(f, f.merchant2, items100(f, rates, 5, 4, d, m2));
      await expect(b).to.emit(f.vault, "Claimed").withArgs(m2, m2, 12_000_000n, FEE);
    });

    it("global $300 per payment month across merchants", async () => {
      const f = await loadFixture(calendarFixture);
      const [m, m2] = [f.merchant.address, f.merchant2.address];
      await f.vault.connect(f.safe).setLimits({ ...DEFAULT_LIMITS, globalMonthCap: 5_000_000n });
      expect((await f.vault.limits()).globalMonthCap).to.equal(5_000_000n);

      const d = dayIndex(f.M2) + 5;
      // Early in the next month, so that M2's orders are still inside their
      // 30-day claim window when it is claimed (M2 may have 31 days).
      const dNext = dayIndex(monthStart(f.M2, 1)) + 1;
      const rates = await postRates(f, [
        [m, d, 100],
        [m2, d, 100],
        [m2, dNext, 100],
      ]);
      await put(f, 1, d * DAY + 12 * HOUR);
      await put(f, 2, d * DAY + 12 * HOUR, { user: m2 });
      await put(f, 3, dNext * DAY + 12 * HOUR, { user: m2 });
      const month = monthIndex(f.M2);

      // Both orders are claimable by now (the chain is in the next month, but
      // the payments were not): the first takes 3 of the 5, the second the rest.
      expect(
        await f.vault.connect(f.merchant).claim.staticCall(items100(f, rates, 1, 1, d, m), m)
      ).to.equal(3_000_000n);
      await claimFrom(f, f.merchant, items100(f, rates, 1, 1, d, m));
      const second = claimFrom(f, f.merchant2, items100(f, rates, 2, 1, d, m2));
      await expect(second)
        .to.emit(f.vault, "CashbackPaid")
        .withArgs(2, m2, 100, 3_000_000n, 2_000_000n);
      expect(await f.vault.spentGlobal(month)).to.equal(5_000_000n);
      // Per-merchant counters are untouched by the global clamp.
      expect(await f.vault.spentMonth(m2, month)).to.equal(2_000_000n);

      // The next payment month has its own 5 USDC. Meanwhile the cap is cut
      // to 4, below the 5 already spent in M2: an M2 order has no room left
      // (0, not an underflow) and an M3 order is paid in the same claim.
      await put(f, 4, d * DAY + 12 * HOUR, { user: m2 });
      await f.vault.connect(f.safe).setLimits({ ...DEFAULT_LIMITS, globalMonthCap: 4_000_000n });
      await time.increaseTo(unlockedAfter(dNext));
      const both = claimFrom(f, f.merchant2, [
        ...items100(f, rates, 4, 1, d, m2),
        ...items100(f, rates, 3, 1, dNext, m2),
      ]);
      await expect(both).to.emit(f.vault, "CashbackPaid").withArgs(4, m2, 100, 3_000_000n, 0n);
      await expect(both)
        .to.emit(f.vault, "CashbackPaid")
        .withArgs(3, m2, 100, 3_000_000n, 3_000_000n);
      expect(await f.vault.paid(4)).to.equal(true);
      expect(await f.vault.spentGlobal(monthIndex(monthStart(f.M2, 1)))).to.equal(3_000_000n);
      expect(await f.vault.spentGlobal(month)).to.equal(5_000_000n);
    });

    it("a cap lowered below what is already spent leaves no room, and never underflows", async () => {
      const f = await loadFixture(calendarFixture);
      const m = f.merchant.address;
      const d = dayIndex(f.M2) + 5;
      const rates = await postRates(f, [
        [m, d, 100],
        [m, d + 1, 100],
        [m, d + 2, 100],
      ]);
      await putMany(f, 1, 6, d); // 18 USDC on day d
      await putMany(f, 7, 1, d);
      await putMany(f, 8, 1, d + 1);
      await putMany(f, 9, 1, d + 2);
      await time.increaseTo(unlockedAfter(d + 2));
      await claimFrom(f, f.merchant, items100(f, rates, 1, 6, d));

      // Day cap cut to 10, under the 18 spent on day d: that day is full, the
      // next day still has its own 10.
      await f.vault.connect(f.safe).setLimits({ ...DEFAULT_LIMITS, dayCap: 10_000_000n });
      const mixed = claimFrom(f, f.merchant, [
        ...items100(f, rates, 7, 1, d),
        ...items100(f, rates, 8, 1, d + 1),
      ]);
      await expect(mixed).to.emit(f.vault, "CashbackPaid").withArgs(7, m, 100, 3_000_000n, 0n);
      await expect(mixed)
        .to.emit(f.vault, "CashbackPaid")
        .withArgs(8, m, 100, 3_000_000n, 3_000_000n);
      expect(await f.vault.paid(7)).to.equal(true);
      expect(await f.vault.spentDay(m, d)).to.equal(18_000_000n);

      // Month cap cut to 12, under the 21 spent in the month: nothing more can
      // be paid. The claim fails as too small (0), not with an arithmetic panic.
      await f.vault.connect(f.safe).setLimits({
        ...DEFAULT_LIMITS,
        dayCap: 10_000_000n,
        monthCap: 12_000_000n,
      });
      await expect(claimFrom(f, f.merchant, items100(f, rates, 9, 1, d + 2)))
        .to.be.revertedWithCustomError(f.vault, "ClaimTooSmall")
        .withArgs(0n);
      expect(await f.vault.paid(9)).to.equal(false);
    });

    it("linked accounts share one set of limits", async () => {
      const f = await loadFixture(calendarFixture);
      const [m, m2] = [f.merchant.address, f.merchant2.address];
      const d = dayIndex(f.M2) + 5;
      const rates = await postRates(f, [
        [m, d, 100],
        [m2, d, 100],
      ]);
      await f.vault.connect(f.fraud).linkAccounts([m2], m);
      await putMany(f, 1, 6, d, m); // 18 USDC
      await put(f, 7, d * DAY + 12 * HOUR, { user: m2 }); // 3 USDC
      await time.increaseTo(unlockedAfter(d));

      await claimFrom(f, f.merchant, items100(f, rates, 1, 6, d, m));
      // merchant2 has not earned a cent today, but its group has used 18 of 20.
      const tx = claimFrom(f, f.merchant2, items100(f, rates, 7, 1, d, m2));
      await expect(tx)
        .to.emit(f.vault, "CashbackPaid")
        .withArgs(7, m2, 100, 3_000_000n, 2_000_000n);

      // Counted once, under the group's key.
      const month = monthIndex(f.M2);
      expect(await f.vault.spentDay(m, d)).to.equal(20_000_000n);
      expect(await f.vault.spentMonth(m, month)).to.equal(20_000_000n);
      expect(await f.vault.spentDay(m2, d)).to.equal(0n);
      expect(await f.vault.spentMonth(m2, month)).to.equal(0n);
    });

    it("link and unlink mid-month: counters are neither merged nor split", async () => {
      const f = await loadFixture(calendarFixture);
      const [m, m2] = [f.merchant.address, f.merchant2.address];
      const d = dayIndex(f.M2) + 5;
      const month = monthIndex(f.M2);
      const rates = await postRates(f, [
        [m, d, 100],
        [m2, d, 100],
      ]);
      await putMany(f, 1, 6, d, m); // 18 USDC
      await put(f, 7, d * DAY + 12 * HOUR, { user: m2 }); // 3 USDC
      await put(f, 8, d * DAY + 12 * HOUR, { user: m2 }); // 3 USDC
      await time.increaseTo(unlockedAfter(d));

      // m claims on its own: 18 of its 20 for the day.
      await claimFrom(f, f.merchant, items100(f, rates, 1, 6, d, m));
      expect(await f.vault.spentDay(m, d)).to.equal(18_000_000n);

      // m2 is linked under m afterwards: its order is cut to the 2 the group
      // has left today.
      await f.vault.connect(f.fraud).linkAccounts([m2], m);
      await expect(claimFrom(f, f.merchant2, items100(f, rates, 7, 1, d, m2)))
        .to.emit(f.vault, "CashbackPaid")
        .withArgs(7, m2, 100, 3_000_000n, 2_000_000n);
      expect(await f.vault.spentDay(m, d)).to.equal(20_000_000n);
      expect(await f.vault.spentDay(m2, d)).to.equal(0n);

      // Unlinked, m2 counts under its own key again, from zero: its next order
      // the same day is paid in full.
      await f.vault.connect(f.safe).unlink(m2);
      await expect(claimFrom(f, f.merchant2, items100(f, rates, 8, 1, d, m2)))
        .to.emit(f.vault, "CashbackPaid")
        .withArgs(8, m2, 100, 3_000_000n, 3_000_000n);
      expect(await f.vault.spentDay(m2, d)).to.equal(3_000_000n);
      expect(await f.vault.spentMonth(m2, month)).to.equal(3_000_000n);
      // The group keeps what was booked under it.
      expect(await f.vault.spentDay(m, d)).to.equal(20_000_000n);
      expect(await f.vault.spentMonth(m, month)).to.equal(20_000_000n);
    });

    it("a launch-listed member under a new lead that is not on the launch list gets the lead's new-account cap", async () => {
      const f = await loadFixture(calendarFixture);
      // Both joined in M0, so M1 is still a new-account month for each.
      const [L, N] = [f.merchant.address, f.merchant2.address];
      const month = monthIndex(f.M1);
      await f.vault.connect(f.safe).setLaunchList([N], true);
      expect(await f.vault.monthCapFor(N, month)).to.equal(60_000_000n);
      expect(await f.vault.monthCapFor(L, month)).to.equal(10_000_000n);
      await f.vault.connect(f.fraud).linkAccounts([N], L);

      const d = dayIndex(f.M1) + 5;
      const rates = await postRates(f, [[N, d, 100]]);
      await putMany(f, 1, 4, d, N); // 12 USDC earned
      await time.increaseTo(unlockedAfter(d));
      // The cap follows the lead: N's own launch-list $60 does not apply.
      await expect(claimFrom(f, f.merchant2, items100(f, rates, 1, 4, d, N)))
        .to.emit(f.vault, "Claimed")
        .withArgs(N, N, 10_000_000n, FEE);
      expect(await f.vault.spentMonth(L, month)).to.equal(10_000_000n);
      expect(await f.vault.spentMonth(N, month)).to.equal(0n);
    });

    it("a group's month cap follows its lead: the group total does not depend on who claims first", async () => {
      // L joined at the start of the calendar, so it is an old account in M2.
      // N joins in M2, so on its own its month cap would be the new-account
      // $10. They are one group under L, with 15 USDC earned by each and the
      // month cap lowered to 24: whoever claims first, the group gets 24.
      const run = async (first: "L" | "N") => {
        const f = await loadFixture(calendarFixture);
        const [L, N] = [f.merchant, f.other];
        const month = monthIndex(f.M2);
        await f.payqr.setMerchant(N.address, true, false, ARS);
        await time.increaseTo(f.M2 + DAY);
        await f.vault.connect(N).join();
        await f.vault.connect(f.fraud).linkAccounts([N.address], L.address);
        await f.vault.connect(f.safe).setLimits({ ...DEFAULT_LIMITS, monthCap: 24_000_000n });
        expect(await f.vault.monthCapFor(L.address, month)).to.equal(24_000_000n);
        expect(await f.vault.monthCapFor(N.address, month)).to.equal(10_000_000n);

        const [dL, dN] = [dayIndex(f.M2) + 10, dayIndex(f.M2) + 11];
        const rates = await postRates(f, [
          [L.address, dL, 100],
          [N.address, dN, 100],
        ]);
        await putMany(f, 1, 5, dL, L.address); // 15 USDC
        await putMany(f, 6, 5, dN, N.address); // 15 USDC
        await time.increaseTo(unlockedAfter(dN));

        const claim = async (who: typeof L, items: Item[]) => {
          const total = await f.vault.connect(who).claim.staticCall(items, who.address);
          await claimFrom(f, who, items);
          return total;
        };
        const itemsL = items100(f, rates, 1, 5, dL, L.address);
        const itemsN = items100(f, rates, 6, 5, dN, N.address);
        let [paidL, paidN] = [0n, 0n];
        if (first === "L") {
          paidL = await claim(L, itemsL);
          paidN = await claim(N, itemsN);
        } else {
          paidN = await claim(N, itemsN);
          paidL = await claim(L, itemsL);
        }
        // One counter for the group, under its lead.
        expect(await f.vault.spentMonth(L.address, month)).to.equal(paidL + paidN);
        expect(await f.vault.spentMonth(N.address, month)).to.equal(0n);
        return { paidL, paidN };
      };

      const lFirst = await run("L");
      const nFirst = await run("N");
      expect(lFirst).to.deep.equal({ paidL: 15_000_000n, paidN: 9_000_000n });
      // N is cut by L's cap (24), not its own (10): going first it gets all 15.
      expect(nFirst).to.deep.equal({ paidL: 9_000_000n, paidN: 15_000_000n });
      expect(lFirst.paidL + lFirst.paidN).to.equal(24_000_000n);
      expect(nFirst.paidL + nFirst.paidN).to.equal(24_000_000n);
    });

    it("a new account linked under an old, launch-listed lead shares the lead's cap but still waits its own 7 days", async () => {
      const f = await loadFixture(calendarFixture);
      const [L, N] = [f.merchant, f.other];
      const month = monthIndex(f.M2);
      await f.vault.connect(f.safe).setLaunchList([L.address], true);
      await f.payqr.setMerchant(N.address, true, false, ARS);
      await time.increaseTo(f.M2 + DAY);
      await f.vault.connect(N).join();
      const joinedN = Number(await f.vault.joinedAt(N.address));
      await f.vault.connect(f.fraud).linkAccounts([N.address], L.address);
      // On its own N would have the new-account cap; its group has L's.
      expect(await f.vault.monthCapFor(N.address, month)).to.equal(10_000_000n);
      expect(await f.vault.monthCapFor(await f.vault.groupKey(N.address), month)).to.equal(
        60_000_000n
      );

      await put(f, 1, joinedN + 7 * DAY - 1, { user: N.address });
      await put(f, 2, joinedN + 7 * DAY, { user: N.address });
      await time.increaseTo(joinedN + 7 * DAY + HOLD + HOUR);
      expect((await f.vault.cashbackOf(1, 10, [])).reason).to.equal(Reason.NotJoined);
      expect((await f.vault.cashbackOf(2, 10, [])).reason).to.equal(Reason.OK);
    });

    it("a group whose lead never joined gets the new-account month cap", async () => {
      const f = await loadFixture(calendarFixture);
      const [m, lead] = [f.merchant.address, f.other.address];
      const month = monthIndex(f.M2);
      // On its own the merchant is an old account in M2; the lead never joined.
      expect(await f.vault.joinedAt(lead)).to.equal(0n);
      expect(await f.vault.monthCapFor(m, month)).to.equal(60_000_000n);
      expect(await f.vault.monthCapFor(lead, month)).to.equal(10_000_000n);
      await f.vault.connect(f.fraud).linkAccounts([m], lead);

      const d = dayIndex(f.M2) + 5;
      const rates = await postRates(f, [[m, d, 100]]);
      await putMany(f, 1, 5, d); // 15 USDC earned
      await time.increaseTo(unlockedAfter(d));
      const tx = claimFrom(f, f.merchant, items100(f, rates, 1, 5, d));
      await expect(tx).to.emit(f.vault, "Claimed").withArgs(m, m, 10_000_000n, FEE);
      expect(await f.vault.spentMonth(lead, month)).to.equal(10_000_000n);
      expect(await f.vault.spentMonth(m, month)).to.equal(0n);
    });

    it("monthCapFor: an address that never joined counts as new, unless it is on the launch list", async () => {
      const f = await loadFixture(calendarFixture);
      const never = f.other.address;
      const months = [f.M0, f.M2].map(monthIndex).concat(monthIndex(f.M2) + 24);
      expect(await f.vault.joinedAt(never)).to.equal(0n);
      for (const month of months) {
        expect(await f.vault.monthCapFor(never, month)).to.equal(10_000_000n);
      }
      await f.vault.connect(f.safe).setLaunchList([never], true);
      for (const month of months) {
        expect(await f.vault.monthCapFor(never, month)).to.equal(60_000_000n);
      }
    });

    it("claim order does not change a merchant's total", async () => {
      // 8 orders of 3 USDC over two days, under a 5 USDC day cap and an
      // 8 USDC month cap: 5 + 5 would be 10, so the month cap binds.
      const run = async (batches: number[][]) => {
        const f = await loadFixture(calendarFixture);
        const m = f.merchant.address;
        await f.vault.connect(f.safe).setLimits({
          ...DEFAULT_LIMITS,
          dayCap: 5_000_000n,
          monthCap: 8_000_000n,
        });
        const [d1, d2] = [dayIndex(f.M2) + 4, dayIndex(f.M2) + 5];
        const rates = await postRates(f, [
          [m, d1, 100],
          [m, d2, 100],
        ]);
        await putMany(f, 1, 4, d1);
        await putMany(f, 5, 4, d2);
        await time.increaseTo(unlockedAfter(d2));

        let total = 0n;
        for (const ids of batches) {
          const items = ids.map((id) => {
            const day = id <= 4 ? d1 : d2;
            return item(id, 100, rates.proof(m, day, 100));
          });
          total += await f.vault.connect(f.merchant).claim.staticCall(items, m);
          await claimFrom(f, f.merchant, items);
        }
        expect(await f.vault.spentMonth(m, monthIndex(f.M2))).to.equal(total);
        return total;
      };

      const ascending = await run([[1, 2, 3, 4, 5, 6, 7, 8]]);
      const descending = await run([[8, 7, 6, 5, 4, 3, 2, 1]]);
      // Two claims, days mixed; each pays something (an all-zero claim would
      // be ClaimTooSmall), the second also carries the orders cut to 0.
      const interleaved = await run([
        [5, 1],
        [6, 2, 7, 3, 8, 4],
      ]);
      expect(ascending).to.equal(8_000_000n);
      expect(descending).to.equal(ascending);
      expect(interleaved).to.equal(ascending);
    });

    it("the $0.10 minimum is checked on the claim's total after the caps: an order a cap cut below it cannot be claimed alone, and is paid when bundled", async () => {
      // A 0.35 USDC day cap. Orders 1 and 2 complete on the same day and
      // earn 0.30 and 0.12 at the base rate; order 3, the next day, 0.20.
      const setup = async () => {
        const f = await loadFixture(calendarFixture);
        const m = f.merchant.address;
        await f.vault.connect(f.safe).setLimits({ ...DEFAULT_LIMITS, dayCap: 350_000n });
        const d = dayIndex(f.M2) + 5;
        const orders: [number, number, bigint][] = [
          [1, d, 300_000_000n],
          [2, d, 120_000_000n],
          [3, d + 1, 200_000_000n],
        ];
        for (const [id, day, amount] of orders) {
          await makeOrder(f, id, {
            amount,
            completedAt: day * DAY + 12 * HOUR,
            user: m,
          });
        }
        await time.increaseTo(unlockedAfter(d + 1));
        /** Sends one claim of `ids` at the base rate; gives its total. */
        const claim = async (ids: number[]) => {
          const items = ids.map((id) => item(id));
          const total = await f.vault.connect(f.merchant).claim.staticCall(items, m);
          await claimFrom(f, f.merchant, items);
          return total;
        };
        return { f, m, d, claim };
      };

      // Order 1 first: paid in full, and 0.05 of the day's cap is left.
      const a = await setup();
      expect(await a.claim([1])).to.equal(300_000n);
      // Order 2 earned 0.12, enough for a claim of its own, but the cap cuts
      // it to 0.05: too small alone. It is not burned: it stays unpaid.
      await expect(claimFrom(a.f, a.f.merchant, [item(2)]))
        .to.be.revertedWithCustomError(a.f.vault, "ClaimTooSmall")
        .withArgs(50_000n);
      expect(await a.f.vault.paid(2)).to.equal(false);
      expect(await a.f.vault.spentDay(a.m, a.d)).to.equal(300_000n);
      // Bundled with another order it is paid what its day has left.
      const both = claimFrom(a.f, a.f.merchant, [item(2), item(3)]);
      await expect(both).to.emit(a.f.vault, "CashbackPaid").withArgs(2, a.m, 10, 120_000n, 50_000n);
      await expect(both)
        .to.emit(a.f.vault, "CashbackPaid")
        .withArgs(3, a.m, 10, 200_000n, 200_000n);
      await expect(both).to.emit(a.f.vault, "Claimed").withArgs(a.m, a.m, 250_000n, FEE);
      await expect(both).to.changeTokenBalances(
        a.f.usdc,
        [a.f.vault, a.f.merchant, a.f.gas],
        [-250_000n, 250_000n - FEE, FEE]
      );
      expect(await a.f.vault.paid(2)).to.equal(true);
      expect(await a.f.vault.spentDay(a.m, a.d)).to.equal(350_000n);
      expect(await a.f.vault.spentDay(a.m, a.d + 1)).to.equal(200_000n);

      // The other way round, from the same start: each claim reaches the
      // minimum, and the two pay the day's full 0.35 between them.
      const b = await setup();
      const second = await b.claim([2]);
      const first = await b.claim([1]);
      expect([second, first]).to.deep.equal([120_000n, 230_000n]);
      expect(second + first).to.equal(350_000n);
      expect(await b.f.vault.paid(1)).to.equal(true);
      expect(await b.f.vault.paid(2)).to.equal(true);
      expect(await b.f.vault.spentDay(b.m, b.d)).to.equal(350_000n);
    });
  });
});
