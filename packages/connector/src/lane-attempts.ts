import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { UNRECORDED_LAUNCH_VALUE } from "@cairn/contract";
import { isManagedLaneRow, LANE_ATTEMPTS_PAGE_ROWS, MAX_LANE_ATTEMPTS_REPLY_BYTES, type AttemptRow, type LaneAttemptsResult, type OpenAttempt } from "@cairn/contract/fleet";

type SourceIssue = Readonly<{ label: string; failed: boolean }>;
export type LaneAttempts = { ended: AttemptRow[]; open: OpenAttempt[]; liveSessions: Set<string>; issue?: SourceIssue };

// Beside lane_attempts in the same file: agents the host saw listed, so one that had no attempt row is still found once it ends.
export const SEEN_AGENTS_SCHEMA = "CREATE TABLE IF NOT EXISTS seen_agents (id INTEGER PRIMARY KEY AUTOINCREMENT, node_id TEXT NOT NULL, "
  + "kind TEXT NOT NULL, session_id TEXT NOT NULL, name TEXT NOT NULL, working_directory TEXT, model TEXT, effort TEXT, "
  + "cairn_agent_id TEXT, ended_at INTEGER, UNIQUE (node_id, kind, session_id)) STRICT";
// Page cursors below this are lane_attempts rowids, cursors above it are seen_agents IDs.
export const SEEN_CURSOR_BASE = 2 ** 40;

const conversationOf = (machine: string, sessionId: string): string => JSON.stringify([machine, sessionId]);

/** Ended seen rows as attempt rows, and which conversations the attempt rows already cover. */
function readSeenEnds(database: DatabaseSync) {
  const rows = new Map<string, AttemptRow>();
  const covered = new Set<string>();
  if (database.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'seen_agents'").get() === undefined) return { rows, covered };
  const seen = database.prepare("SELECT id, node_id, kind, session_id, name, working_directory, model, effort, ended_at FROM seen_agents WHERE ended_at IS NOT NULL ORDER BY id").all();
  if (seen.length === 0) return { rows, covered };
  for (const record of seen) {
    const machine = String(record.node_id), sessionId = String(record.session_id);
    rows.set(conversationOf(machine, sessionId), {
      rowid: SEEN_CURSOR_BASE + Number(record.id), phase: "done", machine, name: String(record.name), kind: String(record.kind), sessionId,
      workingDirectory: textOf(record.working_directory), endedAtMs: Number(record.ended_at),
      model: recordedText(record.model), effort: recordedText(record.effort), managed: false,
    });
  }
  for (const record of database.prepare("SELECT rowid, state FROM lane_attempts").all()) {
    const parsed = typeof record.rowid === "number" ? parseAttemptRow(record.rowid, record.state) : undefined;
    const attempt = parsed?.row ?? parsed?.open;
    if (attempt?.sessionId !== undefined) covered.add(conversationOf(attempt.machine, attempt.sessionId));
  }
  return { rows, covered };
}

/** One conversation shows once: its attempt row, ended at whichever of the two ends is newer. */
function endedLater(attempt: AttemptRow, seen: ReadonlyMap<string, AttemptRow>): AttemptRow {
  const other = seen.get(conversationOf(attempt.machine, attempt.sessionId))?.endedAtMs;
  return other === undefined || (attempt.endedAtMs ?? 0) >= other ? attempt : { ...attempt, endedAtMs: other };
}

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

/** One reply's rows, up to the row and byte limits; `next` is the cursor of the last row taken. */
class AttemptPage {
  readonly rows: (AttemptRow | OpenAttempt)[] = [];
  next: number;
  readonly #after: number;
  #scanned = 0;
  // Leave room for the request ID, cursor, and framing around the serialized rows.
  #bytes = 512;

  constructor(after: number) {
    this.#after = after;
    this.next = after;
  }

  /** Answers the finished reply when this row no longer fits, and nothing while the page has room. */
  take(cursor: number, row: AttemptRow | OpenAttempt | undefined): LaneAttemptsResult | undefined {
    if (this.#scanned === LANE_ATTEMPTS_PAGE_ROWS) return { kind: "rows", rows: this.rows, next: this.next };
    if (row !== undefined) {
      this.#bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
      if (this.#bytes >= MAX_LANE_ATTEMPTS_REPLY_BYTES) {
        return this.next === this.#after ? { kind: "store-unavailable" } : { kind: "rows", rows: this.rows, next: this.next };
      }
      this.rows.push(row);
    }
    this.next = cursor;
    this.#scanned += 1;
    return undefined;
  }
}

function takeAttempts(database: DatabaseSync, after: number, page: AttemptPage, seen: ReadonlyMap<string, AttemptRow>): LaneAttemptsResult | undefined {
  if (after >= SEEN_CURSOR_BASE) return undefined;
  const records = database.prepare("SELECT rowid, state FROM lane_attempts WHERE rowid > ? ORDER BY rowid LIMIT ?")
    .iterate(after, LANE_ATTEMPTS_PAGE_ROWS + 1);
  for (const record of records) {
    if (typeof record.rowid !== "number") return { kind: "store-unavailable" };
    const parsed = parseAttemptRow(record.rowid, record.state);
    if (parsed === undefined) return { kind: "store-unavailable" };
    const full = page.take(record.rowid, parsed.row === undefined ? parsed.open : endedLater(parsed.row, seen));
    if (full !== undefined) return full;
  }
  return undefined;
}

export function readLaneAttemptPage(database: DatabaseSync, after: number): LaneAttemptsResult {
  const seen = readSeenEnds(database);
  const page = new AttemptPage(after);
  const stopped = takeAttempts(database, after, page, seen.rows);
  if (stopped !== undefined) return stopped;
  for (const [conversation, row] of seen.rows) {
    if (row.rowid <= after || seen.covered.has(conversation)) continue;
    const full = page.take(row.rowid, row);
    if (full !== undefined) return full;
  }
  return { kind: "rows", rows: page.rows };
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
    const seen = readSeenEnds(database);
    let badRow = false;
    for (const row of database.prepare("SELECT rowid, state FROM lane_attempts ORDER BY rowid ASC").all()) {
      const parsed = isRecord(row) && typeof row.rowid === "number" ? parseAttemptRow(row.rowid, row.state) : undefined;
      if (parsed === undefined) { badRow = true; continue; }
      if (parsed.open !== undefined) {
        result.open.push(parsed.open);
        if (parsed.open.sessionId !== undefined) result.liveSessions.add(parsed.open.sessionId);
      } else if (parsed.row !== undefined) {
        result.ended.push(endedLater(parsed.row, seen.rows));
      }
    }
    for (const [conversation, row] of seen.rows) if (!seen.covered.has(conversation)) result.ended.push(row);
    return badRow ? { ...result, issue: { label: "lane-attempts.sqlite row unreadable", failed: true } } : result;
  } catch { return { ...result, issue: { label: "lane-attempts.sqlite unreadable", failed: true } }; }
  finally { database?.close(); }
}
