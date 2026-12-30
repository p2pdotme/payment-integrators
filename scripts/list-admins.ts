/**
 * Lists everybody with power on a deployed integrator, V4 or older, also its Router, or a
 * relayer that is none. It only reads.
 *
 *   INTEGRATOR_ADDRESS=0x… npx hardhat run scripts/list-admins.ts --network base
 *
 * The contracts cannot list their admins. So this reads every access event since the
 * deployment to learn the names, and then asks the contract what each one holds now
 * (scripts/lib/roles.ts). It stops if it notices that events are missing, because a list
 * with somebody missing is worse than none. But a node can leave out one event without a
 * sign. So when it matters, run this with two different nodes (LOGS_RPC).
 *
 * Environment (names only, see docs/integrators/merchant-terminal.env.example):
 *   INTEGRATOR_ADDRESS     the integrator
 *   LOGS_RPC, LOG_CHUNK    optional: another RPC for past events, blocks per request
 *
 * It reads old states of the chain, so the network's RPC must keep them (an archive node).
 */
import { ethers, network } from "hardhat";
import { codeSize, logsProvider, runScript } from "./lib/chain";
import { jobNames, OLD_ROLES, whoHasPower } from "./lib/roles";

export async function main() {
  const { INTEGRATOR_ADDRESS = "", LOG_CHUNK } = process.env;
  if (!ethers.isAddress(INTEGRATOR_ADDRESS)) {
    throw new Error(`INTEGRATOR_ADDRESS: "${INTEGRATOR_ADDRESS}" is not an address`);
  }
  const { chainId } = await ethers.provider.getNetwork();
  const p = await whoHasPower(ethers.provider, INTEGRATOR_ADDRESS, {
    logs: await logsProvider(chainId, ethers.provider),
    chunk: LOG_CHUNK ? Number(LOG_CHUNK) : undefined,
  });

  // Up to 23 bytes is still one person's wallet, see checkSafe.
  const isContract = codeSize(await ethers.provider.getCode(p.superAdmin)) > 23;
  console.log(
    `Integrator   ${INTEGRATOR_ADDRESS} on ${network.name}, ${p.v4 ? "V4" : "V3 or older"}`
  );
  console.log(
    `Super-admin  ${p.superAdmin} (${isContract ? "a contract" : "ONE PERSON'S WALLET"})`
  );
  if (p.pending !== ethers.ZeroAddress) {
    const until = new Date(p.pendingExpiry * 1000).toISOString();
    console.log(`Proposed     ${p.pending} as the next super-admin, until ${until}`);
  }
  if (p.router !== ethers.ZeroAddress) {
    console.log(`Router       ${p.router}, by its answers (its code is not compared here)`);
  }
  if (p.relayer !== ethers.ZeroAddress) {
    const what = "(NOT A ROUTER OF THIS CONTRACT), may act on orders or payouts";
    console.log(`Relayer      ${p.relayer} ${what}`);
  }

  console.log(`\n${p.holders.length} other wallet(s) with access:`);
  for (const h of p.holders) {
    const what = p.v4
      ? jobNames(h.jobs)
      : [h.owner && "OWNER", h.role && OLD_ROLES[h.role]].filter(Boolean).join(" + ");
    console.log(`  ${h.address}  ${what}`);
  }
  if (p.former.length) console.log(`\n${p.former.length} wallet(s) that had access once:`);
  for (const address of p.former) console.log(`  ${address}`);
}

if (require.main === module) runScript(main);
