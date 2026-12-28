import { ethers, network } from "hardhat";
import { applyRoles, logsProviderFor, planRoles } from "./lib/copyRoles";
import { checkMultisig, MAINNET_CHAIN_IDS } from "./lib/superAdmin";

/** Deploys PaymentLinksLib and returns its address, for linking. */
async function deployPaymentLinksLib(): Promise<string> {
  const Lib = await ethers.getContractFactory("PaymentLinksLib");
  const lib = await Lib.deploy();
  await lib.waitForDeployment();
  const address = await lib.getAddress();
  // Printed because two separate steps need it and neither can proceed
  // without it: Basescan verification of the integrator, and the whitelist
  // request, which has to list both deployed addresses.
  console.log(`PaymentLinksLib deployed: ${address}`);
  return address;
}

/**
 * Deploys every library FiatKitTerminalIntegrator links against, and returns
 * the map getContractFactory wants.
 *
 * There are three now, not one. The integrator reached the EIP-170 ceiling, so
 * the registration codecs (MerchantRegistryLib) and the settlement-bucket fund
 * helpers (SettlementLib) moved out alongside the payment-link lifecycle. A
 * deploy that links only PaymentLinksLib fails with "missing links".
 */
async function deployMerchantTerminalLibs(): Promise<Record<string, string>> {
  const out: Record<string, string> = {
    PaymentLinksLib: await deployPaymentLinksLib(),
  };
  for (const name of [
    "MerchantRegistryLib",
    "SettlementLib",
    "MerchantImportLib",
    "FeeLib",
    "PayoutLib",
  ]) {
    const F = await ethers.getContractFactory(name);
    const c = await F.deploy();
    await c.waitForDeployment();
    out[name] = await c.getAddress();
    // Every library address is needed for the whitelist request and explorer
    // verification, not only PaymentLinksLib.
    console.log(`${name} deployed: ${out[name]}`);
  }
  return out;
}

/**
 * Deploy FiatKitTerminalIntegrator + the SimpleERC721Client price source.
 *
 * INTERNAL CUSTODY: the integrator custodies ALL merchant USDC itself — there is
 * no separate vault. USDC swept from a merchant proxy on BUY completion lands on
 * the integrator's own balance, and withdrawals pay out from it. Keeping funds and
 * accounting in ONE contract makes the solvency invariant a local property
 * (usdc.balanceOf(integrator) >= totalOwed) and makes upgrades safe with NO
 * cross-contract fund migration: a replacement is a fresh deploy, the OLD
 * integrator stays live holding its own funds + records for merchants to drain,
 * and dormant leftovers are recovered via adminEscheat.
 *
 * Usage:
 *   npx hardhat run scripts/deploy-merchant-terminal.ts --network baseSepolia
 *
 * Env:
 *   DIAMOND_ADDRESS, USDC_ADDRESS       (required)
 *   EXTRA_OWNERS                        (optional) comma-separated addresses, each
 *                                       seeded as a full-access owner alongside the
 *                                       deployer. For production, hand the
 *                                       super-admin to a multisig via
 *                                       transferSuperAdmin AFTER deploy (H-3).
 *   FEE_RECIPIENT                       platform fee treasury (required on mainnet;
 *                                       defaults to deployer on test networks)
 *   COLLECTION_FEE_BPS                  default 200 (2%)
 *   WITHDRAWAL_FEE_USDC                 default 1
 *   MIN_WITHDRAWAL_USDC                 default 10
 *
 * The client's product 2 is priced at 1e-6 USDC/unit (one 6-decimal unit), so the
 * on-chain `quantity` IS the plain 6-dec USDC amount — the POS sizes quantity in
 * full 6-dec units (no cent-snapping), which lands the customer's charged fiat on
 * the exact quote with zero rounding drift (ISSUE-fiat-decimal-drift.md, Option B).
 */

const DIAMOND_ADDRESS = process.env.DIAMOND_ADDRESS || "";
const USDC_ADDRESS = process.env.USDC_ADDRESS || "";
const EXTRA_OWNERS = (process.env.EXTRA_OWNERS || "")
  .split(",")
  .map((s) => s.trim())
  .filter((s) => s.length > 0);
const FEE_RECIPIENT = process.env.FEE_RECIPIENT || "";
const COLLECTION_FEE_BPS = process.env.COLLECTION_FEE_BPS || "200";
const WITHDRAWAL_FEE_USDC = process.env.WITHDRAWAL_FEE_USDC || "1";
const MIN_WITHDRAWAL_USDC = process.env.MIN_WITHDRAWAL_USDC || "10";

async function main() {
  // Validate as ADDRESSES, not just non-empty — a malformed value would
  // otherwise die later inside an opaque ethers ABI-encode error.
  if (!ethers.isAddress(DIAMOND_ADDRESS)) {
    throw new Error(
      `DIAMOND_ADDRESS env var is missing or not a valid address: "${DIAMOND_ADDRESS}"`
    );
  }
  if (!ethers.isAddress(USDC_ADDRESS)) {
    throw new Error(`USDC_ADDRESS env var is missing or not a valid address: "${USDC_ADDRESS}"`);
  }
  for (const o of EXTRA_OWNERS) {
    if (!ethers.isAddress(o)) throw new Error(`EXTRA_OWNERS contains a non-address: ${o}`);
  }
  if (FEE_RECIPIENT && !ethers.isAddress(FEE_RECIPIENT)) {
    throw new Error(`FEE_RECIPIENT is not a valid address: "${FEE_RECIPIENT}"`);
  }

  const [deployer] = await ethers.getSigners();
  const { chainId } = await ethers.provider.getNetwork();

  // The super-admin is root of trust (it sets trustedRelayer). It starts as the
  // deployer only so this script and deploy-link-router.ts can finish setup;
  // deploy-link-router.ts then proposes the handoff to SUPER_ADMIN_MULTISIG.
  // On mainnet, check the multisig NOW — before spending gas on a deploy that
  // would otherwise be left with a single-key root.
  const MULTISIG = process.env.SUPER_ADMIN_MULTISIG || "";
  if (MULTISIG || MAINNET_CHAIN_IDS.has(chainId)) {
    if (!MULTISIG) {
      throw new Error(
        "Mainnet deploy refused: set SUPER_ADMIN_MULTISIG. The super-admin sets trustedRelayer " +
          "(root of trust) and must be a multisig, not the deployer key."
      );
    }
    const ms = await checkMultisig(ethers.provider, MULTISIG, {
      chainId,
      allowSingleSigner: !!process.env.ALLOW_SINGLE_SIGNER,
      deployer: deployer.address,
    });
    console.log(
      `Super-admin will be handed to multisig ${ms.address} (${ms.threshold}-of-${ms.owners.length})`
    );
  }
  console.log("Deployer (first owner + super-admin):", await deployer.getAddress());
  console.log("Diamond:", DIAMOND_ADDRESS);
  console.log("USDC:", USDC_ADDRESS);
  console.log("Extra owners:", EXTRA_OWNERS.length ? EXTRA_OWNERS.join(", ") : "(none)");
  console.log("");

  // 1. Integrator (internal custody). Deployer + any extra owners each get full
  //    access; the deployer is also the super-admin (hand off to a multisig later).
  console.log("Deploying FiatKitTerminalIntegrator (internal custody)...");
  const Integrator = await ethers.getContractFactory("FiatKitTerminalIntegrator", {
    libraries: await deployMerchantTerminalLibs(),
  });
  const integrator = await Integrator.deploy(DIAMOND_ADDRESS, USDC_ADDRESS, EXTRA_OWNERS);
  await integrator.deploymentTransaction()?.wait(3);
  const address = await integrator.getAddress();
  const code = await ethers.provider.getCode(address);
  if (code === "0x" || code.length <= 2) throw new Error(`No code at ${address}`);

  // L-1 (audit): the integrator's immutable `usdc` is load-bearing — UserProxy's
  // USDC-sweep block resolves the token live via IUsdcSource(integrator()).usdc(),
  // and a prior MerchantTerminal deploy was once bound to the WRONG token. Assert
  // the constructor actually pinned the token we passed (catches an arg mix-up or
  // an address(0) that slipped the constructor guard) BEFORE anyone relies on it.
  const boundDiamond: string = await integrator.diamond();
  const boundUsdc: string = await integrator.usdc();
  if (boundUsdc.toLowerCase() !== USDC_ADDRESS.toLowerCase()) {
    throw new Error(
      `integrator.usdc() (${boundUsdc}) != USDC_ADDRESS (${USDC_ADDRESS}) — wrong token bound. ABORT.`
    );
  }
  if (boundDiamond.toLowerCase() !== DIAMOND_ADDRESS.toLowerCase()) {
    throw new Error(
      `integrator.diamond() (${boundDiamond}) != DIAMOND_ADDRESS (${DIAMOND_ADDRESS}) — wrong Diamond bound. ABORT.`
    );
  }

  // 1a. Platform fees: percentage on every completed BUY + fixed USDC per
  //     withdrawal. Deploy refuses to leave fees unconfigured on mainnet and
  //     verifies the stored config after the transaction.
  const feeRecipient = FEE_RECIPIENT || deployer.address;
  if (!ethers.isAddress(feeRecipient)) {
    throw new Error(`FEE_RECIPIENT is missing or not a valid address: "${feeRecipient}"`);
  }
  if (MAINNET_CHAIN_IDS.has(chainId) && !FEE_RECIPIENT) {
    throw new Error("Mainnet deploy refused: set FEE_RECIPIENT (platform fee treasury).");
  }
  const collectionFeeBps = BigInt(COLLECTION_FEE_BPS);
  const withdrawalFeeFixed = ethers.parseUnits(WITHDRAWAL_FEE_USDC, 6);
  const minWithdrawal = ethers.parseUnits(MIN_WITHDRAWAL_USDC, 6);
  console.log(
    `Setting fees: collection=${collectionFeeBps} bps, withdrawal=${ethers.formatUnits(withdrawalFeeFixed, 6)} USDC, minWithdrawal=${ethers.formatUnits(minWithdrawal, 6)} USDC, recipient=${feeRecipient}`
  );
  await (
    await (integrator as any).setFees(
      collectionFeeBps,
      withdrawalFeeFixed,
      minWithdrawal,
      feeRecipient
    )
  ).wait(2);
  const fc = await (integrator as any).feeConfig();
  if (
    BigInt(fc[0]) !== collectionFeeBps ||
    BigInt(fc[1]) !== withdrawalFeeFixed ||
    BigInt(fc[2]) !== minWithdrawal ||
    String(fc[3]).toLowerCase() !== feeRecipient.toLowerCase()
  ) {
    throw new Error("Fee configuration verification failed after setFees.");
  }

  // 1b. Previous integrators (newest first), so their merchants are carried over
  //     instead of registering again — and arrive frozen if frozen there. This
  //     can be set ONLY ONCE, so it happens here, at deployment, from
  //     PREVIOUS_INTEGRATORS (comma-separated). Leave it empty for a first-ever
  //     deployment with no predecessors.
  const PREVIOUS = (process.env.PREVIOUS_INTEGRATORS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (PREVIOUS.length) {
    for (const p of PREVIOUS) {
      if (!ethers.isAddress(p)) throw new Error(`PREVIOUS_INTEGRATORS: not an address: ${p}`);
      if ((await ethers.provider.getCode(p)) === "0x")
        throw new Error(`PREVIOUS_INTEGRATORS: no contract at ${p}`);
    }
    console.log(`Setting previous integrators (newest first): ${PREVIOUS.join(", ")}`);
    await (await (integrator as any).setPreviousIntegrators(PREVIOUS)).wait(2);

    // 1c. Carry over every admin role and owner from the previous integrators, so
    //     nobody has to be re-granted by hand. Current state only: an admin who
    //     was revoked there is not copied. Needs the super-admin, so it runs now,
    //     before the multisig handoff.
    console.log("Copying admin roles and owners from previous integrators…");
    const plan = await planRoles(
      ethers.provider,
      PREVIOUS,
      deployer.address,
      Number(process.env.LOG_CHUNK || 1000),
      console.log,
      logsProviderFor(chainId, ethers.provider)
    );
    await applyRoles(integrator as any, plan, console.log);
    console.log(`  ${plan.length} address(es) carried over.`);
  } else {
    console.log("No PREVIOUS_INTEGRATORS — merchants must register on this integrator.");
  }

  // 2. Price source.
  console.log("Deploying SimpleERC721Client (price source)...");
  const Client = await ethers.getContractFactory("SimpleERC721Client");
  const client = await Client.deploy(address, USDC_ADDRESS, "Merchant Terminal Item", "MTI");
  await client.deploymentTransaction()?.wait(3);
  const clientAddress = await client.getAddress();

  // Product 2 priced at the SMALLEST USDC unit (1 = 1e-6 USDC). The integrator
  // computes total = getProductPrice(2) * quantity, so a unit price of 1 makes
  // `quantity` a plain 6-decimal USDC amount — the order can land on ANY 6-dec
  // value, not just whole cents. This removes the fiat-decimal drift at the
  // source: a round ₹250 quote maps to a USDC amount whose fiat rounds to
  // ₹250.00 (was 0.01-USDC granularity → ~₹0.91 grid → ₹249.57). See
  // ISSUE-fiat-decimal-drift.md (Option B). The frontend sizes `quantity` in
  // full 6-dec units to match (no cent-snapping).
  console.log("Pricing product 2 at 1e-6 USDC/unit (full 6-decimal precision)...");
  await (await client.setProductPrice(2, 1)).wait(3);

  const proxyImpl = await integrator.proxyImpl();
  const runtimeBytecodeHash = ethers.keccak256(code);

  console.log("");
  console.log("=== Deployment Summary ===");
  console.log(`Integrator (custody):  ${address}`);
  console.log(`proxyImpl (pinned):    ${proxyImpl}`);
  console.log(`Price client:          ${clientAddress}`);
  console.log(`Diamond:               ${await integrator.diamond()}`);
  console.log(`USDC:                  ${await integrator.usdc()}`);
  console.log(`Super-admin:           ${await integrator.superAdmin()}`);
  console.log(`Owners (count):        ${(await integrator.ownerCount()).toString()}`);
  console.log(
    `PER_TX_CAP:            ${ethers.formatUnits(await integrator.perTxCap(ethers.encodeBytes32String("INR")), 6)} USDC`
  );
  console.log(`DAILY_TX_LIMIT:        ${(await integrator.dailyLimit()).toString()} per day`);
  const [minD, maxD, minC, maxC] = await integrator.limitBounds();
  console.log(
    `LIMIT RANGE:           ${minD}-${maxD} orders/day, ${ethers.formatUnits(minC, 6)}-${ethers.formatUnits(maxC, 6)} USDC/sale` +
      ` (owners lower it and only the super-admin raises it, with setLimitBounds; MANAGER moves limits inside it)`
  );
  const settlement = await integrator.settlementPeriod();
  console.log(
    `SETTLEMENT_PERIOD:     ${settlement.toString()} seconds (${(Number(settlement) / 60).toString()} min)`
  );
  const [feeBps, feeFixed, feeMin, feeRecipientSet] = await (integrator as any).feeConfig();
  console.log(
    `FEES:                  collection ${feeBps} bps | withdrawal ${ethers.formatUnits(feeFixed, 6)} USDC | min withdrawal ${ethers.formatUnits(feeMin, 6)} USDC | recipient ${feeRecipientSet}`
  );
  console.log(`Runtime bytecode hash: ${runtimeBytecodeHash}`);
  console.log("");
  console.log("Next steps:");
  console.log("  0. (L-1) CONFIRM the USDC above is the CANONICAL token for this chain (Base");
  console.log("     Sepolia: 0x036CbD53842c5426634e7929541eC2318f3dCF7e; Base mainnet:");
  console.log("     0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913). The constructor pinned it as");
  console.log("     immutable and this script already asserted usdc()==USDC_ADDRESS, but the");
  console.log("     RIGHT-token check is manual — a valid-but-wrong ERC-20 would still pass.");
  console.log("  1. Verify on the explorer (hardhat-verify can't take an ARRAY constructor");
  console.log("     arg inline — write it to a --constructor-args module):");
  console.log("       // verify-args.js");
  console.log(
    `       module.exports = ["${DIAMOND_ADDRESS}", "${USDC_ADDRESS}", ${JSON.stringify(EXTRA_OWNERS)}];`
  );
  console.log(
    `     integrator: npx hardhat verify --network ${network.name} --constructor-args verify-args.js ${address}`
  );
  console.log(
    `     client:     npx hardhat verify --network ${network.name} ${clientAddress} ${address} ${USDC_ADDRESS} "Merchant Terminal Item" "MTI"`
  );
  console.log("  2. File the whitelist request (docs/WHITELISTING.md):");
  console.log(`       integrator             = ${address}`);
  console.log(`       proxyImpl              = ${proxyImpl}`);
  console.log(
    "       usdcThroughIntegrator  = FALSE  (Diamond pays the merchant proxy; onOrderComplete pulls into the integrator)"
  );
  console.log("  3. Point backend/frontend env at the integrator + client addresses:");
  console.log("       NEXT_PUBLIC_CONTRACT_ADDRESS = this integrator");
  console.log("       NEXT_PUBLIC_CLIENT_ADDRESS   = this price client");
  console.log("     IF THIS IS AN UPGRADE (replacing a live integrator), also set the OLD");
  console.log("     integrator as NEXT_PUBLIC_PREV_CONTRACT_ADDRESS so the withdraw page");
  console.log("     shows a 'Previous terminal balance' card and merchants can drain funds");
  console.log("     still held on the old contract (incl. balances that unlock AFTER the");
  console.log("     switch). Clear it once the old contract is fully drained/retired.");
  console.log(
    "  4. Deploy the FiatKitLinkRouter from THIS deployer key (it sets trustedRelayer, a"
  );
  console.log("     super-admin power), passing the multisig so it proposes the handoff:");
  console.log(
    `       INTEGRATOR=${address} SUPER_ADMIN_MULTISIG=${MULTISIG || "0x<safe>"} npx hardhat run scripts/deploy-link-router.ts --network ${network.name}`
  );
  console.log(
    "     then submit the printed Safe batch (acceptSuperAdmin + removeOwner(deployer))."
  );
  console.log("  5. UPGRADE (later): deploy a fresh integrator for NEW orders; leave THIS one");
  console.log("     live so merchants drain their balances from it. No fund migration exists");
  console.log("     or is needed — dormant leftovers are recovered via adminEscheat.");
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
