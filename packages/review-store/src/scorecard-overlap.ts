import type { DatabaseSync } from "node:sqlite";
import { canonicalReviewSeatId } from "./round/payload.ts";
import { queryReconciledScorecard } from "./scorecard-legacy.ts";
import { scorecardRosterSeatIds } from "./scorecard-seat-metadata.ts";
import { scorecardRoundSelection } from "./scorecard.ts";
import type {
  ReconciledSeatScorecard, ReviewScorecard, ScorecardFilters, SeatOverlap, SeatOverlapIdentityBasis, SeatOverlapPair,
} from "./scorecard-types.ts";

const basisLabels: Readonly<Record<SeatOverlapIdentityBasis, string>> = {
  "per-round-corroboration": "per-round corroboration",
  "two-layer-finding-clustering": "two-layer finding clustering",
};

export function seatOverlapBasisLabel(basis: SeatOverlapIdentityBasis | null): string {
  return basis === null ? "no-comparable-data" : basisLabels[basis];
}

function sourcePairs(
  database: DatabaseSync,
  where: string,
  parameters: readonly string[],
  basis: SeatOverlapIdentityBasis,
  seats: readonly string[],
): SeatOverlapPair[] {
  // Visiting exact edges first lets SQLite look up sources by round and finding ID.
  const sources = basis === "per-round-corroboration" ? `
    JOIN review_finding_source first_source ON first_source.round_key = rr.round_key
    JOIN review_finding_source second_source ON second_source.round_key = rr.round_key
      AND second_source.finding_id = first_source.finding_id AND first_source.seat_id < second_source.seat_id
  ` : `
    JOIN review_finding_pair pair ON pair.round_key = rr.round_key AND pair.verdict = 'exact-same'
    CROSS JOIN review_finding_source first_source ON first_source.round_key = rr.round_key AND first_source.finding_id = pair.finding_low
    CROSS JOIN review_finding_source second_source ON second_source.round_key = rr.round_key AND second_source.finding_id = pair.finding_high
  `;
  const seatClause = seats.length === 0 ? "" : " AND (first_source.seat_id IN (?, ?) OR second_source.seat_id IN (?, ?))";
  const rows = database.prepare(`
    SELECT first_source.seat_id AS firstSeat, second_source.seat_id AS secondSeat, COUNT(*) AS sameFindingCount
    FROM review_round rr
    ${sources}
    WHERE ${where} AND first_source.seat_id != second_source.seat_id${seatClause}
    GROUP BY first_source.seat_id, second_source.seat_id
  `).all(...parameters, ...seats, ...seats) as unknown as SeatOverlapPair[];
  const counts = new Map<string, SeatOverlapPair>();
  for (const row of rows) {
    const [firstSeat, secondSeat] = row.firstSeat < row.secondSeat
      ? [row.firstSeat, row.secondSeat] : [row.secondSeat, row.firstSeat];
    const key = JSON.stringify([firstSeat, secondSeat]);
    const previous = counts.get(key);
    counts.set(key, { firstSeat, secondSeat, sameFindingCount: (previous?.sameFindingCount ?? 0) + row.sameFindingCount });
  }
  return [...counts.values()].sort((left, right) =>
    left.firstSeat.localeCompare(right.firstSeat) || left.secondSeat.localeCompare(right.secondSeat));
}

function querySeatOverlap(database: DatabaseSync, filters: ScorecardFilters, seats: readonly string[]): SeatOverlap {
  const { where, parameters } = scorecardRoundSelection(database, filters);
  const comparableWhere = `rr.comparable = 1 AND ${where}`;
  const rounds = database.prepare(`
    SELECT CASE WHEN identity_run.round_key IS NULL THEN 'per-round-corroboration'
                ELSE 'two-layer-finding-clustering' END AS identityBasis
    FROM review_round rr
    LEFT JOIN review_finding_identity_run identity_run ON identity_run.round_key = rr.round_key
    WHERE ${comparableWhere}
    ORDER BY rr.recorded_at, rr.round_key
  `).iterate(...parameters) as IterableIterator<{ identityBasis: SeatOverlapIdentityBasis }>;
  let identityBasis: SeatOverlapIdentityBasis | undefined;
  let comparableRounds = 0;
  for (const round of rounds) {
    if (identityBasis !== undefined && identityBasis !== round.identityBasis) {
      return { status: "refused", identityBasis: null, pairs: [], comparableRounds: 0,
        reason: `selected rounds use incompatible identity bases: ${basisLabels[identityBasis]} and ${basisLabels[round.identityBasis]}` };
    }
    identityBasis = round.identityBasis;
    comparableRounds++;
  }
  if (identityBasis === undefined) {
    return { status: "no-comparable-data", identityBasis: null, pairs: [], comparableRounds: 0,
      reason: "no selected comparable round has a finding-identity basis" };
  }
  return { status: "ok", identityBasis, pairs: sourcePairs(database, comparableWhere, parameters, identityBasis, seats),
    comparableRounds, reason: null };
}

function driftSeatIds(seats: readonly ReconciledSeatScorecard[], candidates: readonly string[], revisionFive: boolean): readonly string[] {
  const scoredSeats = seats.map(({ seat }) => seat);
  if (candidates.length > 0) {
    const matched = scoredSeats.filter((seat) => candidates.includes(seat));
    return matched.length > 0 ? matched : candidates.slice(-1);
  }
  return [...new Set([...scorecardRosterSeatIds(revisionFive), ...scoredSeats])].sort((left, right) => left.localeCompare(right));
}

export function queryScorecard(database: DatabaseSync, filters: ScorecardFilters, revisionFive: boolean): ReviewScorecard {
  const { status, seats, interval, rounds } = queryReconciledScorecard(database, filters, revisionFive);
  const candidates = filters.seat === undefined ? [] : [filters.seat, canonicalReviewSeatId(filters.seat)];
  return { status, seats, seatOverlap: querySeatOverlap(database, filters, candidates), interval, rounds,
    driftSeatIds: driftSeatIds(seats, candidates, revisionFive) };
}
