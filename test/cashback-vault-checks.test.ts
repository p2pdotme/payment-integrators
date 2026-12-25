import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import {
  ARS,
  BUY,
  CANCELLED,
  COMPLETED,
  DAY,
  HOUR,
  PAY,
  Reason,
  SELL,
  buildRates,
  deployCashbackFixture,
  makeOrder,
  type OrderOpts,
} from "./_cashback-vault-shared";

const BRL = ethers.encodeBytes32String("BRL");
const ZERO = ethers.ZeroAddress;
const HOLD = 14 * DAY;
const CLAIM_WINDOW = 30 * DAY;

/**
 * The base fixture, plus: `merchant` has joined; a Merkle root of rates is
 * posted for `day` (merchant and merchant2 at 80 bps, merchant also at 100);
 * and the chain is 15 days after `completed`, 12 hours into `day`. So an
 * order completed at `completed` is unlocked and well inside its claim
 * window, and `merchant` is far past the 7-day new-account wait.
 * `merchant2` has not joined.
 */
async function checksFixture() {
  const f = await deployCashbackFixture();
  await f.vault.connect(f.merchant).join();
  const joined = Number(await f.vault.joinedAt(f.merchant.address));

  const day = Math.floor((joined + 7 * DAY) / DAY) + 2;
  const completed = day * DAY + 12 * HOUR;
  const rates = buildRates([
    [f.merchant.address, day, 80],
    [f.merchant2.address, day, 80],
    [f.merchant.address, day, 100],
  ]);
  // Rates can only be posted before their day starts.
  await time.increaseTo(day * DAY - HOUR);
  await f.vault.connect(f.bot).postDay(day, rates.root);

  await time.increaseTo(completed + 15 * DAY);
  return { ...f, joined, day, completed, rates };
}
type F = Awaited<ReturnType<typeof checksFixture>>;

/** An otherwise-valid order of `merchant`: 50 USDC BUY, completed at `completed`. */
async function put(f: F, id: number | bigint, o: Partial<OrderOpts> = {}) {
  await makeOrder(f, id, {
    amount: 50_000_000,
    completedAt: f.completed,
    user: f.merchant.address,
    ...o,
  });
}

/** `cashbackOf` at the base rate (no proof needed) unless told otherwise. */
function check(f: F, id: number | bigint, rate = 10, proof: string[] = []) {
  return f.vault.cashbackOf(id, rate, proof);
}

async function reasonOf(f: F, id: number | bigint, rate = 10, proof: string[] = []) {
  return (await check(f, id, rate, proof)).reason;
}

/** `merchant` claims order `id` alone, at the base rate, to itself. */
function claimOne(f: F, id: number) {
  return f.vault
    .connect(f.merchant)
    .claim([{ orderId: id, rateBps: 10, proof: [] }], f.merchant.address);
}

/** The merchant's real CREATE2 proxy on the PayQR integrator. */
async function proxyFor(f: F, owner: string) {
  const impl = await f.proxyImpl.getAddress();
  const addr = await f.payqr.deployProxy.staticCall(impl, owner);
  await f.payqr.deployProxy(impl, owner);
  return addr;
}

describe("CashbackVault: order checks", () => {
  describe("cashbackOf", () => {
    it("valid order → OK, earned = amount*rate/10000, unlockAt = completed+14d", async () => {
      const f = await loadFixture(checksFixture);
      await put(f, 1, { amount: 50e6 });
      const proof = f.rates.proof(f.merchant.address, f.day, 80);

      const r = await check(f, 1, 80, proof);
      expect(r.reason).to.equal(Reason.OK);
      expect(r.merchant).to.equal(f.merchant.address);
      expect(r.earned).to.equal(400_000n);
      expect(r.unlockAt).to.equal(BigInt(f.completed + HOLD));
    });

    it("earned rounds down, and is still returned when the order fails a check", async () => {
      const f = await loadFixture(checksFixture);
      // 33.333333 USDC * 10 bps = 33333.3333 µUSDC → 33333.
      await put(f, 1, { amount: 33_333_333 });
      expect((await check(f, 1)).earned).to.equal(33_333n);
      // 10 USDC at the 100 bps cap is exactly 0.1 USDC.
      await put(f, 2, { amount: 10e6 });
      const proof = f.rates.proof(f.merchant.address, f.day, 100);
      expect((await check(f, 2, 100, proof)).earned).to.equal(100_000n);
      // A SELL fails with NotBuy, but still reports what it would have earned.
      await put(f, 3, { orderType: SELL });
      const sell = await check(f, 3);
      expect(sell.reason).to.equal(Reason.NotBuy);
      expect(sell.earned).to.equal(50_000n);
      expect(sell.merchant).to.equal(f.merchant.address);
    });

    it("unknown order id → NotPayQROrder (never pays)", async () => {
      const f = await loadFixture(checksFixture);
      for (const id of [0n, 12345n, 2n ** 255n]) {
        const r = await check(f, id);
        expect(r.reason).to.equal(Reason.NotPayQROrder);
        expect(r.merchant).to.equal(ZERO);
        expect(r.earned).to.equal(0n);
        expect(r.unlockAt).to.equal(0n);
      }
    });

    it("other integrator → NotPayQROrder", async () => {
      const f = await loadFixture(checksFixture);
      await put(f, 1, { integrator: f.other.address });
      const r = await check(f, 1);
      expect(r.reason).to.equal(Reason.NotPayQROrder);
      expect(r.merchant).to.equal(ZERO);
    });

    it("an order the Diamond answers with another id (a changed layout) → NotPayQROrder, merchantOf 0, and the claim reverts", async () => {
      const f = await loadFixture(checksFixture);
      // 100 USDC at the base rate: exactly MIN_CLAIM, and payable as it stands.
      await put(f, 1, { amount: 100e6 });
      await put(f, 2, { amount: 100e6 });
      expect((await f.diamond.getOrdersById(1)).id).to.equal(1n);
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);

      // `id` sits mid-struct: a field inserted before it would move it, and
      // then every other field read could be wrong too.
      await f.diamond.setReturnedId(1, 7);
      const r = await check(f, 1);
      expect(r.reason).to.equal(Reason.NotPayQROrder);
      expect(r.merchant).to.equal(ZERO);
      expect(r.earned).to.equal(0n); // nothing of the order is used
      expect(r.unlockAt).to.equal(0n);
      expect(await f.vault.merchantOf(1)).to.equal(ZERO);
      await expect(claimOne(f, 1))
        .to.be.revertedWithCustomError(f.vault, "NotClaimable")
        .withArgs(1, Reason.NotPayQROrder);
      expect(await f.vault.paid(1)).to.equal(false);

      // An order that carries its own id is untouched, and so is order 1
      // once the answer is right again.
      expect(await reasonOf(f, 2)).to.equal(Reason.OK);
      await f.diamond.setReturnedId(1, 1);
      expect(await f.vault.merchantOf(1)).to.equal(f.merchant.address);
      await expect(claimOne(f, 1)).to.changeTokenBalance(f.usdc, f.merchant, 90_000n);
    });

    it("status 0/1/2/4, completed 0 or in the future → NotCompleted", async () => {
      const f = await loadFixture(checksFixture);
      for (const status of [0, 1, 2, CANCELLED]) {
        await put(f, 1, { status });
        expect(await reasonOf(f, 1), `status ${status}`).to.equal(Reason.NotCompleted);
      }
      await put(f, 2, { completedAt: 0 });
      expect(await reasonOf(f, 2)).to.equal(Reason.NotCompleted);
      await put(f, 3, { completedAt: (await time.latest()) + DAY });
      expect(await reasonOf(f, 3)).to.equal(Reason.NotCompleted);
      // Without a real completion time there is no unlock time either.
      expect((await check(f, 2)).unlockAt).to.equal(0n);
      expect((await check(f, 3)).unlockAt).to.equal(0n);
      // The control: COMPLETED with a real timestamp is fine.
      await put(f, 4);
      expect(await reasonOf(f, 4)).to.equal(Reason.OK);
    });

    it("SELL and PAY → NotBuy", async () => {
      const f = await loadFixture(checksFixture);
      await put(f, 1, { orderType: SELL });
      await put(f, 2, { orderType: PAY });
      await put(f, 3, { orderType: BUY });
      expect(await reasonOf(f, 1)).to.equal(Reason.NotBuy);
      expect(await reasonOf(f, 2)).to.equal(Reason.NotBuy);
      expect(await reasonOf(f, 3)).to.equal(Reason.OK);
    });

    it("completed before programStart or after endProgram → OutsideProgram", async () => {
      const f = await loadFixture(checksFixture);
      // programStart is inclusive: the first second of the program is inside.
      await put(f, 1, { completedAt: f.start - 1 });
      await put(f, 2, { completedAt: f.start });
      expect(await reasonOf(f, 1)).to.equal(Reason.OutsideProgram);
      expect(await reasonOf(f, 2)).to.equal(Reason.NotJoined); // past OutsideProgram

      // Payments completed before the end stay claimable; later ones do not.
      await f.vault.connect(f.safe).endProgram();
      const endedAt = Number(await f.vault.endedAt());
      await time.increase(100);
      await put(f, 3, { completedAt: endedAt }); // the last second is inside
      await put(f, 4, { completedAt: endedAt + 1 });
      await put(f, 5); // completed 15 days before the end
      expect(await reasonOf(f, 3)).to.equal(Reason.OnHold); // past OutsideProgram
      expect(await reasonOf(f, 4)).to.equal(Reason.OutsideProgram);
      expect(await reasonOf(f, 5)).to.equal(Reason.OK);
    });

    it("not joined / completed before join / within 7 days for non-launch-list → NotJoined; launch-list merchant has no wait", async () => {
      const f = await loadFixture(checksFixture);

      // merchant2 never joined.
      await put(f, 1, { user: f.merchant2.address });
      expect(await reasonOf(f, 1)).to.equal(Reason.NotJoined);

      // merchant joined at `joined`, just before the program started: its
      // wait counts from programStart, so 7 days after that is the first
      // good second.
      expect(f.joined).to.be.lt(f.start);
      const clock = Math.max(f.joined, f.start);
      await put(f, 2, { completedAt: clock + 7 * DAY - 1 });
      await put(f, 3, { completedAt: clock + 7 * DAY });
      expect(await reasonOf(f, 2)).to.equal(Reason.NotJoined);
      expect(await reasonOf(f, 3)).to.equal(Reason.OK);

      // merchant2 joins now. A payment completed before that is not eligible.
      await f.vault.connect(f.merchant2).join();
      const joined2 = Number(await f.vault.joinedAt(f.merchant2.address));
      await put(f, 4, { user: f.merchant2.address, completedAt: joined2 - 1 });
      expect(await reasonOf(f, 4)).to.equal(Reason.NotJoined);

      // A payment completed at the moment of joining: not on the launch list,
      // it waits out the 7 days; on the launch list there is no wait.
      await put(f, 5, { user: f.merchant2.address, completedAt: joined2 });
      expect(await reasonOf(f, 5)).to.equal(Reason.NotJoined);
      await f.vault.connect(f.safe).setLaunchList([f.merchant2.address], true);
      expect(await reasonOf(f, 5)).to.equal(Reason.OnHold); // past NotJoined
      await time.increaseTo(joined2 + HOLD + 5);
      expect(await reasonOf(f, 5)).to.equal(Reason.OK);
      // ...but still not for a payment from before the join.
      expect(await reasonOf(f, 4)).to.equal(Reason.NotJoined);
    });

    it("9.99 USDC and 300.000001 USDC → AmountOutOfRange; 10 and 300 USDC → OK", async () => {
      const f = await loadFixture(checksFixture);
      const cases: [bigint, bigint][] = [
        [0n, Reason.AmountOutOfRange],
        [9_999_999n, Reason.AmountOutOfRange],
        [10_000_000n, Reason.OK],
        [300_000_000n, Reason.OK],
        [300_000_001n, Reason.AmountOutOfRange],
      ];
      let id = 1;
      for (const [amount, expected] of cases) {
        await put(f, id, { amount });
        expect(await reasonOf(f, id), `amount ${amount}`).to.equal(expected);
        id++;
      }
    });

    it("an absurd amount (2^255) → AmountOutOfRange with earned 0, not a panic; the claim is refused for the same reason", async () => {
      const f = await loadFixture(checksFixture);
      // What a Diamond with another order layout could answer as the amount.
      await put(f, 1, { amount: 2n ** 255n });
      // From 2 bps up, amount * rate does not fit in a uint256.
      const rates: [number, string[]][] = [
        [10, []],
        [100, f.rates.proof(f.merchant.address, f.day, 100)],
        [65_535, []],
      ];
      for (const [rate, proof] of rates) {
        const r = await check(f, 1, rate, proof);
        expect(r.reason, `rate ${rate}`).to.equal(Reason.AmountOutOfRange);
        expect(r.merchant, `rate ${rate}`).to.equal(f.merchant.address);
        expect(r.earned, `rate ${rate}`).to.equal(0n);
        expect(r.unlockAt, `rate ${rate}`).to.equal(BigInt(f.completed + HOLD));
      }
      // A claim checks before it multiplies: it gives the reason too.
      await expect(claimOne(f, 1))
        .to.be.revertedWithCustomError(f.vault, "NotClaimable")
        .withArgs(1, Reason.AmountOutOfRange);
      expect(await f.vault.paid(1)).to.equal(false);
    });

    it("earned is left at 0 only where amount × rate could overflow: any amount below that still reports it", async () => {
      const f = await loadFixture(checksFixture);
      // Out of range but sane: what it would have earned is still reported.
      await put(f, 1, { amount: 5_000_000n });
      await put(f, 2, { amount: 500_000_000n });
      const sane: [number, bigint][] = [
        [1, 5_000n],
        [2, 500_000n],
      ];
      for (const [id, earned] of sane) {
        const r = await check(f, id);
        expect(r.reason, `order ${id}`).to.equal(Reason.AmountOutOfRange);
        expect(r.earned, `order ${id}`).to.equal(earned);
      }

      // The largest amount whose product fits at the highest rate a uint16
      // can hold: (2^256 - 1) / 65535, which divides exactly. At that rate
      // one more would overflow.
      const most = (2n ** 256n - 1n) / 65_535n;
      expect(most * 65_535n).to.equal(2n ** 256n - 1n);
      await put(f, 3, { amount: most });
      await put(f, 4, { amount: most + 1n });
      expect((await check(f, 3, 65_535)).earned).to.equal((most * 65_535n) / 10_000n);
      expect((await check(f, 3, 10)).earned).to.equal((most * 10n) / 10_000n);
      const over = await check(f, 4, 65_535);
      expect(over.reason).to.equal(Reason.AmountOutOfRange);
      expect(over.merchant).to.equal(f.merchant.address);
      expect(over.earned).to.equal(0n);
    });

    it("BRL order for an ARS merchant, or ARS switched off → CountryOff", async () => {
      const f = await loadFixture(checksFixture);
      await put(f, 1, { currency: BRL });
      expect(await reasonOf(f, 1)).to.equal(Reason.CountryOff);
      // Switching BRL on does not help: it is not this merchant's currency.
      await f.vault.connect(f.safe).setCountry(BRL, true);
      expect(await reasonOf(f, 1)).to.equal(Reason.CountryOff);

      await put(f, 2);
      expect(await reasonOf(f, 2)).to.equal(Reason.OK);
      await f.vault.connect(f.safe).setCountry(ARS, false);
      expect(await reasonOf(f, 2)).to.equal(Reason.CountryOff);
      await f.vault.connect(f.safe).setCountry(ARS, true);
      expect(await reasonOf(f, 2)).to.equal(Reason.OK);
    });

    it("voided → Voided, also after the hold; restoreOrder → OK", async () => {
      const f = await loadFixture(checksFixture);
      // Completed 13 days ago: one day of its hold is left, so it can still
      // be voided.
      const completed = (await time.latest()) - 13 * DAY;
      await put(f, 1, { completedAt: completed });
      expect(await reasonOf(f, 1)).to.equal(Reason.OnHold);

      await expect(f.vault.connect(f.fraud).voidOrder(1))
        .to.emit(f.vault, "OrderVoided")
        .withArgs(1, f.merchant.address);
      expect(await f.vault.voided(1)).to.equal(true);
      expect(await reasonOf(f, 1)).to.equal(Reason.Voided);
      // Still Voided once the hold is over, until the owner restores it.
      await time.increaseTo(completed + HOLD + HOUR);
      expect(await reasonOf(f, 1)).to.equal(Reason.Voided);

      await expect(f.vault.connect(f.safe).restoreOrder(1))
        .to.emit(f.vault, "OrderRestored")
        .withArgs(1);
      expect(await f.vault.voided(1)).to.equal(false);
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);
    });

    it("voidOrder after paid reverts AlreadyPaid; cashbackOf then reports AlreadyPaid", async () => {
      const f = await loadFixture(checksFixture);
      // 100 USDC at the base rate earns exactly MIN_CLAIM (0.10 USDC).
      await put(f, 1, { amount: 100e6 });
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);

      await f.vault
        .connect(f.merchant)
        .claim([{ orderId: 1, rateBps: 10, proof: [] }], f.merchant.address);
      expect(await f.vault.paid(1)).to.equal(true);

      // Paid money cannot be taken back by voiding the order. AlreadyPaid is
      // checked first, before the hold (which is over for this order too).
      await expect(f.vault.connect(f.fraud).voidOrder(1)).to.be.revertedWithCustomError(
        f.vault,
        "AlreadyPaid"
      );
      await expect(f.vault.connect(f.safe).voidOrder(1)).to.be.revertedWithCustomError(
        f.vault,
        "AlreadyPaid"
      );
      // Guardians cannot void at all (that is the fraud role's).
      await expect(f.vault.connect(f.guardian).voidOrder(1)).to.be.revertedWithCustomError(
        f.vault,
        "NotAuthorized"
      );
      expect(await f.vault.voided(1)).to.equal(false);
      expect(await reasonOf(f, 1)).to.equal(Reason.AlreadyPaid);
    });

    it("LP is merchant / is the proxy / is linked → LPLinked", async () => {
      const f = await loadFixture(checksFixture);
      // An unrelated LP is fine.
      await put(f, 1);
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);

      // The LP is the merchant itself.
      await put(f, 2, { lp: f.merchant.address });
      expect(await reasonOf(f, 2)).to.equal(Reason.LPLinked);

      // The order is placed by the merchant's proxy, and the proxy is the LP.
      const proxy = await proxyFor(f, f.merchant.address);
      await put(f, 3, { user: proxy });
      expect(await reasonOf(f, 3)).to.equal(Reason.OK);
      await put(f, 4, { user: proxy, lp: proxy });
      expect(await reasonOf(f, 4)).to.equal(Reason.LPLinked);

      // The LP is linked to the merchant's group.
      await put(f, 5, { lp: f.other.address });
      expect(await reasonOf(f, 5)).to.equal(Reason.OK);
      await f.vault.connect(f.fraud).linkAccounts([f.other.address], f.merchant.address);
      expect(await reasonOf(f, 5)).to.equal(Reason.LPLinked);
      // Linked through a common lead, with neither being the lead.
      await put(f, 6, { lp: f.gas.address });
      await f.vault.connect(f.fraud).linkAccounts([f.gas.address], f.merchant.address);
      expect(await reasonOf(f, 6)).to.equal(Reason.LPLinked);
      // Unlinking ends it.
      await f.vault.connect(f.safe).unlink(f.other.address);
      expect(await reasonOf(f, 5)).to.equal(Reason.OK);
    });

    it("order with no LP (acceptedMerchant = 0) is not payable (LPLinked)", async () => {
      const f = await loadFixture(checksFixture);
      // 100 USDC at the base rate: exactly MIN_CLAIM, so only the LP check stops it.
      await put(f, 1, { amount: 100e6, lp: ZERO });
      expect(await reasonOf(f, 1)).to.equal(Reason.LPLinked);
      await expect(
        f.vault
          .connect(f.merchant)
          .claim([{ orderId: 1, rateBps: 10, proof: [] }], f.merchant.address)
      )
        .to.be.revertedWithCustomError(f.vault, "NotClaimable")
        .withArgs(1, Reason.LPLinked);
      expect(await f.vault.paid(1)).to.equal(false);

      // The control: the same order with a real LP pays.
      await f.diamond.setLP(1, f.lp.address);
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);
    });

    it("frozen, unregistered, blocked, or group lead blocked → MerchantNotEligible; unfreeze → OK", async () => {
      const f = await loadFixture(checksFixture);
      await put(f, 1);
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);

      // Frozen after earning: cannot claim while frozen...
      await f.payqr.setMerchant(f.merchant.address, true, true, ARS);
      expect(await reasonOf(f, 1)).to.equal(Reason.MerchantNotEligible);
      // ...and can again after the unfreeze, still inside the window.
      await f.payqr.setMerchant(f.merchant.address, true, false, ARS);
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);

      // Not registered (currency kept, so the country check passes first).
      await f.payqr.setMerchant(f.merchant.address, false, false, ARS);
      expect(await reasonOf(f, 1)).to.equal(Reason.MerchantNotEligible);
      await f.payqr.setMerchant(f.merchant.address, true, false, ARS);

      // Blocked itself.
      await f.vault.connect(f.fraud).blockWallet(f.merchant.address);
      expect(await reasonOf(f, 1)).to.equal(Reason.MerchantNotEligible);
      await f.vault.connect(f.safe).unblockWallet(f.merchant.address);
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);

      // The lead of its group is blocked.
      await f.vault.connect(f.fraud).linkAccounts([f.merchant.address], f.other.address);
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);
      await f.vault.connect(f.guardian).blockWallet(f.other.address);
      expect(await reasonOf(f, 1)).to.equal(Reason.MerchantNotEligible);
      await f.vault.connect(f.safe).unblockWallet(f.other.address);
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);
    });

    it("an unregistered merchant as the real integrator reports it (currency 0) → CountryOff, never OK", async () => {
      const f = await loadFixture(checksFixture);
      await put(f, 1);
      await f.payqr.setMerchant(f.merchant.address, false, false, ethers.ZeroHash);
      // The country check comes before the eligibility one: first failure wins.
      expect(await reasonOf(f, 1)).to.equal(Reason.CountryOff);
    });

    it("before 14 days → OnHold; after 44 days → Expired", async () => {
      const f = await loadFixture(checksFixture);
      const now = await time.latest();
      // 13 days old: held. 15 days old (the fixture's own order): payable.
      await put(f, 1, { completedAt: now - 13 * DAY });
      await put(f, 2);
      expect(await reasonOf(f, 1)).to.equal(Reason.OnHold);
      expect(await reasonOf(f, 2)).to.equal(Reason.OK);
      const held = await check(f, 1);
      expect(held.unlockAt).to.equal(BigInt(now - 13 * DAY + HOLD));

      // 44 days after completion the claim window is over.
      await time.increaseTo(f.completed + HOLD + CLAIM_WINDOW + 10);
      expect(await reasonOf(f, 2)).to.equal(Reason.Expired);
      // Expired still reports what it would have earned and when it unlocked.
      const r = await check(f, 2);
      expect(r.earned).to.equal(50_000n);
      expect(r.unlockAt).to.equal(BigInt(f.completed + HOLD));
    });

    it("the hold and the claim window end on the exact second", async () => {
      const f = await loadFixture(checksFixture);
      const now = await time.latest();
      const completed = now - 5 * DAY;
      const unlock = completed + HOLD;
      const expiry = unlock + CLAIM_WINDOW;
      await put(f, 1, { completedAt: completed });

      // Reads the verdict as of the block just mined at `t`.
      const at = async (t: number) => {
        await time.increaseTo(t);
        const blockTag = await ethers.provider.getBlockNumber();
        return (await f.vault.cashbackOf.staticCall(1, 10, [], { blockTag })).reason;
      };
      expect(await at(unlock - 1)).to.equal(Reason.OnHold);
      expect(await at(unlock)).to.equal(Reason.OK); // now == completed + HOLD
      expect(await at(expiry)).to.equal(Reason.OK); // now == the last good second
      expect(await at(expiry + 1)).to.equal(Reason.Expired);
    });

    it("rate 80 without proof → BadRate; with proof → OK", async () => {
      const f = await loadFixture(checksFixture);
      await put(f, 1);
      const proof = f.rates.proof(f.merchant.address, f.day, 80);
      expect(await reasonOf(f, 1, 80, [])).to.equal(Reason.BadRate);
      expect(await reasonOf(f, 1, 80, proof)).to.equal(Reason.OK);

      // A proof only works for its own rate, and its own merchant.
      expect(await reasonOf(f, 1, 90, proof)).to.equal(Reason.BadRate);
      expect(await reasonOf(f, 1, 100, proof)).to.equal(Reason.BadRate);
      const other = f.rates.proof(f.merchant2.address, f.day, 80);
      expect(await reasonOf(f, 1, 80, other)).to.equal(Reason.BadRate);
      // Outside 10..100 is never valid; the base rate needs no proof.
      expect(await reasonOf(f, 1, 9)).to.equal(Reason.BadRate);
      expect(await reasonOf(f, 1, 101)).to.equal(Reason.BadRate);
      expect(await reasonOf(f, 1, 10)).to.equal(Reason.OK);
    });

    it("the rate is the one for the day the payment completed, to the second", async () => {
      const f = await loadFixture(checksFixture);
      const proof = f.rates.proof(f.merchant.address, f.day, 80);
      // First second of `day`: its rate applies. Last second of the day
      // before: it does not (that day has no root).
      await put(f, 1, { completedAt: f.day * DAY });
      await put(f, 2, { completedAt: f.day * DAY - 1 });
      expect(await reasonOf(f, 1, 80, proof)).to.equal(Reason.OK);
      expect(await reasonOf(f, 2, 80, proof)).to.equal(Reason.BadRate);
      // The base rate is available on any day.
      expect(await reasonOf(f, 2, 10)).to.equal(Reason.OK);
    });

    it("checks run in enum order: the first failure wins", async () => {
      const f = await loadFixture(checksFixture);
      const proxy = await proxyFor(f, f.merchant.address);
      // A SELL of 5 USDC in the wrong currency, voided, with a linked LP and
      // then a blocked one, from a frozen merchant, at a rate never posted:
      // every check fails, in turn. It is voided ahead of time, before the
      // Diamond knows it (its hold is over by the time it is written, and a
      // void after the hold is refused).
      await f.vault.connect(f.fraud).voidOrder(1);
      await put(f, 1, {
        orderType: SELL,
        amount: 5e6,
        currency: BRL,
        user: proxy,
        lp: proxy,
        completedAt: f.completed,
      });
      await f.payqr.setMerchant(f.merchant.address, true, true, ARS);
      expect(await reasonOf(f, 1, 55)).to.equal(Reason.NotBuy);
      await f.diamond.setOrder(
        1,
        5e6,
        f.completed,
        proxy,
        COMPLETED,
        BUY,
        BRL,
        await f.payqr.getAddress()
      );
      expect(await reasonOf(f, 1, 55)).to.equal(Reason.AmountOutOfRange);
      await f.diamond.setOrder(
        1,
        50e6,
        f.completed,
        proxy,
        COMPLETED,
        BUY,
        BRL,
        await f.payqr.getAddress()
      );
      expect(await reasonOf(f, 1, 55)).to.equal(Reason.CountryOff);
      await f.diamond.setOrder(
        1,
        50e6,
        f.completed,
        proxy,
        COMPLETED,
        BUY,
        ARS,
        await f.payqr.getAddress()
      );
      expect(await reasonOf(f, 1, 55)).to.equal(Reason.Voided);
      await f.vault.connect(f.safe).restoreOrder(1);
      expect(await reasonOf(f, 1, 55)).to.equal(Reason.LPLinked);
      await f.vault.connect(f.fraud).blockWallet(f.lp.address);
      await f.diamond.setLP(1, f.lp.address);
      expect(await reasonOf(f, 1, 55)).to.equal(Reason.LPBlocked);
      await f.vault.connect(f.safe).unblockWallet(f.lp.address);
      expect(await reasonOf(f, 1, 55)).to.equal(Reason.MerchantNotEligible);
      await f.payqr.setMerchant(f.merchant.address, true, false, ARS);
      expect(await reasonOf(f, 1, 55)).to.equal(Reason.BadRate);
      expect(await reasonOf(f, 1, 10)).to.equal(Reason.OK);
    });

    it("a real proxy order resolves to its owner, and keeps paying whatever later happens to the Diamond config", async () => {
      const f = await loadFixture(checksFixture);
      const p = await f.payqr.getAddress();
      const impl = await f.proxyImpl.getAddress();
      const coder = ethers.AbiCoder.defaultAbiCoder();
      const proxy = await proxyFor(f, f.merchant.address);
      // 100 USDC at the base rate: exactly MIN_CLAIM, so each is a claim.
      for (let id = 1; id <= 4; id++) {
        await put(f, id, { user: proxy, amount: 100e6 });
      }
      // One still in its hold, to void.
      await put(f, 9, {
        user: proxy,
        completedAt: (await time.latest()) - DAY,
      });

      // proxyImpl was read once, at deploy: after that no change to the
      // config, not even a broken one, changes who a link order pays.
      const changes: [string, () => Promise<unknown>][] = [
        ["unreadable", () => f.diamond.setConfigBroken(true)],
        [
          "a 6-word layout",
          () =>
            f.diamond.setRawIntegratorConfig(
              p,
              coder.encode(
                ["bool", "bool", "bool", "uint256", "address", "uint256"],
                [true, false, true, 7, impl, 0]
              )
            ),
        ],
        ["proxyImpl cleared", () => f.diamond.setIntegratorConfig(p, true, ZERO)],
        ["inactive", () => f.diamond.setIntegratorConfig(p, false, impl)],
      ];
      let id = 1;
      for (const [what, change] of changes) {
        await f.diamond.setConfigBroken(false);
        await change();
        const r = await check(f, id);
        expect(r.reason, what).to.equal(Reason.OK);
        expect(r.merchant, what).to.equal(f.merchant.address);
        expect(await f.vault.merchantOf(id), what).to.equal(f.merchant.address);
        await expect(claimOne(f, id), what).to.changeTokenBalance(f.usdc, f.merchant, 90_000n);
        id++;
      }

      // Voiding reads no config either, and still names the owner.
      await f.diamond.setConfigBroken(true);
      await expect(f.vault.connect(f.fraud).voidOrder(9))
        .to.emit(f.vault, "OrderVoided")
        .withArgs(9, f.merchant.address);
      // An order from a plain wallet is untouched.
      await put(f, 10, { amount: 100e6 });
      expect(await reasonOf(f, 10)).to.equal(Reason.OK);
    });
  });

  describe("merchantOf", () => {
    it("own wallet; real proxy → owner; FakeProxy → itself; other integrator → 0", async () => {
      const f = await loadFixture(checksFixture);
      await put(f, 1);
      expect(await f.vault.merchantOf(1)).to.equal(f.merchant.address);

      const proxy = await proxyFor(f, f.merchant.address);
      await put(f, 2, { user: proxy });
      expect(await f.vault.merchantOf(2)).to.equal(f.merchant.address);

      const fake = await ethers.deployContract("MockFakeProxy", [
        f.merchant.address,
        await f.payqr.getAddress(),
      ]);
      await put(f, 3, { user: await fake.getAddress() });
      expect(await f.vault.merchantOf(3)).to.equal(await fake.getAddress());

      await put(f, 4, { integrator: f.other.address });
      expect(await f.vault.merchantOf(4)).to.equal(ZERO);
      expect(await f.vault.merchantOf(999)).to.equal(ZERO); // unknown id
    });

    it("a user contract without integrator() resolves to itself (NotJoined)", async () => {
      const f = await loadFixture(checksFixture);
      const user = await f.usdc.getAddress();
      await put(f, 1, { user });
      expect(await f.vault.merchantOf(1)).to.equal(user);
      const r = await check(f, 1);
      expect(r.merchant).to.equal(user);
      expect(r.reason).to.equal(Reason.NotJoined);
    });

    it("a real clone whose integrator() or owner() answers bits above the address resolves to itself, and the owner's claim does not pay", async () => {
      const f = await loadFixture(deployCashbackFixture);
      const integrator = await f.payqr.getAddress();
      // proxyImpl is read at deploy, so this vault is built on the dirty impl.
      const impl = await ethers.deployContract("MockDirtyProxyImpl");
      await f.diamond.setIntegratorConfig(integrator, true, await impl.getAddress());
      const start = (await time.latest()) + HOUR;
      const vault = await ethers.deployContract("CashbackVault", [
        await f.diamond.getAddress(),
        await f.usdc.getAddress(),
        integrator,
        f.safe.address,
        f.gas.address,
        start,
      ]);
      await vault.connect(f.safe).setCountry(ARS, true);
      await vault.connect(f.safe).setLaunchList([f.merchant.address], true);
      await f.usdc.mint(await vault.getAddress(), 10_000_000n);
      await time.increaseTo(start);
      await vault.connect(f.merchant).join();

      const cloneAddr = await f.payqr.deployProxy.staticCall(
        await impl.getAddress(),
        f.merchant.address
      );
      await f.payqr.deployProxy(await impl.getAddress(), f.merchant.address);
      const clone = await ethers.getContractAt("MockDirtyProxyImpl", cloneAddr);
      // 100 USDC at the base rate: exactly MIN_CLAIM.
      const completed = (await time.latest()) + DAY;
      for (const id of [1, 2]) {
        await makeOrder(f, id, {
          amount: 100e6,
          completedAt: completed,
          user: cloneAddr,
        });
      }
      await time.increaseTo(completed + HOLD + HOUR);
      const claim = (id: number) =>
        vault
          .connect(f.merchant)
          .claim([{ orderId: id, rateBps: 10, proof: [] }], f.merchant.address);

      // Clean answers: the clone is the merchant's, and its order pays.
      expect((await vault.cashbackOf(1, 10, [])).merchant).to.equal(f.merchant.address);
      await expect(claim(1)).to.changeTokenBalance(f.usdc, f.merchant, 90_000n);

      // Truncating such a word would give back the right address: it must
      // be refused whole, so the clone stands for itself (never joined).
      const upper96 = ethers.MaxUint256 ^ ((1n << 160n) - 1n);
      for (const [which, mask, what] of [
        [1, upper96, "integrator(), upper 96 bits"],
        [1, 1n << 160n, "integrator(), bit 160"],
        [2, upper96, "owner(), upper 96 bits"],
        [2, 1n << 160n, "owner(), bit 160"],
      ] as const) {
        await clone.setDirty(which, mask);
        const r = await vault.cashbackOf(2, 10, []);
        expect(r.reason, what).to.equal(Reason.NotJoined);
        expect(r.merchant, what).to.equal(cloneAddr);
        expect(await vault.merchantOf(2), what).to.equal(cloneAddr);
        await expect(claim(2), what)
          .to.be.revertedWithCustomError(vault, "NotClaimable")
          .withArgs(2, Reason.NotJoined);
      }

      // Clean again: the same order pays its owner.
      await clone.setDirty(0, 0);
      await expect(claim(2)).to.changeTokenBalance(f.usdc, f.merchant, 90_000n);
    });

    // A dry run costs about 108k when both guards hold: 21k for the call,
    // 45k-50k for the one probe the mock is allowed, and the vault's own
    // reads. Each removed guard costs far more than the headroom left here:
    // with all gas forwarded a burner leaves only 1/64 behind, so the call
    // needs 64 times what is left to run (several hundred thousand), and
    // without the 32-byte check the 128 kB answer passes `integrator()`, so
    // `owner()` is probed too (and both answers are copied, if copied whole).
    const PROBE_CEILING = 130_000n;

    for (const name of ["MockOwnerBurner", "MockIntegratorBurner", "MockIntegratorBomb"]) {
      it(`probe guards: ${name} resolves to itself (NotJoined) for under ${PROBE_CEILING} gas`, async () => {
        const f = await loadFixture(checksFixture);
        const integrator = await f.payqr.getAddress();
        const mock = await ethers.deployContract(
          name,
          name === "MockIntegratorBurner" ? [] : [integrator]
        );
        const user = await mock.getAddress();
        const probeSelector = ethers.id("integrator()").slice(0, 10);
        if (name === "MockOwnerBurner") {
          // It gets past the first probe, so the burning owner() is reached.
          const ret = await ethers.provider.call({
            to: user,
            data: probeSelector,
          });
          expect(BigInt(ret)).to.equal(BigInt(integrator));
        }
        if (name === "MockIntegratorBomb") {
          // Within the probe's 50k (plus the 21k of a plain call) it answers
          // in full, the integrator first: it does not just run out of gas.
          const ret = await ethers.provider.call({
            to: user,
            data: probeSelector,
            gasLimit: 21_100 + 50_000,
          });
          expect(ethers.dataLength(ret)).to.equal(128_000);
          expect(BigInt(ethers.dataSlice(ret, 0, 32))).to.equal(BigInt(integrator));
        }

        await put(f, 1, { user });
        const gas = await f.vault.cashbackOf.estimateGas(1, 10, []);
        expect(gas).to.be.lt(PROBE_CEILING);
        expect(await f.vault.merchantOf(1)).to.equal(user);
        const r = await check(f, 1);
        expect(r.merchant).to.equal(user);
        expect(r.reason).to.equal(Reason.NotJoined);
      });
    }

    it("a claim with too little gas left for the proxy probe reverts NotEnoughGas and pays nothing", async () => {
      const f = await loadFixture(checksFixture);
      const proxy = await proxyFor(f, f.merchant.address);
      await put(f, 1, { user: proxy, amount: 100e6 });
      const items = [{ orderId: 1, rateBps: 10, proof: [] as string[] }];
      const claimer = f.vault.connect(f.merchant);
      /** The custom error a dry run reverts with at `gasLimit`, "ok" if it passes, else null. */
      const errorAt = async (gasLimit: bigint) => {
        try {
          await claimer.claim.staticCall(items, f.merchant.address, {
            gasLimit,
          });
          return "ok";
        } catch (e) {
          let data = (e as { data?: unknown }).data;
          if (typeof data === "object" && data !== null) {
            data = (data as { data?: unknown }).data;
          }
          if (typeof data !== "string" || data === "0x") return null;
          return f.vault.interface.parseError(data)?.name ?? null;
        }
      };
      // Gas is deterministic: scan for a limit that reaches the probe with
      // less than it needs. Steps of 5k are well inside the ~55k-wide band.
      let found = 0n;
      for (let g = 30_000n; g <= 500_000n && found === 0n; g += 5_000n) {
        const name = await errorAt(g);
        if (name === "ok") break;
        if (name === "NotEnoughGas") found = g;
      }
      expect(found, "no gas limit gave NotEnoughGas").to.be.gt(0n);
      // Mined with that limit, the claim reverts the same way.
      await expect(
        claimer.claim(items, f.merchant.address, { gasLimit: found })
      ).to.be.revertedWithCustomError(f.vault, "NotEnoughGas");
      expect(await f.vault.paid(1)).to.equal(false);
      // With enough gas the same claim pays the proxy's owner.
      await expect(claimer.claim(items, f.merchant.address)).to.changeTokenBalance(
        f.usdc,
        f.merchant,
        90_000n
      );
    });
  });

  describe("a payment-link (proxy) order, end to end", () => {
    it("the owner claims it to the address it picks; counters go to the owner's group; anyone else gets NotYourOrder", async () => {
      const f = await loadFixture(checksFixture);
      const M = f.merchant.address;
      const proxy = await proxyFor(f, M);
      // M is a member of a group whose root is a plain address.
      const R = ethers.Wallet.createRandom().address;
      await f.vault.connect(f.fraud).linkAccounts([M], R);
      await put(f, 1, { user: proxy }); // 50 USDC
      // The posted rate is the owner's: leaves name merchants, never proxies.
      const items = [{ orderId: 1, rateBps: 80, proof: f.rates.proof(M, f.day, 80) }];

      await expect(f.vault.connect(f.merchant2).claim(items, f.merchant2.address))
        .to.be.revertedWithCustomError(f.vault, "NotYourOrder")
        .withArgs(1);
      await expect(f.vault.connect(f.other).claim(items, f.other.address))
        .to.be.revertedWithCustomError(f.vault, "NotYourOrder")
        .withArgs(1);
      expect(await f.vault.paid(1)).to.equal(false);

      const tx = f.vault.connect(f.merchant).claim(items, f.other.address);
      await expect(tx).to.changeTokenBalances(
        f.usdc,
        [f.other, f.gas, f.merchant],
        [390_000n, 10_000n, 0n]
      );
      await expect(tx).to.emit(f.vault, "CashbackPaid").withArgs(1, M, 80, 400_000n, 400_000n);
      await expect(tx).to.emit(f.vault, "Claimed").withArgs(M, f.other.address, 400_000n, 10_000n);
      // Booked under the owner's group key, never the owner or the proxy.
      const c = new Date(f.completed * 1000);
      const month = c.getUTCFullYear() * 12 + c.getUTCMonth();
      expect(await f.vault.spentDay(R, f.day)).to.equal(400_000n);
      expect(await f.vault.spentMonth(R, month)).to.equal(400_000n);
      expect(await f.vault.spentDay(M, f.day)).to.equal(0n);
      expect(await f.vault.spentDay(proxy, f.day)).to.equal(0n);
    });

    it("an order placed by a FakeProxy is NotJoined: the owner it names is never paid", async () => {
      const f = await loadFixture(checksFixture);
      const fake = await ethers.deployContract("MockFakeProxy", [
        f.merchant.address,
        await f.payqr.getAddress(),
      ]);
      await put(f, 1, { user: await fake.getAddress(), amount: 100e6 });
      const r = await check(f, 1);
      expect(r.merchant).to.equal(await fake.getAddress());
      expect(r.reason).to.equal(Reason.NotJoined);
      await expect(claimOne(f, 1))
        .to.be.revertedWithCustomError(f.vault, "NotClaimable")
        .withArgs(1, Reason.NotJoined);
    });
  });

  describe("a block covers the whole group", () => {
    it("blocking a linked account (S) stops the merchant (M) in the same group; unblocking frees it", async () => {
      const f = await loadFixture(checksFixture);
      const M = f.merchant.address;
      const S = f.other.address;
      const R = f.gas.address;
      await put(f, 1);
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);

      // M and S are linked under the root R; only S is blocked.
      await f.vault.connect(f.fraud).linkAccounts([M, S], R);
      expect(await f.vault.groupKey(M)).to.equal(R);
      expect(await f.vault.groupKey(S)).to.equal(R);
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);
      await f.vault.connect(f.fraud).blockWallet(S);
      expect(await f.vault.blocked(M)).to.equal(false);
      expect(await reasonOf(f, 1)).to.equal(Reason.MerchantNotEligible);

      await f.vault.connect(f.safe).unblockWallet(S);
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);
    });

    it("linking an already-blocked wallet into M's group stops M; the owner unlinking it frees M", async () => {
      const f = await loadFixture(checksFixture);
      const M = f.merchant.address;
      const S = f.other.address;
      await put(f, 1);

      // S is blocked on its own: that does not touch M while they are apart.
      await f.vault.connect(f.guardian).blockWallet(S);
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);

      // A role holder attaches the blocked S to M's group.
      await f.vault.connect(f.fraud).linkAccounts([S], M);
      expect(await reasonOf(f, 1)).to.equal(Reason.MerchantNotEligible);

      // The owner unlinks S: M is free again, and S is still blocked itself.
      await f.vault.connect(f.safe).unlink(S);
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);
      expect(await f.vault.blocked(S)).to.equal(true);
    });

    it("blocking M itself, or the root R, still stops M", async () => {
      const f = await loadFixture(checksFixture);
      const M = f.merchant.address;
      const R = f.gas.address;
      await put(f, 1);

      // M on its own.
      await f.vault.connect(f.fraud).blockWallet(M);
      expect(await reasonOf(f, 1)).to.equal(Reason.MerchantNotEligible);
      await f.vault.connect(f.safe).unblockWallet(M);
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);

      // M as a member of R's group: blocking M, or blocking R, stops it.
      await f.vault.connect(f.fraud).linkAccounts([M], R);
      await f.vault.connect(f.fraud).blockWallet(M);
      expect(await reasonOf(f, 1)).to.equal(Reason.MerchantNotEligible);
      await f.vault.connect(f.safe).unblockWallet(M);
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);
      await f.vault.connect(f.fraud).blockWallet(R);
      expect(await reasonOf(f, 1)).to.equal(Reason.MerchantNotEligible);
      await f.vault.connect(f.safe).unblockWallet(R);
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);

      // R blocked first, M linked under it afterwards: still stopped; unlinking frees it.
      await f.vault.connect(f.safe).unlink(M);
      await f.vault.connect(f.fraud).blockWallet(R);
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);
      await f.vault.connect(f.fraud).linkAccounts([M], R);
      expect(await reasonOf(f, 1)).to.equal(Reason.MerchantNotEligible);
      await f.vault.connect(f.safe).unlink(M);
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);
    });
  });

  describe("a blocked LP: no order it completes pays, whichever merchant it served", () => {
    it("an unlinked LP that is blocked → LPBlocked for an outside merchant, and the claim reverts with it; unblocked, the order pays", async () => {
      const f = await loadFixture(checksFixture);
      const LP = f.other.address; // linked to nobody
      // 100 USDC at the base rate is exactly MIN_CLAIM: only the LP check stops it.
      await put(f, 1, { amount: 100e6, lp: LP });
      await put(f, 2, { amount: 100e6 }); // the same merchant, another LP
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);

      await f.vault.connect(f.fraud).blockWallet(LP);
      // The block sits in the LP's own group, not the merchant's.
      expect(await f.vault.blockedInGroup(LP)).to.equal(1n);
      expect(await f.vault.blockedInGroup(f.merchant.address)).to.equal(0n);
      const r = await check(f, 1);
      expect(r.reason).to.equal(Reason.LPBlocked);
      expect(r.merchant).to.equal(f.merchant.address);
      await expect(claimOne(f, 1))
        .to.be.revertedWithCustomError(f.vault, "NotClaimable")
        .withArgs(1, Reason.LPBlocked);
      expect(await f.vault.paid(1)).to.equal(false);
      // The merchant is not blocked: an order another LP completed still pays.
      expect(await reasonOf(f, 2)).to.equal(Reason.OK);

      // Once the owner unblocks the LP, the very same order pays.
      await f.vault.connect(f.safe).unblockWallet(LP);
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);
      await expect(claimOne(f, 1)).to.changeTokenBalance(f.usdc, f.merchant, 90_000n);
    });

    it("an LP linked into a group whose other account is blocked → LPBlocked for an outside merchant", async () => {
      const f = await loadFixture(checksFixture);
      const LP = f.other.address;
      const R = ethers.Wallet.createRandom().address;
      const S = ethers.Wallet.createRandom().address;
      await f.vault.connect(f.fraud).linkAccounts([LP, S], R);
      await put(f, 1, { lp: LP });
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);

      // A sibling of the LP is blocked; the LP itself is not.
      await f.vault.connect(f.guardian).blockWallet(S);
      expect(await f.vault.blocked(LP)).to.equal(false);
      expect(await reasonOf(f, 1)).to.equal(Reason.LPBlocked);
      await f.vault.connect(f.safe).unblockWallet(S);
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);

      // The same for a block on the group's root.
      await f.vault.connect(f.fraud).blockWallet(R);
      expect(await reasonOf(f, 1)).to.equal(Reason.LPBlocked);
      // Unlinked from that group, the LP is clear again.
      await f.vault.connect(f.safe).unlink(LP);
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);
    });

    it("an LP in the merchant's own group that is also blocked → LPLinked: that check comes first", async () => {
      const f = await loadFixture(checksFixture);
      const LP = f.other.address;
      await put(f, 1, { lp: LP });
      await put(f, 2); // the same merchant, an unrelated LP
      await f.vault.connect(f.fraud).linkAccounts([LP], f.merchant.address);
      expect(await reasonOf(f, 1)).to.equal(Reason.LPLinked);

      await f.vault.connect(f.fraud).blockWallet(LP);
      // The LP's group is the merchant's, and it now has a block: both
      // LPBlocked and MerchantNotEligible would apply, but LPLinked wins.
      expect(await f.vault.blockedInGroup(f.merchant.address)).to.equal(1n);
      expect(await reasonOf(f, 1)).to.equal(Reason.LPLinked);
      expect(await reasonOf(f, 2)).to.equal(Reason.MerchantNotEligible);
    });
  });

  describe("a PayQR freeze covers the whole group", () => {
    it("a frozen sibling stops the group; unfreezing it restores eligibility", async () => {
      const f = await loadFixture(checksFixture);
      const M = f.merchant.address;
      const S = f.merchant2.address;
      // The root is a plain address PayQR does not know: it reads as not frozen.
      const R = ethers.Wallet.createRandom().address;
      await put(f, 1, { amount: 100e6 }); // exactly MIN_CLAIM at the base rate
      await f.vault.connect(f.fraud).linkAccounts([M, S], R);
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);

      // PayQR freezes the sibling S; the vault reads it at claim time.
      await f.payqr.setMerchant(S, true, true, ARS);
      expect(await reasonOf(f, 1)).to.equal(Reason.MerchantNotEligible);
      await expect(claimOne(f, 1))
        .to.be.revertedWithCustomError(f.vault, "NotClaimable")
        .withArgs(1, Reason.MerchantNotEligible);
      expect(await f.vault.paid(1)).to.equal(false);

      // Unfrozen, the group is eligible again and the order pays.
      await f.payqr.setMerchant(S, true, false, ARS);
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);
      await expect(claimOne(f, 1)).to.changeTokenBalance(f.usdc, f.merchant, 90_000n);
    });

    it("a frozen root stops a member; a frozen member stops the root", async () => {
      const f = await loadFixture(checksFixture);
      const M = f.merchant.address;
      const R = f.merchant2.address; // registered with PayQR, never joined
      await put(f, 1);

      // M is a member under the root R: R's freeze stops M.
      await f.vault.connect(f.fraud).linkAccounts([M], R);
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);
      await f.payqr.setMerchant(R, true, true, ARS);
      expect(await reasonOf(f, 1)).to.equal(Reason.MerchantNotEligible);
      await f.payqr.setMerchant(R, true, false, ARS);
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);

      // The other way round: M is the root and R its member. R's freeze stops M.
      await f.vault.connect(f.safe).unlink(M);
      await f.vault.connect(f.fraud).linkAccounts([R], M);
      expect(await f.vault.groupKey(R)).to.equal(M);
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);
      await f.payqr.setMerchant(R, true, true, ARS);
      expect(await reasonOf(f, 1)).to.equal(Reason.MerchantNotEligible);

      // Unlinking the frozen account frees the group.
      await f.vault.connect(f.safe).unlink(R);
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);
    });
  });

  describe("PayQR is read only when a check gets to it", () => {
    // getMerchantInfo is read for the merchant at the CountryOff step, and
    // for the other accounts of its group at the MerchantNotEligible step
    // (for a member's order, its lead is one of those other accounts).
    // The mock's switch makes it revert for one account, as a PayQR that
    // cannot answer for it would: no reason before the step may change, and
    // an order that needs the read reverts (fails closed).

    /**
     * Orders of `merchant`, ids from `from` on, that fail at each check
     * before CountryOff, with the reason each must give.
     */
    async function earlyFailures(f: F, from: number) {
      // merchant joined just before programStart: its wait counts from there.
      const clock = Math.max(f.joined, f.start);
      const cases: [Partial<OrderOpts>, bigint][] = [
        [{ status: CANCELLED }, Reason.NotCompleted],
        [{ orderType: SELL }, Reason.NotBuy],
        [{ completedAt: f.start - 1 }, Reason.OutsideProgram],
        [{ completedAt: clock + 7 * DAY - 1 }, Reason.NotJoined],
        [{ amount: 9_999_999n }, Reason.AmountOutOfRange],
      ];
      const out: [number, bigint][] = [];
      for (const [o, reason] of cases) {
        const id = from + out.length;
        await put(f, id, o);
        out.push([id, reason]);
      }
      return out;
    }

    it("with the merchant's own getMerchantInfo reverting, an order that fails before CountryOff still gives its reason; one that gets to CountryOff reverts", async () => {
      const f = await loadFixture(checksFixture);
      const M = f.merchant.address;
      const early = await earlyFailures(f, 1);
      await put(f, 9, { amount: 100_000_000n }); // payable as it stands
      expect(await reasonOf(f, 9)).to.equal(Reason.OK);

      await f.payqr.setInfoReverts(M, true);
      for (const [id, reason] of early) {
        expect(await reasonOf(f, id), `order ${id}`).to.equal(reason);
      }
      // A claim stops on that reason too, not on the read.
      const notJoined = early.find(([, reason]) => reason === Reason.NotJoined);
      if (notJoined === undefined) throw new Error("no NotJoined order");
      await expect(claimOne(f, notJoined[0]))
        .to.be.revertedWithCustomError(f.vault, "NotClaimable")
        .withArgs(notJoined[0], Reason.NotJoined);
      // The payable order needs the read: it reverts.
      await expect(check(f, 9))
        .to.be.revertedWithCustomError(f.payqr, "MerchantInfoUnavailable")
        .withArgs(M);
    });

    it("with a group member's getMerchantInfo reverting, an order that fails at CountryOff, Voided, LPLinked or LPBlocked (or earlier) still gives its reason", async () => {
      const f = await loadFixture(checksFixture);
      const M = f.merchant.address;
      const S = ethers.Wallet.createRandom().address; // M's member
      const B = ethers.Wallet.createRandom().address; // an outside LP, blocked
      await f.vault.connect(f.fraud).linkAccounts([S], M);
      await f.vault.connect(f.fraud).blockWallet(B);
      const early = await earlyFailures(f, 1);
      // Voided ahead of time, before the Diamond knows it: its hold is over
      // by the time it is written, and a void after the hold is refused.
      await f.vault.connect(f.fraud).voidOrder(12);
      await put(f, 11, { currency: BRL });
      await put(f, 12);
      await put(f, 13, { lp: S }); // the LP is in M's group
      await put(f, 14, { lp: B });
      const later: [number, bigint][] = [
        [11, Reason.CountryOff],
        [12, Reason.Voided],
        [13, Reason.LPLinked],
        [14, Reason.LPBlocked],
      ];

      await f.payqr.setInfoReverts(S, true);
      for (const [id, reason] of [...early, ...later]) {
        expect(await reasonOf(f, id), `order ${id}`).to.equal(reason);
      }
      // A claim stops on that reason too, not on the read.
      await expect(claimOne(f, 14))
        .to.be.revertedWithCustomError(f.vault, "NotClaimable")
        .withArgs(14, Reason.LPBlocked);
    });

    it("an otherwise payable order of a group with a reverting member reverts, from cashbackOf and from claim; once PayQR answers, it pays", async () => {
      const f = await loadFixture(checksFixture);
      const M = f.merchant.address;
      const S = ethers.Wallet.createRandom().address; // M's member
      await f.vault.connect(f.fraud).linkAccounts([S], M);
      await put(f, 1, { amount: 100_000_000n }); // exactly MIN_CLAIM at the base rate
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);

      // The group's freeze cannot be read, so the order is not paid.
      await f.payqr.setInfoReverts(S, true);
      await expect(check(f, 1))
        .to.be.revertedWithCustomError(f.payqr, "MerchantInfoUnavailable")
        .withArgs(S);
      await expect(claimOne(f, 1))
        .to.be.revertedWithCustomError(f.payqr, "MerchantInfoUnavailable")
        .withArgs(S);
      expect(await f.vault.paid(1)).to.equal(false);

      await f.payqr.setInfoReverts(S, false);
      expect(await reasonOf(f, 1)).to.equal(Reason.OK);
      await expect(claimOne(f, 1)).to.changeTokenBalance(f.usdc, f.merchant, 90_000n);
    });

    it("with the lead's getMerchantInfo reverting, a member's order that fails at CountryOff, Voided, LPLinked (the LP is the lead) or LPBlocked (or earlier) still gives its reason, from cashbackOf and from claim; a payable one reverts", async () => {
      const f = await loadFixture(checksFixture);
      const M = f.merchant.address; // the member whose orders are checked
      const L = f.merchant2.address; // its lead: registered with PayQR, never joined
      const B = ethers.Wallet.createRandom().address; // an outside LP, blocked
      await f.vault.connect(f.fraud).linkAccounts([M], L);
      expect(await f.vault.groupKey(M)).to.equal(L);
      await f.vault.connect(f.fraud).blockWallet(B);
      const early = await earlyFailures(f, 1);
      // Voided ahead of time, before the Diamond knows it: its hold is over
      // by the time it is written, and a void after the hold is refused.
      await f.vault.connect(f.fraud).voidOrder(12);
      await put(f, 11, { currency: BRL });
      await put(f, 12);
      await put(f, 13, { lp: L }); // the LP is the member's own lead
      await put(f, 14, { lp: B });
      const later: [number, bigint][] = [
        [11, Reason.CountryOff],
        [12, Reason.Voided],
        [13, Reason.LPLinked],
        [14, Reason.LPBlocked],
      ];
      await put(f, 15, { amount: 100_000_000n }); // payable as it stands
      expect(await reasonOf(f, 15)).to.equal(Reason.OK);

      await f.payqr.setInfoReverts(L, true);
      for (const [id, reason] of [...early, ...later]) {
        expect(await reasonOf(f, id), `order ${id}`).to.equal(reason);
      }
      // A claim stops on that reason too, not on the lead's read.
      for (const [id, reason] of later) {
        await expect(claimOne(f, id), `order ${id}`)
          .to.be.revertedWithCustomError(f.vault, "NotClaimable")
          .withArgs(id, reason);
      }
      // The payable order needs the lead's read (is anyone in its group
      // frozen?): it reverts, and is not paid.
      await expect(check(f, 15))
        .to.be.revertedWithCustomError(f.payqr, "MerchantInfoUnavailable")
        .withArgs(L);
      await expect(claimOne(f, 15))
        .to.be.revertedWithCustomError(f.payqr, "MerchantInfoUnavailable")
        .withArgs(L);
      expect(await f.vault.paid(15)).to.equal(false);

      // Once PayQR answers for the lead again, it pays.
      await f.payqr.setInfoReverts(L, false);
      expect(await reasonOf(f, 15)).to.equal(Reason.OK);
      await expect(claimOne(f, 15)).to.changeTokenBalance(f.usdc, f.merchant, 90_000n);
    });
  });

  describe("a Diamond order read that reverts: nothing is paid", () => {
    // The mock's switches make getOrderIntegrator or getOrdersById revert for
    // every id, as a Diamond whose facet is broken or gone would. The vault
    // has nothing to fall back on: the revert comes through as it is, from
    // both views and from a claim.
    const reads: {
      read: string;
      error: string;
      set: (f: F, broken: boolean) => Promise<unknown>;
    }[] = [
      {
        read: "getOrderIntegrator",
        error: "OrderIntegratorUnavailable",
        set: (f, broken) => f.diamond.setIntegratorReadBroken(broken),
      },
      {
        read: "getOrdersById",
        error: "OrderUnavailable",
        set: (f, broken) => f.diamond.setOrderReadBroken(broken),
      },
    ];

    for (const r of reads) {
      it(`with ${r.read} reverting, cashbackOf, merchantOf and the claim of a payable order revert and nothing is paid; once it answers again, the same claim pays`, async () => {
        const f = await loadFixture(checksFixture);
        const M = f.merchant.address;
        // Both switches start off.
        expect(await f.diamond.integratorReadBroken()).to.equal(false);
        expect(await f.diamond.orderReadBroken()).to.equal(false);
        await put(f, 1, { amount: 100_000_000n }); // exactly MIN_CLAIM at the base rate
        expect(await reasonOf(f, 1)).to.equal(Reason.OK);
        expect(await f.vault.merchantOf(1)).to.equal(M);
        const holders = [await f.vault.getAddress(), M, f.gas.address];
        const balances = () => Promise.all(holders.map((a) => f.usdc.balanceOf(a)));
        const before = await balances();

        await r.set(f, true);
        // Neither view gives a verdict or an address to act on.
        await expect(check(f, 1)).to.be.revertedWithCustomError(f.diamond, r.error).withArgs(1);
        await expect(f.vault.merchantOf(1))
          .to.be.revertedWithCustomError(f.diamond, r.error)
          .withArgs(1);
        await expect(claimOne(f, 1)).to.be.revertedWithCustomError(f.diamond, r.error).withArgs(1);
        expect(await f.vault.paid(1)).to.equal(false);
        expect(await balances()).to.deep.equal(before);

        // With the switch off again, the very same claim pays.
        await r.set(f, false);
        expect(await reasonOf(f, 1)).to.equal(Reason.OK);
        await expect(claimOne(f, 1)).to.changeTokenBalances(
          f.usdc,
          [f.vault, f.merchant, f.gas],
          [-100_000n, 90_000n, 10_000n]
        );
        expect(await f.vault.paid(1)).to.equal(true);
      });
    }
  });

  describe("after endProgram, a window open at the end lasts at least 30 more days", () => {
    /** The verdict on order `id` at the base rate, in a block mined at `t`. */
    const reasonAt = async (f: F, id: number, t: number) => {
      await time.increaseTo(t);
      const blockTag = await ethers.provider.getBlockNumber();
      return (await f.vault.cashbackOf.staticCall(id, 10, [], { blockTag })).reason;
    };

    it("an order unlocked 25 days before the end is claimable until endedAt + 30 days, Expired one second later", async () => {
      const f = await loadFixture(checksFixture);
      await put(f, 1, { amount: 100e6 });
      await put(f, 2, { amount: 100e6 });
      const unlock = f.completed + HOLD;
      await time.setNextBlockTimestamp(unlock + 25 * DAY);
      await f.vault.connect(f.safe).endProgram();
      const endedAt = Number(await f.vault.endedAt());
      expect(endedAt).to.equal(unlock + 25 * DAY);

      // Its own window would close 5 days after the end; the end gives it 30.
      expect(await reasonAt(f, 1, unlock + CLAIM_WINDOW + 1)).to.equal(Reason.OK);
      await time.setNextBlockTimestamp(endedAt + CLAIM_WINDOW);
      await expect(claimOne(f, 1)).to.changeTokenBalance(f.usdc, f.merchant, 90_000n);
      expect(await time.latest()).to.equal(endedAt + CLAIM_WINDOW);
      expect(await reasonAt(f, 2, endedAt + CLAIM_WINDOW + 1)).to.equal(Reason.Expired);
      await expect(claimOne(f, 2))
        .to.be.revertedWithCustomError(f.vault, "NotClaimable")
        .withArgs(2, Reason.Expired);
    });

    it("an order whose window closed before the end stays Expired", async () => {
      const f = await loadFixture(checksFixture);
      await put(f, 1, { amount: 100e6 });
      const deadline = f.completed + HOLD + CLAIM_WINDOW;
      expect(await reasonAt(f, 1, deadline + 1)).to.equal(Reason.Expired);
      await time.setNextBlockTimestamp(deadline + DAY);
      await f.vault.connect(f.safe).endProgram();
      expect(await reasonAt(f, 1, deadline + 2 * DAY)).to.equal(Reason.Expired);
      expect(await reasonAt(f, 1, deadline + DAY + 10 * DAY)).to.equal(Reason.Expired);
    });

    it("an order whose window closes in the very second the program ends is extended too", async () => {
      const f = await loadFixture(checksFixture);
      await put(f, 1, { amount: 100e6 });
      const deadline = f.completed + HOLD + CLAIM_WINDOW;
      await time.setNextBlockTimestamp(deadline);
      await f.vault.connect(f.safe).endProgram();
      const endedAt = Number(await f.vault.endedAt());
      expect(endedAt).to.equal(deadline);

      // Still open at the end, so it lasts until endedAt + 30 days.
      expect(await reasonAt(f, 1, endedAt + 1)).to.equal(Reason.OK);
      expect(await reasonAt(f, 1, endedAt + CLAIM_WINDOW)).to.equal(Reason.OK);
      expect(await reasonAt(f, 1, endedAt + CLAIM_WINDOW + 1)).to.equal(Reason.Expired);
    });

    it("an order still in its hold at the end keeps its own unlock + 30 days", async () => {
      const f = await loadFixture(checksFixture);
      // Completed 5 days ago: it unlocks 9 days after the end.
      const completed = (await time.latest()) - 5 * DAY;
      await put(f, 1, { amount: 100e6, completedAt: completed });
      await f.vault.connect(f.safe).endProgram();
      const endedAt = Number(await f.vault.endedAt());
      const unlock = completed + HOLD;
      expect(unlock).to.be.gt(endedAt);

      expect(await reasonAt(f, 1, unlock - 1)).to.equal(Reason.OnHold);
      // Not cut short to endedAt + 30 days...
      expect(await reasonAt(f, 1, endedAt + CLAIM_WINDOW + 1)).to.equal(Reason.OK);
      // ...and not stretched past its own window either.
      expect(await reasonAt(f, 1, unlock + CLAIM_WINDOW)).to.equal(Reason.OK);
      expect(await reasonAt(f, 1, unlock + CLAIM_WINDOW + 1)).to.equal(Reason.Expired);
    });
  });

  describe("voidOrder / restoreOrder", () => {
    /** A completion time with one day of the 14-day hold left. */
    const inHold = async () => (await time.latest()) - 13 * DAY;

    it("FRAUD and the owner void; guardians, strangers and the bot cannot", async () => {
      const f = await loadFixture(checksFixture);
      const completed = await inHold();
      await put(f, 1, { completedAt: completed });
      for (const who of [f.guardian, f.other, f.bot]) {
        await expect(f.vault.connect(who).voidOrder(1)).to.be.revertedWithCustomError(
          f.vault,
          "NotAuthorized"
        );
      }
      expect(await f.vault.voided(1)).to.equal(false);

      for (const [id, who] of [
        [1, f.fraud],
        [2, f.safe],
      ] as const) {
        await put(f, id, { completedAt: completed });
        await f.vault.connect(who).voidOrder(id);
        expect(await f.vault.voided(id)).to.equal(true);
      }
    });

    it("voiding twice is harmless; an unknown order can be voided ahead of time", async () => {
      const f = await loadFixture(checksFixture);
      await put(f, 1, { completedAt: await inHold() });
      await f.vault.connect(f.fraud).voidOrder(1);
      await expect(f.vault.connect(f.fraud).voidOrder(1)).to.emit(f.vault, "OrderVoided");
      expect(await f.vault.voided(1)).to.equal(true);

      // Nothing on the Diamond yet: the merchant is unknown (0).
      await expect(f.vault.connect(f.fraud).voidOrder(777))
        .to.emit(f.vault, "OrderVoided")
        .withArgs(777, ZERO);
      expect(await f.vault.voided(777)).to.equal(true);
    });

    it("voids only before completion or during the hold: at completed + HOLD it reverts HoldOver", async () => {
      const f = await loadFixture(checksFixture);
      // Placed but not completed yet (completedTimestamp 0): allowed.
      await put(f, 1, { status: 1, completedAt: 0 });
      await expect(f.vault.connect(f.fraud).voidOrder(1))
        .to.emit(f.vault, "OrderVoided")
        .withArgs(1, f.merchant.address);

      // In the hold: allowed, and the order then reads Voided.
      const completed = await inHold();
      await put(f, 2, { completedAt: completed });
      await put(f, 3, { completedAt: completed });
      await put(f, 4, { completedAt: completed });
      await f.vault.connect(f.fraud).voidOrder(2);
      expect(await reasonOf(f, 2)).to.equal(Reason.Voided);

      // The last second of the hold is still inside it...
      await time.setNextBlockTimestamp(completed + HOLD - 1);
      await f.vault.connect(f.fraud).voidOrder(3);
      expect(await time.latest()).to.equal(completed + HOLD - 1);
      expect(await f.vault.voided(3)).to.equal(true);
      // ...and from completed + HOLD (the unlock) on, the hold is over.
      await time.setNextBlockTimestamp(completed + HOLD);
      await expect(f.vault.connect(f.fraud).voidOrder(4))
        .to.be.revertedWithCustomError(f.vault, "HoldOver")
        .withArgs(4);
      // The owner is held to the same window.
      await expect(f.vault.connect(f.safe).voidOrder(4))
        .to.be.revertedWithCustomError(f.vault, "HoldOver")
        .withArgs(4);
      expect(await f.vault.voided(4)).to.equal(false);
      // Not voided, it pays as normal once unlocked.
      await time.increase(HOUR);
      expect(await reasonOf(f, 4)).to.equal(Reason.OK);
    });

    it("only the owner restores", async () => {
      const f = await loadFixture(checksFixture);
      await put(f, 1, { completedAt: await inHold() });
      await f.vault.connect(f.fraud).voidOrder(1);
      for (const who of [f.fraud, f.guardian, f.bot, f.other]) {
        await expect(f.vault.connect(who).restoreOrder(1)).to.be.revertedWithCustomError(
          f.vault,
          "OwnableUnauthorizedAccount"
        );
      }
      expect(await f.vault.voided(1)).to.equal(true);
      await f.vault.connect(f.safe).restoreOrder(1);
      expect(await f.vault.voided(1)).to.equal(false);
    });
  });
});
