/**
 * Rehearses the Showdown offramp-dispute forwarders against the LIVE Base
 * mainnet Diamond, on a LOCAL fork. Sends nothing to mainnet.
 *
 *   npx hardhat node --port 8546 --fork https://base.drpc.org
 *   npx hardhat run scripts/local/fork-showdown-disputes.ts --network fork
 *
 * Steps, each asserted:
 *   1. Deploy the integrator FROM the Showdown owner EOA (impersonated), with the
 *      mainnet infra addresses. Attestors are local keys so the fork can sign.
 *   2. Whitelist it the way mainnet does: Marketing Safe proposeCoSigned, Dev
 *      Safe registerIntegrator(integrator, false, proxyImpl, true). Read back.
 *   3. A KYC'd user cashes out: USDC on their proxy, userInitiateOfframp, an
 *      assigned live merchant accepts, deliverOfframpUpi, the merchant completes.
 *   4. 30 minutes later: the user's own wallet is refused by the Diamond (the
 *      gap), a stranger is refused by the integrator, then the user — blocked,
 *      to prove a block does not take the remedy away — raises through the
 *      forwarder.
 *   5. The circle admin rules USER fault at tier 1; the user appeals through the
 *      forwarder and the dispute moves to tier 2.
 *   6. A cash-out placed on the CURRENT live integrator is refused by the new
 *      one (NotOrderIntegrator): past cash-outs stay out of scope.
 *
 * Env (optional): CIRCLE_ID (default 20), TIER1_ADMIN (default circle 20's
 * admin), OLD_ORDER_ID (default 900433), AMOUNT_USDC (default 10).
 */
import { ethers, network } from "hardhat";

const DIAMOND = "0x4cad6eC90e65baBec9335cAd728DDC610c316368";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const TOKEN_MESSENGER = "0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d";
const MESSAGE_TRANSMITTER = "0x81D40F21F12A8F0E3252Bccb954D722d4c464B64";
const SHOWDOWN_OWNER = "0xd7dd2A490d2b339ccE923eE467e6F562DBA61530";
const OLD_INTEGRATOR = "0xd07A7ca099c114C666Df5eBe5575fFBE11FF1c6b";
const MKT_SAFE = "0x8bEA1D10C0e8Dc20bBe09eb2051b59058F1aF9E9";
const DEV_SAFE = "0xa69b57cABa7DE8F73242DE55C2788F311D3D96aC";
const REGISTER_SEL = "0x1be78725"; // registerIntegrator(address,bool,address,bool)

const CIRCLE_ID = BigInt(process.env.CIRCLE_ID ?? "20");
const TIER1_ADMIN = process.env.TIER1_ADMIN ?? "0x3a2c0e6F03eDbAc176B1e24cA6bC6e265c3A349a";
const OLD_ORDER_ID = BigInt(process.env.OLD_ORDER_ID ?? "900433");
const AMOUNT = ethers.parseUnits(process.env.AMOUNT_USDC ?? "10", 6);
const INR = ethers.encodeBytes32String("INR");
const FAULT_USER = 1;

const DIAMOND_ABI = [
  "function proposeCoSigned(bytes4,bytes32,uint8)",
  "function registerIntegrator(address,bool,address,bool)",
  "function getIntegratorConfig(address) view returns (tuple(bool isActive, bool usdcThroughIntegrator, bool cancelCallbackEnabled, uint256 activeOrderCount, address proxyImpl))",
  "function getOrderIntegrator(uint256) view returns (address)",
  "function getOrdersById(uint256) view returns (tuple(uint256 amount,uint256 fiatAmount,uint256 placedTimestamp,uint256 completedTimestamp,uint256 userCompletedTimestamp,address acceptedMerchant,address user,address recipientAddr,string pubkey,string encUpi,bool userCompleted,uint8 status,uint8 orderType,tuple(uint8 raisedBy,uint8 status,uint256 redactTransId,uint256 accountNumber) disputeInfo,uint256 id,string userPubKey,string encMerchantUpi,uint256 acceptedAccountNo,uint256[] assignedAccountNos,bytes32 currency,uint256 preferredPaymentChannelConfigId,uint256 circleId))",
  "function acceptOrder(uint256,string,string)",
  "function completeOrder(uint256,string)",
  "function raiseDispute(uint256,uint256)",
  "function adminSettleDispute(uint256,uint8)",
  "function getDisputeTier(uint256) view returns (uint8 tier, uint64 tierSince, uint64 appealableAt)",
  "event MerchantAssignedNewOrder(uint256 indexed orderId, address indexed merchant, tuple(uint256 amount,uint256 fiatAmount,uint256 placedTimestamp,uint256 completedTimestamp,uint256 userCompletedTimestamp,address acceptedMerchant,address user,address recipientAddr,string pubkey,string encUpi,bool userCompleted,uint8 status,uint8 orderType,tuple(uint8 raisedBy,uint8 status,uint256 redactTransId,uint256 accountNumber) disputeInfo,uint256 id,string userPubKey,string encMerchantUpi,uint256 acceptedAccountNo,uint256[] assignedAccountNos,bytes32 currency,uint256 preferredPaymentChannelConfigId,uint256 circleId) _order, uint256 accountNo)",
  "event DisputeRaised(uint256 indexed orderId, uint8 tier, address indexed by, uint64 appealableAt)",
  "event DisputeDecided(uint256 indexed orderId, uint8 decisionTier, uint8 faultType, address indexed by, uint64 appealableUntil)",
  "event DisputeEscalated(uint256 indexed orderId, uint8 fromTier, uint8 toTier, address indexed by, bool slaLapsed)",
  "error NotAuthorized()",
];

let failures = 0;
function check(ok: boolean, label: string) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);
  if (!ok) failures++;
}

async function impersonate(addr: string) {
  await network.provider.send("hardhat_impersonateAccount", [addr]);
  await network.provider.send("hardhat_setBalance", [addr, "0x56BC75E2D63100000"]);
  return ethers.getSigner(addr);
}

/** Revert data of a call that should fail, or null if it would succeed. */
async function revertData(call: () => Promise<unknown>): Promise<string | null> {
  try {
    await call();
    return null;
  } catch (e: any) {
    // Over the HTTP fork the revert data can sit one level down ({ data: "0x…" }).
    for (const d of [e?.data, e?.info?.error?.data, e?.error?.data]) {
      if (typeof d === "string" && d.startsWith("0x")) return d;
      if (typeof d?.data === "string" && d.data.startsWith("0x")) return d.data;
    }
    return `unknown revert: ${e?.shortMessage ?? e?.message}`;
  }
}

/** Give `who` USDC by writing FiatTokenV2_2's packed balance slot (9). */
async function setUsdcBalance(who: string, amount: bigint) {
  const slot = ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [who, 9])
  );
  await network.provider.send("hardhat_setStorageAt", [USDC, slot, ethers.toBeHex(amount, 32)]);
  const usdc = await ethers.getContractAt("IERC20", USDC);
  if ((await usdc.balanceOf(who)) !== amount)
    throw new Error("USDC balance slot write did not take");
}

async function main() {
  const meta: any = await network.provider.send("hardhat_metadata", []);
  if (Number(meta?.forkedNetwork?.chainId) !== 8453)
    throw new Error("not a local fork of Base mainnet");
  await network.provider.send("evm_mine", []);
  console.log("fork of Base mainnet at block", meta.forkedNetwork.forkBlockNumber);

  const diamond = new ethers.Contract(DIAMOND, DIAMOND_ABI, ethers.provider);
  const chainId = (await ethers.provider.getNetwork()).chainId;

  // ── 1. Deploy from the Showdown owner EOA ───────────────────────────────
  const owner = await impersonate(SHOWDOWN_OWNER);
  const livenessKey = ethers.Wallet.createRandom();
  const kycKey = ethers.Wallet.createRandom();
  const integrator: any = await (
    await ethers.getContractFactory("ShowdownCheckoutIntegrator", owner)
  ).deploy(
    DIAMOND,
    USDC,
    TOKEN_MESSENGER,
    MESSAGE_TRANSMITTER,
    5,
    5,
    livenessKey.address,
    kycKey.address,
    ethers.parseUnits("20", 6),
    ethers.parseUnits("50", 6),
    ethers.parseUnits("100", 6),
    ethers.parseUnits("200", 6)
  );
  await integrator.waitForDeployment();
  const I = await integrator.getAddress();
  const P = await integrator.proxyImpl();
  console.log("new integrator", I, "proxyImpl", P);
  check((await integrator.owner()) === SHOWDOWN_OWNER, "owner is the Showdown owner EOA");

  // ── 2. Whitelist: Marketing proposes, Dev executes ──────────────────────
  const args = [I, false, P, true] as const;
  const paramsHash = ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(["address", "bool", "address", "bool"], args)
  );
  await (
    await (diamond.connect(await impersonate(MKT_SAFE)) as any).proposeCoSigned(
      REGISTER_SEL,
      paramsHash,
      2
    )
  ).wait();
  await (
    await (diamond.connect(await impersonate(DEV_SAFE)) as any).registerIntegrator(...args)
  ).wait();
  const cfg = await diamond.getIntegratorConfig(I);
  check(
    cfg.isActive && !cfg.usdcThroughIntegrator && cfg.cancelCallbackEnabled && cfg.proxyImpl === P,
    `registered: isActive=${cfg.isActive} usdcThroughIntegrator=${cfg.usdcThroughIntegrator} cancelCallback=${cfg.cancelCallbackEnabled} proxyImpl ok=${cfg.proxyImpl === P}`
  );

  // ── 3. A real cash-out through a live merchant ──────────────────────────
  const user = await impersonate(ethers.Wallet.createRandom().address);
  const stranger = await impersonate(ethers.Wallet.createRandom().address);
  const nullifier = ethers.keccak256(ethers.toUtf8Bytes(`fork:${user.address}`));
  const limit = ethers.parseUnits("100", 6);
  const expiry = BigInt((await ethers.provider.getBlock("latest"))!.timestamp) + 3600n;
  const sig = await kycKey.signTypedData(
    { name: "KycVerifier", version: "1", chainId, verifyingContract: I },
    {
      KycAttestation: [
        { name: "wallet", type: "address" },
        { name: "nullifier", type: "bytes32" },
        { name: "limit", type: "uint256" },
        { name: "expiry", type: "uint256" },
      ],
    },
    { wallet: user.address, nullifier, limit, expiry }
  );
  await (await integrator.connect(user).submitKycAttestation(nullifier, limit, expiry, sig)).wait();

  const proxy = await integrator.proxyAddress(user.address);
  await setUsdcBalance(proxy, AMOUNT + ethers.parseUnits("2", 6)); // principal + fee headroom

  const placeRc = await (
    await integrator
      .connect(user)
      .userInitiateOfframp(AMOUNT, INR, 0, CIRCLE_ID, 0, "fork-user-pubkey")
  ).wait();
  const initiated = placeRc.logs
    .map((l: any) => {
      try {
        return integrator.interface.parseLog(l);
      } catch {
        return null;
      }
    })
    .find((x: any) => x?.name === "OfframpInitiated");
  const orderId: bigint = initiated!.args.orderId;
  const assigned = placeRc.logs
    .filter((l: any) => l.address.toLowerCase() === DIAMOND.toLowerCase())
    .map((l: any) => {
      try {
        return diamond.interface.parseLog(l);
      } catch {
        return null;
      }
    })
    .filter((x: any) => x?.name === "MerchantAssignedNewOrder")
    .map((x: any) => x.args.merchant as string);
  console.log(
    "SELL order",
    orderId.toString(),
    "on circle",
    CIRCLE_ID.toString(),
    "assigned merchants",
    assigned.length
  );
  if (assigned.length === 0) throw new Error("no merchant assigned; retry with another CIRCLE_ID");

  let merchant: any = null;
  for (const m of assigned) {
    const s = await impersonate(m);
    if (
      (await revertData(() =>
        (diamond.connect(s) as any).acceptOrder.staticCall(orderId, "", "fork-merchant-pubkey")
      )) === null
    ) {
      await (
        await (diamond.connect(s) as any).acceptOrder(orderId, "", "fork-merchant-pubkey")
      ).wait();
      merchant = s;
      break;
    }
  }
  if (!merchant) throw new Error("no assigned merchant could accept");
  console.log("accepted by", merchant.address);

  await (await integrator.connect(user).deliverOfframpUpi(orderId, "fork-enc-upi")).wait();
  check(
    Number((await diamond.getOrdersById(orderId)).status) === 2,
    "deliverOfframpUpi: order PAID, USDC pulled from the proxy"
  );
  await (await (diamond.connect(merchant) as any).completeOrder(orderId, "")).wait();
  const done = await diamond.getOrdersById(orderId);
  check(Number(done.status) === 3, "merchant marked the cash-out paid: order COMPLETED");
  check(done.user === proxy, "order.user is the user's proxy (the reported gap)");
  check(
    (await diamond.getOrderIntegrator(orderId)) === I,
    "getOrderIntegrator is the new integrator"
  );

  // ── 4. Raise, 30 minutes later ──────────────────────────────────────────
  await network.provider.send("evm_increaseTime", [31 * 60]);
  await network.provider.send("evm_mine", []);

  const direct = await revertData(() =>
    (diamond.connect(user) as any).raiseDispute.staticCall(orderId, 1)
  );
  check(
    direct === diamond.interface.getError("NotAuthorized")!.selector,
    `user's own wallet -> Diamond.raiseDispute: NotAuthorized (${direct})`
  );
  const viaStranger = await revertData(() =>
    integrator.connect(stranger).userRaiseOfframpDispute.staticCall(orderId, 1)
  );
  check(
    viaStranger === integrator.interface.getError("NotOrderOwner")!.selector,
    `stranger -> forwarder: NotOrderOwner (${viaStranger})`
  );

  await (await integrator.connect(owner).setUserBlocked(user.address, true)).wait();
  const REDACT = 123456789n;
  const raiseRc = await (
    await integrator.connect(user).userRaiseOfframpDispute(orderId, REDACT)
  ).wait();
  const raised = raiseRc.logs
    .map((l: any) => {
      try {
        return diamond.interface.parseLog(l);
      } catch {
        return null;
      }
    })
    .find((x: any) => x?.name === "DisputeRaised");
  check(
    !!raised && raised.args.by === proxy && Number(raised.args.tier) === 1,
    "blocked user raised through the forwarder: DisputeRaised(tier 1, by proxy)"
  );
  const afterRaise = await diamond.getOrdersById(orderId);
  check(
    Number(afterRaise.disputeInfo.status) === 1 && afterRaise.disputeInfo.redactTransId === REDACT,
    "disputeInfo RAISED with the user's redactTransId"
  );

  // ── 5. Tier-1 rules USER fault; the user appeals ────────────────────────
  const admin = await impersonate(TIER1_ADMIN);
  const decideErr = await revertData(() =>
    (diamond.connect(admin) as any).adminSettleDispute.staticCall(orderId, FAULT_USER)
  );
  if (decideErr !== null) {
    console.log(
      `SKIP  tier-1 decision: ${TIER1_ADMIN} cannot decide on circle ${CIRCLE_ID} (${decideErr}); set TIER1_ADMIN`
    );
    failures++;
  } else {
    await (await (diamond.connect(admin) as any).adminSettleDispute(orderId, FAULT_USER)).wait();
    const appealRc = await (
      await integrator.connect(user).userAppealOfframpDispute(orderId)
    ).wait();
    const esc = appealRc.logs
      .map((l: any) => {
        try {
          return diamond.interface.parseLog(l);
        } catch {
          return null;
        }
      })
      .find((x: any) => x?.name === "DisputeEscalated");
    check(
      !!esc &&
        Number(esc.args.fromTier) === 1 &&
        Number(esc.args.toTier) === 2 &&
        esc.args.by === proxy,
      "user appealed through the forwarder: DisputeEscalated 1 -> 2"
    );
    check(Number((await diamond.getDisputeTier(orderId)).tier) === 2, "getDisputeTier = 2");
  }

  // ── 6. Past cash-outs on the current live integrator stay out of scope ──
  check(
    (await diamond.getOrderIntegrator(OLD_ORDER_ID)) === OLD_INTEGRATOR,
    `order ${OLD_ORDER_ID} belongs to the current live integrator`
  );
  const oldUser = await ethers
    .getContractAt(["function proxyOwner(address) view returns (address)"], OLD_INTEGRATOR)
    .then(async (c: any) => c.proxyOwner((await diamond.getOrdersById(OLD_ORDER_ID)).user));
  const oldErr = await revertData(async () =>
    integrator
      .connect(await impersonate(oldUser))
      .userRaiseOfframpDispute.staticCall(OLD_ORDER_ID, 1)
  );
  check(
    oldErr === integrator.interface.getError("NotOrderIntegrator")!.selector,
    `its owner -> new forwarder: NotOrderIntegrator (${oldErr})`
  );

  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
  if (failures) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
