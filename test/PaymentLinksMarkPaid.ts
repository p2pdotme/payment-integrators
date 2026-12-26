import { expect } from "chai";
import { ethers } from "hardhat";
import { SignerWithAddress } from "@nomicfoundation/hardhat-ethers/signers";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { deployTerminal, linkIdOf, startEachTestInTheMorning } from "./helpers/merchantTerminal";

/**
 * Business sector, required at registration.
 *
 * bytes32 rather than string: the integrator sits on the EIP-170 ceiling and a
 * dynamic string cost ~550 bytes across the storage write, the generated
 * `merchants` getter and the event. 31 characters covers every real label.
 */
const SECTOR = ethers.encodeBytes32String("Retail");

/**
 * Reaching PAID on a link order.
 *
 * THE BUG THIS SUITE EXISTS FOR
 * The Diamond authorises `paidBuyOrder` against `order.user`. Link orders used
 * to place with the MERCHANT as `order.user`, and the merchant is absent by
 * construction — so nothing could ever advance the order. The customer paid
 * fiat, the order sat until TTL, and the merchant was never credited.
 *
 * Nothing caught it because MockDiamond implemented neither `paidBuyOrder` nor
 * `cancelOrder`: the settlement tests jumped straight to `simulateOrderComplete`
 * and skipped the entire fiat leg. MockDiamond now enforces the real
 * `order.user` gate, so this suite fails against the old design.
 *
 * The fix places link orders with the merchant's PROXY as `order.user`, which
 * this contract can drive through `UserProxy.execute`.
 */
describe("MerchantTerminalIntegrator — payment links reach PAID", function () {
  startEachTestInTheMorning();

  let owner: SignerWithAddress;
  let merchant1: SignerWithAddress;
  let merchant2: SignerWithAddress;
  let relayer: SignerWithAddress;
  let attacker: SignerWithAddress;

  let mockUsdc: any;
  let mockDiamond: any;
  let integrator: any;
  let erc721Client: any;

  const USDC = (n: number) => ethers.parseUnits(n.toString(), 6);
  const UNIT_PRICE = USDC(10);
  const PRODUCT_ID = 1;
  const INR = ethers.encodeBytes32String("INR");
  const enc = (l: string) => ethers.keccak256(ethers.toUtf8Bytes("enc-payout:" + l));
  const PK = "04" + "ab".repeat(64);
  const CONFIG = ethers.hexlify(ethers.toUtf8Bytes("cfg"));

  const SALT = ethers.id("salt-1");
  const SALT2 = ethers.id("salt-2");
  let LINK: string;
  let LINK2: string;

  const selectorOf = (sig: string) => ethers.id(sig).slice(0, 10);

  /** Asserts the inner revert of a call the proxy wrapped in CallFailed(bytes). */
  async function expectCallFailedWith(txPromise: Promise<any>, errorSig: string) {
    const proxyArtifact = await ethers.getContractFactory("UserProxy");
    await expect(txPromise)
      .to.be.revertedWithCustomError(proxyArtifact, "CallFailed")
      .withArgs(selectorOf(errorSig));
  }

  beforeEach(async function () {
    [, merchant1, merchant2, relayer, attacker] = await ethers.getSigners();

    mockUsdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
    mockDiamond = await (
      await ethers.getContractFactory("MockDiamond")
    ).deploy(await mockUsdc.getAddress());

    // `owner` is the Safe here: the one address with every power (V4).
    ({ integrator, safe: owner } = await deployTerminal(
      await mockDiamond.getAddress(),
      await mockUsdc.getAddress()
    ));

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
    await integrator.connect(merchant2).registerMerchant(enc("m2"), "Other Shop", "INR", SECTOR);
    await integrator.setTrustedRelayer(relayer.address);

    LINK = linkIdOf(merchant1.address, SALT);
    LINK2 = linkIdOf(merchant1.address, SALT2);
  });

  const mkLink = (salt: string, qty: number, maxUses = 1, as = merchant1) =>
    integrator.connect(as).createLink(salt, UNIT_PRICE * BigInt(qty), INR, 0, maxUses, CONFIG);

  const mkVariableLink = (salt: string, maxUses = 0, as = merchant1) =>
    integrator.connect(as).createLink(salt, 0, INR, 0, maxUses, CONFIG);

  const payLink = (id: string, qty: number) =>
    integrator
      .connect(relayer)
      .relayerPlaceOrder(id, erc721Client.target, PRODUCT_ID, qty, INR, 0, PK);

  /** An LP takes the order. On the real Diamond nothing can reach PAID until
   *  this has happened — there is no one to have sent fiat to before it. */
  const accept = (orderId: bigint) => mockDiamond.simulateOrderAccepted(orderId);

  async function lastOrderId(): Promise<bigint> {
    const evs = await integrator.queryFilter(integrator.filters.LinkOrderPlaced());
    return evs[evs.length - 1].args[1];
  }

  // ─── The blocker ──────────────────────────────────────────────────

  describe("order.user", function () {
    it("is the merchant's PROXY, not the merchant — otherwise nobody could ever mark it paid", async function () {
      await mkLink(SALT, 1);
      await payLink(LINK, 1);
      const orderId = await lastOrderId();

      const stored = await mockDiamond.orders(orderId);
      const proxy = await integrator.proxyAddress(merchant1.address);

      expect(stored.user).to.equal(proxy);
      expect(stored.user).to.not.equal(merchant1.address);
      // recipientAddr is the proxy too — that part was always true.
      expect(stored.recipientAddr).to.equal(proxy);
    });

    it("stays the MERCHANT for a POS sale, so the shipped widget keeps working", async function () {
      await integrator
        .connect(merchant1)
        .userPlaceOrder(erc721Client.target, PRODUCT_ID, 1, INR, 0, PK);

      const evs = await integrator.queryFilter(integrator.filters.OrderPlaced());
      const orderId = evs[evs.length - 1].args[0];
      const stored = await mockDiamond.orders(orderId);

      expect(stored.user).to.equal(merchant1.address);
      // The merchant's own signer can therefore still mark it paid directly,
      // once an LP has accepted it.
      await accept(orderId);
      await expect(mockDiamond.connect(merchant1).paidBuyOrder(orderId)).to.not.be.reverted;
    });

    it("the relayer calling the Diamond directly is refused — this is the bug, reproduced", async function () {
      await mkLink(SALT, 1);
      await payLink(LINK, 1);
      const orderId = await lastOrderId();

      // Exactly what the relayer's relayTx.ts used to forward: paidBuyOrder signed
      // by the relayer EOA. The Diamond wants order.user and gets the relayer.
      await expect(
        mockDiamond.connect(relayer).paidBuyOrder(orderId)
      ).to.be.revertedWithCustomError(mockDiamond, "NotAuthorized");

      // Nor can anyone else who is merely adjacent to the order.
      await expect(
        mockDiamond.connect(merchant1).paidBuyOrder(orderId)
      ).to.be.revertedWithCustomError(mockDiamond, "NotAuthorized");
      await expect(
        mockDiamond.connect(attacker).paidBuyOrder(orderId)
      ).to.be.revertedWithCustomError(mockDiamond, "NotAuthorized");
    });
  });

  describe("relayerMarkPaid", function () {
    it("advances a link order to PAID, and the merchant is credited on completion", async function () {
      await mkLink(SALT, 1);
      await payLink(LINK, 1);
      const orderId = await lastOrderId();
      await accept(orderId);

      await expect(integrator.connect(relayer).relayerMarkPaid(LINK, orderId))
        .to.emit(integrator, "LinkOrderPaid")
        .withArgs(LINK, orderId);

      expect((await mockDiamond.orders(orderId)).paid).to.equal(true);

      // The LP then settles. This is the step that was unreachable before.
      await mockDiamond.simulateOrderComplete(orderId);
      const bal = await integrator.getMerchantBalance(merchant1.address);
      expect(bal.totalDeposited).to.equal(UNIT_PRICE);
    });

    it("is relayer-only", async function () {
      await mkLink(SALT, 1);
      await payLink(LINK, 1);
      const orderId = await lastOrderId();

      for (const who of [merchant1, attacker, owner]) {
        await expect(
          integrator.connect(who).relayerMarkPaid(LINK, orderId)
        ).to.be.revertedWithCustomError(integrator, "OnlyTrustedRelayer");
      }
    });

    it("refuses an order that did not come from the link it names", async function () {
      await mkLink(SALT, 1);
      await mkLink(SALT2, 1);
      await payLink(LINK, 1);
      const orderId = await lastOrderId();

      await expect(
        integrator.connect(relayer).relayerMarkPaid(LINK2, orderId)
      ).to.be.revertedWithCustomError(integrator, "LinkNotFound");
    });

    it("refuses a POS order — the relayer has no reach into counter sales", async function () {
      await integrator
        .connect(merchant1)
        .userPlaceOrder(erc721Client.target, PRODUCT_ID, 1, INR, 0, PK);
      const evs = await integrator.queryFilter(integrator.filters.OrderPlaced());
      const orderId = evs[evs.length - 1].args[0];

      await expect(
        integrator.connect(relayer).relayerMarkPaid(LINK, orderId)
      ).to.be.revertedWithCustomError(integrator, "LinkNotFound");
    });

    it("keeps working when link orders are halted — the customer already paid", async function () {
      // The kill switch stops NEW activity. A customer whose bank transfer has
      // already left cannot un-send it, so refusing them here would strand real
      // money with the LP and no one present to explain.
      await mkLink(SALT, 1);
      await payLink(LINK, 1);
      const orderId = await lastOrderId();
      await accept(orderId);

      await integrator.setLinkOrdersEnabled(false);
      await expect(integrator.connect(relayer).relayerMarkPaid(LINK, orderId)).to.emit(
        integrator,
        "LinkOrderPaid"
      );
    });

    it("keeps working after the link expired, and so do a cancel and the credit", async function () {
      // The expiry only stops NEW orders. Two customers opened the page in time: the first
      // one's bank transfer is already on its way, the second one gives up.
      const expiresAt = (await time.latest()) + 3600;
      await integrator.connect(merchant1).createLink(SALT, UNIT_PRICE, INR, expiresAt, 2, CONFIG);
      await payLink(LINK, 1);
      const paid = await lastOrderId();
      await accept(paid);
      await payLink(LINK, 1);
      const givenUp = await lastOrderId();
      expect((await integrator.getLink(LINK)).uses).to.equal(2);

      await time.increaseTo(expiresAt + 1);
      await expect(integrator.connect(relayer).relayerMarkPaid(LINK, paid))
        .to.emit(integrator, "LinkOrderPaid")
        .withArgs(LINK, paid);
      await expect(integrator.connect(relayer).relayerCancelOrder(LINK, givenUp))
        .to.emit(integrator, "LinkOrderCancelled")
        .withArgs(LINK, givenUp);
      expect((await integrator.getLink(LINK)).uses).to.equal(1);

      await mockDiamond.simulateOrderComplete(paid);
      expect((await integrator.getMerchantBalance(merchant1.address)).pending).to.equal(UNIT_PRICE);
      // One use is free again, but a new payment is still refused, for the date.
      await expect(payLink(LINK, 1)).to.be.revertedWithCustomError(integrator, "LinkExpired");
    });

    it("but CANCEL is stopped by it — that is the direction a stolen key abuses", async function () {
      await mkLink(SALT, 1);
      await payLink(LINK, 1);
      const orderId = await lastOrderId();

      await integrator.setLinkOrdersEnabled(false);
      await expect(
        integrator.connect(relayer).relayerCancelOrder(LINK, orderId)
      ).to.be.revertedWithCustomError(integrator, "LinkOrdersDisabled");
    });
  });

  describe("relayerCancelOrder", function () {
    it("cancels through the proxy and gives the daily slot and the link use back", async function () {
      await integrator.setDailyLimit(1);
      await mkLink(SALT, 1, 2);
      await payLink(LINK, 1);
      const orderId = await lastOrderId();
      expect((await integrator.getLink(LINK))[6]).to.equal(1); // uses
      // The open order holds the day's only slot. usedToday does not show that: it
      // counts PAID link orders, so only a second order can tell.
      await expectCallFailedWith(payLink(LINK, 1), "DailyLimitReached()");

      await expect(integrator.connect(relayer).relayerCancelOrder(LINK, orderId))
        .to.emit(integrator, "LinkOrderCancelled")
        .withArgs(LINK, orderId)
        .and.to.emit(mockDiamond, "MockOrderCancelledBy")
        .withArgs(orderId, await integrator.proxyAddress(merchant1.address));

      expect((await integrator.getLink(LINK))[6]).to.equal(0); // use released
      await expect(payLink(LINK, 1)) // slot released
        .to.emit(integrator, "LinkOrderPlaced")
        .withArgs(LINK, orderId + 1n, merchant1.address, UNIT_PRICE);
    });

    it("is relayer-only", async function () {
      await mkLink(SALT, 1);
      await payLink(LINK, 1);
      const orderId = await lastOrderId();
      await expect(
        integrator.connect(attacker).relayerCancelOrder(LINK, orderId)
      ).to.be.revertedWithCustomError(integrator, "OnlyTrustedRelayer");
    });
  });

  // ─── The limits must survive the order.user change ────────────────

  describe("limits still apply to link orders", function () {
    it("enforces the per-tx cap — the SELL carve-out must NOT swallow link orders", async function () {
      // A VARIABLE link (amount 0) is bounded at pay time, not creation — so
      // this is the path that proves validateOrder still sees link orders.
      // INR cap is 50 USDC; 6 x 10 = 60.
      await mkVariableLink(SALT, 0);
      await expectCallFailedWith(payLink(LINK, 6), "ExceedsPerTxCap()");
    });

    it("enforces the daily transaction count on PAID link orders (M-1)", async function () {
      await integrator.connect(owner).setDailyLimit(25);
      await mkLink(SALT, 1, 0);
      // 25 link orders in flight hold every slot of the day as PENDING
      // reservations, so a 26th link order is refused (review #3: link sales are
      // bounded again)…
      for (let i = 0; i < 25; i++) await payLink(LINK, 1);
      await expectCallFailedWith(payLink(LINK, 1), "DailyLimitReached()");
      // …marking them paid converts reservations into counted sales, still at
      // the limit — never past it…
      const ids = (await integrator.queryFilter(integrator.filters.LinkOrderPlaced())).map(
        (e: any) => e.args[1]
      );
      for (const id of ids) {
        await mockDiamond.simulateOrderAccepted(id);
        await integrator.connect(relayer).relayerMarkPaid(LINK, id);
      }
      expect((await integrator.getDailyTxInfo(merchant1.address))[0]).to.equal(25n);
      await expectCallFailedWith(payLink(LINK, 1), "DailyLimitReached()");
    });

    it("an order that was marked paid takes one of the day's places, not two", async function () {
      await integrator.setDailyLimit(2);
      await mkLink(SALT, 1, 0);
      await payLink(LINK, 1);
      const orderId = await lastOrderId();
      await accept(orderId);
      await integrator.connect(relayer).relayerMarkPaid(LINK, orderId);

      // One is paid and none is waiting, so there is room for exactly one more.
      await expect(payLink(LINK, 1))
        .to.emit(integrator, "LinkOrderPlaced")
        .withArgs(LINK, orderId + 1n, merchant1.address, UNIT_PRICE);
      await expectCallFailedWith(payLink(LINK, 1), "DailyLimitReached()");
    });

    it("an order placed before midnight and paid after it is a sale of the new day", async function () {
      const usedToday = async () => (await integrator.getDailyTxInfo(merchant1.address)).usedToday;
      const DAY = 86400;
      const midnight = (Math.floor((await time.latest()) / DAY) + 1) * DAY;
      await integrator.setDailyLimit(1);
      await mkLink(SALT, 1, 0);

      await time.increaseTo(midnight - 600);
      await payLink(LINK, 1);
      const orderId = await lastOrderId();
      await accept(orderId);
      // A counter sale on the old day. It must not be counted again on the new one.
      await integrator
        .connect(merchant1)
        .userPlaceOrder(erc721Client.target, PRODUCT_ID, 1, INR, 0, PK);
      expect(await usedToday()).to.equal(1n);

      await time.increaseTo(midnight + 600);
      expect(await usedToday()).to.equal(0n);
      await integrator.connect(relayer).relayerMarkPaid(LINK, orderId);
      expect(await usedToday()).to.equal(1n);
      await expectCallFailedWith(payLink(LINK, 1), "DailyLimitReached()");

      // A cancel now gives the slot of the new day back.
      await mockDiamond.simulateOrderCancelled(orderId);
      expect(await usedToday()).to.equal(0n);
      await expect(payLink(LINK, 1))
        .to.emit(integrator, "LinkOrderPlaced")
        .withArgs(LINK, orderId + 2n, merchant1.address, UNIT_PRICE);
    });

    it("refuses a frozen merchant at pay time", async function () {
      await mkLink(SALT, 1, 0);
      await integrator.freezeMerchant(merchant1.address);
      await expectCallFailedWith(payLink(LINK, 1), "MerchantIsFrozen()");
    });

    it("still lets the merchant's own fiat withdrawal through the carve-out", async function () {
      // Proves narrowing the carve-out to `_sellPlacement` did not break SELL.
      await mkLink(SALT, 1, 0);
      await payLink(LINK, 1);
      await mockDiamond.simulateOrderComplete(await lastOrderId());
      await ethers.provider.send("evm_increaseTime", [3600]);
      await ethers.provider.send("evm_mine", []);

      await expect(
        integrator.connect(merchant1).withdrawFiat(UNIT_PRICE, 1, PK, enc("payout"))
      ).to.emit(integrator, "WithdrawalFiat");
    });
  });

  // ─── Multi-use links ──────────────────────────────────────────────

  describe("maxUses", function () {
    it("takes exactly three payments on a three-use link, then refuses", async function () {
      await mkLink(SALT, 1, 3);

      for (let i = 0; i < 3; i++) {
        await payLink(LINK, 1);
        await mockDiamond.simulateOrderComplete(await lastOrderId());
      }
      expect((await integrator.getLink(LINK))[6]).to.equal(3);

      await expect(payLink(LINK, 1)).to.be.revertedWithCustomError(integrator, "LinkAlreadyUsed");
      expect(await integrator.isLinkActive(LINK)).to.equal(false);
    });

    it("treats maxUses == 0 as unlimited", async function () {
      await mkLink(SALT, 1, 0);
      for (let i = 0; i < 5; i++) {
        await payLink(LINK, 1);
        await mockDiamond.simulateOrderComplete(await lastOrderId());
      }
      expect(await integrator.isLinkActive(LINK)).to.equal(true);
    });

    it("an abandoned checkout does not consume a use", async function () {
      await mkLink(SALT, 1, 1);
      await payLink(LINK, 1);
      const orderId = await lastOrderId();

      // Customer walks away; the order expires and the Diamond cancels it.
      await mockDiamond.simulateOrderCancelled(orderId);

      expect((await integrator.getLink(LINK))[6]).to.equal(0);
      expect(await integrator.isLinkActive(LINK)).to.equal(true);
      await expect(payLink(LINK, 1)).to.not.be.reverted;
    });
  });

  // ─── False "I have paid" claims ───────────────────────────────────

  describe("strikes", function () {
    it("records a strike when a marked-paid order is later cancelled", async function () {
      await mkLink(SALT, 1, 3);
      await payLink(LINK, 1);
      const orderId = await lastOrderId();

      await accept(orderId);
      await integrator.connect(relayer).relayerMarkPaid(LINK, orderId);
      expect((await integrator.getLink(LINK))[7]).to.equal(1); // provisional

      // The claim was false, so the order never settles and the keeper cancels
      // it at TTL. That gateway-side cancel is the real strike source — the
      // relayer cannot cancel a PAID order on the live Diamond.
      await mockDiamond.simulateOrderCancelled(orderId);
      expect((await integrator.getLink(LINK))[7]).to.equal(1); // stands: claim was false
    });

    it("clears the strike when the claim proves true", async function () {
      await mkLink(SALT, 1, 3);
      await payLink(LINK, 1);
      const orderId = await lastOrderId();

      await accept(orderId);
      await integrator.connect(relayer).relayerMarkPaid(LINK, orderId);
      await mockDiamond.simulateOrderComplete(orderId);
      expect((await integrator.getLink(LINK))[7]).to.equal(0);
    });

    it("does NOT block the link — that would let anyone kill a merchant's link", async function () {
      await mkLink(SALT, 1, 0);
      for (let i = 0; i < 3; i++) {
        await payLink(LINK, 1);
        const id = await lastOrderId();
        await accept(id);
        await integrator.connect(relayer).relayerMarkPaid(LINK, id);
        await mockDiamond.simulateOrderCancelled(id);
      }
      expect((await integrator.getLink(LINK))[7]).to.equal(3);
      // Still payable: throttling the CLAIMANT is the relayer service's job,
      // because only it can see an IP. Freezing the link would punish the
      // merchant for what an anonymous stranger did.
      expect(await integrator.isLinkActive(LINK)).to.equal(true);
    });

    it("lets the owner or an admin reset strikes, but nobody else", async function () {
      await mkLink(SALT, 1, 0);
      await payLink(LINK, 1);
      const orderId = await lastOrderId();
      await accept(orderId);
      await integrator.connect(relayer).relayerMarkPaid(LINK, orderId);
      await mockDiamond.simulateOrderCancelled(orderId);

      await expect(
        integrator.connect(attacker).resetLinkStrikes(LINK)
      ).to.be.revertedWithCustomError(integrator, "NotLinkOwner");

      await expect(integrator.connect(merchant1).resetLinkStrikes(LINK))
        .to.emit(integrator, "LinkStrikesReset")
        .withArgs(LINK, 1);
      expect((await integrator.getLink(LINK))[7]).to.equal(0);
    });
  });

  // ─── The contract makes the link's id ─────────────────────────────

  describe("computeLinkId", function () {
    it("is the id createLink gives: from the caller's address and the salt", async function () {
      const { libs } = await deployTerminal(
        await mockDiamond.getAddress(),
        await mockUsdc.getAddress()
      );
      const lib = await ethers.getContractAt("PaymentLinksLib", libs.PaymentLinksLib);
      const salt = ethers.id("same-salt");
      const forM1 = await lib.computeLinkId(merchant1.address, salt);
      expect(forM1).to.equal(linkIdOf(merchant1.address, salt));
      expect(await lib.computeLinkId(merchant2.address, salt)).to.not.equal(forM1);

      // Another merchant sending the same salt first changes nothing for merchant1.
      await mkLink(salt, 1, 1, merchant2);
      await mkLink(salt, 1, 1, merchant1);
      expect((await integrator.getLink(forM1)).owner).to.equal(merchant1.address);
    });
  });
});
