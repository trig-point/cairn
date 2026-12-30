import type { TypedCorpusDocument } from "@cairn/contract";
import type { CorpusReadResult, ReviewHistoryResult, ReviewHistoryServeOperation } from "@cairn/contract/fleet";
import { ReviewHistoryError } from "./history-path.ts";
import type { ReviewToolReads } from "./history.ts";
import { buildReviewRecurrenceAlertReport } from "./recurrence-report.ts";
import { refuseJudgeClaim, refuseReviewMutation } from "./mutation-refusal.ts";
import type { RefusedOperation } from "./mutation-refusal.ts";
import { isReviewReceiptId } from "./receipts.ts";
import type { ReceiptedReviewOperation, ReceiptedReviewResult } from "./receipts.ts";
import { AmbiguousRepoError } from "./repo-key.ts";
import { roundKey } from "./round/payload.ts";
import type { RepositoryLinkChange, RepositoryLinkResult } from "./repository-links.ts";
import { validateReviewRoundInput } from "./round/projection.ts";
import { approachRecordInput, riskWrongInput, repositoryLinkInput, backfillInput, backfillMode, dispositionInput, dispositionQueryInput, familyLabelsInput, findingsRecordInput, MAX_REVIEWS_PULL_REQUESTS, MAX_REVIEWS_TICKETS, mergeReviewsInput, noPanelInput, panelRunInput, panelRunReadInput, panelSetUpInput, queryInput, repairRecordInput, repairStartInput, reviewDateError, recurrenceInput, reportInput, reviewsInput, roundInput, scorecardInput, scorecardVerifyInput } from "@cairn/contract/review-history-tools";
import { LEGACY_SCORECARD_PATHS, parseLegacyScorecards, type LegacyScorecardSource } from "./legacy-scorecards/parser.ts";
import { analyzeLegacySupersession, type LegacyPreviewBaseline } from "./legacy-supersession.ts";
import { planRunningTotals, SCORECARD_LIVE_PATH } from "./scorecard-markdown.ts";
import { scorecardMarkdownToolResponse } from "./scorecard-markdown-transport.ts";
import { isStagedPath, verifyRunningTotals } from "./scorecard-running-totals.ts";

export interface ReviewToolStore extends ReviewToolReads {
  write(request: ReceiptedReviewOperation): ReceiptedReviewResult;
  /** Absent in a store that cannot change links; the request is then denied. */
  changeRepositoryLink?(change: RepositoryLinkChange): RepositoryLinkResult;
}

function toolResult(value: unknown, isError = false): ReviewHistoryResult {
  return { outcome: "tool-result", result: {
    ...(isError ? { isError: true } : {}),
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
  } };
}

// The mark sits outside `content`, which callers parse as the rows alone.
function queryResult(store: ReviewToolStore, filters: Parameters<ReviewToolStore["queryRounds"]>[0], now: string): ReviewHistoryResult {
  let cutOff = false;
  const reply = toolResult(store.queryRounds(filters, now, () => { cutOff = true; }));
  if (cutOff && reply.outcome === "tool-result") reply.result._meta = { moreRoundsMatch: true };
  return reply;
}

function toolError(code: string, message: string): ReviewHistoryResult {
  return toolResult({ code, message }, true);
}

type ToolInput<Input> = {
  safeParse(input: unknown): { success: true; data: Input } | { success: false; error: { message: string } };
};

function withInput<Input>(schema: ToolInput<Input>, input: unknown, run: (parsed: Input) => ReviewHistoryResult): ReviewHistoryResult {
  const parsed = schema.safeParse(input);
  return parsed.success ? run(parsed.data) : toolError("BAD_INPUT", parsed.error.message);
}

function writeResult(result: ReceiptedReviewResult) {
  if (result.ok) return toolResult(result);
  if (result.code === "OPERATION_CONFLICT") return toolError(result.code, "Operation ID was already used for a different review request");
  const code = result.code === "INVALID_ROUND" || result.code === "INVALID_DISPOSITION" ? "BAD_INPUT" : result.code;
  return toolError(code, result.problems.join("; "));
}

const judgeRefusals = new Map<string, RefusedOperation>([
  ["judge.fail", "judge-fail"], ["judge.skip", "judge-skip"], ["judge.complete", "judge-complete"],
]);

// The fleet relay drops any tool-result reply to a judge operation, so every judge outcome, errors included, is a judge-result.
function judgeResult(operation: ReviewHistoryServeOperation, store: ReviewToolStore, now: string): ReviewHistoryResult {
  if (operation.name === "judge.claim") return refuseJudgeClaim();
  const refusal = judgeRefusals.get(operation.name);
  if (refusal !== undefined) return { outcome: "judge-result", result: { ...refuseReviewMutation(refusal) } };
  const roundKey = "roundKey" in operation.arguments ? operation.arguments.roundKey : undefined;
  if (typeof roundKey !== "string" || roundKey === "") {
    return { outcome: "judge-result", result: { ok: false, code: "BAD_INPUT", message: "roundKey is required" } };
  }
  try {
    switch (operation.name) {
      case "judge.runs": return { outcome: "judge-result", result: { ok: true, runs: store.queryJudgeRuns(roundKey, now) } };
      case "judge.routing-counts": return { outcome: "judge-result", result: { ok: true, ...store.queryJudgeRoutingCounts(roundKey) } };
      default: return { outcome: "denied", reason: "operation-denied" };
    }
  } catch (error) {
    return { outcome: "judge-result", result: { ok: false, code: "STORE_ERROR", message: error instanceof Error ? error.message : String(error) } };
  }
}

export function dispatchReviewHistoryTool(
  operation: ReviewHistoryServeOperation, store: ReviewToolStore, now = new Date().toISOString(),
): ReviewHistoryResult {
  const input = operation.arguments;
  try {
    if (operation.name.startsWith("judge.")) return judgeResult(operation, store, now);
    if ((operation.name === "review_record" || operation.name === "review_disposition_record" || operation.name === "approach_record" || operation.name === "review_run_record" || operation.name === "review_findings_record" || operation.name === "review_repair_record" || operation.name === "review_set_up_record" || operation.name === "review_risk_wrong" || operation.name === "review_no_panel_record") &&
      !isReviewReceiptId(operation.operationId)) {
      return toolError("BAD_INPUT", "Review write requires a valid operation ID");
    }
    switch (operation.name) {
      case "review_record":
        return withInput(roundInput, input, (round) => {
          const validation = validateReviewRoundInput(round, round.repo);
          if (!validation.ok) return toolError("BAD_INPUT", validation.problems.join("; "));
          if (round.supersedesRoundKey === roundKey(round)) {
            return toolError("BAD_INPUT", "supersedesRoundKey cannot name the new round itself");
          }
          return writeResult(store.write({ operation: "round", input: round, timestamp: now }));
        });
      case "review_disposition_record":
        return withInput(dispositionInput, input, (patch) =>
          writeResult(store.write({ operation: "cluster-disposition", input: patch, timestamp: now })));
      case "approach_record":
        return withInput(approachRecordInput, input, (check) =>
          writeResult(store.write({ operation: "approach-check", input: check, timestamp: now })));
      case "review_run_record":
        return withInput(panelRunInput, input, (run) => writeResult(store.write({ operation: "panel-run", input: run, timestamp: now })));
      case "review_no_panel_record":
        return withInput(noPanelInput, input, (change) => writeResult(store.write({ operation: "no-panel", input: change, timestamp: now })));
      case "review_set_up_record":
        return withInput(panelSetUpInput, input, (own) => writeResult(store.write({ operation: "set-up", input: own, timestamp: now })));
      case "review_findings_record":
        return withInput(findingsRecordInput, input, (decided) => writeResult(store.write({ operation: "run-findings", input: decided, timestamp: now })));
      case "review_run_read":
        return withInput(panelRunReadInput, input, (asked) => toolResult(store.queryPanelRuns(asked)));
      case "review_repair_start":
        return withInput(repairStartInput, input, (asked) => toolResult(store.startRepair(asked)));
      case "review_repair_record":
        return withInput(repairRecordInput, input, (check) => writeResult(store.write({ operation: "repair-check", input: check, timestamp: now })));
      case "review_risk_wrong":
        return withInput(riskWrongInput, input, (call) => writeResult(store.write({ operation: "risk-wrong", input: call, timestamp: now })));
      case "review_query":
        return withInput(queryInput, input, (filters) => {
          const dateError = reviewDateError(filters);
          return dateError === undefined ? queryResult(store, filters, now) : toolError("BAD_INPUT", dateError);
        });
      case "review_disposition_query":
        return withInput(dispositionQueryInput, input, (filters) => toolResult(store.queryDispositions(filters, now)));
      case "review_disposition_family_labels":
        return withInput(familyLabelsInput, input, () => toolResult(store.queryDispositionFamilyLabels()));
      case "review_scorecard":
        return withInput(scorecardInput, input, ({ from, to, ...filters }) => {
          const dateError = reviewDateError({ from, to });
          if (dateError !== undefined) return toolError("BAD_INPUT", dateError);
          return toolResult(store.queryScorecard({
            ...filters,
            from: from === undefined ? undefined : new Date(from).toISOString(),
            to: to === undefined ? undefined : new Date(to).toISOString(),
          }));
        });
      case "review_recurrence_query":
      case "review_recurrence_report":
        return withInput(recurrenceInput, input, (filters) => {
          const dateError = reviewDateError(filters);
          if (dateError !== undefined) return toolError("BAD_INPUT", dateError);
          const recurrence = store.queryRecurrence(filters, now);
          return toolResult(operation.name === "review_recurrence_report" ? buildReviewRecurrenceAlertReport(recurrence) : recurrence);
        });
      case "review_report":
        return withInput(reportInput, input, ({ date }) => toolResult(store.queryReport(date, now)));
      case "host_reviews":
        return withInput(reviewsInput, input, (asked) => asked.pullRequests.length > MAX_REVIEWS_PULL_REQUESTS
          ? toolError("TOO_MANY_PULL_REQUESTS", `${asked.pullRequests.length} pull requests asked for, at most ${MAX_REVIEWS_PULL_REQUESTS} allowed`)
          : asked.tickets.length > MAX_REVIEWS_TICKETS
            ? toolError("TOO_MANY_TICKETS", `${asked.tickets.length} tickets asked for, at most ${MAX_REVIEWS_TICKETS} allowed`)
            : toolResult(store.queryLastReviews(asked)));
      case "host_merge_reviews":
        return withInput(mergeReviewsInput, input, (asked) => toolResult(store.queryMergeReviews(asked)));
      case "host_reviewed_repositories":
        return toolResult(store.reviewedRepositories());
      case "host_repository_link":
        return withInput(repositoryLinkInput, input, (change) => {
          if (store.changeRepositoryLink === undefined) return { outcome: "denied", reason: "operation-denied" };
          const result = store.changeRepositoryLink(change);
          return result.ok ? toolResult(result) : toolError(result.code, result.problems.join("; "));
        });
      case "review_backfill":
        return withInput(backfillInput, input, (backfill) => {
          switch (backfillMode(backfill)) {
            case "list": {
              const listed = store.listLegacyBatches(backfill);
              return listed.ok ? toolResult(listed) : toolError(listed.code, listed.problems.join("; "));
            }
            case "reactivate":
              if (!isReviewReceiptId(operation.operationId) || backfill.reactivate === undefined) {
                return toolError("BAD_INPUT", "Review write requires a valid operation ID");
              }
              return writeResult(store.write({ operation: "legacy-reactivate", targetBatchId: backfill.reactivate, timestamp: now }));
            case "apply":
              return toolError(refuseReviewMutation("legacy-apply").code, "Applying a new legacy review batch is unavailable");
            case "preview":
              return toolError("LEGACY_PREVIEW_UNAVAILABLE", "Previewing a legacy review batch is unavailable");
          }
        });
    }
  } catch (error) {
    if (error instanceof AmbiguousRepoError) return toolError("AMBIGUOUS_REPO", error.message);
    return toolError("STORE_ERROR", error instanceof Error ? error.message : String(error));
  }
  return { outcome: "denied", reason: "operation-denied" };
}

/** One fresh typed read of a document on the canonical corpus host. */
export type CanonicalDocumentRead = (relativePath: string, signal?: AbortSignal) => Promise<CorpusReadResult>;

function readBeforeDeadline(read: CanonicalDocumentRead, path: string, signal: AbortSignal): Promise<CorpusReadResult> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => reject(new Error("Review backfill preview timed out", { cause: signal.reason }));
    signal.addEventListener("abort", abort, { once: true });
    void Promise.resolve().then(() => {
      signal.throwIfAborted();
      return read(path, signal);
    }).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function previewSource(path: string, reply: CorpusReadResult): LegacyScorecardSource | ReviewHistoryResult {
  if (reply.outcome === "refused") {
    return toolError("STORE_ERROR", `[${reply.refusal}] Canonical corpus read refused`);
  }
  if (reply.isError) return toolError("STORE_ERROR", "Canonical corpus document could not be read");
  const document = reply.structuredContent;
  if (document?.path !== path.replace(/^\.\/+/u, "").normalize("NFC")) {
    return toolError("STORE_ERROR", "[typed-read-unavailable] Canonical corpus document was not returned");
  }
  if (document.redactions > 0) {
    return toolError("BAD_INPUT", `${path} required ${document.redactions} secret redaction(s); ` +
      "refusing to import evidence the migration could not inspect exactly");
  }
  return { path, content: document.content };
}

export async function dispatchBackfillPreview(
  input: unknown, readCanonical: CanonicalDocumentRead, readBaseline: () => LegacyPreviewBaseline,
  signal: AbortSignal, deadline: number,
): Promise<ReviewHistoryResult> {
  const parsed = backfillInput.safeParse(input);
  if (!parsed.success) return toolError("BAD_INPUT", parsed.error.message);
  if (backfillMode(parsed.data) !== "preview") return { outcome: "denied", reason: "operation-denied" };

  const timeout = () => toolError("STORE_ERROR", "Review backfill preview timed out");
  const expired = () => signal.aborted || performance.now() >= deadline;
  const checkTime = () => {
    if (expired()) throw new Error("Review backfill preview timed out");
  };
  try {
    const sources: LegacyScorecardSource[] = [];
    for (const path of parsed.data.sourcePaths ?? LEGACY_SCORECARD_PATHS) {
      checkTime();
      const reply = await readBeforeDeadline(readCanonical, path, signal);
      checkTime();
      const source = previewSource(path, reply);
      if ("outcome" in source) return source;
      sources.push(source);
    }
    const batch = parseLegacyScorecards(sources);
    checkTime();
    const { supersede, acceptWidening, acceptDroppedSeats, acceptShortfall } = parsed.data;
    if (supersede === undefined) {
      const invalid = batch.problems.filter((problem) => problem.severity === "error");
      if (invalid.length > 0) return toolError("BAD_INPUT", invalid.map((problem) => `${problem.code}: ${problem.message}`).join("; "));
    }
    const supersession = supersede === undefined ? undefined
      : analyzeLegacySupersession(readBaseline(), batch, supersede, acceptWidening, acceptDroppedSeats, acceptShortfall);
    checkTime();
    const result = toolResult({
      ok: true, status: "validated", applied: false, basisVolume: batch.basisVolume, sourceCount: batch.sources.length,
      rowCount: batch.rows.length, declaredTotalCount: batch.declaredTotals.length,
      problems: batch.problems, reconciliation: batch.reconciliation, supersession,
    });
    return expired() ? timeout() : result;
  } catch (error) {
    if (expired()) return timeout();
    if (error instanceof ReviewHistoryError && error.code === "cold-wal") {
      return toolError("STORE_ERROR", "Review history WAL sidecars are missing");
    }
    return toolError("STORE_ERROR", "Review backfill preview could not be read");
  }
}

// The typed payload is the only source of content and redactions; the formatted reply is never parsed.
function canonicalDocument(path: string, read: CorpusReadResult): TypedCorpusDocument | ReviewHistoryResult {
  if (read.outcome === "refused") return toolError("STORE_ERROR", `[${read.refusal}] ${read.message}`);
  // The pinned tool reported the read error message without the corpus server's code prefix.
  if (read.isError) return toolError("STORE_ERROR", read.text.replace(/^\[[A-Z_]+\] /u, ""));
  if (read.structuredContent?.path !== path.replace(/^\.\/+/u, "").normalize("NFC")) {
    return toolError("STORE_ERROR", "[typed-read-unavailable] The canonical read returned no structured document for this path");
  }
  return read.structuredContent;
}

const requiredScorecardText = scorecardInput.shape.repo.unwrap();
const retiredScorecardRow = scorecardInput.pick({}).extend({ label: requiredScorecardText, reason: requiredScorecardText });
const scorecardMarkdownInput = scorecardInput.omit({ seat: true }).extend({
  targetPath: scorecardInput.shape.repo,
  retired: retiredScorecardRow.array().max(50).default([]),
});

export async function dispatchScorecardMarkdown(
  input: unknown, readCanonical: CanonicalDocumentRead, readScorecard: ReviewToolReads["queryScorecard"],
): Promise<ReviewHistoryResult> {
  const parsed = scorecardMarkdownInput.safeParse(input);
  if (!parsed.success) return toolError("BAD_INPUT", parsed.error.message);
  const { targetPath = SCORECARD_LIVE_PATH, retired, repo, from, to } = parsed.data;
  const dateError = reviewDateError({ from, to });
  if (dateError !== undefined) return toolError("BAD_INPUT", dateError);
  if (isStagedPath(targetPath)) {
    return toolError("BAD_INPUT", `${targetPath} is a staged copy; the running totals are planned and verified against the live document`);
  }
  try {
    const read = await readCanonical(targetPath);
    const document = canonicalDocument(targetPath, read);
    if ("outcome" in document) return document;
    if (document.redactions > 0) {
      return toolError("BAD_INPUT", `${targetPath} required ${document.redactions} secret redaction(s); ` +
        "the previous table cannot be compared against a document the read path had to alter");
    }
    const scorecard = readScorecard({
      repo,
      from: from === undefined ? undefined : new Date(from).toISOString(),
      to: to === undefined ? undefined : new Date(to).toISOString(),
    });
    const plan = planRunningTotals({ targetPath, previousDocument: document.content, retired, scorecard });
    return { outcome: "tool-result", result: scorecardMarkdownToolResponse(plan) };
  } catch (error) {
    if (error instanceof AmbiguousRepoError) return toolError("AMBIGUOUS_REPO", error.message);
    return toolError("STORE_ERROR", error instanceof Error ? error.message : String(error));
  }
}

/** Verifies a written running-totals region on the canonical corpus; it never opens the review database. */
export async function dispatchScorecardVerify(input: unknown, readCanonical: CanonicalDocumentRead): Promise<ReviewHistoryResult> {
  const parsed = scorecardVerifyInput.safeParse(input);
  if (!parsed.success) return toolError("BAD_INPUT", parsed.error.message);
  const { contract } = parsed.data;
  if (isStagedPath(contract.targetPath)) {
    return toolError("BAD_INPUT", `${contract.targetPath} is a staged copy (STAGED_NOT_LIVE); success is confirmed live placement, not a successful write call`);
  }
  try {
    const read = await readCanonical(contract.targetPath);
    const document = canonicalDocument(contract.targetPath, read);
    if ("outcome" in document) return document;
    const { content, redactions } = document;
    const record = verifyRunningTotals({ readbackPath: contract.targetPath, liveDocument: content, redactions, contract });
    return toolResult(record, !record.ok);
  } catch (error) {
    return toolError("STORE_ERROR", error instanceof Error ? error.message : String(error));
  }
}
