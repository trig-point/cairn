import { createHash } from "node:crypto";
import { lstat, readFile, rename, unlink } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import { HERDR_SIGNING_CODESIGN_PROGRAM, HERDR_SIGNING_IDENTITY_NAME, HERDR_SIGNING_ROLLBACK_SUFFIX, HERDR_SIGNING_SECURITY_PROGRAM,
  resolveHerdrSigningRollbackRecord, resolveHerdrSigningStateDirectory } from "@cairn/contract/config";
import { parseMatchingIdentities } from "./herdr-signing/discovery.ts";
import { readLoginKeychainPath } from "./herdr-signing/login-keychain.ts";
import type { ToolRunner } from "./herdr-signing/mac-tools.ts";
import { readOptionalText } from "./optional-text.ts";
import { directoryNames, entryAt } from "./uninstall-files.ts";

type Snapshot = Readonly<{ dev: number; ino: number; size: number; digest: string }>;
/** A .pre-sign copy its record proves is Cairn's: restored over a target Cairn still signs, removed beside any other. */
type Rollback = Snapshot & Readonly<{ copy: string; target: string; restore: boolean }>;
/** What cairn sign-herdr left on a Mac; `unconfirmed` holds a summary line for each check or change that did not go through. */
export type HerdrSigningPlan = Readonly<{ rollbacks: readonly Rollback[]; notices: readonly string[]; unconfirmed: string[] }>;

const RECORD = /^rollback-[0-9a-f]{64}\.json$/u;
const quoted = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;

async function snapshot(path: string): Promise<Snapshot | undefined> {
  const status = await lstat(path).catch(() => undefined);
  if (status?.isFile() !== true) return undefined;
  return { dev: status.dev, ino: status.ino, size: status.size, digest: createHash("sha256").update(await readFile(path)).digest("hex") };
}

const same = (left: Snapshot | undefined, right: Snapshot) => left !== undefined && left.dev === right.dev && left.ino === right.ino
  && left.size === right.size && left.digest === right.digest;

async function keychainIdentities(run: ToolRunner): Promise<readonly Readonly<{ hash: string; keychain: string }>[] | "unchecked"> {
  try {
    const keychain = await readLoginKeychainPath(run);
    const result = await run({ program: HERDR_SIGNING_SECURITY_PROGRAM, arguments: ["find-identity", "-p", "codesigning", keychain] });
    return result.code === 0 ? parseMatchingIdentities(result.stdout, keychain) : "unchecked";
  } catch { return "unchecked"; }
}

/** `cairn` only when codesign names Cairn's identity as the signer; a missing or unsigned target is someone else's. */
async function signer(run: ToolRunner, target: string): Promise<"cairn" | "other" | "unknown"> {
  if (await entryAt(target) === undefined) return "other";
  try {
    const result = await run({ program: HERDR_SIGNING_CODESIGN_PROGRAM, arguments: ["-dvv", target] });
    if (result.code === 0) return result.stderr.split("\n").includes(`Authority=${HERDR_SIGNING_IDENTITY_NAME}`) ? "cairn" : "other";
    return result.stderr.includes("code object is not signed at all") ? "other" : "unknown";
  } catch { return "unknown"; }
}

/** Each copy a rollback record names under its own target's key: the snapshot when it still matches, `mismatched` when not. */
async function recordedCopies(directory: string): Promise<Map<string, (Snapshot & { target: string }) | "mismatched">> {
  const copies = new Map<string, (Snapshot & { target: string }) | "mismatched">();
  for (const name of (await directoryNames(directory)).filter((entry) => RECORD.test(entry))) {
    let record: Record<string, unknown>;
    try { record = JSON.parse(await readOptionalText(join(directory, name)) ?? "null") as Record<string, unknown>; } catch { continue; }
    const copy = record?.path;
    if (typeof copy !== "string" || !isAbsolute(copy) || !copy.endsWith(HERDR_SIGNING_ROLLBACK_SUFFIX)) continue;
    const target = copy.slice(0, -HERDR_SIGNING_ROLLBACK_SUFFIX.length);
    if (resolveHerdrSigningRollbackRecord(directory, target) !== join(directory, name)) continue;
    const actual = await snapshot(copy);
    if (actual === undefined) continue;
    const expected = { dev: record.dev, ino: record.ino, size: record.size, digest: record.digest } as Snapshot;
    copies.set(copy, same(actual, expected) ? { ...actual, target } : "mismatched");
  }
  return copies;
}

/** Reads the identity, the rollback records (before the signing state folder goes) and any .pre-sign beside herdr on PATH. */
export async function readHerdrSigning(home: string, configDirectory: string, searchPath: string | undefined, platform: NodeJS.Platform,
  run: ToolRunner | undefined): Promise<HerdrSigningPlan> {
  const plan = { rollbacks: [] as Rollback[], notices: [] as string[], unconfirmed: [] as string[] };
  if (platform !== "darwin" || run === undefined) return plan;
  const identities = await keychainIdentities(run);
  if (identities === "unchecked") {
    plan.notices.push(`Could not check the login keychain for ${HERDR_SIGNING_IDENTITY_NAME}.`);
    plan.unconfirmed.push(`Cairn uninstall incomplete: the login keychain was not checked for ${HERDR_SIGNING_IDENTITY_NAME}.`);
  } else {
    for (const { hash, keychain } of identities) {
      plan.notices.push(`Kept the keychain identity ${HERDR_SIGNING_IDENTITY_NAME} (${hash}). Remove it with: security delete-identity -Z ${hash} ${quoted(keychain)}`);
    }
  }
  const state = resolveHerdrSigningStateDirectory(home);
  const recorded = await recordedCopies(state);
  for (const [copy, found] of recorded) {
    if (found === "mismatched") { plan.notices.push(`Left ${copy}: it does not match the record cairn sign-herdr kept. Restore or remove it by hand.`); continue; }
    const by = await signer(run, found.target);
    if (by !== "unknown") { plan.rollbacks.push({ ...found, copy, restore: by === "cairn" }); continue; }
    plan.notices.push(`Left ${copy}: could not check whether ${found.target} is still signed by Cairn. Restore it with: mv ${quoted(copy)} ${quoted(found.target)}`);
    plan.unconfirmed.push(`Cairn uninstall incomplete: ${found.target} was not checked for Cairn's signature.`);
  }
  const folders = new Set([...(searchPath ?? "").split(delimiter).filter((folder) => isAbsolute(folder)), join(home, ".local", "bin")]);
  const strays = [...folders].map((folder) => join(folder, `herdr${HERDR_SIGNING_ROLLBACK_SUFFIX}`)).filter((copy) => !recorded.has(copy));
  for (const copy of strays) if ((await entryAt(copy))?.isFile() === true) {
    const target = copy.slice(0, -HERDR_SIGNING_ROLLBACK_SUFFIX.length);
    plan.notices.push(await signer(run, target) === "cairn"
      ? `Left ${copy}: no record shows cairn sign-herdr made it, and ${target} is still signed by Cairn. Restore it with: mv ${quoted(copy)} ${quoted(target)}`
      : `Left ${copy}: no record shows cairn sign-herdr made it. Remove it with: rm ${quoted(copy)}`);
  }
  const granted = identities !== "unchecked" && identities.length > 0 || recorded.size > 0 || plan.notices.some((line) => line.startsWith("Left "))
    || await entryAt(state) !== undefined || await entryAt(join(configDirectory, "macos-screen-recording")) !== undefined;
  if (granted) plan.notices.push("Kept herdr's Screen Recording permission. Remove it in System Settings > Privacy & Security > Screen & System Audio Recording.");
  return plan;
}

export const previewHerdrSigning = (plan: HerdrSigningPlan) =>
  plan.rollbacks.map(({ copy, target, restore }) => restore ? `Would restore ${target} from ${copy}.` : `Would remove ${copy}.`);

/** Restores or removes each proven copy once its identity is checked again; one that changed since planning is left. */
export async function applyHerdrSigning(plan: HerdrSigningPlan, print: (line: string) => void): Promise<void> {
  for (const rollback of plan.rollbacks) {
    try {
      if (!same(await snapshot(rollback.copy), rollback)) throw new Error("changed");
      if (rollback.restore) await rename(rollback.copy, rollback.target);
      else await unlink(rollback.copy);
      print(rollback.restore ? `Restored ${rollback.target} from ${rollback.copy}.` : `Removed ${rollback.copy}.`);
    } catch {
      print(`Could not ${rollback.restore ? "restore" : "remove"} ${rollback.copy}.`);
      plan.unconfirmed.push(`Cairn uninstall incomplete: ${rollback.copy} was not ${rollback.restore ? "restored" : "removed"}.`);
    }
  }
}

export function reportHerdrSigning(plan: HerdrSigningPlan, print: (line: string) => void): boolean {
  plan.unconfirmed.forEach(print);
  return plan.unconfirmed.length === 0;
}
