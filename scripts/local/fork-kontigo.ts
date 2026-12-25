/**
 * Runs the KontigoRampIntegrator deposit flow against the LIVE Base mainnet Diamond, on a
 * LOCAL fork. Sends nothing to mainnet: it stops unless the node is a loopback fork.
 *
 *   anvil --host 127.0.0.1 --port 8546 --chain-id 8453 --fork-url <BASE_RPC> --fork-block-number <N>
 *
 *   # The deployed address. This is the run to attach to the pull request:
 *   INTEGRATOR=0x... OPERATOR_ADDRESS=0x... npx hardhat run scripts/local/fork-kontigo.ts --network fork
 *
 *   # Rehearsal: deploys this build on the fork. It does NOT validate a deployment:
 *   npx hardhat run scripts/local/fork-kontigo.ts --network fork
 *
 * Use an RPC that serves state at that block for the whole run: some public ones stop serving
 * it after a few minutes. An RPC error shows up as a FAIL with its message.
 *
 * Chain id 8453 keeps the EIP-712 domain equal to mainnet's. Merchants, admins, P2P.me's
 * Safes and the owner are impersonated on the fork. Each scenario starts from the same
 * snapshot. If the integrator is not registered yet, it is registered on the fork only.
 *
 * Before attaching the log, also run scripts/deploy-kontigo.ts with CHECK_INTEGRATOR: this
 * script compares the runtime code, not the configuration.
 *
 * Env (optional): SCENARIO, a comma-separated list of scenario names to run.
 */
import { ethers, network } from "hardhat";
import { BASE_MAINNET, codeMismatches } from "../kontigo-deploy-checks";

const DIAMOND = BASE_MAINNET.diamond;
const USDC = BASE_MAINNET.usdc;
const MKT_SAFE = "0x8bEA1D10C0e8Dc20bBe09eb2051b59058F1aF9E9";
const DEV_SAFE = "0xa69b57cABa7DE8F73242DE55C2788F311D3D96aC";
const REGISTER_SEL = "0x1be78725"; // registerIntegrator(address,bool,address,bool)
const ARTIFACT = "contracts/integrators/kontigo/KontigoRampIntegrator.sol:KontigoRampIntegrator";

const VEN = ethers.encodeBytes32String("VEN");
const CIRCLE = 7n;
const CHANNEL = 49n;
const CENTIMO = 10_000n;
const U = (n: string) => ethers.parseUnits(n, 6);
const AMOUNT = U("2.5");
const PUB_KEY = "ab".repeat(64);
const STATUS = ["PLACED", "ACCEPTED", "PAID", "COMPLETED", "CANCELLED"];
const FAULT = { USER: 1, MERCHANT: 2 };

const ORDER =
  "tuple(uint256 amount,uint256 fiatAmount,uint256 placedTimestamp,uint256 completedTimestamp,uint256 userCompletedTimestamp,address acceptedMerchant,address user,address recipientAddr,string pubkey,string encUpi,bool userCompleted,uint8 status,uint8 orderType,tuple(uint8 raisedBy,uint8 status,uint256 redactTransId,uint256 accountNumber) disputeInfo,uint256 id,string userPubKey,string encMerchantUpi,uint256 acceptedAccountNo,uint256[] assignedAccountNos,bytes32 currency,uint256 preferredPaymentChannelConfigId,uint256 circleId)";
const DIAMOND_ABI = [
  "function proposeCoSigned(bytes4,bytes32,uint8)",
  "function registerIntegrator(address,bool,address,bool)",
  "function getIntegratorConfig(address) view returns (tuple(bool isActive,bool usdcThroughIntegrator,bool cancelCallbackEnabled,uint256 activeOrderCount,address proxyImpl))",
  "function getOrderIntegrator(uint256) view returns (address)",
  `function getOrdersById(uint256) view returns (${ORDER})`,
  "function getAdditionalOrderDetails(uint256) view returns (tuple(uint64 fixedFeePaid,uint64 tipsPaid,uint128 acceptedTimestamp,uint128 paidTimestamp,uint128 reserved2,uint256 actualUsdtAmount,uint256 actualFiatAmount))",
  "function getPriceConfig(bytes32) view returns (tuple(uint256 buyPrice,uint256 sellPrice,int256 buyPriceOffset,uint256 baseSpread))",
  "function getSmallOrderThreshold(bytes32) view returns (uint256)",
  "function getReputationManager() view returns (address)",
  "function getCircle(uint256) view returns (tuple(uint256 id,address admin,bool autoApprovePaymentChannels,bytes32 currency,uint256 merchantCount,uint256 paymentChannelCount,string name,string communityUrl,string adminCommunityUrl,uint256 staked,uint256 exchangeLiquidity,uint256 exchangeFiat,uint16 disputeCounter,uint8 status))",
  "function getRoleMembers(uint8) view returns (address[])",
  "function getOrderExpiresAt(uint256) view returns (uint256)",
  "function autoCancelExpiredOrders(uint256[])",
  "function acceptOrder(uint256,string,string)",
  "function completeOrder(uint256,string)",
  "function raiseDispute(uint256,uint256)",
  "function adminSettleDispute(uint256,uint8)",
  "function getDisputeTier(uint256) view returns (uint8 tier,uint64 tierSince,uint64 appealableAt)",
  `event MerchantAssignedNewOrder(uint256 indexed orderId,address indexed merchant,${ORDER} _order,uint256 accountNo)`,
  "event B2BIntegratorCallbackFailed(uint256 indexed orderId,address indexed integrator,bytes reason)",
  "event DisputeRaised(uint256 indexed orderId,uint8 tier,address indexed by,uint64 appealableAt)",
  "event DisputeEscalated(uint256 indexed orderId,uint8 fromTier,uint8 toTier,address indexed by,bool slaLapsed)",
  "error NotAuthorized()",
];
const TRANSFER = ethers.id("Transfer(address,address,uint256)");
/** Best-effort callbacks run on what is left: an estimate can starve one without failing. */
const GAS = { gasLimit: 8_000_000 };

let failures = 0;
let passes = 0;
function check(ok: boolean, label: string) {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}`);
  if (ok) passes++;
  else failures++;
}

const rpc = (method: string, params: unknown[] = []) => network.provider.send(method, params);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const diamond = new ethers.Contract(DIAMOND, DIAMOND_ABI, ethers.provider) as any;
const PROXY_ERRORS = new ethers.Interface(["error CallFailed(bytes)"]);
const usdc = new ethers.Contract(
  USDC,
  ["function balanceOf(address) view returns (uint256)"],
  ethers.provider
) as any;

async function impersonate(addr: string) {
  await rpc("hardhat_impersonateAccount", [addr]);
  await rpc("hardhat_setBalance", [addr, "0x56BC75E2D63100000"]);
  return ethers.getSigner(addr);
}

/** Error name and arguments of a call that should fail, or null if it would succeed. */
async function errorOf(call: () => Promise<unknown>): Promise<string | null> {
  try {
    await call();
    return null;
  } catch (e: any) {
    let data = [e?.data, e?.info?.error?.data, e?.error?.data]
      .map((d) => (typeof d?.data === "string" ? d.data : d))
      .find((d) => typeof d === "string" && d.startsWith("0x"));
    if (!data) return `unknown revert: ${e?.shortMessage ?? e?.message}`;
    // A Diamond or integrator error inside a proxy call comes wrapped by the proxy.
    data = PROXY_ERRORS.parseError(data)?.args[0] ?? data;
    const parsed = integ.interface.parseError(data) ?? diamond.interface.parseError(data);
    return parsed ? `${parsed.name}(${parsed.args.join(",")})` : data;
  }
}

async function increaseTimeTo(timestamp: bigint) {
  await rpc("evm_setNextBlockTimestamp", [Number(timestamp)]);
  await rpc("evm_mine");
}
const now = async () => BigInt((await ethers.provider.getBlock("latest"))!.timestamp);

/** Volume is counted per UTC day, so a scenario must not cross midnight. */
async function avoidMidnight() {
  const nextDay = ((await now()) / 86400n + 1n) * 86400n;
  if (nextDay - (await now()) < 3600n) await increaseTimeTo(nextDay);
}

/** Storage slots a view reads, so a scenario can change one value on the fork. */
async function slotsRead(data: string, target = DIAMOND): Promise<string[]> {
  const from = "0x000000000000000000000000000000000000dEaD";
  const out = await rpc("eth_createAccessList", [{ from, to: target, data }, "latest"]);
  return (out as any).accessList
    .filter((a: any) => same(a.address, target))
    .flatMap((a: any) => a.storageKeys);
}
async function writeSlot(slot: string, value: bigint, target = DIAMOND) {
  await rpc("hardhat_setStorageAt", [target, slot, ethers.toBeHex(value, 32)]);
}

/** Replaces one address in the Diamond storage a view reads. */
async function replaceAddress(data: string, from: string, to: string) {
  const [old, next] = [from, to].map((a) => a.slice(2).toLowerCase());
  let found = 0;
  for (const slot of await slotsRead(data)) {
    const value = await ethers.provider.getStorage(DIAMOND, slot);
    if (!value.includes(old)) continue;
    await writeSlot(slot, BigInt(value.replace(old, next)));
    found++;
  }
  if (found !== 1) throw new Error(`found ${from} in ${found} Diamond slots, expected one`);
}

/** Flags or clears `who` in P2P.me's live user blacklist. */
async function setBlacklisted(who: string, flag: boolean) {
  const target = await diamond.getReputationManager();
  const manager = new ethers.Contract(
    target,
    ["function rmusers(address) view returns (uint256 points,uint256 votes,bool isBlacklisted)"],
    ethers.provider
  );
  const data = manager.interface.encodeFunctionData("rmusers", [who]);
  const before = await manager.rmusers(who);
  if (before.isBlacklisted === flag) return;
  for (const slot of await slotsRead(data, target)) {
    const old = BigInt(await ethers.provider.getStorage(target, slot));
    if (old !== (flag ? 0n : 1n)) continue;
    await writeSlot(slot, flag ? 1n : 0n, target);
    const r = await manager.rmusers(who).catch(() => null);
    if (r?.isBlacklisted === flag && r.points === before.points && r.votes === before.votes) return;
    await writeSlot(slot, old, target);
  }
  throw new Error("could not locate the blacklist flag in the ReputationManager's storage");
}

/** Sets usdcThroughIntegrator on the fork, checking that nothing else in the config moved. */
async function setRoute(through: boolean) {
  const before = await diamond.getIntegratorConfig(I);
  if (before.usdcThroughIntegrator === through) return;
  const data = diamond.interface.encodeFunctionData("getIntegratorConfig", [I]);
  for (const slot of await slotsRead(data)) {
    const old = BigInt(await ethers.provider.getStorage(DIAMOND, slot));
    for (let byte = 0n; byte < 32n; byte++) {
      const flipped = old ^ (1n << (8n * byte));
      if (((old >> (8n * byte)) & 0xffn) !== (through ? 0n : 1n)) continue;
      await writeSlot(slot, flipped);
      const c = await diamond.getIntegratorConfig(I).catch(() => null);
      if (
        c &&
        c.usdcThroughIntegrator === through &&
        c.isActive === before.isActive &&
        c.cancelCallbackEnabled === before.cancelCallbackEnabled &&
        c.activeOrderCount === before.activeOrderCount &&
        c.proxyImpl === before.proxyImpl
      )
        return;
      await writeSlot(slot, old);
    }
  }
  throw new Error("could not locate usdcThroughIntegrator in the Diamond's storage");
}

async function setThreshold(value: bigint) {
  const current = await diamond.getSmallOrderThreshold(VEN);
  const data = diamond.interface.encodeFunctionData("getSmallOrderThreshold", [VEN]);
  for (const slot of await slotsRead(data)) {
    const old = BigInt(await ethers.provider.getStorage(DIAMOND, slot));
    if (old !== current) continue;
    await writeSlot(slot, value);
    if ((await diamond.getSmallOrderThreshold(VEN)) === value) return;
    await writeSlot(slot, old);
  }
  throw new Error("could not locate the small-order threshold in the Diamond's storage");
}

// ─── Fixture ─────────────────────────────────────────────────────────────
let integ: any;
let I: string;
let owner: any;
let operator: any;
let chainId: bigint;

type Placed = {
  id: bigint;
  user: any;
  proxy: string;
  amount: bigint;
  fiat: bigint;
  day: bigint;
  /** The contract's volume that day without this order: a live deployment may have some. */
  otherVolume: bigint;
  assigned: string[];
  merchant?: any;
};

/** Fixed test keys, so the addresses in the log are the same on every run. */
async function wallet(name: string) {
  const w = new ethers.Wallet(ethers.id(`kontigo-fork:${name}`), ethers.provider);
  if ((await ethers.provider.getCode(w.address)) !== "0x") throw new Error(`${name} has code`);
  await rpc("hardhat_setBalance", [w.address, "0x56BC75E2D63100000"]);
  await (await integ.connect(owner).setVerified([w.address], true)).wait();
  return w;
}

const domain = () => ({
  name: "KontigoRampIntegrator",
  version: "1",
  chainId,
  verifyingContract: I,
});

async function intent(user: any, amount: bigint, nonce: bigint) {
  const { buyPrice } = await diamond.getPriceConfig(VEN);
  const raw = (amount * buyPrice) / 1_000_000n;
  const fiat = ((raw + CENTIMO - 1n) / CENTIMO) * CENTIMO;
  const deadline = (await now()) + 3600n;
  const sig = await user.signTypedData(
    domain(),
    {
      RampIntent: [
        { name: "user", type: "address" },
        { name: "kind", type: "uint8" },
        { name: "usdcAmount", type: "uint256" },
        { name: "currency", type: "bytes32" },
        { name: "fiatAmountLimit", type: "uint256" },
        { name: "pubKeyHash", type: "bytes32" },
        { name: "payoutCommit", type: "bytes32" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    },
    {
      user: user.address,
      kind: 1,
      usdcAmount: amount,
      currency: VEN,
      fiatAmountLimit: fiat,
      pubKeyHash: ethers.id(PUB_KEY),
      payoutCommit: ethers.ZeroHash,
      nonce,
      deadline,
    }
  );
  const params = {
    usdcAmount: amount,
    currency: VEN,
    circleId: CIRCLE,
    pcConfigId: CHANNEL,
    fiatAmountLimit: fiat,
    pubKey: PUB_KEY,
    payoutCommit: ethers.ZeroHash,
  };
  return { params, signed: { user: user.address, nonce, deadline, sig }, fiat };
}

const logsOf = (rc: any, contract: any, address: string) =>
  rc.logs
    .filter((l: any) => same(l.address, address))
    .map((l: any) => ({ index: l.index, parsed: contract.interface.parseLog(l) }))
    .filter((l: any) => l.parsed)
    .map((l: any) => ({ index: l.index, name: l.parsed.name, args: l.parsed.args }));
const emitted = (rc: any, name: string) =>
  [...logsOf(rc, integ, I), ...logsOf(rc, diamond, DIAMOND)].find((l) => l.name === name);
/** USDC transfers in a receipt, from and to lower-cased. */
const transfers = (rc: any) =>
  rc.logs
    .filter((l: any) => same(l.address, USDC) && l.topics[0] === TRANSFER)
    .map((l: any) => ({
      index: l.index,
      from: ethers.dataSlice(l.topics[1], 12).toLowerCase(),
      to: ethers.dataSlice(l.topics[2], 12).toLowerCase(),
      value: BigInt(l.data),
    }));

let nonce = 1n;
async function place(user: any, amount = AMOUNT): Promise<Placed> {
  const { params, signed, fiat } = await intent(user, amount, nonce++);
  const rc = await (await integ.connect(operator).placeBuyFor(params, signed)).wait();
  const id = emitted(rc, "BuyPlaced")!.args.orderId;
  const assigned = logsOf(rc, diamond, DIAMOND)
    .filter((l: any) => l.name === "MerchantAssignedNewOrder")
    .map((l: any) => l.args.merchant);
  const day = (await now()) / 86400n;
  const otherVolume = (await integ.globalSpentOf(day)) - amount;
  const proxy = await integ.userProxy(user.address);
  return { id, user, proxy, amount, fiat, day, otherVolume, assigned };
}

const status = async (o: Placed) => STATUS[Number((await diamond.getOrdersById(o.id)).status)];

async function accept(o: Placed) {
  for (const m of o.assigned) {
    const merchant = await impersonate(m);
    const args = [o.id, "fork-enc-pago-movil", "fork-merchant-pubkey"] as const;
    if (await errorOf(() => diamond.connect(merchant).acceptOrder.staticCall(...args))) continue;
    await (await diamond.connect(merchant).acceptOrder(...args)).wait();
    o.merchant = merchant;
    return;
  }
  throw new Error(
    `no assigned merchant could accept order ${o.id} (${o.assigned.length} assigned)`
  );
}

async function markPaid(o: Placed) {
  const deadline = (await now()) + 3600n;
  const sig = await o.user.signTypedData(
    domain(),
    {
      MarkPaid: [
        { name: "orderId", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    },
    { orderId: o.id, deadline }
  );
  await (await integ.connect(operator).markPaidFor(o.id, deadline, sig)).wait();
}

async function signDispute(o: Placed, digits: bigint, deadline: bigint) {
  return o.user.signTypedData(
    domain(),
    {
      RaiseDispute: [
        { name: "orderId", type: "uint256" },
        { name: "redactTransId", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    },
    { orderId: o.id, redactTransId: digits, deadline }
  );
}

const complete = async (o: Placed, by = o.merchant) =>
  (await diamond.connect(by).completeOrder(o.id, "", GAS)).wait();

/** Completes while the integrator's code reverts, so the Diamond's callback is lost. */
async function completeWithoutCallback(o: Placed) {
  const code = await ethers.provider.getCode(I);
  await rpc("hardhat_setCode", [I, "0x60006000fd"]);
  const rc = await complete(o);
  await rpc("hardhat_setCode", [I, code]);
  return rc;
}

/** Cancels an order after its deadline, as anyone can. */
async function expire(o: Placed) {
  await increaseTimeTo((await diamond.getOrderExpiresAt(o.id)) + 1n);
  const anyone = await impersonate(ethers.dataSlice(ethers.id("kontigo-fork:anyone"), 12));
  return (await diamond.connect(anyone).autoCancelExpiredOrders([o.id], GAS)).wait();
}

/** First of the circle's admin and P2P.me's role holders the Diamond lets make this call. */
async function adminFor(call: (signer: any) => Promise<unknown>) {
  const candidates = new Set<string>([(await diamond.getCircle(CIRCLE)).admin]);
  for (const role of [4, 3, 5, 2, 1, 0])
    for (const member of await diamond.getRoleMembers(role)) candidates.add(member);
  const refusals = new Set<string>();
  for (const candidate of candidates) {
    const signer = await impersonate(candidate);
    const error = await errorOf(() => call(signer));
    if (error === null) {
      console.log(`  admin: ${candidate}`);
      return signer;
    }
    refusals.add(error);
  }
  throw new Error(`none of ${candidates.size} admins can make this call: ${[...refusals]}`);
}

/** Open orders and daily volume of the wallet, and what was added to the contract's volume. */
async function usage(o: Placed) {
  return [
    await integ.inFlightBuys(o.user.address),
    await integ.spentOf(o.user.address, o.day),
    (await integ.globalSpentOf(o.day)) - o.otherVolume,
  ].join("/");
}

/** The Diamond's USDC transfer for `o` to `to`, and that it precedes the integrator's logs. */
function checkDelivery(rc: any, o: Placed, to: string, label: string) {
  const t = transfers(rc).filter(
    (x: any) => same(x.from, DIAMOND) && same(x.to, to) && x.value === o.amount
  );
  check(t.length === 1, `${label}: one USDC transfer of the exact amount from the Diamond`);
  const first = logsOf(rc, integ, I)[0];
  if (first && t.length)
    check(
      t[0].index < first.index,
      `${label}: USDC transfer (log ${t[0].index}) precedes the callback (log ${first.index})`
    );
  return t[0]?.index ?? 0;
}

// ─── Scenarios ───────────────────────────────────────────────────────────
const scenarios: Record<string, () => Promise<void>> = {
  async "small-orders"() {
    const user = await wallet("a");
    const threshold = await diamond.getSmallOrderThreshold(VEN);
    console.log(`  live VEN threshold: ${ethers.formatUnits(threshold, 6)} USDC`);
    const at = await intent(user, threshold, 900n);
    const error = await errorOf(() =>
      integ.connect(operator).placeBuyFor.staticCall(at.params, at.signed)
    );
    check(
      error === `SmallOrderNotSupported(${threshold},${threshold})`,
      `an order at the threshold is refused: ${error}`
    );
    const above = await place(user, threshold + 1n);
    const d = await diamond.getAdditionalOrderDetails(above.id);
    check(
      d.fixedFeePaid === 0n && d.actualFiatAmount === above.fiat,
      "the first amount above it carries no fee and keeps the signed fiat"
    );
  },

  async "placement-to-completion"() {
    const user = await wallet("a");
    const o = await place(user);
    const v = await diamond.getOrdersById(o.id);
    check(same(v.user, o.proxy), "order.user is the wallet's canonical proxy");
    check(same(v.recipientAddr, user.address), "recipientAddr is the signing wallet");
    check(v.amount === AMOUNT && v.fiatAmount === o.fiat, "amount and fiat are the signed values");
    check(
      v.circleId === CIRCLE && v.preferredPaymentChannelConfigId === CHANNEL && v.currency === VEN,
      "VEN, circle 7, channel 49"
    );
    check(same(await diamond.getOrderIntegrator(o.id), I), "the order belongs to the integrator");
    await accept(o);
    check((await status(o)) === "ACCEPTED", "a live merchant accepted");
    await markPaid(o);
    check((await status(o)) === "PAID", "markPaidFor with the wallet's signature: PAID");
    const before = await usdc.balanceOf(user.address);
    const rc = await complete(o);
    checkDelivery(rc, o, user.address, "direct route");
    check(!!emitted(rc, "BuyCompletionObserved"), "the callback recorded the completion");
    check((await usdc.balanceOf(user.address)) === before + AMOUNT, "the wallet received 2.5 USDC");
    const d = await diamond.getAdditionalOrderDetails(o.id);
    check(d.actualFiatAmount === o.fiat, "actualFiatAmount equals the signed fiat when completed");
    check(
      (await usage(o)) === `0/${AMOUNT}/${AMOUNT}`,
      "the slot is free and the daily volume counted"
    );
  },

  async "delegated-wallet"() {
    // An EIP-7702 delegation to a contract without ERC-1271. The wallet still has its own key.
    const user = await wallet("a");
    await rpc("hardhat_setCode", [user.address, ethers.concat(["0xef0100", USDC])]);
    const o = await place(user);
    await accept(o);
    await markPaid(o);
    check((await status(o)) === "PAID", "its own key placed the order and reported the payment");
    checkDelivery(await complete(o), o, user.address, "delegated wallet");
  },

  async blacklist() {
    const user = await wallet("a");
    const { params, signed } = await intent(user, AMOUNT, 903n);
    const attempt = () =>
      errorOf(() => integ.connect(operator).placeBuyFor.staticCall(params, signed));
    const proxy = await integ.userProxy(user.address);
    for (const [name, who] of [
      ["wallet", user.address],
      ["proxy", proxy],
    ]) {
      await setBlacklisted(who, true);
      const error = await attempt();
      check(error === `Blacklisted(${who})`, `a flagged ${name} is refused: ${error}`);
      await setBlacklisted(who, false);
    }
    check((await attempt()) === null, "with both flags lifted the same order is accepted");
    const manager = await diamond.getReputationManager();
    const data = diamond.interface.encodeFunctionData("getReputationManager");
    for (const [name, other] of [
      ["an address without code", user.address],
      ["the zero address", ethers.ZeroAddress],
    ]) {
      const snapshot = await rpc("evm_snapshot");
      await replaceAddress(data, manager, other);
      check(same(await diamond.getReputationManager(), other), `the Diamond now reports ${name}`);
      const error = await attempt();
      check(error === "ConfigUnreadable()", `the integrator follows it and stops: ${error}`);
      await rpc("evm_revert", [snapshot]);
    }
  },

  async roles() {
    const user = await wallet("a");
    const key = await impersonate(ethers.dataSlice(ethers.id("kontigo-fork:verifier"), 12));
    const [asOwner, asOperator, asVerifier] = [owner, operator, key].map((k) => integ.connect(k));
    const { params, signed } = await intent(user, AMOUNT, 905n);
    const attempt = () => errorOf(() => asOperator.placeBuyFor.staticCall(params, signed));
    const verify = (as: any) => errorOf(() => as.setVerified.staticCall([user.address], true));

    await (await asOperator.setVerified([user.address], false)).wait();
    const withdrawn = await attempt();
    check(withdrawn === `NotVerified(${user.address})`, `the operator withdrew it: ${withdrawn}`);
    await (await asOwner.setVerifier(key.address)).wait();
    if (await integ.pilot()) {
      const early = await verify(asVerifier);
      check(early === "NotAuthorized()", `no verifier acts during the pilot: ${early}`);
      await (await asOwner.finishPilot()).wait();
    }
    const denied = await verify(asOperator);
    check(denied === "NotAuthorized()", `an operator cannot verify after the pilot: ${denied}`);
    const both = await errorOf(() => asOwner.setOperator.staticCall(key.address, true));
    check(both === `RoleConflict(${key.address})`, `the verifier cannot be an operator: ${both}`);
    const self = await errorOf(() => asOwner.setOperator.staticCall(owner.address, true));
    check(self === `RoleConflict(${owner.address})`, `nor can the owner: ${self}`);
    await (await asVerifier.setVerified([user.address], true)).wait();
    const o = await place(user);
    check((await status(o)) === "PLACED", "a wallet the verifier approved can deposit");

    await (await asOperator.setSuspended(user.address, true)).wait();
    const blocked = await attempt();
    check(blocked === `Suspended(${user.address})`, `the operator blocked it at once: ${blocked}`);
    for (const [name, as] of [
      ["operator", asOperator],
      ["verifier", asVerifier],
    ] as const) {
      const error = await errorOf(() => as.setSuspended.staticCall(user.address, false));
      check(error === "NotAuthorized()", `the ${name} cannot lift it: ${error}`);
    }
    await accept(o);
    await markPaid(o);
    checkDelivery(await complete(o), o, user.address, "the open order still completes");
    await (await asOwner.setSuspended(user.address, false)).wait();
    check((await attempt()) === null, "the owner lifted it and the wallet can deposit again");
  },

  async "cancelled-intent"() {
    const user = await wallet("a");
    const { params, signed } = await intent(user, AMOUNT, 906n);
    const attempt = () =>
      errorOf(() => integ.connect(operator).placeBuyFor.staticCall(params, signed));
    check((await attempt()) === null, "the signed deposit can be placed");
    await (await integ.connect(operator).cancelIntent(906n)).wait();
    check((await attempt()) === null, "an operator cannot cancel the wallet's nonce");
    const rc = await (await integ.connect(user).cancelIntent(906n)).wait();
    check(!!emitted(rc, "NonceCancelled"), "the wallet cancelled it");
    const refused = await attempt();
    check(refused === "IntentCancelled()", `the operator can no longer place it: ${refused}`);
    check(!(await integ.nonceUsed(user.address, 906n)), "and it does not read as a placement");
    const o = await place(user);
    const late = await errorOf(() => integ.connect(user).cancelIntent.staticCall(nonce - 1n));
    check(late === "IntentUsed()", `a nonce that placed an order cannot be cancelled: ${late}`);
    check((await status(o)) === "PLACED", "and that order stays open");
  },

  async "threshold-raised-while-open"() {
    const o = await place(await wallet("a"));
    await setThreshold(U("10"));
    const checkNoFee = async (when: string) => {
      const d = await diamond.getAdditionalOrderDetails(o.id);
      check(
        d.fixedFeePaid === 0n && d.actualFiatAmount === o.fiat,
        `${when}: fee ${d.fixedFeePaid}, actualFiatAmount ${d.actualFiatAmount}, signed ${o.fiat}`
      );
    };
    await accept(o);
    await checkNoFee("after acceptance");
    await markPaid(o);
    await complete(o);
    await checkNoFee("after completion");
  },

  async cancellation() {
    const user = await wallet("a");
    const first = await place(user);
    const rc = await (await integ.connect(operator).cancel(first.id, GAS)).wait();
    check(!!emitted(rc, "CancelRequested"), "the operator cancelled before payment");
    check((await status(first)) === "CANCELLED", "the Diamond reports CANCELLED");
    check(
      !!emitted(rc, "BuyCancelled") && (await usage(first)) === `0/${AMOUNT}/${AMOUNT}`,
      "onOrderCancel freed the slot, kept the volume and emitted BuyCancelled"
    );
    const second = await place(user);
    await accept(second);
    const refused = await errorOf(() => integ.connect(operator).cancel.staticCall(second.id, GAS));
    check(
      refused === "OperatorCannotCancel(1)",
      `the operator cannot cancel once a merchant accepted: ${refused}`
    );
    const open = await rpc("evm_snapshot");
    await expire(second);
    check((await status(second)) === "CANCELLED", "an expired order is closed by anyone");
    check((await integ.inFlightBuys(user.address)) === 0n, "its callback freed the slot");
    await rpc("evm_revert", [open]);
    await (await integ.connect(user).cancel(second.id, GAS)).wait();
    check((await status(second)) === "CANCELLED", "the wallet can cancel after acceptance");
    check((await integ.inFlightBuys(user.address)) === 0n, "which also freed the slot");
    const third = await intent(user, AMOUNT, 901n);
    const error = await errorOf(() =>
      integ.connect(operator).placeBuyFor.staticCall(third.params, third.signed)
    );
    check(error === "OverUserDailyCap()", `a third order is over the 5 USDC daily cap: ${error}`);
  },

  async "late-completion"() {
    const user = await wallet("a");
    const o = await place(user);
    await accept(o);
    await expire(o);
    check((await status(o)) === "CANCELLED", "an accepted order expired and was cancelled");
    const next = await place(user);
    const admin = await adminFor((s) => diamond.connect(s).completeOrder.staticCall(o.id, "", GAS));
    const rc = await complete(o, admin);
    checkDelivery(rc, o, user.address, "reopened order");
    const done = emitted(rc, "BuyCompletionObserved");
    check(!!done && done.args.recovered, "recorded once as a recovered completion");
    const fiat = (await diamond.getAdditionalOrderDetails(o.id)).actualFiatAmount;
    check(fiat === o.fiat, `actualFiatAmount after the reopening is ${fiat}, signed ${o.fiat}`);
    check((await integ.recs(next.id)).user === user.address, "the newer order is still open");
    check((await integ.inFlightBuys(user.address)) === 1n, "and still holds the slot");
    check((await integ.spentOf(user.address, o.day)) === 2n * AMOUNT, "volume was not recharged");
  },

  async dispute() {
    const user = await wallet("a");
    const o = await place(user);
    await accept(o);
    await markPaid(o);
    await expire(o);
    check((await status(o)) === "CANCELLED", "a paid order expired and was cancelled");
    const placedAt = (await diamond.getOrdersById(o.id)).placedTimestamp;
    if ((await now()) < placedAt + 960n) await increaseTimeTo(placedAt + 960n);
    const direct = await errorOf(() => diamond.connect(user).raiseDispute.staticCall(o.id, 1234n));
    check(direct === "NotAuthorized()", `the wallet cannot raise on the Diamond itself: ${direct}`);
    const stranger = await wallet("stranger");
    for (const name of ["raiseDispute", "appealDispute"]) {
      const args = name === "raiseDispute" ? [o.id, 1234n] : [o.id];
      const error = await errorOf(() => integ.connect(stranger)[name].staticCall(...args));
      check(error === "NotAuthorized()", `a stranger cannot forward ${name}: ${error}`);
    }
    const alone = await errorOf(() => integ.connect(operator).raiseDispute.staticCall(o.id, 1234n));
    check(alone === "NotAuthorized()", `the operator cannot raise it by itself: ${alone}`);
    const deadline = (await now()) + 3600n;
    const sig = await signDispute(o, 1234n, deadline);
    const altered = await errorOf(() =>
      integ.connect(operator).raiseDisputeFor.staticCall(o.id, 4321n, deadline, sig)
    );
    check(altered === "BadIntent()", `nor change the digits the wallet signed: ${altered}`);
    const long = await errorOf(() => integ.connect(user).raiseDispute.staticCall(o.id, 104821n));
    check(long === "InvalidTransferDigits()", `a full bank reference is refused: ${long}`);
    const unraised = await rpc("evm_snapshot");
    check(
      !!emitted(
        await (await integ.connect(user).raiseDispute(o.id, 1234n)).wait(),
        "DisputeRaised"
      ),
      "the wallet can raise it directly"
    );
    await rpc("evm_revert", [unraised]);
    const raised = emitted(
      await (await integ.connect(operator).raiseDisputeFor(o.id, 1234n, deadline, sig)).wait(),
      "DisputeRaised"
    );
    check(
      !!raised && same(raised.args.by, o.proxy),
      "raised with the wallet's signature through the proxy at tier 1"
    );
    const { disputeInfo } = await diamond.getOrdersById(o.id);
    check(disputeInfo.redactTransId === 1234n, "the Diamond recorded the signed digits");
    const open = await rpc("evm_snapshot");

    const settle = (fault: number) => (s: any) =>
      diamond.connect(s).adminSettleDispute.staticCall(o.id, fault, GAS);
    const judge = await adminFor(settle(FAULT.USER));
    await (await diamond.connect(judge).adminSettleDispute(o.id, FAULT.USER, GAS)).wait();
    const escalated = emitted(
      await (await integ.connect(operator).appealDispute(o.id)).wait(),
      "DisputeEscalated"
    );
    check(!!escalated && Number(escalated.args.toTier) === 2, "appealed to tier 2");
    check(Number((await diamond.getDisputeTier(o.id)).tier) === 2, "getDisputeTier is 2");

    await rpc("evm_revert", [open]);
    const before = await usdc.balanceOf(user.address);
    const winner = await adminFor(settle(FAULT.MERCHANT));
    const rc = await (
      await diamond.connect(winner).adminSettleDispute(o.id, FAULT.MERCHANT, GAS)
    ).wait();
    checkDelivery(rc, o, user.address, "dispute won");
    check((await usdc.balanceOf(user.address)) === before + AMOUNT, "the wallet was paid");
    check(!!emitted(rc, "BuyCompletionObserved")?.args.recovered, "recorded as recovered");
    check((await integ.spentOf(user.address, o.day)) === AMOUNT, "volume was counted once");
  },

  async "missed-callback"() {
    const user = await wallet("a");
    const o = await place(user);
    await accept(o);
    await markPaid(o);
    const rc = await completeWithoutCallback(o);
    check(!!emitted(rc, "B2BIntegratorCallbackFailed"), "the Diamond reported the lost callback");
    checkDelivery(rc, o, user.address, "without callback");
    check((await integ.inFlightBuys(user.address)) === 1n, "the slot is held until reconciled");
    const done = await (await integ.connect(user).reconcile(o.id)).wait();
    check(!!emitted(done, "BuyCompletionObserved"), "reconcile recorded a normal completion");
    check(!emitted(done, "BuyRouteReview"), "and opened no review");
    check((await usage(o)) === `0/${AMOUNT}/${AMOUNT}`, "the slot is free, volume counted once");
    const again = await (await integ.connect(user).reconcile(o.id)).wait();
    check(again.logs.length === 0, "a second reconcile does nothing");
  },

  async "stuck-wallet"() {
    // A finished order that reads with another recipient. P2P.me does not expect this to happen.
    const user = await wallet("a");
    const o = await place(user);
    await accept(o);
    await markPaid(o);
    const early = await errorOf(() => integ.connect(owner).releaseFinishedOrder.staticCall(o.id));
    check(early === "OrderNotFinished(2)", `an open order cannot be released: ${early}`);
    await completeWithoutCallback(o);
    const data = diamond.interface.encodeFunctionData("getOrdersById", [o.id]);
    const other = ethers.dataSlice(ethers.id("kontigo-fork:other"), 12);
    await replaceAddress(data, user.address, other);
    const stuck = await errorOf(() => integ.reconcile.staticCall(o.id));
    check(stuck === "ConfigUnreadable()", `reconcile cannot close it: ${stuck}`);
    const { params, signed } = await intent(user, AMOUNT, 904n);
    const blocked = await errorOf(() =>
      integ.connect(operator).placeBuyFor.staticCall(params, signed)
    );
    check(blocked === "TooManyOpenOrders()", `the wallet cannot deposit: ${blocked}`);
    const denied = await errorOf(() =>
      integ.connect(operator).releaseFinishedOrder.staticCall(o.id)
    );
    check(!!denied?.startsWith("OwnableUnauthorizedAccount"), "the operator cannot release it");
    const rc = await (await integ.connect(owner).releaseFinishedOrder(o.id)).wait();
    check(!!emitted(rc, "BuySlotReleased") && transfers(rc).length === 0, "the owner can");
    check((await usage(o)) === `0/${AMOUNT}/${AMOUNT}`, "the slot is free and the volume kept");
    const next = await place(user);
    check((await status(next)) === "PLACED", "the wallet can deposit again");
    await replaceAddress(data, other, user.address);
    const done = await (await integ.reconcile(o.id)).wait();
    check(!!emitted(done, "BuyCompletionObserved"), "once it matches again, it reconciles");
    check((await integ.inFlightBuys(user.address)) === 1n, "and the newer order stays open");
  },

  async "route-review"() {
    // A is diverted with its callback. B overlaps it, is delivered directly and loses its callback.
    const a = await place(await wallet("a"));
    const b = await place(await wallet("b"));
    for (const o of [a, b]) {
      await accept(o);
      await markPaid(o);
    }
    await setRoute(true);
    const held = await usdc.balanceOf(I);
    const rcA = await complete(a);
    const logA = checkDelivery(rcA, a, I, "usdcThroughIntegrator = true");
    check((await usdc.balanceOf(I)) === held + AMOUNT, "A's USDC is in the integrator");
    check(!!emitted(rcA, "BuyRouteReview") && (await integ.buyPaused()), "paused with a review");
    check((await integ.routeReviews(a.id)).limit === AMOUNT, "A's review allows its full amount");
    await setRoute(false);
    const rcB = await completeWithoutCallback(b);
    const logB = checkDelivery(rcB, b, b.user.address, "B, direct");
    const review = await (await integ.reconcile(b.id)).wait();
    check(!!emitted(review, "BuyRouteReview"), "B overlapped the arrival, so it goes to review");

    const asOwner = integ.connect(owner);
    const before = [await usage(b), await usdc.balanceOf(I)].join();
    const closed = await (await asOwner.resolveDeliveredBuy(b.id, AMOUNT, rcB.hash, logB)).wait();
    check(!!emitted(closed, "BuyDeliveryReviewed"), "the owner closed B's review");
    check(transfers(closed).length === 0, "closing it moved no USDC");
    check(before === [await usage(b), await usdc.balanceOf(I)].join(), "nor any limit or balance");
    const paid = await (await asOwner.recoverMisroutedBuy(a.id, 0n, rcA.hash, logA)).wait();
    const t = transfers(paid);
    check(
      t.length === 1 && same(t[0].to, a.user.address) && t[0].value === AMOUNT,
      "A's shortfall went once to its own wallet"
    );
    for (const [name, o] of [
      ["A", a],
      ["B", b],
    ] as const) {
      const error = await errorOf(() =>
        asOwner.recoverMisroutedBuy.staticCall(o.id, 0n, ethers.id("again"), 0)
      );
      check(error === "UnknownOrder()", `${name} cannot be paid again: ${error}`);
    }
    check((await usdc.balanceOf(I)) === held, "nothing is left in the integrator");
  },

  async "review-after-restored-route"() {
    // A is diverted and loses its callback. B is placed afterwards and delivered directly.
    const a = await place(await wallet("a"));
    await accept(a);
    await markPaid(a);
    await setRoute(true);
    const { params, signed } = await intent(await wallet("c"), AMOUNT, 902n);
    const refused = await errorOf(() =>
      integ.connect(operator).placeBuyFor.staticCall(params, signed)
    );
    check(refused === "RoutesThroughIntegrator()", `no order opens on that route: ${refused}`);
    const rcA = await completeWithoutCallback(a);
    await setRoute(false);
    const b = await place(await wallet("b"));
    await accept(b);
    await markPaid(b);
    await completeWithoutCallback(b);
    const doneB = await (await integ.reconcile(b.id)).wait();
    check(
      !!emitted(doneB, "BuyCompletionObserved") && !emitted(doneB, "BuyRouteReview"),
      "A's earlier USDC does not send B to review"
    );
    const doneA = await (await integ.reconcile(a.id)).wait();
    check(!!emitted(doneA, "BuyRouteReview"), "A is still reviewable afterwards");
    await (await integ.connect(owner).setPaused(true)).wait();
    const log = transfers(rcA).find((t: any) => same(t.to, I))!.index;
    await (await integ.connect(owner).recoverMisroutedBuy(a.id, 0n, rcA.hash, log)).wait();
    check((await usdc.balanceOf(a.user.address)) >= AMOUNT, "and its wallet was paid");
  },
};

// ─── Setup ───────────────────────────────────────────────────────────────
async function requireLocalFork() {
  const url = new URL((network.config as any).url ?? "http://not-a-node");
  if (network.name !== "fork" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
    throw new Error("run with --network fork against a node on this machine");
  // A public RPC does not answer hardhat_metadata.
  const meta: any = await rpc("hardhat_metadata");
  if (Number(meta?.forkedNetwork?.chainId) !== BASE_MAINNET.chainId)
    throw new Error("not a local fork of Base mainnet");
  chainId = (await ethers.provider.getNetwork()).chainId;
  if (chainId !== BigInt(BASE_MAINNET.chainId))
    throw new Error("start the fork with chain id 8453, so signatures use the mainnet domain");
  console.log(`Fork of Base mainnet at block ${meta.forkedNetwork.forkBlockNumber}`);
}

async function setup() {
  const deployed = (process.env.INTEGRATOR ?? "").trim();
  if (deployed) {
    integ = await ethers.getContractAt("KontigoRampIntegrator", ethers.getAddress(deployed));
    I = await integ.getAddress();
    console.log(`DEPLOYED ADDRESS ${I}`);
    const mismatches = await codeMismatches(I, ARTIFACT, null);
    if (mismatches.length) throw new Error(mismatches.join("; "));
    check(true, "the deployed runtime code is this build");
    owner = await impersonate(await integ.owner());
    operator = await impersonate(ethers.getAddress((process.env.OPERATOR_ADDRESS ?? "").trim()));
    if (!(await integ.operator(operator.address)))
      throw new Error("OPERATOR_ADDRESS is not enabled on the deployed integrator");
    if (await integ.buyPaused()) throw new Error("deposits are paused on the deployed integrator");
  } else {
    console.log("REHEARSAL: this build deployed on the fork. It does not validate a deployment.");
    owner = await impersonate(ethers.dataSlice(ethers.id("kontigo-fork:owner"), 12));
    operator = await impersonate(ethers.dataSlice(ethers.id("kontigo-fork:operator"), 12));
    const factory = await ethers.getContractFactory("KontigoRampIntegrator", owner);
    integ = await factory.deploy(DIAMOND, USDC, owner.address, U("250"), U("500"), U("1000"));
    await integ.waitForDeployment();
    I = await integ.getAddress();
    await (await integ.setCaps(U("5"), U("5"), U("100"), 1)).wait();
    await (await integ.setOperator(operator.address, true)).wait();
    await (await integ.setCircle(CIRCLE, true)).wait();
  }
  console.log(`Runtime code hash ${ethers.keccak256(await ethers.provider.getCode(I))}`);

  const proxyImpl = await integ.proxyImpl();
  if (!(await diamond.getIntegratorConfig(I)).isActive) {
    console.log("Not registered yet: registering on the fork only");
    const args = [I, false, proxyImpl, true] as const;
    const hash = ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(["address", "bool", "address", "bool"], args)
    );
    const marketing = diamond.connect(await impersonate(MKT_SAFE));
    await (await marketing.proposeCoSigned(REGISTER_SEL, hash, 2)).wait();
    const dev = diamond.connect(await impersonate(DEV_SAFE));
    await (await dev.registerIntegrator(...args)).wait();
  }
  const cfg = await diamond.getIntegratorConfig(I);
  check(
    cfg.isActive &&
      !cfg.usdcThroughIntegrator &&
      cfg.cancelCallbackEnabled &&
      same(cfg.proxyImpl, proxyImpl),
    "registered with direct delivery, the cancel callback and the canonical proxy"
  );
}

async function main() {
  await requireLocalFork();
  await setup();
  const only = (process.env.SCENARIO ?? "").split(",").filter(Boolean);
  const unknown = only.filter((n) => !Object.keys(scenarios).includes(n));
  if (unknown.length) throw new Error(`unknown SCENARIO ${unknown}: ${Object.keys(scenarios)}`);
  for (const [name, run] of Object.entries(scenarios)) {
    if (only.length && !only.includes(name)) continue;
    console.log(`\n${name}`);
    const snapshot = await rpc("evm_snapshot");
    try {
      await avoidMidnight();
      await run();
    } catch (e: any) {
      check(false, `stopped: ${(await errorOf(() => Promise.reject(e))) ?? e}`);
    }
    await rpc("evm_revert", [snapshot]);
  }
  console.log(`\n${passes} passed, ${failures} failed`);
  if (failures) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
