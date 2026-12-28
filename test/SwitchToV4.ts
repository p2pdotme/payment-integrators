import { expect } from "chai";
import { artifacts, ethers } from "hardhat";
import {
  loadFixture,
  mine,
  setCode,
  setStorageAt,
  time,
} from "@nomicfoundation/hardhat-network-helpers";
import { SignerWithAddress } from "@nomicfoundation/hardhat-ethers/signers";
import type { Log, Provider } from "ethers";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  deployRouter,
  deployTerminal,
  deployV3,
  deployV3Router,
  v3LinkIdOf,
} from "./helpers/merchantTerminal";
import {
  History,
  LimitRow,
  Net,
  Setup,
  checkNoGap,
  checkOldList,
  compareCode,
  compareShops,
  compareV4Code,
  frozenStrangers,
  highestDay,
  limitBatches,
  localCode,
  lostLinks,
  moveShops,
  oldBalances,
  planLimits,
  readHistory,
  readSetup,
  shopsOf,
  show,
} from "../scripts/lib/switchToV4";
import { checksumOf } from "../scripts/lib/safeBatch";
import { main as shopLimitsScript } from "../scripts/v4-shop-limits";
import { main as moveScript } from "../scripts/v4-move-shops";
import { main as compareScript } from "../scripts/v4-compare";
import { main as compareCodeScript } from "../scripts/v4-compare-code";
import { run as runScript } from "../scripts/lib/v4Cli";

/**
 * The tools for the day we change from V3 to V4 (scripts/v4-*.ts).
 *
 * V3 here is the real V3 (its compiled code is in test/fixtures), and V4 is the real V4. For
 * V2 a second V3 stands in: V2 counts sales the same way and emits the same events.
 */
describe("Tools for the change from V3 to V4", function () {
  const INR = ethers.encodeBytes32String("INR");
  const SECTOR = ethers.encodeBytes32String("Bakery");
  /** What V4 writes when an old sector is missing or cannot be printed. */
  const UNSPECIFIED = ethers.encodeBytes32String("Unspecified");
  const PAYOUT = ethers.hexlify(ethers.toUtf8Bytes("encrypted-payout-text-".repeat(24)));
  const PUBKEY = "04" + "ab".repeat(64);
  const USDC = (n: number) => ethers.parseUnits(String(n), 6);
  const DAY = 86400;
  /** Most addresses of nodes hold a key like this one. */
  const NODE_URL = "https://node.example/v2/secret-key";

  /** Broken text, then a command that colours a terminal red. Anyone can sign up like this. */
  const NASTY_NAME = "0xff1b5b33316d" + ethers.hexlify(ethers.toUtf8Bytes("Shop")).slice(2);
  /** V3 takes this sector, V4 does not copy it: it starts with a bell. */
  const NASTY_SECTOR = ethers.encodeBytes32String("\u0007Bakery");

  /** What the Safe app sends for one call of a batch file: made from what it shows. */
  function inApp({ to, value, contractMethod, contractInputsValues }: any) {
    const shown = new ethers.Interface([{ ...contractMethod, type: "function" }]);
    const values = contractMethod.inputs.map((input: any) => contractInputsValues[input.name]);
    return { to, value, data: shown.encodeFunctionData(contractMethod.name, values) };
  }

  /** Every shop, and the most sales it had on one UTC day. */
  const HIGHEST_DAY = {
    four: 4,
    five: 5,
    six: 6,
    thirty: 30, // V3 gave it its own limit of 40
    midnight: 3, // 3 before midnight and 3 after
    cancels: 5, // 8, and 3 of them cancelled the same day
    lateCancel: 6, // 6, one of them cancelled after midnight: it still counted that day
    links: 5, // 4 at the counter and 1 paid link order; 2 more link orders not paid that day
    ownLow: 2, // V3 gave it its own limit of 3
    cleared: 0, // had its own limit on V3, but not any more
    frozen: 0,
    split: 6, // 3 on V2 and 3 on V3
    onlyV2: 1,
    silent: 5, // 7 on V2, two cancelled by p2p.me without telling V2
  };
  type Name = keyof typeof HIGHEST_DAY;
  const NAMES = Object.keys(HIGHEST_DAY) as Name[];

  type World = {
    shops: Record<Name, SignerWithAddress>;
    usdc: any;
    diamond: any;
    v2: any;
    v3: any;
    v3Router: any;
    v4: any;
    safe: any;
    setup: Setup;
    /** The first of the two days. */
    day: number;
    /** The blocks of shop midnight's sales before midnight. One of them is completed. */
    evening: { from: number; to: number };
    /** What each contract itself counted, just before midnight. */
    counted: Record<Name, { v2: number; v3: number }>;
  };

  async function world(): Promise<World> {
    const signers = await ethers.getSigners();
    const relayer = signers[15];
    const shops = Object.fromEntries(
      NAMES.map((name, i) => [name, signers[i + 1]])
    ) as World["shops"];

    const usdc: any = await (await ethers.getContractFactory("MockUSDC")).deploy();
    const diamond: any = await (await ethers.getContractFactory("MockDiamond")).deploy(usdc.target);
    await usdc.mint(diamond.target, USDC(1000));
    const price: any = await (await ethers.getContractFactory("TerminalPriceClient")).deploy();

    const sell = async (on: any, shop: SignerWithAddress, times: number): Promise<bigint[]> => {
      const ids: bigint[] = [];
      for (let i = 0; i < times; i++) {
        ids.push(await diamond.getNextOrderId());
        await on.connect(shop).userPlaceOrder(price.target, 2, USDC(1), INR, 0, PUBKEY);
      }
      return ids;
    };
    const signUp = (on: any, name: Name) =>
      on.connect(shops[name]).registerMerchant(PAYOUT, `Shop ${name}`, "INR", SECTOR);

    // ── The first day, from 06:00 UTC, on V2 ──
    const day = Math.floor((await time.latest()) / DAY) + 1;
    await time.increaseTo(day * DAY + 6 * 3600);
    const v2 = await deployV3(diamond.target, usdc.target);
    const v2Block = await ethers.provider.getBlockNumber();
    await diamond.registerIntegrator(v2.target, await v2.proxyImpl());
    for (const name of ["split", "onlyV2", "silent"] as const) await signUp(v2, name);
    await sell(v2, shops.split, 3);
    const [onV2] = await sell(v2, shops.onlyV2, 1);
    await diamond.simulateOrderComplete(onV2);
    const quiet = await sell(v2, shops.silent, 7);
    await diamond.simulateOrderCancelledNoCallback(quiet[0]);
    await diamond.simulateOrderCancelledNoCallback(quiet[6]);

    // ── The same day, on V3 ──
    const v3 = await deployV3(diamond.target, usdc.target);
    const v3Block = await ethers.provider.getBlockNumber();
    await diamond.registerIntegrator(v3.target, await v3.proxyImpl());
    await v3.setPreviousIntegrators([v2.target]);
    const v3Router = await deployV3Router(v3.target);
    const onV3 = NAMES.filter((name) => !["split", "onlyV2", "silent", "cleared"].includes(name));
    for (const name of onV3) await signUp(v3, name);
    await shops.cleared.sendTransaction({
      to: v3.target,
      data: ethers.concat([
        v3.interface.getFunction("registerMerchant").selector,
        ethers.AbiCoder.defaultAbiCoder().encode(
          ["bytes", "bytes", "string", "bytes32"],
          [PAYOUT, NASTY_NAME, "INR", NASTY_SECTOR]
        ),
      ]),
    });

    await sell(v3, shops.four, 4);
    const five = await sell(v3, shops.five, 5);
    await diamond.simulateOrderComplete(five[0]);
    await diamond.simulateOrderComplete(five[1]);
    await sell(v3, shops.six, 6);
    await sell(v3, shops.split, 3); // its first order on V3 copies it there from V2

    await v3.setMerchantDailyCeiling(40);
    await v3.setMerchantDailyLimit(shops.thirty.address, 40);
    await sell(v3, shops.thirty, 30);
    await v3.setMerchantDailyLimit(shops.ownLow.address, 3);
    await sell(v3, shops.ownLow, 2);
    await v3.setMerchantDailyLimit(shops.cleared.address, 10);
    await v3.setMerchantDailyLimit(shops.cleared.address, 0);

    const cancels = await sell(v3, shops.cancels, 8);
    for (const id of cancels.slice(0, 3)) await diamond.simulateOrderCancelled(id);
    const late = await sell(v3, shops.lateCancel, 6);

    await sell(v3, shops.links, 4);
    await v3.setTrustedRelayer(relayer.address);
    const link = v3LinkIdOf(shops.links.address, 1);
    await v3.connect(shops.links).createLink(link, 0, INR, 0, 0, "0x");
    const linkOrders: bigint[] = [];
    for (let i = 0; i < 3; i++) {
      linkOrders.push(await diamond.getNextOrderId());
      await v3.connect(relayer).relayerPlaceOrder(link, price.target, 2, USDC(1), INR, 0, PUBKEY);
      await diamond.simulateOrderAccepted(linkOrders[i]);
    }
    await v3.connect(relayer).relayerMarkPaid(link, linkOrders[0]);

    // ── Around midnight ──
    await time.increaseTo(day * DAY + DAY - 600);
    const from = (await ethers.provider.getBlockNumber()) + 1;
    const [completed] = await sell(v3, shops.midnight, 3);
    await diamond.simulateOrderComplete(completed);
    const evening = { from, to: await ethers.provider.getBlockNumber() };
    const counted = {} as World["counted"];
    for (const name of NAMES)
      counted[name] = {
        v2: Number((await v2.getDailyTxInfo(shops[name].address)).usedToday),
        v3: Number((await v3.getDailyTxInfo(shops[name].address)).usedToday),
      };
    await time.increaseTo(day * DAY + DAY + 600);
    await sell(v3, shops.midnight, 3);
    await diamond.simulateOrderCancelled(late[0]);
    await v3.connect(relayer).relayerMarkPaid(link, linkOrders[1]);
    await v3.freezeMerchant(shops.frozen.address);

    // ── V4 goes live ──
    const {
      integrator: v4,
      safe,
      libs,
    } = await deployTerminal(diamond.target, usdc.target, [v3.target, v2.target]);
    const router = await deployRouter(v4.target, v3Router.target);
    await v4.setTrustedRelayer(router.target);
    await v4.setDailyLimit(5); // the list is then about shops with more than 5 a day
    const setup = readSetup(
      JSON.stringify({
        chainId: 1337,
        diamond: diamond.target,
        usdc: usdc.target,
        previousRouter: v3Router.target,
        old: [
          { name: "V3", address: v3.target, fromBlock: v3Block },
          { name: "V2", address: v2.target, fromBlock: v2Block },
        ],
        v4: {
          integrator: v4.target,
          router: router.target,
          priceClient: price.target,
          libraries: libs,
        },
      })
    );
    return { shops, usdc, diamond, v2, v3, v3Router, v4, safe, setup, day, evening, counted };
  }

  let w: World;
  const address = (name: Name) => w.shops[name].address;
  /** Reads as of now, like the scripts, only without waiting between two tries. */
  async function now(changes: Partial<Net> = {}): Promise<Net> {
    const toBlock = await ethers.provider.getBlockNumber();
    const node: Provider = ethers.provider;
    return { provider: node, logs: node, toBlock, chunk: 60, tries: 3, waitMs: 0, ...changes };
  }
  const readAll = async (net: Net, setup = w.setup): Promise<History[]> => {
    const histories: History[] = [];
    for (const old of setup.old) histories.push(await readHistory(net, old, setup.diamond));
    return histories;
  };
  const planNow = async () => {
    const net = await now();
    return planLimits(net, w.setup, await readAll(net));
  };
  const row = (name: Name, limitOnV3: number | null, wantedLimit: number): LimitRow => ({
    merchant: address(name),
    highestDay: HIGHEST_DAY[name],
    limitOnV3,
    wantedLimit,
  });

  /** A node in front of the real one that answers questions for events in its own way. */
  type LogFilter = { fromBlock: number; toBlock: number };
  function nodeWith(
    getLogs: (filter: LogFilter, real: () => Promise<Log[]>) => Promise<Log[]>,
    head?: number
  ): Provider {
    return new Proxy(ethers.provider as any, {
      get(real, key) {
        if (key === "getLogs")
          return (filter: any) => getLogs(filter, () => real.getLogs(filter) as Promise<Log[]>);
        if (key === "getBlockNumber" && head !== undefined) return async () => head;
        return typeof real[key] === "function" ? real[key].bind(real) : real[key];
      },
    });
  }

  beforeEach(async function () {
    w = await loadFixture(world);
  });

  // ─── Which shops keep 25 sales a day ──────────────────────────────

  describe("Counting the sales of a day", function () {
    it("counts exactly what V3 and V2 counted themselves when the day ended", async function () {
      const [v3, v2] = await readAll(await now());
      for (const name of NAMES) {
        const sales = (history: History) => history.sales.get(address(name))?.get(w.day) ?? 0;
        expect(sales(v3), `${name} on V3`).to.equal(w.counted[name].v3);
        // V2 never heard of the two orders p2p.me cancelled, so it still counts them.
        const unknownToV2 = name === "silent" ? 2 : 0;
        expect(sales(v2), `${name} on V2`).to.equal(w.counted[name].v2 - unknownToV2);
      }
      // The day after: 3 sales after midnight, and the link order that was paid then.
      expect(v3.sales.get(address("midnight"))!.get(w.day + 1)).to.equal(3);
      expect(v3.sales.get(address("links"))!.get(w.day + 1)).to.equal(1);
    });

    it("finds every shop's best day, with the versions added together", async function () {
      const histories = await readAll(await now());
      expect(shopsOf(histories)).to.have.members(NAMES.map(address));
      for (const name of NAMES)
        expect(highestDay(histories, address(name)), name).to.equal(HIGHEST_DAY[name]);
    });

    it("says how much it read", async function () {
      const [v3, v2] = await readAll(await now());
      expect(v3).to.include({
        // four, five, six, split, thirty, ownLow, cancels, lateCancel, links, midnight
        orders: 4 + 5 + 6 + 3 + 30 + 2 + 8 + 6 + (4 + 3) + 6,
        linkOrders: 3,
        linkOrdersPaid: 2,
        cancelled: 4,
        cancelledSilently: 0,
        counterNotChecked: 0,
      });
      expect(v3.shops).to.have.length(12);
      expect(v2).to.include({ orders: 11, linkOrders: 0, cancelled: 0, cancelledSilently: 2 });
      expect(v2.shops).to.deep.equal([address("split"), address("onlyV2"), address("silent")]);
    });

    it("knows who is frozen on each version, also who was never a shop there", async function () {
      await w.v2.freezeMerchant(address("silent"));
      await w.v3.importMerchant(address("silent")); // the copy is frozen, without MerchantFrozen
      await w.v3.freezeMerchant(address("onlyV2")); // V3 does not have this shop
      await w.v3.freezeMerchant(address("four"));
      await w.v3.unfreezeMerchant(address("four"));
      const [v3, v2] = await readAll(await now());
      expect([...v3.frozen]).to.deep.equal(
        (["frozen", "silent", "onlyV2"] as const).map((name) => address(name))
      );
      expect([...v2.frozen]).to.deep.equal([address("silent")]);
      expect(v3.shops).to.not.include(address("onlyV2"));
    });
  });

  describe("The list of daily limits", function () {
    it("has the shops above 5 a day and those with their own limit, no others", async function () {
      const plan = await planNow();
      const keep25 = [row("six", null, 25), row("lateCancel", null, 25), row("split", null, 25)];
      expect(plan.shops).to.have.deep.members([
        ...keep25,
        row("thirty", 40, 40),
        row("ownLow", 3, 3),
      ]);
      expect(plan.toSet).to.have.deep.members([...keep25, row("ownLow", 3, 3)]);
      // V4 allows at most 30 now: the Safe has to act first.
      expect(plan.outOfRange).to.deep.equal([row("thirty", 40, 40)]);
      expect(plan).to.deep.include({ alreadySet: [], otherLimitOnV4: [] });
      expect(plan).to.include({ limitForAll: 5, lowest: 1, ceiling: 30 });
    });

    it("moves the busy shop into the batch once the Safe raised the ceiling", async function () {
      await w.v4.setMerchantDailyCeiling(40);
      const plan = await planNow();
      expect(plan.outOfRange).to.deep.equal([]);
      expect(plan.toSet).to.have.length(5);
      expect(plan.toSet).to.deep.include(row("thirty", 40, 40));
    });

    it("gives calls the Safe can send; after that nothing is left to do", async function () {
      await w.v4.setMerchantDailyCeiling(40);
      const before = await planNow();
      const batches = limitBatches(w.setup, before);
      expect(batches).to.have.length(1);
      const { version, chainId, transactions } = batches[0];
      expect([version, chainId]).to.deep.equal(["1.0", "1337"]);
      for (const call of transactions) await w.safe.sendTransaction(inApp(call));

      for (const { merchant, wantedLimit } of before.shops)
        expect((await w.v4.getDailyTxInfo(merchant)).limit).to.equal(wantedLimit);
      const after = await planNow();
      expect(after.alreadySet).to.deep.equal(before.shops);
      expect(after).to.deep.include({ toSet: [], outOfRange: [], otherLimitOnV4: [] });
    });

    it("puts at most 50 calls in one batch, in order, and loses none", async function () {
      const rows: LimitRow[] = Array.from({ length: 120 }, (_, i) => ({
        merchant: ethers.getAddress(ethers.toBeHex(i + 1, 20)),
        highestDay: 6,
        limitOnV3: null,
        wantedLimit: 25,
      }));
      const batches = limitBatches(w.setup, { safe: w.safe.address, toSet: rows });
      expect(batches.map((batch) => batch.transactions.length)).to.deep.equal([50, 50, 20]);
      const calls = batches.flatMap((batch) => batch.transactions.map(inApp));
      calls.forEach(({ to, value, data }, i) => {
        expect(to).to.equal(w.v4.target);
        expect(value).to.equal("0");
        const call = w.v4.interface.decodeFunctionData("setMerchantDailyLimit", data);
        expect([...call]).to.deep.equal([rows[i].merchant, 25n]);
      });
    });

    it("leaves a limit alone that somebody already set on V4, and shows it", async function () {
      await w.v4.setMerchantDailyLimit(address("six"), 10);
      const plan = await planNow();
      expect(plan.otherLimitOnV4).to.deep.equal([{ ...row("six", null, 25), limitOnV4: 10 }]);
      expect(plan.toSet).to.have.length(3);
      expect(plan.toSet).to.not.deep.include(row("six", null, 25));
    });

    it("follows the limit V4 gives everyone, up to the start limit of 25", async function () {
      const normal = (await planNow()).shops; // V4 gives 5 here
      await w.v4.setDailyLimit(4); // now a shop with 5 a day would be held back as well
      const fives = (["five", "cancels", "links", "silent"] as const).map((name) =>
        row(name, null, 25)
      );
      expect((await planNow()).shops).to.have.deep.members([...normal, ...fives]);
      // With the start limit, only the shops with their own limit are left.
      await w.v4.setDailyLimit(25);
      expect((await planNow()).shops).to.have.deep.members([
        row("thirty", 40, 40),
        row("ownLow", 3, 3),
      ]);
    });

    it("keeps an own limit of an address that never signed up in the list", async function () {
      const nobody = ethers.getAddress(ethers.toBeHex(0xabc, 20));
      await w.v3.setMerchantDailyLimit(nobody, 12);
      const plan = await planNow();
      const wanted = { merchant: nobody, highestDay: 0, limitOnV3: 12, wantedLimit: 12 };
      expect(plan.toSet).to.deep.include(wanted);
    });
  });

  // ─── Reading without gaps ─────────────────────────────────────────

  describe("Reading the events", function () {
    const v3 = () => w.setup.old[0];

    it("gets the same from a node that refuses long ranges and often fails", async function () {
      const normal = await readHistory(await now(), v3(), w.setup.diamond);
      // Every question fails the first time, so long ranges end up as single blocks.
      const asked = new Set<string>();
      const logs = nodeWith(async ({ fromBlock, toBlock }, real) => {
        const question = `${fromBlock}-${toBlock}`;
        if (asked.has(question)) return real();
        asked.add(question);
        throw new Error("query returned too many results");
      });
      const net = await now({ logs });
      const fussy = await readHistory(net, v3(), w.setup.diamond);
      expect(fussy.requests).to.equal(net.toBlock - v3().fromBlock + 1);
      expect(normal.requests).to.be.below(10);
      expect({ ...fussy, requests: 0 }).to.deep.equal({ ...normal, requests: 0 });
    });

    it("stops with the block and the error when a block cannot be read", async function () {
      const bad = v3().fromBlock + 20;
      const logs = nodeWith(async ({ fromBlock, toBlock }, real) => {
        if (fromBlock <= bad && bad <= toBlock) throw new Error(`no answer from ${NODE_URL}`);
        return real();
      });
      await expect(readHistory(await now({ logs }), v3(), w.setup.diamond)).to.be.rejectedWith(
        `V3: the events of block ${bad}: no answer from (URL left out) (tried 3 times)`
      );
    });

    it("stops when the node leaves out an event without saying so", async function () {
      const topicOf = (event: string): string => w.v3.interface.getEvent(event).topicHash;
      /** Leaves out the first such event of the shop. */
      const read = async (event: string, name: Name) => {
        const isIt = (log: Log) =>
          log.topics[0] === topicOf(event) &&
          log.topics.includes(ethers.zeroPadValue(address(name), 32));
        let left = false;
        const logs = nodeWith(async (_, real) => {
          const found = await real();
          const i = left ? -1 : found.findIndex(isIt);
          if (i === -1) return found;
          left = true;
          return found.filter((_log, n) => n !== i);
        });
        return readHistory(await now({ logs }), v3(), w.setup.diamond);
      };
      await expect(read("OrderPlaced", "six")).to.be.rejectedWith(
        `${address("six")}: by the events 5 sales on day ${w.day}, by the contract 6 on day ${w.day}`
      );
      await expect(read("MerchantRegistered", "six")).to.be.rejectedWith(
        `shop ${address("six")} never signed up`
      );
      // A lost freeze would let a blocked shop sell on V4.
      await expect(read("MerchantFrozen", "frozen")).to.be.rejectedWith(
        `1 problems, the first ones:\n  ${address("frozen")}: by the events not frozen, by the contract frozen`
      );
      await w.v3.unfreezeMerchant(address("frozen"));
      await expect(read("MerchantUnfrozen", "frozen")).to.be.rejectedWith(
        `1 problems, the first ones:\n  ${address("frozen")}: by the events frozen, by the contract not frozen`
      );
      // Nobody but its sign-up shows that a frozen address is a shop: this one never sold.
      await w.v3.freezeMerchant(address("cleared"));
      await expect(read("MerchantRegistered", "cleared")).to.be.rejectedWith(
        `1 problems, the first ones:\n  ${address("cleared")} never signed up, but the contract knows it as a shop`
      );
      // The shop's own numbers agree here. Only the cancellation shows that a sale is missing.
      const cancellations = w.v3.filters.OrderCancelled(null, address("lateCancel"));
      const [{ args }] = await w.v3.queryFilter(cancellations);
      await expect(read("OrderPlaced", "lateCancel")).to.be.rejectedWith(
        `1 problems, the first ones:\n  order ${args.orderId}: OrderCancelled, but it was never placed`
      );
    });

    it("stops when the events name a shop that the contract does not know", async function () {
      const nobody = ethers.getAddress(ethers.toBeHex(0xabc, 20));
      const signUp: string = w.v3.interface.getEvent("MerchantRegistered").topicHash;
      const logs = nodeWith(async (_, real) =>
        (await real()).flatMap((log) => {
          const isFour = log.topics[1] === ethers.zeroPadValue(address("four"), 32);
          if (log.topics[0] !== signUp || !isFour) return [log];
          return [log, { ...log, topics: [signUp, ethers.zeroPadValue(nobody, 32)] } as any];
        })
      );
      await expect(readHistory(await now({ logs }), v3(), w.setup.diamond)).to.be.rejectedWith(
        `1 problems, the first ones:\n  ${nobody} signed up, but the contract does not know it`
      );
    });

    it("stops when the node silently has nothing for an evening long ago", async function () {
      // Shop midnight sold again the next day, so its daily counter knows nothing about that
      // evening. But one of the lost sales was completed, and the contract's total knows it.
      const { from, to } = w.evening;
      const logs = nodeWith(async (_, real) =>
        (await real()).filter((log) => log.blockNumber < from || log.blockNumber > to)
      );
      await expect(readHistory(await now({ logs }), v3(), w.setup.diamond)).to.be.rejectedWith(
        `1 problems, the first ones:\n  ${address("midnight")}: by the events it earned 0, by the contract 1000000`
      );
    });

    it("stops when V3 has an own limit that the events do not show", async function () {
      const net = await now();
      const histories = await readAll(net);
      histories[0].ownLimits.delete(address("ownLow"));
      await expect(planLimits(net, w.setup, histories)).to.be.rejectedWith(
        `${address("ownLow")}: its own limit on V3 is 3, by the events 0`
      );
    });

    it("stops when the start block is too high or the node is behind", async function () {
      const net = await now();
      const late = { ...v3(), fromBlock: v3().fromBlock + 1 };
      await expect(readHistory(net, late, w.setup.diamond)).to.be.rejectedWith(
        `V3: its creation is not in blocks ${late.fromBlock} to ${net.toBlock}`
      );
      const never = { ...v3(), fromBlock: net.toBlock + 1 };
      await expect(readHistory(net, never, w.setup.diamond)).to.be.rejectedWith(
        `V3: start block ${net.toBlock + 1} is after the last block to read, ${net.toBlock}`
      );
      const logs = nodeWith((_, real) => real(), net.toBlock - 1);
      await expect(readHistory({ ...net, logs }, v3(), w.setup.diamond)).to.be.rejectedWith(
        `the node for events is only at block ${net.toBlock - 1}, we need ${net.toBlock}`
      );
    });

    it("notices a range that was left out or read twice", async function () {
      const piece = (from: number, to: number) => ({ from, to });
      checkNoGap("V3", [piece(6, 10), piece(1, 5)], 1, 10);
      const wrong: [{ from: number; to: number }[], string][] = [
        [[piece(1, 5), piece(7, 10)], "V3: blocks were left out or read twice, at block 6"],
        [[piece(1, 5), piece(5, 10)], "V3: blocks were left out or read twice, at block 5"],
        [[piece(2, 10)], "V3: blocks were left out or read twice, at block 1"],
        [[piece(1, 5)], "V3: blocks 6 to 10 were not read"],
        [[], "V3: blocks 1 to 10 were not read"],
      ];
      for (const [pieces, message] of wrong)
        expect(() => checkNoGap("V3", pieces, 1, 10)).to.throw(message);
    });
  });

  // ─── Moving the shops ─────────────────────────────────────────────

  describe("Moving the shops", function () {
    let mover: SignerWithAddress; // any wallet
    let shops: string[];
    beforeEach(async function () {
      mover = (await ethers.getSigners())[15];
      shops = shopsOf(await readAll(await now()));
    });
    const onV4 = async () => {
      const there: string[] = [];
      for (const shop of shops) if (await w.v4.registered(shop)) there.push(shop);
      return there;
    };

    it("sends nothing in a dry run", async function () {
      const net = await now();
      expect(await moveShops(net, w.setup, shops, null)).to.deep.equal({
        alreadyThere: [],
        toMove: shops,
        moved: [],
        frozen: [address("frozen")],
        failed: [],
        notTried: [],
      });
      expect(await ethers.provider.getBlockNumber()).to.equal(net.toBlock);
      expect(await onV4()).to.deep.equal([]);
    });

    it("moves every shop, a frozen one as frozen; the second time it does nothing", async function () {
      const told: string[] = [];
      const first = await moveShops(await now(), w.setup, shops, mover, (shop) => told.push(shop));
      const lists = ["alreadyThere", "toMove", "moved", "frozen", "failed", "notTried"];
      const nothing = Object.fromEntries(lists.map((list) => [list, []]));
      expect(first).to.deep.equal({ ...nothing, moved: shops, frozen: [address("frozen")] });
      expect(told).to.deep.equal(shops);
      expect(await onV4()).to.deep.equal(shops);
      expect((await w.v4.getMerchantInfo(address("frozen"))).isFrozen).to.equal(true);
      expect((await w.v4.getMerchantInfo(address("four"))).isFrozen).to.equal(false);

      const again = await moveShops(await now(), w.setup, shops, mover);
      expect(again).to.deep.equal({ ...nothing, alreadyThere: shops });
    });

    it("says which shops arrive frozen: by any version down to the shop's record", async function () {
      await w.v3.freezeMerchant(address("onlyV2")); // V3 does not have this shop, V2 has
      await w.v2.freezeMerchant(address("split")); // V3 has it too, not frozen, and V3 is newer
      await w.v4.freezeMerchant(address("four")); // support freezes on both, also before the move
      const frozen = (["four", "frozen", "onlyV2"] as const).map((name) => address(name));
      const dry = await moveShops(await now(), w.setup, shops, null);
      expect(dry).to.deep.include({ toMove: shops, frozen });
      const real = await moveShops(await now(), w.setup, shops, mover);
      expect(real).to.deep.include({ moved: shops, frozen });
      // And that is what V4 made of it.
      for (const shop of shops)
        expect((await w.v4.getMerchantInfo(shop)).isFrozen, shop).to.equal(frozen.includes(shop));
    });

    /** `mover`, but something happens before each transaction. */
    const moverWith = (before: (count: number) => Promise<void>): SignerWithAddress => {
      let count = 0;
      return new Proxy(mover as any, {
        get(real, key) {
          if (key === "sendTransaction")
            return async (tx: any) => {
              await before(++count);
              return real.sendTransaction(tx);
            };
          return typeof real[key] === "function" ? real[key].bind(real) : real[key];
        },
      });
    };

    it("stops when the connection is gone, and a new start finishes the work", async function () {
      const tired = moverWith(async (count) => {
        if (count > 3) throw new Error(`no answer from ${NODE_URL}`);
      });
      const reason = "no answer from (URL left out)";
      expect(await moveShops(await now(), w.setup, shops, tired)).to.deep.equal({
        alreadyThere: [],
        toMove: [],
        moved: shops.slice(0, 3),
        frozen: [],
        failed: shops.slice(3, 6).map((merchant) => ({ merchant, reason })),
        notTried: shops.slice(6),
      });
      const second = await moveShops(await now(), w.setup, shops, mover);
      expect(second).to.deep.include({ alreadyThere: shops.slice(0, 3), moved: shops.slice(3) });
      expect(await onV4()).to.deep.equal(shops);
    });

    it("does not call it a move when a shop came to V4 by itself meanwhile", async function () {
      const other = w.shops.four;
      const slow = moverWith(async (count) => {
        if (count === 2) await w.v4.connect(other).importMerchant(shops[1]);
      });
      const result = await moveShops(await now(), w.setup, shops.slice(0, 3), slow);
      expect(result).to.deep.include({
        alreadyThere: [shops[1]],
        moved: [shops[0], shops[2]],
        failed: [],
      });
    });

    /** The node, but `answer` gets every question to a contract first. */
    const nodeThat = (answer: (tx: any, real: () => Promise<string>) => Promise<string>) =>
      new Proxy(ethers.provider as any, {
        get(real, key) {
          if (key === "call") return (tx: any) => answer(tx, () => real.call(tx));
          return typeof real[key] === "function" ? real[key].bind(real) : real[key];
        },
      }) as Provider;

    it("does not call a shop missing that somebody else moves at this moment", async function () {
      const question = w.v4.interface.encodeFunctionData("registered", [shops[1]]);
      let asked = 0;
      const provider = nodeThat(async ({ data }, real) => {
        const answer = await real();
        if (data === question && ++asked === 1)
          await w.v4.connect(w.shops.four).importMerchant(shops[1]);
        return answer; // it was true when it was given
      });
      const result = await moveShops(await now({ provider }), w.setup, shops.slice(0, 3), mover);
      expect(result).to.deep.include({
        alreadyThere: [shops[1]],
        moved: [shops[0], shops[2]],
        failed: [],
      });
    });

    it("moves the others if the node cannot answer for one shop, and stops if it answers nothing", async function () {
      const question = w.v4.interface.encodeFunctionData("importMerchant", [shops[1]]);
      const errors = ["out of gas"];
      const provider = nodeThat(async ({ data }, real) => {
        if (data === question || errors.length > 1) throw new Error(errors[errors.length - 1]);
        return real();
      });
      const net = await now({ provider });
      const reason = `V4 importMerchant(${shops[1]}): out of gas (tried 3 times)`;
      expect(await moveShops(net, w.setup, shops.slice(0, 3), mover)).to.deep.include({
        moved: [shops[0], shops[2]],
        failed: [{ merchant: shops[1], reason }],
        notTried: [],
      });
      errors.push("socket hang up");
      await expect(moveShops(net, w.setup, shops, mover)).to.be.rejectedWith(
        /^V4 registered\(0x\w{40}\): socket hang up \(tried 3 times\)$/
      );
    });

    it("only works with exactly the list of old contracts V4 has", async function () {
      const [v3, v2] = w.setup.old;
      const check = async (old: Setup["old"]) => checkOldList(await now(), { ...w.setup, old });
      await check([v3, v2]);
      await expect(check([v2, v3])).to.be.rejectedWith(
        `V4's old contract number 1 is ${v3.address}, not V2 (${v2.address})`
      );
      await expect(check([v3])).to.be.rejectedWith(`V4 also copies from ${v2.address}`);
      await expect(check([v3, v2, { ...v2, name: "V1" }])).to.be.rejectedWith(
        "V4 previousIntegrators(2)"
      );
    });
  });

  // ─── The oldest version ───────────────────────────────────────────

  /**
   * V1 has no business sector: its sign-up event has other values, and getMerchantInfo
   * returns five. MockOldestIntegrator has that shape but emits no events, so the test lets
   * its address emit V1's: for a moment there is code at it that turns a call into an event.
   */
  describe("A shop that is only on the oldest version", function () {
    const V1_EVENTS = new ethers.Interface([
      "event SuperAdminTransferred(address indexed previous, address indexed next)",
      "event MerchantRegistered(address indexed merchant, string shopName, bytes32 currency)",
      "event MerchantFrozen(address indexed merchant)",
      "event OrderPlaced(uint256 indexed orderId, address indexed user, uint256 amount)",
    ]);
    const NAME = "Old Shop";
    let setup: Setup, v4: any, v1: any;
    /** Their currency codes are "inr", "US$" and "US$" again, and the last one is frozen. */
    let lower: string, dollar: string, blocked: string;
    /** Frozen there as well, but it never signed up. */
    let stranger: string;

    /** Code that emits the call's data as an event: first the topics, then the rest. */
    function emitter(topics: number): string {
      const hex = (n: number) => n.toString(16).padStart(2, "0");
      const head = hex(32 * topics);
      const size = `60${head}3603`; // the length of the call without the topics
      const push = Array.from({ length: topics }, (_, i) => `60${hex(32 * (topics - 1 - i))}35`);
      return `0x${size}60${head}5f37${push.join("")}${size}5f${hex(0xa0 + topics)}00`;
    }

    beforeEach(async function () {
      const signers = await ethers.getSigners();
      lower = signers[15].address;
      [dollar, blocked, stranger] = [0xd0, 0xd1, 0xd2].map((n) =>
        ethers.getAddress(ethers.toBeHex(n, 20))
      );
      v1 = await (await ethers.getContractFactory("MockOldestIntegrator")).deploy();
      const fromBlock = await ethers.provider.getBlockNumber();
      await v1.seed(lower, PAYOUT, NAME, ethers.encodeBytes32String("inr"), false);
      await v1.seed(dollar, PAYOUT, NAME, ethers.encodeBytes32String("US$"), false);
      await v1.seed(blocked, PAYOUT, NAME, ethers.encodeBytes32String("US$"), true);
      // The mock can only freeze a shop. So this freeze is written into its storage: `merchants`
      // is its first variable, and isFrozen the sixth value of a record.
      const record = ethers.AbiCoder.defaultAbiCoder().encode(
        ["address", "uint256"],
        [stranger, 0]
      );
      await setStorageAt(v1.target, BigInt(ethers.keccak256(record)) + 5n, 1);

      const code = await ethers.provider.getCode(v1.target);
      const events: [string, unknown[]][] = [
        ["SuperAdminTransferred", [ethers.ZeroAddress, signers[0].address]],
        ["MerchantRegistered", [lower, NAME, ethers.encodeBytes32String("inr")]],
        ["MerchantRegistered", [dollar, NAME, ethers.encodeBytes32String("US$")]],
        ["MerchantRegistered", [blocked, NAME, ethers.encodeBytes32String("US$")]],
        ["MerchantFrozen", [blocked]],
        ["MerchantFrozen", [stranger]],
      ];
      for (let i = 0; i < 6; i++) events.push(["OrderPlaced", [900_000 + i, lower, USDC(1)]]);
      for (const [name, values] of events) {
        const { topics, data } = V1_EVENTS.encodeEventLog(name, values);
        await setCode(v1.target, emitter(topics.length));
        await signers[0].sendTransaction({ to: v1.target, data: ethers.concat([...topics, data]) });
      }
      await setCode(v1.target, code);

      const old = [...w.setup.old, { name: "V1", address: v1.target as string, fromBlock }];
      const made = await deployTerminal(
        w.setup.diamond,
        w.setup.usdc,
        old.map((contract) => contract.address)
      );
      v4 = made.integrator;
      await v4.setDailyLimit(5);
      setup = { ...w.setup, old, v4: { ...w.setup.v4, integrator: v4.target } };
    });

    it("is read from V1's own events, and its sales count too", async function () {
      const net = await now();
      const histories = await readAll(net, setup);
      expect(histories[2].shops).to.deep.equal([lower, dollar, blocked]);
      expect(histories[2]).to.include({ orders: 6, counterNotChecked: 3 });
      expect([...histories[2].frozen]).to.deep.equal([blocked, stranger]);
      const plan = await planLimits(net, setup, histories);
      expect(plan.toSet).to.deep.include({
        merchant: lower,
        highestDay: 6,
        limitOnV3: null,
        wantedLimit: 25,
      });
    });

    /** Compares the shops of V1 with this V4. The limits are another matter. */
    const compare = async () => {
      const net = await now();
      const onlyV1 = [(await readAll(net, setup))[2]];
      return compareShops(net, setup, onlyV1, { ...(await planNow()), shops: [] });
    };

    it("moves with its currency in capitals; an unusable currency is reported", async function () {
      const reason =
        'its currency code on V1 is "US$", not A to Z. The shop has to sign up on V4 itself';
      const wait = "no: not moved yet";
      expect((await compare()).map((d) => d.v4)).to.deep.equal([wait, `no: ${reason}`, wait]);

      const mover = (await ethers.getSigners())[15];
      const result = await moveShops(await now(), setup, [lower, dollar, blocked], mover);
      // A frozen shop is copied as it is, so that it cannot get away by signing up again.
      expect(result).to.deep.include({
        moved: [lower, blocked],
        frozen: [blocked],
        failed: [{ merchant: dollar, reason }],
      });
      const info = async (shop: string) => [...(await v4.getMerchantInfo(shop))];
      expect(await info(lower)).to.deep.equal([PAYOUT, NAME, INR, true, false, UNSPECIFIED]);
      const dollars = ethers.encodeBytes32String("US$");
      expect(await info(blocked)).to.deep.equal([PAYOUT, NAME, dollars, true, true, UNSPECIFIED]);

      // The comparison knows what V4 changes on purpose, and names the shop that is missing.
      expect(await compare()).to.deep.equal([
        {
          merchant: dollar,
          field: "registered",
          old: "yes, on V1",
          v4: `no: ${reason}`,
          alarm: false,
        },
      ]);
    });

    it("is left out if its texts are too long for one transaction, and the others are moved", async function () {
      // Copying 32 bytes of a text costs more than 22,000 gas.
      const long = "0x" + "ab".repeat(32 * 750);
      const inr = ethers.encodeBytes32String("inr");
      await v1.seed(lower, long, NAME, inr, false, { gasLimit: 25_000_000 });
      const mover = (await ethers.getSigners())[14];
      const most = { gasLimit: 16_777_216 }; // more is not allowed in one transaction
      await expect(v4.connect(mover).importMerchant(lower, most)).to.be.rejected;

      for (const signer of [null, mover]) {
        const all = [blocked, lower, address("four")];
        const result = await moveShops(await now(), setup, all, signer);
        expect(signer ? result.moved : result.toMove).to.deep.equal([blocked, address("four")]);
        expect(result.failed.map(({ merchant }) => merchant)).to.deep.equal([lower]);
        expect(result.failed[0].reason).to.contain(`V4 importMerchant(${lower})`);
      }
    });

    it("moves with an unusable currency too when a newer version has it frozen", async function () {
      await w.v3.freezeMerchant(dollar);
      const mover = (await ethers.getSigners())[15];
      const [all, frozen] = [
        [lower, dollar, blocked],
        [dollar, blocked],
      ];
      const dry = await moveShops(await now(), setup, all, null);
      expect(dry).to.deep.include({ toMove: all, frozen, failed: [] });
      const real = await moveShops(await now(), setup, all, mover);
      expect(real).to.deep.include({ moved: all, frozen, failed: [] });
      expect(await compare()).to.deep.equal([]);
      await v4.unfreezeMerchant(dollar);
      expect(await compare()).to.deep.equal([
        { merchant: dollar, field: "frozen", old: "on V3", v4: "no", alarm: true },
      ]);
    });

    it("shows the other currency when such a shop signed up on V4 itself", async function () {
      const shop = (await ethers.getSigners())[16];
      await v1.seed(shop.address, PAYOUT, NAME, ethers.encodeBytes32String("US$"), false);
      await v4.connect(shop).registerMerchant(PAYOUT, NAME, "USD", SECTOR);
      const histories = [{ shops: [shop.address], frozen: new Set<string>() } as History];
      const noLimits = { ...(await planNow()), shops: [] };
      const found = await compareShops(await now(), setup, histories, noLimits);
      expect(found.map((d) => [d.field, d.old, d.v4])).to.deep.equal([
        ["currency", '"US$"', '"USD"'],
        ["sector", '"Unspecified"', '"Bakery"'],
      ]);
    });
  });

  // ─── Comparing the shops ──────────────────────────────────────────

  describe("Comparing the shops", function () {
    /** Everything done: the ceiling, the limits, and every shop moved. */
    async function done(): Promise<void> {
      await w.v4.setMerchantDailyCeiling(40);
      const net = await now();
      const histories = await readAll(net);
      for (const { merchant, wantedLimit } of (await planLimits(net, w.setup, histories)).toSet)
        await w.v4.setMerchantDailyLimit(merchant, wantedLimit);
      const mover = (await ethers.getSigners())[15];
      await moveShops(net, w.setup, shopsOf(histories), mover);
    }
    const compare = async () => {
      const net = await now();
      const histories = await readAll(net);
      return compareShops(net, w.setup, histories, await planLimits(net, w.setup, histories));
    };
    const difference = (name: Name, field: string, old: string, v4: string, alarm = false) => ({
      merchant: address(name),
      field,
      old,
      v4,
      alarm,
    });

    it("finds nothing when every shop and every limit arrived", async function () {
      await done();
      expect(await compare()).to.deep.equal([]);
    });

    it("lists every shop that is not on V4 yet, and every missing limit", async function () {
      const found = await compare();
      const missing = found.filter(({ field }) => field === "registered");
      expect(missing.map(({ merchant }) => merchant)).to.have.members(NAMES.map(address));
      const yes = (name: Name, on: string) =>
        difference(name, "registered", `yes, on ${on}`, "no: not moved yet");
      expect(missing).to.deep.include(yes("onlyV2", "V2"));
      expect(missing).to.deep.include(yes("split", "V3"));
      expect(found.filter(({ field }) => field !== "registered")).to.have.deep.members([
        difference("six", "daily limit", "25", "5"),
        difference("split", "daily limit", "25", "5"),
        difference("lateCancel", "daily limit", "25", "5"),
        difference("thirty", "daily limit", "40", "5"),
        difference("ownLow", "daily limit", "3", "5"),
      ]);
    });

    it("raises the alarm first for a shop frozen on V3 but not on V4", async function () {
      await done();
      await w.v4.connect(w.shops.four).updateProfile("0x", "Another Name", SECTOR);
      await w.v3.freezeMerchant(address("six")); // frozen on V3 after the move
      await w.v4.unfreezeMerchant(address("frozen"));
      const found = await compare();
      expect(found.slice(0, 2)).to.have.deep.members([
        difference("six", "frozen", "on V3", "no", true),
        difference("frozen", "frozen", "on V3", "no", true),
      ]);
      expect(found.slice(2)).to.deep.equal([
        difference("four", "name", '"Shop four"', '"Another Name"'),
      ]);
    });

    it("expects a freeze from every version down to the shop's record, not from older ones", async function () {
      await w.v3.freezeMerchant(address("onlyV2")); // V3 does not have this shop, V2 has
      await w.v2.freezeMerchant(address("split")); // V3 has it too, not frozen, and V3 is newer
      await done();
      expect(await compare()).to.deep.equal([]);
      await w.v2.freezeMerchant(address("onlyV2")); // now on both
      await w.v4.unfreezeMerchant(address("onlyV2"));
      expect(await compare()).to.deep.equal([
        difference("onlyV2", "frozen", "on V3 and V2", "no", true),
      ]);
    });

    it("raises the alarm for a frozen address that was never a shop before V4", async function () {
      const stranger = (await ethers.getSigners())[16];
      await w.v3.freezeMerchant(stranger.address);
      await done();
      const histories = await readAll(await now());
      expect(frozenStrangers(histories)).to.deep.equal([stranger.address]);
      expect(await compare()).to.deep.equal([]); // not on V4: it cannot do anything there

      await w.v4.connect(stranger).registerMerchant(PAYOUT, "New Shop", "INR", SECTOR);
      expect((await w.v4.getMerchantInfo(stranger.address)).isFrozen).to.equal(true);
      expect(await compare()).to.deep.equal([]);
      await w.v4.unfreezeMerchant(stranger.address);
      expect(await compare()).to.deep.equal([
        { merchant: stranger.address, field: "frozen", old: "on V3", v4: "no", alarm: true },
      ]);
    });

    it("shows a shop whose old proxy p2p.me banned, until it is banned or frozen on V4 too", async function () {
      await done();
      expect(await compare()).to.deep.equal([]); // a Diamond without a ReputationManager
      const rm: any = await (await ethers.getContractFactory("MockReputationManager")).deploy();
      await w.diamond.setReputationManager(rm.target);
      expect(await compare()).to.deep.equal([]);

      await rm.setBlacklisted(await w.v3.proxyAddress(address("four")), true);
      await rm.setBlacklisted(await w.v2.proxyAddress(address("onlyV2")), true);
      const ban = (name: Name, on: string) =>
        difference(name, "p2p.me ban", `the shop's proxy on ${on}`, "not banned, not frozen");
      const both = [ban("four", "V3"), ban("onlyV2", "V2")];
      expect(await compare()).to.have.deep.members(both);

      // Its proxy on V4 is banned too: then there is no difference left to report.
      const proxyOnV4 = await w.v4.proxyAddress(address("four"));
      await rm.setBlacklisted(proxyOnV4, true);
      expect(await compare()).to.deep.equal([ban("onlyV2", "V2")]);
      await rm.setBlacklisted(proxyOnV4, false);
      expect(await compare()).to.have.deep.members(both);

      await w.v4.freezeMerchant(address("four"));
      await rm.setBlacklisted(address("onlyV2"), true);
      await w.diamond.registerIntegrator(w.v4.target, await w.v4.proxyImpl());
      const sell = (name: Name) =>
        w.v4
          .connect(w.shops[name])
          .userPlaceOrder(w.setup.v4.priceClient, 2, USDC(1), INR, 0, PUBKEY);
      const proxy = await ethers.getContractFactory("UserProxy");
      const refused = (name: Name, error: string, values: string[]) =>
        expect(sell(name))
          .to.be.revertedWithCustomError(proxy, "CallFailed")
          .withArgs(w.v4.interface.encodeErrorResult(error, values));
      await refused("four", "MerchantIsFrozen", []);
      await refused("onlyV2", "UserBlacklisted", [address("onlyV2")]);
      expect(await compare()).to.deep.equal([difference("four", "frozen", "no", "yes")]);
    });

    it("shows a shop that is only frozen on V4, without the alarm", async function () {
      await done();
      await w.v4.freezeMerchant(address("four"));
      expect(await compare()).to.deep.equal([difference("four", "frozen", "no", "yes")]);
    });

    it("sees a changed name, sector and one byte of the payout id", async function () {
      await done();
      const changed = ethers.getBytesCopy(PAYOUT);
      changed[200] ^= 1;
      const cafe = ethers.encodeBytes32String("Cafe");
      await w.v4.connect(w.shops.four).updateProfile(changed, "Shop Four", cafe);
      expect(await compare()).to.deep.equal([
        difference("four", "name", '"Shop four"', '"Shop Four"'),
        difference("four", "sector", '"Bakery"', '"Cafe"'),
        difference("four", "payout id", "528 bytes", "528 bytes, first difference at byte 200"),
      ]);
    });

    it("prints a nasty shop name so that it cannot command the terminal", async function () {
      await done();
      await w.v4.connect(w.shops.cleared).updateProfile("0x", "Nice Name", UNSPECIFIED);
      expect(await compare()).to.deep.equal([
        difference("cleared", "name", '"\ufffd\\u001b[31mShop"', '"Nice Name"'),
      ]);
      const hidden = ethers.hexlify(ethers.toUtf8Bytes("a\u009bb\u202ec"));
      expect(show(hidden)).to.equal('"a\\u009bb\\u202ec"');
    });

    it("sees a missing or wrong limit, but accepts 30 after a face check", async function () {
      await done();
      await w.v4.setMerchantDailyLimit(address("six"), 0);
      await w.v4.setMerchantDailyLimit(address("ownLow"), 25);
      await w.v4.confirmFace(address("four"));
      expect(await compare()).to.have.deep.members([
        difference("six", "daily limit", "25", "5"),
        difference("ownLow", "daily limit", "3", "25"),
      ]);
    });

    it("finds a V3 link whose id looks like one of V4's", async function () {
      const good = v3LinkIdOf(address("links"), 1); // made in the set-up
      expect(lostLinks(await readAll(await now()))).to.deep.equal([]);
      const bad = "0x" + "ab".repeat(28) + "00000004";
      await w.v3.connect(w.shops.links).createLink(bad, 0, INR, 0, 0, "0x");
      const histories = await readAll(await now());
      expect(histories[0].links).to.deep.equal([good, bad]);
      expect(lostLinks(histories)).to.deep.equal([bad]);
      // And this is why it matters: V3 has both links, V4 only finds the good one.
      for (const link of [good, bad]) expect(await w.v3.isLinkActive(link)).to.equal(true);
      expect(await w.v4.isLinkActive(good)).to.equal(true);
      expect(await w.v4.isLinkActive(bad)).to.equal(false);
    });

    it("adds up the money that is still on V3 and V2", async function () {
      const net = await now();
      const histories = await readAll(net);
      expect(await oldBalances(net, histories)).to.deep.equal([
        { name: "V3", shops: 2, total: USDC(3), owed: USDC(3) },
        { name: "V2", shops: 1, total: USDC(1), owed: USDC(1) },
      ]);
      // A shop with money that we did not find: the two numbers are not the same.
      histories[1].shops = histories[1].shops.filter((shop) => shop !== address("onlyV2"));
      const [, v2] = await oldBalances(net, histories);
      expect(v2).to.deep.equal({ name: "V2", shops: 0, total: 0n, owed: USDC(1) });
    });
  });

  // ─── Comparing the code ───────────────────────────────────────────

  describe("Comparing the code", function () {
    const files = new Map<string, any>(); // they are big: read each one once
    const buildInfo = async (name: string) => {
      if (!files.has(name)) files.set(name, await artifacts.getBuildInfo(name));
      return files.get(name);
    };
    after(() => files.clear());

    const compare = async (setup = w.setup) => compareV4Code(await now(), setup, buildInfo);
    /** Only what is wrong: contract => problems. */
    const problems = async (setup = w.setup): Promise<Record<string, string[]>> =>
      Object.fromEntries(
        (await compare(setup)).filter((c) => c.problems.length > 0).map((c) => [c.name, c.problems])
      );
    /** Changes one bit of the code at `at`: in byte `i`, or counted from the end if negative. */
    async function changeByte(at: string, i: number) {
      const code = ethers.getBytesCopy(await ethers.provider.getCode(at));
      code[i < 0 ? code.length + i : i] ^= 1;
      await setCode(at, ethers.hexlify(code));
    }
    const word = (a: string) => ethers.zeroPadValue(a, 32);

    it("finds all eight contracts the same, with the right addresses inside", async function () {
      const checks = await compare();
      expect(checks.map((c) => c.name)).to.deep.equal([
        "MerchantTerminalIntegrator",
        "PaymentLinksLib",
        "MerchantRegistryLib",
        "SettlementLib",
        "MerchantImportLib",
        "LinkRouter",
        "TerminalPriceClient",
        "UserProxy",
      ]);
      for (const { name, problems } of checks) expect(problems, name).to.deep.equal([]);
      const proxyImpl = await w.v4.proxyImpl();
      expect(checks[0].expected.proxyImpl).to.equal(proxyImpl);
      expect(checks[7].address).to.equal(proxyImpl);
      const code = await ethers.provider.getCode(w.v4.target);
      expect(checks[0].bytes).to.equal(ethers.dataLength(code));
    });

    it("finds one changed byte in any of them", async function () {
      const { integrator, router, priceClient, libraries } = w.setup.v4;
      const all: Record<string, string> = {
        MerchantTerminalIntegrator: integrator,
        ...libraries,
        LinkRouter: router,
        TerminalPriceClient: priceClient,
        UserProxy: await w.v4.proxyImpl(),
      };
      for (const at of Object.values(all)) await changeByte(at, 50);
      const same = ["1 byte(s) differ, the first is byte 50"];
      expect(await problems()).to.deep.equal(
        Object.fromEntries(Object.keys(all).map((name) => [name, same]))
      );
    });

    it("finds a changed byte in the place of an address", async function () {
      const name = "MerchantTerminalIntegrator";
      const source = `contracts/integrators/merchant-terminal/${name}.sol`;
      const { holes } = localCode(await buildInfo(`${source}:${name}`), source, name);
      const hole = holes.find((h) => h.name === "usdc")!;
      await changeByte(w.setup.v4.integrator, hole.start + 31);
      const wrong = ethers.getBytesCopy(word(w.setup.usdc));
      wrong[31] ^= 1;
      expect(await problems()).to.deep.equal({
        [name]: [`usdc is ${ethers.hexlify(wrong)}, expected ${w.setup.usdc}`],
      });
    });

    it("finds contracts that were deployed with other addresses", async function () {
      const router = await deployRouter(w.v3.target, w.v2.target);
      const wrong = {
        ...w.setup,
        diamond: w.setup.usdc,
        v4: { ...w.setup.v4, router: router.target as string },
      };
      const found = await problems(wrong);
      expect(Object.keys(found)).to.deep.equal(["MerchantTerminalIntegrator", "LinkRouter"]);
      expect(found.MerchantTerminalIntegrator).to.deep.equal([
        `diamond is ${word(w.setup.diamond)}, expected ${w.setup.usdc}`,
      ]);
      expect(found.LinkRouter).to.have.members([
        `integrator is ${word(w.v3.target)}, expected ${w.v4.target}`,
        `previousRouter is ${word(w.v2.target)}, expected ${w.setup.v4.router}`,
      ]);
    });

    it("finds an integrator that uses another library than the checked one", async function () {
      const lib = await (await ethers.getContractFactory("SettlementLib")).deploy();
      const other = await lib.getAddress();
      const libraries = { ...w.setup.v4.libraries, SettlementLib: other };
      const used = w.setup.v4.libraries.SettlementLib.toLowerCase();
      // The other library itself is fine: the same code, with its own address inside.
      expect(await problems({ ...w.setup, v4: { ...w.setup.v4, libraries } })).to.deep.equal({
        MerchantTerminalIntegrator: [`SettlementLib is ${used}, expected ${other}`],
      });
    });

    it("finds another contract, and an address without code", async function () {
      const priceClient = address("four");
      const libraries = { ...w.setup.v4.libraries, MerchantImportLib: w.setup.usdc };
      const found = await problems({ ...w.setup, v4: { ...w.setup.v4, priceClient, libraries } });
      expect(found.TerminalPriceClient).to.deep.equal(["there is no code at this address"]);
      expect(found.MerchantImportLib).to.have.length(1);
      expect(found.MerchantImportLib[0]).to.match(/^other code: \d+ bytes there, \d+ bytes here$/);
    });

    it("says so when only the source text is another, and still counts it", async function () {
      await changeByte(w.setup.v4.router, -20); // inside the compiler's note
      const found = await problems();
      expect(Object.keys(found)).to.deep.equal(["LinkRouter"]);
      expect(found.LinkRouter).to.have.length(1);
      expect(found.LinkRouter[0]).to.match(/^1 byte\(s\) differ, .*Only the compiler's note at/);
    });

    it("knows the library shape of the older code generator too", async function () {
      const own = address("four");
      const rest = "301460806040526004361060015760016000fd5b00a10002";
      const made = { evm: { deployedBytecode: { object: `73${"00".repeat(20)}${rest}` } } };
      const info = { output: { sources: {}, contracts: { "a.sol": { Lib: made } } } };
      const local = localCode(info, "a.sol", "Lib");
      const hole = { name: "library_deploy_address", start: 1, length: 20 };
      expect(local.holes).to.deep.equal([hole]);

      const deployed = `0x73${own.slice(2)}${rest}`;
      const check = (expected: Record<string, string>) => compareCode(local, deployed, expected);
      expect(check({ library_deploy_address: own })).to.deep.equal([]);
      expect(check({ library_deploy_address: address("five") })).to.deep.equal([
        `library_deploy_address is ${own.toLowerCase()}, expected ${address("five")}`,
      ]);
      expect(check({})).to.deep.equal([
        `library_deploy_address is ${own.toLowerCase()}: we expect no such value`,
      ]);
    });
  });

  // ─── The scripts themselves ───────────────────────────────────────

  describe("The scripts", function () {
    let folder: string;
    let env: Record<string, string>;
    let printed: string;
    type Script = (env: Record<string, string>, say: (line: string) => void) => Promise<number>;
    /** Runs a script and keeps what it says. They leave out the 20 newest blocks. */
    async function run(script: Script, more: Record<string, string> = {}): Promise<number> {
      await mine(20);
      printed = "";
      return script({ ...env, ...more }, (line) => (printed += `${line}\n`));
    }
    /** The error a script stops with. */
    const stopOf = (script: Script, more: Record<string, string> = {}): Promise<string> =>
      run(script, more).then(
        (code) => expect.fail(`it did not stop, its exit code is ${code}`),
        (e) => e.message
      );
    const readJson = (file: string) =>
      JSON.parse(fs.readFileSync(path.join(env.OUT_FOLDER, file), "utf8"));

    /** Until the end of the test, the node answers such questions in its own way. */
    function pretend(
      method: "call" | "getLogs",
      answer: (question: any, real: () => Promise<any>) => Promise<any>
    ) {
      const node = ethers.provider as any;
      const real = node[method];
      node[method] = (question: any) => answer(question, () => real.call(node, question));
    }

    /**
     * What p2p.me's Diamond says about V4: active, usdcThroughIntegrator, the cancel callback,
     * open orders, proxyImpl. MockDiamond can only say that the callback is off.
     */
    let registration: string;
    const register = (values: unknown[], types = ["bool", "bool", "bool", "uint256", "address"]) =>
      (registration = ethers.AbiCoder.defaultAbiCoder().encode(types, values));

    beforeEach(async function () {
      folder = fs.mkdtempSync(path.join(os.tmpdir(), "v4-switch-"));
      const file = path.join(folder, "setup.json");
      fs.writeFileSync(file, JSON.stringify(w.setup));
      env = { SETUP: file, OUT_FOLDER: path.join(folder, "out") };

      register([true, false, true, 0, await w.v4.proxyImpl()]);
      const diamond = new ethers.Interface(["function getIntegratorConfig(address)"]);
      const question = diamond.encodeFunctionData("getIntegratorConfig", [w.v4.target]);
      pretend("call", async ({ to, data }, real) =>
        to === w.setup.diamond && data === question ? registration : real()
      );
    });
    afterEach(function () {
      fs.rmSync(folder, { recursive: true, force: true });
      const node = ethers.provider as any;
      delete node.call;
      delete node.getLogs;
    });

    it("go from the first list to a comparison without differences", async function () {
      // 1. The limits: a list, a batch, and the shop that needs the Safe first.
      expect(await run(shopLimitsScript)).to.equal(0);
      let block = (await ethers.provider.getBlockNumber()) - 20;
      const [list, batch, first] = ["", "-batch-1-of-1", "-ceiling-first"].map(
        (ending) => `shop-limits-${block}${ending}.json`
      );
      expect(fs.readdirSync(env.OUT_FOLDER)).to.have.members([list, batch, first]);
      expect(readJson(list)).to.have.length(5);
      expect(readJson(list)).to.deep.include(row("six", null, 25));
      expect(readJson(batch).transactions).to.have.length(4);
      expect(readJson(first)).to.deep.equal([row("thirty", 40, 40)]);
      // Which V4: with an old setup file, all this would be about one we no longer use. And as of
      // when: right after a move or a freeze, the scripts do not see it yet.
      const which = `V4 is ${w.v4.target} on chain 1337, as the setup file says\n`;
      expect(printed).to.contain(
        `${which}Read as of block ${block}. What happened in the last minute is not in it\n`
      );
      expect(printed).to.contain("12 shops, 77 orders (3 through a link, 2 of those paid)");
      expect(printed).to.contain("2 cancelled (2 only p2p.me knew)");
      expect(printed).to.contain(`${address("thirty")} needs 40`);
      expect(printed).to.not.contain("not registered");

      // 2. The Safe raises the ceiling and sends the new batch.
      await w.v4.setMerchantDailyCeiling(40);
      expect(await run(shopLimitsScript)).to.equal(0);
      block = (await ethers.provider.getBlockNumber()) - 20;
      const { transactions } = readJson(`shop-limits-${block}-batch-1-of-1.json`);
      expect(transactions).to.have.length(5);
      for (const call of transactions) await w.safe.sendTransaction(inApp(call));

      // 3. Moving: first a dry run, and the comparison is not happy yet.
      expect(await run(moveScript)).to.equal(0);
      expect(printed).to.contain(which);
      expect(printed).to.contain("14 would be moved. DRY RUN, nothing was sent");
      expect(printed).to.contain(`  1 of them frozen\n    ${address("frozen")}\n  0 could not`);
      expect(await run(compareScript)).to.equal(1);
      expect(printed).to.contain(which);
      expect(printed).to.contain("14 shops compared, 14 differences");

      expect(await run(moveScript, { SEND: "1" })).to.equal(0);
      expect(printed).to.contain("14 moved now");
      expect(printed).to.contain(`  1 of them frozen\n    ${address("frozen")}\n  0 could not`);
      expect(await run(moveScript, { SEND: "1" })).to.equal(0);
      expect(printed).to.contain("14 were on V4 already");
      expect(printed).to.contain("  0 moved now\n  0 of them frozen\n  0 could not be moved\n");

      expect(await run(compareScript)).to.equal(0);
      expect(printed).to.contain("bans were NOT checked\n\n14 shops compared, 0 differences");
      expect(printed).to.contain("1 payment links on V3, V4 will not find 0");
      expect(printed).to.contain("V3: 3.0 USDC of 2 shops");
      expect(printed).to.contain("V2: 1.0 USDC of 1 shops");

      // 4. A shop is frozen on V3 only.
      await w.v3.freezeMerchant(address("four"));
      expect(await run(compareScript)).to.equal(1);
      expect(printed).to.contain("FROZEN BEFORE, NOT FROZEN ON V4");
      expect(printed).to.contain(`!!! ${address("four")} is frozen on V3\n`);
    });

    it("name the shops that arrive frozen, and frozen addresses that never signed up", async function () {
      const stranger = (await ethers.getSigners())[16];
      await w.v2.freezeMerchant(stranger.address);
      await w.v3.freezeMerchant(address("onlyV2")); // V3 does not have this shop, V2 has
      const dryThenReal: Record<string, string>[] = [{}, { SEND: "1" }];
      for (const more of dryThenReal) {
        expect(await run(moveScript, more)).to.equal(0);
        expect(printed).to.contain(
          `  2 of them frozen\n    ${address("frozen")}\n    ${address("onlyV2")}\n  0 could not`
        );
        expect(printed).to.contain(
          `\n1 frozen addresses never signed up. V4 freezes them if they do:\n  ${stranger.address}\n`
        );
      }
      // That is true: nothing was sent for it, and signing up does not help it.
      expect((await w.v4.getMerchantInfo(stranger.address)).isFrozen).to.equal(false);
      await w.v4.connect(stranger).registerMerchant(PAYOUT, "New Shop", "INR", SECTOR);
      expect((await w.v4.getMerchantInfo(stranger.address)).isFrozen).to.equal(true);
    });

    it("stop with one sentence for each value p2p.me registered wrong, and read nothing", async function () {
      const [own, other] = [await w.v4.proxyImpl(), await w.v3.proxyImpl()];
      const off = "isActive is false: p2p.me refuses every new sale";
      const through =
        "usdcThroughIntegrator is true, not false: sales complete without being credited to the shop";
      const silent =
        "cancelCallbackEnabled is false, not true: cancelled orders keep their place in the daily limit and their use of a link";
      const proxy = (is: string) =>
        `proxyImpl is ${is}, the contract's own is ${own}: p2p.me refuses every new sale, and can set this only once`;
      const wrong: [unknown[], string[]][] = [
        [[false, false, true, 0, own], [off]],
        [[true, true, true, 0, own], [through]],
        [[true, false, false, 0, own], [silent]],
        [[true, false, true, 0, other], [proxy(other)]],
        [[true, false, true, 0, ethers.ZeroAddress], [proxy(ethers.ZeroAddress)]],
        [
          [false, true, false, 3, other],
          [off, through, silent, proxy(other)],
        ],
      ];
      const check = async (sentences: string[]) => {
        for (const script of [shopLimitsScript, moveScript, compareScript]) {
          const message = ["p2p.me registered V4 with wrong values:", ...sentences].join("\n  ");
          expect(await stopOf(script, { SEND: "1" })).to.equal(message);
          expect(printed).to.equal("");
        }
      };
      for (const [values, sentences] of wrong) {
        register(values);
        await check(sentences);
      }
      // A Diamond from before the cancel callback has only four values.
      register([true, false, 0, own], ["bool", "bool", "uint256", "address"]);
      await check([silent]);
      expect(await w.v4.registered(address("four"))).to.equal(false);
    });

    it("only make the list of limits while p2p.me has not registered V4 yet", async function () {
      register([false, false, false, 0, ethers.ZeroAddress]);
      await w.v4.setTrustedRelayer(ethers.ZeroAddress); // the Safe has not signed yet either
      expect(await run(shopLimitsScript)).to.equal(0);
      expect(printed).to.contain("p2p.me has not registered V4 yet");
      expect(fs.readdirSync(env.OUT_FOLDER)).to.have.length(3);
      const others: [Script, Record<string, string>][] = [
        [moveScript, {}],
        [moveScript, { SEND: "1" }],
        [compareScript, {}],
      ];
      for (const [script, more] of others) {
        expect(await stopOf(script, more)).to.equal(
          "p2p.me has not registered V4 yet: that comes first"
        );
        expect(printed).to.equal("");
      }
      expect(await w.v4.registered(address("four"))).to.equal(false);
    });

    it("stop while V4 obeys no Router, or another one than the one that was checked", async function () {
      const check = async (problem: string) => {
        for (const script of [shopLimitsScript, moveScript, compareScript]) {
          expect(await stopOf(script, { SEND: "1" })).to.equal(problem);
          expect(printed).to.equal("");
        }
      };
      // p2p.me was faster than the Safe's first batch.
      await w.v4.setTrustedRelayer(ethers.ZeroAddress);
      await check(
        "p2p.me registered V4 before the Safe's first batch was signed. Until it is, V4 holds the money of a sale for only 10 minutes, and no payment link works: sign it now (scripts/v4-safe-setup.ts)"
      );
      expect(await run(compareCodeScript)).to.equal(0); // the code can be compared before that
      expect(printed).to.contain("V4 obeys no Router yet: run this again after the Safe's first");
      expect(printed).to.contain("All code is exactly this source.");

      // The same code at another address. But nobody checked that one.
      const other = await deployRouter(w.v4.target, w.v3Router.target);
      await w.v4.setTrustedRelayer(other.target);
      await check(`V4 obeys the Router ${other.target}, the setup file has ${w.setup.v4.router}`);
      expect(await run(compareCodeScript)).to.equal(1);
      expect(printed).to.contain(`!!! V4 obeys the Router ${other.target}, not this one`);
      expect(printed).to.not.contain("All code is exactly this source.");
      expect(await w.v4.registered(address("four"))).to.equal(false);
    });

    it("stop if the node stands still: it misses what came later, without an error", async function () {
      fs.writeFileSync(env.SETUP, JSON.stringify({ ...w.setup, chainId: 8453 }));
      const node = ethers.provider as any;
      const { getBlock } = node;
      let minutes = 10;
      node.getNetwork = async () => ({ chainId: 8453n });
      node.getBlock = async (which: string | number) =>
        which !== "latest"
          ? getBlock.call(node, which)
          : {
              number: await node.getBlockNumber(),
              timestamp: Math.floor(Date.now() / 1000) - minutes * 60,
            };
      try {
        for (const script of [shopLimitsScript, moveScript, compareScript, compareCodeScript])
          expect(await stopOf(script, { SEND: "1" })).to.contain("newest block is 10 minutes old");
        minutes = 9;
        expect(await run(moveScript)).to.equal(0);
      } finally {
        delete node.getNetwork;
        delete node.getBlock;
      }
    });

    it("stop when the node silently leaves out a shop with everything it did", async function () {
      const shop = ethers.zeroPadValue(address("onlyV2"), 32);
      pretend("getLogs", async (_, real) =>
        (await real()).filter((log: Log) => !log.topics.includes(shop))
      );
      for (const script of [shopLimitsScript, moveScript, compareScript])
        expect(await stopOf(script, { SEND: "1" })).to.equal(
          "V2 owes its shops 1.0 USDC, but the shops we found have 0.0 USDC. The node left out at least one shop: try another one (LOGS_RPC)"
        );
      expect(fs.readdirSync(env.OUT_FOLDER)).to.deep.equal([]);
      expect(await w.v4.registered(address("four"))).to.equal(false);
    });

    it("say that bans were not checked if p2p.me has no ban list, and why", async function () {
      const rm: any = await (await ethers.getContractFactory("MockReputationManager")).deploy();
      const line = "p2p.me has no ban list on this chain, so bans were NOT checked\n";
      const times = async () => {
        await run(compareScript);
        return printed.split(line).length - 1;
      };
      expect(await times()).to.equal(1); // the Diamond names no list
      await w.diamond.setNoReputationGetter(true);
      expect(await times()).to.equal(1); // the Diamond does not know the question
      await w.diamond.setNoReputationGetter(false);
      await w.diamond.setReputationManager(rm.target);
      expect(await times()).to.equal(0);
      expect(printed).to.not.contain("NOT checked");
    });

    it("refuse to send without a wallet before the long read", async function () {
      const usual = ethers.getSigners;
      (ethers as any).getSigners = async () => [];
      try {
        expect(await stopOf(moveScript, { SEND: "1" })).to.equal(
          "there is no wallet to send with: see hardhat.config.ts"
        );
        expect(printed).to.equal("");
        expect(await run(moveScript)).to.equal(0); // a dry run needs none
      } finally {
        (ethers as any).getSigners = usual;
      }
    });

    it("refuse a bad folder for the lists before the long read", async function () {
      const file = path.join(folder, "a-file");
      fs.writeFileSync(file, "");
      expect(await stopOf(shopLimitsScript, { OUT_FOLDER: file })).to.equal(
        `OUT_FOLDER is a file, not a folder: ${file}`
      );
      expect(printed).to.equal("");
      // The lists hold the wallets of shops, and this repository is public.
      const cache = path.join("cache", "lists-of-shops");
      for (const inside of [cache, path.join(__dirname, "lists-of-shops")]) {
        try {
          expect(await stopOf(shopLimitsScript, { OUT_FOLDER: inside })).to.equal(
            "OUT_FOLDER is inside this repository, which is public. Use another folder."
          );
          expect(printed).to.equal("");
          expect(fs.existsSync(inside), inside).to.equal(false);
        } finally {
          fs.rmSync(inside, { recursive: true, force: true }); // only there if this test fails
        }
      }
    });

    it("put the lists in the home folder if no other one is given", async function () {
      const names = ["HOME", "USERPROFILE"]; // the second one is Windows
      const before = names.map((name) => process.env[name]);
      for (const name of names) process.env[name] = folder;
      try {
        expect(await run(shopLimitsScript, { OUT_FOLDER: "" })).to.equal(0);
      } finally {
        names.forEach((name, i) => {
          if (before[i] === undefined) delete process.env[name];
          else process.env[name] = before[i];
        });
      }
      const lists = path.join(folder, "payqr-v4-switch");
      expect(fs.readdirSync(lists)).to.have.length(3);
      expect(printed).to.contain(`written: ${lists}`);
    });

    it("print why they stopped, but never the address of the node", async function () {
      const error = ethers.makeError("server response 401 Unauthorized", "SERVER_ERROR", {
        info: { requestUrl: NODE_URL },
      } as any);
      expect(error.message).to.contain(NODE_URL);
      const lines: string[] = [];
      const [print, exitCode] = [console.error, process.exitCode];
      console.error = (line: string) => lines.push(line);
      try {
        await runScript(async () => {
          throw error;
        });
        expect(process.exitCode).to.equal(1);
      } finally {
        console.error = print;
        process.exitCode = exitCode;
      }
      expect(lines).to.deep.equal(["STOPPED: server response 401 Unauthorized"]);
    });

    it("end with one clean line, too, when hardhat loses the error; a new start finishes the work", async function () {
      // After sending, hardhat's wallet asks the node for the transaction. If that fails, nobody
      // gets the error and the script would wait for ever. Only Node.js notices.
      const theirs = process.listeners("unhandledRejection");
      const [exit, exitCode, print] = [process.exit, process.exitCode, console.error];
      const node = ethers.provider as any;
      const lines: string[] = [];
      await mine(20);
      process.removeAllListeners("unhandledRejection");
      console.error = (line: string) => lines.push(line);
      node.getTransaction = async () => {
        throw new Error(`no answer from ${NODE_URL}`);
      };
      try {
        await new Promise<void>((ended) => {
          process.exit = (() => ended()) as any;
          runScript(() => moveScript({ ...env, SEND: "1" }, () => {}));
        });
        expect(process.exitCode).to.equal(1);
      } finally {
        delete node.getTransaction;
        process.exit = exit;
        process.exitCode = exitCode;
        console.error = print;
        process.removeAllListeners("unhandledRejection");
        for (const listener of theirs) process.on("unhandledRejection", listener);
      }
      expect(lines).to.deep.equal([
        "STOPPED: no answer from (URL left out)\nA transaction may be on its way. Wait a minute, then start this again.",
      ]);
      expect(await run(moveScript, { SEND: "1" })).to.equal(0);
      expect(printed).to.contain("  1 were on V4 already\n  13 moved now\n");
    });

    it("compare the code, with exit code 1 for one changed byte", async function () {
      expect(await run(compareCodeScript)).to.equal(0);
      expect(printed).to.contain("V4 obeys this Router.\n\nAll code is exactly this source.");
      expect(printed).to.not.contain("!!!");
      const code = ethers.getBytesCopy(await ethers.provider.getCode(w.v4.target));
      code[1000] ^= 1;
      await setCode(w.v4.target, ethers.hexlify(code));
      await mine();
      expect(await run(compareCodeScript)).to.equal(1);
      expect(printed).to.contain(`OTHER MerchantTerminalIntegrator ${w.v4.target}`);
      expect(printed).to.contain("1 byte(s) differ, the first is byte 1000");
      expect(printed).to.contain("1 contracts are NOT this source.");
    });

    it("write a batch the Safe app shows with names and values, and takes as unchanged", async function () {
      expect(await run(shopLimitsScript)).to.equal(0);
      expect(printed).to.contain("5 shops need their own limit on V4 (all others: 5 a day):");
      const block = (await ethers.provider.getBlockNumber()) - 20;
      const file = readJson(`shop-limits-${block}-batch-1-of-1.json`);
      expect(file.meta).to.include({
        name: "PayQR V4: daily limits, part 1 of 1",
        description:
          "Shops that sold more often in one day than V4 allows everyone get 25. Shops with their own limit on V3 keep that number.",
        createdFromSafeAddress: w.safe.address,
        checksum: checksumOf(file),
      });
      const limits = { six: "25", lateCancel: "25", split: "25", ownLow: "3" };
      expect(file.transactions).to.have.deep.members(
        Object.entries(limits).map(([name, limit]) => ({
          to: w.v4.target,
          value: "0",
          // Empty on purpose: with data in it, the app shows only that, and no name.
          data: null,
          contractMethod: {
            inputs: [
              { internalType: "address", name: "merchant", type: "address" },
              { internalType: "uint256", name: "limit", type: "uint256" },
            ],
            name: "setMerchantDailyLimit",
            payable: false,
          },
          contractInputsValues: { merchant: address(name as keyof typeof limits), limit },
        }))
      );
    });

    it("send nothing with an empty SEND, as if it was not there", async function () {
      const [sender] = await ethers.getSigners();
      const nonce = await sender.getNonce();
      expect(await run(moveScript, { SEND: "" })).to.equal(0);
      expect(printed).to.contain("14 would be moved. DRY RUN, nothing was sent");
      expect(await sender.getNonce()).to.equal(nonce);
      expect(await w.v4.registered(address("four"))).to.equal(false);
    });

    it("give exit code 1 for a link of V3 that V4 will not find", async function () {
      const bad = "0x" + "cd".repeat(28) + "00000004";
      await w.v3.connect(w.shops.links).createLink(bad, 0, INR, 0, 0, "0x");
      await w.v4.setMerchantDailyCeiling(40);
      expect(await run(shopLimitsScript)).to.equal(0);
      const block = (await ethers.provider.getBlockNumber()) - 20;
      for (const call of readJson(`shop-limits-${block}-batch-1-of-1.json`).transactions)
        await w.safe.sendTransaction(inApp(call));
      expect(await run(moveScript, { SEND: "1" })).to.equal(0);
      // Everything else is fine: the link alone makes it 1.
      expect(await run(compareScript)).to.equal(1);
      expect(printed).to.contain("14 shops compared, 0 differences");
      expect(printed).to.contain("2 payment links on V3, V4 will not find 1");
      expect(printed).to.contain(`!!! ${bad}`);
    });

    it("refuse settings that make no sense", async function () {
      await expect(run(moveScript, { SEND: "yes" })).to.be.rejectedWith("SEND can only be 1");
      await expect(run(moveScript, { SETUP: "" })).to.be.rejectedWith("SETUP is missing");
      await expect(run(compareScript, { LOG_CHUNK: "2k" })).to.be.rejectedWith("LOG_CHUNK");
      const change = (changes: Partial<Setup>) =>
        fs.writeFileSync(env.SETUP, JSON.stringify({ ...w.setup, ...changes }));
      change({ chainId: 8453 });
      await expect(run(shopLimitsScript)).to.be.rejectedWith(
        "the node is on chain 1337, the setup file is for 8453"
      );
      change({ old: [w.setup.old[0]] });
      await expect(run(moveScript, { SEND: "1" })).to.be.rejectedWith("V4 also copies from");
      expect(await w.v4.registered(address("four"))).to.equal(false);
    });

    it("refuse a setup file with a mistake, and say where it is", async function () {
      const [v3, v2] = w.setup.old;
      const noLibraries = { ...w.setup.v4, libraries: {} };
      const wrong: [object, string][] = [
        [{ usdc: "0x1234" }, "usdc is not an address"],
        [{ diamond: ethers.ZeroAddress }, "diamond is not an address"],
        [{ usdc: w.setup.diamond }, "usdc is already used for something else"],
        [{ old: [] }, "old is not a list of contracts"],
        [{ old: [v3, { ...v2, address: v3.address }] }, "old[1].address is already used"],
        [{ old: [{ ...v3, fromBlock: "12" }] }, "old[0].fromBlock is not a whole number"],
        [{ old: [{ ...v3, name: "" }] }, "old[0].name is missing"],
        [{ v4: noLibraries }, "v4.libraries.PaymentLinksLib is not an address"],
      ];
      for (const [change, message] of wrong)
        expect(() => readSetup(JSON.stringify({ ...w.setup, ...change }))).to.throw(
          `setup file: ${message}`
        );
      // Without an earlier Router the zero address is right, for this one only.
      const none = { ...w.setup, previousRouter: ethers.ZeroAddress };
      expect(readSetup(JSON.stringify(none))).to.deep.equal(none);
    });
  });
});
