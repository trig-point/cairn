import type { ReviewDurationSource, SeatOutcome } from "@cairn/contract/review-panel";
import type { ReviewTouch } from "@cairn/contract/tracked-work";
import type { ReviewSettingsUsed } from "@cairn/contract";
export { currentEnvelopeVersion, scoreBucket } from "@cairn/contract/review-panel";
export type { ScoreSemantics, SeatOutcome } from "@cairn/contract/review-panel";

export const legacyEnvelopeVersion = 7;
export type EventVerdict = "pass" | "block" | "skipped" | "unavailable" | "unresolved" | "error" | "no-op";

export const roundVerdicts: ReadonlySet<unknown> = new Set(["SHIP", "HOLD"]);
export type RoundVerdict = "SHIP" | "HOLD";

export type FindingAssessment = "accepted" | "false_positive" | "hallucination" | "unadjudicated";
export interface ReviewFinding {
  readonly id: string;
  readonly summary: string;
  readonly severity: "high" | "medium" | "low";
  readonly locations: readonly string[];
  readonly foundBy: string;
  readonly corroboratedBy: readonly string[];
  readonly assessment?: FindingAssessment | undefined;
  readonly critical?: boolean | undefined;
  readonly touches?: readonly ReviewTouch[] | undefined;
  /** Why it was rejected. */
  readonly reason?: string | undefined;
}
export interface SeatCensus {
  readonly seatId: string;
  readonly outcome: SeatOutcome;
  readonly askedModel?: string | undefined;
  readonly askedEffort?: string | null | undefined;
  readonly startedAt?: string | undefined;
  readonly durationMs?: number | undefined;
  readonly durationSource?: ReviewDurationSource | undefined;
  readonly timedOut?: boolean | undefined;
  /** Set by the recorder where a seat's vote depends on the run. */
  readonly voteWeight?: 0 | 1 | undefined;
  readonly inspected: readonly string[];
  readonly costUsd?: number | null | undefined;
}
export function normalizeAskedEffort(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}
export function findingAssessment(finding: ReviewFinding): FindingAssessment {
  return finding.assessment ?? "unadjudicated";
}
export interface ReviewRoundInput {
  readonly version?: number | undefined;
  readonly modelSettings?: ReviewSettingsUsed | undefined;
  /** The producing service version; explicit null means none was recorded, so none is stamped. */
  readonly reviewServiceVersion?: string | null | undefined;
  readonly correlationId: string;
  readonly repo: string;
  readonly targetRef: string;
  readonly pr?: number | undefined;
  readonly changedFiles: readonly string[];
  readonly selectedSeatIds?: readonly string[] | undefined;
  readonly fastSeatIds?: readonly string[] | undefined;
  readonly expectedSeats?: number | undefined;
  /** Set by the recorder of a run whose Neon seat had a vote. */
  readonly neonVotes?: boolean | undefined;
  readonly census: readonly SeatCensus[];
  readonly findings: readonly ReviewFinding[];
  readonly adjudicator?: string | undefined;
  readonly supersedesRoundKey?: string | undefined;
  readonly runs?: readonly { readonly machine: string; readonly runId: string }[] | undefined;
  readonly declinedHolds?: readonly { readonly machine: string; readonly runId: string; readonly reviewer: string; readonly reason: string }[] | undefined;
  readonly verdictsBySeat?: Readonly<Record<string, EventVerdict>> | undefined;
  readonly warnedFamilyIds?: readonly string[] | undefined;
  readonly disposition?: "needs-rewrite" | undefined;
  readonly dispositionReason?: string | undefined;
  readonly survivingRequirements?: string | undefined;
  readonly roundVerdict?: RoundVerdict | undefined;
}

export function isStringArray(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index) || typeof value[index] !== "string") return false;
  }
  return true;
}

export function isPrNumber(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
