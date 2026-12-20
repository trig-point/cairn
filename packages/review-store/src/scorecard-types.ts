import type { ReviewPool } from "@cairn/contract/review-panel";

export interface ScorecardFilters {
  readonly repo?: string | undefined;
  readonly seat?: string | undefined;
  readonly from?: string | undefined;
  readonly to?: string | undefined;
}

export interface ScorecardFindingCounts {
  readonly hits: number;
  readonly misses: number;
  readonly falsePositives: number;
  readonly hallucinations: number;
  readonly uniqueCatches: number;
  readonly corroboratedCatches: number;
}

export interface ScorecardRoundSeat extends ScorecardFindingCounts {
  readonly seat: string;
  readonly comparable: boolean;
}

export interface ScorecardRound {
  readonly roundKey: string;
  readonly recordedAt: string;
  readonly seats: readonly ScorecardRoundSeat[];
}

export interface BilledSeatTotals {
  readonly billedCostUsd: number;
  readonly billedRounds: number;
  readonly billedUnmeteredRounds: number;
}

export interface LiveSeatScorecard extends ScorecardFindingCounts, BilledSeatTotals {
  readonly seat: string;
  readonly reviewMode: "agentic-repo" | "diff-only" | null;
  readonly pool: ReviewPool | null;
  readonly totalRounds: number;
  readonly attemptedRounds: number;
  readonly reviewedRounds: number;
  readonly unavailableRounds: number;
  readonly noOutputRounds: number;
  readonly timedOutRounds: number;
  readonly reliabilityRate: number | null;
  readonly configErrorRounds: number;
  readonly harnessErrorRounds: number;
  readonly comparableRounds: number;
  readonly excludedNonComparableRounds: number;
  readonly hitRate: number | null;
  readonly falsePositiveRate: number | null;
  readonly uniqueCatchRate: number | null;
  readonly corroborationRate: number | null;
  readonly acceptedFindings: number;
  readonly knownCostUsd: number;
  readonly unmeteredCostRounds: number;
  readonly costPerFindingUsd: number | null;
  readonly comparativeStatus: "comparable" | "no-comparable-data";
  readonly reason: string | null;
}

export interface LegacyReconciliationCounts {
  readonly reviews: number;
  readonly hits: number;
  readonly misses: number | null;
  readonly falsePositives: number;
  readonly hallucinations: number;
  readonly unreachable: number;
}

export interface LegacyReconciliation {
  readonly seat: string;
  readonly declared: LegacyReconciliationCounts;
  readonly observed: LegacyReconciliationCounts;
  readonly delta: LegacyReconciliationCounts;
  readonly status: "matched" | "recorded-gap";
}

export interface LegacyHistory {
  readonly contributingRows: number;
  readonly provenanceOnlyRows: number;
  readonly knownUniqueMinimum: number;
  readonly knownCorroboratedMinimum: number;
  readonly unknownAttributionRows: number;
  readonly attributionStatus: "exact" | "lower-bound";
  readonly qualityStatus: "exact" | "lower-bound" | "not-applicable";
  readonly reconciliation: LegacyReconciliation | null;
}

export interface ReconciledSeatScorecard extends Omit<LiveSeatScorecard, "reviewMode" | "pool"> {
  readonly reviewMode?: LiveSeatScorecard["reviewMode"];
  readonly pool?: LiveSeatScorecard["pool"];
  readonly legacyHistory: LegacyHistory;
}

export interface ReconciledScorecard {
  readonly status: "ok" | "lower-bound" | "no-comparable-data";
  readonly seats: readonly ReconciledSeatScorecard[];
  readonly interval: LiveScorecard["interval"];
  readonly rounds: readonly ScorecardRound[];
}

export type SeatOverlapIdentityBasis = "per-round-corroboration" | "two-layer-finding-clustering";

export interface SeatOverlapPair {
  readonly firstSeat: string;
  readonly secondSeat: string;
  readonly sameFindingCount: number;
}

export interface SeatOverlap {
  readonly status: "ok" | "refused" | "no-comparable-data";
  readonly identityBasis: SeatOverlapIdentityBasis | null;
  readonly pairs: readonly SeatOverlapPair[];
  readonly comparableRounds: number;
  readonly reason: string | null;
}

export interface ReviewScorecard extends ReconciledScorecard {
  readonly seatOverlap: SeatOverlap;
  readonly driftSeatIds: readonly string[];
}

export interface LiveScorecard {
  readonly status: "ok" | "no-comparable-data";
  readonly seats: readonly LiveSeatScorecard[];
  readonly interval: { readonly from: string | null; readonly to: string | null };
  readonly rounds: readonly ScorecardRound[];
}
