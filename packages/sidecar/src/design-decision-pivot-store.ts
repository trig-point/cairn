import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { comparedQuote, DESIGN_DECISION_KEEP, type DesignDecisionPivot, type DesignDecisionSummary, type StoredDesignDecision } from "@cairn/contract";
import { answeredCheck } from "./answer-words.ts";
import { allOf, checkedWords, endingOf, entryOf, saveReceiptCheck, type Ending } from "./design-decision-store.ts";

/** Questions about an entry, and what ended entries. Both stand beside the entries, whose words never change. */
export const DESIGN_DECISION_PIVOTS_SCHEMA = "CREATE TABLE IF NOT EXISTS design_decision_pivots (ask_id TEXT PRIMARY KEY, decision_id TEXT NOT NULL, record TEXT NOT NULL);" +
  "CREATE TABLE IF NOT EXISTS design_decision_endings (id TEXT PRIMARY KEY, record TEXT NOT NULL);";

/** A question as the host keeps it beside the entry it may end. `saved` is the entry that replaced it. */
type PivotRecord = Readonly<{
  pivot: DesignDecisionPivot; proposal: string; writer: Readonly<{ writtenBy?: string | undefined; node: string }>;
  answer?: Readonly<{ choice: string; words: string; at: string; saved?: string | undefined }> | undefined;
}>;

function pivotOf(db: DatabaseSync, askId: string): PivotRecord | undefined {
  const record = db.prepare("SELECT record FROM design_decision_pivots WHERE ask_id = ?").get(askId)?.record;
  return record === undefined ? undefined : JSON.parse(String(record)) as PivotRecord;
}

function pivotsOf(db: DatabaseSync, decisionId: string) {
  const rows = db.prepare("SELECT p.ask_id, p.record, json_extract(a.record, '$.status') AS status FROM design_decision_pivots p " +
    "JOIN asks a ON a.id = p.ask_id WHERE p.decision_id = ? ORDER BY p.rowid").all(decisionId);
  return rows.map((row) => ({ askId: String(row.ask_id), status: String(row.status), ...JSON.parse(String(row.record)) as PivotRecord }));
}

export type PivotStanding = Readonly<
  | { kind: "not-found" }
  | { kind: "ended"; replacedBy?: string | undefined }
  | { kind: "other-open"; askId: string }
  /** The same pivot was sent before; `answer` is absent while its question is open. */
  | { kind: "repeat"; askId: string; answer?: PivotRecord["answer"]; endedSince?: Ending | undefined }
  | { kind: "free"; entry: StoredDesignDecision }
>;

/** Whether a question may be asked about this entry. A withdrawn question frees it. */
export function pivotStanding(db: DatabaseSync, pivot: DesignDecisionPivot): PivotStanding {
  const found = entryOf(db, pivot.decisionId);
  if (found === undefined) return { kind: "not-found" };
  const same = JSON.stringify(pivot);
  const asked = pivotsOf(db, pivot.decisionId).filter(({ status }) => status !== "withdrawn");
  const repeat = asked.findLast((earlier) => JSON.stringify(earlier.pivot) === same);
  const ending = endingOf(db, pivot.decisionId);
  if (repeat !== undefined) {
    return { kind: "repeat", askId: repeat.askId, answer: repeat.answer, endedSince: ending?.askId === repeat.askId ? undefined : ending };
  }
  if (ending !== undefined) return { kind: "ended", replacedBy: ending.replacedBy };
  const open = asked.find(({ status }) => status === "open");
  return open === undefined ? { kind: "free", entry: found.entry } : { kind: "other-open", askId: open.askId };
}

export function tiePivot(db: DatabaseSync, askId: string, record: Omit<PivotRecord, "answer">): void {
  db.prepare("INSERT INTO design_decision_pivots (ask_id, decision_id, record) VALUES (?, ?, ?)")
    .run(askId, record.pivot.decisionId, JSON.stringify(record));
}

/** Why the answer to this question cannot be saved. */
export function pivotAnswerProblem(db: DatabaseSync, askId: string): string | undefined {
  const record = pivotOf(db, askId);
  if (record === undefined) return "This question has no design decision";
  return endingOf(db, record.pivot.decisionId) === undefined ? undefined : "This design decision has already ended";
}

/** Writes what the operator's answer does, inside the transaction that saves the answer, and says what was saved. */
export function applyPivotAnswer(db: DatabaseSync, askId: string, answer: Readonly<{ choice: string; words: string; at: string }>,
  source: Readonly<{ question: string; answer: string }>): string {
  const record = pivotOf(db, askId)!;
  const { decisionId, change } = record.pivot;
  const keep = answer.choice === DESIGN_DECISION_KEEP;
  const entry: StoredDesignDecision | undefined = keep || change === undefined ? undefined : {
    id: randomUUID(), words: answer.words, saidAt: answer.at, ...change, receipt: { kind: "ask", id: askId },
    chose: answer.choice, proposal: record.proposal, ...record.writer, writtenAt: answer.at,
  };
  db.prepare("UPDATE design_decision_pivots SET record = ? WHERE ask_id = ?")
    .run(JSON.stringify({ ...record, answer: { ...answer, saved: entry?.id } }), askId);
  const unsaved = comparedQuote(answer.words) === "" ? "" : " The typed words are not an entry yet.";
  if (keep) return `Design decision ${decisionId} stays in force.${unsaved === "" ? " Nothing to add." : unsaved}`;
  if (entry !== undefined) {
    db.prepare("INSERT INTO design_decisions (id, record) VALUES (?, ?)").run(entry.id, JSON.stringify(entry));
    saveReceiptCheck(db, entry.id, answeredCheck(checkedWords(entry), { ...source, option: answer.choice }), new Date(answer.at));
  }
  const ending: Ending = { at: answer.at, askId, replacedBy: entry?.id };
  db.prepare("INSERT INTO design_decision_endings (id, record) VALUES (?, ?)").run(decisionId, JSON.stringify(ending));
  if (entry !== undefined) return `Design decision ${decisionId} ended. Saved as ${entry.id}: do not add this answer as another entry.`;
  return `Design decision ${decisionId} ended.${unsaved}`;
}

/** The entries for the operator's list: in force first, then the ended ones if they are asked for. */
export function listDesignDecisionSummaries(db: DatabaseSync, ended: boolean): DesignDecisionSummary[] {
  const summaries = allOf(db).map(({ entry: { id, words, chose, proposal, saidAt, tickets, writtenBy, node }, check, links }) => {
    const ending = endingOf(db, id);
    return { id, words, chose, proposal, how: check.how, saidAt, tickets: [...tickets], writtenBy, node, ...links,
      openAsk: pivotsOf(db, id).find(({ status }) => status === "open")?.askId,
      ended: ending && { at: ending.at, question: ending.askId, replacedBy: ending.replacedBy } };
  });
  return [...summaries.filter((summary) => summary.ended === undefined), ...ended ? summaries.filter((summary) => summary.ended !== undefined) : []];
}
