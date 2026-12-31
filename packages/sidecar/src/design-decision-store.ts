import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  comparedQuote, DESIGN_DECISION_END, DESIGN_DECISION_KEEP, DESIGN_DECISION_MAX_TICKETS, quoteStandsIn,
  type DesignDecisionDraft, type DesignDecisionLinks, type DesignDecisionPivot, type DesignDecisionReceipt,
  DESIGN_DECISION_CHANGE, type ReceiptCheck, type StoredDesignDecision,
} from "@cairn/contract";
import { askTransaction } from "./ask-transaction.ts";

/** The result of a receipt's check, and the end of an entry, stand beside the entry. */
export const DESIGN_DECISIONS_SCHEMA = "CREATE TABLE IF NOT EXISTS design_decisions (id TEXT PRIMARY KEY, record TEXT NOT NULL);" +
  "CREATE TABLE IF NOT EXISTS design_decision_checks (id TEXT PRIMARY KEY, result TEXT NOT NULL, checked_at TEXT NOT NULL);";

const DAY_MS = 86_400_000;

export type CheckedDesignDecision = Readonly<{
  entry: StoredDesignDecision; check: ReceiptCheck & Readonly<{ at?: string | undefined }>; links?: DesignDecisionLinks | undefined;
  replacement?: string | undefined;
}>;
type DesignDecisionsInForce = Readonly<{ kind: "read"; decisions: CheckedDesignDecision[] } | { kind: "unreadable" }>;

const SELECT = "SELECT e.id, e.rowid AS written_order, e.record, c.result, c.checked_at, r.id AS replaces, json_extract(r.record, '$.askId') AS question " +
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

function inForce(db: DatabaseSync, order: "id" | "written"): CheckedDesignDecision[] {
  const rows = db.prepare(`SELECT live.*, p.record AS pivot FROM (
    ${SELECT} LEFT JOIN design_decision_endings ending ON ending.id = e.id
    WHERE ending.id IS NULL
  ) live LEFT JOIN design_decision_pivots p ON p.ask_id = live.question
  ORDER BY ${order === "id" ? "live.id" : "live.written_order"}`).all();
  return rows.map(row => {
    const decision = checked(row);
    const { entry, links } = decision;
    if (row.pivot === null || comparedQuote(entry.words) !== "" || entry.receipt.kind !== "ask" ||
        entry.receipt.id !== links?.question || entry.chose !== DESIGN_DECISION_CHANGE) return decision;
    const { answer, pivot, proposal } = JSON.parse(String(row.pivot)) as PivotRecord;
    if (answer?.saved !== entry.id || answer.choice !== entry.chose || comparedQuote(answer.words) !== "" ||
        pivot.decisionId !== links.replaces || pivot.change?.covers !== entry.covers ||
        pivot.change.proof !== entry.proof || proposal !== entry.proposal) return decision;
    return { ...decision, replacement: pivot.basis.kind === "evidence" ? pivot.basis.instead : pivot.basis.words };
  });
}

/** Every entry in force, by ID, from this computer alone. A stop may rest only on a "found" receipt. */
export function readDesignDecisionsInForce(database: () => DatabaseSync | undefined, onError: (error: unknown) => void,
  order: "id" | "written" = "id"): DesignDecisionsInForce {
  try {
    const db = database();
    return db === undefined ? { kind: "unreadable" } : { kind: "read", decisions: inForce(db, order) };
  } catch (error) {
    onError(error);
    return { kind: "unreadable" };
  }
}

export const sameWords = (words: string) => comparedQuote(words) || words.trim().replace(/\s+/gu, " ").toLowerCase();

export type Standing = Readonly<
  | { kind: "same"; decision: CheckedDesignDecision }
  | { kind: "replaced"; id: string; by: string; anotherDecision?: true | undefined }
  | { kind: "ended"; at: string; anotherDecision?: true | undefined }
>;
type Added = Readonly<{ kind: "saved"; decision: CheckedDesignDecision }> | Standing;

/** A question as the host keeps it beside the entry it may end. `saved` is the entry that replaced it. */
export type PivotRecord = Readonly<{
  pivot: DesignDecisionPivot; proposal: string; writer: Readonly<{ writtenBy?: string | undefined; node: string }>;
  answer?: Readonly<{ choice: string; words: string; at: string; saved?: string | undefined }> | undefined;
}>;

/** Pivots about an entry, and optionally the pivot that made it, each with its question's status. */
export function pivotsOf(db: DatabaseSync, decisionId: string, includeSaved = false) {
  const where = includeSaved ? "p.decision_id = ? OR json_extract(p.record, '$.answer.saved') = ?" : "p.decision_id = ?";
  const params = includeSaved ? [decisionId, decisionId] : [decisionId];
  const rows = db.prepare(
    `SELECT p.ask_id, p.record, json_extract(a.record, '$.status') AS status FROM design_decision_pivots p JOIN asks a ON a.id = p.ask_id WHERE ${where} ORDER BY p.rowid`,
  ).all(...params);
  return rows.map((row) => ({ askId: String(row.ask_id), status: String(row.status), ...JSON.parse(String(row.record)) as PivotRecord }));
}

type EntryScope = Readonly<{
  pivots: ReturnType<typeof pivotsOf>;
  questions: readonly DesignDecisionReceipt[];
  sources: readonly DesignDecisionReceipt[];
  passages: readonly string[];
}>;

/** `machine` is only what the agent typed, and receipts without an ID are never the same. */
const sameReceipt = (one: DesignDecisionReceipt, other: DesignDecisionReceipt) =>
  one.kind !== "none" && other.kind === one.kind && other.id === one.id;
const samePassage = (one: string, other: string) => quoteStandsIn(one, other) || quoteStandsIn(other, one);

/** Receipts and passages belonging to an entry, from itself, its non-withdrawn pivots and the pivot that made it. */
function belongsTo(db: DatabaseSync, entry: StoredDesignDecision): EntryScope {
  const pivots = pivotsOf(db, entry.id, true).filter(({ status }) => status !== "withdrawn");
  const questions = pivots.map(({ askId }) => ({ kind: "ask", id: askId } as const));
  const sources: DesignDecisionReceipt[] = [
    entry.receipt,
    ...pivots.flatMap(({ pivot: { basis } }) => basis.kind === "words" ? [basis.receipt] : []),
  ];
  const passages = [entry.words, ...pivots.flatMap(({ pivot: { basis } }) => basis.kind === "words" ? [basis.words] : [])]
    .filter((text) => comparedQuote(text) !== "");
  return { pivots, questions, sources, passages };
}

/** Typed words from "End it" are not an entry yet, so their own question receipt may add them. */
function endedTypedWords(scope: EntryScope, draft: DesignDecisionDraft): boolean {
  if (draft.receipt.kind !== "ask") return false;
  const { id } = draft.receipt;
  return scope.pivots.some(({ askId, answer }) =>
    askId === id && answer?.choice === DESIGN_DECISION_END && quoteStandsIn(draft.words, answer.words));
}

/** Follows replacedBy to the end of the chain so a refusal never names an entry that also ended. */
function endedOutcome(db: DatabaseSync, id: string): Extract<Standing, { kind: "ended" | "replaced" }> {
  let current = id;
  let last = endingOf(db, current)!;
  while (last.replacedBy !== undefined) {
    current = last.replacedBy;
    const next = endingOf(db, current);
    if (next === undefined) return { kind: "replaced", id, by: current };
    last = next;
  }
  return { kind: "ended", at: last.at };
}

function answeredInForce(db: DatabaseSync, live: readonly CheckedDesignDecision[], askId: string): CheckedDesignDecision | undefined {
  const row = db.prepare(
    "SELECT decision_id, json_extract(record, '$.answer.choice') AS choice, json_extract(record, '$.answer.saved') AS saved, json_extract(record, '$.answer.words') AS words FROM design_decision_pivots WHERE ask_id = ?",
  ).get(askId);
  if (row === undefined) return undefined;
  const kept = typeof row.words === "string" && comparedQuote(row.words) === "" ? row.decision_id : undefined;
  const targetId = row.choice === DESIGN_DECISION_KEEP ? kept : row.saved;
  return typeof targetId === "string" ? live.find(({ entry }) => entry.id === targetId) : undefined;
}

function activeMatch(db: DatabaseSync, live: readonly CheckedDesignDecision[], draft: DesignDecisionDraft, different: boolean): Standing | undefined {
  if (draft.receipt.kind === "ask") {
    const answered = answeredInForce(db, live, draft.receipt.id);
    if (answered !== undefined) return { kind: "same", decision: answered };
  }
  if (different) return undefined;
  const words = sameWords(draft.words);
  const covers = sameWords(draft.covers);
  const matches = live.filter(({ entry }) => {
    const sameEntry = sameWords(entry.words) === words
      && (Math.abs(Date.parse(entry.saidAt) - Date.parse(draft.saidAt)) <= DAY_MS || sameReceipt(entry.receipt, draft.receipt));
    if (sameEntry) return true;
    return belongsTo(db, entry).pivots.some(({ pivot: { basis } }) =>
      basis.kind === "words" && sameReceipt(basis.receipt, draft.receipt) && samePassage(draft.words, basis.words));
  });
  const byCovers = [...matches].sort((one, other) => Number(sameWords(other.entry.covers) === covers) - Number(sameWords(one.entry.covers) === covers));
  return byCovers[0] === undefined ? undefined : { kind: "same", decision: byCovers[0] };
}

function closedStanding(db: DatabaseSync, entry: StoredDesignDecision, draft: DesignDecisionDraft, different: boolean,
  toldAt: number | undefined): Standing | undefined {
  const ending = endingOf(db, entry.id)!;
  const scope = belongsTo(db, entry);
  const overlap = scope.passages.some((passage) => samePassage(draft.words, passage));
  const isPivotQuestion = scope.questions.some((receipt) => sameReceipt(receipt, draft.receipt));
  if (isPivotQuestion && !endedTypedWords(scope, draft)) return endedOutcome(db, entry.id);
  if (!isPivotQuestion && scope.sources.some((receipt) => sameReceipt(receipt, draft.receipt))) {
    if (overlap) return endedOutcome(db, entry.id);
    return different ? undefined : { ...endedOutcome(db, entry.id), anotherDecision: true };
  }
  return overlap && (toldAt === undefined || toldAt <= Date.parse(ending.at)) ? endedOutcome(db, entry.id) : undefined;
}

/** Whether a draft repeats an entry in force, hits an ended one, or starts a new entry. Writes nothing. */
export function standingOf(db: DatabaseSync, draft: DesignDecisionDraft, different: boolean, toldAt: number | undefined): Standing | undefined {
  const all = allOf(db);
  const live = all.filter(({ entry }) => endingOf(db, entry.id) === undefined);
  const active = activeMatch(db, live, draft, different);
  if (active !== undefined) return active;
  let softRefusal: Standing | undefined;
  for (const { entry } of all.filter((row) => endingOf(db, row.entry.id) !== undefined)) {
    const standing = closedStanding(db, entry, draft, different, toldAt);
    if (standing === undefined) continue;
    if (standing.kind !== "same" && standing.anotherDecision === true) softRefusal ??= standing;
    else return standing;
  }
  return softRefusal;
}

export function saveReceiptCheck(db: DatabaseSync, id: string, check: ReceiptCheck, now: Date): CheckedDesignDecision["check"] {
  const { result, how, reason } = check;
  db.prepare("INSERT OR REPLACE INTO design_decision_checks (id, result, checked_at) VALUES (?, ?, ?)")
    .run(id, JSON.stringify({ result, how, reason }), now.toISOString());
  return { ...check, at: now.toISOString() };
}

/** An answer can hold a chosen option and no typed word, such as only a thumb. */
export const checkedWords = ({ words, chose }: StoredDesignDecision) => chose !== undefined && comparedQuote(words) === "" ? chose : words;

/** Entry and result are saved together, unless standingOf already places these words. */
export function addDesignDecision(db: DatabaseSync, draft: DesignDecisionDraft, writer: Writer, different: boolean,
  check: ReceiptCheck, now: Date, toldAt: number | undefined): Added {
  return askTransaction(db, () => {
    const existing = standingOf(db, draft, different, toldAt);
    if (existing !== undefined) return existing;
    const entry: StoredDesignDecision = { id: randomUUID(), ...draft, ...writer, writtenAt: now.toISOString() };
    db.prepare("INSERT INTO design_decisions (id, record) VALUES (?, ?)").run(entry.id, JSON.stringify(entry));
    return { kind: "saved", decision: { entry, check: saveReceiptCheck(db, entry.id, check, now) } };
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
