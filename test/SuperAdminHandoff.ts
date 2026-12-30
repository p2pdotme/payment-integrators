import { expect } from "chai";
import { artifacts, ethers, network } from "hardhat";
import {
  loadFixture,
  setCode,
  setStorageAt,
  takeSnapshot,
  time,
} from "@nomicfoundation/hardhat-network-helpers";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ask, errorText, logsProvider, settle } from "../scripts/lib/chain";
import {
  deployMerchantTerminal,
  deployReplacementRouter,
  isSameCode,
  v4Sources,
  windowsLineEnds,
} from "../scripts/lib/deployTerminal";
import { registrationCalls } from "../scripts/lib/registration";
import { pastEvents, refused } from "../scripts/lib/fork";
import { whoHasPower } from "../scripts/lib/roles";
import { batchFile, checksumOf, outsideRepo, type SafeCall } from "../scripts/lib/safeBatch";
import { firstBatch, readJobs, registration } from "../scripts/lib/safeSetup";
import {
  checkSafe,
  handoverBlocked,
  handoverCalls,
  handoverOpenPoints,
  printSafe,
  proposeHandover,
  SAFE_SLOTS,
} from "../scripts/lib/superAdmin";
import { main as deployScript } from "../scripts/deploy-merchant-terminal";
import { main as handoffScript } from "../scripts/handoff-super-admin";
import { main as listScript } from "../scripts/list-admins";
import { main as setupScript } from "../scripts/v4-safe-setup";
import {
  actAs,
  deployRouter,
  deploySafe,
  deployV3,
  deployV3Router,
  JOB,
} from "./helpers/merchantTerminal";

/**
 * The Safe and the scripts around it: the check before a deployment, the deployment
 * itself, the Safe's first batch on V4, and the handover of V3 and older to the Safe.
 * Every batch here goes through MockSafe with two different owners signing.
 */

const quiet = () => {};
const b32 = (code: string) => ethers.encodeBytes32String(code);
const USDC = (n: number) => BigInt(n) * 1_000_000n;
const HOUR = 3_600n;
const DAY = 24n * HOUR;
const provider = ethers.provider;

/** `target` with some of its functions replaced. */
function changed(target: any, own: Record<string, any>): any {
  return new Proxy(target, {
    get(t, key) {
      if (typeof key === "string" && key in own) return own[key];
      const value = t[key];
      return typeof value === "function" ? value.bind(t) : value;
    },
  });
}

/**
 * The Diamond's answer to getIntegratorConfig: active, usdcThroughIntegrator, the cancel
 * callback, open orders, proxyImpl. MockDiamond says "active" even about one it does not know.
 */
const registered = (values: unknown[]) =>
  ethers.AbiCoder.defaultAbiCoder().encode(["bool", "bool", "bool", "uint256", "address"], values);

/** The Safe carries out `calls`, signed by `owners` one after the other. */
async function sign(safe: any, owners: any[], calls: { to: string; data: string }[], id: number) {
  for (const owner of owners) {
    for (const [n, c] of calls.entries()) {
      await safe.connect(owner).exec(c.to, c.data, id * 1000 + n);
    }
  }
}
let lastId = 0;
const bySafe = (safe: any, owners: any[], calls: { to: string; data: string }[]) =>
  sign(safe, owners, calls, ++lastId);

/**
 * A call of a batch file as the Safe's Transaction Builder carries it out: `data` if there is
 * any, else what it encodes from the method and the values it shows (its encodeToHexData).
 */
function inApp(t: any): { to: string; data: string } {
  if (t.data) return { to: t.to, data: t.data };
  const { name, inputs } = t.contractMethod;
  const values = inputs.map((i: any) => t.contractInputsValues[i.name]);
  const shown = new ethers.Interface([{ ...t.contractMethod, type: "function" }]);
  return { to: t.to, data: shown.encodeFunctionData(name, values) };
}

/**
 * A wallet that nobody used before, with ETH for gas. Every deployment here needs its own: the
 * script looks through all that its wallet ever deployed, and all test files share one chain.
 */
const newWallet = () => actAs(ethers.Wallet.createRandom().address);

/** Runs a script that takes the first wallet: here, that is `wallet`. */
async function withWallet<T>(wallet: any, run: () => Promise<T>): Promise<T> {
  const usual = ethers.getSigners;
  (ethers as any).getSigners = async () => [wallet];
  try {
    return await run();
  } finally {
    (ethers as any).getSigners = usual;
  }
}

/** What a script prints, without printing it. */
async function linesOf(run: () => Promise<unknown>): Promise<string> {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => void lines.push(args.join(" "));
  try {
    await run();
  } finally {
    console.log = log;
  }
  return lines.join("\n");
}

/** Runs a script with these environment variables, and puts the old ones back. */
async function withEnv<T>(env: Record<string, string>, run: () => Promise<T>): Promise<T> {
  // Never the network: without this, a LOGS_RPC of the developer would be asked.
  const all: Record<string, string> = { LOGS_RPC: "", LOG_CHUNK: "", ...env };
  const before = Object.keys(all).map((k) => [k, process.env[k]] as const);
  Object.assign(process.env, all);
  try {
    return await run();
  } finally {
    for (const [k, v] of before) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/**
 * Runs something while LOGS_RPC names a public node. `answer` plays the node, so nothing
 * leaves this computer. It refuses several questions in one request, as many of them do.
 */
async function withPublicNode<T>(
  answer: (method: string, params: any[]) => Promise<unknown>,
  run: () => Promise<T>
): Promise<T> {
  const { FetchRequest } = ethers;
  FetchRequest.registerGetUrl(async (request) => {
    const asked = JSON.parse(ethers.toUtf8String(request.body!));
    const [statusCode, statusMessage] = Array.isArray(asked) ? [400, "Bad Request"] : [200, "OK"];
    const reply =
      statusCode === 200
        ? { jsonrpc: "2.0", id: asked.id, result: await answer(asked.method, asked.params) }
        : {};
    const body = ethers.toUtf8Bytes(JSON.stringify(reply));
    return { statusCode, statusMessage, headers: {}, body };
  });
  try {
    return await withEnv({ LOGS_RPC: "https://rpc.example" }, run);
  } finally {
    FetchRequest.registerGetUrl(FetchRequest.createGetUrlFunc());
  }
}

/** Runs something without its waits: every timer goes off at once. */
async function withoutWaiting<T>(run: () => Promise<T>): Promise<T> {
  const usual = global.setTimeout;
  (global as any).setTimeout = (go: () => void) => usual(go, 0);
  try {
    return await run();
  } finally {
    global.setTimeout = usual;
  }
}

// ─── A Safe as on mainnet ────────────────────────────────────────────────

// The Safe team's own contracts, version 1.4.1 (github.com/safe-global/safe-deployments).
const SAFE_FULL = "0x41675C099F32341bf84BFc5382aF534df5C7461a";
const SAFE_L2 = "0x29fcB43b46531BcA003ddC8FCB67FFE91900C762";
const SAFE_FACTORY = "0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67";
const SAFE_HANDLER = "0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99";
const SAFE_TO_L2_SETUP = "0xBD89A1CE4DDe368FFAB0eC35506eEcE0b1fFdc54";
/** The code of every Safe 1.4.1. It runs the code of the contract that its slot 0 names. */
const SAFE_PROXY =
  "0x608060405273ffffffffffffffffffffffffffffffffffffffff600054167fa619486e000000000000000000000000" +
  "0000000000000000000000000000000060003514156050578060005260206000f35b3660008037600080366000845af4" +
  "3d6000803e60008114156070573d6000fd5b3d6000f3fea264697066735822122003d1488ee65e08fa41e58e888a9865" +
  "554c535f2c77126a82cb4c0f917f31441364736f6c63430007060033";
/** Stands in for the Safe team's contract: it asks the MockSafe that slot 1 names. */
const ASK_THE_MOCK = "0x365f5f375f5f365f5f6001545af13d5f5f3e6018573d5ffd5b3d5ff3";
const SAFE_EVENTS = new ethers.Interface([
  "event ProxyCreation(address indexed proxy, address singleton)",
  "event SafeSetup(address indexed initiator, address[] owners, uint256 threshold, address initializer, address fallbackHandler)",
  "event ChangedMasterCopy(address singleton)",
]);
const SAFE_VIEWS = new ethers.Interface([
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function getModulesPaginated(address,uint256) view returns (address[],address)",
  "function VERSION() view returns (string)",
]);
const word = (address: string) => ethers.zeroPadValue(address, 32);

async function mockSafeOf(owners: string[], threshold: number): Promise<string> {
  const mock = await (await ethers.getContractFactory("MockSafe")).deploy(owners, threshold);
  return mock.getAddress();
}

const madeIn: Record<string, number> = {};
/** A Safe's real code and storage places, and behind it a MockSafe that knows the owners. */
async function safeOf(owners: string[], threshold: number): Promise<string> {
  const mock = await mockSafeOf(owners, threshold);
  const safe = ethers.getCreateAddress({ from: mock, nonce: 1 });
  await setCode(SAFE_L2, ASK_THE_MOCK);
  await setCode(safe, SAFE_PROXY);
  await setStorageAt(safe, SAFE_SLOTS.singleton, word(SAFE_L2));
  await setStorageAt(safe, 1, word(mock));
  await setStorageAt(safe, SAFE_SLOTS.fallbackHandler, word(SAFE_HANDLER));
  madeIn[safe] = await provider.getBlockNumber();
  return safe;
}

type Birth = {
  owners?: string[];
  threshold?: number;
  /** The code that ran while the Safe was set up, and what it chose as the Safe's code. */
  initializer?: string;
  chose?: string;
  factory?: string;
  singleton?: string;
  /** In the first version the factory's event has both addresses in its data. */
  oldForm?: boolean;
  /** The set-up in another transaction, and what the Safe said in the same one. */
  setUpLater?: boolean;
  saidTwice?: boolean;
  nothing?: boolean;
};

/**
 * What MockSafe cannot answer, this provider does: the list of modules, the version, and
 * the events of the block in which the Safe was made. All the rest comes from the chain.
 */
function realSafe(
  safe: string,
  own: { modules?: string[]; next?: string; birth?: Birth } = {}
): any {
  const answer = (name: string, values: unknown[]) => SAFE_VIEWS.encodeFunctionResult(name, values);
  const isFor = (tx: any, name: string) =>
    tx.data.startsWith(SAFE_VIEWS.getFunction(name)!.selector);
  const by = (address: string, name: string, args: unknown[], tx = 1) => ({
    address,
    transactionHash: ethers.toBeHex(tx, 32),
    ...SAFE_EVENTS.encodeEventLog(name, args),
  });
  return changed(provider, {
    call: async (tx: any) => {
      if (isFor(tx, "getModulesPaginated")) {
        return answer("getModulesPaginated", [
          own.modules ?? [],
          own.next ?? ethers.toBeHex(1, 20),
        ]);
      }
      return isFor(tx, "VERSION") ? answer("VERSION", ["1.4.1"]) : provider.call(tx);
    },
    getLogs: async (f: any) => {
      // One block, the one in which it got its code. Every RPC answers for one block.
      expect([f.fromBlock, f.toBlock]).to.deep.equal([madeIn[safe], madeIn[safe]]);
      const c = new ethers.Contract(safe, SAFE_VIEWS, provider);
      const b = { factory: SAFE_FACTORY, singleton: SAFE_L2, ...own.birth };
      const setUp = by(
        safe,
        "SafeSetup",
        [
          b.factory,
          b.owners ?? [...(await c.getOwners())],
          b.threshold ?? (await c.getThreshold()),
          b.initializer ?? ethers.ZeroAddress,
          SAFE_HANDLER,
        ],
        b.setUpLater ? 2 : 1
      );
      const made = by(b.factory, "ProxyCreation", [safe, b.singleton]);
      if (b.oldForm) {
        made.data = ethers.concat([made.topics[1], made.data]);
        made.topics = [made.topics[0]];
      }
      const logs = [
        // Another Safe of the same block, made by somebody else.
        by(SAFE_FACTORY, "ProxyCreation", [SAFE_FULL, SAFE_HANDLER], 3),
        ...(b.chose ? [by(safe, "ChangedMasterCopy", [b.chose])] : []),
        setUp,
        ...(b.saidTwice ? [setUp] : []),
        made,
      ];
      return b.nothing
        ? []
        : logs.filter((l) => f.address.includes(l.address) && f.topics[0].includes(l.topics[0]));
    },
  });
}

/** Four owners who are not the wallet that deploys, and their Safe. */
async function team() {
  const all = (await ethers.getSigners()).map((s) => s.address);
  const [deployer, stranger, ...rest] = all;
  const owners = rest.slice(-4);
  const safe = await safeOf(owners, 2);
  return { deployer, stranger, owners, safe, rules: { chainId: 8453n, owners, deployer } };
}

// ─── The Safe check ──────────────────────────────────────────────────────

describe("the Safe is checked before anything is deployed", function () {
  const BASE_SEPOLIA = 84532n;

  /** The problems that `checkSafe` finds, one line each. */
  const problemsOf = async (provider: any, safe: string, rules: any): Promise<string[]> =>
    checkSafe(provider, safe, rules).then(
      () => [],
      (e) => e.message.split("\n").filter((l: string) => l.startsWith("  - "))
    );
  /** Exactly one problem, and this one. */
  const one = (problems: string[], why: string) => {
    expect(problems, why).to.have.length(1);
    expect(problems[0]).to.include(why);
  };
  const APP = "in the official Safe app";

  it("accepts a Safe with exactly the four owners and two signatures", async function () {
    const { owners, safe, rules } = await team();
    const mixed = { ...rules, owners: [...owners].reverse(), unchanged: true };
    expect(await checkSafe(realSafe(safe), safe, mixed)).to.deep.equal({
      address: safe,
      threshold: 2,
      owners,
      version: "1.4.1",
      singleton: SAFE_L2,
      fallbackHandler: SAFE_HANDLER,
      madeWith: undefined,
      warnings: [],
    });
  });

  it("refuses what is not a Safe, also with the testnet switch", async function () {
    const { deployer, stranger, rules } = await team();
    const token = await (await ethers.getContractFactory("MockUSDC")).deploy();
    // A wallet that lent itself to a contract (EIP-7702): 23 bytes, one key.
    await setCode(stranger, "0xef0100" + "11".repeat(20));
    for (const switches of [rules, { ...rules, chainId: BASE_SEPOLIA, relaxed: true }]) {
      const check = (address: string) => checkSafe(realSafe(address), address, switches);
      await expect(check("0x1234")).to.be.rejectedWith('"0x1234" is not a Safe\'s address');
      await expect(check(deployer)).to.be.rejectedWith(`${deployer} is a wallet or an empty`);
      await expect(check(stranger)).to.be.rejectedWith(`${stranger} is a wallet or an empty`);
      await expect(check(await token.getAddress())).to.be.rejectedWith("not a Safe");
    }
    await setCode(stranger, "0x");
  });

  it("refuses every single thing that differs from the team's Safe", async function () {
    const { deployer, stranger, owners, safe, rules } = await team();
    const refused = async (
      why: string,
      address: string,
      own: Parameters<typeof realSafe>[1] = {},
      other: object = {}
    ) => one(await problemsOf(realSafe(address, own), address, { ...rules, ...other }), why);
    const [a, b, c, d] = owners;
    await refused("it needs 1 signature(s)", await safeOf(owners, 1));
    await refused("it needs 3 signature(s)", await safeOf(owners, 3));
    await refused(`in the list, but not an owner: ${d}`, await safeOf([a, b, c], 2));
    await refused(
      `an owner, but not in the list: ${stranger}`,
      await safeOf([...owners, stranger], 2)
    );
    await refused("must name four different wallets", safe, {}, { owners: [a, b, c, d, d] });
    await refused(
      `the deploying wallet ${deployer} is an owner`,
      await safeOf([a, b, c, deployer], 2),
      {},
      { owners: [a, b, c, deployer] }
    );
    await refused(`it has modules, which can act without signatures: ${stranger}`, safe, {
      modules: [stranger],
    });
    await refused("it has modules", safe, { next: stranger });

    // Code of a version that nobody knows, and the same once the team has confirmed it.
    const unknown = ethers.getCreateAddress({ from: safe, nonce: 1 });
    await setCode(unknown, ASK_THE_MOCK);
    await setStorageAt(safe, SAFE_SLOTS.singleton, word(unknown));
    await refused(`its code comes from ${unknown}`, safe);
    const confirmed = { ...rules, singleton: unknown.toLowerCase() };
    expect(await problemsOf(realSafe(safe), safe, confirmed)).to.deep.equal([]);
  });

  it("refuses a guard, a module guard and a fallback handler of somebody else", async function () {
    const { stranger, safe, rules } = await team();
    const problems = () => problemsOf(realSafe(safe), safe, rules);

    await setStorageAt(safe, SAFE_SLOTS.guard, word(stranger));
    one(await problems(), `it has a guard: ${stranger}`);
    await setStorageAt(safe, SAFE_SLOTS.guard, ethers.ZeroHash);

    await setStorageAt(safe, SAFE_SLOTS.moduleGuard, word(stranger));
    one(await problems(), `it has a module guard: ${stranger}`);
    await setStorageAt(safe, SAFE_SLOTS.moduleGuard, ethers.ZeroHash);

    // The handler answers for the Safe, for example whether a signature is the Safe's.
    await setStorageAt(safe, SAFE_SLOTS.fallbackHandler, word(stranger));
    one(await problems(), `its fallback handler ${stranger} is not the Safe team's`);
    await setStorageAt(safe, SAFE_SLOTS.fallbackHandler, ethers.ZeroHash); // none at all is fine
    expect(await problems()).to.deep.equal([]);
  });

  it("refuses code that only behaves like a Safe", async function () {
    const { safe, rules } = await team();
    const problems = () => problemsOf(realSafe(safe), safe, rules);
    // The compiler's note at the end of the code never runs. It may differ.
    await setCode(safe, SAFE_PROXY.replace("03d1488e", "03d1488f"));
    expect(await problems()).to.deep.equal([]);
    // One changed bit in the code itself, and it still answers every question as before.
    await setCode(safe, SAFE_PROXY.replace("a619486e", "a619486f"));
    one(await problems(), "the code at this address is not a Safe's");
    one(await problems(), APP);
  });

  it("refuses a Safe that was not made in the official way, however good it looks", async function () {
    const { owners, stranger, safe, rules } = await team();
    const problems = (birth: Birth, more: object = {}) =>
      problemsOf(realSafe(safe, { birth }), safe, { ...rules, ...more });

    // The app's ways: directly, or with the Safe team's set-up that picks the L2 form.
    expect(await problems({ singleton: SAFE_FULL })).to.deep.equal([]);
    expect(await problems({ oldForm: true })).to.deep.equal([]);
    const picksL2 = { singleton: SAFE_FULL, initializer: SAFE_TO_L2_SETUP, chose: SAFE_L2 };
    expect(await problems(picksL2)).to.deep.equal([]);

    const bad: [Birth, string][] = [
      // Other code that ran in the set-up can have hidden a module or an owner.
      [{ initializer: stranger }, `it ran the code of ${stranger} while it was set up`],
      // The same, one step later: the Safe team's set-up was told to pick other code.
      [{ ...picksL2, chose: stranger }, `it ran the code of ${stranger}`],
      // Its first code was not a Safe's. Such code can also say "SafeSetup".
      [{ singleton: stranger }, `it ran the code of ${stranger}`],
      [{ factory: stranger }, "no factory of the Safe team made it"],
      [{ setUpLater: true }, "no factory of the Safe team made it"],
      [{ saidTwice: true }, "no factory of the Safe team made it"],
      [{ nothing: true }, "no factory of the Safe team made it"], // no answer is not "fine"
    ];
    for (const [birth, why] of bad) {
      one(await problems(birth), why);
      one(await problems(birth), APP);
    }

    // Made by one person, who gave it to the four later, and may have kept a way in.
    const before = `made with 1 of ${stranger}`;
    one(await problems({ owners: [stranger], threshold: 1 }, { unchanged: true }), before);
    one(await problems({ owners, threshold: 1 }, { unchanged: true }), "made with 1 of");
    // Only the deployment insists on it: later the team may have replaced somebody.
    const birth = { owners: [stranger, ...owners.slice(1)] };
    const later = await checkSafe(realSafe(safe, { birth }), safe, rules);
    expect(later.warnings).to.deep.equal([]);
    expect(later.madeWith).to.equal(`2 of ${birth.owners.join(", ")}`);
    expect(await linesOf(async () => printSafe(later))).to.include(`made with ${later.madeWith}`);
  });

  it("stops when it cannot see the modules, and shows all problems together", async function () {
    const { owners, stranger, rules } = await team();
    // The mock itself, without the added answers: no list of modules, other code.
    const safe = await mockSafeOf([...owners.slice(1), stranger], 3);
    const error = await checkSafe(provider, safe, rules).then(
      () => "accepted",
      (e) => e.message as string
    );
    expect(error).to.include("it does not answer getModulesPaginated()");
    expect(error).to.include("it needs 3 signature(s)");
    expect(error).to.include(`not an owner: ${owners[0]}`);
    expect(error).to.include(`not in the list: ${stranger}`);
    expect(error).to.include("the code at this address is not a Safe's");
    expect(error).to.include("no factory of the Safe team made it");
    expect(error).to.not.include("RELAX_SAFE_CHECK"); // no such way out on mainnet
  });

  it("the switch works on a testnet only, and lists what it let through", async function () {
    const { deployer, owners, rules } = await team();
    const oneOfFour = await mockSafeOf(owners, 1);
    const check = (chainId: bigint, relaxed: boolean, address = oneOfFour) =>
      checkSafe(provider, address, { ...rules, chainId, relaxed });

    await expect(check(BASE_SEPOLIA, false)).to.be.rejectedWith("RELAX_SAFE_CHECK=1");
    const found = await check(BASE_SEPOLIA, true);
    // 1 signature, no list of modules, other code, no factory made it.
    expect(found.warnings).to.have.length(4);
    expect(found.warnings[0]).to.equal("it needs 1 signature(s), it must need exactly 2");
    await expect(check(rules.chainId, true)).to.be.rejectedWith("it needs 1 signature(s)");
    await expect(check(1n, true)).to.be.rejectedWith("it needs 1 signature(s)");
    // A Safe that the deploying wallet controls alone is no Safe at all.
    await expect(
      check(BASE_SEPOLIA, true, await mockSafeOf([deployer, owners[0]], 1))
    ).to.be.rejectedWith("still a single key");
  });

  it("who hands over an old contract may be one of the four, who deploys V4 may not", async function () {
    const { owners, safe, rules } = await team();
    const person = owners[0];
    const deploys = { ...rules, deployer: person };
    const handsOver = { ...rules, deployer: undefined, outgoing: person };
    await expect(checkSafe(realSafe(safe), safe, deploys)).to.be.rejectedWith(
      `the deploying wallet ${person} is an owner`
    );
    expect((await checkSafe(realSafe(safe), safe, handsOver)).warnings).to.deep.equal([]);
    // But the Safe must not be that same single key again, on a testnet neither.
    const testnet = { ...handsOver, chainId: BASE_SEPOLIA, relaxed: true };
    const alone = await safeOf(owners, 1);
    await expect(checkSafe(realSafe(alone), alone, testnet)).to.be.rejectedWith(
      `${person} alone controls`
    );
  });

  it("a failing network never counts as an answer", async function () {
    const { safe, rules } = await team();
    const hangUp = async () => {
      throw new Error("socket hang up");
    };
    const real = realSafe(safe);
    const noModules = async (tx: any) =>
      tx.data.startsWith(SAFE_VIEWS.getFunction("getModulesPaginated")!.selector)
        ? hangUp()
        : real.call(tx);
    const noPast = async (address: string, block?: number) =>
      block === undefined ? provider.getCode(address) : hangUp();
    for (const down of [{ call: noModules }, { getLogs: hangUp }, { getCode: noPast }]) {
      for (const switches of [rules, { ...rules, chainId: BASE_SEPOLIA, relaxed: true }]) {
        await expect(checkSafe(changed(real, down), safe, switches)).to.be.rejectedWith(
          "socket hang up"
        );
      }
    }

    // ethers reports a rate limit with the same code as a refused call.
    const answered = (error: object) =>
      ask(async () => {
        throw Object.assign(new Error("missing revert data"), {
          code: "CALL_EXCEPTION",
          info: { error },
        });
      });
    await expect(answered({ code: -32005, message: "rate limit" })).to.be.rejectedWith("missing");
    expect(await answered({ code: 3, message: "execution reverted" })).to.equal(undefined);
  });
});

// ─── Reading right after a transaction ───────────────────────────────────

describe("reading until the node agrees (settle)", function () {
  /** Reads until it is 7. The node gives these answers, and the last one for ever. */
  async function seven(chainId: bigint, ...answers: (number | undefined)[]) {
    let asked = 0;
    const read = async () => {
      const answer = answers[Math.min(asked++, answers.length - 1)];
      if (answer !== undefined) return answer;
      // The node does not have the contract yet.
      throw ethers.makeError("could not decode result data", "BAD_DATA", { value: "0x" });
    };
    const end = await withoutWaiting(() => settle(read, (n) => n === 7, "it must be 7", chainId))
      .then(String)
      .catch((e) => e.message);
    return { end, asked };
  }

  it("a node that is behind gets time, but not for ever", async function () {
    const says = "it must be 7: the chain says";
    expect(await seven(8453n, undefined, 5, 7)).to.deep.equal({ end: "7", asked: 3 });
    expect(await seven(8453n, 5)).to.deep.equal({ end: `${says} 5`, asked: 10 });
    expect(await seven(8453n, undefined)).to.deep.equal({ end: `${says} undefined`, asked: 10 });
    expect(await seven(31337n, 5)).to.deep.equal({ end: `${says} 5`, asked: 1 }); // on this computer
  });
});

// ─── What the scripts print when something fails ─────────────────────────

describe("an error is printed without the RPC's URL (errorText)", function () {
  // Most RPC URLs hold the key. This one is made up, and no request leaves this computer.
  const URL = "https://rpc.example/v2/made-up-key";

  it("ethers puts the URL into its errors, errorText leaves it out", async function () {
    const request = new ethers.FetchRequest(URL);
    request.getUrlFunc = async () => ({
      statusCode: 401,
      statusMessage: "Unauthorized",
      headers: {},
      body: new Uint8Array(),
    });
    const base = ethers.Network.from(8453);
    const node = new ethers.JsonRpcProvider(request, base, { staticNetwork: base });
    const error: any = await node.getBlockNumber().then(
      () => "answered",
      (e) => e
    );
    node.destroy();
    expect(error.message).to.include("made-up-key");
    expect(errorText(error)).to.equal("server response 401 Unauthorized");
  });

  it("cuts a URL out of any other text, and leaves our own errors as they are", function () {
    for (const url of [
      URL,
      "wss://rpc.example/ws/made-up-key",
      "HTTP://u:made-up-key@rpc.example",
    ]) {
      for (const text of [
        `cannot reach ${url}`,
        `{"url":"${url}","code":1}`,
        `(${url}), stop`,
        `at${url}`,
      ]) {
        const printed = errorText(new Error(text));
        expect(printed, text).to.include("(URL left out)");
        expect(printed, text).to.not.match(/made-up-key|rpc\.example/);
      }
    }
    const ours = "Safe 0x12 is not as it must be:\n  - it has a guard: 0x34";
    expect(errorText(new Error(ours))).to.equal(ours);
    expect(errorText("only text")).to.equal("only text");
    expect(errorText(undefined)).to.equal("undefined");
  });

  it("the four scripts are run by the one function that uses it (runScript)", function () {
    for (const name of [
      "deploy-merchant-terminal",
      "v4-safe-setup",
      "handoff-super-admin",
      "list-admins",
    ]) {
      const source = fs.readFileSync(path.join(__dirname, `../scripts/${name}.ts`), "utf8");
      expect(source, name).to.contain("if (require.main === module) runScript(main);\n");
      expect(source, name).to.not.contain("console.error");
    }
  });
});

// ─── Shared start: V3 as it is live, with its Router, and the team's Safe ─────

/** V3 with values like the live ones, an older version (V2's part), and a Safe. */
async function world() {
  const signers = await ethers.getSigners();
  const owners = signers.slice(-4);
  const usdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
  const U = await usdc.getAddress();
  const diamond = await (await ethers.getContractFactory("MockDiamond")).deploy(U);
  const D = await diamond.getAddress();
  const v2 = await deployV3(D, U);
  const v3 = await deployV3(D, U); // signer 0 is its super-admin
  const v3Router = await deployV3Router(await v3.getAddress());
  await v3.setTrustedRelayer(await v3Router.getAddress());
  await v3.setLimitBounds(1, 25, USDC(1), USDC(300));
  await v3.setSettlementPeriod(36n * HOUR);
  await v3.setLockPeriod(b32("INR"), 15n * DAY);
  await v3.setPerTxCap(b32("INR"), USDC(100));
  for (const c of ["ARS", "BRL", "VEN"]) await v3.setPerTxCap(b32(c), USDC(300));
  await v3.setDailyLimit(20);
  const safe = await deploySafe();
  const input = {
    diamond: D,
    usdc: U,
    safe: await safe.getAddress(),
    owners: owners.map((o) => o.address),
    relaxed: true, // MockSafe has no modules list
    previous: [await v3.getAddress(), await v2.getAddress()],
    previousRouter: await v3Router.getAddress(),
  };
  return { signers, owners, usdc, diamond, v2, v3, v3Router, safe, input };
}

const ALL_SEVEN = [
  "PaymentLinksLib",
  "MerchantRegistryLib",
  "SettlementLib",
  "MerchantImportLib",
  "MerchantTerminalIntegrator",
  "TerminalPriceClient",
  "LinkRouter",
];

/**
 * Runs something as if git had given the files in `windows` Windows line ends before they were
 * compiled, and all others not. The clone these tests run in can have either.
 */
async function compiledFrom<T>(windows: string[], run: () => Promise<T>): Promise<T> {
  const hre = artifacts as any;
  const real = hre.getBuildInfo.bind(artifacts);
  hre.getBuildInfo = async (name: string) => {
    const info = await real(name);
    for (const [file, source] of Object.entries<any>(info.input.sources)) {
      const text = source.content.replace(/\r\n/g, "\n");
      source.content = windows.includes(file) ? text.replace(/\n/g, "\r\n") : text;
    }
    // The compiler gets other contracts in the same run. They are no part of V4.
    info.input.sources["contracts/Other.sol"] = { content: "// not V4's\r\n" };
    return info;
  };
  try {
    return await run();
  } finally {
    delete hre.getBuildInfo; // the real one is in the class
  }
}

// ─── The deployment ──────────────────────────────────────────────────────

describe("deploying V4 (scripts/lib/deployTerminal.ts)", function () {
  it("deploys everything under the Safe, and the deploying wallet has no power", async function () {
    const { input } = await loadFixture(world);
    const deployer = await newWallet();
    const d = await deployMerchantTerminal(deployer, input, quiet);
    expect(d.sent).to.deep.equal(ALL_SEVEN);
    expect(await deployer.getNonce()).to.equal(7);

    const i: any = await ethers.getContractAt("MerchantTerminalIntegrator", d.integrator);
    const r: any = await ethers.getContractAt("LinkRouter", d.router);
    const p: any = await ethers.getContractAt("TerminalPriceClient", d.priceClient);
    expect(await i.superAdmin()).to.equal(input.safe);
    expect(await i.diamond()).to.equal(input.diamond);
    expect(await i.usdc()).to.equal(input.usdc);
    expect(await i.previousIntegrators(0)).to.equal(input.previous[0]);
    expect(await i.previousIntegrators(1)).to.equal(input.previous[1]);
    expect(await i.dailyLimit()).to.equal(25n);
    expect(await i.proxyImpl()).to.equal(d.proxyImpl);
    expect(await i.perTxCap(b32("INR"))).to.equal(USDC(50)); // answered by a linked library
    expect(await r.integrator()).to.equal(d.integrator);
    expect(await r.previousRouter()).to.equal(input.previousRouter);
    expect(await p.getProductPrice(2)).to.equal(1n);

    expect(await i.rolesOf(deployer.address)).to.equal(0n);
    await expect(i.connect(deployer).setTrustedRelayer(d.router)).to.be.revertedWithCustomError(
      i,
      "OnlySuperAdmin"
    );
    await expect(i.connect(deployer).pause())
      .to.be.revertedWithCustomError(i, "MissingRole")
      .withArgs(JOB.PAUSER);
  });

  it("goes on with a Safe as on mainnet, but not when it belonged to others before", async function () {
    const { signers, input } = await loadFixture(world);
    const deployer = await newWallet();
    const safe = await safeOf(input.owners, 2);
    const run = (birth: Birth) =>
      deployMerchantTerminal(
        changed(deployer, { provider: realSafe(safe, { birth }) }),
        { ...input, safe, relaxed: false, logs: provider },
        quiet
      );
    await expect(run({ owners: [signers[1].address], threshold: 1 })).to.be.rejectedWith(
      `made with 1 of ${signers[1].address}`
    );
    expect(await deployer.getNonce()).to.equal(0);
    const d = await run({});
    expect(d.sent).to.deep.equal(ALL_SEVEN);
    expect(d.safe.warnings).to.deep.equal([]);
  });

  it("run a second time it sends nothing and gives the same addresses", async function () {
    const { input, safe, owners } = await loadFixture(world);
    const deployer = await newWallet();
    const first = await deployMerchantTerminal(deployer, input, quiet);
    const second = await deployMerchantTerminal(deployer, input, quiet);
    expect(second).to.deep.equal({ ...first, sent: [] });

    // Also after the Safe has started to change settings.
    const i: any = await ethers.getContractAt("MerchantTerminalIntegrator", first.integrator);
    const call = (name: string, args: unknown[]) => ({
      to: first.integrator,
      data: i.interface.encodeFunctionData(name, args),
    });
    await bySafe(safe, owners.slice(0, 2), [
      call("setTrustedRelayer", [first.router]),
      call("setDailyLimit", [10]),
    ]);
    expect(await i.dailyLimit()).to.equal(10n);
    const third = await deployMerchantTerminal(deployer, input, quiet);
    expect(third).to.deep.equal({ ...first, sent: [] });
    expect(await deployer.getNonce()).to.equal(7);
  });

  it("stopped at any point, the next run goes on from there", async function () {
    const { input } = await loadFixture(world);
    for (let done = 0; done < 7; done++) {
      const deployer = await newWallet();
      let left = done;
      const unlucky = changed(deployer, {
        sendTransaction: async (tx: any) => {
          if (left-- === 0) throw new Error("connection lost");
          return deployer.sendTransaction(tx);
        },
      });
      await expect(deployMerchantTerminal(unlucky, input, quiet)).to.be.rejectedWith(
        "connection lost"
      );
      expect(await deployer.getNonce()).to.equal(done);
      const d = await deployMerchantTerminal(deployer, input, quiet);
      expect(d.sent).to.deep.equal(ALL_SEVEN.slice(done));
      expect(await deployer.getNonce()).to.equal(7);
    }
  });

  it("waits for nobody: a transaction that is not mined yet stops it", async function () {
    const { input } = await loadFixture(world);
    const deployer = await newWallet();
    await network.provider.send("evm_setAutomine", [false]);
    try {
      await deployer.sendTransaction({ to: deployer.address, value: 0 });
      await expect(deployMerchantTerminal(deployer, input, quiet)).to.be.rejectedWith(
        `1 transaction(s) of ${deployer.address} are still waiting`
      );
    } finally {
      await network.provider.send("evm_mine", []);
      await network.provider.send("evm_setAutomine", [true]);
    }
    expect((await deployMerchantTerminal(deployer, input, quiet)).sent).to.deep.equal(ALL_SEVEN);
  });

  it("the same contract with other settings is only deployed after a clear yes", async function () {
    const { input } = await loadFixture(world);
    const deployer = await newWallet();
    const first = await deployMerchantTerminal(deployer, input, quiet);
    const other = { ...input, previous: input.previous.slice(0, 1) };
    await expect(deployMerchantTerminal(deployer, other, quiet)).to.be.rejectedWith(
      `This wallet already deployed MerchantTerminalIntegrator with other settings: ${first.integrator}`
    );
    expect(await deployer.getNonce()).to.equal(7);

    const d = await deployMerchantTerminal(deployer, { ...other, again: true }, quiet);
    expect(d.sent).to.deep.equal(["MerchantTerminalIntegrator", "LinkRouter"]);
    expect(d.integrator).to.not.equal(first.integrator);
    // The first one is still found for the first settings.
    expect(await deployMerchantTerminal(deployer, input, quiet)).to.eql({ ...first, sent: [] });
  });

  it("refuses wrong input before it spends any gas", async function () {
    const { input, v2, v3, diamond, usdc } = await loadFixture(world);
    const deployer = await newWallet();
    const [V3, V2] = input.previous;
    const token = await (await ethers.getContractFactory("MockUSDC")).deploy();
    const T = await token.getAddress();
    const otherDiamond = await (await ethers.getContractFactory("MockDiamond")).deploy(T);
    const strayRouter = await (await deployV3Router(V2)).getAddress();
    const cases: [object, string][] = [
      [{ diamond: "" }, 'DIAMOND_ADDRESS: "" is not an address'],
      [{ usdc: deployer.address }, "USDC_ADDRESS: no contract at"],
      [{ usdc: T }, `USDC_ADDRESS: ${V3} uses ${await usdc.getAddress()}`],
      [
        { diamond: await otherDiamond.getAddress() },
        `DIAMOND_ADDRESS: ${V3} uses ${await diamond.getAddress()}`,
      ],
      [{ previous: [V3, deployer.address] }, "PREVIOUS_INTEGRATORS: no contract at"],
      [{ previous: [V3, T] }, `PREVIOUS_INTEGRATORS: ${T} is not a merchant-terminal`],
      [{ previous: [V3, V2, V3] }, "at most five contracts, each one once"],
      // Oldest first: then the Router does not belong to the first one.
      [{ previous: [V2, V3] }, `PREVIOUS_ROUTER is ${input.previousRouter}, but`],
      [{ previousRouter: ethers.ZeroAddress }, `PREVIOUS_ROUTER is ${ethers.ZeroAddress}, but`],
      [{ previousRouter: strayRouter }, `PREVIOUS_ROUTER is ${strayRouter}, but`],
      [{ previous: [] }, "(none) uses"],
      [{ safe: deployer.address }, "is a wallet or an empty address"],
      [{ relaxed: false }, "it does not answer getModulesPaginated()"],
    ];
    for (const [wrong, why] of cases) {
      await expect(
        deployMerchantTerminal(deployer, { ...input, ...wrong }, quiet)
      ).to.be.rejectedWith(why);
    }
    expect(await deployer.getNonce()).to.equal(0);

    // V3 must really use the Router: here V2 names V3's Router, which continues V3.
    await v2.setTrustedRelayer(input.previousRouter);
    await expect(
      deployMerchantTerminal(deployer, { ...input, previous: [V2, V3] }, quiet)
    ).to.be.rejectedWith(`belongs to ${V3}`);
    expect(await v3.trustedRelayer()).to.equal(input.previousRouter);
    expect(await deployer.getNonce()).to.equal(0);
  });

  it("compares the previous integrators with what the newest one says itself", async function () {
    const { input } = await loadFixture(world);
    const deployer = await newWallet();
    const [V3, V2] = input.previous;
    const newest = await deployV3(input.diamond, input.usdc);
    const N = await newest.getAddress();
    const lines: string[] = [];
    const run = (previous: string[], more: object = {}) =>
      deployMerchantTerminal(
        deployer,
        { ...input, previous, previousRouter: ethers.ZeroAddress, ...more },
        (line) => lines.push(line)
      );
    const both = (given: string, its: string) =>
      `PREVIOUS_INTEGRATORS does not fit to what the newest one, ${N}, says itself:\n` +
      `  your list behind it: ${given}\n` +
      `  its own list:        ${its}\n`;

    // It has no list of its own: only the age decides. The age of all of them.
    await expect(run([V2, V3])).to.be.rejectedWith(
      new RegExp(`must be newest first.*\n  ${V2}  block \\d+\n  ${V3}  block \\d+$`)
    );
    await expect(run([N, V2, V3])).to.be.rejectedWith("must be newest first");
    expect(await deployer.getNonce()).to.equal(0);
    const none = `${N} never got a list of previous integrators, so only the age of yours is checked.`;
    expect(lines).to.include(none);
    // On Base the newest one has a list, so there it is the node that does not tell.
    const base = changed(provider, { getNetwork: async () => ({ chainId: 8453n }) });
    const onBase = () =>
      deployMerchantTerminal(
        changed(deployer, { provider: base }),
        { ...input, previous: [N, V3, V2], previousRouter: ethers.ZeroAddress },
        quiet
      );
    await expect(compiledFrom([], onBase)).to.be.rejectedWith(
      `The events of ${N} name no list of previous integrators`
    );
    expect(await deployer.getNonce()).to.equal(0);

    await newest.setPreviousIntegrators([V3, V2]);
    lines.length = 0;
    // One left out: its merchants could never be carried over.
    await expect(run([N, V3])).to.be.rejectedWith(both(V3, `${V3}, ${V2}`));
    await expect(run([N])).to.be.rejectedWith(both("none", `${V3}, ${V2}`));
    await expect(run([N, V2, V3])).to.be.rejectedWith(both(`${V2}, ${V3}`, `${V3}, ${V2}`));

    // A node that cannot answer stops it, whatever it cannot answer.
    const recent = changed(provider, { getLogs: async () => [] });
    await expect(run([N, V3, V2], { logs: recent })).to.be.rejectedWith("are not complete");
    const forgetful = changed(provider, {
      getCode: async (address: string, block?: number) => {
        if (block !== undefined) throw new Error("missing trie node");
        return provider.getCode(address);
      },
    });
    await expect(
      deployMerchantTerminal(changed(deployer, { provider: forgetful }), input, quiet)
    ).to.be.rejectedWith("missing trie node");
    expect(await deployer.getNonce()).to.equal(0);

    expect((await run([N, V3, V2])).sent).to.deep.equal(ALL_SEVEN);
    expect(lines).to.not.include(none);
  });

  it("finds every file with a Windows line end, one is enough", function () {
    const sources = {
      "contracts/None.sol": { content: "one\ntwo\n" },
      "contracts/All.sol": { content: "one\r\ntwo\r\n" },
      "contracts/One.sol": { content: "one\ntwo\r\nthree\n" },
      "contracts/Empty.sol": { content: "" },
    };
    expect(windowsLineEnds(sources)).to.deep.equal(["contracts/All.sol", "contracts/One.sol"]);
  });

  it("stops on a live chain if V4's own files had Windows line ends", async function () {
    const { input } = await loadFixture(world);
    const deployer = await newWallet();
    const files = ["contracts/base/UserProxy.sol", "contracts/interfaces/IOrderFlow.sol"];
    // Without a Diamond the next check stops it. So nothing has to be deployed to see it go on.
    const deploy = (chainId: bigint, windows: string[]) => {
      const node = changed(provider, { getNetwork: async () => ({ chainId }) });
      const wallet = changed(deployer, { provider: node });
      return compiledFrom(windows, () =>
        deployMerchantTerminal(wallet, { ...input, diamond: "" }, quiet)
      );
    };
    const goesOn = 'DIAMOND_ADDRESS: "" is not an address';
    for (const chainId of [8453n, 84532n]) {
      await expect(deploy(chainId, files)).to.be.rejectedWith(
        `Windows line ends in ${files.join(", ")}: nobody could check this code from another ` +
          `clone. Deploy from a new one, made with "git clone -c core.autocrlf=false".`
      );
      await expect(deploy(chainId, [])).to.be.rejectedWith(goesOn);
    }
    await expect(deploy(1337n, files)).to.be.rejectedWith(goesOn); // a test, on this computer
    expect(await deployer.getNonce()).to.equal(0);
  });

  it("git gives exactly V4's own files the same line ends everywhere", async function () {
    const lines = fs.readFileSync(path.join(__dirname, "../.gitattributes"), "utf8").split(/\r?\n/);
    const rules = lines.filter((line) => line !== "" && !line.startsWith("#"));
    const patterns = rules.map((line) => {
      const [, pattern] = /^(\S+) text eol=lf$/.exec(line)!;
      return new RegExp(`^${pattern.replace(/\./g, "\\.").replace("*", "[^/]+")}$`);
    });
    const files = Object.keys(await v4Sources());
    expect(files).to.include.members([
      "contracts/base/UserProxy.sol", // V4 creates it
      "contracts/integrators/merchant-terminal/MerchantTerminalIntegrator.sol",
      "contracts/interfaces/IReputationManager.sol", // used by a library only
    ]);
    for (const file of files) {
      expect(patterns.filter((pattern) => pattern.test(file)).length, file).to.equal(1);
    }
    for (const pattern of patterns) {
      expect(
        files.some((file) => pattern.test(file)),
        String(pattern)
      ).to.equal(true);
    }
  });

  it("knows its own code again, and no other", async function () {
    const { input } = await loadFixture(world);
    const d = await deployMerchantTerminal(await newWallet(), input, quiet);
    const code = await provider.getCode(d.router);
    const other = await provider.getCode(
      await (await deployRouter(d.integrator, input.previousRouter)).getAddress()
    );
    const compiled = (
      await (await import("hardhat")).artifacts.readArtifact("LinkRouter")
    ).deployedBytecode.toLowerCase();
    expect(code).to.not.equal(compiled); // the constructor filled in values
    expect(isSameCode(code, compiled)).to.equal(true);
    expect(isSameCode(other, compiled)).to.equal(true); // other values, same code
    // One changed byte outside those values is another contract.
    const last = code.slice(-2) === "00" ? "01" : "00";
    expect(isSameCode(code.slice(0, -2) + last, compiled)).to.equal(false);
    expect(isSameCode(code + "00", compiled)).to.equal(false);
    expect(isSameCode("0x", compiled)).to.equal(false);
  });

  it("the registration has four arguments with the cancel callback on", async function () {
    const [a, b, c] = (await ethers.getSigners()).map((s) => s.address);
    const four = new ethers.Interface(["function registerIntegrator(address,bool,address,bool)"]);
    const three = new ethers.Interface([
      "function registerIntegrator(address,bool,address)",
      "function setIntegratorCancelCallback(address,bool)",
    ]);
    // MockDiamond cannot be asked which form it has.
    const { input } = await loadFixture(world);
    const calls = await registrationCalls(provider, input.diamond, a, b);
    expect(calls).to.have.length(1);
    expect([...four.decodeFunctionData("registerIntegrator", calls[0].data)]).to.deep.equal([
      a,
      false,
      b,
      true,
    ]);

    // A Diamond that has only the older form needs the callback in a second call.
    const facets = (known: string) =>
      changed(provider, {
        call: async (tx: any) =>
          ethers.zeroPadValue(tx.data.slice(10, 18) === known.slice(2) ? c : "0x00", 32),
      });
    const old = three.getFunction("registerIntegrator")!.selector;
    const two = await registrationCalls(facets(old), input.diamond, a, b);
    expect(two).to.have.length(2);
    expect([...three.decodeFunctionData("registerIntegrator", two[0].data)]).to.eql([a, false, b]);
    expect([...three.decodeFunctionData("setIntegratorCancelCallback", two[1].data)]).to.eql([
      a,
      true,
    ]);
    const now = four.getFunction("registerIntegrator")!.selector;
    expect(await registrationCalls(facets(now), input.diamond, a, b)).to.deep.equal(calls);
  });
});

// ─── The Safe's first batch ──────────────────────────────────────────────

describe("the Safe's first batch on V4 (scripts/lib/safeSetup.ts)", function () {
  const CURRENCIES = "ARS BOB BRL COP CUP ECU EGP EUR IDR INR KES MEX NGN PEN PHP USD VEN".split(
    " "
  );

  async function deployed() {
    const w = await world();
    const deployer = await newWallet();
    const d = await deployMerchantTerminal(deployer, w.input, quiet);
    const { integrator, router } = d;
    const v4: any = await ethers.getContractAt("MerchantTerminalIntegrator", integrator);
    const [support, finance, manager, faceKey] = w.signers.slice(6, 10).map((s) => s.address);
    const people = [
      { wallet: support, jobs: ["PAUSER", "SUPPORT"] },
      { wallet: finance, jobs: ["FINANCE"] },
      { wallet: manager, jobs: ["MANAGER", "PAUSER"] },
      { wallet: faceKey, jobs: ["FACE_CHECK"] },
    ];
    const plan = (list: unknown = people, by = router, followV3 = false) =>
      firstBatch(provider, { integrator, router: by, jobsFile: JSON.stringify(list), followV3 });
    const names = { support, finance, manager, faceKey };
    return { ...w, integrator, router, deployer, v4, ...names, people, plan };
  }

  const short = (calls: SafeCall[]) => calls.map((c) => [c.method.name, ...c.args]);
  const fileOf = (safe: string, calls: SafeCall[]) =>
    JSON.parse(
      JSON.stringify(batchFile({ chainId: 8453n, safe, name: "n", description: "d", calls }))
    );

  it("one signature does nothing, two carry it out, and then nothing is left", async function () {
    const w = await loadFixture(deployed);
    const { v4, v3, safe, owners, router, plan } = w;
    const file = fileOf(w.input.safe, (await plan()).calls);
    const state = async () => ({
      relayer: await v4.trustedRelayer(),
      bounds: [...(await v4.limitBounds())],
      hold: await v4.settlementPeriod(),
      inr: [await v4.lockPeriod(b32("INR")), await v4.perTxCap(b32("INR"))],
      brl: [await v4.lockPeriod(b32("BRL")), await v4.perTxCap(b32("BRL"))],
      jobs: await Promise.all(w.people.map((p) => v4.rolesOf(p.wallet))),
      daily: await v4.dailyLimit(),
    });
    const start = await state();
    expect(start).to.deep.equal({
      relayer: ethers.ZeroAddress,
      bounds: [1n, 30n, USDC(1), USDC(100)],
      hold: 600n,
      inr: [600n, USDC(50)],
      brl: [600n, USDC(100)],
      jobs: [0n, 0n, 0n, 0n],
      daily: 25n,
    });

    const id = ++lastId;
    await sign(safe, [owners[2]], file.transactions.map(inApp), id);
    expect(await state()).to.deep.equal(start);

    await sign(safe, [owners[0]], file.transactions.map(inApp), id);
    expect(await state()).to.deep.equal({
      relayer: router,
      bounds: [1n, 30n, USDC(1), USDC(300)],
      hold: 36n * HOUR,
      inr: [15n * DAY, USDC(100)],
      brl: [36n * HOUR, USDC(300)],
      jobs: [3n, 8n, 5n, 16n],
      daily: 25n, // V3 has 20: not copied
    });
    for (const c of CURRENCIES.map(b32)) {
      expect(await v4.lockPeriod(c)).to.equal(await v3.lockPeriod(c));
      expect(await v4.perTxCap(c)).to.equal(await v3.perTxCap(c));
    }

    const after = await plan();
    expect(after.calls).to.deep.equal([]);
    expect(after.notes).to.deep.equal([
      "Sales per day are NOT copied: V3 allows 20, V4 has 25 and has its own start limit.",
    ]);
  });

  it("makes exactly these calls, the range before the maximums", async function () {
    const w = await loadFixture(deployed);
    const batch = await w.plan();
    expect(batch.safe).to.equal(w.input.safe);
    expect(batch.deployer).to.equal(w.deployer.address); // read from the chain
    expect(short(batch.calls)).to.deep.equal([
      ["setTrustedRelayer", w.router],
      ["setLimitBounds", "1", "30", "1000000", "300000000"],
      ["setSettlementPeriod", "129600"],
      ["setPerTxCap", b32("ARS"), "300000000"],
      ["setPerTxCap", b32("BRL"), "300000000"],
      ["setLockPeriod", b32("INR"), "1296000"],
      ["setPerTxCap", b32("INR"), "100000000"],
      ["setPerTxCap", b32("VEN"), "300000000"],
      ["setRoles", w.support, "3"],
      ["setRoles", w.finance, "8"],
      ["setRoles", w.manager, "5"],
      ["setRoles", w.faceKey, "16"],
    ]);
    expect(batch.calls.map((c) => c.words)).to.deep.equal([
      `Payment links go through the Router ${w.router} (now none)`,
      "The maximum per sale may be 1 USDC to 300 USDC (now 1 USDC to 100 USDC), because V3 has " +
        "such maximums. The range of sales per day stays 1 to 30",
      "Money from a sale is held for 36 hours (now 10 minutes)",
      "ARS: at most 300 USDC per sale (now 100 USDC)",
      "BRL: at most 300 USDC per sale (now 100 USDC)",
      "INR: held for 15 days (now 10 minutes)",
      "INR: at most 100 USDC per sale (now 50 USDC)",
      "VEN: at most 300 USDC per sale (now 100 USDC)",
      `${w.support}: PAUSER + SUPPORT (now no job)`,
      `${w.finance}: FINANCE (now no job)`,
      `${w.manager}: PAUSER + MANAGER (now no job)`,
      `${w.faceKey}: FACE_CHECK (now no job)`,
    ]);
  });

  it("the Safe app shows every call with its name and values, and carries out just that", async function () {
    const w = await loadFixture(deployed);
    const { calls } = await w.plan();
    const file = fileOf(w.input.safe, calls);
    expect(file.version).to.equal("1.0");
    expect(file.chainId).to.equal("8453");
    expect(file.meta.createdFromSafeAddress).to.equal(w.input.safe);
    expect(file.transactions).to.have.length(calls.length);
    for (const [n, t] of file.transactions.entries()) {
      // With `data` filled in, the app shows only that: hex, and no name.
      expect(t.data).to.equal(null);
      expect(t.value).to.equal("0");
      expect(t.contractMethod.payable).to.equal(false);
      // The app refuses numbers: they can be too big for JavaScript.
      for (const v of Object.values(t.contractInputsValues)) expect(v).to.be.a("string");
      expect(inApp(t)).to.deep.equal({ to: w.integrator, data: calls[n].data });
      // And the real contract has exactly this function.
      const { selector } = w.v4.interface.getFunction(t.contractMethod.name);
      expect(selector).to.equal(calls[n].data.slice(0, 10));
    }
  });

  it("has the Safe app's checksum, without it the app says that somebody changed the file", async function () {
    // Written out by hand, the way the app does it: sorted names, then the values. The
    // name of the batch and the checksum itself do not count.
    const small = {
      version: "1.0",
      meta: { name: "any", checksum: "0x00" },
      transactions: [{ to: "0x01", data: null }],
    };
    const text =
      '{["meta","transactions","version"]{["name"]null,},[{["data","to"]null,"0x01",}],"1.0",}';
    expect(checksumOf(small)).to.equal(ethers.id(text));

    const w = await loadFixture(deployed);
    const file = fileOf(w.input.safe, (await w.plan()).calls);
    expect(file.meta.checksum).to.equal(checksumOf(file));
    file.transactions[1].contractInputsValues.maxCap = "900000000";
    expect(file.meta.checksum).to.not.equal(checksumOf(file));
  });

  it("copies V3 as it is NOW, with currencies that only its events know", async function () {
    const w = await loadFixture(deployed);
    await w.v3.setPerTxCap(b32("XAF"), USDC(120));
    await w.v3.setLockPeriod(b32("GHS"), 2n * DAY);
    await w.v3.setLockPeriod(b32("INR"), 0); // since today like all others
    await w.v3.setPerTxCap(b32("INR"), 0); // back to 50
    const calls = short((await w.plan()).calls);
    expect(calls).to.deep.include(["setPerTxCap", b32("XAF"), "120000000"]);
    expect(calls).to.deep.include(["setLockPeriod", b32("GHS"), "172800"]);
    expect(calls.filter((c) => c[1] === b32("INR"))).to.deep.equal([]);
  });

  it("leaves out a currency code that V4 refuses, and says so", async function () {
    const w = await loadFixture(deployed);
    await w.v3.setPerTxCap(b32("VN2"), USDC(250));
    await w.v3.setLockPeriod(b32("inr"), 1n * DAY);
    const { calls, notes } = await w.plan();
    for (const code of ["VN2", "inr"]) {
      expect(short(calls).filter((c) => c[1] === b32(code))).to.deep.equal([]);
      expect(notes).to.include(
        `V3 has a setting for "${code}". V4 only knows codes of capital letters, so it is NOT copied.`
      );
    }
    await bySafe(w.safe, w.owners.slice(0, 2), calls); // no call is refused
    const again = await w.plan();
    expect([again.calls, again.unlikeV3]).to.deep.equal([[], []]);
  });

  it("sees values the Safe already set on V4, also ones that look like the general rule", async function () {
    const w = await loadFixture(deployed);
    const two = w.owners.slice(0, 2);
    const call = (name: string, args: unknown[]) => ({
      to: w.integrator,
      data: w.v4.interface.encodeFunctionData(name, args),
    });
    await bySafe(w.safe, two, [
      // PEN has a hold of its own that equals today's general one. If the general one
      // changes, PEN stays behind, unless the batch frees it.
      call("setLockPeriod", [b32("PEN"), 600]),
      // COP's own 200 is cut to the range now, and would come back with a wider one.
      call("setLimitBounds", [1, 25, USDC(1), USDC(300)]),
      call("setPerTxCap", [b32("COP"), USDC(200)]),
      call("setLimitBounds", [1, 25, USDC(1), USDC(100)]),
      call("setRoles", [w.support, JOB.SUPPORT]),
      call("setRoles", [w.finance, JOB.FINANCE]),
      call("setRoles", [w.signers[11].address, JOB.MANAGER]),
    ]);
    expect(await w.v4.perTxCap(b32("COP"))).to.equal(USDC(100));

    const batch = await w.plan();
    const calls = short(batch.calls);
    expect(calls).to.deep.include(["setLockPeriod", b32("PEN"), "0"]);
    expect(calls).to.deep.include(["setPerTxCap", b32("COP"), "100000000"]);
    expect(calls).to.deep.include(["setRoles", w.support, "3"]); // replaces SUPPORT alone
    expect(calls.some((c) => c[1] === w.finance)).to.equal(false); // already right
    expect(batch.notes).to.include(
      `${w.signers[11].address} is not in the jobs file and keeps: MANAGER`
    );

    await bySafe(w.safe, two, batch.calls);
    expect(await w.v4.lockPeriod(b32("PEN"))).to.equal(36n * HOUR);
    expect(await w.v4.perTxCap(b32("COP"))).to.equal(USDC(100));
    expect(await w.v4.rolesOf(w.support)).to.equal(3n);
    expect((await w.plan()).calls).to.deep.equal([]);
  });

  it("after the first batch it only says what differs from V3, unless FOLLOW_V3 is set", async function () {
    const w = await loadFixture(deployed);
    const two = w.owners.slice(0, 2);
    const call = (name: string, args: unknown[]) => ({
      to: w.integrator,
      data: w.v4.interface.encodeFunctionData(name, args),
    });
    const first = await w.plan();
    expect(first.unlikeV3).to.deep.equal([]);
    await bySafe(w.safe, two, first.calls);
    // Later the Safe chooses values of its own for V4, and V3 changes too.
    await bySafe(w.safe, two, [
      call("setPerTxCap", [b32("INR"), USDC(60)]),
      call("setLockPeriod", [b32("BRL"), 3n * DAY]),
    ]);
    await w.v3.setPerTxCap(b32("ARS"), USDC(250));

    const people = [{ wallet: w.support, jobs: ["SUPPORT"] }];
    const later = await w.plan(people);
    expect(short(later.calls)).to.deep.equal([["setRoles", w.support, "2"]]); // only what was asked
    expect(later.unlikeV3).to.deep.equal([
      "ARS: at most 250 USDC per sale (now 300 USDC)",
      "BRL: held for 36 hours, like the others (now 3 days)",
      "INR: at most 100 USDC per sale (now 60 USDC)",
    ]);

    const asked = await w.plan(people, w.router, true);
    expect(short(asked.calls)).to.deep.equal([
      ["setPerTxCap", b32("ARS"), "250000000"],
      ["setLockPeriod", b32("BRL"), "0"],
      ["setPerTxCap", b32("INR"), "100000000"],
      ["setRoles", w.support, "2"],
    ]);
    expect(asked.unlikeV3).to.deep.equal([]);
  });

  /**
   * How V3 looks once it is closed for new payments: the smallest and the largest maximum
   * per sale are 0.000001 USDC, and then every currency there has that maximum.
   */
  const closeV3 = (v3: any) => v3.setLimitBounds(1, 25, 1, 1);
  /** All notes when V3 is closed in `where`: one about that, and the usual one. */
  const closedNotes = (where: string) => [
    `V3 is closed for new payments in ${where}: its maximum per sale is below 1 USDC. That is NOT copied.`,
    "Sales per day are NOT copied: V3 allows 20, V4 has 25 and has its own start limit.",
  ];

  it("V3 closed before the first batch: V4 gets the hold times and keeps its own maximums", async function () {
    const w = await loadFixture(deployed);
    await closeV3(w.v3);
    expect(await w.v3.perTxCap(b32("BRL"))).to.equal(1n);
    const batch = await w.plan();
    expect(short(batch.calls)).to.deep.equal([
      ["setTrustedRelayer", w.router],
      ["setSettlementPeriod", "129600"],
      ["setLockPeriod", b32("INR"), "1296000"],
      ["setRoles", w.support, "3"],
      ["setRoles", w.finance, "8"],
      ["setRoles", w.manager, "5"],
      ["setRoles", w.faceKey, "16"],
    ]);
    expect(batch.notes).to.deep.equal(closedNotes("every currency"));

    await bySafe(w.safe, w.owners.slice(0, 2), batch.calls);
    expect(await w.v4.perTxCap(b32("INR"))).to.equal(USDC(50));
    expect(await w.v4.perTxCap(b32("BRL"))).to.equal(USDC(100));
    const again = await w.plan();
    expect([again.calls, again.unlikeV3]).to.deep.equal([[], []]);
  });

  it("V3 closed later: V4's maximums are no difference, and FOLLOW_V3 leaves them alone", async function () {
    const w = await loadFixture(deployed);
    await bySafe(w.safe, w.owners.slice(0, 2), (await w.plan()).calls);
    await closeV3(w.v3);
    await w.v3.setLockPeriod(b32("BRL"), 3n * DAY); // the hold times still count

    // Somebody new gets a job: that is why it runs again.
    const people = [...w.people, { wallet: w.signers[11].address, jobs: ["SUPPORT"] }];
    const job = ["setRoles", w.signers[11].address, "2"];
    const later = await w.plan(people);
    expect(short(later.calls)).to.deep.equal([job]);
    expect(later.unlikeV3).to.deep.equal(["BRL: held for 3 days (now 36 hours)"]);
    expect(later.notes).to.deep.equal(closedNotes("every currency"));

    const asked = await w.plan(people, w.router, true);
    expect(short(asked.calls)).to.deep.equal([["setLockPeriod", b32("BRL"), "259200"], job]);
    expect(asked.unlikeV3).to.deep.equal([]);
    expect(asked.notes).to.deep.equal(closedNotes("every currency"));
  });

  it("V3 closed in one currency only: V4 follows the others as always", async function () {
    const w = await loadFixture(deployed);
    await w.v3.setLimitBounds(1, 25, 1, USDC(300));
    await w.v3.setPerTxCap(b32("BRL"), USDC(1) - 1n); // the highest that still means closed
    await w.v3.setPerTxCap(b32("COP"), USDC(1)); // the lowest real maximum
    const first = await w.plan();
    const maximums = short(first.calls).filter(([name]) => /LimitBounds|PerTxCap/.test(name));
    expect(maximums).to.deep.equal([
      ["setLimitBounds", "1", "30", "1000000", "300000000"], // not down to BRL's
      ["setPerTxCap", b32("ARS"), "300000000"],
      ["setPerTxCap", b32("COP"), "1000000"],
      ["setPerTxCap", b32("INR"), "100000000"],
      ["setPerTxCap", b32("VEN"), "300000000"],
    ]);
    expect(first.notes).to.deep.equal(closedNotes("BRL"));
    await bySafe(w.safe, w.owners.slice(0, 2), first.calls);
    expect(await w.v4.perTxCap(b32("BRL"))).to.equal(USDC(100));

    await w.v3.setPerTxCap(b32("ARS"), USDC(250));
    const later = await w.plan();
    expect(later.calls).to.deep.equal([]);
    expect(later.unlikeV3).to.deep.equal(["ARS: at most 250 USDC per sale (now 300 USDC)"]);
    const asked = await w.plan(w.people, w.router, true);
    expect(short(asked.calls)).to.deep.equal([["setPerTxCap", b32("ARS"), "250000000"]]);
  });

  it("stops if somebody has a job that no event names: the node left something out", async function () {
    const w = await loadFixture(deployed);
    await bySafe(w.safe, w.owners.slice(0, 2), (await w.plan()).calls);
    const lossy = changed(provider, {
      getLogs: async (f: any) =>
        (await provider.getLogs(f)).filter((l) => l.topics[1] !== word(w.finance)),
    });
    const { integrator, router } = w;
    const jobsFile = JSON.stringify(w.people);
    await expect(
      firstBatch(provider, { integrator, router, jobsFile, logs: lossy })
    ).to.be.rejectedWith(`${w.finance} has a job, but no event says so`);
  });

  it("an empty list of jobs takes everything away", async function () {
    const w = await loadFixture(deployed);
    const two = w.owners.slice(0, 2);
    await bySafe(w.safe, two, (await w.plan()).calls);
    const batch = await w.plan([{ wallet: w.support, jobs: [] }]);
    expect(short(batch.calls)).to.deep.equal([["setRoles", w.support, "0"]]);
    expect(batch.calls[0].words).to.equal(`${w.support}: no job (now PAUSER + SUPPORT)`);
    expect(batch.notes.filter((n) => n.includes("keeps"))).to.have.length(3);
    await bySafe(w.safe, two, batch.calls);
    expect(await w.v4.rolesOf(w.support)).to.equal(0n);
    expect((await w.plan([{ wallet: w.support, jobs: [] }])).calls).to.deep.equal([]);
  });

  it("one wallet can hold any mix of jobs, in any order", async function () {
    const w = await loadFixture(deployed);
    const jobs = ["FACE_CHECK", "FINANCE", "SUPPORT", "MANAGER", "PAUSER"];
    const batch = await w.plan([{ wallet: w.support, jobs }]);
    expect(short(batch.calls)).to.deep.include(["setRoles", w.support, String(JOB.ALL)]);
  });

  it("refuses a jobs file with anything unclear in it", async function () {
    const w = await loadFixture(deployed);
    const [a, b] = [w.support, w.finance];
    const refused = (list: unknown, why: string) =>
      expect(w.plan(list), why).to.be.rejectedWith(why);
    const one = (wallet: unknown, jobs: unknown) => [{ wallet, jobs }];

    await refused(one(a, ["ADMIN"]), 'there is no job "ADMIN"');
    await refused(one(a, ["support"]), 'there is no job "support"');
    await refused(one(a, ["toString"]), 'there is no job "toString"');
    await refused(one(a, [2]), 'there is no job "2"');
    await refused(one(a, ["PAUSER", "PAUSER"]), "PAUSER is there twice");
    await refused(one(a, "PAUSER"), '"jobs" must be a list');
    await refused(
      [
        { wallet: b, jobs: ["FINANCE"] },
        { wallet: a, jobs: ["PAUSER"] },
        { wallet: b, jobs: ["PAUSER"] },
      ],
      `entry 3: ${b} is in the file twice`
    );
    await refused(one(w.deployer.address, ["PAUSER"]), "the deploying wallet must have no power");
    await refused(one(w.input.safe, ["PAUSER"]), "the Safe can do everything");
    await refused(one(ethers.ZeroAddress, ["PAUSER"]), "the zero address cannot have a job");
    await refused(one(a.toLowerCase(), ["PAUSER"]), "is not a wallet address as the wallet shows");
    await refused(one(a.slice(0, -1), ["PAUSER"]), "is not a wallet address");
    await refused(one(null, ["PAUSER"]), '"null" is not a wallet address');
    await refused([{ wallet: a, job: ["PAUSER"] }], 'it must have "wallet" and "jobs"');
    await refused([{ wallet: a, jobs: ["PAUSER"], until: "2030" }], "nothing else");
    await refused([null], 'it must have "wallet" and "jobs"');
    await refused([], "must be a list of");
    await refused({ wallet: a, jobs: ["PAUSER"] }, "must be a list of");
    expect(() => readJobs("{ not json", { deployer: a, safe: b })).to.throw("is not valid JSON");
  });

  it("a Router that replaces V4's own has to continue it, not V3's", async function () {
    const w = await loadFixture(deployed);
    const two = w.owners.slice(0, 2);
    await bySafe(w.safe, two, (await w.plan()).calls);

    // Continues V3's Router: every link made on V4 would be forgotten.
    const forgetful = await (await deployRouter(w.integrator, w.input.previousRouter)).getAddress();
    await expect(w.plan(w.people, forgetful)).to.be.rejectedWith(
      `continues ${w.input.previousRouter}, but it must continue V4's Router ${w.router}`
    );

    const next = await (await deployRouter(w.integrator, w.router)).getAddress();
    const batch = await w.plan(w.people, next);
    expect(short(batch.calls)).to.deep.equal([["setTrustedRelayer", next]]);
    await bySafe(w.safe, two, batch.calls);
    expect((await w.plan(w.people, next)).calls).to.deep.equal([]);
  });

  it("a replacement Router continues V4's own, and a second run finds it again", async function () {
    const w = await loadFixture(deployed);
    const signer = await newWallet();
    const run = () => deployReplacementRouter(signer, { integrator: w.integrator }, quiet);
    // Before the Safe's first batch there is nothing to replace.
    await expect(run()).to.be.rejectedWith("has no Router yet");
    await bySafe(w.safe, w.owners.slice(0, 2), (await w.plan()).calls);

    const d = await run();
    expect(d.previousRouter).to.equal(w.router);
    const r: any = await ethers.getContractAt("LinkRouter", d.router);
    expect(await r.previousRouter()).to.equal(w.router);
    expect(await r.integrator()).to.equal(w.integrator);
    expect((await run()).router).to.equal(d.router);
  });

  it("refuses a Router that does not fit, and an integrator that is not V4", async function () {
    const w = await loadFixture(deployed);
    const other = await deployRouter(w.input.previous[0], w.input.previousRouter);
    await expect(w.plan(w.people, await other.getAddress())).to.be.rejectedWith(
      `belongs to ${w.input.previous[0]}`
    );
    // Without V3's Router behind it, no link made on V3 could be paid.
    const forgetful = await (await deployRouter(w.integrator)).getAddress();
    await expect(w.plan(w.people, forgetful)).to.be.rejectedWith(
      `continues ${ethers.ZeroAddress}, but V3 uses ${w.input.previousRouter}`
    );
    await expect(
      firstBatch(provider, {
        integrator: w.input.previous[0],
        router: w.router,
        jobsFile: JSON.stringify(w.people),
      })
    ).to.be.rejectedWith("is not a V4 integrator");
  });

  it("without a previous integrator it sets the Router and the jobs only", async function () {
    const { signers, input } = await loadFixture(deployed);
    const first = { ...input, previous: [], previousRouter: ethers.ZeroAddress };
    const d = await deployMerchantTerminal(await newWallet(), first, quiet);
    const batch = await firstBatch(provider, {
      integrator: d.integrator,
      router: d.router,
      jobsFile: JSON.stringify([{ wallet: signers[6].address, jobs: ["PAUSER"] }]),
    });
    expect(short(batch.calls)).to.deep.equal([
      ["setTrustedRelayer", d.router],
      ["setRoles", signers[6].address, "1"],
    ]);
    expect(batch.notes).to.deep.equal([
      "There is no previous integrator: hold times and maximums stay as they are.",
    ]);
  });

  it("says how p2p.me registered it, and stops when that is wrong", async function () {
    const w = await loadFixture(deployed);
    const proxyImpl = await w.v4.proxyImpl();
    const none = ethers.ZeroAddress;
    /** What it says when the Diamond answers with these five values. */
    const say = (...values: unknown[]) =>
      registration(
        changed(provider, {
          call: async (tx: any) =>
            tx.to === w.input.diamond ? registered(values) : provider.call(tx),
        }),
        w.integrator
      );

    expect(await say(false, false, false, 0, none)).to.equal(
      "p2p.me has not registered this integrator yet. That comes after the Safe's batch."
    );
    // All values are right, but it came too early: V4 has no Router and its start values.
    await expect(say(true, false, true, 0, proxyImpl)).to.be.rejectedWith(
      "p2p.me registered this integrator before the Safe's first batch was signed"
    );
    await bySafe(w.safe, w.owners.slice(0, 2), (await w.plan()).calls);
    expect(await say(true, false, true, 7, proxyImpl)).to.equal(
      "p2p.me registered this integrator as it must be: usdcThroughIntegrator is false, the " +
        "cancel callback is on, and proxyImpl is the integrator's own."
    );
    const wrong: [unknown[], string][] = [
      [[true, true, true, 7, proxyImpl], "usdcThroughIntegrator is true"],
      [[true, false, false, 7, proxyImpl], "cancelCallbackEnabled is false"],
      [[false, false, true, 0, proxyImpl], "isActive is false"],
      [[true, false, true, 0, w.router], `proxyImpl is ${w.router}`],
      // Registered without one. That is a mistake, and not the same as "not yet".
      [[true, false, true, 0, none], `proxyImpl is ${none}`],
    ];
    for (const [values, words] of wrong) {
      const stopped: string = await say(...values).then(
        (text) => expect.fail(`it did not stop, it said: ${text}`),
        (e: Error) => e.message
      );
      const [first, ...problems] = stopped.split("\n");
      expect(first).to.equal("p2p.me has to correct the registration before the first payment:");
      expect(problems).to.have.length(1);
      expect(problems[0]).to.include(`  - ${words}`);
    }

    await w.diamond.setConfigReadable(false);
    await expect(registration(provider, w.integrator)).to.be.rejectedWith("config unreadable");
  });

  it("V4 can move to a new Safe, and the old one keeps nothing", async function () {
    const w = await loadFixture(deployed);
    const { v4, safe, owners, signers } = w;
    const newOwners = signers.slice(10, 14);
    const next: any = await (
      await ethers.getContractFactory("MockSafe")
    ).deploy(
      newOwners.map((o) => o.address),
      2
    );
    const [A, B] = [w.input.safe, await next.getAddress()];
    const call = (name: string, args: unknown[]) => ({
      to: w.integrator,
      data: v4.interface.encodeFunctionData(name, args),
    });
    await bySafe(safe, owners.slice(0, 2), [
      call("setRoles", [A, JOB.ALL]), // a job the Safe gave itself must not survive
      call("transferSuperAdmin", [B]),
    ]);
    expect(await v4.superAdmin()).to.equal(A);

    const accept = call("acceptSuperAdmin", []);
    await next.connect(newOwners[0]).exec(accept.to, accept.data, 1);
    expect(await v4.superAdmin()).to.equal(A); // one signature of the new Safe
    const tx = await next.connect(newOwners[3]).exec(accept.to, accept.data, 1);
    await expect(tx).to.emit(v4, "RolesSet").withArgs(A, 0);
    await expect(tx).to.emit(v4, "SuperAdminTransferred").withArgs(A, B);
    expect(await v4.superAdmin()).to.equal(B);
    expect(await v4.rolesOf(A)).to.equal(0n);

    const again = call("setDailyLimit", [6]);
    await safe.connect(owners[0]).exec(again.to, again.data, 77);
    await expect(
      safe.connect(owners[1]).exec(again.to, again.data, 77)
    ).to.be.revertedWithCustomError(v4, "OnlySuperAdmin");
  });
});

// ─── V3 and older go under the same Safe ─────────────────────────────────

describe("V3 and older: the handover to the Safe", function () {
  async function crowd() {
    const w = await world();
    const [root, partner, support, viewer, revoked, outsider] = w.signers;
    await w.v3.addOwner(partner.address);
    await w.v3.setRole(partner.address, 3); // an owner who ALSO has a role
    await w.v3.setRole(support.address, 2);
    await w.v3.setRole(viewer.address, 1);
    await w.v3.setRole(revoked.address, 4);
    await w.v3.setRole(revoked.address, 0);
    const V3 = await w.v3.getAddress();
    const S = await w.safe.getAddress();
    const plan = async () => handoverCalls(V3, S, await whoHasPower(provider, V3));
    return { ...w, root, partner, support, viewer, revoked, outsider, V3, S, plan };
  }

  it("proposes once, and a proposal alone changes nothing", async function () {
    const w = await loadFixture(crowd);
    await expect(proposeHandover(w.partner, w.V3, w.S, quiet)).to.be.rejectedWith(
      `Only the super-admin ${w.root.address} can propose`
    );
    await proposeHandover(w.root, w.V3, w.S, quiet);
    expect(await w.v3.pendingSuperAdmin()).to.equal(w.S);
    expect(await w.v3.superAdmin()).to.equal(w.root.address);

    const nonce = await w.root.getNonce();
    await proposeHandover(w.root, w.V3, w.S, quiet);
    expect(await w.root.getNonce()).to.equal(nonce); // still open: nothing sent
    await time.increase(6n * DAY + HOUR); // less than a day is left
    await proposeHandover(w.root, w.V3, w.S, quiet);
    expect(await w.root.getNonce()).to.equal(nonce + 1);
  });

  it("takes over with two signatures, and nobody else keeps any access", async function () {
    const w = await loadFixture(crowd);
    const { v3, safe, owners, root, partner, support, viewer, V3, S } = w;
    expect(handoverOpenPoints(S, await whoHasPower(provider, V3))).to.have.members([
      `the super-admin is still ${root.address}`,
      `${partner.address} is still an owner`,
      `${partner.address} still has the role MANAGER`,
      `${support.address} still has the role SUPPORT`,
      `${viewer.address} still has the role VIEWER`,
    ]);

    await proposeHandover(root, V3, S, quiet);
    const calls = await w.plan();
    expect(calls.map((c) => [c.method.name, ...c.args])).to.deep.equal([
      ["acceptSuperAdmin"],
      ["removeOwner", root.address], // the old super-admin would stay an owner
      ["removeOwner", partner.address],
      ["setRole", partner.address, "0"], // removeOwner alone would leave the role
      ["setRole", support.address, "0"],
      ["setRole", viewer.address, "0"],
    ]);

    const id = ++lastId;
    await sign(safe, [owners[1]], calls, id);
    expect(await v3.superAdmin()).to.equal(root.address);
    expect(await v3.isOwner(partner.address)).to.equal(true);
    await sign(safe, [owners[3]], calls, id);

    expect(await v3.superAdmin()).to.equal(S);
    expect(await v3.ownerCount()).to.equal(1n);
    for (const p of [root, partner, support, viewer]) {
      expect(await v3.roleOf(p.address)).to.equal(0n);
      expect(await v3.isOwner(p.address)).to.equal(false);
    }
    expect(handoverOpenPoints(S, await whoHasPower(provider, V3))).to.deep.equal([]);
    expect(await w.plan()).to.deep.equal([]);
    await expect(v3.connect(root).setTrustedRelayer(root.address)).to.be.revertedWithCustomError(
      v3,
      "OnlySuperAdmin"
    );
    await expect(v3.connect(partner).pause()).to.be.revertedWithCustomError(v3, "OnlyOwner");
  });

  it("warns when somebody else than the Safe is proposed, also after the handover", async function () {
    const w = await loadFixture(crowd);
    const open = async () => handoverOpenPoints(w.S, await whoHasPower(provider, w.V3));
    const warning = `${w.outsider.address} is proposed as the next super-admin`;
    const before = await open();
    await proposeHandover(w.root, w.V3, w.outsider.address, quiet);
    expect(await open()).to.have.members([...before, warning]);
    await proposeHandover(w.root, w.V3, w.S, quiet);
    expect(await open()).to.have.members(before); // the Safe itself is meant to be there

    const two = w.owners.slice(0, 2);
    await bySafe(w.safe, two, await w.plan());
    expect(await open()).to.deep.equal([]);
    const data = w.v3.interface.encodeFunctionData("transferSuperAdmin", [w.outsider.address]);
    await bySafe(w.safe, two, [{ to: w.V3, data }]);
    expect(await open()).to.deep.equal([warning]);
  });

  it("removes a role the old super-admin has besides", async function () {
    const w = await loadFixture(crowd);
    // The partner, an owner with a role, becomes super-admin first.
    await w.v3.transferSuperAdmin(w.partner.address);
    await w.v3.connect(w.partner).acceptSuperAdmin();
    await proposeHandover(w.partner, w.V3, w.S, quiet);
    const calls = await w.plan();
    expect(calls.map((c) => [c.method.name, ...c.args]).slice(0, 4)).to.deep.equal([
      ["acceptSuperAdmin"],
      ["removeOwner", w.partner.address],
      ["setRole", w.partner.address, "0"],
      ["removeOwner", w.root.address],
    ]);
    await bySafe(w.safe, w.owners.slice(0, 2), calls);
    expect(await w.v3.roleOf(w.partner.address)).to.equal(0n);
    expect(await w.v3.ownerCount()).to.equal(1n);
  });

  it("a relayer that is one person's wallet is listed, and the Safe takes it out", async function () {
    const w = await loadFixture(crowd);
    expect((await whoHasPower(provider, w.V3)).relayer).to.equal(ethers.ZeroAddress); // a Router
    await w.v3.setTrustedRelayer(w.outsider.address);
    const open = `the relayer ${w.outsider.address} is not a Router of this contract`;
    for (const code of ["0x", "0xef0100" + "11".repeat(20)]) {
      await setCode(w.outsider.address, code); // also when it lent itself to a contract
      const power = await whoHasPower(provider, w.V3);
      expect(power.relayer).to.equal(w.outsider.address);
      expect(handoverOpenPoints(w.S, power)).to.include(open);
    }

    await proposeHandover(w.root, w.V3, w.S, quiet);
    const calls = await w.plan();
    expect(calls.map((c) => [c.method.name, ...c.args]).slice(0, 3)).to.deep.equal([
      ["acceptSuperAdmin"], // V2 and V3 let only the super-admin change the relayer
      ["setTrustedRelayer", ethers.ZeroAddress],
      ["removeOwner", w.root.address],
    ]);
    await bySafe(w.safe, w.owners.slice(0, 2), calls);
    expect(await w.v3.trustedRelayer()).to.equal(ethers.ZeroAddress);
    expect(handoverOpenPoints(w.S, await whoHasPower(provider, w.V3))).to.deep.equal([]);
    expect(await w.plan()).to.deep.equal([]);
  });

  it("a contract that is not this integrator's Router is listed like a wallet", async function () {
    const w = await loadFixture(crowd);
    const otherRouter = await (await deployV3Router(await w.v2.getAddress())).getAddress();
    const smartWallet = await deploySafe();
    for (const relayer of [otherRouter, await smartWallet.getAddress()]) {
      await w.v3.setTrustedRelayer(relayer);
      const power = await whoHasPower(provider, w.V3);
      expect(power.relayer).to.equal(relayer);
      expect(handoverOpenPoints(w.S, power)).to.include(
        `the relayer ${relayer} is not a Router of this contract`
      );
      const calls = await w.plan();
      expect(calls.map((c) => [c.method.name, ...c.args])).to.deep.include([
        "setTrustedRelayer",
        ethers.ZeroAddress,
      ]);
    }
  });

  it("does not hand out a batch that would fail", async function () {
    const w = await loadFixture(crowd);
    const blocked = async () =>
      handoverBlocked(w.S, await whoHasPower(provider, w.V3), await time.latest());
    expect(await blocked()).to.include("the Safe is not proposed");
    // Somebody else was proposed by mistake. They can be replaced at any time.
    await proposeHandover(w.root, w.V3, w.outsider.address, quiet);
    expect(await blocked()).to.include(`(proposed: ${w.outsider.address})`);
    await proposeHandover(w.root, w.V3, w.S, quiet);
    expect(await blocked()).to.equal(undefined);
    await expect(w.v3.connect(w.outsider).acceptSuperAdmin()).to.be.revertedWithCustomError(
      w.v3,
      "OnlySuperAdmin"
    );

    const [accept] = await w.plan();
    await time.increase(7n * DAY + 1n);
    expect(await blocked()).to.include("the proposal ran out");
    await w.safe.connect(w.owners[0]).exec(accept.to, accept.data, 9);
    await expect(
      w.safe.connect(w.owners[1]).exec(accept.to, accept.data, 9)
    ).to.be.revertedWithCustomError(w.v3, "HandoffExpired");
    expect(await w.v3.superAdmin()).to.equal(w.root.address);
  });

  it("the list of holders is complete, or there is none", async function () {
    const w = await loadFixture(crowd);
    const p = await whoHasPower(provider, w.V3, { chunk: 3 }); // small ranges, same result
    expect(p.v4).to.equal(false);
    expect(p.superAdmin).to.equal(w.root.address);
    expect(p.root).to.deep.equal({ address: w.root.address, jobs: 0, owner: true, role: 0 });
    expect(p.holders).to.have.deep.members([
      { address: w.partner.address, jobs: 0, owner: true, role: 3 },
      { address: w.support.address, jobs: 0, owner: false, role: 2 },
      { address: w.viewer.address, jobs: 0, owner: false, role: 1 },
    ]);
    expect(p.former).to.deep.equal([w.revoked.address]);

    // An RPC that keeps no old events, and one that lost the event about the partner.
    const without = (lost: (log: any) => boolean) =>
      changed(provider, {
        getLogs: async (f: any) => (await provider.getLogs(f)).filter((l) => !lost(l)),
      });
    await expect(whoHasPower(provider, w.V3, { logs: without(() => true) })).to.be.rejectedWith(
      "are not complete"
    );
    const about = (who: string) => (l: any) => l.topics.includes(ethers.zeroPadValue(who, 32));
    await expect(
      whoHasPower(provider, w.V3, { logs: without(about(w.partner.address.toLowerCase())) })
    ).to.be.rejectedWith("has 2 owners, but its events name 1");
  });

  it("the printed list names all that a wallet holds, and who is proposed", async function () {
    const w = await loadFixture(crowd);
    await w.v3.addOwner(w.outsider.address);
    await w.v3.setRole(w.revoked.address, 4);
    await proposeHandover(w.root, w.V3, w.S, quiet);
    const until = new Date(Number(await w.v3.pendingSuperAdminExpiry()) * 1000).toISOString();
    const printed = await withEnv({ INTEGRATOR_ADDRESS: w.V3 }, () => linesOf(listScript));
    expect(printed).to.include(`\nProposed     ${w.S} as the next super-admin, until ${until}\n`);
    const [title, ...list] = printed.split("\n\n")[1].split("\n");
    expect(title).to.equal("5 other wallet(s) with access:");
    expect(list).to.have.members([
      `  ${w.partner.address}  OWNER + MANAGER`,
      `  ${w.support.address}  SUPPORT`,
      `  ${w.viewer.address}  VIEWER`,
      `  ${w.revoked.address}  FINANCE`,
      `  ${w.outsider.address}  OWNER`,
    ]);
  });

  it("events that start with a later handover are not the whole list", async function () {
    const w = await loadFixture(crowd);
    await w.v3.transferSuperAdmin(w.partner.address);
    const from = (await provider.getBlockNumber()) + 1;
    await w.v3.connect(w.partner).acceptSuperAdmin();
    // They name today's super-admin and both owners. Two wallets with a role are missing.
    const recent = changed(provider, {
      getLogs: async (f: any) => (await provider.getLogs(f)).filter((l) => l.blockNumber >= from),
    });
    await expect(whoHasPower(provider, w.V3, { logs: recent })).to.be.rejectedWith(
      "are not complete"
    );
  });

  it("waits for an events node that is behind, and stops when it stays behind", async function () {
    const w = await loadFixture(crowd);
    const known = (await provider.getBlockNumber()) as number;
    await w.v3.setRole(w.outsider.address, 4); // the late node has not seen this yet
    let asked = 0;
    const late = (catchesUp: boolean) =>
      changed(provider, {
        getBlockNumber: async () => (catchesUp && ++asked > 1 ? known + 1 : known),
        getLogs: async (f: any) =>
          (await provider.getLogs(f)).filter((l) => catchesUp || l.blockNumber <= known),
      });
    await expect(whoHasPower(provider, w.V3, { logs: late(false) })).to.be.rejectedWith(
      `is at block ${known}, the chain is at ${known + 1}`
    );
    const { holders } = await whoHasPower(provider, w.V3, { logs: late(true) });
    expect(asked).to.equal(2);
    expect(holders.map((h) => h.address)).to.include(w.outsider.address);
  });

  it("proposing without a wallet says so", async function () {
    const w = await loadFixture(crowd);
    const env = {
      INTEGRATOR: w.V3,
      SAFE_ADDRESS: w.S,
      SAFE_OWNERS: w.owners.map((o) => o.address).join(","),
      SAFE_SINGLETON: "",
      RELAX_SAFE_CHECK: "1",
      ACTION: "propose",
      OUT: "",
    };
    const usual = ethers.getSigners;
    (ethers as any).getSigners = async () => [];
    try {
      await expect(withEnv(env, () => handoffScript())).to.be.rejectedWith(
        "there is no wallet to send with"
      );
    } finally {
      (ethers as any).getSigners = usual;
    }
  });

  it("reads around an RPC that refuses long block ranges", async function () {
    const w = await loadFixture(crowd);
    const strict = changed(provider, {
      getLogs: async (f: any) => {
        if (f.toBlock - f.fromBlock >= 4) throw new Error("block range too wide");
        return provider.getLogs(f);
      },
    });
    const all = await whoHasPower(provider, w.V3);
    expect(await whoHasPower(provider, w.V3, { logs: strict })).to.deep.equal(all);
  });

  it("asks five times for a block that fails, then it stops with the node's error", async function () {
    const w = await loadFixture(crowd);
    const all = await whoHasPower(provider, w.V3);
    // The block in which the viewer got the role: nothing else would show that it is missing.
    const [given] = await w.v3.queryFilter(w.v3.filters.AdminRoleSet(w.viewer.address));
    const bad: number = given.blockNumber;
    const failing = (times: number) =>
      changed(provider, {
        getLogs: async (f: any) => {
          const hasIt = f.fromBlock <= bad && bad <= f.toBlock;
          if (hasIt && (f.fromBlock < f.toBlock || times-- > 0)) throw new Error("rate limit");
          return provider.getLogs(f);
        },
      });
    await withoutWaiting(async () => {
      expect(await whoHasPower(provider, w.V3, { logs: failing(4) })).to.deep.equal(all);
      await expect(whoHasPower(provider, w.V3, { logs: failing(5) })).to.be.rejectedWith(
        "rate limit"
      );
    });
  });

  it("stops at a LOG_CHUNK that makes no sense, before it reads any events", async function () {
    const w = await loadFixture(crowd);
    const unasked = changed(provider, { getLogs: async () => expect.fail("it read events") });
    // 0 and less come last: without the check they never end, and the first two only fail.
    for (const chunk of [NaN, 1.5, -1, 0]) {
      await expect(whoHasPower(provider, w.V3, { chunk, logs: unasked })).to.be.rejectedWith(
        "LOG_CHUNK is not a whole number above 0"
      );
    }
  });

  it("stops at a node that stands still: it misses what came later, without an error", async function () {
    const w = await loadFixture(crowd);
    const all = await whoHasPower(provider, w.V3);
    const node = (chainId: bigint, minutes: number) =>
      changed(provider, {
        getNetwork: async () => ({ chainId }),
        getBlock: async () => ({
          number: await provider.getBlockNumber(),
          timestamp: Math.floor(Date.now() / 1000) - minutes * 60,
        }),
      });
    await expect(whoHasPower(node(8453n, 10), w.V3)).to.be.rejectedWith(
      "newest block is 10 minutes old"
    );
    expect(await whoHasPower(node(8453n, 9), w.V3)).to.deep.equal(all);
    expect(await whoHasPower(node(1337n, 600), w.V3)).to.deep.equal(all); // on this computer
  });

  it("asks a public node one question per request", async function () {
    const w = await loadFixture(crowd);
    const all = await whoHasPower(provider, w.V3);
    const { chainId } = await provider.getNetwork();
    const node = (method: string, params: any[]) => network.provider.send(method, params);
    await withPublicNode(node, async () => {
      const logs = await logsProvider(chainId, provider);
      // Block by block: then several questions are waiting at the same time.
      expect(await whoHasPower(provider, w.V3, { logs, chunk: 1 })).to.deep.equal(all);
    });
  });

  it("on a local copy, LOGS_RPC gives what is older than the copy, the copy gives the rest", async function () {
    const w = await loadFixture(crowd);
    const all = await whoHasPower(provider, w.V3);
    // This chain poses as a copy that was made three blocks ago: the viewer came after that.
    const copied = (await provider.getBlockNumber()) - 3;
    const send = network.provider.send;
    const real = (method: string, params?: any[]) => send.call(network.provider, method, params);
    let newest = copied - 1; // it has not seen all of what was copied
    const node = async (method: string, params: any[]) => {
      if (method === "eth_blockNumber") return ethers.toQuantity(newest);
      if (method === "eth_getLogs") expect(Number(params[0].toBlock)).to.be.at.most(copied);
      return real(method, params);
    };
    const { chainId } = await provider.getNetwork();
    const forkedNetwork = { chainId, forkBlockNumber: copied };
    (network.provider as any).send = async (method: string, params?: any[]) =>
      method === "hardhat_metadata" ? { forkedNetwork } : real(method, params);
    try {
      await withPublicNode(node, async () => {
        const source = await pastEvents();
        await expect(whoHasPower(provider, w.V3, source)).to.be.rejectedWith(
          `is at block ${copied - 1}, the chain is at ${copied + 3}`
        );
        newest = copied;
        expect(await whoHasPower(provider, w.V3, source)).to.deep.equal(all);
      });
    } finally {
      (network.provider as any).send = send;
    }
  });
});

// ─── The fork scripts are run by hand, their check of a refusal is tested here ──

describe("reading a refusal (scripts/lib/fork.ts)", function () {
  it("names our own error, also when it comes back through the Diamond", async function () {
    const w = await loadFixture(world);
    // A new wallet pays for the deployment, as in the fork scripts.
    const wallet = ethers.Wallet.createRandom().connect(provider);
    await w.signers[0].sendTransaction({ to: wallet.address, value: ethers.parseEther("1") });
    const d = await deployMerchantTerminal(wallet, w.input, quiet);
    await w.diamond.registerIntegrator(d.integrator, d.proxyImpl);
    const i: any = await ethers.getContractAt("MerchantTerminalIntegrator", d.integrator);
    const shop = i.connect(w.signers[1]);
    await shop.registerMerchant("0x", "Shop", "INR", b32("Retail"));
    const sale = (usdc: number) =>
      shop.userPlaceOrder(d.priceClient, 2, USDC(usdc), b32("INR"), 1, "04" + "ab".repeat(64));

    // At the start of a UTC day: the 26th sale is refused only on the day of the first 25.
    await time.increaseTo((BigInt(await time.latest()) / DAY + 1n) * DAY);
    const lines = await linesOf(async () => {
      // The Diamond asks the integrator, so these two come back wrapped by the proxy.
      await refused(() => sale(51), "above the maximum", "ExceedsPerTxCap");
      for (let n = 0; n < 25; n++) await sale(1);
      await refused(() => sale(1), "a 26th sale", "DailyLimitReached");
      await refused(() => shop.setRoles(shop.target, 1), "a shop gives out jobs", "OnlySuperAdmin");
    });
    expect(lines.split("\n")).to.deep.equal([
      "  ok  above the maximum: refused (ExceedsPerTxCap)",
      "  ok  a 26th sale: refused (DailyLimitReached)",
      "  ok  a shop gives out jobs: refused (OnlySuperAdmin)",
    ]);
    // It stops at another error than the expected one, and when nothing is refused.
    await expect(refused(() => sale(1), "a 26th sale", "OnlySuperAdmin")).to.be.rejectedWith(
      "FAILED: a 26th sale: refused (DailyLimitReached)"
    );
    await expect(refused(() => shop.importMerchant(shop.target), "a call")).to.be.rejectedWith(
      "FAILED: a call: it went through"
    );
  });
});

// ─── The scripts themselves, from the first to the last ──────────────────

describe("the scripts, run one after the other", function () {
  it("deploy, first batch, handover of V3, list of holders", async function () {
    const w = await loadFixture(world);
    const [deployer] = w.signers; // V3's super-admin, and the first wallet for its handover
    const wallet = await newWallet(); // deploys V4
    const [support, manager] = w.signers.slice(6, 8).map((s) => s.address);
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "payqr-v4-"));
    const two = w.owners.slice(0, 2);
    const env = {
      DIAMOND_ADDRESS: w.input.diamond,
      USDC_ADDRESS: w.input.usdc,
      SAFE_ADDRESS: w.input.safe,
      SAFE_OWNERS: w.input.owners.join(", "),
      SAFE_SINGLETON: "",
      RELAX_SAFE_CHECK: "1",
      DEPLOY_AGAIN: "",
      PREVIOUS_INTEGRATORS: w.input.previous.join(","),
      PREVIOUS_ROUTER: w.input.previousRouter,
      JOBS_FILE: path.join(folder, "jobs.json"),
      OUT: path.join(folder, "batch.json"),
      INTEGRATOR: "",
      ROUTER: "",
      ACTION: "",
      INTEGRATOR_ADDRESS: "",
      FOLLOW_V3: "",
    };
    const run = (script: () => Promise<unknown>, more: Record<string, string> = {}) =>
      withEnv({ ...env, ...more }, () => linesOf(script));
    const deploy = (more: Record<string, string> = {}) =>
      withWallet(wallet, () => run(deployScript, more));
    const signFile = async () =>
      bySafe(w.safe, two, JSON.parse(fs.readFileSync(env.OUT, "utf8")).transactions.map(inApp));
    const node = ethers.provider as any;
    const realCall = node.call;
    const question = ethers.id("getIntegratorConfig(address)").slice(0, 10);
    let config = registered([false, false, false, 0, ethers.ZeroAddress]);
    node.call = async (tx: any) =>
      tx.to === w.input.diamond && tx.data.startsWith(question) ? config : realCall.call(node, tx);
    try {
      // 1. Deploy. A forgotten variable is not "none".
      await expect(deploy({ PREVIOUS_ROUTER: "" })).to.be.rejectedWith(
        'Set PREVIOUS_ROUTER, or "none"'
      );
      const printed = await deploy();
      const line = (name: string) => new RegExp(`^${name} +(0x\\w{40})$`, "m").exec(printed)![1];
      env.INTEGRATOR = line("Integrator");
      env.ROUTER = line("Router");
      const v4: any = await ethers.getContractAt("MerchantTerminalIntegrator", env.INTEGRATOR);
      const register = new ethers.Interface([
        "function registerIntegrator(address,bool,address,bool)",
      ]).encodeFunctionData("registerIntegrator", [
        env.INTEGRATOR,
        false,
        await v4.proxyImpl(),
        true,
      ]);
      // The Safe's batch comes first: before the hold times are set, p2p.me's first sales
      // would be locked for 10 minutes only.
      const at = (text: string) => {
        expect(printed).to.include(text);
        return printed.indexOf(text);
      };
      expect(at("1. The Safe's first batch")).to.be.lessThan(at("2. p2p.me registers"));
      expect(at("2. p2p.me registers")).to.be.lessThan(at(`data ${register}`));
      expect(at(`data ${register}`)).to.be.lessThan(at("3. Verify the source code"));
      at("locked for 10 minutes only");
      at("PREVIOUS_CONTRACT_SCAN_FROM_BLOCK");
      expect(await deploy()).to.include("Nothing had to be sent.");

      // 2. The Safe's first batch, from the file as the Safe app gets it.
      const jobs = [
        { wallet: support, jobs: ["SUPPORT", "PAUSER"] },
        { wallet: manager, jobs: ["MANAGER"] },
      ];
      fs.writeFileSync(env.JOBS_FILE, JSON.stringify(jobs));
      await expect(run(setupScript, { SAFE_ADDRESS: w.input.usdc })).to.be.rejectedWith(
        "not SAFE_ADDRESS"
      );
      // It answers like the Router, but one byte of its code is another one.
      const code = await provider.getCode(env.ROUTER);
      const lookalike = ethers.Wallet.createRandom().address;
      await setCode(lookalike, code.slice(0, -2) + (code.endsWith("00") ? "01" : "00"));
      await expect(run(setupScript, { ROUTER: lookalike })).to.be.rejectedWith(
        `ROUTER: the code of ${lookalike} is not this repository's LinkRouter. Run this from ` +
          `the commit that was deployed, in a new clone made with "git clone -c core.autocrlf=false"`
      );
      expect(fs.existsSync(env.OUT)).to.equal(false);
      // p2p.me was faster than the Safe. The batch is written, but this is an error.
      const notYet = config;
      config = registered([true, false, true, 0, await v4.proxyImpl()]);
      await expect(run(setupScript)).to.be.rejectedWith(
        "p2p.me registered this integrator before the Safe's first batch was signed"
      );
      expect(fs.existsSync(env.OUT)).to.equal(true);
      config = notYet;
      const nonces = () => Promise.all(w.signers.map((s) => s.getNonce()));
      const before = await nonces();
      expect(await run(setupScript)).to.include("10 calls written to");
      expect(await nonces()).to.deep.equal(before); // it never sends anything
      await signFile();
      expect(await v4.trustedRelayer()).to.equal(env.ROUTER);
      expect(await v4.settlementPeriod()).to.equal(36n * HOUR);
      expect(await v4.rolesOf(support)).to.equal(3n);
      const done = await run(setupScript);
      expect(done).to.include("Nothing to do");
      expect(done).to.include("p2p.me has not registered this integrator yet");

      // The Safe sets another maximum. That is reported, and only sent when asked for.
      const cap = v4.interface.encodeFunctionData("setPerTxCap", [b32("INR"), USDC(60)]);
      await bySafe(w.safe, two, [{ to: env.INTEGRATOR, data: cap }]);
      const differs = await run(setupScript);
      expect(differs).to.include("V4 differs from V3");
      expect(differs).to.include("INR: at most 100 USDC per sale (now 60 USDC)");
      expect(differs).to.not.include("Nothing to do");
      expect(differs).to.not.include("written to");
      expect(await run(setupScript, { FOLLOW_V3: "1" })).to.include("1 calls written to");

      // Then p2p.me registers it. A mistake in that is an error, at the very end.
      config = registered([true, false, true, 0, await v4.proxyImpl()]);
      expect(await run(setupScript)).to.include("p2p.me registered this integrator as it must be");
      config = registered([true, true, true, 0, await v4.proxyImpl()]);
      await expect(run(setupScript)).to.be.rejectedWith("p2p.me has to correct the registration");

      // 3. V3 under the same Safe.
      const old = { INTEGRATOR: w.input.previous[0] };
      await expect(run(handoffScript, { ACTION: "propose" })).to.be.rejectedWith(
        "is a V4 contract"
      );
      await expect(run(handoffScript, { ...old, ACTION: "batch" })).to.be.rejectedWith(
        "The Safe's batch would fail: the Safe is not proposed"
      );
      await run(handoffScript, { ...old, ACTION: "propose" });
      expect(await run(handoffScript, { ...old, ACTION: "batch" })).to.include("2 calls written");
      const exit = process.exitCode;
      expect(await run(handoffScript, { ...old, ACTION: "status" })).to.include("NOT DONE.");
      expect(process.exitCode).to.equal(1);
      process.exitCode = exit;
      await signFile();
      expect(await run(handoffScript, { ...old, ACTION: "status" })).to.include(
        "DONE: nobody but the Safe has power here, by what this node's events say. A node can leave one out without a sign: run this again with another node (LOGS_RPC)."
      );
      expect(process.exitCode).to.equal(exit);
      // `batch` says the same when nothing is left to sign. And it is not done while somebody is
      // proposed: only the Safe can do that, so only the Safe can say if it is right.
      const batch = () => run(handoffScript, { ...old, ACTION: "batch" });
      const nothing = "There is nothing for the Safe to sign.\n";
      expect(await batch()).to.include(`${nothing}DONE: nobody but the Safe has power here, by`);
      expect(process.exitCode).to.equal(exit);
      const here = await takeSnapshot();
      const propose = w.v3.interface.encodeFunctionData("transferSuperAdmin", [support]);
      await bySafe(w.safe, two, [{ to: w.input.previous[0], data: propose }]);
      expect(await batch()).to.include(
        `${nothing}OPEN: ${support} is proposed as the next super-admin\n\nNOT DONE.`
      );
      expect(process.exitCode).to.equal(1);
      process.exitCode = exit;
      await here.restore();

      // 4. The list, for both generations.
      const list = (address: string) => run(listScript, { INTEGRATOR_ADDRESS: address });
      const v4List = await list(env.INTEGRATOR);
      expect(v4List).to.include(`Super-admin  ${w.input.safe} (a contract)`);
      expect(v4List).to.include(`${support}  PAUSER + SUPPORT`);
      expect(v4List).to.include(`${manager}  MANAGER`);
      expect(v4List).to.include(`Router       ${env.ROUTER}, by its answers`);
      const v3List = await list(w.input.previous[0]);
      expect(v3List).to.include(`Super-admin  ${w.input.safe} (a contract)`);
      expect(v3List).to.include(`Router       ${w.input.previousRouter}, by its answers`);
      expect(v3List).to.include("0 other wallet(s) with access");
      expect(v3List).to.include(`1 wallet(s) that had access once:\n  ${deployer.address}`);
      await w.v2.setTrustedRelayer(support);
      const v2List = await list(w.input.previous[1]);
      expect(v2List).to.include(`Relayer      ${support} (NOT A ROUTER OF THIS CONTRACT)`);
      expect(v4List + v3List).to.not.include("Relayer"); // it is a Router
      expect(v2List).to.not.include("Router ");
      expect(v2List).to.include(`Super-admin  ${deployer.address} (ONE PERSON'S WALLET)`);
      // Also when that wallet has lent itself to a contract (EIP-7702).
      await setCode(deployer.address, "0xef0100" + "11".repeat(20));
      expect(await list(w.input.previous[1])).to.include("(ONE PERSON'S WALLET)");
      await setCode(deployer.address, "0x");

      // 5. A LOG_CHUNK that makes no sense stops all four. (With 0 they would never end.)
      for (const LOG_CHUNK of ["2k", "0"]) {
        for (const start of [
          () => deploy({ LOG_CHUNK }),
          () => run(setupScript, { LOG_CHUNK }),
          () => run(handoffScript, { ...old, ACTION: "status", LOG_CHUNK }),
          () => run(listScript, { INTEGRATOR_ADDRESS: env.INTEGRATOR, LOG_CHUNK }),
        ]) {
          await expect(start()).to.be.rejectedWith("LOG_CHUNK is not a whole number above 0");
        }
      }
    } finally {
      delete node.call;
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  it("every setting is in merchant-terminal.env.example, by its name only", function () {
    const file = "../docs/integrators/merchant-terminal.env.example";
    const example = fs.readFileSync(path.join(__dirname, file), "utf8");
    for (const name of [
      ...["SAFE_ADDRESS", "SAFE_OWNERS", "SAFE_SINGLETON", "RELAX_SAFE_CHECK"],
      ...["PREVIOUS_INTEGRATORS", "PREVIOUS_ROUTER", "DEPLOY_AGAIN"],
      ...["INTEGRATOR", "ROUTER", "JOBS_FILE", "OUT", "ACTION", "INTEGRATOR_ADDRESS"],
      ...["LOGS_RPC", "LOG_CHUNK", "SETUP", "OUT_FOLDER"],
    ]) {
      expect(example, name).to.match(new RegExp(`^${name}=$`, "m"));
    }
    // Left in .env, these two would make every later run send, or undo what the Safe chose.
    for (const name of ["SEND", "FOLLOW_V3"]) {
      expect(example, name).to.match(new RegExp(`^# ${name}=$`, "m"));
    }
  });

  it("the files with people's wallets stay out of this public repository", function () {
    const inside = path.join(__dirname, "..", "jobs.json");
    expect(() => outsideRepo(inside, "OUT")).to.throw("OUT is inside this repository");
    expect(() => outsideRepo("", "OUT")).to.throw("Set OUT to a file outside");
    const outside = path.join(os.tmpdir(), "jobs.json");
    expect(outsideRepo(outside, "OUT")).to.equal(path.resolve(outside));
  });

  it("e2e-setup gives the relayer's tests the same file as before, on V4", async function () {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "payqr-e2e-"));
    try {
      const file = path.join(folder, "addresses.json");
      await withEnv({ E2E_OUT: file }, () =>
        linesOf(async () => (await import("../scripts/e2e-setup.js" as string)).main())
      );
      const out = JSON.parse(fs.readFileSync(file, "utf8"));
      expect(Object.keys(out)).to.deep.equal([
        "rpcUrl",
        "chainId",
        "integrator",
        "diamond",
        "client",
        "usdc",
        "merchant",
        "relayer",
        "customer",
        "relayerKey",
        "router",
        "entryPoint",
        "accountFactory",
        "account1271Factory",
        "paymaster",
        "sponsorKey",
        "bundlerKey",
        "settlementPeriod",
      ]);
      const [staff, merchant] = await ethers.getSigners();
      const i: any = await ethers.getContractAt("MerchantTerminalIntegrator", out.integrator);
      expect(await i.trustedRelayer()).to.equal(out.router);
      expect(await provider.getCode(await i.superAdmin())).to.not.equal("0x");
      expect(await i.rolesOf(staff.address)).to.equal(BigInt(JOB.SUPPORT + JOB.MANAGER));
      expect(await i.dailyLimit()).to.equal(25n);
      expect(await i.registered(merchant.address)).to.equal(true);
      const client: any = await ethers.getContractAt("SimpleERC721Client", out.client);
      expect(await client.getProductPrice(1)).to.equal(USDC(1));
      expect(out.settlementPeriod).to.equal(600);
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });
});
