import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync, fchmodSync, lstatSync, linkSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { PRODUCT_NAME } from "@cairn/contract/config-values";
import {
  DIRECTOR_INBOX_MAX_UNREAD_BYTES, DIRECTOR_INBOX_MAX_UNREAD_ENTRIES, DIRECTOR_INBOX_MAX_WAKE_PROBLEM_CHARS,
  DIRECTOR_MESSAGE_MAX_BYTES, DIRECTOR_RESET_NOTICE_SENDER, directorInboxResultSchema, fleetParentRefFromWire, fleetParentRefKey, resolveFleetParentRef, validateDirectorReport,
  AGENT_MESSAGE_MAX_BYTES, checkAgentMessageText, HOST_INBOX_LIMITS, hostInboxEntrySchema, inboxJsonBytes, MESSAGE_KEPT_MS,
  type AgentInboxRequestMessage, type AgentInboxResultMessage, type AgentRole, type DirectorInboxRequestMessage, type DirectorInboxResultMessage, type DirectorMessage, type DirectorReport,
  type HostInboxBox, type HostInboxEntry, type HostInboxPriority, type HostInboxUrgent, type PromptSender, type TurnCompletionIdentity, type UrgentPromptMark,
} from "@cairn/contract";
import { readCompletionReport } from "@cairn/contract/fleet";
import { DIRECTOR_INBOX_STAGING_PREFIX } from "@cairn/contract/host-state-list";
import type { FeedConsumer } from "./feed/index.ts";
import { checkNamedDirector, type DirectorRefusal } from "./named-director.ts";
import { isCurrentLane, UNNAMED_CREW, type operatorAskDisposition } from "./operator-asks.ts";
import { completionHeadline, type HostInboxNoticeKey, type QueuedReport, type ReportAttemptSource, type ReportSender } from "./router/report-prompts.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";
import type { AgentRoleRef, SenderIdentityStore } from "./sender-identity.ts";
import { existingDatabaseUri } from "./sqlite-uri.ts";
import type { harnessSuccessors } from "./harness-successors.ts";

type AgentInboxResult = AgentInboxResultMessage["result"];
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
  inboxPredecessors?: ReturnType<typeof harnessSuccessors>["inboxPredecessors"];
};

export const DIRECTOR_MESSAGE_QUESTION_PREFIX = "Answer needed.\n";

type MessageIdentity = Readonly<{ senderKey: string; written: string }>;

export type UrgentAttempt = Readonly<{ id: string; at: string; status: "typed" | "unconfirmed" }>;
export type DirectorUrgentMeta = Readonly<{
  urgentAttempt?: UrgentAttempt | undefined;
  question?: boolean | undefined;
  senderRole?: AgentRole | undefined;
  senderRelation?: PromptSender["relation"] | undefined;
}>;

export type DirectorInboxMessage = Readonly<{
  id: string;
  sender: AgentRoleRef;
  name: string;
  machine: string;
  text: string;
  hostNotice?: boolean;
  question?: boolean | undefined;
  identity?: MessageIdentity | undefined;
  urgent?: UrgentPromptMark | undefined;
  senderRole?: AgentRole | undefined;
  senderRelation?: PromptSender["relation"] | undefined;
  /** The proven sending lane and the parent it has now, when the sender is a lane. */
  report?: Readonly<{ sender: ReportSender; target: QueuedReport["target"] }> | undefined;
}>;

/** What the wake reads and writes of the inbox. A closed inbox has nothing waiting. */
export type DirectorInboxWaiting = Readonly<{
  onChange(listener: (change: "changed" | "read") => void): () => void;
  openEntries(director: AgentRoleRef): readonly Entry[];
  setWakeProblem(ids: readonly string[], problem: string | undefined): void;
  urgentAttempt?: (entryId: string, action: "attempt" | "typed" | "pending", attemptId: string) => Readonly<{ kind: "updated"; changed: boolean }> | InboxFailure;
  openDirectorUrgent?: (director: AgentRoleRef) => ReadonlyMap<string, DirectorUrgentMeta>;
}>;

const maxOpen = HOST_INBOX_LIMITS.boxEntries;
const maxUnread = 256;
export const WAL_STORE_BUSY_TIMEOUT_MS = 1000;
const entrySchema = directorInboxResultSchema.shape.result.options[0].shape.entry;
const snapshotSchema = directorInboxResultSchema.shape.result.options[3].shape.snapshots.element;
const refKey = (ref: AgentRoleRef) => fleetParentRefKey(fleetParentRefFromWire(ref));
const refuse = (code: Refusal["code"], detail: string): Refusal => ({ kind: "error", code, detail });
const entryResult = (entry: Entry): Extract<Result, { kind: "entry" }> => ({ kind: "entry", entry });
const directorRefusals: Readonly<Record<DirectorRefusal, Refusal>> = {
  "not-signed-in-as-lane": refuse("unauthenticated", "Current lane credential required"),
  "pane-not-found": refuse("not-found", "Agent pane unavailable"),
  "no-director-named": refuse("unavailable", "No director designated"),
  "not-the-director": refuse("unauthorized", "Addressed director required"),
};
const inKeys = "director IN (SELECT value FROM json_each(?))";

const inboxSchema = `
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
      CREATE INDEX IF NOT EXISTS aliases_reverse ON aliases (alias);
      CREATE TABLE IF NOT EXISTS inbox_entries (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        recipient TEXT NOT NULL,
        box TEXT NOT NULL CHECK (box IN ('lanes', 'orchestrators')),
        priority INTEGER NOT NULL CHECK (priority IN (0, 1)),
        record TEXT NOT NULL CHECK (json_valid(record)),
        posted_at TEXT NOT NULL,
        read_at TEXT,
        acked_at TEXT,
        wake_problem TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS inbox_entries_waiting ON inbox_entries (recipient, box, priority, seq) WHERE acked_at IS NULL;
      CREATE INDEX IF NOT EXISTS inbox_entries_acked ON inbox_entries (acked_at) WHERE acked_at IS NOT NULL;
      CREATE TABLE IF NOT EXISTS inbox_receipts (
        id TEXT PRIMARY KEY,
        sender TEXT NOT NULL,
        request TEXT NOT NULL CHECK (json_valid(request)),
        entry_id TEXT NOT NULL,
        box TEXT NOT NULL CHECK (box IN ('lanes', 'orchestrators')),
        created_at TEXT NOT NULL
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS inbox_receipts_created ON inbox_receipts (created_at);
      CREATE TABLE IF NOT EXISTS inbox_notices (
        recipient TEXT NOT NULL,
        subject TEXT NOT NULL,
        kind TEXT NOT NULL,
        generation INTEGER NOT NULL,
        sequence INTEGER NOT NULL,
        entry_id TEXT,
        PRIMARY KEY (recipient, subject, kind)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS inbox_notices_subject ON inbox_notices (subject);
  `;
export const PENDING_RESET_NOTICE_SQL = `unread = 1 AND ((json_extract(record, '$.hostNotice') = 1 AND json_extract(record, '$.acknowledgedAt') IS NULL) OR (
  json_extract(record, '$.body.kind') = 'message' AND json_extract(record, '$.sender.kind') = 'cairn' AND json_extract(record, '$.sender.value') = ?))`;

const directorTables = ["entries", "host_notices", "snapshots", "aliases"];
const hostInboxTables = ["inbox_entries", "inbox_receipts", "inbox_notices", "sqlite_sequence"];

/** A complete legacy store can be upgraded. Missing tables in an upgraded store can mean lost mail. */
export function hasHostInboxTables(db: DatabaseSync): boolean {
  const present = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(row => row.name));
  const expected = hostInboxTables.some(table => present.has(table)) ? [...directorTables, ...hostInboxTables] : directorTables;
  const missing = expected.filter(table => !present.has(table));
  if (missing.length > 0) throw new Error(`The inbox is missing tables: ${missing.join(", ")}`);
  return present.has("inbox_entries");
}

function makePrivate(path: string, existing: boolean): void {
  const descriptor = openSync(path, existing ? "r+" : "a", 0o600);
  try {
    if (process.platform !== "win32") fchmodSync(descriptor, 0o600);
  } finally {
    closeSync(descriptor);
  }
}

function createInbox(path: string): void {
  const directory = mkdtempSync(join(dirname(path), DIRECTOR_INBOX_STAGING_PREFIX));
  try {
    const staged = join(directory, "inbox.sqlite");
    openWalStore(staged, "director inbox", `BEGIN IMMEDIATE;${inboxSchema}COMMIT;`).close();
    try { linkSync(staged, path); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") return;
      if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EXDEV") throw error;
      // The host owns the state lock. Keep an inbox that appeared since the initial check.
      if (lstatSync(path, { throwIfNoEntry: false }) === undefined) renameSync(staged, path);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function openInbox(path: string): DatabaseSync {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) createInbox(path);
  const file = lstatSync(path);
  if (!file.isFile() || file.size === 0) throw new Error(`The director inbox is not a nonempty file: ${path}`);
  return openWalStore(path, "director inbox", inboxSchema, db => {
    const checked = db.prepare("PRAGMA quick_check").all();
    if (checked.length !== 1 || checked[0]?.quick_check !== "ok") {
      throw new Error(`The director inbox failed its integrity check: ${path}: ${checked.map(row => String(row.quick_check)).join("; ")}`);
    }
    hasHostInboxTables(db);
  });
}

/** A private file in WAL mode with every write flushed before it is confirmed. */
export function openWalStore(path: string, name: string, schema: string, checkExisting?: (db: DatabaseSync) => void): DatabaseSync {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  makePrivate(path, checkExisting !== undefined);
  const db = new DatabaseSync(checkExisting === undefined ? path : existingDatabaseUri(path, "rw"), { timeout: WAL_STORE_BUSY_TIMEOUT_MS });
  try {
    checkExisting?.(db);
    if (db.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode !== "wal") {
      throw new Error(`Could not enable WAL for the ${name}`);
    }
    db.exec("PRAGMA synchronous = FULL");
    if (checkExisting === undefined) db.exec(schema);
    else inTransaction(db, () => { db.exec(schema); });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

const cairnKey = (key: string): boolean => key.includes("::cairn:");
const aliasConflict = `Inbox aliases join distinct ${PRODUCT_NAME} IDs`;

function aliasComponent(db: DatabaseSync, key: string, stopAtCairn: boolean): string[] {
  return db.prepare(`WITH RECURSIVE owned(key) AS (
      SELECT ?1
      UNION SELECT aliases.alias FROM aliases JOIN owned ON aliases.director = key WHERE NOT ?2 OR instr(key, '::cairn:') = 0
      UNION SELECT aliases.director FROM aliases JOIN owned ON aliases.alias = key WHERE NOT ?2 OR instr(key, '::cairn:') = 0
    ) SELECT key FROM owned ORDER BY key`).all(key, Number(stopAtCairn)).map(row => String(row.key));
}

function neighbors(db: DatabaseSync, key: string): string[] {
  return db.prepare("SELECT alias AS key FROM aliases WHERE director = ? UNION SELECT director FROM aliases WHERE alias = ?")
    .all(key, key).map(row => String(row.key));
}

const inboxPredecessors = new WeakMap<DatabaseSync, NonNullable<Options["inboxPredecessors"]>>();

function inboxKeys(db: DatabaseSync, key: string, onError?: (error: unknown) => void): DirectorKeys {
  return inheritInboxKeys(db, aliasKeys(db, key, onError), onError);
}

function inheritInboxKeys(db: DatabaseSync, keys: DirectorKeys, onError?: (error: unknown) => void): DirectorKeys {
  const predecessors = inboxPredecessors.get(db)?.(keys) ?? [];
  const inherited = predecessors.flatMap(refs => {
    const aliases = new Set(refs.flatMap(ref => aliasComponent(db, ref, false)));
    if ([...aliases].filter(cairnKey).length <= 1) return [...aliases];
    onError?.(new Error(aliasConflict));
    return [];
  });
  const [key] = keys;
  return [key, ...new Set([...keys.slice(1), ...inherited].filter(ref => ref !== key))];
}

function aliasKeys(db: DatabaseSync, key: string, onError?: (error: unknown) => void): DirectorKeys {
  const component = aliasComponent(db, key, false);
  const owners = component.filter(cairnKey);
  if (owners.length <= 1) return [key, ...component.filter(alias => alias !== key)];
  onError?.(new Error(aliasConflict));
  const owner = cairnKey(key) ? key : (() => {
    const adjacent = aliasComponent(db, key, true).filter(cairnKey);
    return adjacent.length === 1 ? adjacent[0] : undefined;
  })();
  if (owner === undefined) return [key];
  // A session connected to multiple Cairn IDs proves ownership for none of them.
  const safe = new Set([owner]);
  for (const neighbor of neighbors(db, owner).filter(alias => !cairnKey(alias))) {
    const linked = aliasComponent(db, neighbor, true);
    if (linked.filter(cairnKey).length === 1) for (const alias of linked) safe.add(alias);
  }
  safe.delete(key);
  return [key, ...safe];
}

function bindInboxAlias(db: DatabaseSync, primary: AgentRoleRef, alternate: AgentRoleRef): boolean {
  return bindInboxKeys(db, refKey(primary), refKey(alternate));
}

function bindInboxKeys(db: DatabaseSync, key: string, proven: string, collapseNotices = true): boolean {
  if (key === proven) return true;
  const owners = new Set([...aliasComponent(db, key, true), ...aliasComponent(db, proven, true)].filter(cairnKey));
  if (owners.size > 1) return false;
  const changed = db.prepare("INSERT INTO aliases VALUES (?, ?), (?, ?) ON CONFLICT DO NOTHING").run(key, proven, proven, key);
  if (changed.changes !== 0 && collapseNotices) mergeNoticeAliases(db, aliasKeys(db, key));
  return true;
}

// The roster proved that both refs name one pane. Keep its earlier keys when it starts a new session.
function directorKeys(db: DatabaseSync, director: AgentRoleRef, alternate: AgentRoleRef | undefined, onError: (error: unknown) => void): DirectorKeys {
  let key = refKey(director);
  if (alternate !== undefined) {
    const bind = () => bindInboxAlias(db, director, alternate);
    if (!(db.isTransaction ? bind() : inTransaction(db, bind))) {
      onError(new Error(aliasConflict));
      if (alternate.kind === "cairn") key = refKey(alternate);
      return inboxKeys(db, key);
    }
  }
  return inboxKeys(db, key, onError);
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
    if (inboxJsonBytes([...entries, stamped]) > DIRECTOR_INBOX_MAX_UNREAD_BYTES) break;
    entries.push(stamped);
    stored.push(entry);
  }
  const hasMore = entries.length < rows.length;
  if (entries.length === 0) return { kind: "unread", entries, hasMore };
  try {
    inTransaction(db, () => {
      for (const entry of entries) stampLegacyRead(db, entry.id, readAt);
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

type SqlRow = Record<string, SQLOutputValue>;
export type HostInboxOwner = Readonly<{ ref: AgentRoleRef; provenAlias?: AgentRoleRef }>;
export type HostInboxSend = Readonly<{
  id: string; senderRef: AgentRoleRef; written: string; text: string; question: boolean; urgent?: HostInboxUrgent;
}>;
export type HostInboxReceipt = Readonly<{ id: string; entryId: string; box: HostInboxBox; createdAt: string }>;
export type { HostInboxNoticeKey } from "./router/report-prompts.ts";
export type HostInboxAddress = Readonly<{ store: "director" | "orchestrator"; id: string }>;
export type HostInboxCursor = Readonly<{ priority: number; store: HostInboxAddress["store"]; seq: number }>;
export type HostInboxItem = Readonly<{ store: "director"; entry: Entry }> | Readonly<{ store: "orchestrator"; entry: HostInboxEntry }>;
type InboxPage = Readonly<{ entries: readonly HostInboxItem[]; next?: HostInboxCursor }>;
type InboxFailure = Readonly<{ kind: "error"; code: "unavailable" | "inbox-full" | "conflict" | "invalid" | "sender-unavailable"; detail: string }>;
type SendResult = Readonly<{ kind: "committed"; receipt: HostInboxReceipt; replayed?: true; urgentPrompt?: "pending" | "typed" | "unconfirmed" }> | InboxFailure;
type ReceiptRequest = Omit<HostInboxSend, "senderRef"> & { senderRef: AgentRoleRef | undefined };
type NoticeResult = Readonly<{ kind: "stored"; id: string }> | Readonly<{ kind: "replayed" | "withdrawn" }> | InboxFailure;
type AckResult = Readonly<{ target: HostInboxAddress; kind: "acked" | "not-found" }>;
const inboxRefusal = (code: InboxFailure["code"], detail: string): InboxFailure => ({ kind: "error", code, detail });
const inboxFull = inboxRefusal("inbox-full", "Inbox box is full");
const normalPriority = 1;
const priorityOf = (priority: HostInboxPriority): number => priority === "director" ? 0 : normalPriority;
const forKeys = "(SELECT value FROM json_each(?))";

function stampLegacyRead(db: DatabaseSync, id: string, at: string): void {
  db.prepare("UPDATE entries SET record = json_remove(json_set(record, '$.readAt', ?), '$.wakeProblem') WHERE id = ?").run(at, id);
}

function waitingInboxRows(openOnly: boolean): string {
  return `
    SELECT 'orchestrator' AS origin, seq, id, priority, box, record, posted_at, read_at, acked_at, wake_problem
      FROM inbox_entries WHERE recipient IN (SELECT value FROM json_each(?1)) AND (?2 IS NULL OR box = ?2) AND acked_at IS NULL
    UNION ALL
    SELECT 'director', sequence, id, ${String(normalPriority)}, 'orchestrators', record, NULL, NULL, NULL, NULL FROM entries
      WHERE director IN (SELECT value FROM json_each(?1)) AND (?2 IS NULL OR ?2 = 'orchestrators') AND unread = 1 ${openOnly ? "AND open = 1" : ""}
  `;
}

function inboxRows(db: DatabaseSync, keys: string, box: HostInboxBox | null, openOnly: boolean, after?: HostInboxCursor): SqlRow[] {
  return db.prepare(`WITH waiting AS (${waitingInboxRows(openOnly)})
    SELECT * FROM waiting WHERE ?3 IS NULL OR (priority, origin, seq) > (?3, ?4, ?5)
      ORDER BY priority, origin, seq LIMIT ?6`)
    .all(keys, box, after?.priority ?? null, after?.store ?? null, after?.seq ?? null, openOnly ? -1 : HOST_INBOX_LIMITS.pageEntries + 1);
}

function hostEntryFrom(row: SqlRow): HostInboxEntry {
  return hostInboxEntrySchema.parse({ ...JSON.parse(String(row.record)) as object, id: row.id, seq: row.seq, box: row.box,
    priority: row.priority === 0 ? "director" : "normal", postedAt: row.posted_at, readAt: row.read_at,
    ackedAt: row.acked_at, wakeProblem: row.wake_problem });
}

function itemFrom(row: SqlRow): HostInboxItem {
  return row.origin === "director"
    ? { store: "director", entry: entrySchema.parse(JSON.parse(String(row.record))) }
    : { store: "orchestrator", entry: hostEntryFrom(row) };
}

function stampHostRead(db: DatabaseSync, id: string, at: string): void {
  db.prepare("UPDATE inbox_entries SET read_at = ?, wake_problem = NULL WHERE id = ?").run(at, id);
}

function readInboxPage(db: DatabaseSync, keys: string, box: HostInboxBox, at: string, after?: HostInboxCursor): InboxPage {
  const rows = inboxRows(db, keys, box, false, after);
  const entries: HostInboxItem[] = [];
  for (const row of rows.slice(0, HOST_INBOX_LIMITS.pageEntries)) {
    const item = itemFrom(row);
    const stamped: HostInboxItem = item.store === "director"
      ? { store: item.store, entry: { ...item.entry, readAt: at } }
      : { store: item.store, entry: { ...item.entry, readAt: at, wakeProblem: null } };
    if (entries.length > 0 && inboxJsonBytes([...entries, stamped]) > HOST_INBOX_LIMITS.pageBytes) break;
    entries.push(stamped);
    if (item.store === "director") stampLegacyRead(db, item.entry.id, at);
    else stampHostRead(db, item.entry.id, at);
  }
  const last = rows[entries.length - 1];
  return entries.length < rows.length && last !== undefined
    ? { entries, next: { seq: Number(last.seq), priority: Number(last.priority), store: entries.at(-1)!.store } }
    : { entries };
}

function acknowledgeInbox(db: DatabaseSync, keys: string, target: HostInboxAddress, at: string): AckResult {
  const changed = target.store === "director"
    ? db.prepare(`UPDATE entries SET record = json_set(record, '$.acknowledgedAt', coalesce(json_extract(record, '$.acknowledgedAt'), ?))
        WHERE id = ? AND ${inKeys}`).run(at, target.id, keys)
    : db.prepare(`UPDATE inbox_entries SET acked_at = coalesce(acked_at, ?) WHERE id = ? AND recipient IN ${forKeys}`)
      .run(at, target.id, keys);
  if (changed.changes === 0) return { target, kind: "not-found" };
  if (target.store === "orchestrator") db.prepare("UPDATE inbox_notices SET entry_id = NULL WHERE entry_id = ?").run(target.id);
  return { target, kind: "acked" };
}

function agentInboxEntry(row: SqlRow, at: string): HostInboxEntry {
  if (row.origin !== "director") return hostEntryFrom({ ...row, read_at: at, wake_problem: null });
  const saved = JSON.parse(String(row.record)) as { messageQuestion?: unknown; urgentAttempt?: unknown; senderRole?: unknown; senderRelation?: unknown };
  const { id, director, sender, body, postedAt, askId, urgent } = entrySchema.parse(saved);
  const text = body.kind === "message" ? body.text : [
    `${body.ticket} ${body.kind}`, askBody(body),
    body.kind === "decision" && body.options?.length ? `Options: ${body.options.join(", ")}` : undefined,
    askId === null ? undefined : `Ask: ${askId}`,
  ].filter(part => part !== undefined).join("\n");
  return hostInboxEntrySchema.parse({
    id, seq: row.seq, recipientRef: director, box: row.box, priority: "normal", text, postedAt, readAt: at,
    ackedAt: null, wakeProblem: null, kind: "message", source: "agent", senderRef: sender,
    senderName: body.kind === "message" ? body.from.name : sender.value,
    senderMachine: body.kind === "message" ? body.from.machine : sender.node, question: saved.messageQuestion === true,
    ...(urgent === undefined ? {} : { urgent }),
    ...(saved.urgentAttempt === undefined ? {} : { urgentAttempt: saved.urgentAttempt }),
    ...(saved.senderRole === undefined ? {} : { senderRole: saved.senderRole }),
    ...(saved.senderRelation === undefined ? {} : { senderRelation: saved.senderRelation }),
  });
}

type AgentInboxRead = Extract<AgentInboxRequestMessage["operation"], { action: "read" }>;

function readAgentInbox(db: DatabaseSync, keys: DirectorKeys, { box, cursor }: AgentInboxRead,
  at: string, cursorKey: Buffer, onLegacyRead: () => void): AgentInboxResult {
  const owner = keys.find(cairnKey) ?? keys[0];
  const sign = (position: string) => createHmac("sha256", cursorKey)
    .update(JSON.stringify([owner, box ?? "all", position])).digest("base64url");
  const [, point, mac] = cursor?.match(/^(\d+\.\d+\.[0-3]\.(?:director|orchestrator)\.\d+)\.([\w-]+)$/u) ?? [];
  const expected = point === undefined ? undefined : Buffer.from(sign(point));
  const supplied = mac === undefined ? undefined : Buffer.from(mac);
  if (cursor !== undefined && (supplied === undefined || expected === undefined ||
    supplied.length !== expected.length || !timingSafeEqual(supplied, expected))) {
    return { kind: "error", code: "invalid", detail: "Invalid inbox cursor" };
  }
  const [hostMark, legacyMark, rank = "-1", origin = "", seq = "0"] = point?.split(".") ?? [];
  const snapshot = hostMark === undefined ? db.prepare(`SELECT
    coalesce((SELECT seq FROM sqlite_sequence WHERE name = 'inbox_entries'), 0) AS host,
    coalesce((SELECT max(sequence) FROM entries), 0) AS legacy`).get()! : { host: Number(hostMark), legacy: Number(legacyMark) };
  const rows = db.prepare(`WITH waiting AS (${waitingInboxRows(false)}), ranked AS (
    SELECT *, priority + CASE WHEN box = 'lanes' THEN 2 ELSE 0 END AS rank FROM waiting
    WHERE seq <= CASE WHEN origin = 'director' THEN ?3 ELSE ?4 END
  ) SELECT * FROM ranked WHERE (rank, origin, seq) > (?5, ?6, ?7)
    ORDER BY rank, origin, seq LIMIT ?8`)
    .all(JSON.stringify(keys), box ?? null, snapshot.legacy!, snapshot.host!, Number(rank), origin, Number(seq), HOST_INBOX_LIMITS.pageEntries + 1);
  const entries: HostInboxEntry[] = [];
  for (const row of rows.slice(0, HOST_INBOX_LIMITS.pageEntries)) {
    const entry = agentInboxEntry(row, at);
    if (entries.length > 0 && inboxJsonBytes([...entries, entry]) > HOST_INBOX_LIMITS.pageBytes) break;
    entries.push(entry);
    if (row.origin === "director") {
      stampLegacyRead(db, entry.id, at);
      onLegacyRead();
    } else stampHostRead(db, entry.id, at);
  }
  const last = rows[entries.length - 1];
  if (entries.length === rows.length || last === undefined) return { kind: "entries", entries, hasMore: false };
  const next = [snapshot.host, snapshot.legacy, last.rank, last.origin, last.seq].join(".");
  return { kind: "entries", entries, hasMore: true, nextCursor: `${next}.${sign(next)}` };
}

function acknowledgeAgentInbox(db: DatabaseSync, owners: DirectorKeys, ids: readonly string[], at: string,
  onLegacyAck: () => void): AgentInboxResult {
  const keys = JSON.stringify(owners);
  const owned = "(SELECT value FROM json_each(?2))";
  const find = db.prepare(`SELECT 'orchestrator' AS origin, acked_at FROM inbox_entries WHERE id = ?1 AND recipient IN ${owned}
    UNION ALL SELECT 'director', json_extract(record, '$.acknowledgedAt') FROM entries WHERE id = ?1 AND director IN ${owned}`);
  return { kind: "acked", results: ids.map(id => {
    const entries = find.all(id, keys);
    if (entries.length === 0) return { id, status: "not-found" };
    const pending = entries.filter(entry => entry.acked_at === null);
    if (pending.length === 0) return { id, status: "already-acked" };
    for (const entry of pending) {
      const store = entry.origin === "director" ? "director" : "orchestrator";
      if (acknowledgeInbox(db, keys, { store, id }, at).kind === "acked" && store === "director") onLegacyAck();
    }
    return { id, status: "acked" };
  }) };
}

function receiptFor(db: DatabaseSync, request: ReceiptRequest, text: string | undefined): SendResult | undefined {
  const saved = db.prepare("SELECT sender, request, entry_id, box, created_at FROM inbox_receipts WHERE id = ?").get(request.id);
  if (saved === undefined) return undefined;
  if (request.senderRef === undefined) return inboxRefusal("sender-unavailable", "Sender pane unavailable");
  if (text === undefined || saved.request !== requestIdentity(request, text) || !aliasKeys(db, refKey(request.senderRef)).includes(String(saved.sender))) {
    return inboxRefusal("conflict", "Message ID already used");
  }
  const receipt = { id: request.id, entryId: String(saved.entry_id), box: saved.box as HostInboxBox, createdAt: String(saved.created_at) };
  const row = request.urgent === undefined ? undefined : db.prepare("SELECT * FROM inbox_entries WHERE id = ?").get(receipt.entryId);
  const entry = row === undefined ? undefined : hostEntryFrom(row);
  return { kind: "committed", receipt, ...(entry?.kind === "message" && { urgentPrompt: entry.urgentAttempt?.status ?? "pending" }) };
}

const requestIdentity = ({ written, question, urgent }: Omit<HostInboxSend, "senderRef">, text: string): string =>
  JSON.stringify([written, text, question, urgent?.kind, urgent?.reason]);

function hasSpace(db: DatabaseSync, keys: string, box: HostInboxBox, record: string, replacing: string | null): boolean {
  const used = db.prepare(`WITH waiting(record) AS (
      SELECT record FROM inbox_entries WHERE recipient IN (SELECT value FROM json_each(?1)) AND box = ?2 AND acked_at IS NULL AND id IS NOT ?3
      UNION ALL
      SELECT json_remove(record, '$.readAt', '$.wakeProblem') FROM entries
        WHERE director IN (SELECT value FROM json_each(?1)) AND ?2 = 'orchestrators' AND open = 1 AND json_extract(record, '$.hostNotice') IS NOT 1
    ) SELECT count(*) AS entries, coalesce(sum(length(CAST(record AS BLOB))), 0) AS bytes FROM waiting`).get(keys, box, replacing);
  return Number(used?.entries) < HOST_INBOX_LIMITS.boxEntries && Number(used?.bytes) + Buffer.byteLength(record) <= HOST_INBOX_LIMITS.boxBytes;
}

function storedRecord(entry: HostInboxEntry): string {
  const { recipientRef, text, kind, source } = entry;
  const details = entry.kind === "message"
    ? { senderRef: entry.senderRef, senderName: entry.senderName, senderMachine: entry.senderMachine, question: entry.question, urgent: entry.urgent, urgentAttempt: entry.urgentAttempt, senderRole: entry.senderRole, senderRelation: entry.senderRelation }
    : { subjectLaneRef: entry.subjectLaneRef, noticeKind: entry.noticeKind, completionIdentity: entry.completionIdentity };
  return JSON.stringify({ recipientRef, text, kind, source, ...details });
}

function writeInboxEntry(db: DatabaseSync, recipient: string, entry: HostInboxEntry, record: string, replacing: string | null): void {
  removePendingNotice(db, replacing);
  db.prepare("INSERT INTO inbox_entries (id, recipient, box, priority, record, posted_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(entry.id, recipient, entry.box, priorityOf(entry.priority), record, entry.postedAt);
}

export function purgeExpiredInboxRows(db: DatabaseSync, at: Date, schema: "main" | "saved" = "main"): void {
  const before = new Date(at.getTime() - MESSAGE_KEPT_MS).toISOString();
  const missingLive = (table: "inbox_entries" | "inbox_receipts") => schema === "main" ? ""
    : `AND id NOT IN (SELECT id FROM main.${table})`;
  // Legacy entries are also the only receipts for director post IDs.
  db.prepare(`UPDATE ${schema}.inbox_notices SET entry_id = NULL WHERE entry_id IN (
    SELECT id FROM ${schema}.inbox_entries WHERE acked_at < ? ${missingLive("inbox_entries")})`).run(before);
  db.prepare(`DELETE FROM ${schema}.inbox_entries WHERE acked_at < ? ${missingLive("inbox_entries")}`).run(before);
  db.prepare(`DELETE FROM ${schema}.inbox_receipts WHERE created_at < ? ${missingLive("inbox_receipts")}
    AND NOT EXISTS (SELECT 1 FROM ${schema}.inbox_entries WHERE id = inbox_receipts.entry_id AND acked_at IS NULL)`).run(before);
}

type NoticeState = Readonly<{
  recipient: string; subject: string; kind: string; completion: TurnCompletionIdentity; entryId: string | null;
}>;
const compareCompletion = (left: TurnCompletionIdentity, right: TurnCompletionIdentity): number =>
  left.generation - right.generation || left.sequence - right.sequence;
const canonicalKey = (db: DatabaseSync, key: string): string => aliasKeys(db, key).toSorted()[0]!;
const canonicalSubject = (db: DatabaseSync, subject: AgentRoleRef) => canonicalKey(db, refKey(subject));

function noticeState(row: SqlRow): NoticeState {
  return { recipient: String(row.recipient), subject: String(row.subject), kind: String(row.kind),
    completion: { generation: Number(row.generation), sequence: Number(row.sequence) },
    entryId: typeof row.entry_id === "string" ? row.entry_id : null };
}

function saveNoticeState(db: DatabaseSync, state: NoticeState): void {
  db.prepare(`INSERT INTO inbox_notices VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(recipient, subject, kind)
    DO UPDATE SET generation = excluded.generation, sequence = excluded.sequence, entry_id = excluded.entry_id`)
    .run(state.recipient, state.subject, state.kind, state.completion.generation, state.completion.sequence, state.entryId);
}

function pendingNotice(db: DatabaseSync, id: string | null): string | undefined {
  const row = db.prepare("SELECT posted_at FROM inbox_entries WHERE id = ? AND acked_at IS NULL").get(id);
  return typeof row?.posted_at === "string" ? row.posted_at : undefined;
}

function removePendingNotice(db: DatabaseSync, id: string | null): void {
  db.prepare("DELETE FROM inbox_entries WHERE id = ? AND acked_at IS NULL").run(id);
}

type PendingNotice = Readonly<{ entry: Extract<HostInboxEntry, { kind: "notice" }>; recipient: string }>;

export type RestoredNoticeState =
  | Readonly<{ kind: "absent" }>
  | (Readonly<{ kind: "pending"; completion: TurnCompletionIdentity }> & PendingNotice)
  | Readonly<{ kind: "settled"; completion: TurnCompletionIdentity }>;

const absent: RestoredNoticeState = { kind: "absent" };

/** Equal completions stay settled, or keep the saved pending entry and its place in the queue. */
export function reconcileNoticeState(saved: RestoredNoticeState, live: RestoredNoticeState): RestoredNoticeState {
  if (saved.kind === "absent") return live;
  if (live.kind === "absent") return saved;
  const order = compareCompletion(live.completion, saved.completion);
  if (order > 0 || (order === 0 && live.kind === "settled" && saved.kind === "pending")) return live;
  return saved;
}

function readTurnNotices(db: DatabaseSync) {
  const notices = db.prepare("SELECT * FROM inbox_notices ORDER BY recipient, subject, kind").all().map(noticeState);
  const pending = new Map<string, PendingNotice>();
  for (const row of db.prepare(`SELECT *, 'orchestrator' AS origin FROM inbox_entries
    WHERE acked_at IS NULL AND json_extract(record, '$.source') = 'host' ORDER BY seq`).all()) {
    const item = itemFrom(row);
    if (item.store !== "orchestrator" || item.entry.kind !== "notice") throw new Error("Invalid pending inbox notice");
    pending.set(item.entry.id, { recipient: String(row.recipient), entry: item.entry });
  }
  return { notices, pending };
}

/** Read all live notice state before changing the staged backup. */
export function readInboxNoticeSnapshot(live: DatabaseSync) {
  const checked = live.prepare("PRAGMA quick_check").all();
  if (checked.length !== 1 || checked[0]?.quick_check !== "ok") throw new Error("The live inbox failed its integrity check");
  const turns = hasHostInboxTables(live) ? readTurnNotices(live) : { notices: [], pending: new Map<string, PendingNotice>() };
  const resets = live.prepare(`SELECT id, director, crew, ask_key, record FROM entries WHERE ${PENDING_RESET_NOTICE_SQL} ORDER BY sequence`)
    .all(DIRECTOR_RESET_NOTICE_SENDER);
  for (const { record } of resets) entrySchema.parse(JSON.parse(String(record)));
  const resetKeys = live.prepare("SELECT key FROM host_notices").all();
  const resetEntries = live.prepare("SELECT name FROM sqlite_schema WHERE name = 'reset_notice_entries'").get() === undefined
    ? [] : live.prepare("SELECT key, entry_id, confirmed FROM reset_notice_entries").all();
  const aliases = new Map<string, DirectorKeys>();
  const keys = turns.notices.flatMap(({ recipient, subject }) => [recipient, subject]);
  keys.push(...[...turns.pending.values()].map(({ recipient }) => recipient), ...resets.map(row => String(row.director)));
  for (const key of new Set(keys)) aliases.set(key, aliasKeys(live, key));
  return { ...turns, aliases, resets, resetKeys, resetEntries };
}

export type InboxNoticeSnapshot = ReturnType<typeof readInboxNoticeSnapshot>;
type NoticeKey = Pick<NoticeState, "recipient" | "subject" | "kind">;
type PresentNotice = Exclude<RestoredNoticeState, { kind: "absent" }>;
type NoticeGroup = { key: NoticeKey; rows: NoticeState[]; state: PresentNotice };
const pendingId = (state: RestoredNoticeState): string | null => state.kind === "pending" ? state.entry.id : null;

function groupRestoredNotices({ notices, pending }: Pick<InboxNoticeSnapshot, "notices" | "pending">,
  canonical: (key: string) => string): Map<string, NoticeGroup> {
  const groups = new Map<string, NoticeGroup>();
  const seq = ({ entryId }: NoticeState) => entryId === null ? 0 : pending.get(entryId)?.entry.seq ?? 0;
  for (const row of notices.toSorted((left, right) => seq(left) - seq(right))) {
    const key = { recipient: canonical(row.recipient), subject: canonical(row.subject), kind: row.kind };
    const id = JSON.stringify([key.recipient, key.subject, key.kind]);
    const notice = row.entryId === null ? undefined : pending.get(row.entryId);
    const state: PresentNotice = notice === undefined ? { kind: "settled", completion: row.completion }
      : { kind: "pending", completion: row.completion, entry: notice.entry, recipient: canonical(notice.recipient) };
    const group = groups.get(id);
    if (group === undefined) groups.set(id, { key, rows: [row], state });
    else {
      group.rows.push(row);
      const winner = reconcileNoticeState(group.state, state);
      if (winner === state) group.state = state;
    }
  }
  return groups;
}

function mergeRestoredResetNotices(db: DatabaseSync, live: InboxNoticeSnapshot, canonical: (key: string) => string): void {
  const insert = db.prepare(`INSERT INTO entries (id, director, crew, ask_key, record) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET record = excluded.record WHERE entries.unread = 1`);
  for (const { id, director, crew, ask_key, record } of live.resets) {
    insert.run(id!, canonical(String(director)), crew!, ask_key!, record!);
  }
  const rememberKey = db.prepare("INSERT INTO host_notices VALUES (?) ON CONFLICT DO NOTHING");
  for (const { key } of live.resetKeys) rememberKey.run(key!);
  const rememberEntry = db.prepare(`INSERT INTO reset_notice_entries SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM entries WHERE id = ?)
    ON CONFLICT(key) DO UPDATE SET entry_id = excluded.entry_id, confirmed = excluded.confirmed`);
  for (const { key, entry_id, confirmed } of live.resetEntries) rememberEntry.run(key!, entry_id!, confirmed!, entry_id!);
}

function normalizeSavedNotices(staged: DatabaseSync, saved: ReadonlyMap<string, NoticeGroup>): void {
  const drop = staged.prepare("DELETE FROM inbox_notices WHERE recipient = ? AND subject = ? AND kind = ?");
  for (const { key: canonical, rows, state } of saved.values()) {
    for (const row of rows) {
      if (row.recipient !== canonical.recipient || row.subject !== canonical.subject) drop.run(row.recipient, row.subject, row.kind);
      if (row.entryId !== pendingId(state)) removePendingNotice(staged, row.entryId);
    }
    if (rows.length !== 1 || rows[0]!.recipient !== canonical.recipient || rows[0]!.subject !== canonical.subject || rows[0]!.entryId !== pendingId(state)) {
      saveNoticeState(staged, { ...canonical, completion: state.completion, entryId: pendingId(state) });
    }
  }
}

/** Carry notices across restore without losing a pending entry or reopening a settled completion. */
export function mergeRestoredInboxNotices(staged: DatabaseSync, live: InboxNoticeSnapshot): void {
  for (const [key, [, ...related]] of live.aliases) for (const alias of related) bindInboxKeys(staged, key, alias, false);
  const savedKey = (key: string) => canonicalKey(staged, key);
  const liveKey = (key: string) => savedKey(live.aliases.get(key)?.find(cairnKey) ?? key);
  const saved = groupRestoredNotices(readTurnNotices(staged), savedKey);
  const current = groupRestoredNotices(live, liveKey);
  normalizeSavedNotices(staged, saved);
  const insert = staged.prepare(`INSERT INTO inbox_entries (id, recipient, box, priority, record, posted_at, read_at, wake_problem)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`);
  const replace = staged.prepare(`UPDATE inbox_entries SET id = ?, recipient = ?, box = ?, priority = ?, record = ?,
    posted_at = ?, read_at = ?, wake_problem = ? WHERE id = ?`);
  const queueOrder = ({ state }: NoticeGroup) => state.kind === "pending" ? state.entry.seq : 0;
  const keys = new Set([...current.keys(), ...saved.keys()]);
  const seq = (key: string) => current.has(key) ? queueOrder(current.get(key)!) : 0;
  for (const id of [...keys].sort((left, right) => seq(left) - seq(right))) {
    const key = (current.get(id) ?? saved.get(id)!).key;
    const previous = saved.get(id)?.state ?? absent;
    const result = reconcileNoticeState(previous, current.get(id)?.state ?? absent);
    if (result === previous) continue;
    switch (result.kind) {
      case "absent": break;
      case "settled":
        removePendingNotice(staged, pendingId(previous));
        saveNoticeState(staged, { ...key, completion: result.completion, entryId: null });
        break;
      case "pending": {
        const { entry, recipient } = result;
        const fields = [entry.id, recipient, entry.box, priorityOf(entry.priority), storedRecord(entry), entry.postedAt, entry.readAt, entry.wakeProblem] as const;
        if (previous.kind === "pending") replace.run(...fields, previous.entry.id);
        else insert.run(...fields);
        saveNoticeState(staged, { ...key, completion: result.completion, entryId: entry.id });
        break;
      }
    }
  }
  staged.exec(`DELETE FROM inbox_entries WHERE acked_at IS NULL AND json_extract(record, '$.source') = 'host'
    AND NOT EXISTS (SELECT 1 FROM inbox_notices WHERE entry_id = inbox_entries.id);
    DELETE FROM entries WHERE unread = 1 AND json_extract(record, '$.hostNotice') = 1`);
  for (const { entry, recipient } of live.pending.values()) if (entry.noticeKind === entry.id)
    insert.run(entry.id, liveKey(recipient), entry.box, priorityOf(entry.priority), storedRecord(entry), entry.postedAt, entry.readAt, entry.wakeProblem);
  mergeRestoredResetNotices(staged, live, liveKey);
}

function mergeNoticeAliases(db: DatabaseSync, keys: DirectorKeys): void {
  const groups = new Map<string, NoticeState[]>();
  const rows = db.prepare(`SELECT * FROM inbox_notices WHERE recipient IN ${forKeys} OR subject IN ${forKeys}`)
    .all(JSON.stringify(keys), JSON.stringify(keys));
  const canonical = keys.toSorted()[0]!;
  for (const row of rows.map(noticeState)) {
    const recipient = keys.includes(row.recipient) ? canonical : row.recipient;
    const subject = keys.includes(row.subject) ? canonical : row.subject;
    const groupKey = JSON.stringify([recipient, subject, row.kind]);
    const group = groups.get(groupKey) ?? [];
    group.push(row);
    groups.set(groupKey, group);
  }
  for (const group of groups.values()) {
    const candidates = group.map(row => ({ row, since: pendingNotice(db, row.entryId) }));
    // An acknowledged or withdrawn completion stays closed. For duplicate pending completions, keep the first arrival.
    candidates.sort((left, right) => compareCompletion(right.row.completion, left.row.completion)
      || (left.since ?? "").localeCompare(right.since ?? ""));
    const { row: winner, since: winnerAt } = candidates[0]!;
    const remove = db.prepare("DELETE FROM inbox_notices WHERE recipient = ? AND subject = ? AND kind = ?");
    for (const { row } of candidates) {
      remove.run(row.recipient, row.subject, row.kind);
      if (row !== winner) removePendingNotice(db, row.entryId);
    }
    const earliest = candidates.flatMap(({ since }) => since ?? []).sort()[0];
    if (winnerAt !== undefined && earliest !== winnerAt) {
      db.prepare("UPDATE inbox_entries SET posted_at = ? WHERE id = ?").run(earliest!, winner.entryId);
    }
    saveNoticeState(db, { ...winner, recipient: keys.includes(winner.recipient) ? canonical : winner.recipient,
      subject: keys.includes(winner.subject) ? canonical : winner.subject });
  }
}

function noticeKeyFor(db: DatabaseSync, recipient: string, notice: HostInboxNoticeKey): NoticeState {
  return { recipient: canonicalKey(db, recipient), subject: canonicalSubject(db, notice.subjectLaneRef),
    kind: notice.noticeKind, completion: notice.completionIdentity, entryId: null };
}

function writeNotice(db: DatabaseSync, owner: HostInboxOwner, keys: DirectorKeys, notice: HostInboxNoticeKey, text: string | undefined, now: Date, append?: { id: string; box: HostInboxBox }): NoticeResult {
  const { generation, sequence } = notice.completionIdentity;
  if (notice.noticeKind.length === 0 || !Number.isSafeInteger(generation) || generation < 0 || !Number.isSafeInteger(sequence) || sequence < 0) {
    return inboxRefusal("invalid", "Invalid turn notice identity");
  }
  let next = noticeKeyFor(db, keys[0], notice);
  if (append && db.prepare("SELECT 1 FROM inbox_entries WHERE id = ?").get(append.id)) return { kind: "replayed" };
  const found = append ? undefined : db.prepare(`SELECT * FROM inbox_notices WHERE recipient IN (SELECT value FROM json_each(?))
    AND subject = ? AND kind = ? ORDER BY generation DESC, sequence DESC, entry_id IS NULL DESC LIMIT 1`)
    .get(JSON.stringify(keys), next.subject, next.kind);
  const previous = found === undefined ? undefined : noticeState(found);
  if (previous !== undefined) next = { ...next, recipient: previous.recipient };
  const order = previous === undefined ? 1 : compareCompletion(next.completion, previous.completion);
  if (order < 0 || (order === 0 && (text !== undefined || previous?.entryId === null))) return { kind: "replayed" };
  const lastId = previous?.entryId ?? null;
  if (text === undefined) {
    removePendingNotice(db, lastId);
    saveNoticeState(db, next);
    return { kind: "withdrawn" };
  }
  const waitingSince = pendingNotice(db, lastId);
  const parsed = hostInboxEntrySchema.safeParse({ id: append?.id ?? randomUUID(), seq: 1, recipientRef: owner.ref, box: append?.box ?? "lanes", priority: "normal",
    kind: "notice", source: "host", subjectLaneRef: notice.subjectLaneRef, noticeKind: notice.noticeKind,
    completionIdentity: next.completion, text, postedAt: waitingSince ?? now.toISOString(), readAt: null, ackedAt: null, wakeProblem: null });
  if (!parsed.success) return inboxRefusal("invalid", "Invalid turn notice");
  const replacing = waitingSince === undefined ? null : lastId;
  const record = storedRecord(parsed.data);
  if (!hasSpace(db, JSON.stringify(keys), parsed.data.box, record, replacing)) return inboxFull;
  writeInboxEntry(db, keys[0], parsed.data, record, replacing);
  if (!append) saveNoticeState(db, { ...next, entryId: parsed.data.id });
  return { kind: "stored", id: parsed.data.id };
}

function updateUrgentAttempt(db: DatabaseSync, table: "inbox_entries" | "entries", unreadSql: string,
  entryId: string, action: "attempt" | "typed" | "pending", attemptId: string, at: string) {
  const mark = action === "attempt";
  const update = action === "pending" ? "json_remove(record, '$.urgentAttempt')"
    : `json_set(record, '$.urgentAttempt', json_object('at', ?3, 'id', ?2, 'status', '${mark ? "unconfirmed" : "typed"}'))`;
  const eligible = mark ? `${unreadSql} AND json_extract(record, '$.urgentAttempt') IS NULL`
    : "json_extract(record, '$.urgentAttempt.status') = 'unconfirmed' AND json_extract(record, '$.urgentAttempt.id') = ?2";
  const result = db.prepare(`UPDATE ${table} SET record = ${update} WHERE id = ?1 AND ${eligible}`)
    .run(entryId, attemptId, ...(action === "pending" ? [] : [at]));
  return { kind: "updated" as const, changed: result.changes === 1 };
}

/** The caller proves the recipient and any alias. Both roles use the same boxes, with earlier director mail in the orchestrators box. */
export function hostInboxStorage(store: () => DatabaseSync, onError: (error: unknown) => void, now: () => Date = () => new Date(),
  onChange?: () => void, readStore?: () => DatabaseSync | undefined) {
  const keysOfOwner = (db: DatabaseSync, owner: HostInboxOwner) => directorKeys(db, owner.ref, owner.provenAlias, onError);
  const keysJson = (db: DatabaseSync, owner: HostInboxOwner) => JSON.stringify(keysOfOwner(db, owner));
  function run<Value>(work: (db: DatabaseSync) => Value, readOnly = false): Value | InboxFailure {
    try {
      const database = readOnly && readStore !== undefined ? readStore() : store();
      return database === undefined ? inboxRefusal("unavailable", "Inbox unavailable") : work(database);
    }
    catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      onError(error);
      return inboxRefusal("unavailable", detail);
    }
  }
  const transaction = <Value>(work: (db: DatabaseSync) => Value): Value | InboxFailure =>
    run(db => inTransaction(db, () => work(db)));
  const mutate = <Value extends { kind: string }>(work: (db: DatabaseSync) => Value): Value | InboxFailure => {
    const result = transaction(work);
    if (result.kind !== "error") onChange?.();
    return result;
  };
  return {
    bindAlias: (owner: HostInboxOwner) => mutate(db => {
      if (owner.provenAlias !== undefined && !bindInboxAlias(db, owner.ref, owner.provenAlias)) {
        onError(new Error(aliasConflict));
        return inboxRefusal("conflict", aliasConflict);
      }
      return { kind: "bound" } as const;
    }),
    boundRecipient: (ref: AgentRoleRef, saved: readonly AgentRoleRef[]) => run(db => {
      const keys = aliasKeys(db, refKey(ref), onError);
      const owner = saved.find(candidate => candidate.kind === "cairn" && keys.includes(refKey(candidate)));
      return { kind: "recipient" as const, ref: owner ?? (keys.some(cairnKey) ? ref : undefined) };
    }),
    holds: (recipient: AgentRoleRef, candidate: AgentRoleRef) => run(db => ({
      kind: "ownership" as const, same: inboxKeys(db, refKey(recipient), onError).includes(refKey(candidate)),
    })),
    read: (owner: HostInboxOwner, box: HostInboxBox, after?: HostInboxCursor) => mutate(db => ({
      kind: "page" as const, ...readInboxPage(db, keysJson(db, owner), box, now().toISOString(), after),
    })),
    ack: (owner: HostInboxOwner, targets: readonly HostInboxAddress[]) => mutate(db => {
      const keys = keysJson(db, owner), at = now().toISOString();
      return { kind: "acks" as const, results: targets.map(target => acknowledgeInbox(db, keys, target, at)) };
    }),
    openEntries: (owner: HostInboxOwner, box: HostInboxBox) => transaction(db => ({
      kind: "open" as const, entries: inboxRows(db, keysJson(db, owner), box, true).map(itemFrom),
    })),
    unreadCount: (owner: HostInboxOwner) => run(db => {
      const key = refKey(owner.ref);
      const component = new Set(aliasComponent(db, key, false));
      if (owner.provenAlias !== undefined) for (const alias of aliasComponent(db, refKey(owner.provenAlias), false)) component.add(alias);
      if ([...component].filter(cairnKey).length > 1) {
        return inboxRefusal("unavailable", "Inbox aliases are not settled");
      }
      const keys = inheritInboxKeys(db, [key, ...[...component].filter(alias => alias !== key)], onError);
      const count = db.prepare(`SELECT count(*) AS count FROM (${waitingInboxRows(false)})`).get(JSON.stringify(keys), null)?.count;
      return typeof count === "number" && Number.isSafeInteger(count)
        ? { kind: "count" as const, count } : inboxRefusal("unavailable", "Inbox count unavailable");
    }, true),
    openEntriesForWake: (owner: HostInboxOwner) => {
      const db = store();
      return inTransaction(db, () => inboxRows(db, keysJson(db, owner), null, true).map(row => {
        const item = itemFrom(row), { entry, store } = item;
        const key = store === "orchestrator" && item.entry.kind === "notice"
          ? JSON.stringify([canonicalSubject(db, item.entry.subjectLaneRef), item.entry.noticeKind, entry.postedAt])
          : `${store}:${entry.id}`;
        return { ...item, key };
      }));
    },
    urgentAttempt: (entryId: string, action: "attempt" | "typed" | "pending", attemptId: string) => transaction(db =>
      updateUrgentAttempt(db, "inbox_entries", "read_at IS NULL AND acked_at IS NULL", entryId, action, attemptId, now().toISOString())),
    setWakeProblem: (owner: HostInboxOwner, targets: readonly HostInboxAddress[], problem: string | null) => transaction(db => {
      const keys = keysJson(db, owner), detail = problem?.slice(0, DIRECTOR_INBOX_MAX_WAKE_PROBLEM_CHARS) || null;
      for (const target of targets) {
        if (target.store === "director") {
          const update = detail === null ? "json_remove(record, '$.wakeProblem')" : "json_set(record, '$.wakeProblem', ?1)";
          db.prepare(`UPDATE entries SET record = ${update} WHERE id = ?2 AND director IN (SELECT value FROM json_each(?3)) AND open = 1`)
            .run(detail, target.id, keys);
        } else db.prepare(`UPDATE inbox_entries SET wake_problem = ? WHERE id = ? AND recipient IN ${forKeys} AND acked_at IS NULL AND wake_problem IS NOT ?`)
          .run(detail, target.id, keys, detail);
      }
      return { kind: "saved" } as const;
    }),
    receipt: (request: ReceiptRequest) => run(db => {
      const checked = checkAgentMessageText(request.text);
      return receiptFor(db, request, checked.ok ? checked.text : undefined)
        ?? (checked.ok ? { kind: "missing" as const } : inboxRefusal("invalid", checked.reason));
    }),
    send: (owner: HostInboxOwner, request: HostInboxSend,
      destination: { box: HostInboxBox; priority: HostInboxPriority; senderName: string; senderMachine: string }
        & Pick<Extract<HostInboxEntry, { kind: "message" }>, "senderRole" | "senderRelation">): SendResult =>
      mutate(db => {
        const checked = checkAgentMessageText(request.text);
        const known = receiptFor(db, request, checked.ok ? checked.text : undefined);
        if (known !== undefined) return known.kind === "committed" ? { ...known, replayed: true } : known;
        if (!checked.ok) return inboxRefusal("invalid", checked.reason);
        const at = now();
        const keys = keysOfOwner(db, owner);
        const parsed = hostInboxEntrySchema.safeParse({ ...destination, id: randomUUID(), seq: 1, recipientRef: owner.ref,
          kind: "message", source: "agent", senderRef: request.senderRef, question: request.question, urgent: request.urgent,
          text: checked.text, postedAt: at.toISOString(), readAt: null, ackedAt: null, wakeProblem: null });
        if (!parsed.success || request.id.length === 0 || request.written.length === 0) return inboxRefusal("invalid", "Invalid inbox message");
        const record = storedRecord(parsed.data);
        if (!hasSpace(db, JSON.stringify(keys), parsed.data.box, record, null)) return inboxFull;
        writeInboxEntry(db, keys[0], parsed.data, record, null);
        const receipt = { id: request.id, entryId: parsed.data.id, box: parsed.data.box, createdAt: at.toISOString() };
        db.prepare("INSERT INTO inbox_receipts VALUES (?, ?, ?, ?, ?, ?)")
          .run(receipt.id, refKey(request.senderRef), requestIdentity(request, checked.text), receipt.entryId, receipt.box, receipt.createdAt);
        return { kind: "committed", receipt };
      }),
    appendNotice: (owner: HostInboxOwner, { id, box, subject, text }: { id: string; box: HostInboxBox; subject: AgentRoleRef; text: string }): NoticeResult =>
      mutate(db => Buffer.byteLength(text) > AGENT_MESSAGE_MAX_BYTES ? inboxRefusal("invalid", "Invalid host notice") : writeNotice(db, owner,
        keysOfOwner(db, owner), { subjectLaneRef: subject, noticeKind: id, completionIdentity: { generation: 0, sequence: 0 } }, text, now(), { id, box })),
    hasHostNotice: (id: string) => run(db => ({ kind: "checked" as const,
      found: db.prepare("SELECT 1 FROM inbox_entries WHERE id = ? AND json_extract(record, '$.source') = 'host'").get(id) !== undefined })),
    withdrawHostNotice: (id: string) => mutate(db => {
      db.prepare("DELETE FROM inbox_entries WHERE id = ? AND acked_at IS NULL AND json_extract(record, '$.source') = 'host'").run(id);
      db.prepare("DELETE FROM entries WHERE id = ? AND unread = 1 AND json_extract(record, '$.hostNotice') = 1").run(id);
      db.prepare("DELETE FROM inbox_notices WHERE entry_id = ? AND NOT EXISTS (SELECT 1 FROM inbox_entries WHERE id = ?)").run(id, id);
      return { kind: "withdrawn" } as const;
    }),
    upsertNotice: (owner: HostInboxOwner, notice: HostInboxNoticeKey & { text: string }): NoticeResult =>
      mutate(db => Buffer.byteLength(notice.text) > AGENT_MESSAGE_MAX_BYTES
        ? inboxRefusal("invalid", `Turn notice exceeds ${String(AGENT_MESSAGE_MAX_BYTES)} bytes`)
        : writeNotice(db, owner, keysOfOwner(db, owner), notice, notice.text, now())),
    withdrawNotice: (owner: HostInboxOwner, notice: HostInboxNoticeKey): NoticeResult =>
      mutate(db => writeNotice(db, owner, keysOfOwner(db, owner), notice, undefined, now())),
    purge: () => mutate(db => { purgeExpiredInboxRows(db, now()); return { kind: "purged" } as const; }),
  };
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
  if (inboxJsonBytes([fullest]) > DIRECTOR_INBOX_MAX_UNREAD_BYTES) {
    return refuse("invalid", entry.body.kind === "message"
      ? "This message is too large once quoted for the inbox. Shorten it, or use cairn director post" : "Entry exceeds unread limit");
  }
  if (!entrySchema.safeParse(entry).success) return refuse("invalid", "A message needs a text, and its sender's name and machine");
  return undefined;
}

/** One entry for each ID: a repeat by the same sender with the same body answers with the saved one. */
function storeEntry(db: DatabaseSync, id: string, body: Entry["body"], sender: AgentRoleRef, director: AgentRoleRef,
  directorKeys: DirectorKeys, crew: string | undefined, now: Date, check: () => Entry["body"] | Refusal, question?: boolean, identity?: MessageIdentity, hostNotice = false,
  meta?: Pick<DirectorInboxMessage, "urgent" | "senderRole" | "senderRelation">): Extract<Result, { kind: "entry" | "error" }> {
  const existing = db.prepare("SELECT record FROM entries WHERE id = ?").get(id);
  if (existing !== undefined) {
    const saved = JSON.parse(String(existing.record)) as { messageIdentity?: unknown; messageQuestion?: unknown };
    if (identity !== undefined && (saved.messageQuestion !== question || !isDeepStrictEqual(saved.messageIdentity, identity))) return refuse("conflict", "Entry ID already used");
    const entry = entrySchema.parse(saved);
    return refKey(entry.sender) === refKey(sender) && isDeepStrictEqual(entry.body, body) && isDeepStrictEqual(entry.urgent, meta?.urgent)
      ? entryResult(entry) : refuse("conflict", "Entry ID already used");
  }
  const checked = check();
  if (checked.kind === "error") return checked;
  const counts = db.prepare(`SELECT count(*) AS unread, sum(open) AS open FROM entries WHERE ${inKeys} AND unread = 1 AND coalesce(json_extract(record, '$.hostNotice'), 0) = ?`).get(JSON.stringify(directorKeys), Number(hostNotice));
  if (Number(counts?.unread) >= maxUnread) return refuse("inbox-full", "Too many unread entries");
  if (Number(counts?.open) >= maxOpen) return refuse("inbox-full", "Too many open entries");
  const entry: Entry = { id, sender, director, postedAt: now.toISOString(), body: checked, acknowledgedAt: null, askId: null,
    ...(meta?.urgent === undefined ? {} : { urgent: meta.urgent }) };
  const askKey = randomUUID();
  const problem = inboxEntryProblem(entry, askKey);
  if (problem !== undefined) return problem;
  const record = JSON.stringify({ ...entry, messageQuestion: question, messageIdentity: identity,
    ...(hostNotice ? { hostNotice } : {}),
    ...(meta?.senderRole === undefined ? {} : { senderRole: meta.senderRole }),
    ...(meta?.senderRelation === undefined ? {} : { senderRelation: meta.senderRelation }) });
  if (!hostNotice && !hasSpace(db, JSON.stringify(directorKeys), "orchestrators", record, null)) return refuse("inbox-full", "Inbox box is full");
  db.prepare("INSERT INTO entries (id, director, crew, ask_key, record) VALUES (?, ?, ?, ?, ?)")
    .run(id, directorKeys[0], crew ?? null, askKey, record);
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
  db.prepare("UPDATE entries SET record = ? WHERE id = ?").run(JSON.stringify({ ...saved, ...entry }), entry.id);
  return entryResult(entry);
}

export function announceStored(attempts: ReportAttemptSource, { id, text, report, sendId = id.slice(0, 8) }:
  { id: string; text: string; sendId?: string; report?: (Pick<QueuedReport, "sender" | "target"> & { senderNodeId?: string }) | undefined }): void {
  const senderNodeId = report?.sender?.nodeId ?? report?.senderNodeId;
  if (report === undefined || senderNodeId === undefined) return;
  const attemptId = randomUUID();
  const headline = report.sender && readCompletionReport(text) && completionHeadline(text.split("\n").slice(1).find(line => line.trim()));
  attempts.announce(listener => listener.queued({ attemptId, sendId, senderNodeId,
    sender: report.sender, target: report.target, completionHeadline: headline }));
  const { occurrenceId } = report.target;
  if (occurrenceId !== undefined) attempts.announce(listener => listener.written?.(attemptId, occurrenceId));
  attempts.announce(listener => listener.settled(attemptId, "written", false));
}

export function directorInboxDisposition(options: Options): Handler & DirectorInboxWaiting & {
  /**
   * Puts a message into the named director's inbox. Stored counts as delivered; nothing is typed.
   * It does not check the sender's crew or right to write: the caller does.
   */
  postMessage(message: DirectorInboxMessage): Result;
  holds(owner: AgentRoleRef, target: QueuedReport["target"]): boolean;
  postResetNotice(key: string, node: string, text: string, confirmation?: boolean | "landed"): boolean;
  findMessage(id: string, sender: AgentRoleRef | undefined, text: string, question: boolean, identity?: MessageIdentity, urgent?: UrgentPromptMark): "same" | "differs" | undefined;
  directorUrgentStatus(id: string): "pending" | "typed" | "unconfirmed" | undefined;
  open(): void;
  hostInbox: ReturnType<typeof hostInboxStorage>;
  onHostInboxChange(listener: () => void): () => void;
  agentInbox: RouterDispositionTable["agent.inbox.request"] & { kind: "handler" };
  close(): void;
} {
  let db: DatabaseSync | undefined;
  let closed = !options.hosted;
  const now = options.now ?? (() => new Date());
  const cursorKey = randomBytes(32);
  let lastPurge = -Infinity;
  const store = () => {
    if (closed) throw new Error("The host inbox is closed");
    const database = db ??= openInbox(options.path);
    if (options.inboxPredecessors !== undefined) inboxPredecessors.set(database, options.inboxPredecessors);
    const at = now();
    if (at.getTime() - lastPurge >= 24 * 60 * 60_000) {
      try {
        inTransaction(database, () => purgeExpiredInboxRows(database, at));
        lastPurge = at.getTime();
      }
      catch (error) { options.onError(error); }
    }
    return database;
  };
  const listeners = new Set<(change: "changed" | "read") => void>();
  const hostListeners = new Set<() => void>();
  const hostChanged = () => { for (const listener of hostListeners) listener(); };
  // Memory only: after a restart a repeat announces again.
  const announced = new Set<string>();

  const holds = (director: AgentRoleRef, { nodeId, sessionId, occurrenceId }: QueuedReport["target"]) => {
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

  function dispatchAgentInbox({ paneId, operation }: AgentInboxRequestMessage, context: RouterHandlerContext,
    onLegacyChange: () => void): AgentInboxResult {
    const node = context.laneNodeId;
    if (node === undefined || !isCurrentLane(context)) return { kind: "error", code: "unauthenticated" };
    const roster = options.feed.getRoster({ completedOnly: true });
    const caller = options.identities.resolvePaneIdentity(node, paneId, roster);
    if (caller === undefined) return { kind: "error", code: "not-found" };
    const database = store();
    return inTransaction(database, () => {
      const keys = directorKeys(database, caller.ref, options.identities.alternateRef(caller.ref, roster), error => { options.onError(error); });
      const at = now().toISOString();
      return operation.action === "read" ? readAgentInbox(database, keys, operation, at, cursorKey, onLegacyChange)
        : acknowledgeAgentInbox(database, keys, operation.ids, at, onLegacyChange);
    });
  }

  return {
    kind: "handler",
    open() { if (!closed) try { store(); } catch (error) { options.onError(error); } },
    hostInbox: hostInboxStorage(store, error => { options.onError(error); }, now, hostChanged, () => db),
    onHostInboxChange(listener) {
      hostListeners.add(listener);
      return () => { hostListeners.delete(listener); };
    },
    agentInbox: {
      kind: "handler",
      handle(message, context) {
        let result: AgentInboxResult = { kind: "error", code: "unavailable" };
        let legacyChanged = false;
        try {
          if (!closed) result = dispatchAgentInbox(message, context, () => { legacyChanged = true; });
        } catch (error) {
          options.onError(error);
        }
        context.send({ type: "agent.inbox.result", requestId: message.requestId, result });
        if (result.kind !== "error") hostChanged();
        if (legacyChanged && result.kind !== "error") {
          for (const listener of listeners) listener(result.kind === "entries" ? "read" : "changed");
        }
      },
    },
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
    openDirectorUrgent(director) {
      const meta = new Map<string, DirectorUrgentMeta>();
      if (closed) return meta;
      const database = store();
      const rows = database.prepare(`SELECT id, record FROM entries WHERE ${inKeys} AND unread = 1 AND open = 1 AND json_extract(record, '$.urgent') IS NOT NULL ORDER BY sequence`)
        .all(JSON.stringify(keysOf(database, director)));
      for (const row of rows) {
        const saved = JSON.parse(String(row.record)) as { urgentAttempt?: UrgentAttempt; messageQuestion?: boolean; senderRole?: AgentRole; senderRelation?: PromptSender["relation"] };
        meta.set(String(row.id), { urgentAttempt: saved.urgentAttempt, question: saved.messageQuestion === true, senderRole: saved.senderRole, senderRelation: saved.senderRelation });
      }
      return meta;
    },
    urgentAttempt(entryId, action, attemptId) {
      try {
        if (closed) return inboxRefusal("unavailable", "Inbox unavailable");
        const database = store();
        return inTransaction(database, () => updateUrgentAttempt(database, "entries", "open = 1 AND json_extract(record, '$.readAt') IS NULL",
          entryId, action, attemptId, now().toISOString()));
      } catch (error) {
        options.onError(error);
        return inboxRefusal("unavailable", error instanceof Error ? error.message : String(error));
      }
    },
    directorUrgentStatus(id) {
      if (closed) return undefined;
      const found = store().prepare("SELECT json_extract(record, '$.urgentAttempt.status') AS status FROM entries WHERE id = ?").get(id);
      if (found === undefined) return undefined;
      return found.status === "typed" || found.status === "unconfirmed" ? found.status : "pending";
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
      let stored;
      try {
        const director = options.asks.readDirectorDesignation()?.ref;
        if (director === undefined) return false;
        const database = store();
        stored = inTransaction(database, () => {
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
            const updated = { ...entry, body: { ...entry.body, text },
              acknowledgedAt: confirmation === "landed" ? null : entry.acknowledgedAt };
            const problem = inboxEntryProblem(updated, String(saved.ask_key));
            if (problem !== undefined) {
              options.onError(problem.detail);
              return "refused";
            }
            if (saved.confirmed !== 1) database.prepare("UPDATE reset_notice_entries SET confirmed = 1 WHERE key = ?").run(key);
            if (entry.body.text === text) return "repeat";
            database.prepare(`UPDATE entries SET sequence = (SELECT max(sequence) + 1 FROM entries),
              record = CASE WHEN ? THEN json_set(record, '$.body.text', ?, '$.acknowledgedAt', NULL)
                ELSE json_set(record, '$.body.text', ?) END WHERE id = ?`).run(confirmation === "landed" ? 1 : 0, text, text, entry.id);
            return "stored";
          }
          const sender: AgentRoleRef = { kind: "cairn", node, value: DIRECTOR_RESET_NOTICE_SENDER };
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
      } catch (error) {
        options.onError(error);
        return false;
      }
      if (stored === "stored") for (const listener of listeners) listener("changed");
      return stored !== "refused";
    },
    holds, postMessage(message) {
      let result: Result;
      try {
        const director = options.asks.readDirectorDesignation()?.ref;
        if (closed) return refuse("unavailable", "Director inbox unavailable");
        if (director === undefined) return directorRefusals["no-director-named"];
        if (!message.hostNotice && Buffer.byteLength(message.text) > DIRECTOR_MESSAGE_MAX_BYTES) {
          return refuse("invalid", `A message holds at most ${String(DIRECTOR_MESSAGE_MAX_BYTES)} bytes. For a longer one use cairn director post`);
        }
        const database = store();
        const keys = keysOf(database, director);
        const body: DirectorMessage = { kind: "message", text: message.text, from: { name: message.name, machine: message.machine } };
        result = inTransaction(database, () => storeEntry(database, message.id, body, message.sender, director, keys,
          options.crewFor(message.sender.node), now(), () => body, message.question, message.identity, message.hostNotice,
          { urgent: message.urgent, senderRole: message.senderRole, senderRelation: message.senderRelation }));
      } catch (error) {
        options.onError(error);
        return refuse("unavailable", "Director inbox unavailable");
      }
      if (result.kind !== "entry") return result;
      for (const listener of listeners) listener("changed");
      // A repeat announces again: the host may have stopped between storing and answering.
      if (options.attempts !== undefined && message.report !== undefined && !announced.has(message.id)
        && (message.report.target.occurrenceId === undefined || holds(result.entry.director, message.report.target))) {
        announced.add(message.id);
        announceStored(options.attempts, message);
      }
      return result;
    },
    findMessage(id, sender, text, question, identity, urgent) {
      if (closed) return undefined;
      const found = store().prepare("SELECT record FROM entries WHERE id = ?").get(id);
      if (found === undefined) return undefined;
      const saved = JSON.parse(String(found.record)) as { messageQuestion?: unknown; messageIdentity?: unknown };
      const entry = entrySchema.parse(saved);
      if (entry.body.kind !== "message" || sender === undefined || refKey(entry.sender) !== refKey(sender)) return "differs";
      // Older posts have no separate question flag. A prefixed body is ambiguous.
      const sameQuestion = saved.messageQuestion === undefined
        ? !question && !entry.body.text.startsWith(DIRECTOR_MESSAGE_QUESTION_PREFIX)
        : saved.messageQuestion === question;
      return sameQuestion && entry.body.text === text && isDeepStrictEqual(entry.urgent, urgent)
        && (identity === undefined || (saved.messageIdentity === undefined ? identity.written === "--parent" : isDeepStrictEqual(saved.messageIdentity, identity)))
        ? "same" : "differs";
    },
    close() { closed = true; db?.close(); db = undefined; },
  };
}
