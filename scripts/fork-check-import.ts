/**
 * FORK CHECK: real shops of the old contracts are carried over to V4 with their data.
 *
 *   npx hardhat node --port 8546 --fork <BASE_SEPOLIA_RPC>
 *   FORK_MERCHANTS=0x…,0x… npx hardhat run scripts/fork-check-import.ts --network fork
 *
 * FORK_MERCHANTS: wallets of shops that are registered on one of the old contracts. The
 * first ones are carried over by a call for them; the last one just makes a payment link,
 * and must be carried over by that alone.
 * LOGS_RPC, LOG_CHUNK: optional, for the old contracts' past events. See fork-e2e.ts.
 *
 * It runs on a local copy only. Last run for V4: 2026-12-26, on a copy of Base Sepolia
 * (chain 84532) at block 76,779,000, with 8 shops of all three old contracts, none of them
 * frozen. All 65 checks passed.
 */
import { ethers } from "hardhat";
import { errorText } from "./lib/chain";
import {
  as,
  BASE_SEPOLIA,
  check,
  checksPassed,
  deployV4,
  fromEnv,
  refused,
  requireFork,
  tx,
} from "./lib/fork";

const PREVIOUS = [
  "0x4c4223DdfD0cc1a252013FBA4b8444eECda8A236",
  "0x2Edcf5E918F181d8CE5b15827a78Ebd83A0efDd6",
  "0x10A08aa7D5078C7210Ba848941ACC36982701eAf", // the oldest, without a business sector
];
const DIAMOND = "0xeb0BB8E3c014D915D9B2df03aBB130a1Fb44beb9";
const USDC = "0x4095fE4f1E636f11A95820BA2bB87F335Bd1040d";
const INR = ethers.encodeBytes32String("INR");

async function main() {
  await requireFork(BASE_SEPOLIA);
  const shops = fromEnv("FORK_MERCHANTS", "shops of the old contracts");
  const { integrator: i } = await deployV4({ diamond: DIAMOND, usdc: USDC, previous: PREVIOUS });

  /** The shop's data on the contract it came from. */
  const before = (contract: string, shop: string) =>
    new ethers.Contract(
      contract,
      [
        "function merchants(address) view returns (address, bytes payout, string name, bytes32 currency, uint256, bool frozen)",
      ],
      ethers.provider
    ).merchants(shop);
  const compare = async (shop: string, receipt: any) => {
    const [event] = receipt.logs
      .map((l: any) => i.interface.parseLog(l))
      .filter((e: any) => e?.name === "MerchantImported");
    check(!!event, `${shop} was carried over`);
    const old = await before(event.args.fromIntegrator, shop);
    const now = await i.getMerchantInfo(shop);
    check(now.isRegistered, `  from ${event.args.fromIntegrator}, registered now`);
    check(now.shopName === old.name, `  same name`);
    check(now.encPayoutId === old.payout, `  same payout data`);
    // An old "inr" becomes "INR", every other currency code stays as it is.
    const code = (c: string) => ethers.decodeBytes32String(c).toUpperCase();
    check(code(now.currency) === code(old.currency), `  same currency ${code(now.currency)}`);
    check(now.isFrozen === old.frozen, `  frozen: ${now.isFrozen}, as before`);
  };

  const last = shops[shops.length - 1];
  for (const shop of shops.slice(0, -1)) {
    check(!(await i.registered(shop)), `${shop} is not on V4 yet`);
    await compare(shop, await tx(i.importMerchant(shop)));
    check(!(await i.importMerchant.staticCall(shop)), "  a second time nothing happens");
  }

  check(!(await i.registered(last)), `${last} is not on V4 yet`);
  const shop = i.connect(await as(last));
  await compare(last, await tx(shop.createLink(1, 0, INR, 0, 0, "0x")));
  check((await i.getMerchantLinkCount(last)) === 1n, "  and has the link, without registering");
  await refused(
    () => shop.registerMerchant("0x", "Fresh try", "INR", ethers.encodeBytes32String("Retail")),
    "a shop that was carried over cannot register again",
    "AlreadyRegistered"
  );
  console.log(`\n${checksPassed()} checks passed`);
}

main().catch((e) => {
  console.error(errorText(e));
  process.exitCode = 1;
});
