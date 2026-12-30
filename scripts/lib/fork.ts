/**
 * What the fork-*.ts scripts share. A fork is a LOCAL copy of a real chain:
 *
 *   npx hardhat node --port 8546 --fork <RPC of the chain>
 *
 * The scripts deploy V4 on that copy the way deploy-merchant-terminal.ts does, under a
 * REAL Safe (2 of 4) made with the Safe team's own contracts, and with the full check.
 */
import { artifacts, ethers, network } from "hardhat";
import { routerOf, type LogSource } from "./chain";
import { deployMerchantTerminal } from "./deployTerminal";

export const BASE = 8453;
export const BASE_SEPOLIA = 84532;

/** Stops unless this is a local copy of `chain`. Nothing here may reach a live network. */
export async function requireFork(chain: number) {
  if (network.name !== "fork") throw new Error("Only with --network fork, never on a live network");
  const node: any = await network.provider.send("hardhat_metadata", []);
  const copied = Number(node?.forkedNetwork?.chainId);
  if (copied !== chain) throw new Error(`This needs a local copy of chain ${chain}, not ${copied}`);
  await network.provider.send("evm_mine", []); // a copy needs one block of its own before calls
}

/**
 * Where to read past events. Those of the old contracts lie millions of blocks back, and
 * the RPC of the copy may take only a few blocks per request. So LOGS_RPC can name another
 * one of the same chain, and LOG_CHUNK how many blocks it takes (1000 if not given). What
 * happened after the copy was made only the copy knows.
 */
export async function pastEvents(): Promise<LogSource> {
  return (source ??= await findSource());
}
let source: LogSource | undefined;

async function findSource(): Promise<LogSource> {
  const chunk = process.env.LOG_CHUNK ? Number(process.env.LOG_CHUNK) : undefined;
  if (!process.env.LOGS_RPC) return { chunk };
  const { forkedNetwork }: any = await network.provider.send("hardhat_metadata", []);
  const last = Number(forkedNetwork.forkBlockNumber);
  // One call per request: public RPCs refuse several in one.
  const chain = new ethers.JsonRpcProvider(process.env.LOGS_RPC, undefined, { batchMaxCount: 1 });
  const got = Number((await chain.getNetwork()).chainId);
  if (got !== Number(forkedNetwork.chainId)) throw new Error(`LOGS_RPC answers for chain ${got}`);
  // It has to know all that was copied. What came after that, the copy itself knows.
  const getBlockNumber = async () => {
    const at = await chain.getBlockNumber();
    return at < last ? at : ethers.provider.getBlockNumber();
  };
  const getLogs = async (f: any) => [
    ...(f.fromBlock <= last
      ? await chain.getLogs({ ...f, toBlock: Math.min(f.toBlock, last) })
      : []),
    ...(f.toBlock > last
      ? await ethers.provider.getLogs({ ...f, fromBlock: Math.max(f.fromBlock, last + 1) })
      : []),
  ];
  return { logs: { getBlockNumber, getLogs }, chunk };
}

/** Values that belong to real people or shops come from the environment, never from here. */
export function fromEnv(name: string, what: string): string[] {
  const list = (process.env[name] || "").split(",").map((s) => s.trim());
  const wrong = list.filter((a) => !ethers.isAddress(a));
  if (wrong.length) throw new Error(`Set ${name} (comma-separated): ${what}`);
  return list.map((a) => ethers.getAddress(a));
}

/** Acts as any address of the copied chain. */
export async function as(address: string) {
  await network.provider.send("hardhat_impersonateAccount", [address]);
  await network.provider.send("hardhat_setBalance", [address, "0x56BC75E2D63100000"]);
  return ethers.getSigner(address);
}

export const tx = async (sent: Promise<any>) => (await sent).wait();

let passed = 0;
export const checksPassed = () => passed;
/** Stops the script at the first thing that is not as it should be. */
export function check(ok: boolean, what: string) {
  if (!ok) throw new Error(`FAILED: ${what}`);
  passed++;
  console.log(`  ok  ${what}`);
}

/** The name of a refusal, wherever this kind of provider put the answer. */
async function errorName(e: any): Promise<string> {
  // The revert data sits at a different depth per provider and kind of error.
  const find = (v: any, depth = 0): string | undefined => {
    if (typeof v === "string") return /^0x[0-9a-f]{8}/i.test(v) ? v : undefined;
    if (!v || typeof v !== "object" || depth > 4) return undefined;
    for (const key of ["data", "error", "info", "cause"]) {
      const data = find(v[key], depth + 1);
      if (data) return data;
    }
    return undefined;
  };
  const data = find(e);
  return data ? nameOf(data) : (e?.shortMessage ?? String(e?.message ?? e).slice(0, 120));
}

/**
 * Our own error's name, else the first bytes of what `whose` answer was. The proxy wraps
 * what the Diamond says, and that can be our own error again: the Diamond asks the
 * integrator (validateOrder) before it accepts an order.
 */
async function nameOf(data: string, whose = "unknown"): Promise<string> {
  if (data.length < 10) return `${whose}, without a reason`;
  for (const name of ["MerchantTerminalIntegrator", "LinkRouter", "UserProxy"]) {
    const { abi } = await artifacts.readArtifact(name);
    const error = new ethers.Interface(abi).parseError(data);
    if (error?.name === "CallFailed") return nameOf(error.args[0], "the Diamond's");
    if (error?.name === "Error") return error.args[0]; // plain text, like the Safe's "GS020"
    if (error) return error.name;
  }
  return `${whose} ${data.slice(0, 10)}`;
}

/** `send` must be refused, and with exactly this error when one is given. Returns its name. */
export async function refused(send: () => Promise<any>, what: string, error?: string) {
  let reason: string;
  try {
    await (await send())?.wait?.();
  } catch (e) {
    reason = await errorName(e);
    check(!error || reason === error, `${what}: refused (${reason})`);
    return reason;
  }
  throw new Error(`FAILED: ${what}: it went through`);
}

const SAFE_FACTORY = "0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67"; // Safe 1.4.1
const SAFE_L2 = "0x29fcB43b46531BcA003ddC8FCB67FFE91900C762";
const SAFE_FALLBACK = "0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99";
const SAFE = new ethers.Interface([
  "function setup(address[],uint256,address,bytes,address,address,uint256,address)",
  "function getTransactionHash(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,uint256) view returns (bytes32)",
  "function nonce() view returns (uint256)",
  "function approveHash(bytes32)",
  "function execTransaction(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,bytes) payable returns (bool)",
]);
const ZERO = ethers.ZeroAddress;

/** A new real Safe: `owners`, two signatures. */
async function newSafe(owners: any[]): Promise<string> {
  const factory: any = new ethers.Contract(
    SAFE_FACTORY,
    [
      "function createProxyWithNonce(address,bytes,uint256) returns (address)",
      "event ProxyCreation(address indexed proxy, address singleton)",
    ],
    owners[0]
  );
  const setup = SAFE.encodeFunctionData("setup", [
    owners.map((o) => o.address),
    ...[2, ZERO, "0x", SAFE_FALLBACK, ZERO, 0, ZERO],
  ]);
  const receipt = await tx(factory.createProxyWithNonce(SAFE_L2, setup, Date.now()));
  for (const log of receipt.logs) {
    const event = factory.interface.parseLog(log);
    if (event?.name === "ProxyCreation") return event.args.proxy;
  }
  throw new Error("The Safe factory did not make a Safe");
}

/** The Safe `address` carries out `calls`, one by one, each signed by two `owners`. */
export async function bySafe(
  address: string,
  owners: any[],
  calls: { to: string; data: string }[]
) {
  const safe: any = new ethers.Contract(address, SAFE, ethers.provider);
  const two = owners.slice(0, 2).sort((a, b) => (BigInt(a.address) < BigInt(b.address) ? -1 : 1));
  for (const { to, data } of calls) {
    const parts = [to, 0, data, 0, 0, 0, 0, ZERO, ZERO];
    const hash = await safe.getTransactionHash(...parts, await safe.nonce());
    for (const o of two) await tx(safe.connect(o).approveHash(hash));
    const signatures = ethers.concat(
      two.map((o) => ethers.concat([ethers.zeroPadValue(o.address, 32), ethers.ZeroHash, "0x01"]))
    );
    await tx(safe.connect(two[0]).execTransaction(...parts, signatures));
  }
}

/** Deploys V4 on the copy. `safeCalls(name, args)` is a call by the Safe, with two signatures. */
export async function deployV4(chain: { diamond: string; usdc: string; previous: string[] }) {
  const owners = (await ethers.getSigners()).slice(-4);
  const safe = await newSafe(owners);
  // A new wallet: the well-known test wallets have a long history on real chains.
  const wallet = ethers.Wallet.createRandom().connect(ethers.provider as any);
  await network.provider.send("hardhat_setBalance", [wallet.address, "0x56BC75E2D63100000"]);
  const previousRouter = chain.previous.length
    ? await routerOf(ethers.provider, chain.previous[0])
    : ZERO;
  const d = await deployMerchantTerminal(wallet, {
    ...chain,
    safe,
    owners: owners.map((o) => o.address),
    previousRouter,
    ...(await pastEvents()),
  });
  const integrator: any = await ethers.getContractAt("MerchantTerminalIntegrator", d.integrator);
  const router: any = await ethers.getContractAt("LinkRouter", d.router);
  const safeCalls = (name: string, args: unknown[]) =>
    bySafe(safe, owners, [
      { to: d.integrator, data: integrator.interface.encodeFunctionData(name, args) },
    ]);
  return { ...d, safe, owners, deployer: wallet, integrator, router, safeCalls };
}
