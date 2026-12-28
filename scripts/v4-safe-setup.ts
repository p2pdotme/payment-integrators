/**
 * Writes the Safe's first batch for a new V4 integrator. It never sends anything.
 *
 *   npx hardhat run scripts/v4-safe-setup.ts --network baseSepolia
 *
 * The batch: the Router, V3's hold times and maximums per sale as they are now, and the
 * jobs of each person. Sales per day are not copied, V4 has its own start limit. A maximum
 * below 1 USDC means that V3 is closed for new payments: it is never copied or compared.
 *
 *   1. Run this. Read the printed calls.
 *   2. Upload the file OUT in the Safe app (Apps, Transaction Builder). A second person
 *      compares what the Safe shows with what this printed, before both sign.
 *   3. Run this again. It must say that there is nothing to do.
 *
 * Once the Router is set, this no longer copies V3's hold times and maximums: the Safe may
 * have chosen others for V4. It lists the differences, and FOLLOW_V3=1 puts them back into
 * the batch.
 *
 * At the end it says how p2p.me registered the integrator. It fails if that is wrong, or if
 * it came before the batch was signed.
 *
 * Environment (names only, see docs/integrators/merchant-terminal.env.example):
 *   INTEGRATOR, ROUTER     what deploy-merchant-terminal.ts printed
 *   JOBS_FILE              who gets which jobs, a file outside this repository:
 *                            [{ "wallet": "0x…", "jobs": ["PAUSER", "SUPPORT"] }]
 *                          Jobs: PAUSER, SUPPORT, MANAGER, FINANCE, FACE_CHECK. An empty
 *                          list takes all away
 *   OUT                    where to write the batch, outside this repository
 *   FOLLOW_V3=1            optional: copy V3's values although the Router is set
 *   SAFE_ADDRESS, SAFE_OWNERS, SAFE_SINGLETON, RELAX_SAFE_CHECK
 *                          as for the deployment: the Safe is checked once more
 *   LOGS_RPC, LOG_CHUNK    optional: another RPC for past events, blocks per request
 *
 * It reads old states of the chain, so the network's RPC must keep them (an archive node).
 */
import { artifacts, ethers } from "hardhat";
import * as fs from "fs";
import { logsProvider, runScript } from "./lib/chain";
import { isSameCode } from "./lib/deployTerminal";
import { outsideRepo, printCalls, writeBatch } from "./lib/safeBatch";
import { firstBatch, registration } from "./lib/safeSetup";
import { checkSafe, printSafe, safeFromEnv } from "./lib/superAdmin";

export async function main() {
  const { INTEGRATOR = "", ROUTER = "", JOBS_FILE = "", OUT = "", LOG_CHUNK } = process.env;
  for (const [name, value] of Object.entries({ INTEGRATOR, ROUTER })) {
    if (!ethers.isAddress(value)) throw new Error(`${name}: "${value}" is not an address`);
  }
  const jobs = outsideRepo(JOBS_FILE, "JOBS_FILE");
  const out = outsideRepo(OUT, "OUT");
  const env = safeFromEnv();
  const { chainId } = await ethers.provider.getNetwork();
  // The Router may place, cancel and mark link orders paid. Any contract can answer like one.
  const { deployedBytecode } = await artifacts.readArtifact("LinkRouter");
  if (!isSameCode(await ethers.provider.getCode(ROUTER), deployedBytecode.toLowerCase())) {
    throw new Error(
      `ROUTER: the code of ${ROUTER} is not this repository's LinkRouter. Run this from the ` +
        `commit that was deployed, in a new clone made with "git clone -c core.autocrlf=false". ` +
        `(Git on Windows can change the line ends, and then the code is another one.)`
    );
  }

  const batch = await firstBatch(ethers.provider, {
    integrator: INTEGRATOR,
    router: ROUTER,
    jobsFile: fs.readFileSync(jobs, "utf8"),
    followV3: process.env.FOLLOW_V3 === "1",
    logs: await logsProvider(chainId, ethers.provider),
    chunk: LOG_CHUNK ? Number(LOG_CHUNK) : undefined,
  });
  if (env.safe.toLowerCase() !== batch.safe.toLowerCase()) {
    throw new Error(`The super-admin of ${INTEGRATOR} is ${batch.safe}, not SAFE_ADDRESS`);
  }
  printSafe(
    await checkSafe(ethers.provider, batch.safe, {
      chainId,
      owners: env.owners,
      deployer: batch.deployer,
      singleton: env.singleton,
      relaxed: env.relaxed,
    })
  );
  console.log(`Integrator  ${INTEGRATOR}\n`);

  if (batch.calls.length) printCalls(batch.calls);
  for (const note of batch.notes) console.log(`Note: ${note}`);
  if (batch.unlikeV3.length) {
    console.log("\nV4 differs from V3, and this batch does NOT change that. V3 has:");
    for (const words of batch.unlikeV3) console.log(`  - ${words}`);
    console.log("Right after the first batch this is a mistake: run this again with FOLLOW_V3=1.");
    console.log("Later it is right if the Safe chose it.");
  }
  if (batch.calls.length) {
    writeBatch(out, {
      chainId,
      safe: batch.safe,
      name: "PayQR V4: first settings",
      description: `Router, hold times, maximums and jobs of ${INTEGRATOR}`,
      calls: batch.calls,
    });
    console.log(`\n${batch.calls.length} calls written to ${out}. Nothing was sent.`);
  } else if (!batch.unlikeV3.length) {
    console.log("\nNothing to do: the Router, hold times, maximums and jobs are as planned.");
  }

  console.log(`\n${await registration(ethers.provider, INTEGRATOR)}`);
}

if (require.main === module) runScript(main);
