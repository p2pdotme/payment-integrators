/**
 * Is the code on the chain exactly this source? Read only. Exit code 1 if anything differs.
 *
 *   SETUP=v4-setup.json npx hardhat run scripts/v4-compare-code.ts --network base
 *
 * For a second person, on their own computer: make a new clone with
 * `git clone -c core.autocrlf=false`, check out the commit that was deployed, run `npm ci`,
 * then this (hardhat compiles first). A hash of the source text is in the code, and git on
 * Windows can change the line ends without that setting.
 *
 * It compares every byte of the integrator, its four libraries, LinkRouter, TerminalPriceClient
 * and UserProxy, and the addresses inside the code with the setup file. So take the addresses
 * in that file from p2p.me and the old deployment, not from the person who deployed.
 *
 * It also says whether V4 obeys the Router it compared. What it cannot see is what else the
 * constructor stored: read superAdmin() and rolesOf() separately. The list of old contracts,
 * and how p2p.me registered V4, are checked by the other three scripts.
 * Settings: see scripts/lib/v4Cli.ts.
 */
import { artifacts, ethers } from "hardhat";
import { compareV4Code, routerNow } from "./lib/switchToV4";
import { Env, Say, run, start } from "./lib/v4Cli";

export async function main(env: Env, say: Say): Promise<number> {
  const { setup, net } = await start(env);
  const checks = await compareV4Code(net, setup, (name) => artifacts.getBuildInfo(name));
  for (const { name, address, bytes, expected, problems } of checks) {
    say(`${problems.length === 0 ? "same " : "OTHER"} ${name} ${address} (${bytes} bytes)`);
    for (const problem of problems) say(`      !!! ${problem}`);
    if (problems.length === 0 && Object.keys(expected).length > 0)
      say(`      inside it: ${Object.keys(expected).join(", ")}`);
  }
  const router = await routerNow(net, setup);
  const wrong = router !== ethers.ZeroAddress && router !== setup.v4.router;
  if (wrong) say(`!!! V4 obeys the Router ${router}, not this one: ${setup.v4.router}`);
  else if (router === setup.v4.router) say("V4 obeys this Router.");
  else say("V4 obeys no Router yet: run this again after the Safe's first batch.");

  const bad = checks.filter((check) => check.problems.length > 0).length;
  if (bad > 0) say(`\n${bad} contracts are NOT this source.`);
  else if (!wrong) say("\nAll code is exactly this source.");
  return bad > 0 || wrong ? 1 : 0;
}

if (require.main === module) run(main);
