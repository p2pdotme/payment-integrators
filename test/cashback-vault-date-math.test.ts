import { expect } from "chai";
import { ethers } from "hardhat";

describe("DateMath", () => {
  async function harness() {
    return ethers.deployContract("DateMathHarness");
  }

  it("dayOf is timestamp / 86400", async () => {
    const h = await harness();
    expect(await h.dayOf(1798761600n)).to.equal(20819n);
  });

  it("monthOf at month edges", async () => {
    const h = await harness();
    expect(await h.monthOf(1798761599n)).to.equal(2026n * 12n + 11n);
    expect(await h.monthOf(1798761600n)).to.equal(2027n * 12n + 0n);
  });

  it("monthOf leap day", async () => {
    const h = await harness();
    expect(await h.monthOf(1835395200n)).to.equal(2028n * 12n + 1n);
    expect(await h.monthOf(1835481600n)).to.equal(2028n * 12n + 2n);
  });

  it("monthOf epoch", async () => {
    const h = await harness();
    expect(await h.monthOf(0n)).to.equal(1970n * 12n);
  });

  it("matches JS Date at every month start 2024-01..2101-12 and the second before", async () => {
    const h = await harness();
    // [timestamp, expected day, expected month], all from JS Date.
    const cases: [number, number, number][] = [];
    const add = (ts: number) => {
      const d = new Date(ts * 1000);
      cases.push([ts, Math.floor(ts / 86_400), d.getUTCFullYear() * 12 + d.getUTCMonth()]);
    };
    for (let y = 2024; y <= 2101; y++) {
      for (let mo = 0; mo < 12; mo++) {
        const start = Date.UTC(y, mo, 1) / 1000;
        add(start);
        add(start - 1);
        // The second before a month start is in the month before it.
        expect(cases[cases.length - 1][2]).to.equal(y * 12 + mo - 1);
      }
    }
    // 2100 is not a leap year: Feb 28 is followed by Mar 1.
    const feb28End = Date.UTC(2100, 1, 28, 23, 59, 59) / 1000;
    expect(feb28End).to.equal(4107542399);
    add(feb28End);
    add(feb28End + 1);
    expect(cases.slice(-2)).to.deep.equal([
      [4107542399, 47540, 2100 * 12 + 1],
      [4107542400, 47541, 2100 * 12 + 2],
    ]);
    expect(cases.length).to.equal(78 * 12 * 2 + 2);

    const ts = cases.map(([t]) => BigInt(t));
    const [days, months] = await Promise.all([h.daysOf(ts), h.monthsOf(ts)]);
    for (let i = 0; i < cases.length; i++) {
      const [t, day, month] = cases[i];
      expect(days[i], `dayOf(${t})`).to.equal(BigInt(day));
      expect(months[i], `monthOf(${t})`).to.equal(BigInt(month));
    }
    expect(await h.dayOf(1798761599n)).to.equal(20818n);
  });
});
