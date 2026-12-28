/**
 * The Safe's first batch on a new V4 integrator. Used by scripts/v4-safe-setup.ts.
 *
 * A new integrator does nothing useful yet: no Router may place link orders, nobody has
 * a job, and hold times and maximums are the start values. Only the Safe can change
 * that. This works out the calls: the Router, V3's hold times and maximums as they are
 * NOW, and the jobs of each person. It only reads. Sending is up to two people.
 *
 * It leaves out every call that would change nothing. So running it once more after the
 * batch was signed is the check: it must find nothing to do.
 *
 * It copies V3's values only as long as no Router is set. After that V4 is in use, and a
 * difference can be what the Safe decided for V4: it is reported, not undone.
 */
import { ethers } from "ethers";
import {
  ask,
  deployerOf,
  historyOf,
  routerBefore,
  routerOf,
  type LogSource,
  type Rpc,
} from "./chain";
import { registrationProblems } from "./registration";
import { JOBS, jobNames, whoHasPower } from "./roles";
import { safeCall, type SafeCall } from "./safeBatch";

const ABI = new ethers.Interface([
  "function diamond() view returns (address)",
  "function previousIntegrators(uint256) view returns (address)",
  "function rolesOf(address) view returns (uint8)",
  "function trustedRelayer() view returns (address)",
  "function dailyLimit() view returns (uint256)",
  "function limitBounds() view returns (uint64 minDaily, uint64 maxDaily, uint64 minCap, uint64 maxCap)",
  "function settlementPeriod() view returns (uint256)",
  "function lockPeriod(bytes32) view returns (uint256)",
  "function perTxCap(bytes32) view returns (uint256)",
  "function setTrustedRelayer(address relayer)",
  "function setLimitBounds(uint256 minDaily, uint256 maxDaily, uint256 minCap, uint256 maxCap)",
  "function setSettlementPeriod(uint256 newPeriod)",
  "function setLockPeriod(bytes32 currency, uint256 period)",
  "function setPerTxCap(bytes32 currency, uint256 cap)",
  "function setRoles(address who, uint8 roles)",
  "event LockPeriodSet(bytes32 indexed currency, uint256 period)",
  "event PerTxCapSet(bytes32 indexed currency, uint256 cap)",
  "event SuperAdminTransferred(address indexed previous, address indexed next)",
]);
const ROUTER_ABI = [
  "function integrator() view returns (address)",
  "function previousRouter() view returns (address)",
];

/**
 * The currencies of the p2p.me protocol. Any other currency that V3 or V4 ever had a
 * setting for is added from their events.
 */
const CURRENCIES = "ARS BOB BRL COP CUP ECU EGP EUR IDR INR KES MEX NGN PEN PHP USD VEN".split(" ");

export type Person = { wallet: string; jobs: number };

/**
 * Reads the jobs file: a list of { "wallet": "0x…", "jobs": ["PAUSER", "SUPPORT"] }.
 * `setRoles` REPLACES what a wallet had, so each wallet is there once, with all its
 * jobs. An empty list of jobs takes everything away.
 */
export function readJobs(text: string, never: { deployer: string; safe: string }): Person[] {
  let list: any;
  try {
    list = JSON.parse(text);
  } catch (e: any) {
    throw new Error(`The jobs file is not valid JSON: ${e.message}`);
  }
  if (!Array.isArray(list) || !list.length) {
    throw new Error('The jobs file must be a list of { "wallet": "0x…", "jobs": ["SUPPORT"] }');
  }
  const people: Person[] = [];
  list.forEach((entry, n) => {
    const stop = (why: string): never => {
      throw new Error(`Jobs file, entry ${n + 1}: ${why}`);
    };
    const keys = Object.keys(entry ?? {}).sort();
    if (String(keys) !== "jobs,wallet") stop('it must have "wallet" and "jobs", nothing else');
    const { wallet, jobs } = entry;
    // The mix of upper and lower case is the typing check of an address. All in lower
    // case it has none, and a mistyped wallet would get the job.
    if (!ethers.isAddress(wallet) || ethers.getAddress(wallet) !== wallet) {
      stop(`"${wallet}" is not a wallet address as the wallet shows it (upper and lower case)`);
    }
    if (wallet === ethers.ZeroAddress) stop("the zero address cannot have a job");
    if (wallet === never.deployer) stop("the deploying wallet must have no power");
    if (wallet === never.safe) stop("the Safe can do everything, it needs no job");
    if (people.some((p) => p.wallet === wallet)) stop(`${wallet} is in the file twice`);
    if (!Array.isArray(jobs)) stop('"jobs" must be a list');
    let bits = 0;
    for (const job of jobs) {
      if (!Object.keys(JOBS).includes(job)) {
        stop(`there is no job "${job}". The jobs are ${Object.keys(JOBS).join(", ")}`);
      }
      if (bits & JOBS[job]) stop(`${job} is there twice`);
      bits |= JOBS[job];
    }
    people.push({ wallet, jobs: bits });
  });
  return people;
}

export type FirstBatch = {
  safe: string;
  deployer: string;
  calls: SafeCall[];
  /** What V3 has otherwise, in words. Only when it is not in `calls`. */
  unlikeV3: string[];
  /** What the people who sign should know, although nothing is sent for it. */
  notes: string[];
};

export async function firstBatch(
  provider: Rpc,
  input: {
    integrator: string;
    router: string;
    jobsFile: string;
    /** Copy V3's hold times and maximums although a Router is set. */
    followV3?: boolean;
  } & LogSource
): Promise<FirstBatch> {
  const integrator = ethers.getAddress(input.integrator);
  const router = ethers.getAddress(input.router);
  const power = await whoHasPower(provider, integrator, input);
  if (!power.v4) throw new Error(`${integrator} is not a V4 integrator`);
  const safe = power.superAdmin;
  const deployer = await deployerOf(provider, integrator, power.deployBlock);
  const people = readJobs(input.jobsFile, { deployer, safe });

  const v4 = new ethers.Contract(integrator, ABI, provider);
  const calls: SafeCall[] = [];
  const unlikeV3: string[] = [];
  const notes: string[] = [];
  const add = (name: string, args: (string | number | bigint)[], words: string) =>
    calls.push(safeCall(ABI, integrator, name, args, words));

  // 1. The Router: the only contract that may place, cancel and mark link orders paid.
  const v3: string | undefined = await ask(() => v4.previousIntegrators(0));
  const r = new ethers.Contract(router, ROUTER_ABI, provider);
  const its = await ask(() => r.integrator());
  if (its !== integrator) throw new Error(`The Router ${router} belongs to ${its}`);
  const before = await ask(() => r.previousRouter());
  const v3Router = v3 ? await routerOf(provider, v3) : ethers.ZeroAddress;
  const wanted = await routerBefore(provider, integrator, v3Router, input, router);
  if (before !== wanted) {
    const why =
      wanted === v3Router ? `V3 uses ${wanted}` : `it must continue V4's Router ${wanted}`;
    throw new Error(`The Router ${router} continues ${before}, but ${why}`);
  }
  const relayer = await v4.trustedRelayer();
  if (relayer !== router) {
    const now = relayer === ethers.ZeroAddress ? "none" : relayer;
    add(
      "setTrustedRelayer",
      [router],
      `Payment links go through the Router ${router} (now ${now})`
    );
  }

  // 2. Hold times and maximums, as V3 has them now.
  const copy = relayer === ethers.ZeroAddress || input.followV3;
  const report = (_name: string, _args: unknown, words: string) => unlikeV3.push(words);
  if (v3) await followV3(provider, integrator, v3, input, copy ? add : report, notes);
  else notes.push("There is no previous integrator: hold times and maximums stay as they are.");

  // 3. Jobs.
  for (const { wallet, jobs } of people) {
    const now = Number(await v4.rolesOf(wallet));
    // Then somebody who is not in the jobs file can be missing in `holders` as well.
    if (now !== 0 && !power.holders.some((h) => h.address === wallet)) {
      throw new Error(
        `${wallet} has a job, but no event says so. Set LOGS_RPC to an RPC that serves all past events.`
      );
    }
    if (now !== jobs) {
      add("setRoles", [wallet, jobs], `${wallet}: ${jobNames(jobs)} (now ${jobNames(now)})`);
    }
  }
  for (const h of power.holders) {
    if (people.some((p) => p.wallet === h.address)) continue;
    notes.push(`${h.address} is not in the jobs file and keeps: ${jobNames(h.jobs)}`);
  }
  return { safe, deployer, calls, unlikeV3, notes };
}

/**
 * How p2p.me registered this integrator, in one sentence. A wrong registration is an error: it
 * shows nowhere else until sales arrive, for example without being credited to the merchant.
 * Before the Safe's first batch any registration is one: V4 sells with its start values.
 */
export async function registration(provider: ethers.Provider, integrator: string): Promise<string> {
  const c = new ethers.Contract(integrator, ABI, provider);
  const problems = await registrationProblems(provider, await c.diamond(), integrator);
  if (!problems) {
    return "p2p.me has not registered this integrator yet. That comes after the Safe's batch.";
  }
  if (problems.length) {
    const lines = problems.map((p) => `  - ${p}`).join("\n");
    throw new Error(`p2p.me has to correct the registration before the first payment:\n${lines}`);
  }
  if ((await c.trustedRelayer()) === ethers.ZeroAddress) {
    throw new Error(
      "p2p.me registered this integrator before the Safe's first batch was signed. Until it is, " +
        "the money of a sale is held for only 10 minutes, and no payment link works: sign it now."
    );
  }
  return (
    "p2p.me registered this integrator as it must be: usdcThroughIntegrator is false, the " +
    "cancel callback is on, and proxyImpl is the integrator's own."
  );
}

const usdc = (v: bigint) => `${ethers.formatUnits(v, 6).replace(/\.0$/, "")} USDC`;
const time = (s: bigint) =>
  s % 86_400n === 0n
    ? `${s / 86_400n} days`
    : s % 3_600n === 0n
      ? `${s / 3_600n} hours`
      : s % 60n === 0n
        ? `${s / 60n} minutes`
        : `${s} seconds`;

async function followV3(
  provider: Rpc,
  integrator: string,
  v3: string,
  source: LogSource,
  add: (name: string, args: (string | bigint)[], words: string) => void,
  notes: string[]
) {
  const to = new ethers.Contract(integrator, ABI, provider);
  const from = new ethers.Contract(v3, ABI, provider);
  const settings = ["LockPeriodSet", "PerTxCapSet"];
  const past = await historyOf(provider, v3, ABI, settings, source);
  const own = await historyOf(provider, integrator, ABI, settings, source);
  const set = (e: ethers.LogDescription) => settings.includes(e.name);
  const currencies = new Set<string>([
    ...CURRENCIES.map((c) => ethers.encodeBytes32String(c)),
    ...[...past.events, ...own.events].filter(set).map((e) => e.args[0]),
  ]);
  // The older contracts took any code. V4 refuses such a call, and with it the whole batch.
  for (const c of currencies) {
    if (/^[A-Z]+$/.test(currencyName(c))) continue;
    currencies.delete(c);
    notes.push(
      `V3 has a setting for "${currencyName(c)}". V4 only knows codes of capital letters, so it is NOT copied.`
    );
  }
  /** V4's own value for a currency, 0 when it follows the general rule. */
  const ownValue = (event: string, currency: string): bigint =>
    own.events.filter((e) => e.name === event && e.args[0] === currency).pop()?.args[1] ?? 0n;

  // Below 1 USDC, V3 is closed for new payments in that currency. V4 must not follow that.
  const caps = new Map<string, bigint>();
  const closed: string[] = [];
  for (const c of currencies) {
    const cap: bigint = await from.perTxCap(c);
    if (cap < 1_000_000n) closed.push(currencyName(c));
    else caps.set(c, cap);
  }
  if (closed.length) {
    const where = caps.size ? closed.join(", ") : "every currency";
    notes.push(
      `V3 is closed for new payments in ${where}: its maximum per sale is below 1 USDC. That is NOT copied.`
    );
  }

  // The range comes before the maximums: a maximum outside it is refused.
  const [minDaily, maxDaily, minCap, maxCap]: bigint[] = await to.limitBounds();
  const low = [minCap, ...caps.values()].reduce((a, b) => (b < a ? b : a));
  const high = [maxCap, ...caps.values()].reduce((a, b) => (b > a ? b : a));
  if (low !== minCap || high !== maxCap) {
    add(
      "setLimitBounds",
      [minDaily, maxDaily, low, high],
      `The maximum per sale may be ${usdc(low)} to ${usdc(high)} (now ${usdc(minCap)} to ` +
        `${usdc(maxCap)}), because V3 has such maximums. The range of sales per day stays ` +
        `${minDaily} to ${maxDaily}`
    );
  }

  const hold: bigint = await from.settlementPeriod();
  const holdNow: bigint = await to.settlementPeriod();
  if (hold !== holdNow) {
    const words = `Money from a sale is held for ${time(hold)} (now ${time(holdNow)})`;
    add("setSettlementPeriod", [hold], words);
  }

  for (const c of currencies) {
    const name = currencyName(c);
    const lock: bigint = await from.lockPeriod(c);
    const lockNow: bigint = await to.lockPeriod(c);
    const ownLock = ownValue("LockPeriodSet", c);
    if ((ownLock || holdNow) !== lockNow) {
      throw new Error(`The past events of ${integrator} do not explain its hold time for ${name}`);
    }
    // Without an own value it follows the general hold time, which this batch may change.
    if ((ownLock || hold) !== lock) {
      const same = lock === hold;
      const words = `${name}: held for ${time(lock)}${same ? ", like the others" : ""} (now ${time(lockNow)})`;
      add("setLockPeriod", [c, same ? 0n : lock], words);
    }

    const cap = caps.get(c);
    if (cap === undefined) continue; // V3 is closed there
    const capNow: bigint = await to.perTxCap(c);
    const ownCap = ownValue("PerTxCapSet", c);
    // An own maximum above the range is cut to the range, until the range is widened.
    if (capNow !== cap || (ownCap !== 0n && ownCap !== cap)) {
      add("setPerTxCap", [c, cap], `${name}: at most ${usdc(cap)} per sale (now ${usdc(capNow)})`);
    }
  }

  notes.push(
    `Sales per day are NOT copied: V3 allows ${await from.dailyLimit()}, V4 has ` +
      `${await to.dailyLimit()} and has its own start limit.`
  );
}

/** "INR" for bytes32("INR"), the plain bytes for anything that is not text. */
function currencyName(currency: string): string {
  try {
    return ethers.decodeBytes32String(currency);
  } catch {
    return currency;
  }
}
