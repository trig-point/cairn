import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { InstallLockHolder } from "@cairn/contract/fleet";
import { installLockDiagnosticPaths, parseInstallLockHolder } from "@cairn/contract/install-config";

type Sqlite = typeof import("node:sqlite");
type DiagnosticPaths = ReturnType<typeof installLockDiagnosticPaths>;

export type RunLock = Readonly<{
  release(): void;
  /** Names this taking of the lock, with a new value each time. Undefined when the holder file could not be written. */
  acquisitionId?: string | undefined;
}>;

export type LockAttempt =
  | Readonly<{ kind: "held"; lock: RunLock }>
  | Readonly<{ kind: "busy"; holder?: InstallLockHolder }>
  | Readonly<{ kind: "sqlite-unavailable"; message: string }>
  | Readonly<{ kind: "failed"; message: string }>;

export type LockRefusal = Exclude<LockAttempt, Readonly<{ kind: "held" }>>;

type HeldBy = InstallLockHolder & Readonly<{ acquisitionId: string }>;

const SQLITE_BUSY = 5;
const heldLocks = new WeakMap<RunLock, string>();

export function assertRunLockHeld(lock: RunLock, lockPath: string): void {
  if (heldLocks.get(lock) !== resolve(lockPath)) throw new Error("Install lock is not held");
}

// SQLite releases the lock after a crash. Holder metadata is for diagnostics only.
export async function tryTakeRunLock(lockPath: string, command?: string): Promise<LockAttempt> {
  let sqlite: Sqlite;
  try {
    sqlite = await import("node:sqlite");
  } catch (error) {
    return { kind: "sqlite-unavailable", message: describe(error) };
  }
  let database: import("node:sqlite").DatabaseSync;
  try {
    mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
    database = new sqlite.DatabaseSync(lockPath);
    database.exec("PRAGMA busy_timeout = 0");
  } catch (error) {
    return { kind: "failed", message: `cannot open the run lock ${lockPath}: ${describe(error)}` };
  }
  const paths = installLockDiagnosticPaths(lockPath);
  try {
    database.exec("BEGIN IMMEDIATE");
  } catch (error) {
    database.close();
    if (isBusy(error)) {
      const holder = command === undefined ? undefined : nameOf(readHolder(sqlite, paths));
      return holder === undefined ? { kind: "busy" } : { kind: "busy", holder };
    }
    return { kind: "failed", message: `cannot take the run lock ${lockPath}: ${describe(error)}` };
  }
  const acquiredAt = new Date().toISOString();
  const holderCleared = removeDiagnosticFile(paths.holderPath);
  removeDiagnosticFile(paths.witnessPath);
  const acquisitionId = randomUUID();
  const witness = command !== undefined && holderCleared
    ? publishHolder(sqlite, paths, { pid: process.pid, command, acquiredAt, acquisitionId }) : undefined;
  let released = false;
  const lock: RunLock = {
    acquisitionId: witness === undefined ? undefined : acquisitionId,
    release() {
      if (released) return;
      released = true;
      heldLocks.delete(lock);
      try {
        removeDiagnosticFile(paths.holderPath);
        closeWitness(witness);
        removeDiagnosticFile(paths.witnessPath);
        database.exec("ROLLBACK");
      } finally {
        database.close();
      }
    },
  };
  heldLocks.set(lock, resolve(lockPath));
  return { kind: "held", lock };
}

function removeDiagnosticFile(path: string): boolean {
  try { unlinkSync(path); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
}

function closeWitness(witness: InstanceType<Sqlite["DatabaseSync"]> | undefined): void {
  try { witness?.close(); }
  catch { /* Diagnostic failures must not prevent release of the install lock. */ }
}

// Clear the previous record before taking this second lock so readers cannot attribute it to a new owner.
function publishHolder(sqlite: Sqlite, paths: DiagnosticPaths, holder: HeldBy): InstanceType<Sqlite["DatabaseSync"]> | undefined {
  let witness: InstanceType<Sqlite["DatabaseSync"]> | undefined;
  try {
    // A reader has the witness open for a moment, which on Windows also keeps it from being removed. Only its lock counts.
    writeFileSync(paths.witnessPath, "", { mode: 0o600, flag: "a" });
    witness = new sqlite.DatabaseSync(paths.witnessPath);
    witness.exec("PRAGMA busy_timeout = 1000; PRAGMA journal_mode = OFF; BEGIN EXCLUSIVE");
    writeFileSync(paths.holderPath, JSON.stringify(holder), { mode: 0o600, flag: "wx" });
    return witness;
  } catch {
    closeWitness(witness);
    return undefined;
  }
}

function witnessHeld(sqlite: Sqlite, path: string): boolean {
  const probe = new sqlite.DatabaseSync(path, { readOnly: true });
  try {
    probe.exec("PRAGMA busy_timeout = 0; PRAGMA schema_version");
    return false;
  } catch (error) {
    if (isBusy(error)) return true;
    throw error;
  } finally { probe.close(); }
}

export async function readRunLockHolder(lockPath: string): Promise<InstallLockHolder | undefined> {
  return nameOf(readHolder(await import("node:sqlite"), installLockDiagnosticPaths(lockPath), true));
}

/** The present holder's `acquisitionId` if it took the lock for `command`. Undefined for a dead holder that left its file. */
export async function readRunLockAcquisition(lockPath: string, command: string): Promise<string | undefined> {
  const held = readHolder(await import("node:sqlite"), installLockDiagnosticPaths(lockPath), true);
  return held?.command === command ? held.acquisitionId : undefined;
}

const nameOf = (held: HeldBy | undefined): InstallLockHolder | undefined => held && { pid: held.pid, command: held.command, acquiredAt: held.acquiredAt };

function readHolder(sqlite: Sqlite, paths: DiagnosticPaths, strict = false): HeldBy | undefined {
  let snapshot: string | undefined;
  try {
    const entry = lstatSync(paths.holderPath);
    if (!entry.isFile() || entry.size > 512) throw new Error("Invalid lock holder");
    snapshot = readFileSync(paths.holderPath, "utf8");
    const raw = JSON.parse(snapshot) as { acquisitionId?: unknown } | null;
    const holder = parseInstallLockHolder(raw);
    if (holder === undefined || typeof raw?.acquisitionId !== "string") throw new Error("Invalid lock holder");
    if (!witnessHeld(sqlite, paths.witnessPath)) return undefined;
    // The acquisition ID distinguishes consecutive holders of the same lock.
    return snapshot === readFileSync(paths.holderPath, "utf8") ? { ...holder, acquisitionId: raw.acquisitionId } : undefined;
  } catch (error) {
    if (!strict || holderChanged(paths.holderPath, snapshot, error)) return undefined;
    throw error;
  }
}

function holderChanged(path: string, snapshot: string | undefined, error: unknown): boolean {
  if (snapshot === undefined) return (error as NodeJS.ErrnoException).code === "ENOENT";
  try { return readFileSync(path, "utf8") !== snapshot; }
  catch (reread) {
    if ((reread as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw reread;
  }
}

/** The line a run prints when it cannot take the lock. */
export function describeLockRefusal(refusal: LockRefusal): string {
  switch (refusal.kind) {
    case "busy":
      return "already-running";
    case "sqlite-unavailable":
      return `sqlite-unavailable ${refusal.message}`;
    case "failed":
      return `run-lock-failed ${refusal.message}`;
  }
}

function isBusy(error: unknown): boolean {
  const code = (error as { errcode?: unknown } | undefined)?.errcode;
  return code === SQLITE_BUSY || /database is locked/u.test(describe(error));
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function protectInstallLock(path: string): Promise<void> { await chmod(path, 0o600); }
