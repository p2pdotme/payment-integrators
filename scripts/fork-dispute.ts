/**
 * FORK CHECK — link-order disputes against the REAL Base Sepolia Diamond.
 *
 *   npx hardhat node --port 8546 --fork <BASE_SEPOLIA_RPC>
 *   FORK_P2P_MERCHANTS=0x…,0x… FORK_DISPUTE_PART=customer \
 *     npx hardhat run scripts/fork-dispute.ts --network fork
 *
 * Run each part (customer | merchant | late) on a FRESH fork: the Diamond
 * assigns only the first new order to an LP this script can impersonate, so
 * one scenario per fork keeps it deterministic.
 *
 * FORK_P2P_MERCHANTS: wallets of liquidity providers that take orders on Base Sepolia.
 *
 * Last run for V4: 2026-12-26, on copies of Base Sepolia (chain 84532) at block 76,779,000,
 * a fresh one for each part. All checks passed: customer 19, merchant 11, late 10.
 *
 * Nothing here touches the live network. On a local fork it deploys V4 under a real
 * Safe, whitelists it on the REAL Diamond (impersonating its owner, as fork-e2e.ts
 * does), and runs real link orders with a REAL P2P merchant (impersonated) to prove
 * that:
 *   - a link order cancelled after the customer marked it paid can now be
 *     disputed on the Diamond — by the customer through the Router, and by
 *     the merchant directly;
 *   - the Diamond records it: disputeInfo.status 0 -> 1 (RAISED) with the
 *     last 4 digits. raisedBy stays 0 — 0 is the USER value, so it cannot be
 *     what tells a raised dispute from none;
 *   - the Diamond's own rules still apply (not while open, not too early, not
 *     after 24 h, only once), and the Router's signature checks hold.
 * Exits non-zero on the first failed check.
 */
import { ethers, network } from "hardhat";
import { errorText } from "./lib/chain";
import { registrationCalls } from "./lib/registration";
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

const DIAMOND = process.env.FORK_DIAMOND || "0xeb0BB8E3c014D915D9B2df03aBB130a1Fb44beb9";
const USDC = process.env.FORK_USDC || "0x4095fE4f1E636f11A95820BA2bB87F335Bd1040d";
const INR = ethers.encodeBytes32String("INR");
const SECTOR = ethers.encodeBytes32String("Retail");
const CIRCLE_INR = Number(process.env.FORK_CIRCLE_INR || 1);
const PK = "04" + "ab".repeat(64);
const USDC6 = (n: number) => BigInt(n) * 1_000_000n;
const LAST4 = 4821n;

const DIAMOND_ABI = [
  "function owner() view returns (address)",
  "function cancelOrder(uint256)",
  "function acceptOrder(uint256,string,string)",
  "function getOrdersById(uint256) view returns (tuple(uint256 amount,uint256 fiatAmount,uint256 placedTimestamp,uint256 completedTimestamp,uint256 userCompletedTimestamp,address acceptedMerchant,address user,address recipientAddr,string pubkey,string encUpi,bool userCompleted,uint8 status,uint8 orderType,tuple(uint8 raisedBy,uint8 status,uint256 redactTransId,uint256 accountNumber) disputeInfo,uint256 id,string userPubKey,string encMerchantUpi,uint256 acceptedAccountNo,uint256[] assignedAccountNos,bytes32 currency,uint256 preferredPaymentChannelConfigId,uint256 circleId))",
  "function getAdditionalOrderDetails(uint256) view returns (tuple(uint64 fixedFeePaid,uint64 tipsPaid,uint128 acceptedTimestamp,uint128 paidTimestamp,uint128 reserved2,uint256 actualUsdtAmount,uint256 actualFiatAmount))",
];
const STATUS = ["PLACED", "ACCEPTED", "PAID", "COMPLETED", "CANCELLED"];

async function warp(seconds: number) {
  await network.provider.send("evm_increaseTime", [seconds]);
  await network.provider.send("evm_mine", []);
}

async function main() {
  await requireFork(BASE_SEPOLIA);
  const P2P_CANDIDATES = fromEnv("FORK_P2P_MERCHANTS", "liquidity providers on Base Sepolia");
  const [, merchant, agent, customer, otherMerchant, stranger] = await ethers.getSigners();
  const diamond: any = new ethers.Contract(DIAMOND, DIAMOND_ABI, ethers.provider);

  console.log("\n1. Deploy V4 under a real Safe, and wire the Router");
  const v4 = await deployV4({ diamond: DIAMOND, usdc: USDC, previous: [] });
  const { integrator: I, router, priceClient, libraries } = v4;
  await v4.safeCalls("setTrustedRelayer", [router.target]);
  // Finding a known liquidity provider can take more than V4's first 5 orders a day.
  await v4.safeCalls("setDailyLimit", [25]);
  const size = (await ethers.provider.getCode(I.target)).length / 2 - 1;
  check(size <= 24576, `integrator fits EIP-170 (${size} bytes, ${24576 - size} free)`);

  console.log("\n2. Whitelist on the REAL Diamond (fork only: impersonating its owner)");
  const dAdmin = await as(await diamond.owner());
  for (const c of await registrationCalls(ethers.provider, DIAMOND, I.target, v4.proxyImpl)) {
    await tx(dAdmin.sendTransaction({ to: DIAMOND, data: c.data }));
    check(true, c.words);
  }

  console.log("\n3. A merchant and a payment link");
  await tx(I.connect(merchant).registerMerchant("0x", "Fork Dispute Shop", "INR", SECTOR));
  await tx(I.connect(otherMerchant).registerMerchant("0x", "Other Shop", "INR", SECTOR));
  const lib: any = await ethers.getContractAt("PaymentLinksLib", libraries.PaymentLinksLib);
  const SALT = ethers.id("fork-dispute");
  const LINK = await lib.computeLinkId(merchant.address, SALT); // the contract makes the same id
  await tx(I.connect(merchant).createLink(SALT, USDC6(1), INR, 0, 0, "0x"));
  check((await I.getLink(LINK)).owner === merchant.address, "the contract made the expected id");
  await tx(router.connect(merchant).registerAgent(LINK, agent.address));
  const proxy = await I.proxyAddress(merchant.address);
  check(true, `link ${LINK.slice(0, 10)}…, merchant proxy ${proxy}`);

  const domain = async () => ({
    name: "P2P LinkRouter",
    version: "1",
    chainId: (await ethers.provider.getNetwork()).chainId,
    verifyingContract: await router.getAddress(),
  });
  const ORDER = [
    { name: "linkId", type: "bytes32" },
    { name: "orderId", type: "uint256" },
  ];
  const sig = async (kind: "MarkPaid" | "Cancel", id: bigint, who = customer) =>
    who.signTypedData(await domain(), { [kind]: ORDER }, { linkId: LINK, orderId: id });
  const disputeSig = async (id: bigint, last4 = LAST4, who = customer) =>
    who.signTypedData(
      await domain(),
      { Dispute: [...ORDER, { name: "redactTransId", type: "uint256" }] },
      { linkId: LINK, orderId: id, redactTransId: last4 }
    );
  const order = (id: bigint) => diamond.getOrdersById(id);
  const status = async (id: bigint) => STATUS[Number((await order(id)).status)];

  const cancelSigs = new Map<bigint, string>();

  async function acceptAsAssigned(id: bigint) {
    for (const c of P2P_CANDIDATES) {
      const p2p = await as(c);
      try {
        await diamond.connect(p2p).acceptOrder.staticCall(id, "fork-dispute", "fork-dispute");
      } catch {
        continue;
      }
      await tx(diamond.connect(p2p).acceptOrder(id, "fork-dispute", "fork-dispute"));
      return c;
    }
    return null;
  }

  /** Place, LP accepts, customer marks paid: the state just before a dispute. */
  async function paidLinkOrder(): Promise<bigint> {
    await tx(
      router
        .connect(agent)
        .place(LINK, priceClient, 2, USDC6(1), INR, CIRCLE_INR, PK, customer.address)
    );
    let id = 0n;
    let lp: string | null = null;
    // The Diamond rotates assignment across LPs; one outside the known list
    // cannot be impersonated here, so drop that order (PLACED is
    // customer-cancellable) and place again.
    for (let attempt = 0; attempt < 8 && !lp; attempt++) {
      if (attempt > 0) {
        await tx(router.connect(agent).cancel(LINK, id, await sig("Cancel", id)));
        await tx(
          router
            .connect(agent)
            .place(LINK, priceClient, 2, USDC6(1), INR, CIRCLE_INR, PK, customer.address)
        );
      }
      const ev = await router.queryFilter(router.filters.OrderPlaced(), -3);
      id = ev[ev.length - 1].args[1] as bigint;
      lp = await acceptAsAssigned(id);
    }
    if (!lp) throw new Error(`no known P2P merchant was assigned in 8 placements`);
    await tx(router.connect(agent).markPaid(LINK, id, await sig("MarkPaid", id)));
    cancelSigs.set(id, await sig("Cancel", id));
    check(
      (await status(id)) === "PAID",
      `order ${id}: placed, accepted by real LP ${lp.slice(0, 10)}…, marked paid`
    );
    return id;
  }

  /**
   * The case a dispute is for: paid, then cancelled anyway. On the real
   * Diamond a PAID BUY cannot be cancelled by `order.user` (NotAuthorized) or
   * by the LP — only by p2p.me's admin, which is the real-world route.
   */
  async function cancelAfterPaying(id: bigint) {
    await refused(
      () => router.connect(agent).cancel(LINK, id, cancelSigs.get(id)!),
      `order ${id}: the customer cannot cancel it once PAID`
    );
    await tx(diamond.connect(dAdmin).cancelOrder(id));
    const aod = await diamond.getAdditionalOrderDetails(id);
    check(
      (await status(id)) === "CANCELLED" && aod.paidTimestamp > 0n,
      `order ${id}: cancelled on the real Diamond after being marked paid`
    );
  }

  const part = process.env.FORK_DISPUTE_PART || "customer";
  if (part === "customer") {
    console.log("\n4. The customer's dispute, through the Router");
    const o1 = await paidLinkOrder();
    const s1 = await disputeSig(o1);
    const d0 = (await order(o1)).disputeInfo;
    check(
      Number(d0.status) === 0 && Number(d0.raisedBy) === 0,
      `before: no dispute (raisedBy ${d0.raisedBy}, status ${d0.status})`
    );
    const notCancelled = await refused(
      () => router.connect(agent).dispute(LINK, o1, LAST4, s1),
      "dispute while the order is still open (PAID)"
    );
    await cancelAfterPaying(o1);
    const placedAt = Number((await order(o1)).placedTimestamp);
    const now = async () => (await ethers.provider.getBlock("latest"))!.timestamp;
    let tooEarly = "(window already open)";
    if ((await now()) - placedAt < 15 * 60) {
      tooEarly = await refused(
        () => router.connect(agent).dispute(LINK, o1, LAST4, s1),
        "dispute before 15 minutes"
      );
    }
    await warp(15 * 60 + 5 - ((await now()) - placedAt));
    check(true, `15 minutes after placement`);

    const sStranger = await disputeSig(o1, LAST4, stranger);
    await refused(
      () => router.connect(agent).dispute(LINK, o1, LAST4, sStranger),
      "dispute signed by someone other than the customer"
    );
    await refused(
      () => router.connect(agent).dispute(LINK, o1, 1111n, s1),
      "dispute with last 4 digits the customer did not sign"
    );
    await refused(
      () => router.connect(stranger).dispute(LINK, o1, LAST4, s1),
      "dispute sent by a wallet that is not the link's"
    );
    await refused(
      () => I.connect(stranger).linkDispute(LINK, o1, LAST4, false),
      "a stranger naming the link on the integrator directly (acts as itself)"
    );

    check(
      (await router.disputeDigest(LINK, o1, LAST4)) ===
        ethers.TypedDataEncoder.hash(
          await domain(),
          { Dispute: [...ORDER, { name: "redactTransId", type: "uint256" }] },
          { linkId: LINK, orderId: o1, redactTransId: LAST4 }
        ),
      "disputeDigest matches the pay page's typed data"
    );
    await tx(router.connect(agent).dispute(LINK, o1, LAST4, s1));
    const d1 = (await order(o1)).disputeInfo;
    check(
      Number(d1.status) !== 0 && d1.redactTransId === LAST4,
      `REAL Diamond recorded the dispute (raisedBy ${d1.raisedBy}, status ${d1.status}, last 4 ${d1.redactTransId})`
    );
    await refused(
      () => router.connect(agent).dispute(LINK, o1, LAST4, s1),
      "the same dispute again"
    );

    console.log(
      `\nThe REAL Diamond's refusals: open order → ${notCancelled}; too early → ${tooEarly}`
    );
  } else if (part === "merchant") {
    console.log("\n5. The merchant's own dispute, directly on the integrator");
    const o2 = await paidLinkOrder();
    await cancelAfterPaying(o2);
    await warp(15 * 60 + 5);
    await refused(
      () => I.connect(merchant).linkDispute(ethers.ZeroHash, o2, 1234n, false),
      "the merchant before 6 hours (the customer goes first)"
    );
    await warp(6 * 3600);
    // Past the 6 hours, so what refuses it is the Diamond rejecting another
    // merchant's proxy, not DisputeTooEarly (review #118, round 2, nit).
    await refused(
      () => I.connect(otherMerchant).linkDispute(ethers.ZeroHash, o2, 1234n, false),
      "another merchant disputing this merchant's order (past 6 h: the Diamond refuses their proxy)"
    );
    await tx(I.connect(merchant).linkDispute(ethers.ZeroHash, o2, 1234n, false));
    const d2 = (await order(o2)).disputeInfo;
    check(
      Number(d2.status) !== 0 && d2.redactTransId === 1234n,
      `REAL Diamond recorded the merchant's dispute (raisedBy ${d2.raisedBy}, status ${d2.status}, last 4 ${d2.redactTransId})`
    );
  } else if (part === "late") {
    console.log("\n6. The 24-hour limit");
    const o3 = await paidLinkOrder();
    await cancelAfterPaying(o3);
    const s3 = await disputeSig(o3);
    await warp(24 * 3600 + 60);
    const late = await refused(
      () => router.connect(agent).dispute(LINK, o3, LAST4, s3),
      "dispute more than 24 hours after placement"
    );
    // The paid-then-cancelled order held its link use; with the window closed
    // and no dispute, anyone can give it back.
    const usesBefore = (await I.getLink(LINK)).uses;
    await tx(I.connect(stranger).releaseLinkClaim(o3));
    check(
      (await I.getLink(LINK)).uses === usesBefore - 1n,
      `after 24 h with no dispute, releaseLinkClaim gave the link use back (${usesBefore} → ${usesBefore - 1n})`
    );

    console.log(`\nThe REAL Diamond's refusal after 24 h → ${late}`);
  } else {
    throw new Error(`unknown FORK_DISPUTE_PART ${part} (customer | merchant | late)`);
  }
  console.log(`\n${checksPassed()} checks passed (${part})`);
}

main().catch((e) => {
  console.error(errorText(e));
  process.exitCode = 1;
});
