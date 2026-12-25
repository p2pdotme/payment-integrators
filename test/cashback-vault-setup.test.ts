import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import {
  ARS,
  DAY,
  DEFAULT_LIMITS,
  HOUR,
  ROLE_BOT,
  ROLE_FRAUD,
  ROLE_GUARDIAN,
  deployCashbackFixture,
} from "./_cashback-vault-shared";

const ZERO = ethers.ZeroAddress;

describe("CashbackVault: setup", () => {
  it("constructor rejects zero addresses and past start", async () => {
    const f = await loadFixture(deployCashbackFixture);
    const d = await f.diamond.getAddress();
    const u = await f.usdc.getAddress();
    const p = await f.payqr.getAddress();
    const ok = [d, u, p, f.safe.address, f.gas.address, f.start] as const;
    const deploy = (args: readonly unknown[]) =>
      ethers.deployContract("CashbackVault", args as unknown[]);

    for (let i = 0; i < 5; i++) {
      const args = [...ok];
      args[i] = ZERO;
      await expect(deploy(args)).to.be.revertedWithCustomError(f.vault, "BadParams");
    }
    const past = (await time.latest()) - 1;
    await expect(
      deploy([d, u, p, f.safe.address, f.gas.address, past])
    ).to.be.revertedWithCustomError(f.vault, "BadParams");

    // A valid deploy carries the constants and default limits.
    const vault = await deploy(ok);
    expect(await vault.programStart()).to.equal(f.start);
    expect(await vault.owner()).to.equal(f.safe.address);
    expect(await vault.gasAccount()).to.equal(f.gas.address);
    expect(await vault.claimFee()).to.equal(10_000n);
    const lim = await vault.limits();
    expect(lim.dayCap).to.equal(DEFAULT_LIMITS.dayCap);
    expect(lim.monthCap).to.equal(DEFAULT_LIMITS.monthCap);
    expect(lim.newAccountMonthCap).to.equal(DEFAULT_LIMITS.newAccountMonthCap);
    expect(lim.globalMonthCap).to.equal(DEFAULT_LIMITS.globalMonthCap);
    expect(await vault.MIN_PAYMENT()).to.equal(10_000_000n);
    expect(await vault.MAX_PAYMENT()).to.equal(300_000_000n);
    expect(await vault.BASE_RATE_BPS()).to.equal(10n);
    expect(await vault.MAX_RATE_BPS()).to.equal(100n);
    expect(await vault.HOLD()).to.equal(14n * BigInt(DAY));
    expect(await vault.CLAIM_WINDOW()).to.equal(30n * BigInt(DAY));
    expect(await vault.NEW_ACCOUNT_WAIT()).to.equal(7n * BigInt(DAY));
    expect(await vault.MIN_CLAIM()).to.equal(100_000n);
    expect(await vault.MAX_CLAIM_FEE()).to.equal(50_000n);
    expect(await vault.LIMIT_RAISE_DELAY()).to.equal(48n * BigInt(HOUR));
    expect(await vault.BUY()).to.equal(0n);
    expect(await vault.COMPLETED()).to.equal(3n);
    expect(await vault.proxyImpl()).to.equal(await f.proxyImpl.getAddress());
  });

  it("constructor reads the Diamond config once: refuses one it cannot read or use, and keeps proxyImpl", async () => {
    const f = await loadFixture(deployCashbackFixture);
    const d = await f.diamond.getAddress();
    const u = await f.usdc.getAddress();
    const p = await f.payqr.getAddress();
    const impl = await f.proxyImpl.getAddress();
    const deploy = () =>
      ethers.deployContract("CashbackVault", [d, u, p, f.safe.address, f.gas.address, f.start]);
    const coder = ethers.AbiCoder.defaultAbiCoder();

    await f.diamond.setConfigBroken(true);
    await expect(deploy()).to.be.revertedWithCustomError(f.vault, "ConfigUnreadable");
    await f.diamond.setConfigBroken(false);

    // 3, 4 or 6 words instead of 5: refused, even when the words look right.
    for (const raw of [
      coder.encode(["bool", "uint256", "address"], [true, 7, impl]),
      coder.encode(["bool", "bool", "uint256", "address"], [true, false, 7, impl]),
      coder.encode(
        ["bool", "bool", "bool", "uint256", "address", "uint256"],
        [true, false, true, 7, impl, 0]
      ),
    ]) {
      await f.diamond.setRawIntegratorConfig(p, raw);
      await expect(deploy()).to.be.revertedWithCustomError(f.vault, "UnknownConfigLayout");
    }

    // Inactive, or no proxyImpl.
    await f.diamond.setIntegratorConfig(p, false, impl);
    await expect(deploy()).to.be.revertedWithCustomError(f.vault, "IntegratorNotActive");
    await f.diamond.setIntegratorConfig(p, true, ZERO);
    await expect(deploy()).to.be.revertedWithCustomError(f.vault, "IntegratorNotActive");

    await f.diamond.setIntegratorConfig(p, true, impl);
    expect(await (await deploy()).proxyImpl()).to.equal(impl);
  });

  it("only owner sets roles; renounceOwnership reverts", async () => {
    const f = await loadFixture(deployCashbackFixture);
    await expect(
      f.vault.connect(f.other).setRoles(f.other.address, ROLE_BOT)
    ).to.be.revertedWithCustomError(f.vault, "OwnableUnauthorizedAccount");
    // Not even a role holder can hand out roles.
    await expect(
      f.vault.connect(f.guardian).setRoles(f.other.address, ROLE_BOT)
    ).to.be.revertedWithCustomError(f.vault, "OwnableUnauthorizedAccount");

    await expect(f.vault.connect(f.safe).setRoles(f.other.address, ROLE_BOT | ROLE_FRAUD))
      .to.emit(f.vault, "RolesSet")
      .withArgs(f.other.address, ROLE_BOT | ROLE_FRAUD);
    expect(await f.vault.roles(f.other.address)).to.equal(ROLE_BOT | ROLE_FRAUD);
    expect(await f.vault.roles(f.bot.address)).to.equal(ROLE_BOT);
    expect(await f.vault.roles(f.fraud.address)).to.equal(ROLE_FRAUD);
    expect(await f.vault.roles(f.guardian.address)).to.equal(ROLE_GUARDIAN);

    await expect(f.vault.connect(f.safe).renounceOwnership()).to.be.revertedWithCustomError(
      f.vault,
      "RenounceDisabled"
    );
    expect(await f.vault.owner()).to.equal(f.safe.address);

    // Two-step handover still works.
    await f.vault.connect(f.safe).transferOwnership(f.other.address);
    expect(await f.vault.owner()).to.equal(f.safe.address);
    await f.vault.connect(f.other).acceptOwnership();
    expect(await f.vault.owner()).to.equal(f.other.address);
  });

  it("setRoles rejects bits outside BOT | FRAUD | GUARDIAN", async () => {
    const f = await loadFixture(deployCashbackFixture);
    const x = f.other.address;
    for (const bits of [8, 16, 0x80, 0xff, ROLE_BOT | 8]) {
      await expect(f.vault.connect(f.safe).setRoles(x, bits)).to.be.revertedWithCustomError(
        f.vault,
        "BadParams"
      );
    }
    expect(await f.vault.roles(x)).to.equal(0n);
    // Every defined bit, alone or together, is accepted.
    const all = ROLE_BOT | ROLE_FRAUD | ROLE_GUARDIAN;
    await expect(f.vault.connect(f.safe).setRoles(x, all))
      .to.emit(f.vault, "RolesSet")
      .withArgs(x, all);
    expect(await f.vault.roles(x)).to.equal(BigInt(all));
  });

  /** Moves the chain to 01:00 UTC tomorrow and returns the day after that. */
  async function nextPostableDay() {
    const today = Math.floor((await time.latest()) / DAY) + 1;
    await time.increaseTo(today * DAY + HOUR);
    return today + 1;
  }

  it("setRoles(x, 0) revokes every role; setRoles replaces the bits, it does not add to them", async () => {
    const f = await loadFixture(deployCashbackFixture);
    const v = f.vault;
    const x = f.other;
    const day = await nextPostableDay();
    const root = ethers.id("a day's rates");
    const [m, m2] = [f.merchant.address, f.merchant2.address];

    // As BOT | FRAUD, x can post, block, void and link (dry runs: nothing changes).
    await v.connect(f.safe).setRoles(x.address, ROLE_BOT | ROLE_FRAUD);
    await v.connect(x).postDay.staticCall(day, root);
    await v.connect(x).blockWallet.staticCall(m);
    await v.connect(x).voidOrder.staticCall(1);
    await v.connect(x).linkAccounts.staticCall([m2], m);

    await expect(v.connect(f.safe).setRoles(x.address, 0))
      .to.emit(v, "RolesSet")
      .withArgs(x.address, 0);
    expect(await v.roles(x.address)).to.equal(0n);
    const calls = [
      () => v.connect(x).postDay(day, root),
      () => v.connect(x).blockWallet(m),
      () => v.connect(x).voidOrder(1),
      () => v.connect(x).linkAccounts([m2], m),
      () => v.connect(x).pause(),
    ];
    for (const call of calls) {
      await expect(call()).to.be.revertedWithCustomError(v, "NotAuthorized");
    }

    // GUARDIAN after BOT | GUARDIAN: the bot bit is gone, the guardian one stays.
    await v.connect(f.safe).setRoles(x.address, ROLE_BOT | ROLE_GUARDIAN);
    await v.connect(f.safe).setRoles(x.address, ROLE_GUARDIAN);
    expect(await v.roles(x.address)).to.equal(BigInt(ROLE_GUARDIAN));
    await expect(v.connect(x).postDay(day, root)).to.be.revertedWithCustomError(v, "NotAuthorized");
    await expect(v.connect(x).pause()).to.emit(v, "PausedSet").withArgs(true);

    // 0 takes the guardian bit away too: x could pause, now it cannot.
    await v.connect(f.safe).setRoles(x.address, 0);
    expect(await v.roles(x.address)).to.equal(0n);
    await expect(v.connect(x).pause()).to.be.revertedWithCustomError(v, "NotAuthorized");
  });

  it("role matrix: each role does only its own job, only the owner unpauses, and a former owner keeps nothing", async () => {
    const f = await loadFixture(deployCashbackFixture);
    const v = f.vault;
    const day = await nextPostableDay();
    const root = ethers.id("a day's rates");

    // Only the bot (and the owner) posts rates.
    for (const who of [f.guardian, f.fraud]) {
      await expect(v.connect(who).postDay(day, root)).to.be.revertedWithCustomError(
        v,
        "NotAuthorized"
      );
    }
    // The bot cannot pause.
    await expect(v.connect(f.bot).pause()).to.be.revertedWithCustomError(v, "NotAuthorized");
    // Nobody but the owner unpauses.
    await v.connect(f.guardian).pause();
    for (const who of [f.bot, f.fraud, f.guardian, f.other]) {
      await expect(v.connect(who).unpause())
        .to.be.revertedWithCustomError(v, "OwnableUnauthorizedAccount")
        .withArgs(who.address);
    }
    expect(await v.paused()).to.equal(true);
    await v.connect(f.safe).unpause();
    expect(await v.paused()).to.equal(false);

    // After a two-step handover the old owner fails onlyOwner and onlyRole...
    await v.connect(f.safe).transferOwnership(f.other.address);
    await v.connect(f.other).acceptOwnership();
    await expect(v.connect(f.safe).setLimits(DEFAULT_LIMITS))
      .to.be.revertedWithCustomError(v, "OwnableUnauthorizedAccount")
      .withArgs(f.safe.address);
    await expect(v.connect(f.safe).postDay(day, root)).to.be.revertedWithCustomError(
      v,
      "NotAuthorized"
    );
    // ...and the new owner passes both.
    await v.connect(f.other).setLimits(DEFAULT_LIMITS);
    await expect(v.connect(f.other).postDay(day, root)).to.emit(v, "DayPosted").withArgs(day, root);
  });

  it("join: registered + not frozen only, once", async () => {
    const f = await loadFixture(deployCashbackFixture);

    await expect(f.vault.connect(f.merchant).join()).to.emit(f.vault, "Joined");
    expect(await f.vault.joinedAt(f.merchant.address)).to.equal(await time.latest());
    expect(await f.vault.joinedAt(f.merchant.address)).to.be.gt(0n);

    // Not registered at all.
    await expect(f.vault.connect(f.other).join()).to.be.revertedWithCustomError(
      f.vault,
      "NotEligible"
    );

    // Registered but frozen.
    await f.payqr.setMerchant(f.merchant2.address, true, true, ARS);
    await expect(f.vault.connect(f.merchant2).join()).to.be.revertedWithCustomError(
      f.vault,
      "NotEligible"
    );
    expect(await f.vault.joinedAt(f.merchant2.address)).to.equal(0n);

    // Only once, and the first timestamp stays.
    const first = await f.vault.joinedAt(f.merchant.address);
    await time.increase(DAY);
    await expect(f.vault.connect(f.merchant).join()).to.be.revertedWithCustomError(
      f.vault,
      "AlreadyJoined"
    );
    expect(await f.vault.joinedAt(f.merchant.address)).to.equal(first);

    // Paused: nobody joins.
    await f.payqr.setMerchant(f.merchant2.address, true, false, ARS);
    await f.vault.connect(f.guardian).pause();
    await expect(f.vault.connect(f.merchant2).join()).to.be.revertedWithCustomError(
      f.vault,
      "Paused"
    );
    await f.vault.connect(f.safe).unpause();
    await f.vault.connect(f.merchant2).join();
    expect(await f.vault.joinedAt(f.merchant2.address)).to.be.gt(0n);
  });

  it("lowering limits applies now", async () => {
    const f = await loadFixture(deployCashbackFixture);
    const next = { ...DEFAULT_LIMITS, dayCap: 10_000_000n };
    await expect(f.vault.connect(f.safe).setLimits(next)).to.emit(f.vault, "LimitsSet");
    const lim = await f.vault.limits();
    expect(lim.dayCap).to.equal(10_000_000n);
    expect(lim.monthCap).to.equal(DEFAULT_LIMITS.monthCap);
    expect(await f.vault.pendingEta()).to.equal(0n);

    // Same values are not a raise either.
    await f.vault.connect(f.safe).setLimits(next);
    expect(await f.vault.pendingEta()).to.equal(0n);

    await expect(f.vault.connect(f.guardian).setLimits(next)).to.be.revertedWithCustomError(
      f.vault,
      "OwnableUnauthorizedAccount"
    );
  });

  it("raising limits waits 48 hours", async () => {
    const f = await loadFixture(deployCashbackFixture);
    const next = { ...DEFAULT_LIMITS, dayCap: 30_000_000n };
    await expect(f.vault.connect(f.safe).setLimits(next)).to.emit(f.vault, "LimitsProposed");
    const proposedAt = await time.latest();
    expect((await f.vault.limits()).dayCap).to.equal(20_000_000n);
    expect(await f.vault.pendingEta()).to.equal(proposedAt + 48 * HOUR);
    expect((await f.vault.pendingLimits()).dayCap).to.equal(30_000_000n);

    await time.setNextBlockTimestamp(proposedAt + 47 * HOUR);
    await expect(f.vault.connect(f.other).applyPendingLimits()).to.be.revertedWithCustomError(
      f.vault,
      "TooEarly"
    );
    expect((await f.vault.limits()).dayCap).to.equal(20_000_000n);

    await time.setNextBlockTimestamp(proposedAt + 48 * HOUR);
    await expect(f.vault.connect(f.other).applyPendingLimits()).to.emit(f.vault, "LimitsSet");
    expect((await f.vault.limits()).dayCap).to.equal(30_000_000n);
    expect(await f.vault.pendingEta()).to.equal(0n);

    // Nothing left to apply.
    await expect(f.vault.applyPendingLimits()).to.be.revertedWithCustomError(
      f.vault,
      "NothingPending"
    );
  });

  it("limits: a raise in any one field waits; a later proposal replaces it; a full lowering clears it", async () => {
    const f = await loadFixture(deployCashbackFixture);

    // Lower dayCap but raise globalMonthCap: the lower dayCap applies at
    // once, the raise waits (the whole proposal is pending).
    const mixed = {
      ...DEFAULT_LIMITS,
      dayCap: 5_000_000n,
      globalMonthCap: 400_000_000n,
    };
    await f.vault.connect(f.safe).setLimits(mixed);
    expect((await f.vault.limits()).dayCap).to.equal(5_000_000n);
    expect((await f.vault.limits()).globalMonthCap).to.equal(300_000_000n);
    expect((await f.vault.pendingLimits()).dayCap).to.equal(5_000_000n);
    expect((await f.vault.pendingLimits()).globalMonthCap).to.equal(400_000_000n);

    // A later proposal overwrites it and restarts the clock.
    const second = { ...DEFAULT_LIMITS, monthCap: 90_000_000n };
    await f.vault.connect(f.safe).setLimits(second);
    const secondAt = await time.latest();
    const pending = await f.vault.pendingLimits();
    expect(pending.dayCap).to.equal(20_000_000n);
    expect(pending.monthCap).to.equal(90_000_000n);
    expect(pending.globalMonthCap).to.equal(300_000_000n);
    expect(await f.vault.pendingEta()).to.equal(secondAt + 48 * HOUR);

    // Lowering everything (against the limits now in force, whose dayCap is
    // already 5) applies at once and drops the stale raise.
    const lower = {
      ...DEFAULT_LIMITS,
      dayCap: 5_000_000n,
      newAccountMonthCap: 5_000_000n,
    };
    await f.vault.connect(f.safe).setLimits(lower);
    expect((await f.vault.limits()).newAccountMonthCap).to.equal(5_000_000n);
    expect(await f.vault.pendingEta()).to.equal(0n);
    await time.increase(49 * HOUR);
    await expect(f.vault.applyPendingLimits()).to.be.revertedWithCustomError(
      f.vault,
      "NothingPending"
    );
    expect((await f.vault.limits()).monthCap).to.equal(60_000_000n);
  });

  it("a mixed setLimits lowers the lowered field at once; the raised one waits until applied", async () => {
    const f = await loadFixture(deployCashbackFixture);
    const asArray = (l: typeof DEFAULT_LIMITS) => [
      l.dayCap,
      l.monthCap,
      l.newAccountMonthCap,
      l.globalMonthCap,
    ];
    const next = {
      ...DEFAULT_LIMITS,
      dayCap: 5_000_000n,
      globalMonthCap: 400_000_000n,
    };
    const lowered = { ...DEFAULT_LIMITS, dayCap: 5_000_000n };
    const at = (await time.latest()) + 10;
    await time.setNextBlockTimestamp(at);
    const tx = f.vault.connect(f.safe).setLimits(next);
    // The field-wise minimum of now and next applies now...
    await expect(tx).to.emit(f.vault, "LimitsSet").withArgs(asArray(lowered));
    // ...and the whole of next waits the 48 hours.
    await expect(tx)
      .to.emit(f.vault, "LimitsProposed")
      .withArgs(asArray(next), at + 48 * HOUR);
    expect(asArray(await f.vault.limits())).to.deep.equal(asArray(lowered));
    expect(asArray(await f.vault.pendingLimits())).to.deep.equal(asArray(next));
    expect(await f.vault.pendingEta()).to.equal(BigInt(at + 48 * HOUR));

    // Applied after the delay, the limits are exactly next.
    await time.setNextBlockTimestamp(at + 48 * HOUR);
    await f.vault.connect(f.other).applyPendingLimits();
    expect(asArray(await f.vault.limits())).to.deep.equal(asArray(next));
    expect(await f.vault.pendingEta()).to.equal(0n);

    // A pure raise lowers nothing, so it emits no LimitsSet.
    const raise = { ...next, monthCap: 90_000_000n };
    const tx2 = f.vault.connect(f.safe).setLimits(raise);
    await expect(tx2).to.emit(f.vault, "LimitsProposed");
    await expect(tx2).not.to.emit(f.vault, "LimitsSet");
    expect(asArray(await f.vault.limits())).to.deep.equal(asArray(next));
  });

  it("a waiting raise can be applied for 7 days after its ETA, then it is stale (RaiseExpired)", async () => {
    const f = await loadFixture(deployCashbackFixture);
    expect(await f.vault.RAISE_APPLY_WINDOW()).to.equal(7n * BigInt(DAY));
    const next = { ...DEFAULT_LIMITS, dayCap: 30_000_000n };

    // Proposed and forgotten: one second past ETA + 7 days, nobody can apply it.
    await f.vault.connect(f.safe).setLimits(next);
    const eta = Number(await f.vault.pendingEta());
    await time.setNextBlockTimestamp(eta + 7 * DAY + 1);
    await expect(f.vault.connect(f.other).applyPendingLimits()).to.be.revertedWithCustomError(
      f.vault,
      "RaiseExpired"
    );
    expect((await f.vault.limits()).dayCap).to.equal(20_000_000n);

    // The Safe replaces the stale proposal; this one is applied on the last
    // second of its window.
    await f.vault.connect(f.safe).setLimits(next);
    const eta2 = Number(await f.vault.pendingEta());
    expect(eta2).to.be.gt(eta);
    await time.setNextBlockTimestamp(eta2 + 7 * DAY);
    await expect(f.vault.connect(f.other).applyPendingLimits()).to.emit(f.vault, "LimitsSet");
    expect((await f.vault.limits()).dayCap).to.equal(30_000_000n);
    expect(await f.vault.pendingEta()).to.equal(0n);
  });

  it("setClaimFee rejects > 50_000", async () => {
    const f = await loadFixture(deployCashbackFixture);
    await expect(f.vault.connect(f.safe).setClaimFee(50_001)).to.be.revertedWithCustomError(
      f.vault,
      "FeeTooHigh"
    );
    await expect(f.vault.connect(f.safe).setClaimFee(50_000))
      .to.emit(f.vault, "ClaimFeeSet")
      .withArgs(50_000);
    expect(await f.vault.claimFee()).to.equal(50_000n);
    await f.vault.connect(f.safe).setClaimFee(0);
    expect(await f.vault.claimFee()).to.equal(0n);
    await expect(f.vault.connect(f.guardian).setClaimFee(1)).to.be.revertedWithCustomError(
      f.vault,
      "OwnableUnauthorizedAccount"
    );
  });

  it("setGasAccount: owner only, non-zero", async () => {
    const f = await loadFixture(deployCashbackFixture);
    await expect(f.vault.connect(f.safe).setGasAccount(ZERO)).to.be.revertedWithCustomError(
      f.vault,
      "BadParams"
    );
    await expect(
      f.vault.connect(f.other).setGasAccount(f.other.address)
    ).to.be.revertedWithCustomError(f.vault, "OwnableUnauthorizedAccount");
    await expect(f.vault.connect(f.safe).setGasAccount(f.other.address))
      .to.emit(f.vault, "GasAccountSet")
      .withArgs(f.other.address);
    expect(await f.vault.gasAccount()).to.equal(f.other.address);
  });

  it("link/block/pause: right roles only; only owner undoes", async () => {
    const f = await loadFixture(deployCashbackFixture);
    const m = f.merchant.address;
    const m2 = f.merchant2.address;

    // Guardian links two merchants and an LP under one lead.
    await expect(f.vault.connect(f.guardian).linkAccounts([m2, f.lp.address], m))
      .to.emit(f.vault, "Linked")
      .withArgs(m2, m);
    expect(await f.vault.groupOf(m2)).to.equal(m);
    expect(await f.vault.groupOf(f.lp.address)).to.equal(m);
    expect(await f.vault.groupKey(m2)).to.equal(m);
    expect(await f.vault.groupKey(f.lp.address)).to.equal(m);
    // The lead and unlinked wallets are their own group.
    expect(await f.vault.groupKey(m)).to.equal(m);
    expect(await f.vault.groupKey(f.other.address)).to.equal(f.other.address);
    expect(await f.vault.memberCount(m)).to.equal(2n);

    // Fraud may link too; a bot and a stranger may not.
    await f.vault.connect(f.fraud).linkAccounts([f.other.address], m);
    await expect(
      f.vault.connect(f.bot).linkAccounts([f.gas.address], m)
    ).to.be.revertedWithCustomError(f.vault, "NotAuthorized");
    await expect(
      f.vault.connect(f.other).linkAccounts([f.gas.address], m)
    ).to.be.revertedWithCustomError(f.vault, "NotAuthorized");
    // Linking to the zero address would be an unlink in disguise.
    await expect(
      f.vault.connect(f.guardian).linkAccounts([m2], ZERO)
    ).to.be.revertedWithCustomError(f.vault, "BadParams");
    expect(await f.vault.groupOf(m2)).to.equal(m);

    // The owner passes every role check.
    await f.vault.connect(f.safe).linkAccounts([f.gas.address], m);
    expect(await f.vault.groupOf(f.gas.address)).to.equal(m);
    expect(await f.vault.memberCount(m)).to.equal(4n);

    // Only the owner unlinks.
    await expect(f.vault.connect(f.guardian).unlink(m2)).to.be.revertedWithCustomError(
      f.vault,
      "OwnableUnauthorizedAccount"
    );
    await expect(f.vault.connect(f.fraud).unlink(m2)).to.be.revertedWithCustomError(
      f.vault,
      "OwnableUnauthorizedAccount"
    );
    await expect(f.vault.connect(f.safe).unlink(m2)).to.emit(f.vault, "Unlinked").withArgs(m2, m);
    expect(await f.vault.groupKey(m2)).to.equal(m2);
    expect(await f.vault.memberCount(m)).to.equal(3n);

    // Block: fraud and guardian; only the owner unblocks.
    await expect(f.vault.connect(f.fraud).blockWallet(m))
      .to.emit(f.vault, "BlockedSet")
      .withArgs(m, true);
    expect(await f.vault.blocked(m)).to.equal(true);
    await f.vault.connect(f.guardian).blockWallet(m2);
    await expect(f.vault.connect(f.bot).blockWallet(f.other.address)).to.be.revertedWithCustomError(
      f.vault,
      "NotAuthorized"
    );
    await expect(
      f.vault.connect(f.other).blockWallet(f.other.address)
    ).to.be.revertedWithCustomError(f.vault, "NotAuthorized");
    await expect(f.vault.connect(f.guardian).unblockWallet(m)).to.be.revertedWithCustomError(
      f.vault,
      "OwnableUnauthorizedAccount"
    );
    await expect(f.vault.connect(f.safe).unblockWallet(m))
      .to.emit(f.vault, "BlockedSet")
      .withArgs(m, false);
    expect(await f.vault.blocked(m)).to.equal(false);
    expect(await f.vault.blocked(m2)).to.equal(true);

    // Pause: guardian (or owner) only; only the owner unpauses.
    await expect(f.vault.connect(f.fraud).pause()).to.be.revertedWithCustomError(
      f.vault,
      "NotAuthorized"
    );
    await expect(f.vault.connect(f.other).pause()).to.be.revertedWithCustomError(
      f.vault,
      "NotAuthorized"
    );
    await expect(f.vault.connect(f.guardian).pause()).to.emit(f.vault, "PausedSet").withArgs(true);
    expect(await f.vault.paused()).to.equal(true);
    await expect(f.vault.connect(f.guardian).unpause()).to.be.revertedWithCustomError(
      f.vault,
      "OwnableUnauthorizedAccount"
    );
    await expect(f.vault.connect(f.safe).unpause()).to.emit(f.vault, "PausedSet").withArgs(false);
    expect(await f.vault.paused()).to.equal(false);
    await f.vault.connect(f.safe).pause(); // the owner passes the role check
    expect(await f.vault.paused()).to.equal(true);
  });

  describe("groups share exactly one groupKey", () => {
    const addr = () => ethers.Wallet.createRandom().address;

    it("a lead that is itself linked resolves to its root", async () => {
      const f = await loadFixture(deployCashbackFixture);
      const [root, b, c, d] = [addr(), addr(), addr(), addr()];
      await f.vault.connect(f.guardian).linkAccounts([b], root);

      // c is linked "under b": it joins b's root, not b.
      await expect(f.vault.connect(f.guardian).linkAccounts([c, d], b))
        .to.emit(f.vault, "Linked")
        .withArgs(c, root);
      for (const a of [root, b, c, d]) {
        expect(await f.vault.groupKey(a)).to.equal(root);
      }
      expect(await f.vault.groupOf(c)).to.equal(root);
      expect(await f.vault.groupOf(d)).to.equal(root);
      expect(await f.vault.groupOf(root)).to.equal(ZERO);
      expect(await f.vault.memberCount(root)).to.equal(3n);
      expect(await f.vault.memberCount(b)).to.equal(0n);
    });

    it("linking an account that leads a non-empty group reverts", async () => {
      const f = await loadFixture(deployCashbackFixture);
      const [a, a1, x, x1] = [addr(), addr(), addr(), addr()];
      await f.vault.connect(f.guardian).linkAccounts([a1], a);
      await f.vault.connect(f.guardian).linkAccounts([x1], x);

      // `a` leads a1, so it cannot become a member of x's group.
      await expect(f.vault.connect(f.guardian).linkAccounts([a], x)).to.be.revertedWithCustomError(
        f.vault,
        "BadParams"
      );
      // The whole batch reverts, including accounts before it.
      const fresh = addr();
      await expect(
        f.vault.connect(f.guardian).linkAccounts([fresh, a], x)
      ).to.be.revertedWithCustomError(f.vault, "BadParams");
      expect(await f.vault.groupOf(fresh)).to.equal(ZERO);
      expect(await f.vault.groupKey(a)).to.equal(a);
      expect(await f.vault.groupKey(a1)).to.equal(a);
      expect(await f.vault.memberCount(a)).to.equal(1n);
      expect(await f.vault.memberCount(x)).to.equal(1n);

      // Same for the owner, and for a lead named through a member.
      await expect(f.vault.connect(f.safe).linkAccounts([a], x1)).to.be.revertedWithCustomError(
        f.vault,
        "BadParams"
      );

      // Once a1 is unlinked, a leads nobody and the link goes through.
      await f.vault.connect(f.safe).unlink(a1);
      await f.vault.connect(f.guardian).linkAccounts([a], x);
      expect(await f.vault.groupKey(a)).to.equal(x);
      expect(await f.vault.memberCount(a)).to.equal(0n);
      expect(await f.vault.memberCount(x)).to.equal(2n);

      // Same after the members are moved instead of unlinked.
      const [p, p1, q] = [addr(), addr(), addr()];
      await f.vault.connect(f.guardian).linkAccounts([p1], p);
      await expect(f.vault.connect(f.guardian).linkAccounts([p], q)).to.be.revertedWithCustomError(
        f.vault,
        "BadParams"
      );
      await f.vault.connect(f.safe).linkAccounts([p1], q); // the owner moves p1 to q
      expect(await f.vault.memberCount(p)).to.equal(0n);
      await f.vault.connect(f.guardian).linkAccounts([p], q);
      expect(await f.vault.groupKey(p)).to.equal(q);
      expect(await f.vault.groupKey(p1)).to.equal(q);
      expect(await f.vault.memberCount(q)).to.equal(2n);
    });

    it("moving an account between groups is owner only and updates both counts", async () => {
      const f = await loadFixture(deployCashbackFixture);
      const [A, B, m] = [addr(), addr(), addr()];
      await f.vault.connect(f.guardian).linkAccounts([m], A);
      expect(await f.vault.memberCount(A)).to.equal(1n);
      expect(await f.vault.memberCount(B)).to.equal(0n);

      // A role holder cannot move a linked account, not even to a fresh,
      // empty group (that would be an unlink in disguise).
      await expect(f.vault.connect(f.guardian).linkAccounts([m], B)).to.be.revertedWithCustomError(
        f.vault,
        "NotAuthorized"
      );
      await expect(
        f.vault.connect(f.fraud).linkAccounts([m], addr())
      ).to.be.revertedWithCustomError(f.vault, "NotAuthorized");
      // The whole batch reverts, including unlinked accounts before it.
      const fresh = addr();
      await expect(
        f.vault.connect(f.guardian).linkAccounts([fresh, m], B)
      ).to.be.revertedWithCustomError(f.vault, "NotAuthorized");
      expect(await f.vault.groupOf(fresh)).to.equal(ZERO);
      expect(await f.vault.groupKey(m)).to.equal(A);
      expect(await f.vault.memberCount(A)).to.equal(1n);
      expect(await f.vault.memberCount(B)).to.equal(0n);

      // Attaching an unlinked account stays open to role holders.
      const u = addr();
      await f.vault.connect(f.fraud).linkAccounts([u], A);
      expect(await f.vault.memberCount(A)).to.equal(2n);
      await f.vault.connect(f.safe).unlink(u);
      expect(await f.vault.memberCount(A)).to.equal(1n);

      // The owner (Safe) does the move.
      await expect(f.vault.connect(f.safe).linkAccounts([m], B))
        .to.emit(f.vault, "Linked")
        .withArgs(m, B);
      expect(await f.vault.groupKey(m)).to.equal(B);
      expect(await f.vault.memberCount(A)).to.equal(0n);
      expect(await f.vault.memberCount(B)).to.equal(1n);

      // Linking to the root it already has changes nothing (no double count,
      // no event), whether the lead is named by the root or by a member.
      await expect(f.vault.connect(f.guardian).linkAccounts([m], B)).not.to.emit(f.vault, "Linked");
      await f.vault.connect(f.guardian).linkAccounts([m], m);
      await f.vault.connect(f.guardian).linkAccounts([B], m); // the root itself
      expect(await f.vault.memberCount(B)).to.equal(1n);
      expect(await f.vault.groupOf(B)).to.equal(ZERO);
      expect(await f.vault.groupOf(m)).to.equal(B);

      // Duplicates in one batch count once.
      const n = addr();
      await f.vault.connect(f.guardian).linkAccounts([n, n], B);
      expect(await f.vault.memberCount(B)).to.equal(2n);

      // Unlink decrements the old root; unlinking a non-member does nothing.
      await expect(f.vault.connect(f.safe).unlink(m)).to.emit(f.vault, "Unlinked").withArgs(m, B);
      expect(await f.vault.memberCount(B)).to.equal(1n);
      expect(await f.vault.groupOf(m)).to.equal(ZERO);
      await expect(f.vault.connect(f.safe).unlink(m)).not.to.emit(f.vault, "Unlinked");
      await f.vault.connect(f.safe).unlink(B); // a root is not a member
      expect(await f.vault.memberCount(B)).to.equal(1n);
      await f.vault.connect(f.safe).unlink(n);
      expect(await f.vault.memberCount(B)).to.equal(0n);
    });

    it("linkAccounts refuses the zero address as an account; Linked names the root, Unlinked the old root", async () => {
      const f = await loadFixture(deployCashbackFixture);
      const [R, a, b] = [addr(), addr(), addr()];
      await expect(
        f.vault.connect(f.guardian).linkAccounts([ZERO], R)
      ).to.be.revertedWithCustomError(f.vault, "BadParams");
      // The whole batch reverts, including the accounts before it.
      await expect(
        f.vault.connect(f.safe).linkAccounts([a, ZERO], R)
      ).to.be.revertedWithCustomError(f.vault, "BadParams");
      expect(await f.vault.groupOf(a)).to.equal(ZERO);
      expect(await f.vault.groupOf(ZERO)).to.equal(ZERO);
      expect(await f.vault.memberCount(R)).to.equal(0n);

      // Named through a member, the lead resolves to the root, and the event says so.
      await f.vault.connect(f.guardian).linkAccounts([a], R);
      await expect(f.vault.connect(f.guardian).linkAccounts([b], a))
        .to.emit(f.vault, "Linked")
        .withArgs(b, R);
      await expect(f.vault.connect(f.safe).unlink(b)).to.emit(f.vault, "Unlinked").withArgs(b, R);
      const linked = f.vault.interface.getEvent("Linked");
      const unlinked = f.vault.interface.getEvent("Unlinked");
      expect(linked.inputs.map((i) => i.name)).to.deep.equal(["account", "root"]);
      expect(unlinked.inputs.map((i) => [i.name, i.indexed])).to.deep.equal([
        ["account", true],
        ["oldRoot", true],
      ]);
    });

    it("membersOf lists a root's members: attach appends; an owner move and unlink swap the last into the gap", async () => {
      const f = await loadFixture(deployCashbackFixture);
      const v = f.vault;
      const [R, Q, a, b, c, d] = [addr(), addr(), addr(), addr(), addr(), addr()];
      const members = async (root: string) => [...(await v.membersOf(root))];
      const expectGroup = async (root: string, want: string[]) => {
        expect(await members(root), `membersOf ${root}`).to.deep.equal(want);
        expect(await v.memberCount(root)).to.equal(BigInt(want.length));
        for (const x of want) expect(await v.groupOf(x)).to.equal(root);
      };

      await v.connect(f.guardian).linkAccounts([a, b, c], R);
      await expectGroup(R, [a, b, c]);
      // Neither the root nor a non-member has a list of its own.
      expect(await members(a)).to.deep.equal([]);
      expect(await members(Q)).to.deep.equal([]);

      // Unlinking the first member moves the last one into its place.
      await v.connect(f.safe).unlink(a);
      await expectGroup(R, [c, b]);
      expect(await v.groupOf(a)).to.equal(ZERO);
      // An attach appends.
      await v.connect(f.fraud).linkAccounts([d], R);
      await expectGroup(R, [c, b, d]);
      // The owner moves c (first) to Q: d fills the gap in R, c starts Q's list.
      await v.connect(f.safe).linkAccounts([c], Q);
      await expectGroup(R, [d, b]);
      await expectGroup(Q, [c]);
      // Unlinking the last member is a plain pop.
      await v.connect(f.safe).unlink(b);
      await expectGroup(R, [d]);
      // Re-linking a member where it already is, or naming the root, changes nothing.
      await v.connect(f.guardian).linkAccounts([d, R], R);
      await expectGroup(R, [d]);
      await v.connect(f.safe).unlink(d);
      await expectGroup(R, []);
      // Unlinked accounts can be attached again, anywhere.
      await v.connect(f.guardian).linkAccounts([a, b], Q);
      await expectGroup(Q, [c, a, b]);
    });

    it("a group holds at most MAX_GROUP_MEMBERS (20) members: the 21st reverts GroupFull", async () => {
      const f = await loadFixture(deployCashbackFixture);
      expect(await f.vault.MAX_GROUP_MEMBERS()).to.equal(20n);
      const R = addr();
      const twenty = Array.from({ length: 20 }, addr);
      // 21 in one batch: the whole batch reverts.
      await expect(
        f.vault.connect(f.guardian).linkAccounts([...twenty, addr()], R)
      ).to.be.revertedWithCustomError(f.vault, "GroupFull");
      expect(await f.vault.memberCount(R)).to.equal(0n);

      await f.vault.connect(f.guardian).linkAccounts(twenty, R);
      expect(await f.vault.memberCount(R)).to.equal(20n);
      await expect(
        f.vault.connect(f.guardian).linkAccounts([addr()], R)
      ).to.be.revertedWithCustomError(f.vault, "GroupFull");
      // Not even the owner can move a member of another group into it.
      const [S, x] = [addr(), addr()];
      await f.vault.connect(f.guardian).linkAccounts([x], S);
      await expect(f.vault.connect(f.safe).linkAccounts([x], R)).to.be.revertedWithCustomError(
        f.vault,
        "GroupFull"
      );
      expect(await f.vault.groupKey(x)).to.equal(S);
      expect(await f.vault.memberCount(S)).to.equal(1n);
      // Re-linking a member, or naming the root, is not a new member.
      await f.vault.connect(f.guardian).linkAccounts([twenty[0], R], R);
      // After an unlink there is room for one more.
      await f.vault.connect(f.safe).unlink(twenty[0]);
      await f.vault.connect(f.safe).linkAccounts([x], R);
      expect(await f.vault.memberCount(R)).to.equal(20n);
      expect(await f.vault.groupKey(x)).to.equal(R);
      expect(await f.vault.memberCount(S)).to.equal(0n);
    });
  });

  describe("blockedInGroup", () => {
    const addr = () => ethers.Wallet.createRandom().address;

    it("stays exact through block, double block, unblock, link of a blocked account, an owner move and unlink", async () => {
      const f = await loadFixture(deployCashbackFixture);
      const v = f.vault;
      const [A, B, m, s, u] = [addr(), addr(), addr(), addr(), addr()];
      // blockedInGroup of [A, B, m, s, u], in that order.
      const counts = () => Promise.all([A, B, m, s, u].map((a) => v.blockedInGroup(a)));
      const expectCounts = async (...want: number[]) =>
        expect(await counts()).to.deep.equal(want.map(BigInt));

      await expectCounts(0, 0, 0, 0, 0);

      // Block a root; blocking it again counts once.
      await v.connect(f.fraud).blockWallet(A);
      await expectCounts(1, 0, 0, 0, 0);
      await v.connect(f.guardian).blockWallet(A);
      await expectCounts(1, 0, 0, 0, 0);

      // A member is counted at its root, not under its own address.
      await v.connect(f.fraud).linkAccounts([m], A);
      await expectCounts(1, 0, 0, 0, 0); // unblocked member: nothing changes
      await v.connect(f.fraud).blockWallet(m);
      await expectCounts(2, 0, 0, 0, 0);
      await v.connect(f.fraud).blockWallet(m);
      await expectCounts(2, 0, 0, 0, 0);

      // Unblock: once, then again (a no-op), and a wallet never blocked.
      await v.connect(f.safe).unblockWallet(A);
      await expectCounts(1, 0, 0, 0, 0);
      await v.connect(f.safe).unblockWallet(A);
      await expectCounts(1, 0, 0, 0, 0);
      await v.connect(f.safe).unblockWallet(u);
      await expectCounts(1, 0, 0, 0, 0);

      // A blocked, unlinked account is its own group; linking it moves its block.
      await v.connect(f.fraud).blockWallet(s);
      await expectCounts(1, 0, 0, 1, 0);
      await v.connect(f.fraud).linkAccounts([s], A);
      await expectCounts(2, 0, 0, 0, 0);

      // The owner moves blocked members to another group: both groups follow.
      await v.connect(f.safe).linkAccounts([m], B);
      await expectCounts(1, 1, 0, 0, 0);
      await v.connect(f.safe).linkAccounts([s], B);
      await expectCounts(0, 2, 0, 0, 0);
      // Moving an unblocked account changes nothing.
      await v.connect(f.fraud).linkAccounts([u], A);
      await v.connect(f.safe).linkAccounts([u], B);
      await expectCounts(0, 2, 0, 0, 0);
      // A block on a current member counts at its root, and unblock removes it.
      await v.connect(f.fraud).blockWallet(u);
      await expectCounts(0, 3, 0, 0, 0);
      await v.connect(f.safe).unblockWallet(u);
      await expectCounts(0, 2, 0, 0, 0);

      // Unlink gives each blocked member its own count back.
      await v.connect(f.safe).unlink(m);
      await expectCounts(0, 1, 1, 0, 0);
      await v.connect(f.safe).unlink(s);
      await expectCounts(0, 0, 1, 1, 0);
      await v.connect(f.safe).unlink(u); // unblocked: nothing changes
      await v.connect(f.safe).unlink(u); // not a member any more: a no-op
      await expectCounts(0, 0, 1, 1, 0);

      // A blocked root with members keeps its own count when members leave.
      await v.connect(f.fraud).linkAccounts([u], B);
      await v.connect(f.fraud).blockWallet(B);
      await expectCounts(0, 1, 1, 1, 0);
      await v.connect(f.safe).unlink(u);
      await expectCounts(0, 1, 1, 1, 0);

      // Everything unblocked: back to zero, with no underflow on the way.
      for (const a of [B, m, s]) await v.connect(f.safe).unblockWallet(a);
      await expectCounts(0, 0, 0, 0, 0);
    });
  });

  it("launch list and countries: owner only", async () => {
    const f = await loadFixture(deployCashbackFixture);
    const m = f.merchant.address;
    const m2 = f.merchant2.address;
    await expect(
      f.vault.connect(f.guardian).setLaunchList([m], true)
    ).to.be.revertedWithCustomError(f.vault, "OwnableUnauthorizedAccount");
    await expect(f.vault.connect(f.safe).setLaunchList([m, m2], true))
      .to.emit(f.vault, "LaunchListSet")
      .withArgs(m, true);
    expect(await f.vault.onLaunchList(m)).to.equal(true);
    expect(await f.vault.onLaunchList(m2)).to.equal(true);
    await f.vault.connect(f.safe).setLaunchList([m2], false);
    expect(await f.vault.onLaunchList(m2)).to.equal(false);

    const BRL = ethers.encodeBytes32String("BRL");
    expect(await f.vault.countryOn(ARS)).to.equal(true); // set by the fixture
    expect(await f.vault.countryOn(BRL)).to.equal(false);
    await expect(f.vault.connect(f.guardian).setCountry(BRL, true)).to.be.revertedWithCustomError(
      f.vault,
      "OwnableUnauthorizedAccount"
    );
    await expect(f.vault.connect(f.safe).setCountry(BRL, true))
      .to.emit(f.vault, "CountrySet")
      .withArgs(BRL, true);
    expect(await f.vault.countryOn(BRL)).to.equal(true);
    await f.vault.connect(f.safe).setCountry(BRL, false);
    expect(await f.vault.countryOn(BRL)).to.equal(false);
  });

  it("endProgram once", async () => {
    const f = await loadFixture(deployCashbackFixture);
    await expect(f.vault.connect(f.guardian).endProgram()).to.be.revertedWithCustomError(
      f.vault,
      "OwnableUnauthorizedAccount"
    );
    expect(await f.vault.endedAt()).to.equal(0n);
    await expect(f.vault.connect(f.safe).endProgram()).to.emit(f.vault, "ProgramEnded");
    const at = await f.vault.endedAt();
    expect(at).to.equal(await time.latest());
    await time.increase(DAY);
    await expect(f.vault.connect(f.safe).endProgram()).to.be.revertedWithCustomError(
      f.vault,
      "AlreadyEnded"
    );
    expect(await f.vault.endedAt()).to.equal(at);
  });

  it("rescue: owner only", async () => {
    const f = await loadFixture(deployCashbackFixture);
    const vaultAddr = await f.vault.getAddress();
    const before = await f.usdc.balanceOf(f.other.address);
    await expect(
      f.vault.connect(f.guardian).rescue(await f.usdc.getAddress(), f.other.address, 5)
    ).to.be.revertedWithCustomError(f.vault, "OwnableUnauthorizedAccount");
    await expect(
      f.vault.connect(f.safe).rescue(await f.usdc.getAddress(), ZERO, 5)
    ).to.be.revertedWithCustomError(f.vault, "BadParams");
    await expect(
      f.vault.connect(f.safe).rescue(await f.usdc.getAddress(), f.other.address, 1_000_000)
    )
      .to.emit(f.vault, "Rescued")
      .withArgs(await f.usdc.getAddress(), f.other.address, 1_000_000);
    expect(await f.usdc.balanceOf(f.other.address)).to.equal(before + 1_000_000n);
    expect(await f.usdc.balanceOf(vaultAddr)).to.equal(10_000_000_000n - 1_000_000n);
  });
});
