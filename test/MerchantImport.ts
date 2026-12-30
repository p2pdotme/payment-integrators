import { expect } from "chai";
import { ethers } from "hardhat";
import { SignerWithAddress } from "@nomicfoundation/hardhat-ethers/signers";
import {
  SnapshotRestorer,
  setCode,
  setStorageAt,
  takeSnapshot,
  time,
} from "@nomicfoundation/hardhat-network-helpers";
import { JOB, deployTerminal, deployV3 } from "./helpers/merchantTerminal";

/**
 * Carrying merchants over from previous integrators (MerchantImportLib).
 *
 * The promise under test: after an upgrade, a merchant registered on an older
 * integrator does NOT register again — their record (shop name, currency,
 * sector, payout handle) is copied on first use — and a merchant FROZEN there
 * arrives frozen here and cannot escape the freeze by registering fresh.
 */

const SECTOR = ethers.encodeBytes32String("Salon");
const INR = ethers.encodeBytes32String("INR");
const BRL = ethers.encodeBytes32String("BRL");
const PK = "04" + "ab".repeat(64);
const USDC = (n: number) => ethers.parseUnits(String(n), 6);
const HOUR = 60 * 60;
const DAY = 24 * HOUR;

describe("MerchantImport — no re-registration after an upgrade", function () {
  let owner: SignerWithAddress;
  let shopA: SignerWithAddress; // on the old integrator, with sector + payout
  let shopFrozen: SignerWithAddress; // frozen on the old integrator
  let shopOldest: SignerWithAddress; // only on the oldest (no sector)
  let fresh: SignerWithAddress; // never registered anywhere
  let manager: SignerWithAddress;

  let usdc: any, diamond: any, client: any;
  let oldI: any, newI: any, oldest: any;
  const PAYOUT = ethers.hexlify(ethers.toUtf8Bytes("encrypted-upi-blob"));

  async function deployNew(previous: any[] = []) {
    const { integrator } = await deployTerminal(
      await diamond.getAddress(),
      await usdc.getAddress(),
      await Promise.all(previous.map((p) => p.getAddress()))
    );
    await diamond.registerIntegrator(await integrator.getAddress(), await integrator.proxyImpl());
    return integrator;
  }

  // One test runs through months. Put the clock back for the test files after this one.
  let untouched: SnapshotRestorer;
  before(async () => (untouched = await takeSnapshot()));
  after(async () => untouched.restore());

  beforeEach(async function () {
    [owner, shopA, shopFrozen, shopOldest, fresh, manager] = await ethers.getSigners();
    usdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
    diamond = await (
      await ethers.getContractFactory("MockDiamond")
    ).deploy(await usdc.getAddress());
    await usdc.mint(await diamond.getAddress(), USDC(100000));

    // The OLD integrator: V3, the very code that is live today.
    oldI = await deployV3(await diamond.getAddress(), await usdc.getAddress());
    await diamond.registerIntegrator(await oldI.getAddress(), await oldI.proxyImpl());
    await oldI.connect(shopA).registerMerchant(PAYOUT, "Wissdom", "INR", SECTOR);
    await oldI.connect(shopFrozen).registerMerchant("0x", "Frozen Shop", "INR", SECTOR);
    await oldI.connect(owner).freezeMerchant(shopFrozen.address);

    // The OLDEST shape: no sector, 5-value getMerchantInfo.
    oldest = await (await ethers.getContractFactory("MockOldestIntegrator")).deploy();
    await oldest.seed(shopOldest.address, PAYOUT, "Oldest Shop", BRL, false);
    // shopA exists on the oldest too, under a different name — newest must win.
    await oldest.seed(shopA.address, "0x", "OLD NAME", BRL, false);

    // The NEW integrator, told about both, newest first.
    newI = await deployNew([oldI, oldest]);

    client = await (
      await ethers.getContractFactory("SimpleERC721Client")
    ).deploy(await newI.getAddress(), await usdc.getAddress(), "Item", "ITEM");
    await client.setProductPrice(1, USDC(1));
  });

  const sale = (who: SignerWithAddress) =>
    newI.connect(who).userPlaceOrder(client.target, 1, 2, INR, 0, PK);

  /** When the Safe may take the money of a shop whose freeze began in the latest block. */
  const in90Days = async () => (await time.latest()) + 90 * DAY;

  it("a returning merchant makes a sale with NO registration — their record is copied", async function () {
    expect(await newI.registered(shopA.address)).to.equal(false);
    await expect(sale(shopA))
      .to.emit(newI, "MerchantImported")
      .withArgs(shopA.address, await oldI.getAddress(), false)
      .and.to.emit(newI, "OrderPlaced");

    expect(await newI.registered(shopA.address)).to.equal(true);
    const [payout, name, currency, isReg, frozen, sector] = await newI.getMerchantInfo(
      shopA.address
    );
    expect(name).to.equal("Wissdom"); // from the NEWEST previous, not "OLD NAME"
    expect(currency).to.equal(INR);
    expect(sector).to.equal(SECTOR);
    expect(payout).to.equal(PAYOUT);
    expect(isReg).to.equal(true);
    expect(frozen).to.equal(false);
  });

  it("a returning merchant can create a payment link with no registration", async function () {
    await expect(newI.connect(shopA).createLink(ethers.id("l1"), 0, INR, 0, 0, "0x")).to.emit(
      newI,
      "MerchantImported"
    );
    expect(await newI.getMerchantLinkCount(shopA.address)).to.equal(1n);
  });

  it("a returning merchant cannot register fresh — the old record is used instead", async function () {
    await expect(
      newI.connect(shopA).registerMerchant("0x", "A New Name", "BRL", SECTOR)
    ).to.be.revertedWithCustomError(newI, "AlreadyRegistered");
  });

  it("a merchant FROZEN on the old integrator arrives frozen and cannot register fresh", async function () {
    // Every way in is refused…
    const proxy = await ethers.getContractFactory("UserProxy");
    await expect(sale(shopFrozen))
      .to.be.revertedWithCustomError(proxy, "CallFailed") // our validateOrder, inside the Diamond call
      .withArgs(newI.interface.getError("MerchantIsFrozen").selector);
    await expect(
      newI.connect(shopFrozen).createLink(ethers.id("l2"), 0, INR, 0, 0, "0x")
    ).to.be.revertedWithCustomError(newI, "MerchantIsFrozen");
    await expect(
      newI.connect(shopFrozen).registerMerchant("0x", "Totally New Shop", "INR", SECTOR)
    ).to.be.revertedWithCustomError(newI, "AlreadyRegistered");

    // …and an explicit import records them as frozen here too.
    await expect(newI.importMerchant(shopFrozen.address))
      .to.emit(newI, "MerchantImported")
      .withArgs(shopFrozen.address, await oldI.getAddress(), true);
    const [, , , frozen] = await newI.getMerchantBalance(shopFrozen.address);
    expect(frozen).to.equal(true);
    expect(await newI.escheatableAt(shopFrozen.address)).to.equal(await in90Days());
  });

  it("the 90 days of a freeze from V3 start at the import, however old the freeze is", async function () {
    await oldI.freezeMerchant(fresh.address); // frozen there, but registered nowhere
    await time.increase(100 * DAY);
    for (const who of [shopFrozen, fresh]) {
      await newI.importMerchant(who.address);
      const due = await in90Days();
      expect(await newI.escheatableAt(who.address)).to.equal(due);

      // Importing it once more changes nothing.
      await time.increase(HOUR);
      await newI.importMerchant(who.address);
      expect(await newI.escheatableAt(who.address)).to.equal(due);

      // The Safe is refused up to the last second. From then on it only hears that there
      // is no money here to take.
      const take = () => newI.adminEscheat(who.address, owner.address, { gasLimit: 1_000_000 });
      await time.setNextBlockTimestamp(due - 1);
      await expect(take()).to.be.revertedWithCustomError(newI, "NotEscheatable");
      await time.setNextBlockTimestamp(due);
      await expect(take()).to.be.revertedWithCustomError(newI, "NothingToEscheat");
    }
  });

  it("an admin can unfreeze an imported merchant on the new integrator", async function () {
    await newI.importMerchant(shopFrozen.address);
    await newI.unfreezeMerchant(shopFrozen.address);
    await expect(sale(shopFrozen)).to.emit(newI, "OrderPlaced");
  });

  it("a merchant from the OLDEST contract (no sector) is imported with 'Unspecified'", async function () {
    await expect(newI.importMerchant(shopOldest.address))
      .to.emit(newI, "MerchantImported")
      .withArgs(shopOldest.address, await oldest.getAddress(), false);
    const [payout, name, currency, , , sector] = await newI.getMerchantInfo(shopOldest.address);
    expect(name).to.equal("Oldest Shop");
    expect(currency).to.equal(BRL);
    expect(payout).to.equal(PAYOUT);
    expect(ethers.decodeBytes32String(sector)).to.equal("Unspecified");
    // …and can fix it themselves.
    await newI
      .connect(shopOldest)
      .updateProfile("0x", "Oldest Shop", ethers.encodeBytes32String("Bakery"));
    expect((await newI.getMerchantInfo(shopOldest.address))[5]).to.equal(
      ethers.encodeBytes32String("Bakery")
    );
  });

  it("an imported lowercase currency is normalised to uppercase (review)", async function () {
    const [, , , , , , , legacy] = await ethers.getSigners();
    await oldest.seed(
      legacy.address,
      "0x",
      "Legacy Shop",
      ethers.encodeBytes32String("inr"),
      false
    );
    await newI.importMerchant(legacy.address);
    expect((await newI.getMerchantInfo(legacy.address))[2]).to.equal(INR);
  });

  it("every small letter of an old code becomes a capital, a and z too", async function () {
    const legacy = (await ethers.getSigners())[7];
    const code = (letters: string) => ethers.encodeBytes32String(letters);
    const alphabet = "abcdefghijklmnopqrstuvwxyz";
    await oldest.seed(legacy.address, "0x", "Legacy Shop", code(alphabet), false);
    await newI.importMerchant(legacy.address);
    expect((await newI.getMerchantInfo(legacy.address))[2]).to.equal(code(alphabet.toUpperCase()));
  });

  it("an imported currency still invalid after uppercasing is not carried over; the merchant registers fresh (review)", async function () {
    const signers = await ethers.getSigners();
    const bad = signers[8];
    // Also the characters right before A and right after Z.
    for (const code of ["US@", "US[", "US$"]) {
      await oldest.seed(bad.address, "0x", "Dollar Shop", ethers.encodeBytes32String(code), false);
      expect(await newI.importMerchant.staticCall(bad.address), code).to.equal(false);
    }
    expect(await newI.registered(bad.address)).to.equal(false);
    // Not blocked as "already registered" — they register with a valid code.
    await newI.connect(bad).registerMerchant("0x", "Dollar Shop", "USD", SECTOR);
    expect((await newI.getMerchantInfo(bad.address))[2]).to.equal(
      ethers.encodeBytes32String("USD")
    );
  });

  it("…but a FROZEN merchant with an invalid code is still imported frozen, so the freeze can't be escaped", async function () {
    const signers = await ethers.getSigners();
    const badFrozen = signers[9];
    await oldest.seed(badFrozen.address, "0x", "Frozen $", ethers.encodeBytes32String("us$"), true);
    await newI.importMerchant(badFrozen.address);
    const info = await newI.getMerchantInfo(badFrozen.address);
    expect(info[4]).to.equal(true); // frozen
    await expect(
      newI.connect(badFrozen).registerMerchant("0x", "Again", "USD", SECTOR)
    ).to.be.revertedWithCustomError(newI, "AlreadyRegistered");
  });

  it("an old code with a zero byte inside, or none at all: not carried over, unless the shop is frozen", async function () {
    const [open, frozenA, frozenB] = (await ethers.getSigners()).slice(7, 10);
    const code = (letters: string) => letters + "00".repeat(32 - (letters.length - 2) / 2);
    const cases = [
      [frozenA, code("0x696e720058"), code("0x494e520058")], // inr, a zero byte, X
      [frozenB, ethers.ZeroHash, ethers.ZeroHash],
    ] as const;
    for (const [frozen, old, copied] of cases) {
      await oldest.seed(open.address, PAYOUT, "Odd Shop", old, false);
      expect(await newI.importMerchant.staticCall(open.address), old).to.equal(false);

      // A freeze must not get lost, so this one is copied, whatever its code is.
      await oldest.seed(frozen.address, PAYOUT, "Frozen Shop", old, true);
      await expect(newI.importMerchant(frozen.address))
        .to.emit(newI, "MerchantImported")
        .withArgs(frozen.address, await oldest.getAddress(), true);
      const { currency, isFrozen } = await newI.getMerchantInfo(frozen.address);
      expect([currency, isFrozen]).to.deep.equal([copied, true]);
    }
    // The open one signs up like any new shop, with a code that works.
    await newI.connect(open).registerMerchant("0x", "Odd Shop", "INR", SECTOR);
    expect((await newI.getMerchantInfo(open.address))[2]).to.equal(INR);
  });

  it("an old sector that is not readable becomes 'Unspecified', and the rest is copied as it is", async function () {
    const sector = (bytes: string) => bytes + "00".repeat(32 - (bytes.length - 2) / 2);
    const text = (s: string) => ethers.encodeBytes32String(s);
    const unreadable = [
      ethers.ZeroHash,
      sector("0x00536f"), // begins with a zero byte
      sector("0x536f0053"), // a zero byte inside
      text("So\x1f"), // the last character before the readable ones
      text("So\x7f"), // and the first one after them
    ];
    const readable = [text(" ~"), text("Café"), "0x" + "41".repeat(32)];

    // Where V3 keeps it: `merchants` is its mapping number 6, the sector is word 10 of a record.
    const words = ethers.AbiCoder.defaultAbiCoder();
    const record = ethers.keccak256(words.encode(["address", "uint256"], [shopA.address, 6]));
    const here = await takeSnapshot();
    for (const old of [...unreadable, ...readable]) {
      await setStorageAt(await oldI.getAddress(), BigInt(record) + 10n, old);
      expect((await oldI.getMerchantInfo(shopA.address))[5]).to.equal(old);
      await newI.importMerchant(shopA.address);
      const expected = unreadable.includes(old) ? text("Unspecified") : old;
      expect([...(await newI.getMerchantInfo(shopA.address))], old).to.deep.equal([
        PAYOUT,
        "Wissdom",
        INR,
        true,
        false,
        expected,
      ]);
      await here.restore();
    }
  });

  // Support freezes on the version that is in use. The record of a shop that has not
  // moved there yet is still on an older one, and the freeze must not get lost.
  describe("a freeze on a version the shop had not moved to", function () {
    const isFrozen = async (who: SignerWithAddress) =>
      (await newI.getMerchantBalance(who.address))[3];

    it("the shop arrives frozen", async function () {
      await oldI.freezeMerchant(shopOldest.address);
      expect(await oldI.registered(shopOldest.address)).to.equal(false);

      await expect(newI.importMerchant(shopOldest.address))
        .to.emit(newI, "MerchantImported")
        .withArgs(shopOldest.address, await oldest.getAddress(), true);
      expect(await isFrozen(shopOldest)).to.equal(true);
      expect(await newI.escheatableAt(shopOldest.address)).to.equal(await in90Days());
      await expect(
        newI.connect(shopOldest).createLink(1, 0, BRL, 0, 0, "0x")
      ).to.be.revertedWithCustomError(newI, "MerchantIsFrozen");
      await expect(
        newI.connect(shopOldest).registerMerchant("0x", "Oldest Shop", "BRL", SECTOR)
      ).to.be.revertedWithCustomError(newI, "AlreadyRegistered");
    });

    it("also when its currency code is unusable, so it cannot sign up again as a new shop", async function () {
      const bad = (await ethers.getSigners())[8];
      await oldest.seed(bad.address, "0x", "Dollar Shop", ethers.encodeBytes32String("US$"), false);
      await oldI.freezeMerchant(bad.address);

      await expect(
        newI.connect(bad).registerMerchant("0x", "Dollar Shop", "USD", SECTOR)
      ).to.be.revertedWithCustomError(newI, "AlreadyRegistered");
      await newI.importMerchant(bad.address);
      expect(await isFrozen(bad)).to.equal(true);
    });

    it("an old freeze that a newer version has lifted does not come back", async function () {
      await oldest.seed(shopA.address, "0x", "OLD NAME", BRL, true); // V3 has it, not frozen
      await expect(newI.importMerchant(shopA.address))
        .to.emit(newI, "MerchantImported")
        .withArgs(shopA.address, await oldI.getAddress(), false);
      expect(await isFrozen(shopA)).to.equal(false);
      await expect(sale(shopA)).to.emit(newI, "OrderPlaced");
    });

    it("an address that never signed up anywhere is frozen when it signs up here", async function () {
      await oldI.freezeMerchant(fresh.address);

      await expect(newI.connect(fresh).registerMerchant("0x", "Fresh", "INR", SECTOR))
        .to.emit(newI, "MerchantFrozen")
        .withArgs(fresh.address)
        .and.to.emit(newI, "MerchantRegistered");
      expect(await isFrozen(fresh)).to.equal(true);
      await expect(
        newI.connect(fresh).createLink(1, 0, INR, 0, 0, "0x")
      ).to.be.revertedWithCustomError(newI, "MerchantIsFrozen");

      // From here on only this version's own switch counts.
      await newI.unfreezeMerchant(fresh.address);
      expect(await newI.importMerchant.staticCall(fresh.address)).to.equal(false);
      await newI.importMerchant(fresh.address);
      await expect(sale(fresh)).to.emit(newI, "OrderPlaced");
    });

    it("a record that cannot be read is refused by name, not skipped", async function () {
      const long = (await ethers.getSigners())[8];
      await oldest.seed(long.address, "0x", "Frozen Shop", INR, true);
      // A very long payout handle. Writing its length is enough: `merchants` is the mock's
      // first mapping, and the handle is the second word of a record.
      const words = ethers.AbiCoder.defaultAbiCoder();
      const record = ethers.keccak256(words.encode(["address", "uint256"], [long.address, 0]));
      await setStorageAt(await oldest.getAddress(), BigInt(record) + 1n, 2n * 96n * 1024n + 1n);
      const signUp = (gasLimit: number) =>
        newI.connect(long).registerMerchant("0x", "A new shop", "INR", SECTOR, { gasLimit });

      const lib = await ethers.getContractAt("MerchantImportLib", await newI.getAddress());
      await expect(signUp(6_000_000))
        .to.be.revertedWithCustomError(lib, "UnreadableRecord")
        .withArgs(await oldest.getAddress());
      // An app only holds the integrator's ABI, so the error has its name there too.
      expect((newI as any).interface.getError("UnreadableRecord")?.format()).to.equal(
        "UnreadableRecord(address)"
      );
      expect(await newI.registered(long.address)).to.equal(false);

      // It can be tried again. Once the record is read it is copied, so this is no new shop.
      await expect(signUp(16_000_000)).to.be.revertedWithCustomError(newI, "AlreadyRegistered");
    });

    it("a shop that was frozen here before it moved: the event says so too", async function () {
      await newI.freezeMerchant(shopA.address);
      await expect(newI.importMerchant(shopA.address))
        .to.emit(newI, "MerchantImported")
        .withArgs(shopA.address, await oldI.getAddress(), true);
      expect(await isFrozen(shopA)).to.equal(true);
    });

    it("a MANAGER lifts a freeze made here before the shop moved, or before it signed up", async function () {
      await newI.setRoles(manager.address, JOB.MANAGER);
      const lift = (who: SignerWithAddress) =>
        expect(newI.connect(manager).unfreezeMerchant(who.address))
          .to.emit(newI, "MerchantUnfrozen")
          .withArgs(who.address);

      await newI.freezeMerchant(shopA.address); // V3 has its record
      await newI.importMerchant(shopA.address);
      await newI.freezeMerchant(fresh.address); // no version has one
      await newI.connect(fresh).registerMerchant("0x", "Fresh", "INR", SECTOR);
      for (const who of [shopA, fresh]) {
        expect(await isFrozen(who)).to.equal(true);
        await lift(who);
        expect(await isFrozen(who)).to.equal(false);
        expect(await newI.escheatableAt(who.address)).to.equal(0);
        await expect(sale(who)).to.emit(newI, "OrderPlaced");
      }

      // It can also be lifted first. Then the shop signs up as if nothing had been.
      const next = (await ethers.getSigners())[8];
      await newI.freezeMerchant(next.address);
      await lift(next);
      await newI.connect(next).registerMerchant("0x", "Next", "INR", SECTOR);
      expect(await isFrozen(next)).to.equal(false);
    });

    it("nobody can start its 90 days again by importing it", async function () {
      // One that was never a shop: the first call takes the freeze over, once.
      await oldI.freezeMerchant(fresh.address);
      await newI.importMerchant(fresh.address);
      const neverAShop = await in90Days();
      expect(await newI.escheatableAt(fresh.address)).to.equal(neverAShop);
      // One that was frozen here before it moved.
      await newI.freezeMerchant(shopFrozen.address);
      const frozenHere = await in90Days();

      await time.increase(10 * DAY);
      await expect(newI.importMerchant(fresh.address)).to.not.emit(newI, "MerchantFrozen");
      expect(await newI.escheatableAt(fresh.address)).to.equal(neverAShop);
      await expect(newI.importMerchant(shopFrozen.address))
        .to.emit(newI, "MerchantImported")
        .withArgs(shopFrozen.address, await oldI.getAddress(), true);
      expect(await newI.escheatableAt(shopFrozen.address)).to.equal(frozenHere);
    });
  });

  it("import is idempotent and never overwrites a record already here", async function () {
    await newI.importMerchant(shopA.address);
    await newI.connect(shopA).updateProfile("0x", "Renamed Here", SECTOR);
    expect(await newI.importMerchant.staticCall(shopA.address)).to.equal(false);
    await expect(newI.importMerchant(shopA.address)).to.not.emit(newI, "MerchantImported");
    expect((await newI.getMerchantInfo(shopA.address))[1]).to.equal("Renamed Here");
  });

  it("updateProfile does not copy the old record: it is refused until the shop is imported", async function () {
    const rename = () => newI.connect(shopA).updateProfile("0x", "New Name", SECTOR);
    await expect(rename()).to.be.revertedWithCustomError(newI, "NotRegistered");

    await newI.connect(shopA).importMerchant(shopA.address);
    await expect(rename()).to.emit(newI, "MerchantProfileUpdated");
    const [payout, name] = await newI.getMerchantInfo(shopA.address);
    expect([payout, name], "an empty handle keeps the old one").to.deep.equal([PAYOUT, "New Name"]);
    // The old version is not touched.
    expect((await oldI.getMerchantInfo(shopA.address))[1]).to.equal("Wissdom");
  });

  it("a brand-new merchant still registers normally, and an unknown address imports nothing", async function () {
    expect(await newI.importMerchant.staticCall(fresh.address)).to.equal(false);
    await expect(newI.connect(fresh).registerMerchant("0x", "Fresh", "INR", SECTOR)).to.emit(
      newI,
      "MerchantRegistered"
    );
  });

  it("with NO previous integrators set, nothing is imported and old rules apply", async function () {
    const plain = await deployNew();
    await expect(
      plain.connect(shopA).createLink(ethers.id("l3"), 0, INR, 0, 0, "0x")
    ).to.be.revertedWithCustomError(plain, "NotRegistered");
    expect(await plain.importMerchant.staticCall(shopA.address)).to.equal(false);
  });

  it("a previous address that is another contract is skipped, never reverts", async function () {
    const plain = await deployNew([usdc, oldI]);
    await expect(plain.importMerchant(shopA.address))
      .to.emit(plain, "MerchantImported")
      .withArgs(shopA.address, await oldI.getAddress(), false);
  });

  /** An old contract made of nothing but this code. The zeros behind it are never reached. */
  async function strange(ending: string, code: string) {
    const address = ethers.getAddress("0x" + ending.padStart(40, "0"));
    await setCode(address, code + "00".repeat(16));
    return ethers.getContractAt("MockOldestIntegrator", address);
  }

  it("a record that is too short to be one is refused by name, not skipped", async function () {
    // It answers every call with the number 1: "yes, a shop of mine", and one word as record.
    const odd = await strange("0dd1", "0x600160005260206000f3");
    const withOdd = await deployNew([odd, oldI]);
    const lib = await ethers.getContractAt("MerchantImportLib", await withOdd.getAddress());
    await expect(withOdd.importMerchant(shopA.address))
      .to.be.revertedWithCustomError(lib, "UnreadableRecord")
      .withArgs(await odd.getAddress());
  });

  it("an old contract that answers with junk freezes nobody", async function () {
    // It answers every call with six words. The last one, where a record says whether the
    // shop is frozen, is 2: not a yes and not a no.
    const junk = await strange("0dd2", "0x600260a05260c06000f3");
    const withJunk = await deployNew([junk, oldI]);
    await expect(withJunk.importMerchant(shopA.address))
      .to.emit(withJunk, "MerchantImported")
      .withArgs(shopA.address, await oldI.getAddress(), false);
  });

  it("the previous integrators are given once, at creation: at most five real contracts", async function () {
    const D = await diamond.getAddress();
    const U = await usdc.getAddress();
    const o = await oldI.getAddress();
    const e = await oldest.getAddress();
    const { integrator } = await deployTerminal(D, U, [o, e]);
    expect(await integrator.previousIntegrators(0)).to.equal(o); // newest first
    expect(await integrator.previousIntegrators(1)).to.equal(e);
    // Nothing can change the list later: there is no function for it.
    expect(integrator.interface.hasFunction("setPreviousIntegrators")).to.equal(false);
    for (const bad of [
      [ethers.ZeroAddress],
      [o, manager.address], // a plain wallet: it could never answer, and never be replaced
      [o, o, o, o, o, o],
    ])
      await expect(deployTerminal(D, U, bad)).to.be.revertedWithCustomError(
        integrator,
        "InvalidAddress"
      );
    await deployTerminal(D, U, [o, o, o, o, o]);
  });
});
