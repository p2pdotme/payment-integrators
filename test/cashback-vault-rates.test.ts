import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { DAY, buildRates, deployCashbackFixture } from "./_cashback-vault-shared";

/**
 * UTC day index of the latest block. Call it after any transactions, because
 * each one moves block time on by about a second. If the chain is within a
 * minute of midnight it first steps past it, so "today" cannot change
 * between reading it and the next transaction.
 */
async function today(): Promise<number> {
  if ((await time.latest()) % DAY > DAY - 60) await time.increase(120);
  return Math.floor((await time.latest()) / DAY);
}

describe("CashbackVault: daily rates", () => {
  it("only bot posts; only future days; once", async () => {
    const f = await loadFixture(deployCashbackFixture);
    const { root } = buildRates([[f.merchant.address, 1, 80]]);

    // A stranger cannot post, even for a future day.
    await expect(
      f.vault.connect(f.other).postDay((await today()) + 1, root)
    ).to.be.revertedWithCustomError(f.vault, "NotAuthorized");

    // Today has started; its rates can no longer be posted.
    await expect(f.vault.connect(f.bot).postDay(await today(), root)).to.be.revertedWithCustomError(
      f.vault,
      "DayStarted"
    );
    // Neither can an earlier day.
    await expect(
      f.vault.connect(f.bot).postDay((await today()) - 1, root)
    ).to.be.revertedWithCustomError(f.vault, "DayStarted");

    // Tomorrow is fine, and is stored and announced.
    const tomorrow = (await today()) + 1;
    await expect(f.vault.connect(f.bot).postDay(tomorrow, root))
      .to.emit(f.vault, "DayPosted")
      .withArgs(tomorrow, root);
    expect(await f.vault.rootOf(tomorrow)).to.equal(root);

    // A day is posted once, even with a different root.
    const other = buildRates([[f.merchant.address, 1, 90]]).root;
    await expect(f.vault.connect(f.bot).postDay(tomorrow, other)).to.be.revertedWithCustomError(
      f.vault,
      "AlreadyPosted"
    );
    expect(await f.vault.rootOf(tomorrow)).to.equal(root);

    // An empty root would read as "not posted": refuse it.
    await expect(
      f.vault.connect(f.bot).postDay(tomorrow + 1, ethers.ZeroHash)
    ).to.be.revertedWithCustomError(f.vault, "BadParams");
    expect(await f.vault.rootOf(tomorrow + 1)).to.equal(ethers.ZeroHash);

    // The owner passes the role check too.
    await expect(f.vault.connect(f.safe).postDay(tomorrow + 1, root))
      .to.emit(f.vault, "DayPosted")
      .withArgs(tomorrow + 1, root);
  });

  it("the owner cannot change a posted day either: AlreadyPosted, and the rates stay", async () => {
    const f = await loadFixture(deployCashbackFixture);
    const m = f.merchant.address;
    const tomorrow = (await today()) + 1;
    const a = buildRates([[m, tomorrow, 80]]);
    const b = buildRates([[m, tomorrow, 100]]);
    expect(b.root).to.not.equal(a.root);

    // The bot posts tomorrow's rates.
    await f.vault.connect(f.bot).postDay(tomorrow, a.root);
    expect(await f.vault.rootOf(tomorrow)).to.equal(a.root);

    // The Safe passes every role check, but a posted day is final for it
    // too: nobody can change a rate.
    await expect(f.vault.connect(f.safe).postDay(tomorrow, b.root)).to.be.revertedWithCustomError(
      f.vault,
      "AlreadyPosted"
    );
    expect(await f.vault.rootOf(tomorrow)).to.equal(a.root);
    // Posting the same root again is refused as well.
    await expect(f.vault.connect(f.safe).postDay(tomorrow, a.root)).to.be.revertedWithCustomError(
      f.vault,
      "AlreadyPosted"
    );

    // The merchant's rate is still the one the bot posted, not the Safe's.
    expect(await f.vault.rateValid(m, tomorrow, 80, a.proof(m, tomorrow, 80))).to.equal(true);
    expect(await f.vault.rateValid(m, tomorrow, 100, b.proof(m, tomorrow, 100))).to.equal(false);

    // A day the Safe posted itself is just as final, for the Safe and the bot.
    await f.vault.connect(f.safe).postDay(tomorrow + 1, b.root);
    for (const who of [f.safe, f.bot]) {
      await expect(
        f.vault.connect(who).postDay(tomorrow + 1, a.root)
      ).to.be.revertedWithCustomError(f.vault, "AlreadyPosted");
    }
    expect(await f.vault.rootOf(tomorrow + 1)).to.equal(b.root);
  });

  it("a day can be posted until 23:59:59 the day before, not at 00:00:00", async () => {
    const f = await loadFixture(deployCashbackFixture);
    const { root } = buildRates([[f.merchant.address, 1, 80]]);
    const day = (await today()) + 2;

    await time.setNextBlockTimestamp(day * DAY - 1);
    await expect(f.vault.connect(f.bot).postDay(day, root))
      .to.emit(f.vault, "DayPosted")
      .withArgs(day, root);
    expect(await time.latest()).to.equal(day * DAY - 1);

    // The next day, sent so that it is mined exactly as that day starts (a
    // fixed gas limit skips the dry run, which would use an earlier time).
    const next = day + 1;
    await time.setNextBlockTimestamp(next * DAY);
    await expect(
      f.vault.connect(f.bot).postDay(next, root, { gasLimit: 200_000 })
    ).to.be.revertedWithCustomError(f.vault, "DayStarted");
    expect(await time.latest()).to.equal(next * DAY);
    expect(await f.vault.rootOf(next)).to.equal(ethers.ZeroHash);
  });

  it("posts at most 2 days ahead", async () => {
    const f = await loadFixture(deployCashbackFixture);
    const { root } = buildRates([[f.merchant.address, 1, 80]]);
    expect(await f.vault.MAX_POST_AHEAD_DAYS()).to.equal(2);
    const d = await today();

    // Three days out, and a far-off day, are refused and leave no root behind.
    await expect(f.vault.connect(f.bot).postDay(d + 3, root)).to.be.revertedWithCustomError(
      f.vault,
      "TooFarAhead"
    );
    await expect(f.vault.connect(f.bot).postDay(0xffffffff, root)).to.be.revertedWithCustomError(
      f.vault,
      "TooFarAhead"
    );
    expect(await f.vault.rootOf(d + 3)).to.equal(ethers.ZeroHash);
    expect(await f.vault.rootOf(0xffffffff)).to.equal(ethers.ZeroHash);

    // Tomorrow and the day after are fine.
    await expect(f.vault.connect(f.bot).postDay(d + 1, root))
      .to.emit(f.vault, "DayPosted")
      .withArgs(d + 1, root);
    await expect(f.vault.connect(f.bot).postDay(d + 2, root))
      .to.emit(f.vault, "DayPosted")
      .withArgs(d + 2, root);
    expect(await f.vault.rootOf(d + 2)).to.equal(root);
  });

  it("base rate 10 needs no proof, even with no root", async () => {
    const f = await loadFixture(deployCashbackFixture);
    const day = (await today()) + 1;
    expect(await f.vault.rootOf(day)).to.equal(ethers.ZeroHash);

    // No root posted, no proof, still valid.
    expect(await f.vault.rateValid(f.merchant.address, day, 10, [])).to.equal(true);
    // A junk proof is ignored at the base rate.
    expect(
      await f.vault.rateValid(f.merchant.address, day, 10, [ethers.keccak256("0x01")])
    ).to.equal(true);
    // Any higher rate with no root for its day is not.
    expect(await f.vault.rateValid(f.merchant.address, day, 80, [])).to.equal(false);
  });

  it("posted rate with valid proof is valid", async () => {
    const f = await loadFixture(deployCashbackFixture);
    const day = (await today()) + 1;
    const rates = buildRates([
      [f.merchant.address, day, 80],
      [f.merchant2.address, day, 50],
      [f.merchant.address, day + 1, 100],
    ]);
    await f.vault.connect(f.bot).postDay(day, rates.root);

    expect(
      await f.vault.rateValid(f.merchant.address, day, 80, rates.proof(f.merchant.address, day, 80))
    ).to.equal(true);
    expect(
      await f.vault.rateValid(
        f.merchant2.address,
        day,
        50,
        rates.proof(f.merchant2.address, day, 50)
      )
    ).to.equal(true);
  });

  it("wrong merchant, day or rate fails", async () => {
    const f = await loadFixture(deployCashbackFixture);
    const day = (await today()) + 1;
    const rates = buildRates([
      [f.merchant.address, day, 80],
      [f.merchant2.address, day, 50],
      [f.merchant.address, day + 1, 100],
    ]);
    // The same root on both days, so a failure on day + 1 comes from the
    // proof, not from a missing root.
    await f.vault.connect(f.bot).postDay(day, rates.root);
    await f.vault.connect(f.bot).postDay(day + 1, rates.root);
    const proof = rates.proof(f.merchant.address, day, 80);

    // Control: the proof is good for exactly (merchant, day, 80).
    expect(await f.vault.rateValid(f.merchant.address, day, 80, proof)).to.equal(true);

    expect(await f.vault.rateValid(f.merchant2.address, day, 80, proof)).to.equal(false);
    expect(await f.vault.rateValid(f.merchant.address, day + 1, 80, proof)).to.equal(false);
    expect(await f.vault.rateValid(f.merchant.address, day, 100, proof)).to.equal(false);
    // No proof at all.
    expect(await f.vault.rateValid(f.merchant.address, day, 80, [])).to.equal(false);
  });

  it("rate above 100 or below 10 is never valid", async () => {
    const f = await loadFixture(deployCashbackFixture);
    const day = (await today()) + 1;
    // The tree really contains these rows, with real proofs. The last row
    // is a third account at the ceiling, as the control.
    const rates = buildRates([
      [f.merchant.address, day, 150],
      [f.merchant.address, day + 1, 101],
      [f.merchant2.address, day, 5],
      [f.merchant2.address, day + 1, 9],
      [f.other.address, day, 100],
    ]);
    // Only two days can be posted ahead (today + 1 and today + 2).
    await f.vault.connect(f.bot).postDay(day, rates.root);
    await f.vault.connect(f.bot).postDay(day + 1, rates.root);

    const cases: [string, number, number][] = [
      [f.merchant.address, day, 150],
      [f.merchant.address, day + 1, 101],
      [f.merchant2.address, day, 5],
      [f.merchant2.address, day + 1, 9],
    ];
    for (const [m, d, r] of cases) {
      expect(await f.vault.rateValid(m, d, r, rates.proof(m, d, r))).to.equal(false);
    }
    // The ceiling itself is allowed.
    expect(
      await f.vault.rateValid(f.other.address, day, 100, rates.proof(f.other.address, day, 100))
    ).to.equal(true);
  });
});
