/**
 * Batches for the Safe app (Apps, Transaction Builder, "upload a file").
 *
 * The scripts only WRITE such a file, they never send it. Two people open it in the
 * Safe, compare it with what the script printed, and sign.
 */
import { ethers } from "ethers";
import * as fs from "fs";
import * as path from "path";

export type SafeCall = {
  /** What the call does, in plain words, for the people who sign. */
  words: string;
  to: string;
  data: string;
  method: ethers.FunctionFragment;
  args: string[];
};

export function safeCall(
  iface: ethers.Interface,
  to: string,
  name: string,
  args: (string | number | bigint)[],
  words: string
): SafeCall {
  const method = iface.getFunction(name);
  if (!method) throw new Error(`The ABI has no function ${name}`);
  return {
    words,
    to: ethers.getAddress(to),
    data: iface.encodeFunctionData(method, args),
    method,
    args: args.map(String),
  };
}

/**
 * The file's content, as the Transaction Builder writes it itself (its source is public:
 * safe-global/safe-wallet-monorepo, apps/tx-builder). `data` stays empty on purpose. With
 * data in it, the app shows only that: hex, and no name. Without, it makes the data from the
 * method and the values, and the people who sign see both.
 */
export function batchFile(batch: {
  chainId: bigint;
  safe: string;
  name: string;
  description: string;
  calls: SafeCall[];
}) {
  const file = {
    version: "1.0",
    chainId: String(batch.chainId),
    createdAt: Date.now(),
    meta: {
      name: batch.name,
      description: batch.description,
      txBuilderVersion: "1.16.3",
      createdFromSafeAddress: batch.safe,
      createdFromOwnerAddress: "",
    },
    transactions: batch.calls.map((c) => ({
      to: c.to,
      value: "0",
      data: null,
      contractMethod: {
        inputs: c.method.inputs.map((i) => ({ internalType: i.type, name: i.name, type: i.type })),
        name: c.method.name,
        payable: false,
      },
      contractInputsValues: Object.fromEntries(c.method.inputs.map((i, n) => [i.name, c.args[n]])),
    })),
  };
  return { ...file, meta: { ...file.meta, checksum: checksumOf(file) } };
}

/**
 * The app's checksum of a file (its src/lib/checksum.ts). For a file without one, the app
 * says every time that somebody changed it, and a warning that always comes warns nobody.
 */
export function checksumOf(file: { meta: object }): string {
  const text = (value: any): string => {
    if (Array.isArray(value)) return `[${value.map(text).join(",")}]`;
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    const names = Object.keys(value).sort();
    return `{${JSON.stringify(names)}${names.map((name) => `${text(value[name])},`).join("")}}`;
  };
  const meta: Record<string, unknown> = { ...file.meta, name: null };
  delete meta.checksum;
  return ethers.id(text({ ...file, meta }));
}

/** Prints every call so that two people can compare it with what the Safe shows. */
export function printCalls(calls: SafeCall[], log: (line: string) => void = console.log) {
  calls.forEach((c, i) => {
    log(`${String(i + 1).padStart(3)}. ${c.words}`);
    log(`     ${c.method.name}(${c.args.join(", ")})`);
    log(`     to    ${c.to}`);
    log(`     data  ${c.data}`);
  });
}

/**
 * `file` as a full path. Refuses a place inside this repository: it is public, and
 * these files hold the team's wallets.
 */
export function outsideRepo(file: string, name: string): string {
  if (!file) throw new Error(`Set ${name} to a file outside this repository`);
  const full = path.resolve(file);
  const inside = path.relative(path.resolve(__dirname, "..", ".."), full);
  if (!inside.startsWith("..") && !path.isAbsolute(inside)) {
    throw new Error(`${name} is inside this repository, which is public. Use another folder.`);
  }
  return full;
}

export function writeBatch(file: string, batch: Parameters<typeof batchFile>[0]) {
  fs.writeFileSync(file, JSON.stringify(batchFile(batch), null, 2));
}
