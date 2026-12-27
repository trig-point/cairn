import { randomUUID } from "node:crypto";
import { closeSync, fchmodSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import {
  DIRECTOR_INBOX_MAX_UNREAD_BYTES, DIRECTOR_INBOX_MAX_UNREAD_ENTRIES,
  directorInboxResultSchema, fleetParentRefFromWire, fleetParentRefKey, validateDirectorReport,
  type DirectorInboxRequestMessage, type DirectorInboxResultMessage, type DirectorReport,
} from "@cairn/contract";
import type { FeedConsumer } from "./feed/index.ts";
import { checkNamedDirector, type DirectorRefusal } from "./named-director.ts";
import { isCurrentLane, UNNAMED_CREW, type operatorAskDisposition } from "./operator-asks.ts";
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
  now?: () => Date;
};

const maxOpen = 128;
const maxUnread = 256;
const busyTimeoutMs = 1000;
const entrySchema = directorInboxResultSchema.shape.result.options[0].shape.entry;
const snapshotSchema = directorInboxResultSchema.shape.result.options[3].shape.snapshots.element;
const refKey = (ref: AgentRoleRef) => fleetParentRefKey(fleetParentRefFromWire(ref));
const refuse = (code: Refusal["code"], detail: string): Refusal => ({ kind: "error", code, detail });
const entryResult = (entry: Entry): Result => ({ kind: "entry", entry });
const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const directorRefusals: Readonly<Record<DirectorRefusal, Refusal>> = {
  "not-signed-in-as-lane": refuse("unauthenticated", "Current lane credential required"),
  "pane-not-found": refuse("not-found", "Agent pane unavailable"),
  "no-director-named": refuse("unavailable", "No director designated"),
  "not-the-director": refuse("unauthorized", "Addressed director required"),
};
const inKeys = "director IN (SELECT value FROM json_each(?))";

export function openInbox(path: string): DatabaseSync {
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
      throw new Error("Could not enable WAL for the director inbox");
    }
    db.exec(`
      PRAGMA synchronous = FULL;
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

function readUnread(db: DatabaseSync, directorKeys: DirectorKeys): Result {
  const rows = db.prepare(`SELECT record FROM entries WHERE ${inKeys} AND unread = 1 ORDER BY sequence LIMIT ?`)
    .all(JSON.stringify(directorKeys), DIRECTOR_INBOX_MAX_UNREAD_ENTRIES + 1);
  const entries: Entry[] = [];
  for (const row of rows) {
    if (entries.length === DIRECTOR_INBOX_MAX_UNREAD_ENTRIES) break;
    const entry = entrySchema.parse(JSON.parse(String(row.record)));
    if (jsonBytes([...entries, entry]) > DIRECTOR_INBOX_MAX_UNREAD_BYTES) break;
    entries.push(entry);
  }
  return { kind: "unread", entries, hasMore: entries.length < rows.length };
}

function post(db: DatabaseSync, operation: Extract<Operation, { action: "post" }>,
  sender: AgentRoleRef, director: AgentRoleRef, directorKeys: DirectorKeys, crew: string | undefined, now: Date): Result {
  const id = operation.id;
  const existing = db.prepare("SELECT record FROM entries WHERE id = ?").get(id);
  if (existing !== undefined) {
    const entry = entrySchema.parse(JSON.parse(String(existing.record)));
    return refKey(entry.sender) === refKey(sender) && isDeepStrictEqual(entry.body, operation.body)
      ? entryResult(entry) : refuse("conflict", "Entry ID already used");
  }
  const checked = validateDirectorReport(operation.body, now);
  if (!checked.ok) return refuse("invalid", checked.field === "blockedSince" ? "Block must last at least 30 minutes" : "Invalid report");
  const counts = db.prepare(`SELECT count(*) AS unread, sum(open) AS open FROM entries WHERE ${inKeys} AND unread = 1`).get(JSON.stringify(directorKeys));
  if (Number(counts?.unread) >= maxUnread) return refuse("inbox-full", "Too many unread entries");
  if (Number(counts?.open) >= maxOpen) return refuse("inbox-full", "Too many open entries");
  const entry: Entry = { id, sender, director, postedAt: now.toISOString(), body: checked.entry, acknowledgedAt: null, askId: null };
  const askKey = randomUUID();
  if (jsonBytes([{ ...entry, askId: askKey }]) > DIRECTOR_INBOX_MAX_UNREAD_BYTES) return refuse("invalid", "Entry exceeds unread limit");
  db.prepare("INSERT INTO entries (id, director, crew, ask_key, record) VALUES (?, ?, ?, ?, ?)")
    .run(id, directorKeys[0], crew ?? null, askKey, JSON.stringify(entry));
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
  const entry = entrySchema.parse(JSON.parse(String(row.record)));
  if (operation.action === "ack") {
    if (entry.acknowledgedAt !== null) return entryResult(entry);
    entry.acknowledgedAt = now().toISOString();
  } else {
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
  db.prepare("UPDATE entries SET record = ? WHERE id = ?").run(JSON.stringify(entry), entry.id);
  return entryResult(entry);
}

export function directorInboxDisposition(options: Options): Handler & { close(): void } {
  let db: DatabaseSync | undefined;
  let closed = !options.hosted;
  const now = options.now ?? (() => new Date());
  const store = () => db ??= openInbox(options.path);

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

  function inTransaction(database: DatabaseSync, write: () => Result): Result {
    database.exec("BEGIN IMMEDIATE");
    try {
      const result = write();
      database.exec("COMMIT");
      return result;
    } finally {
      if (database.isTransaction) database.exec("ROLLBACK");
    }
  }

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
    if (operation.action === "read") return readUnread(database, keys);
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
    },
    close() { closed = true; db?.close(); db = undefined; },
  };
}
