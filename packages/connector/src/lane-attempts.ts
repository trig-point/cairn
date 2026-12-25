import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { UNRECORDED_LAUNCH_VALUE } from "@cairn/contract";
import { isManagedLaneRow, LANE_ATTEMPTS_PAGE_ROWS, MAX_LANE_ATTEMPTS_REPLY_BYTES, type AttemptRow, type LaneAttemptsResult, type OpenAttempt } from "@cairn/contract/fleet";

type SourceIssue = Readonly<{ label: string; failed: boolean }>;
export type LaneAttempts = { ended: AttemptRow[]; open: OpenAttempt[]; liveSessions: Set<string>; issue?: SourceIssue };

export function attemptEnded(phase: string): boolean { return phase === "done"; }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const textOf = (value: unknown): string | undefined => typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
const recordedText = (value: unknown): string | undefined => {
  const text = textOf(value);
  return text === undefined || text === UNRECORDED_LAUNCH_VALUE ? undefined : text;
};

function readSavedParent(reply: Record<string, unknown> | undefined, replyFields: Record<string, unknown> | undefined):
  Pick<AttemptRow, "parentName" | "parentNode"> | undefined {
  const parentRef = [reply?.parentRef, replyFields?.parentRef].find(isRecord);
  if (parentRef?.kind !== "name") return {};
  const parentName = textOf(parentRef.value);
  const parentNode = parentRef.node;
  if (parentNode === undefined) return { parentName };
  if (typeof parentNode !== "string" || parentNode.trim() === "" || parentName === undefined) return undefined;
  return { parentName, parentNode };
}

function parseAttemptRow(rowid: number, rawState: unknown): { row?: AttemptRow | undefined; open?: OpenAttempt | undefined } | undefined {
  if (typeof rawState !== "string") return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(rawState); } catch { return undefined; }
  if (!isRecord(parsed) || !isRecord(parsed.request)) return undefined;
  const phase = textOf(parsed.phase);
  const machine = textOf(parsed.request.nodeId);
  const name = textOf(parsed.request.name);
  const kind = textOf(parsed.request.kind);
  if (phase === undefined || machine === undefined || name === undefined || kind === undefined) return undefined;
  const reply = isRecord(parsed.reply) ? parsed.reply : undefined;
  const live = isRecord(parsed.live) ? parsed.live : undefined;
  const start = isRecord(parsed.start) ? parsed.start : undefined;
  const receipt = isRecord(start?.receipt) ? start.receipt : undefined;
  const result = isRecord(receipt?.result) ? receipt.result : undefined;
  const sessionId = (textOf(reply?.sessionId) ?? textOf(live?.sessionId) ?? textOf(result?.sessionId))?.toLowerCase();
  const workingDirectory = textOf(parsed.workingDirectory);
  const rawEndedAt = textOf(parsed.endedAt);
  const parsedEndedMs = rawEndedAt === undefined ? Number.NaN : Date.parse(rawEndedAt);
  const endedAtMs = Number.isFinite(parsedEndedMs) ? parsedEndedMs : undefined;
  if (!attemptEnded(phase)) {
    // A resume start names its session before any receipt, so it blocks that session; a done row's resume ID is never read.
    const blocking = sessionId ?? textOf(start?.resumeSessionId)?.toLowerCase();
    const state = phase === "held" || phase === "create" || phase === "start" ? "starting" : endedAtMs === undefined ? "open" : "pane-open";
    return { open: { rowid, machine, name, phase, state, sessionId: blocking } };
  }
  if (sessionId === undefined) return {};
  const replyFields = isRecord(parsed.replyFields) ? parsed.replyFields : undefined;
  const parent = readSavedParent(reply, replyFields);
  if (parent === undefined) return undefined;
  return {
    row: { rowid, phase, machine, name, kind, sessionId, workingDirectory, endedAtMs,
      model: recordedText(reply?.model) ?? recordedText(replyFields?.model), effort: recordedText(reply?.effort) ?? recordedText(replyFields?.effort),
      ...parent, managed: isManagedLaneRow(parsed) },
  };
}

export function readLaneAttemptPage(database: DatabaseSync, after: number): LaneAttemptsResult {
  const rows: (AttemptRow | OpenAttempt)[] = [];
  let next = after;
  let scanned = 0;
  // Leave room for the request ID, cursor, and framing around the serialized rows.
  let bytes = 512;
  const records = database.prepare("SELECT rowid, state FROM lane_attempts WHERE rowid > ? ORDER BY rowid LIMIT ?")
    .iterate(after, LANE_ATTEMPTS_PAGE_ROWS + 1);
  for (const record of records) {
    if (scanned === LANE_ATTEMPTS_PAGE_ROWS) return { kind: "rows", rows, next };
    if (typeof record.rowid !== "number") return { kind: "store-unavailable" };
    const parsed = parseAttemptRow(record.rowid, record.state);
    if (parsed === undefined) return { kind: "store-unavailable" };
    const row = parsed.row ?? parsed.open;
    if (row !== undefined) {
      bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
      if (bytes >= MAX_LANE_ATTEMPTS_REPLY_BYTES) {
        return next === after ? { kind: "store-unavailable" } : { kind: "rows", rows, next };
      }
      rows.push(row);
    }
    next = record.rowid;
    scanned += 1;
  }
  return { kind: "rows", rows };
}

export function readLaneAttempts(attemptsPath: string): LaneAttempts {
  const result: LaneAttempts = { ended: [], open: [], liveSessions: new Set() };
  if (!existsSync(attemptsPath)) return { ...result, issue: { label: "lane-attempts.sqlite missing", failed: false } };
  const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite") | undefined;
  if (sqlite === undefined) return { ...result, issue: { label: "lane-attempts.sqlite unreadable", failed: true } };
  let database: DatabaseSync | undefined;
  try {
    database = new sqlite.DatabaseSync(attemptsPath, { readOnly: true });
    if (database.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'lane_attempts'").get() === undefined) {
      return { ...result, issue: { label: "lane-attempts.sqlite missing lane_attempts table", failed: true } };
    }
    let badRow = false;
    for (const row of database.prepare("SELECT rowid, state FROM lane_attempts ORDER BY rowid ASC").all()) {
      const parsed = isRecord(row) && typeof row.rowid === "number" ? parseAttemptRow(row.rowid, row.state) : undefined;
      if (parsed === undefined) { badRow = true; continue; }
      if (parsed.open !== undefined) {
        result.open.push(parsed.open);
        if (parsed.open.sessionId !== undefined) result.liveSessions.add(parsed.open.sessionId);
      } else if (parsed.row !== undefined) {
        result.ended.push(parsed.row);
      }
    }
    return badRow ? { ...result, issue: { label: "lane-attempts.sqlite row unreadable", failed: true } } : result;
  } catch { return { ...result, issue: { label: "lane-attempts.sqlite unreadable", failed: true } }; }
  finally { database?.close(); }
}
