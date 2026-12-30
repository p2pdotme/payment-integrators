/**
 * Did every shop arrive on V4 as it was? Read only. Exit code 1 if anything differs.
 *
 *   SETUP=v4-setup.json npx hardhat run scripts/v4-compare.ts --network base
 *
 * For every shop: registered, frozen, name, currency, sector, the encrypted payout id byte by
 * byte, the daily limit (what scripts/v4-shop-limits.ts asks for), and whether p2p.me banned
 * the shop's proxy on an old contract, which does not reach V4 (freeze the shop on V4 if it
 * should stay out). It says so if p2p.me has no ban list. Then V3's payment links whose id V4
 * would take for one of its own. While it reads, it also says how much money is still on the
 * old contracts: shops must keep seeing it and withdraw it there.
 *
 * The first thing it prints is who must be frozen on V4 and is not. A freeze counts from every
 * old contract down to the one that has the shop, not from older ones (MerchantImportLib).
 *
 * A shop that changed its own name or payout id on V4 after the move is listed too: a person
 * has to look at the list. Settings: see scripts/lib/v4Cli.ts.
 */
import { compareShops, lostLinks, planLimits, shopsOf } from "./lib/switchToV4";
import { Env, Say, readOldContracts, run, start } from "./lib/v4Cli";

export async function main(env: Env, say: Say): Promise<number> {
  const { setup, net } = await start(env);
  const histories = await readOldContracts(net, setup, say);
  const plan = await planLimits(net, setup, histories);
  const differences = await compareShops(net, setup, histories, plan, say);

  const alarms = differences.filter((d) => d.alarm);
  if (alarms.length > 0) {
    say("\n!!!!!!!! FROZEN BEFORE, NOT FROZEN ON V4: freeze these shops on V4 now !!!!!!!!");
    for (const { merchant, old } of alarms) say(`!!! ${merchant} is frozen ${old}`);
  }
  say(`\n${shopsOf(histories).length} shops compared, ${differences.length} differences`);
  for (const d of differences) say(`  ${d.merchant} ${d.field}: ${d.old} -> ${d.v4}`);

  const lost = lostLinks(histories);
  say(`\n${histories[0].links.length} payment links on V3, V4 will not find ${lost.length}`);
  for (const id of lost) say(`  !!! ${id} ends like an id of V4: make this link again on V4`);

  return differences.length + lost.length > 0 ? 1 : 0;
}

if (require.main === module) run(main);
