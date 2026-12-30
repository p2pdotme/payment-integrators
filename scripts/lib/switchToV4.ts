/**
 * The day we change from V3 to V4: the logic behind four small scripts.
 *
 *   scripts/v4-shop-limits.ts    which shops need a limit of their own, and which
 *   scripts/v4-move-shops.ts     copies every shop from the old contracts to V4
 *   scripts/v4-compare.ts        compares every shop on the old contracts with V4
 *   scripts/v4-compare-code.ts   compares the deployed code with this source
 *
 * Nothing here prints or reads process.env, so the tests can call it.
 *
 * Two rules hold everywhere. A read that fails is tried again and then STOPS the run with
 * its error: it never counts as "nothing there". And what the events say must agree with
 * what the contracts say, so an event that a node left out is noticed.
 */
import { ethers } from "ethers";
import type { Log, Provider, Signer } from "ethers";
import { errorText, routerToContinue } from "./chain";
import { batchFile, safeCall } from "./safeBatch";

// ─── The setup file ──────────────────────────────────────────────────────

export const LIBRARIES = [
  "PaymentLinksLib",
  "MerchantRegistryLib",
  "SettlementLib",
  "MerchantImportLib",
] as const;

/** An integrator from before V4. `fromBlock` is the block it was created in. */
export type OldContract = { name: string; address: string; fromBlock: number };

/**
 * All addresses the scripts need, in one JSON file written by hand:
 *
 *   {
 *     "chainId": 8453,
 *     "diamond": "0x…",
 *     "usdc": "0x…",
 *     "previousRouter": "0x…",
 *     "old": [
 *       { "name": "V3", "address": "0x…", "fromBlock": 123 },
 *       { "name": "V2", "address": "0x…", "fromBlock": 45 }
 *     ],
 *     "v4": {
 *       "integrator": "0x…",
 *       "router": "0x…",
 *       "priceClient": "0x…",
 *       "libraries": { "PaymentLinksLib": "0x…", … }
 *     }
 *   }
 *
 * `old` is newest first, exactly the list V4 was created with. `previousRouter` is V3's
 * LinkRouter (the zero address if there is none).
 */
export type Setup = {
  chainId: number;
  diamond: string;
  usdc: string;
  previousRouter: string;
  old: OldContract[];
  v4: {
    integrator: string;
    router: string;
    priceClient: string;
    libraries: Record<string, string>;
  };
};

export function readSetup(text: string): Setup {
  const raw = JSON.parse(text);
  const used = new Set<string>();
  // Every address belongs to one contract. The same one twice is a copy mistake, and the
  // same old contract twice would count its sales twice.
  const address = (value: unknown, where: string): string => {
    if (!ethers.isAddress(value) || value === ethers.ZeroAddress)
      throw new Error(`setup file: ${where} is not an address`);
    const clean = ethers.getAddress(value);
    if (used.has(clean)) throw new Error(`setup file: ${where} is already used for something else`);
    used.add(clean);
    return clean;
  };
  const whole = (value: unknown, where: string): number => {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
      throw new Error(`setup file: ${where} is not a whole number above 0`);
    return value;
  };
  if (!Array.isArray(raw.old) || raw.old.length === 0)
    throw new Error("setup file: old is not a list of contracts");

  return {
    chainId: whole(raw.chainId, "chainId"),
    diamond: address(raw.diamond, "diamond"),
    usdc: address(raw.usdc, "usdc"),
    previousRouter:
      raw.previousRouter === ethers.ZeroAddress
        ? ethers.ZeroAddress
        : address(raw.previousRouter, "previousRouter"),
    old: raw.old.map((contract: any, i: number) => {
      if (typeof contract?.name !== "string" || contract.name === "")
        throw new Error(`setup file: old[${i}].name is missing`);
      return {
        name: contract.name,
        address: address(contract.address, `old[${i}].address`),
        fromBlock: whole(contract.fromBlock, `old[${i}].fromBlock`),
      };
    }),
    v4: {
      integrator: address(raw.v4?.integrator, "v4.integrator"),
      router: address(raw.v4?.router, "v4.router"),
      priceClient: address(raw.v4?.priceClient, "v4.priceClient"),
      libraries: Object.fromEntries(
        LIBRARIES.map((name) => [name, address(raw.v4?.libraries?.[name], `v4.libraries.${name}`)])
      ),
    },
  };
}

// ─── Reading with care ───────────────────────────────────────────────────

/** Where and how we read. Everything is read as it was at ONE moment: block `toBlock`. */
export type Net = {
  provider: Provider;
  /** For the events. Some nodes serve long ranges only at another address. */
  logs: Provider;
  toBlock: number;
  /** Blocks per request for events. A request that fails is cut in halves. */
  chunk: number;
  /** How often one read is tried before the run stops. */
  tries: number;
  /** The wait before the next try. It grows with every try. */
  waitMs: number;
};

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
/** The contract refused. That is an answer: asking again gives the same one. */
const isRevert = (e: any): boolean => /revert/i.test(errorText(e));

/** Runs `job`. If it keeps failing, the run stops with what was asked and the last error. */
export async function ask<T>(net: Net, what: string, job: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await job();
    } catch (e) {
      if (isRevert(e) || attempt >= net.tries)
        throw new Error(`${what}: ${errorText(e)} (tried ${attempt} times)`);
      await sleep(net.waitMs * attempt);
    }
  }
}

/** Runs `job` for every item, 8 at a time. Results keep their order; an error stops it. */
async function inGroups<T, R>(items: T[], job: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += 8)
    results.push(...(await Promise.all(items.slice(i, i + 8).map(job))));
  return results;
}

/** The items for which `job` says yes, in their order. */
async function only<T>(items: T[], job: (item: T) => Promise<boolean>): Promise<T[]> {
  const answers = await inGroups(items, job);
  return items.filter((_, i) => answers[i]);
}

export type Piece = { from: number; to: number };

/** The pieces that were read must cover `from` to `to`: no block left out, none twice. */
export function checkNoGap(name: string, pieces: Piece[], from: number, to: number): void {
  let next = from;
  for (const piece of [...pieces].sort((a, b) => a.from - b.from)) {
    if (piece.from !== next || piece.to < piece.from)
      throw new Error(
        `${name}: blocks were left out or read twice, at block ${Math.min(next, piece.from)}`
      );
    next = piece.to + 1;
  }
  if (next !== to + 1) throw new Error(`${name}: blocks ${next} to ${to} were not read`);
}

/** Every event of `address` with one of `topics`, from block `from` to `toBlock`, in order. */
export async function readLogs(
  net: Net,
  name: string,
  address: string,
  topics: string[],
  from: number
): Promise<{ logs: Log[]; pieces: Piece[] }> {
  if (from > net.toBlock)
    throw new Error(`${name}: start block ${from} is after the last block to read, ${net.toBlock}`);
  // A node that is behind answers blocks it does not know yet with an empty list.
  const head = await ask(net, "the newest block", () => net.logs.getBlockNumber());
  if (head < net.toBlock)
    throw new Error(`the node for events is only at block ${head}, we need ${net.toBlock}`);

  const logs: Log[] = [];
  const done: Piece[] = [];
  const read = async ({ from, to }: Piece): Promise<void> => {
    const get = () => net.logs.getLogs({ address, topics: [topics], fromBlock: from, toBlock: to });
    let found: Log[];
    if (from === to) {
      found = await ask(net, `${name}: the events of block ${from}`, get);
    } else {
      try {
        found = await get();
      } catch {
        // Too much for this node, or it is busy: wait, then read the two halves. An error
        // that stays is not lost: the halves get down to one block, and `ask` reports it.
        await sleep(net.waitMs);
        const middle = Math.floor((from + to) / 2);
        await read({ from, to: middle });
        await read({ from: middle + 1, to });
        return;
      }
    }
    for (const log of found) {
      const isOurs = ethers.getAddress(log.address) === address && !log.removed;
      if (!isOurs || log.blockNumber < from || log.blockNumber > to)
        throw new Error(`${name}: asked for blocks ${from} to ${to}, the node sent other events`);
      logs.push(log);
    }
    done.push({ from, to });
  };

  const pieces: Piece[] = [];
  for (let start = from; start <= net.toBlock; start += net.chunk)
    pieces.push({ from: start, to: Math.min(start + net.chunk - 1, net.toBlock) });
  await inGroups(pieces, read);
  checkNoGap(name, done, from, net.toBlock);
  logs.sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index);
  return { logs, pieces: done };
}

/** What we ask an integrator. The older versions have only a part of it. */
const INTEGRATOR_ABI = [
  "function registered(address) view returns (bool)",
  "function importMerchant(address) returns (bool)",
  "function previousIntegrators(uint256) view returns (address)",
  "function superAdmin() view returns (address)",
  "function trustedRelayer() view returns (address)",
  "function dailyLimit() view returns (uint256)",
  "function merchantDailyCeiling() view returns (uint256)",
  "function limitBounds() view returns (uint64 minDaily, uint64, uint64, uint64)",
  "function merchantDailyLimit(address) view returns (uint256)",
  "function setMerchantDailyLimit(address merchant, uint256 limit)",
  "function getDailyTxInfo(address) view returns (uint256 usedToday, uint256 limit)",
  "function faceChecked(address) view returns (bool)",
  "function getMerchantBalance(address) view returns (uint256 pending, uint256 available, uint256, bool)",
  "function totalOwed() view returns (uint256)",
  "function proxyAddress(address) view returns (address)",
];
const BAN_ABI = [
  "function getReputationManager() view returns (address)",
  "function rmusers(address) view returns (uint256, uint256, bool isBlacklisted)",
];

const integratorAt = (net: Net, address: string) =>
  new ethers.Contract(address, INTEGRATOR_ABI, net.provider);

/** The raw answer of a view that takes a shop, for views whose shape changed over time. */
function rawView(net: Net, of: { name: string; address: string }, view: string, shop: string) {
  const data = ethers.id(`${view}(address)`).slice(0, 10) + ethers.zeroPadValue(shop, 32).slice(2);
  return ask(net, `${of.name} ${view}(${shop})`, async () => {
    const answer = await net.provider.call({ to: of.address, data, blockTag: net.toBlock });
    if (answer === "0x") throw new Error("no answer: is the contract at this address?");
    return answer;
  });
}

/**
 * The Router that V4 obeys. Zero: the Safe has not signed its first batch yet. Read as it is
 * now, not as of `toBlock`: that may have been a moment ago.
 */
export const routerNow = (net: Net, setup: Setup): Promise<string> =>
  ask(net, "V4's Router", () => integratorAt(net, setup.v4.integrator).trustedRelayer());

/**
 * V4 copies shops from the list it was created with. That has to be exactly the list in the
 * setup file, or we would read other contracts than V4 does.
 */
export async function checkOldList(net: Net, setup: Setup): Promise<void> {
  const v4 = integratorAt(net, setup.v4.integrator);
  const at = { blockTag: net.toBlock };
  for (const [i, old] of setup.old.entries()) {
    const known = await ask(net, `V4 previousIntegrators(${i})`, () =>
      v4.previousIntegrators(i, at)
    );
    if (known !== old.address)
      throw new Error(
        `V4's old contract number ${i + 1} is ${known}, not ${old.name} (${old.address})`
      );
  }
  // One more must not exist: V4 has to refuse the question. Any other error is a real one.
  const next = setup.old.length;
  const extra = await ask(net, `V4 previousIntegrators(${next})`, () =>
    v4.previousIntegrators(next, at)
  ).catch((e) => {
    if (isRevert(e)) return null;
    throw e;
  });
  if (extra !== null)
    throw new Error(`V4 also copies from ${extra}, which is not in the setup file`);
}

// ─── What an old contract remembers ──────────────────────────────────────

/** V1 has no business sector, so its sign-up event is another one than V2's and V3's. */
const EVENTS = new ethers.Interface([
  "event SuperAdminTransferred(address indexed previous, address indexed next)",
  "event MerchantRegistered(address indexed merchant, string shopName, bytes32 currency)",
  "event MerchantRegistered(address indexed merchant, string shopName, bytes32 currency, bytes32 businessSector)",
  "event MerchantImported(address indexed merchant, address indexed fromIntegrator, bool frozen)",
  "event MerchantFrozen(address indexed merchant)",
  "event MerchantUnfrozen(address indexed merchant)",
  "event MerchantDailyLimitSet(address indexed merchant, uint256 limit)",
  "event LinkCreated(bytes32 indexed linkId, address indexed owner, uint96 amount, bytes32 currency, uint64 expiresAt, uint32 maxUses, bytes encryptedConfig)",
  "event OrderPlaced(uint256 indexed orderId, address indexed user, uint256 amount)",
  "event LinkOrderPlaced(bytes32 indexed linkId, uint256 indexed orderId, address indexed merchant, uint256 amount)",
  "event LinkOrderPaid(bytes32 indexed linkId, uint256 indexed orderId)",
  "event OrderCancelled(uint256 indexed orderId, address indexed merchant)",
  "event OrderCompleted(uint256 indexed orderId, address indexed merchant, uint256 amount, uint256 unlockTimestamp)",
  "event StrandedBuyRecovered(uint256 indexed orderId, address indexed merchant, uint256 amount)",
]);
const TOPICS: string[] = [];
EVENTS.forEachEvent((event) => TOPICS.push(event.topicHash));

/** p2p.me's own record of an order. We only need `status`; 4 is cancelled. */
const DIAMOND_ABI = [
  `function getOrdersById(uint256) view returns (tuple(
    uint256 amount, uint256 fiatAmount, uint256 placedTimestamp, uint256 completedTimestamp,
    uint256 userCompletedTimestamp, address acceptedMerchant, address user, address recipientAddr,
    string pubkey, string encUpi, bool userCompleted, uint8 status, uint8 orderType,
    tuple(uint8 raisedBy, uint8 status, uint256 redactTransId, uint256 accountNumber) disputeInfo,
    uint256 id, string userPubKey, string encMerchantUpi, uint256 acceptedAccountNo,
    uint256[] assignedAccountNos, bytes32 currency, uint256 preferredPaymentChannelConfigId,
    uint256 circleId))`.replace(/\s+/g, " "),
];
const CANCELLED = 4n;

export type History = {
  contract: OldContract;
  requests: number;
  events: number;
  /** Every shop that signed up there or was copied there. */
  shops: string[];
  /** Everyone who is frozen there now, also an address that never signed up there. */
  frozen: Set<string>;
  /** shop => UTC day => the sales that still counted when that day ended. */
  sales: Map<string, Map<number, number>>;
  /** shop => its own daily limit as last set, 0 = taken away again. Only V3 has these. */
  ownLimits: Map<string, bigint>;
  /** The id of every payment link made there. */
  links: string[];
  orders: number;
  linkOrders: number;
  linkOrdersPaid: number;
  cancelled: number;
  /** Sales p2p.me cancelled without telling the contract. */
  cancelledSilently: number;
  /** Shops whose counter we could not check: the oldest version does not keep its day. */
  counterNotChecked: number;
};

/**
 * Reads one old contract. What takes a place in the daily limit:
 *
 *   V1          every order, when it is placed (V1 has no payment links).
 *   V2 and V3   a counter sale when it is placed; a payment-link order only when the
 *               customer says "I have paid". Both emit OrderPlaced, a link order emits
 *               LinkOrderPlaced right after it.
 *   All         an order cancelled on the same UTC day gives its place back. Cancelled after
 *               midnight, it still counted when its day ended.
 *
 * A contract only hears about a cancelled order if p2p.me has its cancel callback switched
 * on. So for every sale without an ending we ask p2p.me: cancelled there = not a sale.
 */
export async function readHistory(
  net: Net,
  contract: OldContract,
  diamond: string
): Promise<History> {
  const { name, address } = contract;
  const { logs, pieces } = await readLogs(net, name, address, TOPICS, contract.fromBlock);
  const events = logs.map((log) => ({ block: log.blockNumber, ...EVENTS.parseLog(log)! }));

  // The first event of every version is the one its constructor emits. If it is missing, the
  // start block is too high (and shops would be missed), or this is not the right contract.
  if (events[0]?.name !== "SuperAdminTransferred" || events[0].args.previous !== ethers.ZeroAddress)
    throw new Error(
      `${name}: its creation is not in blocks ${contract.fromBlock} to ${net.toBlock}. The start block is too high, or this is not the right contract or chain`
    );

  // The day of every event about an order. (Careful with the other values of an event: a
  // shop's name can be broken text, and only looking at it would throw.)
  const isAboutOrder = (e: (typeof events)[number]) =>
    e.fragment.inputs.some((input) => input.name === "orderId");
  const blocks = [...new Set(events.filter(isAboutOrder).map((e) => e.block))];
  const dayOf = new Map<number, number>();
  await inGroups(blocks, async (number) => {
    const block = await ask(net, `block ${number}`, async () => {
      const found = await net.provider.getBlock(number);
      if (!found) throw new Error("the node does not have it");
      return found;
    });
    dayOf.set(number, Math.floor(block.timestamp / 86400));
  });

  const history: History = {
    contract,
    requests: pieces.length,
    events: events.length,
    shops: [],
    frozen: new Set(),
    sales: new Map(),
    ownLimits: new Map(),
    links: [],
    orders: 0,
    linkOrders: 0,
    linkOrdersPaid: 0,
    cancelled: 0,
    cancelledSilently: 0,
    counterNotChecked: 0,
  };
  const problems: string[] = [];
  const shops = new Set<string>();
  /** `day`: the day whose limit the order took a place of, null for an unpaid link order. */
  const orders = new Map<bigint, { shop: string; day: number | null; ended: boolean }>();
  /** The contract's own counter (lastTxDate, dailyTxCount), followed event by event. */
  const counters = new Map<string, { day: number; count: number }>();
  /** What each shop earned with completed sales. The contract keeps the same sum. */
  const earned = new Map<string, bigint>();
  const add = (shop: string, day: number, n: number) => {
    const days = history.sales.get(shop) ?? new Map<number, number>();
    history.sales.set(shop, days.set(day, (days.get(day) ?? 0) + n));
  };
  /** Like the contract: the first order of a new day starts the counter again. */
  const counterOn = (shop: string, day: number) => {
    let counter = counters.get(shop);
    if (counter?.day !== day) counters.set(shop, (counter = { day, count: 0 }));
    return counter!;
  };

  for (const { block, name: event, args } of events) {
    if (event === "SuperAdminTransferred") continue;
    if (event === "MerchantRegistered" || event === "MerchantImported") {
      shops.add(args.merchant);
      // A copy that arrives frozen has no MerchantFrozen event of its own.
      if (event === "MerchantImported" && args.frozen) history.frozen.add(args.merchant);
      continue;
    }
    if (event === "MerchantFrozen" || event === "MerchantUnfrozen") {
      if (event === "MerchantFrozen") history.frozen.add(args.merchant);
      else history.frozen.delete(args.merchant);
      continue;
    }
    if (event === "MerchantDailyLimitSet") {
      history.ownLimits.set(args.merchant, args.limit);
      continue;
    }
    if (event === "LinkCreated") {
      history.links.push(args.linkId);
      continue;
    }
    const today = dayOf.get(block)!;
    if (event === "OrderPlaced") {
      const shop: string = args.user;
      if (!shops.has(shop)) problems.push(`order ${args.orderId}: shop ${shop} never signed up`);
      orders.set(args.orderId, { shop, day: today, ended: false });
      counterOn(shop, today).count++;
      add(shop, today, 1);
      history.orders++;
      continue;
    }
    const order = orders.get(args.orderId);
    if (!order) {
      problems.push(`order ${args.orderId}: ${event}, but it was never placed`);
      continue;
    }
    if (event === "LinkOrderPlaced") {
      // OrderPlaced came just before it and counted the order as a sale. It is not one yet.
      counterOn(order.shop, today).count--;
      add(order.shop, today, -1);
      order.day = null;
      history.linkOrders++;
    } else if (event === "LinkOrderPaid") {
      counterOn(order.shop, today).count++;
      add(order.shop, today, 1);
      order.day = today;
      history.linkOrdersPaid++;
    } else if (event === "OrderCancelled") {
      const counter = counters.get(order.shop)!;
      if (counter.day === order.day && counter.count > 0) counter.count--;
      if (order.day === today) add(order.shop, today, -1);
      order.ended = true;
      history.cancelled++;
    } else {
      // OrderCompleted or StrandedBuyRecovered: a sale that stays one.
      earned.set(order.shop, (earned.get(order.shop) ?? 0n) + args.amount);
      order.ended = true;
    }
  }
  history.shops = [...shops];

  // Now the contract itself: does it agree with its events? Asked for everyone frozen as well,
  // because V4 takes over the freeze of an address that never signed up.
  const old = integratorAt(net, address);
  await inGroups([...new Set([...shops, ...history.frozen])], async (shop) => {
    const isShop = await ask(net, `${name} registered(${shop})`, () =>
      old.registered(shop, { blockTag: net.toBlock })
    );
    if (isShop && !shops.has(shop))
      problems.push(`${shop} never signed up, but the contract knows it as a shop`);
    if (!isShop && shops.has(shop))
      problems.push(`${shop} signed up, but the contract does not know it`);

    const answer = await rawView(net, contract, "merchants", shop);
    const value = (i: number) => ethers.toBigInt(ethers.dataSlice(answer, 32 * i, 32 * i + 32));
    // isFrozen: a freeze that is lost here would let a blocked shop sell on V4.
    const isFrozen = value(5) === 1n;
    if (isFrozen !== history.frozen.has(shop)) {
      const [events, now] = isFrozen ? ["not frozen", "frozen"] : ["frozen", "not frozen"];
      problems.push(`${shop}: by the events ${events}, by the contract ${now}`);
    }
    if (!shops.has(shop)) return; // no shop, no sales

    // totalDeposited: every completed sale since the shop signed up, so this covers all days.
    const total = earned.get(shop) ?? 0n;
    if (value(4) !== total)
      problems.push(`${shop}: by the events it earned ${total}, by the contract ${value(4)}`);
    // dailyTxCount and lastTxDate: the shop's last day, open sales included. The second value
    // says where the payout id starts, right after all values: the oldest version has only 7,
    // and no lastTxDate.
    if (value(1) / 32n < 8n) {
      history.counterNotChecked++;
      return;
    }
    const { day, count } = counters.get(shop) ?? { day: 0, count: 0 };
    if (value(7) !== BigInt(day) || value(6) !== BigInt(count))
      problems.push(
        `${shop}: by the events ${count} sales on day ${day}, by the contract ${value(6)} on day ${value(7)}`
      );
  });
  if (problems.length > 0)
    throw new Error(
      `${name}: the events and the contract do not agree, so events are missing. ${problems.length} problems, the first ones:\n  ${problems.slice(0, 20).join("\n  ")}`
    );

  const gateway = new ethers.Contract(diamond, DIAMOND_ABI, net.provider);
  const open = [...orders].filter(([, order]) => order.day !== null && !order.ended);
  await inGroups(open, async ([id, order]) => {
    const { status } = await ask(net, `p2p.me order ${id}`, () =>
      gateway.getOrdersById(id, { blockTag: net.toBlock })
    );
    if (status !== CANCELLED) return;
    add(order.shop, order.day!, -1);
    history.cancelledSilently++;
  });
  return history;
}

/** Every shop of all old contracts, each one once, the newest contract's shops first. */
export function shopsOf(histories: History[]): string[] {
  return [...new Set(histories.flatMap((history) => history.shops))];
}

/** Everyone who is frozen on an old contract, but never signed up on any of them. */
export function frozenStrangers(histories: History[]): string[] {
  const shops = new Set(shopsOf(histories));
  const frozen = new Set(histories.flatMap((history) => [...history.frozen]));
  return [...frozen].filter((who) => !shops.has(who));
}

/** The most sales a shop had on one UTC day, all old contracts added together. */
export function highestDay(histories: History[], shop: string): number {
  const days = new Map<number, number>();
  for (const history of histories)
    for (const [day, sales] of history.sales.get(shop) ?? [])
      days.set(day, (days.get(day) ?? 0) + sales);
  return Math.max(0, ...days.values());
}

// ─── Daily limits ────────────────────────────────────────────────────────

/** What a new shop starts with on V4. */
export const START_LIMIT = 25;
/** What a shop keeps that already sells more than that. */
export const KEEP_LIMIT = 25;
/** What the face check gives (the contract's DAILY_TX_LIMIT). */
export const FACE_LIMIT = 30;

export type LimitRow = {
  merchant: string;
  highestDay: number;
  /** The shop's own limit as it applies on V3 today, null if it has none. */
  limitOnV3: number | null;
  wantedLimit: number;
};

export type LimitPlan = {
  /** Every shop that needs its own limit on V4. The four lists below split it. */
  shops: LimitRow[];
  toSet: LimitRow[];
  alreadySet: LimitRow[];
  /** V4 does not allow this number now: the Safe has to change the ceiling first. */
  outOfRange: LimitRow[];
  /** V4 already has another own limit for these shops. Left alone: a person decides. */
  otherLimitOnV4: (LimitRow & { limitOnV4: number })[];
  /** V4's limit for every shop without its own. */
  limitForAll: number;
  /** V4 allows own limits from `lowest` to `ceiling`. */
  lowest: number;
  ceiling: number;
  /** V4's super-admin, who sends the batches. */
  safe: string;
};

/** The shops with more sales on a day than V4 allows everyone, and every shop with its own limit on V3. */
export async function planLimits(net: Net, setup: Setup, histories: History[]): Promise<LimitPlan> {
  const at = { blockTag: net.toBlock };
  const v3 = integratorAt(net, setup.old[0].address);
  const v4 = integratorAt(net, setup.v4.integrator);
  const [limitForAll, ceiling, bounds, safe] = await ask(net, "V4's limits", () =>
    Promise.all([
      v4.dailyLimit(at),
      v4.merchantDailyCeiling(at),
      v4.limitBounds(at),
      v4.superAdmin(at),
    ])
  );
  const plan: LimitPlan = {
    shops: [],
    toSet: [],
    alreadySet: [],
    outOfRange: [],
    otherLimitOnV4: [],
    limitForAll: ethers.toNumber(limitForAll),
    lowest: ethers.toNumber(bounds.minDaily),
    ceiling: ethers.toNumber(ceiling),
    safe,
  };
  // START_LIMIT, unless the Safe has made V4's limit for everyone even lower.
  const enough = Math.min(START_LIMIT, plan.limitForAll);

  // An own limit can be set for an address that never signed up. It is not left out.
  const fromEvents = histories[0].ownLimits;
  const shops = [...new Set([...shopsOf(histories), ...fromEvents.keys()])];
  const found = await inGroups(shops, async (merchant) => {
    const own: bigint = await ask(net, `V3 merchantDailyLimit(${merchant})`, () =>
      v3.merchantDailyLimit(merchant, at)
    );
    if (own !== (fromEvents.get(merchant) ?? 0n))
      throw new Error(
        `${merchant}: its own limit on V3 is ${own}, by the events ${fromEvents.get(merchant) ?? 0n}: events are missing`
      );
    const applies = async () => (await v3.getDailyTxInfo(merchant, at)).limit;
    const limitOnV3 =
      own === 0n ? null : ethers.toNumber(await ask(net, `V3 limit of ${merchant}`, applies));
    const highest = highestDay(histories, merchant);
    if (limitOnV3 === null && highest <= enough) return null;

    const onV4 = await ask(net, `V4 merchantDailyLimit(${merchant})`, () =>
      v4.merchantDailyLimit(merchant, at)
    );
    const wantedLimit = limitOnV3 ?? KEEP_LIMIT;
    const row: LimitRow = { merchant, highestDay: highest, limitOnV3, wantedLimit };
    return { row, limitOnV4: ethers.toNumber(onV4) };
  });

  for (const entry of found) {
    if (entry === null) continue;
    const { row, limitOnV4 } = entry;
    plan.shops.push(row);
    if (limitOnV4 === row.wantedLimit) plan.alreadySet.push(row);
    else if (limitOnV4 !== 0) plan.otherLimitOnV4.push({ ...row, limitOnV4 });
    else if (row.wantedLimit > plan.ceiling || row.wantedLimit < plan.lowest)
      plan.outOfRange.push(row);
    else plan.toSet.push(row);
  }
  return plan;
}

/**
 * The setMerchantDailyLimit calls as files for the Safe's Transaction Builder, at most 50
 * calls in one. V4 accepts them from the Safe or a MANAGER, also before a shop has moved.
 */
export function limitBatches(setup: Setup, { safe, toSet }: Pick<LimitPlan, "safe" | "toSet">) {
  const size = 50;
  const abi = new ethers.Interface(INTEGRATOR_ABI);
  const calls = toSet.map(({ merchant, wantedLimit }) =>
    safeCall(
      abi,
      setup.v4.integrator,
      "setMerchantDailyLimit",
      [merchant, wantedLimit],
      `${merchant}: ${wantedLimit} sales a day`
    )
  );
  const parts = Math.ceil(calls.length / size);
  return Array.from({ length: parts }, (_, i) =>
    batchFile({
      chainId: BigInt(setup.chainId),
      safe,
      name: `PayQR V4: daily limits, part ${i + 1} of ${parts}`,
      description:
        `Shops that sold more often in one day than V4 allows everyone get ${KEEP_LIMIT}. ` +
        "Shops with their own limit on V3 keep that number.",
      calls: calls.slice(i * size, (i + 1) * size),
    })
  );
}

// ─── A shop's record, and how V4 copies it ───────────────────────────────

export type ShopRecord = {
  registered: boolean;
  frozen: boolean;
  /** Text and bytes are kept as hex, so that a comparison sees every byte. */
  payout: string;
  name: string;
  currency: string;
  /** null on V1, which has no business sector. */
  sector: string | null;
};

const v4Of = (setup: Setup) => ({ name: "V4", address: setup.v4.integrator });

export async function readRecord(
  net: Net,
  of: { name: string; address: string },
  shop: string
): Promise<ShopRecord> {
  const answer = await rawView(net, of, "getMerchantInfo", shop);
  // The first value says where the payout id starts: right after all values. V1 returns five,
  // the versions with a business sector six.
  const count = ethers.toNumber(ethers.dataSlice(answer, 0, 32)) / 32;
  if (count !== 5 && count !== 6)
    throw new Error(`${of.name} getMerchantInfo returns ${count} values, we know 5 or 6`);
  const types = ["bytes", "bytes", "bytes32", "bool", "bool", "bytes32"].slice(0, count);
  const [payout, name, currency, registered, frozen, sector] =
    ethers.AbiCoder.defaultAbiCoder().decode(types, answer);
  return { registered, frozen, payout, name, currency, sector: sector ?? null };
}

/** a-z becomes A-Z, everything else stays (MerchantImportLib._upper). */
const upper = (code: string) =>
  ethers.hexlify(ethers.getBytes(code).map((b) => (b >= 0x61 && b <= 0x7a ? b - 32 : b)));
/** A-Z, then only zeros (MerchantImportLib._isCurrencyCode). */
const isCurrency = (code: string) => /^0x(4[1-9a-f]|5[0-9a])+(00)*$/.test(code);
/** Printable text, then only zeros (MerchantImportLib._isLabel). */
const isLabel = (label: string) => /^0x([2-689a-f][0-9a-f]|7[0-9a-e])+(00)*$/.test(label);
const UNSPECIFIED = ethers.encodeBytes32String("Unspecified");

/** Text from a contract, safe to print: anyone can choose a shop name, also a strange one. */
export function show(hex: string): string {
  const text = ethers.toUtf8String(hex.replace(/(00)+$/, ""), ethers.Utf8ErrorFuncs.replace);
  return JSON.stringify(text).replace(
    /[\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`
  );
}

type TakenOver = {
  /** The names of the old contracts whose freeze counts. One is enough: V4 freezes the shop. */
  frozenOn: string[];
  /** The record V4 copies (if `refused`: the newest one there is). null: it was never a shop. */
  old: { from: OldContract; record: ShopRecord } | null;
  /** Why V4 does not copy it. null: it does. */
  refused: string | null;
};

/**
 * What V4 takes over for this address (MerchantImportLib.importFrom). It goes through the old
 * contracts, the newest first, up to the one whose record it copies:
 *
 *   A freeze on any contract on that way counts, also where the address never signed up. A
 *   freeze on an even older one does not: a newer contract has lifted it.
 *   A record whose currency code is not usable is passed over, but not if the shop is frozen:
 *   that one is always copied.
 */
async function takenOver(net: Net, setup: Setup, shop: string): Promise<TakenOver> {
  const frozenOn: string[] = [];
  const reasons: string[] = [];
  let newest: TakenOver["old"] = null;
  for (const from of setup.old) {
    const record = await readRecord(net, from, shop);
    if (record.frozen) frozenOn.push(from.name);
    if (!record.registered) continue;
    if (frozenOn.length > 0 || isCurrency(upper(record.currency)))
      return { frozenOn, old: { from, record }, refused: null };
    reasons.push(`its currency code on ${from.name} is ${show(record.currency)}`);
    newest ??= { from, record };
  }
  const refused = `${reasons.join(", ")}, not A to Z. The shop has to sign up on V4 itself`;
  return { frozenOn, old: newest, refused: newest && refused };
}

// ─── Moving the shops ────────────────────────────────────────────────────

export type Moves = {
  alreadyThere: string[];
  /** Can be moved. In a dry run these are left; otherwise they end up in a list below. */
  toMove: string[];
  moved: string[];
  /** The shops of `moved` that are frozen on V4 now; in a dry run, those of `toMove` that will be. */
  frozen: string[];
  failed: { merchant: string; reason: string }[];
  /** Not tried, because three shops in a row failed. */
  notTried: string[];
};

const IMPORTED = EVENTS.getEvent("MerchantImported")!.topicHash;
const RECEIPT_WAIT_MS = 120_000;
/**
 * One transaction may use 16,777,216 gas at most (EIP-7825), and a node adds some to its estimate.
 * So a shop has to fit into a little less. A usual shop needs less than a tenth.
 */
const MOST_GAS = 15_000_000n;

/**
 * Calls importMerchant on V4 for every shop that is not there yet, one after the other.
 * Without a `signer` it is a dry run: it only finds out what would happen. It keeps no list
 * of its own, it looks at V4: so it can be stopped at any moment and started again.
 */
export async function moveShops(
  net: Net,
  setup: Setup,
  shops: string[],
  signer: Signer | null,
  onMoved: (merchant: string, transaction: string) => void = () => {}
): Promise<Moves> {
  const v4: any = integratorAt(net, setup.v4.integrator);
  const isOnV4 = (shop: string): Promise<boolean> =>
    ask(net, `V4 registered(${shop})`, () => v4.registered(shop));
  const isFrozenOnV4 = async (shop: string, toBlock: number): Promise<boolean> =>
    (await readRecord({ ...net, toBlock }, v4Of(setup), shop)).frozen;
  const result: Moves = {
    alreadyThere: [],
    toMove: [],
    moved: [],
    frozen: [],
    failed: [],
    notTried: [],
  };

  const states = await inGroups(shops, async (merchant) => {
    if (await isOnV4(merchant)) return "there";
    let reason: string | null = null;
    try {
      const works = await ask(net, `V4 importMerchant(${merchant})`, () =>
        v4.importMerchant.staticCall(merchant, { gasLimit: MOST_GAS })
      );
      if (works) return "can move";
    } catch (e) {
      // It must not stop the others. A shop's record can be too much for one transaction.
      reason = errorText(e);
    }
    // Once more: somebody may have moved it just now. And if the node is gone, this stops the run.
    if (await isOnV4(merchant)) return "there";
    reason ??= (await takenOver(net, setup, merchant)).refused;
    return { reason: reason ?? "V4 finds it on none of its old contracts" };
  });
  shops.forEach((merchant, i) => {
    const state = states[i];
    if (state === "there") result.alreadyThere.push(merchant);
    else if (state === "can move") result.toMove.push(merchant);
    else result.failed.push({ merchant, reason: (state as { reason: string }).reason });
  });
  if (signer === null) {
    // It can be frozen on V4 before it moves: support freezes on both contracts by then.
    result.frozen = await only(
      result.toMove,
      async (shop) =>
        (await takenOver(net, setup, shop)).frozenOn.length > 0 ||
        (await isFrozenOnV4(shop, net.toBlock))
    );
    return result;
  }

  let lastBlock = net.toBlock;
  let failedInARow = 0; // three: the wallet or the node is the problem, not the shop
  while (result.toMove.length > 0 && failedInARow < 3) {
    const merchant = result.toMove.shift()!;
    let transaction: string | null = null;
    try {
      const sent = await v4.connect(signer).importMerchant(merchant);
      const receipt = await sent.wait(1, RECEIPT_WAIT_MS);
      lastBlock = receipt.blockNumber;
      // The event is the proof. Without it nothing was copied: perhaps the shop came to V4
      // by itself in the meantime.
      const isProof = (log: Log) =>
        log.address === setup.v4.integrator &&
        log.topics[0] === IMPORTED &&
        log.topics[1] === ethers.zeroPadValue(merchant, 32);
      if (receipt.logs.some(isProof)) transaction = sent.hash;
      else if (!(await isOnV4(merchant))) throw new Error(`${sent.hash} copied nothing`);
    } catch (e) {
      result.failed.push({ merchant, reason: errorText(e) });
      failedInARow++;
      continue;
    }
    failedInARow = 0;
    if (transaction === null) {
      result.alreadyThere.push(merchant);
    } else {
      result.moved.push(merchant);
      onMoved(merchant, transaction);
    }
  }
  result.notTried = result.toMove.splice(0);
  // Not from the old contracts: what V4 itself says after the last move.
  result.frozen = await only(result.moved, (shop) => isFrozenOnV4(shop, lastBlock));
  return result;
}

// ─── Comparing the shops ─────────────────────────────────────────────────

export type Difference = {
  merchant: string;
  field: string;
  old: string;
  v4: string;
  /** Must be frozen on V4 and is not: a blocked shop can sell again. */
  alarm: boolean;
};

/** p2p.me's ban list, or null where it has none (MerchantRegistryLib.revertIfBlacklisted). */
async function banList(
  net: Net,
  diamond: string
): Promise<((who: string) => Promise<boolean>) | null> {
  const at = { blockTag: net.toBlock };
  const of = new ethers.Contract(diamond, BAN_ABI, net.provider);
  const manager: string = await ask(net, "p2p.me getReputationManager()", async () => {
    try {
      return await of.getReputationManager(at);
    } catch (e) {
      if (isRevert(e)) return ethers.ZeroAddress; // this Diamond does not have it
      throw e;
    }
  });
  if (manager === ethers.ZeroAddress) return null;
  const list = new ethers.Contract(manager, BAN_ABI, net.provider);
  return (who) =>
    ask(net, `p2p.me rmusers(${who})`, async () => (await list.rmusers(who, at)).isBlacklisted);
}

/**
 * Compares every shop with what V4 should have: the copied record, the freeze and the planned
 * limit. A shop has another proxy on V4, so p2p.me's ban of an old proxy does not reach it:
 * that is listed too, for a person to decide, until its proxy on V4 or its wallet is banned,
 * or it is frozen on V4. If there is no ban list to ask, `say` is told so.
 * Everyone else who is frozen on an old contract is looked at too: the freeze has to be there
 * if they sign up on V4.
 */
export async function compareShops(
  net: Net,
  setup: Setup,
  histories: History[],
  plan: LimitPlan,
  say: (line: string) => void = () => {}
): Promise<Difference[]> {
  const v4 = integratorAt(net, setup.v4.integrator);
  const wanted = new Map(plan.shops.map((row) => [row.merchant, row.wantedLimit]));
  const shops = [
    ...new Set([...shopsOf(histories), ...frozenStrangers(histories), ...wanted.keys()]),
  ];

  const banned = await banList(net, setup.diamond);
  if (!banned) say("p2p.me has no ban list on this chain, so bans were NOT checked");

  const perShop = await inGroups(shops, async (merchant) => {
    const found: Difference[] = [];
    const differ = (field: string, old: string, now: string, alarm = false) =>
      found.push({ merchant, field, old, v4: now, alarm });

    const { old, frozenOn, refused } = await takenOver(net, setup, merchant);
    const now = await readRecord(net, v4Of(setup), merchant);
    // Not on V4 yet, it cannot do anything there: V4 takes the freeze over first.
    if (now.registered && !now.frozen && frozenOn.length > 0)
      differ("frozen", `on ${frozenOn.join(" and ")}`, "no", true);
    if (old && !now.registered) {
      differ("registered", `yes, on ${old.from.name}`, `no: ${refused ?? "not moved yet"}`);
    } else if (old) {
      const { record } = old;
      if (now.frozen && frozenOn.length === 0) differ("frozen", "no", "yes");
      if (record.name !== now.name) differ("name", show(record.name), show(now.name));
      if (upper(record.currency) !== now.currency)
        differ("currency", show(record.currency), show(now.currency));
      const sector = record.sector && isLabel(record.sector) ? record.sector : UNSPECIFIED;
      if (sector !== now.sector) differ("sector", show(sector), show(now.sector!));
      if (record.payout !== now.payout) {
        // Only where they differ, never what is in it.
        const [a, b] = [ethers.getBytes(record.payout), ethers.getBytes(now.payout)];
        const at = a.findIndex((byte, i) => byte !== b[i]);
        const place = `first difference at byte ${at === -1 ? a.length : at}`;
        differ("payout id", `${a.length} bytes`, `${b.length} bytes, ${place}`);
      }
    }

    if (banned && now.registered && !now.frozen) {
      const proxyBanned = async ({ name, address }: { name: string; address: string }) => {
        const proxy: string = await ask(net, `${name} proxyAddress(${merchant})`, () =>
          integratorAt(net, address).proxyAddress(merchant, { blockTag: net.toBlock })
        );
        return banned(proxy);
      };
      const on: string[] = [];
      for (const old of setup.old) if (await proxyBanned(old)) on.push(old.name);
      // With its proxy on V4 banned too, nothing has changed for it.
      if (on.length > 0 && !(await banned(merchant)) && !(await proxyBanned(v4Of(setup))))
        differ("p2p.me ban", `the shop's proxy on ${on.join(" and ")}`, "not banned, not frozen");
    }

    // A limit works before its shop has moved, so it is compared for every shop.
    const [info, faceChecked] = await ask(net, `V4 limit of ${merchant}`, () =>
      Promise.all([
        v4.getDailyTxInfo(merchant, { blockTag: net.toBlock }),
        v4.faceChecked(merchant, { blockTag: net.toBlock }),
      ])
    );
    const limit = ethers.toNumber(info.limit);
    const should = wanted.get(merchant) ?? plan.limitForAll;
    // 30 after a face check on V4 is right as well.
    if (limit !== should && !(faceChecked && limit === FACE_LIMIT && should < FACE_LIMIT))
      differ("daily limit", String(should), String(limit));
    return found;
  });
  return perShop.flat().sort((a, b) => Number(b.alarm) - Number(a.alarm));
}

/**
 * Links of V3 that V4 will not find. V4 gives its own links ids that end in 00000004, and
 * never asks V3 about an id with that ending (PaymentLinksLib._isMadeHere). By chance that is
 * one id in four billion, so none is expected.
 */
export function lostLinks(histories: History[]): string[] {
  return histories[0].links.filter((id) => id.endsWith("00000004"));
}

export type OldBalance = {
  name: string;
  /** Shops that still have money there. */
  shops: number;
  total: bigint;
  /** What the contract itself says it owes all shops. Must be equal to `total`. */
  owed: bigint;
};

/** The money still on the old contracts. It stays there: the shops withdraw it there. */
export async function oldBalances(net: Net, histories: History[]): Promise<OldBalance[]> {
  const at = { blockTag: net.toBlock };
  const result: OldBalance[] = [];
  for (const { contract, shops } of histories) {
    const old = integratorAt(net, contract.address);
    const balances = await inGroups(shops, async (shop) => {
      const balance = await ask(net, `${contract.name} getMerchantBalance(${shop})`, () =>
        old.getMerchantBalance(shop, at)
      );
      return (balance.pending + balance.available) as bigint;
    });
    result.push({
      name: contract.name,
      shops: balances.filter((balance) => balance > 0n).length,
      total: balances.reduce((sum, balance) => sum + balance, 0n),
      owed: await ask(net, `${contract.name} totalOwed()`, () => old.totalOwed(at)),
    });
  }
  return result;
}

// ─── Comparing the code ──────────────────────────────────────────────────

/** A place in compiled code that is only filled in when the contract is deployed. */
export type Hole = { name: string; start: number; length: number };
export type LocalCode = { code: string; holes: Hole[] };

/** The compiler's own name for a library's address in the library's code. */
const OWN_ADDRESS = "library_deploy_address";

/** Immutables are listed by a number. Their names are in the compiler's syntax tree. */
function immutableNames(buildInfo: any, ids: string[]): Map<string, string> {
  const names = new Map<string, string>();
  const wanted = new Set(ids.filter((id) => /^\d+$/.test(id)));
  const walk = (node: any): void => {
    if (node === null || typeof node !== "object" || names.size === wanted.size) return;
    if (node.nodeType === "VariableDeclaration" && wanted.has(String(node.id)))
      names.set(String(node.id), node.name);
    Object.values(node).forEach(walk);
  };
  Object.values<any>(buildInfo.output.sources).forEach((source) => walk(source.ast));
  return names;
}

/** The code a contract has once deployed, as compiled here, and the holes in it. */
export function localCode(buildInfo: any, source: string, name: string): LocalCode {
  const compiled = buildInfo.output.contracts[source]?.[name]?.evm?.deployedBytecode;
  if (!compiled?.object) throw new Error(`${name} is not in the build info`);
  const holes: Hole[] = [];
  const add = (hole: string, places: { start: number; length: number }[]) =>
    places.forEach(({ start, length }) => holes.push({ name: hole, start, length }));

  const immutables: Record<string, any> = compiled.immutableReferences ?? {};
  const names = immutableNames(buildInfo, Object.keys(immutables));
  for (const [id, places] of Object.entries(immutables)) add(names.get(id) ?? id, places);
  for (const libraries of Object.values<any>(compiled.linkReferences ?? {}))
    for (const [library, places] of Object.entries<any>(libraries)) add(library, places);

  // Where a library's address belongs, the compiler leaves a mark: __$…$__.
  const code = "0x" + compiled.object.replace(/__\$[0-9a-f]{34}\$__/g, "0".repeat(40));
  // A library's code holds the library's own address, so that nobody can call it directly.
  // Compiled via IR it is in the list above. The older way starts the code with it (PUSH20,
  // the address, ADDRESS, EQ) and does not list it.
  if (/^0x73(00){20}3014/.test(code)) add(OWN_ADDRESS, [{ start: 1, length: 20 }]);
  return { code, holes };
}

/**
 * Compares deployed code with ours, byte for byte. In the holes it checks the value against
 * `expected`. Returns what is wrong, in words. Nothing wrong = an empty list.
 */
export function compareCode(
  local: LocalCode,
  onChain: string,
  expected: Record<string, string>
): string[] {
  const ours = ethers.getBytesCopy(local.code);
  const theirs = ethers.getBytesCopy(onChain);
  if (theirs.length === 0) return ["there is no code at this address"];
  if (theirs.length !== ours.length)
    return [`other code: ${theirs.length} bytes there, ${ours.length} bytes here`];

  const problems = new Set<string>(); // one value sits in many places: say it once
  for (const { name, start, length } of local.holes) {
    const value = ethers.hexlify(theirs.slice(start, start + length));
    if (expected[name] === undefined) problems.add(`${name} is ${value}: we expect no such value`);
    else if (value !== ethers.zeroPadValue(expected[name], length))
      problems.add(`${name} is ${value}, expected ${expected[name]}`);
    ours.fill(0, start, start + length);
    theirs.fill(0, start, start + length);
  }

  const first = ours.findIndex((byte, i) => byte !== theirs[i]);
  if (first !== -1) {
    const count = ours.filter((byte, i) => byte !== theirs[i]).length;
    // The code ends with a note from the compiler, and the note's length in two bytes. The
    // note has a hash of the source TEXT, so a changed comment changes it too.
    const note = 2 + ours[ours.length - 2] * 256 + ours[ours.length - 1];
    const onlyNote = first >= ours.length - note;
    problems.add(
      `${count} byte(s) differ, the first is byte ${first}` +
        (onlyNote
          ? ". Only the compiler's note at the end differs: the instructions are the same, but the source text is not (a comment, or other line ends)"
          : "")
    );
  }
  return [...problems];
}

export type CodeCheck = {
  name: string;
  address: string;
  bytes: number;
  /** The values that were checked inside the code. */
  expected: Record<string, string>;
  problems: string[];
};

const TERMINAL = "contracts/integrators/merchant-terminal";

/** How OpenZeppelin keeps a short text in an immutable: the text, and its length at the end. */
function shortString(text: string): string {
  const word = new Uint8Array(32);
  word.set(ethers.toUtf8Bytes(text));
  word[31] = text.length;
  return ethers.hexlify(word);
}

/** The Router that the one in the setup file has to continue: V3's, or a V4 Router before it. */
async function continued(net: Net, setup: Setup): Promise<string> {
  const abi = new ethers.Interface(["event TrustedRelayerSet(address indexed relayer)"]);
  const topic = abi.getEvent("TrustedRelayerSet")!.topicHash;
  // V4 is newer than every old contract, so none of its events is before V3's first block.
  const { integrator, router } = setup.v4;
  const { logs } = await readLogs(net, "V4", integrator, [topic], setup.old[0].fromBlock);
  const set = logs
    .map((log) => abi.parseLog(log)!.args.relayer as string)
    .filter((address) => address !== ethers.ZeroAddress);
  return routerToContinue(set, setup.previousRouter, router);
}

/**
 * Compares all of V4's code. `getBuildInfo` is hardhat's artifacts.getBuildInfo.
 * UserProxy is included: V4's constructor creates it, and all money passes through its copies.
 */
export async function compareV4Code(
  net: Net,
  setup: Setup,
  getBuildInfo: (fullName: string) => Promise<any>
): Promise<CodeCheck[]> {
  const { integrator, router, priceClient, libraries } = setup.v4;
  // The first contract that V4 itself created.
  const proxyImpl = ethers.getCreateAddress({ from: integrator, nonce: 1 });
  const domain = { name: "P2P LinkRouter", version: "1" };
  type Target = {
    name: string;
    address: string;
    expected: Record<string, string>;
    /** Its file, and the contract it was compiled with, if not the usual ones. */
    source?: string;
    compiledWith?: string;
  };
  const v4Name = `${TERMINAL}/MerchantTerminalIntegrator.sol:MerchantTerminalIntegrator`;
  const targets: Target[] = [
    {
      name: "MerchantTerminalIntegrator",
      address: integrator,
      expected: { diamond: setup.diamond, usdc: setup.usdc, proxyImpl, ...libraries },
    },
    ...LIBRARIES.map((name) => ({
      name,
      address: libraries[name],
      expected: { [OWN_ADDRESS]: libraries[name] },
    })),
    {
      name: "LinkRouter",
      address: router,
      expected: {
        integrator,
        previousRouter: await continued(net, setup),
        // The rest is what customers sign for: this Router, on this chain (EIP-712).
        _name: shortString(domain.name),
        _version: shortString(domain.version),
        _hashedName: ethers.id(domain.name),
        _hashedVersion: ethers.id(domain.version),
        _cachedThis: router,
        _cachedChainId: ethers.toBeHex(setup.chainId),
        _cachedDomainSeparator: ethers.TypedDataEncoder.hashDomain({
          ...domain,
          chainId: setup.chainId,
          verifyingContract: router,
        }),
      },
    },
    { name: "TerminalPriceClient", address: priceClient, expected: {} },
    {
      name: "UserProxy",
      address: proxyImpl,
      expected: {},
      source: "contracts/base/UserProxy.sol",
      // V4 carries this code inside its own, so it was compiled with V4's settings. The file's
      // own artifact is made with other settings, and is other code.
      compiledWith: v4Name,
    },
  ];

  const checks: CodeCheck[] = [];
  for (const target of targets) {
    const { name, address, expected, source = `${TERMINAL}/${name}.sol` } = target;
    const buildInfo = await getBuildInfo(target.compiledWith ?? `${source}:${name}`);
    if (!buildInfo) throw new Error(`${name} is not compiled here`);
    const onChain = await ask(net, `the code of ${name}`, () =>
      net.provider.getCode(address, net.toBlock)
    );
    checks.push({
      name,
      address,
      bytes: ethers.dataLength(onChain),
      expected,
      problems: compareCode(localCode(buildInfo, source, name), onChain, expected),
    });
  }
  return checks;
}
