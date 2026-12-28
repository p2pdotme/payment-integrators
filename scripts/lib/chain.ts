/** Reading a chain safely: shared by the merchant-terminal scripts. */
import { ethers } from "ethers";

/** A provider that also takes raw JSON-RPC requests, like hardhat's `ethers.provider`. */
export type Rpc = ethers.Provider & { send(method: string, params: any[]): Promise<any> };

/**
 * What went wrong, as text that can be printed. Never print an error itself: the one of a
 * failed request holds the RPC's URL, and most of those URLs hold a key. The short message
 * of ethers leaves the URL out. If one is still in the text, it is cut.
 */
export function errorText(e: any): string {
  const text = String(e?.shortMessage || e?.message || e);
  return text.replace(/(https?|wss?):\/\/[^\s"'`<>]+/gi, "(URL left out)");
}

/**
 * Runs a script to its end. If `main` gives a number, that is the exit code. An error is
 * printed as one line and gives 1.
 *
 * Also an error that gets lost: after sending, hardhat's wallet asks the node for the
 * transaction, and if that fails, nobody gets the error and the script waits for ever. Node.js
 * would then end it and print the error itself, with the RPC's URL in it.
 */
export async function runScript(main: () => Promise<unknown>): Promise<void> {
  const stop = (e: unknown, more = "") => {
    console.error(`STOPPED: ${errorText(e)}${more}`);
    process.exitCode = 1;
  };
  const lost = (e: unknown) => {
    stop(e, "\nA transaction may be on its way. Wait a minute, then start this again.");
    process.stderr.write("", () => process.exit()); // when that line is out
  };
  process.on("unhandledRejection", lost);
  try {
    const code = await main();
    if (typeof code === "number") process.exitCode = code;
  } catch (e) {
    stop(e);
  } finally {
    process.off("unhandledRejection", lost);
  }
}

/** Networks that live on this computer: one confirmation is all there will ever be. */
export const LOCAL_CHAIN_IDS = new Set([1337n, 31337n]);

/**
 * Runs a view call. Returns undefined when the contract does not have that function
 * or refuses the call. A failing network is thrown on: "the RPC is down" must never
 * be read as "this Safe has no modules".
 */
export async function ask<T>(call: () => Promise<T>): Promise<T | undefined> {
  try {
    return await call();
  } catch (e: any) {
    // ethers turns EVERY error answer to a call into CALL_EXCEPTION, a rate limit
    // too. What the node itself said is in `info.error`, so that decides.
    const said = e?.info?.error ?? e;
    const refused =
      said?.code === 3 ||
      /revert/i.test(String(said?.message)) ||
      (e?.code === "BAD_DATA" && /could not decode/i.test(String(e?.message)));
    if (!refused) throw e;
    return undefined;
  }
}

/**
 * Reads until the node agrees, instead of trusting the first answer.
 *
 * A public RPC can answer from a block behind the one that was just mined, so a read
 * right after `wait()` can return the OLD value. The Router script had that on three
 * deployments: it reported a failure for something that had worked. A deploy script
 * that cries wolf is worse than a slow one: the next person deploys again, or starts
 * to ignore its errors.
 */
export async function settle<T>(
  read: () => Promise<T>,
  ok: (value: T) => boolean,
  what: string,
  chainId: bigint
): Promise<T> {
  const tries = LOCAL_CHAIN_IDS.has(chainId) ? 1 : 10;
  for (let i = 1; ; i++) {
    const value = await ask(read); // undefined: this node does not have the contract yet
    if (value !== undefined && ok(value)) return value;
    if (i >= tries) throw new Error(`${what}: the chain says ${String(value)}`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}

/**
 * The number of the newest block. A node that stands still gives no error: it just does not
 * know what came later. So its newest block has to be a young one.
 */
export async function newestBlock(provider: ethers.Provider): Promise<number> {
  const { chainId } = await provider.getNetwork();
  const { number, timestamp } = (await provider.getBlock("latest"))!;
  const minutes = Math.floor((Date.now() / 1000 - timestamp) / 60);
  if (minutes >= 10 && !LOCAL_CHAIN_IDS.has(chainId)) {
    throw new Error(
      `The node's newest block is ${minutes} minutes old, so it misses what came later. ` +
        `Use another node. (Or the clock of this computer is wrong.)`
    );
  }
  return number;
}

/** The code size in bytes that `getCode` returned. */
export const codeSize = (code: string) => (code.length - 2) / 2;

/**
 * Where to read past events from. Free RPC plans cap eth_getLogs hard (some at 10
 * blocks), so events come from LOGS_RPC, else from the chain's public endpoint, else
 * from the network the script runs on.
 */
export async function logsProvider(chainId: bigint, own: ethers.Provider) {
  const url =
    process.env.LOGS_RPC ||
    (chainId === 84532n
      ? "https://sepolia.base.org"
      : chainId === 8453n
        ? "https://mainnet.base.org"
        : "");
  if (!url) return own;
  // One question per request: many public nodes refuse several in one.
  const options = { staticNetwork: true, batchMaxCount: 1 };
  const provider = new ethers.JsonRpcProvider(url, undefined, options);
  const got = (await provider.getNetwork()).chainId;
  if (got !== chainId) {
    throw new Error(`LOGS_RPC answers for chain ${got}, but this run is on chain ${chainId}`);
  }
  return provider;
}

/** The first block in which `address` has code: the block it was deployed in. */
export async function deploymentBlock(provider: ethers.Provider, address: string) {
  let low = 0;
  let high = await provider.getBlockNumber();
  if ((await provider.getCode(address)) === "0x") throw new Error(`No contract at ${address}`);
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((await provider.getCode(address, middle)) !== "0x") high = middle;
    else low = middle + 1;
  }
  return low;
}

/** The wallet that deployed `contract`, read from the transaction that created it. */
export async function deployerOf(provider: Rpc, contract: string, block: number): Promise<string> {
  // Raw JSON: Base blocks also hold a system transaction that ethers' types do not know.
  const found = await provider.send("eth_getBlockByNumber", [ethers.toQuantity(block), true]);
  for (const tx of found?.transactions ?? []) {
    if (tx.to) continue;
    const created = ethers.getCreateAddress({ from: tx.from, nonce: BigInt(tx.nonce) });
    if (created === ethers.getAddress(contract)) return ethers.getAddress(tx.from);
  }
  throw new Error(`Block ${block} has no transaction in which a wallet created ${contract}`);
}

/** All that reading past events asks of a node. */
type EventsNode = Pick<ethers.Provider, "getBlockNumber" | "getLogs">;

/** getLogs over [from, to]. When the RPC refuses the range, it asks for the two halves. */
async function logsOf(
  provider: EventsNode,
  filter: { address: string; topics: string[][] },
  from: number,
  to: number
): Promise<ethers.Log[]> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await provider.getLogs({ ...filter, fromBlock: from, toBlock: to });
    } catch (e) {
      if (to > from) {
        const middle = Math.floor((from + to) / 2);
        return [
          ...(await logsOf(provider, filter, from, middle)),
          ...(await logsOf(provider, filter, middle + 1, to)),
        ];
      }
      if (attempt >= 5) throw e; // one single block still fails: a real error
      await new Promise((r) => setTimeout(r, 500 * attempt)); // rate limit
    }
  }
}

/** Every event of `address` with one of these `events` (names in `iface`), oldest first. */
async function eventsOf(
  provider: EventsNode,
  address: string,
  iface: ethers.Interface,
  events: string[],
  from: number,
  to: number,
  chunk: number
): Promise<ethers.LogDescription[]> {
  const topics = [events.map((name) => iface.getEvent(name)!.topicHash)];
  const ranges: [number, number][] = [];
  for (let start = from; start <= to; start += chunk) {
    ranges.push([start, Math.min(start + chunk - 1, to)]);
  }
  const logs: ethers.Log[] = [];
  // A few requests at a time: public RPCs cap the block range of each.
  for (let i = 0; i < ranges.length; i += 8) {
    const parts = await Promise.all(
      ranges.slice(i, i + 8).map(([a, b]) => logsOf(provider, { address, topics }, a, b))
    );
    logs.push(...parts.flat());
  }
  return logs.map((l) => iface.parseLog(l)!);
}

export type LogSource = {
  /** Where to read events from, if not from the chain's own provider. */
  logs?: EventsNode;
  /** The widest range of blocks per request. */
  chunk?: number;
};

/**
 * Waits until the node for the events has seen block `head`. A node that is behind has no
 * events for the newest blocks and says so with an empty list, not with an error.
 */
async function caughtUp(logs: EventsNode, head: number): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const at = await logs.getBlockNumber();
    if (at >= head) return;
    if (attempt >= 5) {
      throw new Error(
        `The node for the events is at block ${at}, the chain is at ${head}. Try again later, or set LOGS_RPC to another one.`
      );
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/**
 * All `events` of an integrator since it was deployed. `iface` must know the event
 * SuperAdminTransferred: every version sends it while it is being deployed, with the
 * zero address as the one before. A source without that first one is not complete, and
 * that must never be read as "nothing happened". A later one proves nothing: the source
 * may have only the recent events.
 */
export async function historyOf(
  provider: ethers.Provider,
  integrator: string,
  iface: ethers.Interface,
  events: string[],
  source: LogSource
): Promise<{ deployBlock: number; events: ethers.LogDescription[] }> {
  // The scripts' LOG_CHUNK. With 0 or less, reading the events would never end.
  const { chunk = 1000 } = source;
  if (!Number.isSafeInteger(chunk) || chunk < 1) {
    throw new Error("LOG_CHUNK is not a whole number above 0");
  }
  const deployBlock = await deploymentBlock(provider, integrator);
  const head = await newestBlock(provider);
  if (source.logs) await caughtUp(source.logs, head);
  const found = await eventsOf(
    source.logs ?? provider,
    integrator,
    iface,
    [...new Set([...events, "SuperAdminTransferred"])],
    deployBlock,
    head,
    chunk
  );
  const first = (e: ethers.LogDescription) =>
    e.name === "SuperAdminTransferred" && e.args[0] === ethers.ZeroAddress;
  if (!found.some(first)) {
    throw new Error(
      `The past events of ${integrator} are not complete. Set LOGS_RPC to an RPC that serves all of them.`
    );
  }
  return { deployBlock, events: found };
}

/** The Router an integrator obeys. Zero: it has none, or only a relayer wallet (V1). */
export async function routerOf(provider: ethers.Provider, integrator: string): Promise<string> {
  const abi = ["function trustedRelayer() view returns (address)"];
  const c = new ethers.Contract(integrator, abi, provider);
  const address: string | undefined = await ask(() => c.trustedRelayer());
  if (!address || codeSize(await provider.getCode(address)) <= 23) return ethers.ZeroAddress;
  return address;
}

const ROUTER_EVENTS = new ethers.Interface([
  "event TrustedRelayerSet(address indexed relayer)",
  "event SuperAdminTransferred(address indexed previous, address indexed next)",
]);

/**
 * The Router that a V4 Router has to continue (its `previousRouter`), or V3's Router for
 * the first one.
 *
 * Links made on V4 have their wallet in the V4 Router of that time, and a Router asks
 * only the one it continues. So a new Router continues the newest V4 Router the Safe has
 * set. For a `router` that was set before, it is the one set before it.
 */
export async function routerBefore(
  provider: ethers.Provider,
  integrator: string,
  v3Router: string,
  source: LogSource,
  router?: string
): Promise<string> {
  const names = ["TrustedRelayerSet"];
  const { events } = await historyOf(provider, integrator, ROUTER_EVENTS, names, source);
  const set = events
    .filter((e) => e.name === "TrustedRelayerSet" && e.args.relayer !== ethers.ZeroAddress)
    .map((e) => e.args.relayer as string);
  return routerToContinue(set, v3Router, router);
}

/** routerBefore's rule, for every Router the integrator has ever had set, oldest first. */
export function routerToContinue(set: string[], v3Router: string, router?: string): string {
  const routers = [...new Set(set)]; // in the order of their first use
  const at = router === undefined ? -1 : routers.indexOf(ethers.getAddress(router));
  return (at === -1 ? routers[routers.length - 1] : routers[at - 1]) ?? v3Router;
}
