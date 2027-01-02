import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { createHash } from "node:crypto";
import { constants, type BigIntStats, type Stats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { dirname } from "node:path";
import {
  RETIRED_AGENT_CREDENTIALS_KEY,
  configSchema,
  resolveConfigFilePath,
  resolveRegistryReloadPaths,
  writeConfigWarningToStderr,
  type CairnConfig,
} from "@cairn/contract/config";
import { ConfigFileExistsError, writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { inspectNativeFile, ownerIsThisAccount } from "@cairn/host-service";
import type { FleetReloadOutcome } from "./registry-reload.ts";

type ReloadRequest = Readonly<{
  version: 1;
  attemptId: string;
  configDigest: string;
  pid: number;
  releaseDigest: string;
}>;

type ReloadReport = ReloadRequest & Readonly<{
  outcome: "applied" | "failed-effects" | "validation" | "commit" | "indeterminate" | "unavailable";
}>;

type RegistryReloadReportStatus =
  | Readonly<{ kind: "reported" }>
  | Readonly<{ kind: "ignored"; cause: "absent-request" | "request-mismatch" | "existing-result" }>
  | Readonly<{
      kind: "degraded";
      cause: "request-unreadable" | "request-malformed" | "result-unavailable" | "runtime-unavailable" | "config-unavailable";
    }>;

type ProtectedRead =
  | Readonly<{ kind: "present"; text: string }>
  | Readonly<{ kind: "missing" | "unreadable" }>;

type RequestRead =
  | Readonly<{ kind: "present"; request: ReloadRequest }>
  | Readonly<{ kind: "missing" | "unreadable" | "malformed" }>;

/**
 * The host platform and the Windows owner and access-list reader. Windows has no owner uid or mode
 * bits, so there a file is trusted when its owner counts as this account (`ownerIsThisAccount`), private, reached by no reparse
 * point, and the file the read holds open.
 */
export type ReloadFileHost = Readonly<{ platform?: NodeJS.Platform; inspect?: typeof inspectNativeFile }>;

export class ExactReloadConfigError extends Error {
  public readonly cause: "validation" | "unavailable";
  public readonly configDigest: string | undefined;

  public constructor(cause: "validation" | "unavailable", configDigest?: string) {
    super(cause === "validation" ? "the reload config is malformed or schema-invalid" : "the reload config is unavailable");
    this.name = "ExactReloadConfigError";
    this.cause = cause;
    this.configDigest = configDigest;
  }
}

export async function readExactReloadConfig(
  environment: NodeJS.ProcessEnv,
  onWarning: (message: string) => void = writeConfigWarningToStderr,
  host: ReloadFileHost = {},
): Promise<{ config: CairnConfig; configDigest: string; text: string }> {
  let read: ProtectedRead;
  try {
    read = await readProtectedDocument(resolveConfigFilePath(environment), host);
  } catch {
    throw new ExactReloadConfigError("unavailable");
  }
  if (read.kind !== "present") {
    throw new ExactReloadConfigError("unavailable");
  }
  const configDigest = createHash("sha256").update(read.text, "utf8").digest("hex");
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.text) as unknown;
  } catch {
    throw new ExactReloadConfigError("validation", configDigest);
  }
  try {
    stripRetiredKey(parsed, onWarning);
  } catch {
    throw new ExactReloadConfigError("unavailable", configDigest);
  }
  const validation = configSchema.safeParse(parsed);
  if (!validation.success) {
    throw new ExactReloadConfigError("validation", configDigest);
  }
  return { config: validation.data, configDigest, text: read.text };
}

export async function verifyReloadConfigDigest(environment: NodeJS.ProcessEnv, expectedDigest: string): Promise<void> {
  if ((await readExactReloadConfig(environment)).configDigest !== expectedDigest) throw new Error("Reload config changed");
}

function stripRetiredKey(parsed: unknown, onWarning: (message: string) => void): void {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return;
  }
  const record = parsed as Record<string, unknown>;
  if (Object.hasOwn(record, RETIRED_AGENT_CREDENTIALS_KEY)) {
    delete record[RETIRED_AGENT_CREDENTIALS_KEY];
    onWarning(`config key "${RETIRED_AGENT_CREDENTIALS_KEY}" is ignored by this release; keep it for older ${PRODUCT_NAME} processes and rollback until a wipe and reinstall`);
  }
}

export async function reportRegistryReload(
  environment: NodeJS.ProcessEnv,
  configDigest: string | undefined,
  releaseDigest: string | undefined,
  outcome: FleetReloadOutcome,
  host: ReloadFileHost = {},
): Promise<RegistryReloadReportStatus> {
  return await (await captureRegistryReloadReporter(environment, configDigest, releaseDigest, host))(outcome);
}

export type RequestedReloadResult =
  | Readonly<{ kind: "no-request" }>
  | Readonly<{ kind: "already-handled" }>
  | Readonly<{
      kind: "refused";
      cause: "request-unreadable" | "request-malformed" | "request-mismatch" | "receipt-unreadable" | "runtime-unavailable" | "config-validation" | "config-unavailable";
      status?: RegistryReloadReportStatus;
    }>
  | Readonly<{ kind: "applied"; outcome: FleetReloadOutcome; status: RegistryReloadReportStatus }>;

export type RequestedReloadOptions = Readonly<{
  environment: NodeJS.ProcessEnv;
  releaseDigest: string | undefined;
  apply: (config: CairnConfig, configDigest: string) => Promise<FleetReloadOutcome>;
  onConfigUnavailable?: () => void;
  host?: ReloadFileHost;
  onWarning?: (message: string) => void;
}>;

/**
 * The reload a request asks for, for a host where the request itself is the trigger. The registry is
 * applied only for a request that passes the protected read and names this sidecar's config digest,
 * pid and release; any other readable request gets a refusal receipt and nothing is applied. Each
 * request, by its full identity, is applied at most once, and a request whose receipt carries that
 * identity is not applied again, so a duplicate notification never replaces the outcome of the one
 * that ran.
 */
export function createRequestedReload(options: RequestedReloadOptions): () => Promise<RequestedReloadResult> {
  const host = options.host ?? {};
  const handled = new Set<string>();
  return async () => {
    const environment = serviceEnvironmentOf(options.environment);
    let read: RequestRead;
    try {
      read = await readRequest(resolveRegistryReloadPaths(environment, ANY_ATTEMPT).requestPath, host);
    } catch {
      return { kind: "refused", cause: "request-unreadable" };
    }
    if (read.kind === "missing") return { kind: "no-request" };
    if (read.kind !== "present") return { kind: "refused", cause: read.kind === "unreadable" ? "request-unreadable" : "request-malformed" };
    const request = read.request;
    const identity = JSON.stringify([request.attemptId, request.configDigest, request.pid, request.releaseDigest]);
    if (handled.has(identity)) return { kind: "already-handled" };
    let receipt: ProtectedRead;
    try {
      receipt = await readProtectedDocument(resolveRegistryReloadPaths(environment, request.attemptId).resultPath, host);
    } catch {
      receipt = { kind: "unreadable" };
    }
    if (receipt.kind === "present" && receiptAnswers(receipt.text, request)) return { kind: "already-handled" };
    if (receipt.kind === "unreadable") return { kind: "refused", cause: "receipt-unreadable" };
    if (options.releaseDigest === undefined) return { kind: "refused", cause: "runtime-unavailable" };
    let next: Awaited<ReturnType<typeof readExactReloadConfig>>;
    try {
      next = await readExactReloadConfig(options.environment, options.onWarning, host);
    } catch (error: unknown) {
      const failure = error instanceof ExactReloadConfigError ? error : new ExactReloadConfigError("unavailable");
      options.onConfigUnavailable?.();
      const status = await publishReport(environment, request, { kind: "refused", reason: failure.message, cause: failure.cause }, host);
      return { kind: "refused", cause: failure.cause === "validation" ? "config-validation" : "config-unavailable", status };
    }
    if (request.configDigest !== next.configDigest || request.pid !== process.pid || request.releaseDigest !== options.releaseDigest) {
      const status = await publishReport(environment, request, { kind: "refused", reason: "the request names another config, process or release", cause: "unavailable" }, host);
      return { kind: "refused", cause: "request-mismatch", status };
    }
    // Recorded only now: every failure before the application stays retryable on the next reconcile.
    handled.add(identity);
    const outcome = await options.apply(next.config, next.configDigest);
    return { kind: "applied", outcome, status: await publishReport(environment, request, outcome, host) };
  };
}

const ANY_ATTEMPT = "00000000-0000-0000-0000-000000000000";

/** A receipt answers a request only when it parses and carries the request's full identity. */
function receiptAnswers(text: string, request: ReloadRequest): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return false;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
  const receipt = parsed as Record<string, unknown>;
  return receipt.version === 1 && receipt.attemptId === request.attemptId && receipt.configDigest === request.configDigest
    && receipt.pid === request.pid && receipt.releaseDigest === request.releaseDigest;
}

function serviceEnvironmentOf(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...(environment.HOME === undefined ? {} : { HOME: environment.HOME }),
    ...(environment.XDG_CONFIG_HOME === undefined ? {} : { XDG_CONFIG_HOME: environment.XDG_CONFIG_HOME }),
    ...(environment.XDG_STATE_HOME === undefined ? {} : { XDG_STATE_HOME: environment.XDG_STATE_HOME }),
  };
}

export async function captureRegistryReloadReporter(
  environment: NodeJS.ProcessEnv,
  configDigest: string | undefined,
  releaseDigest: string | undefined,
  host: ReloadFileHost = {},
): Promise<(outcome: FleetReloadOutcome) => Promise<RegistryReloadReportStatus>> {
  const serviceEnvironment = serviceEnvironmentOf(environment);
  let requestRead: RequestRead;
  try {
    const paths = resolveRegistryReloadPaths(serviceEnvironment, ANY_ATTEMPT);
    requestRead = await readRequest(paths.requestPath, host);
  } catch {
    return () => Promise.resolve({ kind: "degraded", cause: "request-unreadable" });
  }
  if (requestRead.kind === "missing") {
    return () => Promise.resolve({ kind: "ignored", cause: "absent-request" });
  }
  if (requestRead.kind !== "present") {
    return () => Promise.resolve({ kind: "degraded", cause: requestRead.kind === "unreadable" ? "request-unreadable" : "request-malformed" });
  }
  if (releaseDigest === undefined) {
    return () => Promise.resolve({ kind: "degraded", cause: "runtime-unavailable" });
  }
  if (configDigest === undefined) {
    return () => Promise.resolve({ kind: "degraded", cause: "config-unavailable" });
  }
  const request = requestRead.request;
  if (request.configDigest !== configDigest || request.pid !== process.pid || request.releaseDigest !== releaseDigest) {
    return () => Promise.resolve({ kind: "ignored", cause: "request-mismatch" });
  }
  return async (outcome) => await publishReport(serviceEnvironment, request, outcome, host);
}

async function publishReport(
  environment: NodeJS.ProcessEnv,
  request: ReloadRequest,
  outcome: FleetReloadOutcome,
  host: ReloadFileHost,
): Promise<RegistryReloadReportStatus> {
  let resultPath: string | undefined;
  try {
    const paths = resolveRegistryReloadPaths(environment, request.attemptId);
    resultPath = paths.resultPath;
    await qualifyDirectory(paths.directory, host);
    const existing = await readProtectedDocument(paths.resultPath, host);
    if (existing.kind === "unreadable") {
      return { kind: "degraded", cause: "result-unavailable" };
    }
    if (existing.kind === "present") {
      return existingReportMatches(existing.text, request)
        ? { kind: "ignored", cause: "existing-result" }
        : { kind: "degraded", cause: "result-unavailable" };
    }
    const report: ReloadReport = {
      version: 1,
      attemptId: request.attemptId,
      configDigest: request.configDigest,
      pid: process.pid,
      releaseDigest: request.releaseDigest,
      outcome: outcome.kind === "applied" ? "applied" : outcome.kind === "applied-with-failed-effects" ? "failed-effects" : outcome.cause,
    };
    // A later queued execution must not replace the receipt of an earlier refusal.
    await writeConfigFileAtomically(paths.resultPath, `${JSON.stringify(report)}\n`, { replaceExisting: false });
    return { kind: "reported" };
  } catch (error: unknown) {
    if (error instanceof ConfigFileExistsError && resultPath !== undefined) {
      const existing = await readProtectedDocument(resultPath, host);
      if (existing.kind === "present" && existingReportMatches(existing.text, request)) {
        return { kind: "ignored", cause: "existing-result" };
      }
    }
    return { kind: "degraded", cause: "result-unavailable" };
  }
}

function existingReportMatches(text: string, request: ReloadRequest): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return false;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return false;
  }
  const report = parsed as Record<string, unknown>;
  return report.version === request.version
    && report.attemptId === request.attemptId
    && report.configDigest === request.configDigest
    && report.pid === request.pid
    && report.releaseDigest === request.releaseDigest
    && typeof report.outcome === "string"
    && ["applied", "failed-effects", "validation", "commit", "indeterminate", "unavailable"].includes(report.outcome)
    && Object.keys(report).length === 6;
}

async function readRequest(path: string, host: ReloadFileHost): Promise<RequestRead> {
  const read = await readProtectedDocument(path, host);
  if (read.kind !== "present") {
    return read;
  }
  let value: unknown;
  try {
    value = JSON.parse(read.text) as unknown;
  } catch {
    return { kind: "malformed" };
  }
  return validRequest(value) ? { kind: "present", request: value } : { kind: "malformed" };
}

function validRequest(value: unknown): value is ReloadRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return record.version === 1
    && typeof record.attemptId === "string"
    && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(record.attemptId)
    && [record.configDigest, record.releaseDigest].every((hash) => typeof hash === "string" && /^[a-f0-9]{64}$/u.test(hash))
    && Number.isSafeInteger(record.pid)
    && (record.pid as number) > 0
    && Object.keys(record).length === 5;
}

export async function readProtectedDocument(path: string, host: ReloadFileHost): Promise<ProtectedRead> {
  try {
    if (windows(host)) {
      return await readWindowsDocument(path, host);
    }
    await qualifyDirectory(dirname(path), host);
    const before = await lstat(path);
    if (!qualifiedFile(before)) {
      return { kind: "unreadable" };
    }
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const opened = await handle.stat();
      if (!sameFile(before, opened)) {
        return { kind: "unreadable" };
      }
      const text = await handle.readFile("utf8");
      await qualifyDirectory(dirname(path), host);
      if (!sameFile(opened, await lstat(path))) {
        return { kind: "unreadable" };
      }
      return { kind: "present", text };
    } finally {
      await handle.close();
    }
  } catch (error: unknown) {
    return { kind: errorCode(error) === "ENOENT" ? "missing" : "unreadable" };
  }
}

async function readWindowsDocument(path: string, host: ReloadFileHost): Promise<ProtectedRead> {
  await qualifyDirectory(dirname(path), host);
  const handle = await open(path, constants.O_RDONLY);
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || !(await windowsPrivate(path, "file", host, opened))) {
      return { kind: "unreadable" };
    }
    const text = await handle.readFile("utf8");
    const after = await handle.stat({ bigint: true });
    // Inspected again, so the owner and access list still describe the bytes just read.
    if (after.ino !== opened.ino || after.dev !== opened.dev || after.size !== opened.size || after.mtimeNs !== opened.mtimeNs
      || !(await windowsPrivate(path, "file", host, opened))) {
      return { kind: "unreadable" };
    }
    return { kind: "present", text };
  } finally {
    await handle.close();
  }
}

async function windowsPrivate(path: string, kind: "file" | "directory", host: ReloadFileHost, opened?: BigIntStats): Promise<boolean> {
  const reading = await (host.inspect ?? inspectNativeFile)(path, kind, { platform: "win32" });
  if (reading.kind !== "read" || !reading.private || reading.reparse || !ownerIsThisAccount(reading) || reading.realPath.toLowerCase() !== path.toLowerCase()) {
    return false;
  }
  return opened === undefined || (reading.identity.volume === opened.dev.toString(16).toUpperCase().padStart(8, "0")
    && reading.identity.fileId === opened.ino.toString(16).toUpperCase().padStart(16, "0"));
}

function windows(host: ReloadFileHost): boolean {
  return (host.platform ?? process.platform) === "win32";
}

export async function qualifyDirectory(path: string, host: ReloadFileHost): Promise<void> {
  const stats = await lstat(path);
  const qualified = windows(host)
    ? stats.isDirectory() && !stats.isSymbolicLink() && await windowsPrivate(path, "directory", host)
    : stats.isDirectory() && owned(stats) && (stats.mode & 0o777) === 0o700;
  if (!qualified) {
    throw new Error("reload directory unqualified");
  }
  let ancestor = dirname(path);
  while (true) {
    const entry = await lstat(ancestor);
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      throw new Error("reload ancestor unqualified");
    }
    if (ancestor === dirname(ancestor)) {
      return;
    }
    ancestor = dirname(ancestor);
  }
}

function owned(stats: Stats): boolean {
  return typeof process.getuid === "function" && stats.uid === process.getuid();
}

function qualifiedFile(stats: Stats): boolean {
  return stats.isFile() && owned(stats) && (stats.mode & 0o777) === 0o600 && stats.nlink === 1;
}

function sameFile(before: Stats, after: Stats): boolean {
  // eslint-disable-next-line cairn/no-rounded-ino -- POSIX branch only; win32 uses readWindowsDocument with bigint stats.
  return qualifiedFile(after) && before.ino === after.ino && before.dev === after.dev
    && before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    return typeof error.code === "string" ? error.code : undefined;
  }
  return undefined;
}
