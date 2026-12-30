/**
 * Deploys the V4 merchant terminal (the logic is in scripts/lib/deployTerminal.ts).
 *
 *   npx hardhat run scripts/deploy-merchant-terminal.ts --network baseSepolia
 *
 * The wallet that deploys only pays the gas. It has no power afterwards: the Safe is the
 * super-admin from the first second, so every setting is made by the Safe, in one batch
 * that two people sign (scripts/v4-safe-setup.ts). That is why the Safe is checked first,
 * and why nothing is deployed when the check fails.
 *
 * Run it from a new clone, made with `git clone -c core.autocrlf=false`. A hash of the source
 * text is in the code, and git on Windows can change the line ends without that setting. Then
 * nobody could check the code from another clone, so the script stops before it sends anything.
 *
 * You can stop this script at any time and run it again with the same wallet: it finds
 * what is already deployed and goes on from there. It sends nothing a second time.
 *
 * Environment (names only, see docs/integrators/merchant-terminal.env.example):
 *   DIAMOND_ADDRESS, USDC_ADDRESS
 *   SAFE_ADDRESS           the Safe: exactly 2 signatures needed, no modules, no guard
 *   SAFE_OWNERS            the four people's wallets, comma-separated. The Safe must have
 *                          exactly these owners
 *   PREVIOUS_INTEGRATORS   comma-separated, NEWEST FIRST, at most five. Their merchants are
 *                          carried over. This list can NEVER be changed later. "none" for
 *                          a first deployment
 *   PREVIOUS_ROUTER        the Router of the newest previous integrator, so that its payment
 *                          links keep working. "none" if it has no Router
 *   SAFE_SINGLETON         only for a Safe version the script does not know: the contract
 *                          its code comes from, after you found it on the Safe team's list
 *   RELAX_SAFE_CHECK=1     testnets only: problems with the Safe become warnings
 *   DEPLOY_AGAIN=1         this wallet has the same contract with other settings, and you
 *                          want one more. To replace only V4's Router, use
 *                          scripts/deploy-link-router.ts
 *   LOGS_RPC, LOG_CHUNK    optional: another RPC for past events, blocks per request
 *
 * It reads old states of the chain, so the network's RPC must keep them (an archive node).
 * Reading all past events of the newest previous integrator can take some minutes.
 *
 * INTERNAL CUSTODY: the integrator holds ALL merchant USDC itself, there is no vault.
 * Money and book-keeping in one contract make "it has at least what it owes" a property
 * of that contract alone, and a new version needs no move of money: it is a fresh
 * deployment, and the old one stays live until its merchants have withdrawn.
 */
import { ethers, network } from "hardhat";
import { logsProvider, runScript } from "./lib/chain";
import { proposalFor, registrationCalls } from "./lib/registration";
import { deployMerchantTerminal } from "./lib/deployTerminal";
import { listOf, printSafe, safeFromEnv } from "./lib/superAdmin";

/** An unset variable is a mistake. "none" is a decision. */
function decided(name: string): string {
  const value = (process.env[name] || "").trim();
  if (!value) throw new Error(`Set ${name}, or "none" if there is none`);
  return value === "none" ? "" : value;
}

export async function main() {
  const [signer] = await ethers.getSigners();
  if (!signer) throw new Error("there is no wallet to send with: see hardhat.config.ts");
  const { chainId } = await ethers.provider.getNetwork();
  const previous = listOf(decided("PREVIOUS_INTEGRATORS"));
  const input = {
    diamond: process.env.DIAMOND_ADDRESS || "",
    usdc: process.env.USDC_ADDRESS || "",
    ...safeFromEnv(),
    previous,
    previousRouter: decided("PREVIOUS_ROUTER") || ethers.ZeroAddress,
    again: process.env.DEPLOY_AGAIN === "1",
    logs: await logsProvider(chainId, ethers.provider),
    chunk: process.env.LOG_CHUNK ? Number(process.env.LOG_CHUNK) : undefined,
  };
  console.log(`Network     ${network.name} (chain ${chainId})`);
  console.log(`Wallet      ${signer.address}, only pays the gas\n`);

  const d = await deployMerchantTerminal(signer, input);

  console.log("\n=== Deployed, read back and compared ===");
  console.log(`Integrator  ${d.integrator}`);
  console.log(`Router      ${d.router}`);
  console.log(`Price list  ${d.priceClient}`);
  console.log(`proxyImpl   ${d.proxyImpl}`);
  for (const [name, address] of Object.entries(d.libraries)) console.log(`  ${name}  ${address}`);
  console.log(`Diamond     ${input.diamond}`);
  console.log(`USDC        ${input.usdc}`);
  console.log(`Previous    ${previous.join(", ") || "none"} (newest first)`);
  printSafe(d.safe);
  console.log(d.sent.length ? `Sent now    ${d.sent.join(", ")}` : "Nothing had to be sent.");
  if (!previous.length) {
    console.log("There is no previous integrator to compare with, so check by hand that USDC is");
    console.log("the right token of this chain. It is fixed for ever.");
  }

  console.log("\n=== Next steps ===");
  console.log("1. The Safe's first batch. Until two people signed it, no payment link works:");
  console.log("     INTEGRATOR, ROUTER, JOBS_FILE and OUT, see scripts/v4-safe-setup.ts");

  console.log(
    "\n2. p2p.me registers the integrator, only after step 1. Before the Safe has set the"
  );
  console.log("   hold times, the money of new sales would be locked for 10 minutes only.");
  console.log("   It takes two of their Safes: the Marketing Safe proposes each call first, then");
  console.log("   the Dev Safe sends it. To the Diamond, from their side:");
  for (const c of await registrationCalls(
    ethers.provider,
    input.diamond,
    d.integrator,
    d.proxyImpl
  )) {
    const proposal = await proposalFor(ethers.provider, input.diamond, c.data);
    if (proposal) {
      console.log(`     Marketing Safe: ${proposal.words}`);
      console.log(`     data ${proposal.data}`);
    }
    console.log(`     Dev Safe: ${c.words}`);
    console.log(`     data ${c.data}`);
  }
  console.log(
    "   Last argument true = the cancel callback. Without it a cancelled order keeps its"
  );
  console.log("   place in the merchant's daily limit, and nothing reports it. Afterwards run");
  console.log("   scripts/v4-safe-setup.ts once more: it says whether the registration is right.");

  console.log(
    "\n3. Verify the source code (the list has to be in a file, not on the command line):"
  );
  const args = JSON.stringify([input.diamond, input.usdc, d.safe.address, previous]);
  const libs = JSON.stringify(d.libraries);
  const verify = `npx hardhat verify --network ${network.name}`;
  console.log(`     args.js:  module.exports = ${args};`);
  console.log(`     libs.js:  module.exports = ${libs};`);
  console.log(`     ${verify} --constructor-args args.js --libraries libs.js ${d.integrator}`);
  console.log(`     ${verify} ${d.router} ${d.integrator} ${input.previousRouter}`);
  console.log(`     ${verify} ${d.priceClient}`);
  for (const a of Object.values(d.libraries)) console.log(`     ${verify} ${a}`);

  console.log("\n4. Settings that say nothing when they are missing:");
  console.log("   Relayer");
  console.log(`     INTEGRATOR_ADDRESS         ${d.integrator}`);
  console.log(`     LINK_ROUTER_ADDRESS        ${d.router}`);
  console.log(`     CLIENT_ADDRESS             ${d.priceClient}`);
  console.log("     PREVIOUS_CONTRACTS         the old integrators and Routers");
  console.log("     PREVIOUS_CONTRACT_SCAN_FROM_BLOCK");
  console.log(
    "                                the block up to which the relayer has read them. It"
  );
  console.log("                                does not start on a live chain without this");
  console.log("     LINK_KEY_MASTER            stays as it is: a new one breaks every link");
  console.log(
    "     ENTRYPOINT_ADDRESS, ACCOUNT_FACTORY_ADDRESS, ACCOUNT_FACTORY_KIND, BUNDLER_URL,"
  );
  console.log("     PAYMASTER_URL, BUNDLER_SECRET, SPONSOR_VERIFIER_SECRET (sponsoring stops");
  console.log("     without the last one)");
  console.log("   Bundler account");
  console.log(
    "     sponsored contracts        the new Router (the old one until its links are done)"
  );
  console.log("     server verifier            https://<relayer>/api/sponsor-check");
  console.log("   Merchant app");
  console.log("     NEXT_PUBLIC_CONTRACT_ADDRESS, NEXT_PUBLIC_LINK_ROUTER_ADDRESS,");
  console.log("     NEXT_PUBLIC_CLIENT_ADDRESS");
  console.log(
    "     NEXT_PUBLIC_PREV_CONTRACT_ADDRESSES: the old integrators, so that merchants can"
  );
  console.log("     still withdraw what they have there");

  console.log("\n5. V3 and older stay live. They go under the same Safe:");
  console.log("     scripts/handoff-super-admin.ts");
}

if (require.main === module) runScript(main);
