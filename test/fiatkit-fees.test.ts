import { expect } from "chai";
import { ethers } from "hardhat";
import { SignerWithAddress } from "@nomicfoundation/hardhat-ethers/signers";
import { time } from "@nomicfoundation/hardhat-network-helpers";

const SECTOR = ethers.encodeBytes32String("Retail");
const INR = ethers.encodeBytes32String("INR");
const PK = "04" + "ab".repeat(64);
const USDC = (n: number) => ethers.parseUnits(n.toString(), 6);
const enc = (label: string) => ethers.keccak256(ethers.toUtf8Bytes("enc-payout:" + label));

async function deployLibs(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of [
    "PaymentLinksLib",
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
  }
  return out;
}

describe("FiatKit — platform fees and minimum withdrawal", function () {
  let owner: SignerWithAddress;
  let merchant: SignerWithAddress;
  let other: SignerWithAddress;
  let treasury: SignerWithAddress;

  let usdc: any;
  let diamond: any;
  let integrator: any;
  let client: any;

  const PRODUCT = 1;
  const UNIT_MICRO = 2;

  async function depositFor(
    who: SignerWithAddress,
    quantity = 2,
    productId = PRODUCT
  ): Promise<bigint> {
    await integrator
      .connect(who)
      .registerMerchant(enc("shop:" + who.address), "Shop", "INR", SECTOR);
    const tx = await integrator
      .connect(who)
      .userPlaceOrder(await client.getAddress(), productId, quantity, INR, 1, "");
    await tx.wait();
    const events = await integrator.queryFilter(integrator.filters.OrderPlaced());
    const orderId = events[events.length - 1].args.orderId;
    await diamond.simulateOrderComplete(orderId);
    return orderId;
  }

  async function assertSolvent() {
    const balance = await usdc.balanceOf(await integrator.getAddress());
    const totalOwed = await integrator.totalOwed();
    const [, , , , platformOwed] = await integrator.feeConfig();
    expect(balance).to.be.gte(totalOwed + platformOwed);
  }

  beforeEach(async function () {
    [owner, merchant, other, treasury] = await ethers.getSigners();

    usdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
    diamond = await (
      await ethers.getContractFactory("MockDiamond")
    ).deploy(await usdc.getAddress());
    const Integrator = await ethers.getContractFactory("FiatKitTerminalIntegrator", {
      libraries: await deployLibs(),
    });
    integrator = await Integrator.deploy(await diamond.getAddress(), await usdc.getAddress(), []);
    await integrator.waitForDeployment();

    client = await (
      await ethers.getContractFactory("SimpleERC721Client")
    ).deploy(await integrator.getAddress(), await usdc.getAddress(), "Item", "ITM");
    await client.setProductPrice(PRODUCT, USDC(10));
    await client.setProductPrice(UNIT_MICRO, 1);

    await diamond.registerIntegrator(await integrator.getAddress(), await integrator.proxyImpl());
    await usdc.mint(await diamond.getAddress(), USDC(100000));
  });

  describe("fee configuration", function () {
    it("defaults: fees off, feeRecipient is the deployer, owed is zero", async function () {
      const [bps, fixed, min, recipient, owed] = await integrator.feeConfig();
      expect(bps).to.equal(0);
      expect(fixed).to.equal(0);
      expect(min).to.equal(0);
      expect(recipient).to.equal(owner.address);
      expect(owed).to.equal(0);
    });

    it("owner sets 2% collection, 1 USDC withdrawal and 10 USDC minimum; emits event", async function () {
      await expect(integrator.connect(owner).setFees(200, USDC(1), USDC(10), treasury.address))
        .to.emit(integrator, "FeeConfigUpdated")
        .withArgs(200, USDC(1), USDC(10), treasury.address);
      const [bps, fixed, min, recipient] = await integrator.feeConfig();
      expect(bps).to.equal(200);
      expect(fixed).to.equal(USDC(1));
      expect(min).to.equal(USDC(10));
      expect(recipient).to.equal(treasury.address);
    });

    it("only an owner can change fees; non-owner reverts OnlyOwner", async function () {
      await expect(
        integrator.connect(other).setFees(200, USDC(1), USDC(10), treasury.address)
      ).to.be.revertedWithCustomError(integrator, "OnlyOwner");
    });

    it("validates bounds and consistency", async function () {
      await expect(
        integrator.connect(owner).setFees(501, USDC(1), USDC(10), treasury.address)
      ).to.be.revertedWithCustomError(integrator, "InvalidFeeConfig");
      await expect(
        integrator.connect(owner).setFees(200, USDC(101), USDC(200), treasury.address)
      ).to.be.revertedWithCustomError(integrator, "InvalidFeeConfig");
      await expect(
        integrator.connect(owner).setFees(200, USDC(1), USDC(10), ethers.ZeroAddress)
      ).to.be.revertedWithCustomError(integrator, "InvalidFeeConfig");
      await expect(
        integrator.connect(owner).setFees(200, USDC(1), USDC(1), treasury.address)
      ).to.be.revertedWithCustomError(integrator, "InvalidFeeConfig");
      // zero fee allows zero minimum (legacy/test mode)
      await integrator.connect(owner).setFees(0, 0, 0, treasury.address);
      // nonzero fixed fee without minimum is invalid
      await expect(
        integrator.connect(owner).setFees(0, USDC(1), 0, treasury.address)
      ).to.be.revertedWithCustomError(integrator, "InvalidFeeConfig");
    });
  });

  describe("collection fee", function () {
    beforeEach(async function () {
      await integrator.connect(owner).setFees(200, USDC(1), USDC(10), treasury.address);
    });

    it("deducts 2% from a completed BUY, credits the net to the merchant and accrues the fee", async function () {
      const orderId = await depositFor(merchant, 2); // 20 USDC gross
      const fee = (USDC(20) * 200n) / 10000n; // 0.4 USDC
      const net = USDC(20) - fee;

      const [pending, available, totalDeposited] = await integrator.getMerchantBalance(
        merchant.address
      );
      expect(pending).to.equal(net);
      expect(available).to.equal(0);
      expect(totalDeposited).to.equal(net);

      const [, , , , owed] = await integrator.feeConfig();
      expect(owed).to.equal(fee);
      expect(await integrator.totalOwed()).to.equal(net);
      const buckets = await integrator.getMerchantBuckets(merchant.address);
      const sum = buckets.reduce((acc: bigint, b: any) => acc + b.amount, 0n);
      expect(sum).to.equal(net);
      await assertSolvent();
    });

    it("emits OrderCompleted with the net amount and PlatformFeeAccrued with the fee", async function () {
      await integrator.connect(merchant).registerMerchant(enc("m"), "Shop", "INR", SECTOR);
      const tx = await integrator
        .connect(merchant)
        .userPlaceOrder(await client.getAddress(), PRODUCT, 2, INR, 1, "");
      await tx.wait();
      const orderId = (await integrator.queryFilter(integrator.filters.OrderPlaced())).at(-1)!.args
        .orderId;

      const fee = (USDC(20) * 200n) / 10000n;
      await expect(diamond.simulateOrderComplete(orderId))
        .to.emit(integrator, "PlatformFeeAccrued")
        .withArgs(orderId, merchant.address, fee);
      const completed = await integrator.queryFilter(integrator.filters.OrderCompleted());
      const ev = completed[completed.length - 1];
      expect(ev.args.orderId).to.equal(orderId);
      expect(ev.args.merchant).to.equal(merchant.address);
      expect(ev.args.amount).to.equal(USDC(20) - fee);
      expect(ev.args.unlockTimestamp).to.be.gt(0n);
    });

    it("rounds the collection fee down to whole micro-USDC", async function () {
      const amount = 333333n;
      await depositFor(merchant, 333333, UNIT_MICRO);
      const fee = (amount * 200n) / 10000n; // floor = 6666
      expect(fee).to.equal(6666n);
      const [, , , , owed] = await integrator.feeConfig();
      expect(owed).to.equal(fee);
      const [pending] = await integrator.getMerchantBalance(merchant.address);
      expect(pending).to.equal(amount - fee);
      await assertSolvent();
    });
  });

  describe("withdrawal fee and minimum", function () {
    beforeEach(async function () {
      await integrator.connect(owner).setFees(200, USDC(1), USDC(10), treasury.address);
    });

    it("withdrawUSDC charges the fixed 1 USDC fee and transfers the net (10 in -> 9 out)", async function () {
      await depositFor(merchant, 2); // 20 gross -> 19.6 net
      await time.increase(Number(await integrator.settlementPeriod()) + 60);

      const before = await usdc.balanceOf(merchant.address);
      const tx = await integrator.connect(merchant).withdrawUSDC(USDC(10));
      await expect(tx)
        .to.emit(integrator, "WithdrawalFeeCharged")
        .withArgs(merchant.address, USDC(1), USDC(9))
        .and.to.emit(integrator, "WithdrawalUSDC")
        .withArgs(merchant.address, USDC(9));
      const after = await usdc.balanceOf(merchant.address);
      expect(after - before).to.equal(USDC(9));

      const [, available] = await integrator.getMerchantBalance(merchant.address);
      expect(available).to.equal(USDC("9.6"));
      const [, , , , owed] = await integrator.feeConfig();
      expect(owed).to.equal(USDC("1.4"));
      expect(await integrator.totalOwed()).to.equal(USDC("9.6"));
      await assertSolvent();
    });

    it("rejects withdrawals below the 10 USDC minimum", async function () {
      await integrator.connect(owner).setFees(0, USDC(1), USDC(10), treasury.address);
      await depositFor(merchant, 1); // 10 USDC
      await time.increase(Number(await integrator.settlementPeriod()) + 60);

      await expect(
        integrator.connect(merchant).withdrawUSDC(USDC(9))
      ).to.be.revertedWithCustomError(integrator, "BelowMinWithdrawal");
      // exactly the minimum gross is accepted (net 9)
      await expect(integrator.connect(merchant).withdrawUSDC(USDC(10))).to.not.be.reverted;
    });

    it("withdrawFiat charges the fixed fee, funds the SELL with the net and keeps the protocol fee top-up accounting", async function () {
      await depositFor(merchant, 3); // 30 gross -> 29.4 net
      await time.increase(Number(await integrator.settlementPeriod()) + 60);
      const merchantProxy = await integrator.proxyAddress(merchant.address);

      await expect(
        integrator.connect(merchant).withdrawFiat(USDC(9), 1, PK, "")
      ).to.be.revertedWithCustomError(integrator, "BelowMinWithdrawal");

      const tx = await integrator.connect(merchant).withdrawFiat(USDC(20), 1, PK, "");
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

      // net = 20 - 1 = 19 USDC principal escrowed; fee = 1 USDC accrued
      expect(ev.args.amount).to.equal(USDC(19));
      expect(await usdc.balanceOf(merchantProxy)).to.equal(USDC(19));
      const sell = await diamond.getSellOrder(orderId);
      expect(sell.amount).to.equal(USDC(19));
      const [, , , , owed] = await integrator.feeConfig();
      expect(owed).to.equal((USDC(30) * 200n) / 10000n + USDC(1));

      // protocol offramp fee: 1 USDC top-up debited from the merchant's buckets
      await diamond.setSellFee(USDC(1));
      await diamond.acceptSellOrder(orderId, "lp");
      await expect(integrator.connect(merchant).deliverFiatPayout(orderId, "encUpi"))
        .to.emit(integrator, "WithdrawalUpiDelivered")
        .withArgs(orderId, USDC(20));
      expect(await usdc.balanceOf(merchantProxy)).to.equal(0);

      const [, available] = await integrator.getMerchantBalance(merchant.address);
      // 29.4 - 20 (withdrawal) - 1 (protocol fee) = 8.4
      expect(available).to.equal(USDC("8.4"));
      await assertSolvent();

      await diamond.completeSellOrder(orderId);
      await integrator.connect(merchant).finalizeWithdrawal(orderId);
      await assertSolvent();
    });
  });

  describe("platform fee withdrawal and surplus", function () {
    beforeEach(async function () {
      await integrator.connect(owner).setFees(200, USDC(1), USDC(10), treasury.address);
    });

    it("only the fee recipient can withdraw accrued fees, and only once", async function () {
      await depositFor(merchant, 2); // fee 0.4
      await time.increase(Number(await integrator.settlementPeriod()) + 60);
      await integrator.connect(merchant).withdrawUSDC(USDC(10)); // +1 fee

      const feeOwed = USDC("1.4");
      const before = await usdc.balanceOf(treasury.address);
      await expect(integrator.connect(owner).withdrawPlatformFees()).to.be.revertedWithCustomError(
        integrator,
        "NotFeeRecipient"
      );
      await expect(integrator.connect(treasury).withdrawPlatformFees())
        .to.emit(integrator, "PlatformFeesWithdrawn")
        .withArgs(treasury.address, feeOwed);
      expect((await usdc.balanceOf(treasury.address)) - before).to.equal(feeOwed);
      const [, , , , owed] = await integrator.feeConfig();
      expect(owed).to.equal(0);
      await expect(
        integrator.connect(treasury).withdrawPlatformFees()
      ).to.be.revertedWithCustomError(integrator, "NothingToWithdraw");
      await assertSolvent();
    });

    it("skimExcess never touches merchant owed or platform fees", async function () {
      await depositFor(merchant, 2); // totalOwed 19.6, owed 0.4, custody 20
      // donate 5 USDC directly to the integrator
      await usdc.mint(await integrator.getAddress(), USDC(5));
      const feeOwedBefore = (await integrator.feeConfig())[4];
      const owedBefore = await integrator.totalOwed();
      const before = await usdc.balanceOf(other.address);
      await integrator.connect(owner).skimExcess(other.address);
      const got = (await usdc.balanceOf(other.address)) - before;
      expect(got).to.equal(USDC(5));
      expect(await integrator.totalOwed()).to.equal(owedBefore);
      expect((await integrator.feeConfig())[4]).to.equal(feeOwedBefore);
      await assertSolvent();
      await expect(
        integrator.connect(owner).skimExcess(other.address)
      ).to.be.revertedWithCustomError(integrator, "NothingToSkim");
    });
  });
});
