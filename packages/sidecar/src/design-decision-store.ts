import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  DESIGN_DECISION_KEEP, DESIGN_DECISION_MAX_TICKETS, type DesignDecisionCheck, type DesignDecisionDraft, type StoredDesignDecision,
} from "@cairn/contract";
import { askTransaction } from "./ask-transaction.ts";

/** The result of a receipt's check, and the end of an entry, stand beside the entry, which never changes. */
export const DESIGN_DECISIONS_SCHEMA = "CREATE TABLE IF NOT EXISTS design_decisions (id TEXT PRIMARY KEY, record TEXT NOT NULL);" +
  "CREATE TABLE IF NOT EXISTS design_decision_checks (id TEXT PRIMARY KEY, result TEXT NOT NULL, checked_at TEXT NOT NULL);";

const DAY_MS = 86_400_000;

export type CheckedDesignDecision = Readonly<{ entry: StoredDesignDecision; check: Readonly<{ result: DesignDecisionCheck; at?: string | undefined }> }>;
type DesignDecisionsInForce = Readonly<{ kind: "read"; decisions: CheckedDesignDecision[] } | { kind: "unreadable" }>;

const SELECT = "SELECT e.record, c.result, c.checked_at FROM design_decisions e LEFT JOIN design_decision_checks c ON c.id = e.id";

function checked(row: Record<string, unknown>): CheckedDesignDecision {
  return {
    entry: JSON.parse(String(row.record)) as StoredDesignDecision,
    check: row.result === null ? { result: "not-checked" } : { result: row.result as DesignDecisionCheck, at: row.checked_at as string },
  };
}

export type Ending = Readonly<{ at: string; askId: string; replacedBy?: string | undefined }>;
type Writer = Readonly<{ writtenBy?: string | undefined; node: string }>;

export const allOf = (db: DatabaseSync) => db.prepare(`${SELECT} ORDER BY e.rowid`).all().map(checked);

export function entryOf(db: DatabaseSync, id: string): CheckedDesignDecision | undefined {
  const row = db.prepare(`${SELECT} WHERE e.id = ?`).get(id);
  return row === undefined ? undefined : checked(row);
}

export function endingOf(db: DatabaseSync, id: string): Ending | undefined {
  const record = db.prepare("SELECT record FROM design_decision_endings WHERE id = ?").get(id)?.record;
  return record === undefined ? undefined : JSON.parse(String(record)) as Ending;
}

const inForce = (db: DatabaseSync) => allOf(db).filter(({ entry }) => endingOf(db, entry.id) === undefined);

/** Every entry in force, oldest first, from this computer alone. A stop may rest only on a "found" receipt. */
export function readDesignDecisionsInForce(database: () => DatabaseSync | undefined, onError: (error: unknown) => void): DesignDecisionsInForce {
  try {
    const db = database();
    return db === undefined ? { kind: "unreadable" } : { kind: "read", decisions: inForce(db) };
  } catch (error) {
    onError(error);
    return { kind: "unreadable" };
  }
}

const sameWords = (words: string) => words.trim().replace(/\s+/gu, " ").toLowerCase();

/** The entry that an answered question left in force, which the same answer added again gives back. Words typed with "Keep it" are in none. */
function savedByAnswer(db: DatabaseSync, askId: string): CheckedDesignDecision | undefined {
  const row = db.prepare("SELECT decision_id, json_extract(record, '$.answer.choice') AS choice, json_extract(record, '$.answer.saved') AS saved, " +
    "json_extract(record, '$.answer.words') AS words " +
    "FROM design_decision_pivots WHERE ask_id = ?").get(askId);
  const kept = row?.words === "" ? row.decision_id : undefined;
  const id = row?.choice === DESIGN_DECISION_KEEP ? kept : row?.saved;
  return typeof id === "string" ? entryOf(db, id) : undefined;
}

type Added = Readonly<
  | { kind: "saved" | "same"; decision: CheckedDesignDecision }
  | { kind: "replaced"; id: string; by: string }
>;

export function addDesignDecision(db: DatabaseSync, draft: DesignDecisionDraft, writer: Writer, different: boolean, now: Date): Added {
  return askTransaction(db, () => {
    const words = sameWords(draft.words);
    const said = different ? [] : allOf(db).filter(({ entry }) =>
      sameWords(entry.words) === words && Math.abs(Date.parse(entry.saidAt) - Date.parse(draft.saidAt)) <= DAY_MS);
    const answered = different || draft.receipt.kind !== "ask" ? undefined : savedByAnswer(db, draft.receipt.id);
    const matches = answered === undefined ? said : [answered];
    const repeat = matches.find(({ entry }) => endingOf(db, entry.id) === undefined);
    if (repeat !== undefined) return { kind: "same", decision: repeat };
    // Words said after an entry ended with nothing in its place are a new decision.
    for (const { entry } of matches) {
      const by = endingOf(db, entry.id)?.replacedBy;
      if (by !== undefined) return { kind: "replaced", id: entry.id, by };
    }
    const entry: StoredDesignDecision = { id: randomUUID(), ...draft, ...writer, writtenAt: now.toISOString() };
    db.prepare("INSERT INTO design_decisions (id, record) VALUES (?, ?)").run(entry.id, JSON.stringify(entry));
    return { kind: "saved", decision: { entry, check: { result: "not-checked" } } };
  });
}

export function addDesignDecisionTickets(db: DatabaseSync, id: string, keys: readonly string[]): CheckedDesignDecision | "not-found" | "ended" | "too-many" {
  return askTransaction(db, () => {
    const before = entryOf(db, id);
    if (before === undefined) return "not-found";
    if (endingOf(db, id) !== undefined) return "ended";
    const tickets = [...new Set([...before.entry.tickets, ...keys])];
    if (tickets.length > DESIGN_DECISION_MAX_TICKETS) return "too-many";
    const entry = { ...before.entry, tickets };
    if (tickets.length > before.entry.tickets.length) db.prepare("UPDATE design_decisions SET record = ? WHERE id = ?").run(JSON.stringify(entry), id);
    return { entry, check: before.check };
  });
}
