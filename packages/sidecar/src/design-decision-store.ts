import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  comparedQuote, DESIGN_DECISION_KEEP, DESIGN_DECISION_MAX_TICKETS, type DesignDecisionDraft, type DesignDecisionLinks, type DesignDecisionReceipt,
  type ReceiptCheck, type StoredDesignDecision,
} from "@cairn/contract";
import { askTransaction } from "./ask-transaction.ts";

/** The result of a receipt's check, and the end of an entry, stand beside the entry. */
export const DESIGN_DECISIONS_SCHEMA = "CREATE TABLE IF NOT EXISTS design_decisions (id TEXT PRIMARY KEY, record TEXT NOT NULL);" +
  "CREATE TABLE IF NOT EXISTS design_decision_checks (id TEXT PRIMARY KEY, result TEXT NOT NULL, checked_at TEXT NOT NULL);";

const DAY_MS = 86_400_000;

export type CheckedDesignDecision = Readonly<{
  entry: StoredDesignDecision; check: ReceiptCheck & Readonly<{ at?: string | undefined }>; links?: DesignDecisionLinks | undefined;
}>;
type DesignDecisionsInForce = Readonly<{ kind: "read"; decisions: CheckedDesignDecision[] } | { kind: "unreadable" }>;

const SELECT = "SELECT e.record, c.result, c.checked_at, r.id AS replaces, json_extract(r.record, '$.askId') AS question " +
  "FROM design_decisions e LEFT JOIN design_decision_checks c ON c.id = e.id " +
  "LEFT JOIN design_decision_endings r ON json_extract(r.record, '$.replacedBy') = e.id";

function checked(row: Record<string, unknown>): CheckedDesignDecision {
  return {
    entry: JSON.parse(String(row.record)) as StoredDesignDecision,
    check: row.result === null ? { result: "not-checked" } : { ...JSON.parse(row.result as string) as ReceiptCheck, at: row.checked_at as string },
    ...(row.replaces === null ? {} : { links: { replaces: row.replaces as string, question: row.question as string } }),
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

export const sameWords = (words: string) => comparedQuote(words) || words.trim().replace(/\s+/gu, " ").toLowerCase();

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
  | { kind: "ended"; at: string }
>;

/** `machine` is only what the agent typed, and receipts without an ID are never the same. */
const sameReceipt = (one: DesignDecisionReceipt, other: DesignDecisionReceipt) =>
  one.kind !== "none" && other.kind === one.kind && other.id === one.id;

/** Why an ended entry that says the same keeps these words out. Only new words, said later, start a decision again. */
function endedRepeat(db: DatabaseSync, matches: readonly CheckedDesignDecision[], draft: DesignDecisionDraft): Added | undefined {
  for (const { entry } of matches) {
    const ending = endingOf(db, entry.id)!;
    if (ending.replacedBy !== undefined) return { kind: "replaced", id: entry.id, by: ending.replacedBy };
    if (Date.parse(draft.saidAt) <= Date.parse(ending.at) || sameReceipt(entry.receipt, draft.receipt)) return { kind: "ended", at: ending.at };
  }
  return undefined;
}

export function saveReceiptCheck(db: DatabaseSync, id: string, check: ReceiptCheck, now: Date): CheckedDesignDecision["check"] {
  const { result, how, reason } = check;
  db.prepare("INSERT OR REPLACE INTO design_decision_checks (id, result, checked_at) VALUES (?, ?, ?)")
    .run(id, JSON.stringify({ result, how, reason }), now.toISOString());
  return { ...check, at: now.toISOString() };
}

/** An answer can hold a chosen option and no typed word, such as only a thumb. */
export const checkedWords = ({ words, chose }: StoredDesignDecision) => chose !== undefined && comparedQuote(words) === "" ? chose : words;

/** Entry and result are saved together, unless an entry already records these words. */
export function addDesignDecision(db: DatabaseSync, draft: DesignDecisionDraft, writer: Writer, different: boolean,
  check: ReceiptCheck, now: Date): Added {
  return askTransaction(db, () => {
    const save = (): Added => {
      const entry: StoredDesignDecision = { id: randomUUID(), ...draft, ...writer, writtenAt: now.toISOString() };
      db.prepare("INSERT INTO design_decisions (id, record) VALUES (?, ?)").run(entry.id, JSON.stringify(entry));
      return { kind: "saved", decision: { entry, check: saveReceiptCheck(db, entry.id, check, now) } };
    };
    // Another decision can have the same words, but one answer saves one entry.
    const answered = draft.receipt.kind === "ask" ? savedByAnswer(db, draft.receipt.id) : undefined;
    if (answered !== undefined) {
      if (endingOf(db, answered.entry.id) === undefined) return { kind: "same", decision: answered };
      return endedRepeat(db, [answered], draft) ?? save();
    }
    const words = sameWords(draft.words);
    const covers = sameWords(draft.covers);
    const sameCovers = ({ entry }: CheckedDesignDecision) => sameWords(entry.covers) === covers;
    const byCovers = (rows: readonly CheckedDesignDecision[]) => [...rows].sort((one, other) => Number(sameCovers(other)) - Number(sameCovers(one)));
    const sameText = allOf(db).filter(({ entry }) => sameWords(entry.words) === words);
    const active = different ? [] : byCovers(sameText.filter(({ entry }) =>
      endingOf(db, entry.id) === undefined && (Math.abs(Date.parse(entry.saidAt) - Date.parse(draft.saidAt)) <= DAY_MS || sameReceipt(entry.receipt, draft.receipt))));
    if (active[0] !== undefined) return { kind: "same", decision: active[0] };
    const ended = byCovers(sameText.filter((row) =>
      endingOf(db, row.entry.id) !== undefined && (!different || sameReceipt(row.entry.receipt, draft.receipt) || sameCovers(row))));
    return endedRepeat(db, ended, draft) ?? save();
  });
}

/** An entry without a found receipt takes a new source; its words stay. */
export function replaceReceipt(db: DatabaseSync, decision: CheckedDesignDecision, receipt: DesignDecisionDraft["receipt"],
  check: ReceiptCheck, now: Date): CheckedDesignDecision {
  return askTransaction(db, () => {
    const { entry } = decision;
    // Read again here: the entry may have ended, or found its receipt, since the caller read it.
    const current = entryOf(db, entry.id) ?? decision;
    if (endingOf(db, entry.id) !== undefined || current.check.result === "found") return current;
    const changed = { ...current.entry, receipt };
    db.prepare("UPDATE design_decisions SET record = ? WHERE id = ?").run(JSON.stringify(changed), entry.id);
    return { ...current, entry: changed, check: saveReceiptCheck(db, entry.id, check, now) };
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
    return { ...before, entry };
  });
}
