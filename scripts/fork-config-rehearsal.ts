/**
 * REHEARSAL of the mainnet switch on a LOCAL COPY of Base mainnet. Nothing reaches mainnet.
 *
 * It makes a real Safe (2 of 4), deploys V4 under it with the live contracts as the
 * previous ones, builds the Safe's first batch from what V3 says on the copy, signs it
 * with two owners, and then compares every hold time and maximum with V3.
 *
 *   npx hardhat node --port 8546 --fork <BASE_MAINNET_RPC>
 *   npx hardhat run scripts/fork-config-rehearsal.ts --network fork
 *
 * FORK_PREVIOUS        optional: other previous integrators, newest first
 * LOGS_RPC, LOG_CHUNK  optional: an RPC of Base for V3's past events, and how many blocks
 *                      it takes per request (1000 if not given)
 *
 * Last run for V4: 2026-12-26, on a copy of Base mainnet (chain 8453) at block 75,437,000,
 * with V3, V2 and V1 as the previous contracts. All 22 checks passed. The RPC must serve
 * old blocks.
 */
import { ethers } from "hardhat";
import { errorText } from "./lib/chain";
import { printCalls } from "./lib/safeBatch";
import { firstBatch } from "./lib/safeSetup";
import {
  BASE,
  bySafe,
  check,
  checksPassed,
  deployV4,
  fromEnv,
  pastEvents,
  refused,
  requireFork,
} from "./lib/fork";

const DIAMOND = "0x4cad6eC90e65baBec9335cAd728DDC610c316368";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const V3_V2_V1 = [
  "0x1441d981B27392157d0670Fad43A0e3316d88409",
  "0xA012B6D5D6d74224C3B046780965D5EC7AAB20a5",
  "0x090f52ba89AAF85717Cce33b43bB05ab6d219e64",
];

async function main() {
  await requireFork(BASE);
  const previous = process.env.FORK_PREVIOUS
    ? fromEnv("FORK_PREVIOUS", "the previous integrators, newest first")
    : V3_V2_V1;

  console.log("\n1. A real Safe, and V4 under it");
  const d = await deployV4({ diamond: DIAMOND, usdc: USDC, previous });
  const i = d.integrator;
  await refused(
    () => i.connect(d.deployer).setTrustedRelayer(d.router.target),
    "the deploying wallet sets the Router",
    "OnlySuperAdmin"
  );

  console.log("\n2. The Safe's first batch, from V3's settings");
  const staff = (await ethers.getSigners()).slice(0, 4).map((s) => s.address);
  const jobs = [["PAUSER", "SUPPORT"], ["FINANCE"], ["MANAGER", "PAUSER"], ["FACE_CHECK"]];
  const source = await pastEvents();
  const plan = () =>
    firstBatch(ethers.provider, {
      integrator: i.target,
      router: d.router.target,
      jobsFile: JSON.stringify(staff.map((wallet, n) => ({ wallet, jobs: jobs[n] }))),
      ...source,
    });
  const batch = await plan();
  printCalls(batch.calls);
  for (const note of batch.notes) console.log(`Note: ${note}`);
  await bySafe(d.safe, d.owners, batch.calls);

  console.log("\n3. V4 compared with V3");
  const v3: any = new ethers.Contract(previous[0], i.interface, ethers.provider);
  check((await i.trustedRelayer()) === d.router.target, "the Router is set");
  check((await i.settlementPeriod()) === (await v3.settlementPeriod()), "same general hold time");
  for (const c of "ARS BOB BRL COP CUP ECU EGP EUR IDR INR KES MEX NGN PEN PHP USD VEN".split(
    " "
  )) {
    const code = ethers.encodeBytes32String(c);
    const same = async (name: string) => (await i[name](code)) === (await v3[name](code));
    check((await same("lockPeriod")) && (await same("perTxCap")), `${c}: same hold and maximum`);
  }
  check((await i.dailyLimit()) === 25n, "sales per day start at 25, whatever V3 has");
  check((await plan()).calls.length === 0, "a second plan finds nothing to do");
  console.log(`\n${checksPassed()} checks passed`);
}

main().catch((e) => {
  console.error(errorText(e));
  process.exitCode = 1;
});
