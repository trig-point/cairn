import { randomUUID } from "node:crypto";
import { closeSync, fchmodSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import {
  DIRECTOR_INBOX_MAX_UNREAD_BYTES, DIRECTOR_INBOX_MAX_UNREAD_ENTRIES, DIRECTOR_INBOX_MAX_WAKE_PROBLEM_CHARS,
  DIRECTOR_MESSAGE_MAX_BYTES, directorInboxResultSchema, fleetParentRefFromWire, fleetParentRefKey, resolveFleetParentRef, validateDirectorReport,
  type DirectorInboxRequestMessage, type DirectorInboxResultMessage, type DirectorMessage, type DirectorReport,
} from "@cairn/contract";
import { readCompletionReport } from "@cairn/contract/fleet";
import type { FeedConsumer } from "./feed/index.ts";
import { checkNamedDirector, type DirectorRefusal } from "./named-director.ts";
import { isCurrentLane, UNNAMED_CREW, type operatorAskDisposition } from "./operator-asks.ts";
import { completionHeadline, type NoticeTarget, type ReportAttemptSource, type ReportSender } from "./router/report-prompts.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";
import type { AgentRoleRef, SenderIdentityStore } from "./sender-identity.ts";

type Operation = DirectorInboxRequestMessage["operation"];
type Result = DirectorInboxResultMessage["result"];
type Refusal = Extract<Result, { kind: "error" }>;
type Entry = Extract<Result, { kind: "entry" }>["entry"];
type Snapshot = Extract<Result, { kind: "status" }>["snapshots"][number];
type DirectorKeys = readonly [designation: string, ...aliases: string[]];
type Handler = Extract<RouterDispositionTable["director.inbox.request"], { kind: "handler" }>;
type Options = {
  path: string;
  hosted: boolean;
  feed: Pick<FeedConsumer, "getRoster">;
  identities: SenderIdentityStore;
  asks: Pick<ReturnType<typeof operatorAskDisposition>, "readDirectorDesignation" | "postInboxAsk">;
  crewFor(node: string): string | undefined;
  onError(error: unknown): void;
  /** Told of every message stored here, as of any other delivered report. */
  attempts?: ReportAttemptSource | undefined;
  now?: () => Date;
};

export const DIRECTOR_MESSAGE_QUESTION_PREFIX = "Answer needed.\n";

export type DirectorInboxMessage = Readonly<{
  id: string;
  sender: AgentRoleRef;
  name: string;
  machine: string;
  text: string;
  question?: boolean | undefined;
  /** The proven sending lane and the parent it has now, when the sender is a lane. */
  report?: Readonly<{ sender: ReportSender; target: NoticeTarget }> | undefined;
}>;

export type DirectorInboxEntry = Entry;
/** What the wake reads and writes of the inbox. A closed inbox has nothing waiting. */
export type DirectorInboxWaiting = Readonly<{
  onChange(listener: (change: "changed" | "read") => void): () => void;
  openEntries(director: AgentRoleRef): readonly Entry[];
  setWakeProblem(ids: readonly string[], problem: string | undefined): void;
}>;

const maxOpen = 128;
const maxUnread = 256;
const busyTimeoutMs = 1000;
const entrySchema = directorInboxResultSchema.shape.result.options[0].shape.entry;
const snapshotSchema = directorInboxResultSchema.shape.result.options[3].shape.snapshots.element;
const refKey = (ref: AgentRoleRef) => fleetParentRefKey(fleetParentRefFromWire(ref));
const refuse = (code: Refusal["code"], detail: string): Refusal => ({ kind: "error", code, detail });
const entryResult = (entry: Entry): Extract<Result, { kind: "entry" }> => ({ kind: "entry", entry });
const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const directorRefusals: Readonly<Record<DirectorRefusal, Refusal>> = {
  "not-signed-in-as-lane": refuse("unauthenticated", "Current lane credential required"),
  "pane-not-found": refuse("not-found", "Agent pane unavailable"),
  "no-director-named": refuse("unavailable", "No director designated"),
  "not-the-director": refuse("unauthorized", "Addressed director required"),
};
const inKeys = "director IN (SELECT value FROM json_each(?))";

export function openInbox(path: string): DatabaseSync {
  return openWalStore(path, "director inbox", `
      CREATE TABLE IF NOT EXISTS entries (
        sequence INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        director TEXT NOT NULL,
        crew TEXT,
        ask_key TEXT NOT NULL UNIQUE,
        record TEXT NOT NULL,
        unread INTEGER GENERATED ALWAYS AS (json_extract(record, '$.acknowledgedAt') IS NULL) VIRTUAL,
        open INTEGER GENERATED ALWAYS AS (unread AND json_extract(record, '$.askId') IS NULL) VIRTUAL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS reset_notice_entries (
        key TEXT PRIMARY KEY, entry_id TEXT NOT NULL, confirmed INTEGER NOT NULL
      ) STRICT, WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS host_notices (
        key TEXT PRIMARY KEY
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS entries_unread ON entries (director, sequence) WHERE unread = 1;
      CREATE TABLE IF NOT EXISTS snapshots (
        sender TEXT PRIMARY KEY,
        director TEXT NOT NULL,
        record TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS aliases (
        director TEXT NOT NULL,
        alias TEXT NOT NULL,
        PRIMARY KEY (director, alias)
      ) STRICT, WITHOUT ROWID;
  `);
}

/** A private file in WAL mode with every write flushed before it is confirmed. */
export function openWalStore(path: string, name: string, schema: string): DatabaseSync {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const descriptor = openSync(path, "a", 0o600);
  try {
    if (process.platform !== "win32") fchmodSync(descriptor, 0o600);
  } finally {
    closeSync(descriptor);
  }
  const db = new DatabaseSync(path, { timeout: busyTimeoutMs });
  try {
    if (db.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode !== "wal") {
      throw new Error(`Could not enable WAL for the ${name}`);
    }
    db.exec(`PRAGMA synchronous = FULL;${schema}`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// Each pair was proven by the roster resolving both refs to one pane, so a /clear or an offline pane keeps earlier keys.
function directorKeys(db: DatabaseSync, director: AgentRoleRef, alternate: AgentRoleRef | undefined, onError: (error: unknown) => void): DirectorKeys {
  const key = refKey(director);
  const aliases = new Set<string>();
  if (alternate !== undefined) {
    const proven = refKey(alternate);
    aliases.add(proven);
    try {
      db.prepare("INSERT INTO aliases VALUES (?, ?), (?, ?) ON CONFLICT DO NOTHING").run(key, proven, proven, key);
    } catch (error) {
      onError(error);
    }
  }
  try {
    for (const row of db.prepare("SELECT alias FROM aliases WHERE director = ?").all(key)) aliases.add(String(row.alias));
  } catch (error) {
    onError(error);
  }
  aliases.delete(key);
  return [key, ...aliases];
}

// Never-read first, then the open ones read longest ago, so a page that is full still comes round.
function readUnread(db: DatabaseSync, directorKeys: DirectorKeys, readAt: string, onError: (error: unknown) => void): Result {
  const rows = db.prepare(`SELECT record FROM entries WHERE ${inKeys} AND unread = 1 ORDER BY
    CASE WHEN json_extract(record, '$.readAt') IS NULL THEN 0 WHEN open THEN 1 ELSE 2 END,
    CASE WHEN open THEN json_extract(record, '$.readAt') END, sequence LIMIT ?`)
    .all(JSON.stringify(directorKeys), DIRECTOR_INBOX_MAX_UNREAD_ENTRIES + 1);
  const entries: Entry[] = [];
  const stored: Entry[] = [];
  for (const row of rows) {
    if (entries.length === DIRECTOR_INBOX_MAX_UNREAD_ENTRIES) break;
    const entry = entrySchema.parse(JSON.parse(String(row.record)));
    const stamped = { ...entry, readAt };
    if (jsonBytes([...entries, stamped]) > DIRECTOR_INBOX_MAX_UNREAD_BYTES) break;
    entries.push(stamped);
    stored.push(entry);
  }
  const hasMore = entries.length < rows.length;
  try {
    inTransaction(db, () => {
      const stamp = db.prepare("UPDATE entries SET record = json_remove(json_set(record, '$.readAt', ?), '$.wakeProblem') WHERE id = ?");
      for (const entry of entries) stamp.run(readAt, entry.id);
    });
  } catch (error) {
    onError(error);
    return { kind: "unread", entries: stored, hasMore };
  }
  return { kind: "unread", entries, hasMore };
}

export function inTransaction<Value>(database: DatabaseSync, write: () => Value): Value {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = write();
    database.exec("COMMIT");
    return result;
  } finally {
    if (database.isTransaction) database.exec("ROLLBACK");
  }
}

function post(db: DatabaseSync, operation: Extract<Operation, { action: "post" }>,
  sender: AgentRoleRef, director: AgentRoleRef, directorKeys: DirectorKeys, crew: string | undefined, now: Date): Result {
  return storeEntry(db, operation.id, operation.body, sender, director, directorKeys, crew, now, () => {
    const checked = validateDirectorReport(operation.body, now);
    return checked.ok ? checked.entry
      : refuse("invalid", checked.field === "blockedSince" ? "Block must last at least 30 minutes" : "Invalid report");
  });
}

function inboxEntryProblem(entry: Entry, askKey: string): Refusal | undefined {
  const fullest = { ...entry, askId: askKey, readAt: entry.postedAt, wakeProblem: "x".repeat(DIRECTOR_INBOX_MAX_WAKE_PROBLEM_CHARS) };
  if (jsonBytes([fullest]) > DIRECTOR_INBOX_MAX_UNREAD_BYTES) {
    return refuse("invalid", entry.body.kind === "message"
      ? "This message is too large once quoted for the inbox. Shorten it, or use cairn director post" : "Entry exceeds unread limit");
  }
  if (!entrySchema.safeParse(entry).success) return refuse("invalid", "A message needs a text, and its sender's name and machine");
  return undefined;
}

/** One entry for each ID: a repeat by the same sender with the same body answers with the saved one. */
function storeEntry(db: DatabaseSync, id: string, body: Entry["body"], sender: AgentRoleRef, director: AgentRoleRef,
  directorKeys: DirectorKeys, crew: string | undefined, now: Date, check: () => Entry["body"] | Refusal, question?: boolean): Extract<Result, { kind: "entry" | "error" }> {
  const existing = db.prepare("SELECT record FROM entries WHERE id = ?").get(id);
  if (existing !== undefined) {
    const entry = entrySchema.parse(JSON.parse(String(existing.record)));
    return refKey(entry.sender) === refKey(sender) && isDeepStrictEqual(entry.body, body)
      ? entryResult(entry) : refuse("conflict", "Entry ID already used");
  }
  const checked = check();
  if (checked.kind === "error") return checked;
  const counts = db.prepare(`SELECT count(*) AS unread, sum(open) AS open FROM entries WHERE ${inKeys} AND unread = 1`).get(JSON.stringify(directorKeys));
  if (Number(counts?.unread) >= maxUnread) return refuse("inbox-full", "Too many unread entries");
  if (Number(counts?.open) >= maxOpen) return refuse("inbox-full", "Too many open entries");
  const entry: Entry = { id, sender, director, postedAt: now.toISOString(), body: checked, acknowledgedAt: null, askId: null };
  const askKey = randomUUID();
  const problem = inboxEntryProblem(entry, askKey);
  if (problem !== undefined) return problem;
  db.prepare("INSERT INTO entries (id, director, crew, ask_key, record) VALUES (?, ?, ?, ?, ?)")
    .run(id, directorKeys[0], crew ?? null, askKey, JSON.stringify({ ...entry, messageQuestion: question }));
  return entryResult(entry);
}

function askBody(body: DirectorReport): string {
  return [body.need, `Evidence: ${body.evidence}`,
    body.deadline === undefined ? undefined : `Deadline: ${body.deadline}`,
    body.kind === "blocked" ? `Blocked since: ${body.blockedSince}` : undefined,
    body.kind === "named-result" ? `Requested as: ${body.askedAs}` : undefined,
  ].filter(line => line !== undefined).join("\n");
}

function updateEntry(db: DatabaseSync, operation: Extract<Operation, { action: "ack" | "escalate" }>,
  directorKeys: DirectorKeys, lane: { node: string; owner: string; paneId: string }, options: Options, now: () => Date): Result {
  const row = db.prepare(`SELECT record, ask_key, crew FROM entries WHERE id = ? AND ${inKeys}`)
    .get(operation.id, JSON.stringify(directorKeys));
  if (row === undefined) return refuse("not-found", "Entry not found");
  const saved = JSON.parse(String(row.record)) as { messageQuestion?: unknown };
  const entry = entrySchema.parse(saved);
  if (operation.action === "escalate" && entry.body.kind === "message") return refuse("invalid", "A message cannot become a question");
  if (operation.action === "ack") {
    if (entry.acknowledgedAt !== null) return entryResult(entry);
    entry.acknowledgedAt = now().toISOString();
  } else if (entry.body.kind !== "message") {
    const askId = String(row.ask_key);
    // An asks restore can remove the original ask while leaving the link intact.
    const failure = options.asks.postInboxAsk(lane.node, lane.owner, lane.paneId, {
      action: "post", id: askId, crew: typeof row.crew === "string" ? row.crew : UNNAMED_CREW,
      title: `${entry.body.ticket} ${entry.body.kind}`, ticket: entry.body.ticket,
      body: askBody(entry.body), options: entry.body.kind === "decision" ? entry.body.options ?? [] : [],
    });
    if (failure !== undefined) return refuse("unavailable", failure);
    if (entry.askId === askId) return entryResult(entry);
    entry.askId = askId;
  }
  db.prepare("UPDATE entries SET record = ? WHERE id = ?").run(JSON.stringify({ ...entry, messageQuestion: saved.messageQuestion }), entry.id);
  return entryResult(entry);
}

function announceStored(attempts: ReportAttemptSource, { id, text, report }: DirectorInboxMessage): void {
  if (report === undefined) return;
  const attemptId = randomUUID();
  const headline = readCompletionReport(text) === undefined ? undefined : completionHeadline(text.split("\n").slice(1).find(line => line.trim()));
  attempts.announce(listener => listener.queued({ attemptId, sendId: id.slice(0, 8), senderNodeId: report.sender.nodeId,
    sender: report.sender, target: report.target, completionHeadline: headline }));
  const { occurrenceId } = report.target;
  attempts.announce(listener => listener.written?.(attemptId, occurrenceId));
  attempts.announce(listener => listener.settled(attemptId, "written", false));
}

export function directorInboxDisposition(options: Options): Handler & DirectorInboxWaiting & {
  /**
   * Puts a message into the named director's inbox. Stored counts as delivered; nothing is typed.
   * It does not check the sender's crew or right to write: the caller does.
   */
  postMessage(message: DirectorInboxMessage): Result;
  postResetNotice(key: string, node: string, text: string, confirmation?: boolean): boolean;
  findMessage(id: string, sender: AgentRoleRef | undefined, text: string, question: boolean): "same" | "differs" | undefined;
  close(): void;
} {
  let db: DatabaseSync | undefined;
  let closed = !options.hosted;
  const now = options.now ?? (() => new Date());
  const store = () => db ??= openInbox(options.path);
  const listeners = new Set<(change: "changed" | "read") => void>();
  // Memory only: after a restart a repeat announces again.
  const announced = new Set<string>();

  /** Whether the target is the director whose inbox holds the entry. */
  const holds = ({ director }: Entry, { nodeId, sessionId, occurrenceId }: NoticeTarget) => {
    const rows = options.feed.getRoster({ completedOnly: true })
      .filter(row => row.nodeId === nodeId && row.message.occurrenceId === occurrenceId && row.message.sessionId === sessionId)
      .map(row => ({ ...row.message, nodeId: row.nodeId }));
    return resolveFleetParentRef(rows, fleetParentRefFromWire(director)) !== undefined;
  };

  /** Posting goes by the sender's role, never by who the named director is. */
  function checkPoster(node: string, paneId: string): Refusal | { kind: "poster"; ref: AgentRoleRef; director: AgentRoleRef; crew: string | undefined } {
    const caller = options.identities.resolvePaneIdentity(node, paneId, options.feed.getRoster({ completedOnly: true }));
    if (caller === undefined) return directorRefusals["pane-not-found"];
    const role = options.identities.roleForRef(caller.ref, { explicitOnly: true });
    if (role === undefined) return refuse("unauthorized", "Set the agent's role from its menu in the agent list");
    if (role === "lane") return refuse("unauthorized", "Orchestrator or director role required");
    const director = options.asks.readDirectorDesignation()?.ref;
    if (director === undefined) return directorRefusals["no-director-named"];
    const crew = options.crewFor(node);
    if (crew !== undefined && crew !== options.crewFor(director.node)) return refuse("unauthorized", "Director belongs to another crew");
    return { kind: "poster", ref: caller.ref, director, crew };
  }

  const keysOf = (database: DatabaseSync, director: AgentRoleRef) => directorKeys(database, director,
    options.identities.alternateRef(director, options.feed.getRoster({ completedOnly: true })), error => { options.onError(error); });

  function dispatch(operation: Operation, context: RouterHandlerContext, node: string, owner: string, paneId: string): Result {
    if (operation.action === "post" || operation.action === "status-put") {
      const poster = checkPoster(node, paneId);
      if (poster.kind === "error") return poster;
      const database = store();
      const keys = keysOf(database, poster.director);
      if (operation.action === "post") return inTransaction(database, () => post(database, operation, poster.ref, poster.director, keys, poster.crew, now()));
      const snapshot: Snapshot = { sender: poster.ref, body: operation.body };
      database.prepare(`INSERT INTO snapshots VALUES (?, ?, ?)
        ON CONFLICT(sender) DO UPDATE SET director = excluded.director, record = excluded.record`)
        .run(refKey(poster.ref), keys[0], JSON.stringify(snapshot));
      return { kind: "status-saved" };
    }
    const director = checkNamedDirector(context, paneId, options);
    if ("refused" in director) return directorRefusals[director.refused];
    const database = store();
    const keys = keysOf(database, director.ref);
    if (operation.action === "read") return readUnread(database, keys, now().toISOString(), error => { options.onError(error); });
    if (operation.action === "status-read") {
      const rows = database.prepare(`SELECT record FROM snapshots WHERE ${inKeys} ORDER BY sender`).all(JSON.stringify(keys));
      return { kind: "status", snapshots: rows.map(row => snapshotSchema.parse(JSON.parse(String(row.record)))) };
    }
    return inTransaction(database, () => updateEntry(database, operation, keys, { node, owner, paneId }, options, now));
  }

  return {
    kind: "handler",
    handle({ requestId, operation, paneId }, context) {
      let result: Result;
      try {
        result = closed ? refuse("unavailable", "Director inbox unavailable")
          : context.laneNodeId === undefined || !isCurrentLane(context) ? directorRefusals["not-signed-in-as-lane"]
          : dispatch(operation, context, context.laneNodeId, context.laneAskOwner, paneId);
      } catch (error) {
        options.onError(error);
        result = refuse("unavailable", "Director inbox unavailable");
      }
      context.send({ type: "director.inbox.result", requestId, result });
      if (result.kind === "unread") for (const listener of listeners) listener("read");
      else if (result.kind === "entry") for (const listener of listeners) listener("changed");
    },
    onChange(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    openEntries(director) {
      if (closed) return [];
      const database = store();
      return database.prepare(`SELECT record FROM entries WHERE ${inKeys} AND unread = 1 AND open = 1 ORDER BY sequence`)
        .all(JSON.stringify(keysOf(database, director))).map(row => entrySchema.parse(JSON.parse(String(row.record))));
    },
    setWakeProblem(ids, problem) {
      if (closed || ids.length === 0) return;
      const database = store();
      const write = problem === undefined
        ? database.prepare("UPDATE entries SET record = json_remove(record, '$.wakeProblem') WHERE id = ? AND json_extract(record, '$.wakeProblem') IS NOT NULL")
        : database.prepare("UPDATE entries SET record = json_set(record, '$.wakeProblem', ?1) WHERE id = ?2 AND json_extract(record, '$.wakeProblem') IS NOT ?1");
      inTransaction(database, () => {
        for (const id of ids) {
          if (problem === undefined) write.run(id);
          else write.run(problem.slice(0, DIRECTOR_INBOX_MAX_WAKE_PROBLEM_CHARS), id);
        }
      });
    },
    postResetNotice(key, node, text, confirmation = false) {
      if (closed) return false;
      const director = options.asks.readDirectorDesignation()?.ref;
      if (director === undefined) return false;
      const database = store();
      const stored = inTransaction(database, () => {
        const exists = database.prepare("SELECT 1 FROM host_notices WHERE key = ?").get(key) !== undefined;
        if (exists && !confirmation) return "repeat";
        const directorKeys = keysOf(database, director);
        const saved = database.prepare(`
          SELECT record, ask_key, confirmed FROM entries
          JOIN reset_notice_entries ON entries.id = entry_id
          WHERE key = ? AND ${inKeys}
        `).get(key, JSON.stringify(directorKeys));
        if (saved !== undefined) {
          const entry = entrySchema.parse(JSON.parse(String(saved.record)));
          if (entry.body.kind !== "message") return "refused";
          const problem = inboxEntryProblem({ ...entry, body: { ...entry.body, text } }, String(saved.ask_key));
          if (problem !== undefined) {
            options.onError(problem.detail);
            return "refused";
          }
          if (saved.confirmed !== 1) database.prepare("UPDATE reset_notice_entries SET confirmed = 1 WHERE key = ?").run(key);
          if (entry.body.text === text) return "repeat";
          database.prepare("UPDATE entries SET record = json_set(record, '$.body.text', ?) WHERE id = ?").run(text, entry.id);
          return "stored";
        }
        const sender: AgentRoleRef = { kind: "cairn", node, value: "reset-news" };
        const body: DirectorMessage = { kind: "message", text, from: { name: "Cairn", machine: node } };
        const entryId = randomUUID();
        const result = storeEntry(database, entryId, body, sender, director, directorKeys,
          undefined, now(), () => body);
        if (result.kind !== "entry") {
          options.onError(result.detail);
          return "refused";
        }
        database.prepare("INSERT OR IGNORE INTO host_notices VALUES (?)").run(key);
        database.prepare("INSERT OR REPLACE INTO reset_notice_entries VALUES (?, ?, ?)").run(key, entryId, confirmation ? 1 : 0);
        return "stored";
      });
      if (stored === "stored") for (const listener of listeners) listener("changed");
      return stored !== "refused";
    },
    postMessage(message) {
      let result: Result;
      try {
        const director = options.asks.readDirectorDesignation()?.ref;
        if (closed) return refuse("unavailable", "Director inbox unavailable");
        if (director === undefined) return directorRefusals["no-director-named"];
        if (Buffer.byteLength(message.text) > DIRECTOR_MESSAGE_MAX_BYTES) {
          return refuse("invalid", `A message holds at most ${String(DIRECTOR_MESSAGE_MAX_BYTES)} bytes. For a longer one use cairn director post`);
        }
        const database = store();
        const keys = keysOf(database, director);
        const body: DirectorMessage = { kind: "message", text: message.text, from: { name: message.name, machine: message.machine } };
        result = inTransaction(database, () => storeEntry(database, message.id, body, message.sender, director, keys,
          options.crewFor(message.sender.node), now(), () => body, message.question));
      } catch (error) {
        options.onError(error);
        return refuse("unavailable", "Director inbox unavailable");
      }
      if (result.kind !== "entry") return result;
      for (const listener of listeners) listener("changed");
      // A repeat announces again: the host may have stopped between storing and answering.
      if (options.attempts !== undefined && message.report !== undefined && !announced.has(message.id)
        && holds(result.entry, message.report.target)) {
        announced.add(message.id);
        announceStored(options.attempts, message);
      }
      return result;
    },
    findMessage(id, sender, text, question) {
      if (closed) return undefined;
      const found = store().prepare("SELECT record FROM entries WHERE id = ?").get(id);
      if (found === undefined) return undefined;
      const saved = JSON.parse(String(found.record)) as { messageQuestion?: unknown };
      const entry = entrySchema.parse(saved);
      if (entry.body.kind !== "message" || sender === undefined || refKey(entry.sender) !== refKey(sender)) return "differs";
      // Older posts have no separate question flag. A prefixed body is ambiguous.
      const sameQuestion = saved.messageQuestion === undefined
        ? !question && !entry.body.text.startsWith(DIRECTOR_MESSAGE_QUESTION_PREFIX)
        : saved.messageQuestion === question;
      return sameQuestion && entry.body.text === text ? "same" : "differs";
    },
    close() { closed = true; db?.close(); db = undefined; },
  };
}
