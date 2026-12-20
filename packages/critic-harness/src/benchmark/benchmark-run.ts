import { BenchError, type BenchErrorCode } from "./bench-error.ts";
import { DEDUP_VERSION, expectedDecision, LABEL_CLASSES, type BenchItem, type Decision, type FrozenSet, type LabelClass } from "./frozen-set.ts";
import type { DecisionAdapter, DecisionAnswer, DecisionCall } from "./liquid-adapter.ts";

const QUESTION_TEMPLATE_VERSION = "finding-evidence-v1";
export const PROBE_CALLS = 3;
/** A row resends only after a 5xx or a timeout; the resend may be billed, so the cap is checked before it. */
const SERVER_ERROR_RETRIES = 1;
const CUTOFFS = [0.5, 0.7, 0.9] as const;
const READER_NOTE = "one reader's class, not the operator's";

export type RowResult = {
  id: string;
  duplicateIds: string[];
  status: "answered" | "failed" | "pending" | "skipped";
  answer: DecisionAnswer | null;
  costUsd: number | null;
  errorCode: BenchErrorCode | null;
  httpStatus: number | null;
};

type Tally = { eligible: number; agree: number; disagree: number; abstained: number; unanswered: number };
type ClassCounts = { rows: number; expected: Decision | null; choices: Record<Decision | "unanswered", number>; agree: number | null };
export type AgreementReport = { basis: string; note?: string; byChoice: Tally; byCutoff: Record<string, Tally>; perClass: Record<LabelClass, ClassCounts> };

export type RunRecord = {
  recordVersion: 1;
  mode: "probe" | "full";
  adapter: { name: string; model: string; settings: Record<string, number | string> };
  barSha256: string;
  setSha256: string;
  setRowCount: number;
  dedupVersion: string;
  questionTemplateVersion: string;
  cutoffs: readonly number[];
  capUsd: number | null;
  perCallEstimateUsd: number | null;
  spentUsd: number;
  callsSent: number;
  callsChargeUnknown: number;
  callsRetried: number;
  rowsFailed: number;
  stopped: { code: BenchErrorCode; id: string | null } | null;
  rows: RowResult[];
  agreement: { readerLabel: AgreementReport; hisLabel: AgreementReport } | null;
};

export type RunInput = {
  mode: "probe" | "full";
  set: FrozenSet;
  bar: { text: string; sha256: string };
  adapter: DecisionAdapter;
  capUsd: number | null;
  perCallEstimateUsd: number | null;
  writeRecord: (record: RunRecord) => void;
  log: (line: string) => void;
};

function questionState(item: BenchItem): string {
  return `Finding:\n${item.findingText}\n\nEvidence:\n${item.evidenceText}`;
}

function emptyTally(): Tally {
  return { eligible: 0, agree: 0, disagree: 0, abstained: 0, unanswered: 0 };
}

function count(tally: Tally, expected: Decision, predicted: Decision | null): void {
  tally.eligible += 1;
  if (predicted === null) tally.unanswered += 1;
  else if (predicted === "insufficient context") tally.abstained += 1;
  else if (predicted === expected) tally.agree += 1;
  else tally.disagree += 1;
}

/** Counts agreement against one label source; rows without that label are outside every denominator. */
export function agreementReport(items: BenchItem[], rows: RowResult[], basis: "reader_label" | "his_label"): AgreementReport {
  const byChoice = emptyTally();
  const byCutoff = Object.fromEntries(CUTOFFS.map(cutoff => [String(cutoff), emptyTally()]));
  const perClass = Object.fromEntries(LABEL_CLASSES.map(label => [label, {
    rows: 0, expected: expectedDecision(label), agree: expectedDecision(label) === null ? null : 0,
    choices: { "block": 0, "do not block": 0, "insufficient context": 0, unanswered: 0 },
  }])) as Record<LabelClass, ClassCounts>;
  items.forEach((item, index) => {
    const label: LabelClass | null = basis === "reader_label" ? item.readerLabel : item.hisLabel;
    if (label === null) return;
    const answer = rows[index]?.answer ?? null;
    const classCounts = perClass[label];
    classCounts.rows += 1;
    classCounts.choices[answer?.choice ?? "unanswered"] += 1;
    const expected = classCounts.expected;
    if (expected === null) return;
    count(byChoice, expected, answer?.choice ?? null);
    if (answer?.choice === expected) classCounts.agree! += 1;
    for (const cutoff of CUTOFFS) {
      const blockProbability = answer?.blockProbability ?? null;
      const predicted = blockProbability === null ? null : blockProbability >= cutoff ? "block" : "do not block";
      count(byCutoff[String(cutoff)]!, expected, predicted);
    }
  });
  return basis === "reader_label" ? { basis, note: READER_NOTE, byChoice, byCutoff, perClass } : { basis, byChoice, byCutoff, perClass };
}

function stopCode(call: DecisionCall): BenchErrorCode | null {
  if (call.failure && call.failure.code !== "answer_invalid") return call.failure.code;
  if (call.costUsd === null) return "cost_missing";
  return call.answer ? null : "decision_invalid";
}

function microDollars(usd: number): number {
  return Math.round(usd * 1_000_000);
}

/** Cap arithmetic in integer micro-dollars, so three $0.10 calls fit a $0.30 cap. */
export function fitsCap(spentUsd: number, calls: number, perCallUsd: number, capUsd: number): boolean {
  return microDollars(spentUsd) + calls * microDollars(perCallUsd) <= microDollars(capUsd);
}

/** Settles a pending call and returns the code to stop on. A call with no usable charge stays counted as unknown. */
function applyCall(record: RunRecord, row: RowResult, call: DecisionCall): BenchErrorCode | null {
  if (call.costUsd !== null) {
    record.callsChargeUnknown -= 1;
    record.spentUsd = (microDollars(record.spentUsd) + microDollars(call.costUsd)) / 1_000_000;
  }
  row.costUsd = call.costUsd;
  row.answer = call.answer;
  row.status = call.answer ? "answered" : "failed";
  row.errorCode = stopCode(call);
  row.httpStatus = call.httpStatus;
  return row.errorCode;
}

/** A known status decides: only a 5xx is resent. With no status, only a timeout is. */
function retryable(call: DecisionCall): boolean {
  const code = call.failure?.code;
  if (code !== "call_timeout" && code !== "http_status") return false;
  return call.httpStatus === null ? code === "call_timeout" : call.httpStatus >= 500;
}

function callLine(id: string, row: RowResult): string {
  const cost = row.costUsd === null ? "no cost reported" : `cost $${row.costUsd}`;
  return [`${id}: ${cost}`, row.answer?.choice, row.errorCode].filter(Boolean).join(", ");
}

/** Sends one row, plus one resend after a 5xx or a timeout, and returns the code to stop the run on. The cap counts a call of unknown charge at the estimate. */
async function decideRow(input: RunInput, record: RunRecord, row: RowResult, item: BenchItem): Promise<BenchErrorCode | null> {
  const { capUsd, perCallEstimateUsd } = input;
  let stop: BenchErrorCode | null = null;
  for (let attempt = 0; attempt <= SERVER_ERROR_RETRIES; attempt += 1) {
    if (capUsd !== null && perCallEstimateUsd !== null && !fitsCap(record.spentUsd, 1 + record.callsChargeUnknown, perCallEstimateUsd, capUsd)) {
      stop = "cap_reached";
      break;
    }
    row.status = "pending";
    record.callsSent += 1;
    record.callsChargeUnknown += 1;
    if (attempt > 0) record.callsRetried += 1;
    input.writeRecord(record);
    const call = await input.adapter.decide({ instructions: input.bar.text, state: questionState(item) });
    stop = applyCall(record, row, call);
    input.log(callLine(item.id, row));
    if (!retryable(call)) break;
    stop = null;
  }
  if (row.status === "failed") record.rowsFailed += 1;
  input.writeRecord(record);
  return stop;
}

/**
 * Runs serially. A row that gets a 5xx or a timeout is sent once more; if that fails the same way the row is failed and the run goes on.
 * Any other transport failure, a 4xx, a missing cost or no usable decision stops the run.
 */
export async function runBenchmark(input: RunInput): Promise<RunRecord> {
  const { set, adapter, capUsd, perCallEstimateUsd } = input;
  const planned = input.mode === "probe" ? set.items.slice(0, PROBE_CALLS) : set.items;
  if (input.mode === "probe" && planned.length < PROBE_CALLS) throw new BenchError("set_too_small_for_probe");
  if (input.mode === "full") {
    if (capUsd === null || perCallEstimateUsd === null) throw new BenchError("usage");
    if (!fitsCap(0, planned.length, perCallEstimateUsd, capUsd)) throw new BenchError("cap_exceeded_estimate");
  }
  const rows: RowResult[] = planned.map(item => ({
    id: item.id, duplicateIds: item.duplicateIds, status: "skipped", answer: null, costUsd: null, errorCode: null, httpStatus: null,
  }));
  const record: RunRecord = {
    recordVersion: 1, mode: input.mode,
    adapter: { name: adapter.name, model: adapter.model, settings: adapter.settings },
    barSha256: input.bar.sha256, setSha256: set.sha256, setRowCount: set.rowCount,
    dedupVersion: DEDUP_VERSION, questionTemplateVersion: QUESTION_TEMPLATE_VERSION, cutoffs: CUTOFFS,
    capUsd, perCallEstimateUsd, spentUsd: 0, callsSent: 0, callsChargeUnknown: 0, callsRetried: 0, rowsFailed: 0, stopped: null, rows, agreement: null,
  };
  input.writeRecord(record);
  for (const [index, item] of planned.entries()) {
    const stop = await decideRow(input, record, rows[index]!, item);
    if (stop) {
      record.stopped = { code: stop, id: item.id };
      break;
    }
  }
  record.agreement = {
    readerLabel: agreementReport(planned, rows, "reader_label"),
    hisLabel: agreementReport(planned, rows, "his_label"),
  };
  input.writeRecord(record);
  return record;
}
