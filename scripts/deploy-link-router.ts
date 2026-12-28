/**
 * Deploys a new LinkRouter for a V4 that already has one.
 *
 *   INTEGRATOR=0x… npx hardhat run scripts/deploy-link-router.ts --network baseSepolia
 *
 * The new Router continues the one in use, so links made on V4 keep their wallets. It does
 * nothing until the Safe sets it. Before that, switch link orders off
 * (setLinkOrdersEnabled(false)) and wait until no link order and no dispute about one is
 * open: they work only through the Router that placed them.
 *
 * Run it from a new clone, made with `git clone -c core.autocrlf=false`.
 *
 * Environment: INTEGRATOR; LOGS_RPC and LOG_CHUNK as for the deployment (optional).
 */
import { ethers, network } from "hardhat";
import { logsProvider, runScript } from "./lib/chain";
import { deployReplacementRouter } from "./lib/deployTerminal";

export async function main() {
  const [signer] = await ethers.getSigners();
  if (!signer) throw new Error("there is no wallet to send with: see hardhat.config.ts");
  const integrator = process.env.INTEGRATOR || "";
  if (!ethers.isAddress(integrator)) throw new Error(`INTEGRATOR: "${integrator}" is no address`);
  const { chainId } = await ethers.provider.getNetwork();
  const d = await deployReplacementRouter(signer, {
    integrator,
    logs: await logsProvider(chainId, ethers.provider),
    chunk: process.env.LOG_CHUNK ? Number(process.env.LOG_CHUNK) : undefined,
  });

  console.log(`Network          ${network.name} (chain ${chainId})`);
  console.log(`New Router       ${d.router}`);
  console.log(`Continues        ${d.previousRouter}`);
  console.log("\n=== Next steps ===");
  console.log("1. The Safe switches link orders off. Wait until no link order or dispute is open.");
  console.log("2. The Safe sets the Router: scripts/v4-safe-setup.ts with this ROUTER.");
  console.log("3. Relayer LINK_ROUTER_ADDRESS, app NEXT_PUBLIC_LINK_ROUTER_ADDRESS, the setup");
  console.log("   file's v4.router, and the sponsored contracts of the bundler account.");
  console.log("4. The Safe switches link orders on again.");
  console.log("\nVerify the source code:");
  console.log(
    `  npx hardhat verify --network ${network.name} ${d.router} ${integrator} ${d.previousRouter}`
  );
}

if (require.main === module) runScript(main);
