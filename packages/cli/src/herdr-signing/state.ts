import { constants } from "node:fs";
import { randomBytes } from "node:crypto";
import { link, lstat, mkdir, open, readFile, realpath, rename, readdir, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { HERDR_SIGNING_LOCK_NAME, HERDR_SIGNING_CREATION_MARKER_NAME, HERDR_SIGNING_SWAP_MARKER_NAME } from "@cairn/contract/config";
import { describeLockRefusal, tryTakeRunLock } from "@cairn/host-service";
import { SigningRefusal } from "./refusal.ts";

export function isMissing(error: unknown): boolean {
  return error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT";
}
export interface SigningState {
  readonly directory: string;
  readonly lock: string;
  readonly creationMarker: string;
  readonly swapMarker: string;
}
export function signingState(directory: string): SigningState {
  return { directory, lock: join(directory, HERDR_SIGNING_LOCK_NAME), creationMarker: join(directory, HERDR_SIGNING_CREATION_MARKER_NAME), swapMarker: join(directory, HERDR_SIGNING_SWAP_MARKER_NAME) };
}

async function prepareStateDirectory(directory: string, uid: number): Promise<void> {
  let ancestor = directory;
  while (ancestor !== dirname(ancestor)) {
    try {
      if ((await lstat(ancestor)).isSymbolicLink()) throw new SigningRefusal("signing-account-unusable", "signing state traverses a symbolic link");
    } catch (error) { if (!isMissing(error)) throw error; }
    ancestor = dirname(ancestor);
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const status = await lstat(directory);
  if (!status.isDirectory() || status.uid !== uid || (status.mode & 0o077) !== 0 || await realpath(directory) !== directory) {
    throw new SigningRefusal("signing-account-unusable", "signing state must be an owned private directory");
  }
}

/** Returns `"alive"` or the code a zero-signal probe of `pid` threw; only `"ESRCH"` frees the lock. */
type ProcessProbe = (pid: number) => string;

export interface SigningLockSeams {
  readonly probe?: ProcessProbe;
  /** Runs between moving a dead lock aside and checking what was moved; tests race a second signer here. */
  readonly afterMoveAside?: (aside: string) => Promise<void>;
  readonly beforeReclaim?: () => Promise<void>;
}

function probeProcess(pid: number): string {
  try { process.kill(pid, 0); return "alive"; }
  catch (error) { return error !== null && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : "unknown"; }
}

async function recordedOwner(lock: string): Promise<number | undefined> {
  try {
    const record: unknown = JSON.parse(await readFile(join(lock, "operation.json"), "utf8"));
    const pid = record !== null && typeof record === "object" && "pid" in record ? record.pid : undefined;
    return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
  } catch { return undefined; }
}

/*
 * CAI-3143: a signer killed mid-run left its lock forever. A lock whose recorded pid answers ESRCH is
 * moved aside, and deleted only if the moved folder is the one observed and still names that pid.
 */
async function reclaimDeadLock(lock: string, probe: ProcessProbe, seams: SigningLockSeams): Promise<boolean> {
  let observed;
  try { observed = await lstat(lock); } catch (error) { if (isMissing(error)) return true; throw error; }
  const owner = await recordedOwner(lock);
  const reread = await lstat(lock).catch(() => undefined);
  if (owner === undefined || owner === process.pid || reread?.ino !== observed.ino || reread.dev !== observed.dev || probe(owner) !== "ESRCH") return false;
  await seams.beforeReclaim?.();
  const aside = `${lock}.stale-${randomBytes(8).toString("hex")}`;
  try { await rename(lock, aside); } catch (error) { if (isMissing(error)) return true; throw error; }
  await seams.afterMoveAside?.(aside);
  const moved = await lstat(aside);
  if (moved.ino !== observed.ino || moved.dev !== observed.dev || await recordedOwner(aside) !== owner) {
    try { await rename(aside, lock); }
    catch { throw new SigningRefusal("signing-busy", `${lock}; a lock taken during the reclaim was moved to ${aside} and could not be put back`); }
    return false;
  }
  await rm(aside, { recursive: true, force: true });
  return true;
}

function retiredLock(state: SigningState): string { return `${state.lock}.discarded`; }

/** The lock appears with its owner record already inside, so no crash leaves an ownerless lock. */
async function claimLock(state: SigningState, target: string): Promise<boolean> {
  const staged = `${state.lock}.claim-${randomBytes(8).toString("hex")}`;
  await mkdir(staged, { mode: 0o700 });
  try {
    await writeFile(join(staged, "operation.json"), JSON.stringify({ pid: process.pid, target }), { flag: "wx", mode: 0o600 });
    await rename(staged, state.lock);
    return true;
  } catch (error) {
    await rm(staged, { recursive: true, force: true });
    // Platforms refuse a rename onto a held lock with different codes (ENOTEMPTY, EEXIST, EPERM).
    if (await lstat(state.lock).then(() => true, () => false)) return false;
    throw error;
  }
}

export async function acquireSigningLock(state: SigningState, target: string, uid: number, seams: SigningLockSeams = {}): Promise<() => Promise<void>> {
  await prepareStateDirectory(state.directory, uid);
  // The kernel drops this lock with its holder, so no two signers ever claim or reclaim at once.
  const acquiring = await tryTakeRunLock(join(state.directory, "acquire.db"));
  if (acquiring.kind === "busy") throw new SigningRefusal("signing-busy", state.lock);
  if (acquiring.kind !== "held") throw new SigningRefusal("signing-account-unusable", describeLockRefusal(acquiring));
  let claimed;
  try {
    if (await pendingPath(retiredLock(state))) throw new SigningRefusal("signing-pending", retiredLock(state));
    claimed = await claimLock(state, target) || (await reclaimDeadLock(state.lock, seams.probe ?? probeProcess, seams) && await claimLock(state, target));
  }
  catch (error) { throw error instanceof SigningRefusal ? error : new SigningRefusal("signing-account-unusable", state.lock); }
  finally { acquiring.lock.release(); }
  if (!claimed) throw new SigningRefusal("signing-busy", state.lock);
  const held = await lstat(state.lock);
  return async () => {
    const current = await lstat(state.lock);
    if (current.ino !== held.ino || current.dev !== held.dev || current.isSymbolicLink()) throw new SigningRefusal("signed-cleanup-failed", state.lock);
    if (!await pendingPath(state.creationMarker)) {
      await unlink(join(state.lock, "operation.json"));
      await rmdir(state.lock);
      return;
    }
    // Retiring under the acquisition lock keeps a concurrent claim from leaving two lock records.
    const retiring = await tryTakeRunLock(join(state.directory, "acquire.db"));
    // A lock left in place blocks signing the same way once this process exits.
    if (retiring.kind !== "held") return;
    try {
      await rename(state.lock, retiredLock(state));
      await unlink(join(retiredLock(state), "operation.json"));
      await rmdir(retiredLock(state));
    } finally { retiring.lock.release(); }
  };
}

export async function pendingPath(path: string): Promise<boolean> {
  try { await lstat(path); return true; } catch (error) { if (isMissing(error)) return false; throw error; }
}

export async function readOwnedMarker(marker: string, uid: number): Promise<{ record: Record<string, unknown>; status: Awaited<ReturnType<typeof lstat>> } | undefined> {
  let file;
  try { file = await open(marker, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (isMissing(error)) return undefined; throw new SigningRefusal("identity-incomplete", marker); }
  try {
    const status = await file.stat();
    if (!status.isFile() || status.uid !== uid || (status.mode & 0o077) !== 0 || status.size > 4096) throw new Error();
    const record: unknown = JSON.parse(await file.readFile("utf8"));
    if (record === null || typeof record !== "object" || Array.isArray(record)) throw new Error();
    return { record: record as Record<string, unknown>, status };
  } catch { throw new SigningRefusal("identity-incomplete", `${marker}; invalid record`); }
  finally { await file.close(); }
}

const IDENTITY_STAGING = "identity-staging";

export function creationRecord(state: SigningState, record: Record<string, unknown>, login: string, target: string) {
  const { keychain, hash, temporary, phase, applicationLabel } = record;
  if (keychain !== login || record.target !== target || phase !== "import/access-pending" ||
    typeof hash !== "string" || !/^[A-F0-9]{40}$/.test(hash) || typeof temporary !== "string" ||
    ![state.directory, join(state.directory, IDENTITY_STAGING)].includes(dirname(temporary)) ||
    !/^identity-[\w-]+$/.test(basename(temporary)) ||
    (applicationLabel !== undefined && (typeof applicationLabel !== "string" || !/^[a-f0-9]{40}$/.test(applicationLabel)))) {
    throw new SigningRefusal("identity-incomplete", `${state.creationMarker}; invalid or mismatched creation record`);
  }
  return { hash, temporary, applicationLabel };
}

async function deadLockDirectory(path: string, uid: number, allowEmpty: boolean) {
  const status = await lstat(path).catch(error => { if (isMissing(error)) return undefined; throw error; });
  if (status === undefined) return undefined;
  if (!status.isDirectory() || status.uid !== uid || (status.mode & 0o077) !== 0) throw new SigningRefusal("signing-busy", path);
  const contents = await readdir(path);
  if (allowEmpty && contents.length === 0) return status;
  if (contents.length !== 1 || contents[0] !== "operation.json") throw new SigningRefusal("signing-busy", path);
  const recorded = await readOwnedMarker(join(path, "operation.json"), uid);
  const owner = recorded?.record.pid;
  if (typeof owner !== "number" || !Number.isSafeInteger(owner) || owner <= 0) throw new SigningRefusal("signing-busy", `unknown signer PID in ${path}`);
  if (probeProcess(owner) !== "ESRCH") throw new SigningRefusal("signing-busy", `signer PID ${owner}`);
  return status;
}

export async function withDiscardLock(state: SigningState, uid: number, discard: (removeLock: () => Promise<string | undefined>) => Promise<void>): Promise<void> {
  await prepareStateDirectory(state.directory, uid);
  const acquisition = await tryTakeRunLock(join(state.directory, "acquire.db"));
  if (acquisition.kind !== "held") throw new SigningRefusal("signing-busy", describeLockRefusal(acquisition));
  const retired = retiredLock(state);
  try {
    const active = await deadLockDirectory(state.lock, uid, false);
    const former = await deadLockDirectory(retired, uid, true);
    if (active && former) throw new SigningRefusal("signing-busy", `conflicting lock records in ${state.directory}`);
    await discard(async () => {
      if (!active && !former) return undefined;
      if (active) await rename(state.lock, retired);
      const original = active ?? former!;
      const current = await lstat(retired);
      if (current.dev !== original.dev || current.ino !== original.ino) throw new SigningRefusal("signed-cleanup-failed", retired);
      await unlink(join(retired, "operation.json")).catch(error => { if (!isMissing(error)) throw error; });
      await rmdir(retired);
      return active ? state.lock : retired;
    });
  } finally { acquisition.lock.release(); }
}

export async function writePendingMarker(path: string, record: Readonly<Record<string, unknown>>, stagedPath = path): Promise<void> {
  const file = await open(stagedPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await file.writeFile(JSON.stringify(record)); await file.sync(); }
  finally { await file.close(); }
  if (stagedPath !== path) await link(stagedPath, path);
}
