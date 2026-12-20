/**
 * The machine-local single-writer lock. A fence acknowledgement means "no connector on this machine
 * still holds a write below that fence". That sentence needs exactly one connector process speaking
 * for the node. The connector holds a SQLite transaction for its lifetime to exclude concurrent connectors.
 * A normal release or process exit drops it.
 *
 * The state root must be on a local filesystem because SQLite POSIX locks are not reliable on network
 * mounts.
 *
 * The database remains at `<stateRoot>/node-<nodeId>.lock` after release. Older releases use a directory
 * at that path and cannot start once a newer release leaves its database there; operators must stop
 * all connectors before removing the file to downgrade.
 *
 * Best-effort path identity checks detect lock-file replacement. `node:sqlite` exposes no
 * file descriptor, so replacing and restoring the path between checks can go undetected.
 */
import { mkdir, open, stat } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

const SQLITE_BUSY_PRIMARY_CODE = 5;
// This best-effort check limits replacement detection delay; SQLite's transaction enforces ownership.
const NODE_LOCK_PATH_CHECK_INTERVAL_MS = 1_000;

type NodeLockPathIdentity = Readonly<{
  device: bigint;
  inode: bigint;
  birthtime: bigint;
}>;

type NodeLockMonitorHandle = Readonly<{
  unref(): void;
  clear(): void;
}>;

type NodeLockMonitorScheduler = (
  check: () => Promise<void>,
  intervalMilliseconds: number,
) => NodeLockMonitorHandle;

export type NodeLock = Readonly<{
  /** The path the lock was taken on, which is what a refusal has to name to be actionable. */
  path: string;
  release(): Promise<void>;
}>;

export class NodeLockUnavailableError extends Error {
  public readonly lockPath: string;

  public constructor(lockPath: string, cause: string) {
    super(
      `another cairn connector already holds the single-writer lock at ${lockPath}.lock (${cause}); this machine runs one connector at a time`,
    );
    this.name = "NodeLockUnavailableError";
    this.lockPath = lockPath;
  }
}

export type AcquireNodeLockOptions = Readonly<{
  stateRoot: string;
  nodeId: string;
  /** Told when this process loses a lock it believed it held, which is a terminal condition. */
  onCompromised: (error: Error) => void;
  scheduleCheck?: NodeLockMonitorScheduler;
}>;

export function nodeLockPath(stateRoot: string, nodeId: string): string {
  return join(stateRoot, `node-${lockFileComponent(nodeId)}`);
}

/**
 * One filename component, whatever the node id holds: a separator would put the lock outside the
 * state root, and a colon or an asterisk is invalid on Windows. Percent-encoding stays reversible,
 * so an operator reading the directory can still tell whose lock it is.
 */
function lockFileComponent(nodeId: string): string {
  let component = "";
  for (const byte of Buffer.from(nodeId, "utf8")) {
    const character = String.fromCharCode(byte);
    component += SAFE_LOCK_NAME_CHARACTER.test(character)
      ? character
      : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return component;
}

const SAFE_LOCK_NAME_CHARACTER = /^[A-Za-z0-9._-]$/u;

/** Reject unpaired surrogates because they can encode to another node ID's lock path. */
function assertEncodableNodeId(nodeId: string): void {
  if (Buffer.from(nodeId, "utf8").toString("utf8") !== nodeId) {
    throw new RangeError(
      `node id ${JSON.stringify(nodeId)} is not valid UTF-8, so its lock name would collide with another id's`,
    );
  }
}

export async function acquireNodeLock(options: AcquireNodeLockOptions): Promise<NodeLock> {
  assertEncodableNodeId(options.nodeId);
  const path = nodeLockPath(options.stateRoot, options.nodeId);
  const lockFilePath = `${path}.lock`;
  await mkdir(options.stateRoot, { recursive: true, mode: 0o700 });
  await createLockFileIfMissing(lockFilePath);

  const identityBeforeOpen = await readLockPathIdentity(lockFilePath);
  const sqlite = await import("node:sqlite");
  const database = new sqlite.DatabaseSync(lockFilePath);
  let transactionHeld = false;
  try {
    database.exec("PRAGMA busy_timeout = 0");
    database.exec("BEGIN IMMEDIATE");
    transactionHeld = true;

    const identityAfterBegin = await readLockPathIdentity(lockFilePath);
    if (!sameLockPathIdentity(identityBeforeOpen, identityAfterBegin)) {
      throw new Error(
        `node lock path ${lockFilePath} changed while acquiring its SQLite transaction`,
      );
    }
  } catch (error: unknown) {
    const cleanupError = closeUnacquiredDatabase(database, transactionHeld);
    if (cleanupError !== undefined) {
      throw new AggregateError(
        [error, cleanupError],
        `node lock acquisition failed and its SQLite handle could not be released at ${lockFilePath}`,
        { cause: error },
      );
    }
    if (isSqliteBusy(error)) {
      throw new NodeLockUnavailableError(path, describeLockError(error));
    }
    throw error;
  }

  let released = false;
  let checking = false;
  let compromisedError: Error | undefined;
  const checkPathIdentity = async (): Promise<void> => {
    if (released) {
      return;
    }
    if (compromisedError !== undefined) {
      options.onCompromised(compromisedError);
      return;
    }
    if (checking) {
      return;
    }
    checking = true;
    try {
      if (compromisedError === undefined) {
        try {
          const currentIdentity = await readLockPathIdentity(lockFilePath);
          if (!sameLockPathIdentity(identityBeforeOpen, currentIdentity)) {
            compromisedError = new Error(
              `node lock path ${lockFilePath} no longer names the database held by this connector`,
            );
          }
        } catch (error: unknown) {
          compromisedError = new Error(
            `node lock path ${lockFilePath} could not be verified while held`,
            { cause: error },
          );
        }
      }
      if (!released && compromisedError !== undefined) {
        options.onCompromised(compromisedError);
      }
    } finally {
      checking = false;
    }
  };

  let monitor: NodeLockMonitorHandle;
  try {
    monitor = (options.scheduleCheck ?? schedulePathCheck)(
      checkPathIdentity,
      NODE_LOCK_PATH_CHECK_INTERVAL_MS,
    );
    monitor.unref();
  } catch (error: unknown) {
    const cleanupError = closeUnacquiredDatabase(database, transactionHeld);
    if (cleanupError !== undefined) {
      throw new AggregateError(
        [error, cleanupError],
        `node lock monitoring failed and its SQLite handle could not be released at ${lockFilePath}`,
        { cause: error },
      );
    }
    throw error;
  }

  return {
    path,
    release: (): Promise<void> => new Promise<void>((resolveRelease, rejectRelease) => {
      if (released) {
        resolveRelease();
        return;
      }
      monitor.clear();
      const cleanupError = closeUnacquiredDatabase(database, transactionHeld);
      if (cleanupError !== undefined) {
        rejectRelease(cleanupError);
        return;
      }
      transactionHeld = false;
      released = true;
      resolveRelease();
    }),
  };
}

async function createLockFileIfMissing(lockFilePath: string): Promise<void> {
  try {
    const fileHandle = await open(lockFilePath, "wx", 0o600);
    await fileHandle.close();
  } catch (error: unknown) {
    if (!isPathExists(error)) {
      throw error;
    }
  }
}

async function readLockPathIdentity(lockFilePath: string): Promise<NodeLockPathIdentity> {
  const lockStat = await stat(lockFilePath, { bigint: true });
  if (!lockStat.isFile()) {
    if (lockStat.isDirectory()) {
      throw new NodeLockUnavailableError(
        lockFilePath.slice(0, -".lock".length),
        `an older release's directory lock is present; stop every older connector, including one a supervisor manages, then remove the empty directory ${lockFilePath} by hand`,
      );
    }
    throw new Error(`node lock path ${lockFilePath} is not a regular file`);
  }
  return {
    device: lockStat.dev,
    inode: lockStat.ino,
    birthtime: lockStat.birthtimeNs,
  };
}

function sameLockPathIdentity(
  first: NodeLockPathIdentity,
  second: NodeLockPathIdentity,
): boolean {
  return first.device === second.device
    && first.inode === second.inode
    && first.birthtime === second.birthtime;
}

function isPathExists(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as Readonly<{ code?: unknown }>).code === "EEXIST"
  );
}

function isSqliteBusy(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const errorCode = (error as Readonly<{ errcode?: unknown }>).errcode;
  return typeof errorCode === "number" && (errorCode & 0xff) === SQLITE_BUSY_PRIMARY_CODE;
}

function describeLockError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function closeUnacquiredDatabase(
  database: DatabaseSync,
  transactionHeld: boolean,
): Error | undefined {
  let cleanupError: Error | undefined;
  if (transactionHeld) {
    try {
      database.exec("ROLLBACK");
    } catch (error: unknown) {
      cleanupError = error instanceof Error ? error : new Error(String(error));
    }
  }
  try {
    database.close();
  } catch (error: unknown) {
    const closeError = error instanceof Error ? error : new Error(String(error));
    cleanupError = cleanupError === undefined
      ? closeError
      : new AggregateError([cleanupError, closeError], "SQLite rollback and close both failed");
  }
  return cleanupError;
}

const schedulePathCheck: NodeLockMonitorScheduler = (check, intervalMilliseconds) => {
  const timer = setInterval(() => {
    void check();
  }, intervalMilliseconds);
  return {
    unref: () => timer.unref(),
    clear: () => clearInterval(timer),
  };
};
