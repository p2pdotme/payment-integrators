/**
 * FORK END-TO-END: V4 against the REAL state of Base Sepolia.
 *
 *   npx hardhat node --port 8546 --fork <BASE_SEPOLIA_RPC>
 *   FORK_MERCHANT=0x… FORK_P2P_MERCHANTS=0x…,0x… \
 *     npx hardhat run scripts/fork-e2e.ts --network fork
 *
 * FORK_MERCHANT        a shop with currency INR that is registered on PREVIOUS[0]
 * FORK_P2P_MERCHANTS   liquidity providers that take orders on Base Sepolia
 * LOGS_RPC, LOG_CHUNK  optional: an RPC of Base Sepolia for the old contract's past events,
 *                      and how many blocks it takes per request (1000 if not given)
 *
 * The RPC of the copy has to serve OLD blocks: the script looks for the blocks in which the
 * old contracts were made. The chain makes five blocks a second, so their events lie
 * millions of blocks back: give LOG_CHUNK the highest number your RPC takes.
 *
 * Against the contracts ALREADY deployed on Base Sepolia (the exact bytecode that is
 * waiting to be registered), instead of a fresh copy:
 *   FORK_INTEGRATOR=0x… FORK_ROUTER=0x… FORK_CLIENT=0x… FORK_PAYMENT_LINKS_LIB=0x…
 *
 * Last run for V4: 2026-12-26, on a copy of Base Sepolia (chain 84532) at block 76,779,000.
 * All 43 checks passed with its own V4. The way with FORK_INTEGRATOR was not run: V4 is not
 * deployed on Base Sepolia yet.
 *
 * Nothing here touches the live network. On a local fork it:
 *   - makes a REAL Safe (2 of 4) and deploys V4 under it, as the deploy script does;
 *   - registers it on the REAL Diamond (impersonating the Diamond's owner), with the
 *     cancel callback ON;
 *   - runs real orders through the REAL Diamond with a REAL P2P merchant (impersonated):
 *     a counter sale, a payment-link sale, a customer cancel (the cancel callback gives
 *     back the link's use and the place in the daily limit);
 *   - checks that the daily limit binds link sales, and who may change it;
 *   - checks that a real old shop is carried over, and that a freeze on the old
 *     integrator arrives frozen;
 *   - puts the REAL old integrator under the same Safe, and checks that nobody else keeps
 *     any power there.
 * Exits non-zero on the first failed check.
 */
import { ethers } from "hardhat";
import { errorText } from "./lib/chain";
import { getIntegratorConfig } from "./lib/diamond";
import { registrationCalls } from "./lib/registration";
import {
  as,
  BASE_SEPOLIA,
  bySafe,
  check,
  checksPassed,
  deployV4,
  fromEnv,
  pastEvents,
  refused,
  requireFork,
  tx,
} from "./lib/fork";
import { whoHasPower } from "./lib/roles";
import { handoverCalls, proposeHandover } from "./lib/superAdmin";

const DIAMOND = "0xeb0BB8E3c014D915D9B2df03aBB130a1Fb44beb9";
const USDC = "0x4095fE4f1E636f11A95820BA2bB87F335Bd1040d";
const PREVIOUS = [
  "0x4c4223DdfD0cc1a252013FBA4b8444eECda8A236",
  "0x2Edcf5E918F181d8CE5b15827a78Ebd83A0efDd6",
  "0x10A08aa7D5078C7210Ba848941ACC36982701eAf",
];
const INR = ethers.encodeBytes32String("INR");
const RETAIL = ethers.encodeBytes32String("Retail");
const CIRCLE_INR = 1;
const PK = "04" + "ab".repeat(64);
const USDC6 = (n: number) => BigInt(n) * 1_000_000n;
const JOB = { SUPPORT: 2, MANAGER: 4 };

const DIAMOND_ABI = [
  "function owner() view returns (address)",
  "function acceptOrder(uint256,string,string)",
  "function completeOrder(uint256,string)",
  "function paidBuyOrder(uint256)",
  "function getOrdersById(uint256) view returns (tuple(uint256 amount,uint256 fiatAmount,uint256 placedTimestamp,uint256 completedTimestamp,uint256 userCompletedTimestamp,address acceptedMerchant,address user,address recipientAddr,string pubkey,string encUpi,bool userCompleted,uint8 status,uint8 orderType,tuple(uint8 raisedBy,uint8 status,uint256 redactTransId,uint256 accountNumber) disputeInfo,uint256 id,string userPubKey,string encMerchantUpi,uint256 acceptedAccountNo,uint256[] assignedAccountNos,bytes32 currency,uint256 preferredPaymentChannelConfigId,uint256 circleId))",
];
const STATUS = ["PLACED", "ACCEPTED", "PAID", "COMPLETED", "CANCELLED"];

type Call = { to: string; data: string };

/** The contracts under test, and a way to act as their Safe. */
async function contracts() {
  const { FORK_INTEGRATOR, FORK_ROUTER, FORK_CLIENT, FORK_PAYMENT_LINKS_LIB } = process.env;
  if (!FORK_INTEGRATOR) {
    const v4 = await deployV4({ diamond: DIAMOND, usdc: USDC, previous: PREVIOUS });
    await refused(
      () => bySafe(v4.safe, v4.owners.slice(0, 1), [{ to: v4.safe, data: "0x" }]),
      "one signature alone cannot make the Safe do anything",
      "GS020" // the Safe's code for: not enough signatures
    );
    await refused(
      () => v4.integrator.connect(v4.deployer).setTrustedRelayer(v4.router.target),
      "the deploying wallet sets the Router",
      "OnlySuperAdmin"
    );
    return {
      I: v4.integrator,
      router: v4.router,
      client: v4.priceClient,
      linksLib: v4.libraries.PaymentLinksLib,
      safe: v4.safe,
      safeSends: (calls: Call[]) => bySafe(v4.safe, v4.owners, calls),
    };
  }
  console.log("(the contracts that are deployed on Base Sepolia)");
  const I: any = await ethers.getContractAt("MerchantTerminalIntegrator", FORK_INTEGRATOR);
  const router: any = await ethers.getContractAt("LinkRouter", FORK_ROUTER!);
  check((await router.integrator()) === I.target, "the deployed Router belongs to it");
  const safe: string = await I.superAdmin();
  const acting = await as(safe); // the signatures of the real Safe are not on this computer
  const safeSends = async (calls: Call[]) => {
    for (const { to, data } of calls) await tx(acting.sendTransaction({ to, data }));
  };
  return { I, router, client: FORK_CLIENT!, linksLib: FORK_PAYMENT_LINKS_LIB!, safe, safeSends };
}

async function main() {
  await requireFork(BASE_SEPOLIA);
  const [REAL_MERCHANT] = fromEnv("FORK_MERCHANT", "a shop of the newest old contract");
  const P2P_CANDIDATES = fromEnv("FORK_P2P_MERCHANTS", "liquidity providers on Base Sepolia");
  const [agent, customer, stranger, support, manager] = await ethers.getSigners();
  const diamond: any = new ethers.Contract(DIAMOND, DIAMOND_ABI, ethers.provider);
  const usdc: any = new ethers.Contract(
    USDC,
    ["function balanceOf(address) view returns (uint256)"],
    ethers.provider
  );

  console.log("\n1. V4 under a Safe");
  const { I, router, client, linksLib, safe, safeSends } = await contracts();
  const IA: string = I.target;
  const size = (await ethers.provider.getCode(IA)).length / 2 - 1;
  check(size <= 24576, `the integrator fits EIP-170 (${size} bytes)`);
  const bySafeOnV4 = (name: string, args: unknown[]) =>
    safeSends([{ to: IA, data: I.interface.encodeFunctionData(name, args) }]);

  console.log("\n2. The Safe names the Router and gives out jobs");
  await bySafeOnV4("setTrustedRelayer", [router.target]);
  await bySafeOnV4("setRoles", [support.address, JOB.SUPPORT]);
  await bySafeOnV4("setRoles", [manager.address, JOB.MANAGER]);
  check((await I.trustedRelayer()) === router.target, "the Router may place link orders");
  check((await I.rolesOf(manager.address)) === BigInt(JOB.MANAGER), "MANAGER has exactly one job");

  console.log("\n3. Registration on the REAL Diamond (fork only: impersonating its owner)");
  const dAdmin = await as(await diamond.owner());
  const proxyImpl: string = await I.proxyImpl();
  for (const c of await registrationCalls(ethers.provider, DIAMOND, IA, proxyImpl)) {
    await tx(dAdmin.sendTransaction({ to: DIAMOND, data: c.data }));
    console.log(`  ${c.words}`);
  }
  const config = await getIntegratorConfig(ethers.provider, DIAMOND, IA);
  check(config.isActive && !config.usdcThroughIntegrator, "active, USDC goes to the proxy");
  check(config.cancelCallbackEnabled, "the cancel callback is ON");
  check(config.proxyImpl === proxyImpl, "with the integrator's own proxy code");

  console.log("\n4. A REAL old shop is carried over, without registering");
  const m = await as(REAL_MERCHANT);
  const old: any = new ethers.Contract(
    PREVIOUS[0],
    [
      "function merchants(address) view returns (address, bytes payout, string name, bytes32 currency, uint256, bool frozen)",
      "function registerMerchant(bytes,string,string,bytes32)",
      "function freezeMerchant(address)",
      "function superAdmin() view returns (address)",
      "function ownerCount() view returns (uint256)",
      "function roleOf(address) view returns (uint8)",
    ],
    ethers.provider
  );
  check(!(await I.registered(REAL_MERCHANT)), "the shop is not on V4 yet");
  await tx(I.connect(stranger).importMerchant(REAL_MERCHANT));
  const before = await old.merchants(REAL_MERCHANT);
  const info = await I.getMerchantInfo(REAL_MERCHANT);
  check(
    info.shopName === before.name && info.encPayoutId === before.payout,
    "same name and payout"
  );
  check(info.currency === INR && !info.isFrozen, "INR, not frozen");

  /** Finds out which real P2P merchant the Diamond chose, and accepts as them. */
  async function acceptAsAssigned(id: bigint) {
    // Asks each candidate for this order only: fetchMerchantAssignedOrders walks through a
    // merchant's whole history, which a fork loads place by place from the remote RPC.
    for (const c of P2P_CANDIDATES) {
      const p2p = await as(c);
      try {
        await diamond.connect(p2p).acceptOrder.staticCall(id, "fork-e2e", "fork-e2e");
      } catch {
        continue; // not theirs. If it is nobody's, the error below says so
      }
      await tx(diamond.connect(p2p).acceptOrder(id, "fork-e2e", "fork-e2e"));
      return p2p;
    }
    const o = await diamond.getOrdersById(id);
    throw new Error(`Order ${id} went to none of FORK_P2P_MERCHANTS (${o.assignedAccountNos})`);
  }
  const status = async (id: bigint) => STATUS[Number((await diamond.getOrdersById(id)).status)];
  const lastPlaced = async () => {
    const events = await I.queryFilter(I.filters.OrderPlaced(), -5);
    return events[events.length - 1].args[0] as bigint;
  };
  const deposited = async () => (await I.getMerchantBalance(REAL_MERCHANT)).totalDeposited;

  console.log("\n5. Counter sale through the REAL Diamond, with a REAL P2P merchant");
  const start: bigint = await deposited();
  await tx(I.connect(m).userPlaceOrder(client, 2, USDC6(1), INR, CIRCLE_INR, PK));
  const pos = await lastPlaced();
  check((await status(pos)) === "PLACED", `order ${pos} placed`);
  const p2p = await acceptAsAssigned(pos);
  check((await status(pos)) === "ACCEPTED", "accepted by the real P2P merchant");
  await tx(diamond.connect(m).paidBuyOrder(pos));
  check((await status(pos)) === "PAID", "the shop's device marked it paid");
  await tx(diamond.connect(p2p).completeOrder(pos, ""));
  check((await status(pos)) === "COMPLETED", "completed");
  check((await deposited()) - start === USDC6(1), "the shop got exactly 1 USDC");
  check((await usdc.balanceOf(IA)) >= USDC6(1), "and the integrator holds it");

  console.log("\n6. Payment-link sale through the Router, signed by the customer");
  const lib: any = await ethers.getContractAt("PaymentLinksLib", linksLib);
  /** A link of the shop. The contract makes the id from the shop and the salt. */
  const newLink = async (salt: string, amount: bigint, maxUses: number): Promise<string> => {
    const id = await lib.computeLinkId(REAL_MERCHANT, ethers.id(salt));
    await tx(I.connect(m).createLink(ethers.id(salt), amount, INR, 0, maxUses, "0x"));
    check((await I.getLink(id)).owner === REAL_MERCHANT, `link ${id.slice(0, 10)}… made`);
    await tx(router.connect(m).registerAgent(id, agent.address));
    return id;
  };
  const sign = async (kind: "MarkPaid" | "Cancel", linkId: string, orderId: bigint) =>
    customer.signTypedData(
      {
        name: "P2P LinkRouter",
        version: "1",
        chainId: (await ethers.provider.getNetwork()).chainId,
        verifyingContract: router.target,
      },
      {
        [kind]: [
          { name: "linkId", type: "bytes32" },
          { name: "orderId", type: "uint256" },
        ],
      },
      { linkId, orderId }
    );
  const placing = (link: string) =>
    router.connect(agent).place(link, client, 2, USDC6(1), INR, CIRCLE_INR, PK, customer.address);
  const place = async (link: string) => {
    await tx(placing(link));
    return lastPlaced();
  };
  const LINK = await newLink("fork-e2e-1", USDC6(1), 1);
  const order = await place(LINK);
  check((await status(order)) === "PLACED", `link order ${order} placed`);
  const p2pOfLink = await acceptAsAssigned(order);
  const byStranger = await stranger.signMessage("not the customer");
  await refused(
    () => router.connect(agent).markPaid(LINK, order, byStranger),
    "paid without the customer's signature",
    "BadCustomerSignature"
  );
  await tx(router.connect(agent).markPaid(LINK, order, await sign("MarkPaid", LINK, order)));
  check((await status(order)) === "PAID", "the customer's signature marked it paid");
  await tx(diamond.connect(p2pOfLink).completeOrder(order, ""));
  check((await status(order)) === "COMPLETED", "completed");
  check((await I.getLink(LINK)).uses === 1n, "the single-use link is used up");
  check((await deposited()) - start === USDC6(2), "the shop got the second USDC");

  console.log("\n7. The customer cancels: the REAL callback gives the link's use back");
  const LINK2 = await newLink("fork-e2e-2", USDC6(1), 1);
  const first = await place(LINK2);
  check((await I.getLink(LINK2)).uses === 1n, "an open order holds the link's single use");
  await refused(() => placing(LINK2), "a second customer meanwhile", "LinkAlreadyUsed");
  await tx(router.connect(agent).cancel(LINK2, first, await sign("Cancel", LINK2, first)));
  check((await status(first)) === "CANCELLED", "cancelled on the real Diamond");
  check((await I.getLink(LINK2)).uses === 0n, "onOrderCancel ran: the use came back");
  const second = await place(LINK2);
  check((await status(second)) === "PLACED", "so the next customer can pay the link");
  await tx(router.connect(agent).cancel(LINK2, second, await sign("Cancel", LINK2, second)));

  console.log("\n8. The daily limit, and who may change it");
  const LINK3 = await newLink("fork-e2e-3", 0n, 0); // any amount, any number of times
  const [used, limit] = await I.getDailyTxInfo(REAL_MERCHANT);
  for (let n: bigint = used; n < limit; n++) await place(LINK3);
  await refused(() => placing(LINK3), `one more than ${limit} a day`, "DailyLimitReached");
  const asManager = I.connect(manager);
  await refused(() => asManager.setDailyLimit(6), "MANAGER, for every shop", "OnlySuperAdmin");
  const ceiling: bigint = await I.merchantDailyCeiling();
  await refused(
    () => asManager.setMerchantDailyLimit(REAL_MERCHANT, ceiling + 1n),
    "MANAGER, one shop above the Safe's ceiling",
    "LimitOutOfBounds"
  );
  await tx(asManager.setMerchantDailyLimit(REAL_MERCHANT, limit + 1n));
  await place(LINK3);
  check(true, "MANAGER gave this one shop one more, and it can be paid again");
  const [minDaily, maxDaily, minCap, maxCap] = await I.limitBounds();
  await bySafeOnV4("setLimitBounds", [minDaily, 3, minCap, USDC6(20)]);
  check((await I.dailyLimit()) === 3n, "a narrower range pulls the general limit down at once");
  check((await I.perTxCap(INR)) === USDC6(20), "and the maximum per sale as well");
  await bySafeOnV4("setLimitBounds", [minDaily, maxDaily, minCap, maxCap]);
  await bySafeOnV4("setDailyLimit", [limit]);

  console.log("\n9. A freeze on the OLD integrator is carried over");
  await tx(old.connect(stranger).registerMerchant("0x", "Fork Frozen Shop", "INR", RETAIL));
  await tx(old.connect(await as(await old.superAdmin())).freezeMerchant(stranger.address));
  await refused(
    () => I.connect(stranger).registerMerchant("0x", "Fresh start", "INR", RETAIL),
    "a frozen shop starts afresh on V4",
    "AlreadyRegistered"
  );
  await tx(I.connect(support).importMerchant(stranger.address));
  check((await I.getMerchantInfo(stranger.address)).isFrozen, "it arrives FROZEN");

  console.log("\n10. The REAL old integrator goes under the same Safe");
  const power = await whoHasPower(ethers.provider, PREVIOUS[0], await pastEvents());
  await proposeHandover(await as(power.superAdmin), PREVIOUS[0], safe);
  check((await old.superAdmin()) === power.superAdmin, "a proposal alone moves nothing");
  const calls = handoverCalls(PREVIOUS[0], safe, power);
  for (const c of calls) console.log(`  ${c.words}`);
  await safeSends(calls);
  check((await old.superAdmin()) === safe, "the Safe is its super-admin");
  check((await old.ownerCount()) === 1n, "and its only owner");
  for (const h of [power.root, ...power.holders]) {
    check((await old.roleOf(h.address)) === 0n, `${h.address} has no access any more`);
  }

  console.log(`\nALL ${checksPassed()} CHECKS PASSED on a fork of Base Sepolia.`);
}

main().catch((e) => {
  console.error(errorText(e));
  process.exitCode = 1;
});
