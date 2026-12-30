/**
 * Which shops need their own limit on V4, where all others start with 25 sales a day? Read only.
 *
 *   SETUP=v4-setup.json npx hardhat run scripts/v4-shop-limits.ts --network base
 *
 * It reads every order of all old contracts and lists each shop that had more than 25 sales on
 * any UTC day (all versions added together): it keeps 25. And each shop with its own limit on
 * V3: it keeps that number. This can be done before p2p.me registers V4.
 *
 * Files, in OUT_FOLDER (if not given: payqr-v4-switch in your home folder). It must be outside
 * this repository, because the repository is public and the lists hold the wallets of shops.
 *
 *   shop-limits-<block>.json                 the full list
 *   shop-limits-<block>-batch-1-of-2.json    for the Safe's Transaction Builder, 50 calls each
 *   shop-limits-<block>-ceiling-first.json   shops V4 would refuse: the Safe has to raise
 *                                            setMerchantDailyCeiling first, then run this again
 *
 * After the batches are signed, run it again: every shop must be "already set" then.
 * Settings: see scripts/lib/v4Cli.ts.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { outsideRepo } from "./lib/safeBatch";
import { limitBatches, planLimits } from "./lib/switchToV4";
import { Env, Say, readOldContracts, run, start } from "./lib/v4Cli";

export async function main(env: Env, say: Say): Promise<number> {
  const { setup, net } = await start(env);
  // The folder first: reading takes long, and must not be lost to a bad one.
  const folder = outsideRepo(
    env.OUT_FOLDER || path.join(os.homedir(), "payqr-v4-switch"),
    "OUT_FOLDER"
  );
  if (fs.existsSync(folder) && !fs.statSync(folder).isDirectory())
    throw new Error(`OUT_FOLDER is a file, not a folder: ${folder}`);
  fs.mkdirSync(folder, { recursive: true });

  const histories = await readOldContracts(net, setup, say, { mayBeUnregistered: true });
  const plan = await planLimits(net, setup, histories);
  const write = (ending: string, content: unknown) => {
    const file = path.join(folder, `shop-limits-${net.toBlock}${ending}.json`);
    fs.writeFileSync(file, JSON.stringify(content, null, 2) + "\n");
    say(`written: ${file}`);
  };

  say(
    `\n${plan.shops.length} shops need their own limit on V4 (all others: ${plan.limitForAll} a day):`
  );
  say(`  ${plan.alreadySet.length} already have the right limit on V4`);
  say(`  ${plan.toSet.length} are in the batches`);
  say(`  ${plan.outOfRange.length} need the Safe first`);
  say(`  ${plan.otherLimitOnV4.length} have another own limit on V4`);

  write("", plan.shops);
  const batches = limitBatches(setup, plan);
  batches.forEach((batch, i) => write(`-batch-${i + 1}-of-${batches.length}`, batch));

  if (plan.outOfRange.length > 0) {
    say(`\nV4 allows own limits from ${plan.lowest} to ${plan.ceiling}. The Safe has to change`);
    say("that first (setMerchantDailyCeiling), then run this again. Not in the batches:");
    for (const row of plan.outOfRange) say(`  ${row.merchant} needs ${row.wantedLimit}`);
    write("-ceiling-first", plan.outOfRange);
  }
  if (plan.otherLimitOnV4.length > 0) {
    say("\nSomebody gave these shops another limit on V4. Left alone, please look at them:");
    for (const row of plan.otherLimitOnV4)
      say(`  ${row.merchant} has ${row.limitOnV4}, by this list ${row.wantedLimit}`);
  }
  const busy = plan.shops.filter((row) => row.highestDay > row.wantedLimit);
  if (busy.length > 0) {
    say("\nThese shops once sold more on a day than the limit they get. Is it enough?");
    for (const row of busy)
      say(`  ${row.merchant} sold ${row.highestDay}, gets ${row.wantedLimit}`);
  }
  return 0;
}

if (require.main === module) run(main);
