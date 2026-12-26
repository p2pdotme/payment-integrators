/**
 * What the four V4 scripts share: the settings, reading the old contracts, the exit code.
 *
 *   SETUP      the setup file with all addresses (its shape: scripts/lib/switchToV4.ts)
 *   LOGS_RPC   optional: another node for the events, if the normal one refuses long ranges
 *   LOG_CHUNK  optional: blocks per request for events, 2000 if not given
 *
 * Reading takes a while, and everything is read as it was at one block. So the node has to
 * keep older states (an archive node). If it does not, the script stops with an error.
 */
import { ethers } from "hardhat";
import * as fs from "fs";
import type { Provider } from "ethers";
import { newestBlock, runScript } from "./chain";
import { registrationProblems } from "./registration";
import {
  History,
  Net,
  Setup,
  ask,
  checkOldList,
  oldBalances,
  readHistory,
  readSetup,
  routerNow,
} from "./switchToV4";

export type Env = Record<string, string | undefined>;
export type Say = (line: string) => void;
const usdc = (amount: bigint) => `${ethers.formatUnits(amount, 6)} USDC`;

/** Blocks this young can still be replaced by others. */
const YOUNGEST = 20;

export async function start(env: Env): Promise<{ setup: Setup; net: Net }> {
  if (!env.SETUP) throw new Error("SETUP is missing: the path of the setup file");
  const setup = readSetup(fs.readFileSync(env.SETUP, "utf8"));
  const provider: Provider = ethers.provider;
  // One question per request: many nodes refuse several long ranges at once.
  const options = { staticNetwork: true, batchMaxCount: 1 };
  const logs: Provider = env.LOGS_RPC
    ? new ethers.JsonRpcProvider(env.LOGS_RPC, undefined, options)
    : provider;
  for (const node of [provider, logs]) {
    const { chainId } = await node.getNetwork();
    if (chainId !== BigInt(setup.chainId))
      throw new Error(`the node is on chain ${chainId}, the setup file is for ${setup.chainId}`);
  }
  const chunk = Number(env.LOG_CHUNK || 2000);
  if (!Number.isSafeInteger(chunk) || chunk < 1)
    throw new Error("LOG_CHUNK is not a whole number above 0");
  const toBlock = (await newestBlock(provider)) - YOUNGEST;
  return { setup, net: { provider, logs, toBlock, chunk, tries: 5, waitMs: 500 } };
}

/**
 * Says which V4 this is about, reads all old contracts, and says how much was read. It stops if
 *
 *   V4 does not copy from exactly the old contracts in the setup file,
 *   V4 obeys another Router than the one there, or none although p2p.me registered V4,
 *   p2p.me did not register V4 the right way. Only with `mayBeUnregistered` it goes on if
 *   p2p.me has not registered V4 at all yet, and says so,
 *   the money of the shops it found is not what the old contract owes: a shop is missing.
 */
export async function readOldContracts(
  net: Net,
  setup: Setup,
  say: Say,
  { mayBeUnregistered = false } = {}
): Promise<History[]> {
  await checkOldList(net, setup);
  // As it is now, not as of `toBlock`: p2p.me may have changed it a moment ago.
  const problems = await ask(net, "V4's registration at p2p.me", () =>
    registrationProblems(net.provider, setup.diamond, setup.v4.integrator)
  );
  if (problems === null) {
    if (!mayBeUnregistered) throw new Error("p2p.me has not registered V4 yet: that comes first");
    say("p2p.me has not registered V4 yet. This list can be made before that.");
  } else if (problems.length > 0) {
    throw new Error(["p2p.me registered V4 with wrong values:", ...problems].join("\n  "));
  }
  const router = await routerNow(net, setup);
  if (router === ethers.ZeroAddress) {
    if (problems !== null)
      throw new Error(
        "p2p.me registered V4 before the Safe's first batch was signed. Until it is, V4 holds the money of a sale for only 10 minutes, and no payment link works: sign it now (scripts/v4-safe-setup.ts)"
      );
  } else if (router !== setup.v4.router) {
    throw new Error(`V4 obeys the Router ${router}, the setup file has ${setup.v4.router}`);
  }

  say(`V4 is ${setup.v4.integrator} on chain ${setup.chainId}, as the setup file says`);
  say(`Read as of block ${net.toBlock}. What happened in the last minute is not in it`);
  const histories: History[] = [];
  for (const contract of setup.old) {
    say(`${contract.name}: reading blocks ${contract.fromBlock} to ${net.toBlock}`);
    const h = await readHistory(net, contract, setup.diamond);
    say(
      `  ${h.requests} requests without a gap, ${h.events} events: ${h.shops.length} shops, ` +
        `${h.orders} orders (${h.linkOrders} through a link, ${h.linkOrdersPaid} of those paid), ` +
        `${h.cancelled + h.cancelledSilently} cancelled (${h.cancelledSilently} only p2p.me knew)`
    );
    if (h.counterNotChecked > 0)
      say(`  ${h.counterNotChecked} shops: the contract keeps no day, counter not checked`);
    histories.push(h);
  }
  // A node can leave out a shop with everything it did, and then all other events still agree.
  // But the contract knows how much it owes all shops together. (A missing shop without money
  // there stays unseen. V4 copies it at its first action, but with the start limit.)
  for (const { name, shops, total, owed } of await oldBalances(net, histories)) {
    if (total !== owed)
      throw new Error(
        `${name} owes its shops ${usdc(owed)}, but the shops we found have ${usdc(total)}. The node left out at least one shop: try another one (LOGS_RPC)`
      );
    say(`${name}: ${usdc(total)} of ${shops} shops is still there, as the contract itself says`);
  }
  return histories;
}

/** Runs a script with the real settings and the real screen. Its number is the exit code. */
export const run = (main: (env: Env, say: Say) => Promise<number>): Promise<void> =>
  runScript(() => main(process.env, (line) => console.log(line)));
