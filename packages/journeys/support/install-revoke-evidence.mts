import { lstat, open, realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import { parseRevocationDocument, type AdmittedCredential } from "@cairn/contract/fleet-revocation";

const maximumBytes = 1024 * 1024;
const maximumEvents = 200;
const refuseReasons = new Set([
  "self", "gateway-role", "lock-busy", "lock-unavailable", "config-changed",
  "validation", "commit", "indeterminate", "session-leg", "duplicate-request",
]);
const lookupChecks = new Set(["secret", "expired", "request-id", "not-revoked", "unavailable"]);
const admissions = new Set(["admitted", "revoked", "unknown", "unavailable"]);
const actions = new Set(["control-admit", "control-close", "self-revoke", "self-revoke-receipt"]);
const revokeSteps = [
  "initialConfigRead", "secureLockDirectory", "takeLock", "protectLock", "lockedConfigRead",
  "admissionsRead", "credentialRead", "preWriteConfigRead", "configWrite", "publishedConfigRead", "resolveRows",
  "registryRead", "registryValidate", "registryCommit",
];
const timestampPrefix = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z)\s*$/u;
const invalid = Symbol("invalid");

type Row = Record<string, unknown>;
type PowerShellTiming = { requests: number; starts: number; longestWaitMilliseconds: number };
type Timing = { elapsedMs: number | undefined; budgetMs: number | undefined; queuedMs: number | undefined; commitElapsedMs: number | undefined; receiptStored: boolean | undefined; stepsMs: Record<string, number> | undefined; powerShell: PowerShellTiming | undefined };

function nonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Absent stays absent; any present value that is not a whole millisecount up to one day rejects the row. */
function milliseconds(value: unknown): number | undefined | typeof invalid {
  if (value === undefined) return undefined;
  return nonnegativeInteger(value) && value <= 24 * 60 * 60 * 1000 ? value : invalid;
}

function revokeTiming(row: Row): Timing | undefined {
  const elapsedMs = milliseconds(row.elapsedMs), budgetMs = milliseconds(row.budgetMs);
  const queuedMs = milliseconds(row.queuedMs), commitElapsedMs = milliseconds(row.commitElapsedMs);
  if (elapsedMs === invalid || budgetMs === invalid || queuedMs === invalid || commitElapsedMs === invalid) return undefined;
  if (row.receiptStored !== undefined && typeof row.receiptStored !== "boolean") return undefined;
  const stepsMs = revokeStepTiming(row.stepsMs);
  const powerShell = revokePowerShellTiming(row.powerShell);
  if (stepsMs === invalid || powerShell === invalid) return undefined;
  return { elapsedMs, budgetMs, queuedMs, commitElapsedMs, receiptStored: row.receiptStored, stepsMs, powerShell };
}

function revokePowerShellTiming(value: unknown): Timing["powerShell"] | typeof invalid {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return invalid;
  const { requests, starts, longestWaitMilliseconds } = value as Row;
  const wait = milliseconds(longestWaitMilliseconds);
  if (!nonnegativeInteger(requests) || !nonnegativeInteger(starts) || starts > requests || typeof wait !== "number") return invalid;
  return { requests, starts, longestWaitMilliseconds: wait };
}

function revokeStepTiming(value: unknown): Timing["stepsMs"] | typeof invalid {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return invalid;
  const source = value as Row;
  const steps = new Map<string, number>();
  for (const step of revokeSteps) {
    const duration = milliseconds(source[step]);
    if (duration === invalid) return invalid;
    if (duration !== undefined) steps.set(step, duration);
  }
  return steps.size === 0 ? undefined : Object.fromEntries(steps);
}

function receiptEvent(row: Row): object | undefined {
  if (row.lookup === "hit") return { action: row.action, lookup: "hit" };
  if (row.lookup === "miss" && typeof row.check === "string" && lookupChecks.has(row.check)
    && typeof row.admission === "string" && admissions.has(row.admission)) {
    return { action: row.action, lookup: "miss", check: row.check, admission: row.admission };
  }
  return undefined;
}

function closeEvent(row: Row): object | undefined {
  const knownCode = row.code === null || typeof row.code === "number" && Number.isInteger(row.code) && row.code >= 1000 && row.code <= 4999;
  return knownCode && (row.initiator === "host" || row.initiator === "peer") ? { code: row.code, initiator: row.initiator } : undefined;
}

function revokeOutcome(row: Row): object | undefined {
  if (row.outcome === "committed" && typeof row.generation === "number" && Number.isSafeInteger(row.generation) && row.generation >= 0) {
    return { outcome: "committed", generation: row.generation };
  }
  if (row.outcome === "refused" && typeof row.reason === "string" && refuseReasons.has(row.reason)) return { outcome: "refused", reason: row.reason };
  return row.outcome === "unconfirmed" ? { outcome: "unconfirmed" } : undefined;
}

type LegNumber = (value: unknown) => number | undefined;
type Counts = { matchedEvents: number; unattributedEvents: number; malformedRows: number; rejectedRows: number; unattributedRejectedRows: number; foreignRows: number };
type Scanned = { count: keyof Counts; event?: object; start?: number } | undefined;

/** Leg identifiers become first-seen ordinals, so correlation survives without exporting the identifier. */
function legNumbers(): LegNumber {
  const legs = new Map<string, number>();
  return (value) => {
    if (typeof value !== "string" || !/^[a-f0-9]{8}$/u.test(value)) return undefined;
    if (!legs.has(value)) legs.set(value, legs.size + 1);
    return legs.get(value);
  };
}

function memberEvent(row: Row, legNumber: LegNumber): object | undefined {
  const leg = legNumber(row.legId);
  if (leg === undefined) return undefined;
  if (row.action === "control-admit") return { action: row.action, leg };
  const close = row.action === "control-close" ? closeEvent(row) : undefined;
  if (close !== undefined) return { action: row.action, leg, ...close };
  if (row.action !== "self-revoke" || typeof row.sent !== "boolean") return undefined;
  const currentLeg = legNumber(row.currentLegId);
  const timing = revokeTiming(row), outcome = revokeOutcome(row);
  if (row.currentLegId !== undefined && currentLeg === undefined || timing === undefined || outcome === undefined) return undefined;
  return { action: row.action, leg, sent: row.sent, currentLeg, ...timing, ...outcome };
}

/** Sorts one log line into the count it adds to and, for a kept row, its sanitized event. */
function scanLine(line: string, member: string, legNumber: LegNumber): Scanned {
  const start = line.indexOf('{"action":');
  if (start < 0) return undefined;
  let row: Row;
  try { row = JSON.parse(line.slice(start)) as Row; }
  catch { return { count: "malformedRows" }; }
  if (typeof row.action !== "string" || !actions.has(row.action)) return undefined;
  if (row.action === "self-revoke-receipt") {
    const event = receiptEvent(row);
    return event === undefined ? { count: "unattributedRejectedRows" } : { count: "unattributedEvents", event: { unattributed: true, ...event }, start };
  }
  if (row.nodeId !== member) return { count: typeof row.nodeId === "string" ? "foreignRows" : "rejectedRows" };
  const event = memberEvent(row, legNumber);
  return event === undefined ? { count: "rejectedRows" } : { count: "matchedEvents", event, start };
}

/**
 * Keeps the selected member's admit, close and revoke rows plus unattributed receipt lookups, with node and leg identifiers,
 * request IDs and every unlisted field dropped. A rejected receipt row leaves the scan state alone; a capped excerpt is
 * incomplete whichever rows filled it.
 */
export function excerpt(text: string, member: string): string {
  const legNumber = legNumbers();
  const events: object[] = [];
  const lines = text.trimEnd().split(/\r?\n/u);
  const counts: Counts = { matchedEvents: 0, unattributedEvents: 0, malformedRows: 0, rejectedRows: 0, unattributedRejectedRows: 0, foreignRows: 0 };
  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.trim();
    const scanned = scanLine(line, member, legNumber);
    if (scanned === undefined) continue;
    counts[scanned.count]++;
    if (scanned.event !== undefined && events.length < maximumEvents) {
      const at = timestampPrefix.exec(line.slice(0, scanned.start))?.[1];
      events.push({ line: index + 1, ...(at === undefined ? {} : { at }), ...scanned.event });
    }
  }
  const truncated = counts.matchedEvents + counts.unattributedEvents > maximumEvents;
  const scan = counts.malformedRows > 0 || counts.rejectedRows > 0 || truncated ? "incomplete" : counts.matchedEvents === 0 ? "no-events" : "complete";
  return [JSON.stringify({ scan, lines: lines.length, ...counts, truncated }), ...events.map(event => JSON.stringify(event)), ""].join("\n");
}

export function unavailableRevokeEvidence(reason: string): string {
  return `${JSON.stringify({ scan: "unavailable", reason })}\n`;
}

export type AdmissionIdentity = Pick<AdmittedCredential, "nodeId" | "secretHash" | "credentialGeneration">;

export function admissionRetained(registry: string, member: string, original: AdmissionIdentity | undefined): boolean {
  return original?.nodeId === member && parseRevocationDocument(registry).admitted.some(credential =>
    credential.nodeId === member && credential.secretHash === original.secretHash
    && credential.credentialGeneration === original.credentialGeneration);
}

/** Reads the live sidecar log under the canonical profile root, read-only and fail-closed above 1 MiB, into a sanitized excerpt. */
export async function readRevokeEvidence(profile: string, member: string | undefined, log = ".local/state/cairn/logs/sidecar.log"): Promise<string> {
  if (member === undefined || member === "") return unavailableRevokeEvidence("member-unset");
  try {
    const input = join(await realpath(profile), log);
    if (relative(input, await realpath(input)) !== "" || !(await lstat(input)).isFile()) return unavailableRevokeEvidence("unexpected-file");
    const file = await open(input, "r");
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of file.createReadStream({ start: 0, end: maximumBytes, autoClose: false })) chunks.push(chunk as Buffer);
    } finally {
      await file.close();
    }
    const bytes = Buffer.concat(chunks);
    if (bytes.length > maximumBytes) return unavailableRevokeEvidence("read-limit");
    if (bytes.length === 0) return unavailableRevokeEvidence("empty-file");
    return excerpt(bytes.toString("utf8"), member);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return unavailableRevokeEvidence(code === "ENOENT" ? "missing" : code === "EACCES" || code === "EPERM" ? "access-denied" : "read-failed");
  }
}
