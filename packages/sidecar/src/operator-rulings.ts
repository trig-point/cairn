import { randomUUID } from "node:crypto";
import { closeSync, fchmodSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { OperatorRulingRequestMessage, OperatorRulingResultMessage } from "@cairn/contract";
import { cardDigest, MAX_HORIZON_DAYS, v2EntryProblem, type OverrideEntry } from "@cairn/contract/operator-ruling";
import { foundReceipt, isClosed, NOT_CHECKED, RECEIPT_WAYS, shownReceipts, spokenWords, type CheckWords, type RulingReceipts } from "./ruling-receipts.ts";

const pageSize = 50;
const maxEntryBytes = 16 * 1024;
const maxOpen = 256;
const maxClockSkewMs = 5 * 60_000;
const horizonMs = MAX_HORIZON_DAYS * 24 * 60 * 60_000;
const busyTimeoutMs = 1000;
// With a full page of entries this stays under the 4 MiB the command takes in one reply.
const maxPageTextBytes = 3 * 1024 * 1024;

type Operation = OperatorRulingRequestMessage["operation"];
type ListOperation = Extract<Operation, { action: "list" }>;
type Mutation = Exclude<Operation, ListOperation>;
type Result = OperatorRulingResultMessage["result"];
type ListResult = Extract<Result, { kind: "list" }>;
type EntryResult = Extract<Result, { kind: "entry" }>;
type ImportResult = Extract<Result, { kind: "import" }>;
type Refusal = Extract<Result, { kind: "error" }>;
type Actor = EntryResult["origin"] & { owner: string };
type Row = Record<string, SQLOutputValue>;
type Revision = Pick<ListResult, "storeId" | "revision">;
type WorkClosed = (work: readonly string[]) => boolean;

const activeAt = "closed = 0 AND (expires_at IS NULL OR expires_at > ?)";

export function openRulingsDatabase(path: string): DatabaseSync {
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
      throw new Error("Could not enable WAL for the operator rulings store");
    }
    db.exec("PRAGMA synchronous = FULL");
    transaction(db, "BEGIN IMMEDIATE", () => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS ruling_store (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          store_id TEXT NOT NULL, revision INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS rulings (
          sequence INTEGER PRIMARY KEY,
          id TEXT NOT NULL, set_at TEXT NOT NULL,
          expires_at INTEGER, closed INTEGER NOT NULL,
          original TEXT NOT NULL, record TEXT NOT NULL,
          machine TEXT NOT NULL, owner TEXT NOT NULL, received_at TEXT NOT NULL,
          UNIQUE (id, set_at)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS ruling_open ON rulings (id, expires_at) WHERE closed = 0;
      `);
      // Added apart from the table, so a store of an earlier version gets it too.
      if (!db.prepare("PRAGMA table_info(rulings)").all().some(column => column.name === "receipts")) {
        db.exec("ALTER TABLE rulings ADD COLUMN receipts TEXT");
      }
      db.prepare("INSERT OR IGNORE INTO ruling_store VALUES (1, ?, 0)").run(randomUUID());
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function transaction<TResult>(
  db: DatabaseSync, begin: "BEGIN" | "BEGIN IMMEDIATE", run: () => TResult, shouldCommit?: (result: TResult) => boolean,
): TResult {
  db.exec(begin);
  try {
    const result = run();
    db.exec(shouldCommit?.(result) === false ? "ROLLBACK" : "COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function revisionOf(db: DatabaseSync): Revision {
  const row = db.prepare("SELECT store_id, revision FROM ruling_store WHERE singleton = 1").get();
  if (!row) throw new Error("Operator rulings store metadata is missing");
  return { storeId: String(row.store_id), revision: Number(row.revision) };
}

function receiveTime(receivedAt: string): number {
  const instant = Date.parse(receivedAt);
  if (!Number.isFinite(instant)) throw new Error("Invalid host receive time for operator rulings");
  return instant;
}

function storedEntry(row: Row): OverrideEntry {
  return JSON.parse(String(row.record)) as OverrideEntry;
}

function storedOrigin(row: Row): EntryResult["origin"] {
  return { machine: String(row.machine), receivedAt: String(row.received_at) };
}

function storedReceipts(row: Row): RulingReceipts {
  return typeof row.receipts === "string" ? JSON.parse(row.receipts) as RulingReceipts : {};
}

function refusal(code: Refusal["code"], detail: string): Refusal {
  return { kind: "error", code, detail };
}

function listPage(db: DatabaseSync, { includeEnded, cursor, withTexts }: Omit<ListOperation, "action">, receivedAt: string, check: CheckWords): ListResult | Refusal {
  return transaction(db, "BEGIN", () => {
    const state = revisionOf(db);
    if (cursor && (cursor.storeId !== state.storeId || cursor.revision !== state.revision)) {
      return refusal("conflict", "Rulings changed. Restart the list.");
    }
    // The offset is a sequence position so expiry cannot shift the next page.
    const offset = cursor?.offset ?? 0;
    const rows = includeEnded
      ? db.prepare("SELECT * FROM rulings WHERE sequence > ? ORDER BY sequence LIMIT ?").all(offset, pageSize + 1)
      : db.prepare(`SELECT * FROM rulings WHERE sequence > ? AND ${activeAt} ORDER BY sequence LIMIT ?`)
        .all(offset, receiveTime(receivedAt), pageSize + 1);
    const page = rows.slice(0, pageSize);
    let textBytes = 0;
    const listed = (row: Row): ListResult["entries"][number] => {
      const entry = storedEntry(row);
      const known = { entry, origin: storedOrigin(row) };
      const kept = storedReceipts(row);
      if (withTexts && textBytes <= maxPageTextBytes) {
        const receipts = shownReceipts(entry, kept, check);
        textBytes += Buffer.byteLength(JSON.stringify(receipts));
        if (textBytes <= maxPageTextBytes) return { ...known, receipts };
      }
      return { ...known, receipts: shownReceipts(entry, kept), ...(withTexts ? { textsLeftOut: true } : {}) };
    };
    return {
      kind: "list", ...state,
      entries: page.map(listed),
      nextOffset: rows.length > pageSize ? Number(page.at(-1)?.sequence) : null,
    };
  });
}

function entryProblem(entry: OverrideEntry): Refusal | undefined {
  const problem = v2EntryProblem(entry);
  if (problem === "has a card that does not match its fields") return refusal("digest-mismatch", "Ruling card does not match");
  if (problem) return refusal("invalid", `Ruling ${problem}`);
  if (Buffer.byteLength(JSON.stringify(entry)) > maxEntryBytes) return refusal("too-large", "Ruling exceeds 16 KiB");
  return undefined;
}

function isActive(entry: OverrideEntry, now: number): boolean {
  return !isClosed(entry) && (entry.until === undefined || Date.parse(entry.until) > now);
}

function exactRow(db: DatabaseSync, id: string, setAt: string): Row | undefined {
  return db.prepare("SELECT * FROM rulings WHERE id = ? AND set_at = ?").get(id, setAt);
}

function activeRow(db: DatabaseSync, id: string, now: number): Row | undefined {
  return db.prepare(`SELECT * FROM rulings WHERE id = ? AND ${activeAt}`).get(id, now);
}

function openCount(db: DatabaseSync, now: number): number {
  return Number(db.prepare(`SELECT count(*) AS total FROM rulings WHERE ${activeAt}`).get(now)?.total);
}

function insert(db: DatabaseSync, entry: OverrideEntry, actor: Actor, now: number, receipts?: RulingReceipts, forceClosed = false): void {
  const active = !forceClosed && isActive(entry, now);
  if (active) {
    // Keep replaced generations ended even if the host clock steps back.
    db.prepare("UPDATE rulings SET closed = 1 WHERE id = ? AND closed = 0 AND expires_at <= ?").run(entry.id, now);
  }
  const closed = forceClosed || isClosed(entry) || (!active &&
    db.prepare("SELECT 1 FROM rulings WHERE id = ? AND closed = 0").get(entry.id) !== undefined);
  const record = JSON.stringify(entry);
  db.prepare(`
    INSERT INTO rulings (id, set_at, expires_at, closed, original, record, machine, owner, received_at, receipts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(entry.id, entry.setAt, entry.until === undefined ? null : Date.parse(entry.until),
    Number(closed), record, record, actor.machine, actor.owner, actor.receivedAt, receipts === undefined ? null : JSON.stringify(receipts));
}

type EntryWrite = Omit<EntryResult, "revision">;
type ImportWrite = Omit<ImportResult, "revision" | "storeId">;

function entryWrite(
  entry: OverrideEntry, { machine, receivedAt }: EntryResult["origin"], changed: boolean, receipts: RulingReceipts, notes: string[] = [],
): EntryWrite {
  return { kind: "entry", entry, origin: { machine, receivedAt }, changed, receipts: shownReceipts(entry, receipts),
    ...(notes.length === 0 ? {} : { notes }) };
}

const unchangedSourceNote = "Nothing changed. This source was not checked, the stored result stays";

type Add = Extract<Mutation, { action: "add" }>;

function addReceipts(
  check: CheckWords, entry: OverrideEntry, rawSource: Add["rawSource"], confirmedSource: Add["confirmedSource"],
): RulingReceipts | Refusal {
  const raw = foundReceipt(check, rawSource, spokenWords(entry), "The words behind the rule");
  if ("refused" in raw) return refusal("invalid", raw.refused);
  const confirmed = foundReceipt(check, confirmedSource, entry.confirmed?.words, "The yes to the card");
  if ("refused" in confirmed) return refusal("invalid", confirmed.refused);
  return { raw: raw.kept, confirmed: confirmed.kept };
}

function add(db: DatabaseSync, { entry, rawSource, confirmedSource }: Add, actor: Actor, now: number, check: CheckWords): EntryWrite | Refusal {
  if (entry.legacy || isClosed(entry)) return refusal("invalid", "Add requires a new confirmed ruling");
  const problem = entryProblem(entry);
  if (problem) return problem;
  if (entry.confirmed?.card !== cardDigest(entry)) return refusal("digest-mismatch", "Ruling requires a matching v2 card");

  const active = activeRow(db, entry.id, now);
  if (active) {
    const existing = storedEntry(active);
    return existing.confirmed?.card === entry.confirmed.card
      ? entryWrite(existing, storedOrigin(active), false, storedReceipts(active),
        rawSource !== undefined || confirmedSource !== undefined ? [unchangedSourceNote] : [])
      : refusal("conflict", "An active ruling already uses this id");
  }
  if (Math.abs(Date.parse(entry.setAt) - now) > maxClockSkewMs) return refusal("clock-skew", "Ruling setAt differs from host time by more than five minutes");
  if (!isActive(entry, now) || (entry.until !== undefined && Date.parse(entry.until) - now > horizonMs)) {
    return refusal("invalid", "Ruling expiry must be in the next 14 days");
  }
  if (exactRow(db, entry.id, entry.setAt)) return refusal("conflict", "A ruling already uses this id and setAt");
  if (openCount(db, now) >= maxOpen) return refusal("too-large", "Active ruling limit reached");
  const receipts = addReceipts(check, entry, rawSource, confirmedSource);
  if ("kind" in receipts) return receipts;
  insert(db, entry, actor, now, receipts);
  return entryWrite(entry, actor, true, receipts);
}

function importEntries(db: DatabaseSync, entries: OverrideEntry[], actor: Actor, now: number): ImportWrite | Refusal {
  let imported = 0;
  let unchanged = 0;
  const conflicts = new Set<string>();
  for (const entry of entries) {
    const problem = entryProblem(entry);
    if (problem) return problem;
    const existing = exactRow(db, entry.id, entry.setAt);
    if (existing && isDeepStrictEqual(JSON.parse(String(existing.original)), JSON.parse(JSON.stringify(entry)))) {
      unchanged++;
      continue;
    }
    if (isActive(entry, now)) {
      return refusal("invalid", "Import cannot bring an active ruling into force without a found receipt. Use add instead.");
    }
    if (existing) {
      conflicts.add(entry.id);
      continue;
    }
    // Historical imports stay ended even if the host clock later steps back.
    insert(db, entry, actor, now, undefined, true);
    imported++;
  }
  if (conflicts.size > 0) {
    const ids = [...conflicts].join(", ");
    return refusal("conflict", `Import conflicts (${conflicts.size}): ${ids.length <= 240 ? ids : ids.slice(0, 237) + "..."}`);
  }
  return { kind: "import", imported, unchanged };
}

type Edit = Extract<Mutation, { action: "clear" | "retire" | "scope" }>;

function editRow(db: DatabaseSync, operation: Edit, now: number): Row | undefined {
  if (operation.action === "clear") {
    return db.prepare(`
      SELECT * FROM rulings WHERE id = ? AND set_at = ?
        AND (closed = 0 OR json_extract(record, '$.clearedAt') IS NOT NULL
          OR json_extract(record, '$.retired') IS NOT NULL)
    `).get(operation.id, operation.setAt);
  }
  if (operation.action === "scope") return activeRow(db, operation.id, now);

  const { words, at, session } = operation.retired;
  return db.prepare(`
    SELECT * FROM rulings WHERE id = ?
      AND json_extract(record, '$.retired.words') = ?
      AND json_extract(record, '$.retired.at') = ?
      AND json_extract(record, '$.retired.session') = ?
    ORDER BY sequence DESC LIMIT 1
  `).get(operation.id, words, at, session) ?? activeRow(db, operation.id, now)
    ?? db.prepare("SELECT * FROM rulings WHERE id = ? ORDER BY sequence DESC LIMIT 1").get(operation.id);
}

/** Returns undefined when the entry already has the scope. */
function rescope(entry: OverrideEntry, { scope, confirmed }: Extract<Edit, { action: "scope" }>): OverrideEntry | Refusal | undefined {
  const same = isDeepStrictEqual(entry.scope, scope);
  if (entry.legacy) {
    if (confirmed) return refusal("invalid", "Legacy rulings take no confirmation");
    return same ? undefined : { ...entry, scope };
  }
  if (!confirmed) return refusal("invalid", "Scope change needs a confirmation");
  // An unkept confirmation could be replayed after a later change and undo it.
  if (same) return isDeepStrictEqual(entry.confirmed, confirmed) ? undefined : refusal("conflict", "Ruling already has this scope");
  const earlier = entry.earlierScopes ?? [];
  // A replayed old request must not undo a later change.
  if (earlier.some(item => isDeepStrictEqual(item.confirmed, confirmed))) return refusal("conflict", "Confirmation already used");
  return { ...entry, scope, confirmed, earlierScopes: [...earlier, {
    ...(entry.scope === undefined ? {} : { scope: entry.scope }), confirmed: entry.confirmed as NonNullable<OverrideEntry["confirmed"]>,
  }] };
}

function clearReceipts(
  entry: OverrideEntry, receipts: RulingReceipts, operation: Extract<Edit, { action: "clear" }>, check: CheckWords, workClosed: WorkClosed,
): RulingReceipts | Refusal {
  if (operation.source === undefined && operation.words === undefined) {
    if (entry.kind === "work-bound" && entry.work !== undefined && entry.work.length > 0) {
      if (workClosed(entry.work)) return receipts;
      return refusal("invalid", `The words that end it: work is not read as closed, and no receipt was given. ${RECEIPT_WAYS}`);
    }
  }
  const ended = foundReceipt(check, operation.source, operation.words, "The words that end it");
  if ("refused" in ended) return refusal("invalid", ended.refused);
  // The entry has no place for the words of a clear, so they stand here.
  return { ...receipts, ended: { ...ended.kept, words: ended.words } };
}

/** The receipts after the edit. An earlier yes takes its receipt with it into the history. */
function editedReceipts(
  entry: OverrideEntry, receipts: RulingReceipts, operation: Edit, check: CheckWords, workClosed: WorkClosed,
): RulingReceipts | Refusal {
  if (operation.action === "retire") {
    const ended = foundReceipt(check, operation.source, operation.retired.words, "The words that end it");
    return "refused" in ended ? refusal("invalid", ended.refused) : { ...receipts, ended: ended.kept };
  }
  if (operation.action === "clear") return clearReceipts(entry, receipts, operation, check, workClosed);
  if (entry.legacy) return receipts;
  const confirmed = foundReceipt(check, operation.source, operation.confirmed?.words, "The yes to the card");
  if ("refused" in confirmed) return refusal("invalid", confirmed.refused);
  const earlier = (entry.earlierScopes ?? []).map((_, index) => receipts.earlier?.[index] ?? NOT_CHECKED);
  const { confirmed: before, ...rest } = receipts;
  return { ...rest, confirmed: confirmed.kept, earlier: [...earlier, before ?? NOT_CHECKED] };
}

function edit(db: DatabaseSync, operation: Edit, actor: Actor, now: number, check: CheckWords, workClosed: WorkClosed): EntryWrite | Refusal {
  const row = editRow(db, operation, now);
  if (!row) return refusal("not-found", "No matching ruling");
  const entry = storedEntry(row);
  const unchanged = () => entryWrite(entry, storedOrigin(row), false, storedReceipts(row),
    operation.source === undefined ? [] : [unchangedSourceNote]);
  let updated: OverrideEntry;
  switch (operation.action) {
    case "clear":
      if (entry.kind === "standing") return refusal("invalid", "Standing rulings require retire");
      if (entry.clearedAt !== undefined) return unchanged();
      updated = { ...entry, clearedAt: operation.clearedAt, clearedReason: operation.clearedReason };
      break;
    case "retire":
      if (entry.kind !== "standing") return refusal("invalid", "Only standing rulings can be retired");
      if (entry.retired !== undefined) return unchanged();
      updated = { ...entry, retired: operation.retired };
      break;
    case "scope": {
      const rescoped = rescope(entry, operation);
      if (rescoped === undefined) return unchanged();
      if (rescoped.kind === "error") return rescoped;
      updated = rescoped;
      break;
    }
  }
  if (!isActive(entry, now)) return refusal("not-found", "No active ruling");
  const problem = entryProblem(updated);
  if (problem) return problem;
  const receipts = editedReceipts(entry, storedReceipts(row), operation, check, workClosed);
  if ("kind" in receipts) return receipts;
  db.prepare("UPDATE rulings SET closed = ?, record = ?, machine = ?, owner = ?, received_at = ?, receipts = ? WHERE sequence = ?")
    .run(Number(isClosed(updated)), JSON.stringify(updated), actor.machine, actor.owner, actor.receivedAt, JSON.stringify(receipts),
      Number(row.sequence));
  return entryWrite(updated, actor, true, receipts);
}

function pendingWorkForClear(
  db: DatabaseSync, operation: Extract<Mutation, { action: "clear" }>, receivedAt: string,
): readonly string[] | undefined {
  if (operation.source !== undefined || operation.words !== undefined) return undefined;
  const now = receiveTime(receivedAt);
  const row = editRow(db, operation, now);
  if (!row) return undefined;
  const entry = storedEntry(row);
  if (entry.kind !== "work-bound" || entry.clearedAt !== undefined || !isActive(entry, now) || !entry.work?.length) return undefined;
  return entry.work;
}

function applyMutation(
  db: DatabaseSync, operation: Mutation, actor: Actor, check: CheckWords, workClosed: WorkClosed,
): Exclude<Result, ListResult> {
  const now = receiveTime(actor.receivedAt);
  return transaction(db, "BEGIN IMMEDIATE", () => {
    const state = revisionOf(db);
    const write = operation.action === "add" ? add(db, operation, actor, now, check)
      : operation.action === "import" ? importEntries(db, operation.entries, actor, now)
        : edit(db, operation, actor, now, check, workClosed);
    if (write.kind === "error") return write;
    const changed = write.kind === "entry" ? write.changed : write.imported > 0;
    const revision = changed ? state.revision + 1 : state.revision;
    if (changed) {
      db.prepare("UPDATE ruling_store SET revision = ? WHERE singleton = 1").run(revision);
    }
    return write.kind === "entry" ? { ...write, revision } : { ...write, storeId: state.storeId, revision };
  }, result => result.kind !== "error");
}

/** Without a check, every source reads as "not checked", so writes that need a found receipt are refused. */
export function openOperatorRulings(
  statePath: string, check: CheckWords = () => NOT_CHECKED, workClosed: WorkClosed = () => false,
) {
  const db = openRulingsDatabase(`${statePath}.operator-rulings`);
  return {
    list: (includeEnded: boolean, receivedAt: string, cursor?: ListOperation["cursor"], withTexts?: boolean) =>
      listPage(db, { includeEnded, cursor, withTexts }, receivedAt, check),
    pendingWorkForClear: (operation: Extract<Mutation, { action: "clear" }>, receivedAt: string) =>
      pendingWorkForClear(db, operation, receivedAt),
    mutate: (operation: Mutation, actor: Actor, closedWork: WorkClosed = workClosed) =>
      applyMutation(db, operation, actor, check, closedWork),
    close: () => db.close(),
  };
}
