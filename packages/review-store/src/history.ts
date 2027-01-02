import { renderAidbPrReview } from "./aidb-pr-review.ts";
import { aidbReviewFields, pendingAidbPublications } from "./aidb-review-publication.ts";
import { judgeClaimEvidence, judgeGrantMatchesRound, readJudgeClaimReceipt, readSubscriptionTerminal } from "./write-judge.ts";
import { statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue, SQLOutputValue } from "node:sqlite";
import { inspectReviewHistory, ReviewHistoryError, sameFile, translateHistoryBusy } from "./history-path.ts";
import type { JudgeClock, JudgeHistoryOptions, ReviewHistoryOptions } from "./history-path.ts";
import { judgePreflightInput, subscriptionPreflightReply, type SubscriptionPreflight } from "@cairn/contract/judge-history";
import { isReviewReceiptId, requireReceiptSchema } from "./receipts.ts";
import { checkJudgeOwner, judgeRefusal, prepareHostJudgeClock } from "./judge-owner.ts";
import { verifyJudgeSchema } from "./judge-schema.ts";
import { queryDispositionFamilyLabels, queryReviewDispositions, queryReviewRounds } from "./query-review.ts";
import { queryReviewRecurrence } from "./query-recurrence.ts";
import { queryLastApproachChecks } from "./approach-checks.ts";
import { queryPanelRuns, reviewedRepositories } from "./panel-runs.ts";
import { readMergeReviews, readRepair, startRepair } from "./repair-checks.ts";
import type { MergeReview, MergeReviewsInput, PanelRunRead, RepairAnswer, RepairReady, RepairStart } from "@cairn/contract/review-history-tools";
import { earliestRoundTime, readRiskAnswers, readRiskAnswerWithin, type RiskAnswerKey, type StoredRiskAnswer } from "./risk/answers.ts";
import { noPanelReader } from "./risk/no-panel.ts";
import { queryLastRounds, queryReviewTokens } from "./report-rounds.ts";
import { readRepoLinks } from "./repository-links.ts";
import { queryReviewReport } from "./review-report-markdown.ts";
import { listLegacyBatches, readLegacyPreviewBaseline } from "./query-legacy.ts";
import { queryJudgeRoutingCounts, queryJudgeRuns } from "./query-judge.ts";
import { queryLiveScorecard } from "./scorecard.ts";
import { queryReconciledScorecard } from "./scorecard-legacy.ts";
import { queryScorecard } from "./scorecard-overlap.ts";
import { AmbiguousRepoError } from "./repo-key.ts";
import type { LiveScorecard, ReconciledScorecard, ReviewScorecard, ScorecardFilters } from "./scorecard-types.ts";
import type { BackfillInput, DispositionFilters, RecurrenceFilters, ReviewsInput, RoundFilters } from "@cairn/contract/review-history-tools";
import type { SourceSnapshot } from "@cairn/contract/tracked-work";
import { REVIEW_HISTORY_REVISION, hasReviewRoundServiceVersionColumn, hasReviewSeatAskedEffortColumn, historyRoundTableWithServiceVersion, historySchema, revision5Schema, reviewRoundTableWithoutServiceVersion, verifySchema, type Table } from "./schema.ts";
import type { HistoryKeyPrefix, HistoryRead, HistoryRow, HistoryTable, ReviewHistory, RoundKey } from "./types.ts";

function decodeRow(table: string, columns: Table["columns"], row: Record<string, SQLOutputValue>): void {
  for (const [column, format] of Object.entries(columns)) {
    const value = row[column];
    if (value === null && format.startsWith("nullable ")) continue;
    const storage = format.replace("nullable ", "");
    if ((storage === "text" && typeof value === "string") ||
        (storage === "integer" && typeof value === "bigint") ||
        (storage === "real" && typeof value === "number") ||
        (storage === "blob" && value instanceof Uint8Array)) continue;
    throw new ReviewHistoryError("invalid-row", `Invalid stored value in ${table}.${column}`);
  }
}

export function* iterateHistoryRows(
  database: DatabaseSync,
  table: string,
  { columns, key }: Table,
  filters: readonly string[] = [],
  values: readonly SQLInputValue[] = [],
): IterableIterator<Record<string, SQLOutputValue>> {
  const where = filters.length > 0 ? ` WHERE ${filters.map((column) => `${column} = ?`).join(" AND ")}` : "";
  const statement = database.prepare(`SELECT ${Object.keys(columns).join(", ")} FROM main.${table}${where} ORDER BY ${key.join(", ")}`);
  statement.setReadBigInts(true);
  for (const row of statement.iterate(...values)) {
    decodeRow(table, columns, row);
    yield row;
  }
}

function readWithin<Result>(database: DatabaseSync, read: (history: HistoryRead) => Result, revisionFive = false): Result {
  const iterators = new Set<IterableIterator<unknown>>();
  let active = true;
  let seatHasAskedEffort: boolean | undefined;
  let roundHasServiceVersion: boolean | undefined;
  const requireActive = () => {
    if (!active) throw new ReviewHistoryError("invalid-use", "Review history transaction has ended");
  };
  const query = <Table extends HistoryTable>(table: Table, columns: readonly string[], values: readonly SQLInputValue[]) => {
    requireActive();
    roundHasServiceVersion ??= hasReviewRoundServiceVersionColumn(database);
    const projection = table === "review_round"
      ? roundHasServiceVersion
        ? (revisionFive ? revision5Schema.review_round : historyRoundTableWithServiceVersion())
        : (revisionFive ? reviewRoundTableWithoutServiceVersion() : historySchema.review_round)
      : table === "review_seat" && (seatHasAskedEffort ??= hasReviewSeatAskedEffortColumn(database))
        ? revision5Schema.review_seat
        : historySchema[table];
    const rows = iterateHistoryRows(database, table, projection, columns, values) as IterableIterator<HistoryRow<Table>>;
    const iterator = (function* () {
      try {
        for (;;) {
          requireActive();
          const entry = rows.next();
          if (entry.done) return;
          yield entry.value;
        }
      } finally {
        rows.return?.();
        iterators.delete(rows);
      }
    })();
    iterators.add(rows);
    return iterator;
  };
  const iterateRows = <Table extends HistoryTable>(table: Table, prefix?: HistoryKeyPrefix<NoInfer<Table>>) => {
    if (!Object.hasOwn(historySchema, table)) throw new ReviewHistoryError("invalid-use", "Unknown review history table");
    const values: readonly SQLInputValue[] = prefix ?? [];
    const { key } = historySchema[table];
    if (values.length > key.length) throw new ReviewHistoryError("invalid-use", "Invalid review history key prefix");
    return query(table, key.slice(0, values.length), values);
  };
  const readRows: HistoryRead["readRows"] = (table, prefix) => [...iterateRows(table, prefix)];
  const readRound = (roundKey: RoundKey) => {
    const [round] = readRows("review_round", [roundKey]);
    if (!round) return null;
    return {
      round,
      ...aidbReviewFields(database, round, JSON.parse(round.payload_json)),
      events: readRows("review_event", [roundKey]),
      seats: readRows("review_seat", [roundKey]),
      findings: readRows("review_finding", [roundKey]),
      sources: readRows("review_finding_source", [roundKey]),
      judgments: readRows("review_finding_judgment", [roundKey]),
      judgeRuns: [...query("review_judge_run", ["round_key"], [roundKey])],
      routing: [...query("review_finding_routing", ["round_key"], [roundKey])],
      pairs: readRows("review_finding_pair", [roundKey]),
      identity: readRows("review_finding_identity_run", [roundKey])[0] ?? null,
    };
  };

  database.exec("BEGIN DEFERRED");
  try {
    const result = read({ readRows, readRound, iterateRows });
    if (result !== null && (typeof result === "object" || typeof result === "function") &&
        "then" in result && typeof result.then === "function") {
      void Promise.resolve(result).catch(() => undefined);
      throw new ReviewHistoryError("invalid-use", "Review history transaction requires a synchronous callback");
    }
    return result;
  } catch (cause) {
    throw translateHistoryBusy(cause);
  } finally {
    active = false;
    for (const iterator of iterators) iterator.return?.();
    database.exec("ROLLBACK");
  }
}

export interface ReviewToolReads {
  queryRounds(filters: RoundFilters, now: string, onCutOff?: () => void): ReturnType<typeof queryReviewRounds>;
  queryDispositions(filters: DispositionFilters, now: string): ReturnType<typeof queryReviewDispositions>;
  queryDispositionFamilyLabels(): string[];
  queryRecurrence(filters: RecurrenceFilters, now: string): ReturnType<typeof queryReviewRecurrence>;
  listLegacyBatches(filters: Pick<BackfillInput, "batchId" | "limit" | "offset">): ReturnType<typeof listLegacyBatches>;
  queryJudgeRuns(roundKey: string, now: string): ReturnType<typeof queryJudgeRuns>;
  queryJudgeRoutingCounts(roundKey: string): ReturnType<typeof queryJudgeRoutingCounts>;
  queryScorecard(filters: ScorecardFilters): ReviewScorecard;
  queryReport(date: string, now: string): ReturnType<typeof queryReviewReport>;
  queryPanelRuns(asked: PanelRunRead): ReturnType<typeof queryPanelRuns> & { repair?: RepairAnswer };
  startRepair(asked: RepairStart): RepairAnswer | RepairReady;
  queryMergeReviews(asked: MergeReviewsInput, attach?: (review: MergeReview,
    readRisk: (key: RiskAnswerKey) => StoredRiskAnswer | undefined) => MergeReview): MergeReview[];
  reviewedRepositories(): string[];
  queryLastReviews(input: ReviewsInput): SourceSnapshot<"reviews"> & { tokens?: SourceSnapshot<"review-tokens"> };
}

interface ReviewScorecardRead {
  queryLiveScorecard(filters?: ScorecardFilters): LiveScorecard;
  queryReconciledScorecard(filters?: ScorecardFilters): ReconciledScorecard;
}

function openReadOnlyHistory(options: ReviewHistoryOptions) {
  const { path, identity } = inspectReviewHistory(options);
  const database = new DatabaseSync(path, { readOnly: true, timeout: 5_000 });
  try {
    database.exec("PRAGMA query_only = ON");
  } catch (error) {
    database.close();
    throw error;
  }
  const verify = () => {
    const revision = verifySchema(database);
    if (!sameFile(identity, statSync(path, { bigint: true }))) {
      throw new ReviewHistoryError("invalid-path", "Review history file changed during open");
    }
    return revision;
  };
  return { database, path, verify };
}

export function readScorecardSnapshot(options: ReviewHistoryOptions, filters: ScorecardFilters): ReviewScorecard {
  let database: DatabaseSync | undefined;
  try {
    const { database: opened, verify } = openReadOnlyHistory(options);
    database = opened;
    return readWithin(opened, () => queryScorecard(opened, filters, verify() === REVIEW_HISTORY_REVISION));
  } catch (cause) {
    if (cause instanceof ReviewHistoryError || cause instanceof AmbiguousRepoError) throw cause;
    throw new ReviewHistoryError("unreadable", "Review history cannot be opened read-only", { cause });
  } finally {
    database?.close();
  }
}

function readTaggedPreflight(database: DatabaseSync, callerNodeId: string, input: SubscriptionPreflight,
  clock: () => JudgeClock) {
  const tagged = { ok: true, subscription: 1 } as const;
  const { roundKey } = input;
  if (input.check === "readiness") {
    requireReceiptSchema(database);
    const row = database.prepare(`SELECT (SELECT COUNT(*) FROM main.review_finding WHERE round_key = ?) AS findingCount
      FROM main.review_round WHERE round_key = ?`).get(roundKey, roundKey);
    return row === undefined
      ? judgeRefusal("JUDGE_ROUND_NOT_FOUND", "Recorded review round was not found")
      : subscriptionPreflightReply.parse({ ...tagged, status: "ready", roundKey, findingCount: row.findingCount });
  }
  const owner = { roundKey, judgeRunId: input.judgeRunId, claimOperationId: input.claimOperationId };
  const bound = { ...tagged, callerNodeId, ...owner };
  if (input.check === "grant") {
    const lease = checkJudgeOwner(database, callerNodeId, owner, clock());
    if (!lease.ok) return lease;
    const grant = judgeClaimEvidence(database, callerNodeId, owner, true);
    return grant === undefined || !judgeGrantMatchesRound(database, grant.round)
      ? judgeRefusal("JUDGE_LEASE_NOT_HELD", "Judge claim cannot authorize execution")
      : subscriptionPreflightReply.parse({ ...bound, status: "live", grant });
  }
  const claim = readJudgeClaimReceipt(database, callerNodeId, owner, true);
  const complete = readSubscriptionTerminal(database, callerNodeId, owner, input.completeOperationId, "completed");
  const fail = readSubscriptionTerminal(database, callerNodeId, owner, input.failOperationId, "failed");
  if (claim === undefined || complete === undefined || fail === undefined ||
    (complete !== null || fail !== null) && (claim?.status !== "claimed" || complete !== null && fail !== null)) {
    return judgeRefusal("BAD_INPUT", "Original judge receipts could not be verified");
  }
  return subscriptionPreflightReply.parse({ ...bound, status: "receipts", claim, terminal: complete ?? fail });
}

export function readJudgePreflight(options: JudgeHistoryOptions, callerNodeId: string, owner: unknown,
  warm?: () => { close(): void } | undefined) {
  if (options.judgeWrites !== true) return judgeRefusal("JUDGE_WRITES_DISABLED", "Judge writes are disabled");
  const parsed = judgePreflightInput.safeParse(owner);
  if (!isReviewReceiptId(callerNodeId) || !parsed.success) return judgeRefusal("BAD_INPUT", "Invalid judge owner");
  let database: DatabaseSync | undefined;
  let keeper: { close(): void } | undefined;
  try {
    keeper = warm?.();
    const { database: opened, verify } = openReadOnlyHistory(options);
    database = opened;
    const clock = options.judgeClock ?? prepareHostJudgeClock();
    return readWithin(opened, () => {
      verify();
      verifyJudgeSchema(opened);
      if ("subscription" in parsed.data) return readTaggedPreflight(opened, callerNodeId, parsed.data, clock);
      const ownerCheck = checkJudgeOwner(opened, callerNodeId, parsed.data, clock());
      if (ownerCheck.ok && !judgeClaimEvidence(opened, callerNodeId, parsed.data, false)) {
        return judgeRefusal("JUDGE_LEASE_NOT_HELD", "Judge claim cannot authorize execution");
      }
      return ownerCheck;
    });
  } catch (cause) {
    const error = translateHistoryBusy(cause);
    if (error instanceof ReviewHistoryError && error.code === "busy") return judgeRefusal("STORE_BUSY", error.message);
    throw error;
  } finally {
    database?.close();
    keeper?.close();
  }
}

export function openReviewHistory(options: JudgeHistoryOptions = {}): ReviewHistory & ReviewToolReads & ReviewScorecardRead & {
  pendingAidbPublications(): string[];
  readAidbReviewDocument(roundKey: RoundKey): ReturnType<typeof renderAidbPrReview>;
  readLegacyPreviewBaseline(): ReturnType<typeof readLegacyPreviewBaseline>;
  readRiskAnswer(key: RiskAnswerKey): StoredRiskAnswer | undefined;
  earliestRoundTime(commit: string): string | undefined;
  readRiskAnswers(): StoredRiskAnswer[];
} {
  let database: DatabaseSync | undefined;
  try {
    const { database: opened, path, verify } = openReadOnlyHistory(options);
    database = opened;
    const revisionFive = readWithin(opened, verify) === REVIEW_HISTORY_REVISION;
    const readTransaction: ReviewHistory["readTransaction"] = (read) => readWithin(opened, read, revisionFive);
    const readRows: HistoryRead["readRows"] = (table, prefix) => readTransaction((history) => history.readRows(table, prefix));
    return {
      databasePath: path,
      readRows,
      readRound: (roundKey) => readTransaction((history) => history.readRound(roundKey)),
      pendingAidbPublications: () => readTransaction(() => pendingAidbPublications(opened)),
      readAidbReviewDocument: (roundKey) => readTransaction((history) => {
        const [round] = history.readRows("review_round", [roundKey]);
        if (round === undefined) throw new ReviewHistoryError("invalid-row", "Recorded review round could not be read");
        return renderAidbPrReview(opened, round, history.readRows("review_seat", [roundKey]), options.requiredCompanies ?? []);
      }),
      queryRounds: (filters, now, onCutOff) => readTransaction((history) =>
        queryReviewRounds(opened, history, filters, now, options.judgeClock, onCutOff)),
      queryDispositions: (filters, now) => readWithin(opened, (history) => queryReviewDispositions(opened, history, filters, now)),
      queryDispositionFamilyLabels: () => readWithin(opened, () => queryDispositionFamilyLabels(opened)),
      queryRecurrence: (filters, now) => readWithin(opened, (history) => queryReviewRecurrence(opened, history, filters, now)),
      readLegacyPreviewBaseline: () => readWithin(opened, () => readLegacyPreviewBaseline(opened)),
      listLegacyBatches: (filters) => readWithin(opened, () => listLegacyBatches(opened, filters)),
      queryJudgeRuns: (roundKey, now) => readWithin(opened, () => queryJudgeRuns(opened, roundKey, now, options.judgeClock)),
      queryJudgeRoutingCounts: (roundKey) => readWithin(opened, () => queryJudgeRoutingCounts(opened, roundKey)),
      queryLiveScorecard: (filters = {}) => readWithin(opened, () => queryLiveScorecard(opened, filters, revisionFive)),
      queryReconciledScorecard: (filters = {}) => readWithin(opened, () => queryReconciledScorecard(opened, filters, revisionFive)),
      queryScorecard: (filters) => readWithin(opened, () => queryScorecard(opened, filters, revisionFive)),
      queryReport: (date, now) => readWithin(opened, () => queryReviewReport(opened, date, now, options.judgeClock)),
      queryPanelRuns: (asked) => readWithin(opened, () => ({ ...queryPanelRuns(opened, asked, options.requiredCompanies),
        ...("commit" in asked && { repair: readRepair(opened, asked, options.requiredCompanies) }) })),
      startRepair: (asked) => readWithin(opened, () => startRepair(opened, asked, options.requiredCompanies)),
      queryMergeReviews: (asked, attach) => readWithin(opened, () =>
        readMergeReviews(opened, asked, options.requiredCompanies).map((review) =>
          attach === undefined ? review : attach(review, (key) => readRiskAnswerWithin(opened, key)))),
      reviewedRepositories: () => readWithin(opened, () => reviewedRepositories(opened)),
      queryLastReviews: ({ pullRequests, tickets, tokens }) => readWithin(opened, () => {
        const readNoPanel = noPanelReader(opened, pullRequests);
        return {
          pullRequests: queryLastRounds(opened, pullRequests, options.requiredCompanies).map((round, index) => {
            const noPanel = readNoPanel(pullRequests[index]!);
            return noPanel === undefined ? round : { ...round, noPanel };
          }),
          tickets: queryLastApproachChecks(opened, tickets),
          links: readRepoLinks(opened).map((link) => ({ ...link, names: [...link.names] })),
          ...tokens === undefined ? {} : { tokens: queryReviewTokens(opened, tokens) },
        };
      }),
      readTransaction,
      readRiskAnswer: (key) => readWithin(opened, () => readRiskAnswerWithin(opened, key)),
      readRiskAnswers: () => readWithin(opened, () => readRiskAnswers(opened)),
      earliestRoundTime: (commit) => readWithin(opened, () => earliestRoundTime(opened, commit)),
      close: () => {
        if (!opened.isOpen) return;
        if (opened.isTransaction) throw new ReviewHistoryError("invalid-use", "Cannot close an active review history transaction");
        opened.close();
      },
    };
  } catch (cause) {
    database?.close();
    if (cause instanceof ReviewHistoryError) throw cause;
    throw new ReviewHistoryError("unreadable", "Review history cannot be opened read-only", { cause });
  }
}
