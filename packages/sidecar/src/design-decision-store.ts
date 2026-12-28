import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { DESIGN_DECISION_MAX_TICKETS, type DesignDecisionDraft, type ReceiptCheck, type StoredDesignDecision } from "@cairn/contract";
import { askTransaction } from "./ask-transaction.ts";

/** The result of a receipt's check stands beside the entry. */
export const DESIGN_DECISIONS_SCHEMA = "CREATE TABLE IF NOT EXISTS design_decisions (id TEXT PRIMARY KEY, record TEXT NOT NULL);" +
  "CREATE TABLE IF NOT EXISTS design_decision_checks (id TEXT PRIMARY KEY, result TEXT NOT NULL, checked_at TEXT NOT NULL);";

const DAY_MS = 86_400_000;

export type CheckedDesignDecision = Readonly<{ entry: StoredDesignDecision; check: ReceiptCheck & Readonly<{ at?: string | undefined }> }>;
type DesignDecisionsInForce = Readonly<{ kind: "read"; decisions: CheckedDesignDecision[] } | { kind: "unreadable" }>;

const SELECT = "SELECT e.record, c.result, c.checked_at FROM design_decisions e LEFT JOIN design_decision_checks c ON c.id = e.id";

function checked(row: Record<string, unknown>): CheckedDesignDecision {
  return {
    entry: JSON.parse(String(row.record)) as StoredDesignDecision,
    check: row.result === null ? { result: "not-checked" } : { ...JSON.parse(row.result as string) as ReceiptCheck, at: row.checked_at as string },
  };
}

const allOf = (db: DatabaseSync) => db.prepare(`${SELECT} ORDER BY e.rowid`).all().map(checked);

/** Every entry in force, oldest first, from this computer alone. A stop may rest only on a "found" receipt. */
export function readDesignDecisionsInForce(database: () => DatabaseSync | undefined, onError: (error: unknown) => void): DesignDecisionsInForce {
  try {
    const db = database();
    return db === undefined ? { kind: "unreadable" } : { kind: "read", decisions: allOf(db) };
  } catch (error) {
    onError(error);
    return { kind: "unreadable" };
  }
}

export const sameWords = (words: string) => words.trim().replace(/\s+/gu, " ").toLowerCase();

/** The entry that already records these words, if any; one that also covers the same goes first. */
export function findDesignDecision(db: DatabaseSync, draft: DesignDecisionDraft): CheckedDesignDecision | undefined {
  const words = sameWords(draft.words);
  const said = allOf(db).filter(({ entry }) => sameWords(entry.words) === words && Math.abs(Date.parse(entry.saidAt) - Date.parse(draft.saidAt)) <= DAY_MS);
  const covers = sameWords(draft.covers);
  return said.find(({ entry }) => sameWords(entry.covers) === covers) ?? said[0];
}

export function saveReceiptCheck(db: DatabaseSync, id: string, check: ReceiptCheck, now: Date): CheckedDesignDecision["check"] {
  const { result, how, reason } = check;
  db.prepare("INSERT OR REPLACE INTO design_decision_checks (id, result, checked_at) VALUES (?, ?, ?)")
    .run(id, JSON.stringify({ result, how, reason }), now.toISOString());
  return { ...check, at: now.toISOString() };
}

/** Entry and result are saved together. */
export function addDesignDecision(db: DatabaseSync, draft: DesignDecisionDraft, writer: Readonly<{ writtenBy: string | undefined; node: string }>,
  check: ReceiptCheck, now: Date): CheckedDesignDecision {
  return askTransaction(db, () => {
    const entry: StoredDesignDecision = { id: randomUUID(), ...draft, ...writer, writtenAt: now.toISOString() };
    db.prepare("INSERT INTO design_decisions (id, record) VALUES (?, ?)").run(entry.id, JSON.stringify(entry));
    return { entry, check: saveReceiptCheck(db, entry.id, check, now) };
  });
}

/** An entry without a found receipt takes a new source; its words stay. */
export function replaceReceipt(db: DatabaseSync, { entry }: CheckedDesignDecision, receipt: DesignDecisionDraft["receipt"],
  check: ReceiptCheck, now: Date): CheckedDesignDecision {
  return askTransaction(db, () => {
    const changed = { ...entry, receipt };
    db.prepare("UPDATE design_decisions SET record = ? WHERE id = ?").run(JSON.stringify(changed), entry.id);
    return { entry: changed, check: saveReceiptCheck(db, entry.id, check, now) };
  });
}

export function addDesignDecisionTickets(db: DatabaseSync, id: string, keys: readonly string[]): CheckedDesignDecision | "not-found" | "too-many" {
  return askTransaction(db, () => {
    const row = db.prepare(`${SELECT} WHERE e.id = ?`).get(id);
    if (row === undefined) return "not-found";
    const before = checked(row);
    const tickets = [...new Set([...before.entry.tickets, ...keys])];
    if (tickets.length > DESIGN_DECISION_MAX_TICKETS) return "too-many";
    const entry = { ...before.entry, tickets };
    if (tickets.length > before.entry.tickets.length) db.prepare("UPDATE design_decisions SET record = ? WHERE id = ?").run(JSON.stringify(entry), id);
    return { entry, check: before.check };
  });
}
