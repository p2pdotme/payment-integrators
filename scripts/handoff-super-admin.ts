/**
 * FOR V3 AND OLDER. Puts an old integrator under the team's Safe.
 *
 * V4 does not need this: it has the Safe from its constructor on. The older contracts
 * started with the deploying wallet as super-admin, and they stay live until their
 * merchants have withdrawn.
 *
 * Run it for each old contract, in this order (the network is the one the contract is on):
 *
 *   ACTION=propose   the current super-admin proposes the Safe. This SENDS a transaction.
 *                    Nothing changes yet, and the Safe has 7 days to accept.
 *   ACTION=batch     writes the Safe's batch: accept, take out a relayer that is not
 *                    its Router, remove every other owner, take away every role.
 *                    Sends nothing. Two people check and sign it in the Safe app (Apps,
 *                    Transaction Builder).
 *   ACTION=status    is it done? Lists what is still open, and exits with 1 if anything is.
 *                    A node can leave out an event without a sign, and with it somebody who
 *                    still has a role. So run it with two different nodes (LOGS_RPC).
 *
 * The old contracts give a merchant's freeze to one person with SUPPORT. After the batch
 * only the Safe can freeze there. If somebody has to keep a role on an old contract, take
 * that line out of the batch before signing; `status` will then keep listing it.
 *
 * Environment (names only, see docs/integrators/merchant-terminal.env.example):
 *   INTEGRATOR             the old integrator
 *   SAFE_ADDRESS, SAFE_OWNERS, SAFE_SINGLETON, RELAX_SAFE_CHECK
 *                          as for the V4 deployment: the same Safe, the same check
 *   OUT                    for ACTION=batch: the file to write, outside this repository
 *   LOGS_RPC, LOG_CHUNK    optional: another RPC for past events, blocks per request
 *
 * It reads old states of the chain, so the network's RPC must keep them (an archive node).
 */
import { ethers } from "hardhat";
import { logsProvider, runScript } from "./lib/chain";
import { isV4, whoHasPower } from "./lib/roles";
import { outsideRepo, printCalls, writeBatch } from "./lib/safeBatch";
import {
  checkSafe,
  handoverBlocked,
  handoverCalls,
  handoverOpenPoints,
  printSafe,
  proposeHandover,
  safeFromEnv,
} from "./lib/superAdmin";

export async function main() {
  const { ACTION = "", INTEGRATOR = "", OUT = "", LOG_CHUNK } = process.env;
  if (!["propose", "batch", "status"].includes(ACTION)) {
    throw new Error('Set ACTION to "propose", "batch" or "status"');
  }
  if (!ethers.isAddress(INTEGRATOR)) throw new Error("Set INTEGRATOR to the old integrator");
  const out = ACTION === "batch" ? outsideRepo(OUT, "OUT") : "";
  const provider = ethers.provider;
  if (await isV4(provider, INTEGRATOR)) {
    throw new Error(`${INTEGRATOR} is a V4 contract: it has been under a Safe from the start`);
  }

  const { chainId } = await provider.getNetwork();
  const env = safeFromEnv();
  const signer = ACTION === "propose" ? (await ethers.getSigners())[0] : undefined;
  if (ACTION === "propose" && !signer) {
    throw new Error("there is no wallet to send with: see hardhat.config.ts");
  }
  const info = await checkSafe(provider, env.safe, {
    chainId,
    owners: env.owners,
    outgoing: signer?.address,
    singleton: env.singleton,
    relaxed: env.relaxed,
  });
  const safe = info.address;
  printSafe(info);
  console.log(`Integrator  ${INTEGRATOR}\n`);

  if (signer) {
    await proposeHandover(signer, INTEGRATOR, safe);
    console.log("Next: ACTION=batch");
    return;
  }

  const power = await whoHasPower(provider, INTEGRATOR, {
    logs: await logsProvider(chainId, provider),
    chunk: LOG_CHUNK ? Number(LOG_CHUNK) : undefined,
  });

  /** What is still open. Nothing found is no proof, and it says so. */
  const report = () => {
    const open = handoverOpenPoints(safe, power);
    for (const point of open) console.log(`OPEN: ${point}`);
    console.log(
      open.length
        ? "\nNOT DONE."
        : "DONE: nobody but the Safe has power here, by what this node's events say. A node can " +
            "leave one out without a sign: run this again with another node (LOGS_RPC)."
    );
    if (open.length) process.exitCode = 1;
  };
  if (ACTION === "status") return report();

  const now = (await provider.getBlock("latest"))!.timestamp;
  const blocked = handoverBlocked(safe, power, now);
  if (blocked) throw new Error(`The Safe's batch would fail: ${blocked}`);
  const calls = handoverCalls(INTEGRATOR, safe, power);
  if (!calls.length) {
    console.log("There is nothing for the Safe to sign.");
    return report();
  }
  printCalls(calls);
  writeBatch(out, {
    chainId,
    safe,
    name: "PayQR: old integrator under the Safe",
    description: `Take over ${INTEGRATOR} and remove everybody else's access`,
    calls,
  });
  console.log(`\n${calls.length} calls written to ${out}. Nothing was sent.`);
}

if (require.main === module) runScript(main);
