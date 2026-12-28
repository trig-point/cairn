import { createHash, randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rmdir,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { SESSION_CLAIM_LOCK_FOLDER_NAME, SESSION_MOVE_JOURNAL_FOLDER_NAME, SESSION_MOVE_STAGING_FOLDER_NAME } from "@cairn/contract/config";
import {
  acquireClaimMutex,
  claimMutexDatabasePath,
  type ClaimMutexLease,
} from "./claim-mutex.ts";

export const BUNDLE_MANIFEST_FILE_NAME = "manifest.json";
export const BUNDLE_RECEIPT_FILE_NAME = "receipt.json";
export const BUNDLE_PAYLOAD_DIRECTORY_NAME = "payload";
export const BUNDLE_VERSION = 1 as const;
export const TRANSFER_RECEIPT_VERSION = 1 as const;
export const TOMBSTONE_MARKER_KIND = "cairn-session-moved" as const;
export const TOMBSTONE_SUFFIX = ".moved";
export const TOMBSTONE_MARKER_FILE_SUFFIX = ".moved.json";
export const TOMBSTONE_JOURNAL_DIRECTORY_NAME = SESSION_MOVE_JOURNAL_FOLDER_NAME;
export const TOMBSTONE_JOURNAL_FILE_SUFFIX = ".commit.json";
export const TOMBSTONE_JOURNAL_VERSION = 2 as const;
const LEGACY_TOMBSTONE_JOURNAL_VERSION = 1;
const COMMIT_JOURNAL_PROGRESS_PREFIX = ".progress-";
export const HISTORY_INDEX_FILE_NAME = "history.jsonl";
export const HEADLESS_RESUME_MAX_BYTES = 1_048_576;
export const PORTABLE_CLAUDE_HOME = "/__cairn_bundle__/claude-home";
export const PORTABLE_PROJECT_CWD = "/__cairn_bundle__/project-cwd";
export const PORTABLE_PROJECT_SLUG = "__PROJECT_SLUG__";

const MANIFEST_DIGEST_PLACEHOLDER = "0".repeat(64);
const STAGING_OWNER_FILE_NAME = ".owner.json";
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/u;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const EXCLUDED_DIRECTORY_NAMES = new Set([
  SESSION_CLAIM_LOCK_FOLDER_NAME,
  "shell-snapshot",
  "shell-snapshots",
  "shell_snapshot",
  "shell_snapshots",
  "session-env",
  "session-environment",
  "session_env",
  "session_environment",
]);
const EXCLUDED_FILE_NAMES = new Set([
  "environment.json",
  "environment.jsonl",
  "session-env.json",
  "session-environment.json",
  "session_env.json",
  "session_environment.json",
]);

export interface PathReplacement {
  readonly from: string;
  readonly to: string;
}

export type RewritePlan = readonly PathReplacement[];

export interface RewriteResult {
  readonly text: string;
  readonly count: number;
}

interface CompiledPathReplacement<TPathValue extends string | Buffer> {
  readonly from: TPathValue;
  readonly to: TPathValue;
  readonly jsonEscapedTo: TPathValue;
  readonly jsonEscapedSlashTo: TPathValue;
  readonly sourceEncoding: "raw" | "json-slash" | "json-backslash";
}

interface JsonStringState {
  enabled: boolean;
  insideString: boolean;
  escapedCharacter: boolean;
}

export interface ByteRewriteResult {
  readonly content: Buffer;
  readonly count: number;
}

export interface HashableFile {
  readonly path: string;
  readonly content: string | Uint8Array;
}

export interface ManifestFile {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface MovementManifest {
  readonly version: typeof BUNDLE_VERSION;
  readonly sessionId: string;
  readonly sourceClaudeHome: string;
  readonly sourceProjectCwd: string;
  readonly sourceProjectSlug: string;
  readonly model: string;
  readonly files: readonly ManifestFile[];
  readonly excludedPaths: readonly string[];
  readonly rewriteCount: number;
  readonly bundleBytes: number;
  readonly headlessResumeMaxBytes: number;
  readonly manifestSha256: string;
}

export interface TransferReceipt {
  readonly version: typeof TRANSFER_RECEIPT_VERSION;
  readonly sessionId: string;
  readonly targetClaudeHome: string;
  readonly targetProjectCwd: string;
  readonly resumeCommand: string;
  readonly verificationDigest: string;
  readonly timestamp: string;
}

export interface TombstoneMarker {
  readonly kind: typeof TOMBSTONE_MARKER_KIND;
  readonly sessionId: string;
  readonly targetClaudeHome: string;
  readonly targetProjectCwd: string;
  readonly resumeCommand: string;
  readonly verificationDigest: string;
  readonly timestamp: string;
}

export interface VerificationMismatch {
  readonly path: string;
  readonly kind: "missing" | "unexpected" | "hash" | "bytes";
  readonly expected?: string;
  readonly actual?: string;
}

export interface VerificationResult {
  readonly ok: boolean;
  readonly filesChecked: number;
  readonly mismatches: readonly VerificationMismatch[];
}

export interface PathRewriteRoots {
  readonly sourceClaudeHome: string;
  readonly sourceProjectCwd: string;
  readonly targetClaudeHome: string;
  readonly targetProjectCwd: string;
}

function isSameOrDescendantPath(parentPath: string, childPath: string): boolean {
  const relativeChildPath = relative(resolve(parentPath), resolve(childPath));
  return (
    relativeChildPath === "" ||
    (relativeChildPath !== ".." &&
      !relativeChildPath.startsWith(`..${sep}`) &&
      !isAbsolute(relativeChildPath))
  );
}

function assertNonOverlappingRoots(roots: PathRewriteRoots): void {
  const rootPairs = [
    {
      label: "Claude home",
      sourcePath: roots.sourceClaudeHome,
      targetPath: roots.targetClaudeHome,
    },
    {
      label: "project cwd",
      sourcePath: roots.sourceProjectCwd,
      targetPath: roots.targetProjectCwd,
    },
  ];
  for (const rootPair of rootPairs) {
    if (
      isSameOrDescendantPath(rootPair.sourcePath, rootPair.targetPath) ||
      isSameOrDescendantPath(rootPair.targetPath, rootPair.sourcePath)
    ) {
      throw new InvalidArgumentError(
        `source and target ${rootPair.label} paths must not overlap: ${rootPair.sourcePath} and ${rootPair.targetPath}`,
      );
    }
  }
}

export interface ExportOptions {
  readonly sessionId: string;
  readonly claudeHome: string;
  readonly projectCwd: string;
  readonly out: string;
  readonly writeBundleFile?: BundleFileWriter;
}

export interface ExportResult {
  readonly bundlePath: string;
  readonly manifest: MovementManifest;
  readonly rewriteCount: number;
  readonly bundleBytes: number;
}

export interface ImportOptions {
  readonly bundle: string;
  readonly claudeHome: string;
  readonly projectCwd: string;
  readonly writeReceiptFile?: BundleFileWriter;
  readonly writeStagedFile?: StagedFileWriter;
  readonly beforePublishFile?: BeforePublishFile;
  readonly createDirectory?: DirectoryCreator;
  readonly renameStagingRoot?: StagingRootRenamer;
  readonly beforeReclaimStaleStagingRoot?: StaleStagingRootReclaimHook;
}

export interface ImportResult {
  readonly manifest: MovementManifest;
  readonly targetClaudeHome: string;
  readonly targetProjectCwd: string;
  readonly rewriteCount: number;
  readonly bundleBytes: number;
  readonly headlessResumeExpected: boolean;
  readonly resumeCommand: string;
  readonly filesChecked: number;
  readonly receipt: TransferReceipt;
  readonly receiptPath: string;
  readonly claimReleaseDeferred: boolean;
}

export interface CommitOptions {
  readonly bundle: string;
  readonly claudeHome: string;
  readonly renameSourcePath?: SourcePathRenamer;
  readonly writeMarkerFile?: CommitFileWriter;
  readonly writeRegistryFile?: CommitFileWriter;
  readonly afterCommitStep?: CommitStepHook;
  readonly onReceiptVerified?: ReceiptObserver;
  readonly scheduleClaimReleaseRetry?: CommitClaimRetryScheduler;
}

export interface CommitResult {
  readonly sessionId: string;
  readonly targetClaudeHome: string;
  readonly targetProjectCwd: string;
  readonly markerPath: string;
  readonly tombstonedPaths: readonly string[];
  readonly repointedRegistryPaths: readonly string[];
  readonly claimReleaseDeferred: boolean;
  readonly journalCleanupFailures: readonly string[];
}

export interface CommitStep {
  readonly id: string;
  readonly kind: "rename" | "marker" | "registry";
  readonly path: string;
}

export type StagedFileWriter = (pathValue: string, content: Uint8Array) => Promise<void>;

export type BundleFileWriter = (pathValue: string, content: Uint8Array) => Promise<void>;

export type BeforePublishFile = (targetPath: string, publishIndex: number) => Promise<void>;

export type DirectoryCreator = (directoryPath: string) => Promise<void>;

export type StagingRootRenamer = (sourcePath: string, targetPath: string) => Promise<void>;

export type StaleStagingRootReclaimHook = (stagingRootPath: string) => Promise<void>;

export type SourcePathRenamer = (sourcePath: string, targetPath: string) => Promise<void>;

export type CommitFileWriter = (pathValue: string, content: Uint8Array) => Promise<void>;

export type CommitStepHook = (step: CommitStep) => Promise<void> | void;

export type ReceiptObserver = (receipt: TransferReceipt) => Promise<void> | void;

export class MovementError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "MovementError";
  }
}

export class InvalidArgumentError extends MovementError {
  public constructor(message: string) {
    super(message);
    this.name = "InvalidArgumentError";
  }
}

export class SessionLayoutError extends MovementError {
  public constructor(message: string) {
    super(message);
    this.name = "SessionLayoutError";
  }
}

export class ModelStampMissingError extends MovementError {
  public constructor(transcriptPath: string) {
    super(`Session transcript has no per-message model stamp: ${transcriptPath}`);
    this.name = "ModelStampMissingError";
  }
}

export class TargetProjectCwdMissingError extends MovementError {
  public constructor(projectCwd: string) {
    super(`Target project cwd does not exist: ${projectCwd}`);
    this.name = "TargetProjectCwdMissingError";
  }
}

export class SessionAlreadyExistsError extends MovementError {
  public constructor(sessionId: string, targetPath: string, holderPid?: number | null) {
    const holderDetail = holderPid === undefined
      ? ""
      : `; lock holder pid ${holderPid ?? "unavailable"}`;
    super(`Session ${sessionId} already exists at target: ${targetPath}${holderDetail}`);
    this.name = "SessionAlreadyExistsError";
  }
}

export class BundleManifestMissingError extends MovementError {
  public constructor(manifestPath: string) {
    super(`Bundle manifest is missing: ${manifestPath}`);
    this.name = "BundleManifestMissingError";
  }
}

export class BundleManifestMalformedError extends MovementError {
  public constructor(manifestPath: string, reason: string) {
    super(`Bundle manifest is malformed: ${manifestPath} (${reason})`);
    this.name = "BundleManifestMalformedError";
  }
}

export class BundleVerificationError extends MovementError {
  public constructor(message: string) {
    super(message);
    this.name = "BundleVerificationError";
  }
}

export class BundleOutputError extends MovementError {
  public constructor(message: string) {
    super(message);
    this.name = "BundleOutputError";
  }
}

export class TransferReceiptMissingError extends MovementError {
  public constructor(receiptPath: string) {
    super(`Transfer receipt is missing: ${receiptPath}`);
    this.name = "TransferReceiptMissingError";
  }
}

export class TransferReceiptMalformedError extends MovementError {
  public constructor(receiptPath: string, reason: string) {
    super(`Transfer receipt is malformed: ${receiptPath} (${reason})`);
    this.name = "TransferReceiptMalformedError";
  }
}

export class TransferReceiptMismatchError extends MovementError {
  public constructor(receiptPath: string, reason: string) {
    super(`Transfer receipt does not match the bundle: ${receiptPath} (${reason})`);
    this.name = "TransferReceiptMismatchError";
  }
}

export class TransferReceiptAlreadyExistsError extends MovementError {
  public constructor(receiptPath: string) {
    super(`Transfer receipt already exists: ${receiptPath}`);
    this.name = "TransferReceiptAlreadyExistsError";
  }
}

export class SessionAlreadyTombstonedError extends MovementError {
  readonly claimReleaseDeferred: boolean;

  public constructor(sessionId: string, pathValue: string, claimReleaseDeferred = false) {
    super(`Session ${sessionId} is already tombstoned at source path: ${pathValue}`);
    this.name = "SessionAlreadyTombstonedError";
    this.claimReleaseDeferred = claimReleaseDeferred;
  }
}

export class SourceRegistryError extends MovementError {
  public constructor(pathValue: string, reason: string) {
    super(`Source registry cannot be safely repointed: ${pathValue} (${reason})`);
    this.name = "SourceRegistryError";
  }
}

export class CommitInterruptedError extends MovementError {
  public constructor(stepId: string) {
    super(`Commit interrupted after step: ${stepId}`);
    this.name = "CommitInterruptedError";
  }
}

export class CommitJournalMalformedError extends MovementError {
  public constructor(journalPath: string, reason: string) {
    super(`Commit journal is malformed: ${journalPath} (${reason})`);
    this.name = "CommitJournalMalformedError";
  }
}

export class CommitRecoveryError extends MovementError {
  public constructor(message: string) {
    super(message);
    this.name = "CommitRecoveryError";
  }
}

export class CommitInProgressError extends MovementError {
  public constructor(sessionId: string, journalPath: string, holderPid?: number | null) {
    const holderDetail = holderPid === undefined
      ? ""
      : `; lock holder pid ${holderPid ?? "unavailable"}`;
    super(`Commit is already in progress for session ${sessionId}: ${journalPath}${holderDetail}`);
    this.name = "CommitInProgressError";
  }
}

export class CommitCleanupContentionError extends MovementError {
  public constructor(paths: readonly string[]) {
    super(`Retry after releasing journal checkpoints: ${paths.join(", ")}`);
    this.name = "CommitCleanupContentionError";
  }
}

export class TombstoneMarkerMalformedError extends MovementError {
  public constructor(markerPath: string, reason: string) {
    super(`Tombstone marker is malformed: ${markerPath} (${reason})`);
    this.name = "TombstoneMarkerMalformedError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeIntegerValue(value: unknown): value is number {
  return Number.isSafeInteger(value);
}

function errorCode(error: unknown): string | undefined {
  if (!isRecord(error)) {
    return undefined;
  }
  const codeValue = error.code;
  return typeof codeValue === "string" ? codeValue : undefined;
}

function isProcessAlive(processId: number): boolean {
  try {
    process.kill(processId, 0);
    return true;
  } catch (error: unknown) {
    return errorCode(error) !== "ESRCH";
  }
}

interface StagingOwner {
  readonly pid: number;
  readonly startedAt: string;
}

function parseStagingOwner(serializedOwner: string): StagingOwner | undefined {
  let parsedOwner: unknown;
  try {
    parsedOwner = JSON.parse(serializedOwner);
  } catch {
    return undefined;
  }
  if (!isRecord(parsedOwner)) {
    return undefined;
  }
  const ownerPid = parsedOwner.pid;
  const ownerStartedAt = parsedOwner.startedAt;
  if (
    !isSafeIntegerValue(ownerPid) ||
    ownerPid <= 0 ||
    typeof ownerStartedAt !== "string" ||
    ownerStartedAt.length === 0
  ) {
    return undefined;
  }
  return { pid: ownerPid, startedAt: ownerStartedAt };
}

interface StagingOwnerObservation {
  readonly owner: StagingOwner | undefined;
}

interface ClaimedStagingRoot {
  readonly ownerPath: string;
  readonly claimReleaseDeferred: boolean;
}

async function readStagingOwner(ownerPath: string): Promise<StagingOwnerObservation | undefined> {
  try {
    const serializedOwner = await readFile(ownerPath);
    return {
      owner: parseStagingOwner(serializedOwner.toString("utf8")),
    };
  } catch (error: unknown) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") {
      return undefined;
    }
    throw error;
  }
}

async function pathExists(pathValue: string): Promise<boolean> {
  try {
    await lstat(pathValue);
    return true;
  } catch (error: unknown) {
    if (errorCode(error) === "ENOENT") {
      return false;
    }
    throw error;
  }
}

async function requireDirectory(pathValue: string, message: string): Promise<void> {
  let pathStats: Awaited<ReturnType<typeof lstat>>;
  try {
    pathStats = await lstat(pathValue);
  } catch (error: unknown) {
    if (errorCode(error) === "ENOENT") {
      throw new SessionLayoutError(`${message}: ${pathValue}`);
    }
    throw error;
  }
  if (!pathStats.isDirectory()) {
    throw new SessionLayoutError(`${message}: ${pathValue}`);
  }
}

async function requireProjectDirectory(pathValue: string): Promise<void> {
  try {
    const pathStats = await stat(pathValue);
    if (!pathStats.isDirectory()) {
      throw new TargetProjectCwdMissingError(pathValue);
    }
  } catch (error: unknown) {
    if (error instanceof TargetProjectCwdMissingError) {
      throw error;
    }
    if (errorCode(error) === "ENOENT") {
      throw new TargetProjectCwdMissingError(pathValue);
    }
    throw error;
  }
}

function assertAbsolutePath(pathValue: string, label: string): string {
  const absolutePath = resolve(pathValue);
  if (!isAbsolute(absolutePath)) {
    throw new InvalidArgumentError(`${label} must be an absolute path: ${pathValue}`);
  }
  return absolutePath;
}

export function slug(projectCwd: string): string {
  const absolutePath = assertAbsolutePath(projectCwd, "project cwd");
  return absolutePath.replace(/[^A-Za-z0-9]/gu, "-");
}

function directoryPathDepth(directoryPath: string): number {
  return directoryPath.split(/[\\/]/u).filter((pathSegment) => pathSegment.length > 0).length;
}

function assertSessionId(sessionId: string): void {
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new InvalidArgumentError(
      `session id must contain only letters, numbers, hyphens, and underscores: ${sessionId}`,
    );
  }
}

function normalizeRewritePlan(
  replacementsOrFrom: RewritePlan | string,
  toPath?: string,
): RewritePlan {
  if (typeof replacementsOrFrom === "string") {
    if (toPath === undefined) {
      throw new InvalidArgumentError("path rewrite requires a destination path");
    }
    return [{ from: replacementsOrFrom, to: toPath }];
  }
  if (toPath !== undefined) {
    throw new InvalidArgumentError("path rewrite received an unexpected third argument");
  }
  return replacementsOrFrom;
}

function isPathBoundary(character: string | undefined): boolean {
  return (
    character === undefined ||
    (character.charCodeAt(0) <= 0x7f && !/[A-Za-z0-9_-]/u.test(character))
  );
}

function escapeJsonBackslashes(pathValue: string): string {
  return pathValue.replaceAll("\\", "\\\\");
}

function parsesJsonValue(text: string): boolean {
  if (text.trim().length === 0) {
    return false;
  }
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function splitRewriteSegments(
  text: string,
  jsonEscapingNeeded: boolean,
): readonly { readonly text: string; readonly jsonEscapingEnabled: boolean }[] {
  if (!jsonEscapingNeeded) {
    return [{ text, jsonEscapingEnabled: false }];
  }
  if (parsesJsonValue(text)) {
    return [{ text, jsonEscapingEnabled: true }];
  }

  const lineParts = text.split(/(\r\n|\n)/u);
  if (lineParts.length === 1) {
    return [{ text, jsonEscapingEnabled: false }];
  }
  return lineParts.map((linePart, partIndex) => ({
    text: linePart,
    jsonEscapingEnabled: partIndex % 2 === 0 && parsesJsonValue(linePart),
  }));
}

function advanceJsonStringState(character: string, state: JsonStringState): void {
  if (!state.enabled) {
    return;
  }
  if (state.escapedCharacter) {
    state.escapedCharacter = false;
    return;
  }
  if (state.insideString && character === "\\") {
    state.escapedCharacter = true;
    return;
  }
  if (character === '"') {
    state.insideString = !state.insideString;
  }
}

function advanceJsonStringStateForByte(byteValue: number, state: JsonStringState): void {
  if (!state.enabled) {
    return;
  }
  if (state.escapedCharacter) {
    state.escapedCharacter = false;
    return;
  }
  if (state.insideString && byteValue === 0x5c) {
    state.escapedCharacter = true;
    return;
  }
  if (byteValue === 0x22) {
    state.insideString = !state.insideString;
  }
}

function compileRewritePlan(
  replacements: RewritePlan,
): readonly CompiledPathReplacement<string>[] {
  const compiledReplacements: CompiledPathReplacement<string>[] = [];
  for (const replacement of replacements) {
    if (replacement.from.length === 0 || replacement.to.length === 0) {
      throw new InvalidArgumentError("path rewrite segments must not be empty");
    }
    compiledReplacements.push({
      ...replacement,
      jsonEscapedTo: escapeJsonBackslashes(replacement.to),
      jsonEscapedSlashTo: escapeJsonBackslashes(replacement.to).replaceAll("/", "\\/"),
      sourceEncoding: "raw",
    });
    const escapedFrom = replacement.from.replaceAll("/", "\\/");
    const escapedTo = replacement.to.replaceAll("/", "\\/");
    if (escapedFrom !== replacement.from) {
      compiledReplacements.push({
        from: escapedFrom,
        to: escapedTo,
        jsonEscapedTo: escapeJsonBackslashes(replacement.to),
        jsonEscapedSlashTo: escapeJsonBackslashes(replacement.to).replaceAll("/", "\\/"),
        sourceEncoding: "json-slash",
      });
    }
    const jsonEscapedFrom = replacement.from.replaceAll("\\", "\\\\");
    if (jsonEscapedFrom !== replacement.from) {
      const jsonEscapedTo = escapeJsonBackslashes(replacement.to);
      compiledReplacements.push({
        from: jsonEscapedFrom,
        to: jsonEscapedTo,
        jsonEscapedTo,
        jsonEscapedSlashTo: jsonEscapedTo.replaceAll("/", "\\/"),
        sourceEncoding: "json-backslash",
      });
    }
  }
  return [...compiledReplacements].sort((leftReplacement, rightReplacement) => {
    return rightReplacement.from.length - leftReplacement.from.length;
  });
}

function selectReplacementTarget<TPathValue extends string | Buffer>(
  replacement: CompiledPathReplacement<TPathValue>,
  jsonStringState: JsonStringState,
): TPathValue {
  if (replacement.sourceEncoding === "json-backslash") {
    return replacement.to;
  }
  if (replacement.sourceEncoding === "json-slash" && jsonStringState.insideString) {
    return replacement.jsonEscapedSlashTo;
  }
  if (jsonStringState.insideString) {
    return replacement.jsonEscapedTo;
  }
  return replacement.to;
}

function applyTextReplacementSegment(
  text: string,
  compiledReplacements: readonly CompiledPathReplacement<string>[],
  jsonEscapingEnabled: boolean,
): RewriteResult {
  const jsonStringState: JsonStringState = {
    enabled: jsonEscapingEnabled,
    insideString: false,
    escapedCharacter: false,
  };
  const outputParts: string[] = [];
  let replacementCount = 0;
  let textIndex = 0;

  while (textIndex < text.length) {
    const matchingReplacement = compiledReplacements.find((replacement) => {
      if (!text.startsWith(replacement.from, textIndex)) {
        return false;
      }
      const previousCharacter = text[textIndex - 1];
      const followingCharacter = text[textIndex + replacement.from.length];
      return isPathBoundary(previousCharacter) && isPathBoundary(followingCharacter);
    });

    if (matchingReplacement === undefined) {
      const outputCharacter = text[textIndex] ?? "";
      outputParts.push(outputCharacter);
      advanceJsonStringState(outputCharacter, jsonStringState);
      textIndex += 1;
      continue;
    }

    const outputText = selectReplacementTarget(matchingReplacement, jsonStringState);
    outputParts.push(outputText);
    for (const outputCharacter of outputText) {
      advanceJsonStringState(outputCharacter, jsonStringState);
    }
    replacementCount += 1;
    textIndex += matchingReplacement.from.length;
  }

  return { text: outputParts.join(""), count: replacementCount };
}

function applyTextReplacements(
  text: string,
  replacements: RewritePlan,
): RewriteResult {
  const compiledReplacements = compileRewritePlan(replacements);
  const jsonEscapingNeeded = compiledReplacements.some(
    (replacement) => replacement.to !== replacement.jsonEscapedTo,
  );
  let replacementCount = 0;
  const outputParts = splitRewriteSegments(text, jsonEscapingNeeded).map((segment) => {
    const segmentResult = applyTextReplacementSegment(
      segment.text,
      compiledReplacements,
      segment.jsonEscapingEnabled,
    );
    replacementCount += segmentResult.count;
    return segmentResult.text;
  });
  return { text: outputParts.join(""), count: replacementCount };
}

function isBytePathBoundary(byteValue: number | undefined): boolean {
  return (
    byteValue === undefined ||
    (byteValue <= 0x7f &&
      !(
        (byteValue >= 48 && byteValue <= 57) ||
        (byteValue >= 65 && byteValue <= 90) ||
        (byteValue >= 97 && byteValue <= 122) ||
        byteValue === 45 ||
        byteValue === 95
      ))
  );
}

function applyByteReplacementSegment(
  inputBuffer: Buffer,
  compiledReplacements: readonly CompiledPathReplacement<Buffer>[],
  jsonEscapingEnabled: boolean,
): ByteRewriteResult {
  const outputParts: Buffer[] = [];
  let replacementCount = 0;
  let byteIndex = 0;
  const jsonStringState: JsonStringState = {
    enabled: jsonEscapingEnabled,
    insideString: false,
    escapedCharacter: false,
  };

  while (byteIndex < inputBuffer.length) {
    const matchingReplacement = compiledReplacements.find((replacement) => {
      const replacementEnd = byteIndex + replacement.from.length;
      if (replacementEnd > inputBuffer.length) {
        return false;
      }
      if (!inputBuffer.subarray(byteIndex, replacementEnd).equals(replacement.from)) {
        return false;
      }
      return (
        isBytePathBoundary(inputBuffer[byteIndex - 1]) &&
        isBytePathBoundary(inputBuffer[replacementEnd])
      );
    });

    if (matchingReplacement === undefined) {
      const outputByte = inputBuffer.subarray(byteIndex, byteIndex + 1);
      outputParts.push(outputByte);
      advanceJsonStringStateForByte(outputByte[0] ?? 0, jsonStringState);
      byteIndex += 1;
      continue;
    }

    const outputBytes = selectReplacementTarget(matchingReplacement, jsonStringState);
    outputParts.push(outputBytes);
    for (const outputByte of outputBytes) {
      advanceJsonStringStateForByte(outputByte, jsonStringState);
    }
    replacementCount += 1;
    byteIndex += matchingReplacement.from.length;
  }

  return { content: Buffer.concat(outputParts), count: replacementCount };
}

function applyByteReplacements(
  content: Uint8Array,
  replacements: RewritePlan,
): ByteRewriteResult {
  const compiledReplacements: readonly CompiledPathReplacement<Buffer>[] =
    compileRewritePlan(replacements).map((replacement) => ({
      from: Buffer.from(replacement.from, "utf8"),
      to: Buffer.from(replacement.to, "utf8"),
      jsonEscapedTo: Buffer.from(replacement.jsonEscapedTo, "utf8"),
      jsonEscapedSlashTo: Buffer.from(replacement.jsonEscapedSlashTo, "utf8"),
      sourceEncoding: replacement.sourceEncoding,
    }));
  const inputBuffer = Buffer.from(content);
  const inputText = inputBuffer.toString("utf8");
  const inputIsUtf8 = Buffer.from(inputText, "utf8").equals(inputBuffer);
  const jsonEscapingNeeded =
    inputIsUtf8 &&
    compiledReplacements.some((replacement) => !replacement.to.equals(replacement.jsonEscapedTo));
  const rewriteSegments = inputIsUtf8
    ? splitRewriteSegments(inputText, jsonEscapingNeeded).map((segment) => ({
        content: Buffer.from(segment.text, "utf8"),
        jsonEscapingEnabled: segment.jsonEscapingEnabled,
      }))
    : [{ content: inputBuffer, jsonEscapingEnabled: false }];
  const outputParts: Buffer[] = [];
  let replacementCount = 0;
  for (const segment of rewriteSegments) {
    const segmentResult = applyByteReplacementSegment(
      segment.content,
      compiledReplacements,
      segment.jsonEscapingEnabled,
    );
    outputParts.push(segmentResult.content);
    replacementCount += segmentResult.count;
  }
  return { content: Buffer.concat(outputParts), count: replacementCount };
}

export function rewrite(
  text: string,
  replacements: RewritePlan,
): string;
export function rewrite(text: string, fromPath: string, toPath: string): string;
export function rewrite(
  text: string,
  replacementsOrFrom: RewritePlan | string,
  toPath?: string,
): string {
  return applyTextReplacements(text, normalizeRewritePlan(replacementsOrFrom, toPath)).text;
}

export function inverseRewrite(
  text: string,
  replacements: RewritePlan,
): string;
export function inverseRewrite(text: string, fromPath: string, toPath: string): string;
export function inverseRewrite(
  text: string,
  replacementsOrFrom: RewritePlan | string,
  toPath?: string,
): string {
  const replacements = normalizeRewritePlan(replacementsOrFrom, toPath);
  return applyTextReplacements(
    text,
    replacements.map((replacement) => ({ from: replacement.to, to: replacement.from })),
  ).text;
}

export function rewriteBytes(
  content: Uint8Array,
  replacements: RewritePlan,
): Buffer;
export function rewriteBytes(
  content: Uint8Array,
  fromPath: string,
  toPath: string,
): Buffer;
export function rewriteBytes(
  content: Uint8Array,
  replacementsOrFrom: RewritePlan | string,
  toPath?: string,
): Buffer {
  return applyByteReplacements(content, normalizeRewritePlan(replacementsOrFrom, toPath)).content;
}

export function rewriteBytesWithCount(
  content: Uint8Array,
  replacements: RewritePlan,
): ByteRewriteResult {
  return applyByteReplacements(content, replacements);
}

export function createPathRewritePlan(roots: PathRewriteRoots): RewritePlan {
  const sourceClaudeHome = assertAbsolutePath(roots.sourceClaudeHome, "source Claude home");
  const sourceProjectCwd = assertAbsolutePath(roots.sourceProjectCwd, "source project cwd");
  const targetClaudeHome = assertAbsolutePath(roots.targetClaudeHome, "target Claude home");
  const targetProjectCwd = assertAbsolutePath(roots.targetProjectCwd, "target project cwd");
  const sourceProjectSlug = slug(sourceProjectCwd);
  const targetProjectSlug = slug(targetProjectCwd);

  return [
    {
      from: join(sourceClaudeHome, "projects", sourceProjectSlug),
      to: join(targetClaudeHome, "projects", targetProjectSlug),
    },
    { from: sourceProjectCwd, to: targetProjectCwd },
    { from: sourceClaudeHome, to: targetClaudeHome },
  ];
}

export function createPortableExportPlan(
  sourceClaudeHome: string,
  sourceProjectCwd: string,
): RewritePlan {
  const sourceProjectSlug = slug(sourceProjectCwd);
  return [
    {
      from: join(sourceClaudeHome, "projects", sourceProjectSlug),
      to: posix.join(PORTABLE_CLAUDE_HOME, "projects", PORTABLE_PROJECT_SLUG),
    },
    { from: sourceProjectCwd, to: PORTABLE_PROJECT_CWD },
    { from: sourceClaudeHome, to: PORTABLE_CLAUDE_HOME },
  ];
}

export function createPortableImportPlan(
  targetClaudeHome: string,
  targetProjectCwd: string,
): RewritePlan {
  const targetProjectSlug = slug(targetProjectCwd);
  return [
    {
      from: posix.join(PORTABLE_CLAUDE_HOME, "projects", PORTABLE_PROJECT_SLUG),
      to: join(targetClaudeHome, "projects", targetProjectSlug),
    },
    { from: PORTABLE_PROJECT_CWD, to: targetProjectCwd },
    { from: PORTABLE_CLAUDE_HOME, to: targetClaudeHome },
  ];
}

function toBuffer(content: string | Uint8Array): Buffer {
  return typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
}

function sha256(content: Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

function normalizeBundlePath(filePath: string): string {
  const normalizedPath = filePath.replaceAll("\\", "/");
  if (
    normalizedPath.length === 0 ||
    normalizedPath.startsWith("/") ||
    normalizedPath.split("/").some((pathSegment) => pathSegment.length === 0 || pathSegment === "." || pathSegment === "..")
  ) {
    throw new InvalidArgumentError(`bundle file path is not relative and safe: ${filePath}`);
  }
  return normalizedPath;
}

export function hashManifest(
  files: readonly HashableFile[],
  rewritePlan?: RewritePlan,
): readonly ManifestFile[] {
  const seenPaths = new Set<string>();
  const manifestFiles = files.map((file) => {
    const normalizedPath = normalizeBundlePath(file.path);
    if (seenPaths.has(normalizedPath)) {
      throw new InvalidArgumentError(`duplicate bundle file path: ${normalizedPath}`);
    }
    seenPaths.add(normalizedPath);
    const originalContent = toBuffer(file.content);
    const content = rewritePlan === undefined ? originalContent : rewriteBytes(originalContent, rewritePlan);
    return {
      path: normalizedPath,
      sha256: sha256(content),
      bytes: content.byteLength,
    } satisfies ManifestFile;
  });

  return manifestFiles.sort((leftFile, rightFile) => leftFile.path.localeCompare(rightFile.path, "en"));
}

function manifestEntries(
  manifestOrFiles: MovementManifest | readonly ManifestFile[],
): readonly ManifestFile[] {
  if (Array.isArray(manifestOrFiles)) {
    return manifestOrFiles as readonly ManifestFile[];
  }
  return (manifestOrFiles as MovementManifest).files;
}

export function verify(
  files: readonly HashableFile[],
  expectedManifest: MovementManifest | readonly ManifestFile[],
  rewritePlan?: RewritePlan,
): VerificationResult {
  let actualManifest: readonly ManifestFile[];
  try {
    actualManifest = hashManifest(files, rewritePlan);
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      filesChecked: 0,
      mismatches: [{ path: "<manifest>", kind: "hash", actual: reason }],
    };
  }

  const expectedFiles = manifestEntries(expectedManifest);
  const expectedByPath = new Map(expectedFiles.map((file) => [file.path, file]));
  const actualByPath = new Map(actualManifest.map((file) => [file.path, file]));
  const mismatches: VerificationMismatch[] = [];

  for (const expectedFile of expectedFiles) {
    const actualFile = actualByPath.get(expectedFile.path);
    if (actualFile === undefined) {
      mismatches.push({
        path: expectedFile.path,
        kind: "missing",
        expected: expectedFile.sha256,
      });
      continue;
    }
    if (actualFile.bytes !== expectedFile.bytes) {
      mismatches.push({
        path: expectedFile.path,
        kind: "bytes",
        expected: String(expectedFile.bytes),
        actual: String(actualFile.bytes),
      });
    }
    if (actualFile.sha256 !== expectedFile.sha256) {
      mismatches.push({
        path: expectedFile.path,
        kind: "hash",
        expected: expectedFile.sha256,
        actual: actualFile.sha256,
      });
    }
  }

  for (const actualFile of actualManifest) {
    if (!expectedByPath.has(actualFile.path)) {
      mismatches.push({ path: actualFile.path, kind: "unexpected", actual: actualFile.sha256 });
    }
  }

  return {
    ok: mismatches.length === 0,
    filesChecked: actualManifest.length,
    mismatches,
  };
}

function formatVerificationMismatches(mismatches: readonly VerificationMismatch[]): string {
  return mismatches
    .map((mismatch) => {
      if (mismatch.kind === "missing") {
        return `${mismatch.path} is missing`;
      }
      if (mismatch.kind === "unexpected") {
        return `${mismatch.path} is unexpected`;
      }
      return `${mismatch.path} ${mismatch.kind} mismatch`;
    })
    .join(", ");
}

function manifestCore(manifest: Omit<MovementManifest, "manifestSha256">): Record<string, unknown> {
  return {
    version: manifest.version,
    sessionId: manifest.sessionId,
    sourceClaudeHome: manifest.sourceClaudeHome,
    sourceProjectCwd: manifest.sourceProjectCwd,
    sourceProjectSlug: manifest.sourceProjectSlug,
    model: manifest.model,
    files: manifest.files,
    excludedPaths: manifest.excludedPaths,
    rewriteCount: manifest.rewriteCount,
    bundleBytes: manifest.bundleBytes,
    headlessResumeMaxBytes: manifest.headlessResumeMaxBytes,
  };
}

function serializeManifest(
  manifest: Omit<MovementManifest, "manifestSha256">,
  digest: string,
): string {
  return `${JSON.stringify({ ...manifestCore(manifest), manifestSha256: digest }, null, 2)}\n`;
}

function createManifest(
  manifest: Omit<MovementManifest, "manifestSha256">,
): { readonly manifest: MovementManifest; readonly bytes: Buffer } {
  const placeholderManifest = serializeManifest(manifest, MANIFEST_DIGEST_PLACEHOLDER);
  const manifestSha256 = sha256(Buffer.from(placeholderManifest, "utf8"));
  const completeManifest = { ...manifest, manifestSha256 } satisfies MovementManifest;
  return {
    manifest: completeManifest,
    bytes: Buffer.from(serializeManifest(manifest, manifestSha256), "utf8"),
  };
}

function malformedManifest(manifestPath: string, reason: string): never {
  throw new BundleManifestMalformedError(manifestPath, reason);
}

function requireManifestKeys(record: Record<string, unknown>, manifestPath: string): void {
  const expectedKeys = new Set([
    "version",
    "sessionId",
    "sourceClaudeHome",
    "sourceProjectCwd",
    "sourceProjectSlug",
    "model",
    "files",
    "excludedPaths",
    "rewriteCount",
    "bundleBytes",
    "headlessResumeMaxBytes",
    "manifestSha256",
  ]);
  for (const key of Object.keys(record)) {
    if (!expectedKeys.has(key)) {
      malformedManifest(manifestPath, `unknown key ${key}`);
    }
  }
  for (const key of expectedKeys) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      malformedManifest(manifestPath, `missing key ${key}`);
    }
  }
}

function parseManifestFile(
  fileValue: unknown,
  manifestPath: string,
): ManifestFile {
  if (!isRecord(fileValue)) {
    malformedManifest(manifestPath, "files contains a non-object entry");
  }
  const fileRecord = fileValue;
  const expectedKeys = new Set(["path", "sha256", "bytes"]);
  for (const key of Object.keys(fileRecord)) {
    if (!expectedKeys.has(key)) {
      malformedManifest(manifestPath, `file entry has unknown key ${key}`);
    }
  }
  const pathValue = fileRecord.path;
  const shaValue = fileRecord.sha256;
  const bytesValue = fileRecord.bytes;
  if (
    typeof pathValue !== "string" ||
    typeof shaValue !== "string" ||
    !SHA256_PATTERN.test(shaValue) ||
    typeof bytesValue !== "number" ||
    !Number.isSafeInteger(bytesValue) ||
    bytesValue < 0
  ) {
    malformedManifest(manifestPath, "file entry has invalid path, hash, or byte count");
  }
  let normalizedPath: string;
  try {
    normalizedPath = normalizeBundlePath(pathValue);
  } catch {
    malformedManifest(manifestPath, `unsafe file path ${pathValue}`);
  }
  if (
    !Object.prototype.hasOwnProperty.call(fileRecord, "path") ||
    !Object.prototype.hasOwnProperty.call(fileRecord, "sha256") ||
    !Object.prototype.hasOwnProperty.call(fileRecord, "bytes")
  ) {
    malformedManifest(manifestPath, "file entry is missing a required key");
  }
  return { path: normalizedPath, sha256: shaValue, bytes: bytesValue };
}

function parseManifestBytes(manifestBytes: Uint8Array, manifestPath: string): MovementManifest {
  const manifestText = Buffer.from(manifestBytes).toString("utf8");
  let parsedValue: unknown;
  try {
    parsedValue = JSON.parse(manifestText) as unknown;
  } catch {
    malformedManifest(manifestPath, "invalid JSON");
  }
  if (!isRecord(parsedValue)) {
    malformedManifest(manifestPath, "root must be an object");
  }
  requireManifestKeys(parsedValue, manifestPath);
  const versionValue = parsedValue.version;
  const sessionIdValue = parsedValue.sessionId;
  const sourceClaudeHomeValue = parsedValue.sourceClaudeHome;
  const sourceProjectCwdValue = parsedValue.sourceProjectCwd;
  const sourceProjectSlugValue = parsedValue.sourceProjectSlug;
  const modelValue = parsedValue.model;
  const filesValue = parsedValue.files;
  const excludedPathsValue = parsedValue.excludedPaths;
  const rewriteCountValue = parsedValue.rewriteCount;
  const bundleBytesValue = parsedValue.bundleBytes;
  const headlessResumeMaxBytesValue = parsedValue.headlessResumeMaxBytes;
  const manifestSha256Value = parsedValue.manifestSha256;

  if (
    versionValue !== BUNDLE_VERSION ||
    typeof sessionIdValue !== "string" ||
    !SESSION_ID_PATTERN.test(sessionIdValue) ||
    typeof sourceClaudeHomeValue !== "string" ||
    !isAbsolute(sourceClaudeHomeValue) ||
    typeof sourceProjectCwdValue !== "string" ||
    !isAbsolute(sourceProjectCwdValue) ||
    typeof sourceProjectSlugValue !== "string" ||
    sourceProjectSlugValue !== slug(sourceProjectCwdValue) ||
    typeof modelValue !== "string" ||
    modelValue.length === 0 ||
    !Array.isArray(filesValue) ||
    !Array.isArray(excludedPathsValue) ||
    !excludedPathsValue.every((pathValue) => typeof pathValue === "string") ||
    typeof rewriteCountValue !== "number" ||
    !Number.isSafeInteger(rewriteCountValue) ||
    rewriteCountValue < 0 ||
    typeof bundleBytesValue !== "number" ||
    !Number.isSafeInteger(bundleBytesValue) ||
    bundleBytesValue < 0 ||
    typeof headlessResumeMaxBytesValue !== "number" ||
    !Number.isSafeInteger(headlessResumeMaxBytesValue) ||
    headlessResumeMaxBytesValue < 0 ||
    typeof manifestSha256Value !== "string" ||
    !SHA256_PATTERN.test(manifestSha256Value)
  ) {
    malformedManifest(manifestPath, "invalid root field");
  }

  const manifestFiles = filesValue.map((fileValue) => parseManifestFile(fileValue, manifestPath));
  const filePaths = new Set<string>();
  for (const manifestFile of manifestFiles) {
    if (filePaths.has(manifestFile.path)) {
      malformedManifest(manifestPath, `duplicate file path ${manifestFile.path}`);
    }
    filePaths.add(manifestFile.path);
  }
  const expectedBundleBytes = manifestFiles.reduce(
    (totalBytes, manifestFile) => totalBytes + manifestFile.bytes,
    0,
  );
  if (expectedBundleBytes !== bundleBytesValue) {
    malformedManifest(manifestPath, "bundle byte count does not match file entries");
  }

  const digestMatches = manifestText.match(/"manifestSha256"\s*:\s*"([0-9a-f]{64})"/u);
  const digestPropertyCount = manifestText.match(/"manifestSha256"/gu)?.length ?? 0;
  if (digestPropertyCount !== 1 || digestMatches === null || digestMatches.index === undefined) {
    malformedManifest(manifestPath, "manifest digest field is missing or duplicated");
  }
  const digestValue = digestMatches[1];
  if (digestValue === undefined) {
    malformedManifest(manifestPath, "manifest digest value is missing");
  }
  const digestValueOffset = digestMatches.index + digestMatches[0].lastIndexOf(digestValue);
  const normalizedManifestText =
    manifestText.slice(0, digestValueOffset) +
    MANIFEST_DIGEST_PLACEHOLDER +
    manifestText.slice(digestValueOffset + digestValue.length);
  if (sha256(Buffer.from(normalizedManifestText, "utf8")) !== manifestSha256Value) {
    malformedManifest(manifestPath, "manifest digest does not match its bytes");
  }

  return {
    version: BUNDLE_VERSION,
    sessionId: sessionIdValue,
    sourceClaudeHome: sourceClaudeHomeValue,
    sourceProjectCwd: sourceProjectCwdValue,
    sourceProjectSlug: sourceProjectSlugValue,
    model: modelValue,
    files: manifestFiles,
    excludedPaths: [...excludedPathsValue],
    rewriteCount: rewriteCountValue,
    bundleBytes: bundleBytesValue,
    headlessResumeMaxBytes: headlessResumeMaxBytesValue,
    manifestSha256: manifestSha256Value,
  };
}

export async function readManifest(bundlePath: string): Promise<MovementManifest> {
  const manifestPath = join(bundlePath, BUNDLE_MANIFEST_FILE_NAME);
  let manifestBytes: Buffer;
  try {
    manifestBytes = await readFile(manifestPath);
  } catch (error: unknown) {
    if (errorCode(error) === "ENOENT") {
      throw new BundleManifestMissingError(manifestPath);
    }
    throw error;
  }
  try {
    return parseManifestBytes(manifestBytes, manifestPath);
  } catch (error: unknown) {
    if (error instanceof BundleManifestMalformedError) {
      throw error;
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new BundleManifestMalformedError(manifestPath, reason);
  }
}

function requireTransferReceiptKeys(
  record: Record<string, unknown>,
  receiptPath: string,
): void {
  const expectedKeys = new Set([
    "version",
    "sessionId",
    "targetClaudeHome",
    "targetProjectCwd",
    "resumeCommand",
    "verificationDigest",
    "timestamp",
  ]);
  for (const key of Object.keys(record)) {
    if (!expectedKeys.has(key)) {
      throw new TransferReceiptMalformedError(receiptPath, `unknown key ${key}`);
    }
  }
  for (const key of expectedKeys) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      throw new TransferReceiptMalformedError(receiptPath, `missing key ${key}`);
    }
  }
}

function parseTransferReceiptBytes(
  receiptBytes: Uint8Array,
  receiptPath: string,
): TransferReceipt {
  let parsedValue: unknown;
  try {
    parsedValue = JSON.parse(Buffer.from(receiptBytes).toString("utf8")) as unknown;
  } catch {
    throw new TransferReceiptMalformedError(receiptPath, "invalid JSON");
  }
  if (!isRecord(parsedValue)) {
    throw new TransferReceiptMalformedError(receiptPath, "root must be an object");
  }
  requireTransferReceiptKeys(parsedValue, receiptPath);
  const versionValue = parsedValue.version;
  const sessionIdValue = parsedValue.sessionId;
  const targetClaudeHomeValue = parsedValue.targetClaudeHome;
  const targetProjectCwdValue = parsedValue.targetProjectCwd;
  const resumeCommandValue = parsedValue.resumeCommand;
  const verificationDigestValue = parsedValue.verificationDigest;
  const timestampValue = parsedValue.timestamp;
  if (
    versionValue !== TRANSFER_RECEIPT_VERSION ||
    typeof sessionIdValue !== "string" ||
    !SESSION_ID_PATTERN.test(sessionIdValue) ||
    typeof targetClaudeHomeValue !== "string" ||
    !isAbsolute(targetClaudeHomeValue) ||
    typeof targetProjectCwdValue !== "string" ||
    !isAbsolute(targetProjectCwdValue) ||
    typeof resumeCommandValue !== "string" ||
    resumeCommandValue.length === 0 ||
    typeof verificationDigestValue !== "string" ||
    !SHA256_PATTERN.test(verificationDigestValue) ||
    typeof timestampValue !== "string" ||
    timestampValue.length === 0 ||
    Number.isNaN(Date.parse(timestampValue))
  ) {
    throw new TransferReceiptMalformedError(receiptPath, "invalid receipt field");
  }
  return {
    version: TRANSFER_RECEIPT_VERSION,
    sessionId: sessionIdValue,
    targetClaudeHome: resolve(targetClaudeHomeValue),
    targetProjectCwd: resolve(targetProjectCwdValue),
    resumeCommand: resumeCommandValue,
    verificationDigest: verificationDigestValue,
    timestamp: timestampValue,
  };
}

async function readTransferReceipt(
  bundlePath: string,
  manifest: MovementManifest,
): Promise<TransferReceipt> {
  const receiptPath = join(bundlePath, BUNDLE_RECEIPT_FILE_NAME);
  let receiptBytes: Buffer;
  try {
    receiptBytes = await readFile(receiptPath);
  } catch (error: unknown) {
    if (errorCode(error) === "ENOENT") {
      throw new TransferReceiptMissingError(receiptPath);
    }
    throw error;
  }
  const receipt = parseTransferReceiptBytes(receiptBytes, receiptPath);
  if (receipt.sessionId !== manifest.sessionId) {
    throw new TransferReceiptMismatchError(receiptPath, "session id differs");
  }
  if (receipt.verificationDigest !== manifest.manifestSha256) {
    throw new TransferReceiptMismatchError(receiptPath, "verification digest differs");
  }
  if (receipt.resumeCommand !== resumeCommand(manifest.sessionId, manifest.model)) {
    throw new TransferReceiptMismatchError(receiptPath, "resume command differs");
  }
  return receipt;
}

function createTransferReceipt(
  manifest: MovementManifest,
  targetClaudeHome: string,
  targetProjectCwd: string,
): { readonly receipt: TransferReceipt; readonly bytes: Buffer } {
  const receipt: TransferReceipt = {
    version: TRANSFER_RECEIPT_VERSION,
    sessionId: manifest.sessionId,
    targetClaudeHome,
    targetProjectCwd,
    resumeCommand: resumeCommand(manifest.sessionId, manifest.model),
    verificationDigest: manifest.manifestSha256,
    timestamp: new Date().toISOString(),
  };
  return {
    receipt,
    bytes: Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`, "utf8"),
  };
}

interface SourceFile {
  readonly path: string;
  readonly content: Buffer;
}

interface CollectedFiles {
  readonly files: readonly SourceFile[];
  readonly excludedPaths: readonly string[];
}

function isExcludedName(name: string, directory: boolean): boolean {
  return directory ? EXCLUDED_DIRECTORY_NAMES.has(name.toLowerCase()) : EXCLUDED_FILE_NAMES.has(name.toLowerCase());
}

async function collectFiles(
  sourceDirectory: string,
  logicalPrefix: string,
): Promise<CollectedFiles> {
  const collectedFiles: SourceFile[] = [];
  const excludedPaths: string[] = [];
  const visitDirectory = async (directoryPath: string, prefix: string): Promise<void> => {
    const directoryEntries = await readdir(directoryPath, { withFileTypes: true });
    directoryEntries.sort((leftEntry, rightEntry) => leftEntry.name.localeCompare(rightEntry.name, "en"));
    for (const directoryEntry of directoryEntries) {
      const sourcePath = join(directoryPath, directoryEntry.name);
      const logicalPath = `${prefix}/${directoryEntry.name}`;
      if (directoryEntry.isDirectory() && isExcludedName(directoryEntry.name, true)) {
        excludedPaths.push(logicalPath);
        continue;
      }
      if (directoryEntry.isFile() && isExcludedName(directoryEntry.name, false)) {
        excludedPaths.push(logicalPath);
        continue;
      }
      if (directoryEntry.isDirectory()) {
        await visitDirectory(sourcePath, logicalPath);
        continue;
      }
      if (!directoryEntry.isFile()) {
        throw new SessionLayoutError(`Unsupported non-regular session entry: ${sourcePath}`);
      }
      collectedFiles.push({ path: normalizeBundlePath(logicalPath), content: await readFile(sourcePath) });
    }
  };

  await visitDirectory(sourceDirectory, logicalPrefix);
  return { files: collectedFiles, excludedPaths };
}

async function requireRegularFile(pathValue: string, message: string): Promise<void> {
  try {
    const pathStats = await lstat(pathValue);
    if (!pathStats.isFile()) {
      throw new SessionLayoutError(`${message}: ${pathValue}`);
    }
  } catch (error: unknown) {
    if (error instanceof SessionLayoutError) {
      throw error;
    }
    if (errorCode(error) === "ENOENT") {
      throw new SessionLayoutError(`${message}: ${pathValue}`);
    }
    throw error;
  }
}

function assistantModel(value: unknown): string | undefined {
  if (!isRecord(value) || value.type !== "assistant" || !isRecord(value.message)) {
    return undefined;
  }
  const modelValue = value.message.model;
  return typeof modelValue === "string" && modelValue.length > 0 ? modelValue : undefined;
}

function readModelStamp(transcript: Buffer, transcriptPath: string): string {
  let lastAssistantModel: string | undefined;
  for (const line of transcript.toString("utf8").split(/\r?\n/u)) {
    if (line.trim().length === 0) {
      continue;
    }
    let parsedLine: unknown;
    try {
      parsedLine = JSON.parse(line) as unknown;
    } catch {
      throw new SessionLayoutError(`Session transcript contains invalid JSON: ${transcriptPath}`);
    }
    const parsedModel = assistantModel(parsedLine);
    if (parsedModel !== undefined) {
      lastAssistantModel = parsedModel;
    }
  }
  if (lastAssistantModel === undefined) {
    throw new ModelStampMissingError(transcriptPath);
  }
  return lastAssistantModel;
}

function logicalSessionPaths(sessionId: string, projectSlug: string): {
  readonly transcript: string;
  readonly sessionPrefix: string;
  readonly historyPrefix: string;
} {
  const projectPrefix = `projects/${projectSlug}`;
  return {
    transcript: `${projectPrefix}/${sessionId}.jsonl`,
    sessionPrefix: `${projectPrefix}/${sessionId}`,
    historyPrefix: `file-history/${sessionId}`,
  };
}

function toPortableLogicalPath(
  logicalPath: string,
  sessionId: string,
  sourceProjectSlug: string,
): string {
  const sourcePaths = logicalSessionPaths(sessionId, sourceProjectSlug);
  const portablePaths = logicalSessionPaths(sessionId, PORTABLE_PROJECT_SLUG);
  if (logicalPath === sourcePaths.transcript) {
    return portablePaths.transcript;
  }
  if (logicalPath.startsWith(`${sourcePaths.sessionPrefix}/`)) {
    return `${portablePaths.sessionPrefix}${logicalPath.slice(sourcePaths.sessionPrefix.length)}`;
  }
  if (logicalPath.startsWith(`${sourcePaths.historyPrefix}/`)) {
    return logicalPath;
  }
  throw new SessionLayoutError(`Unexpected session file path: ${logicalPath}`);
}

async function sourceSessionFiles(
  claudeHome: string,
  projectCwd: string,
  sessionId: string,
): Promise<{ readonly files: readonly SourceFile[]; readonly excludedPaths: readonly string[]; readonly model: string }> {
  const projectSlug = slug(projectCwd);
  const sourceProjectRoot = join(claudeHome, "projects", projectSlug);
  const paths = logicalSessionPaths(sessionId, projectSlug);
  const transcriptPath = join(sourceProjectRoot, `${sessionId}.jsonl`);
  const sessionDirectory = join(sourceProjectRoot, sessionId);
  const historyDirectory = join(claudeHome, "file-history", sessionId);
  await requireRegularFile(transcriptPath, `Session transcript is missing`);
  await requireDirectory(sessionDirectory, "Session subdirectory is missing");
  await requireDirectory(historyDirectory, "Session file-history directory is missing");
  const transcript = await readFile(transcriptPath);
  const sessionFiles = await collectFiles(sessionDirectory, paths.sessionPrefix);
  const historyFiles = await collectFiles(historyDirectory, paths.historyPrefix);
  return {
    files: [
      { path: paths.transcript, content: transcript },
      ...sessionFiles.files,
      ...historyFiles.files,
    ],
    excludedPaths: [...sessionFiles.excludedPaths, ...historyFiles.excludedPaths].sort((leftPath, rightPath) => leftPath.localeCompare(rightPath, "en")),
    model: readModelStamp(transcript, transcriptPath),
  };
}

async function prepareBundleDirectory(bundlePath: string): Promise<boolean> {
  try {
    const bundleStats = await lstat(bundlePath);
    if (!bundleStats.isDirectory()) {
      throw new BundleOutputError(`Bundle output is not a directory: ${bundlePath}`);
    }
    const existingEntries = await readdir(bundlePath);
    if (existingEntries.length > 0) {
      throw new BundleOutputError(`Bundle output directory is not empty: ${bundlePath}`);
    }
    return false;
  } catch (error: unknown) {
    if (error instanceof BundleOutputError) {
      throw error;
    }
    if (errorCode(error) !== "ENOENT") {
      throw error;
    }
    await mkdir(bundlePath, { recursive: true });
    return true;
  }
}

async function ensureDirectory(
  directoryPath: string,
  createdDirectories: string[],
  directoryCreator: DirectoryCreator = async (missingDirectory) => {
    await mkdir(missingDirectory);
  },
): Promise<void> {
  const missingDirectories: string[] = [];
  let currentPath = directoryPath;
  while (true) {
    try {
      const currentStats = await lstat(currentPath);
      if (!currentStats.isDirectory()) {
        throw new BundleOutputError(`Expected directory but found a file: ${currentPath}`);
      }
      break;
    } catch (error: unknown) {
      if (errorCode(error) !== "ENOENT") {
        throw error;
      }
      missingDirectories.push(currentPath);
      const parentPath = dirname(currentPath);
      if (parentPath === currentPath) {
        break;
      }
      currentPath = parentPath;
    }
  }
  for (const missingDirectory of missingDirectories.reverse()) {
    await directoryCreator(missingDirectory);
    createdDirectories.push(missingDirectory);
  }
}

const STAGING_CLAIM_ATTEMPT_LIMIT = 4;

const defaultRemoveStagingRoot: StagingRootRenamer = async (sourcePath, targetPath) => {
  void targetPath;
  await rm(sourcePath, { force: false, recursive: true });
};

interface StagingRootClaimPreparation {
  readonly retryClaim: boolean;
  readonly stagingRootPublished: boolean;
}

/** How long a staging root must sit untouched, with no readable owner, before a claimer may take it. */
const OWNERLESS_STAGING_ROOT_FLOOR_MS = 60 * 60 * 1000;

/*
 * CAI-3143: a claimer that died between mkdir and its owner write, or a cleanup that died after
 * removing the owner, leaves a root no owner check could ever free. Claims are serialized by the
 * claim mutex, so only cleanup can still be touching such a root, and the floor waits that out.
 */
async function isAbandonedStagingRoot(stagingRoot: string, ownerPath: string): Promise<boolean> {
  const observation = await readStagingOwner(ownerPath);
  if (observation?.owner !== undefined) {
    return !isProcessAlive(observation.owner.pid);
  }
  try {
    return Date.now() - (await lstat(stagingRoot)).mtimeMs > OWNERLESS_STAGING_ROOT_FLOOR_MS;
  } catch (error: unknown) {
    if (errorCode(error) === "ENOENT") {
      return true;
    }
    throw error;
  }
}

async function reclaimExistingStagingRoot(
  sessionId: string,
  stagingRoot: string,
  ownerPath: string,
  removeStagingRoot: StagingRootRenamer,
  beforeReclaimStaleRoot: StaleStagingRootReclaimHook | undefined,
): Promise<boolean> {
  if (!(await isAbandonedStagingRoot(stagingRoot, ownerPath))) {
    throw new SessionAlreadyExistsError(sessionId, stagingRoot);
  }
  await beforeReclaimStaleRoot?.(stagingRoot);
  if (!(await pathExists(stagingRoot))) {
    return true;
  }
  if (!(await isAbandonedStagingRoot(stagingRoot, ownerPath))) {
    throw new SessionAlreadyExistsError(sessionId, stagingRoot);
  }
  try {
    await removeStagingRoot(stagingRoot, stagingRoot);
  } catch (reclaimError: unknown) {
    if (errorCode(reclaimError) === "ENOENT") {
      return true;
    }
    const reason = errorMessage(reclaimError);
    throw new MovementError(`Unable to claim staging path: ${stagingRoot} (${reason})`);
  }
  return true;
}

async function prepareStagingRootClaim(
  sessionId: string,
  stagingRoot: string,
  ownerPath: string,
  removeStagingRoot: StagingRootRenamer,
  beforeReclaimStaleRoot: StaleStagingRootReclaimHook | undefined,
): Promise<StagingRootClaimPreparation> {
  let stagingRootCreated = false;
  let retryClaim = false;
  try {
    await mkdir(stagingRoot);
    stagingRootCreated = true;
  } catch (error: unknown) {
    if (errorCode(error) !== "EEXIST") {
      throw error;
    }
    retryClaim = await reclaimExistingStagingRoot(
      sessionId,
      stagingRoot,
      ownerPath,
      removeStagingRoot,
      beforeReclaimStaleRoot,
    );
  }

  if (retryClaim) {
    return { retryClaim: true, stagingRootPublished: false };
  }
  try {
    await writeFile(
      ownerPath,
      JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
      { flag: "wx" },
    );
  } catch (error: unknown) {
    if (stagingRootCreated) {
      await rm(stagingRoot, { force: false, recursive: false });
    }
    if (errorCode(error) === "EEXIST") {
      throw new SessionAlreadyExistsError(sessionId, stagingRoot);
    }
    throw error;
  }
  return { retryClaim: false, stagingRootPublished: true };
}

async function claimStagingRootAttempt(
  sessionId: string,
  stagingRoot: string,
  removeStagingRoot: StagingRootRenamer,
  beforeReclaimStaleRoot: StaleStagingRootReclaimHook | undefined,
): Promise<ClaimedStagingRoot | undefined> {
  const ownerPath = join(stagingRoot, STAGING_OWNER_FILE_NAME);
  const mutexPath = claimMutexDatabasePath(stagingRoot);
  const mutexLease = await acquireClaimMutex(
    mutexPath,
    (holderPid) => new SessionAlreadyExistsError(sessionId, stagingRoot, holderPid ?? null),
  );
  let stagingRootPublished = false;
  let claimReleaseDeferred = false;
  let retryClaim = false;
  let claimFailed = false;
  let claimFailure: unknown;
  try {
    const preparation = await prepareStagingRootClaim(
      sessionId,
      stagingRoot,
      ownerPath,
      removeStagingRoot,
      beforeReclaimStaleRoot,
    );
    stagingRootPublished = preparation.stagingRootPublished;
    retryClaim = preparation.retryClaim;
  } catch (error: unknown) {
    claimFailed = true;
    claimFailure = error;
  } finally {
    try {
      await mutexLease.release();
    } catch (error: unknown) {
      if (!stagingRootPublished) {
        claimFailed = true;
        claimFailure = error;
      } else {
        claimReleaseDeferred = true;
      }
    }
  }
  if (claimFailed) {
    throw claimFailure;
  }
  if (retryClaim) {
    return undefined;
  }
  return { ownerPath, claimReleaseDeferred };
}

async function claimStagingRoot(
  sessionId: string,
  stagingRoot: string,
  removeStagingRoot: StagingRootRenamer,
  beforeReclaimStaleRoot: StaleStagingRootReclaimHook | undefined,
): Promise<ClaimedStagingRoot> {
  for (let attemptCount = 1; attemptCount <= STAGING_CLAIM_ATTEMPT_LIMIT; attemptCount += 1) {
    const claimedStagingRoot = await claimStagingRootAttempt(
      sessionId,
      stagingRoot,
      removeStagingRoot,
      beforeReclaimStaleRoot,
    );
    if (claimedStagingRoot !== undefined) {
      return claimedStagingRoot;
    }
  }
  throw new MovementError(
    `Unable to claim staging path after ${STAGING_CLAIM_ATTEMPT_LIMIT} attempts: ${stagingRoot}`,
  );
}

const ATOMIC_PUBLISH_UNSUPPORTED_CODES = new Set([
  "EXDEV",
  "EPERM",
  "ENOTSUP",
  "EOPNOTSUPP",
  "ENOSYS",
]);

function isAtomicPublishUnsupported(error: unknown): boolean {
  const publishErrorCode = errorCode(error);
  return publishErrorCode !== undefined && ATOMIC_PUBLISH_UNSUPPORTED_CODES.has(publishErrorCode);
}

function throwPublishError(error: unknown, sessionId: string, targetPath: string): never {
  if (isAtomicPublishUnsupported(error)) {
    throw new MovementError(`atomic publish is unsupported at target path: ${targetPath}`);
  }
  if (errorCode(error) === "EEXIST" || errorCode(error) === "EISDIR") {
    throw new SessionAlreadyExistsError(sessionId, targetPath);
  }
  throw error;
}

async function removeCreatedPaths(
  writtenPaths: readonly string[],
  createdDirectories: readonly string[],
): Promise<string[]> {
  const failures: string[] = [];
  for (const writtenPath of [...writtenPaths].reverse()) {
    try {
      await rm(writtenPath, { force: true });
    } catch (error: unknown) {
      failures.push(`${writtenPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const uniqueDirectories = [...new Set(createdDirectories)].sort((leftPath, rightPath) => {
    const leftDepth = directoryPathDepth(leftPath);
    const rightDepth = directoryPathDepth(rightPath);
    return rightDepth - leftDepth;
  });
  const toleratedCreatedDirectories = new Set<string>();
  for (const directoryPath of uniqueDirectories) {
    try {
      await rmdir(directoryPath);
    } catch (error: unknown) {
      const errorCodeValue = errorCode(error);
      const toleratedRemainder = await isTolerableCreatedDirectoryRemainder(
        directoryPath,
        errorCodeValue,
        toleratedCreatedDirectories,
      );
      if (errorCodeValue !== "ENOENT" && !toleratedRemainder) {
        failures.push(`${directoryPath}: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (toleratedRemainder) toleratedCreatedDirectories.add(resolve(directoryPath));
    }
  }
  return failures;
}

async function isTolerableCreatedDirectoryRemainder(
  directoryPath: string,
  errorCodeValue: string | undefined,
  toleratedCreatedDirectories: ReadonlySet<string>,
): Promise<boolean> {
  return errorCodeValue === "ENOTEMPTY"
    && await directoryContainsOnlyPersistentClaimLocksOrToleratedChild(
      directoryPath,
      toleratedCreatedDirectories,
    );
}

async function directoryContainsOnlyPersistentClaimLocksOrToleratedChild(
  directoryPath: string,
  toleratedCreatedDirectories: ReadonlySet<string>,
): Promise<boolean> {
  try {
    const remainingEntries = await readdir(directoryPath, { withFileTypes: true });
    if (remainingEntries.length !== 1) return false;
    const remainingEntry = remainingEntries[0];
    if (remainingEntry === undefined || !remainingEntry.isDirectory()) return false;
    if (remainingEntry.name === SESSION_CLAIM_LOCK_FOLDER_NAME) return true;
    return toleratedCreatedDirectories.has(resolve(directoryPath, remainingEntry.name));
  } catch (inspectionError: unknown) {
    return errorCode(inspectionError) === "ENOENT";
  }
}

function targetPathForBundlePath(
  logicalPath: string,
  sessionId: string,
  targetClaudeHome: string,
  targetProjectCwd: string,
): string {
  const targetProjectSlug = slug(targetProjectCwd);
  const targetPaths = logicalSessionPaths(sessionId, targetProjectSlug);
  const portablePaths = logicalSessionPaths(sessionId, PORTABLE_PROJECT_SLUG);
  if (logicalPath === portablePaths.transcript) {
    return join(targetClaudeHome, targetPaths.transcript);
  }
  if (logicalPath.startsWith(`${portablePaths.sessionPrefix}/`)) {
    const relativePath = logicalPath.slice(portablePaths.sessionPrefix.length + 1);
    return join(targetClaudeHome, targetPaths.sessionPrefix, relativePath);
  }
  if (logicalPath.startsWith(`${portablePaths.historyPrefix}/`)) {
    const relativePath = logicalPath.slice(portablePaths.historyPrefix.length + 1);
    return join(targetClaudeHome, targetPaths.historyPrefix, relativePath);
  }
  throw new BundleManifestMalformedError(
    "manifest.json",
    `file path does not belong to session ${sessionId}: ${logicalPath}`,
  );
}

async function collectBundlePayload(
  bundlePath: string,
): Promise<readonly SourceFile[]> {
  const payloadPath = join(bundlePath, BUNDLE_PAYLOAD_DIRECTORY_NAME);
  try {
    await requireDirectory(payloadPath, "Bundle payload directory is missing");
  } catch (error: unknown) {
    if (error instanceof SessionLayoutError) {
      throw new BundleManifestMalformedError(payloadPath, error.message);
    }
    throw error;
  }
  const collectedFiles: SourceFile[] = [];
  const visitDirectory = async (directoryPath: string): Promise<void> => {
    const directoryEntries = await readdir(directoryPath, { withFileTypes: true });
    directoryEntries.sort((leftEntry, rightEntry) => leftEntry.name.localeCompare(rightEntry.name, "en"));
    for (const directoryEntry of directoryEntries) {
      const filePath = join(directoryPath, directoryEntry.name);
      if (directoryEntry.isDirectory()) {
        await visitDirectory(filePath);
        continue;
      }
      if (!directoryEntry.isFile()) {
        throw new BundleManifestMalformedError("manifest.json", `payload contains a non-file: ${filePath}`);
      }
      const logicalPath = normalizeBundlePath(relative(payloadPath, filePath));
      collectedFiles.push({ path: logicalPath, content: await readFile(filePath) });
    }
  };
  await visitDirectory(payloadPath);
  return collectedFiles;
}

async function writeExportBundleFiles(
  bundlePath: string,
  portableFiles: readonly SourceFile[],
  sourcePlan: RewritePlan,
  completeManifest: ReturnType<typeof createManifest>,
  createdDirectories: string[],
  writtenPaths: string[],
  writeBundleFile: BundleFileWriter,
): Promise<void> {
  for (const sourceFile of portableFiles) {
    const targetPayloadPath = join(bundlePath, BUNDLE_PAYLOAD_DIRECTORY_NAME, sourceFile.path);
    await ensureDirectory(dirname(targetPayloadPath), createdDirectories);
    const rewrittenContent = rewriteBytes(sourceFile.content, sourcePlan);
    await writeBundleFile(targetPayloadPath, rewrittenContent);
    writtenPaths.push(targetPayloadPath);
  }
  const manifestPath = join(bundlePath, BUNDLE_MANIFEST_FILE_NAME);
  await writeBundleFile(manifestPath, completeManifest.bytes);
  writtenPaths.push(manifestPath);
}

interface ImportTargetFile {
  readonly path: string;
  readonly targetPath: string;
  readonly content: Buffer;
  readonly count: number;
}

interface StagedImportTargetFile extends ImportTargetFile {
  readonly stagingPath: string;
}

async function assertImportTargetsAvailable(
  finalTargetPaths: readonly string[],
  sessionId: string,
  receiptPath: string,
): Promise<void> {
  for (const finalTargetPath of finalTargetPaths) {
    if (await pathExists(finalTargetPath)) {
      throw new SessionAlreadyExistsError(sessionId, finalTargetPath);
    }
  }
  if (await pathExists(receiptPath)) {
    throw new TransferReceiptAlreadyExistsError(receiptPath);
  }
}

function createImportTargetFiles(
  payloadFiles: readonly SourceFile[],
  manifest: MovementManifest,
  targetClaudeHome: string,
  targetProjectCwd: string,
  importPlan: RewritePlan,
): ImportTargetFile[] {
  return payloadFiles.map((payloadFile) => {
    const targetPath = targetPathForBundlePath(
      payloadFile.path,
      manifest.sessionId,
      targetClaudeHome,
      targetProjectCwd,
    );
    const rewritten = rewriteBytesWithCount(payloadFile.content, importPlan);
    return {
      path: payloadFile.path,
      targetPath,
      content: rewritten.content,
      count: rewritten.count,
    };
  });
}

async function stageImportFiles(
  stagingRoot: string,
  targetClaudeHome: string,
  targetFiles: readonly ImportTargetFile[],
  createdStagingDirectories: string[],
  writtenStagingPaths: string[],
  directoryCreator: DirectoryCreator | undefined,
  writeStagedFile: StagedFileWriter,
): Promise<StagedImportTargetFile[]> {
  const stagedTargetFiles: StagedImportTargetFile[] = [];
  for (const targetFile of targetFiles) {
    const stagingPath = join(stagingRoot, relative(targetClaudeHome, targetFile.targetPath));
    await ensureDirectory(dirname(stagingPath), createdStagingDirectories, directoryCreator);
    await writeStagedFile(stagingPath, targetFile.content);
    writtenStagingPaths.push(stagingPath);
    stagedTargetFiles.push({ ...targetFile, stagingPath });
  }
  return stagedTargetFiles;
}

async function publishImportFiles(
  stagedTargetFiles: readonly StagedImportTargetFile[],
  manifestSessionId: string,
  targetClaudeHome: string,
  createdTargetDirectories: string[],
  ownedTargetPaths: string[],
  directoryCreator: DirectoryCreator | undefined,
  beforePublishFile: ImportOptions["beforePublishFile"],
  portablePaths: ReturnType<typeof logicalSessionPaths>,
): Promise<void> {
  const publishOrder = [...stagedTargetFiles].sort((leftFile, rightFile) => {
    const leftIsResumeHandle = leftFile.path === portablePaths.transcript;
    const rightIsResumeHandle = rightFile.path === portablePaths.transcript;
    if (leftIsResumeHandle === rightIsResumeHandle) {
      return leftFile.path.localeCompare(rightFile.path, "en");
    }
    return leftIsResumeHandle ? 1 : -1;
  });
  let publishIndex = 0;
  for (const targetFile of publishOrder) {
    try {
      await beforePublishFile?.(targetFile.targetPath, publishIndex);
    } catch (error: unknown) {
      throwPublishError(error, manifestSessionId, targetFile.targetPath);
    }
    await ensureDirectory(
      dirname(targetFile.targetPath),
      createdTargetDirectories,
      directoryCreator,
    );
    try {
      await link(targetFile.stagingPath, targetFile.targetPath);
    } catch (error: unknown) {
      throwPublishError(error, manifestSessionId, targetFile.targetPath);
    }
    ownedTargetPaths.push(targetFile.targetPath);
    await unlink(targetFile.stagingPath);
    publishIndex += 1;
  }
}

async function writeImportReceipt(
  receiptPath: string,
  receiptBytes: Buffer,
  writeReceiptFile: BundleFileWriter,
): Promise<void> {
  try {
    await writeReceiptFile(receiptPath, receiptBytes);
  } catch (error: unknown) {
    if (errorCode(error) === "EEXIST") {
      throw new TransferReceiptAlreadyExistsError(receiptPath);
    }
    throw error;
  }
}

async function cleanupImportFailure(
  error: unknown,
  claimReleaseDeferred: boolean,
  stagingParent: string,
  createdStagingDirectories: readonly string[],
  writtenStagingPaths: readonly string[],
  ownedTargetPaths: readonly string[],
  createdTargetDirectories: readonly string[],
  receiptOwned: boolean,
  receiptPath: string,
): Promise<never> {
  const stagingDirectoriesToRemove = claimReleaseDeferred
    ? createdStagingDirectories.filter((directoryPath) => directoryPath !== stagingParent)
    : createdStagingDirectories;
  const stagingCleanupFailures = await removeCreatedPaths(
    writtenStagingPaths,
    stagingDirectoriesToRemove,
  );
  const targetCleanupFailures = await removeCreatedPaths(
    ownedTargetPaths,
    createdTargetDirectories,
  );
  const receiptCleanupFailures: string[] = [];
  if (receiptOwned) {
    try {
      await rm(receiptPath, { force: true });
    } catch (cleanupError: unknown) {
      receiptCleanupFailures.push(
        `${receiptPath}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
      );
    }
  }
  const cleanupFailures = [
    ...stagingCleanupFailures,
    ...targetCleanupFailures,
    ...receiptCleanupFailures,
  ];
  if (cleanupFailures.length > 0) {
    const reason = error instanceof Error ? error.message : String(error);
    if (error instanceof MovementError) {
      error.message = `${reason}; cleanup failed: ${cleanupFailures.join(", ")}`;
      throw error;
    }
    throw new BundleVerificationError(
      `Transfer aborted: ${reason}; target cleanup failed: ${cleanupFailures.join(", ")}`,
    );
  }
  throw error;
}

function shellArgument(argument: string): string {
  return /^[A-Za-z0-9._:@%+,-]+$/u.test(argument) ? argument : `'${argument.replaceAll("'", "'\\''")}'`;
}

export function resumeCommand(sessionId: string, model: string): string {
  assertSessionId(sessionId);
  if (model.length === 0) {
    throw new InvalidArgumentError("resume model must not be empty");
  }
  return `claude --resume ${shellArgument(sessionId)} --model ${shellArgument(model)}`;
}

export async function exportSession(options: ExportOptions): Promise<ExportResult> {
  assertSessionId(options.sessionId);
  const claudeHome = assertAbsolutePath(options.claudeHome, "Claude home");
  const projectCwd = assertAbsolutePath(options.projectCwd, "project cwd");
  const bundlePath = assertAbsolutePath(options.out, "bundle output");
  await requireProjectDirectory(projectCwd);
  await requireDirectory(claudeHome, "Claude home does not exist");
  const sessionFiles = await sourceSessionFiles(claudeHome, projectCwd, options.sessionId);
  const sourcePlan = createPortableExportPlan(claudeHome, projectCwd);
  const portableFiles = sessionFiles.files.map((sourceFile) => ({
    path: toPortableLogicalPath(sourceFile.path, options.sessionId, slug(projectCwd)),
    content: sourceFile.content,
  }));
  const manifestFiles = hashManifest(portableFiles, sourcePlan);
  const rewriteCount = sessionFiles.files.reduce(
    (totalCount, sourceFile) => totalCount + rewriteBytesWithCount(sourceFile.content, sourcePlan).count,
    0,
  );
  const manifestWithoutDigest: Omit<MovementManifest, "manifestSha256"> = {
    version: BUNDLE_VERSION,
    sessionId: options.sessionId,
    sourceClaudeHome: claudeHome,
    sourceProjectCwd: projectCwd,
    sourceProjectSlug: slug(projectCwd),
    model: sessionFiles.model,
    files: manifestFiles,
    excludedPaths: sessionFiles.excludedPaths,
    rewriteCount,
    bundleBytes: manifestFiles.reduce(
      (totalBytes, manifestFile) => totalBytes + manifestFile.bytes,
      0,
    ),
    headlessResumeMaxBytes: HEADLESS_RESUME_MAX_BYTES,
  };
  const completeManifest = createManifest(manifestWithoutDigest);
  const outputDirectoryWasCreated = await prepareBundleDirectory(bundlePath);
  const writtenPaths: string[] = [];
  const createdDirectories: string[] = [];
  const writeBundleFile: BundleFileWriter = options.writeBundleFile ?? (async (pathValue, content) => {
    await writeFile(pathValue, content, { flag: "wx" });
  });
  try {
    await writeExportBundleFiles(
      bundlePath,
      portableFiles,
      sourcePlan,
      completeManifest,
      createdDirectories,
      writtenPaths,
      writeBundleFile,
    );
  } catch (error: unknown) {
    const cleanupFailures = await removeCreatedPaths(writtenPaths, createdDirectories);
    if (outputDirectoryWasCreated) {
      try {
        await rm(bundlePath, { force: false, recursive: false });
      } catch (cleanupError: unknown) {
        if (errorCode(cleanupError) !== "ENOENT") {
          cleanupFailures.push(
            `${bundlePath}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
          );
        }
      }
    }
    if (cleanupFailures.length > 0) {
      const originalMessage = error instanceof Error ? error.message : String(error);
      throw new BundleOutputError(
        `${originalMessage}; cleanup failed: ${cleanupFailures.join(", ")}`,
      );
    }
    throw error;
  }
  return {
    bundlePath,
    manifest: completeManifest.manifest,
    rewriteCount,
    bundleBytes: completeManifest.manifest.bundleBytes,
  };
}

export async function importSession(options: ImportOptions): Promise<ImportResult> {
  const bundlePath = assertAbsolutePath(options.bundle, "bundle");
  const targetClaudeHome = assertAbsolutePath(options.claudeHome, "Claude home");
  const targetProjectCwd = assertAbsolutePath(options.projectCwd, "project cwd");
  await requireProjectDirectory(targetProjectCwd);
  const manifest = await readManifest(bundlePath);
  assertNonOverlappingRoots({
    sourceClaudeHome: manifest.sourceClaudeHome,
    sourceProjectCwd: manifest.sourceProjectCwd,
    targetClaudeHome,
    targetProjectCwd,
  });
  const receiptPath = join(bundlePath, BUNDLE_RECEIPT_FILE_NAME);
  assertSessionId(manifest.sessionId);
  const targetProjectSlug = slug(targetProjectCwd);
  const targetProjectRoot = join(targetClaudeHome, "projects", targetProjectSlug);
  const targetTranscriptPath = join(targetProjectRoot, `${manifest.sessionId}.jsonl`);
  const targetSessionDirectory = join(targetProjectRoot, manifest.sessionId);
  const targetHistoryDirectory = join(targetClaudeHome, "file-history", manifest.sessionId);
  const finalTargetPaths = [targetTranscriptPath, targetSessionDirectory, targetHistoryDirectory];
  await assertImportTargetsAvailable(finalTargetPaths, manifest.sessionId, receiptPath);

  const payloadFiles = await collectBundlePayload(bundlePath);
  const portableVerification = verify(payloadFiles, manifest.files);
  if (!portableVerification.ok) {
    throw new BundleVerificationError(
      `Hash verification failed: ${formatVerificationMismatches(portableVerification.mismatches)}`,
    );
  }
  const transferReceipt = createTransferReceipt(manifest, targetClaudeHome, targetProjectCwd);
  const importPlan = createPortableImportPlan(targetClaudeHome, targetProjectCwd);
  const targetFiles = createImportTargetFiles(
    payloadFiles,
    manifest,
    targetClaudeHome,
    targetProjectCwd,
    importPlan,
  );

  const createdTargetDirectories: string[] = [];
  const createdStagingDirectories: string[] = [];
  const ownedTargetPaths: string[] = [];
  const writtenStagingPaths: string[] = [];
  let receiptOwned = false;
  let claimReleaseDeferred = false;
  const stagingParent = join(targetClaudeHome, SESSION_MOVE_STAGING_FOLDER_NAME);
  const stagingRoot = join(stagingParent, manifest.sessionId);
  const directoryCreator = options.createDirectory;
  const renameStagingRoot = options.renameStagingRoot ?? defaultRemoveStagingRoot;
  const stagedTargetFiles: StagedImportTargetFile[] = [];
  const writeStagedFile: StagedFileWriter = options.writeStagedFile ?? (async (pathValue, content) => {
    await writeFile(pathValue, content, { flag: "wx" });
  });
  const writeReceiptFile: BundleFileWriter = options.writeReceiptFile ?? (async (pathValue, content) => {
    await writeFile(pathValue, content, { flag: "wx" });
  });
  const beforePublishFile = options.beforePublishFile;

  try {
    await ensureDirectory(targetClaudeHome, createdTargetDirectories, directoryCreator);
    await ensureDirectory(stagingParent, createdStagingDirectories, directoryCreator);
    const stagingClaim = await claimStagingRoot(
      manifest.sessionId,
      stagingRoot,
      renameStagingRoot,
      options.beforeReclaimStaleStagingRoot,
    );
    const stagingOwnerPath = stagingClaim.ownerPath;
    claimReleaseDeferred = claimReleaseDeferred || stagingClaim.claimReleaseDeferred;
    createdStagingDirectories.push(stagingRoot);
    writtenStagingPaths.push(stagingOwnerPath);

    const stagedFiles = await stageImportFiles(
      stagingRoot,
      targetClaudeHome,
      targetFiles,
      createdStagingDirectories,
      writtenStagingPaths,
      directoryCreator,
      writeStagedFile,
    );
    stagedTargetFiles.push(...stagedFiles);

    const portablePaths = logicalSessionPaths(manifest.sessionId, PORTABLE_PROJECT_SLUG);
    await publishImportFiles(
      stagedTargetFiles,
      manifest.sessionId,
      targetClaudeHome,
      createdTargetDirectories,
      ownedTargetPaths,
      directoryCreator,
      beforePublishFile,
      portablePaths,
    );
    const stagingDirectoriesToRemove = claimReleaseDeferred
      ? createdStagingDirectories.filter((directoryPath) => directoryPath !== stagingParent)
      : createdStagingDirectories;
    const stagingCleanupFailures = await removeCreatedPaths(
      writtenStagingPaths,
      stagingDirectoriesToRemove,
    );
    if (stagingCleanupFailures.length > 0) {
      throw new BundleVerificationError(
        `Transfer completed but staging cleanup failed: ${stagingCleanupFailures.join(", ")}`,
      );
    }
    await writeImportReceipt(receiptPath, transferReceipt.bytes, writeReceiptFile);
    receiptOwned = true;
    const bundleBytes = targetFiles.reduce(
      (totalBytes, targetFile) => totalBytes + targetFile.content.byteLength,
      0,
    );
    return {
      manifest,
      targetClaudeHome,
      targetProjectCwd,
      rewriteCount: targetFiles.reduce(
        (totalCount, targetFile) => totalCount + targetFile.count,
        0,
      ),
      bundleBytes,
      headlessResumeExpected: bundleBytes <= manifest.headlessResumeMaxBytes,
      resumeCommand: transferReceipt.receipt.resumeCommand,
      filesChecked: portableVerification.filesChecked,
      receipt: transferReceipt.receipt,
      receiptPath,
      claimReleaseDeferred,
    };
  } catch (error: unknown) {
    return cleanupImportFailure(
      error,
      claimReleaseDeferred,
      stagingParent,
      createdStagingDirectories,
      writtenStagingPaths,
      ownedTargetPaths,
      createdTargetDirectories,
      receiptOwned,
      receiptPath,
    );
  }
}

interface SourceTombstoneEntry {
  readonly originalPath: string;
  readonly movedPath: string;
}

interface RegistryRewrite {
  readonly path: string;
  readonly originalContent: Buffer;
  readonly rewrittenContent: Buffer;
}

interface CommitJournalRenamePlan extends SourceTombstoneEntry {
  readonly id: string;
}

interface CommitJournalRegistryPlan extends RegistryRewrite {
  readonly id: string;
}

interface CommitJournalRecord {
  readonly version: typeof TOMBSTONE_JOURNAL_VERSION | typeof LEGACY_TOMBSTONE_JOURNAL_VERSION;
  readonly journalId: string;
  readonly state: "in-progress" | "complete";
  readonly sessionId: string;
  readonly sourceClaudeHome: string;
  readonly sourceProjectCwd: string;
  readonly manifestSha256: string;
  readonly markerPath: string;
  readonly markerContent: string;
  readonly renames: readonly CommitJournalRenamePlan[];
  readonly registryRewrites: readonly CommitJournalRegistryPlan[];
  readonly completedStepIds: readonly string[];
}

interface CommitJournalClaim {
  readonly pid: number;
  readonly token: string;
}

interface CommitJournalClaimObservation {
  readonly claim: CommitJournalClaim | undefined;
}

const defaultRenameSourcePath: SourcePathRenamer = async (sourcePath, targetPath) => {
  await rename(sourcePath, targetPath);
};

function sourceTombstoneEntries(
  sourceClaudeHome: string,
  sourceProjectSlug: string,
  sessionId: string,
): readonly SourceTombstoneEntry[] {
  const sessionPaths = logicalSessionPaths(sessionId, sourceProjectSlug);
  const originalPaths = [
    join(sourceClaudeHome, sessionPaths.transcript),
    join(sourceClaudeHome, sessionPaths.sessionPrefix),
    join(sourceClaudeHome, sessionPaths.historyPrefix),
  ];
  return originalPaths.map((originalPath) => ({
    originalPath,
    movedPath: `${originalPath}${TOMBSTONE_SUFFIX}`,
  }));
}

function markerPathForTranscript(
  transcriptPath: string,
  sessionId: string,
): string {
  return join(dirname(transcriptPath), `${sessionId}${TOMBSTONE_MARKER_FILE_SUFFIX}`);
}

function createTombstoneMarker(receipt: TransferReceipt): TombstoneMarker {
  return {
    kind: TOMBSTONE_MARKER_KIND,
    sessionId: receipt.sessionId,
    targetClaudeHome: receipt.targetClaudeHome,
    targetProjectCwd: receipt.targetProjectCwd,
    resumeCommand: receipt.resumeCommand,
    verificationDigest: receipt.verificationDigest,
    timestamp: receipt.timestamp,
  };
}

function markerBytes(receipt: TransferReceipt): Buffer {
  return Buffer.from(`${JSON.stringify(createTombstoneMarker(receipt), null, 2)}\n`, "utf8");
}

function requireMarkerKeys(record: Record<string, unknown>, markerPath: string): void {
  const expectedKeys = new Set([
    "kind",
    "sessionId",
    "targetClaudeHome",
    "targetProjectCwd",
    "resumeCommand",
    "verificationDigest",
    "timestamp",
  ]);
  for (const key of Object.keys(record)) {
    if (!expectedKeys.has(key)) {
      throw new TombstoneMarkerMalformedError(markerPath, `unknown key ${key}`);
    }
  }
  for (const key of expectedKeys) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      throw new TombstoneMarkerMalformedError(markerPath, `missing key ${key}`);
    }
  }
}

function parseTombstoneMarkerBytes(
  serializedMarker: Uint8Array,
  markerPath: string,
): TombstoneMarker {
  let parsedValue: unknown;
  try {
    parsedValue = JSON.parse(Buffer.from(serializedMarker).toString("utf8")) as unknown;
  } catch {
    throw new TombstoneMarkerMalformedError(markerPath, "invalid JSON");
  }
  if (!isRecord(parsedValue)) {
    throw new TombstoneMarkerMalformedError(markerPath, "root must be an object");
  }
  requireMarkerKeys(parsedValue, markerPath);
  const sessionIdValue = parsedValue.sessionId;
  const targetClaudeHomeValue = parsedValue.targetClaudeHome;
  const targetProjectCwdValue = parsedValue.targetProjectCwd;
  const resumeCommandValue = parsedValue.resumeCommand;
  const verificationDigestValue = parsedValue.verificationDigest;
  const timestampValue = parsedValue.timestamp;
  if (
    parsedValue.kind !== TOMBSTONE_MARKER_KIND ||
    typeof sessionIdValue !== "string" ||
    !SESSION_ID_PATTERN.test(sessionIdValue) ||
    typeof targetClaudeHomeValue !== "string" ||
    !isAbsolute(targetClaudeHomeValue) ||
    typeof targetProjectCwdValue !== "string" ||
    !isAbsolute(targetProjectCwdValue) ||
    typeof resumeCommandValue !== "string" ||
    resumeCommandValue.length === 0 ||
    typeof verificationDigestValue !== "string" ||
    !SHA256_PATTERN.test(verificationDigestValue) ||
    typeof timestampValue !== "string" ||
    timestampValue.length === 0 ||
    Number.isNaN(Date.parse(timestampValue))
  ) {
    throw new TombstoneMarkerMalformedError(markerPath, "invalid marker field");
  }
  return {
    kind: TOMBSTONE_MARKER_KIND,
    sessionId: sessionIdValue,
    targetClaudeHome: resolve(targetClaudeHomeValue),
    targetProjectCwd: resolve(targetProjectCwdValue),
    resumeCommand: resumeCommandValue,
    verificationDigest: verificationDigestValue,
    timestamp: timestampValue,
  };
}

export async function getSessionMoveStatus(options: {
  readonly sessionId: string;
  readonly claudeHome: string;
}): Promise<TombstoneMarker | undefined> {
  assertSessionId(options.sessionId);
  const claudeHome = assertAbsolutePath(options.claudeHome, "Claude home");
  const projectsRoot = join(claudeHome, "projects");
  let projectEntries: Dirent[];
  try {
    projectEntries = await readdir(projectsRoot, { withFileTypes: true });
  } catch (error: unknown) {
    if (errorCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  const markerFileName = `${options.sessionId}${TOMBSTONE_MARKER_FILE_SUFFIX}`;
  let foundMarker: TombstoneMarker | undefined;
  for (const projectEntry of projectEntries) {
    if (!projectEntry.isDirectory()) {
      continue;
    }
    const markerPath = join(projectsRoot, projectEntry.name, markerFileName);
    let markerStats: Awaited<ReturnType<typeof lstat>>;
    try {
      markerStats = await lstat(markerPath);
    } catch (error: unknown) {
      if (errorCode(error) === "ENOENT") {
        continue;
      }
      throw error;
    }
    if (!markerStats.isFile()) {
      throw new TombstoneMarkerMalformedError(markerPath, "marker is not a regular file");
    }
    const marker = parseTombstoneMarkerBytes(await readFile(markerPath), markerPath);
    if (marker.sessionId !== options.sessionId) {
      throw new TombstoneMarkerMalformedError(markerPath, "marker session id differs from its file name");
    }
    if (foundMarker !== undefined) {
      throw new TombstoneMarkerMalformedError(markerPath, "multiple markers found for session");
    }
    foundMarker = marker;
  }
  return foundMarker;
}

async function writeAtomicFile(
  filePath: string,
  content: Uint8Array,
): Promise<void> {
  const temporaryPath = `${filePath}.cairn-move-${randomUUID()}`;
  try {
    await writeFile(temporaryPath, content, { flag: "wx" });
    await rename(temporaryPath, filePath);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

function serializeCommitJournal(journal: CommitJournalRecord): Buffer {
  const serializedJournal = {
    ...journal,
    registryRewrites: journal.registryRewrites.map((registryRewrite) => ({
      id: registryRewrite.id,
      path: registryRewrite.path,
      originalContent: registryRewrite.originalContent.toString("base64"),
      rewrittenContent: registryRewrite.rewrittenContent.toString("base64"),
    })),
  };
  return Buffer.from(`${JSON.stringify(serializedJournal, null, 2)}\n`, "utf8");
}

function journalPathForSession(sourceClaudeHome: string, sessionId: string): string {
  return join(
    sourceClaudeHome,
    TOMBSTONE_JOURNAL_DIRECTORY_NAME,
    `${sessionId}${TOMBSTONE_JOURNAL_FILE_SUFFIX}`,
  );
}

function journalClaimPath(journalPath: string): string {
  return `${journalPath}.lock`;
}

async function readCommitJournalClaim(
  claimPath: string,
): Promise<CommitJournalClaimObservation | undefined> {
  let serializedClaim: Buffer;
  try {
    serializedClaim = await readFile(claimPath);
  } catch (error: unknown) {
    if (errorCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  let parsedClaim: unknown;
  try {
    parsedClaim = JSON.parse(serializedClaim.toString("utf8")) as unknown;
  } catch {
    return { claim: undefined };
  }
  if (!isRecord(parsedClaim)) {
    return { claim: undefined };
  }
  const claimPid = parsedClaim.pid;
  const claimToken = parsedClaim.token;
  if (
    !isSafeIntegerValue(claimPid) ||
    claimPid <= 0 ||
    typeof claimToken !== "string" ||
    claimToken.length === 0
  ) {
    return { claim: undefined };
  }
  return { claim: { pid: claimPid, token: claimToken } };
}

type CommitClaimRetryScheduler = (retry: () => Promise<void>) => void;
const relinquishingCommitClaims = new Set<string>();

function journalClaimIsLive(claim: CommitJournalClaim | undefined): boolean {
  if (claim === undefined || relinquishingCommitClaims.has(claim.token)) return false;
  try {
    process.kill(claim.pid, 0);
    return true;
  } catch (error: unknown) {
    return errorCode(error) !== "ESRCH";
  }
}

function acquireJournalGuard(context: CommitSessionContext, existingOnly = false): Promise<ClaimMutexLease> {
  return acquireClaimMutex(
    claimMutexDatabasePath(journalClaimPath(context.journalPath)),
    (holderPid) => new CommitInProgressError(context.manifest.sessionId, context.journalPath, holderPid ?? null),
    undefined,
    existingOnly ? "try-existing" : "try",
  );
}

async function removeJournalClaim(claimPath: string, observed: CommitJournalClaimObservation): Promise<void> {
  try {
    await unlink(claimPath);
  } catch (error: unknown) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  const token = observed.claim?.token;
  if (token !== undefined) relinquishingCommitClaims.delete(token);
}

async function releaseJournalGuard(
  guard: ClaimMutexLease,
  context: CommitSessionContext,
  warnings: Map<string, string>,
): Promise<void> {
  try {
    await guard.release();
  } catch (error: unknown) {
    warnings.set(claimMutexDatabasePath(journalClaimPath(context.journalPath)), errorMessage(error));
  }
}

async function assertCommitJournalOwnership(
  journalPath: string,
  sessionId: string,
  claimToken: string,
): Promise<void> {
  const claimObservation = await readCommitJournalClaim(journalClaimPath(journalPath));
  if (claimObservation?.claim?.token !== claimToken) {
    throw new CommitInProgressError(sessionId, journalPath);
  }
}


async function removeJournalFile(pathValue: string, warnings: Map<string, string>): Promise<boolean> {
  try {
    await rm(pathValue, { force: true });
    warnings.delete(pathValue);
    return true;
  } catch (error: unknown) {
    warnings.set(pathValue, errorMessage(error));
    return false;
  }
}

async function writeNewCommitJournal(
  journalPath: string,
  content: Uint8Array,
  warnings: Map<string, string>,
): Promise<void> {
  const temporaryPath = join(dirname(journalPath), `${basename(journalPath).slice(0, 128)}.cairn-move-${randomUUID()}`);
  let removeTemporary = true;
  try {
    try {
      await writeFile(temporaryPath, content, { flag: "wx", flush: true });
    } catch (error: unknown) {
      removeTemporary = errorCode(error) !== "EEXIST";
      throw error;
    }
    await link(temporaryPath, journalPath);
  } finally {
    if (removeTemporary) await removeJournalFile(temporaryPath, warnings);
  }
}

type CommitJournalProgress = Pick<CommitJournalRecord, "state" | "completedStepIds">;
type CommitJournalWriter = (progress: CommitJournalProgress) => Promise<void>;

interface CommitJournalCheckpoint {
  readonly path: string;
  readonly sequence: number;
}

interface CommitJournalSnapshot {
  readonly journal: CommitJournalRecord;
  readonly baseHasProgress: boolean;
  readonly checkpoints: readonly CommitJournalCheckpoint[];
  readonly sequence: number;
}

function checkpointPrefix(journalPath: string, journalId: string): string {
  return join(dirname(journalPath), `${COMMIT_JOURNAL_PROGRESS_PREFIX}${journalId}-`);
}

async function listCommitJournalCheckpoints(
  journalPath: string,
  journalId: string,
): Promise<CommitJournalCheckpoint[]> {
  const prefix = basename(checkpointPrefix(journalPath, journalId));
  const directory = dirname(journalPath);
  const names = await readdir(directory);
  const checkpoints: CommitJournalCheckpoint[] = [];
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const suffix = name.slice(prefix.length);
    const sequence = Number(suffix);
    if (Number.isSafeInteger(sequence) && sequence > 0 && String(sequence) === suffix) {
      checkpoints.push({ path: join(directory, name), sequence });
    }
  }
  return checkpoints.sort((first, second) => first.sequence - second.sequence);
}

async function retireCommitJournalCheckpoints(
  checkpoints: readonly CommitJournalCheckpoint[],
  warnings: Map<string, string>,
): Promise<string[]> {
  const retained: string[] = [];
  for (const checkpoint of checkpoints.slice(0, -1)) {
    if (!(await removeJournalFile(checkpoint.path, warnings))) retained.push(checkpoint.path);
  }
  return retained;
}

function createCommitJournalWriter(
  journalPath: string,
  journalState: CommitJournalState,
  warnings: Map<string, string>,
): CommitJournalWriter {
  const prefix = checkpointPrefix(journalPath, journalState.journal.journalId);
  return async ({ state, completedStepIds }) => {
    const sequence = journalState.sequence + 1;
    const content = Buffer.from(JSON.stringify({ state, completedStepIds }));
    await writeNewCommitJournal(`${prefix}${sequence}`, content, warnings);
    journalState.sequence = sequence;
    journalState.journal = { ...journalState.journal, state, completedStepIds };
  };
}

function requireJournalKeys(record: Record<string, unknown>, journalPath: string): void {
  const expectedKeys = new Set([
    "version",
    "state",
    "sessionId",
    "sourceClaudeHome",
    "sourceProjectCwd",
    "manifestSha256",
    "markerPath",
    "markerContent",
    "renames",
    "registryRewrites",
    "completedStepIds",
  ]);
  if (record.version === TOMBSTONE_JOURNAL_VERSION) expectedKeys.add("journalId");
  for (const key of Object.keys(record)) {
    if (!expectedKeys.has(key)) {
      throw new CommitJournalMalformedError(journalPath, `unknown key ${key}`);
    }
  }
  for (const key of expectedKeys) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      throw new CommitJournalMalformedError(journalPath, `missing key ${key}`);
    }
  }
}

function journalStringField(
  record: Record<string, unknown>,
  fieldName: string,
  journalPath: string,
): string {
  const fieldValue = record[fieldName];
  if (typeof fieldValue !== "string" || fieldValue.length === 0) {
    throw new CommitJournalMalformedError(journalPath, `${fieldName} must be a non-empty string`);
  }
  return fieldValue;
}

function journalAbsolutePathField(
  record: Record<string, unknown>,
  fieldName: string,
  journalPath: string,
): string {
  const pathValue = journalStringField(record, fieldName, journalPath);
  if (!isAbsolute(pathValue)) {
    throw new CommitJournalMalformedError(journalPath, `${fieldName} must be absolute`);
  }
  return resolve(pathValue);
}

function journalBase64Field(
  record: Record<string, unknown>,
  fieldName: string,
  journalPath: string,
): Buffer {
  const encodedValue = record[fieldName];
  if (
    typeof encodedValue !== "string" ||
    !/^[A-Za-z0-9+/]*={0,2}$/u.test(encodedValue) ||
    encodedValue.length % 4 !== 0
  ) {
    throw new CommitJournalMalformedError(journalPath, `${fieldName} must be base64`);
  }
  return Buffer.from(encodedValue, "base64");
}

function parseJournalRename(
  serializedRename: unknown,
  renameIndex: number,
  journalPath: string,
): CommitJournalRenamePlan {
  if (!isRecord(serializedRename)) {
    throw new CommitJournalMalformedError(journalPath, `rename ${renameIndex} must be an object`);
  }
  const renameId = journalStringField(serializedRename, "id", journalPath);
  const originalPath = journalAbsolutePathField(serializedRename, "originalPath", journalPath);
  const movedPath = journalAbsolutePathField(serializedRename, "movedPath", journalPath);
  return { id: renameId, originalPath, movedPath };
}

function parseJournalRegistryRewrite(
  serializedRegistryRewrite: unknown,
  registryIndex: number,
  journalPath: string,
): CommitJournalRegistryPlan {
  if (!isRecord(serializedRegistryRewrite)) {
    throw new CommitJournalMalformedError(
      journalPath,
      `registry rewrite ${registryIndex} must be an object`,
    );
  }
  const registryId = journalStringField(serializedRegistryRewrite, "id", journalPath);
  const registryPath = journalAbsolutePathField(serializedRegistryRewrite, "path", journalPath);
  const originalContent = journalBase64Field(
    serializedRegistryRewrite,
    "originalContent",
    journalPath,
  );
  const rewrittenContent = journalBase64Field(
    serializedRegistryRewrite,
    "rewrittenContent",
    journalPath,
  );
  return { id: registryId, path: registryPath, originalContent, rewrittenContent };
}

function parseJournalObject(serialized: Uint8Array, journalPath: string): Record<string, unknown> {
  let parsedValue: unknown;
  try {
    parsedValue = JSON.parse(Buffer.from(serialized).toString("utf8")) as unknown;
  } catch {
    throw new CommitJournalMalformedError(journalPath, "invalid JSON");
  }
  if (!isRecord(parsedValue)) {
    throw new CommitJournalMalformedError(journalPath, "root must be an object");
  }
  return parsedValue;
}

function parseJournalProgress(
  record: Record<string, unknown>,
  expectedStepIds: readonly string[],
  journalPath: string,
): CommitJournalProgress {
  const { state, completedStepIds } = record;
  if (state !== "in-progress" && state !== "complete") {
    throw new CommitJournalMalformedError(journalPath, "state must be in-progress or complete");
  }
  if (
    !Array.isArray(completedStepIds) ||
    !completedStepIds.every((stepId): stepId is string => typeof stepId === "string" && stepId.length > 0)
  ) {
    throw new CommitJournalMalformedError(journalPath, "completed step list is invalid");
  }
  const stepIdSet = new Set(expectedStepIds);
  if (
    stepIdSet.size !== expectedStepIds.length ||
    new Set(completedStepIds).size !== completedStepIds.length ||
    completedStepIds.some((stepId) => !stepIdSet.has(stepId)) ||
    (state === "complete" && completedStepIds.length !== expectedStepIds.length)
  ) {
    throw new CommitJournalMalformedError(journalPath, "step ids do not match the plan");
  }
  return { state, completedStepIds };
}

function parseCommitJournalBytes(
  serializedJournal: Uint8Array,
  journalPath: string,
): CommitJournalRecord {
  const parsedValue = parseJournalObject(serializedJournal, journalPath);
  requireJournalKeys(parsedValue, journalPath);
  const { version } = parsedValue;
  if (version !== TOMBSTONE_JOURNAL_VERSION && version !== LEGACY_TOMBSTONE_JOURNAL_VERSION) {
    throw new CommitJournalMalformedError(journalPath, "unsupported journal version");
  }
  const journalId = version === LEGACY_TOMBSTONE_JOURNAL_VERSION
    ? sha256(serializedJournal)
    : journalStringField(parsedValue, "journalId", journalPath);
  if (version === TOMBSTONE_JOURNAL_VERSION && !/^[0-9a-f]{32}$/u.test(journalId)) {
    throw new CommitJournalMalformedError(journalPath, "journal id is invalid");
  }
  const sessionId = journalStringField(parsedValue, "sessionId", journalPath);
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new CommitJournalMalformedError(journalPath, "session id is invalid");
  }
  const sourceClaudeHome = journalAbsolutePathField(parsedValue, "sourceClaudeHome", journalPath);
  const sourceProjectCwd = journalAbsolutePathField(parsedValue, "sourceProjectCwd", journalPath);
  const manifestSha256 = journalStringField(parsedValue, "manifestSha256", journalPath);
  if (!SHA256_PATTERN.test(manifestSha256)) {
    throw new CommitJournalMalformedError(journalPath, "manifest digest is invalid");
  }
  const markerPath = journalAbsolutePathField(parsedValue, "markerPath", journalPath);
  const markerContent = journalStringField(parsedValue, "markerContent", journalPath);
  journalBase64Field(parsedValue, "markerContent", journalPath);
  const serializedRenames = parsedValue.renames;
  const serializedRegistryRewrites = parsedValue.registryRewrites;
  if (!Array.isArray(serializedRenames) || !Array.isArray(serializedRegistryRewrites)) {
    throw new CommitJournalMalformedError(journalPath, "plan arrays are invalid");
  }
  const renames = serializedRenames.map((serializedRename, renameIndex) =>
    parseJournalRename(serializedRename, renameIndex, journalPath),
  );
  const registryRewrites = serializedRegistryRewrites.map(
    (serializedRegistryRewrite, registryIndex) =>
      parseJournalRegistryRewrite(serializedRegistryRewrite, registryIndex, journalPath),
  );
  const expectedStepIds = journalSteps({ renames, registryRewrites, markerPath }).map((step) => step.id);
  return {
    ...parseJournalProgress(parsedValue, expectedStepIds, journalPath),
    version,
    journalId,
    sessionId,
    sourceClaudeHome,
    sourceProjectCwd,
    manifestSha256,
    markerPath,
    markerContent,
    renames,
    registryRewrites,
  };
}

async function readCommitJournal(journalPath: string): Promise<CommitJournalSnapshot | undefined> {
  const baseBytes = await readFile(journalPath).catch((error: unknown) => {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  });
  if (baseBytes === undefined) return undefined;
  try {
    const journal = parseCommitJournalBytes(baseBytes, journalPath);
    const baseHasProgress = journal.completedStepIds.length > 0;
    const checkpoints = await listCommitJournalCheckpoints(journalPath, journal.journalId);
    const checkpoint = checkpoints.at(-1);
    if (checkpoint === undefined) return { journal, baseHasProgress, checkpoints, sequence: 0 };
    const content = await readFile(checkpoint.path).catch((error: unknown) => {
      if (errorCode(error) === "ENOENT") {
        throw new CommitRecoveryError(`commit journal checkpoint disappeared: ${checkpoint.path}`);
      }
      throw error;
    });
    const progress = parseJournalProgress(
      parseJournalObject(content, checkpoint.path),
      journalSteps(journal).map((step) => step.id),
      checkpoint.path,
    );
    return { journal: { ...journal, ...progress }, baseHasProgress, checkpoints, sequence: checkpoint.sequence };
  } catch (error: unknown) {
    if (error instanceof CommitJournalMalformedError) {
      throw new CommitRecoveryError(
        `commit journal requires recovery: ${journalPath} (${error.message})`,
      );
    }
    throw error;
  }
}

function journalRenameStep(renamePlan: CommitJournalRenamePlan): CommitStep {
  return { id: renamePlan.id, kind: "rename", path: renamePlan.originalPath };
}

function journalSteps(journal: Pick<CommitJournalRecord, "renames" | "registryRewrites" | "markerPath">): readonly CommitStep[] {
  return [
    ...journal.renames.map((renamePlan) => journalRenameStep(renamePlan)),
    { id: "marker", kind: "marker", path: journal.markerPath },
    ...journal.registryRewrites.map((registryRewrite) => ({
      id: registryRewrite.id,
      kind: "registry" as const,
      path: registryRewrite.path,
    })),
  ];
}

function createCommitJournal(
  manifest: MovementManifest,
  sourceClaudeHome: string,
  receipt: TransferReceipt,
  markerPath: string,
  renames: readonly SourceTombstoneEntry[],
  registryRewrites: readonly RegistryRewrite[],
): CommitJournalRecord {
  return {
    version: TOMBSTONE_JOURNAL_VERSION,
    journalId: randomUUID().replaceAll("-", ""),
    state: "in-progress",
    sessionId: manifest.sessionId,
    sourceClaudeHome,
    sourceProjectCwd: resolve(manifest.sourceProjectCwd),
    manifestSha256: manifest.manifestSha256,
    markerPath,
    markerContent: markerBytes(receipt).toString("base64"),
    renames: renames.map((entry, entryIndex) => ({ ...entry, id: `rename-${entryIndex}` })),
    registryRewrites: registryRewrites.map((registryRewrite, registryIndex) => ({
      ...registryRewrite,
      id: `registry-${registryIndex}`,
    })),
    completedStepIds: [],
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function createRegistryRewrite(
  registryPath: string,
  originalContent: Buffer,
  sourceClaudeHome: string,
  sourceProjectCwd: string,
  sessionId: string,
  receipt: TransferReceipt,
): RegistryRewrite {
  const registryText = originalContent.toString("utf8");
  if (!Buffer.from(registryText, "utf8").equals(originalContent)) {
    throw new SourceRegistryError(registryPath, "candidate is not valid UTF-8 text");
  }
  const rewritePlan = createPathRewritePlan({
    sourceClaudeHome,
    sourceProjectCwd,
    targetClaudeHome: receipt.targetClaudeHome,
    targetProjectCwd: receipt.targetProjectCwd,
  });
  const registryLines = registryText.split("\n");
  const hasTrailingNewline = registryLines.at(-1) === "";
  const recordLineCount = hasTrailingNewline ? registryLines.length - 1 : registryLines.length;
  const rewrittenLines = [...registryLines];
  let matchingRecordCount = 0;
  for (let lineIndex = 0; lineIndex < recordLineCount; lineIndex += 1) {
    const registryLine = registryLines[lineIndex];
    if (registryLine === undefined) {
      throw new SourceRegistryError(registryPath, `missing line ${lineIndex + 1}`);
    }
    const jsonLine = registryLine.endsWith("\r") ? registryLine.slice(0, -1) : registryLine;
    let parsedLine: unknown;
    try {
      parsedLine = JSON.parse(jsonLine) as unknown;
    } catch {
      throw new SourceRegistryError(registryPath, `malformed JSON at line ${lineIndex + 1}`);
    }
    if (!isRecord(parsedLine)) {
      throw new SourceRegistryError(registryPath, `registry record at line ${lineIndex + 1} is not an object`);
    }
    const recordSessionId = parsedLine.sessionId;
    if (recordSessionId !== undefined && typeof recordSessionId !== "string") {
      throw new SourceRegistryError(registryPath, `sessionId at line ${lineIndex + 1} is not a string`);
    }
    if (recordSessionId !== sessionId) {
      continue;
    }
    matchingRecordCount += 1;
    const rewritten = rewriteBytesWithCount(Buffer.from(registryLine, "utf8"), rewritePlan);
    if (rewritten.count === 0) {
      throw new SourceRegistryError(
        registryPath,
        `session ${sessionId} at line ${lineIndex + 1} has no recognized source location`,
      );
    }
    rewrittenLines[lineIndex] = rewritten.content.toString("utf8");
  }
  if (matchingRecordCount === 0) {
    throw new SourceRegistryError(registryPath, `no record matches session ${sessionId}`);
  }
  return {
    path: registryPath,
    originalContent,
    rewrittenContent: Buffer.from(rewrittenLines.join("\n"), "utf8"),
  };
}

async function inventoryRegistryRewrite(
  sourceClaudeHome: string,
  sourceProjectCwd: string,
  sessionId: string,
  receipt: TransferReceipt,
): Promise<readonly RegistryRewrite[]> {
  const registryPath = join(sourceClaudeHome, HISTORY_INDEX_FILE_NAME);
  let registryStats: Awaited<ReturnType<typeof lstat>>;
  try {
    registryStats = await lstat(registryPath);
  } catch (error: unknown) {
    if (errorCode(error) === "ENOENT") {
      throw new SourceRegistryError(registryPath, "registry file is absent");
    }
    throw error;
  }
  if (!registryStats.isFile()) {
    throw new SourceRegistryError(registryPath, "candidate is not a regular file");
  }
  const originalContent = await readFile(registryPath);
  return [
    createRegistryRewrite(
      registryPath,
      originalContent,
      sourceClaudeHome,
      sourceProjectCwd,
      sessionId,
      receipt,
    ),
  ];
}

async function rollbackSourceRename(
  entry: SourceTombstoneEntry,
  renameSourcePath: SourcePathRenamer,
): Promise<string | undefined> {
  let movedPathExists: boolean;
  let originalPathExists: boolean;
  try {
    movedPathExists = await pathExists(entry.movedPath);
    originalPathExists = await pathExists(entry.originalPath);
  } catch (error: unknown) {
    return `${entry.originalPath}: ${errorMessage(error)}`;
  }
  if (!movedPathExists && !originalPathExists) {
    return `${entry.originalPath}: both original and moved paths are absent`;
  }
  if (!movedPathExists) {
    return undefined;
  }
  if (originalPathExists) {
    return `${entry.originalPath}: both original and moved paths are present`;
  }
  try {
    await renameSourcePath(entry.movedPath, entry.originalPath);
    return undefined;
  } catch (error: unknown) {
    return `${entry.originalPath}: ${errorMessage(error)}`;
  }
}

async function registryRewritePlanForRecovery(
  sourceClaudeHome: string,
  sourceProjectCwd: string,
  sessionId: string,
  receipt: TransferReceipt,
): Promise<readonly RegistryRewrite[]> {
  const registryPath = join(sourceClaudeHome, HISTORY_INDEX_FILE_NAME);
  const currentContent = await readFile(registryPath);
  const rewritePlan = createPathRewritePlan({
    sourceClaudeHome,
    sourceProjectCwd,
    targetClaudeHome: receipt.targetClaudeHome,
    targetProjectCwd: receipt.targetProjectCwd,
  });
  const registryText = currentContent.toString("utf8");
  if (!Buffer.from(registryText, "utf8").equals(currentContent)) {
    throw new SourceRegistryError(registryPath, "candidate is not valid UTF-8 text");
  }
  const inversePlan = rewritePlan.map((replacement) => ({
    from: replacement.to,
    to: replacement.from,
  }));
  const registryLines = registryText.split("\n");
  const hasTrailingNewline = registryLines.at(-1) === "";
  const recordLineCount = hasTrailingNewline ? registryLines.length - 1 : registryLines.length;
  const originalLines = [...registryLines];
  for (let lineIndex = 0; lineIndex < recordLineCount; lineIndex += 1) {
    const registryLine = registryLines[lineIndex];
    if (registryLine === undefined) {
      throw new SourceRegistryError(registryPath, `missing line ${lineIndex + 1}`);
    }
    const jsonLine = registryLine.endsWith("\r") ? registryLine.slice(0, -1) : registryLine;
    let parsedLine: unknown;
    try {
      parsedLine = JSON.parse(jsonLine) as unknown;
    } catch {
      continue;
    }
    if (!isRecord(parsedLine) || parsedLine.sessionId !== sessionId) {
      continue;
    }
    const inverseRewrite = rewriteBytesWithCount(Buffer.from(registryLine, "utf8"), inversePlan);
    if (inverseRewrite.count > 0) {
      originalLines[lineIndex] = inverseRewrite.content.toString("utf8");
    }
  }
  const originalContent = Buffer.from(originalLines.join("\n"), "utf8");
  return [
    createRegistryRewrite(
      registryPath,
      originalContent,
      sourceClaudeHome,
      sourceProjectCwd,
      sessionId,
      receipt,
    ),
  ];
}

function journalPlanMatchesCommit(
  journal: CommitJournalRecord,
  { manifest, sourceClaudeHome, markerPath, tombstoneEntries, receipt }: CommitSessionContext,
): boolean {
  if (
    journal.sessionId !== manifest.sessionId ||
    journal.sourceClaudeHome !== sourceClaudeHome ||
    journal.sourceProjectCwd !== resolve(manifest.sourceProjectCwd) ||
    journal.manifestSha256 !== manifest.manifestSha256 ||
    journal.markerPath !== markerPath ||
    !Buffer.from(journal.markerContent, "base64").equals(markerBytes(receipt)) ||
    journal.renames.length === 0
  ) {
    return false;
  }
  let renameIndex = 0;
  for (const entry of tombstoneEntries) {
    const renamePlan = journal.renames[renameIndex];
    if (renamePlan?.originalPath === entry.originalPath) {
      if (renamePlan.id !== `rename-${renameIndex}` || renamePlan.movedPath !== entry.movedPath) return false;
      renameIndex += 1;
    }
  }
  if (renameIndex !== journal.renames.length) return false;
  const registry = journal.registryRewrites[0];
  const registryPath = join(sourceClaudeHome, HISTORY_INDEX_FILE_NAME);
  if (journal.registryRewrites.length !== 1 || registry?.path !== registryPath || registry.id !== "registry-0") return false;
  try {
    const expected = createRegistryRewrite(
      registryPath, registry.originalContent, sourceClaudeHome, journal.sourceProjectCwd, journal.sessionId, receipt,
    );
    return registry.rewrittenContent.equals(expected.rewrittenContent);
  } catch (error: unknown) {
    if (error instanceof SourceRegistryError) return false;
    throw error;
  }
}

async function incompleteJournalMatchesSource(
  journal: CommitJournalRecord,
  { manifest, sourceClaudeHome, tombstoneEntries, receipt }: CommitSessionContext,
): Promise<boolean> {
  for (const entry of tombstoneEntries) {
    if (!journal.renames.some((renamePlan) => renamePlan.originalPath === entry.originalPath) &&
        (await pathExists(entry.originalPath) || await pathExists(entry.movedPath))) return false;
  }
  let expectedRegistryRewrites: readonly RegistryRewrite[];
  try {
    expectedRegistryRewrites = await registryRewritePlanForRecovery(
      sourceClaudeHome,
      resolve(manifest.sourceProjectCwd),
      manifest.sessionId,
      receipt,
    );
  } catch (error: unknown) {
    if (error instanceof SourceRegistryError || errorCode(error) === "ENOENT") {
      return false;
    }
    throw error;
  }
  if (journal.registryRewrites.length !== expectedRegistryRewrites.length) {
    return false;
  }
  return journal.registryRewrites.every((registryRewrite, registryIndex) => {
    const expectedRegistryRewrite = expectedRegistryRewrites[registryIndex];
    return (
      expectedRegistryRewrite !== undefined &&
      registryRewrite.id === `registry-${registryIndex}` &&
      registryRewrite.path === expectedRegistryRewrite.path &&
      registryRewrite.originalContent.equals(expectedRegistryRewrite.originalContent) &&
      registryRewrite.rewrittenContent.equals(expectedRegistryRewrite.rewrittenContent)
    );
  });
}

async function reconcileRenameStep(
  renamePlan: CommitJournalRenamePlan,
  renameSourcePath: SourcePathRenamer,
  stepAlreadyCompleted: boolean,
): Promise<void> {
  const originalPathExists = await pathExists(renamePlan.originalPath);
  const movedPathExists = await pathExists(renamePlan.movedPath);
  if (movedPathExists && originalPathExists) {
    throw new CommitRecoveryError(
      `source rename has both original and moved paths: ${renamePlan.originalPath}`,
    );
  }
  if (stepAlreadyCompleted && (!movedPathExists || originalPathExists)) {
    throw new CommitRecoveryError(
      `journal marks source rename incomplete on disk: ${renamePlan.originalPath}`,
    );
  }
  if (movedPathExists) {
    return;
  }
  if (!originalPathExists) {
    throw new CommitRecoveryError(
      `source rename has neither original nor moved path: ${renamePlan.originalPath}`,
    );
  }
  await renameSourcePath(renamePlan.originalPath, renamePlan.movedPath);
}

async function reconcileMarkerStep(
  journal: CommitJournalRecord,
  markerWriter: CommitFileWriter,
  stepAlreadyCompleted: boolean,
): Promise<void> {
  const expectedMarker = Buffer.from(journal.markerContent, "base64");
  const markerExists = await pathExists(journal.markerPath);
  if (markerExists) {
    let actualMarker: Buffer;
    try {
      actualMarker = await readFile(journal.markerPath);
    } catch (error: unknown) {
      throw new CommitRecoveryError(
        `unable to read marker ${journal.markerPath}: ${errorMessage(error)}`,
      );
    }
    if (!actualMarker.equals(expectedMarker)) {
      throw new CommitRecoveryError(`marker content differs from the commit journal: ${journal.markerPath}`);
    }
    return;
  }
  if (stepAlreadyCompleted) {
    throw new CommitRecoveryError(`journal marks marker missing on disk: ${journal.markerPath}`);
  }
  await markerWriter(journal.markerPath, expectedMarker);
}

async function reconcileRegistryStep(
  registryRewrite: CommitJournalRegistryPlan,
  registryWriter: CommitFileWriter,
  stepAlreadyCompleted: boolean,
): Promise<void> {
  let currentContent: Buffer;
  try {
    currentContent = await readFile(registryRewrite.path);
  } catch (error: unknown) {
    throw new CommitRecoveryError(
      `unable to read registry ${registryRewrite.path}: ${errorMessage(error)}`,
    );
  }
  if (currentContent.equals(registryRewrite.rewrittenContent)) {
    return;
  }
  if (stepAlreadyCompleted) {
    throw new CommitRecoveryError(`journal marks registry rewrite incomplete on disk: ${registryRewrite.path}`);
  }
  if (!currentContent.equals(registryRewrite.originalContent)) {
    throw new CommitRecoveryError(`registry changed outside the commit plan: ${registryRewrite.path}`);
  }
  await registryWriter(registryRewrite.path, registryRewrite.rewrittenContent);
}

async function rollbackRegistryRewrites(
  journal: CommitJournalRecord,
  failures: string[],
  verifyOwnership: () => Promise<void>,
): Promise<void> {
  for (const registryRewrite of [...journal.registryRewrites].reverse()) {
    try {
      const currentContent = await readFile(registryRewrite.path);
      if (currentContent.equals(registryRewrite.rewrittenContent)) {
        await verifyOwnership();
        await writeAtomicFile(registryRewrite.path, registryRewrite.originalContent);
      }
    } catch (error: unknown) {
      if (error instanceof CommitInProgressError) throw error;
      failures.push(`${registryRewrite.path}: ${errorMessage(error)}`);
    }
  }
}

async function rollbackMarkerStep(
  journal: CommitJournalRecord,
  failures: string[],
  verifyOwnership: () => Promise<void>,
): Promise<void> {
  try {
    if (!(await pathExists(journal.markerPath))) return;
    const actualMarker = await readFile(journal.markerPath);
    const expectedMarker = Buffer.from(journal.markerContent, "base64");
    if (!actualMarker.equals(expectedMarker)) {
      failures.push(`${journal.markerPath}: marker has unexpected bytes`);
      return;
    }
    await verifyOwnership();
    await unlink(journal.markerPath);
  } catch (error: unknown) {
    if (error instanceof CommitInProgressError) throw error;
    failures.push(`${journal.markerPath}: ${errorMessage(error)}`);
  }
}

async function rollbackCommit(
  journal: CommitJournalRecord,
  transaction: CommitTransactionOptions,
): Promise<readonly string[]> {
  const { verifyOwnership, renameSourcePath, createdMarkerDirectories, journalWriter } = transaction;
  await verifyOwnership();
  // Recovery must reconcile disk state if the owner dies during undo.
  await journalWriter({ state: "in-progress", completedStepIds: [] });
  const failures: string[] = [];
  await rollbackRegistryRewrites(journal, failures, verifyOwnership);
  await rollbackMarkerStep(journal, failures, verifyOwnership);
  for (const renamePlan of [...journal.renames].reverse()) {
    await verifyOwnership();
    const failure = await rollbackSourceRename(renamePlan, renameSourcePath);
    if (failure !== undefined) failures.push(failure);
  }
  if (createdMarkerDirectories.length > 0) await verifyOwnership();
  failures.push(...await removeCreatedPaths([], createdMarkerDirectories));
  return failures;
}

function commitResult(
  journal: CommitJournalRecord,
  receipt: TransferReceipt,
  claimReleaseDeferred: boolean,
  journalCleanupFailures: readonly string[],
): CommitResult {
  return {
    sessionId: journal.sessionId,
    targetClaudeHome: receipt.targetClaudeHome,
    targetProjectCwd: receipt.targetProjectCwd,
    markerPath: journal.markerPath,
    tombstonedPaths: journal.renames.map((renamePlan) => renamePlan.originalPath),
    repointedRegistryPaths: journal.registryRewrites.map((registryRewrite) => registryRewrite.path),
    claimReleaseDeferred,
    journalCleanupFailures,
  };
}

interface CommitSessionContext {
  readonly manifest: MovementManifest;
  readonly receipt: TransferReceipt;
  readonly sourceClaudeHome: string;
  readonly tombstoneEntries: readonly SourceTombstoneEntry[];
  readonly markerPath: string;
  readonly journalPath: string;
}

interface CommitJournalState {
  journal: CommitJournalRecord;
  readonly baseHasProgress: boolean;
  sequence: number;
  rolledBack: boolean;
}

type CommitStepReconciler = (stepAlreadyCompleted: boolean) => Promise<void>;

interface CommitStepExecutionOptions {
  readonly journalWriter: CommitJournalWriter;
  readonly markerWriter: CommitFileWriter;
  readonly registryWriter: CommitFileWriter;
  readonly verifyOwnership: () => Promise<void>;
  readonly afterCommitStep: CommitStepHook | undefined;
}

interface CommitTransactionOptions extends CommitStepExecutionOptions {
  readonly renameSourcePath: SourcePathRenamer;
  readonly createdMarkerDirectories: readonly string[];
}

async function readCommitSessionContext(
  options: CommitOptions,
): Promise<CommitSessionContext> {
  const bundlePath = assertAbsolutePath(options.bundle, "bundle");
  const sourceClaudeHome = assertAbsolutePath(options.claudeHome, "Claude home");
  const manifest = await readManifest(bundlePath);
  const receipt = await readTransferReceipt(bundlePath, manifest);
  await options.onReceiptVerified?.(receipt);
  const manifestSourceClaudeHome = resolve(manifest.sourceClaudeHome);
  if (manifestSourceClaudeHome !== sourceClaudeHome) {
    throw new InvalidArgumentError(
      `source Claude home does not match the bundle: ${sourceClaudeHome}`,
    );
  }
  assertNonOverlappingRoots({
    sourceClaudeHome: manifestSourceClaudeHome,
    sourceProjectCwd: manifest.sourceProjectCwd,
    targetClaudeHome: receipt.targetClaudeHome,
    targetProjectCwd: receipt.targetProjectCwd,
  });

  const tombstoneEntries = sourceTombstoneEntries(
    sourceClaudeHome,
    manifest.sourceProjectSlug,
    manifest.sessionId,
  );
  const markerPath = markerPathForTranscript(
    tombstoneEntries[0]!.originalPath,
    manifest.sessionId,
  );
  const journalPath = journalPathForSession(sourceClaudeHome, manifest.sessionId);
  return {
    manifest,
    receipt,
    sourceClaudeHome,
    tombstoneEntries,
    markerPath,
    journalPath,
  };
}

async function requireMatchingCommitJournal(
  context: CommitSessionContext,
  snapshot: CommitJournalSnapshot,
): Promise<void> {
  const { journal } = snapshot;
  if (!journalPlanMatchesCommit(journal, context) ||
      (journal.state !== "complete" && !(await incompleteJournalMatchesSource(journal, context)))) {
    throw new CommitRecoveryError(
      `commit journal does not match the requested session: ${context.journalPath}`,
    );
  }
}

function alreadyTombstoned(context: CommitSessionContext, claimReleaseDeferred: boolean): SessionAlreadyTombstonedError {
  return new SessionAlreadyTombstonedError(
    context.manifest.sessionId,
    context.tombstoneEntries[0]!.movedPath,
    claimReleaseDeferred,
  );
}

async function rejectWhenJournalGuardBusy(
  context: CommitSessionContext,
  busy: CommitInProgressError,
  warnings: Map<string, string>,
): Promise<never> {
  try {
    const snapshot = await readCommitJournal(context.journalPath);
    if (snapshot?.journal.state !== "complete") throw busy;
    await requireMatchingCommitJournal(context, snapshot);
  } catch {
    // Only an immutable terminal snapshot can decide the outcome without the guard.
    throw busy;
  }
  warnings.set(journalClaimPath(context.journalPath), "claim cleanup deferred while the journal guard is held");
  throw alreadyTombstoned(context, true);
}

async function reserveJournalCheckpoints(
  context: CommitSessionContext,
  snapshot: CommitJournalSnapshot,
  warnings: Map<string, string>,
): Promise<void> {
  const steps = journalSteps(snapshot.journal).length;
  const needed = steps - snapshot.journal.completedStepIds.length + 1;
  const retained = await retireCommitJournalCheckpoints(snapshot.checkpoints, warnings);
  const checkpointCount = retained.length + Number(snapshot.sequence > 0);
  if (checkpointCount + needed > steps + 3) {
    throw new CommitCleanupContentionError(retained);
  }
  if (!Number.isSafeInteger(snapshot.sequence + needed)) {
    throw new CommitRecoveryError(`commit journal checkpoint sequence exhausted: ${context.journalPath}`);
  }
}

async function claimCommitJournal(
  context: CommitSessionContext,
  claimToken: string,
  warnings: Map<string, string>,
): Promise<CommitJournalSnapshot | undefined> {
  const { journalPath, manifest } = context;
  const claimPath = journalClaimPath(journalPath);
  const guard = await acquireJournalGuard(context).catch((error: unknown) => {
    if (error instanceof CommitInProgressError) return rejectWhenJournalGuardBusy(context, error, warnings);
    throw error;
  });
  try {
    const observed = await readCommitJournalClaim(claimPath);
    // Check liveness before selecting progress. A live owner can still publish or exit.
    const live = journalClaimIsLive(observed?.claim);
    const snapshot = await readCommitJournal(journalPath);
    if (live && snapshot?.journal.state !== "complete") {
      throw new CommitInProgressError(manifest.sessionId, journalPath, observed?.claim?.pid);
    }
    if (snapshot !== undefined) {
      await requireMatchingCommitJournal(context, snapshot);
      if (snapshot.journal.state === "complete") {
        const release = await finishJournalClaim(context, observed, { ...snapshot, rolledBack: false }, warnings);
        throw alreadyTombstoned(context, release !== "settled");
      }
      await reserveJournalCheckpoints(context, snapshot, warnings);
    }
    if (observed !== undefined) await removeJournalClaim(claimPath, observed);
    await mkdir(dirname(journalPath), { recursive: true });
    try {
      const content = Buffer.from(`${JSON.stringify({ pid: process.pid, token: claimToken })}\n`);
      await writeNewCommitJournal(claimPath, content, warnings);
    } catch (error: unknown) {
      if (isAtomicPublishUnsupported(error)) throwPublishError(error, manifest.sessionId, claimPath);
      if (errorCode(error) === "EEXIST") throw new CommitInProgressError(manifest.sessionId, journalPath);
      throw error;
    }
    return snapshot;
  } finally {
    await releaseJournalGuard(guard, context, warnings);
  }
}

async function findExistingCommitEntries(
  tombstoneEntries: readonly SourceTombstoneEntry[],
  sourceClaudeHome: string,
  sessionId: string,
): Promise<SourceTombstoneEntry[]> {
  const existingEntries: SourceTombstoneEntry[] = [];
  for (const tombstoneEntry of tombstoneEntries) {
    const originalPathExists = await pathExists(tombstoneEntry.originalPath);
    const movedPathExists = await pathExists(tombstoneEntry.movedPath);
    if (movedPathExists) {
      throw new SessionLayoutError(
        `Unjournaled tombstone exists at source path: ${tombstoneEntry.movedPath}`,
      );
    }
    if (originalPathExists) {
      existingEntries.push(tombstoneEntry);
    }
  }
  if (existingEntries.length === 0) {
    throw new SessionLayoutError(
      `No source session paths exist for session ${sessionId}: ${sourceClaudeHome}`,
    );
  }
  return existingEntries;
}

async function planNewCommitJournal(context: CommitSessionContext): Promise<CommitJournalRecord> {
  const { manifest, tombstoneEntries, sourceClaudeHome, markerPath, receipt } = context;
  const existingEntries = await findExistingCommitEntries(tombstoneEntries, sourceClaudeHome, manifest.sessionId);
  if (await pathExists(markerPath)) {
    throw new SessionLayoutError(`Unjournaled tombstone marker exists: ${markerPath}`);
  }
  const registryRewrites = await inventoryRegistryRewrite(
    sourceClaudeHome,
    resolve(manifest.sourceProjectCwd),
    manifest.sessionId,
    receipt,
  );
  return createCommitJournal(manifest, sourceClaudeHome, receipt, markerPath, existingEntries, registryRewrites);
}

async function prepareCommitJournal(
  context: CommitSessionContext,
  snapshot: CommitJournalSnapshot | undefined,
  createdMarkerDirectories: string[],
  warnings: Map<string, string>,
): Promise<CommitJournalState> {
  if (snapshot !== undefined) return { ...snapshot, rolledBack: false };
  const journal = await planNewCommitJournal(context);
  await ensureDirectory(dirname(context.markerPath), createdMarkerDirectories);
  await writeNewCommitJournal(context.journalPath, serializeCommitJournal(journal), warnings);
  return { journal, sequence: 0, baseHasProgress: false, rolledBack: false };
}

async function commitJournalStep(
  journalState: CommitJournalState,
  step: CommitStep,
  reconcileStep: CommitStepReconciler,
  execution: CommitStepExecutionOptions,
): Promise<void> {
  const { completedStepIds } = journalState.journal;
  const stepAlreadyCompleted = completedStepIds.includes(step.id);
  await execution.verifyOwnership();
  await reconcileStep(stepAlreadyCompleted);
  if (!stepAlreadyCompleted) {
    await execution.journalWriter({ state: "in-progress", completedStepIds: [...completedStepIds, step.id] });
  }
  await execution.afterCommitStep?.(step);
}

async function executeCommitSteps(
  journalState: CommitJournalState,
  execution: CommitStepExecutionOptions,
  renameSourcePath: SourcePathRenamer,
): Promise<void> {
  for (const renamePlan of journalState.journal.renames) {
    const step = journalRenameStep(renamePlan);
    await commitJournalStep(
      journalState,
      step,
      (stepAlreadyCompleted) => reconcileRenameStep(renamePlan, renameSourcePath, stepAlreadyCompleted),
      execution,
    );
  }

  const markerStep: CommitStep = { id: "marker", kind: "marker", path: journalState.journal.markerPath };
  await commitJournalStep(
    journalState,
    markerStep,
    (stepAlreadyCompleted) =>
      reconcileMarkerStep(journalState.journal, execution.markerWriter, stepAlreadyCompleted),
    execution,
  );

  for (const registryRewrite of journalState.journal.registryRewrites) {
    const registryStep: CommitStep = {
      id: registryRewrite.id,
      kind: "registry",
      path: registryRewrite.path,
    };
    await commitJournalStep(
      journalState,
      registryStep,
      (stepAlreadyCompleted) =>
        reconcileRegistryStep(registryRewrite, execution.registryWriter, stepAlreadyCompleted),
      execution,
    );
  }
}

async function executeCommitTransaction(
  journalState: CommitJournalState,
  transaction: CommitTransactionOptions,
): Promise<void> {
  try {
    await executeCommitSteps(journalState, transaction, transaction.renameSourcePath);
    await transaction.verifyOwnership();
    await transaction.journalWriter({
      state: "complete",
      completedStepIds: journalSteps(journalState.journal).map((step) => step.id),
    });
  } catch (error: unknown) {
    if (error instanceof CommitInProgressError || error instanceof CommitInterruptedError) throw error;
    const failures = await rollbackCommit(journalState.journal, transaction)
      .catch((rollbackError: unknown) => [errorMessage(rollbackError)]);
    journalState.rolledBack = failures.length === 0;
    if (failures.length === 0) throw error;
    const failureMessage = `${errorMessage(error)}; rollback failed: ${failures.join(", ")}`;
    if (error instanceof CommitRecoveryError) {
      error.message = failureMessage;
      throw error;
    }
    throw new MovementError(failureMessage);
  }
}

type JournalClaimRelease = "settled" | "retry" | "failed";

function journalReleaseFailure(claimPath: string, error: unknown, warnings: Map<string, string>): JournalClaimRelease {
  warnings.set(claimPath, errorMessage(error));
  return error instanceof CommitInProgressError || errorCode(error) === "EBUSY" ? "retry" : "failed";
}

async function finishJournalClaim(
  context: CommitSessionContext,
  observed: CommitJournalClaimObservation | undefined,
  state: CommitJournalState | undefined,
  warnings: Map<string, string>,
): Promise<JournalClaimRelease> {
  const { journalPath } = context;
  if (state !== undefined) {
    try {
      const checkpoints = await listCommitJournalCheckpoints(journalPath, state.journal.journalId);
      const retained = await retireCommitJournalCheckpoints(checkpoints, warnings);
      const latest = checkpoints.at(-1);
      if (state.rolledBack && !state.baseHasProgress && retained.length === 0 &&
          latest?.sequence === state.sequence && await removeJournalFile(latest.path, warnings)) {
        await removeJournalFile(journalPath, warnings);
      }
    } catch (error: unknown) {
      warnings.set(journalPath, errorMessage(error));
    }
  }
  if (observed === undefined) return "settled";
  const claimPath = journalClaimPath(journalPath);
  try {
    await removeJournalClaim(claimPath, observed);
    return "settled";
  } catch (error: unknown) {
    return journalReleaseFailure(claimPath, error, warnings);
  }
}

async function releaseOwnedCommitJournal(
  context: CommitSessionContext,
  claimToken: string,
  state: CommitJournalState | undefined,
  warnings: Map<string, string>,
): Promise<JournalClaimRelease> {
  const claimPath = journalClaimPath(context.journalPath);
  let guard: ClaimMutexLease | undefined;
  try {
    if ((await readCommitJournalClaim(claimPath))?.claim?.token !== claimToken) return "settled";
    guard = await acquireJournalGuard(context, true);
    const observed = await readCommitJournalClaim(claimPath);
    if (observed?.claim?.token !== claimToken) return "settled";
    return await finishJournalClaim(context, observed, state, warnings);
  } catch (error: unknown) {
    return journalReleaseFailure(claimPath, error, warnings);
  } finally {
    if (guard !== undefined) await releaseJournalGuard(guard, context, warnings);
  }
}

function retryCommitClaimRelease(
  context: CommitSessionContext,
  claimToken: string,
  state: CommitJournalState | undefined,
  schedule: CommitClaimRetryScheduler,
): void {
  // A relinquishing owner may still be alive when a contender reclaims its token.
  schedule(async () => {
    if (!relinquishingCommitClaims.has(claimToken)) return;
    const warnings = new Map<string, string>();
    const outcome = await releaseOwnedCommitJournal(context, claimToken, state, warnings);
    if (outcome === "failed") process.emitWarning(`Journal claim release stopped: ${formatJournalWarnings(warnings).join(", ")}`);
    if (outcome === "retry" && relinquishingCommitClaims.has(claimToken)) {
      retryCommitClaimRelease(context, claimToken, state, schedule);
    }
    if (outcome === "settled") relinquishingCommitClaims.delete(claimToken);
  });
}

const scheduleClaimReleaseRetry: CommitClaimRetryScheduler = (retry) => {
  setTimeout(() => { void retry(); }, 100).unref();
};

export async function commitSession(options: CommitOptions): Promise<CommitResult> {
  const context = await readCommitSessionContext(options);
  const { journalPath, manifest, receipt } = context;
  const claimToken = randomUUID();
  const warnings = new Map<string, string>();
  const createdMarkerDirectories: string[] = [];
  let journalState: CommitJournalState | undefined;
  let claimReleaseDeferred: boolean;
  try {
    const snapshot = await claimCommitJournal(context, claimToken, warnings);
    try {
      journalState = await prepareCommitJournal(context, snapshot, createdMarkerDirectories, warnings);
      await executeCommitTransaction(journalState, {
        journalWriter: createCommitJournalWriter(journalPath, journalState, warnings),
        markerWriter: options.writeMarkerFile ?? writeAtomicFile,
        registryWriter: options.writeRegistryFile ?? writeAtomicFile,
        verifyOwnership: () => assertCommitJournalOwnership(journalPath, manifest.sessionId, claimToken),
        afterCommitStep: options.afterCommitStep,
        renameSourcePath: options.renameSourcePath ?? defaultRenameSourcePath,
        createdMarkerDirectories,
      });
    } finally {
      if (journalState === undefined) {
        try {
          const failures = await removeCreatedPaths([], createdMarkerDirectories);
          if (failures.length > 0) warnings.set(context.markerPath, failures.join(", "));
        } catch (error: unknown) {
          warnings.set(context.markerPath, errorMessage(error));
        }
      }
      const release = await releaseOwnedCommitJournal(context, claimToken, journalState, warnings);
      claimReleaseDeferred = release !== "settled";
      if (claimReleaseDeferred && journalState?.journal.state !== "complete") {
        relinquishingCommitClaims.add(claimToken);
        if (release === "retry") retryCommitClaimRelease(context, claimToken, journalState, options.scheduleClaimReleaseRetry ?? scheduleClaimReleaseRetry);
      }
    }
    return commitResult(journalState.journal, receipt, claimReleaseDeferred, formatJournalWarnings(warnings));
  } catch (error: unknown) {
    if (warnings.size === 0) throw error;
    const details = formatJournalWarnings(warnings).join(", ");
    if (error instanceof Error) {
      error.message += `; journal cleanup deferred: ${details}`;
      throw error;
    }
    throw new MovementError(`${errorMessage(error)}; journal cleanup deferred: ${details}`);
  }
}

function formatJournalWarnings(warnings: Map<string, string>): string[] {
  return [...warnings].map(([pathValue, failure]) => `${pathValue}: ${failure}`);
}
