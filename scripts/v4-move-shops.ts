/**
 * Copies every shop of the old contracts to V4 (importMerchant), frozen ones as frozen: it
 * lists those. p2p.me has to have registered V4 the right way, also for a dry run.
 *
 *   SETUP=v4-setup.json npx hardhat run scripts/v4-move-shops.ts --network base          a dry run
 *   SETUP=v4-setup.json SEND=1 npx hardhat run scripts/v4-move-shops.ts --network base   sends
 *
 * Anyone may call importMerchant, so any wallet that can pay the gas will do. Money is not
 * moved: it stays on the old contract and is withdrawn there. A shop that nobody moves comes
 * over by itself at its first action on V4.
 *
 * Stop it at any moment and start it again: shops that are on V4 already are left out.
 * Exit code 1 if a shop could not be moved. Settings: see scripts/lib/v4Cli.ts.
 */
import { ethers } from "hardhat";
import { frozenStrangers, moveShops, shopsOf } from "./lib/switchToV4";
import { Env, Say, readOldContracts, run, start } from "./lib/v4Cli";

export async function main(env: Env, say: Say): Promise<number> {
  if (env.SEND && env.SEND !== "1")
    throw new Error("SEND can only be 1. Leave it out for a dry run");
  const { setup, net } = await start(env);
  // The wallet first: reading takes long, and must not be lost to a missing one.
  let signer = null;
  if (env.SEND === "1") {
    [signer] = await ethers.getSigners();
    if (!signer) throw new Error("there is no wallet to send with: see hardhat.config.ts");
  }
  const histories = await readOldContracts(net, setup, say);
  const shops = shopsOf(histories);

  if (signer) say(`\nSending from ${signer.address}`);
  const result = await moveShops(net, setup, shops, signer, (merchant, transaction) =>
    say(`  moved ${merchant} (${transaction})`)
  );

  say(`\n${shops.length} shops on the old contracts:`);
  say(`  ${result.alreadyThere.length} were on V4 already`);
  if (signer) say(`  ${result.moved.length} moved now`);
  else say(`  ${result.toMove.length} would be moved. DRY RUN, nothing was sent (SEND=1 sends)`);
  say(`  ${result.frozen.length} of them frozen`);
  for (const merchant of result.frozen) say(`    ${merchant}`);
  say(`  ${result.failed.length} could not be moved`);
  for (const { merchant, reason } of result.failed) say(`    ${merchant}: ${reason}`);
  if (result.notTried.length > 0) {
    say(`  ${result.notTried.length} not tried, because three in a row failed. Start it again:`);
    for (const merchant of result.notTried) say(`    ${merchant}`);
  }
  // Nothing to send for these: V4 looks at the old contracts when somebody signs up.
  const strangers = frozenStrangers(histories);
  if (strangers.length > 0) {
    say(`\n${strangers.length} frozen addresses never signed up. V4 freezes them if they do:`);
    for (const stranger of strangers) say(`  ${stranger}`);
  }
  return result.failed.length + result.notTried.length > 0 ? 1 : 0;
}

if (require.main === module) run(main);
