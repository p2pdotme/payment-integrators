import { expect } from "chai";
import { ethers, network } from "hardhat";
import { takeSnapshot, time } from "@nomicfoundation/hardhat-network-helpers";
import { SignerWithAddress } from "@nomicfoundation/hardhat-ethers/signers";

describe("KontigoRampIntegrator", function () {
  let owner: SignerWithAddress;
  let operator: SignerWithAddress;
  let user: SignerWithAddress;
  let merchant: SignerWithAddress;
  let stranger: SignerWithAddress;
  let verifier: SignerWithAddress;

  let usdc: any;
  let diamond: any;
  let rm: any; // P2P.me's ReputationManager, as the Diamond reports it
  let integ: any;
  let proxyIface: any; // UserProxy at the user's proxy address
  let gateway: any; // IB2BGateway ABI (named arguments) at the Diamond
  let integAddr: string;
  let diamondAddr: string;
  let proxyOf: string;
  let chainId: bigint;

  const U = (n: number | string) => ethers.parseUnits(n.toString(), 6);
  const VEN = ethers.encodeBytes32String("VEN");
  const ZERO32 = ethers.ZeroHash;
  const pubKey = "ab".repeat(64);
  const CIRCLE = 7n;

  const RAMP_INTENT_TYPES = {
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
  };
  type Params = {
    usdcAmount: bigint;
    currency: string;
    circleId: bigint;
    pcConfigId: bigint;
    fiatAmountLimit: bigint;
    pubKey: string;
    payoutCommit: string;
  };

  // VEN uses positive amounts in whole céntimos.
  const FIAT = U(45_000);
  const P = (amount: number, circle = CIRCLE, fiat = FIAT, payoutCommit = ZERO32): Params => ({
    usdcAmount: U(amount),
    currency: VEN,
    circleId: circle,
    pcConfigId: 49n,
    fiatAmountLimit: fiat,
    pubKey,
    payoutCommit,
  });

  const domain = () => ({
    name: "KontigoRampIntegrator",
    version: "1",
    chainId,
    verifyingContract: integAddr,
  });

  const intentMessage = (
    who: string,
    kind: number,
    p: Params,
    nonce: bigint,
    deadline: bigint
  ) => ({
    user: who,
    kind,
    usdcAmount: p.usdcAmount,
    currency: p.currency,
    fiatAmountLimit: p.fiatAmountLimit,
    pubKeyHash: ethers.keccak256(ethers.toUtf8Bytes(p.pubKey)),
    payoutCommit: p.payoutCommit,
    nonce,
    deadline,
  });

  /** `signer` signs a RampIntent naming `who` (by default the signer's own address). */
  const signIntent = (
    kind: number,
    p: Params,
    nonce: bigint,
    deadline: bigint,
    signer = user,
    who = signer.address,
    verifyingContract = integAddr
  ) =>
    signer.signTypedData(
      { ...domain(), verifyingContract },
      RAMP_INTENT_TYPES,
      intentMessage(who, kind, p, nonce, deadline)
    );

  const bal = (a: string) => usdc.balanceOf(a);
  const day = async () => BigInt(await time.latest()) / 86400n;

  // Orders are opened only by the operator with the user's signed intent. These
  // helpers sign a fresh-nonce intent for `signer` and submit it as the operator.
  let nextNonce = 1000n;

  async function intentFor(kind: number, p: Params, signer = user, target = integ) {
    const deadline = BigInt(await time.latest()) + 3600n;
    const nonce = nextNonce++;
    const sig = await signIntent(
      kind,
      p,
      nonce,
      deadline,
      signer,
      signer.address,
      await target.getAddress()
    );
    return { user: signer.address, nonce, deadline, sig };
  }

  async function buyFor(p: Params, signer = user, target = integ) {
    return target.connect(operator).placeBuyFor(p, await intentFor(1, p, signer, target));
  }

  /** Accept, mark paid and complete a BUY, so it is closed but stays in the daily volume. */
  async function completeBuy(id: bigint) {
    await diamond.connect(merchant).simulateOrderAccepted(id);
    await integ.connect(user).markPaid(id);
    await diamond.connect(merchant).simulateOrderComplete(id);
  }

  async function orderIdOf(tx: any, eventName: string, field = "orderId"): Promise<bigint> {
    const rc = await tx.wait();
    for (const log of rc.logs) {
      if (log.address.toLowerCase() !== integAddr.toLowerCase()) continue;
      const parsed = integ.interface.parseLog(log);
      if (parsed?.name === eventName) return parsed.args[field];
    }
    throw new Error(`no ${eventName} log`);
  }

  /** The gateway call the user's proxy sent to the Diamond, from its Executed log. */
  async function diamondCallOf(tx: any) {
    const rc = await tx.wait();
    for (const log of rc.logs) {
      if (log.address.toLowerCase() !== proxyOf.toLowerCase()) continue;
      const parsed = proxyIface.interface.parseLog(log);
      if (parsed?.name === "Executed")
        return gateway.interface.parseTransaction({ data: parsed.args.data });
    }
    throw new Error("no Executed log");
  }

  /** A Diamond error as the user's proxy wraps it: CallFailed(bytes). */
  const diamondError = (name: string, args: any[] = []) =>
    diamond.interface.encodeErrorResult(name, args);

  beforeEach(async function () {
    [owner, operator, user, merchant, stranger, verifier] = await ethers.getSigners();
    chainId = (await ethers.provider.getNetwork()).chainId;

    usdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
    diamond = await (
      await ethers.getContractFactory("MockKontigoDiamond")
    ).deploy(await usdc.getAddress());
    diamondAddr = await diamond.getAddress();
    rm = await (await ethers.getContractFactory("MockReputationManager")).deploy();
    await diamond.setReputationManager(await rm.getAddress());
    integ = await (
      await ethers.getContractFactory("KontigoRampIntegrator")
    ).deploy(diamondAddr, await usdc.getAddress(), owner.address, U(5000), U(20000), U(500000));
    integAddr = await integ.getAddress();

    await diamond.registerIntegrator(integAddr, await integ.proxyImpl());
    await integ.finishPilot();
    await integ.setCaps(U(1000), U(3000), U(100000), 1);
    await integ.setOperator(operator.address, true);
    await integ.setCircle(CIRCLE, true);
    await integ.setVerifier(verifier.address);
    await integ.connect(verifier).setVerified([user.address], true);
    await usdc.mint(diamondAddr, U(10000));

    proxyOf = await integ.userProxy(user.address);
    proxyIface = await ethers.getContractAt("UserProxy", proxyOf);
    gateway = await ethers.getContractAt("IB2BGateway", diamondAddr);
  });

  describe("BUY: relayed placement, wallet marks paid, merchant completes", function () {
    let b1: bigint;

    beforeEach(async function () {
      b1 = await orderIdOf(await buyFor(P(100)), "BuyPlaced");
    });

    it("places with order.user = proxy and recipientAddr = the user's wallet", async function () {
      const o = await diamond.getOrdersById(b1);
      expect(o.user).to.equal(proxyOf);
      expect(o.recipientAddr).to.equal(user.address);
      expect(await integ.inFlightBuys(user.address)).to.equal(1n);
    });

    it("markPaid requires acceptance and the user’s wallet", async function () {
      await expect(integ.connect(user).markPaid(b1))
        .to.be.revertedWithCustomError(proxyIface, "CallFailed")
        .withArgs(diamondError("OrderStatusInvalid"));
      await diamond.connect(merchant).simulateOrderAccepted(b1);
      await expect(integ.connect(stranger).markPaid(b1)).to.be.revertedWithCustomError(
        integ,
        "NotAuthorized"
      );

      await expect(integ.connect(operator).markPaid(b1)).to.be.revertedWithCustomError(
        integ,
        "NotAuthorized"
      );
      expect((await integ.recs(b1)).paid).to.equal(false);
      await integ.connect(user).markPaid(b1);
      expect((await diamond.getOrdersById(b1)).status).to.equal(2);
    });

    it("completion pays the user's wallet directly and strands nothing", async function () {
      await diamond.connect(merchant).simulateOrderAccepted(b1);
      await integ.connect(user).markPaid(b1);
      await diamond.connect(merchant).simulateOrderComplete(b1);
      expect(await bal(user.address)).to.equal(U(100));
      expect(await integ.inFlightBuys(user.address)).to.equal(0n);
      expect(await bal(integAddr)).to.equal(0n);
      expect(await bal(proxyOf)).to.equal(0n);
    });
  });

  describe("BUY: relayed with an EIP-712 intent, cancelled without callback, reconciled", function () {
    let dl: bigint;
    let p2: Params;
    let sig2: string;

    beforeEach(async function () {
      // A first BUY that completed: closed, but its 100 USDC stays in today's volume.
      await completeBuy(await orderIdOf(await buyFor(P(100)), "BuyPlaced"));
      dl = BigInt(await time.latest()) + 3600n;
      p2 = P(250);
      sig2 = await signIntent(1, p2, 1n, dl);
    });

    it("only an operator can relay, only the signed terms, only once", async function () {
      const s = { user: user.address, nonce: 1n, deadline: dl, sig: sig2 };
      await expect(integ.connect(stranger).placeBuyFor(p2, s)).to.be.revertedWithCustomError(
        integ,
        "NotAuthorized"
      );
      await expect(integ.connect(operator).placeBuyFor(P(251), s)).to.be.revertedWithCustomError(
        integ,
        "BadIntent"
      );
      await integ.connect(operator).placeBuyFor(p2, s);
      await expect(integ.connect(operator).placeBuyFor(p2, s)).to.be.revertedWithCustomError(
        integ,
        "IntentUsed"
      );
      expect(await integ.spentOf(user.address, await day())).to.equal(U(350));
    });

    it("reconciliation frees a cancelled slot without giving back daily capacity", async function () {
      const s = { user: user.address, nonce: 1n, deadline: dl, sig: sig2 };
      const b2 = await orderIdOf(await integ.connect(operator).placeBuyFor(p2, s), "BuyPlaced");
      await diamond.connect(stranger).simulateOrderCancelledNoCallback(b2);
      expect(await integ.inFlightBuys(user.address)).to.equal(1n);
      await expect(integ.connect(stranger).reconcile(b2))
        .to.emit(integ, "BuyCancelled")
        .withArgs(b2, user.address)
        .and.to.emit(integ, "Reconciled")
        .withArgs(b2, 4);
      expect(await integ.inFlightBuys(user.address)).to.equal(0n);
      expect(await integ.spentOf(user.address, await day())).to.equal(U(350));
      await expect(integ.connect(stranger).reconcile(b2)).to.not.emit(integ, "Reconciled");
      expect(await integ.inFlightBuys(user.address)).to.equal(0n);
    });
  });

  describe("Gates", function () {
    it("refuses a circle that is not allow-listed", async function () {
      await expect(buyFor(P(10, 9n)))
        .to.be.revertedWithCustomError(integ, "CircleNotAllowed")
        .withArgs(9n);
    });

    it("refuses an order over the per-tx cap", async function () {
      await expect(buyFor(P(1001))).to.be.revertedWithCustomError(integ, "OverPerTxCap");
    });

    it("refuses a zero-amount order", async function () {
      await expect(buyFor(P(0))).to.be.revertedWithCustomError(integ, "OverPerTxCap");
    });

    it("fails closed when the Diamond's integrator config cannot be read", async function () {
      await diamond.setConfigReadable(false);
      await expect(buyFor(P(10))).to.be.revertedWithCustomError(integ, "ConfigUnreadable");
    });

    it("refuses a user Kontigo has not verified", async function () {
      await expect(buyFor(P(10), stranger))
        .to.be.revertedWithCustomError(integ, "NotVerified")
        .withArgs(stranger.address);
    });

    it("requires the Diamond to validate the wallet before recording the order", async function () {
      const p = P(50);
      const intent = await intentFor(1, p);
      await diamond.setSkipValidation(true);
      await expect(integ.connect(operator).placeBuyFor(p, intent)).to.be.revertedWithCustomError(
        integ,
        "UnexpectedValidate"
      );
      expect(await integ.nonceUsed(user.address, intent.nonce)).to.equal(false);
      expect(await integ.inFlightBuys(user.address)).to.equal(0n);
    });

    it("refuses a Diamond that validates a different amount", async function () {
      await diamond.setTamperValidationAmount(true);
      await expect(buyFor(P(10)))
        .to.be.revertedWithCustomError(proxyIface, "CallFailed")
        .withArgs(integ.interface.encodeErrorResult("UnexpectedValidate", []));
    });

    it("fails closed on a wrong registration (usdcThroughIntegrator = true)", async function () {
      await diamond.setUsdcThroughIntegrator(true);
      await expect(buyFor(P(10))).to.be.revertedWithCustomError(integ, "RoutesThroughIntegrator");
    });

    it("gates the callbacks on the Diamond", async function () {
      await expect(integ.connect(stranger).onOrderCancel(1n)).to.be.revertedWithCustomError(
        integ,
        "OnlyDiamond"
      );
      await expect(
        integ.connect(stranger).onOrderComplete(1n, proxyOf, U(1), user.address)
      ).to.be.revertedWithCustomError(integ, "OnlyDiamond");
      await expect(
        integ.connect(stranger).validateOrder(proxyOf, U(1), VEN)
      ).to.be.revertedWithCustomError(integ, "OnlyDiamond");
    });

    it("operators may pause but only the owner may unpause", async function () {
      await integ.connect(operator).setPaused(true);
      await expect(buyFor(P(10))).to.be.revertedWithCustomError(integ, "EntryPaused");
      await expect(integ.connect(operator).setPaused(false)).to.be.revertedWithCustomError(
        integ,
        "NotAuthorized"
      );
      await integ.connect(owner).setPaused(false);
      await expect(buyFor(P(10))).to.not.be.reverted;
    });

    it("caps can never exceed the immutable ceilings", async function () {
      await expect(integ.setCaps(U(5001), U(3000), U(100000), 1)).to.be.revertedWithCustomError(
        integ,
        "CapAboveCeiling"
      );
      await expect(integ.setCaps(U(1000), U(3000), U(500001), 1)).to.be.revertedWithCustomError(
        integ,
        "CapAboveCeiling"
      );
      await expect(integ.setCaps(U(1000), U(20001), U(100000), 1)).to.be.revertedWithCustomError(
        integ,
        "CapAboveCeiling"
      );
    });
  });

  describe("BUY: paid, then cancelled, dispute forwarded, late completion tolerated", function () {
    let b3: bigint;

    beforeEach(async function () {
      b3 = await orderIdOf(await buyFor(P(50)), "BuyPlaced");
      await diamond.connect(merchant).simulateOrderAccepted(b3);
      await integ.connect(user).markPaid(b3);
      await diamond.connect(stranger).simulateOrderCancelled(b3);
    });

    it("onOrderCancel releases the slot", async function () {
      expect(await integ.inFlightBuys(user.address)).to.equal(0n);
    });

    it("forwards the wallet's own dispute through the proxy, and nobody else's", async function () {
      await time.increase(16 * 60);
      for (const other of [stranger, operator, owner]) {
        await expect(integ.connect(other).raiseDispute(b3, 4821n)).to.be.revertedWithCustomError(
          integ,
          "NotAuthorized"
        );
      }
      await integ.connect(user).raiseDispute(b3, 4821n);
      expect(await diamond.buyDisputeStatus(b3)).to.equal(1);
    });

    describe("relayed with the wallet's signature", function () {
      const DIGITS = 4821n;
      let deadline: bigint;
      const signDispute = (id: bigint, digits: bigint, until: bigint, signer = user) =>
        signer.signTypedData(
          domain(),
          {
            RaiseDispute: [
              { name: "orderId", type: "uint256" },
              { name: "redactTransId", type: "uint256" },
              { name: "deadline", type: "uint256" },
            ],
          },
          { orderId: id, redactTransId: digits, deadline: until }
        );

      beforeEach(async function () {
        await time.increase(16 * 60);
        deadline = BigInt(await time.latest()) + 300n;
      });

      it("raises the dispute once with the signed digits", async function () {
        const sig = await signDispute(b3, DIGITS, deadline);
        const relay = () => integ.connect(operator).raiseDisputeFor(b3, DIGITS, deadline, sig);
        await expect(relay())
          .to.emit(integ, "DisputeForwarded")
          .withArgs(b3, operator.address, ethers.id("raiseDispute(uint256,uint256)").slice(0, 10));
        expect(await diamond.buyDisputeStatus(b3)).to.equal(1);
        expect(await diamond.disputeRedactTransId(b3)).to.equal(DIGITS);
        await expect(relay())
          .to.be.revertedWithCustomError(proxyIface, "CallFailed")
          .withArgs(diamondError("CannotRaiseDisputeTwice"));
      });

      it("refuses other digits, order, deadline or signer, and a payment notice", async function () {
        const paid = await user.signTypedData(
          domain(),
          {
            MarkPaid: [
              { name: "orderId", type: "uint256" },
              { name: "deadline", type: "uint256" },
            ],
          },
          { orderId: b3, deadline }
        );
        for (const sig of [
          await signDispute(b3, DIGITS + 1n, deadline),
          await signDispute(b3 + 1n, DIGITS, deadline),
          await signDispute(b3, DIGITS, deadline + 1n),
          await signDispute(b3, DIGITS, deadline, stranger),
          paid,
        ]) {
          await expect(
            integ.connect(operator).raiseDisputeFor(b3, DIGITS, deadline, sig)
          ).to.be.revertedWithCustomError(integ, "BadIntent");
        }
        const signed = await signDispute(b3, DIGITS, deadline);
        await expect(
          integ.connect(operator).raiseDisputeFor(b3, DIGITS + 1n, deadline, signed)
        ).to.be.revertedWithCustomError(integ, "BadIntent");
        expect(await diamond.buyDisputeStatus(b3)).to.equal(0);
      });

      it("accepts any 4 digits, signed or direct, including leading zeros", async function () {
        const unraised = await takeSnapshot();
        for (const digits of [0n, 42n, 9_999n]) {
          for (const relayed of [true, false]) {
            const sig = await signDispute(b3, digits, deadline);
            await (relayed
              ? integ.connect(operator).raiseDisputeFor(b3, digits, deadline, sig)
              : integ.connect(user).raiseDispute(b3, digits));
            expect(await diamond.buyDisputeStatus(b3)).to.equal(1);
            expect(await diamond.disputeRedactTransId(b3)).to.equal(digits);
            await unraised.restore();
          }
        }
      });

      it("refuses more than 4 digits, signed or direct, and the only dispute is not spent", async function () {
        for (const digits of [10_000n, 104_821n, ethers.MaxUint256]) {
          const sig = await signDispute(b3, digits, deadline);
          const bySomeoneElse = await signDispute(b3, digits, deadline, stranger);
          await expect(
            integ.connect(operator).raiseDisputeFor(b3, digits, deadline, sig)
          ).to.be.revertedWithCustomError(integ, "InvalidTransferDigits");
          await expect(
            integ.connect(operator).raiseDisputeFor(b3, digits, deadline, bySomeoneElse)
          ).to.be.revertedWithCustomError(integ, "BadIntent");
          await expect(integ.connect(user).raiseDispute(b3, digits)).to.be.revertedWithCustomError(
            integ,
            "InvalidTransferDigits"
          );
          await expect(
            integ.connect(stranger).raiseDispute(b3, digits)
          ).to.be.revertedWithCustomError(integ, "NotAuthorized");
        }
        // The error must not repeat the reference.
        expect(integ.interface.getError("InvalidTransferDigits").inputs).to.deep.equal([]);
        expect(await diamond.buyDisputeStatus(b3)).to.equal(0);
        const sig = await signDispute(b3, DIGITS, deadline);
        await integ.connect(operator).raiseDisputeFor(b3, DIGITS, deadline, sig);
        expect(await diamond.disputeRedactTransId(b3)).to.equal(DIGITS);
      });

      it("refuses an expired signature, another relayer and an order from elsewhere", async function () {
        const sig = await signDispute(b3, DIGITS, deadline);
        await expect(
          integ.connect(stranger).raiseDisputeFor(b3, DIGITS, deadline, sig)
        ).to.be.revertedWithCustomError(integ, "NotAuthorized");
        await expect(
          integ
            .connect(operator)
            .raiseDisputeFor(999n, DIGITS, deadline, await signDispute(999n, DIGITS, deadline))
        ).to.be.revertedWithCustomError(integ, "UnknownOrder");
        await time.increaseTo(deadline + 1n);
        await expect(
          integ.connect(operator).raiseDisputeFor(b3, DIGITS, deadline, sig)
        ).to.be.revertedWithCustomError(integ, "IntentExpired");
      });
    });

    it("forwards an appeal through the proxy, for the user or the operator only", async function () {
      await time.increase(16 * 60);
      await integ.connect(user).raiseDispute(b3, 4821n);
      await diamond.simulateDisputeDecision(b3);
      await expect(integ.connect(stranger).appealDispute(b3)).to.be.revertedWithCustomError(
        integ,
        "NotAuthorized"
      );
      await expect(integ.connect(operator).appealDispute(b3)).to.emit(integ, "DisputeForwarded");
      expect(await diamond.disputeTier(b3)).to.equal(2);
    });

    it("keeps the daily volume of a BUY cancelled after it was marked paid, and counts it once if a dispute completes it", async function () {
      const slot = BigInt(await time.latest()) / 86400n;
      expect(await integ.inFlightBuys(user.address)).to.equal(0n);
      expect(await integ.spentOf(user.address, slot)).to.equal(U(50));
      expect(await integ.globalSpentOf(slot)).to.equal(U(50));
      await diamond
        .connect(stranger)
        .adminCallOnOrderComplete(integAddr, b3, proxyOf, U(50), user.address);
      expect(await integ.spentOf(user.address, slot)).to.equal(U(50));
      expect(await integ.globalSpentOf(slot)).to.equal(U(50));
    });

    it("a dispute that completes the paid, cancelled BUY pays the wallet and leaves the daily volume counted once", async function () {
      const slot = BigInt(await time.latest()) / 86400n;
      const before = await bal(user.address);
      await time.increase(16 * 60);
      await integ.connect(user).raiseDispute(b3, 4821n);
      await diamond.simulateDisputeDecision(b3);
      await diamond.connect(merchant).simulateOrderComplete(b3);
      expect(await bal(user.address)).to.equal(before + U(50));
      expect(await integ.spentOf(user.address, slot)).to.equal(U(50));
      expect(await integ.globalSpentOf(slot)).to.equal(U(50));
      expect(await integ.inFlightBuys(user.address)).to.equal(0n);
    });

    it("a repeated callback for a recovered paid order moves no money", async function () {
      const before = await bal(user.address);
      await diamond.adminCallOnOrderComplete(integAddr, b3, proxyOf, U(50), user.address);
      await expect(
        diamond
          .connect(stranger)
          .adminCallOnOrderComplete(integAddr, b3, proxyOf, U(50), user.address)
      )
        .to.emit(integ, "LateCallback")
        .withArgs(b3, true);
      expect(await bal(user.address)).to.equal(before);
    });
  });

  describe("BUY daily volume on cancel", function () {
    it("a cancelled BUY reserves its placement-day volume even before payment", async function () {
      const id = await orderIdOf(await buyFor(P(50)), "BuyPlaced");
      const slot = BigInt(await time.latest()) / 86400n;
      await diamond.connect(merchant).simulateOrderAccepted(id);
      await expect(diamond.connect(stranger).simulateOrderCancelled(id))
        .to.emit(integ, "BuyCancelled")
        .withArgs(id, user.address);
      expect(await integ.spentOf(user.address, slot)).to.equal(U(50));
      expect(await integ.globalSpentOf(slot)).to.equal(U(50));
    });

    it("a paid BUY closed by reconcile after a silent cancel keeps its daily volume", async function () {
      const id = await orderIdOf(await buyFor(P(50)), "BuyPlaced");
      const slot = BigInt(await time.latest()) / 86400n;
      await diamond.connect(merchant).simulateOrderAccepted(id);
      await integ.connect(user).markPaid(id);
      await diamond.connect(stranger).simulateOrderCancelledNoCallback(id);
      await expect(integ.connect(stranger).reconcile(id)).to.emit(integ, "Reconciled");
      expect(await integ.inFlightBuys(user.address)).to.equal(0n);
      expect(await integ.spentOf(user.address, slot)).to.equal(U(50));
    });
  });

  describe("deposit interface", function () {
    // Deposit entry points and administrative checks.
    const PLACE_PARAMS = "(uint256,bytes32,uint256,uint256,uint256,string,bytes32)";
    const SIGNED = "(address,uint256,uint256,bytes)";
    const METHODS = [
      `function placeBuyFor(${PLACE_PARAMS},${SIGNED}) returns (uint256)`,
      "function cancelIntent(uint256)",
      "function markPaid(uint256)",
      "function markPaidFor(uint256,uint256,bytes)",
      "function setSuspended(address,bool)",
      "function cancel(uint256)",
      "function reconcile(uint256)",
      "function raiseDispute(uint256,uint256)",
      "function raiseDisputeFor(uint256,uint256,uint256,bytes)",
      "function appealDispute(uint256)",
      "function setVerified(address[],bool)",
      "function setVerifier(address)",
      "function setPaused(bool)",
      "function resolveDeliveredBuy(uint256,uint256,bytes32,uint256)",
      "function releaseFinishedOrder(uint256)",
    ];
    const VIEWS = [
      "function recs(uint256) view returns (address,uint8,uint64,bool,uint64,uint256,uint256,uint256,bytes32)",
      "function userProxy(address) view returns (address)",
      "function verified(address) view returns (bool)",
      "function verifier() view returns (address)",
      // Read by the backend to confirm a placement.
      "function nonceUsed(address user, uint256 nonce) view returns (bool)",
      "function nonceCancelled(address user, uint256 nonce) view returns (bool)",
    ];
    const EVENTS = [
      "event BuyPlaced(uint256 indexed orderId, address indexed user, uint256 usdcAmount, uint256 circleId)",
      "event BuyCancelled(uint256 indexed orderId, address indexed user)",
      "event BuySlotReleased(uint256 indexed orderId, address indexed user, uint8 status)",
      "event NonceCancelled(address indexed user, uint256 indexed nonce)",
      "event VerifierSet(address indexed verifier)",
      "event Reconciled(uint256 indexed orderId, uint8 status)",
      "event LateCallback(uint256 indexed orderId, bool completed)",
      "event BuyCompletionObserved(uint256 indexed orderId, address indexed user, uint64 day, uint256 amount, bool recovered)",
      "event BuyRouteReview(uint256 indexed orderId, address indexed user, uint256 amount)",
      "event BuyDeliveryReviewed(uint256 indexed orderId, address indexed wallet, uint256 verifiedCredit, bytes32 indexed completionTx, uint256 transferLogIndex)",
    ];
    // Contract errors relevant to deposits.
    const ERRORS = [
      "error EntryPaused()",
      "error Suspended(address)",
      "error AlreadyMarkedPaid()",
      "error OperatorCannotCancel(uint8)",
      "error NotVerified(address)",
      "error RoleConflict(address)",
      "error Blacklisted(address)",
      "error CircleNotAllowed(uint256)",
      "error OverPerTxCap()",
      "error SmallOrderNotSupported(uint256,uint256)",
      "error OverUserDailyCap()",
      "error OverGlobalDailyCap()",
      "error TooManyOpenOrders()",
      "error RoutesThroughIntegrator()",
      "error ConfigUnreadable()",
      "error UnexpectedValidate()",
      "error BadIntent()",
      "error IntentExpired()",
      "error IntentUsed()",
      "error IntentCancelled()",
      "error InvalidTransferDigits()",
      "error ZeroFiatAmount()",
      "error OrderIdInUse(uint256)",
      "error OrderNotFinished(uint8)",
      "error RenounceDisabled()",
    ];

    it("exposes the deposit calls and views with their expected signatures and returns", async function () {
      const expected = new ethers.Interface([...METHODS, ...VIEWS]);
      expected.forEachFunction((f: any) => {
        const actual = integ.interface.getFunction(f.selector);
        expect(actual, `missing ${f.format("sighash")}`).to.not.equal(null);
        expect(actual.outputs.map((o: any) => o.type)).to.deep.equal(
          f.outputs.map((o: any) => o.type),
          f.format("sighash")
        );
        expect(actual.stateMutability === "view").to.equal(f.stateMutability === "view");
      });
    });

    it("emits the events with the exact field lists and indexing", async function () {
      const expected = new ethers.Interface(EVENTS);
      expected.forEachEvent((e: any) => {
        const actual = integ.interface.getEvent(e.topicHash);
        expect(actual, `missing ${e.format("sighash")}`).to.not.equal(null);
        expect(actual.format("full")).to.equal(e.format("full"));
      });
    });

    it("exposes deposit error selectors", async function () {
      const expected = new ethers.Interface(ERRORS);
      expected.forEachError((e: any) => {
        expect(integ.interface.getError(e.selector), `missing ${e.format("sighash")}`).to.not.equal(
          null
        );
      });
    });

    it("hashes RampIntent with the client's EIP-712 domain and types", async function () {
      const p = P(123.45, CIRCLE, U(5_678.9));
      const msg = intentMessage(user.address, 1, p, 42n, 1_900_000_000n);
      expect(await integ.intentDigest(user.address, 1, p, 42n, 1_900_000_000n)).to.equal(
        ethers.TypedDataEncoder.hash(domain(), RAMP_INTENT_TYPES, msg)
      );
      expect(await integ.INTENT_TYPEHASH()).to.equal(
        ethers.id(
          "RampIntent(address user,uint8 kind,uint256 usdcAmount,bytes32 currency,uint256 fiatAmountLimit,bytes32 pubKeyHash,bytes32 payoutCommit,uint256 nonce,uint256 deadline)"
        )
      );
      const eip712 = await integ.eip712Domain();
      expect(eip712.name).to.equal("KontigoRampIntegrator");
      expect(eip712.version).to.equal("1");
      expect(eip712.chainId).to.equal(chainId);
      expect(eip712.verifyingContract).to.equal(integAddr);
    });

    it("userProxy is the CREATE2 address the Diamond derives, deployed or not", async function () {
      expect(await ethers.provider.getCode(proxyOf)).to.equal("0x");
      await buyFor(P(10));
      expect(await proxyIface.owner()).to.equal(user.address);
      expect(await proxyIface.integrator()).to.equal(integAddr);
    });
  });

  describe("intent nonce (TC-13: recovering an unknown placement)", function () {
    it("nonceUsed is false before placement and true after", async function () {
      const dl = BigInt(await time.latest()) + 3600n;
      const p = P(25);
      const sig = await signIntent(1, p, 7n, dl);
      expect(await integ.nonceUsed(user.address, 7n)).to.equal(false);
      await integ
        .connect(operator)
        .placeBuyFor(p, { user: user.address, nonce: 7n, deadline: dl, sig });
      expect(await integ.nonceUsed(user.address, 7n)).to.equal(true);
      expect(await integ.nonceUsed(user.address, 8n)).to.equal(false);
    });

    it("a reverted placement leaves the nonce unused, so the same signed intent can be re-sent", async function () {
      const dl = BigInt(await time.latest()) + 3600n;
      const p = P(25);
      const s = {
        user: user.address,
        nonce: 9n,
        deadline: dl,
        sig: await signIntent(1, p, 9n, dl),
      };
      await integ.connect(operator).setPaused(true);
      await expect(integ.connect(operator).placeBuyFor(p, s)).to.be.revertedWithCustomError(
        integ,
        "EntryPaused"
      );
      expect(await integ.nonceUsed(user.address, 9n)).to.equal(false);
      await integ.connect(owner).setPaused(false);
      await integ.connect(operator).placeBuyFor(p, s);
      expect(await integ.nonceUsed(user.address, 9n)).to.equal(true);
    });

    it("uses each placement nonce once after the order closes", async function () {
      const p = P(20);
      const intent = await intentFor(1, p);
      const id = await orderIdOf(await integ.connect(operator).placeBuyFor(p, intent), "BuyPlaced");
      await completeBuy(id);
      await expect(integ.connect(operator).placeBuyFor(p, intent)).to.be.revertedWithCustomError(
        integ,
        "IntentUsed"
      );
    });
    it("an expired intent reverts IntentExpired", async function () {
      const dl = BigInt(await time.latest()) + 60n;
      const p = P(25);
      const s = {
        user: user.address,
        nonce: 1n,
        deadline: dl,
        sig: await signIntent(1, p, 1n, dl),
      };
      await time.increase(120);
      await expect(integ.connect(operator).placeBuyFor(p, s)).to.be.revertedWithCustomError(
        integ,
        "IntentExpired"
      );
    });

    it("an intent signed by someone else reverts BadIntent", async function () {
      const dl = BigInt(await time.latest()) + 3600n;
      const p = P(25);
      const s = {
        user: user.address,
        nonce: 1n,
        deadline: dl,
        sig: await signIntent(1, p, 1n, dl, stranger, user.address),
      };
      await expect(integ.connect(operator).placeBuyFor(p, s)).to.be.revertedWithCustomError(
        integ,
        "BadIntent"
      );
    });
  });

  describe("a wallet cancels a signed deposit that was not placed", function () {
    const FAR = ethers.MaxUint256; // a signature that never expires
    const NONCE = 77n;
    const p = P(25);
    const signed = async (nonce = NONCE, signer: any = user, deadline = FAR) => ({
      user: signer.address,
      nonce,
      deadline,
      sig: await signIntent(1, p, nonce, deadline, signer),
    });
    const placeWith = (s: any) => integ.connect(operator).placeBuyFor(p, s);
    const refused = (call: Promise<unknown>, error: string) =>
      expect(call).to.be.revertedWithCustomError(integ, error);
    const usage = async (who = user.address) => [
      await integ.inFlightBuys(who),
      await integ.spentOf(who, await day()),
      await integ.globalSpentOf(await day()),
    ];

    it("stops a signature that would otherwise work a year later, and uses no limit", async function () {
      const [kept, cancelled] = [await signed(), await signed(NONCE + 1n)];
      await time.increase(365 * 86400);
      await completeBuy(await orderIdOf(await placeWith(kept), "BuyPlaced"));
      const before = await usage();
      await expect(integ.connect(user).cancelIntent(NONCE + 1n))
        .to.emit(integ, "NonceCancelled")
        .withArgs(user.address, NONCE + 1n);
      await refused(placeWith(cancelled), "IntentCancelled");
      expect(await usage()).to.deep.equal(before);
    });

    it("never reads as a placement: nonceUsed stays false", async function () {
      await integ.connect(user).cancelIntent(NONCE);
      expect(await integ.nonceCancelled(user.address, NONCE)).to.equal(true);
      expect(await integ.nonceUsed(user.address, NONCE)).to.equal(false);
      await refused(placeWith(await signed()), "IntentCancelled");
      expect(await integ.nonceUsed(user.address, NONCE)).to.equal(false);
      expect(await integ.queryFilter(integ.filters.BuyPlaced())).to.deep.equal([]);
    });

    it("refuses a nonce that already placed an order, and leaves that order open", async function () {
      const s = await signed();
      const id = await orderIdOf(await placeWith(s), "BuyPlaced");
      const before = await usage();
      await refused(integ.connect(user).cancelIntent(NONCE), "IntentUsed");
      expect(await integ.nonceCancelled(user.address, NONCE)).to.equal(false);
      expect((await integ.recs(id)).user).to.equal(user.address);
      expect(await usage()).to.deep.equal(before);
      await completeBuy(id);
      await refused(integ.connect(user).cancelIntent(NONCE), "IntentUsed");
      await refused(placeWith(s), "IntentUsed");
      expect(await bal(user.address)).to.equal(U(25));
    });

    it("only affects the caller's own nonce, whoever calls", async function () {
      await integ.connect(verifier).setVerified([stranger.address], true);
      for (const who of [operator, owner, verifier, stranger]) {
        await integ.connect(who).cancelIntent(NONCE);
        expect(await integ.nonceCancelled(who.address, NONCE)).to.equal(true);
      }
      expect(await integ.nonceCancelled(user.address, NONCE)).to.equal(false);
      await expect(placeWith(await signed())).to.emit(integ, "BuyPlaced");
      await refused(placeWith(await signed(NONCE, stranger)), "IntentCancelled");
      await expect(placeWith(await signed(NONCE + 1n, stranger))).to.emit(integ, "BuyPlaced");
    });

    it("is final and is recorded once", async function () {
      await integ.connect(user).cancelIntent(NONCE);
      await refused(integ.connect(user).cancelIntent(NONCE), "IntentCancelled");
      const events = await integ.queryFilter(integ.filters.NonceCancelled(user.address, NONCE));
      expect(events.length).to.equal(1);
      for (const s of [await signed(), await signed(NONCE, user, FAR - 1n)])
        await refused(placeWith(s), "IntentCancelled");
      await expect(placeWith(await signed(NONCE + 1n))).to.emit(integ, "BuyPlaced");
    });

    it("works while deposits are paused and for a suspended or unverified wallet", async function () {
      await integ.connect(operator).setPaused(true);
      await integ.connect(user).cancelIntent(NONCE);
      await integ.setPaused(false);
      await refused(placeWith(await signed()), "IntentCancelled");

      await integ.connect(operator).setSuspended(user.address, true);
      await integ.connect(operator).setVerified([user.address], false);
      await integ.connect(user).cancelIntent(NONCE + 1n);
      await integ.setSuspended(user.address, false);
      await integ.setVerified([user.address], true);
      await refused(placeWith(await signed(NONCE + 1n)), "IntentCancelled");
    });

    it("accepts the nonce of an expired signature, which stays unusable", async function () {
      const s = await signed(NONCE, user, BigInt(await time.latest()) + 60n);
      await time.increase(120);
      await integ.connect(user).cancelIntent(NONCE);
      await refused(placeWith(s), "IntentExpired");
      expect(await integ.nonceUsed(user.address, NONCE)).to.equal(false);
    });

    it("does not touch an order the wallet already has open", async function () {
      const id = await orderIdOf(await placeWith(await signed()), "BuyPlaced");
      const before = await usage();
      await integ.connect(user).cancelIntent(NONCE + 1n);
      expect(await usage()).to.deep.equal(before);
      await completeBuy(id);
      expect(await bal(user.address)).to.equal(U(25));
      expect(await usage()).to.deep.equal([0n, U(25), U(25)]);
      await refused(placeWith(await signed(NONCE + 1n)), "IntentCancelled");
    });

    it("can be sent by a delegated wallet without ETH, and not by its relayer alone", async function () {
      // An EIP-7702 wallet runs its delegate's code at its own address, so the integrator sees
      // the wallet as the caller while the relayer pays for gas.
      const wallet = ethers.Wallet.createRandom();
      const factory: any = await (
        await ethers.getContractFactory("Account1271Factory")
      ).deploy(stranger.address);
      const code = await ethers.provider.getCode(await factory.accountImplementation());
      await network.provider.send("hardhat_setCode", [wallet.address, code]);
      await integ.connect(verifier).setVerified([wallet.address], true);
      expect(await ethers.provider.getBalance(wallet.address)).to.equal(0n);

      const relayer = stranger;
      await integ.connect(relayer).cancelIntent(NONCE);
      expect(await integ.nonceCancelled(wallet.address, NONCE)).to.equal(false);
      const account = await ethers.getContractAt("Account1271", wallet.address, relayer);
      const data = integ.interface.encodeFunctionData("cancelIntent", [NONCE]);
      await expect(account.execute(integAddr, 0n, data))
        .to.emit(integ, "NonceCancelled")
        .withArgs(wallet.address, NONCE);
      await refused(placeWith(await signed(NONCE, wallet)), "IntentCancelled");
      await expect(placeWith(await signed(NONCE + 1n, wallet))).to.emit(integ, "BuyPlaced");
    });
  });

  describe("placement logs carry the order id the backend reads", function () {
    // The backend reads topics[1] of the integrator's BuyPlaced log.
    const placedIface = new ethers.Interface([
      "event BuyPlaced(uint256 indexed orderId, address indexed user, uint256 usdcAmount, uint256 circleId)",
    ]);

    async function placedLog(tx: any, name: string) {
      const rc = await tx.wait();
      const topic = placedIface.getEvent(name)!.topicHash;
      const logs = rc.logs.filter(
        (l: any) => l.address.toLowerCase() === integAddr.toLowerCase() && l.topics[0] === topic
      );
      expect(logs).to.have.lengthOf(1);
      return logs[0];
    }

    it("BuyPlaced: topics[1] is the Diamond order id the call returned", async function () {
      const dl = BigInt(await time.latest()) + 3600n;
      const p = P(80, CIRCLE, U(36000));
      const s = {
        user: user.address,
        nonce: 11n,
        deadline: dl,
        sig: await signIntent(1, p, 11n, dl),
      };
      const returned = await integ.connect(operator).placeBuyFor.staticCall(p, s);
      const log = await placedLog(await integ.connect(operator).placeBuyFor(p, s), "BuyPlaced");
      expect(BigInt(log.topics[1])).to.equal(returned);
      const ev = placedIface.parseLog(log)!;
      expect(ev.args.user).to.equal(user.address);
      expect(ev.args.usdcAmount).to.equal(U(80));
      expect(ev.args.circleId).to.equal(CIRCLE);
      const o = await diamond.getOrdersById(returned);
      expect(o.user).to.equal(proxyOf);
      expect(o.amount).to.equal(U(80));
    });
  });
  describe("fiatAmountLimit is the exact fiat amount (P2P.me answer 5)", function () {
    it("forwards the same 300.38 Bs displayed for 3 USDC at 100.123456", async function () {
      const p = P(3, CIRCLE, 300_380_000n);
      const call = await diamondCallOf(
        await integ.connect(operator).placeBuyFor(p, await intentFor(1, p))
      );
      expect(call.args.fiatAmountLimit).to.equal(300_380_000n);
    });

    it("BUY: the Diamond receives exactly the signed fiat; any other value is BadIntent", async function () {
      const dl = BigInt(await time.latest()) + 3600n;
      const exact = U(45_123.46);
      const p = P(100, CIRCLE, exact);
      const s = {
        user: user.address,
        nonce: 21n,
        deadline: dl,
        sig: await signIntent(1, p, 21n, dl),
      };
      for (const other of [exact - 1n, exact + 1n, 0n]) {
        await expect(
          integ.connect(operator).placeBuyFor({ ...p, fiatAmountLimit: other }, s)
        ).to.be.revertedWithCustomError(integ, "BadIntent");
      }
      const call = await diamondCallOf(await integ.connect(operator).placeBuyFor(p, s));
      expect(call.name).to.equal("placeB2BOrder");
      expect(call.args.fiatAmountLimit).to.equal(exact);
      expect(call.args.recipientAddr).to.equal(user.address);
      expect(call.args.user).to.equal(proxyOf);
      expect(call.args.circleId).to.equal(p.circleId);
      expect(call.args.preferredPaymentChannelConfigId).to.equal(p.pcConfigId);
      expect(call.args.pubKey).to.equal(p.pubKey);
      expect(call.args.currency).to.equal(p.currency);
    });
  });
  describe("limits", function () {
    it("over the per-user daily cap reverts OverUserDailyCap", async function () {
      await integ.setCaps(U(1000), U(1500), U(100000), 1);
      // The first BUY completes, so the second is limited by the daily volume only.
      await completeBuy(await orderIdOf(await buyFor(P(1000)), "BuyPlaced"));
      expect(await integ.inFlightBuys(user.address)).to.equal(0n);
      await expect(buyFor(P(501))).to.be.revertedWithCustomError(integ, "OverUserDailyCap");
      await expect(buyFor(P(500))).to.not.be.reverted;
    });

    it("over the integration-wide daily cap reverts OverGlobalDailyCap", async function () {
      await integ.setCaps(U(1000), U(3000), U(1200), 1);
      await integ.connect(verifier).setVerified([stranger.address], true);
      await buyFor(P(1000));
      await expect(buyFor(P(201), stranger)).to.be.revertedWithCustomError(
        integ,
        "OverGlobalDailyCap"
      );
    });

    it("a second open BUY for the same wallet reverts TooManyOpenOrders", async function () {
      await buyFor(P(10));
      await expect(buyFor(P(10))).to.be.revertedWithCustomError(integ, "TooManyOpenOrders");
    });

    it("setCaps refuses more than one in-flight BUY per wallet", async function () {
      await expect(integ.setCaps(U(1000), U(3000), U(100000), 2)).to.be.revertedWithCustomError(
        integ,
        "CapAboveCeiling"
      );
    });

    it("refuses placements when the open order cap is zero", async function () {
      await integ.setCaps(U(1000), U(3000), U(100000), 0);
      await expect(buyFor(P(10))).to.be.revertedWithCustomError(integ, "TooManyOpenOrders");
    });
  });

  describe("P2P.me's user blacklist", function () {
    const refused = (args: any[]) =>
      expect(buyFor(P(10)))
        .to.be.revertedWithCustomError(proxyIface, "CallFailed")
        .withArgs(integ.interface.encodeErrorResult(args[0], args.slice(1)));

    it("refuses a flagged wallet or a flagged proxy, and accepts once the flag is lifted", async function () {
      for (const who of [user.address, proxyOf]) {
        await rm.setUser(who, 5, 1, true);
        await refused(["Blacklisted", who]);
        await rm.setUser(who, 5, 1, false);
      }
      await expect(buyFor(P(10))).to.emit(integ, "BuyPlaced");
    });

    it("asks the Diamond for the ReputationManager at every placement", async function () {
      const next = await (await ethers.getContractFactory("MockReputationManager")).deploy();
      await next.setBlacklisted(user.address, true);
      await diamond.setReputationManager(await next.getAddress());
      await refused(["Blacklisted", user.address]);
      await diamond.setReputationManager(await rm.getAddress());
      await expect(buyFor(P(10))).to.emit(integ, "BuyPlaced");
    });

    it("stops the order when the blacklist cannot be read", async function () {
      // Zero, an address without code and a contract without rmusers.
      for (const bad of [ethers.ZeroAddress, stranger.address, await usdc.getAddress()]) {
        await diamond.setReputationManager(bad);
        await refused(["ConfigUnreadable"]);
      }
      const address = await rm.getAddress();
      await diamond.setReputationManager(address);
      await diamond.setNoReputationGetter(true);
      await refused(["ConfigUnreadable"]);
      await diamond.setNoReputationGetter(false);
      const code = await ethers.provider.getCode(address);
      await network.provider.send("hardhat_setCode", [address, "0x60406000f3"]); // two words, not three
      await refused(["ConfigUnreadable"]);
      await network.provider.send("hardhat_setCode", [address, code]);
      await expect(buyFor(P(10))).to.emit(integ, "BuyPlaced");
    });
  });

  describe("admin access control", function () {
    it("owner-only setters refuse everyone else", async function () {
      for (const call of [
        () => integ.connect(operator).setCaps(1, 1, 1, 1),
        () => integ.connect(operator).setOperator(stranger.address, true),
        () => integ.connect(operator).setCircle(1n, true),
      ]) {
        await expect(call()).to.be.revertedWithCustomError(integ, "OwnableUnauthorizedAccount");
      }
      await expect(
        integ.connect(stranger).setVerified([stranger.address], true)
      ).to.be.revertedWithCustomError(integ, "NotAuthorized");
      await expect(integ.connect(stranger).setPaused(true)).to.be.revertedWithCustomError(
        integ,
        "NotAuthorized"
      );
    });

    it("only the user or operator may cancel, and only the user may dispute", async function () {
      const id = await orderIdOf(await buyFor(P(10)), "BuyPlaced");
      await expect(integ.connect(stranger).cancel(id)).to.be.revertedWithCustomError(
        integ,
        "NotAuthorized"
      );
      await expect(integ.connect(operator).cancel(id))
        .to.emit(integ, "CancelRequested")
        .withArgs(id, operator.address);
      expect((await diamond.getOrdersById(id)).status).to.equal(4);
      await expect(integ.connect(user).cancel(999n)).to.be.revertedWithCustomError(
        integ,
        "UnknownOrder"
      );
      await expect(integ.connect(user).raiseDispute(999n, 1n)).to.be.revertedWithCustomError(
        integ,
        "UnknownOrder"
      );
    });

    it("once a merchant accepts, only the wallet can cancel, and only until it pays", async function () {
      const refuseOperator = (id: bigint, status: number) =>
        expect(integ.connect(operator).cancel(id))
          .to.be.revertedWithCustomError(integ, "OperatorCannotCancel")
          .withArgs(status);
      const accepted = await orderIdOf(await buyFor(P(10)), "BuyPlaced");
      await diamond.connect(merchant).simulateOrderAccepted(accepted);
      await refuseOperator(accepted, 1);
      expect(await integ.inFlightBuys(user.address)).to.equal(1n);
      await expect(integ.connect(user).cancel(accepted))
        .to.emit(integ, "CancelRequested")
        .withArgs(accepted, user.address);
      expect((await diamond.getOrdersById(accepted)).status).to.equal(4);

      const paid = await orderIdOf(await buyFor(P(10)), "BuyPlaced");
      await diamond.connect(merchant).simulateOrderAccepted(paid);
      await integ.connect(user).markPaid(paid);
      await refuseOperator(paid, 2);
      await expect(integ.connect(user).cancel(paid))
        .to.be.revertedWithCustomError(proxyIface, "CallFailed")
        .withArgs(diamondError("OrderStatusInvalid"));
    });

    it("the constructor rejects a zero Diamond or USDC", async function () {
      const F = await ethers.getContractFactory("KontigoRampIntegrator");
      await expect(
        F.deploy(ethers.ZeroAddress, await usdc.getAddress(), owner.address, 1, 1, 1)
      ).to.be.revertedWithCustomError(integ, "ZeroAddress");
      await expect(
        F.deploy(diamondAddr, ethers.ZeroAddress, owner.address, 1, 1, 1)
      ).to.be.revertedWithCustomError(integ, "ZeroAddress");
    });
  });

  describe("who may verify a wallet", function () {
    const refused = (call: Promise<unknown>, error = "NotAuthorized") =>
      expect(call).to.be.revertedWithCustomError(integ, error);

    it("never an operator, which can only withdraw a verification", async function () {
      await refused(integ.connect(operator).setVerified([stranger.address], true));
      await integ.connect(operator).setVerified([user.address], false);
      expect(await integ.verified(user.address)).to.equal(false);
      await refused(integ.connect(operator).setVerified([user.address], true));
      await expect(buyFor(P(10)))
        .to.be.revertedWithCustomError(integ, "NotVerified")
        .withArgs(user.address);
    });

    it("the owner, or a verifier that can do nothing else", async function () {
      await integ.setVerified([stranger.address], true);
      await integ.connect(verifier).setVerified([stranger.address], false);
      await integ.connect(verifier).setVerified([stranger.address, merchant.address], true);
      expect(await integ.verified(stranger.address)).to.equal(true);
      expect(await integ.verified(merchant.address)).to.equal(true);

      const id = await orderIdOf(await buyFor(P(10)), "BuyPlaced");
      const as = integ.connect(verifier);
      await refused(as.placeBuyFor(P(10), await intentFor(1, P(10), stranger)));
      await refused(as.markPaidFor(id, 0n, "0x"));
      await refused(as.cancel(id));
      await refused(as.raiseDisputeFor(id, 1n, 0n, "0x"));
      await refused(as.appealDispute(id));
      await refused(as.setPaused(true));
      for (const call of [
        as.setVerifier(verifier.address),
        as.setOperator(verifier.address, true),
        as.setCaps(1, 1, 1, 1),
        as.releaseFinishedOrder(id),
      ]) {
        await refused(call, "OwnableUnauthorizedAccount");
      }
    });

    it("the owner alone sets, replaces or removes the verifier", async function () {
      for (const other of [operator, verifier, stranger]) {
        await refused(
          integ.connect(other).setVerifier(other.address),
          "OwnableUnauthorizedAccount"
        );
      }
      await expect(integ.setVerifier(stranger.address))
        .to.emit(integ, "VerifierSet")
        .withArgs(stranger.address);
      await refused(integ.connect(verifier).setVerified([merchant.address], true));
      await integ.connect(stranger).setVerified([merchant.address], true);
      await integ.setVerifier(ethers.ZeroAddress);
      await refused(integ.connect(stranger).setVerified([merchant.address], false));
      await integ.setVerified([merchant.address], false);
    });

    it("the same key is never both operator and verifier", async function () {
      await expect(integ.setVerifier(operator.address))
        .to.be.revertedWithCustomError(integ, "RoleConflict")
        .withArgs(operator.address);
      await expect(integ.setOperator(verifier.address, true))
        .to.be.revertedWithCustomError(integ, "RoleConflict")
        .withArgs(verifier.address);
      await integ.setOperator(verifier.address, false);
      await integ.setOperator(operator.address, false);
      await integ.setVerifier(operator.address);
      await integ.setOperator(verifier.address, true);
      expect(await integ.verifier()).to.equal(operator.address);
    });
  });

  describe("the owner is never an operator", function () {
    const conflict = (call: Promise<unknown>, who: string) =>
      expect(call).to.be.revertedWithCustomError(integ, "RoleConflict").withArgs(who);

    it("refuses its own address as operator", async function () {
      await conflict(integ.setOperator(owner.address, true), owner.address);
      expect(await integ.operator(owner.address)).to.equal(false);
      await integ.setOperator(owner.address, false);
    });

    it("refuses to hand ownership to an operator until it is disabled", async function () {
      await integ.transferOwnership(operator.address);
      await conflict(integ.connect(operator).acceptOwnership(), operator.address);
      expect(await integ.owner()).to.equal(owner.address);
      await integ.setOperator(operator.address, false);
      await integ.connect(operator).acceptOwnership();
      expect(await integ.owner()).to.equal(operator.address);
      await integ.connect(operator).setOperator(owner.address, true);
      expect(await integ.operator(owner.address)).to.equal(true);
    });

    it("refuses the handoff if the pending owner is enabled as operator meanwhile", async function () {
      await integ.transferOwnership(stranger.address);
      await integ.setOperator(stranger.address, true);
      await conflict(integ.connect(stranger).acceptOwnership(), stranger.address);
      expect([await integ.owner(), await integ.pendingOwner()]).to.deep.equal([
        owner.address,
        stranger.address,
      ]);
      await integ.setOperator(stranger.address, false);
      await integ.connect(stranger).acceptOwnership();
      expect(await integ.owner()).to.equal(stranger.address);
    });
  });

  describe("an open order's record is never overwritten", function () {
    it("a BUY that comes back with the id of another user's open BUY reverts OrderIdInUse and that order keeps its record", async function () {
      const b = await orderIdOf(await buyFor(P(100)), "BuyPlaced");
      await integ.connect(verifier).setVerified([stranger.address], true);
      await diamond.setForceOrderId(b);
      await expect(buyFor(P(40), stranger))
        .to.be.revertedWithCustomError(integ, "OrderIdInUse")
        .withArgs(b);
      const r = await integ.recs(b);
      expect(r.user).to.equal(user.address);
      expect(r.amount).to.equal(U(100));
    });
  });
  describe("a placement needs a positive fiat amount", function () {
    it("placeBuyFor with fiatAmountLimit 0 reverts ZeroFiatAmount", async function () {
      const p = P(100, CIRCLE, 0n);
      await expect(
        integ.connect(operator).placeBuyFor(p, await intentFor(1, p))
      ).to.be.revertedWithCustomError(integ, "ZeroFiatAmount");
    });
  });

  describe("ownership cannot be renounced", function () {
    it("renounceOwnership reverts RenounceDisabled and the owner stays", async function () {
      await expect(integ.connect(owner).renounceOwnership()).to.be.revertedWithCustomError(
        integ,
        "RenounceDisabled"
      );
      expect(await integ.owner()).to.equal(owner.address);
    });
  });

  describe("deposit-only scope", function () {
    it("exposes no withdrawal, delivery or proxy return entry point", function () {
      for (const name of [
        "startSellFor",
        "restartSell",
        "deliverPayoutFor",
        "setSellFeeHeadroom",
        "sweep",
        "sellPaused",
        "escrowedTotal",
      ]) {
        expect(integ.interface.hasFunction(name), name).to.equal(false);
      }
    });
    it("only the operator places a signed BUY", async function () {
      const p = P(10);
      const intent = await intentFor(1, p);
      for (const who of [stranger, user]) {
        await expect(integ.connect(who).placeBuyFor(p, intent)).to.be.revertedWithCustomError(
          integ,
          "NotAuthorized"
        );
      }
      expect(await integ.nonceUsed(user.address, intent.nonce)).to.equal(false);
    });
    it("lets an accepted order complete while new placements are paused", async function () {
      const id = await orderIdOf(await buyFor(P(50)), "BuyPlaced");
      await integ.connect(operator).setPaused(true);
      await completeBuy(id);
      expect(await bal(user.address)).to.equal(U(50));
      await expect(buyFor(P(1))).to.be.revertedWithCustomError(integ, "EntryPaused");
    });
    it("reconciles a missed completion without crediting the wallet twice", async function () {
      const id = await orderIdOf(await buyFor(P(20)), "BuyPlaced");
      await integ.reconcile(id);
      expect(await integ.inFlightBuys(user.address)).to.equal(1n);
      await diamond.simulateOrderCompleteNoCallback(id);
      expect(await bal(user.address)).to.equal(U(20));
      await expect(integ.connect(stranger).reconcile(id))
        .to.emit(integ, "Reconciled")
        .withArgs(id, 3);
      await expect(integ.reconcile(id)).to.not.emit(integ, "Reconciled");
      expect(await integ.inFlightBuys(user.address)).to.equal(0n);
      expect(await integ.spentOf(user.address, await day())).to.equal(U(20));
      expect(await bal(user.address)).to.equal(U(20));
    });
  });

  describe("the USD 250 / 500 post-pilot limits", function () {
    beforeEach(async function () {
      await time.increaseTo(((await day()) + 1n) * 86400n + 10n);
      await integ.setCaps(U(250), U(500), U(1000), 1);
    });

    async function expire(callback = true) {
      const id = await orderIdOf(await buyFor(P(250)), "BuyPlaced");
      const placedDay = await day();
      await diamond.connect(merchant).simulateOrderAccepted(id);
      if (callback) await diamond.simulateOrderCancelled(id);
      else {
        await diamond.simulateOrderCancelledNoCallback(id);
        await integ.connect(stranger).reconcile(id);
      }
      expect(await integ.spentOf(user.address, placedDay)).to.equal(U(250));
      expect(await integ.globalSpentOf(placedDay)).to.equal(U(250));
      expect(await integ.inFlightBuys(user.address)).to.equal(0n);
      expect((await integ.recs(id)).user).to.equal(ethers.ZeroAddress);
      return { id, placedDay };
    }

    it("blocks the third 250 even if the first expired and was later recovered", async function () {
      await expect(buyFor(P(250.01))).to.be.revertedWithCustomError(integ, "OverPerTxCap");
      const { id, placedDay } = await expire();
      await completeBuy(await orderIdOf(await buyFor(P(250)), "BuyPlaced"));
      await expect(buyFor(P(250))).to.be.revertedWithCustomError(integ, "OverUserDailyCap");
      await diamond.simulateOrderComplete(id);
      await integ.reconcile(id);
      expect(await bal(user.address)).to.equal(U(500));
      expect(await integ.spentOf(user.address, placedDay)).to.equal(U(500));
      expect(await integ.globalSpentOf(placedDay)).to.equal(U(500));
      await expect(buyFor(P(0.01))).to.be.revertedWithCustomError(integ, "OverUserDailyCap");
    });

    it("retains the global reservation across wallets and starts a new UTC day independently", async function () {
      await integ.setCaps(U(250), U(500), U(250), 1);
      const { id, placedDay } = await expire();
      await integ.setVerified([stranger.address], true);
      await expect(buyFor(P(1), stranger)).to.be.revertedWithCustomError(
        integ,
        "OverGlobalDailyCap"
      );
      await time.increaseTo((placedDay + 1n) * 86400n + 10n);
      await buyFor(P(250), stranger);
      await diamond.simulateOrderComplete(id);
      expect(await integ.globalSpentOf(placedDay)).to.equal(U(250));
      expect(await integ.globalSpentOf(placedDay + 1n)).to.equal(U(250));
    });

    for (const nextDay of [false, true])
      for (const cancel of [false, true])
        for (const complete of [false, true]) {
          it(`counts once, next day ${nextDay}, cancellation callback ${cancel}, completion callback ${complete}`, async function () {
            const { id, placedDay } = await expire(cancel);
            if (nextDay) await time.increaseTo((placedDay + 1n) * 86400n + 10n);
            const next = await orderIdOf(await buyFor(P(30)), "BuyPlaced");
            if (!complete) await diamond.simulateOrderCompleteNoCallback(id);
            const tx = complete
              ? diamond.simulateOrderComplete(id)
              : integ.connect(stranger).reconcile(id);
            await expect(tx)
              .to.emit(integ, "BuyCompletionObserved")
              .withArgs(id, user.address, placedDay, U(250), true);
            await expect(integ.reconcile(id)).to.not.emit(integ, "BuyCompletionObserved");
            await expect(
              diamond.adminCallOnOrderComplete(integAddr, id, proxyOf, U(250), user.address)
            )
              .to.emit(integ, "LateCallback")
              .withArgs(id, true);
            expect(await integ.inFlightBuys(user.address)).to.equal(1n);
            expect((await integ.recs(next)).user).to.equal(user.address);
            for (const [d, v] of [
              [placedDay, U(nextDay ? 250 : 280)],
              [placedDay + 1n, U(nextDay ? 30 : 0)],
            ]) {
              expect(await integ.spentOf(user.address, d)).to.equal(v);
              expect(await integ.globalSpentOf(d)).to.equal(v);
            }
            expect(await bal(user.address)).to.equal(U(250));
          });
        }
    it("ignores duplicate and unrelated cancellation notifications", async function () {
      const { id, placedDay } = await expire();
      await buyFor(P(20));
      // The same local mock as the original callback, replayed after another placement.
      await ethers.provider.send("hardhat_setBalance", [diamondAddr, "0xde0b6b3a7640000"]);
      const callback = await ethers.getImpersonatedSigner(diamondAddr);
      try {
        for (const oldId of [id, 9999n]) {
          await expect(integ.connect(callback).onOrderCancel(oldId))
            .to.emit(integ, "LateCallback")
            .withArgs(oldId, false)
            .and.not.to.emit(integ, "BuyCancelled");
        }
      } finally {
        await ethers.provider.send("hardhat_stopImpersonatingAccount", [diamondAddr]);
      }
      expect(await integ.inFlightBuys(user.address)).to.equal(1n);
      expect(await integ.spentOf(user.address, placedDay)).to.equal(U(270));
      expect(await integ.globalSpentOf(placedDay)).to.equal(U(270));
    });

    it("does not reopen or overwrite an order while its recovery is pending", async function () {
      const { id, placedDay } = await expire();
      await expect(integ.connect(user).markPaid(id)).to.be.revertedWithCustomError(
        integ,
        "UnknownOrder"
      );
      await expect(integ.connect(operator).cancel(id)).to.be.revertedWithCustomError(
        integ,
        "UnknownOrder"
      );
      await diamond.setForceOrderId(id);
      await expect(buyFor(P(10))).to.be.revertedWithCustomError(integ, "OrderIdInUse");
      await expect(
        diamond.adminCallOnOrderComplete(integAddr, id, proxyOf, U(10), user.address)
      ).to.be.revertedWithCustomError(integ, "ConfigUnreadable");
      expect(await integ.globalSpentOf(placedDay)).to.equal(U(250));
    });
  });
  describe("wallet instructions and settlement", function () {
    const paidTypes = {
      MarkPaid: [
        { name: "orderId", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    };
    const signPaid = (id: bigint, deadline: bigint, signer = user) =>
      signer.signTypedData(domain(), paidTypes, { orderId: id, deadline });
    async function accept() {
      const id = await orderIdOf(await buyFor(P(250)), "BuyPlaced");
      await diamond.connect(merchant).simulateOrderAccepted(id);
      return { id, deadline: BigInt(await time.latest()) + 300n };
    }
    it("allows one gas-sponsored payment notice after acceptance and still waits for settlement", async function () {
      const { id, deadline } = await accept();
      const sig = await signPaid(id, deadline);
      await expect(integ.connect(operator).markPaidFor(id, deadline, sig))
        .to.emit(integ, "BuyPaidMarked")
        .withArgs(id, operator.address);
      expect((await diamond.getOrdersById(id)).status).to.equal(2);
      expect(await bal(user.address)).to.equal(0n);
      await expect(
        integ.connect(operator).markPaidFor(id, deadline, sig)
      ).to.be.revertedWithCustomError(integ, "AlreadyMarkedPaid");
      await expect(integ.connect(user).markPaid(id)).to.be.revertedWithCustomError(
        integ,
        "AlreadyMarkedPaid"
      );
      await diamond.simulateOrderComplete(id);
      expect(await bal(user.address)).to.equal(U(250));
      await diamond.setForceOrderId(id);
      await expect(buyFor(P(1))).to.be.revertedWithCustomError(integ, "OrderIdInUse");
    });
    it("requires the owner's signature for this order and deadline and a configured relayer", async function () {
      const { id, deadline } = await accept();
      const relay = integ.connect(operator);
      for (const sig of [
        await signPaid(id + 1n, deadline),
        await signPaid(id, deadline + 1n),
        await signPaid(id, deadline, stranger),
        (await intentFor(1, P(250))).sig,
      ]) {
        await expect(relay.markPaidFor(id, deadline, sig)).to.be.revertedWithCustomError(
          integ,
          "BadIntent"
        );
      }
      const sig = await signPaid(id, deadline);
      await expect(
        integ.connect(stranger).markPaidFor(id, deadline, sig)
      ).to.be.revertedWithCustomError(integ, "NotAuthorized");
      await time.increaseTo(deadline + 1n);
      await expect(relay.markPaidFor(id, deadline, sig)).to.be.revertedWithCustomError(
        integ,
        "IntentExpired"
      );
      expect((await integ.recs(id)).paid).to.equal(false);
    });
    it("keeps acceptance and cancellation under the Diamond's order rules", async function () {
      const id = await orderIdOf(await buyFor(P(250)), "BuyPlaced");
      const deadline = BigInt(await time.latest()) + 300n;
      const sig = await signPaid(id, deadline);
      await expect(
        integ.connect(operator).markPaidFor(id, deadline, sig)
      ).to.be.revertedWithCustomError(proxyIface, "CallFailed");
      expect((await integ.recs(id)).paid).to.equal(false);
      await diamond.simulateOrderCancelled(id);
      await expect(
        integ.connect(operator).markPaidFor(id, deadline, sig)
      ).to.be.revertedWithCustomError(integ, "UnknownOrder");
    });
    it("an operator suspends a wallet at once, and only the owner can lift it", async function () {
      const { id } = await accept();
      for (const other of [verifier, user, stranger]) {
        await expect(
          integ.connect(other).setSuspended(user.address, true)
        ).to.be.revertedWithCustomError(integ, "NotAuthorized");
      }
      await expect(integ.connect(operator).setSuspended(user.address, true))
        .to.emit(integ, "SuspendedSet")
        .withArgs(user.address, true);
      await integ.connect(operator).setVerified([user.address], false);
      await integ.connect(verifier).setVerified([user.address], true);
      for (const other of [operator, verifier]) {
        await expect(
          integ.connect(other).setSuspended(user.address, false)
        ).to.be.revertedWithCustomError(integ, "NotAuthorized");
      }
      await integ.connect(user).markPaid(id);
      await diamond.simulateOrderComplete(id);
      expect(await bal(user.address)).to.equal(U(250));
      await expect(buyFor(P(1)))
        .to.be.revertedWithCustomError(integ, "Suspended")
        .withArgs(user.address);
      await integ.setSuspended(user.address, false);
      await buyFor(P(1));
    });
    it("pauses and flags a changed route, never treating the advertised recipient as proof of credit", async function () {
      const { id } = await accept();
      await integ.connect(user).markPaid(id);
      await diamond.setUsdcThroughIntegrator(true);
      await expect(diamond.simulateOrderComplete(id))
        .to.emit(integ, "BuyRouteReview")
        .withArgs(id, user.address, U(250))
        .and.not.to.emit(integ, "BuyCompletionObserved");
      expect(await bal(user.address)).to.equal(0n);
      expect(await bal(integAddr)).to.equal(U(250));
      expect(await integ.buyPaused()).to.equal(true);
      expect(integ.interface.hasEvent("BuySettled")).to.equal(false);
      await diamond.setUsdcThroughIntegrator(false);
      await expect(integ.reconcile(id)).not.to.emit(integ, "BuyCompletionObserved");
      await expect(buyFor(P(1))).to.be.revertedWithCustomError(integ, "EntryPaused");
    });
    it("does not report normal completion if the settlement route cannot be read", async function () {
      const { id } = await accept();
      await diamond.setConfigReadable(false);
      await expect(diamond.simulateOrderComplete(id)).to.emit(integ, "BuyRouteReview");
      expect(await integ.buyPaused()).to.equal(true);
      expect(await bal(user.address)).to.equal(U(250));
    });
  });
  describe("wallets with code", function () {
    /** Places and marks paid through the operator, with `signer` signing for `wallet`. */
    async function relay(wallet: string, signer: any, paidSigner = signer) {
      await integ.connect(verifier).setVerified([wallet], true);
      const p = P(250);
      const deadline = BigInt(await time.latest()) + 3600n;
      const nonce = nextNonce++;
      const sig = await signIntent(1, p, nonce, deadline, signer, wallet);
      const signed = { user: wallet, nonce, deadline, sig };
      const id = await orderIdOf(await integ.connect(operator).placeBuyFor(p, signed), "BuyPlaced");
      await diamond.connect(merchant).simulateOrderAccepted(id);
      const types = {
        MarkPaid: [
          { name: "orderId", type: "uint256" },
          { name: "deadline", type: "uint256" },
        ],
      };
      const paid = await paidSigner.signTypedData(domain(), types, { orderId: id, deadline });
      await integ.connect(operator).markPaidFor(id, deadline, paid);
      await diamond.connect(merchant).simulateOrderComplete(id);
      expect(await bal(wallet)).to.equal(U(250));
    }

    it("accepts an ERC-1271 account's signatures and refuses another key's", async function () {
      const factory: any = await (
        await ethers.getContractFactory("Account1271Factory")
      ).deploy(stranger.address);
      const account = await factory["getAddress(address,uint256)"](user.address, 0n);
      await factory.createAccount(user.address, 0n);
      await expect(relay(account, stranger)).to.be.revertedWithCustomError(integ, "BadIntent");
      await relay(account, user);
    });

    it("accepts the wallet's own key whatever its EIP-7702 delegate answers, and no other key", async function () {
      const wallet = ethers.Wallet.createRandom();
      // The code a delegated wallet runs. This one does not implement isValidSignature.
      const delegate = await ethers.provider.getCode(await usdc.getAddress());
      await ethers.provider.send("hardhat_setCode", [wallet.address, delegate]);
      await expect(relay(wallet.address, stranger)).to.be.revertedWithCustomError(
        integ,
        "BadIntent"
      );
      await relay(wallet.address, wallet);
    });

    /** Pays and loses an order of `wallet`, then relays its dispute signed by `disputeSigner`. */
    async function dispute(wallet: string, signer: any, disputeSigner = signer) {
      await integ.connect(verifier).setVerified([wallet], true);
      const p = P(10);
      const deadline = BigInt(await time.latest()) + 3600n;
      const nonce = nextNonce++;
      const sig = await signIntent(1, p, nonce, deadline, signer, wallet);
      const signed = { user: wallet, nonce, deadline, sig };
      const id = await orderIdOf(await integ.connect(operator).placeBuyFor(p, signed), "BuyPlaced");
      await diamond.connect(merchant).simulateOrderAccepted(id);
      const uint = (name: string) => ({ name, type: "uint256" });
      const paid = await signer.signTypedData(
        domain(),
        { MarkPaid: [uint("orderId"), uint("deadline")] },
        { orderId: id, deadline }
      );
      await integ.connect(operator).markPaidFor(id, deadline, paid);
      await diamond.simulateOrderCancelled(id);
      await time.increase(16 * 60);
      const claim = await disputeSigner.signTypedData(
        domain(),
        { RaiseDispute: [uint("orderId"), uint("redactTransId"), uint("deadline")] },
        { orderId: id, redactTransId: 4821n, deadline }
      );
      await integ.connect(operator).raiseDisputeFor(id, 4821n, deadline, claim);
      expect(await diamond.disputeRedactTransId(id)).to.equal(4821n);
    }

    it("relays a dispute signed by an ERC-1271 account's key, and refuses another key's", async function () {
      const factory: any = await (
        await ethers.getContractFactory("Account1271Factory")
      ).deploy(stranger.address);
      const account = await factory["getAddress(address,uint256)"](user.address, 0n);
      await factory.createAccount(user.address, 0n);
      await dispute(account, user);
      await expect(dispute(account, user, stranger)).to.be.revertedWithCustomError(
        integ,
        "BadIntent"
      );
    });

    it("relays a dispute signed by the own key of a wallet with an EIP-7702 delegate", async function () {
      const wallet = ethers.Wallet.createRandom();
      const delegate = await ethers.provider.getCode(await usdc.getAddress());
      await ethers.provider.send("hardhat_setCode", [wallet.address, delegate]);
      await dispute(wallet.address, wallet);
      await expect(dispute(wallet.address, wallet, stranger)).to.be.revertedWithCustomError(
        integ,
        "BadIntent"
      );
    });

    it("refuses a payment notice from another key for a wallet with code", async function () {
      const wallet = ethers.Wallet.createRandom();
      const delegate = await ethers.provider.getCode(await usdc.getAddress());
      await ethers.provider.send("hardhat_setCode", [wallet.address, delegate]);
      await expect(relay(wallet.address, wallet, stranger)).to.be.revertedWithCustomError(
        integ,
        "BadIntent"
      );
      expect(await integ.inFlightBuys(wallet.address)).to.equal(1n);
    });
  });

  describe("internal pilot", function () {
    let pilot: any;
    beforeEach(async () => {
      pilot = await (
        await ethers.getContractFactory("KontigoRampIntegrator")
      ).deploy(diamondAddr, await usdc.getAddress(), owner.address, U(250), U(500), U(1000));
      await diamond.registerIntegrator(await pilot.getAddress(), await pilot.proxyImpl());
      await pilot.setOperator(operator.address, true);
      await pilot.setCircle(CIRCLE, true);
      await pilot.setCaps(U(5), U(5), U(100), 1);
      await pilot.setVerifier(verifier.address);
      await pilot.setVerified([user.address], true);
    });

    it("restricts enrollment to the owner and leaves caps unchanged on exit", async () => {
      expect(await pilot.pilot()).to.equal(true);
      for (const other of [operator, verifier]) {
        await expect(
          pilot.connect(other).setVerified([stranger.address], true)
        ).to.be.revertedWithCustomError(pilot, "NotAuthorized");
      }
      await pilot.connect(operator).setVerified([user.address], false);
      await expect(
        pilot.connect(verifier).setVerified([user.address], true)
      ).to.be.revertedWithCustomError(pilot, "NotAuthorized");
      await expect(buyFor(P(5), user, pilot)).to.be.revertedWithCustomError(pilot, "NotVerified");
      await expect(pilot.connect(operator).finishPilot()).to.be.revertedWithCustomError(
        pilot,
        "OwnableUnauthorizedAccount"
      );
      await expect(pilot.finishPilot()).to.emit(pilot, "PilotFinished");
      expect(await pilot.perTxCapUsdc()).to.equal(U(5));
      expect(await pilot.perUserDayCapUsdc()).to.equal(U(5));
      await pilot.connect(verifier).setVerified([stranger.address], true);
    });

    it("enforces the 5 USDC pilot limits independently of larger immutable ceilings", async () => {
      for (const [tx, daily] of [
        [U(5) + 1n, U(5)],
        [U(5), U(5) + 1n],
        [U(250), U(500)],
      ]) {
        await expect(pilot.setCaps(tx, daily, U(100), 1)).to.be.revertedWithCustomError(
          pilot,
          "CapAboveCeiling"
        );
      }
      await expect(buyFor(P(5.000001), user, pilot)).to.be.revertedWithCustomError(
        pilot,
        "OverPerTxCap"
      );
      const id = await diamond.getNextOrderId();
      await buyFor(P(5), user, pilot);
      await diamond.simulateOrderComplete(id);
      await expect(buyFor(P(1), user, pilot)).to.be.revertedWithCustomError(
        pilot,
        "OverUserDailyCap"
      );
    });

    it("requires VEN, circle 7, Pago Móvil channel 49 and whole céntimos", async () => {
      await pilot.setCircle(14n, true);
      await expect(buyFor(P(3, 14n), user, pilot)).to.be.revertedWithCustomError(
        pilot,
        "CircleNotAllowed"
      );
      for (const p of [
        { ...P(3), currency: ethers.encodeBytes32String("OTHER") },
        { ...P(3), pcConfigId: 0n },
        { ...P(3), pcConfigId: 50n },
      ]) {
        await expect(buyFor(p, user, pilot)).to.be.revertedWithCustomError(pilot, "InvalidMarket");
      }
      await expect(pilot.setMarket(VEN, 50n)).to.be.revertedWithCustomError(pilot, "InvalidMarket");
      await expect(buyFor(P(3, CIRCLE, 300_370_368n), user, pilot)).to.be.revertedWithCustomError(
        pilot,
        "FractionalCent"
      );
      await expect(buyFor(P(3, CIRCLE, 300_380_000n), user, pilot)).to.emit(pilot, "BuyPlaced");
    });

    it("rejects INR after the pilot without blocking other markets", async () => {
      await pilot.finishPilot();
      await expect(
        pilot.setMarket(ethers.encodeBytes32String("INR"), 50n)
      ).to.be.revertedWithCustomError(pilot, "InvalidMarket");
      expect(await pilot.marketCurrency()).to.equal(VEN);
      expect(await pilot.paymentChannel()).to.equal(49n);
      for (const code of ["BRL", "ARS"]) {
        const currency = ethers.encodeBytes32String(code);
        await expect(pilot.setMarket(currency, 50n))
          .to.emit(pilot, "MarketSet")
          .withArgs(currency, 50n);
      }
    });

    it("keeps market changes under owner control after the internal pilot", async () => {
      await pilot.finishPilot();
      const next = ethers.encodeBytes32String("VEN B2B");
      await expect(pilot.connect(operator).setMarket(next, 50n)).to.be.revertedWithCustomError(
        pilot,
        "OwnableUnauthorizedAccount"
      );
      await expect(pilot.setMarket(ZERO32, 50n)).to.be.revertedWithCustomError(
        pilot,
        "InvalidMarket"
      );
      await expect(pilot.setMarket(next, 0n)).to.be.revertedWithCustomError(pilot, "InvalidMarket");
      await expect(pilot.setMarket(next, 50n)).to.emit(pilot, "MarketSet").withArgs(next, 50n);
      await expect(buyFor(P(5), user, pilot)).to.be.revertedWithCustomError(pilot, "InvalidMarket");
      await buyFor({ ...P(5), currency: next, pcConfigId: 50n }, user, pilot);
    });
  });

  describe("manual settlement review", function () {
    async function mismatch(id: bigint) {
      const tx = await diamond.completeWithReport(id, U(250) + 1n, U(250), true);
      await expect(tx).to.emit(diamond, "MockIntegratorCallbackFailed");
      return tx.hash;
    }

    it("requires both signers after ownership transfers to a 2-of-2 Safe", async function () {
      const safe = await (
        await ethers.getContractFactory("MockSafe")
      ).deploy([owner.address, stranger.address], 2);
      const id = await orderIdOf(await buyFor(P(250)), "BuyPlaced");
      const hash = await mismatch(id);
      await integ.transferOwnership(await safe.getAddress());
      const accept = integ.interface.encodeFunctionData("acceptOwnership");
      await safe.exec(integAddr, accept, 1);
      await safe.connect(stranger).exec(integAddr, accept, 1);
      const resolve = integ.interface.encodeFunctionData("resolveAmountMismatch", [
        id,
        U(250),
        hash,
        0,
      ]);
      await expect(integ.resolveAmountMismatch(id, U(250), hash, 0)).to.be.revertedWithCustomError(
        integ,
        "OwnableUnauthorizedAccount"
      );
      await safe.exec(integAddr, resolve, 2);
      expect(await integ.inFlightBuys(user.address)).to.equal(1n);
      await expect(safe.connect(stranger).exec(integAddr, resolve, 2)).to.emit(
        integ,
        "BuyAmountReviewed"
      );
      expect(await integ.inFlightBuys(user.address)).to.equal(0n);
      expect(await bal(user.address)).to.equal(U(250));
    });

    it("requires a readable route and a matching completed order before paying a shortfall", async function () {
      const id = await orderIdOf(await buyFor(P(5)), "BuyPlaced");
      await diamond.setUsdcThroughIntegrator(true);
      const tx = await diamond.simulateOrderComplete(id);
      await diamond.setConfigReadable(false);
      await expect(integ.recoverMisroutedBuy(id, 0n, tx.hash, 0)).to.be.revertedWithCustomError(
        integ,
        "ConfigUnreadable"
      );
      await diamond.setConfigReadable(true);
      await diamond.setUsdcThroughIntegrator(false);
      await diamond.correctAmount(id, U(5) + 1n);
      await expect(integ.recoverMisroutedBuy(id, 0n, tx.hash, 0)).to.be.revertedWithCustomError(
        integ,
        "ConfigUnreadable"
      );
      expect(await bal(integAddr)).to.equal(U(5));
      await diamond.correctAmount(id, U(5));
      await integ.recoverMisroutedBuy(id, 0n, tx.hash, 0);
      expect(await bal(user.address)).to.equal(U(5));
    });

    it("holds an inconsistent completed order until the owner confirms the exact wallet credit once", async function () {
      await time.increaseTo(((await day()) + 1n) * 86400n + 10n);
      const id = await orderIdOf(await buyFor(P(250)), "BuyPlaced");
      const placed = await day();
      const hash = await mismatch(id);
      expect(await bal(user.address)).to.equal(U(250));
      for (let i = 0; i < 2; i++) {
        await expect(integ.reconcile(id)).to.be.revertedWithCustomError(integ, "ConfigUnreadable");
      }
      await time.increaseTo((placed + 1n) * 86400n + 10n);
      await expect(buyFor(P(1))).to.be.revertedWithCustomError(integ, "TooManyOpenOrders");
      await expect(integ.resolveAmountMismatch(id, U(250), hash, 0))
        .to.emit(integ, "BuyAmountReviewed")
        .withArgs(id, user.address, U(250), U(250) + 1n, hash, 0)
        .and.not.to.emit(integ, "BuyCompletionObserved")
        .and.not.to.emit(usdc, "Transfer");
      expect(await integ.inFlightBuys(user.address)).to.equal(0n);
      expect(await integ.spentOf(user.address, placed)).to.equal(U(250));
      expect(await integ.globalSpentOf(placed)).to.equal(U(250));
      expect(await integ.globalSpentOf(placed + 1n)).to.equal(0n);
      await buyFor(P(5));
      await expect(integ.resolveAmountMismatch(id, U(250), hash, 0)).to.be.revertedWithCustomError(
        integ,
        "UnknownOrder"
      );
      await integ.reconcile(id);
      expect(await integ.inFlightBuys(user.address)).to.equal(1n);
      expect(await bal(user.address)).to.equal(U(250));
    });

    it("refuses unverified amounts, wrong recipients, non-owners and non-terminal orders", async function () {
      const id = await orderIdOf(await buyFor(P(250)), "BuyPlaced");
      await expect(
        integ.resolveAmountMismatch(id, U(250), ethers.id("open"), 0)
      ).to.be.revertedWithCustomError(integ, "ConfigUnreadable");
      const hash = await mismatch(id);
      await expect(
        integ.connect(operator).resolveAmountMismatch(id, U(250), hash, 0)
      ).to.be.revertedWithCustomError(integ, "OwnableUnauthorizedAccount");
      await expect(
        integ.resolveAmountMismatch(id, U(250), ZERO32, 0)
      ).to.be.revertedWithCustomError(integ, "InvalidEvidence");
      await expect(
        integ.resolveAmountMismatch(id, U(250) - 1n, hash, 0)
      ).to.be.revertedWithCustomError(integ, "InvalidEvidence");
      await diamond.setReportedRecipient(id, stranger.address);
      await expect(integ.resolveAmountMismatch(id, U(250), hash, 0)).to.be.revertedWithCustomError(
        integ,
        "ConfigUnreadable"
      );
      expect(await integ.inFlightBuys(user.address)).to.equal(1n);
    });

    it("uses normal reconciliation exactly once if the Diamond corrects the amount", async function () {
      const id = await orderIdOf(await buyFor(P(250)), "BuyPlaced");
      const hash = await mismatch(id);
      await diamond.correctAmount(id, U(250));
      await expect(integ.resolveAmountMismatch(id, U(250), hash, 0)).to.be.revertedWithCustomError(
        integ,
        "InvalidEvidence"
      );
      await expect(integ.reconcile(id)).to.emit(integ, "BuyCompletionObserved");
      await expect(integ.reconcile(id)).not.to.emit(integ, "BuyCompletionObserved");
      expect(await bal(user.address)).to.equal(U(250));
    });

    it("refuses a transfer reference that already closed another mismatched order", async function () {
      const first = await orderIdOf(await buyFor(P(250)), "BuyPlaced");
      const used = await mismatch(first);
      await integ.resolveAmountMismatch(first, U(250), used, 0);
      const second = await orderIdOf(await buyFor(P(250)), "BuyPlaced");
      const own = await mismatch(second);
      await expect(
        integ.resolveAmountMismatch(second, U(250), used, 0)
      ).to.be.revertedWithCustomError(integ, "InvalidEvidence");
      expect(await integ.inFlightBuys(user.address)).to.equal(1n);
      await integ.resolveAmountMismatch(second, U(250), own, 0);
      expect(await integ.inFlightBuys(user.address)).to.equal(0n);
    });

    it("keeps a successor open when a cancelled BUY later completes with inconsistent reporting", async function () {
      const id = await orderIdOf(await buyFor(P(250)), "BuyPlaced");
      await integ.connect(operator).cancel(id);
      const second = await orderIdOf(await buyFor(P(5)), "BuyPlaced");
      await integ.resolveAmountMismatch(id, U(250), await mismatch(id), 0);
      expect(await integ.inFlightBuys(user.address)).to.equal(1n);
      expect((await integ.recs(second)).user).to.equal(user.address);
    });

    it("routes two diverted 5 USDC payments only to their own wallets once the direct route is restored", async function () {
      await time.increaseTo(((await day()) + 1n) * 86400n + 10n);
      await integ.setVerified([stranger.address], true);
      const a = await orderIdOf(await buyFor(P(5)), "BuyPlaced");
      const b = await orderIdOf(await buyFor(P(5), stranger), "BuyPlaced");
      await diamond.setUsdcThroughIntegrator(true);
      const first = await diamond.simulateOrderComplete(a);
      expect(await integ.buyPaused()).to.equal(true);
      const second = await diamond.simulateOrderComplete(b);
      expect(await bal(integAddr)).to.equal(U(10));
      await expect(integ.recoverMisroutedBuy(a, 0n, first.hash, 0)).to.be.revertedWithCustomError(
        integ,
        "RoutesThroughIntegrator"
      );
      await diamond.setUsdcThroughIntegrator(false);
      await expect(
        integ.connect(operator).recoverMisroutedBuy(a, 0n, first.hash, 0)
      ).to.be.revertedWithCustomError(integ, "OwnableUnauthorizedAccount");
      await expect(integ.recoverMisroutedBuy(a, 0n, first.hash, 0))
        .to.emit(integ, "BuyShortfallPaid")
        .withArgs(a, user.address, U(5), 0n, first.hash, 0);
      expect(await bal(user.address)).to.equal(U(5));
      expect(await bal(stranger.address)).to.equal(0n);
      expect(await bal(integAddr)).to.equal(U(5));
      await expect(integ.recoverMisroutedBuy(a, 0n, second.hash, 0)).to.be.revertedWithCustomError(
        integ,
        "UnknownOrder"
      );
      await expect(integ.recoverMisroutedBuy(b, 0n, first.hash, 0)).to.be.revertedWithCustomError(
        integ,
        "InvalidEvidence"
      );
      await integ.recoverMisroutedBuy(b, 0n, second.hash, 0);
      expect(await bal(stranger.address)).to.equal(U(5));
      expect(await bal(integAddr)).to.equal(0n);
      expect(await integ.buyPaused()).to.equal(true);
      expect(await integ.globalSpentOf(await day())).to.equal(U(10));
    });

    it("limits recovery to the verified shortfall and the balance observed for the incident", async function () {
      const id = await orderIdOf(await buyFor(P(5)), "BuyPlaced");
      await diamond.setUsdcThroughIntegrator(true);
      const tx = await diamond.completeWithReport(id, U(5), U(2), true);
      await diamond.setUsdcThroughIntegrator(false);
      await usdc.mint(integAddr, U(10));
      for (const credit of [0n, U(5), U(6)]) {
        await expect(
          integ.recoverMisroutedBuy(id, credit, tx.hash, 1)
        ).to.be.revertedWithCustomError(integ, "InvalidEvidence");
      }
      await expect(integ.recoverMisroutedBuy(id, U(2), ZERO32, 1)).to.be.revertedWithCustomError(
        integ,
        "InvalidEvidence"
      );
      await integ.recoverMisroutedBuy(id, U(2), tx.hash, 1);
      expect(await bal(user.address)).to.equal(U(5));
      expect(await bal(integAddr)).to.equal(U(10));
    });

    it("keeps a missed callback reviewable after route restoration, even on a late completion", async function () {
      const id = await orderIdOf(await buyFor(P(5)), "BuyPlaced");
      await integ.connect(operator).cancel(id);
      await buyFor(P(3));
      await diamond.setUsdcThroughIntegrator(true);
      const tx = await diamond.completeWithReport(id, U(5), 0n, false);
      await diamond.setUsdcThroughIntegrator(false);
      await expect(integ.connect(stranger).reconcile(id))
        .to.emit(integ, "BuyRouteReview")
        .and.not.to.emit(integ, "BuyCompletionObserved");
      await expect(integ.recoverMisroutedBuy(id, 0n, tx.hash, 0)).to.be.revertedWithCustomError(
        integ,
        "PauseRequired"
      );
      await integ.setPaused(true);
      await integ.recoverMisroutedBuy(id, 0n, tx.hash, 0);
      await integ.reconcile(id);
      expect(await integ.inFlightBuys(user.address)).to.equal(1n);
      expect(await bal(user.address)).to.equal(U(5));
    });

    it("keeps the review available if the transfer fails and checks the recorded recipient again", async function () {
      const id = await orderIdOf(await buyFor(P(5)), "BuyPlaced");
      await diamond.setUsdcThroughIntegrator(true);
      const tx = await diamond.simulateOrderComplete(id);
      await diamond.setUsdcThroughIntegrator(false);
      await diamond.setReportedRecipient(id, stranger.address);
      await expect(integ.recoverMisroutedBuy(id, 0n, tx.hash, 0)).to.be.revertedWithCustomError(
        integ,
        "ConfigUnreadable"
      );
      await diamond.setReportedRecipient(id, user.address);
      await usdc.burn(integAddr, 1n);
      await expect(integ.recoverMisroutedBuy(id, 0n, tx.hash, 0)).to.be.reverted;
      await usdc.mint(integAddr, 1n);
      await integ.recoverMisroutedBuy(id, 0n, tx.hash, 0);
      expect(await bal(user.address)).to.equal(U(5));
    });

    it("cannot use a normal completion or an empty incident to move unrelated funds", async function () {
      const a = await orderIdOf(await buyFor(P(5)), "BuyPlaced");
      const first = await diamond.simulateOrderComplete(a);
      const b = await orderIdOf(await buyFor(P(5)), "BuyPlaced");
      await diamond.setConfigReadable(false);
      const second = await diamond.simulateOrderComplete(b);
      await diamond.setConfigReadable(true);
      await usdc.mint(integAddr, U(10));
      for (const [id, hash, error] of [
        [a, first.hash, "UnknownOrder"],
        // The review of an unreadable route can be closed, but nothing arrived to pay out.
        [b, second.hash, "InvalidEvidence"],
        [888n, second.hash, "UnknownOrder"],
      ]) {
        await expect(integ.recoverMisroutedBuy(id, 0n, hash, 0)).to.be.revertedWithCustomError(
          integ,
          error
        );
      }
      expect(await bal(integAddr)).to.equal(U(10));
    });
  });

  describe("a finished order that no other path can close", function () {
    let id: bigint;
    let placedDay: bigint;

    beforeEach(async function () {
      id = await orderIdOf(await buyFor(P(250)), "BuyPlaced");
      placedDay = await day();
      await diamond.connect(merchant).simulateOrderAccepted(id);
    });

    const STUCK: [string, number, () => Promise<unknown>][] = [
      [
        "completed for another recipient",
        3,
        async () => {
          await diamond.simulateOrderCompleteNoCallback(id);
          await diamond.setReportedRecipient(id, stranger.address);
        },
      ],
      [
        "completed for another user",
        3,
        async () => {
          await diamond.simulateOrderCompleteNoCallback(id);
          await diamond.setReportedUser(id, stranger.address);
        },
      ],
      [
        "cancelled for another user",
        4,
        async () => {
          await diamond.simulateOrderCancelledNoCallback(id);
          await diamond.setReportedUser(id, stranger.address);
        },
      ],
    ];
    for (const [what, status, finish] of STUCK) {
      it(`lets the owner free the wallet when it reads as ${what}`, async function () {
        await finish();
        await expect(integ.reconcile(id)).to.be.revertedWithCustomError(integ, "ConfigUnreadable");
        await expect(buyFor(P(5))).to.be.revertedWithCustomError(integ, "TooManyOpenOrders");
        for (const other of [operator, user, stranger]) {
          await expect(integ.connect(other).releaseFinishedOrder(id)).to.be.revertedWithCustomError(
            integ,
            "OwnableUnauthorizedAccount"
          );
        }
        await usdc.mint(integAddr, U(1));
        const before = [await bal(user.address), await bal(integAddr)];
        await expect(integ.releaseFinishedOrder(id))
          .to.emit(integ, "BuySlotReleased")
          .withArgs(id, user.address, status);
        expect(await integ.inFlightBuys(user.address)).to.equal(0n);
        expect([await bal(user.address), await bal(integAddr)]).to.deep.equal(before);
        expect(await integ.spentOf(user.address, placedDay)).to.equal(U(250));
        expect(await integ.globalSpentOf(placedDay)).to.equal(U(250));

        const next = await orderIdOf(await buyFor(P(5)), "BuyPlaced");
        await expect(integ.releaseFinishedOrder(id)).to.be.revertedWithCustomError(
          integ,
          "UnknownOrder"
        );
        expect(await integ.inFlightBuys(user.address)).to.equal(1n);
        expect((await integ.recs(next)).user).to.equal(user.address);
      });
    }

    it("records a cancellation once, even if the owner releases the order before reconcile", async function () {
      await diamond.simulateOrderCancelledNoCallback(id);
      await expect(integ.releaseFinishedOrder(id))
        .to.emit(integ, "BuySlotReleased")
        .withArgs(id, user.address, 4)
        .and.to.emit(integ, "BuyCancelled")
        .withArgs(id, user.address);
      await expect(integ.reconcile(id)).not.to.emit(integ, "BuyCancelled");
      // The Diamond's own callback arriving afterwards does not record it again.
      await network.provider.send("hardhat_setBalance", [diamondAddr, "0xde0b6b3a7640000"]);
      const callback = await ethers.getImpersonatedSigner(diamondAddr);
      await expect(integ.connect(callback).onOrderCancel(id))
        .to.emit(integ, "LateCallback")
        .withArgs(id, false);
      await network.provider.send("hardhat_stopImpersonatingAccount", [diamondAddr]);
      const recorded = await integ.queryFilter(integ.filters.BuyCancelled(id));
      expect(recorded.length).to.equal(1);
      // Completed later by an admin: still recorded once, as a recovered order.
      await diamond.simulateOrderCompleteNoCallback(id);
      await expect(integ.reconcile(id))
        .to.emit(integ, "BuyCompletionObserved")
        .withArgs(id, user.address, placedDay, U(250), true);
    });

    for (const how of ["the callback", "reconcile"]) {
      it(`has nothing left to release or record after ${how}`, async function () {
        if (how === "reconcile") {
          await diamond.simulateOrderCancelledNoCallback(id);
          await integ.reconcile(id);
        } else await diamond.simulateOrderCancelled(id);
        await expect(integ.releaseFinishedOrder(id)).to.be.revertedWithCustomError(
          integ,
          "UnknownOrder"
        );
        const recorded = await integ.queryFilter(integ.filters.BuyCancelled(id));
        expect(recorded.length).to.equal(1);
      });
    }

    it("does not report a completed order as cancelled", async function () {
      await diamond.simulateOrderCompleteNoCallback(id);
      await expect(integ.releaseFinishedOrder(id)).not.to.emit(integ, "BuyCancelled");
    });

    it("refuses an unknown order and any order that has not finished", async function () {
      await expect(integ.releaseFinishedOrder(999n)).to.be.revertedWithCustomError(
        integ,
        "UnknownOrder"
      );
      const refused = (status: number) =>
        expect(integ.releaseFinishedOrder(id))
          .to.be.revertedWithCustomError(integ, "OrderNotFinished")
          .withArgs(status);
      await refused(1);
      await integ.connect(user).markPaid(id);
      await refused(2);
      expect(await integ.inFlightBuys(user.address)).to.equal(1n);
      await diamond.connect(merchant).simulateOrderComplete(id);
      await integ.connect(verifier).setVerified([stranger.address], true);
      id = await orderIdOf(await buyFor(P(5), stranger), "BuyPlaced");
      await refused(0);
    });

    it("keeps the record, so a corrected order still completes once and leaves a newer one open", async function () {
      await diamond.simulateOrderCompleteNoCallback(id);
      await diamond.setReportedRecipient(id, stranger.address);
      await integ.releaseFinishedOrder(id);
      const next = await orderIdOf(await buyFor(P(5)), "BuyPlaced");
      await diamond.setReportedRecipient(id, user.address);
      await expect(integ.reconcile(id))
        .to.emit(integ, "BuyCompletionObserved")
        .withArgs(id, user.address, placedDay, U(250), true);
      await expect(integ.reconcile(id)).not.to.emit(integ, "BuyCompletionObserved");
      expect((await integ.recs(next)).user).to.equal(user.address);
      expect(await integ.inFlightBuys(user.address)).to.equal(1n);
      expect(await integ.spentOf(user.address, placedDay)).to.equal(U(255));
    });

    it("cannot skip the review of diverted USDC", async function () {
      await diamond.setUsdcThroughIntegrator(true);
      const tx = await diamond.completeWithReport(id, U(250), 0n, false);
      await diamond.setUsdcThroughIntegrator(false);
      await integ.releaseFinishedOrder(id);
      await expect(integ.reconcile(id)).to.emit(integ, "BuyRouteReview");
      await integ.setPaused(true);
      await integ.recoverMisroutedBuy(id, 0n, tx.hash, 0);
      expect(await bal(user.address)).to.equal(U(250));
    });
  });

  describe("a Diamond upgrade that adds a field to the order's dispute", function () {
    beforeEach(async function () {
      // Same address and storage, with the previous code behind the new getter.
      const previous = ethers.dataSlice(ethers.id("kontigo:previous-diamond"), 12);
      const code = await ethers.provider.getCode(diamondAddr);
      await network.provider.send("hardhat_setCode", [previous, code]);
      const grown = await (
        await ethers.getContractFactory("MockGrownOrderDiamond")
      ).deploy(previous);
      const upgraded = await ethers.provider.getCode(await grown.getAddress());
      await network.provider.send("hardhat_setCode", [diamondAddr, upgraded]);
    });

    it("changes the layout every typed reader expects", async function () {
      const id = await orderIdOf(await buyFor(P(10)), "BuyPlaced");
      await expect(diamond.getOrdersById(id)).to.be.rejected;
      const old = diamond.interface.getFunction("getOrdersById").format("full");
      const added = old.replace("uint256 accountNumber)", "uint256 accountNumber, uint256 added)");
      expect(added).to.not.equal(old);
      const o = await new ethers.Contract(diamondAddr, [added], ethers.provider).getOrdersById(id);
      expect([o.id, o.user, o.recipientAddr, o.amount, o.currency]).to.deep.equal([
        id,
        proxyOf,
        user.address,
        U(10),
        VEN,
      ]);
    });

    it("still cancels, reconciles, disputes and releases orders", async function () {
      const cancelled = await orderIdOf(await buyFor(P(10)), "BuyPlaced");
      await integ.connect(operator).cancel(cancelled);
      expect(await integ.inFlightBuys(user.address)).to.equal(0n);

      const paid = await orderIdOf(await buyFor(P(10)), "BuyPlaced");
      await diamond.connect(merchant).simulateOrderAccepted(paid);
      await expect(integ.connect(operator).cancel(paid))
        .to.be.revertedWithCustomError(integ, "OperatorCannotCancel")
        .withArgs(1);
      await integ.connect(user).markPaid(paid);
      await diamond.simulateOrderCancelledNoCallback(paid);
      await expect(integ.reconcile(paid)).to.emit(integ, "BuyCancelled");
      await time.increase(16 * 60);
      await integ.connect(user).raiseDispute(paid, 4821n);
      expect(await diamond.disputeRedactTransId(paid)).to.equal(4821n);

      const silent = await orderIdOf(await buyFor(P(10)), "BuyPlaced");
      await diamond.simulateOrderCompleteNoCallback(silent);
      await expect(integ.reconcile(silent)).to.emit(integ, "BuyCompletionObserved");

      const stuck = await orderIdOf(await buyFor(P(10)), "BuyPlaced");
      await diamond.simulateOrderCompleteNoCallback(stuck);
      await diamond.setReportedRecipient(stuck, stranger.address);
      await expect(integ.reconcile(stuck)).to.be.revertedWithCustomError(integ, "ConfigUnreadable");
      await integ.releaseFinishedOrder(stuck);
      expect(await integ.inFlightBuys(user.address)).to.equal(0n);
    });

    it("still pays a diverted order and closes a review and an amount mismatch", async function () {
      await integ.setVerified([stranger.address], true);
      const diverted = await orderIdOf(await buyFor(P(5)), "BuyPlaced");
      const delivered = await orderIdOf(await buyFor(P(5), stranger), "BuyPlaced");
      await diamond.setUsdcThroughIntegrator(true);
      const lost = await diamond.completeWithReport(diverted, U(5), 0n, true);
      await diamond.setUsdcThroughIntegrator(false);
      const paid = await diamond.completeWithReport(delivered, U(5), U(5), false);
      await expect(integ.reconcile(delivered)).to.emit(integ, "BuyRouteReview");
      await integ.recoverMisroutedBuy(diverted, 0n, lost.hash, 0);
      await expect(integ.resolveDeliveredBuy(delivered, U(5), paid.hash, 0)).to.emit(
        integ,
        "BuyDeliveryReviewed"
      );
      expect([await bal(user.address), await bal(stranger.address)]).to.deep.equal([U(5), U(5)]);

      await integ.setPaused(false);
      const wrong = await orderIdOf(await buyFor(P(10)), "BuyPlaced");
      const tx = await diamond.completeWithReport(wrong, U(10) + 1n, U(10), true);
      await expect(integ.resolveAmountMismatch(wrong, U(10), tx.hash, 0))
        .to.emit(integ, "BuyAmountReviewed")
        .withArgs(wrong, user.address, U(10), U(10) + 1n, tx.hash, 0);
      expect(await integ.inFlightBuys(user.address)).to.equal(0n);
    });

    it("changes nothing if the order cannot be read at all", async function () {
      const id = await orderIdOf(await buyFor(P(10)), "BuyPlaced");
      await network.provider.send("hardhat_setCode", [diamondAddr, "0x"]);
      for (const call of [integ.reconcile(id), integ.releaseFinishedOrder(id)]) {
        await expect(call).to.be.revertedWithCustomError(integ, "ConfigUnreadable");
      }
      expect(await integ.inFlightBuys(user.address)).to.equal(1n);
    });
  });

  describe("a manual review identifies the order the Diamond returns", function () {
    type Field = [type: string, value: any];
    const coder = ethers.AbiCoder.defaultAbiCoder();
    const encode = (fields: Field[]) =>
      coder.encode([`tuple(${fields.map((f) => f[0])})`], [fields.map((f) => f[1])]);
    /** Position of each member of the order. The dispute is one member of four words. */
    const AT = { user: 6, recipient: 7, status: 11, type: 12, dispute: 13, id: 14, account: 17 };
    const [CURRENCY, CIRCLE, END] = [19, 21, 22];

    const insert =
      (at: number, ...added: Field[]) =>
      (fields: Field[]) =>
        encode([...fields.slice(0, at), ...added, ...fields.slice(at)]);
    const set = (at: number, value: any) => (fields: Field[]) =>
      fields.map((f, i): Field => (i === at ? [f[0], value] : f));
    /** The dispute with more members at its end. */
    const grow =
      (...added: Field[]) =>
      (fields: Field[]) =>
        fields.map(
          ([type, value], i): Field =>
            i === AT.dispute
              ? [
                  `${type.slice(0, -1)},${added.map((a) => a[0])})`,
                  [...value, ...added.map((a) => a[1])],
                ]
              : [type, value]
        );
    /** Changes one 32-byte word of the reply. Word 0 is the offset, so member words start at 1. */
    const patch = (word: number, value: bigint) => (reply: string) =>
      ethers.concat([
        ethers.dataSlice(reply, 0, 32 * word),
        ethers.toBeHex(value, 32),
        ethers.dataSlice(reply, 32 * (word + 1)),
      ]);
    const wordOf = (reply: string, word: number) =>
      BigInt(ethers.dataSlice(reply, 32 * word, 32 * (word + 1)));

    let upgraded: any;
    let ids: Record<"diverted" | "delivered" | "mismatched", bigint>;
    let hashes: string[];
    let fieldsOf: Map<bigint, Field[]>;

    beforeEach(async function () {
      const wallets = [user, stranger, merchant];
      await integ.setVerified(
        wallets.map((w) => w.address),
        true
      );
      const placed: bigint[] = [];
      for (const [i, amount] of [5, 5, 10].entries())
        placed.push(await orderIdOf(await buyFor(P(amount), wallets[i]), "BuyPlaced"));
      const [diverted, delivered, mismatched] = placed;
      ids = { diverted, delivered, mismatched };
      const wrong = await diamond.completeWithReport(mismatched, U(10) + 1n, U(10), true);
      await diamond.setUsdcThroughIntegrator(true);
      const lost = await diamond.completeWithReport(diverted, U(5), 0n, true);
      await diamond.setUsdcThroughIntegrator(false);
      const paid = await diamond.completeWithReport(delivered, U(5), U(5), false);
      await integ.reconcile(delivered);
      hashes = [lost.hash, paid.hash, wrong.hash];

      // The real reply of each order, with text and accounts as a live order has.
      fieldsOf = new Map();
      const types = diamond.interface.getFunction("getOrdersById").outputs[0].components;
      for (const id of [diverted, delivered, mismatched]) {
        const order = [...(await diamond.getOrdersById(id))];
        order[9] = "encrypted payment details";
        order[15] = "cd".repeat(64);
        order[16] = "encrypted merchant details";
        order[18] = [11n, 12n, 13n];
        fieldsOf.set(
          id,
          order.map(
            (value, i): Field => [types[i].format("sighash"), i === 13 ? [...value] : value]
          )
        );
      }

      const previous = ethers.dataSlice(ethers.id("kontigo:previous-diamond"), 12);
      const code = await ethers.provider.getCode(diamondAddr);
      await network.provider.send("hardhat_setCode", [previous, code]);
      const mock = await (
        await ethers.getContractFactory("MockGrownOrderDiamond")
      ).deploy(previous);
      const grown = await ethers.provider.getCode(await mock.getAddress());
      await network.provider.send("hardhat_setCode", [diamondAddr, grown]);
      upgraded = await ethers.getContractAt("MockGrownOrderDiamond", diamondAddr);
    });

    async function answer(reply: (fields: Field[], id: bigint) => string) {
      for (const [id, fields] of fieldsOf) await upgraded.setOrderReply(id, reply(fields, id));
    }
    const recover = () => integ.recoverMisroutedBuy(ids.diverted, 0n, hashes[0], 0);
    const resolve = () => integ.resolveDeliveredBuy(ids.delivered, U(5), hashes[1], 0);
    const correct = () => integ.resolveAmountMismatch(ids.mismatched, U(10), hashes[2], 0);

    async function worksOnce() {
      await expect(recover())
        .to.emit(integ, "BuyShortfallPaid")
        .withArgs(ids.diverted, user.address, U(5), 0n, hashes[0], 0);
      await expect(resolve())
        .to.emit(integ, "BuyDeliveryReviewed")
        .withArgs(ids.delivered, stranger.address, U(5), hashes[1], 0);
      await expect(correct())
        .to.emit(integ, "BuyAmountReviewed")
        .withArgs(ids.mismatched, merchant.address, U(10), U(10) + 1n, hashes[2], 0);
      const paid = [user, stranger, merchant].map((w) => bal(w.address));
      expect(await Promise.all(paid)).to.deep.equal([U(5), U(5), U(10)]);
      expect(await integ.inFlightBuys(merchant.address)).to.equal(0n);
      for (const again of [recover, resolve, correct])
        await expect(again()).to.be.revertedWithCustomError(integ, "UnknownOrder");
    }
    async function refusesAll() {
      for (const call of [recover, resolve, correct])
        await expect(call()).to.be.revertedWithCustomError(integ, "ConfigUnreadable");
      expect(await bal(user.address)).to.equal(0n);
      expect(await integ.inFlightBuys(merchant.address)).to.equal(1n);
    }

    const word = (value: bigint): Field => ["uint256", value];
    const SUPPORTED: [string, (fields: Field[]) => string][] = [
      ["today's layout", encode],
      ["one more field in the dispute", (f) => encode(grow(word(7n))(f))],
      [
        "three more fields in the dispute",
        (f) => encode(grow(word(1n), ["bool", true], ["address", diamondAddr])(f)),
      ],
      ["a fixed-size field between the dispute and the ID", insert(AT.id, word(7n))],
      ["a fixed-size field at the end of the order", insert(END, word(7n))],
      ["a text field at the end of the order", insert(END, ["string", "x".repeat(40)])],
      ["both the dispute and the order grown", (f) => insert(END, word(7n))(grow(word(7n))(f))],
    ];
    for (const [name, layout] of SUPPORTED) {
      it(`works with ${name}`, async function () {
        await answer(layout);
        await worksOnce();
      });

      it(`refuses another order, state, type, wallet or currency with ${name}`, async function () {
        for (const [at, value] of [
          [AT.id, 999n],
          [AT.id, 0n],
          [AT.status, 2],
          [AT.status, 4],
          [AT.type, 1],
          [AT.type, 2],
          [AT.user, stranger.address],
          [AT.recipient, operator.address],
          [CURRENCY, ethers.encodeBytes32String("BRL")],
          [CURRENCY, ZERO32],
        ] as const) {
          await answer((fields) => layout(set(at, value)(fields)));
          await refusesAll();
        }
        await answer(layout);
        await worksOnce();
      });
    }

    it("refuses an order the Diamond attributes to another integrator", async function () {
      for (const id of fieldsOf.keys()) await diamond.setReportedIntegrator(id, operator.address);
      await answer(encode);
      await refusesAll();
    });

    const UNKNOWN: [string, (fields: Field[]) => string][] = [
      ["a text field in the dispute", (f) => encode(grow(["string", "note"])(f))],
      [
        "a text field in the dispute among other new fields",
        (f) => insert(END, word(1n), word(2n), word(3n), word(4n))(grow(["string", "note"])(f)),
      ],
      ["a field before the user", insert(AT.user, word(3n))],
      ["a field before the status", insert(AT.status, word(3n))],
      ["a field right after the ID", insert(AT.id + 1, word(7n))],
      ["a field among the account fields", insert(AT.account, word(7n))],
      ["a field right before the currency", insert(CURRENCY, word(7n))],
      ["a text field before the ID", insert(AT.id, ["string", "note"])],
      [
        "the two account fields swapped",
        (f) => encode([...f.slice(0, 17), f[18], f[17], ...f.slice(19)]),
      ],
      ["one field fewer", (f) => encode(f.filter((_, i) => i !== AT.account))],
    ];
    const MALFORMED: [string, (reply: string) => string][] = [
      ["an empty reply", () => "0x"],
      ["a reply of zeroes", (r) => ethers.zeroPadBytes("0x", ethers.dataLength(r))],
      ["only the fixed part", (r) => ethers.dataSlice(r, 0, 26 * 32)],
      ["a reply cut in the accounts", (r) => ethers.dataSlice(r, 0, ethers.dataLength(r) - 32)],
      ["another offset for the order", patch(0, 64n)],
      ["an unaligned first text field", (r) => patch(9, wordOf(r, 9) + 1n)(r)],
      ["a first text field inside the fixed part", patch(9, 24n * 32n)],
      ["a first text field past the end", patch(9, 1n << 200n)],
      ["a second text field elsewhere", (r) => patch(10, wordOf(r, 10) + 32n)(r)],
      ["another offset for the user's key", (r) => patch(19, wordOf(r, 19) + 32n)(r)],
      ["another offset for the merchant's details", (r) => patch(20, wordOf(r, 20) + 32n)(r)],
      ["another offset for the accounts", (r) => patch(22, wordOf(r, 22) + 32n)(r)],
      [
        "every text and list field unaligned",
        (r) =>
          [9, 10, 19, 20, 22].reduce(
            (x, at) => patch(at, wordOf(x, at) + 1n)(x),
            ethers.concat([r, ZERO32])
          ),
      ],
      [
        "a text length that overflows",
        (r) => patch(1 + Number(wordOf(r, 9) / 32n), ethers.MaxUint256)(r),
      ],
      [
        "an account count that overflows",
        (r) => patch(1 + Number(wordOf(r, 22) / 32n), 1n << 251n)(r),
      ],
      ["extra bits in the user", (r) => patch(7, wordOf(r, 7) | (1n << 200n))(r)],
      ["extra bits in the recipient", (r) => patch(8, wordOf(r, 8) | (1n << 200n))(r)],
      ["extra bits in the status", (r) => patch(12, 256n + 3n)(r)],
      ["extra bits in the type", (r) => patch(13, 256n)(r)],
    ];
    for (const [name, reply] of [
      ...UNKNOWN,
      ...MALFORMED.map(([name, change]): [string, (f: Field[]) => string] => [
        name,
        (f) => change(encode(f)),
      ]),
    ]) {
      it(`refuses ${name}`, async function () {
        await answer(reply);
        await refusesAll();
        await answer(encode);
        await worksOnce();
      });
    }

    it("refuses a reply whose fields fit in two places, even if one of them has the right order", async function () {
      await answer((fields, id) => {
        // The order is another one. Its circle and seven new words at the end imitate the end of
        // the expected order: ID, three offsets and currency.
        const decoy = insert(
          END,
          ...Array.from({ length: 7 }, (_, i) => word(i === 4 ? BigInt(VEN) : 0n))
        );
        let reply = decoy(set(CIRCLE, id)(set(AT.id, 999n)(fields)));
        for (const [from, to] of [
          [19, 26],
          [20, 27],
          [22, 29],
        ])
          reply = patch(to, wordOf(reply, from))(reply);
        return reply;
      });
      await refusesAll();
    });
  });

  describe("small-order threshold", function () {
    const PRICE = 100_123_456n;
    const setThreshold = (threshold: bigint) => diamond.setBuyPrice(VEN, PRICE, threshold, 50_000n);
    const at = (usdcAmount: bigint): Params => ({ ...P(0), usdcAmount });

    /** A refused placement keeps the nonce, the slot, the volume and the wallet's proxy unused. */
    async function expectRefused(p: Params, error: string, args: any[] = []) {
      const intent = await intentFor(1, p);
      const next = await diamond.getNextOrderId();
      await expect(integ.connect(operator).placeBuyFor(p, intent))
        .to.be.revertedWithCustomError(integ, error)
        .withArgs(...args);
      expect(await integ.nonceUsed(user.address, intent.nonce)).to.equal(false);
      expect(await integ.inFlightBuys(user.address)).to.equal(0n);
      expect(await integ.spentOf(user.address, await day())).to.equal(0n);
      expect(await integ.globalSpentOf(await day())).to.equal(0n);
      expect(await diamond.getNextOrderId()).to.equal(next);
      expect((await integ.recs(next)).user).to.equal(ethers.ZeroAddress);
      expect(await ethers.provider.getCode(proxyOf)).to.equal("0x");
      return { p, intent };
    }

    for (const [name, amount] of [
      ["below", 2_000_000n - 1n],
      ["exactly at", 2_000_000n],
    ] as const) {
      it(`refuses an amount ${name} the threshold and records nothing`, async function () {
        await setThreshold(U(2));
        await expectRefused(at(amount), "SmallOrderNotSupported", [amount, U(2)]);
      });
    }

    it("places the first amount above the threshold with the exact signed fiat", async function () {
      await setThreshold(U(2));
      const p = { ...at(U(2) + 1n), fiatAmountLimit: 200_250_000n };
      const tx = await buyFor(p);
      const { args } = await diamondCallOf(tx);
      expect(args.amount).to.equal(U(2) + 1n);
      expect(args.fiatAmountLimit).to.equal(200_250_000n);
      expect(await integ.spentOf(user.address, await day())).to.equal(U(2) + 1n);
    });

    for (const amount of [2.5, 5]) {
      it(`places a ${amount} USDC pilot order at the live 2 USDC threshold`, async function () {
        await setThreshold(U(2));
        await integ.setCaps(U(5), U(5), U(100), 1);
        await expect(buyFor(P(amount, CIRCLE, 500_620_000n))).to.emit(integ, "BuyPlaced");
      });
    }

    it("follows the Diamond's threshold in both directions for the same signed intent", async function () {
      await setThreshold(U(3));
      const { p, intent } = await expectRefused(P(2.5), "SmallOrderNotSupported", [U(2.5), U(3)]);
      await setThreshold(U(2));
      const id = await orderIdOf(await integ.connect(operator).placeBuyFor(p, intent), "BuyPlaced");
      // A later increase does not affect an order that is already open.
      await setThreshold(U(10));
      await completeBuy(id);
      expect(await bal(user.address)).to.equal(U(2.5));
      await expect(buyFor(P(10)))
        .to.be.revertedWithCustomError(integ, "SmallOrderNotSupported")
        .withArgs(U(10), U(10));
    });

    it("reads the threshold of the order's own currency", async function () {
      await setThreshold(U(2));
      await diamond.setBuyPrice(ethers.encodeBytes32String("INR"), PRICE, U(10), 50_000n);
      await expect(buyFor(P(5))).to.emit(integ, "BuyPlaced");
    });

    it("accepts any positive amount when the Diamond reports a zero threshold", async function () {
      await setThreshold(0n);
      await expect(buyFor(at(1n))).to.emit(integ, "BuyPlaced");
    });

    for (const [name, fault] of [
      ["reverts", 1],
      ["returns no data", 2],
    ] as const) {
      it(`refuses placement when the threshold getter ${name}`, async function () {
        await setThreshold(U(2));
        await diamond.setThresholdFault(fault);
        await expectRefused(P(5), "ConfigUnreadable");
      });
    }

    it("keeps settling open orders when the threshold getter is unavailable", async function () {
      const id = await orderIdOf(await buyFor(P(5)), "BuyPlaced");
      await diamond.setThresholdFault(1);
      await completeBuy(id);
      expect(await bal(user.address)).to.equal(U(5));
      expect(await integ.inFlightBuys(user.address)).to.equal(0n);
    });
  });

  describe("route review attribution and closing", function () {
    const place = async (who = user, amount = 5) =>
      orderIdOf(await buyFor(P(amount), who), "BuyPlaced");
    /** Complete while the Diamond routes to the integrator, then restore the direct route. */
    async function divert(id: bigint, amount: number, toWallet = 0, notify = false) {
      await diamond.setUsdcThroughIntegrator(true);
      const tx = await diamond.completeWithReport(id, U(amount), U(toWallet), notify);
      await diamond.setUsdcThroughIntegrator(false);
      return tx;
    }
    /** The wallet receives everything directly, but the integrator is not called. */
    const deliverSilently = (id: bigint) => diamond.simulateOrderCompleteNoCallback(id);
    const reviewOf = async (id: bigint) => {
      const r = await integ.routeReviews(id);
      return { wallet: r.wallet, expected: r.expected, limit: r.limit };
    };
    const NO_REVIEW = { wallet: ethers.ZeroAddress, expected: 0n, limit: 0n };
    const open = (who: SignerWithAddress, expected: bigint, limit = expected) => ({
      wallet: who.address,
      expected,
      limit,
    });

    beforeEach(async function () {
      // Keep each case within one UTC day.
      await time.increaseTo(((await day()) + 1n) * 86400n + 10n);
      await integ.setVerified([stranger.address], true);
    });

    it("completes B normally when only A's earlier 5 USDC is in the integrator", async function () {
      const a = await place(user);
      const txA = await divert(a, 5, 0, true);
      expect(await integ.buyPaused()).to.equal(true);
      await integ.setPaused(false);
      const b = await place(stranger);
      await deliverSilently(b);
      expect(await bal(stranger.address)).to.equal(U(5));
      expect(await bal(integAddr)).to.equal(U(5));

      await expect(integ.reconcile(b))
        .to.emit(integ, "BuyCompletionObserved")
        .withArgs(b, stranger.address, await day(), U(5), false)
        .and.not.to.emit(integ, "BuyRouteReview");
      expect(await reviewOf(b)).to.deep.equal(NO_REVIEW);
      expect(await reviewOf(a)).to.deep.equal(open(user, U(5)));

      await integ.setPaused(true);
      await integ.recoverMisroutedBuy(a, 0n, txA.hash, 0);
      await expect(
        integ.recoverMisroutedBuy(b, 0n, ethers.id("b"), 0)
      ).to.be.revertedWithCustomError(integ, "UnknownOrder");
      expect(await bal(user.address)).to.equal(U(5));
      expect(await bal(stranger.address)).to.equal(U(5));
      expect(await integ.globalSpentOf(await day())).to.equal(U(10));
    });

    it("attributes missed callbacks the same way whichever order is reconciled first", async function () {
      const a = await place(user);
      const txA = await divert(a, 5);
      const b = await place(stranger);
      await deliverSilently(b);
      // Anyone can choose this sequence. It must not consume A's right to a review.
      await expect(integ.connect(merchant).reconcile(b)).to.emit(integ, "BuyCompletionObserved");
      await expect(integ.connect(merchant).reconcile(a))
        .to.emit(integ, "BuyRouteReview")
        .withArgs(a, user.address, U(5));
      expect(await reviewOf(b)).to.deep.equal(NO_REVIEW);
      expect(await reviewOf(a)).to.deep.equal(open(user, U(5)));
      await integ.setPaused(true);
      await integ.recoverMisroutedBuy(a, 0n, txA.hash, 0);
      expect(await bal(user.address)).to.equal(U(5));
    });

    it("still reviews a diverted order after an earlier balance was recovered", async function () {
      const a = await place(user);
      const txA = await divert(a, 5);
      await integ.reconcile(a);
      const b = await place(stranger);
      const txB = await divert(b, 5);
      await integ.setPaused(true);
      await integ.recoverMisroutedBuy(a, 0n, txA.hash, 0);
      // The balance equals the one at B's placement, but this 5 USDC belongs to B.
      expect(await bal(integAddr)).to.equal(U(5));
      await expect(integ.reconcile(b)).to.emit(integ, "BuyRouteReview");
      await integ.recoverMisroutedBuy(b, 0n, txB.hash, 0);
      expect(await bal(stranger.address)).to.equal(U(5));
      expect(await bal(integAddr)).to.equal(0n);
    });

    it("does not review later orders because of a residual balance", async function () {
      await usdc.mint(integAddr, 1n);
      for (let i = 0; i < 3; i++) {
        const id = await place();
        await deliverSilently(id);
        await expect(integ.reconcile(id))
          .to.emit(integ, "BuyCompletionObserved")
          .and.not.to.emit(integ, "BuyRouteReview");
      }
      expect(await bal(integAddr)).to.equal(1n);
    });

    it("limits a review to USDC that arrived while the order was open", async function () {
      await usdc.mint(integAddr, U(10));
      const id = await place();
      const tx = await divert(id, 5, 2);
      await integ.reconcile(id);
      expect(await reviewOf(id)).to.deep.equal(open(user, U(5), U(3)));
      await integ.setPaused(true);
      await expect(integ.recoverMisroutedBuy(id, 0n, tx.hash, 1)).to.be.revertedWithCustomError(
        integ,
        "InvalidEvidence"
      );
      await integ.recoverMisroutedBuy(id, U(2), tx.hash, 1);
      expect(await bal(user.address)).to.equal(U(5));
      expect(await bal(integAddr)).to.equal(U(10));
    });

    it("never raises a review's limit above the signed amount", async function () {
      const id = await place();
      await usdc.mint(integAddr, U(3));
      await divert(id, 5);
      await integ.reconcile(id);
      expect(await reviewOf(id)).to.deep.equal(open(user, U(5)));
    });

    it("completes normally when a concurrent diversion has already been recovered", async function () {
      const a = await place(user);
      const b = await place(stranger);
      const txA = await divert(a, 5, 0, true);
      await integ.recoverMisroutedBuy(a, 0n, txA.hash, 0);
      await deliverSilently(b);
      await expect(integ.reconcile(b)).to.emit(integ, "BuyCompletionObserved");
      expect(await reviewOf(b)).to.deep.equal(NO_REVIEW);
    });

    it("lets the Safe close an ambiguous review once without moving USDC or limits", async function () {
      // Both orders were open when 5 USDC arrived, so the contract cannot tell them apart.
      const a = await place(user);
      const b = await place(stranger);
      const txA = await divert(a, 5, 0, true);
      const txB = await deliverSilently(b);
      await expect(integ.reconcile(b)).to.emit(integ, "BuyRouteReview");
      expect(await reviewOf(b)).to.deep.equal(open(stranger, U(5)));
      await integ.recoverMisroutedBuy(a, 0n, txA.hash, 0);
      await integ.setPaused(false);
      const successor = await place(stranger, 3);
      const today = await day();
      const usage = async () => [
        await integ.spentOf(stranger.address, today),
        await integ.globalSpentOf(today),
        await integ.inFlightBuys(stranger.address),
        await bal(stranger.address),
        await bal(integAddr),
        await integ.buyPaused(),
      ];
      const before = await usage();

      await expect(integ.resolveDeliveredBuy(b, U(5), txB.hash, 0))
        .to.emit(integ, "BuyDeliveryReviewed")
        .withArgs(b, stranger.address, U(5), txB.hash, 0)
        .and.not.to.emit(usdc, "Transfer");
      expect(await usage()).to.deep.equal(before);
      expect(before.slice(0, 3)).to.deep.equal([U(8), U(13), 1n]);
      expect((await integ.recs(successor)).user).to.equal(stranger.address);
      expect(await reviewOf(b)).to.deep.equal(NO_REVIEW);

      await expect(
        integ.resolveDeliveredBuy(b, U(5), ethers.id("again"), 0)
      ).to.be.revertedWithCustomError(integ, "UnknownOrder");
      await integ.setPaused(true);
      await usdc.mint(integAddr, U(5));
      await expect(
        integ.recoverMisroutedBuy(b, 0n, ethers.id("again"), 0)
      ).to.be.revertedWithCustomError(integ, "UnknownOrder");
      await expect(integ.reconcile(b)).not.to.emit(integ, "Reconciled");
      expect(await reviewOf(b)).to.deep.equal(NO_REVIEW);
    });

    it("closes a review raised by dust and leaves the next order unaffected", async function () {
      const id = await place();
      await usdc.mint(integAddr, 1n);
      const tx = await deliverSilently(id);
      await integ.reconcile(id);
      expect(await reviewOf(id)).to.deep.equal(open(user, U(5), 1n));
      await integ.resolveDeliveredBuy(id, U(5), tx.hash, 0);
      const next = await place();
      await deliverSilently(next);
      await expect(integ.reconcile(next)).to.emit(integ, "BuyCompletionObserved");
      expect(await bal(integAddr)).to.equal(1n);
    });

    it("lets dust after a missed callback open a review, never move more than the dust or hold the slot", async function () {
      const id = await place();
      const tx = await deliverSilently(id);
      await usdc.connect(merchant).mint(integAddr, 1n);
      await expect(integ.connect(merchant).reconcile(id)).to.emit(integ, "BuyRouteReview");
      expect(await reviewOf(id)).to.deep.equal(open(user, U(5), 1n));
      expect(await integ.inFlightBuys(user.address)).to.equal(0n);
      await integ.setPaused(true);
      await expect(integ.recoverMisroutedBuy(id, 0n, tx.hash, 0)).to.be.revertedWithCustomError(
        integ,
        "InvalidEvidence"
      );
      // More dust later does not raise the limit or replace the evidence.
      await usdc.mint(integAddr, U(5));
      await integ.reconcile(id);
      expect(await reviewOf(id)).to.deep.equal(open(user, U(5), 1n));
      await integ.resolveDeliveredBuy(id, U(5), tx.hash, 0);
      expect(await bal(user.address)).to.equal(U(5));
      expect(await bal(integAddr)).to.equal(U(5) + 1n);
    });

    it("closes the review of a direct delivery whose route could not be read", async function () {
      const id = await place();
      await diamond.setConfigReadable(false);
      const tx = await diamond.simulateOrderComplete(id);
      expect(await reviewOf(id)).to.deep.equal(open(user, U(5), 0n));
      await expect(integ.resolveDeliveredBuy(id, U(5), tx.hash, 0)).to.emit(
        integ,
        "BuyDeliveryReviewed"
      );
      expect(await bal(user.address)).to.equal(U(5));
    });

    it("accepts only the owner's exact, unused evidence for a matching completed order", async function () {
      const a = await place(user);
      const b = await place(stranger);
      const txA = await divert(a, 5);
      const txB = await deliverSilently(b);
      await expect(integ.resolveDeliveredBuy(b, U(5), txB.hash, 0)).to.be.revertedWithCustomError(
        integ,
        "UnknownOrder"
      );
      await integ.reconcile(a);
      await integ.reconcile(b);
      for (const who of [operator, stranger]) {
        await expect(
          integ.connect(who).resolveDeliveredBuy(b, U(5), txB.hash, 0)
        ).to.be.revertedWithCustomError(integ, "OwnableUnauthorizedAccount");
      }
      for (const [credit, hash] of [
        [0n, txB.hash],
        [U(5) - 1n, txB.hash],
        [U(5) + 1n, txB.hash],
        [U(5), ZERO32],
      ]) {
        await expect(integ.resolveDeliveredBuy(b, credit, hash, 0)).to.be.revertedWithCustomError(
          integ,
          "InvalidEvidence"
        );
      }
      await diamond.setReportedRecipient(b, user.address);
      await expect(integ.resolveDeliveredBuy(b, U(5), txB.hash, 0)).to.be.revertedWithCustomError(
        integ,
        "ConfigUnreadable"
      );
      await diamond.setReportedRecipient(b, stranger.address);
      await diamond.correctAmount(b, U(5) + 1n);
      await expect(integ.resolveDeliveredBuy(b, U(5), txB.hash, 0)).to.be.revertedWithCustomError(
        integ,
        "ConfigUnreadable"
      );
      await diamond.correctAmount(b, U(5));

      // One receipt reference serves one resolution, whichever path uses it.
      await integ.setPaused(true);
      await integ.recoverMisroutedBuy(a, 0n, txA.hash, 0);
      await expect(integ.resolveDeliveredBuy(b, U(5), txA.hash, 0)).to.be.revertedWithCustomError(
        integ,
        "InvalidEvidence"
      );
      expect(await reviewOf(b)).to.deep.equal(open(stranger, U(5)));
      await integ.resolveDeliveredBuy(b, U(5), txB.hash, 0);
    });

    it("cannot pay a diverted order with evidence that already closed another review", async function () {
      const a = await place(user);
      const b = await place(stranger);
      const txA = await divert(a, 5);
      const txB = await deliverSilently(b);
      await integ.reconcile(a);
      await integ.reconcile(b);
      await integ.resolveDeliveredBuy(b, U(5), txB.hash, 0);
      await integ.setPaused(true);
      await expect(integ.recoverMisroutedBuy(a, 0n, txB.hash, 0)).to.be.revertedWithCustomError(
        integ,
        "InvalidEvidence"
      );
      await integ.recoverMisroutedBuy(a, 0n, txA.hash, 0);
      expect(await bal(user.address)).to.equal(U(5));
      expect(await bal(stranger.address)).to.equal(U(5));
      expect(await bal(integAddr)).to.equal(0n);
    });

    for (const diverted of [false, true]) {
      it(`handles a late completion ${diverted ? "diverted" : "delivered"} without a callback and keeps the successor open`, async function () {
        await usdc.mint(integAddr, 7n);
        const id = await place();
        await integ.connect(operator).cancel(id);
        const placed = await day();
        await time.increaseTo((placed + 1n) * 86400n + 10n);
        const successor = await place(user, 3);
        const tx = diverted ? await divert(id, 5) : await deliverSilently(id);
        if (diverted) {
          await expect(integ.reconcile(id)).to.emit(integ, "BuyRouteReview");
          await integ.setPaused(true);
          await integ.recoverMisroutedBuy(id, 0n, tx.hash, 0);
        } else {
          await expect(integ.reconcile(id))
            .to.emit(integ, "BuyCompletionObserved")
            .withArgs(id, user.address, placed, U(5), true);
        }
        expect(await bal(user.address)).to.equal(U(5));
        expect(await bal(integAddr)).to.equal(7n);
        expect(await integ.inFlightBuys(user.address)).to.equal(1n);
        expect((await integ.recs(successor)).user).to.equal(user.address);
        expect(await integ.spentOf(user.address, placed)).to.equal(U(5));
        expect(await integ.spentOf(user.address, placed + 1n)).to.equal(U(3));
      });
    }
  });
});
