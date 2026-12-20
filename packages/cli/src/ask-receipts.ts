import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { resolveFleetStatePath } from "@cairn/contract/config";

/**
 * Local receipts for `cairn ask post` and `cairn ask update` (CAI-6083).
 *
 * Layout: `<receipt dir>/pane-<hex of the pane id's UTF-8 bytes>/<writtenAtMs, 15 digits>-<receiptId>.json`, one
 * file per receipt. Lowercase hex keeps `:` out of Windows names and stays injective on a case-insensitive disk.
 * The receipt dir is `CAIRN_ASK_RECEIPT_DIR` when set, else `<XDG_STATE_HOME or HOME/.local/state>/cairn/ask-receipts`.
 *
 * `cairn ask receipt --pane <id> --since <iso-or-epoch-ms> [--json]` reads them with no host contact and prints
 * `{ version: 1, status, pane, sinceMs, receipts, error? }`. Exit codes: 0 found, 10 none, 11 cannot-read,
 * 2 usage. A cairn without the verb exits 2 (usage) or 1, so 0, 10 and 11 always come from this reader.
 */
const ASK_RECEIPT_DIR_VARIABLE = "CAIRN_ASK_RECEIPT_DIR";
export const ASK_RECEIPT_EXIT = { found: 0, none: 10, cannotRead: 11, usage: 2 } as const;
export const ASK_RECEIPT_WRITE_FAILED = "ASK_RECEIPT_WRITE_FAILED";

const RECEIPT_VERSION = 1;
const KEPT_PER_PANE = 20;
const RECEIPT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const PANE_MAX_BYTES = 100;
const RECEIPT_NAME = /^(\d{15})-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.json$/u;
const PANE_FOLDER = /^pane-(?:[0-9a-f]{2})+$/u;

type AskReceipt = Readonly<{
  version: 1; receiptId: string; action: "post" | "update"; askId: string; deliveryPane: string; writtenAt: string; writtenAtMs: number;
}>;

type AskReceiptRead = Readonly<{ version: 1; status: "found" | "none" | "cannot-read"; pane: string; sinceMs: number;
  receipts: readonly AskReceipt[]; error?: string }>;

export function askReceiptDirectory(environment: NodeJS.ProcessEnv = process.env): string {
  const configured = environment[ASK_RECEIPT_DIR_VARIABLE]?.trim();
  if (configured) return resolve(configured);
  const home = environment.HOME || environment.USERPROFILE || homedir();
  return join(dirname(resolveFleetStatePath(undefined, { ...environment, HOME: home })), "ask-receipts");
}

/** The pane's folder name, or undefined for an empty or oversized pane id. */
export function paneFolderName(pane: string): string | undefined {
  const bytes = Buffer.from(pane, "utf8");
  return bytes.length === 0 || bytes.length > PANE_MAX_BYTES ? undefined : `pane-${bytes.toString("hex")}`;
}

function paneFolder(directory: string, pane: string): string {
  const name = paneFolderName(pane);
  if (name === undefined) throw new Error(`pane id must be 1 to ${PANE_MAX_BYTES} bytes`);
  return join(directory, name);
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Creates the receipt dir and proves a file can be created there; returns the folder and failure reason, if any. */
export async function probeReceiptDirectory(environment: NodeJS.ProcessEnv): Promise<string | undefined> {
  let probe: string | undefined;
  try {
    const directory = askReceiptDirectory(environment);
    probe = join(directory, `.probe-${randomUUID()}.tmp`);
    try {
      await mkdir(directory, { recursive: true });
      await writeFile(probe, "", { flag: "wx" });
      return undefined;
    } catch (error) {
      return `${directory}: ${reason(error)}`;
    }
  } catch (error) {
    return reason(error);
  } finally { if (probe !== undefined) await rm(probe, { force: true }).catch(() => undefined); }
}

/** Writes one receipt atomically (temp file and rename in the pane folder), then prunes old receipts. */
export async function writeAskReceipt(directory: string, action: AskReceipt["action"], askId: string, deliveryPane: string,
  now: () => number = Date.now): Promise<AskReceipt> {
  const folder = paneFolder(directory, deliveryPane);
  const writtenAtMs = now();
  const receipt: AskReceipt = { version: RECEIPT_VERSION, receiptId: randomUUID(), action, askId, deliveryPane,
    writtenAt: new Date(writtenAtMs).toISOString(), writtenAtMs };
  const name = `${String(writtenAtMs).padStart(15, "0")}-${receipt.receiptId}.json`;
  const temporary = join(folder, `.${receipt.receiptId}.tmp`);
  // A concurrent prune can remove an empty pane folder between mkdir and write; the next attempt recreates it.
  for (let attempt = 1; ; attempt += 1) {
    try {
      await mkdir(folder, { recursive: true });
      await writeFile(temporary, `${JSON.stringify(receipt)}\n`, { flag: "wx" });
      await rename(temporary, join(folder, name));
      break;
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      if (attempt >= 3 || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  await pruneReceipts(directory, folder, writtenAtMs).catch(() => undefined);
  return receipt;
}

/** Keeps the newest receipts in the written pane, drops week-old receipts everywhere, and removes empty pane folders. */
async function pruneReceipts(directory: string, written: string, nowMs: number): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !PANE_FOLDER.test(entry.name)) continue;
    const folder = join(directory, entry.name);
    const names = (await readdir(folder)).filter(name => RECEIPT_NAME.test(name)).sort();
    const surplus = folder === written ? Math.max(0, names.length - KEPT_PER_PANE) : 0;
    const stale = names.filter((name, index) => index < surplus || Number(RECEIPT_NAME.exec(name)![1]) < nowMs - RECEIPT_MAX_AGE_MS);
    for (const name of stale) await rm(join(folder, name), { force: true });
    const leftovers = await readdir(folder);
    for (const name of leftovers.filter(name => name.endsWith(".tmp"))) {
      const age = await stat(join(folder, name)).then(info => nowMs - info.mtimeMs, () => 0);
      if (age > RECEIPT_MAX_AGE_MS) await rm(join(folder, name), { force: true });
    }
    if (folder !== written) await rmdir(folder).catch(() => undefined);
  }
}

function parseReceipt(text: string, pane: string, name: string): AskReceipt {
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${name}: not a JSON object`);
  const record = value as Record<string, unknown>;
  const { version, receiptId, action, askId, deliveryPane, writtenAt, writtenAtMs } = record;
  const keys = Object.keys(record).sort().join(",");
  if (keys !== "action,askId,deliveryPane,receiptId,version,writtenAt,writtenAtMs") throw new Error(`${name}: unexpected fields`);
  if (version !== RECEIPT_VERSION) throw new Error(`${name}: unsupported version`);
  if (action !== "post" && action !== "update") throw new Error(`${name}: invalid action`);
  if (typeof receiptId !== "string" || typeof askId !== "string" || askId === "" || typeof writtenAt !== "string") throw new Error(`${name}: invalid fields`);
  if (deliveryPane !== pane) throw new Error(`${name}: receipt is for another pane`);
  if (typeof writtenAtMs !== "number" || !Number.isSafeInteger(writtenAtMs) || new Date(writtenAtMs).toISOString() !== writtenAt) {
    throw new Error(`${name}: invalid writtenAtMs`);
  }
  const [, nameMs, nameId] = RECEIPT_NAME.exec(name)!;
  if (Number(nameMs) !== writtenAtMs || nameId !== receiptId) throw new Error(`${name}: file name does not match the receipt`);
  return { version: RECEIPT_VERSION, receiptId, action, askId, deliveryPane, writtenAt, writtenAtMs };
}

/** Why the receipt root cannot hold receipts, or undefined when it is a folder or absent. */
async function rootProblem(directory: string): Promise<string | undefined> {
  try {
    return (await stat(directory)).isDirectory() ? undefined : `${directory} is not a folder`;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : reason(error);
  }
}

/** Reads the pane's receipts written at or after `sinceMs`. Touches only the local disk. */
export async function readAskReceipts(directory: string, pane: string, sinceMs: number): Promise<AskReceiptRead> {
  const base = { version: RECEIPT_VERSION, pane, sinceMs } as const;
  const folder = paneFolder(directory, pane);
  let names: string[];
  try {
    names = await readdir(folder);
  } catch (error) {
    // Windows reports ENOENT through a file where POSIX says ENOTDIR, so a missing folder is checked at the root.
    const root = (error as NodeJS.ErrnoException).code === "ENOENT" ? await rootProblem(directory) : reason(error);
    return root === undefined ? { ...base, status: "none", receipts: [] } : { ...base, status: "cannot-read", receipts: [], error: root };
  }
  try {
    const receipts: AskReceipt[] = [];
    for (const name of names.sort()) {
      if (name.startsWith(".")) continue;
      if (!RECEIPT_NAME.test(name)) throw new Error(`${name}: not a receipt file`);
      let text: string;
      try {
        text = await readFile(join(folder, name), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      const receipt = parseReceipt(text, pane, name);
      if (receipt.writtenAtMs >= sinceMs) receipts.push(receipt);
    }
    return { ...base, status: receipts.length > 0 ? "found" : "none", receipts };
  } catch (error) {
    return { ...base, status: "cannot-read", receipts: [], error: reason(error) };
  }
}

/** `--since` as epoch milliseconds: digits only, or an ISO 8601 date-time with a zone. */
export function parseSince(raw: string): number | undefined {
  if (/^\d{1,15}$/u.test(raw)) return Number(raw);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/u.test(raw)) return undefined;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}
