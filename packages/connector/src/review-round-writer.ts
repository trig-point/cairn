import { createHash } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseReviewRoundReceipt, receiptTuple, reviewRoundObject, validReviewRoundAnswer, type ReviewRoundCheckpointRequest, type ReviewRoundReceipt, type ReviewRoundWrite, type ReviewRoundWriteResult } from "@cairn/contract";
import { SYSTEM_DURABLE_WRITE_OPERATIONS, writeFileWithRenameProof, type DurableWriteOperations } from "./durable-write.ts";
import { absentPathIdentity, reviewRoundTokenHome, validLocalDirectoryPath } from "@cairn/contract/config";
import { reviewRoundDestination, reviewRoundDirectory } from "./review-round-destination.ts";

export function reviewRoundBasename(repository: string, pr: number): string {
  return createHash("sha256").update(JSON.stringify([repository.toLowerCase(), pr])).digest("hex") + ".json";
}

function readReceipt(path: string, expected: Pick<ReviewRoundReceipt, "repository" | "pr">, uid: number): ReviewRoundReceipt | number | undefined {
  let descriptor: number;
  try {
    const metadata = lstatSync(path);
    if (!metadata.isFile()) throw new Error("Unsafe receipt");
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const metadata = fstatSync(descriptor);
    if (!metadata.isFile() || metadata.uid !== uid || (metadata.mode & 0o422) !== 0o400 || metadata.size > 4096) throw new Error("Unsafe receipt");
    const record = reviewRoundObject(JSON.parse(readFileSync(descriptor, "utf8")));
    const receipt = parseReviewRoundReceipt(record?.reviewRound);
    if (record !== undefined && receipt !== undefined && Object.keys(record).length === 1 && (metadata.mode & 0o077) === 0
      && receipt.repository === expected.repository && receipt.pr === expected.pr) return receipt;
    if (record !== undefined && Object.keys(record).length === 3 && record.prRepository === expected.repository && record.pr === expected.pr
      && typeof record.approvedAt === "string") {
      const time = Date.parse(record.approvedAt);
      if (Number.isFinite(time)) return time;
    }
    throw new Error("Conflicting receipt");
  } finally {
    closeSync(descriptor);
  }
}

function sameReceipt(existing: ReviewRoundReceipt | number | undefined, expected: ReviewRoundReceipt): boolean {
  return typeof existing === "object" && JSON.stringify(existing) === JSON.stringify(expected);
}

function mayReplace(existing: ReviewRoundReceipt | number | undefined, receipt: ReviewRoundReceipt): boolean {
  if (existing === undefined) return true;
  if (typeof existing === "number") return receipt.answeredAt > existing;
  if (existing.askId === receipt.askId || existing.round === receipt.round) return false;
  const previous = receiptTuple(existing);
  const next = receiptTuple(receipt);
  const firstDifference = next.findIndex((value, index) => value !== previous[index]);
  return firstDifference !== -1 && next[firstDifference]! > previous[firstDifference]!;
}

function hasSafeAncestry(directory: string, uid: number): boolean {
  const parent = dirname(directory);
  if (parent !== directory && !hasSafeAncestry(parent, uid)) return false;
  try {
    const metadata = lstatSync(directory);
    return metadata.isDirectory() && (metadata.uid === uid || metadata.uid === 0) && (metadata.mode & 0o022) === 0;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

function prepareDirectory(path: string, directory: string, uid: number): boolean {
  try {
    if (absentPathIdentity(path) !== directory || !hasSafeAncestry(dirname(directory), uid)) return false;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const handle = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const current = fstatSync(handle);
      if (!current.isDirectory() || current.uid !== uid || (current.mode & 0o022) !== 0) return false;
      if ((current.mode & 0o7777) !== 0o700) fchmodSync(handle, 0o700);
      const verified = lstatSync(directory);
      // eslint-disable-next-line cairn/no-rounded-ino -- POSIX-only path (O_DIRECTORY | O_NOFOLLOW; win32 returns undefined).
      return verified.isDirectory() && verified.uid === uid && verified.ino === current.ino && verified.dev === current.dev
        && (verified.mode & 0o7777) === 0o700 && absentPathIdentity(path) === directory;
    } finally {
      closeSync(handle);
    }
  } catch {
    return false;
  }
}

function resolveWritableDestination(path: string, platform: NodeJS.Platform) {
  try { return reviewRoundDestination(path, platform); }
  catch { return undefined; }
}

function resolveTokenHome(directory: string, home: string): string | undefined {
  try { return reviewRoundTokenHome(directory, home); }
  catch { return undefined; }
}

function prepareTokenDirectory(path: string, directory: string, uid: number, home: string): string[] {
  const canonicalHome = resolveTokenHome(directory, home);
  if (canonicalHome === undefined || !prepareDirectory(path, directory, uid)) return [];
  return tokenDirectoryChain(directory, canonicalHome);
}

function tokenDirectoryChain(directory: string, home: string): string[] {
  const chain = [directory];
  while (chain.at(-1) !== home) chain.push(dirname(chain.at(-1)!));
  return chain;
}

function failedDirectorySync(chain: readonly string[], operations: DurableWriteOperations): number | undefined {
  for (const [level, path] of chain.entries()) {
    try { operations.syncDirectory(path); }
    catch { return level; }
  }
  return undefined;
}

export function inspectReviewRoundReceipt(path: string, home: string, request: ReviewRoundCheckpointRequest): "saved" | "absent" | undefined {
  const expected = request.receipt;
  try {
    const local = reviewRoundDestination(path);
    if (expected === undefined || local.kind !== "resolved" || local.digest !== expected.destinationDigest) return undefined;
    const canonicalHome = reviewRoundTokenHome(local.directory, home);
    if (canonicalHome === undefined || !hasSafeAncestry(local.directory, local.uid)) return undefined;
    const file = join(local.directory, reviewRoundBasename(request.repository, request.pr));
    const receipt = readReceipt(file, request, local.uid);
    if (receipt === undefined || (typeof receipt === "object" && receipt.round !== expected.round)) return "absent";
    const original = { version: 1 as const, repository: request.repository, pr: request.pr,
      round: expected.round, checkpoint: expected.checkpoint, askId: expected.askId, answeredAt: expected.answeredAt };
    if (!sameReceipt(receipt, original)) return undefined;
    const chain = tokenDirectoryChain(local.directory, canonicalHome);
    return failedDirectorySync(chain, SYSTEM_DURABLE_WRITE_OPERATIONS) === undefined ? "saved" : undefined;
  } catch {
    return undefined;
  }
}

export function reviewRoundWriter(path: string, operations: DurableWriteOperations = SYSTEM_DURABLE_WRITE_OPERATIONS, platform = process.platform, home = homedir()) {
  return ({ destination, receipt: supplied }: ReviewRoundWrite, admittedTime: () => number): ReviewRoundWriteResult => {
    if (!validLocalDirectoryPath(path)) return { state: "not-saved", reason: "check-token-directory-config" };
    let mayHaveWritten = false;
    try {
      const receipt = parseReviewRoundReceipt(supplied);
      const local = resolveWritableDestination(path, platform);
      if (local === undefined) return { state: "not-saved", reason: "use-owned-private-token-directory" };
      if (local.kind === "refused") return { state: "not-saved" };
      const { directory, digest, uid } = local;
      if (destination !== digest || receipt === undefined || receipt.round < 2 || !validReviewRoundAnswer(receipt, admittedTime())) return { state: "not-saved" };
      const file = join(directory, reviewRoundBasename(receipt.repository, receipt.pr));

      // Keep comparison, replacement and readback in one synchronous turn of the connector.
      const chain = prepareTokenDirectory(path, directory, uid, home);
      if (chain.length === 0) return { state: "not-saved", reason: "use-owned-private-token-directory" };
      const existing = readReceipt(file, receipt, uid);
      const exact = sameReceipt(existing, receipt);
      if (!exact && !mayReplace(existing, receipt)) return { state: "not-saved" };
      const directoryLevel = failedDirectorySync(chain, operations);
      if (directoryLevel !== undefined) return { state: exact ? "unconfirmed" : "not-saved", reason: "sync-token-directory", directoryLevel };
      if (!exact) {
        const result = writeFileWithRenameProof(file, JSON.stringify({ reviewRound: receipt }) + "\n", 0o600, operations);
        if (!result.written) return { state: result.renamed ? "unconfirmed" : "not-saved" };
      }
      mayHaveWritten = true;
      return { state: sameReceipt(readReceipt(file, receipt, uid), receipt) ? "saved" : "unconfirmed" };
    } catch {
      return { state: mayHaveWritten ? "unconfirmed" : "not-saved" };
    }
  };
}

export function configuredReviewRoundWriter(directory: string | undefined, environment: NodeJS.ProcessEnv) {
  if (process.platform === "win32") return undefined;
  return Object.assign((payload: ReviewRoundWrite, now: () => number) => {
    const home = environment.HOME || homedir();
    return reviewRoundWriter(directory ?? reviewRoundDirectory(environment, home), undefined, process.platform, home)(payload, now);
  }, {
    available: () => {
      const home = environment.HOME || homedir();
      const path = directory ?? reviewRoundDirectory(environment, home);
      const local = resolveWritableDestination(path, process.platform);
      return local?.kind === "resolved" && prepareTokenDirectory(path, local.directory, local.uid, home).length !== 0;
    },
  });
}
