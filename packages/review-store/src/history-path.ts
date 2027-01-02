import type { ReviewCompany } from "@cairn/contract/review-panel";
import { accessSync, closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { accountCacheFolder } from "@cairn/contract/config";

export interface ReviewHistoryOptions {
  readonly databasePath?: string;
  readonly environment?: Readonly<NodeJS.ProcessEnv>;
  readonly homeDirectory?: string;
  /** Companies the config says must have read every file for a review to count. */
  readonly requiredCompanies?: readonly ReviewCompany[] | undefined;
}

export interface JudgeClock { wallMs: number; elapsedMs: number; bootId: string }

export interface JudgeHistoryOptions extends ReviewHistoryOptions {
  readonly judgeWrites?: boolean;
  readonly judgeClock?: () => JudgeClock;
}

export function resolveReviewStorePath(
  environment: Readonly<NodeJS.ProcessEnv> = process.env,
  homeDirectory = homedir(),
): string {
  return environment.CAIRN_REVIEW_DB ?? join(accountCacheFolder(homeDirectory), "reviews.db");
}

export class ReviewHistoryError extends Error {
  readonly code: "busy" | "invalid-path" | "conflicting-path" | "cold-wal" | "incompatible" | "unreadable" | "invalid-row" | "invalid-use";

  constructor(code: ReviewHistoryError["code"], message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ReviewHistoryError";
    this.code = code;
  }
}

export function translateHistoryBusy(cause: unknown): unknown {
  if (cause instanceof Error && "errcode" in cause && typeof cause.errcode === "number" && (cause.errcode & 0xff) === 5) {
    return new ReviewHistoryError("busy", "Review history lock is busy", { cause });
  }
  return cause;
}

function canonicalPath(path: string): string {
  if (path.trim().length === 0) throw new ReviewHistoryError("invalid-path", "Review history path is blank");
  try {
    return realpathSync(path);
  } catch (cause) {
    const missing = cause instanceof Error && "code" in cause && (cause.code === "ENOENT" || cause.code === "ENOTDIR");
    throw new ReviewHistoryError(missing ? "invalid-path" : "unreadable", "Review history path cannot be resolved", { cause });
  }
}

export function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

export function inspectReviewHistory(options: ReviewHistoryOptions) {
  const environment = options.environment ?? process.env;
  const path = canonicalPath(options.databasePath ?? resolveReviewStorePath(environment, options.homeDirectory));
  if (options.databasePath !== undefined && environment.CAIRN_REVIEW_DB !== undefined &&
      canonicalPath(environment.CAIRN_REVIEW_DB) !== path) {
    throw new ReviewHistoryError("conflicting-path", "Review history paths identify different files");
  }

  const identity = statSync(path, { bigint: true });
  if (!identity.isFile()) throw new ReviewHistoryError("invalid-path", "Review history is not a regular file");

  const header = Buffer.alloc(100);
  const file = openSync(path, "r");
  try {
    if (!sameFile(identity, fstatSync(file, { bigint: true }))) {
      throw new ReviewHistoryError("invalid-path", "Review history file changed during open");
    }
    if (readSync(file, header, 0, header.length, 0) !== header.length ||
        header.toString("ascii", 0, 16) !== "SQLite format 3\0") {
      throw new ReviewHistoryError("incompatible", "Review history is not a SQLite database");
    }
  } finally {
    closeSync(file);
  }

  if (header[18] === 2 || header[19] === 2) requireWalSidecars(path);
  return { path, identity };
}

export function requireWritableHistory(path: string, mode = statSync(path).mode): void {
  if ((mode & 0o222) === 0) throw new ReviewHistoryError("unreadable", "Review history file is not writable");
  accessSync(path, constants.W_OK);
}

function requireWalSidecars(path: string): void {
  const hasWal = statSync(`${path}-wal`, { throwIfNoEntry: false })?.isFile();
  const hasSharedMemory = statSync(`${path}-shm`, { throwIfNoEntry: false })?.isFile();
  if (!hasWal || !hasSharedMemory) {
    throw new ReviewHistoryError("cold-wal", "Review history WAL sidecars are missing");
  }
}
