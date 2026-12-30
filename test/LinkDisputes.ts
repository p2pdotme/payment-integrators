import { expect } from "chai";
import hre, { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { SignerWithAddress } from "@nomicfoundation/hardhat-ethers/signers";
import { deployRouter, deployTerminal, linkIdOf } from "./helpers/merchantTerminal";

const SECTOR = ethers.encodeBytes32String("Retail");

/**
 * Disputes on payment-link orders.
 *
 * WHY THIS EXISTS
 * The Diamond accepts `raiseDispute` only from `order.user`, and a link order's
 * `order.user` is the merchant's proxy — which has no key. Before this change
 * nobody could dispute a link order on-chain: not the customer, not the
 * merchant. Now:
 *
 *   - the CUSTOMER disputes through the Router, with their own EIP-712
 *     signature over (link, order, last 4 digits), sent by the link wallet;
 *   - the MERCHANT disputes their own link order directly on the integrator.
 *
 * Both reach the Diamond as the merchant's proxy. The Diamond keeps every rule
 * of its own (cancelled after being marked paid, 15 min to 24 h, once), and
 * the MockDiamond models them so the tests below prove they still bind.
 */
describe("Link-order disputes", function () {
  let owner: SignerWithAddress;
  let merchant1: SignerWithAddress;
  let merchant2: SignerWithAddress;
  let agent1: SignerWithAddress;
  let agent2: SignerWithAddress;
  let customer: SignerWithAddress;
  let attacker: SignerWithAddress;

  let mockUsdc: any;
  let mockDiamond: any;
  let integrator: any;
  let router: any;
  let erc721Client: any;
  let proxy1: any; // merchant1's UserProxy, for its CallFailed error

  const USDC = (n: number) => ethers.parseUnits(n.toString(), 6);
  const UNIT_PRICE = USDC(10);
  const PRODUCT_ID = 1;
  const INR = ethers.encodeBytes32String("INR");
  const enc = (l: string) => ethers.keccak256(ethers.toUtf8Bytes("enc-payout:" + l));
  const PK = "04" + "ab".repeat(64);
  const CONFIG = ethers.hexlify(ethers.toUtf8Bytes("cfg"));
  const LAST4 = 4821n;
  /** The merchant's own dispute opens 6 h after placement (the customer goes first). */
  const MERCHANT_DELAY = 6 * 3600;

  const SALT = ethers.id("salt-1");
  const SALT2 = ethers.id("salt-2");
  let LINK: string;
  let LINK2: string;
  let LINK_M2: string;

  beforeEach(async function () {
    [, merchant1, merchant2, agent1, agent2, customer, attacker] = await ethers.getSigners();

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

    router = await deployRouter(await integrator.getAddress());
    await integrator.setTrustedRelayer(await router.getAddress());

    LINK = linkIdOf(merchant1.address, SALT);
    LINK2 = linkIdOf(merchant1.address, SALT2);
    LINK_M2 = linkIdOf(merchant2.address, SALT);
  });

  // ─── Helpers ──────────────────────────────────────────────────────

  const mkLink = (salt: string, as = merchant1) =>
    integrator.connect(as).createLink(salt, UNIT_PRICE, INR, 0, 0, CONFIG);

  const register = (id: string, agent: SignerWithAddress, as = merchant1) =>
    router.connect(as).registerAgent(id, agent.address);

  async function domain(on: any = router) {
    return {
      name: "P2P LinkRouter",
      version: "1",
      chainId: (await ethers.provider.getNetwork()).chainId,
      verifyingContract: await on.getAddress(),
    };
  }

  const ORDER_TYPES = [
    { name: "linkId", type: "bytes32" },
    { name: "orderId", type: "uint256" },
  ];
  const DISPUTE_TYPES = {
    Dispute: [...ORDER_TYPES, { name: "redactTransId", type: "uint256" }],
  };

  /** The customer's dispute signature, as the pay page makes it (lib/paymentLinks.ts). */
  async function disputeSig(
    id: string,
    orderId: bigint,
    last4 = LAST4,
    who = customer,
    on: any = router
  ) {
    return who.signTypedData(await domain(on), DISPUTE_TYPES, {
      linkId: id,
      orderId,
      redactTransId: last4,
    });
  }

  async function sig(action: "MarkPaid" | "Cancel", id: string, orderId: bigint, who = customer) {
    return who.signTypedData(await domain(), { [action]: ORDER_TYPES }, { linkId: id, orderId });
  }

  async function lastOrderId(): Promise<bigint> {
    const evs = await router.queryFilter(router.filters.OrderPlaced());
    return evs[evs.length - 1].args[1];
  }

  /** Place on `id`, LP accepts, customer marks paid. */
  async function paidOrder(id = LINK, agent = agent1): Promise<bigint> {
    await router
      .connect(agent)
      .place(id, erc721Client.target, PRODUCT_ID, 1, INR, 0, PK, customer.address);
    const orderId = await lastOrderId();
    await mockDiamond.simulateOrderAccepted(orderId);
    await router.connect(agent).markPaid(id, orderId, await sig("MarkPaid", id, orderId));
    return orderId;
  }

  /**
   * The case a dispute is for: the customer paid and marked it, but the order
   * was cancelled anyway (the LP said no money arrived), and 15 minutes have
   * passed since placement.
   */
  async function cancelledAfterPaying(id = LINK, agent = agent1): Promise<bigint> {
    const orderId = await paidOrder(id, agent);
    await mockDiamond.simulateOrderCancelled(orderId);
    await time.increase(15 * 60);
    return orderId;
  }

  async function proxyOf(m: SignerWithAddress) {
    return ethers.getContractAt("UserProxy", await integrator.proxyAddress(m.address));
  }

  /** When the order was placed, as the Diamond has it: the 6 h and the 24 h count from here. */
  const placedAt = async (orderId: bigint) =>
    Number((await mockDiamond.getOrdersById(orderId)).placedTimestamp);

  /**
   * `call` goes through the caller's OWN proxy, but `who` never placed an order, so
   * there is no contract at that address. Such a call fails without an error to name.
   */
  async function expectNoProxyToReach(who: SignerWithAddress, call: Promise<unknown>) {
    await expect(call).to.be.revertedWithoutReason();
    expect(await ethers.provider.getCode(await integrator.proxyAddress(who.address))).to.equal(
      "0x"
    );
  }

  /** The Diamond refuses `call` with `error`; merchant1's proxy wraps that in CallFailed. */
  const refusedByDiamond = (call: Promise<unknown>, error: string) =>
    expect(call)
      .to.be.revertedWithCustomError(proxy1, "CallFailed")
      .withArgs(mockDiamond.interface.encodeErrorResult(error, []));

  beforeEach(async function () {
    await mkLink(SALT);
    await register(LINK, agent1);
    proxy1 = await proxyOf(merchant1);
  });

  // ─── The customer's dispute, through the Router ───────────────────

  describe("the customer disputes through the Router", function () {
    it("files the dispute on the Diamond as the merchant's proxy, with the last 4 digits", async function () {
      const orderId = await cancelledAfterPaying();

      await expect(
        router.connect(agent1).dispute(LINK, orderId, LAST4, await disputeSig(LINK, orderId))
      )
        .to.emit(router, "OrderDisputed")
        .withArgs(LINK, orderId)
        .and.to.emit(mockDiamond, "MockDisputeRaised")
        .withArgs(orderId, await integrator.proxyAddress(merchant1.address), LAST4);

      const o = await mockDiamond.getOrdersById(orderId);
      expect(o.disputeInfo.status).to.equal(1); // raised (raisedBy stays 0 = USER)
      expect(o.disputeInfo.raisedBy).to.equal(0);
      expect(o.disputeInfo.redactTransId).to.equal(LAST4);
    });

    it("the digest is the one the pay page signs (disputeDigest == EIP-712 typed data)", async function () {
      const orderId = await cancelledAfterPaying();
      const expected = ethers.TypedDataEncoder.hash(await domain(), DISPUTE_TYPES, {
        linkId: LINK,
        orderId,
        redactTransId: LAST4,
      });
      expect(await router.disputeDigest(LINK, orderId, LAST4)).to.equal(expected);
      expect(await router.disputeDigest(LINK, orderId, LAST4)).to.not.equal(
        await router.cancelDigest(LINK, orderId)
      );
    });

    it("works while paused and with link orders switched off — it protects a customer who paid", async function () {
      const orderId = await cancelledAfterPaying();
      await integrator.pause();
      await integrator.setLinkOrdersEnabled(false);
      await router.connect(agent1).dispute(LINK, orderId, LAST4, await disputeSig(LINK, orderId));
      expect((await mockDiamond.getOrdersById(orderId)).disputeInfo.status).to.equal(1);
    });
  });

  // ─── Who may file it ──────────────────────────────────────────────

  describe("only the order's own customer can authorise it", function () {
    it("refuses a signature from anyone else, including the link wallet itself", async function () {
      const orderId = await cancelledAfterPaying();
      for (const who of [attacker, agent1, merchant1]) {
        await expect(
          router
            .connect(agent1)
            .dispute(LINK, orderId, LAST4, await disputeSig(LINK, orderId, LAST4, who))
        ).to.be.revertedWithCustomError(router, "BadCustomerSignature");
      }
    });

    it("binds the last 4 digits: the link wallet cannot file different ones", async function () {
      const orderId = await cancelledAfterPaying();
      await expect(
        router.connect(agent1).dispute(LINK, orderId, 1111n, await disputeSig(LINK, orderId, LAST4))
      ).to.be.revertedWithCustomError(router, "BadCustomerSignature");
    });

    it("a mark-paid or cancel signature cannot be replayed as a dispute", async function () {
      const orderId = await cancelledAfterPaying();
      for (const action of ["MarkPaid", "Cancel"] as const) {
        await expect(
          router.connect(agent1).dispute(LINK, orderId, LAST4, await sig(action, LINK, orderId))
        ).to.be.revertedWithCustomError(router, "BadCustomerSignature");
      }
    });

    it("a dispute signature for another Router is refused", async function () {
      const orderId = await cancelledAfterPaying();
      const other = await deployRouter(await integrator.getAddress());
      await expect(
        router
          .connect(agent1)
          .dispute(LINK, orderId, LAST4, await disputeSig(LINK, orderId, LAST4, customer, other))
      ).to.be.revertedWithCustomError(router, "BadCustomerSignature");
    });

    it("only this link's wallet can send it, and only for this link's orders", async function () {
      const orderId = await cancelledAfterPaying();
      const s = await disputeSig(LINK, orderId);
      await expect(
        router.connect(attacker).dispute(LINK, orderId, LAST4, s)
      ).to.be.revertedWithCustomError(router, "NotLinkAgent");

      await mkLink(SALT2);
      await register(LINK2, agent2);
      await expect(
        router.connect(agent2).dispute(LINK2, orderId, LAST4, await disputeSig(LINK2, orderId))
      ).to.be.revertedWithCustomError(router, "OrderLinkMismatch");
      await expect(
        router.connect(agent1).dispute(LINK, 999n, LAST4, await disputeSig(LINK, 999n))
      ).to.be.revertedWithCustomError(router, "UnknownOrder");
    });

    it("only the Router acts for a link's owner: anyone else acts as itself", async function () {
      const orderId = await cancelledAfterPaying(); // 15 min after placement
      // Naming the link does not make a caller its merchant: as themselves they
      // are held to the merchant's 6 h wait — the owner included, so the
      // customer-first rule cannot be skipped by naming one's own link.
      for (const who of [attacker, merchant1, agent1]) {
        await expect(
          integrator.connect(who).linkDispute(LINK, orderId, LAST4, false)
        ).to.be.revertedWithCustomError(integrator, "DisputeTooEarly");
      }
      // After it, a stranger's call still goes through their OWN proxy. These two
      // have none, so nothing is filed. (With a proxy, the Diamond refuses: see
      // "cannot dispute another merchant's order".)
      await time.increase(MERCHANT_DELAY);
      for (const who of [attacker, agent1]) {
        await expectNoProxyToReach(
          who,
          integrator.connect(who).linkDispute(LINK, orderId, LAST4, false)
        );
      }
      expect((await mockDiamond.getOrdersById(orderId)).disputeInfo.status).to.equal(0);
    });

    it("the relayer entry point refuses a link that does not exist", async function () {
      await integrator.setTrustedRelayer(owner.address);
      await expect(
        integrator.linkDispute(ethers.id("no-such-link"), 1n, LAST4, false)
      ).to.be.revertedWithCustomError(integrator, "LinkNotFound");
    });
  });

  // ─── The Diamond's own rules still bind ───────────────────────────

  describe("the Diamond's rules still decide when a dispute is allowed", function () {
    it("not before 15 minutes after placement", async function () {
      const orderId = await paidOrder();
      await mockDiamond.simulateOrderCancelled(orderId);
      await refusedByDiamond(
        router.connect(agent1).dispute(LINK, orderId, LAST4, await disputeSig(LINK, orderId)),
        "DisputeTimeNotReached"
      );
    });

    it("not after 24 hours", async function () {
      const orderId = await cancelledAfterPaying();
      await time.increase(24 * 3600);
      await refusedByDiamond(
        router.connect(agent1).dispute(LINK, orderId, LAST4, await disputeSig(LINK, orderId)),
        "DisputeTimeExpired"
      );
    });

    it("not on an order that was never marked paid, nor one still open", async function () {
      await router
        .connect(agent1)
        .place(LINK, erc721Client.target, PRODUCT_ID, 1, INR, 0, PK, customer.address);
      const unpaid = await lastOrderId();
      await mockDiamond.simulateOrderCancelled(unpaid);
      const open = await paidOrder();
      await time.increase(15 * 60);
      for (const orderId of [unpaid, open]) {
        await refusedByDiamond(
          router.connect(agent1).dispute(LINK, orderId, LAST4, await disputeSig(LINK, orderId)),
          "InvalidOrderStatusToRaiseDispute"
        );
      }
    });

    it("only once: the same signature cannot be replayed", async function () {
      const orderId = await cancelledAfterPaying();
      const s = await disputeSig(LINK, orderId);
      await router.connect(agent1).dispute(LINK, orderId, LAST4, s);
      await refusedByDiamond(
        router.connect(agent1).dispute(LINK, orderId, LAST4, s),
        "CannotRaiseDisputeTwice"
      );
    });
  });

  // ─── The merchant's own dispute ───────────────────────────────────

  describe("the merchant disputes their own link order", function () {
    it("files it through their proxy, from 6 hours after placement", async function () {
      const orderId = await cancelledAfterPaying();
      await time.increase(MERCHANT_DELAY);
      await expect(
        integrator.connect(merchant1).linkDispute(ethers.ZeroHash, orderId, LAST4, false)
      )
        .to.emit(mockDiamond, "MockDisputeRaised")
        .withArgs(orderId, await integrator.proxyAddress(merchant1.address), LAST4);
    });

    it("opens exactly 6 hours after placement: refused one second earlier", async function () {
      const orderId = await cancelledAfterPaying();
      const opens = (await placedAt(orderId)) + MERCHANT_DELAY;
      // A fixed gas limit: no estimate first, so the call itself runs at that second.
      const file = () =>
        integrator
          .connect(merchant1)
          .linkDispute(ethers.ZeroHash, orderId, LAST4, false, { gasLimit: 1_000_000 });

      await time.setNextBlockTimestamp(opens - 1);
      await expect(file()).to.be.revertedWithCustomError(integrator, "DisputeTooEarly");
      await time.setNextBlockTimestamp(opens);
      await expect(file())
        .to.emit(mockDiamond, "MockDisputeRaised")
        .withArgs(orderId, await integrator.proxyAddress(merchant1.address), LAST4);
    });

    it("not before 6 hours: the customer gets the first chance (review #118, 2)", async function () {
      const orderId = await cancelledAfterPaying(); // 15 min after placement
      await expect(
        integrator.connect(merchant1).linkDispute(ethers.ZeroHash, orderId, 1111n, false)
      ).to.be.revertedWithCustomError(integrator, "DisputeTooEarly");
      // The customer can file in that time, with their own digits.
      await router.connect(agent1).dispute(LINK, orderId, LAST4, await disputeSig(LINK, orderId));
      expect((await mockDiamond.getOrdersById(orderId)).disputeInfo.redactTransId).to.equal(LAST4);
      // Later the merchant cannot replace it: the Diamond takes one dispute per order.
      await time.increase(MERCHANT_DELAY);
      const err = mockDiamond.interface.encodeErrorResult("CannotRaiseDisputeTwice", []);
      await expect(
        integrator.connect(merchant1).linkDispute(ethers.ZeroHash, orderId, 1111n, false)
      )
        .to.be.revertedWithCustomError(proxy1, "CallFailed")
        .withArgs(err);
      expect((await mockDiamond.getOrdersById(orderId)).disputeInfo.redactTransId).to.equal(LAST4);
    });

    it("cannot dispute another merchant's order: the Diamond refuses their proxy", async function () {
      const orderId = await cancelledAfterPaying();
      await time.increase(MERCHANT_DELAY);
      // Without a proxy at all (never sold anything), the call has nothing to reach.
      for (const who of [attacker, merchant2]) {
        await expectNoProxyToReach(
          who,
          integrator.connect(who).linkDispute(ethers.ZeroHash, orderId, LAST4, false)
        );
      }

      // With a real proxy of their own, it is the Diamond that says no.
      await mkLink(SALT, merchant2);
      await register(LINK_M2, agent2, merchant2);
      await router
        .connect(agent2)
        .place(LINK_M2, erc721Client.target, PRODUCT_ID, 1, INR, 0, PK, customer.address);
      const proxy2 = await proxyOf(merchant2);
      const diamondErr = mockDiamond.interface.encodeErrorResult("NotAuthorized", []);
      await expect(
        integrator.connect(merchant2).linkDispute(ethers.ZeroHash, orderId, LAST4, false)
      )
        .to.be.revertedWithCustomError(proxy2, "CallFailed")
        .withArgs(diamondErr);
    });

    it("a frozen merchant cannot", async function () {
      const orderId = await cancelledAfterPaying();
      await integrator.freezeMerchant(merchant1.address);
      await expect(
        integrator.connect(merchant1).linkDispute(ethers.ZeroHash, orderId, LAST4, false)
      ).to.be.revertedWithCustomError(integrator, "MerchantIsFrozen");
    });

    it("a dispute on one merchant's link never reaches another merchant's proxy", async function () {
      // merchant2's link and order: merchant1's link wallet cannot touch it.
      await mkLink(SALT, merchant2);
      await register(LINK_M2, agent2, merchant2);
      const orderId = await cancelledAfterPaying(LINK_M2, agent2);
      await expect(
        router.connect(agent1).dispute(LINK, orderId, LAST4, await disputeSig(LINK, orderId))
      ).to.be.revertedWithCustomError(router, "OrderLinkMismatch");
      await router
        .connect(agent2)
        .dispute(LINK_M2, orderId, LAST4, await disputeSig(LINK_M2, orderId));
      expect((await mockDiamond.getOrdersById(orderId)).disputeInfo.status).to.equal(1);
    });
  });

  // ─── Review #118, finding 1: link orders only ────────────────────

  describe("a fiat withdrawal cannot be disputed through this contract", function () {
    it("refuses the merchant's own withdrawal, though their proxy owns it too", async function () {
      // A balance to withdraw: a counter sale, settled and past the 10 min lock.
      await integrator
        .connect(merchant1)
        .userPlaceOrder(erc721Client.target, PRODUCT_ID, 3, INR, 1, "");
      const sale = (await integrator.queryFilter(integrator.filters.OrderPlaced())).at(-1)!.args
        .orderId;
      await mockDiamond.simulateOrderComplete(sale);
      await time.increase(11 * 60);

      const rcpt = await (
        await integrator.connect(merchant1).withdrawFiat(USDC(5), 1, PK, "")
      ).wait();
      const w = rcpt.logs
        .map((l: any) => {
          try {
            return integrator.interface.parseLog(l);
          } catch {
            return null;
          }
        })
        .find((l: any) => l?.name === "WithdrawalFiat");
      const withdrawalId = w.args.orderId;
      // Its order.user IS the merchant's proxy, so without the guard the Diamond
      // would take the dispute, and a won one strands the refund on the proxy.
      expect((await mockDiamond.getOrdersById(withdrawalId)).user).to.equal(
        await integrator.proxyAddress(merchant1.address)
      );
      await time.increase(MERCHANT_DELAY);
      await expect(
        integrator.connect(merchant1).linkDispute(ethers.ZeroHash, withdrawalId, LAST4, false)
      ).to.be.revertedWithCustomError(integrator, "NotALinkOrder");
      // Nor appealed: same rule, same guard.
      await expect(
        integrator.connect(merchant1).linkDispute(ethers.ZeroHash, withdrawalId, 0n, true)
      ).to.be.revertedWithCustomError(integrator, "NotALinkOrder");
    });
  });

  // ─── Dispute ladder: appeals (p2p.me, Base mainnet 9 Nov 2026) ───

  /**
   * p2p.me now decides a dispute in up to three tiers, and only `order.user`
   * may appeal a tier's decision. For a link order that is the merchant's proxy,
   * so — as with raise — only this contract can appeal, for the customer
   * (through the Router, customer-signed) or the merchant (directly).
   */
  describe("appeals on a link order's dispute", function () {
    const APPEAL_TYPES = {
      Appeal: [...ORDER_TYPES, { name: "appealNumber", type: "uint8" }],
    };

    async function appealSig(id: string, orderId: bigint, n: number, who = customer) {
      return who.signTypedData(await domain(), APPEAL_TYPES, {
        linkId: id,
        orderId,
        appealNumber: n,
      });
    }

    /** A dispute the customer has raised and tier 1 has ruled on, so it can be
     *  appealed now (the live ladder allows an appeal only within 4 h of a
     *  ruling, or once a tier misses its SLA). */
    async function disputed(): Promise<bigint> {
      const orderId = await cancelledAfterPaying();
      await router.connect(agent1).dispute(LINK, orderId, LAST4, await disputeSig(LINK, orderId));
      await mockDiamond.simulateDisputeDecision(orderId);
      return orderId;
    }

    it("the customer appeals through the Router: the merchant's proxy escalates it", async function () {
      const orderId = await disputed();
      await expect(router.connect(agent1).appeal(LINK, orderId, await appealSig(LINK, orderId, 1)))
        .to.emit(router, "OrderAppealed")
        .withArgs(LINK, orderId, 1)
        .and.to.emit(mockDiamond, "MockDisputeAppealed")
        .withArgs(orderId, await integrator.proxyAddress(merchant1.address), 2);
      expect(await router.appealsFiled(orderId)).to.equal(1);
      expect(await mockDiamond.disputeTier(orderId)).to.equal(2);
    });

    it("the digest is the one the pay page signs, and moves to the next appeal number", async function () {
      const orderId = await disputed();
      const hash = async (n: number) =>
        ethers.TypedDataEncoder.hash(await domain(), APPEAL_TYPES, {
          linkId: LINK,
          orderId,
          appealNumber: n,
        });
      expect(await router.appealDigest(LINK, orderId)).to.equal(await hash(1));
      await router.connect(agent1).appeal(LINK, orderId, await appealSig(LINK, orderId, 1));
      expect(await router.appealDigest(LINK, orderId)).to.equal(await hash(2));
    });

    it("each signature escalates once: the link wallet cannot replay it to reach tier 3", async function () {
      const orderId = await disputed();
      const first = await appealSig(LINK, orderId, 1);
      await router.connect(agent1).appeal(LINK, orderId, first);
      await expect(
        router.connect(agent1).appeal(LINK, orderId, first)
      ).to.be.revertedWithCustomError(router, "BadCustomerSignature");
      expect(await mockDiamond.disputeTier(orderId)).to.equal(2);

      // Tier 2 rules too; the customer's own second appeal goes through, to the final tier.
      await mockDiamond.simulateDisputeDecision(orderId);
      await router.connect(agent1).appeal(LINK, orderId, await appealSig(LINK, orderId, 2));
      expect(await mockDiamond.disputeTier(orderId)).to.equal(3);

      // Tier 3 is final: the Diamond refuses, and the Router's count rolls back.
      const finalErr = mockDiamond.interface.encodeErrorResult("DisputeAtFinalTier", []);
      await expect(router.connect(agent1).appeal(LINK, orderId, await appealSig(LINK, orderId, 3)))
        .to.be.revertedWithCustomError(proxy1, "CallFailed")
        .withArgs(finalErr);
      expect(await router.appealsFiled(orderId)).to.equal(2);
    });

    it("only the order's own customer can authorise it, and only for an appeal", async function () {
      const orderId = await disputed();
      for (const who of [attacker, agent1, merchant1]) {
        await expect(
          router.connect(agent1).appeal(LINK, orderId, await appealSig(LINK, orderId, 1, who))
        ).to.be.revertedWithCustomError(router, "BadCustomerSignature");
      }
      for (const s of [
        await disputeSig(LINK, orderId),
        await sig("MarkPaid", LINK, orderId),
        await sig("Cancel", LINK, orderId),
      ]) {
        await expect(router.connect(agent1).appeal(LINK, orderId, s)).to.be.revertedWithCustomError(
          router,
          "BadCustomerSignature"
        );
      }
    });

    it("only this link's wallet can send it, and only for this link's orders", async function () {
      const orderId = await disputed();
      const s = await appealSig(LINK, orderId, 1);
      await expect(router.connect(attacker).appeal(LINK, orderId, s)).to.be.revertedWithCustomError(
        router,
        "NotLinkAgent"
      );
      await mkLink(SALT2);
      await register(LINK2, agent2);
      await expect(
        router.connect(agent2).appeal(LINK2, orderId, await appealSig(LINK2, orderId, 1))
      ).to.be.revertedWithCustomError(router, "OrderLinkMismatch");
      await expect(
        router.connect(agent1).appeal(LINK, 999n, await appealSig(LINK, 999n, 1))
      ).to.be.revertedWithCustomError(router, "UnknownOrder");
    });

    it("nothing to appeal before a dispute is raised: the Diamond refuses", async function () {
      const orderId = await cancelledAfterPaying();
      const err = mockDiamond.interface.encodeErrorResult("DisputeNotRaised", []);
      await expect(router.connect(agent1).appeal(LINK, orderId, await appealSig(LINK, orderId, 1)))
        .to.be.revertedWithCustomError(proxy1, "CallFailed")
        .withArgs(err);
      expect(await router.appealsFiled(orderId)).to.equal(0);
    });

    it("works while paused and with link orders switched off — it protects a customer who paid", async function () {
      const orderId = await disputed();
      await integrator.pause();
      await integrator.setLinkOrdersEnabled(false);
      await router.connect(agent1).appeal(LINK, orderId, await appealSig(LINK, orderId, 1));
      expect(await mockDiamond.disputeTier(orderId)).to.equal(2);
    });

    it("the merchant appeals their own link order directly, with no delay", async function () {
      const orderId = await disputed(); // 15 min after placement: no 6 h wait for an appeal
      await expect(integrator.connect(merchant1).linkDispute(ethers.ZeroHash, orderId, 0n, true))
        .to.emit(mockDiamond, "MockDisputeAppealed")
        .withArgs(orderId, await integrator.proxyAddress(merchant1.address), 2);
    });

    it("a merchant appeals only as themselves: linkId is ignored, the Diamond refuses another's order", async function () {
      const orderId = await disputed();
      // No proxy at all: nothing to reach.
      await expectNoProxyToReach(
        attacker,
        integrator.connect(attacker).linkDispute(LINK, orderId, 0n, true)
      );
      // A real proxy of their own, naming merchant1's link: still their OWN proxy calls.
      await mkLink(SALT, merchant2);
      await register(LINK_M2, agent2, merchant2);
      await router
        .connect(agent2)
        .place(LINK_M2, erc721Client.target, PRODUCT_ID, 1, INR, 0, PK, customer.address);
      const proxy2 = await proxyOf(merchant2);
      const err = mockDiamond.interface.encodeErrorResult("NotDisputeUser", []);
      await expect(integrator.connect(merchant2).linkDispute(LINK, orderId, 0n, true))
        .to.be.revertedWithCustomError(proxy2, "CallFailed")
        .withArgs(err);
      expect(await mockDiamond.disputeTier(orderId)).to.equal(1); // still where the raise put it
    });

    it("a frozen merchant cannot appeal; their customer still can", async function () {
      const orderId = await disputed();
      await integrator.freezeMerchant(merchant1.address);
      await expect(
        integrator.connect(merchant1).linkDispute(ethers.ZeroHash, orderId, 0n, true)
      ).to.be.revertedWithCustomError(integrator, "MerchantIsFrozen");
      await router.connect(agent1).appeal(LINK, orderId, await appealSig(LINK, orderId, 1));
      expect(await mockDiamond.disputeTier(orderId)).to.equal(2);
    });

    it("the relayer entry point acts for the link's owner, and refuses a link that does not exist", async function () {
      await integrator.setTrustedRelayer(owner.address);
      await expect(
        integrator.linkDispute(ethers.id("no-such-link"), 1n, 0n, true)
      ).to.be.revertedWithCustomError(integrator, "LinkNotFound");
    });
  });

  // ─── Review #118, finding 3: the link's records ──────────────────

  describe("a paid-then-cancelled order keeps its link use until it cannot come back", function () {
    const SALT_ONE = ethers.id("single-use");
    let ONE: string;
    beforeEach(async function () {
      ONE = linkIdOf(merchant1.address, SALT_ONE);
      await integrator.connect(merchant1).createLink(SALT_ONE, UNIT_PRICE, INR, 0, 1, CONFIG);
      await register(ONE, agent2);
    });
    const uses = async () => (await integrator.getLink(ONE)).uses;
    const strikes = async () => (await integrator.getLink(ONE)).strikes;
    const placeOne = () =>
      router
        .connect(agent2)
        .place(ONE, erc721Client.target, PRODUCT_ID, 1, INR, 0, PK, customer.address);

    it("a single-use link cannot be paid twice while a dispute is possible", async function () {
      await cancelledAfterPaying(ONE, agent2);
      expect(await uses()).to.equal(1);
      await expect(placeOne()).to.be.revertedWithCustomError(integrator, "LinkAlreadyUsed");
    });

    it("a won dispute completes it: use stays counted, strike cleared, merchant paid", async function () {
      const orderId = await cancelledAfterPaying(ONE, agent2);
      expect(await strikes()).to.equal(1);
      await router.connect(agent2).dispute(ONE, orderId, LAST4, await disputeSig(ONE, orderId));
      await mockDiamond.simulateDisputeSettled(orderId); // merchant fault, so…
      await mockDiamond.simulateOrderComplete(orderId); // …the order reopens and completes
      expect(await uses()).to.equal(1);
      expect(await strikes()).to.equal(0);
      expect((await integrator.getMerchantBalance(merchant1.address)).totalDeposited).to.equal(
        UNIT_PRICE
      );
      await expect(integrator.releaseLinkClaim(orderId)).to.be.revertedWithCustomError(
        integrator,
        "LinkNotFound"
      );
    });

    it("no dispute: after the 24 h window anyone can give the use back (the strike stays)", async function () {
      const orderId = await cancelledAfterPaying(ONE, agent2);
      await expect(
        integrator.connect(attacker).releaseLinkClaim(orderId)
      ).to.be.revertedWithCustomError(integrator, "ClaimStillDisputable");
      await time.increase(24 * 3600);
      await integrator.connect(attacker).releaseLinkClaim(orderId);
      expect(await uses()).to.equal(0);
      expect(await strikes()).to.equal(1); // a claim that never came true
      await placeOne(); // the link takes a new payment
      await expect(integrator.releaseLinkClaim(orderId)).to.be.revertedWithCustomError(
        integrator,
        "LinkNotFound"
      );
    });

    it("the use comes back right after the 24 hours in which p2p.me takes a dispute", async function () {
      const orderId = await cancelledAfterPaying(ONE, agent2);
      const ends = (await placedAt(orderId)) + 24 * 3600;
      // A fixed gas limit: no estimate first, so the call itself runs at that second.
      const release = () =>
        integrator.connect(attacker).releaseLinkClaim(orderId, { gasLimit: 1_000_000 });

      // In that last second the customer can still open one, so the use is not free yet.
      await time.setNextBlockTimestamp(ends);
      await expect(release()).to.be.revertedWithCustomError(integrator, "ClaimStillDisputable");
      expect(await uses()).to.equal(1);
      await time.setNextBlockTimestamp(ends + 1);
      await release();
      expect(await uses()).to.equal(0);
    });

    it("an open dispute holds it past 24 h; a lost one lets it go", async function () {
      const orderId = await cancelledAfterPaying(ONE, agent2);
      await router.connect(agent2).dispute(ONE, orderId, LAST4, await disputeSig(ONE, orderId));
      await time.increase(24 * 3600);
      await expect(integrator.releaseLinkClaim(orderId)).to.be.revertedWithCustomError(
        integrator,
        "ClaimStillDisputable"
      );
      await mockDiamond.simulateDisputeSettled(orderId); // user fault: stays cancelled
      await integrator.releaseLinkClaim(orderId);
      expect(await uses()).to.equal(0);
    });

    it("an order still in flight cannot be released", async function () {
      const orderId = await paidOrder(ONE, agent2);
      await time.increase(24 * 3600);
      await expect(integrator.releaseLinkClaim(orderId)).to.be.revertedWithCustomError(
        integrator,
        "ClaimStillDisputable"
      );
    });

    it("an order the customer never marked paid still frees its use at once", async function () {
      await placeOne();
      const orderId = await lastOrderId();
      await mockDiamond.simulateOrderCancelled(orderId);
      expect(await uses()).to.equal(0);
      await placeOne();
    });

    it("a cancel that p2p.me did not report: only this call gives the use back", async function () {
      // p2p.me's cancel callback is off until it is switched on for us, and it can fail.
      // Nobody said "I have paid", so there is no claim and no strike, only a use that is taken.
      await placeOne();
      const orderId = await lastOrderId();
      await mockDiamond.simulateOrderCancelledNoCallback(orderId);
      await expect(placeOne()).to.be.revertedWithCustomError(integrator, "LinkAlreadyUsed");

      await time.increaseTo((await placedAt(orderId)) + 24 * 3600 + 1);
      await integrator.connect(attacker).releaseLinkClaim(orderId);
      expect(await uses()).to.equal(0);
      await placeOne(); // the link takes a new payment
      expect(await uses()).to.equal(1);

      // p2p.me can still reopen the first order and complete it. The shop gets its money, and
      // the second customer's order keeps its use.
      await mockDiamond.simulateOrderComplete(orderId);
      expect((await integrator.getMerchantBalance(merchant1.address)).totalDeposited).to.equal(
        UNIT_PRICE
      );
      expect(await uses()).to.equal(1);
      expect(await strikes()).to.equal(0);
    });
  });

  // ─── Size ─────────────────────────────────────────────────────────

  describe("the integrator stays deployable", function () {
    it("keeps at least 1,000 bytes under the EIP-170 limit", async function () {
      // Under `hardhat coverage` the artifact is instrumented (a counter in every
      // branch, about 3x the size), so its size says nothing about what deploys.
      if ((hre as any).__SOLIDITY_COVERAGE_RUNNING) this.skip();
      const art = require("../artifacts/contracts/integrators/merchant-terminal/MerchantTerminalIntegrator.sol/MerchantTerminalIntegrator.json");
      const size = (art.deployedBytecode.length - 2) / 2;
      expect(size).to.be.at.most(24576 - 1000);
    });
  });
});
