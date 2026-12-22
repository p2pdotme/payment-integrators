import { ethers, network } from "hardhat";
import {
  BASE_MAINNET,
  BASE_USDC,
  DeployExpectation,
  assertNetwork,
  checkOwnerSafe,
  checkDeployed,
  parseCircles,
  parseUsdc,
  pilotCap,
  preflight,
  readConfig,
  runMode,
} from "./kontigo-deploy-checks";

/**
 * Deploy KontigoRampIntegrator (Pago Móvil deposits for Kontigo).
 *
 * Register with `usdcThroughIntegrator = FALSE`: a BUY settles from
 * the Diamond straight to the order's `recipientAddr`, which the contract pins to
 * the user's own wallet. Placement fails while the
 * Diamond reports `usdcThroughIntegrator = true` (RoutesThroughIntegrator).
 *
 * The deployer is the owner while the script configures caps, operator and
 * circles. If OWNER_SAFE is set, ownership is then offered to the Safe
 * (Ownable2Step): the Safe must call `acceptOwnership()` before it is the owner.
 *
 * The dry run and the deploy both refuse, before any transaction: an unknown
 * DRY_RUN value, a zero OWNER_SAFE, a zero operator, a circle id that is not a
 * decimal in [1, 2^256 - 1] or is repeated, a Diamond with no code or that does not
 * answer getIntegratorConfig or getSmallOrderThreshold, a ReputationManager other than
 * the one the Diamond uses, a USDC without code or not 6
 * decimals, a cap above its ceiling, a per-order cap that is not above the live small-order
 * threshold, and, on Base mainnet, a USDC other
 * than the canonical one or a zero ReputationManager. Recheck the Safe policy
 * just before proposing ownership. If this fails, the deployer remains owner.
 *
 * Usage (exactly one mode: DRY_RUN=1, DEPLOY=1 or CHECK_INTEGRATOR; anything else,
 * including a misspelled variable, stops before touching the chain):
 *   DRY_RUN=1 npx hardhat run scripts/deploy-kontigo.ts --network baseSepolia
 *   DEPLOY=1  npx hardhat run scripts/deploy-kontigo.ts --network baseSepolia
 *   DEPLOY=1  npx hardhat run scripts/deploy-kontigo.ts --network base
 *
 * After the Safe has called acceptOwnership(), re-run with CHECK_INTEGRATOR set to
 * the deployed address, DEPLOY_TX set to the deployment transaction (both printed by
 * the summary) and the same settings, FROM THE SAME COMMIT that deployed (code is
 * compared byte for byte, metadata included). Nothing is sent. Integrator reads use one block.
 * The Safe policy is checked against the latest state. It fails unless DEPLOY_TX created this address from this build's
 * creation code with the configured constructor arguments; the runtime code is this
 * build with every immutable as expected (Diamond, USDC, ReputationManager,
 * ceilings, the EIP-712 domain of this chain and address); the UserProxy
 * implementation is the one the constructor created, with the canonical code; the
 * Safe owns the contract, the caps and the open order limit match,
 * placements are enabled, and the enabled operators
 * and circles are exactly the configured ones (rebuilt from the OperatorSet /
 * CircleSet logs since the deployment block, from an endpoint on the same chain that
 * has reached the checked block; set LOGS_RPC if your RPC caps eth_getLogs); and the
 * Diamond's own config for the integrator is active, not routed through the
 * integrator and pinned to this proxyImpl. Before P2P.me whitelists it, add
 * PRE_WHITELIST=1: a Diamond with no entry for it (all zero) is then a warning. Run
 * it again without PRE_WHITELIST after the whitelisting. A disabled cancel callback
 * is always a warning. The deployment must be the script's own (a contract creation
 * from the deployer's wallet), which `npx hardhat verify` on Basescan also proves:
 *   PRE_WHITELIST=1 CHECK_INTEGRATOR=0x... DEPLOY_TX=0x... npx hardhat run scripts/deploy-kontigo.ts --network base
 *   CHECK_INTEGRATOR=0x... DEPLOY_TX=0x... npx hardhat run scripts/deploy-kontigo.ts --network base
 *
 * Env (amounts in whole USDC):
 *   DIAMOND_ADDRESS            required on Base Sepolia; Base mainnet has a preset
 *   USDC_ADDRESS               required on Base Sepolia; Base mainnet has a preset
 *   REPUTATION_MANAGER         required on Base Sepolia (pass the zero address to
 *                              deploy WITHOUT the blacklist check); mainnet preset
 *   OWNER_SAFE                 Kontigo's Safe. REQUIRED on Base mainnet
 *   OWNER_SAFE_SIGNERS        approved signer addresses, comma separated, required with OWNER_SAFE
 *   OWNER_SAFE_THRESHOLD      approved signature threshold, at least 2, required with OWNER_SAFE
 *   P2PME_SEPOLIA_DEPLOYMENT  provider-confirmed Diamond,token,ReputationManager on Sepolia
 *   OPERATOR_ADDRESS           Kontigo's operator wallet (Thirdweb Engine). Required
 *   CIRCLE_IDS                 7 for the VEN internal pilot, Pago Móvil channel 49
 *   PER_TX_CEILING_USDC        immutable. Required
 *   PER_USER_DAY_CEILING_USDC  immutable. Required
 *   GLOBAL_DAY_CEILING_USDC    immutable. Required
 *   PER_TX_CAP_USDC            required, at most 5 or a lower ceiling, and above the
 *                              Diamond's small-order threshold
 *   PER_USER_DAY_CAP_USDC      required, at most 5 or a lower ceiling
 *   GLOBAL_DAY_CAP_USDC        required, at most GLOBAL_DAY_CEILING_USDC
 *   MAX_IN_FLIGHT_BUYS         optional, default 1 (contract maximum 1: one open order per user)
 */

const PRESETS: Record<number, { label: string; diamond?: string; usdc?: string; rm?: string }> = {
  // Same addresses as scripts/deploy-hype-house.ts.
  // Enforced on mainnet: the env cannot change them (kontigo-deploy-checks.ts).
  8453: {
    label: "Base mainnet",
    diamond: BASE_MAINNET.diamond,
    usdc: BASE_MAINNET.usdc,
    rm: BASE_MAINNET.rm,
  },
  // The Diamond and USDC move around on Sepolia; pass them explicitly.
  84532: { label: "Base Sepolia" },
};

function env(name: string): string {
  return (process.env[name] || "").trim();
}

function requireAddress(name: string, value: string): string {
  if (!ethers.isAddress(value)) throw new Error(`${name} missing or not an address: "${value}"`);
  return ethers.getAddress(value);
}

function usdcAmount(name: string): bigint {
  return parseUsdc(name, env(name));
}

async function main() {
  const chainId = Number(await ethers.provider.send("eth_chainId", []));
  assertNetwork(network.name, chainId);
  const preset = PRESETS[chainId];
  if (!preset) throw new Error(`Unsupported chainId ${chainId} - expected 8453 or 84532`);
  const mainnet = chainId === 8453;
  const run = runMode(process.env);
  const DRY_RUN = run.mode === "dry";
  console.log(`Network: ${preset.label} (${chainId})${DRY_RUN ? "  ** DRY RUN **" : ""}`);

  const diamondAddr = requireAddress(
    "DIAMOND_ADDRESS",
    env("DIAMOND_ADDRESS") || preset.diamond || ""
  );
  const usdcAddr = requireAddress("USDC_ADDRESS", env("USDC_ADDRESS") || preset.usdc || "");
  // Required rather than defaulted to zero: silently deploying without the
  // blacklist check because an env var was unset is how it would go missing.
  const rmAddr = requireAddress("REPUTATION_MANAGER", env("REPUTATION_MANAGER") || preset.rm || "");
  const operatorAddr = requireAddress("OPERATOR_ADDRESS", env("OPERATOR_ADDRESS"));
  if (operatorAddr === ethers.ZeroAddress) throw new Error("OPERATOR_ADDRESS is the zero address");
  const ownerSafe = env("OWNER_SAFE") ? requireAddress("OWNER_SAFE", env("OWNER_SAFE")) : "";
  if (ownerSafe === ethers.ZeroAddress) throw new Error("OWNER_SAFE is the zero address");
  if (mainnet && !ownerSafe) throw new Error("OWNER_SAFE is required on Base mainnet");

  const circles = parseCircles(env("CIRCLE_IDS"));

  const perTxCeiling = usdcAmount("PER_TX_CEILING_USDC");
  const perUserDayCeiling = usdcAmount("PER_USER_DAY_CEILING_USDC");
  const globalDayCeiling = usdcAmount("GLOBAL_DAY_CEILING_USDC");
  const perTx = pilotCap("PER_TX_CAP_USDC", env("PER_TX_CAP_USDC"), perTxCeiling);
  const perUserDay = pilotCap(
    "PER_USER_DAY_CAP_USDC",
    env("PER_USER_DAY_CAP_USDC"),
    perUserDayCeiling
  );
  const globalDay = usdcAmount("GLOBAL_DAY_CAP_USDC");
  const buys = Number(env("MAX_IN_FLIGHT_BUYS") || "1");
  if (perTx > perTxCeiling || perUserDay > perUserDayCeiling || globalDay > globalDayCeiling) {
    throw new Error("A cap is above its ceiling");
  }
  if (perTx > perUserDay) throw new Error("PER_TX_CAP_USDC is above PER_USER_DAY_CAP_USDC");
  if (buys !== 1) throw new Error("MAX_IN_FLIGHT_BUYS must be 1");

  const want: DeployExpectation = {
    diamond: diamondAddr,
    usdc: usdcAddr,
    reputationManager: rmAddr,
    ownerSafe,
    safeSigners: env("OWNER_SAFE_SIGNERS")
      .split(",")
      .map((a) => a.trim()),
    safeThreshold: Number(env("OWNER_SAFE_THRESHOLD")),
    confirmedSepolia: env("P2PME_SEPOLIA_DEPLOYMENT") || undefined,
    operator: operatorAddr,
    circles,
    perTxCeiling,
    perUserDayCeiling,
    globalDayCeiling,
    perTx,
    perUserDay,
    globalDay,
    buys,
  };

  if (run.mode === "check") {
    const address = run.address;
    const { failures, warnings } = await checkDeployed(address, want, {
      chainId,
      deployTx: run.deployTx,
      preWhitelist: run.preWhitelist,
    });
    console.log(`Integrator: ${address}`);
    for (const w of warnings) console.log(`WARNING: ${w}`);
    if (failures.length) throw new Error("CHECK FAILED:\n  - " + failures.join("\n  - "));
    console.log("CHECK OK: this build, owned by the Safe, and every value matches the env.");
    return;
  }

  await preflight(want, chainId);

  const [deployer] = await ethers.getSigners();
  const deployerAddr = await deployer.getAddress();
  const ctorArgs = [
    diamondAddr,
    usdcAddr,
    rmAddr,
    deployerAddr,
    perTxCeiling,
    perUserDayCeiling,
    globalDayCeiling,
  ] as const;

  console.log("Deployer (initial owner):", deployerAddr);
  console.log("Diamond:                 ", diamondAddr);
  console.log("USDC:                    ", usdcAddr);
  console.log(
    "ReputationManager:       ",
    rmAddr === ethers.ZeroAddress ? `${rmAddr}  ** BLACKLIST CHECK DISABLED **` : rmAddr
  );
  console.log("Operator:                ", operatorAddr);
  console.log("Owner Safe:              ", ownerSafe || "(none: the deployer stays owner)");
  console.log("Circles:                 ", circles.join(", "));
  console.log(
    `Ceilings (USDC):          perTx ${ethers.formatUnits(perTxCeiling, 6)}, perUserDay ` +
      `${ethers.formatUnits(perUserDayCeiling, 6)}, globalDay ${ethers.formatUnits(globalDayCeiling, 6)}`
  );
  console.log(
    `Caps (USDC):              perTx ${ethers.formatUnits(perTx, 6)}, perUserDay ` +
      `${ethers.formatUnits(perUserDay, 6)}, globalDay ${ethers.formatUnits(globalDay, 6)}, ` +
      `buys ${buys}`
  );

  // Prove the blacklist read decodes on the real chain before anything relies on it.
  if (rmAddr !== ethers.ZeroAddress) {
    const rm = new ethers.Contract(
      rmAddr,
      ["function rmusers(address) view returns (uint256,uint256,bool)"],
      ethers.provider
    );
    const probe = await rm.rmusers(deployerAddr);
    if (probe.length !== 3 || typeof probe[2] !== "boolean") {
      throw new Error(
        "ReputationManager.rmusers() did not decode as (uint256,uint256,bool). ABORT."
      );
    }
    console.log(`Blacklist decode OK: rmusers(deployer) -> isBlacklisted=${probe[2]}`);
  }

  console.log(
    "Preflight OK: Diamond config and small-order threshold readable, USDC has 6 decimals."
  );

  if (DRY_RUN) {
    console.log("\nDRY RUN - nothing deployed.");
    return;
  }

  console.log("\nDeploying KontigoRampIntegrator...");
  const Factory = await ethers.getContractFactory("KontigoRampIntegrator");
  const integrator = await Factory.deploy(...ctorArgs);
  const address = await integrator.getAddress();
  // Before anything else can fail: running DEPLOY=1 again would create a second contract.
  console.log(`Integrator:               ${address}`);
  console.log(`Deploy transaction:       ${integrator.deploymentTransaction()?.hash}`);
  console.log("If a later step fails, check this address before deploying again.");
  const deployReceipt = await integrator.deploymentTransaction()?.wait(3);
  const code = await ethers.provider.getCode(address);
  if (code === "0x") throw new Error(`No code at ${address}`);

  // The immutables are unfixable after deploy: assert them before anyone relies on them.
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  if (!same(await integrator.diamond(), diamondAddr)) throw new Error("diamond() mismatch. ABORT.");
  if (!same(await integrator.usdc(), usdcAddr)) throw new Error("usdc() mismatch. ABORT.");
  if (!same(await integrator.reputationManager(), rmAddr)) throw new Error("rm mismatch. ABORT.");
  if ((await integrator.perTxCeiling()) !== perTxCeiling) throw new Error("perTxCeiling mismatch");
  if ((await integrator.perUserDayCeiling()) !== perUserDayCeiling)
    throw new Error("ceiling mismatch");
  if ((await integrator.globalDayCeiling()) !== globalDayCeiling)
    throw new Error("ceiling mismatch");

  console.log("Configuring caps, operator and circles...");
  await (await integrator.setCaps(perTx, perUserDay, globalDay, buys)).wait(3);
  await (await integrator.setOperator(operatorAddr, true)).wait(3);
  for (const c of circles) await (await integrator.setCircle(c, true)).wait(3);
  if (ownerSafe) {
    await checkOwnerSafe(want, chainId);
    await (await integrator.transferOwnership(ownerSafe)).wait(3);
    if (!same(await integrator.pendingOwner(), ownerSafe)) throw new Error("pendingOwner mismatch");
  }

  const proxyImpl = await integrator.proxyImpl();
  const bytecodeHash = ethers.keccak256(code);

  console.log("\n=== Deployment Summary ===");
  console.log(`Integrator:            ${address}`);
  console.log(`Deploy block:          ${deployReceipt?.blockNumber ?? "(unknown)"}`);
  console.log(`Deploy transaction:    ${deployReceipt?.hash ?? "(unknown)"}`);
  console.log(`proxyImpl (pinned):    ${proxyImpl}`);
  console.log(`Owner:                 ${await integrator.owner()}`);
  console.log(`Pending owner:         ${ownerSafe ? await integrator.pendingOwner() : "-"}`);
  console.log(`Operator enabled:      ${await integrator.operator(operatorAddr)}`);
  console.log(`Runtime bytecode hash: ${bytecodeHash}`);
  console.log("\nNext steps:");
  if (!same(usdcAddr, BASE_USDC)) {
    console.log(
      `  0. USDC is not Base mainnet canonical (${BASE_USDC}): right for a testnet only.`
    );
  }
  console.log(`  1. npx hardhat verify --network ${network.name} ${address} \\`);
  console.log(`       ${ctorArgs.map((a) => a.toString()).join(" ")}`);
  if (ownerSafe) {
    console.log(`  2. From the Safe ${ownerSafe}: call acceptOwnership() on ${address}.`);
    console.log(
      `     Then confirm (read-only, same env, same commit): PRE_WHITELIST=1 ` +
        `CHECK_INTEGRATOR=${address} DEPLOY_TX=${deployReceipt?.hash ?? "<deploy tx>"}`
    );
    console.log("     and once P2P.me has whitelisted it, the same without PRE_WHITELIST.");
  }
  console.log("  3. File the whitelist request (docs/WHITELISTING.md):");
  console.log(`       network                = ${network.name}`);
  console.log(`       integrator             = ${address}`);
  console.log(`       proxyImpl              = ${proxyImpl}`);
  console.log("       usdcThroughIntegrator  = FALSE   <-- must be false");
  console.log(
    "       cancelCallbackEnabled  = TRUE    <-- requested; reconcile() covers it if off"
  );
  console.log(`       circleIds              = ${circles.join(", ")}`);
  console.log(`       bytecodeHash           = ${bytecodeHash}`);
  const cfg = await readConfig(diamondAddr, address).catch(() => null);
  if (cfg) {
    console.log("\n  Registration as the Diamond sees it now (all false until whitelisted):");
    console.log(`       isActive               = ${cfg.isActive}`);
    console.log(`       usdcThroughIntegrator  = ${cfg.usdcThroughIntegrator}  (must end FALSE)`);
    console.log(
      `       cancelCallbackEnabled  = ${cfg.cancelCallbackEnabled ?? "(not in this revision)"}`
    );
  }
  console.log("  4. Users must be attested before their first order: setVerified([user], true)");
  console.log("     Only the Safe can add internal wallets after KYC during the pilot.");
  console.log("     Pilot market is VEN, circle 7, Pago Móvil channel 49.");
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
