/**
 * Who holds power on a merchant-terminal integrator, V4 or older.
 *
 * The contracts keep access in mappings that cannot be listed. So: read every wallet
 * that ever appeared in an access event, then ask the contract what each one holds
 * NOW. Events only name candidates, the contract decides.
 */
import { ethers } from "ethers";
import { ask, codeSize, historyOf, type LogSource } from "./chain";

/** V4's jobs (`rolesOf`), as bits. One wallet can hold several. */
export const JOBS: Record<string, number> = {
  PAUSER: 1,
  SUPPORT: 2,
  MANAGER: 4,
  FINANCE: 8,
  FACE_CHECK: 16,
};

/** The one role a wallet has on V3 and older; each includes the ones before it. */
export const OLD_ROLES = ["NONE", "VIEWER", "SUPPORT", "MANAGER", "FINANCE"];

/** 3 -> "PAUSER + SUPPORT" */
export function jobNames(jobs: number): string {
  const names = Object.keys(JOBS).filter((name) => jobs & JOBS[name]);
  return names.join(" + ") || "no job";
}

const ABI = new ethers.Interface([
  // V4
  "event RolesSet(address indexed who, uint8 roles)",
  "function rolesOf(address) view returns (uint8)",
  // V3 and older
  "event AdminRoleSet(address indexed admin, uint8 role)",
  "event AdminAdded(address indexed admin)",
  "event AdminRemoved(address indexed admin)",
  "event OwnerAdded(address indexed owner)",
  "event OwnerRemoved(address indexed owner)",
  "event OwnershipTransferred(address indexed previousOwner, address indexed newOwner)",
  "function isOwner(address) view returns (bool)",
  "function ownerCount() view returns (uint256)",
  "function adminRole(address) view returns (uint8)",
  // both
  "event SuperAdminTransferred(address indexed previous, address indexed next)",
  "function superAdmin() view returns (address)",
  "function pendingSuperAdmin() view returns (address)",
  "function pendingSuperAdminExpiry() view returns (uint256)",
  "function trustedRelayer() view returns (address)",
  // the Router
  "function integrator() view returns (address)",
]);
const V4_EVENTS = ["RolesSet", "SuperAdminTransferred"];
const OLD_EVENTS = [
  "AdminRoleSet",
  "AdminAdded",
  "AdminRemoved",
  "OwnerAdded",
  "OwnerRemoved",
  "OwnershipTransferred",
  "SuperAdminTransferred",
];

export type Holder = {
  address: string;
  /** V4: the job bits. */
  jobs: number;
  /** Older: an owner can do nearly everything. */
  owner: boolean;
  /** Older: 0-4, see OLD_ROLES. A wallet can be an owner AND have a role. */
  role: number;
};

export type Power = {
  v4: boolean;
  superAdmin: string;
  /** What the super-admin holds besides that. On the older ones: always an owner. */
  root: Holder;
  /** A proposed next super-admin, or the zero address. */
  pending: string;
  pendingExpiry: number;
  /**
   * The relayer, when it is not a Router of this integrator: a wallet, or some other
   * contract. It may deliver payouts (V1) or place, cancel and mark link orders paid.
   * Else the zero address.
   */
  relayer: string;
  /** The Router, or the zero address. It is known by what it answers: its code is not compared. */
  router: string;
  deployBlock: number;
  /** Everybody with access, without the super-admin. */
  holders: Holder[];
  /** Wallets that had access once and have none now. */
  former: string[];
};

/** Is this a V4 integrator? The older ones do not have `rolesOf`. */
export async function isV4(provider: ethers.Provider, integrator: string): Promise<boolean> {
  const c = new ethers.Contract(integrator, ABI, provider);
  return (await ask(() => c.rolesOf(ethers.ZeroAddress))) !== undefined;
}

export async function whoHasPower(
  provider: ethers.Provider,
  integrator: string,
  source: LogSource = {}
): Promise<Power> {
  const c = new ethers.Contract(integrator, ABI, provider);
  const v4 = await isV4(provider, integrator);
  const names = v4 ? V4_EVENTS : OLD_EVENTS;
  const { deployBlock, events } = await historyOf(provider, integrator, ABI, names, source);

  const superAdmin = ethers.getAddress(await c.superAdmin());
  // Every super-admin is announced in an event. If the current one is not among them,
  // events are missing, and a list with somebody missing is worse than none.
  const announced = events.some(
    (e) => e.name === "SuperAdminTransferred" && e.args[1] === superAdmin
  );
  if (!announced) {
    throw new Error(
      `The events of ${integrator} are not complete: none of them names its super-admin ` +
        `${superAdmin}. Set LOGS_RPC to an RPC that serves all past events.`
    );
  }

  const seen = new Set<string>();
  for (const e of events) {
    for (const value of e.args) {
      if (ethers.isAddress(value) && value !== ethers.ZeroAddress) seen.add(value);
    }
  }
  seen.delete(superAdmin);

  const read = async (address: string): Promise<Holder> => {
    if (v4) return { address, jobs: Number(await c.rolesOf(address)), owner: false, role: 0 };
    const [owner, role] = [await c.isOwner(address), Number(await c.adminRole(address))];
    return { address, jobs: 0, owner, role };
  };
  const holders: Holder[] = [];
  const former: string[] = [];
  for (const address of seen) {
    const h = await read(address);
    if (h.jobs || h.owner || h.role) holders.push(h);
    else former.push(address);
  }

  if (!v4) {
    // The older contracts count their owners, so a missing one can be noticed. The
    // super-admin is always an owner and is not in `holders`.
    const owners = holders.filter((h) => h.owner).length + 1;
    const count = Number(await c.ownerCount());
    if (owners !== count) {
      throw new Error(
        `${integrator} has ${count} owners, but its events name ${owners}. ` +
          `Set LOGS_RPC to an RPC that serves all past events.`
      );
    }
  }

  const relayer: string | undefined = await ask(() => c.trustedRelayer());
  // Up to 23 bytes is still one person's wallet, see checkSafe.
  const isContract = relayer && codeSize(await provider.getCode(relayer)) > 23;
  const router = new ethers.Contract(relayer ?? ethers.ZeroAddress, ABI, provider);
  const isRouter =
    isContract && (await ask(() => router.integrator())) === ethers.getAddress(integrator);

  return {
    v4,
    superAdmin,
    root: await read(superAdmin),
    pending: ethers.getAddress(await c.pendingSuperAdmin()),
    pendingExpiry: Number(await c.pendingSuperAdminExpiry()),
    relayer: relayer && !isRouter ? relayer : ethers.ZeroAddress,
    router: relayer && isRouter ? relayer : ethers.ZeroAddress,
    deployBlock,
    holders,
    former,
  };
}
