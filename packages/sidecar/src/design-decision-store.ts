import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { DESIGN_DECISION_MAX_TICKETS, type DesignDecisionCheck, type DesignDecisionDraft, type StoredDesignDecision } from "@cairn/contract";
import { askTransaction } from "./ask-transaction.ts";

/** The result of a receipt's check stands beside the entry, which never changes. */
export const DESIGN_DECISIONS_SCHEMA = "CREATE TABLE IF NOT EXISTS design_decisions (id TEXT PRIMARY KEY, record TEXT NOT NULL);" +
  "CREATE TABLE IF NOT EXISTS design_decision_checks (id TEXT PRIMARY KEY, result TEXT NOT NULL, checked_at TEXT NOT NULL);";

const DAY_MS = 86_400_000;

export type CheckedDesignDecision = Readonly<{ entry: StoredDesignDecision; check: Readonly<{ result: DesignDecisionCheck; at?: string | undefined }> }>;
export type DesignDecisionsInForce = Readonly<{ kind: "read"; decisions: CheckedDesignDecision[] } | { kind: "unreadable" }>;

const SELECT = "SELECT e.record, c.result, c.checked_at FROM design_decisions e LEFT JOIN design_decision_checks c ON c.id = e.id";

function checked(row: Record<string, unknown>): CheckedDesignDecision {
  return {
    entry: JSON.parse(String(row.record)) as StoredDesignDecision,
    check: row.result === null ? { result: "not-checked" } : { result: String(row.result) as DesignDecisionCheck, at: String(row.checked_at) },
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

const sameWords = (words: string) => words.trim().replace(/\s+/gu, " ").toLowerCase();

export function addDesignDecision(db: DatabaseSync, draft: DesignDecisionDraft, writer: Readonly<{ writtenBy: string | undefined; node: string }>,
  different: boolean, now: Date): Readonly<{ kind: "saved" | "same"; decision: CheckedDesignDecision }> {
  return askTransaction(db, () => {
    const words = sameWords(draft.words);
    const repeat = different ? undefined : allOf(db).find(({ entry }) =>
      sameWords(entry.words) === words && Math.abs(Date.parse(entry.saidAt) - Date.parse(draft.saidAt)) <= DAY_MS);
    if (repeat !== undefined) return { kind: "same", decision: repeat };
    const entry: StoredDesignDecision = { id: randomUUID(), ...draft, ...writer, writtenAt: now.toISOString() };
    db.prepare("INSERT INTO design_decisions (id, record) VALUES (?, ?)").run(entry.id, JSON.stringify(entry));
    return { kind: "saved", decision: { entry, check: { result: "not-checked" } } };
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
