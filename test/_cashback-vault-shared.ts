import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-toolbox/network-helpers";

export const ARS = ethers.encodeBytes32String("ARS");
export const BUY = 0;
export const SELL = 1;
export const PAY = 2;
export const COMPLETED = 3;
export const CANCELLED = 4;

export const ROLE_BOT = 1;
export const ROLE_FRAUD = 2;
export const ROLE_GUARDIAN = 4;

export const HOUR = 60 * 60;
export const DAY = 24 * HOUR;

/** `CashbackVault.Reason`, in contract order. */
export const Reason = {
  OK: 0n,
  NotPayQROrder: 1n,
  NotCompleted: 2n,
  NotBuy: 3n,
  OutsideProgram: 4n,
  NotJoined: 5n,
  AmountOutOfRange: 6n,
  CountryOff: 7n,
  Voided: 8n,
  LPLinked: 9n,
  LPBlocked: 10n,
  MerchantNotEligible: 11n,
  AlreadyPaid: 12n,
  OnHold: 13n,
  Expired: 14n,
  BadRate: 15n,
} as const;

export const DEFAULT_LIMITS = {
  dayCap: 20_000_000n,
  monthCap: 60_000_000n,
  newAccountMonthCap: 10_000_000n,
  globalMonthCap: 300_000_000n,
};

/**
 * CashbackVault with the roles handed out (bot, fraud, guardian), two ARS
 * merchants registered on a mock PayQR integrator, the Diamond told about
 * that integrator (so CREATE2 proxy resolution works), ARS switched on, and
 * 10,000 USDC in the vault. The program starts one hour after deploy.
 */
export async function deployCashbackFixture() {
  const [safe, bot, fraud, guardian, merchant, merchant2, lp, gas, other] =
    await ethers.getSigners();

  const diamond = await ethers.deployContract("MockOrderDiamond");
  const usdc = await ethers.deployContract("MockUSDC");
  const proxyImpl = await ethers.deployContract("UserProxy");
  const payqr = await ethers.deployContract("MockPayQRIntegrator");

  await diamond.setIntegratorConfig(await payqr.getAddress(), true, await proxyImpl.getAddress());
  await payqr.setMerchant(merchant.address, true, false, ARS);
  await payqr.setMerchant(merchant2.address, true, false, ARS);

  const start = (await time.latest()) + HOUR;
  const vault = await ethers.deployContract("CashbackVault", [
    await diamond.getAddress(),
    await usdc.getAddress(),
    await payqr.getAddress(),
    safe.address,
    gas.address,
    start,
  ]);

  await vault.connect(safe).setRoles(bot.address, ROLE_BOT);
  await vault.connect(safe).setRoles(fraud.address, ROLE_FRAUD);
  await vault.connect(safe).setRoles(guardian.address, ROLE_GUARDIAN);
  await vault.connect(safe).setCountry(ARS, true);
  await usdc.mint(await vault.getAddress(), 10_000_000_000n);

  return {
    vault,
    diamond,
    usdc,
    payqr,
    proxyImpl,
    safe,
    bot,
    fraud,
    guardian,
    merchant,
    merchant2,
    lp,
    gas,
    other,
    start,
  };
}

export type CashbackFixture = Awaited<ReturnType<typeof deployCashbackFixture>>;

export interface OrderOpts {
  amount: bigint | number;
  completedAt: bigint | number;
  user: string;
  /** Defaults to the fixture's `lp` signer. */
  lp?: string;
  status?: number;
  orderType?: number;
  currency?: string;
  /** Defaults to the fixture's PayQR integrator. */
  integrator?: string;
}

/** Writes a full order (with its LP) to the mock Diamond. */
export async function makeOrder(f: CashbackFixture, id: bigint | number, o: OrderOpts) {
  await f.diamond.setOrder(
    id,
    o.amount,
    o.completedAt,
    o.user,
    o.status ?? COMPLETED,
    o.orderType ?? BUY,
    o.currency ?? ARS,
    o.integrator ?? (await f.payqr.getAddress())
  );
  await f.diamond.setLP(id, o.lp ?? f.lp.address);
}

type RateRow = [merchant: string, day: number, rateBps: number];

/** The vault's leaf: keccak256(keccak256(abi.encode(merchant, day, rateBps))). */
function rateLeaf(row: RateRow): string {
  const data = ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint32", "uint16"], row);
  return ethers.keccak256(ethers.keccak256(data));
}

function hashPair(a: string, b: string): string {
  return ethers.keccak256(ethers.concat(a < b ? [a, b] : [b, a]));
}

/**
 * Merkle tree of daily merchant rates, the same tree as OpenZeppelin's
 * `StandardMerkleTree.of(rows, ["address", "uint32", "uint16"])`: the sorted
 * leaves fill a heap from its end, and `tree[0]` is the root.
 * `proof` throws if the row is not in the tree.
 */
export function buildRates(rows: RateRow[]) {
  const leaves = rows.map(rateLeaf).sort();
  const tree = new Array<string>(2 * leaves.length - 1);
  leaves.forEach((leaf, i) => (tree[tree.length - 1 - i] = leaf));
  for (let i = tree.length - 1 - leaves.length; i >= 0; i--) {
    tree[i] = hashPair(tree[2 * i + 1], tree[2 * i + 2]);
  }
  return {
    root: tree[0],
    proof: (...row: RateRow): string[] => {
      let i = tree.lastIndexOf(rateLeaf(row));
      if (i < tree.length - leaves.length) throw new Error("this rate is not in the tree");
      const proof: string[] = [];
      for (; i > 0; i = (i - 1) >> 1) proof.push(tree[i % 2 === 1 ? i + 1 : i - 1]);
      return proof;
    },
  };
}
