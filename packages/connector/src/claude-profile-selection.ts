import { execFile } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { profileDigest } from "./agent-profile.ts";
import { SYSTEM_DURABLE_WRITE_OPERATIONS, writeFileDurably } from "./durable-write.ts";

type SyncDirectory = (path: string) => void;
type Transition = {
  key: string;
  previous: string | null;
  next: string;
  boot: string | null;
  previousDirectory: string | null;
  nextDirectory: string;
  receiptKey: string;
  receiptDigest: string;
};

const run = promisify(execFile);
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const DIGEST = /^[a-f0-9]{64}$/u;
const DIRECTORY_ID = /^\d+:\d+:[1-9]\d*$/u;
const RETIRED = /^([a-f0-9]{64})\.retired\.([a-f0-9]{64})$/u;
const METADATA_BYTES = 1024;
const RECEIPT_BYTES = 16 * 1024 * 1024;

export function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

export function writeClaudeProfileFile(path: string, text: string, syncDirectory = SYSTEM_DURABLE_WRITE_OPERATIONS.syncDirectory): void {
  const result = writeFileDurably(path, text, 0o400, { ...SYSTEM_DURABLE_WRITE_OPERATIONS, syncDirectory });
  if (!result.written) throw new Error(`Claude profile write failed: ${result.error}`);
}

export function readPrivateClaudeProfileFile(path: string, limit = METADATA_BYTES): string | undefined {
  let descriptor: number;
  try { descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (isMissing(error)) return undefined; throw error; }
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1 ||
      (info.mode & 0o7777) !== 0o400 || info.size > limit) throw new Error("Invalid Claude profile metadata.");
    const buffer = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(descriptor, buffer, offset, buffer.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    if (offset !== info.size) throw new Error("Claude profile metadata changed while reading.");
    return buffer.toString("utf8", 0, offset);
  } finally { closeSync(descriptor); }
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

function readTransition(path: string, key: string): Transition | undefined {
  const text = readPrivateClaudeProfileFile(path);
  if (text === undefined) return undefined;
  const value = JSON.parse(text) as Partial<Transition> | null;
  if (value === null || value.key !== key || !matches(value.next, UUID) || value.next === value.previous ||
    !(value.previous === null || matches(value.previous, UUID)) ||
    !(value.boot === null || matches(value.boot, UUID)) ||
    !(value.previousDirectory === null || matches(value.previousDirectory, DIRECTORY_ID)) ||
    !matches(value.nextDirectory, DIRECTORY_ID) || !matches(value.receiptKey, DIGEST) ||
    !matches(value.receiptDigest, DIGEST)) throw new Error("Invalid Claude profile switch record.");
  return {
    key, previous: value.previous, next: value.next, boot: value.boot, previousDirectory: value.previousDirectory,
    nextDirectory: value.nextDirectory, receiptKey: value.receiptKey, receiptDigest: value.receiptDigest,
  };
}

export async function claudeProfileBootId(signal: AbortSignal): Promise<string | undefined> {
  try {
    const { stdout } = await run("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { signal, windowsHide: true });
    const boot = stdout.trim().toLowerCase();
    if (UUID.test(boot)) return boot;
  } catch {
    signal.throwIfAborted();
  }
  process.emitWarning("Claude profile cleanup needs a boot ID.");
  return undefined;
}

export function claudeProfileTree(legacy: string, generation: string | null): string {
  return generation === null ? legacy : join(dirname(legacy), profileDigest(JSON.stringify([basename(legacy), generation])));
}

export function claudeProfileDirectoryIdentity(path: string): string | null {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!info?.isDirectory() || info.uid !== BigInt(process.getuid!()) || info.birthtimeNs <= 0n) return null;
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

function readPointer(legacy: string): string | null {
  const text = readPrivateClaudeProfileFile(`${legacy}.current`);
  if (text === undefined) {
    if (lstatSync(`${legacy}.retired.${basename(legacy)}`, { throwIfNoEntry: false })) {
      throw new Error("Claude profile selection is missing.");
    }
    return null;
  }
  const record = JSON.parse(text) as { key?: unknown; generation?: unknown } | null;
  if (record?.key !== basename(legacy) || !matches(record.generation, UUID)) {
    throw new Error("Invalid Claude profile selection.");
  }
  return record.generation;
}

export function selectedClaudeProfile(legacy: string): string | null {
  if (readTransition(`${legacy}.intent`, basename(legacy)) !== undefined) {
    throw new Error("Claude profile switch needs recovery.");
  }
  return readPointer(legacy);
}

function reclaimTree(path: string, identity: string | null): void {
  try {
    if (identity !== null && claudeProfileDirectoryIdentity(path) === identity) rmSync(path, { recursive: true });
  } catch (error) {
    process.emitWarning("Claude profile cleanup deferred.", { detail: (error as Error).message });
  }
}

function reclaimUnpublishedClaudeProfile(legacy: string, intent: Transition): void {
  const candidate = claudeProfileTree(legacy, intent.next);
  try {
    const receipt = readPrivateClaudeProfileFile(`${candidate}-${intent.receiptKey}.json`, RECEIPT_BYTES);
    if (receipt !== undefined && profileDigest(receipt) === intent.receiptDigest) {
      reclaimTree(candidate, intent.nextDirectory);
    }
  } catch (error) {
    process.emitWarning("Claude profile cleanup deferred.", { detail: (error as Error).message });
  }
}

// The publication lock excludes readers and other stagers until the switch is durable.
export function reconcileClaudeProfile(legacy: string, syncDirectory: SyncDirectory): void {
  const intentPath = `${legacy}.intent`;
  const intent = readTransition(intentPath, basename(legacy));
  if (intent === undefined) return;
  const selected = readPointer(legacy);
  const member = dirname(legacy);
  syncDirectory(member);
  if (selected === intent.next) {
    const previous = claudeProfileTree(legacy, intent.previous);
    writeClaudeProfileFile(`${legacy}.retired.${basename(previous)}`, JSON.stringify(intent) + "\n", syncDirectory);
  } else if (selected === intent.previous) {
    reclaimUnpublishedClaudeProfile(legacy, intent);
  } else {
    throw new Error("Claude profile switch selection changed.");
  }
  rmSync(intentPath);
  syncDirectory(member);
}

export function selectClaudeProfile(
  legacy: string, change: Omit<Transition, "key">, syncDirectory: SyncDirectory, beforeSwitch: () => void,
): void {
  const key = basename(legacy);
  writeClaudeProfileFile(`${legacy}.intent`, JSON.stringify({ key, ...change }) + "\n", syncDirectory);
  beforeSwitch();
  writeClaudeProfileFile(`${legacy}.current`, JSON.stringify({ key, generation: change.next }) + "\n", syncDirectory);
  reconcileClaudeProfile(legacy, syncDirectory);
}

export function reclaimRetiredClaudeProfiles(member: string, boot: string | undefined, syncDirectory: SyncDirectory): void {
  if (boot === undefined || !UUID.test(boot)) return;
  for (const name of readdirSync(member)) {
    const found = RETIRED.exec(name);
    if (found === null) continue;
    try {
      const key = found[1]!;
      const legacy = join(member, key);
      const retired = readTransition(join(member, name), key);
      if (retired === undefined || retired.boot === null || retired.boot === boot) continue;
      const previous = claudeProfileTree(legacy, retired.previous);
      const current = selectedClaudeProfile(legacy);
      if (basename(previous) !== found[2] || current === null || current === retired.previous) continue;
      syncDirectory(member);
      reclaimTree(previous, retired.previousDirectory);
    } catch (error) {
      process.emitWarning("Claude profile cleanup deferred.", { detail: (error as Error).message });
    }
  }
}
