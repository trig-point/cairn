import { lstat, rmdir } from "node:fs/promises";
import { resolve } from "node:path";

type DatabaseConnection = Readonly<{
  exec(sql: string): void;
  close(): void;
}>;

type LocalLockQueue = {
  tail: Promise<void>;
  users: number;
};

const localLockQueues = new Map<string, LocalLockQueue>();

export class DispatchRosterLockedError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "DispatchRosterLockedError";
  }
}

export async function acquireRosterKernelLock(
  lockPath: string,
): Promise<Readonly<{ release(): Promise<void> }>> {
  const queueKey = resolve(lockPath);
  const releaseTurn = await reserveLocalTurn(queueKey);
  let database: DatabaseConnection | undefined;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    try {
      database = new DatabaseSync(lockPath);
    } catch (openError: unknown) {
      if (primarySqliteErrorCode(openError) === 14) {
        let lockInfo;
        try {
          lockInfo = await lstat(lockPath);
        } catch {
          throw openError;
        }
        if (lockInfo.isDirectory()) {
          throw oldFormatLockError(lockPath);
        }
      }
      throw openError;
    }
    database.exec("PRAGMA busy_timeout = 0");
    database.exec("BEGIN IMMEDIATE");
    return {
      release: () => Promise.resolve().then(() => {
        try {
          database?.exec("ROLLBACK");
        } finally {
          try {
            database?.close();
          } finally {
            releaseTurn();
          }
        }
      }),
    };
  } catch (error: unknown) {
    try {
      database?.close();
    } finally {
      releaseTurn();
    }
    if (primarySqliteErrorCode(error) === 5) {
      throw new DispatchRosterLockedError(`dispatch roster is locked at ${lockPath}`);
    }
    throw error;
  }
}

/** The caller must ensure no process from an older Cairn release writes to the roster. */
export async function unlockRosterKernelLock(lockPath: string): Promise<void> {
  let lockInfo;
  try {
    lockInfo = await lstat(lockPath);
  } catch (error: unknown) {
    if (!hasErrorCode(error, "ENOENT")) {
      throw error;
    }
    await acquireAndRelease(lockPath);
    return;
  }
  if (!lockInfo.isDirectory()) {
    await acquireAndRelease(lockPath);
    return;
  }
  try {
    await rmdir(lockPath);
  } catch (error: unknown) {
    if (hasErrorCode(error, "ENOTEMPTY") || hasErrorCode(error, "EEXIST")) {
      throw new DispatchRosterLockedError(
        `old-format roster lock directory is not empty at ${lockPath}; no files were removed`,
      );
    }
    if (hasErrorCode(error, "ENOENT") || hasErrorCode(error, "ENOTDIR")) {
      await acquireAndRelease(lockPath);
      return;
    }
    throw error;
  }
}

async function acquireAndRelease(lockPath: string): Promise<void> {
  const lock = await acquireRosterKernelLock(lockPath);
  await lock.release();
}

async function reserveLocalTurn(queueKey: string): Promise<() => void> {
  let queue = localLockQueues.get(queueKey);
  if (queue === undefined) {
    queue = { tail: Promise.resolve(), users: 0 };
    localLockQueues.set(queueKey, queue);
  }
  const previousTurn = queue.tail;
  let completeTurn: () => void = () => undefined;
  const currentTurn = new Promise<void>((resolveTurn) => {
    completeTurn = resolveTurn;
  });
  queue.tail = previousTurn.then(() => currentTurn);
  queue.users += 1;
  await previousTurn;
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    completeTurn();
    queue.users -= 1;
    if (queue.users === 0 && localLockQueues.get(queueKey) === queue) {
      localLockQueues.delete(queueKey);
    }
  };
}

function oldFormatLockError(lockPath: string): DispatchRosterLockedError {
  return new DispatchRosterLockedError(
    `dispatch roster is blocked by an old-format lock directory at ${lockPath}; stop older-release writers, then run node run.mts roster-unlock.mts from agent-config/codex/cairn-tooling`,
  );
}

function primarySqliteErrorCode(error: unknown): number | undefined {
  const sqliteCode = sqliteErrorCode(error);
  return sqliteCode === undefined ? undefined : sqliteCode & 0xff;
}

function sqliteErrorCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("errcode" in error)) {
    return undefined;
  }
  return typeof error.errcode === "number" ? error.errcode : undefined;
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && error.code === code;
}
