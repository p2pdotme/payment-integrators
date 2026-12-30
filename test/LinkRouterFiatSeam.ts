import { expect } from "chai";
import { ethers } from "hardhat";
import { SignerWithAddress } from "@nomicfoundation/hardhat-ethers/signers";
import { deployRouter, deployTerminal, linkIdOf } from "./helpers/merchantTerminal";

/**
 * Business sector, required at registration.
 *
 * bytes32 rather than string: the integrator sits on the EIP-170 ceiling and a
 * dynamic string cost ~550 bytes across the storage write, the generated
 * `merchants` getter and the event. 31 characters covers every real label.
 */
const SECTOR = ethers.encodeBytes32String("Retail");

/**
 * THE SEAM BETWEEN LINK PAYMENTS AND FIAT WITHDRAWALS.
 *
 * WHY THIS FILE EXISTS
 * Round-4 review, N1. The integrator has ONE `trustedRelayer` slot. It used to stand
 * for two unrelated things: the link path, which needs it to be a CONTRACT (the
 * Router), and a third caller of `deliverFiatPayout`, after the merchant and any
 * owner. Giving the slot to the Router therefore took it away from whoever delivered
 * payouts. No suite could see that: those with payouts had no Router, and those with a
 * Router had no payouts. So this fixture deliberately does BOTH in one deployment.
 *
 * WHAT HOLDS NOW (V4)
 *   • `trustedRelayer` is for the link path and nothing else: place, mark paid, cancel
 *     and dispute a link order.
 *   • `deliverFiatPayout` is for the merchant and nobody else, not even the Safe.
 *     Whoever calls it says where the merchant's money goes.
 *   • `sweepStrandedBuy` knows no relayer either: anyone may call it while the whole
 *     sale is on the merchant's proxy, otherwise only the merchant or the Safe.
 *
 * Test 3 is the one that closes N1. The rest are the regression fence around it.
 */
describe("LinkRouter — the fiat-withdrawal seam (round-4 N1)", function () {
  let owner: SignerWithAddress;
  let merchant1: SignerWithAddress;
  let agent1: SignerWithAddress; // the link wallet (holds nothing)
  let customer: SignerWithAddress;
  let attacker: SignerWithAddress;

  let mockUsdc: any;
  let mockDiamond: any;
  let integrator: any;
  let router: any;
  let erc721Client: any;

  const USDC = (n: number) => ethers.parseUnits(n.toString(), 6);
  const UNIT_PRICE = USDC(10);
  const PRODUCT_ID = 1;
  const INR = ethers.encodeBytes32String("INR");
  const enc = (l: string) => ethers.keccak256(ethers.toUtf8Bytes("enc-payout:" + l));
  const PK = "04" + "ab".repeat(64);
  const CONFIG = ethers.hexlify(ethers.toUtf8Bytes("cfg"));

  let SETTLEMENT: number;
  const SALT = ethers.id("salt-1");
  let LINK: string;

  beforeEach(async function () {
    [, merchant1, agent1, customer, attacker] = await ethers.getSigners();

    mockUsdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
    mockDiamond = await (
      await ethers.getContractFactory("MockDiamond")
    ).deploy(await mockUsdc.getAddress());

    // `owner` is the Safe here: the one address with every power (V4).
    ({ integrator, safe: owner } = await deployTerminal(
      await mockDiamond.getAddress(),
      await mockUsdc.getAddress()
    ));
    SETTLEMENT = Number(await integrator.settlementPeriod());

    erc721Client = await (
      await ethers.getContractFactory("SimpleERC721Client")
    ).deploy(await integrator.getAddress(), await mockUsdc.getAddress(), "Item", "ITEM");

    await mockDiamond.registerIntegrator(
      await integrator.getAddress(),
      await integrator.proxyImpl()
    );
    await erc721Client.setProductPrice(PRODUCT_ID, UNIT_PRICE);
    await mockUsdc.mint(await mockDiamond.getAddress(), USDC(100000));

    await integrator.connect(merchant1).registerMerchant(enc("m1"), "Ramesh Sarees", "INR", SECTOR);

    router = await deployRouter(await integrator.getAddress());

    // THE WIRING UNDER TEST. Every test below runs with the Router holding the
    // slot — which is the production configuration, and the thing that made N1
    // invisible everywhere else.
    await integrator.setTrustedRelayer(await router.getAddress());

    LINK = linkIdOf(merchant1.address, SALT);
  });

  // ─── Helpers ──────────────────────────────────────────────────────

  async function increaseTime(seconds: number) {
    await ethers.provider.send("evm_increaseTime", [seconds]);
    await ethers.provider.send("evm_mine", []);
  }

  /** Settles a BUY so the merchant has an unlocked balance to withdraw. */
  async function depositFor(merchant: SignerWithAddress, quantity = 3): Promise<void> {
    const tx = await integrator
      .connect(merchant)
      .userPlaceOrder(await erc721Client.getAddress(), PRODUCT_ID, quantity, INR, 1, "");
    await tx.wait();
    const events = await integrator.queryFilter(integrator.filters.OrderPlaced());
    await mockDiamond.simulateOrderComplete(events[events.length - 1].args.orderId);
  }

  /** Places a fiat withdrawal and returns its orderId, LP already accepted. */
  async function pendingWithdrawal(amount = USDC(20)): Promise<bigint> {
    const tx = await integrator.connect(merchant1).withdrawFiat(amount, 1, PK, "");
    const rcpt = await tx.wait();
    const ev = rcpt.logs
      .map((l: any) => {
        try {
          return integrator.interface.parseLog(l);
        } catch {
          return null;
        }
      })
      .find((l: any) => l?.name === "WithdrawalFiat");
    const orderId = ev.args.orderId;
    await mockDiamond.acceptSellOrder(orderId, "lpPubkey");
    return orderId;
  }

  // ─── The seam ─────────────────────────────────────────────────────

  it("1. the Router really does hold the slot (the premise of everything below)", async function () {
    expect(await integrator.trustedRelayer()).to.equal(await router.getAddress());
  });

  it("2. the Router cannot deliver a payout — it has no such function", async function () {
    // Not a policy choice: the ABI has no entry for it. It is asserted here so
    // that ADDING such a function to the Router becomes a deliberate, visible act
    // rather than a quiet widening of its surface.
    expect(router.interface.hasFunction("deliverFiatPayout")).to.equal(false);
    expect(router.interface.hasFunction("sweepStrandedBuy")).to.equal(false);

    // And the surface as a whole is still only the link path.
    const fns = router.interface.fragments
      .filter((f: any) => f.type === "function")
      .map((f: any) => f.name)
      .sort();
    expect(fns).to.deep.equal([
      // The customer's appeal on a link order's dispute (p2p.me's dispute
      // ladder) — customer-signed per appeal number, and also only reaching the
      // Diamond through the merchant's proxy.
      "appeal",
      "appealDigest",
      "appealsFiled",
      "cancel",
      "cancelDigest",
      // The customer's dispute on a link order — also customer-signed, and
      // also only reaching the Diamond through the merchant's proxy.
      "dispute",
      "disputeDigest",
      "eip712Domain",
      "integrator",
      "linkAgent",
      "markPaid",
      "markPaidDigest",
      "orderCustomer",
      "orders",
      "place",
      // V4: the previous version's Router, read for the wallets of its links.
      "previousRouter",
      "registerAgent",
    ]);
  });

  it("3. N1: with the Router wired, the MERCHANT can still deliver their own payout", async function () {
    // THE TEST THAT CLOSES N1. Wiring the Router was believed to break fiat
    // withdrawals. It does not: the merchant delivers their own payout, and the
    // relayer slot plays no part in it.
    await depositFor(merchant1); // 30 USDC
    await increaseTime(SETTLEMENT + 3600);

    const orderId = await pendingWithdrawal(USDC(20));

    await expect(integrator.connect(merchant1).deliverFiatPayout(orderId, "encUpi"))
      .to.emit(integrator, "WithdrawalUpiDelivered")
      .withArgs(orderId, USDC(20));

    // And it settles all the way through, so this is a real withdrawal rather
    // than a call that merely did not revert.
    await mockDiamond.completeSellOrder(orderId);
    const next = () => integrator.connect(merchant1).withdrawFiat(USDC(10), 1, PK, "");
    await expect(next()).to.be.revertedWithCustomError(integrator, "WithdrawalInFlight");
    await expect(integrator.finalizeWithdrawal(orderId))
      .to.emit(integrator, "WithdrawalFinalized")
      .withArgs(merchant1.address, orderId, 0); // p2p.me took all 20, so nothing comes back
    const w = await integrator.withdrawals(orderId);
    expect(w.settled).to.equal(true);
    expect(w.slotFreed).to.equal(true);

    // The merchant still has the other 10, free, and the contract holds exactly those.
    const [pending, available] = await integrator.getMerchantBalance(merchant1.address);
    expect(pending).to.equal(0);
    expect(available).to.equal(USDC(10));
    expect(await integrator.totalOwed()).to.equal(USDC(10));
    expect(await mockUsdc.balanceOf(await integrator.getAddress())).to.equal(USDC(10));
    expect(await mockUsdc.balanceOf(await integrator.proxyAddress(merchant1.address))).to.equal(0);

    // And the next payout, refused a moment ago, can start.
    await expect(next())
      .to.emit(integrator, "WithdrawalFiat")
      .withArgs(merchant1.address, orderId + 1n, INR, USDC(10));
  });

  it("4. nobody else can deliver it, not even the Safe; an undelivered payout is aborted instead", async function () {
    // V4: only the merchant sends their own payout details. If they never do, a
    // FINANCE person ends the withdrawal and the money goes back to the merchant.
    await depositFor(merchant1);
    await increaseTime(SETTLEMENT + 3600);
    const orderId = await pendingWithdrawal();
    const total = async () => {
      const b = await integrator.getMerchantBalance(merchant1.address);
      return b[0] + b[1];
    };
    const before = await total();

    await expect(
      integrator.connect(owner).deliverFiatPayout(orderId, "encUpi")
    ).to.be.revertedWithCustomError(integrator, "OnlyMerchant");

    await mockDiamond.cancelSellOrder(orderId);
    await integrator.freezeMerchant(merchant1.address);
    await integrator.adminAbortWithdrawal(orderId);
    expect((await total()) - before).to.equal(USDC(20));
  });

  it("5. a stranger still cannot deliver — the griefing guard survives the rewiring", async function () {
    // AUDIT-MED on the integrator: `encPayout` is the payload the LP decrypts,
    // so a permissionless deliver would let an attacker front-run the merchant
    // with a bogus payload and brick the fiat channel. Taking the relayer out of
    // it must not have relaxed that.
    await depositFor(merchant1);
    await increaseTime(SETTLEMENT + 3600);
    const orderId = await pendingWithdrawal();

    await expect(
      integrator.connect(attacker).deliverFiatPayout(orderId, "evil")
    ).to.be.revertedWithCustomError(integrator, "OnlyMerchant");
  });

  it("6. link payments and a fiat withdrawal coexist in ONE deployment", async function () {
    // The seam itself. Both halves of the contract exercised against the same
    // wiring, in the order production would see them — which is precisely the
    // combination no pre-existing suite ran.
    await depositFor(merchant1);
    await increaseTime(SETTLEMENT + 3600);

    // The link half.
    await integrator.connect(merchant1).createLink(SALT, UNIT_PRICE, INR, 0, 5, CONFIG);
    await router.connect(merchant1).registerAgent(LINK, agent1.address);
    await expect(
      router
        .connect(agent1)
        .place(LINK, await erc721Client.getAddress(), PRODUCT_ID, 1, INR, 1, PK, customer.address)
    ).to.emit(router, "OrderPlaced");

    // The fiat half, same deployment, still works.
    const orderId = await pendingWithdrawal(USDC(20));
    await expect(integrator.connect(merchant1).deliverFiatPayout(orderId, "encUpi")).to.emit(
      integrator,
      "WithdrawalUpiDelivered"
    );
  });

  it("7. linkOrdersEnabled is the rollback lever, and it leaves the fiat path alone", async function () {
    // To stop link orders, use this switch and leave `setTrustedRelayer` alone:
    // clearing that would also stop customers from marking an order in flight as
    // paid. This pins down that payouts do not notice the switch.
    await depositFor(merchant1);
    await increaseTime(SETTLEMENT + 3600);

    await integrator.connect(merchant1).createLink(SALT, UNIT_PRICE, INR, 0, 5, CONFIG);
    await router.connect(merchant1).registerAgent(LINK, agent1.address);

    await integrator.setLinkOrdersEnabled(false);

    // Link orders stop.
    await expect(
      router
        .connect(agent1)
        .place(LINK, await erc721Client.getAddress(), PRODUCT_ID, 1, INR, 1, PK, customer.address)
    ).to.be.revertedWithCustomError(integrator, "LinkOrdersDisabled");

    // Fiat withdrawals do not.
    const orderId = await pendingWithdrawal();
    await expect(integrator.connect(merchant1).deliverFiatPayout(orderId, "encUpi")).to.emit(
      integrator,
      "WithdrawalUpiDelivered"
    );
  });
});
