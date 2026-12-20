import type { DatabaseSync } from "node:sqlite";
import { activeReviewRoundClause, selectRepo } from "./query-review.ts";
import { canonicalReviewSeatId } from "./round/payload.ts";
import { scorecardSeatPool } from "./scorecard-seat-metadata.ts";
import type {
  BilledSeatTotals, LiveScorecard, LiveSeatScorecard, ScorecardFilters, ScorecardFindingCounts, ScorecardRound, ScorecardRoundSeat,
} from "./scorecard-types.ts";

interface SeatTotals {
  readonly seat: string;
  readonly totalRounds: number;
  readonly attemptedRounds: number;
  readonly reviewedRounds: number;
  readonly unavailableRounds: number;
  readonly noOutputRounds: number;
  readonly timedOutRounds: number;
  readonly configErrorRounds: number;
  readonly harnessErrorRounds: number;
  readonly comparableRounds: number;
  readonly excludedNonComparableRounds: number;
  readonly knownCostUsd: number;
  readonly unmeteredCostRounds: number;
}

interface RoundSeatRow extends ScorecardFindingCounts {
  readonly roundKey: string;
  readonly recordedAt: string;
  readonly seat: string;
  readonly scoreable: 0 | 1;
}

export function scorecardRoundSelection(database: DatabaseSync, filters: ScorecardFilters) {
  const { clauses, parameters } = scorecardWindow(database, filters);
  return { where: [activeReviewRoundClause("rr"), ...clauses].join(" AND "), parameters };
}

function scorecardWindow(database: DatabaseSync, filters: ScorecardFilters) {
  const clauses: string[] = [];
  const parameters: string[] = [];
  if (filters.repo !== undefined) {
    const repos = selectRepo(database, filters.repo);
    clauses.push(`rr.repo IN (${repos.map(() => "?").join(", ")})`);
    parameters.push(...repos);
  }
  if (filters.from !== undefined) {
    clauses.push("rr.recorded_at >= ?");
    parameters.push(filters.from);
  }
  if (filters.to !== undefined) {
    clauses.push("rr.recorded_at <= ?");
    parameters.push(filters.to);
  }
  return { clauses, parameters };
}

function scorecardSelection(database: DatabaseSync, filters: ScorecardFilters, revisionFive: boolean) {
  const { clauses, parameters } = scorecardWindow(database, filters);
  if (filters.seat !== undefined) {
    clauses.push("rs.seat_id IN (?, ?)");
    parameters.push(filters.seat, canonicalReviewSeatId(filters.seat));
  }
  const timedOut = revisionFive ? `CASE WHEN rs.timed_out = 1 THEN NOT EXISTS (
    SELECT 1 FROM json_each(rr.payload_json, '$.census') entry
    WHERE json_extract(entry.value, '$.seatId') = rs.seat_id
      AND json_extract(entry.value, '$.outcome.phase') = 'readiness'
  ) ELSE 0 END` : "rs.timed_out";
  return {
    parameters,
    selectedSeats: `WITH window_seats AS (
      SELECT rr.round_key, rr.recorded_at, rr.comparable, rs.seat_id, rs.outcome_status, ${timedOut} AS timed_out,
        rs.cost_usd, rs.in_model_hit_rate = 1 AND rs.has_inspected_scope = 1 AS eligible,
        ${activeReviewRoundClause("rr")} AS active
      FROM review_round rr JOIN review_seat rs ON rs.round_key = rr.round_key
      ${clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`}
    ), selected_seats AS (
      SELECT * FROM window_seats WHERE active
    )`,
  };
}

const unavailable = "outcome_status IN ('unavailable', 'signed_out', 'quota_exhausted')";

function readBilledTotals(database: DatabaseSync, selection: ReturnType<typeof scorecardSelection>) {
  const rows = database.prepare(`${selection.selectedSeats}
    SELECT seat_id AS seat, COALESCE(SUM(cost_usd), 0) AS billedCostUsd, COUNT(*) AS billedRounds,
      COUNT(*) FILTER (WHERE NOT (${unavailable}) AND cost_usd IS NULL) AS billedUnmeteredRounds
    FROM window_seats
    GROUP BY seat_id`).all(...selection.parameters) as unknown as (BilledSeatTotals & { seat: string })[];
  return new Map(rows.map(({ seat, ...totals }) => [seat, totals]));
}

function readSeatTotals(database: DatabaseSync, selection: ReturnType<typeof scorecardSelection>): SeatTotals[] {
  return database.prepare(`${selection.selectedSeats}
    SELECT seat_id AS seat,
      COUNT(*) AS totalRounds,
      COUNT(*) FILTER (WHERE NOT (${unavailable})) AS attemptedRounds,
      COUNT(*) FILTER (WHERE outcome_status = 'reviewed') AS reviewedRounds,
      COUNT(*) FILTER (WHERE ${unavailable}) AS unavailableRounds,
      COUNT(*) FILTER (WHERE outcome_status = 'no_output') AS noOutputRounds,
      COUNT(*) FILTER (WHERE timed_out = 1) AS timedOutRounds,
      COUNT(*) FILTER (WHERE outcome_status IN ('config_error', 'truncated')) AS configErrorRounds,
      COUNT(*) FILTER (WHERE outcome_status IN ('harness_error', 'eval_void')) AS harnessErrorRounds,
      COUNT(*) FILTER (WHERE comparable = 1 AND eligible) AS comparableRounds,
      COUNT(*) FILTER (WHERE comparable = 0 AND eligible) AS excludedNonComparableRounds,
      COALESCE(SUM(cost_usd), 0) AS knownCostUsd,
      COUNT(*) FILTER (WHERE NOT (${unavailable}) AND cost_usd IS NULL) AS unmeteredCostRounds
    FROM selected_seats
    GROUP BY seat_id`).all(...selection.parameters) as unknown as SeatTotals[];
}

function readRoundSeatRows(database: DatabaseSync, selection: ReturnType<typeof scorecardSelection>): RoundSeatRow[] {
  return database.prepare(`${selection.selectedSeats}, scored AS (
    SELECT selected.round_key, selected.recorded_at, selected.seat_id,
      selected.comparable = 1 AND selected.eligible AS scoreable,
      finding.assessment, mine.seat_id IS NOT NULL AS caught,
      (SELECT COUNT(*) FROM review_finding_source all_sources
       WHERE all_sources.round_key = finding.round_key AND all_sources.finding_id = finding.finding_id) AS source_count
    FROM selected_seats selected
    LEFT JOIN review_finding finding ON selected.eligible AND finding.round_key = selected.round_key
    LEFT JOIN review_finding_source mine ON mine.round_key = finding.round_key
      AND mine.finding_id = finding.finding_id AND mine.seat_id = selected.seat_id
  )
  SELECT round_key AS roundKey, recorded_at AS recordedAt, seat_id AS seat, scoreable,
    COUNT(*) FILTER (WHERE assessment = 'accepted' AND caught) AS hits,
    COUNT(*) FILTER (WHERE assessment = 'accepted' AND NOT caught AND scoreable) AS misses,
    COUNT(*) FILTER (WHERE assessment = 'false_positive' AND caught) AS falsePositives,
    COUNT(*) FILTER (WHERE assessment = 'hallucination' AND caught) AS hallucinations,
    COUNT(*) FILTER (WHERE assessment = 'accepted' AND caught AND source_count = 1) AS uniqueCatches,
    COUNT(*) FILTER (WHERE assessment = 'accepted' AND caught AND source_count > 1) AS corroboratedCatches
  FROM scored GROUP BY round_key, recorded_at, seat_id, scoreable
  ORDER BY recorded_at, round_key, seat_id`).all(...selection.parameters) as unknown as RoundSeatRow[];
}

export const noComparisonReason =
  "no-comparison-source: this selection contains no round where this seat and a peer both produced reviews";

export function countFindings(rows: readonly ScorecardRoundSeat[]): ScorecardFindingCounts {
  let hits = 0;
  let misses = 0;
  let falsePositives = 0;
  let hallucinations = 0;
  let uniqueCatches = 0;
  let corroboratedCatches = 0;
  for (const row of rows) {
    hits += row.hits;
    misses += row.misses;
    falsePositives += row.falsePositives;
    hallucinations += row.hallucinations;
    uniqueCatches += row.uniqueCatches;
    corroboratedCatches += row.corroboratedCatches;
  }
  return { hits, misses, falsePositives, hallucinations, uniqueCatches, corroboratedCatches };
}

export function ratio(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator;
}

function scoreSeat(
  totals: SeatTotals, billed: BilledSeatTotals, rounds: readonly ScorecardRoundSeat[], revisionFive: boolean,
): LiveSeatScorecard {
  const findings = countFindings(rounds);
  const comparable = countFindings(rounds.filter((round) => round.comparable));
  const surfaced = comparable.hits + comparable.falsePositives + comparable.hallucinations;
  const pool = scorecardSeatPool(totals.seat, revisionFive);
  return {
    seat: totals.seat,
    reviewMode: pool === null ? null : "agentic-repo",
    pool,
    totalRounds: totals.totalRounds,
    reviewedRounds: totals.reviewedRounds,
    unavailableRounds: totals.unavailableRounds,
    noOutputRounds: totals.noOutputRounds,
    configErrorRounds: totals.configErrorRounds,
    harnessErrorRounds: totals.harnessErrorRounds,
    attemptedRounds: totals.attemptedRounds,
    timedOutRounds: totals.timedOutRounds,
    reliabilityRate: ratio(totals.reviewedRounds, totals.attemptedRounds),
    comparableRounds: totals.comparableRounds,
    excludedNonComparableRounds: totals.excludedNonComparableRounds,
    hits: findings.hits,
    misses: findings.misses,
    falsePositives: findings.falsePositives,
    hallucinations: findings.hallucinations,
    uniqueCatches: findings.uniqueCatches,
    corroboratedCatches: findings.corroboratedCatches,
    hitRate: ratio(comparable.hits, surfaced + comparable.misses),
    falsePositiveRate: ratio(comparable.falsePositives, surfaced),
    uniqueCatchRate: ratio(comparable.uniqueCatches, comparable.hits),
    corroborationRate: ratio(comparable.corroboratedCatches, comparable.hits),
    acceptedFindings: findings.hits,
    knownCostUsd: totals.knownCostUsd,
    unmeteredCostRounds: totals.unmeteredCostRounds,
    ...billed,
    costPerFindingUsd: totals.unmeteredCostRounds === 0 ? ratio(totals.knownCostUsd, findings.hits) : null,
    comparativeStatus: totals.comparableRounds > 0 ? "comparable" : "no-comparable-data",
    reason: totals.comparableRounds > 0 ? null : noComparisonReason,
  };
}

export function queryLiveScorecard(database: DatabaseSync, filters: ScorecardFilters, revisionFive = false): LiveScorecard {
  return readLiveScorecard(database, filters, revisionFive).scorecard;
}

export function readLiveScorecard(database: DatabaseSync, filters: ScorecardFilters, revisionFive: boolean) {
  const selection = scorecardSelection(database, filters, revisionFive);
  const billedBySeat = readBilledTotals(database, selection);
  const rounds = new Map<string, ScorecardRound & { seats: ScorecardRoundSeat[] }>();
  for (const row of readRoundSeatRows(database, selection)) {
    const { roundKey, recordedAt } = row;
    const round = rounds.get(roundKey) ?? { roundKey, recordedAt, seats: [] };
    round.seats.push({
      seat: row.seat,
      comparable: row.scoreable === 1,
      hits: row.hits,
      misses: row.misses,
      falsePositives: row.falsePositives,
      hallucinations: row.hallucinations,
      uniqueCatches: row.uniqueCatches,
      corroboratedCatches: row.corroboratedCatches,
    });
    rounds.set(roundKey, round);
  }
  const seatsById = Map.groupBy([...rounds.values()].flatMap((round) => round.seats), (seat) => seat.seat);
  const seats = readSeatTotals(database, selection)
    .map((totals) => {
      const seatRounds = seatsById.get(totals.seat);
      if (seatRounds === undefined) throw new Error(`Scorecard is missing rounds for seat ${totals.seat}`);
      const billed = billedBySeat.get(totals.seat);
      if (billed === undefined) throw new Error(`Scorecard is missing billing totals for seat ${totals.seat}`);
      return scoreSeat(totals, billed, seatRounds, revisionFive);
    })
    .sort((left, right) => left.seat.localeCompare(right.seat));
  const scorecard: LiveScorecard = {
    status: seats.some((seat) => seat.comparativeStatus === "comparable") ? "ok" : "no-comparable-data",
    seats,
    interval: { from: filters.from ?? null, to: filters.to ?? null },
    rounds: [...rounds.values()],
  };
  return { scorecard, billedBySeat };
}
