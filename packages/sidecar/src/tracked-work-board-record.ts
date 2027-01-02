import type { StatementSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { externalRefSchema, type ExternalRef } from "@cairn/contract/tracked-work";
import { BOARD_WINDOW_DAYS, boardPullRequestSchema, type BoardList } from "@cairn/contract/tracked-work-page";

const DAY_MS = 24 * 60 * 60_000;
export const BOARD_RECORD_KEEP_MS = 90 * DAY_MS;

/** A migration step of the tracked work store, so an edit here never reaches a store that already applied it. */
export const BOARD_RECORD_TABLES = `
  CREATE TABLE board_entries (
    entry_id INTEGER PRIMARY KEY, kind TEXT NOT NULL, connection_id TEXT NOT NULL, external_id TEXT NOT NULL, ticket_key TEXT,
    projects TEXT NOT NULL, answer TEXT NOT NULL, cause TEXT, rules_version INTEGER NOT NULL, setting INTEGER NOT NULL,
    first_seen_ms INTEGER NOT NULL, ended_ms INTEGER, cleared_ms INTEGER, first_entry_id INTEGER
  ) STRICT;
  CREATE UNIQUE INDEX board_entries_open ON board_entries (kind, connection_id, external_id) WHERE ended_ms IS NULL;
  CREATE INDEX board_entries_by_cause ON board_entries (cause);
  CREATE INDEX board_entries_by_end ON board_entries (ended_ms);
  CREATE TABLE board_recorded (
    connection_id TEXT NOT NULL, external_id TEXT NOT NULL, from_ms INTEGER NOT NULL, until_ms INTEGER NOT NULL,
    PRIMARY KEY (connection_id, external_id, from_ms)
  ) STRICT;
`;

/**
 * The migration step after the board setting. An entry that ended before it has no reason. `last_pass_ms` keeps a commit that is still
 * shown from being deleted and stored again as a new one.
 */
export const BOARD_EVIDENCE_TABLES = `
  ALTER TABLE board_entries ADD COLUMN counted_ms INTEGER;
  ALTER TABLE board_entries ADD COLUMN end_reason TEXT;
  ALTER TABLE board_entries ADD COLUMN ended_after_gap INTEGER;
  CREATE TABLE board_orders (
    order_id INTEGER PRIMARY KEY, connection_id TEXT NOT NULL, external_id TEXT NOT NULL, at_ms INTEGER NOT NULL, setting INTEGER NOT NULL, ready TEXT NOT NULL
  ) STRICT;
  CREATE INDEX board_orders_by_project ON board_orders (connection_id, external_id, order_id);
  CREATE TABLE board_commits (
    pull_request TEXT NOT NULL, head TEXT NOT NULL, read_ms INTEGER NOT NULL, last_pass_ms INTEGER NOT NULL, PRIMARY KEY (pull_request, head)
  ) STRICT;
`;

type AnswerFields = Readonly<Record<string, unknown>>;
/** A `BoardAnswer` as stored. The names are plain text, because an old entry may hold a type that a later version no longer has. */
type StoredAnswer = Readonly<{ notJudged: readonly string[]; oldestReadMs: number | null; agents?: readonly unknown[] | undefined }> & (
  | Readonly<{ kind: "step"; step: string; target: AnswerFields }>
  | Readonly<{ kind: "stop"; type: string; group: string; action: string; facts: AnswerFields; cause: string }>);
export const laterCommitsOf = ({ notJudged }: StoredAnswer): Readonly<{ laterCommits?: true }> =>
  notJudged.includes("commits-since-review") ? { laterCommits: true } : {};
/** A stored row of a later or damaged shape shows as not read, never as "No lane". */
const boardPullRequests = (agents: readonly unknown[]) => agents.map((stored) => {
  const read = boardPullRequestSchema.safeParse(stored);
  return read.success ? read.data : { pullRequest: "?", state: "not-known", agents: [] };
});
const pullRequestsOf = ({ agents }: StoredAnswer) => agents === undefined ? {} : { pullRequests: boardPullRequests(agents) };
/** What an answer is about: a ticket by its issue, or a whole project that could not be judged. */
export type BoardSubject = Readonly<{ kind: "ticket" | "project"; ref: ExternalRef }>;
/** `ticketKey` is null for a project. `projects` are the tracked projects that hold the ticket, or the project itself. */
export type BoardFinding = Readonly<{ subject: BoardSubject; ticketKey: string | null; projects: readonly ExternalRef[]; answer: StoredAnswer; firstSeenMs: number }>;
const END_REASONS = ["another-answer", "no-answer", "ticket-ended", "ticket-left", "project-not-listed", "damaged"] as const;
type EndReason = (typeof END_REASONS)[number];
export type BoardEnd = Readonly<{ subject: BoardSubject; reason: Exclude<EndReason, "another-answer"> }>;
/** A project's ready tickets, the first to start first. `issue` is null for a ticket that could not be judged. */
export type ReadyOrder = readonly Readonly<{ task: string | null; ticket: string; issue: ExternalRef | null }>[] | "not-judged" | "no-plan";
/** The last commit of an open pull request, with the time of the read that showed it. */
type ShownCommit = Readonly<{ pullRequest: string; head: string; readMs: number }>;
/**
 * One pass, written whole or not at all. `answers` holds only answers that count by now; one that is already the
 * subject's open entry adds no second one, only projects that the entry does not name yet. A subject in neither list keeps its entry, and `cleared` names causes.
 */
export type BoardPass = Readonly<{
  atMs: number;
  /** The project looked at, and whether this pass goes on from its last one. Null when no project was looked at, which records no time. */
  recorded: Readonly<{ project: ExternalRef; continues: boolean; order: ReadyOrder; commits: readonly ShownCommit[] }> | null;
  rulesVersion: number;
  setting: number;
  answers: readonly BoardFinding[];
  ended: readonly BoardEnd[];
  /** The subjects whose entry ends in this pass, in either way, at an unknown time in a gap between two passes. Left out when there is none. */
  afterGap?: readonly BoardSubject[];
  cleared: readonly string[];
}>;
/** `firstEntryId` names the first entry of a stop that came back without having been cleared; that one may be deleted by now. */
export type BoardEntry = BoardFinding & Readonly<{ entryId: number; rulesVersion: number; setting: number; endedMs: number | null; clearedMs: number | null; firstEntryId: number | null }>;
/** The columns as stored, so a damaged entry can still be found and ended. */
type UnreadableEntry = Readonly<{ entryId: number; kind: string; ref: ExternalRef; ticketKey: string | null; ended: boolean; reason: string }>;
/** `uncleared` are the stops that ended and were not cleared. A cause can be in both, when its stop came back after it was cleared. */
export type BoardRecord = Readonly<{ open: readonly BoardEntry[]; uncleared: readonly BoardEntry[]; clearedCauses: ReadonlySet<string>; unreadable: readonly UnreadableEntry[] }>;

type Row = Record<string, unknown>;
type Database = Readonly<{ prepare(sql: string): Pick<StatementSync, "get" | "run" | "all"> }>;

export class BoardRecordError extends Error {}

const refuse = (what: string): never => { throw new BoardRecordError(`${what} is not valid`); };
const text = (value: unknown, what: string): string => (typeof value === "string" && value.trim() !== "" ? value : refuse(what));
const whole = (value: unknown, what: string): number => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : refuse(what));
const wholeOrNull = (value: unknown, what: string): number | null => (value === null ? null : whole(value, what));
const list = (value: unknown, what: string): readonly unknown[] => (Array.isArray(value) ? value : refuse(what));
const fields = (value: unknown, what: string): Row => (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Row : refuse(what));

function checkedRef(value: unknown, what: string): ExternalRef {
  const parsed = externalRefSchema.safeParse(value);
  return parsed.success ? parsed.data : refuse(what);
}

function checkedSubject(value: unknown): BoardSubject {
  const { kind, ref } = fields(value, "subject");
  return { kind: kind === "ticket" || kind === "project" ? kind : refuse("subject kind"), ref: checkedRef(ref, "subject") };
}

function checkedAnswer(value: unknown): StoredAnswer {
  const answer = fields(value, "answer");
  list(answer.notJudged, "not judged").forEach((name) => text(name, "not judged"));
  if (answer.agents !== undefined) list(answer.agents, "agents");
  if (answer.oldestReadMs !== null && !Number.isFinite(answer.oldestReadMs)) refuse("oldest read");
  if (answer.kind === "stop") {
    for (const name of ["type", "group", "action", "cause"]) text(answer[name], name);
    fields(answer.facts, "facts");
  } else if (answer.kind === "step") {
    text(answer.step, "step");
    fields(answer.target, "target");
    if (answer.cause !== undefined) refuse("cause of a step");
  } else refuse("answer kind");
  return answer as StoredAnswer;
}

function checkedFinding(value: unknown): BoardFinding {
  const finding = fields(value, "finding");
  const subject = checkedSubject(finding.subject);
  const projects = list(finding.projects, "projects").map((project) => checkedRef(project, "project"));
  if (projects.length === 0) refuse("projects");
  if (subject.kind === "project" && finding.ticketKey !== null) refuse("ticket key of a project");
  return {
    subject, projects, ticketKey: subject.kind === "project" ? null : text(finding.ticketKey, "ticket key"),
    answer: checkedAnswer(finding.answer), firstSeenMs: whole(finding.firstSeenMs, "first seen"),
  };
}

function checkedOrder(value: unknown): ReadyOrder {
  if (value === "not-judged" || value === "no-plan") return value;
  return list(value, "order").map((ready) => {
    const { task, ticket, issue } = fields(ready, "order");
    return { task: task === null ? null : text(task, "task"), ticket: text(ticket, "ticket of a task"), issue: issue === null ? null : checkedRef(issue, "issue of a task") };
  });
}

const checkedCommit = (pullRequest: unknown, head: unknown, readMs: unknown): ShownCommit =>
  ({ pullRequest: text(pullRequest, "pull request"), head: text(head, "commit"), readMs: whole(readMs, "read of a commit") });
const checkedReason = (value: unknown): EndReason => END_REASONS.find((reason) => reason === value) ?? refuse("end reason");

/** Throws a `BoardRecordError` for anything that could not be read back. */
export function checkedPass(pass: BoardPass): BoardPass {
  return {
    atMs: whole(pass.atMs, "time"), rulesVersion: whole(pass.rulesVersion, "rules version"), setting: whole(pass.setting, "setting"),
    recorded: pass.recorded === null ? null : { project: checkedRef(pass.recorded.project, "project"), continues: pass.recorded.continues, order: checkedOrder(pass.recorded.order),
      commits: pass.recorded.commits.map(({ pullRequest, head, readMs }) => checkedCommit(pullRequest, head, readMs)) },
    // Through JSON first, so an answer compares as it will be read back.
    answers: pass.answers.map((finding) => checkedFinding(JSON.parse(JSON.stringify(finding)) as unknown)),
    ended: pass.ended.map(({ subject, reason }) => ({ subject: checkedSubject(subject), reason: checkedReason(reason) as BoardEnd["reason"] })),
    afterGap: (pass.afterGap ?? []).map(checkedSubject),
    cleared: pass.cleared.map((cause) => text(cause, "cleared cause")),
  };
}

function readEntry(row: Row): BoardEntry {
  const finding = checkedFinding({
    subject: { kind: row.kind, ref: { connectionId: row.connection_id, externalId: row.external_id } }, ticketKey: row.ticket_key,
    projects: JSON.parse(String(row.projects)) as unknown, firstSeenMs: row.first_seen_ms,
    answer: { ...fields(JSON.parse(String(row.answer)), "answer"), ...(row.cause === null ? {} : { cause: row.cause }) },
  });
  const endedMs = wholeOrNull(row.ended_ms, "end");
  const clearedMs = wholeOrNull(row.cleared_ms, "clearing");
  if (clearedMs !== null && (endedMs === null || finding.answer.kind !== "stop")) refuse("clearing");
  return {
    ...finding, entryId: whole(row.entry_id, "entry"), rulesVersion: whole(row.rules_version, "rules version"), setting: whole(row.setting, "setting"),
    endedMs, clearedMs, firstEntryId: wholeOrNull(row.first_entry_id, "first entry"),
  };
}

function entryOrDamage(row: Row): BoardEntry | UnreadableEntry {
  try {
    return readEntry(row);
  } catch (error) {
    return {
      entryId: Number(row.entry_id), kind: String(row.kind), ref: { connectionId: String(row.connection_id), externalId: String(row.external_id) },
      ticketKey: typeof row.ticket_key === "string" ? row.ticket_key : null, ended: row.ended_ms !== null, reason: error instanceof Error ? error.message : String(error),
    };
  }
}

const isRead = (entry: BoardEntry | UnreadableEntry): entry is BoardEntry => "answer" in entry;

export function readTicketBoardAnswer(database: Database, ticket: string): StoredAnswer | undefined {
  const [row, duplicate] = database.prepare("SELECT * FROM board_entries WHERE kind = 'ticket' AND ended_ms IS NULL AND ticket_key = ? LIMIT 2").all(ticket);
  if (row === undefined || duplicate !== undefined) return;
  const entry = entryOrDamage(row);
  return isRead(entry) ? entry.answer : undefined;
}

/** The facts of a stop may differ while it stays the same one; its cause names it. */
export function sameAnswer(left: StoredAnswer, right: StoredAnswer): boolean {
  if (left.kind === "step") return right.kind === "step" && left.step === right.step && isDeepStrictEqual(left.target, right.target);
  return right.kind === "stop" && left.type === right.type && left.cause === right.cause;
}

const subjectValues = ({ kind, ref }: BoardSubject) => [kind, ref.connectionId, ref.externalId] as const;
const OPEN_OF_SUBJECT = "kind = ? AND connection_id = ? AND external_id = ? AND ended_ms IS NULL";

/** Runs inside the caller's write transaction, with a pass from `checkedPass`. A throw must roll the whole pass back. */
export function writePass(database: Database, { atMs, recorded, rulesVersion, setting, answers, ended, afterGap = [], cleared }: BoardPass): void {
  // An open entry is never cleared, so ending a damaged one must not turn it into a cleared one.
  const update = database.prepare(`UPDATE board_entries SET ended_ms = ?, cleared_ms = NULL, end_reason = ?, ended_after_gap = ? WHERE ${OPEN_OF_SUBJECT}`);
  const end = (subject: BoardSubject, endedMs: number, reason: EndReason) =>
    update.run(endedMs, reason, Number(afterGap.some((other) => isDeepStrictEqual(other, subject))), ...subjectValues(subject));
  for (const { subject, reason } of ended) end(subject, atMs, reason);
  for (const finding of answers) {
    const row = database.prepare(`SELECT * FROM board_entries WHERE ${OPEN_OF_SUBJECT}`).get(...subjectValues(finding.subject));
    const open = row === undefined ? undefined : entryOrDamage(row);
    if (open !== undefined && isRead(open) && sameAnswer(open.answer, finding.answer)) {
      const more = finding.projects.filter((project) => !open.projects.some((held) => isDeepStrictEqual(held, project)));
      if (more.length > 0) database.prepare("UPDATE board_entries SET projects = ? WHERE entry_id = ?").run(JSON.stringify([...open.projects, ...more]), open.entryId);
      refreshAgents(database, open, finding.answer.agents);
      continue;
    }
    end(finding.subject, finding.firstSeenMs, open === undefined || isRead(open) ? "another-answer" : "damaged");
    insertEntry(database, finding, rulesVersion, setting, atMs);
  }
  for (const cause of cleared) {
    if (database.prepare("SELECT 1 FROM board_entries WHERE cause = ? AND ended_ms IS NULL").get(cause) !== undefined) refuse("clearing a stop that has not ended");
    database.prepare("UPDATE board_entries SET cleared_ms = ? WHERE cause = ? AND cleared_ms IS NULL").run(atMs, cause);
  }
  if (recorded !== null) {
    recordTime(database, recorded, atMs);
    recordOrder(database, recorded, setting, atMs);
    // Written at most once a day, so a pass without a new commit nearly always changes nothing.
    const store = database.prepare(`INSERT INTO board_commits VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET last_pass_ms = excluded.last_pass_ms
      WHERE excluded.last_pass_ms >= last_pass_ms + ${DAY_MS}`);
    for (const { pullRequest, head, readMs } of recorded.commits) store.run(pullRequest, head, readMs, atMs);
  }
  deleteOld(database, atMs - BOARD_RECORD_KEEP_MS);
}

/** Last in the pass, so a stop returning in the same pass keeps the entries with its cause: without them a cleared one would read as new. */
function deleteOld(database: Database, beforeMs: number): void {
  database.prepare(`DELETE FROM board_entries WHERE ended_ms < ?
    AND NOT EXISTS (SELECT 1 FROM board_entries AS still WHERE still.cause = board_entries.cause AND still.ended_ms IS NULL)`).run(beforeMs);
  database.prepare("DELETE FROM board_recorded WHERE until_ms < ?").run(beforeMs);
  // The last pass that saw a commit is up to a day later than its row says.
  database.prepare("DELETE FROM board_commits WHERE last_pass_ms < ?").run(beforeMs - DAY_MS);
  // The order in force when the 90 days begin stays, unless its project has no recorded time left.
  database.prepare(`DELETE FROM board_orders WHERE at_ms < ? AND (
    EXISTS (SELECT 1 FROM board_orders AS later WHERE later.connection_id = board_orders.connection_id AND later.external_id = board_orders.external_id
      AND later.order_id > board_orders.order_id AND later.at_ms <= ?)
    OR NOT EXISTS (SELECT 1 FROM board_recorded WHERE board_recorded.connection_id = board_orders.connection_id AND board_recorded.external_id = board_orders.external_id))`).run(beforeMs, beforeMs);
}

/** Compared as stored text, so a damaged row only differs. */
function recordOrder(database: Database, { project, continues, order }: NonNullable<BoardPass["recorded"]>, setting: number, atMs: number): void {
  const names = [project.connectionId, project.externalId] as const;
  const ready = JSON.stringify(order);
  const last = database.prepare("SELECT setting, ready FROM board_orders WHERE connection_id = ? AND external_id = ? ORDER BY order_id DESC LIMIT 1").get(...names);
  if (continues && last?.setting === setting && last.ready === ready) return;
  database.prepare("INSERT INTO board_orders (connection_id, external_id, at_ms, setting, ready) VALUES (?, ?, ?, ?, ?)").run(...names, atMs, setting, ready);
}

/** Who works on it may change while the answer stays, and the row shows who works on it now. */
function refreshAgents(database: Database, { entryId, answer }: BoardEntry, agents: StoredAnswer["agents"]): void {
  if (isDeepStrictEqual(answer.agents, agents)) return;
  // The cause has its own column.
  const stored = JSON.stringify({ ...answer, agents, cause: undefined });
  database.prepare("UPDATE board_entries SET answer = ? WHERE entry_id = ?").run(stored, entryId);
}

function insertEntry(database: Database, { subject, ticketKey, projects, answer, firstSeenMs }: BoardFinding, rulesVersion: number, setting: number, countedMs: number): void {
  const { cause = null, ...rest } = answer.kind === "stop" ? answer : { ...answer, cause: null };
  database.prepare(`INSERT INTO board_entries (kind, connection_id, external_id, ticket_key, projects, answer, cause, rules_version, setting, first_seen_ms, first_entry_id, counted_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(...subjectValues(subject), ticketKey, JSON.stringify(projects), JSON.stringify(rest), cause, rulesVersion, setting, firstSeenMs, firstUncleared(database, cause), countedMs);
}

function firstUncleared(database: Database, cause: string | null): number | null {
  const row = database.prepare("SELECT * FROM board_entries WHERE cause = ? AND ended_ms IS NOT NULL ORDER BY entry_id").all(cause).find((earlier) => {
    const entry = entryOrDamage(earlier);
    return !isRead(entry) || entry.clearedMs === null;
  });
  return row === undefined ? null : Number(row.first_entry_id ?? row.entry_id);
}

/** With no interval left to go on from, a pass starts one: a gap too many is harmless, one that is missing is not. */
function recordTime(database: Database, { project, continues }: NonNullable<BoardPass["recorded"]>, atMs: number): void {
  const names = [project.connectionId, project.externalId] as const;
  const extended = continues && database.prepare(`UPDATE board_recorded SET until_ms = max(until_ms, ?) WHERE connection_id = ? AND external_id = ?
    AND from_ms = (SELECT max(from_ms) FROM board_recorded WHERE connection_id = ? AND external_id = ?)`).run(atMs, ...names, ...names).changes === 1;
  if (!extended) database.prepare("INSERT INTO board_recorded VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING").run(...names, atMs, atMs);
}

/** What a restarted host needs to go on. Every entry is read, so a damaged one is named and never hides another. */
export function readBoardRecord(database: Database): BoardRecord {
  const read = database.prepare("SELECT * FROM board_entries ORDER BY entry_id").all().map(entryOrDamage);
  const entries = read.filter(isRead);
  return {
    open: entries.filter(({ endedMs }) => endedMs === null),
    uncleared: entries.filter(({ answer, endedMs, clearedMs }) => answer.kind === "stop" && endedMs !== null && clearedMs === null),
    clearedCauses: new Set(entries.flatMap(({ answer, clearedMs }) => (answer.kind === "stop" && clearedMs !== null ? [answer.cause] : []))),
    unreadable: read.filter((entry): entry is UnreadableEntry => !isRead(entry)),
  };
}

/** `endReason` is null while the entry is open. The other fields are null for what happened before the host kept them. */
type EntryEvidence = Readonly<{ entryId: number; countedMs: number | null; endReason: EndReason | "unknown" | null; endedAfterGap: boolean | null }>;
type OrderEvidence = Readonly<{ project: ExternalRef; atMs: number; setting: number; order: ReadyOrder }>;
export type BoardEvidence = Readonly<{ entries: readonly EntryEvidence[]; orders: readonly OrderEvidence[]; commits: readonly ShownCommit[];
  damaged: readonly Readonly<{ table: string; row: number; reason: string }>[] }>;

/** What the host kept beside the entries, oldest first. An order holds until its project's next one, within its recorded time. */
export function readBoardEvidence(database: Database): BoardEvidence {
  const damaged: BoardEvidence["damaged"][number][] = [];
  const readAll = <Read>(table: string, readRow: (row: Row) => Read): Read[] => database.prepare(`SELECT rowid AS row_number, * FROM ${table} ORDER BY rowid`).all().flatMap((row) => {
    try {
      return [readRow(row)];
    } catch (error) {
      damaged.push({ table, row: Number(row.row_number), reason: error instanceof Error ? error.message : String(error) });
      return [];
    }
  });
  return {
    entries: readAll("board_entries", (row) => ({
      entryId: whole(row.entry_id, "entry"), countedMs: wholeOrNull(row.counted_ms, "counting"),
      endReason: row.end_reason !== null ? checkedReason(row.end_reason) : row.ended_ms === null ? null : "unknown",
      endedAfterGap: row.ended_after_gap === null ? null : row.ended_after_gap === 1,
    })),
    orders: readAll("board_orders", (row) => ({ project: checkedRef({ connectionId: row.connection_id, externalId: row.external_id }, "project"), atMs: whole(row.at_ms, "time"),
      setting: whole(row.setting, "setting"), order: checkedOrder(JSON.parse(String(row.ready))) })),
    commits: readAll("board_commits", (row) => checkedCommit(row.pull_request, row.head, row.read_ms)),
    damaged,
  };
}

/** Every commit that a pass was shown, and how many rows of them are damaged. */
export function readBoardCommits(database: Database): Readonly<{ commits: readonly ShownCommit[]; damaged: number }> {
  const read = database.prepare("SELECT * FROM board_commits ORDER BY rowid").all().map((row) => {
    try {
      return checkedCommit(row.pull_request, row.head, row.read_ms);
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  });
  return { commits: read.filter((commit): commit is ShownCommit => !(commit instanceof Error)), damaged: read.filter((commit) => commit instanceof Error).length };
}

/** `endedAfterGap`: the step ended at an unknown time before its stored end. */
export type BoardStep = BoardEntry & Readonly<{ endedAfterGap: boolean }>;

/** The next steps first seen after `sinceMs`, ended ones too, oldest first, and when each damaged entry was first seen on which ticket. */
export function readBoardSteps(database: Database, sinceMs: number): Readonly<{ steps: readonly BoardStep[]; damaged: readonly Readonly<{ ref: ExternalRef; firstSeenMs: number }>[] }> {
  const read = database.prepare("SELECT * FROM board_entries WHERE first_seen_ms > ? AND cause IS NULL ORDER BY first_seen_ms, entry_id").all(sinceMs)
    .map((row) => ({ entry: entryOrDamage(row), endedAfterGap: row.ended_after_gap === 1, firstSeenMs: Number(row.first_seen_ms) }));
  return {
    steps: read.flatMap(({ entry, endedAfterGap }) => isRead(entry) && entry.answer.kind === "step" && entry.ticketKey !== null ? [{ ...entry, endedAfterGap }] : []),
    damaged: read.flatMap(({ entry, firstSeenMs }) => isRead(entry) ? [] : [{ ref: entry.ref, firstSeenMs }]),
  };
}

const BOARD_DAMAGED_MAX = 50;
type ListedProject = Readonly<{ itemId: string; name: string; ref: ExternalRef; named: boolean; overLimit: boolean }>;
export type BoardListAsked = Readonly<{ nowMs: number; projects: readonly ListedProject[]; unreadable: readonly string[]; skipped: readonly string[] }>;
/** `available` is the most entries any project has; `slice` cuts each project's list to `take`. */
export type BoardListDraft = Readonly<{ available: number; slice: (take: number) => BoardList }>;

const refKey = ({ connectionId, externalId }: ExternalRef): string => JSON.stringify([connectionId, externalId]);

/** A damaged entry whose projects cannot be read belongs to every answer, so none hides it. */
function storedProjects(row: Row): readonly string[] | Error {
  try {
    return list(JSON.parse(String(row.projects)) as unknown, "projects").map((project) => refKey(checkedRef(project, "project")));
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

/** Reads the open entries and those that ended inside the window, each through its own index. */
export function readBoardList(database: Database, { nowMs, projects, unreadable, skipped }: BoardListAsked): BoardListDraft {
  const windowMs = BOARD_WINDOW_DAYS * 24 * 60 * 60_000;
  const sinceMs = nowMs - windowMs;
  const rows = [
    ...database.prepare("SELECT * FROM board_entries WHERE ended_ms IS NULL").all(),
    // An ended step counts for nothing; only a row that does not read as one is fetched without a cause.
    ...database.prepare(`SELECT * FROM board_entries WHERE ended_ms > ? AND (cause IS NOT NULL
      OR CASE WHEN json_valid(answer) THEN json_extract(answer, '$.kind') END IS NOT 'step')`).all(sinceMs),
  ];
  const wanted = new Set(projects.flatMap(({ ref, named }) => (named ? [refKey(ref)] : [])));
  const open = new Map<string, BoardEntry[]>([...wanted].map((key) => [key, []]));
  const counted = new Map<string, Map<string, Set<number>>>([["waits", new Map()], ["decision", new Map()], ["broken", new Map()]]);
  const damaged: string[] = [];
  for (const row of rows) {
    const entry = entryOrDamage(row);
    if (!isRead(entry)) {
      const held = storedProjects(row);
      if (held instanceof Error || held.length === 0 || held.some((key) => wanted.has(key))) damaged.push(entry.ticketKey ?? `entry ${entry.entryId}`);
      continue;
    }
    const keys = entry.projects.map(refKey).filter((key) => wanted.has(key));
    if (keys.length === 0) continue;
    if (entry.endedMs === null) for (const key of keys) open.get(key)!.push(entry);
    if (entry.answer.kind !== "stop") continue;
    const types = counted.get(entry.answer.group) ?? new Map<string, Set<number>>();
    counted.set(entry.answer.group, types);
    // A stop that came back without having been cleared shares its first entry's number.
    types.set(entry.answer.type, (types.get(entry.answer.type) ?? new Set<number>()).add(entry.firstEntryId ?? entry.entryId));
  }
  for (const entries of open.values()) {
    entries.sort((left, right) => Number(left.answer.kind === "step") - Number(right.answer.kind === "step") || left.firstSeenMs - right.firstSeenMs || left.entryId - right.entryId);
  }
  const recordedOf = database.prepare(`SELECT sum(min(until_ms, ?) - max(from_ms, ?)) AS total FROM board_recorded
    WHERE connection_id = ? AND external_id = ? AND until_ms > ? AND from_ms < ?`);
  const answered = projects.map(({ itemId, name, ref, named, overLimit }) => {
    if (!named) return { itemId, name, named, overLimit };
    const recordedMs = Math.min(windowMs, Number(recordedOf.get(nowMs, sinceMs, ref.connectionId, ref.externalId, sinceMs, nowMs)?.total ?? 0));
    return { itemId, name, named, recordedMs, recordedPercent: Math.floor(recordedMs * 100 / windowMs), entries: open.get(refKey(ref))! };
  });
  const stops = [...counted].map(([group, types]) => ({ group,
    types: [...types].map(([type, entries]) => ({ type, count: entries.size })).sort((left, right) => right.count - left.count || left.type.localeCompare(right.type)) }));
  return {
    available: Math.max(0, ...[...open.values()].map((entries) => entries.length)),
    slice: (take) => ({
      readAt: new Date(nowMs).toISOString(), unreadable: [...unreadable], skipped: [...skipped], stops,
      damaged: damaged.slice(0, BOARD_DAMAGED_MAX), damagedLeftOut: Math.max(0, damaged.length - BOARD_DAMAGED_MAX),
      projects: answered.map((project) => !project.named ? project : {
        ...project, leftOut: Math.max(0, project.entries.length - take),
        entries: project.entries.slice(0, take).map(({ ticketKey, answer, firstSeenMs }) => ({
          ticket: ticketKey, kind: answer.kind, since: new Date(firstSeenMs).toISOString(),
          ...answer.kind === "stop" ? { name: answer.type, action: answer.action } : { name: answer.step, action: null },
          ...laterCommitsOf(answer),
          ...pullRequestsOf(answer),
        })),
      }),
    }),
  };
}
