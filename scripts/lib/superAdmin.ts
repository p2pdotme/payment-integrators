/**
 * The super-admin of the merchant terminal has to be the team's Safe.
 *
 * The super-admin is the root of trust: it alone names `trustedRelayer` (the contract
 * that may mark link orders paid), sets limits and hold times, gives out jobs and
 * takes over dormant money. In a Safe, two people have to sign for any of that.
 *
 * V4 gets the Safe in its constructor, and the deploying wallet never has power. So a
 * wrong Safe has to be found BEFORE the deployment: `checkSafe`.
 *
 * V3 and older started with the deploying wallet as super-admin. They stay live until
 * their merchants have taken their money out, so they go under the same Safe:
 *   1. the current super-admin proposes the Safe (`proposeHandover`, valid 7 days);
 *   2. the Safe accepts, and in the same batch takes the access of everybody else away
 *      (`handoverCalls`). Root moves only when the Safe accepts, which proves that the
 *      Safe can sign: a mistyped address can never become super-admin. The old
 *      super-admin stays an OWNER after that, so the batch has to remove it too.
 */
import { ethers } from "ethers";
import { ask, codeSize, deploymentBlock } from "./chain";
import { OLD_ROLES, type Power } from "./roles";
import { safeCall, type SafeCall } from "./safeBatch";

/** The only chains on which the Safe check can be relaxed: Base Sepolia and local ones. */
export const TESTNET_CHAIN_IDS = new Set([84532n, 1337n, 31337n]);

/**
 * The Safe team's own contracts, at the same addresses on Base and on Base Sepolia (from
 * github.com/safe-global/safe-deployments). A newer version needs a line in every list.
 *
 * A Safe is a small contract, the proxy, that runs the code of a singleton. With other code
 * in one of the two, getOwners() proves nothing. One more singleton is accepted when it is
 * named in SAFE_SINGLETON.
 */
const SAFE_SINGLETONS: Record<string, string> = {
  "0xd9Db270c1B5E3Bd161E8c8503c55cEABeE709552": "1.3.0",
  "0x69f4D1788e39c87893C980c06EdF4b7f686e2938": "1.3.0",
  "0x3E5c63644E683549055b9Be8653de26E0B4CD36E": "1.3.0 L2",
  "0xfb1bffC9d739B8D520DaF37dF666da4C687191EA": "1.3.0 L2",
  "0x41675C099F32341bf84BFc5382aF534df5C7461a": "1.4.1",
  "0x29fcB43b46531BcA003ddC8FCB67FFE91900C762": "1.4.1 L2",
  "0xFf51A5898e281Db6DfC7855790607438dF2ca44b": "1.5.0",
  "0xEdd160fEBBD92E350D4D398fb636302fccd67C7e": "1.5.0 L2",
};
/** keccak256 of the proxy's code, without the compiler's note at its end. */
const SAFE_PROXIES = [
  "0x4c4fbded328c3a670dde13310bb5e7d6564930d5cafcfda40f8df9537cfc9288", // 1.3.0 and 1.4.1
  "0x25b3db92a0a4d95c0de5adf2697ec6648c2a5386e3ac65c9db74528e4d041081", // 1.5.0
];
/** They make the proxies, and their event names the first singleton of each. */
const SAFE_FACTORIES = [
  "0xa6B71E26C5e0845f74c812102Ca7114b6a896AB2", // 1.3.0
  "0xC22834581EbC8527d974F8a1c97E1bEA4EF910BC", // 1.3.0
  "0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67", // 1.4.1
  "0x14F2982D601c9458F93bd70B218933A6f8165e7b", // 1.5.0
];
/** SafeToL2Setup: the only code the Safe app runs in a set-up. It picks the L2 singleton. */
const SAFE_SETUPS = [
  "0xBD89A1CE4DDe368FFAB0eC35506eEcE0b1fFdc54", // 1.4.1
  "0x900C7589200010D6C6eCaaE5B06EBe653bc2D82a", // 1.5.0
];
/** CompatibilityFallbackHandler: it answers what a Safe does not know itself. */
const SAFE_HANDLERS = [
  "0xf48f2B2d2a534e402487b3ee7C18c33Aec0Fe5e4", // 1.3.0
  "0x017062a1dE2FE6b99BE3d9d37841FeD19F573804", // 1.3.0
  "0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99", // 1.4.1
  "0x3EfCBb83A4A7AfcB4F68D501E2c2203a38be77f4", // 1.5.0
];
const IN_THE_APP = "Make a new one in the official Safe app (app.safe.global)";

const SAFE_ABI = [
  "function getThreshold() view returns (uint256)",
  "function getOwners() view returns (address[])",
  "function getModulesPaginated(address start, uint256 pageSize) view returns (address[] modules, address next)",
  "function VERSION() view returns (string)",
];
const SAFE_EVENTS = new ethers.Interface([
  "event ProxyCreation(address indexed proxy, address singleton)",
  "event SafeSetup(address indexed initiator, address[] owners, uint256 threshold, address initializer, address fallbackHandler)",
  "event ChangedMasterCopy(address singleton)",
]);
/** The first and last entry of a Safe's list of modules. */
const SENTINEL = ethers.toBeHex(1, 20);
/** Settings of a Safe that no function returns: it keeps them in these storage slots. */
export const SAFE_SLOTS = {
  singleton: ethers.toBeHex(0, 32),
  guard: ethers.id("guard_manager.guard.address"),
  moduleGuard: ethers.id("module_manager.module_guard.address"),
  fallbackHandler: ethers.id("fallback_manager.handler.address"),
};

export type SafeInfo = {
  address: string;
  threshold: number;
  owners: string[];
  version: string;
  singleton: string;
  fallbackHandler: string;
  /** "2 of 0x…, 0x…": how it was made, if that was with other owners or signatures than now. */
  madeWith?: string;
  /** What is not as it must be on mainnet. Only ever filled with `relaxed`, on a testnet. */
  warnings: string[];
};

export type SafeRules = {
  chainId: bigint;
  /** The four people's wallets. */
  owners: string[];
  /** The wallet that deploys V4. It must have no power, so it must not be an owner. */
  deployer?: string;
  /** The super-admin of an old contract who hands over. May be one of the four. */
  outgoing?: string;
  /**
   * For the deployment: the Safe must still have the owners it was made with. Not for later
   * runs, because the team may have replaced somebody since.
   */
  unchanged?: boolean;
  /** A Safe version that is not in the list above, confirmed by the team. */
  singleton?: string;
  /** Testnets only: report what is wrong instead of stopping. */
  relaxed?: boolean;
};

/** keccak256 of a contract's code without the compiler's note, whose length is in the last two bytes. */
function programHash(code: string): string {
  const bytes = ethers.getBytes(code);
  const note = 2 + bytes[bytes.length - 2] * 256 + bytes[bytes.length - 1];
  return ethers.keccak256(bytes.slice(0, Math.max(0, bytes.length - note)));
}

/**
 * How a Safe was made: from the events of the one transaction in which a factory of the Safe
 * team made it and it was set up. Undefined when there is no such transaction.
 */
async function birthOf(provider: ethers.Provider, safe: string) {
  const block = await deploymentBlock(provider, safe);
  const names = ["ProxyCreation", "SafeSetup", "ChangedMasterCopy"];
  const logs = await provider.getLogs({
    address: [safe, ...SAFE_FACTORIES],
    topics: [names.map((name) => SAFE_EVENTS.getEvent(name)!.topicHash)],
    fromBlock: block,
    toBlock: block,
  });
  // The proxy's address is in the event's data (1.3.0) or in its topics (later versions).
  const creation = (l: ethers.Log) =>
    ethers.AbiCoder.defaultAbiCoder().decode(
      ["address", "address"],
      ethers.concat([...l.topics.slice(1), l.data])
    );
  const made = logs.find((l) => SAFE_FACTORIES.includes(l.address) && creation(l)[0] === safe);
  if (!made) return undefined;
  const said = logs
    .filter((l) => l.address === safe && l.transactionHash === made.transactionHash)
    .map((l) => SAFE_EVENTS.parseLog(l)!);
  // Exactly one: code of somebody else could add a second one with nicer values.
  const setUps = said.filter((e) => e.name === "SafeSetup");
  if (setUps.length !== 1) return undefined;
  const { owners, threshold, initializer } = setUps[0].args;
  const picked = said.filter((e) => e.name === "ChangedMasterCopy").map((e) => e.args.singleton);
  return {
    owners: [...owners] as string[],
    threshold: Number(threshold),
    initializer: initializer as string,
    singletons: [creation(made)[1], ...picked] as string[],
  };
}

/**
 * Refuses everything that is not exactly the team's Safe: 2 signatures needed, the
 * four listed owners and nobody else, no modules, no guard, and made in the official way.
 * It collects all problems, so that one run shows the whole list.
 *
 * It reads old states of the chain, so the RPC must keep them (an archive node).
 */
export async function checkSafe(
  provider: ethers.Provider,
  safeAddress: string,
  rules: SafeRules
): Promise<SafeInfo> {
  if (!ethers.isAddress(safeAddress)) throw new Error(`"${safeAddress}" is not a Safe's address`);
  const address = ethers.getAddress(safeAddress);

  // What no switch can relax.
  //
  // 23 bytes is the code of a wallet that lent itself to a contract (EIP-7702). It is
  // still one person's wallet. The integrator's constructor has the same rule.
  const code = await provider.getCode(address);
  if (codeSize(code) <= 23) {
    throw new Error(
      `${address} is a wallet or an empty address on this chain, not a Safe. ` +
        `Check the address and the network.`
    );
  }
  const safe = new ethers.Contract(address, SAFE_ABI, provider);
  const need = await ask(() => safe.getThreshold());
  const list = await ask(() => safe.getOwners());
  if (need === undefined || list === undefined) {
    throw new Error(`${address} does not answer getThreshold() and getOwners(): not a Safe`);
  }
  const threshold = Number(need);
  const owners: string[] = [...list].map((o: string) => ethers.getAddress(o));
  const deployer = rules.deployer && ethers.getAddress(rules.deployer);
  const sender = deployer || (rules.outgoing && ethers.getAddress(rules.outgoing));
  if (sender && threshold < 2 && owners.includes(sender)) {
    throw new Error(`${sender} alone controls ${address}: that is still a single key`);
  }

  // What has to be right on mainnet.
  const problems: string[] = [];

  const listed = rules.owners.map((o) => {
    if (!ethers.isAddress(o)) throw new Error(`"${o}" in the list of owners is not an address`);
    return ethers.getAddress(o);
  });
  if (listed.length !== 4 || new Set(listed).size !== 4 || listed.includes(ethers.ZeroAddress)) {
    problems.push("the list of owners to compare with must name four different wallets");
  }
  if (threshold !== 2) problems.push(`it needs ${threshold} signature(s), it must need exactly 2`);
  const missing = listed.filter((o) => !owners.includes(o));
  const extra = owners.filter((o) => !listed.includes(o));
  if (missing.length) problems.push(`in the list, but not an owner: ${missing.join(", ")}`);
  if (extra.length) problems.push(`an owner, but not in the list: ${extra.join(", ")}`);
  if (deployer && owners.includes(deployer)) {
    problems.push(`the deploying wallet ${deployer} is an owner, it must have no power`);
  }

  // A module can act for the Safe without any signature.
  const modules = await ask(() => safe.getModulesPaginated(SENTINEL, 10));
  if (modules === undefined) {
    problems.push(
      "it does not answer getModulesPaginated(), so nobody can tell whether it has modules"
    );
  } else if (modules[0].length || ![SENTINEL, ethers.ZeroAddress].includes(modules[1])) {
    problems.push(`it has modules, which can act without signatures: ${modules[0].join(", ")}`);
  }

  const slot = async (key: string) => {
    const word = ethers.toBeHex(await provider.getStorage(address, key), 32);
    return ethers.getAddress(ethers.dataSlice(word, 12));
  };
  // A guard can refuse every transaction, and so lock the team out.
  const guard = await slot(SAFE_SLOTS.guard);
  if (guard !== ethers.ZeroAddress) problems.push(`it has a guard: ${guard}`);
  const moduleGuard = await slot(SAFE_SLOTS.moduleGuard);
  if (moduleGuard !== ethers.ZeroAddress) problems.push(`it has a module guard: ${moduleGuard}`);

  // A Safe passes every call it does not know on to its fallback handler, which sees the
  // SAFE as the caller. With one of our contracts there, anybody could call `setRoles` on
  // the Safe and be obeyed. And the handler says which signatures are the Safe's: USDC
  // believes that, so a bad one could give the Safe's own USDC away.
  const fallbackHandler = await slot(SAFE_SLOTS.fallbackHandler);
  if (![ethers.ZeroAddress, ...SAFE_HANDLERS].includes(fallbackHandler)) {
    problems.push(
      `its fallback handler ${fallbackHandler} is not the Safe team's CompatibilityFallbackHandler: ` +
        `with another one, others may be able to act as the Safe`
    );
  }

  const singleton = await slot(SAFE_SLOTS.singleton);
  const confirmed = rules.singleton && ethers.getAddress(rules.singleton);
  const known = (a: string) => !!SAFE_SINGLETONS[a] || a === confirmed;
  if (!SAFE_PROXIES.includes(programHash(code))) {
    problems.push(`the code at this address is not a Safe's. ${IN_THE_APP}`);
  } else if (!known(singleton)) {
    problems.push(
      `its code comes from ${singleton}, which is not a Safe version this script knows. If the ` +
        `Safe team lists it as an official one, set SAFE_SINGLETON to it`
    );
  }

  // Until here, everything is what the Safe shows NOW. But whoever had it alone before can
  // have hidden an owner or a module in its storage, where no list of the Safe shows it. So
  // only the Safe team's code may have run in it while it was made, and every change since
  // then must have needed two of the four.
  const birth = await birthOf(provider, address);
  let madeWith: string | undefined;
  if (!birth) {
    problems.push(`no factory of the Safe team made it and set it up in one go. ${IN_THE_APP}`);
  } else {
    const foreign = birth.singletons.filter((a) => !known(a));
    if (![ethers.ZeroAddress, ...SAFE_SETUPS].includes(birth.initializer)) {
      foreign.push(birth.initializer);
    }
    const all = (list: string[]) => String([...list].sort());
    if (birth.threshold !== threshold || all(birth.owners) !== all(owners)) {
      madeWith = `${birth.threshold} of ${birth.owners.join(", ")}`;
    }
    if (foreign.length) {
      problems.push(
        `it ran the code of ${foreign.join(" and ")} while it was set up, which can have hidden ` +
          `an owner or a module. ${IN_THE_APP}`
      );
    } else if (madeWith && rules.unchanged) {
      problems.push(
        `it was made with ${madeWith}: whoever had it then can have left a hidden way in. ` +
          IN_THE_APP
      );
    }
  }

  const testnet = TESTNET_CHAIN_IDS.has(rules.chainId);
  if (problems.length && !(rules.relaxed && testnet)) {
    throw new Error(
      `Safe ${address} is not as it must be:\n${problems.map((p) => `  - ${p}`).join("\n")}` +
        (testnet ? "\nFor a rehearsal, RELAX_SAFE_CHECK=1 turns these into warnings." : "")
    );
  }
  return {
    address,
    threshold,
    owners,
    version: (await ask(() => safe.VERSION())) ?? "unknown",
    singleton,
    fallbackHandler,
    madeWith,
    warnings: problems,
  };
}

/** "a, b" -> ["a", "b"] */
export const listOf = (text: string | undefined) =>
  (text || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

/** The Safe as the environment describes it: the same names in every script. */
export function safeFromEnv() {
  return {
    safe: process.env.SAFE_ADDRESS || "",
    owners: listOf(process.env.SAFE_OWNERS),
    singleton: process.env.SAFE_SINGLETON || undefined,
    relaxed: process.env.RELAX_SAFE_CHECK === "1",
  };
}

export function printSafe(s: SafeInfo, log: (line: string) => void = console.log) {
  log(`Safe        ${s.address}, ${s.threshold} of ${s.owners.length} signatures`);
  for (const o of s.owners) log(`  owner     ${o}`);
  log(`  version   ${s.version}, code from ${s.singleton}, fallback ${s.fallbackHandler}`);
  if (s.madeWith) log(`  NOTE      made with ${s.madeWith}. Did the team change that itself?`);
  for (const w of s.warnings) log(`  WARNING, this would stop a mainnet run: ${w}`);
}

// ─── V3 and older: the handover to the Safe ──────────────────────────────

const OLD_ABI = new ethers.Interface([
  "function superAdmin() view returns (address)",
  "function pendingSuperAdmin() view returns (address)",
  "function pendingSuperAdminExpiry() view returns (uint256)",
  "function transferSuperAdmin(address newSuperAdmin)",
  "function acceptSuperAdmin()",
  "function removeOwner(address owner)",
  "function setRole(address admin, uint8 role)",
  "function setTrustedRelayer(address relayer)",
]);
const date = (seconds: number) => new Date(seconds * 1000).toISOString();

/**
 * Step 1, by the current super-admin (`signer`). Sends nothing when the same proposal
 * is still open for more than a day.
 */
export async function proposeHandover(
  signer: ethers.Signer,
  integrator: string,
  safe: string,
  log: (line: string) => void = console.log
): Promise<void> {
  const c = new ethers.Contract(integrator, OLD_ABI, signer);
  const me = await signer.getAddress();
  const current = ethers.getAddress(await c.superAdmin());
  if (current === safe) return log(`The super-admin is already ${safe}. Nothing sent.`);
  if (current !== me) {
    throw new Error(`Only the super-admin ${current} can propose, but this wallet is ${me}`);
  }
  const now = (await signer.provider!.getBlock("latest"))!.timestamp;
  const openUntil = Number(await c.pendingSuperAdminExpiry());
  if (ethers.getAddress(await c.pendingSuperAdmin()) === safe && openUntil > now + 86_400) {
    return log(`Already proposed, open until ${date(openUntil)}. Nothing sent.`);
  }
  await (await c.transferSuperAdmin(safe)).wait();
  log(`Proposed ${safe} as super-admin of ${integrator}. The Safe has 7 days to accept.`);
}

/**
 * Step 2, for the Safe: accept, then take away a relayer that is not a Router, every other
 * owner and every role. An owner can have a role as well, and removeOwner does not touch it, so
 * such a wallet needs both calls.
 */
export function handoverCalls(integrator: string, safe: string, power: Power): SafeCall[] {
  const calls: SafeCall[] = [];
  const add = (name: string, args: (string | number)[], words: string) =>
    calls.push(safeCall(OLD_ABI, integrator, name, args, words));
  const others = power.holders.filter((h) => h.address !== safe);
  if (power.superAdmin !== safe) {
    add("acceptSuperAdmin", [], "The Safe becomes the super-admin of this contract");
    others.unshift(power.root);
  }
  if (power.relayer !== ethers.ZeroAddress) {
    const words = `${power.relayer}, not a Router, is no longer the relayer`;
    add("setTrustedRelayer", [ethers.ZeroAddress], words);
  }
  for (const h of others) {
    if (h.owner) add("removeOwner", [h.address], `${h.address} is no longer an owner`);
    if (h.role) add("setRole", [h.address, 0], `${h.address} loses the role ${OLD_ROLES[h.role]}`);
  }
  return calls;
}

/** Why the Safe's batch would fail right now, or undefined when it can be signed. */
export function handoverBlocked(safe: string, power: Power, now: number): string | undefined {
  if (power.superAdmin === safe) return undefined;
  if (power.pending !== safe) {
    return `the Safe is not proposed (proposed: ${power.pending}). Run ACTION=propose first`;
  }
  if (now > power.pendingExpiry) {
    return `the proposal ran out on ${date(power.pendingExpiry)}. Run ACTION=propose again`;
  }
  return undefined;
}

/** What is still open. Empty = nobody but the Safe has power on this contract. */
export function handoverOpenPoints(safe: string, power: Power): string[] {
  const open: string[] = [];
  if (power.superAdmin !== safe) open.push(`the super-admin is still ${power.superAdmin}`);
  if (power.pending !== ethers.ZeroAddress && power.pending !== safe) {
    open.push(`${power.pending} is proposed as the next super-admin`);
  }
  if (power.relayer !== ethers.ZeroAddress) {
    open.push(`the relayer ${power.relayer} is not a Router of this contract`);
  }
  for (const h of power.holders) {
    if (h.address === safe) continue;
    if (h.owner) open.push(`${h.address} is still an owner`);
    if (h.role) open.push(`${h.address} still has the role ${OLD_ROLES[h.role]}`);
  }
  return open;
}
