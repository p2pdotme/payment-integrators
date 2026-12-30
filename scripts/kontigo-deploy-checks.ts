import { artifacts, ethers } from "hardhat";
import { checkMultisig } from "./lib/superAdmin";
import { logsProviderFor } from "./lib/copyRoles";

/**
 * Checks for scripts/deploy-kontigo.ts, kept apart so they are tested
 * (test/kontigo-deploy-checks.test.ts). Every configuration value is validated by
 * the parsers and `preflight` before the first transaction, and `checkDeployed`
 * compares the code, every immutable, the configuration and the roles after the
 * Safe owns the integrator. The Safe policy is checked against the latest state.
 */

/** Base mainnet (8453) addresses, the same as scripts/deploy-hype-house.ts. The env
 *  cannot override them on mainnet. */
export const BASE_MAINNET = {
  chainId: 8453,
  diamond: "0x4cad6eC90e65baBec9335cAd728DDC610c316368",
  usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
};
export const BASE_USDC = BASE_MAINNET.usdc;
/** IntegratorConfig on the deployed Diamond revision: exactly 5 words (checked on Base). */
const CONFIG_BYTES = 5 * 32;
const INTEGRATOR_ARTIFACT =
  "contracts/integrators/kontigo/KontigoRampIntegrator.sol:KontigoRampIntegrator";
const USER_PROXY_ARTIFACT = "contracts/base/UserProxy.sol:UserProxy";

export interface DeployExpectation {
  diamond: string;
  usdc: string;
  ownerSafe: string;
  safeSigners: string[];
  safeThreshold: number;
  confirmedSepolia?: string;
  operator: string;
  circles: bigint[];
  perTxCeiling: bigint;
  perUserDayCeiling: bigint;
  globalDayCeiling: bigint;
  perTx: bigint;
  perUserDay: bigint;
  globalDay: bigint;
  buys: number;
}

export interface CheckOptions {
  chainId: number;
  /** The transaction that created the integrator (printed by the deploy summary). */
  deployTx: string;
  /** Before P2P.me whitelists it, an all-zero (unregistered) config is a warning. */
  preWhitelist: boolean;
}

export type RunMode =
  | { mode: "dry" }
  | { mode: "deploy" }
  | { mode: "check"; address: string; deployTx: string; preWhitelist: boolean };

/** A boolean env flag: "1" or "true" (any case) is on; unset, "0" or "false" is off;
 *  anything else stops the script. */
export function parseFlag(name: string, raw: string | undefined): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "1" || v === "true") return true;
  if (v === "" || v === "0" || v === "false") return false;
  throw new Error(`${name} must be 1, true, 0, false or unset, got "${raw}"`);
}

/** CIRCLE_IDS: comma-separated decimal ids in [1, 2^256 - 1], no empty entry, no repeats. */
export function parseCircles(raw: string): bigint[] {
  if (!raw.trim()) throw new Error("CIRCLE_IDS is required (comma-separated)");
  const ids = raw.split(",").map((entry) => {
    const c = entry.trim();
    if (!/^\d+$/.test(c)) throw new Error(`CIRCLE_IDS: "${c}" is not a decimal id`);
    const id = BigInt(c);
    if (id < 1n || id > ethers.MaxUint256) throw new Error(`CIRCLE_IDS: ${c} is out of range`);
    return id;
  });
  if (new Set(ids).size !== ids.length) throw new Error("CIRCLE_IDS has a repeated id");
  return ids;
}

/** A positive whole-USDC amount (6 decimals) that fits a uint256. */
export function parseUsdc(name: string, raw: string): bigint {
  if (!raw) throw new Error(`${name} is required`);
  const v = ethers.parseUnits(raw, 6);
  if (v <= 0n) throw new Error(`${name} must be > 0`);
  if (v > ethers.MaxUint256) throw new Error(`${name} does not fit a uint256`);
  return v;
}

/** The Safe can lower the initial BUY limits. Higher ceilings are for future operation. */
export function pilotCap(
  name: "PER_TX_CAP_USDC" | "PER_USER_DAY_CAP_USDC",
  raw: string | bigint,
  ceiling: bigint
): bigint {
  const limit = 5_000_000n;
  const maximum = ceiling < limit ? ceiling : limit;
  const value = typeof raw === "bigint" ? raw : parseUsdc(name, raw);
  if (value <= 0n) throw new Error(`${name} must be > 0`);
  if (value > maximum) throw new Error(`${name} exceeds the pilot limit or its ceiling`);
  return value;
}

/**
 * What the script does, chosen explicitly: DRY_RUN=1, DEPLOY=1, or CHECK_INTEGRATOR
 * (with DEPLOY_TX). Exactly one, or it stops, so a misspelled variable never turns
 * into a deployment. PRE_WHITELIST and DEPLOY_TX are only valid with CHECK_INTEGRATOR;
 * CHECK_INTEGRATOR set but empty (an unset shell variable) stops.
 */
export function runMode(env: Record<string, string | undefined>): RunMode {
  const dry = parseFlag("DRY_RUN", env.DRY_RUN);
  const deploy = parseFlag("DEPLOY", env.DEPLOY);
  if (env.CHECK_INTEGRATOR !== undefined) {
    if (dry || deploy)
      throw new Error("CHECK_INTEGRATOR cannot be combined with DRY_RUN or DEPLOY");
    const address = env.CHECK_INTEGRATOR.trim();
    if (!ethers.isAddress(address))
      throw new Error(`CHECK_INTEGRATOR is set but not an address: "${env.CHECK_INTEGRATOR}"`);
    const deployTx = (env.DEPLOY_TX ?? "").trim();
    if (!ethers.isHexString(deployTx, 32))
      throw new Error("CHECK_INTEGRATOR needs DEPLOY_TX, the deployment transaction hash");
    return {
      mode: "check",
      address: ethers.getAddress(address),
      deployTx,
      preWhitelist: parseFlag("PRE_WHITELIST", env.PRE_WHITELIST),
    };
  }
  if (env.PRE_WHITELIST !== undefined || env.DEPLOY_TX !== undefined)
    throw new Error("PRE_WHITELIST and DEPLOY_TX are only valid with CHECK_INTEGRATOR");
  if (dry === deploy) throw new Error("Set exactly one of DRY_RUN=1 or DEPLOY=1");
  return { mode: dry ? "dry" : "deploy" };
}

const bool = (name: string, word: bigint): boolean => {
  if (word > 1n) throw new Error(`Diamond config: ${name} word is ${word}, not a boolean`);
  return word === 1n;
};

/** Reads IntegratorConfig raw: word 0 isActive, word 1 usdcThroughIntegrator,
 *  word 2 cancelCallbackEnabled, word 4 proxyImpl. Throws when the Diamond does not
 *  answer, answers another revision (not exactly 5 words) or a word that is not
 *  a boolean or an address where one is expected. */
export async function readConfig(diamond: string, integrator: string, blockTag?: number) {
  const data =
    "0x" +
    ethers.id("getIntegratorConfig(address)").slice(2, 10) +
    integrator.slice(2).toLowerCase().padStart(64, "0");
  let out: string;
  try {
    out = await ethers.provider.call({ to: diamond, data, blockTag });
  } catch (error) {
    throw new Error(`Diamond ${diamond} did not answer getIntegratorConfig: ${error}`);
  }
  if (out.length !== 2 + CONFIG_BYTES * 2) {
    throw new Error(
      `Diamond ${diamond} getIntegratorConfig returned ${(out.length - 2) / 2} bytes, ` +
        `expected ${CONFIG_BYTES} (unknown revision)`
    );
  }
  const words = (out.slice(2).match(/.{64}/g) as string[]).map((w) => BigInt("0x" + w));
  if (words[4] >> 160n !== 0n) throw new Error("Diamond config: proxyImpl word is not an address");
  return {
    /** No entry for this integrator: every word is zero (the Diamond before whitelisting). */
    empty: words.every((w) => w === 0n),
    isActive: bool("isActive", words[0]),
    usdcThroughIntegrator: bool("usdcThroughIntegrator", words[1]),
    cancelCallbackEnabled: bool("cancelCallbackEnabled", words[2]),
    proxyImpl: ethers.getAddress("0x" + words[4].toString(16).padStart(40, "0")),
  };
}

/** The integrator refuses orders at or below this Diamond value, and every order when it
 *  cannot read it, so a deployment needs an answer and a cap above it. */
async function checkSmallOrderThreshold(
  want: Pick<DeployExpectation, "diamond" | "perTx">,
  blockTag?: number
): Promise<void> {
  const diamond = new ethers.Contract(
    want.diamond,
    ["function getSmallOrderThreshold(bytes32) view returns (uint256)"],
    ethers.provider
  );
  let threshold: bigint;
  try {
    threshold = await diamond.getSmallOrderThreshold(ethers.encodeBytes32String("VEN"), {
      blockTag,
    });
  } catch (error) {
    throw new Error(`Diamond ${want.diamond} did not answer getSmallOrderThreshold: ${error}`);
  }
  if (want.perTx <= threshold)
    throw new Error(
      `PER_TX_CAP_USDC must be above the Diamond's small-order threshold of ` +
        `${ethers.formatUnits(threshold, 6)} USDC`
    );
}

export function assertNetwork(name: string, chainId: number): void {
  const expected = name === "base" ? 8453 : name === "baseSepolia" ? 84532 : undefined;
  if (!expected) throw new Error(`Unsupported network ${name}`);
  if (chainId !== expected)
    throw new Error(`${name} requires chainId ${expected}, RPC returned ${chainId}`);
}

export async function checkOwnerSafe(want: DeployExpectation, chainId: number): Promise<void> {
  if (!want.ownerSafe) {
    if (chainId === BASE_MAINNET.chainId) throw new Error("OWNER_SAFE is required on Base mainnet");
    return;
  }
  const safe = await checkMultisig(ethers.provider, want.ownerSafe, { chainId: BigInt(chainId) });
  if (!want.safeSigners?.length || want.safeSigners.some((s) => !ethers.isAddress(s)))
    throw new Error("OWNER_SAFE_SIGNERS must list the approved Safe signer addresses");
  const signers = want.safeSigners.map((s) => ethers.getAddress(s)).sort();
  if (
    safe.threshold !== want.safeThreshold ||
    safe.threshold > signers.length ||
    signers.includes(ethers.ZeroAddress) ||
    new Set(signers).size !== signers.length ||
    safe.owners.sort().join(",") !== signers.join(",")
  ) {
    throw new Error("OWNER_SAFE differs from the approved Safe signers or threshold");
  }
}

/** The deployer owns the contract until the Safe accepts it, and the contract refuses an owner
 *  as operator: `setOperator` would fail with the contract already created. */
export function checkDeployer(
  deployer: string | undefined,
  want: Pick<DeployExpectation, "operator">,
  dryRun: boolean
): void {
  if (!deployer) {
    if (dryRun) return;
    throw new Error("No deployer account: set DEPLOYER_PRIVATE_KEY or MNEMONIC_KEY");
  }
  if (deployer.toLowerCase() === want.operator.toLowerCase())
    throw new Error("OPERATOR_ADDRESS is the deployer, which owns the contract until the handoff");
}

/** The deployed Diamond has no canonical token getter, so Sepolia needs an independently
 *  confirmed tuple. */
async function checkPilot(want: DeployExpectation, chainId: number): Promise<void> {
  if (want.circles.length !== 1 || want.circles[0] !== 7n)
    throw new Error("The VEN pilot requires only circle 7");
  if (want.buys !== 1) throw new Error("The pilot requires one open BUY per wallet");
  pilotCap("PER_TX_CAP_USDC", want.perTx, want.perTxCeiling);
  pilotCap("PER_USER_DAY_CAP_USDC", want.perUserDay, want.perUserDayCeiling);
  if (
    want.perTx > want.perUserDay ||
    want.globalDay <= 0n ||
    want.globalDay > want.globalDayCeiling
  )
    throw new Error("Invalid pilot caps");
  if (want.operator.toLowerCase() === want.ownerSafe.toLowerCase())
    throw new Error("OPERATOR_ADDRESS is the Safe: the contract refuses its owner as operator");
  await checkOwnerSafe(want, chainId);
  if (chainId !== 84532) return;
  const expected = want.confirmedSepolia?.split(",").map((s) => ethers.getAddress(s.trim()));
  const configured = [want.diamond, want.usdc].map((s) => ethers.getAddress(s));
  if (expected?.join(",") !== configured.join(","))
    throw new Error("Sepolia settings must match P2PME_SEPOLIA_DEPLOYMENT (Diamond,token)");
}

/** The integrator refuses every order when it cannot read P2P.me's user blacklist, so a
 *  deployment needs a Diamond that reports a ReputationManager and one that answers.
 *  Returns its address. */
export async function checkBlacklist(diamond: string, blockTag?: number): Promise<string> {
  const read = (to: string, signature: string) =>
    new ethers.Contract(to, [`function ${signature}`], ethers.provider);
  try {
    const manager: string = await read(
      diamond,
      "getReputationManager() view returns (address)"
    ).getReputationManager({ blockTag });
    await read(
      manager,
      "rmusers(address) view returns (tuple(uint256 points,uint256 votes,bool isBlacklisted))"
    ).rmusers(diamond, { blockTag });
    return manager;
  } catch (error) {
    throw new Error(`Diamond ${diamond} does not lead to a readable user blacklist: ${error}`);
  }
}

/** Base mainnet values the env must not be able to change. */
function mainnetRules(
  chainId: number,
  want: Pick<DeployExpectation, "diamond" | "usdc">
): string[] {
  if (chainId !== BASE_MAINNET.chainId) return [];
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const failures: string[] = [];
  if (!same(want.diamond, BASE_MAINNET.diamond))
    failures.push(`Diamond ${want.diamond} is not P2P.me's Base Diamond ${BASE_MAINNET.diamond}`);
  if (!same(want.usdc, BASE_MAINNET.usdc))
    failures.push(`USDC ${want.usdc} is not the canonical Base USDC ${BASE_MAINNET.usdc}`);
  return failures;
}

/** Everything a deployment depends on, read before any transaction is sent. */
export async function preflight(want: DeployExpectation, chainId: number): Promise<void> {
  const rules = mainnetRules(chainId, want);
  if (rules.length) throw new Error(rules.join("; "));
  await checkPilot(want, chainId);
  if ((await ethers.provider.getCode(want.diamond)) === "0x") {
    throw new Error(`No code at DIAMOND_ADDRESS ${want.diamond}`);
  }
  await readConfig(want.diamond, ethers.ZeroAddress);
  await checkBlacklist(want.diamond);
  await checkSmallOrderThreshold(want);
  if ((await ethers.provider.getCode(want.usdc)) === "0x") {
    throw new Error(`No code at USDC_ADDRESS ${want.usdc}`);
  }
  const token = new ethers.Contract(
    want.usdc,
    ["function decimals() view returns (uint8)"],
    ethers.provider
  );
  const decimals = await token.decimals().catch(() => null);
  if (decimals === null || Number(decimals) !== 6) {
    throw new Error(`USDC_ADDRESS ${want.usdc} does not report 6 decimals`);
  }
}

/** Names of every immutable declaration in a build, by AST id. */
function immutableNames(info: any): Map<string, string> {
  const names = new Map<string, string>();
  const walk = (node: any) => {
    if (!node || typeof node !== "object") return;
    if (node.nodeType === "VariableDeclaration" && node.mutability === "immutable")
      names.set(String(node.id), node.name);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === "object") walk(value);
    }
  };
  for (const source of Object.values(info.output.sources) as any[]) walk(source.ast);
  return names;
}

/**
 * Whether the code at `address` is exactly this build of `artifact`: every byte
 * outside the immutables equal (metadata included, so CHECK runs from the same
 * commit that deployed), every reference to one immutable holding the same value,
 * and each immutable equal to `expected[name]` (32-byte hex). An immutable without
 * an expected value is a failure, so a new one cannot slip through unchecked.
 * `expected = null` checks only the bytes and the reference consistency.
 * Returns the mismatches, empty when it matches.
 */
export async function codeMismatches(
  address: string,
  artifact: string,
  expected: Record<string, string> | null,
  blockTag?: number
): Promise<string[]> {
  const info = await artifacts.getBuildInfo(artifact);
  if (!info) throw new Error(`No build info for ${artifact}: compile first`);
  const [source, name] = artifact.split(":");
  const deployed = (info.output.contracts[source][name] as any).evm.deployedBytecode;
  const want = Buffer.from(deployed.object, "hex");
  const got = Buffer.from((await ethers.provider.getCode(address, blockTag)).slice(2), "hex");
  if (got.length !== want.length) return [`${name}: runtime code is not this build (length)`];
  const failures: string[] = [];
  const names = immutableNames(info);
  for (const [id, refs] of Object.entries(deployed.immutableReferences ?? {}) as [
    string,
    any[],
  ][]) {
    const label = names.get(id) ?? `immutable #${id}`;
    const values = new Set(
      refs.map(({ start, length }) => "0x" + got.subarray(start, start + length).toString("hex"))
    );
    if (values.size !== 1) failures.push(`${name}: ${label} differs between its references`);
    const value = [...values][0];
    const expect = expected?.[label];
    if (expected === null) {
      // structure only: bytes outside the immutables, and consistent references
    } else if (expect === undefined)
      failures.push(`${name}: no expected value for immutable ${label}`);
    else if (value !== expect.toLowerCase())
      failures.push(`${name}: immutable ${label} is ${value}, expected ${expect.toLowerCase()}`);
    for (const { start, length } of refs) {
      want.fill(0, start, start + length);
      got.fill(0, start, start + length);
    }
  }
  if (!got.equals(want)) failures.push(`${name}: runtime code is not this build`);
  return failures;
}

const word = (v: bigint | number | string | boolean) =>
  typeof v === "string" && v.startsWith("0x") && v.length === 42
    ? ethers.zeroPadValue(v.toLowerCase(), 32)
    : ethers.toBeHex(BigInt(v as any), 32);

/** OpenZeppelin ShortString: the bytes left-aligned, the length in the last byte. */
const shortString = (s: string) => {
  const bytes = ethers.toUtf8Bytes(s);
  const out = new Uint8Array(32);
  out.set(bytes);
  out[31] = bytes.length;
  return ethers.hexlify(out);
};

/** Every immutable of KontigoRampIntegrator, from the expectation and the chain. */
function integratorImmutables(
  address: string,
  chainId: number,
  want: DeployExpectation,
  proxyImpl: string
): Record<string, string> {
  const domain = {
    name: "KontigoRampIntegrator",
    version: "1",
    chainId,
    verifyingContract: address,
  };
  return {
    diamond: word(want.diamond),
    usdc: word(want.usdc),
    proxyImpl: word(proxyImpl),
    perTxCeiling: word(want.perTxCeiling),
    perUserDayCeiling: word(want.perUserDayCeiling),
    globalDayCeiling: word(want.globalDayCeiling),
    _cachedDomainSeparator: ethers.TypedDataEncoder.hashDomain(domain),
    _cachedChainId: word(chainId),
    _cachedThis: word(address),
    _hashedName: ethers.id(domain.name),
    _hashedVersion: ethers.id(domain.version),
    _name: shortString(domain.name),
    _version: shortString(domain.version),
  };
}

/** getLogs over [from, to], splitting the range on a range or size error and
 *  retrying a single failing block (same approach as scripts/lib/copyRoles.ts). */
async function getLogsAdaptive(
  provider: any,
  filter: { address: string; topics: string[] },
  from: number,
  to: number
): Promise<any[]> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await provider.getLogs({ ...filter, fromBlock: from, toBlock: to });
    } catch (e) {
      if (to > from) {
        const mid = Math.floor((from + to) / 2);
        return [
          ...(await getLogsAdaptive(provider, filter, from, mid)),
          ...(await getLogsAdaptive(provider, filter, mid + 1, to)),
        ];
      }
      if (attempt >= 4) throw e;
      await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
    }
  }
}

/** Enabled members of a role or list at `head`: every key its set event ever named since
 *  deployment, kept if the mapping says it is enabled at `head`. */
async function enabledAt(
  integrator: any,
  event: "OperatorSet" | "CircleSet" | "VerifiedSet",
  fromBlock: number,
  head: number,
  isEnabled: (key: any) => Promise<boolean>
): Promise<string[]> {
  const fragment = integrator.interface.getEvent(event);
  // The logs endpoint must be on the connected chain and have reached `head`, or an
  // event it has not seen (or another chain's) would hide an enabled role.
  const connected = (await ethers.provider.getNetwork()).chainId;
  const logsProvider = logsProviderFor(connected, ethers.provider);
  const logsChain = BigInt(await (logsProvider as any).send("eth_chainId", []));
  if (logsChain !== connected)
    throw new Error(`logs endpoint is on chain ${logsChain}, connected chain is ${connected}`);
  if ((await logsProvider.getBlockNumber()) < head)
    throw new Error(`logs endpoint has not reached block ${head} yet: run the check again`);
  // Same history, not just the same chain id and height (a fork would pass both).
  const [mine, theirs] = await Promise.all([
    ethers.provider.getBlock(head),
    logsProvider.getBlock(head),
  ]);
  if (!mine?.hash || mine.hash !== theirs?.hash)
    throw new Error(`logs endpoint has another block ${head} than the connected RPC`);
  const logs = await getLogsAdaptive(
    logsProvider,
    { address: await integrator.getAddress(), topics: [fragment.topicHash] },
    fromBlock,
    head
  );
  const seen = new Set<string>();
  for (const log of logs)
    seen.add(String(integrator.interface.parseLog(log).args[0]).toLowerCase());
  const enabled: string[] = [];
  for (const key of seen) {
    if (await isEnabled(event === "CircleSet" ? BigInt(key) : key)) enabled.push(key);
  }
  return enabled.sort();
}

/** Read-only post-deploy check, every read at one block: the code is this build with
 *  every immutable as expected, the UserProxy implementation is the canonical one,
 *  every cap, role and pause flag is the expected one, the Safe owns the integrator,
 *  and the Diamond's config for it is the one the whitelist request asked for. */
export async function checkDeployed(
  address: string,
  want: DeployExpectation,
  opts: CheckOptions
): Promise<{ failures: string[]; warnings: string[] }> {
  const warnings: string[] = [];
  if (!want.ownerSafe) return { failures: ["CHECK_INTEGRATOR needs OWNER_SAFE"], warnings };
  const head = await ethers.provider.getBlockNumber();
  const at = { blockTag: head };
  if ((await ethers.provider.getCode(address, head)) === "0x")
    return { failures: [`No code at ${address}`], warnings };
  const integrator = await ethers.getContractAt("KontigoRampIntegrator", address);
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const failures: string[] = mainnetRules(opts.chainId, want);
  try {
    await checkPilot(want, opts.chainId);
    await checkBlacklist(want.diamond, head);
    await checkSmallOrderThreshold(want, head);
  } catch (error) {
    failures.push(String(error));
  }

  // Provenance: DEPLOY_TX created this address from this build's creation code with the
  // env's constructor arguments (the initial owner is the deployer, tx.from). So the
  // constructor that ran is known, and every role since is in the logs from its block.
  const receipt = await ethers.provider.getTransactionReceipt(opts.deployTx);
  const tx = await ethers.provider.getTransaction(opts.deployTx);
  if (
    !receipt ||
    !tx ||
    receipt.status !== 1 ||
    tx.to !== null ||
    !receipt.contractAddress ||
    !same(receipt.contractAddress, address)
  )
    return { failures: [...failures, "DEPLOY_TX did not create this integrator"], warnings };
  const factory = await ethers.getContractFactory("KontigoRampIntegrator");
  const creation = await factory.getDeployTransaction(
    want.diamond,
    want.usdc,
    tx.from,
    want.perTxCeiling,
    want.perUserDayCeiling,
    want.globalDayCeiling
  );
  if (tx.data.toLowerCase() !== creation.data.toLowerCase())
    return {
      failures: [
        ...failures,
        "DEPLOY_TX creation code or constructor arguments are not this build with the env's values",
      ],
      warnings,
    };
  const fromBlock = receipt.blockNumber;

  // Code next: the getters of code that is not this build are not read at all.
  const structure = await codeMismatches(address, INTEGRATOR_ARTIFACT, null, head);
  if (structure.length) return { failures: [...failures, ...structure], warnings };
  // The constructor's own CREATE (nonce 1) deployed the UserProxy implementation.
  const proxyImpl = ethers.getCreateAddress({ from: address, nonce: 1 });
  const reported: string = await integrator.proxyImpl(at);
  if (!same(reported, proxyImpl))
    failures.push(`proxyImpl() is ${reported}, expected the constructor's ${proxyImpl}`);
  failures.push(
    ...(await codeMismatches(
      address,
      INTEGRATOR_ARTIFACT,
      integratorImmutables(address, opts.chainId, want, proxyImpl),
      head
    ))
  );
  failures.push(...(await codeMismatches(proxyImpl, USER_PROXY_ARTIFACT, {}, head)));

  const addr = async (name: string, read: Promise<string>, expected: string) => {
    const got = await read;
    if (!same(got, expected)) failures.push(`${name} is ${got}, expected ${expected}`);
  };
  const num = async (name: string, read: Promise<bigint>, expected: bigint) => {
    const got = BigInt(await read);
    if (got !== expected) failures.push(`${name} is ${got}, expected ${expected}`);
  };
  await addr("diamond", integrator.diamond(at), want.diamond);
  await addr("usdc", integrator.usdc(at), want.usdc);
  await num("perTxCeiling", integrator.perTxCeiling(at), want.perTxCeiling);
  await num("perUserDayCeiling", integrator.perUserDayCeiling(at), want.perUserDayCeiling);
  await num("globalDayCeiling", integrator.globalDayCeiling(at), want.globalDayCeiling);
  await num("perTxCapUsdc", integrator.perTxCapUsdc(at), want.perTx);
  await num("perUserDayCapUsdc", integrator.perUserDayCapUsdc(at), want.perUserDay);
  await num("globalDayCapUsdc", integrator.globalDayCapUsdc(at), want.globalDay);
  await num("maxInFlightBuys", integrator.maxInFlightBuys(at), BigInt(want.buys));
  if (!(await integrator.pilot(at))) failures.push("The internal pilot has ended");
  if ((await integrator.marketCurrency(at)) !== ethers.encodeBytes32String("VEN"))
    failures.push("The internal pilot requires VEN");
  await num("paymentChannel", integrator.paymentChannel(at), 49n);
  if (await integrator.buyPaused(at)) failures.push("deposits (BUY) are paused");
  const owner = await integrator.owner(at);
  if (!same(owner, want.ownerSafe))
    failures.push(`owner is ${owner}, not the Safe: acceptOwnership() pending?`);
  const pending = await integrator.pendingOwner(at);
  if (pending !== ethers.ZeroAddress) failures.push(`pendingOwner is still ${pending}`);

  const verifier = await integrator.verifier(at);
  if (verifier !== ethers.ZeroAddress)
    failures.push(`verifier is ${verifier}: during the pilot only the Safe verifies wallets`);

  // Exactly the expected roles, from the deployment block: an extra operator could
  // relay orders and block wallets.
  const operators = await enabledAt(integrator, "OperatorSet", fromBlock, head, (a) =>
    integrator.operator(a, at)
  );
  const wantOperators = [want.operator.toLowerCase()];
  if (operators.join() !== wantOperators.join())
    failures.push(`operators enabled are [${operators}], expected [${wantOperators}]`);
  const circles = await enabledAt(integrator, "CircleSet", fromBlock, head, (c) =>
    integrator.circleAllowed(c, at)
  );
  const wantCircles = want.circles.map(String).sort();
  if (circles.join() !== wantCircles.join())
    failures.push(`circles enabled are [${circles}], expected [${wantCircles}]`);
  // Not a failure: the Safe may have started. The deployer could verify before the handoff, too.
  const verified = await enabledAt(integrator, "VerifiedSet", fromBlock, head, (a) =>
    integrator.verified(a, at)
  );
  if (verified.length)
    warnings.push(`${verified.length} wallets already verified, confirm each one: ${verified}`);

  let cfg: Awaited<ReturnType<typeof readConfig>> | null = null;
  try {
    cfg = await readConfig(want.diamond, address, head);
  } catch (error) {
    failures.push(`Diamond config unreadable: ${(error as Error).message}`);
  }
  if (cfg) {
    // Before whitelisting the Diamond has no entry: all five words are zero.
    const unregistered = cfg.empty;
    if (!cfg.isActive) {
      // Only a Diamond with no entry at all is "not whitelisted yet"; an inactive entry
      // (registered, then deactivated) always fails.
      const note = "Diamond config: isActive = false (not whitelisted yet)";
      if (opts.preWhitelist && unregistered) warnings.push(note);
      else failures.push(note);
    }
    if (cfg.usdcThroughIntegrator) failures.push("Diamond config: usdcThroughIntegrator = TRUE");
    if (unregistered && opts.preWhitelist) {
      warnings.push("Diamond config: no proxyImpl registered yet");
    } else if (!same(cfg.proxyImpl, proxyImpl)) {
      failures.push(
        `Diamond config proxyImpl ${cfg.proxyImpl} != integrator proxyImpl ${proxyImpl}`
      );
    }
    if (!cfg.cancelCallbackEnabled)
      warnings.push(
        "Diamond config: cancelCallbackEnabled = false (requested true; reconcile() covers it)"
      );
  }
  return { failures, warnings };
}
