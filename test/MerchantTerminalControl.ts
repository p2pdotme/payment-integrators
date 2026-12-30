import { expect } from "chai";
import hre, { ethers } from "hardhat";
import { loadFixture, setCode, takeSnapshot, time } from "@nomicfoundation/hardhat-network-helpers";
import {
  JOB,
  actAs,
  deployLibs,
  deploySafe,
  deployTerminal,
  deployV3,
  linkIdOf,
} from "./helpers/merchantTerminal";

/**
 * V4: who may do what.
 *
 * One Safe has full control, the deploying wallet has none, and other people hold
 * single jobs. The heart of this file is the table RULES: EVERY state-changing function
 * of the contract, tried by every kind of caller. The list of functions comes from the
 * ABI, so a function that is added later without a rule here makes the test fail.
 *
 * Then, one by one: the two emergency stops, the limits, the fee, the payout step that
 * only the merchant may do, and the move to a new Safe.
 */

const HOUR = 3600;
const DAY = 24 * HOUR;
/** Both emergency stops last this long at most. */
const MAX_STOP = 72 * HOUR;
/** Withdrawals are open this long before the Safe has a full new stop. */
const STOP_GAP = 7 * DAY;

const USDC = (n: number | string) => ethers.parseUnits(String(n), 6);
const INR = ethers.encodeBytes32String("INR");
const BRL = ethers.encodeBytes32String("BRL");
const SECTOR = ethers.encodeBytes32String("Retail");
const PAYOUT = "0xc0ffee"; // the encrypted payout id; the contract never reads it
const PK = "04" + "ab".repeat(64); // a relay key of the right length
const SALT = 1n;

// ─── The world every test starts from ────────────────────────────────────

/**
 * The callers that try every function. `pauser` to `faceCheck` hold exactly one job,
 * `everyJob` holds all five. `nextSafe` is a second Safe without any power (yet).
 */
const CALLERS = [
  "safe",
  "pauser",
  "support",
  "manager",
  "finance",
  "faceCheck",
  "everyJob",
  "deployer",
  "nextSafe",
  "relayer",
  "diamond",
  "shop",
  "otherShop",
  "stranger",
] as const;
type Caller = (typeof CALLERS)[number];

/**
 * A running contract at 01:00 UTC of a new day (so no test crosses midnight by chance):
 * `shop` has 40 USDC free and one payment link, `otherShop` has 1 USDC free, and
 * `oldShop` is registered on V3 only. One unit in the price client costs 0.000001 USDC,
 * so a quantity is an amount.
 */
async function world() {
  const [deployer, shop, otherShop, oldShop, newShop, stranger, relayer, treasury, ...rest] =
    await ethers.getSigners();
  const [pauser, support, manager, finance, faceCheck, everyJob] = rest;

  const usdc: any = await (await ethers.getContractFactory("MockUSDC")).deploy();
  const diamond: any = await (await ethers.getContractFactory("MockDiamond")).deploy(usdc.target);
  const prices: any = await (await ethers.getContractFactory("TerminalPriceClient")).deploy();
  const v3 = await deployV3(diamond.target, usdc.target);
  await v3.connect(oldShop).registerMerchant(PAYOUT, "Old shop", "INR", SECTOR);

  // `integrator` is connected to the Safe: integrator.x() is a call by the Safe.
  const { integrator, safe } = await deployTerminal(diamond.target, usdc.target, [v3.target]);
  await diamond.registerIntegrator(integrator.target, await integrator.proxyImpl());
  await usdc.mint(diamond.target, USDC(1_000_000));

  await integrator.setRoles(pauser.address, JOB.PAUSER);
  await integrator.setRoles(support.address, JOB.SUPPORT);
  await integrator.setRoles(manager.address, JOB.MANAGER);
  await integrator.setRoles(finance.address, JOB.FINANCE);
  await integrator.setRoles(faceCheck.address, JOB.FACE_CHECK);
  await integrator.setRoles(everyJob.address, JOB.ALL);
  await integrator.setTrustedRelayer(relayer.address);

  await nextDay();
  await time.increase(HOUR);
  await integrator.connect(shop).registerMerchant(PAYOUT, "Shop", "INR", SECTOR);
  await integrator.connect(otherShop).registerMerchant(PAYOUT, "Other shop", "INR", SECTOR);
  await integrator.connect(shop).createLink(SALT, 0, INR, 0, 0, "0x");

  const who: Record<Caller, any> = {
    safe,
    pauser,
    support,
    manager,
    finance,
    faceCheck,
    everyJob,
    deployer,
    nextSafe: await actAs((await deploySafe()).target),
    relayer,
    diamond: await actAs(diamond.target),
    shop,
    otherShop,
    stranger,
  };
  const w = {
    ...who,
    who,
    oldShop,
    newShop,
    treasury,
    usdc,
    prices,
    v3,
    integrator,
    /** The mock p2p.me contract. (`diamond` is the caller with its address.) */
    p2p: diamond,
    /** For its error CallFailed, which wraps whatever the Diamond call reverted with. */
    proxy: await ethers.getContractFactory("UserProxy"),
    link: linkIdOf(shop.address, SALT),
  };
  await earn(w, shop, USDC(40));
  await earn(w, otherShop, USDC(1));
  return w;
}
type World = Awaited<ReturnType<typeof world>>;

// ─── Things that happen in a shop ────────────────────────────────────────

async function nextDay() {
  await time.increaseTo((Math.floor((await time.latest()) / DAY) + 1) * DAY);
}

const saleArgs = (w: any, amount: bigint) => [w.prices.target, 1, amount, INR, 1, PK];
const linkArgs = (w: any, amount: bigint) => [w.link, ...saleArgs(w, amount)];

/** A counter sale. Returns the order's id. */
async function sell(w: any, shop: any, amount: bigint): Promise<bigint> {
  const id = await w.p2p.nextOrderId();
  await w.integrator.connect(shop).userPlaceOrder(...saleArgs(w, amount));
  return id;
}

/** A payment on the shop's link. */
async function payLink(w: any, amount: bigint): Promise<bigint> {
  const id = await w.p2p.nextOrderId();
  await w.integrator.connect(w.relayer).relayerPlaceOrder(...linkArgs(w, amount));
  return id;
}

/** A link payment the customer has marked as paid. */
async function paidLinkOrder(w: any, amount: bigint): Promise<bigint> {
  const id = await payLink(w, amount);
  await w.p2p.simulateOrderAccepted(id);
  await w.integrator.connect(w.relayer).relayerMarkPaid(w.link, id);
  return id;
}

/** A finished sale whose hold is over: `amount` of free money. */
async function earn(w: any, shop: any, amount: bigint) {
  await w.p2p.simulateOrderComplete(await sell(w, shop, amount));
  await time.increase(15 * 60);
}

/** A withdrawal to the bank: opens a SELL order. */
async function cashOut(w: any, shop: any, amount: bigint): Promise<bigint> {
  const id = await w.p2p.nextOrderId();
  await w.integrator.connect(shop).withdrawFiat(amount, 1, PK, "");
  return id;
}

/** The same, already taken by a liquidity provider. */
async function acceptedCashOut(w: any, shop: any, amount: bigint): Promise<bigint> {
  const id = await cashOut(w, shop, amount);
  await w.p2p.acceptSellOrder(id, "lp-key");
  return id;
}

/** [locked, free] USDC of a shop. */
async function money(w: any, shop: any): Promise<[bigint, bigint]> {
  const b = await w.integrator.getMerchantBalance(shop.address);
  return [b.pending, b.available];
}

/** When money credited at `at` becomes free: the hold, rounded up to hold/64 + 1 seconds. */
function unlockAt(at: number, hold = 600): number {
  const step = Math.floor(hold / 64) + 1;
  return Math.ceil((at + hold) / step) * step;
}

/** USDC in the contract that belongs to no shop. */
async function surplus(w: any): Promise<bigint> {
  const held: bigint = await w.usdc.balanceOf(w.integrator.target);
  const owed: bigint = await w.integrator.totalOwed();
  return held - owed;
}

// ─── Checks ──────────────────────────────────────────────────────────────

/** An error's name and its values. */
type Refusal = [error: string, ...values: unknown[]];
/** The call reached an address without code: there is no error to name. */
const NO_REASON = "no reason";

const selectorOf = (contract: any, error: string) => contract.interface.getError(error).selector;
/** `error` was raised inside the Diamond's call, so the shop's proxy has wrapped it. */
const wrapped = (contract: any, error: string): Refusal => [
  "CallFailed",
  selectorOf(contract, error),
];

async function expectRefused(w: any, call: Promise<unknown>, [error, ...values]: Refusal) {
  if (error === NO_REASON) return expect(call).to.be.revertedWithoutReason();
  const thrower = error === "CallFailed" ? w.proxy : w.integrator;
  const check = expect(call).to.be.revertedWithCustomError(thrower, error);
  await (values.length ? check.withArgs(...values) : check);
}

/** True if the call worked, false if it was refused with exactly `error`. */
async function worked(w: any, call: Promise<unknown>, error: string): Promise<boolean> {
  try {
    await call;
    return true;
  } catch (e) {
    await expectRefused(w, Promise.reject(e), [error]);
    return false;
  }
}

/** The three ways to start something new, tried without changing anything. */
const NEW_PAYMENTS: Record<string, (w: any) => Promise<unknown>> = {
  "a counter sale": (w) =>
    w.integrator.connect(w.shop).userPlaceOrder.staticCall(...saleArgs(w, USDC(1))),
  "a link payment": (w) =>
    w.integrator.connect(w.relayer).relayerPlaceOrder.staticCall(...linkArgs(w, USDC(1))),
  "a new link": (w) => w.integrator.connect(w.shop).createLink.staticCall(9, 0, INR, 0, 0, "0x"),
};

/** The three ways to take money out, tried without changing anything. */
const WITHDRAWALS: Record<string, (w: any) => Promise<unknown>> = {
  withdrawUSDC: (w) => w.integrator.connect(w.shop).withdrawUSDC.staticCall(USDC(1)),
  withdrawFiat: (w) => w.integrator.connect(w.shop).withdrawFiat.staticCall(USDC(1), 1, PK, ""),
  withdrawFiatIn: (w) =>
    w.integrator.connect(w.shop).withdrawFiatIn.staticCall(USDC(1), 1, BRL, PK),
};

/** At the last block's time, all three `ways` work (null) or all three give `error`. */
async function expectAll(w: any, ways: typeof WITHDRAWALS, error: string | null) {
  for (const way of Object.values(ways)) {
    if (error === null) await way(w);
    else await expectRefused(w, way(w), [error]);
  }
}

/** The shop can sell exactly `n` more times today. */
async function expectSalesLeft(w: any, shop: any, n: number) {
  for (let i = 0; i < n; i++) await sell(w, shop, USDC(1));
  await expectRefused(w, sell(w, shop, USDC(1)), wrapped(w.integrator, "DailyLimitReached"));
}

/** Completes a sale: exactly `net` goes to the shop and `fee` stays with PayQR. */
async function expectCredited(w: any, orderId: bigint, shop: any, net: bigint, fee: bigint) {
  const owed = await w.integrator.totalOwed();
  const extra = await surplus(w);
  const tx = await w.p2p.simulateOrderComplete(orderId);
  await expect(tx)
    .to.emit(w.integrator, "OrderCompleted")
    .withArgs(orderId, shop.address, net, unlockAt(await time.latest()));
  if (fee === 0n) await expect(tx).not.to.emit(w.integrator, "FeeTaken");
  else await expect(tx).to.emit(w.integrator, "FeeTaken").withArgs(orderId, shop.address, fee);
  expect(await w.integrator.totalOwed()).to.equal(owed + net);
  expect(await surplus(w)).to.equal(extra + fee);
}

// ─── The rules: every state-changing function ────────────────────────────

/** One call: who makes it, the id its set-up returned, and the block time it ran at. */
interface Call {
  w: World;
  by: Caller;
  me: string;
  id: bigint;
  at: number;
}

interface Rule {
  kind: "job" | "safe" | "next safe" | "merchant" | "public" | "diamond" | "relayer";
  /** The callers it works for. Every other caller must be refused. */
  may: Caller[];
  /** The exact error the others get. */
  refusal: (c: Call) => Refusal;
  /** Brings the contract into the state the call needs; may return an order id. */
  given?: (w: World) => Promise<bigint | void>;
  args?: (c: Call) => unknown[];
  /** The event, with its exact values, that proves the call did its work. */
  emits?: (c: Call) => [event: string, ...values: unknown[]];
  /** The same for the few functions that have no event of their own. */
  changed?: (c: Call) => Promise<void>;
}
type Rest = Omit<Rule, "kind" | "may" | "refusal">;

const HOLDER: Record<number, Caller> = {
  [JOB.PAUSER]: "pauser",
  [JOB.SUPPORT]: "support",
  [JOB.MANAGER]: "manager",
  [JOB.FINANCE]: "finance",
  [JOB.FACE_CHECK]: "faceCheck",
};
/** Needs one job. The Safe can do everything any job can. */
const job = (bit: number, rest: Rest): Rule => ({
  kind: "job",
  may: [HOLDER[bit], "everyJob", "safe"],
  refusal: () => ["MissingRole", bit],
  ...rest,
});
/** SUPPORT or the link's own merchant. */
const supportOrLinkOwner = (rest: Rest): Rule => ({
  kind: "job",
  may: ["support", "everyJob", "safe", "shop"],
  refusal: () => ["NotLinkOwner"],
  ...rest,
});
/** The Safe or the link's own merchant. No job. */
const safeOrLinkOwner = (rest: Rest): Rule => ({
  kind: "job",
  may: ["safe", "shop"],
  refusal: () => ["NotLinkOwner"],
  ...rest,
});
const safeOnly = (rest: Rest): Rule => ({
  kind: "safe",
  may: ["safe"],
  refusal: () => ["OnlySuperAdmin"],
  ...rest,
});
const diamondOnly = (rest: Rest): Rule => ({
  kind: "diamond",
  may: ["diamond"],
  refusal: () => ["OnlyDiamond"],
  ...rest,
});
const relayerOnly = (rest: Rest): Rule => ({
  kind: "relayer",
  may: ["relayer"],
  refusal: () => ["OnlyTrustedRelayer"],
  ...rest,
});
/** Both registered shops may, each for its own account. Nobody else has an account. */
const eachShopForItself = (rest: Rest): Rule => ({
  kind: "merchant",
  may: ["shop", "otherShop"],
  refusal: () => ["NotRegistered"],
  ...rest,
});
/** Takes out 10 USDC. The other shop has only 1, and cannot reach this shop's money. */
const withdrawal = (rest: Rest): Rule => ({
  kind: "merchant",
  may: ["shop"],
  refusal: (c) => [c.by === "otherShop" ? "InsufficientAvailableBalance" : "NotRegistered"],
  ...rest,
});
const anyone = (rest: Rest): Rule => ({
  kind: "public",
  may: [...CALLERS],
  refusal: () => [NO_REASON],
  ...rest,
});
/** Sign-up: anyone, once. */
const signUp = (rest: Rest): Rule => ({
  kind: "public",
  may: CALLERS.filter((c) => c !== "shop" && c !== "otherShop"),
  refusal: () => ["AlreadyRegistered"],
  ...rest,
});

const nextOrderId = (w: World): Promise<bigint> => w.p2p.nextOrderId();
/** A fiat withdrawal under way, of a shop that is then frozen. */
const frozenCashOut = async (w: World) => {
  const id = await cashOut(w, w.shop, USDC(10));
  await w.integrator.freezeMerchant(w.shop.address);
  return id;
};
/** A fiat withdrawal that p2p.me has cancelled. */
const cancelledCashOut = async (w: World) => {
  const id = await cashOut(w, w.shop, USDC(10));
  await w.p2p.cancelSellOrder(id);
  return id;
};
/** A link order marked as paid, then cancelled, `later` seconds ago. */
const paidThenCancelled = (later: number) => async (w: World) => {
  const id = await paidLinkOrder(w, USDC(5));
  await w.p2p.simulateOrderCancelled(id);
  await time.increase(later);
  return id;
};
const refunded = (c: Call): [string, ...unknown[]] => [
  "WithdrawalReconciled",
  c.w.shop.address,
  c.id,
  USDC(10),
];

const RULES: Record<string, Rule> = {
  // ── One job ──
  pause: job(JOB.PAUSER, { emits: (c) => ["PausedSet", c.me] }),
  freezeMerchant: job(JOB.SUPPORT, {
    args: ({ w }) => [w.shop.address],
    emits: ({ w }) => ["MerchantFrozen", w.shop.address],
  }),
  revokeLink: safeOrLinkOwner({
    args: ({ w }) => [w.link],
    emits: (c) => ["LinkRevoked", c.w.link, c.me],
  }),
  resetLinkStrikes: supportOrLinkOwner({
    given: (w) => paidLinkOrder(w, USDC(5)), // one open claim = one strike
    args: ({ w }) => [w.link],
    emits: ({ w }) => ["LinkStrikesReset", w.link, 1],
  }),
  unfreezeMerchant: job(JOB.MANAGER, {
    given: (w) => w.integrator.freezeMerchant(w.shop.address),
    args: ({ w }) => [w.shop.address],
    emits: ({ w }) => ["MerchantUnfrozen", w.shop.address],
  }),
  setMerchantDailyLimit: job(JOB.MANAGER, {
    args: ({ w }) => [w.shop.address, 7],
    emits: ({ w }) => ["MerchantDailyLimitSet", w.shop.address, 7],
  }),
  confirmFace: job(JOB.FACE_CHECK, {
    args: ({ w }) => [w.shop.address],
    emits: ({ w }) => ["MerchantDailyLimitSet", w.shop.address, 30],
  }),
  adminAbortWithdrawal: job(JOB.FINANCE, {
    given: frozenCashOut,
    args: ({ id }) => [id],
    emits: refunded,
  }),
  adminForceSettle: job(JOB.FINANCE, {
    given: cancelledCashOut,
    args: ({ id }) => [id],
    emits: refunded,
  }),
  adminForceUnwedge: job(JOB.FINANCE, {
    given: frozenCashOut,
    args: ({ id }) => [id],
    emits: refunded,
  }),
  adminForceAbandonWedge: job(JOB.FINANCE, {
    given: frozenCashOut,
    args: ({ id }) => [id],
    emits: refunded,
  }),

  // ── The Safe alone ──
  setRoles: safeOnly({
    args: ({ w }) => [w.stranger.address, JOB.SUPPORT],
    emits: ({ w }) => ["RolesSet", w.stranger.address, JOB.SUPPORT],
  }),
  setFee: safeOnly({
    args: ({ w }) => [w.shop.address, 100],
    emits: ({ w }) => ["FeeSet", w.shop.address, 100],
  }),
  setDailyLimit: safeOnly({ args: () => [10], emits: () => ["DailyLimitSet", 10] }),
  setLimitBounds: safeOnly({
    args: () => [1, 30, USDC(1), USDC(200)],
    emits: () => ["LimitBoundsSet", 1, 30, USDC(1), USDC(200)],
  }),
  setMerchantDailyCeiling: safeOnly({
    args: () => [50],
    emits: () => ["MerchantDailyCeilingSet", 50],
  }),
  setPerTxCap: safeOnly({
    args: () => [INR, USDC(80)],
    emits: () => ["PerTxCapSet", INR, USDC(80)],
  }),
  setSettlementPeriod: safeOnly({
    args: () => [HOUR],
    emits: () => ["SettlementPeriodSet", HOUR],
  }),
  setLockPeriod: safeOnly({
    args: () => [INR, HOUR],
    emits: () => ["LockPeriodSet", INR, HOUR],
  }),
  setTrustedRelayer: safeOnly({
    args: ({ w }) => [w.stranger.address],
    emits: ({ w }) => ["TrustedRelayerSet", w.stranger.address],
  }),
  setLinkOrdersEnabled: safeOnly({
    args: () => [false],
    emits: () => ["LinkOrdersEnabledSet", false],
  }),
  unpause: safeOnly({
    given: (w) => w.integrator.pause(),
    emits: (c) => ["UnpausedSet", c.me],
  }),
  stopWithdrawals: safeOnly({ emits: (c) => ["WithdrawalsStoppedSet", c.at + MAX_STOP] }),
  resumeWithdrawals: safeOnly({
    given: (w) => w.integrator.stopWithdrawals(),
    emits: (c) => ["WithdrawalsStoppedSet", c.at],
  }),
  transferSuperAdmin: safeOnly({
    args: ({ w }) => [w.nextSafe.address],
    emits: (c) => ["SuperAdminTransferStarted", c.me, c.w.nextSafe.address],
  }),
  adminEscheat: safeOnly({
    given: async (w) => {
      await w.integrator.freezeMerchant(w.shop.address);
      await time.increase(90 * DAY);
    },
    args: ({ w }) => [w.shop.address, w.treasury.address],
    emits: ({ w }) => ["MerchantEscheated", w.shop.address, w.treasury.address, USDC(40)],
  }),
  skimExcess: safeOnly({
    given: (w) => w.usdc.mint(w.integrator.target, USDC(3)),
    args: ({ w }) => [w.treasury.address],
    emits: ({ w }) => ["ExcessSkimmed", w.treasury.address, USDC(3)],
  }),
  acceptSuperAdmin: {
    kind: "next safe",
    may: ["nextSafe"],
    refusal: () => ["OnlySuperAdmin"],
    given: (w) => w.integrator.transferSuperAdmin(w.nextSafe.address),
    emits: (c) => ["SuperAdminTransferred", c.w.safe.address, c.me],
  },

  // ── The merchant, each for their own account. Not even the Safe ──
  updateProfile: eachShopForItself({
    args: () => ["0x", "New name", SECTOR],
    emits: (c) => ["MerchantProfileUpdated", c.me, "New name"],
  }),
  createLink: eachShopForItself({
    args: () => [7, 0, INR, 0, 0, "0x"],
    emits: (c) => ["LinkCreated", linkIdOf(c.me, 7), c.me, 0, INR, 0, 0, "0x"],
  }),
  userPlaceOrder: {
    ...eachShopForItself({
      given: nextOrderId,
      args: ({ w }) => saleArgs(w, USDC(5)),
      emits: (c) => ["OrderPlaced", c.id, c.me, USDC(5)],
    }),
    refusal: ({ w }) => wrapped(w.integrator, "NotRegistered"),
  },
  withdrawUSDC: withdrawal({
    args: () => [USDC(10)],
    emits: (c) => ["WithdrawalUSDC", c.me, USDC(10)],
  }),
  withdrawFiat: withdrawal({
    given: nextOrderId,
    args: () => [USDC(10), 1, PK, ""],
    emits: (c) => ["WithdrawalFiat", c.me, c.id, INR, USDC(10)],
  }),
  withdrawFiatIn: withdrawal({
    given: nextOrderId,
    args: () => [USDC(10), 1, BRL, PK],
    emits: (c) => ["WithdrawalFiat", c.me, c.id, BRL, USDC(10)],
  }),
  deliverFiatPayout: {
    kind: "merchant",
    may: ["shop"],
    refusal: () => ["OnlyMerchant"],
    given: (w) => acceptedCashOut(w, w.shop, USDC(10)),
    args: ({ id }) => [id, "payout"],
    emits: ({ id }) => ["WithdrawalUpiDelivered", id, USDC(10)],
  },
  linkDispute: {
    kind: "merchant",
    may: ["shop", "relayer"], // the relayer brings the customer's own dispute
    // Everyone else speaks through their own proxy: the other shop's is not the
    // order's user, and the rest have none.
    refusal: ({ w, by }) => (by === "otherShop" ? wrapped(w.p2p, "NotAuthorized") : [NO_REASON]),
    given: paidThenCancelled(6 * HOUR), // from then on the merchant may, too
    args: ({ w, id }) => [w.link, id, 4821, false],
    changed: async ({ w, id }) => {
      expect(await w.p2p.buyDisputeStatus(id)).to.equal(1);
      expect(await w.p2p.disputeRedactTransId(id)).to.equal(4821);
    },
  },

  // ── Anyone: the caller chooses nothing and gets nothing ──
  registerMerchant: signUp({
    args: () => [PAYOUT, "New shop", "INR", SECTOR],
    emits: (c) => ["MerchantRegistered", c.me, "New shop", INR, SECTOR],
  }),
  registerMerchantRaw: signUp({
    args: () => [PAYOUT, "New shop", BRL, SECTOR],
    emits: (c) => ["MerchantRegistered", c.me, "New shop", BRL, SECTOR],
  }),
  importMerchant: anyone({
    args: ({ w }) => [w.oldShop.address],
    emits: ({ w }) => ["MerchantImported", w.oldShop.address, w.v3.target, false],
  }),
  reconcileWithdrawal: anyone({
    given: cancelledCashOut,
    args: ({ id }) => [id],
    emits: refunded,
  }),
  finalizeWithdrawal: anyone({
    given: async (w) => {
      const id = await acceptedCashOut(w, w.shop, USDC(10));
      await w.integrator.connect(w.shop).deliverFiatPayout(id, "payout");
      await w.p2p.completeSellOrder(id);
      return id;
    },
    args: ({ id }) => [id],
    emits: ({ w, id }) => ["WithdrawalFinalized", w.shop.address, id, 0],
  }),
  sweepStrandedBuy: anyone({
    given: async (w) => {
      const id = await sell(w, w.shop, USDC(5));
      await w.p2p.simulateOrderCompleteNoCallback(id);
      return id;
    },
    args: ({ id }) => [id],
    emits: ({ w, id }) => ["StrandedBuyRecovered", id, w.shop.address, USDC(5)],
  }),
  releaseLinkClaim: anyone({
    given: paidThenCancelled(DAY),
    args: ({ id }) => [id],
    changed: async ({ w, id }) => {
      expect(await w.integrator.orderToLink(id)).to.equal(ethers.ZeroHash);
      expect((await w.integrator.getLink(w.link)).uses).to.equal(0);
    },
  }),

  // ── p2p.me's contract ──
  validateOrder: diamondOnly({
    args: ({ w }) => [w.shop.address, USDC(5), INR],
    changed: async ({ w }) => {
      // The 40 USDC sale of the set-up, and this one.
      expect((await w.integrator.getDailyTxInfo(w.shop.address)).usedToday).to.equal(2);
    },
  }),
  onOrderComplete: diamondOnly({
    given: async (w) => {
      await w.usdc.mint(await w.integrator.proxyAddress(w.shop.address), USDC(5));
      return sell(w, w.shop, USDC(5));
    },
    args: ({ w, id }) => [id, w.shop.address, USDC(5), w.shop.address],
    emits: (c) => ["OrderCompleted", c.id, c.w.shop.address, USDC(5), unlockAt(c.at)],
  }),
  onOrderCancel: diamondOnly({
    given: (w) => sell(w, w.shop, USDC(5)),
    args: ({ id }) => [id],
    emits: ({ w, id }) => ["OrderCancelled", id, w.shop.address],
  }),

  // ── The LinkRouter ──
  relayerPlaceOrder: relayerOnly({
    given: nextOrderId,
    args: ({ w }) => linkArgs(w, USDC(5)),
    emits: ({ w, id }) => ["LinkOrderPlaced", w.link, id, w.shop.address, USDC(5)],
  }),
  relayerMarkPaid: relayerOnly({
    given: async (w) => {
      const id = await payLink(w, USDC(5));
      await w.p2p.simulateOrderAccepted(id);
      return id;
    },
    args: ({ w, id }) => [w.link, id],
    emits: ({ w, id }) => ["LinkOrderPaid", w.link, id],
  }),
  relayerCancelOrder: relayerOnly({
    given: (w) => payLink(w, USDC(5)),
    args: ({ w, id }) => [w.link, id],
    emits: ({ w, id }) => ["LinkOrderCancelled", w.link, id],
  }),
};

/** Runs `fn` as `by` and checks the exact result its rule promises. */
async function expectRuleAllows(w: World, fn: string, by: Caller, id: bigint) {
  const rule = RULES[fn];
  const c: Call = { w, by, me: w.who[by].address, id, at: 0 };
  const tx = await w.integrator.connect(w.who[by])[fn](...(rule.args?.(c) ?? []));
  c.at = await time.latest();
  if (rule.emits) {
    const [event, ...values] = rule.emits(c);
    await expect(tx)
      .to.emit(w.integrator, event)
      .withArgs(...values);
  }
  await rule.changed?.(c);
}

/** Runs `fn` as `signer` and checks for the exact error its rule promises. */
async function expectRuleRefuses(w: World, fn: string, by: Caller, id: bigint, signer?: any) {
  const rule = RULES[fn];
  const as = signer ?? w.who[by];
  const c: Call = { w, by, me: as.address, id, at: 0 };
  await expectRefused(w, w.integrator.connect(as)[fn](...(rule.args?.(c) ?? [])), rule.refusal(c));
}

/** How many functions need a job or the Safe. Written down so that no loop below runs empty. */
const ADMIN_FUNCTIONS = 27;

/** Every function that needs a job or the Safe, except `except`, refuses `signer`. */
async function expectNoPower(w: World, signer: any, except: string[] = []): Promise<number> {
  let tried = 0;
  for (const [fn, rule] of Object.entries(RULES)) {
    if ((rule.kind !== "job" && rule.kind !== "safe") || except.includes(fn)) continue;
    const start = await takeSnapshot();
    const id = (await rule.given?.(w)) as bigint;
    await expectRuleRefuses(w, fn, "stranger", id, signer);
    await start.restore();
    tried++;
  }
  return tried;
}

// ─── The tests ───────────────────────────────────────────────────────────

describe("Merchant terminal V4: who may do what", function () {
  // ── 1 ──
  describe("1. creation", function () {
    /** Everything a new contract needs, and a function that creates one. */
    async function parts() {
      const [deployer, wallet] = await ethers.getSigners();
      const usdc: any = await (await ethers.getContractFactory("MockUSDC")).deploy();
      const p2p: any = await (await ethers.getContractFactory("MockDiamond")).deploy(usdc.target);
      const safe = await deploySafe();
      const factory = await ethers.getContractFactory("MerchantTerminalIntegrator", {
        libraries: await deployLibs(),
      });
      const create = (o: { p2p?: any; usdc?: any; safe?: any; previous?: any[] } = {}) =>
        factory.deploy(
          o.p2p ?? p2p.target,
          o.usdc ?? usdc.target,
          o.safe ?? safe.target,
          o.previous ?? []
        ) as Promise<any>;
      return { deployer, wallet, usdc, p2p, safe, factory, create };
    }

    it("the Safe is in control from the first block", async function () {
      const { create, safe, deployer } = await loadFixture(parts);
      const integrator = await create();
      await expect(integrator.deploymentTransaction())
        .to.emit(integrator, "SuperAdminTransferred")
        .withArgs(ethers.ZeroAddress, safe.target);
      expect(await integrator.superAdmin()).to.equal(safe.target);
      expect(await integrator.pendingSuperAdmin()).to.equal(ethers.ZeroAddress);
      expect(await integrator.pendingSuperAdminExpiry()).to.equal(0);
      expect(await integrator.rolesOf(deployer.address)).to.equal(0);
      expect(await integrator.rolesOf(safe.target)).to.equal(0); // it needs no job
    });

    it("starts with 25 sales a day, room up to 30, 1 to 100 USDC a sale, no fee, nothing stopped", async function () {
      const { create, wallet, usdc, p2p } = await loadFixture(parts);
      const integrator = await create();
      expect(await integrator.diamond()).to.equal(p2p.target);
      expect(await integrator.usdc()).to.equal(usdc.target);
      expect(await integrator.dailyLimit()).to.equal(25);
      expect(await integrator.merchantDailyCeiling()).to.equal(30);
      expect(await integrator.getDailyTxInfo(wallet.address)).to.deep.equal([0n, 25n]);
      expect(await integrator.limitBounds()).to.deep.equal([1n, 30n, USDC(1), USDC(100)]);
      expect(await integrator.perTxCap(INR)).to.equal(USDC(50));
      expect(await integrator.perTxCap(BRL)).to.equal(USDC(100));
      expect(await integrator.feeBps(wallet.address)).to.equal(0);
      expect(await integrator.settlementPeriod()).to.equal(600);
      expect(await integrator.paused()).to.equal(false);
      expect(await integrator.pausedUntil()).to.equal(0);
      expect(await integrator.withdrawalsStoppedUntil()).to.equal(0);
      expect(await integrator.linkOrdersEnabled()).to.equal(true);
      expect(await integrator.trustedRelayer()).to.equal(ethers.ZeroAddress);
      expect(await integrator.totalOwed()).to.equal(0);
    });

    it("refuses a zero address in any place, and a normal wallet as the Safe", async function () {
      const { create, factory, wallet } = await loadFixture(parts);
      for (const wrong of [
        { p2p: ethers.ZeroAddress },
        { usdc: ethers.ZeroAddress },
        { safe: ethers.ZeroAddress },
        { safe: wallet.address },
      ]) {
        await expect(create(wrong)).to.be.revertedWithCustomError(factory, "InvalidAddress");
      }
    });

    it("refuses a wallet that delegated itself to code (23 bytes); 24 bytes is a contract", async function () {
      const { create, factory, wallet, usdc } = await loadFixture(parts);
      await setCode(wallet.address, "0xef0100" + usdc.target.slice(2).toLowerCase());
      expect(ethers.dataLength(await ethers.provider.getCode(wallet.address))).to.equal(23);
      for (const wrong of [{ safe: wallet.address }, { previous: [wallet.address] }])
        await expect(create(wrong)).to.be.revertedWithCustomError(factory, "InvalidAddress");
      await setCode(wallet.address, "0x" + "5b".repeat(24));
      const integrator = await create({ safe: wallet.address });
      expect(await integrator.superAdmin()).to.equal(wallet.address);
    });

    it("takes up to 5 previous integrators in the given order, never 6", async function () {
      const { create, factory } = await loadFixture(parts);
      const Contract = await ethers.getContractFactory("MockUSDC"); // any contract will do
      const six: any[] = [];
      for (let i = 0; i < 6; i++) six.push((await Contract.deploy()).target);
      const five = six.slice(0, 5);

      const integrator = await create({ previous: five });
      await expect(integrator.deploymentTransaction())
        .to.emit(integrator, "PreviousIntegratorsSet")
        .withArgs(five);
      for (let i = 0; i < 5; i++) expect(await integrator.previousIntegrators(i)).to.equal(five[i]);
      await expect(integrator.previousIntegrators(5)).to.be.revertedWithoutReason();

      await expect(create({ previous: six })).to.be.revertedWithCustomError(
        factory,
        "InvalidAddress"
      );
    });

    it("refuses a previous integrator that is not a contract: zero, a wallet, or itself", async function () {
      const { create, factory, wallet, usdc, deployer } = await loadFixture(parts);
      const wrong: Record<string, () => Promise<string> | string> = {
        zero: () => ethers.ZeroAddress,
        wallet: () => wallet.address,
        // The address the next contract of this wallet gets. It has no code yet.
        itself: async () =>
          ethers.getCreateAddress({ from: deployer.address, nonce: await deployer.getNonce() }),
      };
      for (const address of Object.values(wrong)) {
        for (const before of [[], [usdc.target]]) {
          await expect(
            create({ previous: [...before, await address()] })
          ).to.be.revertedWithCustomError(factory, "InvalidAddress");
        }
      }
    });

    it("the deploying wallet has no power: every admin function refuses it", async function () {
      const w = await loadFixture(world);
      expect(await expectNoPower(w, w.deployer)).to.equal(ADMIN_FUNCTIONS);
    });
  });

  // ── 2 ──
  describe("2. every state-changing function, tried by every kind of caller", function () {
    it("has a rule for each of them: a new function without one fails here", async function () {
      const { integrator } = await loadFixture(world);
      const changing = integrator.interface.fragments
        .filter((f: any) => f.type === "function" && !["view", "pure"].includes(f.stateMutability))
        .map((f: any) => f.name);
      expect(Object.keys(RULES).sort()).to.deep.equal(changing.sort());
      // And no way in that is not a named function.
      expect(integrator.interface.fallback).to.equal(null);
      expect(integrator.interface.receive).to.equal(false);
      for (const [fn, rule] of Object.entries(RULES))
        expect(Boolean(rule.emits || rule.changed), `${fn}: no proof that it worked`).to.equal(
          true
        );
    });

    for (const [fn, rule] of Object.entries(RULES)) {
      const who = rule.kind === "public" && rule.may.length > 10 ? "anyone" : rule.may.join(", ");
      it(`${fn} [${rule.kind}]: ${who}`, async function () {
        const w = await loadFixture(world);
        const id = (await rule.given?.(w)) as bigint;
        const ready = await takeSnapshot();
        for (const by of CALLERS) {
          if (rule.may.includes(by)) await expectRuleAllows(w, fn, by, id);
          else await expectRuleRefuses(w, fn, by, id);
          await ready.restore();
        }
      });
    }
  });

  describe("2b. giving and taking jobs", function () {
    it("a job is a switch, not a level: each of the 32 combinations opens its own functions only", async function () {
      const w = await loadFixture(world);
      const id = await cancelledCashOut(w);
      const shop = w.shop.address;
      const tries: [bit: number, fn: string, args: unknown[]][] = [
        [JOB.PAUSER, "pause", []],
        [JOB.SUPPORT, "freezeMerchant", [shop]],
        [JOB.MANAGER, "setMerchantDailyLimit", [shop, 7]],
        [JOB.FINANCE, "adminForceSettle", [id]],
        [JOB.FACE_CHECK, "confirmFace", [shop]],
      ];
      for (let roles = 0; roles <= JOB.ALL; roles++) {
        await expect(w.integrator.setRoles(w.stranger.address, roles))
          .to.emit(w.integrator, "RolesSet")
          .withArgs(w.stranger.address, roles);
        expect(await w.integrator.rolesOf(w.stranger.address)).to.equal(roles);
        for (const [bit, fn, args] of tries) {
          const call = w.integrator.connect(w.stranger)[fn].staticCall(...args);
          if (roles & bit) await call;
          else await expectRefused(w, call, ["MissingRole", bit]);
        }
      }
    });

    it("setRoles replaces what a wallet had, it does not add", async function () {
      const w = await loadFixture(world);
      const as = w.integrator.connect(w.stranger);
      await w.integrator.setRoles(w.stranger.address, JOB.SUPPORT | JOB.MANAGER);
      await as.freezeMerchant(w.shop.address);
      await as.unfreezeMerchant(w.shop.address);

      await w.integrator.setRoles(w.stranger.address, JOB.PAUSER);
      expect(await w.integrator.rolesOf(w.stranger.address)).to.equal(JOB.PAUSER);
      await expectRefused(w, as.freezeMerchant(w.shop.address), ["MissingRole", JOB.SUPPORT]);
      await expectRefused(w, as.unfreezeMerchant(w.shop.address), ["MissingRole", JOB.MANAGER]);
      await expect(as.pause()).to.emit(w.integrator, "PausedSet").withArgs(w.stranger.address);
    });

    it("refuses the zero address and every number that is not a sum of the five jobs", async function () {
      const w = await loadFixture(world);
      await expectRefused(w, w.integrator.setRoles(ethers.ZeroAddress, JOB.SUPPORT), [
        "InvalidAddress",
      ]);
      for (const roles of [32, 33, 63, 64, 128, 224, 255])
        await expectRefused(w, w.integrator.setRoles(w.support.address, roles), ["UnknownRole"]);
      expect(await w.integrator.rolesOf(w.support.address)).to.equal(JOB.SUPPORT); // unchanged
    });

    it("taking a job away works at once", async function () {
      const w = await loadFixture(world);
      const as = w.integrator.connect(w.support);
      await as.freezeMerchant(w.shop.address);
      await expect(w.integrator.setRoles(w.support.address, 0))
        .to.emit(w.integrator, "RolesSet")
        .withArgs(w.support.address, 0);
      await expectRefused(w, as.freezeMerchant(w.otherShop.address), ["MissingRole", JOB.SUPPORT]);
      await expectRefused(w, as.resetLinkStrikes(w.link), ["NotLinkOwner"]);
    });

    it("nobody with a job can give one, not to a friend and not to themselves", async function () {
      const w = await loadFixture(world);
      for (const by of [w.manager, w.support, w.finance, w.everyJob]) {
        for (const to of [w.stranger, by])
          await expectRefused(w, w.integrator.connect(by).setRoles(to.address, JOB.ALL), [
            "OnlySuperAdmin",
          ]);
      }
      expect(await w.integrator.rolesOf(w.stranger.address)).to.equal(0);
      expect(await w.integrator.rolesOf(w.manager.address)).to.equal(JOB.MANAGER);
    });
  });

  describe("2c. every function, while something is switched off", function () {
    /** The shop's side of the refusals below. `null`: this caller is not stopped. */
    type Blocks = Record<string, (w: World, by: Caller) => Refusal | null>;
    const always = (error: string) => () => [error] as Refusal;
    /** Raised by validateOrder, so inside the Diamond's call. */
    const inside = (error: string) => (w: World) => wrapped(w.integrator, error);
    /** Only the shop itself is stopped, not the other shop. */
    const shopOnly = (refusal: Blocks[string]) => (w: World, by: Caller) =>
      by === "shop" ? refusal(w, by) : null;

    /**
     * What a state blocks, with the exact error. The documentation gives these lists. Every
     * function that is NOT in the list must do exactly what its rule in RULES says, also for
     * an order, a payout or a claim that was open before the state began.
     */
    const STATES: Record<
      string,
      {
        begins: (w: World) => Promise<unknown>;
        blocks: Blocks;
        /** The functions that begin or end the state. They have their own tests. */
        own: string[];
      }
    > = {
      "both emergency stops run and link orders are off": {
        begins: async (w) => {
          await w.integrator.pause();
          await w.integrator.stopWithdrawals();
          await w.integrator.setLinkOrdersEnabled(false);
        },
        blocks: {
          userPlaceOrder: always("Paused"),
          relayerPlaceOrder: always("Paused"),
          createLink: always("Paused"),
          withdrawUSDC: always("WithdrawalsStopped"),
          withdrawFiat: always("WithdrawalsStopped"),
          withdrawFiatIn: always("WithdrawalsStopped"),
          relayerCancelOrder: always("LinkOrdersDisabled"),
        },
        own: ["pause", "unpause", "stopWithdrawals", "resumeWithdrawals"],
      },
      "the shop is frozen": {
        begins: (w) => w.integrator.freezeMerchant(w.shop.address),
        blocks: {
          userPlaceOrder: shopOnly(inside("MerchantIsFrozen")),
          relayerPlaceOrder: inside("MerchantIsFrozen"),
          validateOrder: always("MerchantIsFrozen"),
          createLink: shopOnly(always("MerchantIsFrozen")),
          updateProfile: shopOnly(always("MerchantIsFrozen")),
          withdrawUSDC: always("MerchantIsFrozen"),
          withdrawFiat: always("MerchantIsFrozen"),
          withdrawFiatIn: always("MerchantIsFrozen"),
          deliverFiatPayout: always("MerchantIsFrozen"),
          linkDispute: shopOnly(always("MerchantIsFrozen")), // its customer still can
        },
        own: ["freezeMerchant"],
      },
      "the day's sales are used up": {
        begins: (w) => w.integrator.setDailyLimit(1),
        blocks: {
          userPlaceOrder: inside("DailyLimitReached"),
          relayerPlaceOrder: inside("DailyLimitReached"),
          validateOrder: always("DailyLimitReached"),
        },
        own: [],
      },
      "the link is revoked": {
        begins: (w) => w.integrator.revokeLink(w.link),
        blocks: {
          relayerPlaceOrder: always("LinkNotActive"),
          revokeLink: always("LinkNotActive"),
        },
        own: [],
      },
    };

    for (const [state, { begins, blocks, own }] of Object.entries(STATES)) {
      it(`${state}: ${Object.keys(blocks).length} functions refuse, all others work as always`, async function () {
        const w = await loadFixture(world);
        const start = await takeSnapshot();
        for (const [fn, rule] of Object.entries(RULES)) {
          if (own.includes(fn)) continue;
          const id = (await rule.given?.(w)) as bigint;
          await begins(w);
          const ready = await takeSnapshot();
          for (const by of rule.may) {
            const refusal = blocks[fn]?.(w, by) ?? null;
            if (refusal === null) await expectRuleAllows(w, fn, by, id);
            else {
              const args = rule.args?.({ w, by, me: w.who[by].address, id, at: 0 }) ?? [];
              await expectRefused(w, w.integrator.connect(w.who[by])[fn](...args), refusal);
            }
            await ready.restore();
          }
          await start.restore();
        }
      });
    }
  });

  // ── 3 ──
  describe("3. the pause of new payments", function () {
    it("a PAUSER starts it once, and that uses up the job; other jobs stay", async function () {
      const w = await loadFixture(world);
      const as = w.integrator.connect(w.everyJob);
      const tx = await as.pause();
      const start = await time.latest();
      await expect(tx).to.emit(w.integrator, "PausedSet").withArgs(w.everyJob.address);
      await expect(tx)
        .to.emit(w.integrator, "RolesSet")
        .withArgs(w.everyJob.address, JOB.ALL & ~JOB.PAUSER);
      expect(await w.integrator.pausedUntil()).to.equal(start + MAX_STOP);
      expect(await w.integrator.rolesOf(w.everyJob.address)).to.equal(JOB.ALL - JOB.PAUSER);

      await expectRefused(w, as.pause(), ["MissingRole", JOB.PAUSER]); // while it runs
      await time.increaseTo(start + MAX_STOP);
      await expectRefused(w, as.pause(), ["MissingRole", JOB.PAUSER]); // and after it
      await expect(as.freezeMerchant(w.shop.address)) // SUPPORT is still there
        .to.emit(w.integrator, "MerchantFrozen")
        .withArgs(w.shop.address);

      // The Safe can give the job back.
      await w.integrator.setRoles(w.everyJob.address, JOB.ALL);
      await expect(as.pause()).to.emit(w.integrator, "PausedSet").withArgs(w.everyJob.address);
    });

    it("refuses counter sales, link payments and new links", async function () {
      const w = await loadFixture(world);
      await expectAll(w, NEW_PAYMENTS, null);
      expect(await w.integrator.isLinkActive(w.link)).to.equal(true);
      await w.integrator.connect(w.pauser).pause();
      expect(await w.integrator.paused()).to.equal(true);
      expect(await w.integrator.isLinkActive(w.link)).to.equal(false);
      await expectAll(w, NEW_PAYMENTS, "Paused");
      await expectRefused(w, sell(w, w.shop, USDC(1)), ["Paused"]);
      await expectRefused(w, payLink(w, USDC(1)), ["Paused"]);
    });

    it("lets everything else go on: withdrawals, completions, cancels, payouts and refunds", async function () {
      const w = await loadFixture(world);
      const { integrator, p2p, usdc, shop } = w;
      // Under way when the pause starts.
      const toComplete = await sell(w, shop, USDC(5));
      const toCancel = await sell(w, shop, USDC(6));
      const linkPaid = await payLink(w, USDC(7));
      const linkDropped = await payLink(w, USDC(8));
      await p2p.simulateOrderAccepted(linkPaid);
      await integrator.connect(w.pauser).pause();

      await expectCredited(w, toComplete, shop, USDC(5), 0n);
      await expect(p2p.simulateOrderCancelled(toCancel))
        .to.emit(integrator, "OrderCancelled")
        .withArgs(toCancel, shop.address);
      await expect(integrator.connect(w.relayer).relayerMarkPaid(w.link, linkPaid))
        .to.emit(integrator, "LinkOrderPaid")
        .withArgs(w.link, linkPaid);
      await expectCredited(w, linkPaid, shop, USDC(7), 0n);
      await expect(integrator.connect(w.relayer).relayerCancelOrder(w.link, linkDropped))
        .to.emit(integrator, "LinkOrderCancelled")
        .withArgs(w.link, linkDropped);

      // USDC out.
      await expectAll(w, WITHDRAWALS, null);
      await expect(integrator.connect(shop).withdrawUSDC(USDC(10))).to.changeTokenBalances(
        usdc,
        [shop, integrator],
        [USDC(10), -USDC(10)]
      );
      // To the bank, all the way to the end.
      const paidOut = await acceptedCashOut(w, shop, USDC(10));
      await expect(integrator.connect(shop).deliverFiatPayout(paidOut, "payout"))
        .to.emit(integrator, "WithdrawalUpiDelivered")
        .withArgs(paidOut, USDC(10));
      await p2p.completeSellOrder(paidOut);
      await expect(integrator.finalizeWithdrawal(paidOut))
        .to.emit(integrator, "WithdrawalFinalized")
        .withArgs(shop.address, paidOut, 0);
      // To the bank, cancelled by p2p.me and given back.
      const refund = await cancelledCashOut(w);
      await expect(integrator.reconcileWithdrawal(refund))
        .to.emit(integrator, "WithdrawalReconciled")
        .withArgs(shop.address, refund, USDC(10));

      expect(await money(w, shop)).to.deep.equal([USDC(12), USDC(20)]); // 5 + 7, 40 - 10 - 10
      expect(await integrator.paused()).to.equal(true); // it was running all the time
    });

    it("ends by itself after exactly 72 hours", async function () {
      const w = await loadFixture(world);
      await w.integrator.connect(w.pauser).pause();
      const end = (await time.latest()) + MAX_STOP;
      await time.increaseTo(end - 1);
      expect(await w.integrator.paused()).to.equal(true);
      await expectAll(w, NEW_PAYMENTS, "Paused");
      await time.increaseTo(end);
      expect(await w.integrator.paused()).to.equal(false);
      expect(await w.integrator.isLinkActive(w.link)).to.equal(true);
      await expectAll(w, NEW_PAYMENTS, null);
      await sell(w, w.shop, USDC(1)); // and for real
    });

    it("a second PAUSER cannot make it longer, but can start the next one", async function () {
      const w = await loadFixture(world);
      const second = w.integrator.connect(w.everyJob);
      await w.integrator.connect(w.pauser).pause();
      const end = (await time.latest()) + MAX_STOP;
      await time.setNextBlockTimestamp(end - 1);
      await expectRefused(w, second.pause(), ["PauseUnchanged"]);
      expect(await w.integrator.pausedUntil()).to.equal(end);
      expect(await w.integrator.rolesOf(w.everyJob.address)).to.equal(JOB.ALL); // not used up
      await time.setNextBlockTimestamp(end);
      await expect(second.pause()).to.emit(w.integrator, "PausedSet").withArgs(w.everyJob.address);
      expect(await w.integrator.pausedUntil()).to.equal(end + MAX_STOP);
    });

    it("only the Safe ends it early, and only while it runs", async function () {
      const w = await loadFixture(world);
      await expectRefused(w, w.integrator.unpause(), ["PauseUnchanged"]); // never paused
      await w.integrator.connect(w.pauser).pause();
      for (const who of [w.pauser, w.everyJob])
        await expectRefused(w, w.integrator.connect(who).unpause(), ["OnlySuperAdmin"]);
      await expect(w.integrator.unpause())
        .to.emit(w.integrator, "UnpausedSet")
        .withArgs(w.safe.address);
      expect(await w.integrator.pausedUntil()).to.equal(0);
      await expectAll(w, NEW_PAYMENTS, null);
      await expectRefused(w, w.integrator.unpause(), ["PauseUnchanged"]); // twice

      // After it ended by itself there is nothing to end either.
      await w.integrator.pause();
      await time.increaseTo((await time.latest()) + MAX_STOP);
      await expectRefused(w, w.integrator.unpause(), ["PauseUnchanged"]);
    });

    it("the Safe pauses without having the job, and can do it again", async function () {
      const w = await loadFixture(world);
      for (let i = 0; i < 2; i++) {
        await expect(w.integrator.pause())
          .to.emit(w.integrator, "PausedSet")
          .withArgs(w.safe.address);
        expect(await w.integrator.pausedUntil()).to.equal((await time.latest()) + MAX_STOP);
        expect(await w.integrator.rolesOf(w.safe.address)).to.equal(0);
        await expectRefused(w, w.integrator.pause(), ["PauseUnchanged"]); // not while it runs
        await time.increaseTo((await w.integrator.pausedUntil()) as bigint);
      }
    });
  });

  // ── 4 ──
  describe("4. the stop of withdrawals", function () {
    it("blocks all three withdraw functions until exactly 72 hours later", async function () {
      const w = await loadFixture(world);
      await expectAll(w, WITHDRAWALS, null);
      await w.integrator.stopWithdrawals();
      const end = (await time.latest()) + MAX_STOP;
      expect(await w.integrator.withdrawalsStoppedUntil()).to.equal(end);
      await expectAll(w, WITHDRAWALS, "WithdrawalsStopped");
      await time.increaseTo(end - 1);
      await expectAll(w, WITHDRAWALS, "WithdrawalsStopped");
      await time.increaseTo(end);
      await expectAll(w, WITHDRAWALS, null);
      await expect(w.integrator.connect(w.shop).withdrawUSDC(USDC(40))).to.changeTokenBalances(
        w.usdc,
        [w.shop, w.integrator],
        [USDC(40), -USDC(40)]
      );
    });

    it("lets sales, completions and every payout already placed go on", async function () {
      const w = await loadFixture(world);
      const { integrator, p2p, shop, otherShop } = w;
      const open = await acceptedCashOut(w, shop, USDC(10));
      const cancelled = await cashOut(w, otherShop, USDC(1));
      const sale = await sell(w, shop, USDC(5));
      const dropped = await sell(w, shop, USDC(5));
      await integrator.stopWithdrawals();

      await expectAll(w, NEW_PAYMENTS, null); // new payments are not stopped
      await expectCredited(w, sale, shop, USDC(5), 0n);
      await expect(p2p.simulateOrderCancelled(dropped))
        .to.emit(integrator, "OrderCancelled")
        .withArgs(dropped, shop.address);

      await expect(integrator.connect(shop).deliverFiatPayout(open, "payout"))
        .to.emit(integrator, "WithdrawalUpiDelivered")
        .withArgs(open, USDC(10));
      await p2p.completeSellOrder(open);
      await expect(integrator.connect(shop).finalizeWithdrawal(open))
        .to.emit(integrator, "WithdrawalFinalized")
        .withArgs(shop.address, open, 0);

      await p2p.cancelSellOrder(cancelled);
      await expect(integrator.connect(otherShop).reconcileWithdrawal(cancelled))
        .to.emit(integrator, "WithdrawalReconciled")
        .withArgs(otherShop.address, cancelled, USDC(1));
      expect(await money(w, otherShop)).to.deep.equal([0n, USDC(1)]);

      await expectAll(w, WITHDRAWALS, "WithdrawalsStopped"); // it was running all the time
    });

    it("cannot be started twice, nor ended when it is not running", async function () {
      const w = await loadFixture(world);
      await expectRefused(w, w.integrator.resumeWithdrawals(), ["PauseUnchanged"]); // never stopped
      await w.integrator.stopWithdrawals();
      const end = (await time.latest()) + MAX_STOP;
      await time.setNextBlockTimestamp(end - 1);
      await expectRefused(w, w.integrator.stopWithdrawals(), ["PauseUnchanged"]);
      expect(await w.integrator.withdrawalsStoppedUntil()).to.equal(end); // not longer
      await time.setNextBlockTimestamp(end);
      await expectRefused(w, w.integrator.resumeWithdrawals(), ["PauseUnchanged"]); // over by itself
    });

    it("72 hours are a budget: after 20 hours and an early end, the next stop gets the other 52", async function () {
      const w = await loadFixture(world);
      await w.integrator.stopWithdrawals();
      const start = await time.latest();
      await time.setNextBlockTimestamp(start + 20 * HOUR);
      await expect(w.integrator.resumeWithdrawals())
        .to.emit(w.integrator, "WithdrawalsStoppedSet")
        .withArgs(start + 20 * HOUR);
      await expectAll(w, WITHDRAWALS, null); // open at once
      await expectRefused(w, w.integrator.resumeWithdrawals(), ["PauseUnchanged"]);
      expect(await w.integrator.stopLeft()).to.equal(52 * HOUR);

      await time.setNextBlockTimestamp(start + 30 * HOUR);
      await expect(w.integrator.stopWithdrawals())
        .to.emit(w.integrator, "WithdrawalsStoppedSet")
        .withArgs(start + 82 * HOUR); // 30 + 52
      expect(await w.integrator.stopLeft()).to.equal(0);
      await time.increaseTo(start + 82 * HOUR - 1);
      await expectAll(w, WITHDRAWALS, "WithdrawalsStopped");
      await time.increaseTo(start + 82 * HOUR);
      await expectAll(w, WITHDRAWALS, null);
      await expectRefused(w, w.integrator.stopWithdrawals(), ["PauseUnchanged"]); // used up
    });

    it("an end that was a mistake can be undone in the same block: the stop goes on as before", async function () {
      const w = await loadFixture(world);
      await w.integrator.stopWithdrawals();
      const end = (await time.latest()) + MAX_STOP;
      await ethers.provider.send("evm_setAutomine", [false]);
      try {
        await w.integrator.resumeWithdrawals({ gasLimit: 200_000 });
        await w.integrator.stopWithdrawals({ gasLimit: 200_000 });
        await ethers.provider.send("evm_mine", []);
      } finally {
        await ethers.provider.send("evm_setAutomine", [true]);
      }
      expect(await w.integrator.withdrawalsStoppedUntil()).to.equal(end);
      expect(await w.integrator.stopLeft()).to.equal(0);
      await expectAll(w, WITHDRAWALS, "WithdrawalsStopped");
    });

    it("many short stops share the same 72 hours", async function () {
      const w = await loadFixture(world);
      let left = MAX_STOP;
      for (const used of [HOUR, 1, 30 * HOUR, 40 * HOUR]) {
        await w.integrator.stopWithdrawals();
        const start = await time.latest();
        expect(await w.integrator.withdrawalsStoppedUntil()).to.equal(start + left);
        await time.setNextBlockTimestamp(start + used);
        await w.integrator.resumeWithdrawals();
        left -= used;
        expect(await w.integrator.stopLeft()).to.equal(left);
        await time.increase(2 * DAY); // less than the 7 open days, each time
      }
      expect(left).to.equal(HOUR - 1);
      await w.integrator.stopWithdrawals();
      expect(await w.integrator.withdrawalsStoppedUntil()).to.equal((await time.latest()) + left);
    });

    it("once used up, a new stop has to wait until withdrawals were open for 7 days", async function () {
      const w = await loadFixture(world);
      await w.integrator.stopWithdrawals();
      const end = (await time.latest()) + MAX_STOP;
      for (const at of [end, end + DAY, end + STOP_GAP - 1]) {
        await time.setNextBlockTimestamp(at);
        await expectRefused(w, w.integrator.stopWithdrawals(), ["PauseUnchanged"]);
      }
      await time.setNextBlockTimestamp(end + STOP_GAP);
      await expect(w.integrator.stopWithdrawals())
        .to.emit(w.integrator, "WithdrawalsStoppedSet")
        .withArgs(end + STOP_GAP + MAX_STOP); // the full 72 hours again
    });

    it("the 7 days count from an early end too: one second before, only the rest is left", async function () {
      const w = await loadFixture(world);
      await w.integrator.stopWithdrawals();
      const ended = (await time.latest()) + HOUR;
      await time.setNextBlockTimestamp(ended);
      await w.integrator.resumeWithdrawals();
      const open = await takeSnapshot();

      await time.setNextBlockTimestamp(ended + STOP_GAP - 1);
      await w.integrator.stopWithdrawals();
      expect(await w.integrator.withdrawalsStoppedUntil()).to.equal(
        ended + STOP_GAP - 1 + 71 * HOUR
      );
      await open.restore();
      await time.setNextBlockTimestamp(ended + STOP_GAP);
      await w.integrator.stopWithdrawals();
      expect(await w.integrator.withdrawalsStoppedUntil()).to.equal(ended + STOP_GAP + MAX_STOP);
    });

    it("a new Safe does not bring a new 72 hours", async function () {
      const w = await loadFixture(world);
      await w.integrator.stopWithdrawals();
      const end = (await time.latest()) + MAX_STOP;
      await w.integrator.transferSuperAdmin(w.nextSafe.address);
      const next = w.integrator.connect(w.nextSafe);
      await next.acceptSuperAdmin();
      await expectRefused(w, next.stopWithdrawals(), ["PauseUnchanged"]); // still running
      await time.setNextBlockTimestamp(end + STOP_GAP - 1);
      await expectRefused(w, next.stopWithdrawals(), ["PauseUnchanged"]); // used up
    });

    /**
     * Notes every stop that really happened, and finds the 10 days with the most time
     * stopped. The busiest 10 days always begin where a stop begins or end where one ends.
     */
    function stopLog(w: World) {
      const stops: { from: number; to: number }[] = [];
      const inTenDays = (start: number) =>
        stops.reduce(
          (sum, s) => sum + Math.max(0, Math.min(s.to, start + 10 * DAY) - Math.max(s.from, start)),
          0
        );
      return {
        stops,
        async stop() {
          if (!(await worked(w, w.integrator.stopWithdrawals(), "PauseUnchanged"))) return;
          const to = Number(await w.integrator.withdrawalsStoppedUntil());
          stops.push({ from: await time.latest(), to });
        },
        async resume() {
          if (!(await worked(w, w.integrator.resumeWithdrawals(), "PauseUnchanged"))) return;
          stops[stops.length - 1].to = await time.latest();
        },
        /** What the shop finds when it tries to withdraw now matches the notes. */
        async check() {
          const last = stops[stops.length - 1];
          const stopped = last !== undefined && (await time.latest()) < last.to;
          await expectAll(w, WITHDRAWALS, stopped ? "WithdrawalsStopped" : null);
        },
        worst: () =>
          Math.max(...stops.flatMap((s) => [inTenDays(s.from), inTenDays(s.to - 10 * DAY)])),
      };
    }

    /** The same "random" numbers in every run (mulberry32). */
    function randomFrom(seed: number) {
      return () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
      };
    }

    // Coverage traces every call and is several times slower: one search there, all in the test job.
    for (const seed of (hre as any).__SOLIDITY_COVERAGE_RUNNING ? [1] : [1, 2, 3]) {
      it(`no order of calls stops withdrawals for more than 72 hours in any 10 days (search ${seed})`, async function () {
        this.timeout(120_000);
        const w = await loadFixture(world);
        const log = stopLog(w);
        const random = randomFrom(seed);
        const pick = <T>(list: T[]) => list[Math.floor(random() * list.length)];
        // Everything the Safe has that could add to a stop. The shop itself is never
        // frozen: freezing one shop is allowed, and hits that shop only.
        const moves: (() => Promise<unknown>)[] = [
          log.stop,
          log.stop,
          log.stop,
          log.resume,
          log.resume,
          () => worked(w, w.integrator.pause(), "PauseUnchanged"),
          () => worked(w, w.integrator.unpause(), "PauseUnchanged"),
          () => w.integrator.freezeMerchant(w.otherShop.address),
          () => w.integrator.unfreezeMerchant(w.otherShop.address),
          () => w.integrator.setSettlementPeriod(pick([60, 30 * DAY])),
          () => w.integrator.setLockPeriod(INR, pick([0, 30 * DAY])),
          () => w.integrator.setDailyLimit(pick([1, 25])),
          () => w.integrator.setLinkOrdersEnabled(pick([true, false])),
        ];
        for (let i = 0; i < 300; i++) {
          // Often go exactly to a moment where the rules change, or one second before.
          const now = await time.latest();
          const until = Number(await w.integrator.withdrawalsStoppedUntil());
          const moments = [
            now + 1,
            now + HOUR,
            until - 1,
            until,
            until + STOP_GAP - 1,
            until + STOP_GAP,
            now + 1 + Math.floor(random() * 5 * DAY),
          ].filter((t) => t > now);
          await time.setNextBlockTimestamp(pick(moments));
          await pick(moves)();
          await log.check();
        }
        expect(log.stops.length).to.be.greaterThan(20); // the search did reach many stops
        expect(log.worst()).to.equal(MAX_STOP);
      });
    }
  });

  // ── 5 ──
  describe("5. daily limits and the face check", function () {
    /** A shop that has just signed up, at the start of a day. */
    async function withNewShop() {
      const w = await loadFixture(world);
      await w.integrator.connect(w.newShop).registerMerchant(PAYOUT, "New shop", "INR", SECTOR);
      await nextDay();
      return w;
    }
    const limitOf = async (w: World, shop: any) =>
      (await w.integrator.getDailyTxInfo(shop.address)).limit;

    it("a new shop makes 25 sales a day; the 26th has to wait for the next day", async function () {
      const w = await withNewShop();
      await expectSalesLeft(w, w.newShop, 25);
      expect(await w.integrator.getDailyTxInfo(w.newShop.address)).to.deep.equal([25n, 25n]);
      await nextDay();
      await expectSalesLeft(w, w.newShop, 25);
    });

    it("the 5 count for link payments as well", async function () {
      const w = await withNewShop();
      await w.integrator.setDailyLimit(5);
      for (let i = 0; i < 5; i++) await payLink(w, USDC(1));
      await expectRefused(w, payLink(w, USDC(1)), wrapped(w.integrator, "DailyLimitReached"));
    });

    it("link orders that wait take the places of their own shop only", async function () {
      const w = await withNewShop();
      await w.integrator.setDailyLimit(5);
      await w.integrator.connect(w.newShop).createLink(1, 0, INR, 0, 0, "0x");
      const other = { ...w, link: linkIdOf(w.newShop.address, 1) };
      for (let i = 0; i < 5; i++) await payLink(w, USDC(1)); // the first shop's day is full
      for (let i = 0; i < 5; i++) await payLink(other, USDC(1));
      await expectRefused(w, payLink(other, USDC(1)), wrapped(w.integrator, "DailyLimitReached"));
    });

    it("the face check makes it 30, at once and for that shop only", async function () {
      const w = await withNewShop();
      await expect(w.integrator.connect(w.faceCheck).confirmFace(w.newShop.address))
        .to.emit(w.integrator, "MerchantDailyLimitSet")
        .withArgs(w.newShop.address, 30);
      expect(await w.integrator.faceChecked(w.newShop.address)).to.equal(true);
      expect(await w.integrator.merchantDailyLimit(w.newShop.address)).to.equal(30);
      await expectSalesLeft(w, w.newShop, 30);
      expect(await limitOf(w, w.shop)).to.equal(25);
      expect(await w.integrator.faceChecked(w.shop.address)).to.equal(false);
    });

    it("works once per shop, also after a MANAGER changed or cleared the limit", async function () {
      const w = await withNewShop();
      const shop = w.newShop.address;
      const again = () => w.integrator.connect(w.faceCheck).confirmFace(shop);
      await again();
      await expectRefused(w, again(), ["LimitAlreadySet"]);
      for (const limit of [3, 0]) {
        await w.integrator.connect(w.manager).setMerchantDailyLimit(shop, limit);
        await expectRefused(w, again(), ["LimitAlreadySet"]);
        await expectRefused(w, w.integrator.confirmFace(shop), ["LimitAlreadySet"]); // the Safe too
        expect(await w.integrator.merchantDailyLimit(shop)).to.equal(limit);
      }
    });

    it("leaves a shop alone that a MANAGER held below the start limit", async function () {
      const w = await withNewShop();
      const shop = w.newShop.address;
      await w.integrator.connect(w.manager).setMerchantDailyLimit(shop, 3);
      const confirm = () => w.integrator.connect(w.faceCheck).confirmFace(shop);
      await expectRefused(w, confirm(), ["LimitAlreadySet"]);
      expect(await w.integrator.faceChecked(shop)).to.equal(false);
      expect(await limitOf(w, w.newShop)).to.equal(3);
      // The one confirmation is not used up: it works once the own limit is gone.
      await w.integrator.connect(w.manager).setMerchantDailyLimit(shop, 0);
      await confirm();
      expect(await limitOf(w, w.newShop)).to.equal(30);
    });

    it("raises a shop whose own limit is the start limit", async function () {
      const w = await withNewShop();
      const shop = w.newShop.address;
      await w.integrator.connect(w.manager).setMerchantDailyLimit(shop, 25);
      await w.integrator.connect(w.faceCheck).confirmFace(shop);
      expect(await limitOf(w, w.newShop)).to.equal(30);
    });

    it("never lowers a limit a shop already has", async function () {
      const w = await withNewShop();
      const shop = w.newShop.address;
      await w.integrator.setMerchantDailyCeiling(50);
      await w.integrator.connect(w.manager).setMerchantDailyLimit(shop, 40);
      await w.integrator.connect(w.faceCheck).confirmFace(shop);
      expect(await w.integrator.faceChecked(shop)).to.equal(true);
      expect(await w.integrator.merchantDailyLimit(shop)).to.equal(40);
      // Nor the general limit, when the Safe has set it above 30.
      await w.integrator.setLimitBounds(1, 50, USDC(1), USDC(100));
      await w.integrator.setDailyLimit(35);
      await w.integrator.connect(w.faceCheck).confirmFace(w.shop.address);
      expect(await limitOf(w, w.shop)).to.equal(35);
      expect(await w.integrator.merchantDailyLimit(w.shop.address)).to.equal(0);
    });

    it("does not lower a shop when the Safe has put the ceiling under the general limit", async function () {
      const w = await withNewShop();
      await w.integrator.setMerchantDailyCeiling(10);
      await w.integrator.connect(w.faceCheck).confirmFace(w.newShop.address);
      expect(await limitOf(w, w.newShop)).to.equal(25);
    });

    it("refuses an address that is not a registered shop", async function () {
      const w = await withNewShop();
      const noShop = { stranger: w.stranger.address, "zero address": ethers.ZeroAddress };
      const accepted: string[] = [];
      for (const [name, address] of Object.entries(noShop)) {
        const call = w.integrator.connect(w.faceCheck).confirmFace(address);
        if (await worked(w, call, "NotRegistered")) accepted.push(name);
      }
      expect(accepted).to.deep.equal([]);
    });

    it("the FACE_CHECK job can do nothing else", async function () {
      const w = await loadFixture(world);
      expect(await expectNoPower(w, w.faceCheck, ["confirmFace"])).to.equal(ADMIN_FUNCTIONS - 1);
    });

    it("a MANAGER sets one shop's limit between the minimum and the ceiling, not one above", async function () {
      const w = await withNewShop();
      await w.integrator.setDailyLimit(5);
      const shop = w.newShop.address;
      const set = (limit: number | bigint) =>
        w.integrator.connect(w.manager).setMerchantDailyLimit(shop, limit);
      for (const good of [1, 6, 30]) {
        await expect(set(good)).to.emit(w.integrator, "MerchantDailyLimitSet").withArgs(shop, good);
        expect(await limitOf(w, w.newShop)).to.equal(good);
      }
      for (const bad of [31, 1000, ethers.MaxUint256])
        await expectRefused(w, set(bad), ["LimitOutOfBounds"]);
      expect(await limitOf(w, w.newShop)).to.equal(30);
      expect(await limitOf(w, w.shop)).to.equal(5); // nobody else moved

      await w.integrator.setLimitBounds(3, 30, USDC(1), USDC(100));
      await expectRefused(w, set(2), ["LimitOutOfBounds"]);
      await set(3);
      await expectSalesLeft(w, w.newShop, 3);
      await set(0); // back to the general limit
      expect(await limitOf(w, w.newShop)).to.equal(5);
      await expectRefused(
        w,
        w.integrator.connect(w.manager).setMerchantDailyLimit(ethers.ZeroAddress, 5),
        ["InvalidMerchant"]
      );
    });

    it("a shop with its own limit keeps it when the general limit changes; the others follow", async function () {
      const w = await withNewShop();
      await w.integrator.connect(w.manager).setMerchantDailyLimit(w.newShop.address, 10);
      for (const general of [25, 1, 7]) {
        await w.integrator.setDailyLimit(general);
        expect(await limitOf(w, w.newShop)).to.equal(10);
        expect(await limitOf(w, w.shop)).to.equal(general);
      }
      await expectSalesLeft(w, w.newShop, 10);
      await expectSalesLeft(w, w.shop, 7);
    });

    it("the Safe raises the ceiling, and then a MANAGER can give one shop more", async function () {
      const w = await withNewShop();
      await w.integrator.setDailyLimit(5);
      const shop = w.newShop.address;
      const manager = w.integrator.connect(w.manager);
      await expectRefused(w, manager.setMerchantDailyLimit(shop, 40), ["LimitOutOfBounds"]);
      await w.integrator.setMerchantDailyCeiling(40);
      await manager.setMerchantDailyLimit(shop, 40);
      await expectRefused(w, manager.setMerchantDailyLimit(shop, 41), ["LimitOutOfBounds"]);
      await expectSalesLeft(w, w.newShop, 40);
      // The general limit has its own maximum, which did not move.
      await expectRefused(w, w.integrator.setDailyLimit(31), ["LimitOutOfBounds"]);
    });

    it("lowering the ceiling binds every own limit at once", async function () {
      const w = await withNewShop();
      await w.integrator.setDailyLimit(5);
      await w.integrator.connect(w.faceCheck).confirmFace(w.newShop.address);
      for (let i = 0; i < 9; i++) await sell(w, w.newShop, USDC(1));
      await w.integrator.setMerchantDailyCeiling(10);
      expect(await w.integrator.getDailyTxInfo(w.newShop.address)).to.deep.equal([9n, 10n]);
      await expectSalesLeft(w, w.newShop, 1);
      await w.integrator.setMerchantDailyCeiling(12); // the 30 is still written down
      await expectSalesLeft(w, w.newShop, 2);

      await w.integrator.setLimitBounds(3, 30, USDC(1), USDC(100));
      await expectRefused(w, w.integrator.setMerchantDailyCeiling(2), ["LimitOutOfBounds"]);
      await expectRefused(w, w.integrator.setMerchantDailyCeiling(2n ** 64n), ["LimitOutOfBounds"]);
      await w.integrator.setMerchantDailyCeiling(3);
      expect(await limitOf(w, w.newShop)).to.equal(3);
      await w.integrator.connect(w.faceCheck).confirmFace(w.shop.address);
      expect(await limitOf(w, w.shop)).to.equal(5); // a face check never lowers it
    });

    it("setLimitBounds refuses an empty range, a zero minimum and numbers that do not fit", async function () {
      const w = await loadFixture(world);
      const [one, hundred] = [USDC(1), USDC(100)];
      const tooBig = 2n ** 64n;
      for (const wrong of [
        [0, 30, one, hundred],
        [31, 30, one, hundred],
        [1, tooBig, one, hundred],
        [1, 30, 0, hundred],
        [1, 30, hundred + 1n, hundred],
        [1, 30, one, tooBig],
      ])
        await expectRefused(w, w.integrator.setLimitBounds(...wrong), ["LimitOutOfBounds"]);
      expect(await w.integrator.limitBounds()).to.deep.equal([1n, 30n, one, hundred]);
      await w.integrator.setLimitBounds(1, tooBig - 1n, 1, tooBig - 1n); // the widest there is
      await w.integrator.setLimitBounds(7, 7, one, one); // and the narrowest
    });

    it("setLimitBounds refuses a minimum above the ceiling for one shop's own limit", async function () {
      const w = await loadFixture(world); // the ceiling starts at 30
      const range = (minDaily: number) =>
        w.integrator.setLimitBounds(minDaily, 50, USDC(1), USDC(100));
      // No own limit would fit any more: every one a MANAGER sets would be refused.
      await expectRefused(w, range(31), ["LimitOutOfBounds"]);
      expect(await w.integrator.limitBounds()).to.deep.equal([1n, 30n, USDC(1), USDC(100)]);
      await range(30);
      await w.integrator.setMerchantDailyCeiling(31);
      await range(31);
    });

    it("a new range pulls the general limit and every cap inside at once", async function () {
      const w = await withNewShop();
      await w.integrator.setDailyLimit(5);
      await w.integrator.connect(w.manager).setMerchantDailyLimit(w.newShop.address, 2);
      const up = await w.integrator.setLimitBounds(8, 25, USDC(60), USDC(100));
      await expect(up).to.emit(w.integrator, "DailyLimitSet").withArgs(8); // 5 was too low
      expect(await w.integrator.dailyLimit()).to.equal(8);
      expect(await limitOf(w, w.newShop)).to.equal(8); // its own 2 as well
      expect(await w.integrator.perTxCap(INR)).to.equal(USDC(60));

      const down = await w.integrator.setLimitBounds(1, 4, USDC(1), USDC(30));
      await expect(down).to.emit(w.integrator, "DailyLimitSet").withArgs(4);
      expect(await w.integrator.perTxCap(INR)).to.equal(USDC(30));
      expect(await w.integrator.perTxCap(BRL)).to.equal(USDC(30));
      await expectRefused(
        w,
        sell(w, w.shop, USDC(30) + 1n),
        wrapped(w.integrator, "ExceedsPerTxCap")
      );
      await sell(w, w.shop, USDC(30));

      const same = await w.integrator.setLimitBounds(1, 10, USDC(1), USDC(30));
      await expect(same).not.to.emit(w.integrator, "DailyLimitSet"); // 4 fits: nothing to do
      expect(await w.integrator.dailyLimit()).to.equal(4);
      for (const bad of [0, 11])
        await expectRefused(w, w.integrator.setDailyLimit(bad), ["LimitOutOfBounds"]);
      for (const bad of [1n, USDC(1) - 1n, USDC(30) + 1n])
        await expectRefused(w, w.integrator.setPerTxCap(INR, bad), ["LimitOutOfBounds"]);
    });

    it("a cap or a hold needs a code in capital letters, so it cannot miss the shops it is for", async function () {
      const w = await loadFixture(world);
      const code = (s: string) => ethers.encodeBytes32String(s);
      const junk = INR.slice(0, -2) + "01"; // "INR", then zeros, then one more byte
      for (const bad of [
        ethers.ZeroHash,
        code("inr"),
        code("INr"),
        code("IN1"),
        code("I R"),
        code("IN@"), // the character right before A
        code("IN["), // and the one right after Z
        junk,
      ]) {
        for (const period of [0, DAY])
          await expectRefused(w, w.integrator.setLockPeriod(bad, period), ["InvalidCurrency"]);
        for (const cap of [0n, USDC(20)])
          await expectRefused(w, w.integrator.setPerTxCap(bad, cap), ["InvalidCurrency"]);
      }
      // Every capital letter is fine, A and Z too, and so is any length.
      for (const good of [code("ABCDEFGHIJKLMNOPQRSTUVWXYZ"), code("Z"), INR]) {
        await expect(w.integrator.setLockPeriod(good, DAY))
          .to.emit(w.integrator, "LockPeriodSet")
          .withArgs(good, DAY);
        expect(await w.integrator.lockPeriod(good)).to.equal(DAY);
        await expect(w.integrator.setPerTxCap(good, USDC(20)))
          .to.emit(w.integrator, "PerTxCapSet")
          .withArgs(good, USDC(20));
        expect(await w.integrator.perTxCap(good)).to.equal(USDC(20));
      }
      expect(await w.integrator.lockPeriod(BRL)).to.equal(600); // the others keep the default
    });

    it("a currency's own hold is between 1 minute and 30 days", async function () {
      const w = await loadFixture(world);
      for (const good of [60, 30 * DAY]) {
        await w.integrator.setLockPeriod(INR, good);
        expect(await w.integrator.lockPeriod(INR)).to.equal(good);
      }
      for (const bad of [1, 59, 30 * DAY + 1])
        await expectRefused(w, w.integrator.setLockPeriod(INR, bad), ["InvalidLockPeriod"]);
      expect(await w.integrator.lockPeriod(INR)).to.equal(30 * DAY);
    });
  });

  // ── 6 ──
  describe("6. the fee", function () {
    it("is 0 for everyone until the Safe sets it, and then for that shop only", async function () {
      const w = await loadFixture(world);
      expect(await w.integrator.feeBps(w.shop.address)).to.equal(0);
      await expectCredited(w, await sell(w, w.shop, USDC(20)), w.shop, USDC(20), 0n);
      await expectRefused(w, w.integrator.skimExcess(w.treasury.address), ["NothingToSkim"]);

      await expect(w.integrator.setFee(w.shop.address, 250))
        .to.emit(w.integrator, "FeeSet")
        .withArgs(w.shop.address, 250);
      await expectCredited(w, await sell(w, w.shop, USDC(20)), w.shop, USDC("19.5"), USDC("0.5"));
      await expectCredited(w, await sell(w, w.otherShop, USDC(20)), w.otherShop, USDC(20), 0n);
    });

    it("an order keeps the fee it was placed under, whatever the Safe sets later", async function () {
      const w = await loadFixture(world);
      const { integrator, shop } = w;
      const free = await sell(w, shop, USDC(10)); // before there was a fee
      await integrator.setFee(shop.address, 100);
      const one = await sell(w, shop, USDC(10));
      await integrator.setFee(shop.address, 500);
      const five = await payLink(w, USDC(10)); // a link payment works the same
      await integrator.setFee(shop.address, 0);
      expect(await integrator.orderFeeBps(free)).to.equal(0);
      expect(await integrator.orderFeeBps(one)).to.equal(100);
      expect(await integrator.orderFeeBps(five)).to.equal(500);

      await expectCredited(w, five, shop, USDC("9.5"), USDC("0.5"));
      await expectCredited(w, one, shop, USDC("9.9"), USDC("0.1"));
      await integrator.setFee(shop.address, 10_000);
      await expectCredited(w, free, shop, USDC(10), 0n);
    });

    it("a link order keeps it too when the fee changes before the customer says 'I have paid'", async function () {
      const w = await loadFixture(world);
      await w.integrator.setFee(w.shop.address, 500);
      const id = await payLink(w, USDC(10));
      await w.integrator.setFee(w.shop.address, 10_000);
      await w.p2p.simulateOrderAccepted(id);
      await w.integrator.connect(w.relayer).relayerMarkPaid(w.link, id);
      await expectCredited(w, id, w.shop, USDC("9.5"), USDC("0.5"));
    });

    it("a cancelled order that p2p.me completes later still has its own fee", async function () {
      const w = await loadFixture(world);
      await w.integrator.setFee(w.shop.address, 1_000);
      const id = await sell(w, w.shop, USDC(10));
      await w.p2p.simulateOrderCancelled(id);
      await w.integrator.setFee(w.shop.address, 0);
      await expectCredited(w, id, w.shop, USDC(9), USDC(1));
    });

    it("never touches money that was already credited, locked or free", async function () {
      const w = await loadFixture(world);
      await w.p2p.simulateOrderComplete(await sell(w, w.shop, USDC(10)));
      await w.integrator.setFee(w.shop.address, 10_000);
      expect(await money(w, w.shop)).to.deep.equal([USDC(10), USDC(40)]);
      await time.increase(15 * 60);
      await expect(w.integrator.connect(w.shop).withdrawUSDC(USDC(50))).to.changeTokenBalances(
        w.usdc,
        [w.shop, w.integrator],
        [USDC(50), -USDC(50)]
      );
      await expectRefused(w, w.integrator.skimExcess(w.treasury.address), ["NothingToSkim"]);
    });

    // [sale in units of 0.000001 USDC, fee in basis points, what PayQR gets]
    const ROUNDING: [sale: bigint, bps: number, fee: bigint][] = [
      [1n, 100, 0n], // 0.000001 USDC at 1%: too small to take anything
      [1n, 9_999, 0n],
      [1n, 10_000, 1n],
      [99n, 100, 0n],
      [100n, 100, 1n],
      [999_999n, 1, 99n], // 99.9999
      [999_999n, 100, 9_999n], // 9999.99
      [999_999n, 9_999, 999_899n], // 999899.0001
      [33_333_333n, 333, 1_109_999n], // 1109999.9889
      [50_000_000n, 1, 5_000n],
      [50_000_000n, 10_000, 50_000_000n], // 100%: the shop gets nothing
    ];
    for (const [sale, bps, fee] of ROUNDING) {
      it(`rounds down, for the shop: ${ethers.formatUnits(sale, 6)} USDC at ${bps / 100}% costs ${ethers.formatUnits(fee, 6)}`, async function () {
        const w = await loadFixture(world);
        await w.integrator.setFee(w.shop.address, bps);
        await expectCredited(w, await sell(w, w.shop, sale), w.shop, sale - fee, fee);
        expect(await money(w, w.shop)).to.deep.equal([sale - fee, USDC(40)]);
        const { totalDeposited } = await w.integrator.getMerchantBalance(w.shop.address);
        expect(totalDeposited).to.equal(USDC(40) + sale - fee);
      });
    }

    it("cannot be more than 100%", async function () {
      const w = await loadFixture(world);
      for (const bps of [10_001n, ethers.MaxUint256])
        await expectRefused(w, w.integrator.setFee(w.shop.address, bps), ["LimitOutOfBounds"]);
      expect(await w.integrator.feeBps(w.shop.address)).to.equal(0);
    });

    it("sits above what the shops are owed: skimExcess takes exactly it, and not one unit more", async function () {
      const w = await loadFixture(world);
      const { integrator, usdc, shop, otherShop, treasury } = w;
      await integrator.setFee(shop.address, 333);
      await earn(w, shop, 33_333_333n);
      expect(await surplus(w)).to.equal(1_109_999n);
      await expectRefused(w, integrator.skimExcess(ethers.ZeroAddress), ["InvalidAddress"]);

      const tx = await integrator.skimExcess(treasury.address);
      await expect(tx).to.emit(integrator, "ExcessSkimmed").withArgs(treasury.address, 1_109_999n);
      await expect(tx).to.changeTokenBalances(
        usdc,
        [treasury, integrator],
        [1_109_999n, -1_109_999n]
      );
      expect(await usdc.balanceOf(integrator.target)).to.equal(await integrator.totalOwed());
      await expectRefused(w, integrator.skimExcess(treasury.address), ["NothingToSkim"]);

      // Both shops can still take out everything they have, down to the last unit.
      await integrator.connect(shop).withdrawUSDC(USDC(40) + 32_223_334n);
      await integrator.connect(otherShop).withdrawUSDC(USDC(1));
      expect(await usdc.balanceOf(integrator.target)).to.equal(0);
      expect(await integrator.totalOwed()).to.equal(0);
    });

    it("is not taken again from a fiat withdrawal that comes back", async function () {
      const w = await loadFixture(world);
      const { integrator, p2p, shop } = w;
      await p2p.setSellFee(USDC("0.5")); // p2p.me's own fee for the payout
      await integrator.setFee(shop.address, 1_000);
      await earn(w, shop, USDC(50)); // 45 for the shop
      expect(await money(w, shop)).to.deep.equal([0n, USDC(85)]);
      expect(await surplus(w)).to.equal(USDC(5));

      // Cancelled before anyone took it: free again at once.
      const first = await cashOut(w, shop, USDC(80));
      await p2p.cancelSellOrder(first);
      const back = await integrator.reconcileWithdrawal(first);
      await expect(back)
        .to.emit(integrator, "WithdrawalReconciled")
        .withArgs(shop.address, first, USDC(80));
      await expect(back).not.to.emit(integrator, "FeeTaken");
      expect(await money(w, shop)).to.deep.equal([0n, USDC(85)]);

      // Cancelled after the payout step: p2p.me gives back the amount and its fee.
      const second = await acceptedCashOut(w, shop, USDC(80));
      await integrator.connect(shop).deliverFiatPayout(second, "payout");
      await p2p.cancelSellOrder(second);
      const again = await integrator.reconcileWithdrawal(second);
      await expect(again)
        .to.emit(integrator, "WithdrawalReconciled")
        .withArgs(shop.address, second, USDC("80.5"));
      await expect(again).not.to.emit(integrator, "FeeTaken");
      expect(await money(w, shop)).to.deep.equal([USDC("80.5"), USDC("4.5")]);
      expect(await surplus(w)).to.equal(USDC(5)); // still the one fee
    });

    it("is taken once from a sale that has to be rescued with sweepStrandedBuy", async function () {
      const w = await loadFixture(world);
      const { integrator, p2p, shop } = w;
      await integrator.setFee(shop.address, 1_000);
      const id = await sell(w, shop, USDC(50));
      await integrator.setFee(shop.address, 0);
      await p2p.simulateOrderCompleteNoCallback(id); // the money is on the proxy only
      expect(await surplus(w)).to.equal(0);

      const tx = await integrator.connect(shop).sweepStrandedBuy(id);
      await expect(tx).to.emit(integrator, "FeeTaken").withArgs(id, shop.address, USDC(5));
      await expect(tx)
        .to.emit(integrator, "StrandedBuyRecovered")
        .withArgs(id, shop.address, USDC(45));
      await expect(tx) // the event every completed sale gives
        .to.emit(integrator, "OrderCompleted")
        .withArgs(id, shop.address, USDC(45), unlockAt(await time.latest()));
      expect(await money(w, shop)).to.deep.equal([USDC(45), USDC(40)]);
      expect(await surplus(w)).to.equal(USDC(5));

      // Neither a second rescue nor a late callback can credit or charge it again.
      await expectRefused(w, integrator.sweepStrandedBuy(id), ["UnknownWithdrawal"]);
      await expectRefused(
        w,
        integrator.connect(w.diamond).onOrderComplete(id, shop.address, USDC(50), shop.address),
        ["WithdrawalAlreadySettled"]
      );
      expect(await surplus(w)).to.equal(USDC(5));
    });
  });

  // ── 7 ──
  describe("7. deliverFiatPayout", function () {
    it("only the merchant: not the Safe, not FINANCE, not the relayer, nobody else", async function () {
      const w = await loadFixture(world);
      const { integrator, p2p, shop } = w;
      await p2p.setSellFee(USDC("0.5"));
      const id = await acceptedCashOut(w, shop, USDC(10));
      for (const by of CALLERS.filter((c) => c !== "shop"))
        await expectRefused(w, integrator.connect(w.who[by]).deliverFiatPayout(id, "their bank"), [
          "OnlyMerchant",
        ]);
      expect((await p2p.getSellOrder(id)).encUpi).to.equal(""); // nothing got through
      expect(await money(w, shop)).to.deep.equal([0n, USDC(30)]);

      await expect(integrator.connect(shop).deliverFiatPayout(id, "my bank"))
        .to.emit(integrator, "WithdrawalUpiDelivered")
        .withArgs(id, USDC("10.5"));
      expect((await p2p.getSellOrder(id)).encUpi).to.equal("my bank");
      expect(await money(w, shop)).to.deep.equal([0n, USDC("29.5")]);
      await expectRefused(w, integrator.connect(shop).deliverFiatPayout(id, "again"), [
        "WithdrawalAlreadySettled",
      ]);
    });

    it("a freeze stops the merchant, and still lets nobody else in", async function () {
      const w = await loadFixture(world);
      const id = await acceptedCashOut(w, w.shop, USDC(10));
      await w.integrator.freezeMerchant(w.shop.address);
      const deliver = (who: any) => w.integrator.connect(who).deliverFiatPayout(id, "bank");
      await expectRefused(w, deliver(w.shop), ["MerchantIsFrozen"]);
      for (const who of [w.safe, w.finance, w.relayer])
        await expectRefused(w, deliver(who), ["OnlyMerchant"]);
      await expectRefused(w, w.integrator.deliverFiatPayout(id + 1n, "bank"), [
        "WithdrawalNotFound",
      ]);
    });
  });

  // ── 8 ──
  describe("8. moving control to a new Safe", function () {
    const WEEK = 7 * DAY;
    /** The world after `nextSafe` took over. The old Safe is `w.safe`. */
    async function movedWorld() {
      const w = await loadFixture(world);
      await w.integrator.transferSuperAdmin(w.nextSafe.address);
      await w.integrator.connect(w.nextSafe).acceptSuperAdmin();
      const who = { ...w.who, safe: w.nextSafe, nextSafe: w.safe };
      const moved: World = { ...w, ...who, who, integrator: w.integrator.connect(w.nextSafe) };
      return { w: moved, oldSafe: w.safe };
    }

    it("needs both sides: the old Safe proposes, two owners of the new Safe accept", async function () {
      const w = await loadFixture(world);
      const { integrator } = w;
      const next: any = await deploySafe();
      const [ownerA, ownerB] = (await ethers.getSigners()).slice(-4);
      await expect(integrator.transferSuperAdmin(next.target))
        .to.emit(integrator, "SuperAdminTransferStarted")
        .withArgs(w.safe.address, next.target);
      expect(await integrator.pendingSuperAdmin()).to.equal(next.target);
      expect(await integrator.pendingSuperAdminExpiry()).to.equal((await time.latest()) + WEEK);
      expect(await integrator.superAdmin()).to.equal(w.safe.address); // nothing moved yet
      await integrator.setDailyLimit(6); // the old Safe is still in charge

      const accept = integrator.interface.encodeFunctionData("acceptSuperAdmin");
      await next.connect(ownerA).exec(integrator.target, accept, 1);
      expect(await integrator.superAdmin()).to.equal(w.safe.address); // one owner is not enough
      await expect(next.connect(ownerB).exec(integrator.target, accept, 1))
        .to.emit(integrator, "SuperAdminTransferred")
        .withArgs(w.safe.address, next.target);
      expect(await integrator.superAdmin()).to.equal(next.target);
      expect(await integrator.pendingSuperAdmin()).to.equal(ethers.ZeroAddress);
      expect(await integrator.pendingSuperAdminExpiry()).to.equal(0);
    });

    it("the new Safe has exactly 7 days to accept", async function () {
      const w = await loadFixture(world);
      await w.integrator.transferSuperAdmin(w.nextSafe.address);
      const end = (await time.latest()) + WEEK;
      const accept = () => w.integrator.connect(w.nextSafe).acceptSuperAdmin();
      const proposed = await takeSnapshot();

      await time.setNextBlockTimestamp(end + 1);
      await expectRefused(w, accept(), ["HandoffExpired"]);
      expect(await w.integrator.superAdmin()).to.equal(w.safe.address);
      await w.integrator.transferSuperAdmin(w.nextSafe.address); // a new proposal works again
      await accept();

      await proposed.restore();
      await time.setNextBlockTimestamp(end);
      await accept();
      expect(await w.integrator.superAdmin()).to.equal(w.nextSafe.address);
    });

    it("a wallet can never accept, not even one that delegated itself to code", async function () {
      const w = await loadFixture(world);
      await w.integrator.transferSuperAdmin(w.stranger.address);
      const accept = async () =>
        w.integrator.connect(await actAs(w.stranger.address)).acceptSuperAdmin();
      await expectRefused(w, accept(), ["InvalidAddress"]);
      await setCode(w.stranger.address, "0xef0100" + w.usdc.target.slice(2).toLowerCase());
      await expectRefused(w, accept(), ["InvalidAddress"]);
      expect(await w.integrator.superAdmin()).to.equal(w.safe.address);
      await setCode(w.stranger.address, "0x" + "5b".repeat(24)); // 24 bytes: a contract
      await accept();
      expect(await w.integrator.superAdmin()).to.equal(w.stranger.address);
    });

    it("a proposal can be replaced or called off, and then the first Safe is out", async function () {
      const w = await loadFixture(world);
      const { integrator } = w;
      const other = await actAs((await deploySafe()).target);
      const accept = () => integrator.connect(w.nextSafe).acceptSuperAdmin();
      await expectRefused(w, integrator.transferSuperAdmin(w.safe.address), ["InvalidAddress"]);
      await integrator.transferSuperAdmin(w.nextSafe.address);
      await integrator.transferSuperAdmin(other.address);
      await expectRefused(w, accept(), ["OnlySuperAdmin"]);

      await integrator.transferSuperAdmin(w.nextSafe.address);
      await expect(integrator.transferSuperAdmin(ethers.ZeroAddress))
        .to.emit(integrator, "SuperAdminTransferStarted")
        .withArgs(w.safe.address, ethers.ZeroAddress);
      expect(await integrator.pendingSuperAdminExpiry()).to.equal(0);
      await expectRefused(w, accept(), ["OnlySuperAdmin"]);
      expect(await integrator.superAdmin()).to.equal(w.safe.address);
    });

    it("afterwards the old Safe has nothing: every admin function refuses it", async function () {
      const { w, oldSafe } = await movedWorld();
      expect(await w.integrator.superAdmin()).to.not.equal(oldSafe.address);
      expect(await expectNoPower(w, oldSafe)).to.equal(ADMIN_FUNCTIONS);
    });

    it("the old Safe has nothing either when it had given itself jobs before", async function () {
      const w = await loadFixture(world);
      await w.integrator.setRoles(w.safe.address, JOB.ALL);
      await w.integrator.transferSuperAdmin(w.nextSafe.address);
      await w.integrator.connect(w.nextSafe).acceptSuperAdmin();
      // The contract says at acceptSuperAdmin: "The previous super-admin keeps nothing."
      await expectRefused(w, w.integrator.connect(w.safe).freezeMerchant(w.shop.address), [
        "MissingRole",
        JOB.SUPPORT,
      ]);
    });

    it("the jobs given before stay, and the new Safe can do everything", async function () {
      const { w } = await movedWorld();
      for (const [fn, rule] of Object.entries(RULES)) {
        if (rule.kind !== "job" && rule.kind !== "safe") continue;
        const start = await takeSnapshot();
        const id = (await rule.given?.(w)) as bigint;
        const ready = await takeSnapshot();
        for (const by of rule.may) {
          await expectRuleAllows(w, fn, by, id);
          await ready.restore();
        }
        await start.restore();
      }
    });
  });
});
