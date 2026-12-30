import { expect } from "chai";
import hre, { artifacts, ethers } from "hardhat";
import { SignerWithAddress } from "@nomicfoundation/hardhat-ethers/signers";
import {
  setCode,
  setStorageAt,
  takeSnapshot,
  time,
} from "@nomicfoundation/hardhat-network-helpers";
import {
  JOB,
  actAs,
  deployTerminal,
  deployV3,
  linkIdOf,
  v3LinkIdOf,
} from "./helpers/merchantTerminal";

/**
 * Random stress test: 400 mixed steps over many days with three shops. After EVERY step
 * the contract is compared with a small model of it that this file keeps.
 *
 * HOW
 * A step asks the model what must happen (it works, or this exact error), sends the
 * transaction, writes the result into the model and compares: every shop's free and
 * locked money to the second, its sales of the day, its wallet and its proxy, every
 * link's uses and strikes, every bank payout's record, and the contract's own books. No step
 * may "just revert": a refusal the model did not expect fails the test, and so does a call
 * that works although the model says no.
 *
 * WHAT MUST ALWAYS HOLD
 *   1. SOLVENCY      the contract holds at least what it owes, and exactly:
 *                    held = totalOwed + fees taken and not collected + stray transfers
 *   2. BOOKKEEPING   totalOwed = the money of all shops together
 *   3. CONSERVATION  all USDC ever minted is in a place we can name
 *   4. FEES          a sale pays the fee that was set when it was PLACED, once
 *   5. HOLD          money is locked for the hold of that moment, to the second
 *   6. LIST          the amounts of a shop are where the rules of the list put them
 *   7. LIMITS        sales per day and uses per link stay inside their limits
 *   8. PAYOUTS       a payout never gives back more than was put in, and its record says
 *                    what its events credited
 *
 * The last seed has the real V3 behind it: two shops and their links start out there.
 *
 * Same seed, same steps, same seconds: a failure replays exactly.
 */

const SEEDS = [1, 13, 16, 2026];
const SEED_WITH_V3 = 2026;
const STEPS = 400;

const usd = (n: number | string) => ethers.parseUnits(n.toString(), 6);
const SECTOR = ethers.encodeBytes32String("Retail");
const PK = "04" + "ab".repeat(64);
const MINUTE = 60n;
const HOUR = 3600n;
const DAY = 86400n;
const STOP = 72n * HOUR; // the longest pause, and the longest stop of withdrawals
const MINT = usd(1_000_000);

/** With a gas limit there is no estimate first, so a refused call is mined at its second. */
const GAS = { gasLimit: 10_000_000 };

/** mulberry32, a tiny deterministic PRNG. */
function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ─── The model ───────────────────────────────────────────────────────────

type Entry = [amount: bigint, unlock: bigint]; // free once `unlock` is over
type PerDay = Map<bigint, bigint>; // UTC day -> how many
type Shop = {
  name: string;
  who: SignerWithAddress;
  code: "INR" | "BRL";
  currency: string;
  proxy: string;
  known: boolean; // registered on V4 (a V3 shop is copied on first use)
  frozen: boolean; // on V4
  frozenOnV3: boolean; // counts until it is copied
  free: bigint;
  locked: Map<bigint, bigint>; // unlock second -> amount
  list: Entry[]; // the same money, entry by entry as the contract keeps it
  deposited: bigint;
  feeBps: bigint;
  ownLimit: bigint; // 0 = the limit for everyone
  faceDone: boolean;
  used: PerDay; // sales that count for the day
  waiting: PerDay; // link orders that hold a place until they are paid
  wallet: bigint;
  onProxy: bigint;
  strays: bigint; // all that strangers ever sent to the proxy
  payout?: Payout; // the one bank payout it can have open
};
type Rec = { uses: bigint; strikes: bigint; revoked: boolean };
type Link = {
  id: string;
  shop: Shop;
  amount: bigint; // 0 = the customer enters it
  max: bigint; // 0 = no limit
  expires: bigint; // 0 = never
  v3?: Rec; // its record on V3, if it was made there
  v4?: Rec; // its record on V4: from then on the only one that counts there
};
type State = "placed" | "accepted" | "paid" | "cancelled" | "completed"; // at p2p.me
type Order = {
  id: bigint;
  shop: Shop;
  amount: bigint;
  bps: bigint; // the fee when it was placed
  placed: bigint;
  day: bigint; // the day it counts for, or waits on
  waiting: boolean; // a link order that is not marked paid yet
  link?: Link;
  bound: boolean; // the contract still ties it to its link
  state: State;
  cameBack: boolean; // completed after a cancel
  credited: boolean;
};
type Payout = {
  id: bigint;
  shop: Shop;
  amount: bigint;
  extra: bigint; // what p2p.me announces and then does not take
  fee: bigint; // what the shop added: p2p.me's fee and the extra
  taken: bigint; // what p2p.me took when it was made
  paidBack: bigint; // what p2p.me sent to the proxy later: a refund, or its insurance
  returned: bigint; // what came back to the shop's balance, over all endings
  state: State;
  delivered: boolean;
  disputed: boolean;
  settled: boolean; // closed: the shop can open the next one
  finalized: boolean; // closed by finalizeWithdrawal
};

const get = (m: PerDay, day: bigint) => m.get(day) ?? 0n;
const bump = (m: PerDay, day: bigint, by: bigint) => m.set(day, get(m, day) + by);
const least = (a: bigint, b: bigint) => (a < b ? a : b);
const total = (list: bigint[]) => list.reduce((s, x) => s + x, 0n);

/** The last locked second of money that comes in at `at`: up to the next step of the hold. */
function unlockOf(at: bigint, hold: bigint): bigint {
  const step = hold / 64n + 1n;
  return at + hold + ((step - ((at + hold) % step)) % step);
}

/** Puts money into a shop's list. Returns which rule it was, for MUST_HAPPEN. */
function putInto(list: Entry[], amount: bigint, unlock: bigint, now: bigint): string {
  const same = list.find((e) => e[1] === unlock);
  if (same) {
    same[0] += amount;
    return "list: the same unlock time";
  }
  const free = list.filter((e) => e[1] < now);
  if (unlock < now && free.length > 0) {
    free[0][0] += amount;
    return "list: free money joins the first free entry";
  }
  if (unlock >= now && free.length > 1) {
    const last = free[free.length - 1];
    free[0][0] += last[0];
    [last[0], last[1]] = [amount, unlock];
    return "list: a sale takes the place of free money";
  }
  list.push([amount, unlock]);
  return "list: a new entry";
}

/** Takes free money out: all of it goes into the first free entry, and that one pays. */
function takeFrom(list: Entry[], amount: bigint, now: bigint) {
  let first: Entry | undefined;
  for (let i = 0; i < list.length; ) {
    const entry = list[i];
    const free = entry[1] < now;
    if (entry[0] > 0n && !(free && first)) {
      if (free) first = entry;
      i++;
      continue;
    }
    if (first) first[0] += entry[0];
    list[i] = list[list.length - 1]; // the last one fills the gap
    list.pop();
  }
  first![0] -= amount;
}

/** The events with money in them; every step checks them against the model, in order. */
const MONEY_EVENTS = [
  "OrderPlaced",
  "FeeTaken",
  "OrderCompleted",
  "OrderCancelled",
  "StrandedBuyRecovered",
  "WithdrawalUSDC",
  "WithdrawalFiat",
  "WithdrawalUpiDelivered",
  "WithdrawalReconciled",
  "WithdrawalFinalized",
  "ExcessSkimmed",
];

/**
 * What this test is about: steps that work, and "step: Error" for refusals. If one of these
 * never came up in the four runs, they proved too little.
 */
const MUST_HAPPEN = `
  sale | link payment | mark paid | complete | complete, callback fails
  a sale with an older fee than the shop's
  cancel | cancel callback again | customer cancels | release a claim
  complete after a cancel | complete after a cancel, callback fails
  rescue | rescue after a cancel | rescue by a stranger
  rescue after a cancel: WithdrawalInFlight | rescue: UnknownWithdrawal
  list: the same unlock time | list: free money joins the first free entry
  list: a sale takes the place of free money | list: a new entry
  withdraw USDC | withdraw USDC: InsufficientAvailableBalance
  open a payout | open a payout: InsufficientAvailableBalance | open a payout: WithdrawalInFlight
  make the payout | make the payout, p2p.me cancels in it
  make the payout, p2p.me does nothing: WithdrawalNotDeliverable
  p2p.me completes a payout | p2p.me refunds a payout | dispute a payout
  finalizeWithdrawal | finalizeWithdrawal, with a rest | finalizeWithdrawal, next to a sale
  reconcileWithdrawal | reconcileWithdrawal, next to a sale
  adminAbortWithdrawal | adminForceSettle | adminForceUnwedge | adminForceAbandonWedge
  the USDC of a sale came back with a payout
  p2p.me reverses a completed payout | p2p.me reverses a completed payout, no dispute
  p2p.me's insurance pays for a completed payout
  p2p.me pays back, next to another payout | p2p.me pays back, next to a sale
  a closed payout: its refund, after finalizeWithdrawal
  a closed payout: its refund, after adminForceAbandonWedge
  insurance money taken in | a closed payout: nothing came
  what came for one payout went to another
  a closed payout: WithdrawalInFlight | a closed payout: WithdrawalAlreadySettled
  pause | sale: Paused | link payment: Paused | unpause
  stopWithdrawals | withdraw USDC: WithdrawalsStopped | open a payout: WithdrawalsStopped
  resumeWithdrawals | freezeMerchant | sale: MerchantIsFrozen | unfreezeMerchant
  confirmFace | setMerchantDailyLimit | setDailyLimit
  sale: DailyLimitReached | link payment: DailyLimitReached | link payment: LinkAlreadyUsed
  setFee | setLockPeriod | setSettlementPeriod
  skimExcess | stray USDC to the contract | stray USDC to a proxy
  first payment of a V3 link | V3: link payment | V3: payment of a link V4 has copied
`
  .split(/ \| |\n/)
  .map((name) => name.trim())
  .filter((name) => name !== "");

describe("Stress: the merchant terminal against a model, step by step", function () {
  this.timeout(600_000);

  /** What happened over all seeds: "step" or "step: Error" -> how often. */
  const happened: Record<string, number> = {};
  let finished = 0;

  for (const [run, seed] of SEEDS.entries()) {
    const behind = seed === SEED_WITH_V3 ? ", with the real V3 behind it" : "";
    it(`${STEPS} random steps, seed ${seed}${behind}`, async function () {
      // Coverage traces every call and is several times slower: one seed there, all in the test job.
      if ((hre as any).__SOLIDITY_COVERAGE_RUNNING && seed !== SEED_WITH_V3) this.skip();
      // The run has a clock of its own, far in the future. It is put back afterwards.
      const untouched = await takeSnapshot();
      try {
        const counts = await play(seed, 2_000_000_000n + BigInt(run) * 100_000_000n);
        for (const [k, n] of Object.entries(counts)) happened[k] = (happened[k] ?? 0) + n;
        finished++;
        // eslint-disable-next-line no-console
        console.log(`      seed ${seed}:`, JSON.stringify(counts));
      } finally {
        await untouched.restore();
      }
    });
  }

  it("everything this test is about came up at least once", function () {
    if (finished !== SEEDS.length) this.skip(); // not all seeds were run
    const missing = MUST_HAPPEN.filter((k) => !happened[k]);
    expect(missing).to.deep.equal([]);
  });
});

async function play(seed: number, start: bigint): Promise<Record<string, number>> {
  const rnd = prng(seed);
  const int = (lo: number, hi: number) => lo + Math.floor(rnd() * (hi - lo + 1));
  const pick = <T>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)];
  const chance = (p: number) => rnd() < p;
  /** Mostly one that is ready for the step; now and then any other, which is refused. */
  const choose = <T>(ready: T[], all: T[]): T | undefined => pick(chance(0.88) ? ready : all);

  // ─── The clock: every transaction gets a second of its own ───────────────

  let clock = start;
  let mined = 0n;
  const today = () => clock / DAY;
  /** Moves the clock; money whose hold ended before this second is free. */
  const moveTo = (second: bigint) => {
    clock = second;
    for (const s of shops) {
      for (const [unlock, amount] of s.locked) {
        if (unlock >= clock) continue;
        s.free += amount;
        s.locked.delete(unlock);
      }
    }
  };
  const tick = () => moveTo(clock + BigInt(int(1, 40)));

  // ─── Sending ─────────────────────────────────────────────────────────────

  const abis = await Promise.all(
    [
      "MerchantTerminalIntegrator",
      "PaymentLinksLib",
      "MerchantRegistryLib",
      "SettlementLib",
      "UserProxy",
      "MockDiamond",
    ].map(async (name) => new ethers.Interface((await artifacts.readArtifact(name)).abi))
  );
  /** The error of a refused call, without the wrapping of the calls in between. */
  const reasonOf = (e: any): string => {
    let data = e.data;
    for (;;) {
      if (typeof data !== "string" || data.length < 10) throw e; // not an error of a contract
      const error = abis.map((abi) => abi.parseError(data)).find((x) => x !== null);
      if (!error) throw e;
      if (error.name !== "CallFailed") {
        return error.args.length ? `${error.name}(${error.args.join()})` : error.name;
      }
      data = error.args[0];
    }
  };

  const counts: Record<string, number> = {};
  const note = (what: string) => (counts[what] = (counts[what] ?? 0) + 1);
  let where = "set-up";
  /**
   * One transaction, mined at `clock`. `want` is null if it must work, else the exact
   * error. The contract's money events wait in `fresh` until the step has checked them.
   */
  async function send(
    name: string,
    call: (gas: typeof GAS) => Promise<any>,
    want: string | null = null
  ) {
    await time.setNextBlockTimestamp(clock);
    mined = clock;
    let receipt: any;
    let got: string | null = null;
    try {
      receipt = await (await call(GAS)).wait();
    } catch (e) {
      got = reasonOf(e);
    }
    expect(got, `${where}, ${name}`).to.equal(want);
    note(got === null ? name : `${name}: ${got}`);
    if (got !== null) return;
    for (const log of receipt.logs.filter((l: any) => l.address === integrator.target)) {
      const event = integrator.interface.parseLog(log);
      if (!event || !MONEY_EVENTS.includes(event.name)) continue;
      fresh.push(`${event.name}(${event.args.join()})`);
      if (["WithdrawalReconciled", "WithdrawalFinalized"].includes(event.name)) {
        bump(credited, event.args[1], event.args[2]);
      }
    }
  }
  let fresh: string[] = [];
  /** Payout id -> what its events said came back, over all endings. */
  const credited = new Map<bigint, bigint>();
  /** These money events came since the last look, in this order, and no others. */
  const sawEvents = (...expected: string[]) => {
    expect(fresh, `${where}: events`).to.deep.equal(expected);
    fresh = [];
  };

  // ─── Set-up ──────────────────────────────────────────────────────────────

  await time.increaseTo(start);
  const signers = await ethers.getSigners();
  const [deployer, , , , relayer, staff, pauser, treasury, nobody] = signers;
  const usdc: any = await (await ethers.getContractFactory("MockUSDC")).deploy();
  const diamond: any = await (await ethers.getContractFactory("MockDiamond")).deploy(usdc.target);
  // Costs 0.000001 USDC a unit, so a sale can have any amount and fees get rounded.
  const client: any = await (await ethers.getContractFactory("TerminalPriceClient")).deploy();
  const v3 = seed === SEED_WITH_V3 ? await deployV3(diamond.target, usdc.target) : null;
  const { integrator, safe } = await deployTerminal(
    diamond.target,
    usdc.target,
    v3 ? [v3.target] : []
  );
  const proxyImpl: string = await integrator.proxyImpl();
  const proxyCode = await ethers.provider.getCode(proxyImpl);
  const diamondItself = await actAs(diamond.target);
  await diamond.registerIntegrator(integrator.target, proxyImpl);
  await (await integrator.setDailyLimit(5)).wait(); // a day fills up in a few sales
  await usdc.mint(diamond.target, MINT);
  await diamond.setSellFee(usd("0.1")); // p2p.me's own fee for a payout: 0.1 and 0.3%
  await diamond.setSellFeeBps(30);
  await integrator.setTrustedRelayer(relayer.address);
  await integrator.setRoles(
    staff.address,
    JOB.SUPPORT | JOB.MANAGER | JOB.FINANCE | JOB.FACE_CHECK
  );
  await integrator.setRoles(pauser.address, JOB.PAUSER);
  if (v3) {
    await diamond.registerIntegrator(v3.target, await v3.proxyImpl());
    await v3.setTrustedRelayer(relayer.address);
  }

  const shops: Shop[] = [];
  const links: Link[] = [];
  const orders: Order[] = [];
  const payouts: Payout[] = [];
  let nextId = 1n; // p2p.me's next order number
  let salt = 0n;

  // The contract's settings, and where the USDC is that belongs to no shop.
  let dailyLimit = 5n;
  let linksOn = true;
  let pauserHasJob = true;
  let pausedUntil = 0n;
  let stoppedUntil = 0n;
  let stopLeft = 0n;
  const holds = { INR: 0n, BRL: 0n, all: 10n * MINUTE };
  const at = { minted: MINT, diamond: MINT, treasury: 0n, v3: 0n, fees: 0n, stray: 0n };

  for (const [i, code] of (["INR", "BRL", "INR"] as const).entries()) {
    const who = signers[i + 1];
    const onV3 = v3 !== null && i < 2;
    const home = onV3 ? v3 : integrator;
    await home.connect(who).registerMerchant(ethers.id(`upi${i}`), `Shop ${i}`, code, SECTOR);
    const s: Shop = {
      name: `shop ${i}`,
      who,
      code,
      currency: ethers.encodeBytes32String(code),
      proxy: await integrator.proxyAddress(who.address),
      known: !onV3,
      frozen: false,
      frozenOnV3: false,
      free: 0n,
      locked: new Map(),
      list: [],
      deposited: 0n,
      feeBps: 0n,
      ownLimit: 0n,
      faceDone: false,
      used: new Map(),
      waiting: new Map(),
      wallet: 0n,
      onProxy: 0n,
      strays: 0n,
    };
    shops.push(s);
    // An open link for any number of payments, and one for three payments of 2 USDC. V3
    // shops bring two more, because each V3 link is copied only once.
    const plans = [
      [0n, 0n],
      [usd(2), 3n],
      [0n, 8n],
      [usd("7.777777"), 5n],
    ];
    for (const [amount, max] of plans.slice(0, onV3 ? 4 : 2)) {
      const id = onV3 ? v3LinkIdOf(who.address, ++salt) : linkIdOf(who.address, ++salt);
      const key = onV3 ? id : salt; // V4 makes the id itself from the salt
      await home.connect(who).createLink(key, amount, s.currency, 0, max, "0x");
      const rec: Rec = { uses: 0n, strikes: 0n, revoked: false };
      links.push({ id, shop: s, amount, max, expires: 0n, [onV3 ? "v3" : "v4"]: rec });
    }
  }
  if (v3) {
    await v3.freezeMerchant(shops[1].who.address);
    shops[1].frozenOnV3 = true;
  }
  // The first second is fixed, however long the set-up took.
  moveTo(start + HOUR);
  await time.increaseTo(clock);

  // ─── What the model says ─────────────────────────────────────────────────

  const paused = () => clock < pausedUntil;
  const capOf = (s: Shop) => (s.code === "INR" ? usd(50) : usd(100));
  const limitOf = (s: Shop) => (s.ownLimit === 0n ? dailyLimit : s.ownLimit);
  const isFrozen = (s: Shop) => s.frozen || (!s.known && s.frozenOnV3);
  const unlockFor = (s: Shop) => unlockOf(clock, holds[s.code] || holds.all);
  const payoutFee = (amount: bigint) => usd("0.1") + (amount * 30n) / 10_000n;

  /** Why a new sale is refused at p2p.me's check, if it is. */
  const refusesSale = (s: Shop, amount: bigint, waiting: bigint) => {
    if (isFrozen(s)) return "MerchantIsFrozen";
    if (amount > capOf(s)) return "ExceedsPerTxCap";
    return get(s.used, today()) + waiting >= limitOf(s) ? "DailyLimitReached" : null;
  };
  /** Why a withdrawal is refused before anybody looks at the balance. */
  const refusesWithdrawal = (s: Shop, amount: bigint) => {
    if (clock < stoppedUntil) return "WithdrawalsStopped";
    if (!s.known) return "NotRegistered";
    if (s.frozen) return "MerchantIsFrozen";
    return amount === 0n ? "NothingToWithdraw" : null;
  };

  /** A V3 shop's first use of V4 copies it, with its freeze. */
  const arrive = (s: Shop) => {
    if (s.known) return;
    s.known = true;
    s.frozen ||= s.frozenOnV3;
  };
  /** The same for a V3 link: its uses come along, its strikes do not. */
  const copied = (l: Link): Rec =>
    (l.v4 ??= { uses: l.v3!.uses, strikes: 0n, revoked: l.v3!.revoked });

  /** Money for the shop, locked for its hold. */
  const lock = (s: Shop, amount: bigint) => {
    if (amount === 0n) return;
    bump(s.locked, unlockFor(s), amount);
    note(putInto(s.list, amount, unlockFor(s), clock));
  };
  /** Money for the shop that is free at once. */
  const giveBack = (s: Shop, amount: bigint) => {
    s.free += amount;
    note(putInto(s.list, amount, clock - 1n, clock));
  };
  const take = (s: Shop, amount: bigint) => {
    s.free -= amount;
    takeFrom(s.list, amount, clock);
  };
  /** `gross` came in for a sale: the shop gets it minus the fee. Returns the events. */
  const credit = (o: Order, gross: bigint) => {
    const s = o.shop;
    const fee = (gross * o.bps) / 10_000n;
    const rest = gross - fee;
    lock(s, rest);
    s.deposited += rest;
    at.fees += fee;
    if (o.bps !== s.feeBps) note("a sale with an older fee than the shop's");
    o.credited = true;
    if (o.waiting) bump(s.waiting, o.day, -1n);
    o.waiting = false;
    if (o.bound && o.link!.v4!.strikes > 0n) o.link!.v4!.strikes--;
    o.bound = false;
    const events = [`OrderCompleted(${o.id},${s.who.address},${rest},${unlockFor(s)})`];
    if (fee) events.unshift(`FeeTaken(${o.id},${s.who.address},${fee})`);
    return { rest, events };
  };
  /** What the completed sales brought in that are still waiting for their rescue. */
  const stranded = (s: Shop) =>
    total(
      orders
        .filter((o) => o.shop === s && o.state === "completed" && !o.credited)
        .map((o) => o.amount)
    );

  // ─── Sales ───────────────────────────────────────────────────────────────

  const someAmount = (s: Shop) =>
    chance(0.05) ? capOf(s) + BigInt(int(1, 9_000_000)) : BigInt(int(1, Number(capOf(s))));

  function newOrder(s: Shop, amount: bigint, link?: Link): Order {
    const o: Order = {
      id: nextId++,
      shop: s,
      amount,
      bps: s.feeBps,
      placed: clock,
      day: today(),
      waiting: !!link,
      link,
      bound: !!link,
      state: "placed",
      cameBack: false,
      credited: false,
    };
    orders.push(o);
    bump(link ? s.waiting : s.used, o.day, 1n);
    return o;
  }

  async function sale(s: Shop) {
    const amount = someAmount(s);
    const unknown = chance(0.03);
    const want = paused() ? "Paused" : unknown ? "NotRegistered" : refusesSale(s, amount, 0n);
    await send(
      "sale",
      (gas) =>
        integrator
          .connect(unknown ? nobody : s.who)
          .userPlaceOrder(client.target, 1, amount, s.currency, 1, PK, gas),
      want
    );
    if (want) return true;
    arrive(s);
    const o = newOrder(s, amount);
    sawEvents(`OrderPlaced(${o.id},${s.who.address},${amount})`);
    return true;
  }

  /** One shop sells five times in a row, which often fills its day. */
  async function busyHour() {
    const s = pick(shops);
    for (let i = 0; i < 5; i++) {
      if (i > 0) tick();
      await sale(s);
    }
    return true;
  }

  async function linkPayment() {
    const l = pick(chance(0.3) ? links.filter((x) => x.max > 0n) : links);
    const s = l.shop;
    const rec = l.v4 ?? l.v3!;
    let amount = l.amount || someAmount(s);
    if (l.amount && chance(0.15)) amount += 1n;
    const from = chance(0.03) ? nobody : relayer;
    const currency = chance(0.03) ? ethers.encodeBytes32String("ARS") : s.currency;
    let want: string | null;
    if (paused()) want = "Paused";
    else if (from === nobody) want = "OnlyTrustedRelayer";
    else if (!linksOn) want = "LinkOrdersDisabled";
    else if (rec.revoked) want = "LinkNotActive";
    else if (l.expires && clock > l.expires) want = "LinkExpired";
    else if (l.max && rec.uses >= l.max) want = "LinkAlreadyUsed";
    else if (currency !== s.currency) want = "InvalidCurrency";
    else if (l.amount && amount !== l.amount) want = "LinkAmountMismatch";
    else want = refusesSale(s, amount, get(s.waiting, today()));
    await send(
      l.v4 ? "link payment" : "first payment of a V3 link",
      (gas) =>
        integrator
          .connect(from)
          .relayerPlaceOrder(l.id, client.target, 1, amount, currency, 1, PK, gas),
      want
    );
    if (want) return true;
    arrive(s);
    copied(l).uses++;
    const o = newOrder(s, amount, l);
    sawEvents(`OrderPlaced(${o.id},${s.who.address},${amount})`);
    return true;
  }

  async function accept() {
    const placed = orders.filter((x) => x.state === "placed");
    const o = choose(
      placed.filter((x) => x.link),
      placed
    );
    if (!o) return false;
    await send("LP accepts", (gas) => diamond.simulateOrderAccepted(o.id, gas));
    o.state = "accepted";
    return true;
  }

  async function markPaid() {
    const some = orders.filter((x) => x.link);
    const ready = some.filter((x) => x.bound && x.state === "accepted");
    const o = choose(ready, some);
    if (!o) return false;
    const want = !o.bound ? "LinkNotFound" : o.state !== "accepted" ? "OrderStatusInvalid" : null;
    await send(
      "mark paid",
      (gas) => integrator.connect(relayer).relayerMarkPaid(o.link!.id, o.id, gas),
      want
    );
    if (want) return true;
    o.state = "paid";
    o.link!.v4!.strikes++;
    // Its place turns into a counted sale of TODAY.
    bump(o.shop.waiting, o.day, -1n);
    o.waiting = false;
    o.day = today();
    bump(o.shop.used, o.day, 1n);
    return true;
  }

  /**
   * p2p.me completes an order. If our callback is to fail, the proxy's code is taken away
   * for that one transaction: p2p.me swallows the error, the USDC stays on the proxy.
   */
  async function complete(o: Order, callbackWorks: boolean) {
    const s = o.shop;
    const name =
      (o.state === "cancelled" ? "complete after a cancel" : "complete") +
      (callbackWorks ? "" : ", callback fails");
    if (!callbackWorks) await setCode(proxyImpl, "0x60006000fd"); // revert
    await send(name, (gas) => diamond.simulateOrderComplete(o.id, gas));
    if (!callbackWorks) await setCode(proxyImpl, proxyCode);
    o.cameBack = o.state === "cancelled";
    o.state = "completed";
    at.diamond -= o.amount;
    if (!callbackWorks) {
      s.onProxy += o.amount;
      return sawEvents();
    }
    sawEvents(...credit(o, o.amount).events);
  }

  /** One of the shop's open sales, if it has any, ends as USDC stranded on the proxy. */
  async function strandSale(s: Shop) {
    const open = ["placed", "accepted", "paid"];
    const o = pick(orders.filter((x) => x.shop === s && open.includes(x.state)));
    if (!o) return;
    await complete(o, false);
    tick();
  }

  async function completeOne(states: State[], failures: number) {
    const some = orders.filter((x) => states.includes(x.state));
    // A link order is normally completed after its customer said "paid".
    const o = choose(
      some.filter((x) => !x.link || x.state !== "placed"),
      some
    );
    if (!o) return false;
    await complete(o, !chance(failures));
    return true;
  }

  /** What the cancel callback does, the first time. */
  function bookCancel(o: Order) {
    if (o.waiting) {
      // Never marked paid: the link gets its use back, the day its place.
      bump(o.shop.waiting, o.day, -1n);
      o.link!.v4!.uses--;
      o.bound = false;
    } else {
      bump(o.shop.used, o.day, -1n);
    }
    o.waiting = false;
    o.state = "cancelled";
    sawEvents(`OrderCancelled(${o.id},${o.shop.who.address})`);
  }
  async function cancel(o: Order) {
    await send("cancel", (gas) => diamond.simulateOrderCancelled(o.id, gas));
    bookCancel(o);
    if (!chance(0.3)) return;
    tick(); // p2p.me sends the same callback again: nothing more happens
    await send("cancel callback again", (gas) =>
      integrator.connect(diamondItself).onOrderCancel(o.id, gas)
    );
    sawEvents();
  }
  async function cancelOne() {
    const open = orders.filter((x) => ["placed", "accepted", "paid"].includes(x.state));
    const paid = open.filter((x) => x.state === "paid");
    const o = pick(paid.length && chance(0.4) ? paid : open);
    if (!o) return false;
    await cancel(o);
    return true;
  }

  async function customerCancels() {
    const some = orders.filter((x) => x.link);
    const ready = some.filter((x) => x.state === "placed" || x.state === "accepted");
    const o = choose(ready, some);
    if (!o) return false;
    const want = !linksOn
      ? "LinkOrdersDisabled"
      : !o.bound
        ? "LinkNotFound"
        : o.state !== "placed" && o.state !== "accepted"
          ? "OrderStatusInvalid"
          : null;
    await send(
      "customer cancels",
      (gas) => integrator.connect(relayer).relayerCancelOrder(o.link!.id, o.id, gas),
      want
    );
    if (!want) bookCancel(o);
    return true;
  }

  /** The use of a link order that was marked paid and cancelled comes back after a day. */
  async function releaseClaim() {
    const claims = orders.filter(
      (x) => x.bound && x.state === "cancelled" && clock > x.placed + DAY
    );
    const o = choose(
      claims,
      orders.filter((x) => x.link)
    );
    if (!o) return false;
    const early = o.state !== "cancelled" || clock <= o.placed + DAY;
    const want = !o.bound ? "LinkNotFound" : early ? "ClaimStillDisputable" : null;
    await send(
      "release a claim",
      (gas) => integrator.connect(nobody).releaseLinkClaim(o.id, gas),
      want
    );
    if (want) return true;
    o.link!.v4!.uses--;
    o.bound = false;
    return true;
  }

  /** Anybody may call this while all of the sale is there, else only the shop or the Safe. */
  async function rescue(o: Order, by: SignerWithAddress) {
    const s = o.shop;
    let want: string | null = null;
    if (o.credited) want = "UnknownWithdrawal";
    else if (o.state !== "completed") want = "WithdrawalNotCancellable";
    else if (s.payout) want = "WithdrawalInFlight";
    else if (s.onProxy === 0n)
      want = "NothingToWithdraw"; // see `close`
    else if (s.onProxy < o.amount && by !== s.who && by !== safe) want = "OnlySuperAdmin";
    await send(
      o.cameBack ? "rescue after a cancel" : "rescue",
      (gas) => integrator.connect(by).sweepStrandedBuy(o.id, gas),
      want
    );
    if (want) return;
    if (by === nobody) note("rescue by a stranger");
    const swept = least(o.amount, s.onProxy);
    s.onProxy -= swept;
    const { rest, events } = credit(o, swept);
    sawEvents(...events, `StrandedBuyRecovered(${o.id},${s.who.address},${rest})`);
  }
  async function rescueOne() {
    const waiting = orders.filter((x) => x.state === "completed" && !x.credited);
    const o = choose(waiting, orders);
    if (!o) return false;
    await rescue(o, pick([o.shop.who, safe, staff, nobody, nobody, pick(shops).who]));
    return true;
  }

  // ─── Withdrawals ─────────────────────────────────────────────────────────

  /** Mostly a part of the free money; also all of it, one unit too much, and nothing. */
  function someOf(free: bigint) {
    const r = rnd();
    if (r < 0.1) return free;
    if (r < 0.22) return free + 1n;
    if (r < 0.25) return 0n;
    return least(free, (free * BigInt(int(1, 99))) / 100n + 1n);
  }

  const withMoney = () => shops.filter((x) => x.free > 0n && !x.frozen);

  async function withdrawUSDC(s: Shop, amount: bigint) {
    const want =
      refusesWithdrawal(s, amount) ?? (amount > s.free ? "InsufficientAvailableBalance" : null);
    await send("withdraw USDC", (gas) => integrator.connect(s.who).withdrawUSDC(amount, gas), want);
    if (want) return;
    take(s, amount);
    s.wallet += amount;
    sawEvents(`WithdrawalUSDC(${s.who.address},${amount})`);
  }

  async function openPayout(s: Shop, amount: bigint) {
    let want = refusesWithdrawal(s, amount);
    if (!want && s.payout) want = "WithdrawalInFlight";
    if (!want && amount > s.free) want = "InsufficientAvailableBalance";
    await send(
      "open a payout",
      (gas) => integrator.connect(s.who).withdrawFiat(amount, 1, PK, "", gas),
      want
    );
    if (want) return;
    take(s, amount);
    s.onProxy += amount;
    s.payout = {
      id: nextId++,
      shop: s,
      amount,
      extra: 0n,
      fee: 0n,
      taken: 0n,
      paidBack: 0n,
      returned: 0n,
      state: "placed",
      delivered: false,
      disputed: false,
      settled: false,
      finalized: false,
    };
    payouts.push(s.payout);
    sawEvents(`WithdrawalFiat(${s.who.address},${s.payout.id},${s.currency},${amount})`);
  }

  async function deliver(p: Payout, mode: "" | "p2p.me does nothing" | "p2p.me cancels in it") {
    const s = p.shop;
    const fee = payoutFee(p.amount) + p.extra;
    const by = chance(0.04) ? staff : s.who;
    const odd =
      mode &&
      (mode === "p2p.me does nothing" ? "setForceSellUpiNoOp" : "setForceSellUpiAutoCancel");
    if (odd) {
      await send(odd, (gas) => diamond[odd](true, gas));
      tick();
    }
    let want: string | null = null;
    if (by !== s.who) want = "OnlyMerchant";
    else if (p.settled || p.delivered) want = "WithdrawalAlreadySettled";
    else if (s.frozen) want = "MerchantIsFrozen";
    else if (p.state !== "accepted") want = "WithdrawalNotDeliverable";
    else if (fee > s.free) want = "InsufficientAvailableBalance";
    else if (mode === "p2p.me does nothing") want = "WithdrawalNotDeliverable";
    await send(
      mode ? `make the payout, ${mode}` : "make the payout",
      (gas) => integrator.connect(by).deliverFiatPayout(p.id, "enc", gas),
      want
    );
    if (odd) {
      tick();
      await send(odd, (gas) => diamond[odd](false, gas));
    }
    if (want) return;
    take(s, fee);
    p.fee = fee;
    s.onProxy += fee;
    if (mode === "p2p.me cancels in it") {
      p.state = "cancelled"; // everything is still there
      return sawEvents();
    }
    p.taken = p.amount + fee - p.extra;
    s.onProxy -= p.taken;
    at.diamond += p.taken;
    p.delivered = true;
    p.state = "paid";
    sawEvents(`WithdrawalUpiDelivered(${p.id},${p.amount + fee})`);
  }

  /** USDC from p2p.me for a payout comes to the proxy, next to whatever lies there. */
  function payBack(p: Payout, amount: bigint) {
    const s = p.shop;
    if (amount === 0n) return;
    if (s.payout && s.payout !== p) note("p2p.me pays back, next to another payout");
    if (stranded(s) > 0n) note("p2p.me pays back, next to a sale");
    p.paidBack = amount;
    s.onProxy += amount;
  }
  /** p2p.me cancels a payout, and pays back what it had already taken. */
  async function cancelPayout(p: Payout, name?: string) {
    name ??= p.taken ? "p2p.me refunds a payout" : "p2p.me cancels a payout";
    await send(name, (gas) => diamond.cancelSellOrder(p.id, gas));
    p.state = "cancelled";
    at.diamond -= p.taken;
    payBack(p, p.taken);
  }
  async function acceptPayout(p: Payout) {
    await send("LP accepts a payout", (gas) => diamond.acceptSellOrder(p.id, "lp", gas));
    p.state = "accepted";
  }
  async function completePayout(p: Payout) {
    await send("p2p.me completes a payout", (gas) => diamond.completeSellOrder(p.id, gas));
    p.state = "completed";
  }
  /** Puts a dispute on a payout: an open one (status 1), or one p2p.me has ruled on (2). */
  async function dispute(p: Payout, name: string, raisedBy: number, status: number) {
    await send(name, (gas) => diamond.setSellDispute(p.id, raisedBy, status, gas));
    p.disputed = true;
    tick();
  }

  /**
   * A payout that p2p.me completed and has not paid for since: it does that once at most.
   * Better if the shop has another one in flight, and half the time next to a stranded sale:
   * then their USDC lies on the same proxy.
   */
  async function oneThatWentThrough() {
    const some = payouts.filter((x) => x.state === "completed" && x.paidBack === 0n);
    const crowded = some.filter((x) => x.shop.payout && x.shop.payout !== x);
    const p = pick(crowded.length > 0 && chance(0.6) ? crowded : some);
    if (p && chance(0.5)) await strandSale(p.shop);
    return p;
  }
  /**
   * p2p.me takes back that a payout is completed, before or after finalizeWithdrawal: the
   * order is cancelled and all it took goes to the shop's proxy, mostly as the ruling on a
   * dispute. p2p.me does this in one transaction. The mock has no function for it, so its
   * record says PAID again for a moment (the records are mapping 6, the status is word 3).
   */
  async function reversePayout() {
    const p = await oneThatWentThrough();
    if (!p) return false;
    const ruled = chance(0.75);
    if (ruled) await dispute(p, "p2p.me rules on a payout", 0, 2);
    const record = ethers.solidityPackedKeccak256(["uint256", "uint256"], [p.id, 6]);
    await setStorageAt(diamond.target, BigInt(record) + 3n, 2);
    await cancelPayout(p, `p2p.me reverses a completed payout${ruled ? "" : ", no dispute"}`);
    return true;
  }
  /** Or its insurance pays, all but one unit or only a part, and the order stays completed. */
  async function insurePayout() {
    const p = await oneThatWentThrough();
    if (!p || p.amount === 1n) return false;
    const most = p.amount - 1n;
    const paid = chance(0.7) ? most : least(most, (most * BigInt(int(1, 99))) / 100n + 1n);
    await send("p2p.me's insurance pays for a completed payout", (gas) =>
      usdc.mint(p.shop.proxy, paid, gas)
    );
    at.minted += paid;
    payBack(p, paid);
    return true;
  }

  /** A payout that simply goes on, in one step: until it is made, completed, or closed. */
  async function wholePayout() {
    const s = pick(withMoney().filter((x) => !x.payout && x.free > usd(2)));
    if (!s || clock < stoppedUntil) return false;
    await openPayout(s, (s.free * BigInt(int(1, 50))) / 100n); // the rest pays p2p.me's fee
    const p = s.payout!;
    tick();
    await acceptPayout(p);
    tick();
    await deliver(p, "");
    if (!p.delivered || chance(0.35)) return true; // not made: somebody else tried
    tick();
    await completePayout(p);
    if (chance(0.5)) return true;
    tick();
    return close(p, "finalizeWithdrawal", nobody);
  }

  async function payoutStep() {
    const going = payouts.filter((x) => x.state !== "completed" && x.state !== "cancelled");
    // p2p.me also goes on with one that was abandoned here, and mostly refunds it.
    const p = choose(
      going.filter((x) => !x.settled || x.delivered),
      going
    );
    if (!p) return false;
    const r = rnd();
    if (p.state === "placed") {
      if (r < 0.9) {
        await acceptPayout(p);
        if (chance(0.5)) return true;
        tick();
        p.extra = BigInt(int(1, 900_000));
        const announced = p.amount + payoutFee(p.amount) + p.extra;
        await send("p2p.me announces more than it will take", (gas) =>
          diamond.setActualUsdtAmountOverride(p.id, announced, gas)
        );
      } else await cancelPayout(p);
    } else if (p.state === "accepted") {
      if (p.shop.free < payoutFee(p.amount) + p.extra && !p.settled && chance(0.8)) return false;
      if (r < 0.7) await deliver(p, "");
      else if (r < 0.8) await deliver(p, "p2p.me does nothing");
      else if (r < 0.92) await deliver(p, "p2p.me cancels in it");
      else await cancelPayout(p);
    } else if (r < (p.settled ? 0.3 : 0.7)) await completePayout(p);
    else {
      if (r > 0.8) await dispute(p, "dispute a payout", 1, 1);
      await cancelPayout(p);
    }
    return true;
  }

  const ENDINGS = [
    "finalizeWithdrawal",
    "reconcileWithdrawal",
    "adminAbortWithdrawal",
    "adminForceSettle",
    "adminForceUnwedge",
    "adminForceAbandonWedge",
  ];
  /** What a payout can still give back: what was put in, minus what came back before. */
  const room = (p: Payout) => p.amount + p.fee - p.returned;
  /**
   * What the proxy got for it and the shop has not: what p2p.me left, and what p2p.me paid
   * back. Below 0 if the payout brought the shop other USDC from the proxy (see `close`).
   */
  const toCome = (p: Payout) => room(p) - p.taken + p.paidBack;

  /**
   * Closes a payout. finalizeWithdrawal is for one that went through: it brings back what
   * p2p.me left of it. The others bring back what is on the proxy, up to the whole payout.
   *
   * A closed payout opens again for money that comes later, until all that was put in is
   * back. Only while the shop has no other payout in flight: its USDC is on the same proxy.
   *
   * What an ending takes can be the USDC of a stranded sale, or what p2p.me paid back for
   * another payout. Then the shop has it already, and the rescue of that sale or the ending
   * of that other payout finds less or nothing.
   */
  async function close(p: Payout, how: string, by: SignerWithAddress) {
    const s = p.shop;
    const again = p.settled;
    let want: string | null = null;
    if (how.startsWith("admin") && by !== staff && by !== safe)
      want = `MissingRole(${JOB.FINANCE})`;
    else if (again && room(p) === 0n) want = "WithdrawalAlreadySettled";
    else if (again && s.payout) want = "WithdrawalInFlight";
    else if (how === "finalizeWithdrawal") {
      if (again) want = "WithdrawalAlreadySettled";
      else if (p.state !== "completed") want = "WithdrawalNotCancellable";
    } else if (how === "reconcileWithdrawal") {
      if (p.state !== "cancelled" || p.disputed) want = "WithdrawalNotCancellable";
    } else if (how === "adminForceSettle") {
      if (p.state !== "cancelled") want = "WithdrawalNotCancellable";
    } else if (how === "adminAbortWithdrawal" && p.delivered) want = "FiatAlreadyDelivered";
    else if (!s.frozen) want = "MerchantNotFrozen";

    const most = room(p) - (how === "finalizeWithdrawal" ? p.taken : 0n);
    const back = most > 0n ? least(most, s.onProxy) : 0n;
    const name = again ? `${how}, closed before` : how;
    await send(name, (gas) => integrator.connect(by)[how](p.id, gas), want);
    if (again && want) note(`a closed payout: ${want}`);
    if (want) return true;
    const ofSales = stranded(s);
    if (ofSales > 0n) note(`${name}, next to a sale`);
    if (how === "finalizeWithdrawal" && back) note(`${how}, with a rest`);
    if (s.onProxy >= ofSales && s.onProxy - back < ofSales) {
      note("the USDC of a sale came back with a payout");
    }
    const ofOthers = payouts.filter((x) => x !== p && x.shop === s && toCome(x) > 0n);
    if (ofOthers.length > 0 && back > toCome(p)) note("what came for one payout went to another");
    if (again && back === 0n) note("a closed payout: nothing came");
    if (back > 0n && toCome(p) > 0n && p.paidBack > 0n && how !== "finalizeWithdrawal") {
      if (p.state === "completed") note("insurance money taken in");
      else if (again) {
        const first = p.finalized ? "finalizeWithdrawal" : "adminForceAbandonWedge";
        note(`a closed payout: its refund, after ${first}`);
      }
    }

    s.onProxy -= back;
    p.returned += back;
    // Free at once only if it was never made and nobody froze the shop.
    if (how === "reconcileWithdrawal" && !p.delivered && !s.frozen) giveBack(s, back);
    else lock(s, back);
    if (how === "finalizeWithdrawal") p.finalized = true;
    if (how !== "adminForceUnwedge" || room(p) === 0n) {
      p.settled = true;
      s.payout = undefined;
    }
    const event = how === "finalizeWithdrawal" ? "WithdrawalFinalized" : "WithdrawalReconciled";
    sawEvents(`${event}(${s.who.address},${p.id},${back})`);
    return true;
  }
  /** The way out that fits the payout. The last two also take in what an insurance paid. */
  const wayOut = (p: Payout) => {
    if (p.state === "completed" && !p.settled) return "finalizeWithdrawal";
    if (p.state === "cancelled") return p.disputed ? "adminForceSettle" : "reconcileWithdrawal";
    if (!p.delivered) return "adminAbortWithdrawal";
    return pick(["adminForceUnwedge", "adminForceAbandonWedge"]);
  };
  async function closeOne() {
    const open = payouts.filter((x) => !x.settled);
    const over = open.filter((x) => x.state === "completed" || x.state === "cancelled");
    const late = payouts.filter((x) => x.settled && toCome(x) > 0n);
    const p = choose([...over, ...open.filter((x) => x.shop.frozen), ...late], payouts);
    if (!p) return false;
    const how = chance(0.55) ? wayOut(p) : pick(p.shop.frozen ? ENDINGS.slice(2) : ENDINGS);
    const anyone = !how.startsWith("admin") || chance(0.08);
    return close(p, how, anyone ? nobody : pick([staff, safe]));
  }

  /**
   * A shop with an open payout is frozen, then FINANCE ends that payout. Best is one that
   * p2p.me has taken and not finished; then one of the shop's sales gets stranded first.
   *
   * What an insurance paid for a closed payout is taken in like this too. Now and then
   * FINANCE looks at a closed one for which nothing came.
   */
  async function freezeAndClose() {
    const cold = payouts.filter((x) => !x.shop.frozen);
    const through = cold.filter((x) => x.settled && x.state === "completed" && room(x) > 0n);
    const insured = through.filter((x) => toCome(x) > 0n);
    const open = cold.filter((x) => !x.settled);
    const taken = open.filter((x) => x.state === "paid");
    const lists = [chance(0.5) ? insured : [], chance(0.15) ? through : [], taken];
    if (chance(0.5)) lists.push(open);
    const p = pick(lists.find((list) => list.length > 0) ?? []);
    if (!p) return false;
    if (p.state === "paid") await strandSale(p.shop);
    await freezeOrNot(p.shop, staff);
    tick();
    await close(p, chance(0.5) ? wayOut(p) : pick(ENDINGS.slice(2)), pick([staff, safe]));
    return true;
  }

  // ─── The team ────────────────────────────────────────────────────────────

  async function freezeOrNot(s: Shop, by: SignerWithAddress) {
    const job = s.frozen ? JOB.MANAGER : JOB.SUPPORT;
    const want = by === nobody ? `MissingRole(${job})` : null;
    const call = s.frozen ? "unfreezeMerchant" : "freezeMerchant";
    await send(call, (gas) => integrator.connect(by)[call](s.who.address, gas), want);
    if (!want) s.frozen = !s.frozen;
    return true;
  }
  const freezeOne = () => {
    const cold = shops.filter((x) => x.frozen);
    return freezeOrNot(
      pick(cold.length && chance(0.85) ? cold : shops),
      chance(0.1) ? nobody : staff
    );
  };

  async function setFee() {
    const s = pick(shops);
    const bps = pick([0n, 1n, 50n, 250n, 333n, 1000n, 5000n, 10_000n, 10_001n]);
    const by = chance(0.1) ? staff : safe;
    const want = by === staff ? "OnlySuperAdmin" : bps > 10_000n ? "LimitOutOfBounds" : null;
    await send("setFee", (gas) => integrator.connect(by).setFee(s.who.address, bps, gas), want);
    if (!want) s.feeBps = bps;
    return true;
  }

  async function setHold() {
    const hold = pick([MINUTE, 10n * MINUTE, HOUR, 6n * HOUR, 36n * HOUR, 3n * DAY]);
    const which = pick(["INR", "BRL", "all"] as const);
    if (which === "all") {
      await send("setSettlementPeriod", (gas) => integrator.setSettlementPeriod(hold, gas));
      holds.all = hold;
      return true;
    }
    const own = chance(0.3) ? 0n : hold; // 0 = the one for everyone again
    const currency = ethers.encodeBytes32String(which);
    await send("setLockPeriod", (gas) => integrator.setLockPeriod(currency, own, gas));
    holds[which] = own;
    return true;
  }

  async function pause() {
    if (paused() ? chance(0.8) : chance(0.1)) {
      const by = chance(0.15) ? pauser : safe;
      const want = by === pauser ? "OnlySuperAdmin" : paused() ? null : "PauseUnchanged";
      await send("unpause", (gas) => integrator.connect(by).unpause(gas), want);
      if (!want) pausedUntil = 0n;
      return true;
    }
    if (!pauserHasJob && chance(0.5)) {
      await send("give PAUSER back", (gas) => integrator.setRoles(pauser.address, JOB.PAUSER, gas));
      pauserHasJob = true;
      return true;
    }
    const by = pick([pauser, pauser, safe]);
    let want: string | null = null;
    if (by === pauser && !pauserHasJob) want = `MissingRole(${JOB.PAUSER})`;
    else if (paused()) want = "PauseUnchanged";
    await send("pause", (gas) => integrator.connect(by).pause(gas), want);
    if (want) return true;
    pausedUntil = clock + STOP;
    if (by === pauser) pauserHasJob = false; // once, then the Safe has to give it back
    return true;
  }

  async function stopWithdrawals() {
    const running = clock < stoppedUntil;
    if (running ? chance(0.8) : chance(0.15)) {
      await send(
        "resumeWithdrawals",
        (gas) => integrator.resumeWithdrawals(gas),
        running ? null : "PauseUnchanged"
      );
      if (!running) return true;
      stopLeft = stoppedUntil - clock;
      stoppedUntil = clock;
      return true;
    }
    // A full 72 hours only 7 days after the last stop ended, else what is left of it.
    const left = clock >= stoppedUntil + 7n * DAY ? STOP : stopLeft;
    const want = running || left === 0n ? "PauseUnchanged" : null;
    await send("stopWithdrawals", (gas) => integrator.stopWithdrawals(gas), want);
    if (want) return true;
    stopLeft = 0n;
    stoppedUntil = clock + left;
    return true;
  }

  async function setLimits() {
    const s = pick(shops);
    const r = rnd();
    if (r < 0.35) {
      const by = chance(0.1) ? nobody : staff;
      const shop = chance(0.9);
      let want: string | null = null;
      if (by === nobody) want = `MissingRole(${JOB.FACE_CHECK})`;
      else if (!shop) want = "NotRegistered";
      else if (s.faceDone || (s.ownLimit !== 0n && s.ownLimit < 25n)) want = "LimitAlreadySet";
      await send(
        "confirmFace",
        (gas) => integrator.connect(by).confirmFace(shop ? s.who.address : nobody.address, gas),
        want
      );
      if (want) return true;
      arrive(s);
      s.faceDone = true;
      if (limitOf(s) < 30n) s.ownLimit = 30n;
      return true;
    }
    if (r < 0.8) {
      const limit = pick([0n, BigInt(int(1, 4)), BigInt(int(5, 30)), 31n]);
      const want = limit > 30n ? "LimitOutOfBounds" : null;
      await send(
        "setMerchantDailyLimit",
        (gas) => integrator.connect(staff).setMerchantDailyLimit(s.who.address, limit, gas),
        want
      );
      if (!want) s.ownLimit = limit;
      return true;
    }
    dailyLimit = BigInt(int(2, 6));
    await send("setDailyLimit", (gas) => integrator.setDailyLimit(dailyLimit, gas));
    return true;
  }

  async function skim() {
    const excess = at.fees + at.stray;
    const want = excess === 0n ? "NothingToSkim" : null;
    await send("skimExcess", (gas) => integrator.skimExcess(treasury.address, gas), want);
    if (want) return true;
    at.fees = 0n;
    at.stray = 0n;
    at.treasury += excess;
    sawEvents(`ExcessSkimmed(${treasury.address},${excess})`);
    return true;
  }

  /** Somebody sends USDC to the contract, or to a shop's proxy, for no reason. */
  async function strayTransfer() {
    const amount = BigInt(int(1, 3_000_000));
    const s = chance(0.5) ? pick(shops) : null;
    await send(s ? "stray USDC to a proxy" : "stray USDC to the contract", (gas) =>
      usdc.mint(s ? s.proxy : integrator.target, amount, gas)
    );
    at.minted += amount;
    if (s) {
      s.onProxy += amount;
      s.strays += amount;
    } else at.stray += amount;
    return true;
  }

  // ─── Links ───────────────────────────────────────────────────────────────

  async function newLink() {
    if (links.length >= (v3 ? 18 : 14)) return false;
    const s = pick(shops);
    const amount = chance(0.5) ? 0n : BigInt(int(1, 20_000_000));
    const max = BigInt(pick([0, 1, 1, 3, 8]));
    const expires = chance(0.3) ? clock + BigInt(int(1, 5)) * DAY : 0n;
    const want = paused() ? "Paused" : isFrozen(s) ? "MerchantIsFrozen" : null;
    await send(
      "createLink",
      (gas) =>
        integrator
          .connect(s.who)
          .createLink(salt + 1n, amount, s.currency, expires, max, "0x", gas),
      want
    );
    if (want) return true;
    arrive(s);
    const v4: Rec = { uses: 0n, strikes: 0n, revoked: false };
    links.push({ id: linkIdOf(s.who.address, ++salt), shop: s, amount, max, expires, v4 });
    return true;
  }

  async function linkAdmin() {
    if (!linksOn || chance(0.25)) {
      const on = !linksOn;
      await send("setLinkOrdersEnabled", (gas) => integrator.setLinkOrdersEnabled(on, gas));
      linksOn = on;
      return true;
    }
    const l = pick(links);
    const by = pick([l.shop.who, staff, nobody]);
    const call = chance(0.35) ? "revokeLink" : "resetLinkStrikes";
    let want: string | null = null;
    if (by === nobody || (call === "revokeLink" && by === staff)) want = "NotLinkOwner";
    else if (call === "revokeLink" && (l.v4 ?? l.v3!).revoked) want = "LinkNotActive";
    await send(call, (gas) => integrator.connect(by)[call](l.id, gas), want);
    if (want) return true;
    if (call === "revokeLink") copied(l).revoked = true;
    else copied(l).strikes = 0n;
    return true;
  }

  // ─── V3, for the shops that come from there ──────────────────────────────

  async function onV3() {
    if (!v3) return false;
    const r = rnd();
    if (r < 0.2) {
      const s = pick(shops.slice(0, 2));
      const call = s.frozenOnV3 ? "unfreezeMerchant" : "freezeMerchant";
      await send(`V3: ${call}`, (gas) => v3.connect(deployer)[call](s.who.address, gas));
      s.frozenOnV3 = !s.frozenOnV3;
      return true;
    }
    if (r < 0.3) {
      const s = pick(shops);
      const name = s.known ? "importMerchant, again" : "importMerchant";
      await send(name, (gas) => integrator.connect(nobody).importMerchant(s.who.address, gas));
      arrive(s);
      return true;
    }
    // Its links can still be paid there. V4 sees that until it has a copy of its own.
    const l = pick(links.filter((x) => x.v3));
    if (r < 0.35) {
      const want = l.v3!.revoked ? "LinkNotActive" : null;
      await send("V3: revokeLink", (gas) => v3.connect(l.shop.who).revokeLink(l.id, gas), want);
      l.v3!.revoked = true;
      return true;
    }
    const amount = l.amount || BigInt(int(1, 50_000_000));
    let want: string | null = null;
    if (l.v3!.revoked) want = "LinkNotActive";
    else if (l.max && l.v3!.uses >= l.max) want = "LinkAlreadyUsed";
    else if (l.shop.frozenOnV3) want = "MerchantIsFrozen";
    await send(
      l.v4 ? "V3: payment of a link V4 has copied" : "V3: link payment",
      (gas) =>
        v3
          .connect(relayer)
          .relayerPlaceOrder(l.id, client.target, 1, amount, l.shop.currency, 1, PK, gas),
      want
    );
    if (want) return true;
    const id = nextId++;
    tick();
    if (chance(0.4)) {
      await send("V3: cancel", (gas) => diamond.simulateOrderCancelled(id, gas));
      return true;
    }
    await send("V3: complete", (gas) => diamond.simulateOrderComplete(id, gas));
    l.v3!.uses++;
    at.diamond -= amount;
    at.v3 += amount;
    return true;
  }

  async function wait() {
    const r = rnd();
    const seconds = r < 0.5 ? int(30, 900) : r < 0.85 ? int(3600, 6 * 3600) : int(86400, 3 * 86400);
    moveTo(clock + BigInt(seconds));
    note("wait");
    return true;
  }

  // ─── The comparison ──────────────────────────────────────────────────────

  const listText = (list: Entry[]) => list.map((e) => `${e[0]}@${e[1]}`).join(" ");
  /** The locked amounts in time order: what each sale's own hold says, wherever it is. */
  const lockedText = (list: Entry[]) =>
    listText(list.filter((e) => e[1] >= clock).sort((a, b) => Number(a[1] - b[1])));

  async function compare() {
    sawEvents(); // none is left that the step did not expect
    const is: string[] = [];
    const must: string[] = [];
    let ofShops = 0n;
    let elsewhere = 0n;
    for (const s of shops) {
      const [balance, buckets, [used, limit], wallet, onProxy] = await Promise.all([
        integrator.getMerchantBalance(s.who.address),
        integrator.getMerchantBuckets(s.who.address),
        integrator.getDailyTxInfo(s.who.address),
        usdc.balanceOf(s.who.address),
        usdc.balanceOf(s.proxy),
      ]);
      const [locked, free, deposited, frozen] = balance;
      const list = buckets.map((b: any): Entry => [b.amount, b.unlockTimestamp]);
      is.push(
        `${s.name}: free ${free}, locked ${locked} = ${lockedText(list)}`,
        `  list ${listText(list)}`,
        `  deposited ${deposited}, frozen ${frozen}, sales today ${used} of ${limit}`,
        `  wallet ${wallet}, proxy ${onProxy}`
      );
      must.push(
        `${s.name}: free ${s.free}, locked ${total([...s.locked.values()])} = ` +
          lockedText([...s.locked].map(([unlock, amount]): Entry => [amount, unlock])),
        `  list ${listText(s.list)}`,
        `  deposited ${s.deposited}, frozen ${s.frozen}, ` +
          `sales today ${get(s.used, today())} of ${limitOf(s)}`,
        `  wallet ${s.wallet}, proxy ${s.onProxy}`
      );
      ofShops += locked + free;
      elsewhere += wallet + onProxy;
    }
    const records = await Promise.all(links.map((l) => integrator.getLink(l.id)));
    for (const [i, r] of records.entries()) {
      const l = links[i];
      const m = l.v4 ?? { ...l.v3!, strikes: 0n };
      is.push(`link ${i}: ${r.uses} uses, ${r.strikes} strikes, status ${r.status}`);
      must.push(`link ${i}: ${m.uses} uses, ${m.strikes} strikes, status ${m.revoked ? 1 : 0}`);
      expect(l.max === 0n || r.uses <= l.max, `${where}: LINK LIMIT of link ${i}`).to.equal(true);
    }
    const paid = await Promise.all(payouts.map((p) => integrator.withdrawals(p.id)));
    for (const [i, w] of paid.entries()) {
      const p = payouts[i];
      is.push(
        `payout ${p.id}: put in ${w.amount} and ${w.feeAdvanced}, taken ${w.taken}, ` +
          `returned ${w.returned}, made ${w.upiDelivered}, closed ${w.settled} ${w.slotFreed}`
      );
      must.push(
        `payout ${p.id}: put in ${p.amount} and ${p.fee}, taken ${p.taken}, ` +
          `returned ${p.returned}, made ${p.delivered}, closed ${p.settled} ${p.settled}`
      );
    }
    const [owed, held, inDiamond, inTreasury, inV3] = await Promise.all([
      integrator.totalOwed(),
      usdc.balanceOf(integrator.target),
      usdc.balanceOf(diamond.target),
      usdc.balanceOf(treasury.address),
      v3 ? usdc.balanceOf(v3.target) : 0n,
    ]);
    const owing = total(shops.map((s) => s.free + total([...s.locked.values()])));
    is.push(`owes ${owed}, holds ${held}`, `p2p.me ${inDiamond}, Safe ${inTreasury}, V3 ${inV3}`);
    must.push(
      `owes ${owing}, holds ${owing + at.fees + at.stray}`,
      `p2p.me ${at.diamond}, Safe ${at.treasury}, V3 ${at.v3}`
    );
    expect(is.join("\n"), where).to.equal(must.join("\n"));

    // The first three rules and the last one again, from the contract's own numbers and
    // without the model.
    expect(held >= owed, `${where}: SOLVENCY, holds ${held}, owes ${owed}`).to.equal(true);
    expect(owed, `${where}: BOOKKEEPING`).to.equal(ofShops);
    expect(held + inDiamond + inTreasury + inV3 + elsewhere, `${where}: CONSERVATION`).to.equal(
      at.minted
    );
    for (const [i, w] of paid.entries()) {
      const which = `${where}: PAYOUTS, ${payouts[i].id} gave back ${w.returned}`;
      expect(w.returned <= w.amount + w.feeAdvanced, which).to.equal(true);
      expect(w.returned, which).to.equal(get(credited, payouts[i].id));
    }
  }

  // ─── The run ─────────────────────────────────────────────────────────────

  type Step = [weight: number, name: string, step: () => Promise<boolean>];
  const steps: Step[] = [
    [12, "sale", () => sale(pick(shops))],
    [3, "busy hour", busyHour],
    [20, "link payment", linkPayment],
    [14, "accept", accept],
    [16, "mark paid", markPaid],
    [16, "complete", () => completeOne(["accepted", "paid", "placed"], 0.15)],
    [7, "cancel", cancelOne],
    [5, "customer cancels", customerCancels],
    [5, "complete after a cancel", () => completeOne(["cancelled"], 0.6)],
    [16, "rescue", rescueOne],
    [5, "release a claim", releaseClaim],
    [
      5,
      "withdraw USDC",
      async () => {
        const s = choose(withMoney(), shops);
        if (s) await withdrawUSDC(s, someOf(s.free));
        return !!s;
      },
    ],
    [
      18,
      "open a payout",
      async () => {
        const s = choose(
          withMoney().filter((x) => !x.payout),
          shops
        );
        if (s) await openPayout(s, someOf(s.free));
        return !!s;
      },
    ],
    [9, "whole payout", wholePayout],
    [36, "payout step", payoutStep],
    [14, "close a payout", closeOne],
    [8, "reverse a payout", reversePayout],
    [7, "insurance", insurePayout],
    [5, "freeze", freezeOne],
    [8, "freeze and close a payout", freezeAndClose],
    [4, "fee", setFee],
    [4, "hold", setHold],
    [4, "pause", pause],
    [4, "stop withdrawals", stopWithdrawals],
    [4, "limits", setLimits],
    [2, "skim", skim],
    [3, "stray", strayTransfer],
    [3, "new link", newLink],
    [4, "link admin", linkAdmin],
    [14, "V3", onV3],
    [9, "wait", wait],
  ];
  // A shuffled deck with `weight` cards of each: so every kind of step comes up as often
  // as it should, only the order is random.
  let deck: Step[] = [];
  const draw = (): Step => {
    if (deck.length === 0) deck = steps.flatMap((step) => Array<Step>(step[0]).fill(step));
    return deck.splice(int(0, deck.length - 1), 1)[0];
  };
  /** What is switched off right now. It blocks many steps, so it must not stay off long. */
  const switchedOff = (): Step[] =>
    steps.filter(
      ([, name]) =>
        (name === "pause" && paused()) ||
        (name === "stop withdrawals" && clock < stoppedUntil) ||
        (name === "link admin" && !linksOn) ||
        (name === "freeze" && shops.some((s) => s.frozen))
    );

  await compare();
  for (let n = 1; n <= STEPS; n++) {
    tick();
    let done = false;
    while (!done) {
      const off = switchedOff();
      const [, name, step] = off.length && chance(0.12) ? pick(off) : draw();
      where = `seed ${seed}, step ${n} (${name})`;
      done = await step(); // false = nothing to do for this one, so another
    }
    if (mined !== clock) await time.increaseTo(clock);
    mined = clock;
    await compare();
  }

  // ─── The end: everybody gets their money, and nothing is left ────────────

  const end = async (name: string, action: () => Promise<any>) => {
    where = `seed ${seed}, at the end (${name})`;
    tick();
    await action();
    if (mined !== clock) await time.increaseTo(clock);
    mined = clock;
    await compare();
  };
  if (clock < stoppedUntil) {
    await end("resume withdrawals", async () => {
      await send("resumeWithdrawals", (gas) => integrator.resumeWithdrawals(gas));
      stoppedUntil = clock;
    });
  }
  for (const s of shops) {
    if (!s.known) {
      await end("import", async () => {
        await send("importMerchant", (gas) => integrator.importMerchant(s.who.address, gas));
        arrive(s);
      });
    }
    if (s.frozen) {
      await end("unfreeze", async () => {
        await send("unfreezeMerchant", (gas) => integrator.unfreezeMerchant(s.who.address, gas));
        s.frozen = false;
      });
    }
  }
  // p2p.me ends every payout. One that was abandoned is refunded at last.
  for (const p of payouts) {
    if (p.state === "paid" && !p.settled) {
      await end("complete a payout", () => completePayout(p));
    } else if (p.state !== "completed" && p.state !== "cancelled") {
      await end("cancel a payout", () => cancelPayout(p));
    }
    if (!p.settled) await end("close a payout", () => close(p, wayOut(p), staff));
  }
  for (const o of orders.filter((x) => ["placed", "accepted", "paid"].includes(x.state))) {
    await end("cancel an order", () => cancel(o));
  }
  for (const o of orders.filter((x) => x.state === "completed" && !x.credited)) {
    const all = o.shop.onProxy >= o.amount;
    await end("rescue a sale", () => rescue(o, all ? nobody : o.shop.who));
  }
  // What p2p.me paid back for closed payouts. The payouts it is for come first, then any
  // other with room: a sale can be closed with less because a payout had its USDC, and when
  // that payout gets its own refund later, this USDC is for nobody in the books.
  for (const p of [...payouts.filter((x) => toCome(x) > 0n), ...payouts]) {
    const s = p.shop;
    if (s.onProxy <= s.strays || room(p) === 0n) continue;
    if (p.state === "completed" && !s.frozen) await end("freeze", () => freezeOrNot(s, safe));
    await end("take in what came later", () => close(p, wayOut(p), staff));
  }
  for (const s of shops) {
    if (s.frozen) await end("unfreeze", () => freezeOrNot(s, safe));
    // What is left on a proxy is not the shop's: at most what strangers sent there. It is
    // for no payout and no sale, so nothing asks for it.
    expect(s.onProxy <= s.strays, `${where}: money of ${s.name} is left`).to.equal(true);
  }
  await end("wait for the last hold", async () => moveTo(clock + 40n * DAY));
  for (const s of shops.filter((x) => x.free > 0n)) {
    await end("withdraw everything", () => withdrawUSDC(s, s.free));
  }
  if (at.fees + at.stray > 0n) await end("collect the fees", skim);
  expect(await integrator.totalOwed()).to.equal(0n);
  expect(await usdc.balanceOf(integrator.target)).to.equal(0n);
  return counts;
}
