/**
 * Deploys the V4 merchant terminal: four libraries, MerchantTerminalIntegrator,
 * TerminalPriceClient and LinkRouter. Used by scripts/deploy-merchant-terminal.ts.
 *
 * NEVER TWICE. A deployment can stop half-way: the connection drops, the wallet runs
 * out of ETH. Running it again must go on, not start over. The chain itself is the
 * memory: before each contract, the script looks through everything this wallet has
 * deployed before for exactly this code with exactly these settings, and uses it. There
 * is no local file that could be lost or belong to another network. Every deployment
 * also names its transaction number (nonce), and one number can only be used once.
 */
import { artifacts, ethers } from "hardhat";
import {
  ask,
  codeSize,
  deploymentBlock,
  historyOf,
  LOCAL_CHAIN_IDS,
  routerOf,
  settle,
  type LogSource,
  routerBefore,
} from "./chain";
import { checkSafe, TESTNET_CHAIN_IDS, type SafeInfo } from "./superAdmin";

const LIBRARIES = ["PaymentLinksLib", "MerchantRegistryLib", "SettlementLib", "MerchantImportLib"];
const CONTRACTS = [...LIBRARIES, "MerchantTerminalIntegrator", "TerminalPriceClient", "LinkRouter"];
const START_DAILY_LIMIT = 25n;

export type DeployInput = {
  diamond: string;
  usdc: string;
  safe: string;
  /** The four people's wallets that must be the Safe's owners. */
  owners: string[];
  singleton?: string;
  relaxed?: boolean;
  /** The integrators before this one, newest first. Can never be changed later. */
  previous: string[];
  /** The Router of the newest previous integrator, or the zero address. */
  previousRouter: string;
  /** Deploy although this wallet already has the same contract with other settings. */
  again?: boolean;
} & LogSource;

export type Deployed = {
  safe: SafeInfo;
  libraries: Record<string, string>;
  integrator: string;
  priceClient: string;
  router: string;
  proxyImpl: string;
  /** Contracts that this run had to deploy; the others were there from an earlier run. */
  sent: string[];
};

export async function deployMerchantTerminal(
  signer: any,
  input: DeployInput,
  log: (line: string) => void = console.log
): Promise<Deployed> {
  const provider = signer.provider;
  const { chainId } = await provider.getNetwork();
  const deployer = ethers.getAddress(await signer.getAddress());
  if (!LOCAL_CHAIN_IDS.has(chainId)) await checkLineEnds();
  const checked = await checkInput(provider, input);
  const { diamond, usdc, previous, previousRouter } = checked;
  await checkPrevious(provider, chainId, previous, input, log);
  const safe = await checkSafe(provider, input.safe, {
    chainId,
    owners: input.owners,
    deployer,
    unchanged: true,
    singleton: input.singleton,
    relaxed: input.relaxed,
  });
  for (const w of safe.warnings) log(`WARNING, this would stop a mainnet run: ${w}`);

  const once = await deployOnce(signer, deployer, chainId, !!input.again, log);

  const libraries: Record<string, string> = {};
  for (const name of LIBRARIES) libraries[name] = await once(name, []);

  const at = async (name: string, address: string): Promise<any> =>
    new ethers.Contract(address, (await artifacts.readArtifact(name)).abi, provider);
  const same = (a: string, b: string) => ethers.getAddress(a) === ethers.getAddress(b);

  const integrator = await once(
    "MerchantTerminalIntegrator",
    [diamond, usdc, safe.address, previous],
    libraries,
    async (address) => {
      const c = await at("MerchantTerminalIntegrator", address);
      return (
        same(await c.diamond(), diamond) &&
        same(await c.usdc(), usdc) &&
        same(await c.superAdmin(), safe.address) &&
        String(await previousOf(c)) === String(previous)
      );
    }
  );
  const priceClient = await once("TerminalPriceClient", []);
  const router = await once("LinkRouter", [integrator, previousRouter], {}, async (address) => {
    const c = await at("LinkRouter", address);
    return same(await c.integrator(), integrator) && same(await c.previousRouter(), previousRouter);
  });

  // Read everything back. A wrong value here is final: nothing of it can be changed.
  const i = await at("MerchantTerminalIntegrator", integrator);
  const r = await at("LinkRouter", router);
  const p = await at("TerminalPriceClient", priceClient);
  const is = async (what: string, read: () => Promise<any>, wanted: string | bigint) =>
    settle(read, (v) => String(v) === String(wanted), `${what} must be ${wanted}`, chainId);
  await is("integrator.superAdmin()", () => i.superAdmin(), safe.address);
  await is("integrator.previousIntegrators", () => previousOf(i), String(previous));
  await is("integrator.diamond()", () => i.diamond(), diamond);
  await is("integrator.usdc()", () => i.usdc(), usdc);
  await is("the deploying wallet's jobs", () => i.rolesOf(deployer), 0n);
  await is("router.integrator()", () => r.integrator(), integrator);
  await is("router.previousRouter()", () => r.previousRouter(), previousRouter);
  await is("price of product 1", () => p.getProductPrice(1), 1n);
  await is("price of product 2", () => p.getProductPrice(2), 1n);
  // Once the Safe has signed its first batch, these two are the Safe's business.
  if ((await i.trustedRelayer()) === ethers.ZeroAddress) {
    await is("integrator.dailyLimit()", () => i.dailyLimit(), START_DAILY_LIMIT);
    await is("integrator.pendingSuperAdmin()", () => i.pendingSuperAdmin(), ethers.ZeroAddress);
  } else {
    log("The Safe has already set this integrator up, so its settings are not compared.");
  }

  const proxyImpl = await i.proxyImpl();
  return { safe, libraries, integrator, priceClient, router, proxyImpl, sent: once.sent };
}

/** The list of previous integrators. The contract has a getter per place, but no length. */
async function previousOf(integrator: any): Promise<string[]> {
  const list: string[] = [];
  for (;;) {
    const next = await ask<string>(() => integrator.previousIntegrators(list.length));
    if (next === undefined) return list;
    list.push(ethers.getAddress(next));
  }
}

type Sources = Record<string, { content: string }>;

/** V4's own source files, with the text that was compiled. */
export async function v4Sources(): Promise<Sources> {
  const own: Sources = {};
  for (const name of CONTRACTS) {
    const { sourceName } = await artifacts.readArtifact(name);
    const info: any = await artifacts.getBuildInfo(`${sourceName}:${name}`);
    // The compiler got files of other contracts in the same run. Only this list is about ours.
    const { sources } = JSON.parse(info.output.contracts[sourceName][name].metadata);
    for (const file of Object.keys(sources)) {
      if (file.startsWith("contracts/")) own[file] = info.input.sources[file];
    }
  }
  return own;
}

/** The files that have a Windows line end in their text, by name. */
export const windowsLineEnds = (sources: Sources): string[] =>
  Object.keys(sources)
    .filter((file) => sources[file].content.includes("\r\n"))
    .sort();

/**
 * The compiler puts a hash of the source text into the code. Git on Windows can give a file
 * other line ends, and then the same commit gives other code: whoever compares it from
 * another clone (scripts/v4-compare-code.ts) is told that it is not this source.
 */
async function checkLineEnds() {
  const files = windowsLineEnds(await v4Sources());
  if (files.length) {
    throw new Error(
      `Windows line ends in ${files.join(", ")}: nobody could check this code from another ` +
        `clone. Deploy from a new one, made with "git clone -c core.autocrlf=false".`
    );
  }
}

/**
 * A new Router for a V4 that already has one. It continues the Router in use, so the links
 * made on V4 keep their wallets. The Safe sets it afterwards (setTrustedRelayer).
 */
export async function deployReplacementRouter(
  signer: any,
  input: { integrator: string } & LogSource,
  log: (line: string) => void = console.log
): Promise<{ router: string; previousRouter: string; sent: string[] }> {
  const provider = signer.provider;
  const { chainId } = await provider.getNetwork();
  const deployer = ethers.getAddress(await signer.getAddress());
  if (!LOCAL_CHAIN_IDS.has(chainId)) await checkLineEnds();
  const integrator = ethers.getAddress(input.integrator);
  const previousRouter = await routerBefore(provider, integrator, ethers.ZeroAddress, input);
  if (previousRouter === ethers.ZeroAddress) {
    throw new Error(
      `${integrator} has no Router yet: the first one comes from deploy-merchant-terminal.ts`
    );
  }
  // Older Routers of this wallet have other settings, on purpose.
  const once = await deployOnce(signer, deployer, chainId, true, log);
  const read = async (address: string) => {
    const abi = (await artifacts.readArtifact("LinkRouter")).abi;
    const c: any = new ethers.Contract(address, abi, provider);
    return [await c.integrator(), await c.previousRouter()].map((a) => ethers.getAddress(a));
  };
  const wanted = String([integrator, previousRouter]);
  const router = await once(
    "LinkRouter",
    [integrator, previousRouter],
    {},
    async (address) => String(await read(address)) === wanted
  );
  await settle(
    () => read(router),
    (v) => String(v) === wanted,
    `the Router must be for ${integrator} and continue ${previousRouter}`,
    chainId
  );
  return { router, previousRouter, sent: once.sent };
}

/** Everything that can be known to be wrong before any gas is spent. */
async function checkInput(provider: any, input: DeployInput) {
  const contract = async (what: string, value: string) => {
    if (!ethers.isAddress(value)) throw new Error(`${what}: "${value}" is not an address`);
    // Up to 23 bytes is a wallet, see checkSafe. The constructor has the same rule.
    if (codeSize(await provider.getCode(value)) <= 23) {
      throw new Error(`${what}: no contract at ${value} on this network`);
    }
    return ethers.getAddress(value);
  };
  const diamond = await contract("DIAMOND_ADDRESS", input.diamond);
  const usdc = await contract("USDC_ADDRESS", input.usdc);
  const previous: string[] = [];
  for (const p of input.previous) previous.push(await contract("PREVIOUS_INTEGRATORS", p));
  if (previous.length > 5 || new Set(previous).size !== previous.length) {
    throw new Error("PREVIOUS_INTEGRATORS: at most five contracts, each one once");
  }

  const abi = [
    "function diamond() view returns (address)",
    "function usdc() view returns (address)",
    "function superAdmin() view returns (address)",
  ];
  for (const p of previous) {
    const c = new ethers.Contract(p, abi, provider);
    if ((await ask(() => c.superAdmin())) === undefined) {
      throw new Error(`PREVIOUS_INTEGRATORS: ${p} is not a merchant-terminal integrator`);
    }
    // The constructor pins both for good. A valid but wrong token would pass every other
    // check, and the integrator that is live today knows the right one.
    if ((await c.usdc()) !== usdc) throw new Error(`USDC_ADDRESS: ${p} uses ${await c.usdc()}`);
    if ((await c.diamond()) !== diamond) {
      throw new Error(`DIAMOND_ADDRESS: ${p} uses ${await c.diamond()}`);
    }
  }

  // The new Router asks the previous one for the wallets of payment links that already
  // exist. With a wrong one, or none, those links could never be paid again.
  const previousRouter =
    input.previousRouter === ethers.ZeroAddress
      ? ethers.ZeroAddress
      : await contract("PREVIOUS_ROUTER", input.previousRouter);
  const used = previous.length ? await routerOf(provider, previous[0]) : ethers.ZeroAddress;
  if (previousRouter !== used) {
    throw new Error(
      `PREVIOUS_ROUTER is ${previousRouter}, but the newest previous integrator ` +
        `(${previous[0] ?? "none"}) uses ${used}`
    );
  }
  if (previousRouter !== ethers.ZeroAddress) {
    const itsAbi = ["function integrator() view returns (address)"];
    const c = new ethers.Contract(previousRouter, itsAbi, provider);
    const its = await ask(() => c.integrator());
    if (its !== previous[0]) {
      throw new Error(`PREVIOUS_ROUTER: ${previousRouter} belongs to ${its}, not ${previous[0]}`);
    }
  }
  return { diamond, usdc, previous, previousRouter };
}

const OLD_LIST = new ethers.Interface([
  "event PreviousIntegratorsSet(address[] previous)",
  "event SuperAdminTransferred(address indexed previous, address indexed next)",
]);

/**
 * The list of previous integrators is fixed for ever, and the merchants of a contract that
 * is missing in it can never be carried over. So it is compared with what the chain knows:
 * the newest one has a list of its own, which must be the rest of ours, and a newer
 * contract is one that was deployed later. Only a test contract may have no list.
 */
async function checkPrevious(
  provider: any,
  chainId: bigint,
  previous: string[],
  source: LogSource,
  log: (line: string) => void
) {
  if (!previous.length) return;
  const [newest, ...rest] = previous;
  const event = "PreviousIntegratorsSet";
  const past = await historyOf(provider, newest, OLD_LIST, [event], source);
  const its = past.events.filter((e) => e.name === event).pop();
  if (!its && !TESTNET_CHAIN_IDS.has(chainId)) {
    throw new Error(
      `The events of ${newest} name no list of previous integrators, but it has one. ` +
        `Set LOGS_RPC to an RPC that serves all past events.`
    );
  } else if (!its) {
    log(`${newest} never got a list of previous integrators, so only the age of yours is checked.`);
  } else if (String(its.args[0]) !== String(rest)) {
    throw new Error(
      `PREVIOUS_INTEGRATORS does not fit to what the newest one, ${newest}, says itself:\n` +
        `  your list behind it: ${rest.join(", ") || "none"}\n` +
        `  its own list:        ${[...its.args[0]].join(", ") || "none"}\n` +
        `The list can never be changed after the deployment.`
    );
  }

  const blocks = [past.deployBlock];
  for (const p of rest) blocks.push(await deploymentBlock(provider, p));
  if (blocks.some((block, n) => n > 0 && block >= blocks[n - 1])) {
    throw new Error(
      `PREVIOUS_INTEGRATORS must be newest first. They were deployed in these blocks:\n` +
        previous.map((p, n) => `  ${p}  block ${blocks[n]}`).join("\n")
    );
  }
}

// ─── Deploy once ─────────────────────────────────────────────────────────

type Artifact = Awaited<ReturnType<typeof artifacts.readArtifact>>;

/** The compiled runtime code with the library addresses filled in. */
function linked(artifact: Artifact, libraries: Record<string, string>): string {
  let code = artifact.deployedBytecode;
  for (const file of Object.values(artifact.deployedLinkReferences)) {
    for (const [name, places] of Object.entries(file)) {
      for (const { start } of places) {
        const from = 2 + start * 2;
        code = code.slice(0, from) + libraries[name].slice(2) + code.slice(from + 40);
      }
    }
  }
  return code.toLowerCase();
}

/**
 * Is `code` the deployed form of `compiled`? They differ only where the constructor
 * filled in a value: there, the compiled code has PUSH32 (0x7f) with 32 zero bytes.
 */
export function isSameCode(code: string, compiled: string): boolean {
  const hole = "7f" + "00".repeat(32);
  let blanked = code.toLowerCase();
  if (blanked.length !== compiled.length) return false;
  for (let at = compiled.indexOf(hole); at !== -1; at = compiled.indexOf(hole, at + 1)) {
    if (at % 2 === 0) blanked = blanked.slice(0, at) + hole + blanked.slice(at + hole.length);
  }
  return blanked === compiled;
}

type Once = {
  (
    name: string,
    args: unknown[],
    libraries?: Record<string, string>,
    /** Has the contract at `address` the settings that `args` would give it? */
    settings?: (address: string) => Promise<boolean>
  ): Promise<string>;
  sent: string[];
};

/** Returns the function that finds or deploys one contract. */
async function deployOnce(
  signer: any,
  deployer: string,
  chainId: bigint,
  again: boolean,
  log: (line: string) => void
): Promise<Once> {
  const provider = signer.provider;
  let nonce: number = await provider.getTransactionCount(deployer, "latest");
  const waiting = (await provider.getTransactionCount(deployer, "pending")) - nonce;
  if (waiting > 0) {
    throw new Error(
      `${waiting} transaction(s) of ${deployer} are still waiting, maybe a deployment of the ` +
        `last run. Wait until they are mined, then run this again.`
    );
  }

  // Everything this wallet has ever created, newest first. All of it: a limit here would
  // mean that a later run deploys a second time without a word.
  const mine: { address: string; code: string }[] = [];
  for (let end = nonce; end > 0; end -= 10) {
    const numbers = Array.from({ length: Math.min(10, end) }, (_, k) => end - 1 - k);
    const found = await Promise.all(
      numbers.map(async (n) => {
        const address = ethers.getCreateAddress({ from: deployer, nonce: n });
        return { address, code: (await provider.getCode(address)) as string };
      })
    );
    mine.push(...found.filter((c) => c.code !== "0x"));
  }

  const once: Once = async (name, args, libraries = {}, settings = async () => true) => {
    const artifact = await artifacts.readArtifact(name);
    const compiled = linked(artifact, libraries);
    const others: string[] = [];
    for (const c of mine) {
      if (!isSameCode(c.code, compiled)) continue;
      if (await settings(c.address)) {
        log(`${name.padEnd(27)} ${c.address}  already deployed, using it`);
        return c.address;
      }
      others.push(c.address);
    }
    if (others.length && !again) {
      throw new Error(
        `This wallet already deployed ${name} with other settings: ${others.join(", ")}. ` +
          `If you really want one more, set DEPLOY_AGAIN=1.`
      );
    }

    const factory = await ethers.getContractFactory(name, { signer, libraries });
    const tx = await signer.sendTransaction({
      ...(await factory.getDeployTransaction(...args)),
      nonce,
    });
    const address = ethers.getCreateAddress({ from: deployer, nonce });
    log(`${name.padEnd(27)} ${address}  sent: ${tx.hash}`);
    nonce++;
    once.sent.push(name);
    await tx.wait(LOCAL_CHAIN_IDS.has(chainId) ? 1 : 3);
    const code = await settle<string>(
      () => provider.getCode(address),
      (c) => c !== "0x",
      `${name} at ${address} has no code`,
      chainId
    );
    if (!isSameCode(code, compiled)) {
      throw new Error(`${name} at ${address} does not have the compiled code. STOP here.`);
    }
    mine.unshift({ address, code });
    log(`${"".padEnd(27)} ${codeSize(code)} bytes, code hash ${ethers.keccak256(code)}`);
    return address;
  };
  once.sent = [];
  return once;
}
