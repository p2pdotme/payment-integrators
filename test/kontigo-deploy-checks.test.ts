import { expect } from "chai";
import { artifacts, ethers, network } from "hardhat";
import {
  BASE_MAINNET,
  DeployExpectation,
  checkDeployed,
  checkDeployer,
  assertNetwork,
  checkOwnerSafe,
  codeMismatches,
  parseCircles,
  parseFlag,
  parseUsdc,
  pilotCap,
  preflight,
  runMode,
} from "../scripts/kontigo-deploy-checks";

const U = (n: number) => BigInt(n) * 1_000_000n;
const INTEGRATOR = "contracts/integrators/kontigo/KontigoRampIntegrator.sol:KontigoRampIntegrator";
const USER_PROXY = "contracts/base/UserProxy.sol:UserProxy";

/** Runtime code that returns `n` zero bytes, or a first word of 2 (not a boolean). */
const RETURN_ZEROS = (n: number) => `0x60${n.toString(16).padStart(2, "0")}6000f3`;
const RETURN_TWO_THEN_ZEROS = "0x600260005260a06000f3";

describe("KontigoRampIntegrator deploy checks", function () {
  let diamond: any;
  let usdc: any;
  let integ: any;
  let want: DeployExpectation;
  let safe: any;
  let signers: any[];
  let nonce = 0;
  async function asSafe(method: string, ...args: unknown[]) {
    const target = await integ.getAddress();
    const data = integ.interface.encodeFunctionData(method, args);
    nonce++;
    await safe.connect(signers[0]).exec(target, data, nonce);
    return safe.connect(signers[1]).exec(target, data, nonce);
  }
  let rm: any;
  let operator: any;
  let stranger: any;
  let deployTx: string;
  const check = async (w: DeployExpectation = want, preWhitelist = false) =>
    checkDeployed(await integ.getAddress(), w, { chainId: 1337, deployTx, preWhitelist });
  const failuresOf = async (w: DeployExpectation = want, preWhitelist = false) =>
    (await check(w, preWhitelist)).failures.join("\n");
  /** Replaces the Diamond's code, so getIntegratorConfig answers what a real one might.
   *  getReputationManager still answers `rm`: the blacklist has its own test. */
  const diamondAnswers = async (code: string) => {
    const selector = ethers.id("getReputationManager()").slice(2, 10);
    const other = ethers.toBeHex(14 + ethers.dataLength(code), 1).slice(2); // JUMPDEST offset
    const answerRm = "5b73" + (await rm.getAddress()).slice(2) + "5f5260205ff3";
    const dispatch = `0x5f3560e01c63${selector}1460${other}57${code.slice(2)}${answerRm}`;
    await network.provider.send("hardhat_setCode", [await diamond.getAddress(), dispatch]);
  };

  before(function () {
    // Logs must come from the local node in tests, never from a developer's LOGS_RPC.
    delete process.env.LOGS_RPC;
  });

  beforeEach(async function () {
    let owner: any;
    [owner, operator, stranger, ...signers] = await ethers.getSigners();
    const owners = [signers[0].address, signers[1].address];
    safe = await (await ethers.getContractFactory("MockSafe")).deploy(owners, 2);
    usdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
    diamond = await (
      await ethers.getContractFactory("MockDiamond")
    ).deploy(await usdc.getAddress());
    rm = await (await ethers.getContractFactory("MockReputationManager")).deploy();
    await diamond.setReputationManager(await rm.getAddress());
    integ = await (
      await ethers.getContractFactory("KontigoRampIntegrator")
    ).deploy(
      await diamond.getAddress(),
      await usdc.getAddress(),
      owner.address,
      U(2000),
      U(5000),
      U(500000)
    );
    deployTx = integ.deploymentTransaction()!.hash;
    await diamond.registerIntegrator(await integ.getAddress(), await integ.proxyImpl());
    await integ.setCaps(U(5), U(5), U(100000), 1);
    await integ.setOperator(operator.address, true);
    await integ.setCircle(7n, true);
    await integ.transferOwnership(await safe.getAddress());
    await asSafe("acceptOwnership");
    want = {
      diamond: await diamond.getAddress(),
      usdc: await usdc.getAddress(),
      ownerSafe: await safe.getAddress(),
      safeSigners: owners,
      safeThreshold: 2,
      operator: operator.address,
      circles: [7n],
      perTxCeiling: U(2000),
      perUserDayCeiling: U(5000),
      globalDayCeiling: U(500000),
      perTx: U(5),
      perUserDay: U(5),
      globalDay: U(100000),
      buys: 1,
    };
  });

  describe("before any deployment transaction", function () {
    it("requires explicit pilot caps and accepts a lower canary", () => {
      expect(() => pilotCap("PER_TX_CAP_USDC", "", U(2000))).to.throw(/required/);
      expect(() => pilotCap("PER_USER_DAY_CAP_USDC", "", U(5000))).to.throw(/required/);
      expect(() => pilotCap("PER_TX_CAP_USDC", "250", U(2000))).to.throw(/pilot limit/);
      expect(pilotCap("PER_TX_CAP_USDC", "5", U(2000))).to.equal(U(5));
      expect(() => pilotCap("PER_USER_DAY_CAP_USDC", "500", U(5000))).to.throw(/pilot limit/);
      expect(pilotCap("PER_USER_DAY_CAP_USDC", "5", U(5000))).to.equal(U(5));
    });

    it("rejects circle 14 even when the deployed list matches expectations", async () => {
      const wrong = { ...want, circles: [14n] };
      await expect(preflight(wrong, 1337)).to.be.rejectedWith(/circle 7/);
      await asSafe("setCircle", 7n, false);
      await asSafe("setCircle", 14n, true);
      expect(await failuresOf(wrong)).to.match(/circle 7/);
    });

    it("checks pilot mode, currency and payment channel on the deployed contract", async () => {
      await asSafe("finishPilot");
      await asSafe("setMarket", ethers.encodeBytes32String("OTHER"), 50n);
      const rejected = await failuresOf();
      expect(rejected).to.match(/pilot has ended/);
      expect(rejected).to.match(/requires VEN/);
      expect(rejected).to.match(/paymentChannel/);
    });

    it("rejects an RPC for the other network before choosing a run mode", () => {
      expect(() => assertNetwork("base", 84532)).to.throw(/chainId/);
      expect(() => assertNetwork("baseSepolia", 8453)).to.throw(/chainId/);
      expect(() => assertNetwork("other", 8453)).to.throw(/Unsupported/);
      assertNetwork("base", 8453);
      assertNetwork("baseSepolia", 84532);
    });

    it("refuses a wallet without code and a 1-of-2 Safe before handoff and on final checks", async () => {
      const single = await (
        await ethers.getContractFactory("MockSafe")
      ).deploy(want.safeSigners, 1);
      for (const ownerSafe of [stranger.address, await single.getAddress()]) {
        const changed = { ...want, ownerSafe };
        await expect(preflight(changed, 1337)).to.be.rejectedWith(/no code|1-of-2/);
        expect(await failuresOf(changed)).to.match(/no code|1-of-2/);
      }
    });

    it("checks the approved signers and threshold independent of owner ordering", async () => {
      await checkOwnerSafe({ ...want, safeSigners: [...want.safeSigners].reverse() }, 8453);
      for (const changed of [
        { ...want, safeSigners: [signers[0].address, stranger.address] },
        { ...want, safeSigners: [signers[0].address, signers[0].address] },
        { ...want, safeThreshold: 1 },
        { ...want, safeThreshold: 3 },
      ]) {
        await expect(checkOwnerSafe(changed, 8453)).to.be.rejectedWith(/approved Safe/);
        expect(await failuresOf(changed)).to.match(/approved Safe/);
      }
    });

    it("rejects high operating caps even when the deployed values equal the configured ones", async () => {
      const high = { ...want, perTx: U(250), perUserDay: U(500) };
      await asSafe("finishPilot");
      await asSafe("setCaps", high.perTx, high.perUserDay, want.globalDay, 1);
      await expect(preflight(high, 1337)).to.be.rejectedWith(/pilot/);
      expect(await failuresOf(high)).to.match(/pilot/);
    });

    it("checks Sepolia against the provider's addresses", async () => {
      const confirmed = [want.diamond, want.usdc].join(",");
      const test = { ...want, confirmedSepolia: confirmed };
      await expect(preflight(want, 84532)).to.be.rejectedWith(/P2PME_SEPOLIA_DEPLOYMENT/);
      await preflight(test, 84532);
      const other = await (await ethers.getContractFactory("MockUSDC")).deploy();
      await expect(
        preflight({ ...test, usdc: await other.getAddress() }, 84532)
      ).to.be.rejectedWith(/P2PME_SEPOLIA_DEPLOYMENT/);
    });

    it("requires a Diamond that reports a ReputationManager with a readable blacklist", async () => {
      await preflight(want, 1337);
      expect(await failuresOf()).to.equal("");
      const good = await diamond.reputationManager();
      for (const bad of [ethers.ZeroAddress, stranger.address, want.usdc]) {
        await diamond.setReputationManager(bad);
        await expect(preflight(want, 1337)).to.be.rejectedWith(/blacklist/);
        expect(await failuresOf()).to.match(/blacklist/);
      }
      await diamond.setReputationManager(good);
      await diamond.setNoReputationGetter(true);
      await expect(preflight(want, 1337)).to.be.rejectedWith(/blacklist/);
      expect(await failuresOf()).to.match(/blacklist/);
    });

    it("rejects values above the operating limit or immutable ceiling before deployment", () => {
      expect(() => pilotCap("PER_TX_CAP_USDC", "250.000001", U(2000))).to.throw(/pilot limit/);
      expect(() => pilotCap("PER_USER_DAY_CAP_USDC", "500.01", U(5000))).to.throw(/pilot limit/);
      expect(() => pilotCap("PER_TX_CAP_USDC", "10", U(5))).to.throw(/ceiling/);
      expect(() => pilotCap("PER_TX_CAP_USDC", "0", U(10))).to.throw(/> 0/);
    });

    it("refuses a zero, negative, overflowing, hex, empty or repeated circle id, even after a good one", function () {
      const bad = [
        "7,-1",
        "0",
        "7,0",
        (2n ** 256n).toString(),
        "0x07",
        "7,,9",
        "7,",
        "7,7",
        "7,007",
        "",
        " , ",
      ];
      for (const raw of bad) expect(() => parseCircles(raw), raw).to.throw(/CIRCLE_IDS/);
      expect(parseCircles(" 7, 9 ")).to.deep.equal([7n, 9n]);
    });

    it("reads a flag strictly and names it: any spelling of true is on, anything unknown stops", function () {
      for (const yes of ["1", "true", "TRUE", "1 ", " True"])
        expect(parseFlag("DRY_RUN", yes), yes).to.equal(true);
      for (const no of [undefined, "", "0", "false", "FALSE"])
        expect(parseFlag("DRY_RUN", no), String(no)).to.equal(false);
      for (const bad of ["yes", "2", "dry"])
        expect(() => parseFlag("DRY_RUN", bad), bad).to.throw(/DRY_RUN/);
      expect(() => parseFlag("PRE_WHITELIST", "yes")).to.throw(/PRE_WHITELIST/);
    });

    it("runs only an explicit mode: a misspelled or empty variable never deploys", function () {
      const TX = "0x" + "ab".repeat(32);
      expect(runMode({ DRY_RUN: "1" })).to.deep.equal({ mode: "dry" });
      expect(runMode({ DEPLOY: "true" })).to.deep.equal({ mode: "deploy" });
      expect(() => runMode({})).to.throw(/exactly one of DRY_RUN=1 or DEPLOY=1/);
      expect(() => runMode({ CHECK_INTEGRATER: want.operator })).to.throw(/exactly one/);
      expect(() => runMode({ DRY_RUN: "1", DEPLOY: "1" })).to.throw(/exactly one/);
      expect(() => runMode({ CHECK_INTEGRATOR: "", DEPLOY_TX: TX })).to.throw(/not an address/);
      expect(() => runMode({ CHECK_INTEGRATOR: want.operator })).to.throw(/DEPLOY_TX/);
      expect(() =>
        runMode({ CHECK_INTEGRATOR: want.operator, DEPLOY_TX: TX, DEPLOY: "1" })
      ).to.throw(/cannot be combined/);
      expect(() => runMode({ DEPLOY: "1", PRE_WHITELIST: "1" })).to.throw(/only valid with/);
      expect(() => runMode({ DEPLOY: "1", DEPLOY_TX: TX })).to.throw(/only valid with/);
      expect(() =>
        runMode({ CHECK_INTEGRATOR: want.operator, DEPLOY_TX: TX, PRE_WHITELIST: "yes" })
      ).to.throw(/PRE_WHITELIST/);
      expect(
        runMode({ CHECK_INTEGRATOR: ` ${want.operator} `, DEPLOY_TX: TX, PRE_WHITELIST: "1" })
      ).to.deep.equal({ mode: "check", address: want.operator, deployTx: TX, preWhitelist: true });
    });

    it("refuses an amount that does not fit the constructor's uint256", function () {
      expect(() => parseUsdc("GLOBAL_DAY_CEILING_USDC", "9".repeat(90))).to.throw(/uint256/);
      expect(() => parseUsdc("GLOBAL_DAY_CEILING_USDC", "0")).to.throw(/> 0/);
      expect(parseUsdc("GLOBAL_DAY_CEILING_USDC", "500000")).to.equal(U(500000));
    });

    it("on Base mainnet refuses any Diamond or USDC other than P2P.me's", async function () {
      const message = await preflight(want, 8453).then(
        () => "",
        (e: Error) => e.message
      );
      expect(message).to.match(/Diamond .* is not P2P.me's Base Diamond/);
      expect(message).to.match(/canonical Base USDC/);
      expect(BASE_MAINNET.usdc).to.match(/^0x833589/i);
    });

    it("refuses a Diamond address without code", async function () {
      await expect(preflight({ ...want, diamond: want.operator }, 1337)).to.be.rejectedWith(
        /DIAMOND_ADDRESS/
      );
    });

    it("refuses a Diamond that does not answer getIntegratorConfig", async function () {
      await diamond.setConfigReadable(false);
      await expect(preflight(want, 1337)).to.be.rejectedWith(/getIntegratorConfig/);
    });

    it("refuses a Diamond of another revision (4 words, 161 bytes) or with a non-boolean flag", async function () {
      for (const code of [RETURN_ZEROS(128), RETURN_ZEROS(161)]) {
        await diamondAnswers(code);
        await expect(preflight(want, 1337), code).to.be.rejectedWith(/unknown revision/);
      }
      await diamondAnswers(RETURN_TWO_THEN_ZEROS);
      await expect(preflight(want, 1337)).to.be.rejectedWith(/not a boolean/);
    });

    it("requires a per-order cap above the Diamond's live small-order threshold", async function () {
      const VEN = ethers.encodeBytes32String("VEN");
      await diamond.setBuyPrice(VEN, 0n, want.perTx, 0n);
      await expect(preflight(want, 1337)).to.be.rejectedWith(/small-order threshold/);
      expect(await failuresOf()).to.match(/small-order threshold/);
      await diamond.setBuyPrice(VEN, 0n, want.perTx - 1n, 0n);
      await preflight(want, 1337);
      expect(await failuresOf()).to.equal("");
    });

    it("refuses a Diamond that does not answer getSmallOrderThreshold", async function () {
      const other = await (await ethers.getContractFactory("MockKontigoDiamond")).deploy(want.usdc);
      await other.setReputationManager(await rm.getAddress());
      const changed = { ...want, diamond: await other.getAddress() };
      await preflight(changed, 1337);
      for (const fault of [1, 2]) {
        await other.setThresholdFault(fault);
        await expect(preflight(changed, 1337)).to.be.rejectedWith(/getSmallOrderThreshold/);
      }
    });

    it("needs a deployer account to deploy, and none for a dry run", () => {
      expect(() => checkDeployer(undefined, want, false)).to.throw(/DEPLOYER_PRIVATE_KEY/);
      checkDeployer(undefined, want, true);
      checkDeployer(stranger.address, want, false);
    });

    it("refuses an operator that would also be an owner, which the contract rejects after creation", async function () {
      for (const dryRun of [true, false])
        expect(() => checkDeployer(want.operator.toLowerCase(), want, dryRun)).to.throw(
          /OPERATOR_ADDRESS/
        );
      await expect(preflight({ ...want, operator: want.ownerSafe }, 1337)).to.be.rejectedWith(
        /OPERATOR_ADDRESS/
      );
    });

    it("refuses a USDC address without code", async function () {
      await expect(preflight({ ...want, usdc: want.operator }, 1337)).to.be.rejectedWith(/USDC/);
    });

    it("passes a reachable Diamond, unregistered or not, and a 6-decimal USDC", async function () {
      await expect(preflight(want, 1337)).to.not.be.rejected;
      await diamondAnswers(RETURN_ZEROS(160)); // the real Base Diamond for an unknown address
      await expect(preflight(want, 1337)).to.not.be.rejected;
    });
  });

  describe("CHECK_INTEGRATOR compares the whole configuration", function () {
    it("passes when everything matches, warning that the cancel callback is off", async function () {
      const r = await check();
      expect(r.failures).to.deep.equal([]);
      expect(r.warnings.join("\n")).to.match(/cancelCallbackEnabled/);
    });

    it("fails on another USDC or ceiling (at the deployment transaction)", async function () {
      for (const w of [
        { ...want, usdc: want.operator },
        { ...want, globalDayCeiling: U(1) },
      ]) {
        expect(await failuresOf(w)).to.match(/constructor arguments are not this build/);
      }
    });

    it("fails when a cap or an order count differs from the expected one", async function () {
      const text = await failuresOf({ ...want, perTx: U(2000), buys: 0 });
      expect(text).to.match(/perTxCapUsdc/);
      expect(text).to.match(/maxInFlightBuys/);
    });

    it("fails on an extra operator or circle, and passes once they are disabled again", async function () {
      await asSafe("setOperator", stranger.address, true);
      await asSafe("setCircle", 99n, true);
      const text = await failuresOf();
      expect(text).to.match(/operators enabled/);
      expect(text).to.match(/circles enabled/);
      await asSafe("setOperator", stranger.address, false);
      await asSafe("setCircle", 99n, false);
      expect((await check()).failures).to.deep.equal([]);
    });

    it("fails on a verifier: during the pilot only the Safe verifies wallets", async function () {
      await asSafe("setVerifier", stranger.address);
      expect(await failuresOf()).to.match(/verifier is/);
      await asSafe("setVerifier", ethers.ZeroAddress);
      expect(await failuresOf()).to.equal("");
    });

    it("lists the wallets that are verified, and none whose verification was withdrawn", async function () {
      const listed = async () =>
        (await check()).warnings.filter((w) => /wallets already verified/.test(w));
      expect(await listed()).to.deep.equal([]);
      const [a, b, c] = signers.slice(2, 5).map((s) => s.address);
      await asSafe("setVerified", [a, b, c], true);
      await integ.connect(operator).setVerified([b], false);
      const [note, ...others] = await listed();
      expect(others).to.deep.equal([]);
      for (const wallet of [a, c]) expect(note).to.include(wallet.toLowerCase());
      expect(note)
        .to.match(/^2 wallets/)
        .and.not.include(b.toLowerCase());
      expect((await check()).failures).to.deep.equal([]);
    });

    it("fails when the expected operator or circle is not enabled", async function () {
      const text = await failuresOf({ ...want, operator: stranger.address, circles: [7n, 8n] });
      expect(text).to.match(/operators enabled/);
      expect(text).to.match(/circles enabled/);
    });

    it("fails while deposits are paused and passes after the owner resumes them", async function () {
      await integ.connect(operator).setPaused(true);
      expect(await failuresOf()).to.match(/deposits \(BUY\) are paused/);
      await asSafe("setPaused", false);
      expect(await failuresOf()).to.equal("");
    });

    it("fails while the Safe has not accepted ownership, or for another owner", async function () {
      await asSafe("transferOwnership", stranger.address);
      expect(await failuresOf()).to.match(/pendingOwner/);
      expect(await failuresOf({ ...want, ownerSafe: stranger.address })).to.match(/owner is/);
    });

    it("fails when the Diamond routes through the integrator or pins another proxyImpl", async function () {
      await diamond.setUsdcThroughIntegrator(true);
      await diamond.registerIntegrator(await integ.getAddress(), stranger.address);
      const text = await failuresOf();
      expect(text).to.match(/usdcThroughIntegrator/);
      expect(text).to.match(/proxyImpl/);
    });

    it("fails when the Diamond config cannot be read, is another revision or has a non-boolean flag", async function () {
      await diamond.setConfigReadable(false);
      expect(await failuresOf()).to.match(/Diamond config unreadable/);
      await diamondAnswers(RETURN_ZEROS(128));
      expect(await failuresOf()).to.match(/unknown revision/);
      await diamondAnswers(RETURN_TWO_THEN_ZEROS);
      expect(await failuresOf()).to.match(/not a boolean/);
    });

    it("before whitelisting, an unregistered config is a warning only with PRE_WHITELIST", async function () {
      await diamondAnswers(RETURN_ZEROS(160)); // what the real Diamond returns for an unknown integrator
      const pre = await check(want, true);
      expect(pre.failures).to.deep.equal([]);
      expect(pre.warnings.join("\n")).to.match(/isActive = false/);
      expect(pre.warnings.join("\n")).to.match(/no proxyImpl registered/);
      const after = await failuresOf();
      expect(after).to.match(/isActive = false/);
      expect(after).to.match(/proxyImpl/);
    });

    it("on Base mainnet fails P2P.me's addresses that the env replaced", async function () {
      const r = await checkDeployed(await integ.getAddress(), want, {
        chainId: 8453,
        deployTx,
        preWhitelist: false,
      });
      const text = r.failures.join("\n");
      expect(text).to.match(/is not P2P.me's Base Diamond/);
      expect(text).to.match(/canonical Base USDC/);
    });

    it("with PRE_WHITELIST, fails a config that is not all zero: an active one without proxyImpl, or stray words", async function () {
      await diamond.registerIntegrator(await integ.getAddress(), ethers.ZeroAddress);
      expect((await check(want, true)).failures.join("\n")).to.match(/proxyImpl/);
      // [0, 0, 1, 0, proxyImpl]: registered once, then deactivated.
      const impl = (await integ.proxyImpl()).slice(2).toLowerCase();
      await diamondAnswers("0x73" + impl + "608052" + "6001604052" + "60a06000f3");
      expect((await check(want, true)).failures.join("\n")).to.match(/isActive = false/);
      // [0, 0, 1, 7, 0]: inactive, callback on, 7 open orders, no proxyImpl.
      await diamondAnswers("0x60016040526007606052" + "60a06000f3");
      expect((await check(want, true)).failures.join("\n")).to.match(/proxyImpl/);
    });
  });

  describe("the deployed code is this build", function () {
    it("matches, with every immutable as expected, and the proxyImpl is the canonical UserProxy", async function () {
      expect(await failuresOf()).to.not.match(/runtime code|immutable/);
      expect(await codeMismatches(await integ.proxyImpl(), USER_PROXY, {})).to.deep.equal([]);
    });

    it("fails another contract as the UserProxy implementation", async function () {
      expect((await codeMismatches(await usdc.getAddress(), USER_PROXY, {})).join()).to.match(
        /not this build/
      );
    });

    it("fails code of the same length with one byte changed outside the immutables", async function () {
      const code = await ethers.provider.getCode(await integ.getAddress());
      const bytes = ethers.getBytes(code);
      bytes[0] ^= 0xff; // the first opcode is never an immutable slot
      await network.provider.send("hardhat_setCode", [
        await integ.getAddress(),
        ethers.hexlify(bytes),
      ]);
      expect(await failuresOf()).to.match(/runtime code is not this build/);
    });

    it("fails an immutable whose references disagree, or whose value is not the expected one", async function () {
      const info = (await artifacts.getBuildInfo(INTEGRATOR))!;
      const refs = (info.output.contracts as any)[INTEGRATOR.split(":")[0]].KontigoRampIntegrator
        .evm.deployedBytecode.immutableReferences;
      const multi = Object.values(refs).find((r: any) => r.length > 1) as any[];
      const code = ethers.getBytes(await ethers.provider.getCode(await integ.getAddress()));
      code[multi[1].start + 31] ^= 0x01; // only the second reference
      await network.provider.send("hardhat_setCode", [
        await integ.getAddress(),
        ethers.hexlify(code),
      ]);
      const text = await failuresOf();
      expect(text).to.match(/differs between its references/);
      expect(text).to.not.match(/runtime code is not this build/);
    });

    it("fails a deployment whose domain immutables are not the expected ones", async function () {
      const other = await checkDeployed(await integ.getAddress(), want, {
        chainId: 1,
        deployTx,
        preWhitelist: false,
      });
      const text = other.failures.join("\n");
      expect(text).to.match(/immutable _cachedChainId/);
      expect(text).to.match(/immutable _cachedDomainSeparator/);
    });

    it("fails an immutable that has no expected value, so a new one cannot go unchecked", async function () {
      expect((await codeMismatches(await integ.getAddress(), INTEGRATOR, {})).join("\n")).to.match(
        /no expected value for immutable/
      );
    });
  });

  describe("the deployment transaction proves where the code came from", function () {
    it("fails other constructor arguments than the env's (a ceiling, the Diamond)", async function () {
      expect(await failuresOf({ ...want, perTxCeiling: U(3000) })).to.match(
        /constructor arguments are not this build/
      );
    });

    it("fails a DEPLOY_TX that did not create this integrator", async function () {
      const setCaps = await asSafe("setCaps", U(5), U(5), U(100000), 1);
      const r = await checkDeployed(await integ.getAddress(), want, {
        chainId: 1337,
        deployTx: setCaps.hash,
        preWhitelist: false,
      });
      expect(r.failures.join("\n")).to.match(/DEPLOY_TX did not create this integrator/);
      const missing = await checkDeployed(await integ.getAddress(), want, {
        chainId: 1337,
        deployTx: "0x" + "12".repeat(32),
        preWhitelist: false,
      });
      expect(missing.failures.join("\n")).to.match(/DEPLOY_TX did not create this integrator/);
    });

    it("finds no extra operator only because none exists: one enabled in the deployment block's successors is caught", async function () {
      await asSafe("setOperator", stranger.address, true);
      expect(await failuresOf()).to.match(/operators enabled/);
    });
  });
});
