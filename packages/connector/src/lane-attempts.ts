import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { isValidAgentName, UNRECORDED_LAUNCH_VALUE } from "@cairn/contract";
import { isManagedLaneRow, LANE_ATTEMPTS_PAGE_ROWS, MAX_LANE_ATTEMPTS_REPLY_BYTES, type AttemptRow, type LaneAttemptsResult, type OpenAttempt } from "@cairn/contract/fleet";

type SourceIssue = Readonly<{ label: string; failed: boolean }>;
export type LaneAttempts = { ended: AttemptRow[]; open: OpenAttempt[]; liveSessions: Set<string>; issue?: SourceIssue; seenIssue?: SourceIssue };

// Beside lane_attempts in the same file: agents the host saw listed, so one that had no attempt row is still found once it ends.
export const SEEN_KEPT_MS = 30 * 24 * 60 * 60 * 1000;
export const SEEN_AGENTS_SCHEMA = "CREATE TABLE IF NOT EXISTS seen_agents (id INTEGER PRIMARY KEY, node_id TEXT NOT NULL, "
  + "kind TEXT NOT NULL, session_id TEXT NOT NULL, terminal_id TEXT NOT NULL, name TEXT NOT NULL, working_directory TEXT, model TEXT, effort TEXT, "
  + "cairn_agent_id TEXT, ended_at INTEGER, UNIQUE (node_id, kind, session_id)) STRICT";
// Page cursors below this are lane_attempts rowids, cursors above it are seen_agents IDs.
export const SEEN_CURSOR_BASE = 2 ** 40;

export function reopenAgentName({ name, machine, sessionId }: Pick<AttemptRow, "name" | "machine" | "sessionId">): string {
  if (isValidAgentName(name)) return name;
  const suffix = createHash("sha256").update(JSON.stringify([machine, sessionId])).digest("hex").slice(0, 24);
  return `reopen-${suffix}`;
}

const conversationOf = (machine: string, sessionId: string): string => JSON.stringify([machine, sessionId]);

function readSeenEnds(database: DatabaseSync, cutoff: number) {
  const rows = new Map<string, AttemptRow>();
  if (database.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'seen_agents'").get() === undefined) return rows;
  const seen = database.prepare("SELECT id, node_id, kind, session_id, name, working_directory, model, effort, ended_at FROM seen_agents WHERE ended_at >= ? ORDER BY id").all(cutoff);
  if (seen.length === 0) return rows;
  for (const record of seen) {
    const machine = String(record.node_id), sessionId = String(record.session_id);
    rows.set(conversationOf(machine, sessionId), {
      rowid: SEEN_CURSOR_BASE + Number(record.id), phase: "done", machine, name: String(record.name), kind: String(record.kind), sessionId,
      workingDirectory: textOf(record.working_directory), endedAtMs: Number(record.ended_at),
      model: recordedText(record.model), effort: recordedText(record.effort), managed: false,
    });
  }
  return rows;
}

function trySeenRead<Result>(read: () => Result, fallback: Result, onError: (error: Error) => void): Result {
  try { return read(); }
  catch (error) {
    onError(new Error("seen_agents unreadable", { cause: error }));
    return fallback;
  }
}

/** Only scan for matches when the reader reaches the roster rows. SQLite extracts the relevant attempt fields. */
function unmatchedSeenEnds(database: DatabaseSync, seen: ReadonlyMap<string, AttemptRow>): AttemptRow[] {
  if (seen.size === 0) return [];
  const matches = database.prepare(`
    WITH attempts AS (
      SELECT CASE WHEN json_valid(state) THEN state ELSE '{}' END AS body FROM lane_attempts
    ), identities AS (
      SELECT trim(body ->> '$.request.nodeId') AS machine, trim(body ->> '$.request.name') AS name,
        trim(body ->> '$.request.kind') AS kind, trim(body ->> '$.phase') AS phase,
        lower(coalesce(nullif(trim(body ->> '$.live.sessionId'), ''),
          nullif(trim(body ->> '$.reply.sessionId'), ''),
          nullif(trim(body ->> '$.start.receipt.result.sessionId'), ''),
          CASE WHEN trim(body ->> '$.phase') <> 'done' THEN nullif(trim(body ->> '$.start.resumeSessionId'), '') END)) AS session,
        coalesce(body ->> '$.live.cairnAgentId', body ->> '$.reply.cairnAgentId', body ->> '$.start.cairnAgentId') AS agent,
        json_type(body, '$.placement') AS placement, json_type(body, '$.ticket') AS ticket
      FROM attempts
    )
    SELECT roster.node_id, roster.session_id, max(attempt.machine = roster.node_id AND attempt.session = roster.session_id) AS covered,
      max(coalesce(attempt.placement IN ('object', 'array') AND attempt.ticket IS NOT 'null', 0)) AS managed
    FROM seen_agents roster
    JOIN identities attempt ON attempt.phase <> ''
      AND attempt.name <> '' AND attempt.kind <> ''
      AND (attempt.session = roster.session_id OR attempt.agent = roster.cairn_agent_id)
    WHERE roster.ended_at IS NOT NULL
    GROUP BY roster.node_id, roster.session_id
  `).all();
  const byConversation = new Map(matches.map(row => [conversationOf(String(row.node_id), String(row.session_id)), row]));
  return [...seen].flatMap(([conversation, row]) => {
    const match = byConversation.get(conversation);
    if (match?.covered === 1) return [];
    return [match?.managed === 1 ? { ...row, managed: true } : row];
  });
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
  const sessionId = (textOf(live?.sessionId) ?? textOf(reply?.sessionId) ?? textOf(result?.sessionId))?.toLowerCase();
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

  get full(): boolean { return this.#scanned === LANE_ATTEMPTS_PAGE_ROWS; }

  /** Answers the finished reply when this row no longer fits, and nothing while the page has room. */
  take(cursor: number, row: AttemptRow | OpenAttempt | undefined): LaneAttemptsResult | undefined {
    if (this.full) return { kind: "rows", rows: this.rows, next: this.next };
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
    if (page.full) return { kind: "rows", rows: page.rows, next: page.next };
    if (typeof record.rowid !== "number") return { kind: "store-unavailable" };
    const parsed = parseAttemptRow(record.rowid, record.state);
    if (parsed === undefined) return { kind: "store-unavailable" };
    const full = page.take(record.rowid, parsed.row === undefined ? parsed.open : endedLater(parsed.row, seen));
    if (full !== undefined) return full;
  }
  return undefined;
}

export function readLaneAttemptPage(database: DatabaseSync, after: number, onSeenError: (error: Error) => void = console.warn, now = Date.now()): LaneAttemptsResult {
  const seen = trySeenRead(() => readSeenEnds(database, now - SEEN_KEPT_MS), new Map(), onSeenError);
  const page = new AttemptPage(after);
  const stopped = takeAttempts(database, after, page, seen);
  if (stopped !== undefined) return stopped;
  const extra = trySeenRead(() => unmatchedSeenEnds(database, seen), [], onSeenError);
  for (const row of extra) {
    if (row.rowid <= after) continue;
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
    const opened = new sqlite.DatabaseSync(attemptsPath, { readOnly: true });
    database = opened;
    if (opened.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'lane_attempts'").get() === undefined) {
      return { ...result, issue: { label: "lane-attempts.sqlite missing lane_attempts table", failed: true } };
    }
    const onSeenError = (error: Error) => { result.seenIssue = { label: error.message, failed: true }; };
    const seen = trySeenRead(() => readSeenEnds(opened, Date.now() - SEEN_KEPT_MS), new Map(), onSeenError);
    let badRow = false;
    for (const row of opened.prepare("SELECT rowid, state FROM lane_attempts ORDER BY rowid ASC").all()) {
      const parsed = isRecord(row) && typeof row.rowid === "number" ? parseAttemptRow(row.rowid, row.state) : undefined;
      if (parsed === undefined) { badRow = true; continue; }
      if (parsed.open !== undefined) {
        result.open.push(parsed.open);
        if (parsed.open.sessionId !== undefined) result.liveSessions.add(parsed.open.sessionId);
      } else if (parsed.row !== undefined) {
        result.ended.push(endedLater(parsed.row, seen));
      }
    }
    for (const row of trySeenRead(() => unmatchedSeenEnds(opened, seen), [], onSeenError)) result.ended.push(row);
    return badRow ? { ...result, issue: { label: "lane-attempts.sqlite row unreadable", failed: true } } : result;
  } catch { return { ...result, issue: { label: "lane-attempts.sqlite unreadable", failed: true } }; }
  finally { database?.close(); }
}
