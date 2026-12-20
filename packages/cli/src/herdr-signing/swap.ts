import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import * as files from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { HERDR_SIGNING_ROLLBACK_SUFFIX } from "@cairn/contract/config";
import { resolveHerdrSigningRollbackRecord } from "@cairn/contract/config";
import { SigningInterrupted, SigningRefusal } from "./refusal.ts";
import { isMissing, writePendingMarker } from "./state.ts";

export type SigningFiles = Pick<typeof files, "access" | "chmod" | "copyFile" | "link" | "lstat" | "readFile" | "realpath" | "rename" | "stat" | "unlink">;
export interface TargetSnapshot { readonly path: string; readonly dev: number; readonly ino: number; readonly size: number; readonly mtimeMs: number; readonly mode: number; readonly digest: string }

export async function snapshotTarget(path: string, port: SigningFiles = files): Promise<TargetSnapshot> {
  const before = await port.stat(path);
  const digest = createHash("sha256").update(await port.readFile(path)).digest("hex");
  const after = await port.stat(path);
  if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new SigningRefusal("binary-changed-during-signing", path);
  return { path, dev: before.dev, ino: before.ino, size: before.size, mtimeMs: before.mtimeMs, mode: before.mode, digest };
}

export async function resolveSigningTarget(path: string, uid: number, port: SigningFiles = files): Promise<TargetSnapshot> {
  let resolved: string;
  try {
    resolved = await port.realpath(path);
    const status = await port.stat(resolved);
    const parent = await port.stat(dirname(resolved));
    if (!status.isFile() || status.uid !== uid || (status.mode & 0o111) === 0 || (status.mode & 0o6022) !== 0 || !parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o022) !== 0) throw new Error("unusable target");
    await port.access(resolved, constants.R_OK | constants.X_OK);
    await port.access(dirname(resolved), constants.W_OK | constants.X_OK);
  } catch { throw new SigningRefusal("herdr-path-unusable", path); }
  return snapshotTarget(resolved, port);
}

async function targetUnchanged(snapshot: TargetSnapshot, port: SigningFiles): Promise<boolean> {
  try {
    return matchesSnapshot(snapshot, await snapshotTarget(snapshot.path, { ...port, stat: port.lstat }));
  } catch { return false; }
}

async function checkRollback(rollback: string, record: string, uid: number, port: SigningFiles): Promise<void> {
  let status;
  try {
    status = await port.lstat(rollback);
  } catch (error) { if (isMissing(error)) return; throw new SigningRefusal("rollback-preparation-failed", rollback); }
  try {
    if (!status.isFile() || status.isSymbolicLink() || status.uid !== uid || (status.mode & 0o022) !== 0 || status.nlink > 2) throw new Error("unowned rollback");
    const recordStatus = await port.lstat(record);
    if (!recordStatus.isFile() || recordStatus.isSymbolicLink() || recordStatus.uid !== uid || (recordStatus.mode & 0o077) !== 0) throw new Error("unowned record");
    const expected: unknown = JSON.parse(await port.readFile(record, "utf8"));
    const actual = await snapshotTarget(rollback, port);
    if (expected === null || typeof expected !== "object" || !("path" in expected) || expected.path !== actual.path || !("dev" in expected) || expected.dev !== actual.dev || !("ino" in expected) || expected.ino !== actual.ino || !("digest" in expected) || expected.digest !== actual.digest) throw new Error("unexpected rollback");
  } catch { throw new SigningRefusal("rollback-preparation-failed", `unexpected rollback=${rollback}; ownership record=${record}`); }
}

async function cleanupSwap(stagedRecord: string, paths: readonly string[], marker: string, port: SigningFiles): Promise<string[]> {
  const leftovers: string[] = [];
  try { await port.lstat(stagedRecord); leftovers.push(stagedRecord); }
  catch (error) { if (!isMissing(error)) leftovers.push(stagedRecord); }
  for (const path of paths) {
    try { await port.unlink(path); } catch { leftovers.push(path); }
  }
  if (leftovers.length === 0) {
    try { await port.unlink(marker); } catch { leftovers.push(marker); }
  }
  return leftovers;
}

export async function swapSignedCopy(options: {
  readonly snapshot: TargetSnapshot;
  readonly marker: string;
  readonly uid: number;
  readonly sign: (copy: string) => Promise<void>;
  readonly files?: SigningFiles;
  readonly signal?: AbortSignal | undefined;
}): Promise<string> {
  const port = options.files ?? files;
  const { snapshot, marker } = options;
  const rollback = snapshot.path + HERDR_SIGNING_ROLLBACK_SUFFIX;
  const record = resolveHerdrSigningRollbackRecord(dirname(marker), snapshot.path);
  await checkRollback(rollback, record, options.uid, port);
  const token = randomUUID();
  const copy = join(dirname(snapshot.path), `.cairn-sign-${token}`);
  const staged = join(dirname(snapshot.path), `.cairn-rollback-${token}`);
  const stagedRecord = record + ".staged-" + token;
  const journal = { target: snapshot.path, token, original: snapshot, phase: "copy-sign-swap" };
  await writePendingMarker(marker, journal);
  let swapped = false;
  let copyOwned = false;
  let stagedOwned = false;
  let rollbackWrites = "";
  let failure: unknown;
  try {
    try {
      await port.copyFile(snapshot.path, copy, constants.COPYFILE_EXCL);
      copyOwned = true;
      await port.chmod(copy, snapshot.mode & 0o700);
    } catch { throw new SigningRefusal("binary-copy-failed", copy); }
    await options.sign(copy);
    await port.chmod(copy, snapshot.mode & 0o777);
    const candidate = await snapshotTarget(copy, port);
    if (!await targetUnchanged(snapshot, port)) throw new SigningRefusal("binary-changed-during-signing", snapshot.path);
    try {
      await checkRollback(rollback, record, options.uid, port);
      await port.link(snapshot.path, staged);
      stagedOwned = true;
      if (!await targetUnchanged(snapshot, port)) throw new SigningRefusal("binary-changed-during-signing", snapshot.path);
      await port.rename(staged, rollback);
      stagedOwned = false;
      rollbackWrites = `Published rollback=${rollback}.`;
      await writePendingMarker(stagedRecord, { ...await snapshotTarget(rollback, port) });
      try { await port.rename(stagedRecord, record); }
      catch (error) { await port.unlink(stagedRecord); throw error; }
      rollbackWrites += ` Wrote ownership record=${record}.`;
    } catch (error) {
      if (error instanceof SigningRefusal) throw error;
      throw new SigningRefusal("rollback-preparation-failed", rollback);
    }
    try {
      await writePendingMarker(stagedRecord, { ...journal, candidate });
      await port.rename(stagedRecord, marker);
    }
    catch { throw new SigningRefusal("rollback-preparation-failed", stagedRecord); }
    if (!await targetUnchanged(snapshot, port)) throw new SigningRefusal("binary-changed-during-signing", snapshot.path);
    options.signal?.throwIfAborted();
    try { await port.rename(copy, snapshot.path); copyOwned = false; swapped = true; }
    catch { throw new SigningRefusal("binary-swap-failed", `original=${snapshot.path} rollback=${rollback}`); }
  } catch (error) { failure = error; }
  const leftovers = await cleanupSwap(stagedRecord, [...(copyOwned ? [copy] : []), ...(stagedOwned ? [staged] : [])], marker, port);
  if (leftovers.length > 0) throw new SigningRefusal("signed-cleanup-failed", `${swapped ? "signed file installed" : "signed file was not installed"}; target=${snapshot.path}; rollback=${rollback}; leftovers=${leftovers.join(",")}; marker=${marker}`, undefined, swapped, rollbackWrites || undefined);
  reportSwapFailure(failure, snapshot.path, rollbackWrites);
  return rollback;
}

function reportSwapFailure(failure: unknown, target: string, rollbackWrites: string): void {
  if (failure instanceof SigningInterrupted) throw new SigningRefusal("signing-interrupted", `signing herdr: ${failure.signal}`, undefined, false, rollbackWrites || undefined);
  if (failure instanceof SigningRefusal && rollbackWrites) throw new SigningRefusal(failure.code, failure.detail, undefined, false, rollbackWrites);
  if (failure instanceof Error) throw failure;
  if (failure !== undefined) throw new SigningRefusal("binary-swap-failed", target);
}

function matchesSnapshot(expected: Partial<TargetSnapshot> | undefined, actual: TargetSnapshot): boolean {
  return expected?.ino === actual.ino && expected.dev === actual.dev && expected.digest === actual.digest &&
    expected.mode === actual.mode && expected.size === actual.size && expected.mtimeMs === actual.mtimeMs;
}

async function readRecordedTarget(target: string, uid: number, port: SigningFiles): Promise<TargetSnapshot> {
  if (!isAbsolute(target)) throw new Error("recorded target must be absolute");
  const item = await port.lstat(target);
  if (!item.isFile() || item.uid !== uid || await port.realpath(target) !== target) throw new Error("unusable recorded target");
  const actual = await snapshotTarget(target, { ...port, stat: port.lstat });
  if (item.ino !== actual.ino || item.dev !== actual.dev) throw new Error("recorded target changed");
  return actual;
}

export async function refuseRecordedSwap(marker: string, uid: number, port: SigningFiles = files): Promise<void> {
  let journal: { target?: string; original?: TargetSnapshot; candidate?: TargetSnapshot };
  try {
    const file = await port.lstat(marker);
    if (!file.isFile() || file.uid !== uid || file.size > 4096) throw new Error("invalid swap marker");
    journal = JSON.parse(await port.readFile(marker, "utf8")) as typeof journal;
  }
  catch (error) { if (isMissing(error)) return; throw new SigningRefusal("swap-pending", `${marker}; recorded target unavailable`); }
  const target = journal?.target;
  if (typeof target !== "string") throw new SigningRefusal("swap-pending", `${marker}; recorded target unavailable`);
  const actual = await readRecordedTarget(target, uid, port).catch(() => undefined);
  const match = actual === undefined ? "target unavailable" :
    matchesSnapshot(journal.original, actual) ? "target matches original" :
    matchesSnapshot(journal.candidate, actual) ? "target matches signed candidate" :
    journal.original || journal.candidate ? "target matches neither recorded identity" : "recorded identities unavailable";
  throw new SigningRefusal("swap-pending", `marker=${marker}; target=${target}; ${match}`, undefined, false, "This invocation made no changes to the binary or keychains.");
}
