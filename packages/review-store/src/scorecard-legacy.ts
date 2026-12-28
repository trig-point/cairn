import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { selectRepo } from "./query-review.ts";
import { repoDisplaySpellings, storedRepoCounts } from "./repo-key.ts";
import { readRepoLinks } from "./repository-links.ts";
import { canonicalReviewSeatId } from "./round/payload.ts";
import { countFindings, noComparisonReason, ratio, readLiveScorecard } from "./scorecard.ts";
import { scorecardSeatPool } from "./scorecard-seat-metadata.ts";
import type {
  BilledSeatTotals, LegacyHistory, LegacyReconciliation, LegacyReconciliationCounts, LiveSeatScorecard, ReconciledScorecard, ReconciledSeatScorecard,
  ScorecardFilters, ScorecardFindingCounts,
} from "./scorecard-types.ts";

interface LegacyScore {
  readonly seat: string;
  readonly contributingRows: number;
  readonly provenanceOnlyRows: number;
  readonly totalRounds: number;
  readonly reviewedRounds: number;
  readonly unavailableRounds: number;
  readonly noOutputRounds: number;
  readonly configErrorRounds: number;
  readonly harnessErrorRounds: number;
  readonly comparableRounds: number;
  readonly excludedNonComparableRounds: number;
  readonly hits: number;
  readonly misses: number;
  readonly falsePositives: number;
  readonly hallucinations: number;
  readonly knownUniqueMinimum: number;
  readonly knownCorroboratedMinimum: number;
  readonly unknownAttributionRows: number;
  readonly acceptedFindings: number;
  readonly knownCostUsd: number;
  readonly unmeteredCostRounds: number;
}

interface ReconciliationRow {
  readonly declared_json: string;
  readonly observed_json: string;
  readonly delta_json: string;
  readonly status: LegacyReconciliation["status"];
}

const exactHistory = (): LegacyHistory => ({
  contributingRows: 0, provenanceOnlyRows: 0, knownUniqueMinimum: 0, knownCorroboratedMinimum: 0,
  unknownAttributionRows: 0, attributionStatus: "exact", qualityStatus: "exact", reconciliation: null,
});

const placeholders = (values: readonly unknown[]) => values.map(() => "?").join(", ");

function readLegacyScores(database: DatabaseSync, filters: ScorecardFilters): LegacyScore[] {
  const clauses: string[] = [];
  const parameters: SQLInputValue[] = [];
  if (filters.repo !== undefined) {
    const repos = selectRepo(database, filters.repo);
    clauses.push(`legacy.repo IN (${placeholders(repos)})`);
    parameters.push(...repos);
  }
  if (filters.seat !== undefined) {
    const seats = [...new Set([filters.seat, canonicalReviewSeatId(filters.seat)])];
    clauses.push(`legacy.seat_id IN (${placeholders(seats)})`);
    parameters.push(...seats);
  }
  if (filters.from !== undefined) {
    clauses.push("legacy.review_date >= substr(?, 1, 10)");
    parameters.push(filters.from);
  }
  if (filters.to !== undefined) {
    clauses.push("legacy.review_date <= substr(?, 1, 10)");
    parameters.push(filters.to);
  }
  // A legacy row already recorded live for the same seat, round and repository would count twice.
  const displayBySpelling = JSON.stringify(Object.fromEntries(repoDisplaySpellings(storedRepoCounts(database), readRepoLinks(database))));
  parameters.push(displayBySpelling, displayBySpelling);
  clauses.push(`NOT EXISTS (SELECT 1 FROM review_round live_round
    JOIN review_seat live_seat ON live_seat.round_key = live_round.round_key
    WHERE legacy.correlation_id IS NOT NULL
      AND (SELECT value FROM json_each(?) WHERE key = live_round.repo) = (SELECT value FROM json_each(?) WHERE key = legacy.repo)
      AND live_round.correlation_id = legacy.correlation_id AND live_seat.seat_id = legacy.seat_id)`);
  const reviewed = "legacy.counts_as_review = 1";
  const totals = "legacy.counts_toward_totals = 1";
  return database.prepare(`SELECT legacy.seat_id AS seat,
      COUNT(*) FILTER (WHERE legacy.provenance_only = 0) AS contributingRows,
      COUNT(*) FILTER (WHERE legacy.provenance_only = 1) AS provenanceOnlyRows,
      COUNT(*) FILTER (WHERE ${reviewed}
        OR legacy.outcome_status IN ('unavailable', 'no_output', 'config_error', 'harness_error')) AS totalRounds,
      SUM(legacy.counts_as_review) AS reviewedRounds,
      COUNT(*) FILTER (WHERE legacy.outcome_status = 'unavailable') AS unavailableRounds,
      COUNT(*) FILTER (WHERE legacy.outcome_status = 'no_output') AS noOutputRounds,
      COUNT(*) FILTER (WHERE legacy.outcome_status = 'config_error') AS configErrorRounds,
      COUNT(*) FILTER (WHERE legacy.outcome_status = 'harness_error') AS harnessErrorRounds,
      COUNT(*) FILTER (WHERE ${reviewed} AND legacy.misses IS NOT NULL) AS comparableRounds,
      COUNT(*) FILTER (WHERE ${reviewed} AND legacy.misses IS NULL) AS excludedNonComparableRounds,
      COALESCE(SUM(legacy.hits) FILTER (WHERE ${totals}), 0) AS hits,
      COALESCE(SUM(legacy.misses) FILTER (WHERE ${totals}), 0) AS misses,
      COALESCE(SUM(legacy.false_positives) FILTER (WHERE ${totals}), 0) AS falsePositives,
      COALESCE(SUM(legacy.hallucinations) FILTER (WHERE ${totals}), 0) AS hallucinations,
      COUNT(*) FILTER (WHERE ${reviewed} AND legacy.hits > 0 AND legacy.corroboration_state = 'unique') AS knownUniqueMinimum,
      COUNT(*) FILTER (WHERE ${reviewed} AND legacy.hits > 0
        AND legacy.corroboration_state = 'corroborated') AS knownCorroboratedMinimum,
      COUNT(*) FILTER (WHERE ${reviewed} AND legacy.hits > 0 AND legacy.corroboration_state = 'unknown') AS unknownAttributionRows,
      COALESCE(SUM(legacy.hits) FILTER (WHERE ${totals}), 0) AS acceptedFindings,
      COALESCE(SUM(legacy.cost_usd) FILTER (WHERE legacy.cost_status = 'known'), 0) AS knownCostUsd,
      COUNT(*) FILTER (WHERE legacy.outcome_status != 'unavailable' AND legacy.cost_status != 'known'
        AND (${reviewed} OR legacy.outcome_status IN ('no_output', 'config_error', 'harness_error'))) AS unmeteredCostRounds
    FROM review_legacy_row legacy
    JOIN review_legacy_batch batch ON batch.batch_id = legacy.batch_id AND batch.superseded_by IS NULL
    WHERE ${clauses.join(" AND ")}
    GROUP BY legacy.seat_id`).all(...parameters) as unknown as LegacyScore[];
}

function readReconciliation(database: DatabaseSync, seat: string): LegacyReconciliation | null {
  const row = database.prepare(`SELECT declared_json, observed_json, delta_json, status
    FROM review_legacy_reconciliation reconciliation
    JOIN review_legacy_batch batch ON batch.batch_id = reconciliation.batch_id AND batch.superseded_by IS NULL
    WHERE reconciliation.seat_id = ?`).get(seat) as ReconciliationRow | undefined;
  if (row === undefined) return null;
  const parse = (json: string) => JSON.parse(json) as LegacyReconciliationCounts;
  return {
    seat, declared: parse(row.declared_json), observed: parse(row.observed_json), delta: parse(row.delta_json),
    status: row.status,
  };
}

function emptySeat(seat: string, billed: BilledSeatTotals | undefined): LiveSeatScorecard {
  const pool = scorecardSeatPool(seat);
  return {
    seat, reviewMode: pool === null ? null : "agentic-repo", pool,
    totalRounds: 0, attemptedRounds: 0, reviewedRounds: 0, unavailableRounds: 0, noOutputRounds: 0, timedOutRounds: 0,
    configErrorRounds: 0, harnessErrorRounds: 0, comparableRounds: 0, excludedNonComparableRounds: 0,
    hits: 0, misses: 0, falsePositives: 0, hallucinations: 0, uniqueCatches: 0, corroboratedCatches: 0, acceptedFindings: 0,
    knownCostUsd: 0, unmeteredCostRounds: 0, reliabilityRate: null, hitRate: null, falsePositiveRate: null,
    ...(billed ?? { billedCostUsd: 0, billedRounds: 0, billedUnmeteredRounds: 0 }),
    uniqueCatchRate: null, corroborationRate: null, costPerFindingUsd: null,
    comparativeStatus: "no-comparable-data", reason: noComparisonReason,
  };
}

function mergeSeat(
  live: LiveSeatScorecard, liveComparable: ScorecardFindingCounts, legacy: LegacyScore | undefined,
  reconciliation: LegacyReconciliation | null, filtered: boolean,
): ReconciledSeatScorecard {
  const qualityStatus = reconciliation === null ? (filtered ? "not-applicable" : "exact")
    : reconciliation.status === "matched" ? "exact" : "lower-bound";
  if (legacy === undefined) {
    return { ...live, legacyHistory: { ...exactHistory(), ...(reconciliation === null ? {} : { qualityStatus, reconciliation }) } };
  }
  const attributionStatus = legacy.hits > 0 || legacy.unknownAttributionRows > 0 ? "lower-bound" : "exact";
  const comparableRounds = live.comparableRounds + legacy.comparableRounds;
  const attemptedRounds = live.attemptedRounds + legacy.totalRounds - legacy.unavailableRounds;
  const reviewedRounds = live.reviewedRounds + legacy.reviewedRounds;
  const misses = live.misses + legacy.misses;
  const acceptedFindings = live.acceptedFindings + legacy.acceptedFindings;
  const knownCostUsd = live.knownCostUsd + legacy.knownCostUsd;
  const unmeteredCostRounds = live.unmeteredCostRounds + legacy.unmeteredCostRounds;
  // Legacy counts are comparable-era by construction, so they join the comparable rate basis.
  const hits = liveComparable.hits + legacy.hits;
  const falsePositives = liveComparable.falsePositives + legacy.falsePositives;
  const surfaced = hits + falsePositives + liveComparable.hallucinations + legacy.hallucinations;
  const comparable = comparableRounds > 0;
  const qualityRate = (numerator: number, denominator: number) =>
    comparable && qualityStatus !== "lower-bound" ? ratio(numerator, denominator) : null;
  const attributionRate = (numerator: number) => comparable && attributionStatus === "exact" ? ratio(numerator, hits) : null;
  // The pinned merge carries no reviewMode or pool for a seat with legacy rows.
  return {
    seat: live.seat,
    totalRounds: live.totalRounds + legacy.totalRounds,
    attemptedRounds,
    reviewedRounds,
    unavailableRounds: live.unavailableRounds + legacy.unavailableRounds,
    noOutputRounds: live.noOutputRounds + legacy.noOutputRounds,
    timedOutRounds: live.timedOutRounds,
    reliabilityRate: ratio(reviewedRounds, attemptedRounds),
    configErrorRounds: live.configErrorRounds + legacy.configErrorRounds,
    harnessErrorRounds: live.harnessErrorRounds + legacy.harnessErrorRounds,
    comparableRounds,
    excludedNonComparableRounds: live.excludedNonComparableRounds + legacy.excludedNonComparableRounds,
    hits: live.hits + legacy.hits,
    misses,
    falsePositives: live.falsePositives + legacy.falsePositives,
    hallucinations: live.hallucinations + legacy.hallucinations,
    uniqueCatches: live.uniqueCatches + legacy.knownUniqueMinimum,
    corroboratedCatches: live.corroboratedCatches + legacy.knownCorroboratedMinimum,
    hitRate: qualityRate(hits, surfaced + misses),
    falsePositiveRate: qualityRate(falsePositives, surfaced),
    uniqueCatchRate: attributionRate(liveComparable.uniqueCatches + legacy.knownUniqueMinimum),
    corroborationRate: attributionRate(liveComparable.corroboratedCatches + legacy.knownCorroboratedMinimum),
    acceptedFindings,
    knownCostUsd,
    unmeteredCostRounds,
    billedCostUsd: live.billedCostUsd + legacy.knownCostUsd,
    billedRounds: live.billedRounds + legacy.totalRounds,
    billedUnmeteredRounds: live.billedUnmeteredRounds + legacy.unmeteredCostRounds,
    costPerFindingUsd: unmeteredCostRounds === 0 ? ratio(knownCostUsd, acceptedFindings) : null,
    comparativeStatus: comparable ? "comparable" : "no-comparable-data",
    reason: comparable ? null : noComparisonReason,
    legacyHistory: {
      contributingRows: legacy.contributingRows,
      provenanceOnlyRows: legacy.provenanceOnlyRows,
      knownUniqueMinimum: legacy.knownUniqueMinimum,
      knownCorroboratedMinimum: legacy.knownCorroboratedMinimum,
      unknownAttributionRows: legacy.unknownAttributionRows,
      attributionStatus,
      qualityStatus,
      reconciliation,
    },
  };
}

/** Live scorecard with active legacy batch rows folded in, so retired and renamed seats keep their history. */
export function queryReconciledScorecard(database: DatabaseSync, filters: ScorecardFilters, revisionFive: boolean): ReconciledScorecard {
  const { scorecard: live, billedBySeat } = readLiveScorecard(database, filters, revisionFive);
  const liveBySeat = new Map(live.seats.map((seat) => [seat.seat, seat]));
  const legacyBySeat = new Map(readLegacyScores(database, filters).map((score) => [score.seat, score]));
  const comparableBySeat = Map.groupBy(
    live.rounds.flatMap((round) => round.seats).filter((seat) => seat.comparable), (seat) => seat.seat);
  const filtered = filters.repo !== undefined || filters.from !== undefined || filters.to !== undefined;
  const seats = [...new Set([...liveBySeat.keys(), ...legacyBySeat.keys()])]
    .sort((left, right) => left.localeCompare(right))
    .map((seat) => mergeSeat(
      liveBySeat.get(seat) ?? emptySeat(seat, billedBySeat.get(seat)), countFindings(comparableBySeat.get(seat) ?? []), legacyBySeat.get(seat),
      filtered ? null : readReconciliation(database, seat), filtered,
    ));
  const lowerBound = seats.some(({ legacyHistory }) =>
    legacyHistory.qualityStatus === "lower-bound" || legacyHistory.attributionStatus === "lower-bound");
  const anyComparable = seats.some((seat) => seat.comparativeStatus === "comparable");
  return { ...live, status: lowerBound ? "lower-bound" : anyComparable ? "ok" : "no-comparable-data", seats };
}
