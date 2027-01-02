import {randomUUID} from "node:crypto";
import {homedir} from "node:os";
import {
  chmodSync,
  mkdirSync,
  realpathSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {execFileSync} from "node:child_process";
import {basename, dirname, isAbsolute, join, resolve} from "node:path";
import { reviewSettingsUsedSchema, type ReviewSettingsUsed } from "@cairn/contract";
import type { PanelRunWrite } from "@cairn/contract/review-history-tools";

const REVIEW_RUN_MANIFEST_FILE = "run.json";
const REVIEW_RUN_TERMINAL_STATUSES = ["completed", "failed"] as const;
export type ReviewRunTerminalStatus = typeof REVIEW_RUN_TERMINAL_STATUSES[number];
// The old review package (aidb-hub-tauri packages/core/src/review-run-state.ts:21) still writes run folders
// into the same review-runs folder until the switch, and reads refused as failed. Cairn never writes these.
const LEGACY_REVIEW_RUN_TERMINAL_STATUSES = [...REVIEW_RUN_TERMINAL_STATUSES, "refused"] as const;
type LegacyReviewRunTerminalStatus = typeof LEGACY_REVIEW_RUN_TERMINAL_STATUSES[number];
type ReviewRunDisplayState = "RUNNING" | "CRASHED" | "COMPLETED" | "FAILED";

interface ProcessIdentity {
  readonly alive: boolean;
  readonly startedAt?: string;
}

type ProcessIdentityCheck = (pid: number) => boolean | ProcessIdentity;

interface ReviewRunDetails {
  readonly runId: string;
  readonly promptFile?: string;
  readonly selectedSeatIds: readonly string[];
  readonly expectedSeats: number;
  readonly startedAt: string;
  readonly pid: number;
  readonly sidecarDir?: string;
  readonly endedAt?: string;
  /** Seats that returned a complete review with a verdict; absent when the count is not known. */
  readonly completedReviews?: number;
}

type ReviewRunManifestWithStatus<Status extends string> = ReviewRunDetails & (
  | { readonly mode?: undefined; readonly repo: string; readonly targetBranch: string; readonly baseRemote: string;
      readonly baseCommit?: string; readonly panelChoice?: PanelRunWrite["panelChoice"] }
  | { readonly mode: "approach"; readonly tickets: readonly string[]; readonly round: "R1" | "R2" | "R3"; readonly commit?: string;
      readonly list?: "approach" | "crucible"; readonly settingsUsed?: ReviewSettingsUsed }
) & { readonly status?: Status };

export type ReviewRunManifest = ReviewRunManifestWithStatus<ReviewRunTerminalStatus>;
type LegacyReviewRunManifest = ReviewRunManifestWithStatus<LegacyReviewRunTerminalStatus>;

type ReviewRunManifestReadResult =
  | {readonly kind: "ok"; readonly manifest: LegacyReviewRunManifest}
  | {readonly kind: "missing"; readonly message: string}
  | {readonly kind: "unreadable"; readonly message: string}
  | {readonly kind: "malformed"; readonly message: string};

function resolveCairnStateHome(
  environment: NodeJS.ProcessEnv = process.env,
  homeDirectory: string = homedir(),
): string {
  const configuredStateHome = environment["XDG_STATE_HOME"];
  const configuredHome = environment["HOME"];
  const stateHome = configuredStateHome !== undefined && configuredStateHome !== ""
    ? configuredStateHome
    : join(configuredHome !== undefined && configuredHome !== "" ? configuredHome : homeDirectory, ".local", "state");
  return resolve(stateHome, "cairn");
}

export function resolveReviewRunsRoot(
  environment: NodeJS.ProcessEnv = process.env,
  homeDirectory: string = homedir(),
): string {
  return resolve(resolveCairnStateHome(environment, homeDirectory), "review-runs");
}

function normalizeReviewRepoPath(repo: string): string {
  if (repo === "" || !isAbsolute(repo)) return repo;
  try {
    return realpathSync.native(repo);
  } catch {
    return resolve(repo);
  }
}

function runManifestPath(runDirectory: string): string {
  return join(runDirectory, REVIEW_RUN_MANIFEST_FILE);
}

export function writeReviewRunManifest(runDirectory: string, manifest: ReviewRunManifest): void {
  ensureReviewRunDirectory(runDirectory);
  atomicWriteReviewArtifact(runManifestPath(runDirectory), manifest.mode === "approach" ? manifest : {
    ...manifest,
    repo: normalizeReviewRepoPath(manifest.repo),
  }, manifest.mode === "approach");
}

export function finishReviewRunManifest(
  runDirectory: string,
  manifest: ReviewRunManifest,
  status: ReviewRunTerminalStatus,
  endedAt: string = new Date().toISOString(),
  completedReviews?: number,
): void {
  writeReviewRunManifest(runDirectory, {...manifest, status, endedAt,
    ...(completedReviews === undefined ? {} : {completedReviews})});
}

export function readReviewRunManifest(runDirectory: string): ReviewRunManifestReadResult {
  let manifestJson: string;
  try {
    manifestJson = readFileSync(runManifestPath(runDirectory), "utf8");
  } catch (error: unknown) {
    const errorCode = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
    if (errorCode === "ENOENT") return {kind: "missing", message: "run.json is missing"};
    return {kind: "unreadable", message: `could not read run.json: ${describeError(error)}`};
  }

  return parseReviewRunManifest(manifestJson);
}

export function parseReviewRunManifest(manifestJson: string): ReviewRunManifestReadResult {
  let parsedManifest: unknown;
  try {
    parsedManifest = JSON.parse(manifestJson);
  } catch (error: unknown) {
    return {kind: "malformed", message: `run.json is not valid JSON: ${describeError(error)}`};
  }

  const validation = validateReviewRunManifest(parsedManifest);
  return validation.ok
    ? {kind: "ok", manifest: validation.manifest}
    : {kind: "malformed", message: validation.message};
}

function inspectProcess(pid: number): ProcessIdentity {
  try {
    process.kill(pid, 0);
  } catch (error: unknown) {
    if (!(error instanceof Error && (error as NodeJS.ErrnoException).code === "EPERM")) {
      return {alive: false};
    }
  }
  const processStartTime = readProcessStartTime(pid);
  return processStartTime === undefined
    ? {alive: true}
    : {alive: true, startedAt: processStartTime};
}

function readProcessStartTime(pid: number): string | undefined {
  try {
    const processStartTime = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8",
      env: {PATH: process.env.PATH, LC_ALL: "C", TZ: "UTC"},
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    }).trim();
    const startedAt = Date.parse(`${processStartTime} UTC`);
    return Number.isFinite(startedAt) ? new Date(startedAt).toISOString() : undefined;
  } catch {
    return undefined;
  }
}

interface ReviewRunClassification {
  readonly displayState: ReviewRunDisplayState;
  readonly identityUnverified: boolean;
}

export function classifyReviewRunWithIdentity(
  manifest: LegacyReviewRunManifest,
  processCheck: ProcessIdentityCheck = inspectProcess,
): ReviewRunClassification {
  if (manifest.status === "completed") return {displayState: "COMPLETED", identityUnverified: false};
  if (manifest.status === "failed" || manifest.status === "refused") return {displayState: "FAILED", identityUnverified: false};

  const processObservation = processCheck(manifest.pid);
  if (typeof processObservation === "boolean") {
    return {displayState: processObservation ? "RUNNING" : "CRASHED", identityUnverified: false};
  }
  if (!processObservation.alive) return {displayState: "CRASHED", identityUnverified: false};

  const manifestStartedAtMilliseconds = Date.parse(manifest.startedAt);
  const processStartedAtMilliseconds = processObservation.startedAt === undefined
    ? Number.NaN
    : Date.parse(processObservation.startedAt);
  if (Number.isFinite(manifestStartedAtMilliseconds)
    && Number.isFinite(processStartedAtMilliseconds)
    && processStartedAtMilliseconds > manifestStartedAtMilliseconds) {
    return {displayState: "CRASHED", identityUnverified: false};
  }
  return {displayState: "RUNNING", identityUnverified: !Number.isFinite(processStartedAtMilliseconds)};
}

export function ensureReviewRunDirectory(runDirectory: string): void {
  const resolvedRunDirectory = resolve(runDirectory);
  mkdirSync(resolvedRunDirectory, {recursive: true, mode: 0o700});
  chmodSync(resolvedRunDirectory, 0o700);
  if (resolvedRunDirectory === resolveReviewRunsRoot()) chmodSync(dirname(resolvedRunDirectory), 0o700);
}

function reviewSubjectProblem(record: Record<string, unknown>): string | undefined {
  if (record["mode"] === "approach") {
    if (!isStringArray(record["tickets"]) || !["R1", "R2", "R3"].some(round => round === record["round"])) {
      return "Expected an approach ticket and round";
    }
    const commit = record["commit"];
    if (commit !== undefined && (typeof commit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(commit))) {
      return "Expected a full approach commit SHA";
    }
    const list = record["list"];
    if (list !== undefined && list !== "approach" && list !== "crucible") return "Expected an approach list";
    const settingsUsed = record["settingsUsed"];
    if (settingsUsed !== undefined && !reviewSettingsUsedSchema.safeParse(settingsUsed).success) return "Expected the settings a run used";
    return undefined;
  }
  if (record["mode"] !== undefined) return "Unknown review mode";
  for (const field of ["repo", "targetBranch", "baseRemote"]) {
    if (typeof record[field] !== "string") return `${field} must be a string`;
  }
  return undefined;
}

function validateReviewRunManifest(value: unknown):
  | {readonly ok: true; readonly manifest: LegacyReviewRunManifest}
  | {readonly ok: false; readonly message: string} {
  if (typeof value !== "object" || value === null) {
    return {ok: false, message: "run.json must contain an object"};
  }
  // An approach run stored before a check could name several tickets holds one, as text.
  const { ticket, ...rest } = value as Record<string, unknown>;
  const record: Record<string, unknown> = typeof ticket === "string" && rest["tickets"] === undefined ? {...rest, tickets: [ticket]} : rest;
  const status = record["status"];
  const endedAt = record["endedAt"];
  if (typeof record["runId"] !== "string") return {ok: false, message: "runId must be a string"};
  const problem = reviewSubjectProblem(record);
  if (problem) return {ok: false, message: problem};
  if (!isStringArray(record["selectedSeatIds"])) {
    return {ok: false, message: "selectedSeatIds must be an array of strings"};
  }
  if (typeof record["expectedSeats"] !== "number"
    || !Number.isSafeInteger(record["expectedSeats"])
    || record["expectedSeats"] < 0) {
    return {ok: false, message: "expectedSeats must be a non-negative safe integer"};
  }
  if (!isIsoTimestamp(record["startedAt"])) {
    return {ok: false, message: "startedAt must be an ISO timestamp"};
  }
  if (typeof record["pid"] !== "number" || !Number.isSafeInteger(record["pid"]) || record["pid"] <= 0) {
    return {ok: false, message: "pid must be a positive safe integer"};
  }
  if (record["promptFile"] !== undefined
    && (typeof record["promptFile"] !== "string" || record["promptFile"].trim() === "")) {
    return {ok: false, message: "promptFile must be a non-empty string"};
  }
  if (record["sidecarDir"] !== undefined
    && (typeof record["sidecarDir"] !== "string" || record["sidecarDir"].trim() === "")) {
    return {ok: false, message: "sidecarDir must be a non-empty string"};
  }
  if (status !== undefined && !(LEGACY_REVIEW_RUN_TERMINAL_STATUSES as readonly unknown[]).includes(status)) {
    return {ok: false, message: `status must be ${LEGACY_REVIEW_RUN_TERMINAL_STATUSES.join(" or ")}`};
  }
  if (endedAt !== undefined && !isIsoTimestamp(endedAt)) {
    return {ok: false, message: "endedAt must be an ISO timestamp"};
  }
  if ((status === undefined) !== (endedAt === undefined)) {
    return {ok: false, message: "status and endedAt must be present together"};
  }
  return {ok: true, manifest: record as unknown as LegacyReviewRunManifest};
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function atomicWriteReviewArtifact(filePath: string, value: unknown, flush = false): void {
  atomicWriteReviewText(filePath, `${JSON.stringify(value, null, 2)}\n`, flush);
}

export function atomicWriteReviewText(filePath: string, content: string, flush: boolean): void {
  const temporaryPath = join(dirname(filePath), `.${basename(filePath)}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporaryPath, content, {flag: "wx", mode: 0o600, flush});
    renameSync(temporaryPath, filePath);
  } catch (error: unknown) {
    try {
      unlinkSync(temporaryPath);
    } catch {
      // Preserve the publication error if cleanup also fails.
    }
    throw error;
  }
}
