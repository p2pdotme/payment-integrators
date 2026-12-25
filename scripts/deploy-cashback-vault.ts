import { ethers, network } from "hardhat";

/**
 * Deploy CashbackVault.
 *
 * A DRY RUN unless DRY_RUN=0: it checks every input and simulates the deploy, but
 * sends nothing and needs no deployer key.
 *
 * Usage:
 *   DIAMOND_ADDRESS=0x... USDC_ADDRESS=0x... INTEGRATOR=0x... SAFE=0x... \
 *   GAS_ACCOUNT=0x... PROGRAM_START=<unix seconds> FIRST_VAULT=1 \
 *     npx hardhat run scripts/deploy-cashback-vault.ts --network base
 *
 * Env (required), addresses in checksummed form:
 *   DIAMOND_ADDRESS   the P2P Diamond
 *   USDC_ADDRESS      USDC, 6 decimals
 *   INTEGRATOR        the MerchantTerminalIntegrator whose orders earn cashback
 *   SAFE              the owner: a Safe that needs at least 2 signatures
 *   GAS_ACCOUNT       receives the claim fees
 *   PROGRAM_START     unix SECONDS, from 10 minutes to a year ahead
 *   and exactly one of these two. A vault cannot see what an older one paid, so
 *   two of them must never run at the same time:
 *   FIRST_VAULT=1     there was no vault for this integrator before
 *   PREVIOUS_VAULT    the vault this one replaces; it must have ended before
 *                     PROGRAM_START
 *
 * Env (optional):
 *   DRY_RUN=0         deploy for real
 *   ALLOW_EOA_OWNER=1 SAFE may be an ordinary account. Refused on Base mainnet
 */

const BASE_MAINNET = 8453n;
const BASE_SEPOLIA = 84532n;
/** The only values accepted on Base mainnet. A new integrator version needs a new vault: change it here. */
const ON_BASE = {
  DIAMOND_ADDRESS: "0x4cad6eC90e65baBec9335cAd728DDC610c316368",
  USDC_ADDRESS: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  INTEGRATOR: "0x1441d981B27392157d0670Fad43A0e3316d88409",
};
const MIN_START_AHEAD = 600n; // the deploy must be mined before the start
const MAX_START_AHEAD = 365n * 86_400n; // further out is most likely milliseconds

function envAddress(name: string): string {
  const raw = process.env[name]?.trim() ?? "";
  if (!ethers.isAddress(raw) || BigInt(raw) === 0n) {
    throw new Error(`${name} missing or not an address: "${raw}"`);
  }
  // Without the checksum, one wrong character would go unnoticed.
  if (ethers.getAddress(raw) !== raw) throw new Error(`${name} has no valid checksum: ${raw}`);
  return raw;
}

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Calls a view that returns one value, and names the contract if that fails. */
async function read<T>(name: string, address: string, view: string): Promise<T> {
  const contract = new ethers.Contract(address, [`function ${view}`], ethers.provider);
  try {
    return (await contract.getFunction(view.slice(0, view.indexOf("(")))()) as T;
  } catch (e) {
    throw new Error(`${name} ${address} did not answer ${view}: ${reason(e)}`);
  }
}

async function checkSameDiamondAndUsdc(
  name: string,
  address: string,
  diamond: string,
  usdc: string
): Promise<void> {
  for (const [view, want] of [
    ["diamond", diamond],
    ["usdc", usdc],
  ]) {
    const got = await read<string>(name, address, `${view}() view returns (address)`);
    if (got !== want) throw new Error(`${name} uses ${view} ${got}, not ${want}`);
  }
}

/** The vault reads six values from getMerchantInfo. Five would decode without an error, but wrongly. */
async function checkMerchantInfo(integrator: string): Promise<void> {
  const view = new ethers.Interface(["function getMerchantInfo(address)"]);
  const data = view.encodeFunctionData("getMerchantInfo", [ethers.ZeroAddress]);
  let answer: string;
  try {
    answer = await ethers.provider.call({ to: integrator, data });
  } catch (e) {
    throw new Error(`INTEGRATOR ${integrator} did not answer getMerchantInfo: ${reason(e)}`);
  }
  // With six values, the first one's data starts at byte 6 * 32.
  if (ethers.dataLength(answer) < 192 || BigInt(ethers.dataSlice(answer, 0, 32)) !== 192n) {
    throw new Error(`INTEGRATOR ${integrator} answers getMerchantInfo in another layout`);
  }
}

async function readProgramStart(): Promise<bigint> {
  const raw = process.env.PROGRAM_START?.trim() ?? "";
  if (!/^\d+$/.test(raw)) throw new Error(`PROGRAM_START is not a number of seconds: "${raw}"`);
  const start = BigInt(raw);
  const latest = await ethers.provider.getBlock("latest");
  if (!latest) throw new Error("could not read the latest block");
  const now = BigInt(latest.timestamp);
  if (start < now + MIN_START_AHEAD || start > now + MAX_START_AHEAD) {
    throw new Error(`PROGRAM_START ${start} is not 10 minutes to a year after now (${now})`);
  }
  return start;
}

async function checkOwner(safe: string, chainId: bigint): Promise<void> {
  if (process.env.ALLOW_EOA_OWNER === "1") {
    if (chainId === BASE_MAINNET) throw new Error("ALLOW_EOA_OWNER=1 is refused on Base mainnet");
    return;
  }
  const threshold = await read<bigint>("SAFE", safe, "getThreshold() view returns (uint256)");
  if (threshold < 2n) throw new Error(`SAFE ${safe} needs only ${threshold} signature`);
}

/** Checks the vault this one replaces, and returns the line to print about it. */
async function checkPreviousVault(
  start: bigint,
  diamond: string,
  usdc: string,
  integrator: string
): Promise<string> {
  const isFirst = process.env.FIRST_VAULT === "1";
  if (isFirst === !!process.env.PREVIOUS_VAULT) {
    throw new Error("Set exactly one: FIRST_VAULT=1, or PREVIOUS_VAULT=0x... if this replaces one");
  }
  if (isFirst) return "nothing (FIRST_VAULT=1)";
  const previous = envAddress("PREVIOUS_VAULT");
  const endedAt = await read<bigint>("PREVIOUS_VAULT", previous, "endedAt() view returns (uint64)");
  if (endedAt === 0n) throw new Error(`PREVIOUS_VAULT ${previous} has not ended: end it first`);
  if (endedAt >= start) throw new Error(`PREVIOUS_VAULT ended at ${endedAt}, not before the start`);
  await checkSameDiamondAndUsdc("PREVIOUS_VAULT", previous, diamond, usdc);
  const served = await read<string>(
    "PREVIOUS_VAULT",
    previous,
    "integrator() view returns (address)"
  );
  if (served === integrator) return previous;
  return `${previous}\n  WARNING: it served another integrator, ${served}. Right only after an upgrade.`;
}

async function main() {
  const { chainId } = await ethers.provider.getNetwork();
  const dryRun = process.env.DRY_RUN !== "0";
  console.log(`Network:       ${network.name} (${chainId})${dryRun ? "  ** DRY RUN **" : ""}`);

  const diamond = envAddress("DIAMOND_ADDRESS");
  const usdc = envAddress("USDC_ADDRESS");
  const integrator = envAddress("INTEGRATOR");
  const safe = envAddress("SAFE");
  const gasAccount = envAddress("GAS_ACCOUNT");
  // The first three are immutable in the vault, so a wrong one cannot be repaired.
  if (chainId === BASE_MAINNET) {
    for (const [name, want] of Object.entries(ON_BASE)) {
      if (envAddress(name) !== want) throw new Error(`${name} must be ${want} on Base mainnet`);
    }
  }
  if ([diamond, usdc, integrator].includes(gasAccount)) {
    throw new Error("GAS_ACCOUNT is one of the contracts: the claim fees would be lost");
  }
  const start = await readProgramStart();
  await checkOwner(safe, chainId);
  const replaces = await checkPreviousVault(start, diamond, usdc, integrator);

  const decimals = await read<bigint>("USDC", usdc, "decimals() view returns (uint8)");
  if (decimals !== 6n) throw new Error(`USDC_ADDRESS has ${decimals} decimals, not 6`);
  await checkSameDiamondAndUsdc("INTEGRATOR", integrator, diamond, usdc);
  await checkMerchantInfo(integrator);

  // Also runs the constructor: it reverts unless the integrator is active on the Diamond.
  const [deployer] = await ethers.getSigners();
  const factory = await ethers.getContractFactory("CashbackVault");
  const args = [diamond, usdc, integrator, safe, gasAccount, start] as const;
  const { data } = await factory.getDeployTransaction(...args);
  const gas = await ethers.provider.estimateGas({ from: deployer?.address ?? safe, data });

  console.log(`Deployer:      ${deployer?.address ?? "(none)"}`);
  console.log(`Owner (Safe):  ${safe}`);
  console.log(`Gas account:   ${gasAccount}`);
  console.log(`Diamond:       ${diamond}`);
  console.log(`USDC:          ${usdc}`);
  console.log(`Integrator:    ${integrator}`);
  console.log(`Program start: ${start} (${new Date(Number(start) * 1000).toISOString()})`);
  console.log(`Replaces:      ${replaces}`);
  console.log(`Deploy gas:    ${gas}`);
  if (dryRun) {
    console.log("\nEvery check passed. Nothing was sent: set DRY_RUN=0 to deploy.");
    return;
  }
  if (!deployer) throw new Error(`No deployer account for network ${network.name}`);

  const vault = await factory.deploy(...args);
  const address = await vault.getAddress();
  const tx = vault.deploymentTransaction();
  // Printed before waiting: a sent transaction cannot be called back.
  console.log(`\nDeploy tx:     ${tx?.hash}`);
  console.log(`CashbackVault: ${address}`);
  // A local node mines only when a transaction arrives: more than one would never come.
  const isLive = chainId === BASE_MAINNET || chainId === BASE_SEPOLIA;
  const receipt = await tx?.wait(isLive ? 3 : 1);
  if (!receipt) throw new Error("no receipt for the deploy: look the transaction up by hand");
  console.log(`Deploy block:  ${receipt.blockNumber}`);

  const stored = [
    await vault.diamond(),
    await vault.usdc(),
    await vault.integrator(),
    await vault.owner(),
    await vault.gasAccount(),
    await vault.programStart(),
  ];
  if (stored.join() !== args.join()) {
    throw new Error(`The vault stored ${stored.join(", ")}. Do not use it.`);
  }
  console.log(`proxyImpl:     ${await vault.proxyImpl()}`);

  console.log("\nVerify command:");
  console.log(`  npx hardhat verify --network ${network.name} ${address} \\`);
  console.log(`    ${args.join(" ")}`);
  console.log("\nNext, from the Safe: setRoles, setCountry, setLaunchList, then send it USDC.");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
