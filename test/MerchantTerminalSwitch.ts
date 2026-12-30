import { expect } from "chai";
import hre, { artifacts, ethers } from "hardhat";
import { loadFixture, time } from "@nomicfoundation/hardhat-network-helpers";
import { SignerWithAddress } from "@nomicfoundation/hardhat-ethers/signers";
import {
  JOB,
  actAs,
  deployRouter,
  deployTerminal,
  deployV3,
  deployV3Router,
  linkIdOf,
  v3LinkIdOf,
} from "./helpers/merchantTerminal";

/**
 * Payment links, and the change from V3 to V4.
 *
 * V3 here is the real V3: its compiled code is in test/fixtures. V4 is told V3's address
 * when it is created, and the V4 Router is told the V3 Router. A link that exists on V3
 * has to keep working on V4: same id, same wallet, nothing registered again. Money, open
 * orders and freezes on V3 stay exactly as they are.
 */
describe("Merchant terminal: links, and the change from V3 to V4", function () {
  const INR = ethers.encodeBytes32String("INR");
  const BRL = ethers.encodeBytes32String("BRL");
  const SECTOR = ethers.encodeBytes32String("Bakery");
  /** As long as a real encrypted payout id: 514 to 546 characters. */
  const PAYOUT = ethers.hexlify(ethers.toUtf8Bytes("encrypted-payout-text-".repeat(24)));
  const PUBKEY = "04" + "ab".repeat(64);
  const CONFIG = ethers.hexlify(ethers.toUtf8Bytes("encrypted note"));
  const ACTIVE = 0n;
  const REVOKED = 1n;
  const PRODUCT = 2;
  const HOLD = 600; // 10 minutes, the start value on V3 and on V4
  const USDC = (n: string | number) => ethers.parseUnits(String(n), 6);

  // People. Every shop but `newShop` is a V3 shop, the stranger too: only a registered
  // shop can make links at all.
  let shop: SignerWithAddress; // INR
  let shop2: SignerWithAddress; // BRL
  let newShop: SignerWithAddress; // only on V4
  let stranger: SignerWithAddress;
  let wallet: SignerWithAddress; // a link's wallet: the only one that may drive the link
  let wallet2: SignerWithAddress;
  let strangerWallet: SignerWithAddress;
  let customer: SignerWithAddress;
  let v3Admin: SignerWithAddress; // V3's super-admin
  let support: SignerWithAddress; // the rest are jobs on V4
  let manager: SignerWithAddress;
  let finance: SignerWithAddress;
  let faceDesk: SignerWithAddress;
  let pauser: SignerWithAddress;

  let usdc: any, diamond: any, price: any, proxyAbi: any;
  let v3: any, v3Router: any;
  let v4: any, v4Router: any, safe: any;

  before(async function () {
    [v3Admin, shop, shop2, newShop, stranger, wallet, wallet2, strangerWallet, customer] =
      await ethers.getSigners();
    [support, manager, finance, faceDesk, pauser] = (await ethers.getSigners()).slice(9);
  });

  // ─── The two worlds ───────────────────────────────────────────────

  /** Before the change: only V3 and its Router, with three shops. */
  async function v3Only() {
    // 06:00 UTC of a new day: no test runs over midnight, where the daily counts restart.
    const day = Math.floor((await time.latest()) / 86400) + 1;
    await time.increaseTo(day * 86400 + 6 * 3600);

    const usdc: any = await (await ethers.getContractFactory("MockUSDC")).deploy();
    const diamond: any = await (await ethers.getContractFactory("MockDiamond")).deploy(usdc.target);
    await usdc.mint(diamond.target, USDC(100_000));
    const price: any = await (await ethers.getContractFactory("TerminalPriceClient")).deploy();

    const v3 = await deployV3(diamond.target, usdc.target);
    await diamond.registerIntegrator(v3.target, await v3.proxyImpl());
    const v3Router = await deployV3Router(v3.target);
    await v3.setTrustedRelayer(v3Router.target);
    await v3.connect(shop).registerMerchant(PAYOUT, "Corner Bakery", "INR", SECTOR);
    await v3.connect(shop2).registerMerchant(PAYOUT, "Second Shop", "BRL", SECTOR);
    await v3.connect(stranger).registerMerchant("0x", "Some Other Shop", "INR", SECTOR);
    return { usdc, diamond, price, v3, v3Router };
  }

  /** V4 goes live with V3 as the previous one. */
  async function goLive(w: any) {
    const { integrator: v4, safe } = await deployTerminal(w.diamond.target, w.usdc.target, [
      w.v3.target,
    ]);
    await w.diamond.registerIntegrator(v4.target, await v4.proxyImpl());
    const v4Router = await deployRouter(v4.target, w.v3Router.target);
    await v4.setTrustedRelayer(v4Router.target);
    await v4.setDailyLimit(5); // so that a day is full after a few sales
    await v4.setRoles(support.address, JOB.SUPPORT);
    await v4.setRoles(manager.address, JOB.MANAGER);
    await v4.setRoles(finance.address, JOB.FINANCE);
    await v4.setRoles(faceDesk.address, JOB.FACE_CHECK);
    await v4.setRoles(pauser.address, JOB.PAUSER);
    await v4.connect(newShop).registerMerchant(PAYOUT, "New Shop", "INR", SECTOR);
    return { ...w, v4, safe, v4Router };
  }

  async function switchDay() {
    return goLive(await v3Only());
  }

  function use(w: any) {
    ({ usdc, diamond, price, v3, v3Router, v4, v4Router, safe } = w);
  }

  beforeEach(async function () {
    use(await loadFixture(switchDay));
    proxyAbi = await ethers.getContractAt("UserProxy", ethers.ZeroAddress);
  });

  // ─── Small tools ──────────────────────────────────────────────────

  let salts = 1000n;

  type LinkOptions = {
    by?: SignerWithAddress; // the shop, `shop` if not given
    salt?: bigint;
    amount?: bigint; // 0 = the customer enters it
    currency?: string;
    expiresAt?: number;
    maxUses?: number;
    agent?: SignerWithAddress | null; // the link's wallet; null = none registered
  };

  /** A link made on V3 the way the app does it: same id rule, wallet on the V3 Router. */
  async function oldLink(o: LinkOptions = {}): Promise<string> {
    const by = o.by ?? shop;
    const id = v3LinkIdOf(by.address, o.salt ?? salts++);
    await v3
      .connect(by)
      .createLink(id, o.amount ?? 0n, o.currency ?? INR, o.expiresAt ?? 0, o.maxUses ?? 0, "0x");
    if (o.agent !== null) await v3Router.connect(by).registerAgent(id, (o.agent ?? wallet).address);
    return id;
  }

  /** A link made on V4. */
  async function newLink(o: LinkOptions = {}): Promise<string> {
    const by = o.by ?? newShop;
    const salt = o.salt ?? salts++;
    await v4
      .connect(by)
      .createLink(salt, o.amount ?? 0n, o.currency ?? INR, o.expiresAt ?? 0, o.maxUses ?? 0, "0x");
    const id = linkIdOf(by.address, salt);
    if (o.agent !== null) await v4Router.connect(by).registerAgent(id, (o.agent ?? wallet).address);
    return id;
  }

  type PlaceOptions = { by?: SignerWithAddress; currency?: string; product?: bigint };

  /** The link's wallet places a payment; the customer's key is `customer`. */
  function sendPlace(router: any, id: string, amount: bigint, o: PlaceOptions = {}) {
    return router
      .connect(o.by ?? wallet)
      .place(
        id,
        price.target,
        o.product ?? PRODUCT,
        amount,
        o.currency ?? INR,
        0,
        PUBKEY,
        customer.address
      );
  }

  async function place(router: any, id: string, amount: bigint, o: PlaceOptions = {}) {
    return orderIn(await (await sendPlace(router, id, amount, o)).wait(), router);
  }

  /** The order id in the contract's own OrderPlaced event. */
  function orderIn(receipt: any, contract: any): bigint {
    const found = logsOf(receipt, contract).filter((l) => l.name === "OrderPlaced");
    expect(found.length).to.equal(1);
    return found[0].args.orderId;
  }

  function logsOf(receipt: any, contract: any): any[] {
    return receipt.logs
      .filter((l: any) => l.address === contract.target)
      .map((l: any) => contract.interface.parseLog(l));
  }

  type Action = "MarkPaid" | "Cancel";

  /** What the customer's browser signs. `router` is part of what is signed. */
  async function sign(router: any, action: Action, id: string, orderId: bigint) {
    return customer.signTypedData(
      {
        name: "P2P LinkRouter",
        version: "1",
        chainId: (await ethers.provider.getNetwork()).chainId,
        verifyingContract: router.target,
      },
      {
        [action]: [
          { name: "linkId", type: "bytes32" },
          { name: "orderId", type: "uint256" },
        ],
      },
      { linkId: id, orderId }
    );
  }

  async function markPaid(router: any, id: string, orderId: bigint, by = wallet) {
    await diamond.simulateOrderAccepted(orderId);
    await router.connect(by).markPaid(id, orderId, await sign(router, "MarkPaid", id, orderId));
  }

  /** p2p.me completes the order. The integrator's callback must not have failed. */
  async function complete(orderId: bigint) {
    await expect(diamond.simulateOrderComplete(orderId)).to.not.emit(
      diamond,
      "MockIntegratorCallbackFailed"
    );
  }

  /** p2p.me cancels the order (its time ran out, or an admin did it). */
  async function cancelled(orderId: bigint) {
    await expect(diamond.simulateOrderCancelled(orderId)).to.not.emit(
      diamond,
      "MockIntegratorCallbackFailed"
    );
  }

  /** One whole link payment, from placing to the money. */
  async function pay(router: any, id: string, amount: bigint, o: PlaceOptions = {}) {
    const orderId = await place(router, id, amount, o);
    await markPaid(router, id, orderId, o.by);
    await complete(orderId);
    return orderId;
  }

  /** "I have paid", and then the order is cancelled: the use stays taken, one strike. */
  async function falseClaim(router: any, id: string, amount: bigint) {
    const orderId = await place(router, id, amount);
    await markPaid(router, id, orderId);
    await cancelled(orderId);
  }

  function sendSale(on: any, who: SignerWithAddress, amount: bigint) {
    return on.connect(who).userPlaceOrder(price.target, PRODUCT, amount, INR, 0, PUBKEY);
  }

  /** A counter sale, still open. */
  async function sale(on: any, who: SignerWithAddress, amount: bigint) {
    return orderIn(await (await sendSale(on, who, amount)).wait(), on);
  }

  type Record = {
    owner: string;
    amount?: bigint;
    currency?: string;
    expiresAt?: bigint;
    maxUses?: bigint;
    status?: bigint;
    uses?: bigint;
    strikes?: bigint;
  };

  /** Checks EVERY field of the link's record; what is not named must have its start value. */
  async function expectLink(on: any, id: string, want: Record) {
    const l = await on.getLink(id);
    expect({
      owner: l.owner,
      amount: l.amount,
      currency: l.currency,
      expiresAt: l.expiresAt,
      maxUses: l.maxUses,
      status: l.status,
      uses: l.uses,
      strikes: l.strikes,
    }).to.deep.equal({
      amount: 0n,
      currency: INR,
      expiresAt: 0n,
      maxUses: 0n,
      status: ACTIVE,
      uses: 0n,
      strikes: 0n,
      ...want,
    });
  }

  /** V4 has no record of its own of this shop's links, and has not moved the shop. */
  async function expectNothingCopied(who = shop) {
    expect(await v4.getMerchantLinkCount(who.address)).to.equal(0n);
    expect(await v4.registered(who.address)).to.equal(false);
    expect((await v4.queryFilter(v4.filters.LinkImported())).length).to.equal(0);
  }

  /** A rule of validateOrder stopped it: the error arrives inside the proxy's CallFailed. */
  async function expectRefusedInside(tx: Promise<any>, error: string) {
    await expect(tx)
      .to.be.revertedWithCustomError(proxyAbi, "CallFailed")
      .withArgs(v4.interface.encodeErrorResult(error, []));
  }

  /** [locked, free, ever received] */
  async function money(on: any, who: SignerWithAddress) {
    return [...(await on.getMerchantBalance(who.address))].slice(0, 3);
  }

  /** Each contract holds exactly what it owes, not a unit more or less. */
  async function expectBooksBalance(...contracts: any[]) {
    for (const c of contracts) expect(await usdc.balanceOf(c.target)).to.equal(await c.totalOwed());
  }

  // ─── 1. Ids ───────────────────────────────────────────────────────

  describe("1. the contract makes a link's id itself", function () {
    const create = (who: SignerWithAddress, salt: bigint) =>
      v4.connect(who).createLink(salt, USDC("12.5"), INR, 0, 3, CONFIG);

    it("createLink returns 28 bytes of keccak256(abi.encode(shop, salt)) and then 00000004; event, record and list say the same", async function () {
      const salt = 0xabcdefn;
      // Written out by hand once, so a mistake in linkIdOf cannot hide in every test.
      const hash = ethers.keccak256(
        ethers.concat([ethers.zeroPadValue(newShop.address, 32), ethers.toBeHex(salt, 32)])
      );
      const id = "0x" + hash.slice(2 + 8) + "00000004";
      expect(linkIdOf(newShop.address, salt)).to.equal(id);

      expect(
        await v4.connect(newShop).createLink.staticCall(salt, USDC("12.5"), INR, 0, 3, CONFIG)
      ).to.equal(id);
      await expect(create(newShop, salt))
        .to.emit(v4, "LinkCreated")
        .withArgs(id, newShop.address, USDC("12.5"), INR, 0n, 3n, CONFIG);
      await expectLink(v4, id, { owner: newShop.address, amount: USDC("12.5"), maxUses: 3n });
      expect(await v4.getMerchantLinks(newShop.address, 0, 10)).to.deep.equal([id]);
    });

    it("the same salt from two shops gives two links that do not touch each other", async function () {
      await create(newShop, 7n);
      await create(shop, 7n);
      const a = linkIdOf(newShop.address, 7n);
      const b = linkIdOf(shop.address, 7n);
      expect(a).to.not.equal(b);

      await v4.connect(newShop).revokeLink(a);
      await expectLink(v4, a, {
        owner: newShop.address,
        amount: USDC("12.5"),
        maxUses: 3n,
        status: REVOKED,
      });
      await expectLink(v4, b, { owner: shop.address, amount: USDC("12.5"), maxUses: 3n });
      expect(await v4.getMerchantLinks(newShop.address, 0, 10)).to.deep.equal([a]);
      expect(await v4.getMerchantLinks(shop.address, 0, 10)).to.deep.equal([b]);
    });

    it("one salt works once per shop: also with other terms, and also after a revoke", async function () {
      await create(newShop, 7n);
      const id = linkIdOf(newShop.address, 7n);
      await expect(create(newShop, 7n)).to.be.revertedWithCustomError(v4, "LinkExists");
      await expect(
        v4.connect(newShop).createLink(7n, 0, BRL, 0, 0, "0x")
      ).to.be.revertedWithCustomError(v4, "LinkExists");
      await expectLink(v4, id, { owner: newShop.address, amount: USDC("12.5"), maxUses: 3n });

      await v4.connect(newShop).revokeLink(id);
      await expect(create(newShop, 7n)).to.be.revertedWithCustomError(v4, "LinkExists");
      expect(await v4.getMerchantLinkCount(newShop.address)).to.equal(1n);
    });

    it("salt 0 and the biggest salt give normal links that can be paid", async function () {
      let got = 0n;
      for (const salt of [0n, ethers.MaxUint256]) {
        const id = await newLink({ salt });
        await expectLink(v4, id, { owner: newShop.address });
        expect(await v4.isLinkActive(id)).to.equal(true);
        await pay(v4Router, id, USDC(3));
        got += USDC(3);
        expect(await money(v4, newShop)).to.deep.equal([got, 0n, got]);
      }
      expect(await v4.getMerchantLinks(newShop.address, 0, 10)).to.deep.equal([
        linkIdOf(newShop.address, 0),
        linkIdOf(newShop.address, ethers.MaxUint256),
      ]);
    });

    it("nobody can make a link under another shop's id, whatever they send as salt", async function () {
      await create(newShop, 7n);
      const id = linkIdOf(newShop.address, 7n);

      // The shop's own salt, its finished id, its address: each gives the stranger an id
      // of their own.
      const tries = [7n, BigInt(id), BigInt(newShop.address)];
      for (const salt of tries) {
        const mine = linkIdOf(stranger.address, salt);
        expect(mine).to.not.equal(id);
        await expect(create(stranger, salt))
          .to.emit(v4, "LinkCreated")
          .withArgs(mine, stranger.address, USDC("12.5"), INR, 0n, 3n, CONFIG);
      }
      expect(await v4.getMerchantLinks(stranger.address, 0, 10)).to.deep.equal(
        tries.map((salt) => linkIdOf(stranger.address, salt))
      );
      await expectLink(v4, id, { owner: newShop.address, amount: USDC("12.5"), maxUses: 3n });

      // V4 has no createLink that takes a finished id.
      const data = v3.interface.encodeFunctionData("createLink", [
        linkIdOf(newShop.address, 8n),
        0,
        INR,
        0,
        0,
        "0x",
      ]);
      await expect(stranger.sendTransaction({ to: v4.target, data })).to.be.revertedWithoutReason();
    });
  });

  // ─── 2. Links that were made on V3 ────────────────────────────────

  describe("2. a link made on V3", function () {
    describe("before anything happens to it on V4", function () {
      it("V4 answers what V3 says today, with the strikes at 0", async function () {
        const end = (await time.latest()) + 7200;
        const open = await oldLink();
        const fixed = await oldLink({ amount: USDC("12.5"), maxUses: 3, expiresAt: end });
        const foreign = await oldLink({ currency: BRL, agent: wallet2 });
        const closed = await oldLink();
        await v3.connect(shop).revokeLink(closed);

        const same = async (id: string, want: Record, active: boolean) => {
          await expectLink(v3, id, want);
          await expectLink(v4, id, { ...want, strikes: 0n });
          expect(await v3.isLinkActive(id)).to.equal(active);
          expect(await v4.isLinkActive(id)).to.equal(active);
        };
        const owner = shop.address;
        const terms = { owner, amount: USDC("12.5"), maxUses: 3n, expiresAt: BigInt(end) };
        await same(open, { owner }, true);
        await same(fixed, terms, true);
        await same(foreign, { owner, currency: BRL }, true);
        await same(closed, { owner, status: REVOKED }, false);

        // It is a live answer: whatever happens on V3 shows here at once.
        await pay(v3Router, fixed, USDC("12.5"));
        await same(fixed, { ...terms, uses: 1n }, true);
        await falseClaim(v3Router, fixed, USDC("12.5"));
        await same(fixed, { ...terms, uses: 2n, strikes: 1n }, true);
        const last = await place(v3Router, fixed, USDC("12.5"));
        await same(fixed, { ...terms, uses: 3n, strikes: 1n }, false);
        await cancelled(last);
        await same(fixed, { ...terms, uses: 2n, strikes: 1n }, true);

        await expectNothingCopied();
      });

      it("the V4 Router names the wallet that was registered on V3, and zero where there is none", async function () {
        const a = await oldLink();
        const b = await oldLink({ agent: wallet2 });
        const none = await oldLink({ agent: null });
        expect(await v4Router.linkAgent(a)).to.equal(wallet.address);
        expect(await v4Router.linkAgent(b)).to.equal(wallet2.address);
        expect(await v4Router.linkAgent(none)).to.equal(ethers.ZeroAddress);
        expect(await v4Router.linkAgent(ethers.id("nowhere"))).to.equal(ethers.ZeroAddress);
      });
    });

    describe("the first payment on V4", function () {
      it("goes through the same wallet with nothing registered again, copies the link and moves the shop", async function () {
        const amount = USDC("12.5");
        const id = await oldLink({ amount, maxUses: 3 });
        await pay(v3Router, id, amount); // one of the three uses, on V3
        await expectNothingCopied();

        const tx = await sendPlace(v4Router, id, amount);
        const receipt = await tx.wait();
        const orderId = orderIn(receipt, v4Router);
        // Exactly these events, in this order.
        expect(logsOf(receipt, v4).map((l) => l.name)).to.deep.equal([
          "LinkImported",
          "MerchantImported",
          "UserProxyDeployed",
          "OrderPlaced",
          "LinkOrderPlaced",
        ]);
        await expect(tx).to.emit(v4, "LinkImported").withArgs(id, shop.address);
        await expect(tx).to.emit(v4, "MerchantImported").withArgs(shop.address, v3.target, false);
        await expect(tx).to.emit(v4, "LinkOrderPlaced").withArgs(id, orderId, shop.address, amount);
        await expect(tx).to.emit(v4Router, "OrderPlaced").withArgs(id, orderId, customer.address);

        // The link: V3's one use came along, this payment is the second.
        await expectLink(v4, id, { owner: shop.address, amount, maxUses: 3n, uses: 2n });
        await expectLink(v3, id, { owner: shop.address, amount, maxUses: 3n, uses: 1n });
        expect(await v4.getMerchantLinks(shop.address, 0, 10)).to.deep.equal([id]);

        // The shop: payout data, name, currency, registered, not frozen, sector.
        const profile = [PAYOUT, "Corner Bakery", INR, true, false, SECTOR];
        expect([...(await v3.getMerchantInfo(shop.address))]).to.deep.equal(profile);
        expect([...(await v4.getMerchantInfo(shop.address))]).to.deep.equal(profile);

        // And the payment goes all the way: this money is on V4, V3's stays on V3.
        await markPaid(v4Router, id, orderId);
        await complete(orderId);
        expect(await money(v4, shop)).to.deep.equal([amount, 0n, amount]);
        expect(await money(v3, shop)).to.deep.equal([amount, 0n, amount]);
        await expectBooksBalance(v3, v4);

        // Nobody registered a wallet on the V4 Router for any of this.
        expect((await v4Router.queryFilter(v4Router.filters.AgentRegistered())).length).to.equal(0);
      });

      it("happens once: later payments copy nothing again, and the uses count on from V3's", async function () {
        const id = await oldLink({ amount: USDC(5), maxUses: 3 });
        await pay(v3Router, id, USDC(5));
        await pay(v4Router, id, USDC(5));

        const second = await (await sendPlace(v4Router, id, USDC(5))).wait();
        expect(logsOf(second, v4).map((l) => l.name)).to.deep.equal([
          "OrderPlaced",
          "LinkOrderPlaced",
        ]);
        expect((await v4.queryFilter(v4.filters.LinkImported())).length).to.equal(1);
        expect((await v4.queryFilter(v4.filters.MerchantImported())).length).to.equal(1);
        expect(await v4.getMerchantLinks(shop.address, 0, 10)).to.deep.equal([id]);

        // One on V3 and two here: full.
        await expectLink(v4, id, { owner: shop.address, amount: USDC(5), maxUses: 3n, uses: 3n });
        expect(await v4.isLinkActive(id)).to.equal(false);
        await expect(sendPlace(v4Router, id, USDC(5))).to.be.revertedWithCustomError(
          v4,
          "LinkAlreadyUsed"
        );
      });

      it("after it, uses and strikes on V4 and on V3 are two separate counts", async function () {
        const id = await oldLink();
        const owner = shop.address;
        await place(v4Router, id, USDC(1));
        await expectLink(v4, id, { owner, uses: 1n });
        await expectLink(v3, id, { owner });

        // Two uses and a strike on V3: V4 does not move.
        await pay(v3Router, id, USDC(1));
        await falseClaim(v3Router, id, USDC(1));
        await expectLink(v3, id, { owner, uses: 2n, strikes: 1n });
        await expectLink(v4, id, { owner, uses: 1n });

        // Two false claims on V4: V3 does not move.
        await falseClaim(v4Router, id, USDC(1));
        await falseClaim(v4Router, id, USDC(1));
        await expectLink(v4, id, { owner, uses: 3n, strikes: 2n });
        await expectLink(v3, id, { owner, uses: 2n, strikes: 1n });
      });

      it("a customer can cancel it: the use comes back on V4, down to V3's count and not lower", async function () {
        const id = await oldLink({ maxUses: 2 });
        await pay(v3Router, id, USDC(5));
        const orderId = await place(v4Router, id, USDC(5));
        await expectLink(v4, id, { owner: shop.address, maxUses: 2n, uses: 2n });

        await expect(
          v4Router.connect(wallet).cancel(id, orderId, await sign(v4Router, "Cancel", id, orderId))
        )
          .to.emit(v4, "LinkOrderCancelled")
          .withArgs(id, orderId);
        await expectLink(v4, id, { owner: shop.address, maxUses: 2n, uses: 1n });
        await expectLink(v3, id, { owner: shop.address, maxUses: 2n, uses: 1n });
        expect(await v4.isLinkActive(id)).to.equal(true);
      });

      it("a refused first payment leaves nothing behind: V4 still reads V3 live", async function () {
        const id = await oldLink({ amount: USDC(5), maxUses: 9 });
        await expect(sendPlace(v4Router, id, USDC(5) + 1n)).to.be.revertedWithCustomError(
          v4,
          "LinkAmountMismatch"
        );
        await expect(
          sendPlace(v4Router, id, USDC(5), { currency: BRL })
        ).to.be.revertedWithCustomError(v4, "InvalidCurrency");
        await expectNothingCopied();

        await pay(v3Router, id, USDC(5));
        await expectLink(v4, id, { owner: shop.address, amount: USDC(5), maxUses: 9n, uses: 1n });
      });

      it("a shop that already moved keeps what it changed here; only the link is copied", async function () {
        const id = await oldLink();
        await v4.importMerchant(shop.address);
        await v4.connect(shop).updateProfile("0x", "Renamed Here", SECTOR);

        const receipt = await (await sendPlace(v4Router, id, USDC(5))).wait();
        expect(logsOf(receipt, v4).map((l) => l.name)).to.deep.equal([
          "LinkImported",
          "UserProxyDeployed",
          "OrderPlaced",
          "LinkOrderPlaced",
        ]);
        expect((await v4.getMerchantInfo(shop.address)).shopName).to.equal("Renamed Here");
        expect((await v3.getMerchantInfo(shop.address)).shopName).to.equal("Corner Bakery");
      });
    });

    describe("in every other state", function () {
      it("expired: the last second still counts, one second later it does not, on both", async function () {
        const end = (await time.latest()) + 3600;
        const id = await oldLink({ expiresAt: end });

        await time.increaseTo(end);
        expect(await v3.isLinkActive(id)).to.equal(true);
        expect(await v4.isLinkActive(id)).to.equal(true);

        await time.increaseTo(end + 1);
        expect(await v3.isLinkActive(id)).to.equal(false);
        expect(await v4.isLinkActive(id)).to.equal(false);
        await expect(sendPlace(v4Router, id, USDC(5))).to.be.revertedWithCustomError(
          v4,
          "LinkExpired"
        );
        await expectNothingCopied();
      });

      it("expires on V4 at the time that was set on V3, also after it was copied", async function () {
        const end = (await time.latest()) + 3600;
        const id = await oldLink({ expiresAt: end });
        await time.setNextBlockTimestamp(end); // paid in its very last second
        await place(v4Router, id, USDC(5));
        expect(await time.latest()).to.equal(end);
        await expectLink(v4, id, { owner: shop.address, expiresAt: BigInt(end), uses: 1n });

        await time.increaseTo(end + 1);
        expect(await v4.isLinkActive(id)).to.equal(false);
        await expect(sendPlace(v4Router, id, USDC(5))).to.be.revertedWithCustomError(
          v4,
          "LinkExpired"
        );
      });

      it("full on V3: refused here too", async function () {
        const id = await oldLink({ maxUses: 1 });
        await pay(v3Router, id, USDC(5));
        expect(await v3.isLinkActive(id)).to.equal(false);
        expect(await v4.isLinkActive(id)).to.equal(false);
        await expect(sendPlace(v4Router, id, USDC(5))).to.be.revertedWithCustomError(
          v4,
          "LinkAlreadyUsed"
        );
        await expectNothingCopied();
      });

      it("revoked on V3 before anything happened here: refused, and it cannot be revoked twice", async function () {
        const id = await oldLink();
        await v3.connect(shop).revokeLink(id);
        await expectLink(v4, id, { owner: shop.address, status: REVOKED });
        expect(await v4.isLinkActive(id)).to.equal(false);
        await expect(sendPlace(v4Router, id, USDC(5))).to.be.revertedWithCustomError(
          v4,
          "LinkNotActive"
        );
        await expect(v4.connect(shop).revokeLink(id)).to.be.revertedWithCustomError(
          v4,
          "LinkNotActive"
        );
        await expectNothingCopied();
      });

      it("revoked on V3 after it was copied: V4's own record counts, it stays payable here", async function () {
        const id = await oldLink();
        await pay(v4Router, id, USDC(5));
        await v3.connect(shop).revokeLink(id);

        await expectLink(v3, id, { owner: shop.address, status: REVOKED });
        await expectLink(v4, id, { owner: shop.address, uses: 1n });
        expect(await v3.isLinkActive(id)).to.equal(false);
        expect(await v4.isLinkActive(id)).to.equal(true);
        await pay(v4Router, id, USDC(5));
        await expectLink(v4, id, { owner: shop.address, uses: 2n });
      });

      it("revoked on V4 only: refused here, V3 knows nothing of it and still takes payments", async function () {
        const id = await oldLink();
        await v4.connect(shop).revokeLink(id);
        expect(await v4.isLinkActive(id)).to.equal(false);
        await expect(sendPlace(v4Router, id, USDC(5))).to.be.revertedWithCustomError(
          v4,
          "LinkNotActive"
        );
        await expectLink(v3, id, { owner: shop.address });
        expect(await v3.isLinkActive(id)).to.equal(true);
        await pay(v3Router, id, USDC(5));
        // And V3's payment does not open it again here.
        await expectLink(v4, id, { owner: shop.address, status: REVOKED });
      });

      it("the shop is frozen on V3: refused here, and it arrives here frozen", async function () {
        const id = await oldLink();
        await v3.freezeMerchant(shop.address);
        expect(await v4.isLinkActive(id)).to.equal(false);
        await expectRefusedInside(sendPlace(v4Router, id, USDC(5)), "MerchantIsFrozen");
        await expectNothingCopied();

        // While it has not moved, V4 follows V3 in both directions.
        await v3.unfreezeMerchant(shop.address);
        expect(await v4.isLinkActive(id)).to.equal(true);
        await v3.freezeMerchant(shop.address);

        // Anyone may move it. The freeze comes along, and unfreezing it on V3 no longer helps.
        await expect(v4.connect(stranger).importMerchant(shop.address))
          .to.emit(v4, "MerchantImported")
          .withArgs(shop.address, v3.target, true);
        await v3.unfreezeMerchant(shop.address);
        expect(await v3.isLinkActive(id)).to.equal(true);
        expect(await v4.isLinkActive(id)).to.equal(false);
        await expectRefusedInside(sendPlace(v4Router, id, USDC(5)), "MerchantIsFrozen");

        await v4.connect(manager).unfreezeMerchant(shop.address);
        expect(await v4.isLinkActive(id)).to.equal(true);
        await pay(v4Router, id, USDC(5));
        expect(await money(v4, shop)).to.deep.equal([USDC(5), 0n, USDC(5)]);
      });

      it("the shop was frozen on V4 before it moved: the move does not undo that", async function () {
        const id = await oldLink();
        await expect(v4.connect(support).freezeMerchant(shop.address))
          .to.emit(v4, "MerchantFrozen")
          .withArgs(shop.address);
        expect(await v3.isLinkActive(id)).to.equal(true);
        expect(await v4.isLinkActive(id)).to.equal(false);
        await expectRefusedInside(sendPlace(v4Router, id, USDC(5)), "MerchantIsFrozen");
        await expectNothingCopied();

        // Not frozen on V3, but V4's own freeze stays, and the event says so.
        await expect(v4.importMerchant(shop.address))
          .to.emit(v4, "MerchantImported")
          .withArgs(shop.address, v3.target, true);
        expect((await v4.getMerchantInfo(shop.address)).isFrozen).to.equal(true);
        expect(await v4.isLinkActive(id)).to.equal(false);
        await expectRefusedInside(sendPlace(v4Router, id, USDC(5)), "MerchantIsFrozen");
        await expectRefusedInside(sendSale(v4, shop, USDC(5)), "MerchantIsFrozen");

        await v4.connect(manager).unfreezeMerchant(shop.address);
        await pay(v4Router, id, USDC(5));
      });

      it("a fixed amount above V4's limit per sale: refused here until the Safe raises the limit", async function () {
        // V3 allowed 300 for BRL; V4 starts at 100.
        await v3.setLimitBounds(1, 25, USDC(1), USDC(300));
        await v3.setPerTxCap(BRL, USDC(300));
        const link = { by: shop2, currency: BRL };
        const atLimit = await oldLink({ ...link, amount: USDC(100) });
        const above = await oldLink({ ...link, amount: USDC(100) + 1n });
        const big = await oldLink({ ...link, amount: USDC(300) });
        expect(await v3.isLinkActive(big)).to.equal(true);

        // The same answer while the shop has not moved, and after it has.
        for (const moved of [false, true]) {
          if (moved) await v4.importMerchant(shop2.address);
          expect(await v4.registered(shop2.address)).to.equal(moved);
          expect(await v4.isLinkActive(atLimit)).to.equal(true);
          expect(await v4.isLinkActive(above)).to.equal(false);
          expect(await v4.isLinkActive(big)).to.equal(false);
          await expectRefusedInside(
            sendPlace(v4Router, above, USDC(100) + 1n, { currency: BRL }),
            "ExceedsPerTxCap"
          );
        }
        await pay(v4Router, atLimit, USDC(100), { currency: BRL });

        await v4.setLimitBounds(1, 25, USDC(1), USDC(300));
        await v4.setPerTxCap(BRL, USDC(300));
        expect(await v4.isLinkActive(big)).to.equal(true);
        await pay(v4Router, big, USDC(300), { currency: BRL });
        expect(await money(v4, shop2)).to.deep.equal([USDC(400), 0n, USDC(400)]);
      });

      it("the limit per sale follows the link's currency, whatever currency the shop has", async function () {
        await v3.setPerTxCap(INR, USDC(80));
        const reais = await oldLink({ amount: USDC(60), currency: BRL }); // an INR shop
        const rupees = await oldLink({ amount: USDC(60), currency: INR, by: shop2 }); // a BRL shop
        expect(await v3.isLinkActive(reais)).to.equal(true);
        expect(await v3.isLinkActive(rupees)).to.equal(true);

        // BRL's 100 for the first, INR's 50 for the second. The same answer while the shops
        // have not moved, and after they have.
        for (const moved of [false, true]) {
          if (moved) for (const who of [shop, shop2]) await v4.importMerchant(who.address);
          expect(await v4.isLinkActive(reais)).to.equal(true);
          expect(await v4.isLinkActive(rupees)).to.equal(false);
          await expectRefusedInside(sendPlace(v4Router, rupees, USDC(60)), "ExceedsPerTxCap");
        }
        await pay(v4Router, reais, USDC(60), { currency: BRL });
      });

      it("another currency than the shop's: payable in exactly that currency", async function () {
        const id = await oldLink({ currency: BRL });
        await expect(sendPlace(v4Router, id, USDC(5))).to.be.revertedWithCustomError(
          v4,
          "InvalidCurrency"
        );
        const orderId = await place(v4Router, id, USDC(5), { currency: BRL });
        expect((await diamond.orders(orderId)).currency).to.equal(BRL);
        await expectLink(v4, id, { owner: shop.address, currency: BRL, uses: 1n });
        expect((await v4.getMerchantInfo(shop.address)).currency).to.equal(INR);
      });

      it("an id that exists nowhere: LinkNotFound, and not active", async function () {
        const router = await actAs(v4Router.target);
        for (const id of [ethers.id("nowhere"), ethers.ZeroHash]) {
          await expect(v4.getLink(id)).to.be.revertedWithCustomError(v4, "LinkNotFound");
          expect(await v4.isLinkActive(id)).to.equal(false);
          for (const who of [shop, support, safe]) {
            await expect(v4.connect(who).revokeLink(id)).to.be.revertedWithCustomError(
              v4,
              "LinkNotFound"
            );
            await expect(v4.connect(who).resetLinkStrikes(id)).to.be.revertedWithCustomError(
              v4,
              "LinkNotFound"
            );
          }
          await expect(sendPlace(v4Router, id, USDC(5))).to.be.revertedWithCustomError(
            v4Router,
            "NotLinkAgent"
          );
          // Even if the Router itself asked for it.
          await expect(
            v4.connect(router).relayerPlaceOrder(id, price.target, 2, USDC(5), INR, 0, PUBKEY)
          ).to.be.revertedWithCustomError(v4, "LinkNotFound");
        }
      });

      it("no previous integrator at all: V3's links do not exist, own links work", async function () {
        const id = await oldLink();
        const { integrator: alone } = await deployTerminal(diamond.target, usdc.target);
        await diamond.registerIntegrator(alone.target, await alone.proxyImpl());
        const router = await deployRouter(alone.target);
        await alone.setTrustedRelayer(router.target);

        await expect(alone.getLink(id)).to.be.revertedWithCustomError(alone, "LinkNotFound");
        expect(await alone.isLinkActive(id)).to.equal(false);
        await expect(alone.revokeLink(id)).to.be.revertedWithCustomError(alone, "LinkNotFound");
        expect(await router.linkAgent(id)).to.equal(ethers.ZeroAddress);
        await expect(
          alone.connect(shop).createLink(1, 0, INR, 0, 0, "0x")
        ).to.be.revertedWithCustomError(alone, "NotRegistered");

        await alone.connect(shop).registerMerchant("0x", "Fresh", "INR", SECTOR);
        await alone.connect(shop).createLink(1, 0, INR, 0, 0, "0x");
        const own = linkIdOf(shop.address, 1);
        expect(await alone.isLinkActive(own)).to.equal(true);
        await router.connect(shop).registerAgent(own, wallet.address);
        await place(router, own, USDC(5));
        await expectLink(alone, own, { owner: shop.address, uses: 1n });
      });

      it("only the newest previous integrator is asked for links; shops come from all of them", async function () {
        // An older one, with a shop and a link that V3 has never heard of.
        const older = await deployV3(diamond.target, usdc.target);
        await older.connect(newShop).registerMerchant("0x", "Old Timer", "INR", SECTOR);
        const oldest = v3LinkIdOf(newShop.address, 5);
        await older.connect(newShop).createLink(oldest, 0, INR, 0, 0, "0x");
        const id = await oldLink();

        const { integrator: next } = await deployTerminal(diamond.target, usdc.target, [
          v3.target,
          older.target,
        ]);
        await expectLink(next, id, { owner: shop.address });
        expect(await next.isLinkActive(id)).to.equal(true);
        await expect(next.getLink(oldest)).to.be.revertedWithCustomError(next, "LinkNotFound");
        expect(await next.isLinkActive(oldest)).to.equal(false);
        await expect(next.importMerchant(newShop.address))
          .to.emit(next, "MerchantImported")
          .withArgs(newShop.address, older.target, false);
      });

      it("V3's own switches do not stop V4, V4's do", async function () {
        const id = await oldLink();
        const other = await oldLink();
        // Both of V3's switches off.
        await v3.setLinkOrdersEnabled(false);
        await v3.pause();
        expect(await v3.isLinkActive(id)).to.equal(false);
        expect(await v4.isLinkActive(id)).to.equal(true);
        await place(v4Router, id, USDC(5));

        await v4.setLinkOrdersEnabled(false);
        expect(await v4.isLinkActive(other)).to.equal(false);
        await expect(sendPlace(v4Router, other, USDC(5))).to.be.revertedWithCustomError(
          v4,
          "LinkOrdersDisabled"
        );
        await v4.setLinkOrdersEnabled(true);
        await v4.connect(pauser).pause();
        expect(await v4.isLinkActive(other)).to.equal(false);
        await expect(sendPlace(v4Router, other, USDC(5))).to.be.revertedWithCustomError(
          v4,
          "Paused"
        );
        await v4.unpause();
        expect(await v4.isLinkActive(other)).to.equal(true);
        await place(v4Router, other, USDC(5));
      });
    });

    describe("revokeLink and resetLinkStrikes on a link that was not copied yet", function () {
      it("revoke by the owner or the Safe: copied here as revoked, V3 stays as it was", async function () {
        const ids: string[] = [];
        for (const who of [shop, safe]) {
          const id = await oldLink();
          ids.push(id);
          const tx = await v4.connect(who).revokeLink(id);
          expect(logsOf(await tx.wait(), v4).map((l) => l.name)).to.deep.equal([
            "LinkImported",
            "LinkRevoked",
          ]);
          await expect(tx).to.emit(v4, "LinkImported").withArgs(id, shop.address);
          await expect(tx).to.emit(v4, "LinkRevoked").withArgs(id, who.address);

          await expectLink(v4, id, { owner: shop.address, status: REVOKED });
          await expectLink(v3, id, { owner: shop.address });
          await expect(sendPlace(v4Router, id, USDC(5))).to.be.revertedWithCustomError(
            v4,
            "LinkNotActive"
          );
          await expect(v4.connect(who).revokeLink(id)).to.be.revertedWithCustomError(
            v4,
            "LinkNotActive"
          );
        }
        expect(await v4.getMerchantLinks(shop.address, 0, 10)).to.deep.equal(ids);
        // Closing a link is not a reason to move the shop.
        expect(await v4.registered(shop.address)).to.equal(false);
      });

      it("reset by the owner, SUPPORT or the Safe: copied with 0 strikes, V3 keeps its own", async function () {
        for (const who of [shop, support, safe]) {
          const id = await oldLink();
          await falseClaim(v3Router, id, USDC(5));
          await expectLink(v3, id, { owner: shop.address, uses: 1n, strikes: 1n });

          const tx = await v4.connect(who).resetLinkStrikes(id);
          await expect(tx).to.emit(v4, "LinkImported").withArgs(id, shop.address);
          await expect(tx).to.emit(v4, "LinkStrikesReset").withArgs(id, 0n);
          await expectLink(v4, id, { owner: shop.address, uses: 1n });
          await expectLink(v3, id, { owner: shop.address, uses: 1n, strikes: 1n });

          // Still payable, although the shop itself has not moved yet in the first round.
          expect(await v4.isLinkActive(id)).to.equal(true);
          await falseClaim(v4Router, id, USDC(5));
          await expect(v4.connect(who).resetLinkStrikes(id))
            .to.emit(v4, "LinkStrikesReset")
            .withArgs(id, 1n);
          await expectLink(v4, id, { owner: shop.address, uses: 2n });
        }
      });

      it("a stranger, the link's own wallet, V3's admin and every other job get NotLinkOwner, and copy nothing", async function () {
        const id = await oldLink();
        for (const who of [
          stranger,
          wallet,
          v3Admin,
          manager,
          finance,
          faceDesk,
          pauser,
          support,
        ]) {
          if (who === support) continue; // it may reset strikes, not revoke: below
          await expect(v4.connect(who).revokeLink(id)).to.be.revertedWithCustomError(
            v4,
            "NotLinkOwner"
          );
          await expect(v4.connect(who).resetLinkStrikes(id)).to.be.revertedWithCustomError(
            v4,
            "NotLinkOwner"
          );
        }
        await expectNothingCopied();
        await expectLink(v4, id, { owner: shop.address });
      });
    });

    describe("what one record on each side means for a link with a maximum", function () {
      it("KNOWN LIMIT: a V3 payment open at the copy and cancelled later gives its use back on V3 only", async function () {
        const id = await oldLink({ maxUses: 2 });
        const open = await place(v3Router, id, USDC(5)); // V3: 1 of 2, not paid yet
        await pay(v4Router, id, USDC(5)); // copies "1 of 2" and makes it 2 of 2
        await cancelled(open);

        await expectLink(v3, id, { owner: shop.address, maxUses: 2n, uses: 0n });
        await expectLink(v4, id, { owner: shop.address, maxUses: 2n, uses: 2n });
        // One real payment was made, and V4 takes no second one.
        expect(await v4.isLinkActive(id)).to.equal(false);
        await expect(sendPlace(v4Router, id, USDC(5))).to.be.revertedWithCustomError(
          v4,
          "LinkAlreadyUsed"
        );
      });

      it("KNOWN LIMIT: while V3 still takes link payments, a one-payment link paid here can be paid there too", async function () {
        const id = await oldLink({ maxUses: 1 });
        await pay(v4Router, id, USDC(5));
        expect(await v4.isLinkActive(id)).to.equal(false);
        expect(await v3.isLinkActive(id)).to.equal(true);
        await pay(v3Router, id, USDC(5));
        expect(await money(v3, shop)).to.deep.equal([USDC(5), 0n, USDC(5)]);
        expect(await money(v4, shop)).to.deep.equal([USDC(5), 0n, USDC(5)]);

        // Closing V3 for link payments is what ends it.
        const next = await oldLink({ maxUses: 1 });
        await v3.setLinkOrdersEnabled(false);
        await pay(v4Router, next, USDC(5));
        await expect(sendPlace(v3Router, next, USDC(5))).to.be.revertedWithCustomError(
          v3,
          "LinkOrdersDisabled"
        );
      });
    });
  });

  // ─── 3. The Router ────────────────────────────────────────────────

  describe("3. LinkRouter: which wallet may drive a link", function () {
    it("knows its integrator and the previous Router, and refuses to be made without an integrator", async function () {
      expect(await v4Router.integrator()).to.equal(v4.target);
      expect(await v4Router.previousRouter()).to.equal(v3Router.target);
      await expect(deployRouter(ethers.ZeroAddress, v3Router.target)).to.be.revertedWithCustomError(
        v4Router,
        "ZeroAddress"
      );
    });

    it("a new link: the owner registers its wallet, once, and nobody else can", async function () {
      const id = await newLink({ agent: null });
      for (const who of [stranger, shop, wallet, support, manager, safe])
        await expect(
          v4Router.connect(who).registerAgent(id, wallet.address)
        ).to.be.revertedWithCustomError(v4Router, "NotLinkOwner");
      await expect(
        v4Router.connect(newShop).registerAgent(id, ethers.ZeroAddress)
      ).to.be.revertedWithCustomError(v4Router, "ZeroAddress");
      expect(await v4Router.linkAgent(id)).to.equal(ethers.ZeroAddress);

      await expect(v4Router.connect(newShop).registerAgent(id, wallet.address))
        .to.emit(v4Router, "AgentRegistered")
        .withArgs(id, wallet.address, newShop.address);
      expect(await v4Router.linkAgent(id)).to.equal(wallet.address);
      for (const agent of [wallet2, wallet])
        await expect(
          v4Router.connect(newShop).registerAgent(id, agent.address)
        ).to.be.revertedWithCustomError(v4Router, "AgentAlreadySet");
    });

    it("an old link that has a wallet keeps it: no second one, before and after it is copied", async function () {
      const id = await oldLink();
      const again = () => v4Router.connect(shop).registerAgent(id, wallet2.address);
      await expect(again()).to.be.revertedWithCustomError(v4Router, "AgentAlreadySet");
      await expect(
        v4Router.connect(stranger).registerAgent(id, strangerWallet.address)
      ).to.be.revertedWithCustomError(v4Router, "NotLinkOwner");
      await pay(v4Router, id, USDC(5));
      await expect(again()).to.be.revertedWithCustomError(v4Router, "AgentAlreadySet");
      expect(await v4Router.linkAgent(id)).to.equal(wallet.address);
    });

    it("an old link without a wallet can get one here, and V3's Router can no longer change it", async function () {
      const id = await oldLink({ agent: null });
      await expect(sendPlace(v4Router, id, USDC(5))).to.be.revertedWithCustomError(
        v4Router,
        "NotLinkAgent"
      );
      await expect(
        v4Router.connect(stranger).registerAgent(id, strangerWallet.address)
      ).to.be.revertedWithCustomError(v4Router, "NotLinkOwner");
      await expect(v4Router.connect(shop).registerAgent(id, wallet.address))
        .to.emit(v4Router, "AgentRegistered")
        .withArgs(id, wallet.address, shop.address);
      expect(await v3Router.linkAgent(id)).to.equal(ethers.ZeroAddress);

      await v3Router.connect(shop).registerAgent(id, wallet2.address);
      expect(await v4Router.linkAgent(id)).to.equal(wallet.address);
      await expect(sendPlace(v4Router, id, USDC(5), { by: wallet2 })).to.be.revertedWithCustomError(
        v4Router,
        "NotLinkAgent"
      );
      await pay(v4Router, id, USDC(5));
      await expectLink(v4, id, { owner: shop.address, uses: 1n });
    });

    it("an old link that gets its wallet on V3 after the change works here at once", async function () {
      const id = await oldLink({ agent: null });
      await pay(v4Router, await oldLink(), USDC(5)); // the shop has moved already
      await v3Router.connect(shop).registerAgent(id, wallet2.address);
      expect(await v4Router.linkAgent(id)).to.equal(wallet2.address);
      await pay(v4Router, id, USDC(5), { by: wallet2 });
    });

    it("a wallet from V3 drives its own link and no other", async function () {
      const a = await oldLink();
      const b = await oldLink({ agent: wallet2 });
      const orderId = await place(v4Router, b, USDC(5), { by: wallet2 });
      await diamond.simulateOrderAccepted(orderId);

      await expect(sendPlace(v4Router, b, USDC(5))).to.be.revertedWithCustomError(
        v4Router,
        "NotLinkAgent"
      );
      const paid = await sign(v4Router, "MarkPaid", b, orderId);
      const cancel = await sign(v4Router, "Cancel", b, orderId);
      const asA = v4Router.connect(wallet);
      await expect(asA.markPaid(b, orderId, paid)).to.be.revertedWithCustomError(
        v4Router,
        "NotLinkAgent"
      );
      await expect(asA.cancel(b, orderId, cancel)).to.be.revertedWithCustomError(
        v4Router,
        "NotLinkAgent"
      );
      // Naming its own link for the other link's order does not help either.
      await expect(asA.markPaid(a, orderId, paid)).to.be.revertedWithCustomError(
        v4Router,
        "OrderLinkMismatch"
      );
      await v4Router.connect(wallet2).markPaid(b, orderId, paid);
    });

    it("a wallet cannot go around the Router", async function () {
      const id = await oldLink();
      const orderId = await place(v4Router, id, USDC(5));
      await diamond.simulateOrderAccepted(orderId);
      const direct = v4.connect(wallet);
      for (const call of [
        () => direct.relayerPlaceOrder(id, price.target, 2, USDC(5), INR, 0, PUBKEY),
        () => direct.relayerMarkPaid(id, orderId),
        () => direct.relayerCancelOrder(id, orderId),
      ])
        await expect(call()).to.be.revertedWithCustomError(v4, "OnlyTrustedRelayer");
    });

    it("a Router without a previous one knows no wallets from V3: the owner registers here", async function () {
      const id = await oldLink();
      const plain = await deployRouter(v4.target);
      await v4.setTrustedRelayer(plain.target);
      expect(await plain.previousRouter()).to.equal(ethers.ZeroAddress);
      expect(await plain.linkAgent(id)).to.equal(ethers.ZeroAddress);
      await expect(sendPlace(plain, id, USDC(5))).to.be.revertedWithCustomError(
        plain,
        "NotLinkAgent"
      );
      await plain.connect(shop).registerAgent(id, wallet2.address);
      await pay(plain, id, USDC(5), { by: wallet2 });
      await expectLink(v4, id, { owner: shop.address, uses: 1n });
    });

    it("a customer's signature for one Router is worth nothing on the other", async function () {
      const id = await oldLink();
      for (const [router, other] of [
        [v4Router, v3Router],
        [v3Router, v4Router],
      ]) {
        for (const action of ["MarkPaid", "Cancel"] as Action[]) {
          const orderId = await place(router, id, USDC(5));
          await diamond.simulateOrderAccepted(orderId);
          const send = (signature: string) =>
            action === "MarkPaid"
              ? router.connect(wallet).markPaid(id, orderId, signature)
              : router.connect(wallet).cancel(id, orderId, signature);

          await expect(send(await sign(other, action, id, orderId))).to.be.revertedWithCustomError(
            router,
            "BadCustomerSignature"
          );
          // Same link, order, key and wallet: only the Router in the signature was wrong.
          await expect(send(await sign(router, action, id, orderId)))
            .to.emit(router, action === "MarkPaid" ? "OrderMarkedPaid" : "OrderCancelled")
            .withArgs(id, orderId);
        }
      }
    });

    it("an order placed through one Router does not exist for the other", async function () {
      const id = await oldLink();
      for (const [router, other] of [
        [v4Router, v3Router],
        [v3Router, v4Router],
      ]) {
        const orderId = await place(router, id, USDC(5));
        await diamond.simulateOrderAccepted(orderId);
        const send = other.connect(wallet);
        await expect(
          send.markPaid(id, orderId, await sign(other, "MarkPaid", id, orderId))
        ).to.be.revertedWithCustomError(other, "UnknownOrder");
        await expect(
          send.cancel(id, orderId, await sign(other, "Cancel", id, orderId))
        ).to.be.revertedWithCustomError(other, "UnknownOrder");
        expect(await other.orderCustomer(orderId)).to.equal(ethers.ZeroAddress);
      }
      // V4 itself says the same if its Router ever asked about a V3 order.
      const onV3 = await place(v3Router, id, USDC(5));
      await expect(
        v4.connect(await actAs(v4Router.target)).relayerMarkPaid(id, onV3)
      ).to.be.revertedWithCustomError(v4, "LinkNotFound");
    });

    it("a payment on an old link can be disputed here, through the same wallet", async function () {
      const id = await oldLink({ maxUses: 1 });
      await falseClaim(v4Router, id, USDC(5));
      const orderId = (await diamond.nextOrderId()) - 1n;
      await time.increase(15 * 60);
      const { name, version, chainId, verifyingContract } = await v4Router.eip712Domain();
      const signature = await customer.signTypedData(
        { name, version, chainId, verifyingContract },
        {
          Dispute: [
            { name: "linkId", type: "bytes32" },
            { name: "orderId", type: "uint256" },
            { name: "redactTransId", type: "uint256" },
          ],
        },
        { linkId: id, orderId, redactTransId: 1234 }
      );
      await expect(v4Router.connect(wallet).dispute(id, orderId, 1234, signature))
        .to.emit(diamond, "MockDisputeRaised")
        .withArgs(orderId, await v4.proxyAddress(shop.address), 1234n);
    });
  });

  describe("3b. ids of V3 and ids made here never meet", function () {
    it("an id that ends in 00000004 is looked up here only", async function () {
      const id = linkIdOf(shop.address, 42n);
      await v3.connect(shop).createLink(id, 0, INR, 0, 0, "0x");

      for (const call of [
        () => v4.getLink(id),
        () => v4.connect(shop).revokeLink(id),
        () => v4.connect(shop).resetLinkStrikes(id),
        () => v4.revokeLink(id), // the Safe
        () => v4Router.connect(shop).registerAgent(id, wallet.address),
      ])
        await expect(call()).to.be.revertedWithCustomError(v4, "LinkNotFound");
      expect(await v4.isLinkActive(id)).to.equal(false);
      await expect(sendPlace(v4Router, id, USDC(5))).to.be.reverted;
      await expectNothingCopied();

      // It is there as soon as the shop makes it here.
      expect(await newLink({ by: shop, salt: 42n })).to.equal(id);
      await expectLink(v4, id, { owner: shop.address });
      await pay(v4Router, id, USDC(5));
      expect(await money(v4, shop)).to.deep.equal([USDC(5), 0n, USDC(5)]);
    });

    it("the same salt on V3 and here gives a shop two links; a revoke on V3 stays a revoke", async function () {
      const old = await oldLink({ salt: 44n });
      await v3.connect(shop).revokeLink(old);
      const id = await newLink({ by: shop, salt: 44n });
      expect(id).to.not.equal(old);
      expect(await v4.isLinkActive(id)).to.equal(true);
      expect(await v4.isLinkActive(old)).to.equal(false);
      await expect(sendPlace(v4Router, old, USDC(5))).to.be.revertedWithCustomError(
        v4,
        "LinkNotActive"
      );
    });

    it("only the last four bytes decide, all four of them", async function () {
      const start = linkIdOf(shop.address, 1).slice(0, 2 + 56);
      const isV3s = async (end: string) => {
        const id = start + end;
        await v3.connect(shop).createLink(id, 0, INR, 0, 0, "0x");
        return v4.isLinkActive(id);
      };
      for (const end of ["00000003", "00000005", "00000104", "00010004", "01000004", "04000000"])
        expect(await isV3s(end), end).to.equal(true);
      expect(await isV3s("00000004")).to.equal(false);
    });
  });

  // ─── 4. The day of the change ─────────────────────────────────────

  describe("4. the day of the change, as one story", function () {
    it("V3's money, orders, freeze and counts stay on V3; V4 starts clean next to it", async function () {
      use(await loadFixture(v3Only));

      // ── The morning: only V3 ──
      await v3.setMerchantDailyLimit(shop.address, 12);
      await complete(await sale(v3, shop, USDC(30)));
      const link = await oldLink();
      await pay(v3Router, link, USDC(5));
      await complete(await sale(v3, stranger, USDC(10))); // this shop is frozen next
      await time.increase(HOLD + 1);
      await complete(await sale(v3, shop, USDC(20))); // still locked when V4 comes
      const openOrder = await sale(v3, shop, USDC(15)); // still open when V4 comes
      const frozen = stranger;
      const frozenLink = await oldLink({ by: frozen, agent: wallet2 });
      await v3.freezeMerchant(frozen.address);

      expect(await money(v3, shop)).to.deep.equal([USDC(20), USDC(35), USDC(55)]);
      expect([...(await v3.getDailyTxInfo(shop.address))]).to.deep.equal([4n, 12n]);

      // ── V4 goes live ──
      use(await goLive({ usdc, diamond, price, v3, v3Router }));
      expect(await money(v4, shop)).to.deep.equal([0n, 0n, 0n]);
      expect(await v4.totalOwed()).to.equal(0n);
      // Today's count starts new, and the shop's own 12 from V3 is not taken over.
      expect([...(await v4.getDailyTxInfo(shop.address))]).to.deep.equal([0n, 5n]);

      // The shop sells on V4 while its V3 order is still open.
      await complete(await sale(v4, shop, USDC(8)));
      expect(await v4.registered(shop.address)).to.equal(true);
      expect(await v4.merchantDailyLimit(shop.address)).to.equal(0n);
      expect([...(await v4.getDailyTxInfo(shop.address))]).to.deep.equal([1n, 5n]);
      expect(await money(v4, shop)).to.deep.equal([USDC(8), 0n, USDC(8)]);

      // The open V3 order completes on V3. V4 can do nothing with it.
      await diamond.simulateOrderAccepted(openOrder);
      await complete(openOrder);
      expect(await money(v3, shop)).to.deep.equal([USDC(35), USDC(35), USDC(70)]);
      expect(await money(v4, shop)).to.deep.equal([USDC(8), 0n, USDC(8)]);
      await expect(v4.connect(shop).sweepStrandedBuy(openOrder)).to.be.revertedWithCustomError(
        v4,
        "UnknownWithdrawal"
      );

      // The same old link, paid on V4 and on V3 within minutes.
      await pay(v4Router, link, USDC(6));
      await time.increase(120);
      await pay(v3Router, link, USDC(7));
      await expectLink(v4, link, { owner: shop.address, uses: 2n }); // V3's first and its own
      await expectLink(v3, link, { owner: shop.address, uses: 2n }); // the first and the last
      expect(await money(v4, shop)).to.deep.equal([USDC(14), 0n, USDC(14)]);
      expect((await money(v3, shop))[2]).to.equal(USDC(77));
      expect([...(await v3.getDailyTxInfo(shop.address))]).to.deep.equal([5n, 12n]);
      expect([...(await v4.getDailyTxInfo(shop.address))]).to.deep.equal([2n, 5n]);
      await expectBooksBalance(v3, v4);

      // ── After the hold ── each side pays out its own money and not a unit more.
      await time.increase(2 * HOLD);
      expect(await money(v3, shop)).to.deep.equal([0n, USDC(77), USDC(77)]);
      expect(await money(v4, shop)).to.deep.equal([0n, USDC(14), USDC(14)]);
      await expect(v4.connect(shop).withdrawUSDC(USDC(14) + 1n)).to.be.revertedWithCustomError(
        v4,
        "InsufficientAvailableBalance"
      );
      await expect(v3.connect(shop).withdrawUSDC(USDC(77))).to.changeTokenBalances(
        usdc,
        [v3, v4, shop],
        [-USDC(77), 0n, USDC(77)]
      );
      expect(await money(v4, shop)).to.deep.equal([0n, USDC(14), USDC(14)]);
      await expect(v4.connect(shop).withdrawUSDC(USDC(14))).to.changeTokenBalances(
        usdc,
        [v3, v4, shop],
        [0n, -USDC(14), USDC(14)]
      );
      expect(await v3.totalOwed()).to.equal(USDC(10)); // the frozen shop's
      expect(await v4.totalOwed()).to.equal(0n);
      await expectBooksBalance(v3, v4);

      // ── The frozen shop ── is frozen on both, whichever door it tries.
      await expect(v3.connect(frozen).withdrawUSDC(USDC(10))).to.be.revertedWithCustomError(
        v3,
        "MerchantIsFrozen"
      );
      await expectRefusedInside(sendSale(v4, frozen, USDC(1)), "MerchantIsFrozen");
      await expect(
        v4.connect(frozen).createLink(1, 0, INR, 0, 0, "0x")
      ).to.be.revertedWithCustomError(v4, "MerchantIsFrozen");
      await expect(
        v4.connect(frozen).registerMerchant("0x", "A New Name", "INR", SECTOR)
      ).to.be.revertedWithCustomError(v4, "AlreadyRegistered");
      expect(await v4.isLinkActive(frozenLink)).to.equal(false);
      await v4.importMerchant(frozen.address);
      expect((await v4.getMerchantInfo(frozen.address)).isFrozen).to.equal(true);
      // Unfrozen on V4 only: it sells here, and its V3 money stays locked in on V3.
      await v4.connect(manager).unfreezeMerchant(frozen.address);
      await complete(await sale(v4, frozen, USDC(1)));
      expect(await money(v4, frozen)).to.deep.equal([USDC(1), 0n, USDC(1)]);
      await expect(v3.connect(frozen).withdrawUSDC(USDC(10))).to.be.revertedWithCustomError(
        v3,
        "MerchantIsFrozen"
      );
      expect(await money(v3, frozen)).to.deep.equal([0n, USDC(10), USDC(10)]);

      // ── The daily limit ── five on V4, whatever V3 allows, until someone changes it here.
      for (let i = 0; i < 3; i++) await sale(v4, shop, USDC(1));
      expect([...(await v4.getDailyTxInfo(shop.address))]).to.deep.equal([5n, 5n]);
      await expectRefusedInside(sendSale(v4, shop, USDC(1)), "DailyLimitReached");
      await expectRefusedInside(sendPlace(v4Router, link, USDC(1)), "DailyLimitReached");
      await sale(v3, shop, USDC(1)); // V3 still has room
      await v4.connect(manager).setMerchantDailyLimit(shop.address, 6);
      await sale(v4, shop, USDC(1));
      await expectRefusedInside(sendSale(v4, shop, USDC(1)), "DailyLimitReached");
      // Another shop: the face check comes first, and moves it here.
      expect(await v4.registered(shop2.address)).to.equal(false);
      await expect(v4.connect(faceDesk).confirmFace(shop2.address))
        .to.emit(v4, "MerchantImported")
        .withArgs(shop2.address, v3.target, false);
      expect(await v4.registered(shop2.address)).to.equal(true);
      expect([...(await v4.getDailyTxInfo(shop2.address))]).to.deep.equal([0n, 30n]);

      // ── The next day ── both counts start again, each with its own limit.
      await time.increase(86400);
      expect([...(await v3.getDailyTxInfo(shop.address))]).to.deep.equal([0n, 12n]);
      expect([...(await v4.getDailyTxInfo(shop.address))]).to.deep.equal([0n, 6n]);
    });

    it("a shop frozen on V3 after it moved is not frozen on V4: each side needs its own freeze", async function () {
      const id = await oldLink();
      await pay(v4Router, id, USDC(5));
      await v3.freezeMerchant(shop.address);
      expect(await v3.isLinkActive(id)).to.equal(false);
      expect(await v4.isLinkActive(id)).to.equal(true);
      await pay(v4Router, id, USDC(5));

      await v4.connect(support).freezeMerchant(shop.address);
      expect(await v4.isLinkActive(id)).to.equal(false);
      await expectRefusedInside(sendPlace(v4Router, id, USDC(5)), "MerchantIsFrozen");
    });

    it("limits and a fee written on V4 before a shop moves count from its first payment here", async function () {
      const id = await oldLink();
      await v4.connect(manager).setMerchantDailyLimit(shop.address, 1);
      await v4.setFee(shop.address, 100); // 1%
      await pay(v4Router, id, USDC(5));
      expect(await money(v4, shop)).to.deep.equal([USDC("4.95"), 0n, USDC("4.95")]);
      expect([...(await v4.getDailyTxInfo(shop.address))]).to.deep.equal([1n, 1n]);
      await expectRefusedInside(sendPlace(v4Router, id, USDC(5)), "DailyLimitReached");
      expect((await usdc.balanceOf(v4.target)) - (await v4.totalOwed())).to.equal(USDC("0.05"));
    });
  });

  // ─── 5. The price list ────────────────────────────────────────────

  describe("5. TerminalPriceClient: the quantity is the price", function () {
    /** The opcodes in a contract's code. What follows a PUSH is data and is skipped. */
    function opcodes(code: string, hasMetadata = true): Set<number> {
      const all = Buffer.from(code.slice(2), "hex");
      const end = hasMetadata ? all.length - 2 - all.readUInt16BE(all.length - 2) : all.length;
      const found = new Set<number>();
      for (let i = 0; i < end; i++) {
        found.add(all[i]);
        if (all[i] >= 0x60 && all[i] <= 0x7f) i += all[i] - 0x5f;
      }
      return found;
    }
    const SSTORE = 0x55;

    it("one unit of any product costs 0.000001 USDC", async function () {
      for (const id of [0n, 1n, 2n, ethers.MaxUint256])
        expect(await price.getProductPrice(id)).to.equal(1n);
    });

    it("so a quantity of 12,345,678 is a sale of 12.345678 USDC, at the counter and by link", async function () {
      const quantity = 12_345_678n;
      const counter = await sale(v4, newShop, quantity);
      const id = await newLink();
      const link = await place(v4Router, id, quantity, { product: ethers.MaxUint256 });
      for (const orderId of [counter, link])
        expect((await diamond.orders(orderId)).amount).to.equal(quantity);

      await complete(counter);
      await markPaid(v4Router, id, link);
      await complete(link);
      expect(await money(v4, newShop)).to.deep.equal([24_691_356n, 0n, 24_691_356n]);
      await time.increase(2 * HOLD);
      await expect(v4.connect(newShop).withdrawUSDC(24_691_356n)).to.changeTokenBalance(
        usdc,
        newShop,
        24_691_356n
      );
      await expectBooksBalance(v4);
    });

    it("the smallest and the biggest sale of an INR shop are exact, and nothing outside them", async function () {
      expect((await diamond.orders(await sale(v4, newShop, 1n))).amount).to.equal(1n);
      expect((await diamond.orders(await sale(v4, newShop, USDC(50)))).amount).to.equal(USDC(50));
      await expect(sendSale(v4, newShop, 0n)).to.be.revertedWithCustomError(v4, "InvalidQuantity");
      await expectRefusedInside(sendSale(v4, newShop, USDC(50) + 1n), "ExceedsPerTxCap");
    });

    it("has that one function and nothing else", async function () {
      const { abi } = await artifacts.readArtifact("TerminalPriceClient");
      expect(abi.map((x: any) => `${x.type} ${x.name} ${x.stateMutability}`)).to.deep.equal([
        "function getProductPrice pure",
      ]);
      // Neither the old client's functions nor plain ETH get in.
      const old = await ethers.getContractFactory("SimpleERC721Client");
      const data = old.interface.encodeFunctionData("setProductPrice", [PRODUCT, 5]);
      await expect(
        v3Admin.sendTransaction({ to: price.target, data })
      ).to.be.revertedWithoutReason();
      await expect(
        v3Admin.sendTransaction({ to: price.target, value: 1n })
      ).to.be.revertedWithoutReason();
    });

    it("its code never writes storage and never calls anyone", async function () {
      // The reader itself first: data after a PUSH is no opcode, a real SSTORE is found.
      expect(opcodes("0x605500", false).has(SSTORE)).to.equal(false);
      expect(opcodes("0x60005500", false).has(SSTORE)).to.equal(true);
      const old = await artifacts.readArtifact("SimpleERC721Client");
      expect(opcodes(old.deployedBytecode).has(SSTORE)).to.equal(true);

      const found = opcodes(await ethers.provider.getCode(price.target));
      const forbidden = {
        SSTORE,
        TSTORE: 0x5d,
        CREATE: 0xf0,
        CALL: 0xf1,
        CALLCODE: 0xf2,
        DELEGATECALL: 0xf4,
        CREATE2: 0xf5,
        SELFDESTRUCT: 0xff,
      };
      for (const [name, op] of Object.entries(forbidden))
        expect(found.has(op), name).to.equal(false);
    });
  });

  // ─── 6. Gas ───────────────────────────────────────────────────────

  describe("6. gas of a link payment", function () {
    it("the first payment on an old link stays affordable, and later ones are normal", async function () {
      // Coverage adds its own instructions to every line, so its gas means nothing.
      if ((hre as any).__SOLIDITY_COVERAGE_RUNNING) this.skip();
      const gas = async (tx: Promise<any>) => Number((await (await tx).wait()).gasUsed);

      const notMoved = await gas(sendPlace(v4Router, await oldLink(), USDC(5)));

      const id2 = await oldLink({ by: shop2 });
      await v4.importMerchant(shop2.address);
      const moved = await gas(sendPlace(v4Router, id2, USDC(5)));

      // The shop has moved and has sold here before: only the link is new to V4.
      const selling = await gas(sendPlace(v4Router, await oldLink(), USDC(5)));

      // A V4 link of a shop that sells here, and the same link again.
      const id = await newLink();
      await complete(await sale(v4, newShop, USDC(5)));
      const first = await gas(sendPlace(v4Router, id, USDC(5)));
      const normal = await gas(sendPlace(v4Router, id, USDC(5)));

      // The longest name and payout text a shop can have: the dearest move there is.
      const biggest = customer;
      await v3
        .connect(biggest)
        .registerMerchant("0x" + "ab".repeat(1024), "x".repeat(128), "INR", SECTOR);
      const idBig = await oldLink({ by: biggest });
      const worst = await gas(sendPlace(v4Router, idBig, USDC(5)));

      const line = (what: string, n: number) =>
        `      [gas] ${what.padEnd(58)}${n.toLocaleString("en-US").padStart(10)}`;
      console.log(
        [
          line("first V4 payment on an old link, shop not moved", notMoved),
          line("  the same, with the longest name and payout text", worst),
          line("first V4 payment on an old link, shop moved, no sale yet", moved),
          line("first V4 payment on an old link, shop already sells here", selling),
          line("first payment on a V4 link", first),
          line("normal link payment", normal),
        ].join("\n")
      );

      expect(notMoved).to.be.lessThan(1_700_000);
      expect(worst).to.be.lessThan(2_300_000);
      expect(moved).to.be.lessThan(1_000_000);
      expect(selling).to.be.lessThan(800_000);
      expect(normal).to.be.lessThan(600_000);
      expect(normal).to.be.lessThan(selling);
      expect(selling).to.be.lessThan(moved);
      expect(moved).to.be.lessThan(notMoved);
    });
  });
});
