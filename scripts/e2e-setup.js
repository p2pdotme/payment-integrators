/**
 * Deploys the full stack to the LOCAL node and writes the addresses the relayer's
 * end-to-end tests read. Mirrors a real V4 deployment: a Safe controls the integrator,
 * a merchant registers, the Router is the only contract that may place link orders.
 *
 *   npx hardhat node
 *   npx hardhat run scripts/e2e-setup.js --network localhost
 */
const { ethers } = require("hardhat");
const fs = require("fs");
const path = require("path");

/** Deploys every library MerchantTerminalIntegrator links against. */
async function deployMerchantTerminalLibs() {
  const out = {};
  for (const name of [
    "PaymentLinksLib",
    "MerchantRegistryLib",
    "SettlementLib",
    "MerchantImportLib",
  ]) {
    const F = await ethers.getContractFactory(name);
    const c = await F.deploy();
    await c.waitForDeployment();
    out[name] = await c.getAddress();
  }
  return out;
}

// Where the relayer's e2e suites read their addresses from.
//
// The relayer used to live at ../worker inside this repo. It is its own
// repository now (Railway deploys from a repo root), so the default points at
// a sibling checkout — and `E2E_OUT` overrides it, because "sibling folder with
// this exact name" is an assumption about someone's disk, not a fact.
//
// Resolved from THIS file, not the working directory: hardhat runs scripts from
// the project root, and a relative path silently resolved somewhere else
// depending on where the contracts live.
const OUT =
  process.env.E2E_OUT ||
  path.resolve(__dirname, "..", "..", "payqr-relayer", "test", "e2e-addresses.json");

/**
 * A Safe that needs two of four owners (the last four test wallets), as on mainnet, and
 * a function that lets it make a call: both signatures, one after the other.
 */
async function deploySafe() {
  const owners = (await ethers.getSigners()).slice(-4);
  const safe = await (
    await ethers.getContractFactory("MockSafe")
  ).deploy(
    owners.map((o) => o.address),
    2
  );
  await safe.waitForDeployment();
  let nonce = 0;
  const callAsSafe = async (contract, name, args) => {
    const data = contract.interface.encodeFunctionData(name, args);
    nonce++;
    for (const owner of owners.slice(0, 2)) {
      await (await safe.connect(owner).exec(await contract.getAddress(), data, nonce)).wait();
    }
  };
  return { safe, callAsSafe };
}

async function main() {
  const { chainId } = await ethers.provider.getNetwork();
  if (chainId !== 1337n && chainId !== 31337n) {
    throw new Error(`This is for a local node only, not for chain ${chainId}`);
  }
  const [deployer, merchant, relayer, customer] = await ethers.getSigners();
  const { safe, callAsSafe } = await deploySafe();

  const usdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
  const diamond = await (
    await ethers.getContractFactory("MockDiamond")
  ).deploy(await usdc.getAddress());
  const integrator = await (
    await ethers.getContractFactory("MerchantTerminalIntegrator", {
      libraries: await deployMerchantTerminalLibs(),
    })
  ).deploy(await diamond.getAddress(), await usdc.getAddress(), await safe.getAddress(), []);
  // Not TerminalPriceClient, which production uses: the relayer's tests change prices.
  const client = await (
    await ethers.getContractFactory("SimpleERC721Client")
  ).deploy(await integrator.getAddress(), await usdc.getAddress(), "Saree", "SAREE");

  await diamond.registerIntegrator(await integrator.getAddress(), await integrator.proxyImpl());
  // 1 USDC per unit, so a 3 USDC link is quantity 3.
  await client.setProductPrice(1, ethers.parseUnits("1", 6));
  await usdc.mint(await diamond.getAddress(), ethers.parseUnits("1000000", 6));

  await integrator.connect(merchant).registerMerchant(
    ethers.keccak256(ethers.toUtf8Bytes("enc:ramesh@upi")),
    "Ramesh Sarees",
    "INR",
    // businessSector — required at registration, and a bytes32 rather than a
    // string because the integrator is at the EIP-170 ceiling.
    ethers.encodeBytes32String("Retail")
  );

  // ─── The relayer-free path ────────────────────────────────────────
  //
  // Everything below stands in for infrastructure that already exists on
  // mainnet. Deploying it locally is what lets the worker run UNCHANGED
  // between here and production: only the RPC URLs differ.
  //
  //   EntryPoint            — the same singleton already deployed on Base
  //   SimpleAccountFactory  — the account factory. Both this and a hosted
  //                           provider's derive addresses deterministically, so
  //                           a link's wallet is known before it exists and is
  //                           created lazily on first payment.
  //   VerifyingPaymaster    — sponsorship gated by an off-chain signer, which
  //                           is how a hosted paymaster decides per operation.
  const entryPoint = await (await ethers.getContractFactory("EntryPoint")).deploy();
  await entryPoint.waitForDeployment();

  const accountFactory = await (
    await ethers.getContractFactory("SimpleAccountFactory")
  ).deploy(await entryPoint.getAddress());
  await accountFactory.waitForDeployment();

  // A second factory whose accounts also implement ERC-1271.
  //
  // The reference account can send operations but cannot SIGN — it has no
  // isValidSignature. Hosted accounts, thirdweb's included, implement both,
  // because a smart-account wallet has to be able to sign in to things. The
  // provisioning endpoint depends on that: the merchant signs with the key
  // their login controls, but the address registered as a merchant is the
  // ACCOUNT, so the only way to check is to ask the account. A fixture without
  // 1271 cannot exercise that path at all.
  const account1271Factory = await (
    await ethers.getContractFactory("Account1271Factory")
  ).deploy(await entryPoint.getAddress());
  await account1271Factory.waitForDeployment();

  // Hardhat account #3 signs sponsorship approvals — the hosted paymaster
  // service's role.
  const sponsorSigner = (await ethers.getSigners())[3];
  const paymaster = await (
    await ethers.getContractFactory("VerifyingPaymaster")
  ).deploy(await entryPoint.getAddress(), sponsorSigner.address);
  await paymaster.waitForDeployment();

  // The sponsor funds ITS OWN deposit. This is the money that pays for every
  // payment, and note where it is NOT: no link wallet ever holds a balance.
  await paymaster.deposit({ value: ethers.parseEther("10") });
  await paymaster.addStake(1, { value: ethers.parseEther("1") });

  const router = await (
    await ethers.getContractFactory("LinkRouter")
  ).deploy(await integrator.getAddress(), ethers.ZeroAddress);
  await router.waitForDeployment();

  // What the Safe's first batch does on a real network: THE one on-chain change the
  // whole design needs (the trusted relayer becomes a contract that holds nothing,
  // instead of a funded wallet), and the jobs. The first test wallet is the staff
  // member of the relayer's tests: 2 SUPPORT + 4 MANAGER.
  await callAsSafe(integrator, "setTrustedRelayer", [await router.getAddress()]);
  await callAsSafe(integrator, "setRoles", [deployer.address, 2 + 4]);
  // V4 starts at 5 sales a day, and one test file alone makes more. 25 is what the
  // tests were written for.
  await callAsSafe(integrator, "setDailyLimit", [25]);

  // The old relayer is still funded here only so the legacy suites keep
  // exercising the path they were written for. Nothing on the Router path
  // touches it, and it is what gets deleted at cutover.
  await deployer.sendTransaction({
    to: relayer.address,
    value: ethers.parseEther("1"),
  });

  const out = {
    rpcUrl: "http://127.0.0.1:8545",
    chainId: 1337,
    integrator: await integrator.getAddress(),
    diamond: await diamond.getAddress(),
    client: await client.getAddress(),
    usdc: await usdc.getAddress(),
    merchant: merchant.address,
    relayer: relayer.address,
    customer: customer.address,
    // Hardhat's deterministic account #2 — the relayer in this test.
    relayerKey: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
    // ─── The relayer-free path ───
    router: await router.getAddress(),
    entryPoint: await entryPoint.getAddress(),
    accountFactory: await accountFactory.getAddress(),
    // Same (address, uint256) shape as the reference factory, so the worker
    // addresses it with ACCOUNT_FACTORY_KIND = "simple" and needs no special
    // case for the fixture.
    account1271Factory: await account1271Factory.getAddress(),
    paymaster: await paymaster.getAddress(),
    // Hardhat account #3: signs sponsorship approvals.
    sponsorKey: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
    // Hardhat account #4: submits handleOps, as a bundler's operational key.
    bundlerKey: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
    settlementPeriod: Number(await integrator.settlementPeriod()),
  };

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
}

module.exports = { main };

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
