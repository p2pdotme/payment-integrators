import { ethers } from "hardhat";
import {
  SnapshotRestorer,
  impersonateAccount,
  setBalance,
  takeSnapshot,
  time,
} from "@nomicfoundation/hardhat-network-helpers";
import type { BigNumberish } from "ethers";
import v3 from "../fixtures/merchant-terminal-v3.json";

/** Shared set-up for the merchant-terminal tests. */

const LIBS = ["PaymentLinksLib", "MerchantRegistryLib", "SettlementLib", "MerchantImportLib"];

/** The jobs of `rolesOf`, as bits. One wallet can hold several: JOB.SUPPORT | JOB.PAUSER. */
export const JOB = { PAUSER: 1, SUPPORT: 2, MANAGER: 4, FINANCE: 8, FACE_CHECK: 16, ALL: 31 };

/** Deploys every library the integrator links against: the map getContractFactory wants. */
export async function deployLibs(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of LIBS) {
    const lib = await (await ethers.getContractFactory(name)).deploy();
    out[name] = await lib.getAddress();
  }
  return out;
}

/**
 * Call this first in a `describe`: each of its tests then starts at 01:00 UTC of a new day,
 * and the clock is put back at the end. Sales are counted per UTC day, so a test that counts
 * them would otherwise fail whenever midnight happens to fall into it.
 */
export function startEachTestInTheMorning() {
  const DAY = 86400;
  let untouched: SnapshotRestorer;
  before(async () => (untouched = await takeSnapshot()));
  beforeEach(async () => {
    await time.increaseTo((Math.floor((await time.latest()) / DAY) + 1) * DAY + 3600);
  });
  after(async () => untouched.restore());
}

/** A signer that sends as `who`, contracts included, with ETH for gas. */
export async function actAs(who: string) {
  await impersonateAccount(who);
  await setBalance(who, ethers.parseEther("1000"));
  return ethers.getSigner(who);
}

/** A Safe that needs two of four owners (the last four test wallets), as on mainnet. */
export async function deploySafe(): Promise<any> {
  const owners = (await ethers.getSigners()).slice(-4).map((s) => s.address);
  return (await ethers.getContractFactory("MockSafe")).deploy(owners, 2);
}

/**
 * Deploys the integrator with a Safe as its super-admin.
 *
 * `integrator` is connected to that Safe, so `integrator.setX(…)` is a call by the
 * Safe; `safe` is the same signer, for `integrator.connect(safe)`. The Safe's own
 * two signatures are tested in SuperAdminHandoff.ts, not in every file.
 */
export async function deployTerminal(
  diamond: string,
  usdc: string,
  previous: string[] = []
): Promise<{ integrator: any; safe: any; libs: Record<string, string> }> {
  const safe = await actAs(await (await deploySafe()).getAddress());
  const libs = await deployLibs();
  const factory = await ethers.getContractFactory("MerchantTerminalIntegrator", {
    libraries: libs,
  });
  const integrator: any = await factory.deploy(diamond, usdc, safe.address, previous);
  return { integrator: integrator.connect(safe), safe, libs };
}

/** Deploys a Router for `integrator`; `previous` is the V3 Router, if there is one. */
export async function deployRouter(
  integrator: string,
  previous: string = ethers.ZeroAddress
): Promise<any> {
  return (await ethers.getContractFactory("LinkRouter")).deploy(integrator, previous);
}

/** The id the app gave a link up to V3. */
export function v3LinkIdOf(merchant: string, salt: BigNumberish): string {
  return ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [merchant, salt])
  );
}

/** The id V4's `createLink(salt, …)` gives: the last 28 bytes of that hash, then 00000004. */
export function linkIdOf(merchant: string, salt: BigNumberish): string {
  return ethers.concat([ethers.dataSlice(v3LinkIdOf(merchant, salt), 4), "0x00000004"]);
}

// ─── V3, exactly as it is live on Base ───────────────────────────────────

async function v3Factory(name: keyof typeof v3, libraries: Record<string, string> = {}) {
  const artifact = {
    _format: "hh-sol-artifact-1",
    sourceName: `v3/${name}.sol`,
    deployedBytecode: "0x",
    deployedLinkReferences: {},
    ...v3[name],
  };
  return ethers.getContractFactoryFromArtifact(artifact as any, { libraries });
}

/** The V3 integrator (its compiled code is in test/fixtures). Signer 0 is its super-admin. */
export async function deployV3(diamond: string, usdc: string): Promise<any> {
  const libraries: Record<string, string> = {};
  for (const name of LIBS) {
    const lib = await (await v3Factory(name as keyof typeof v3)).deploy();
    libraries[name] = await lib.getAddress();
  }
  return (await v3Factory("MerchantTerminalIntegrator", libraries)).deploy(diamond, usdc, []);
}

export async function deployV3Router(integrator: string): Promise<any> {
  return (await v3Factory("LinkRouter")).deploy(integrator);
}
