import { mkdir } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { dirname, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SESSION_CLAIM_LOCK_FOLDER_NAME } from "@cairn/contract/config";

const queueTails = new Map<string, Promise<void>>();

export interface ClaimMutexLease {
  readonly release: () => Promise<void>;
}

type ClaimMutexBusyErrorFactory = (holderPid: number | undefined) => Error;

export function claimMutexDatabasePath(
  claimedPath: string,
  claudeHome: string = dirname(dirname(claimedPath)),
): string {
  // Relative paths make aliases of the same Claude home share its persistent SQLite lock.
  const pathDigest = createHash("sha256").update(relative(claudeHome, claimedPath)).digest("hex");
  const databaseName = `claim-mutex-${pathDigest}.sqlite`;
  return resolve(claudeHome, SESSION_CLAIM_LOCK_FOLDER_NAME, databaseName);
}

function isSqliteBusy(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const errorCode = (error as { errcode?: unknown }).errcode;
  return typeof errorCode === "number" && (errorCode & 0xff) === 5;
}

function finishQueueTurn(
  databasePath: string,
  queueTurn: Promise<void>,
  resolveQueueTurn: () => void,
): void {
  resolveQueueTurn();
  if (queueTails.get(databasePath) === queueTurn) queueTails.delete(databasePath);
}

interface ClaimMutexAcquisitionState {
  database?: DatabaseSync;
  transactionOpen: boolean;
}

interface ClaimMutexAcquisitionFailure {
  failure: unknown;
  isBusy: boolean;
}

async function openClaimMutexDatabase(
  databasePath: string,
  acquisitionState: ClaimMutexAcquisitionState,
  existingOnly: boolean,
): Promise<DatabaseSync> {
  if (!existingOnly) await mkdir(dirname(databasePath), { recursive: true });
  const sqlite = await import("node:sqlite");
  const database = new sqlite.DatabaseSync(existingOnly ? `${pathToFileURL(databasePath).href}?mode=rw` : databasePath);
  acquisitionState.database = database;
  database.exec("PRAGMA busy_timeout = 0");
  database.exec("BEGIN IMMEDIATE");
  acquisitionState.transactionOpen = true;
  return database;
}

function cleanFailedClaimMutexAcquisition(
  acquisitionState: ClaimMutexAcquisitionState,
  acquisitionError: unknown,
): ClaimMutexAcquisitionFailure {
  const isBusy = isSqliteBusy(acquisitionError);
  let failure: unknown = acquisitionError;
  const database = acquisitionState.database;
  if (database !== undefined && acquisitionState.transactionOpen) {
    try {
      database.exec("ROLLBACK");
    } catch (rollbackError: unknown) {
      failure = new AggregateError(
        [failure, rollbackError],
        "claim mutex acquisition failed and its SQLite transaction could not be rolled back",
      );
    }
  }
  if (database !== undefined) {
    try {
      database.close();
    } catch (closeError: unknown) {
      failure = new AggregateError(
        [failure, closeError],
        "claim mutex acquisition failed and its SQLite connection could not be closed",
      );
    }
  }
  return { failure, isBusy };
}

function createClaimMutexLease(
  databasePath: string,
  queueTurn: Promise<void>,
  resolveQueueTurn: () => void,
  database: DatabaseSync,
): ClaimMutexLease {
  let transactionOpen = true;
  let released = false;
  return {
    release: (): Promise<void> => {
      if (released) return Promise.resolve();
      released = true;
      const releaseErrors: unknown[] = [];
      try {
        if (transactionOpen) {
          database.exec("ROLLBACK");
          transactionOpen = false;
        }
      } catch (rollbackError: unknown) {
        releaseErrors.push(rollbackError);
      }
      try {
        database.close();
      } catch (closeError: unknown) {
        releaseErrors.push(closeError);
      }
      finishQueueTurn(databasePath, queueTurn, resolveQueueTurn);
      return Promise.resolve().then(() => {
        if (releaseErrors.length === 1) throw releaseErrors[0];
        if (releaseErrors.length > 1) {
          throw new AggregateError(releaseErrors, "claim mutex release failed");
        }
      });
    },
  };
}

export async function acquireClaimMutex(
  lockPath: string,
  busyError: ClaimMutexBusyErrorFactory,
  // The observer makes same-process queue ordering testable without timers.
  onQueueTurnStarted?: () => void,
  mode: "queue" | "try" | "try-existing" = "queue",
): Promise<ClaimMutexLease> {
  const databasePath = resolve(lockPath);
  if (mode !== "queue" && queueTails.has(databasePath)) throw busyError(process.pid);
  const precedingTurn = queueTails.get(databasePath) ?? Promise.resolve();
  let resolveQueueTurn!: () => void;
  const queueTurn = new Promise<void>((resolvePromise) => {
    resolveQueueTurn = resolvePromise;
  });
  queueTails.set(databasePath, queueTurn);

  const acquisitionState: ClaimMutexAcquisitionState = { transactionOpen: false };
  let database: DatabaseSync | undefined;
  try {
    await precedingTurn;
    onQueueTurnStarted?.();
    database = await openClaimMutexDatabase(databasePath, acquisitionState, mode === "try-existing");
  } catch (acquisitionError: unknown) {
    const cleanup = cleanFailedClaimMutexAcquisition(acquisitionState, acquisitionError);
    finishQueueTurn(databasePath, queueTurn, resolveQueueTurn);
    if (cleanup.failure === acquisitionError && cleanup.isBusy) {
      throw busyError(undefined);
    }
    throw cleanup.failure;
  }

  return createClaimMutexLease(databasePath, queueTurn, resolveQueueTurn, database);
}
