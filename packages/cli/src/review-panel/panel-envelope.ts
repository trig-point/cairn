import type { ReviewSeatResult } from "@cairn/critic-harness";
import { join } from "node:path";
import {
  currentEnvelopeVersion, isMuseRefusal, panelSeatVerdict, previousReviewEnvelopeVersion, scoreBucket,
  type ReviewDurationSource, type ReviewPool, type ScoreSemantics, type SeatOutcome,
} from "@cairn/contract/review-panel";
import type { PullRequestAgentRecord } from "@cairn/contract/review-history-tools";
import { REVIEW_SERVICE_VERSION } from "@cairn/review-store";
import { atomicWriteReviewArtifact, ensureReviewRunDirectory } from "./run-state.ts";

type ReviewVerdict = "SHIP" | "HOLD";
type Billing = "work" | "personal";
interface SeatRoute {
  readonly kind: "gateway" | "direct" | "host" | "pool";
  readonly baseUrl?: string | undefined;
}

export interface PanelSeatResult {
  readonly seat: {
    readonly id: string;
    readonly displayName: string;
    readonly model: string;
    readonly metered: boolean;
    readonly transport: "agentic-harness" | "cli";
    readonly voteWeight?: 0;
  };
  readonly route?: SeatRoute;
  /** The seat was never set up on this machine, so no vote was expected of it. */
  readonly notSetUp?: true;
  readonly startedAt: string;
  readonly durationMs: number;
  readonly durationSource: ReviewDurationSource;
  readonly timedOut: boolean;
  readonly idleStalls?: NonNullable<ReviewSeatResult["idleStalls"]>;
  readonly outcome: SeatOutcome;
}

interface SeatResultPayload extends Omit<PanelSeatResult, "seat" | "outcome" | "route" | "idleStalls"> {
  readonly id: string;
  readonly displayName: string;
  readonly model: string;
  readonly metered: boolean;
  /** Set only on a seat that does not vote. */
  readonly voteWeight?: 0;
  readonly outcome: SeatOutcome & {
    readonly verdict: ReviewVerdict | null;
    readonly routeKind?: SeatRoute["kind"];
    readonly endpoint?: string;
    readonly idleStalls?: PanelSeatResult["idleStalls"];
  };
  readonly score: ScoreSemantics;
}

interface FinalDisposition {
  readonly disposition: "needs-rewrite";
  readonly dispositionReason: string;
  readonly survivingRequirements: string;
}

interface BillingRecord {
  readonly detected: Billing;
  readonly requested: Billing;
  readonly overridden: boolean;
  readonly useGateway: boolean;
  readonly chargedPools: readonly ReviewPool[];
  readonly gatewayBaseUrl?: string;
  readonly warnings: readonly string[];
}

interface SeatSettlementError {
  readonly seatId: string;
  readonly reason: string;
}

interface EnvelopeInput {
  readonly targetBranch: string;
  readonly baseRef: string;
  readonly snapshot: { readonly headSha: string; readonly treeClean: boolean } | null;
  readonly billing: BillingRecord;
  readonly selectedSeatIds: readonly string[];
  readonly expectedSeats: number;
  readonly finalDisposition?: FinalDisposition;
  readonly sidecarRunDir?: string | null;
  readonly sidecarErrors?: readonly SeatSettlementError[];
  readonly stopReason?: string | undefined;
  readonly filesNotInPatch?: readonly string[];
  readonly pullRequestAgent?: PullRequestAgentRecord | undefined;
}

export interface PanelEnvelope extends Partial<FinalDisposition> {
  readonly version: typeof currentEnvelopeVersion | typeof previousReviewEnvelopeVersion;
  /** The PR review service version that produced this envelope. Results written by earlier releases have none. */
  readonly reviewServiceVersion?: string;
  readonly targetBranch: string;
  readonly baseRef: string;
  readonly headSha: string | null;
  readonly treeClean: boolean | null;
  readonly panelStatus: "passed" | "failed";
  /** Voting seats that gave a SHIP or HOLD. Results written by earlier releases have none. */
  readonly verdictSeatCount?: number;
  readonly billing: BillingRecord;
  readonly expectedSeats: number;
  readonly selectedSeatIds: readonly string[];
  readonly sidecarRunDir: string | null;
  readonly sidecarErrors: readonly SeatSettlementError[];
  readonly seats: readonly SeatResultPayload[];
  /** Set only on a round that stopped early. */
  readonly stopReason?: string;
  /** Changed files the caller left out of the patch. */
  readonly filesNotInPatch?: readonly string[];
  readonly pullRequestAgent?: PullRequestAgentRecord;
}

function reviewVerdict(outcome: SeatOutcome): ReviewVerdict | null {
  return panelSeatVerdict(outcome.status, outcome.status === "reviewed" ? outcome.text : "");
}

export const noReviewerVerdict = "No reviewer gave a verdict.";

export function countCompleteReviews(results: readonly Readonly<{ outcome: SeatOutcome }>[]): number {
  return results.filter(({ outcome }) => reviewVerdict(outcome) !== null).length;
}

/** A recorded 0 says no seat finished a review, so it is left out when a seat's exit could not be verified. */
export function recordedReviewCount(seats: readonly Readonly<{ counted: SeatOutcome; unverified: boolean }>[]): number | undefined {
  const count = countCompleteReviews(seats.map(seat => ({ outcome: seat.counted })));
  return count === 0 && seats.some(seat => seat.unverified) ? undefined : count;
}

function serializeSeatResult(result: PanelSeatResult): SeatResultPayload {
  const { seat, outcome, route } = result;
  const endpoint = route?.baseUrl === undefined ? null : URL.parse(route.baseUrl);
  if (endpoint) {
    endpoint.username = "";
    endpoint.password = "";
  }
  return {
    id: seat.id,
    displayName: seat.displayName,
    model: seat.model,
    metered: seat.metered,
    ...(seat.voteWeight === 0 && { voteWeight: 0 as const }),
    ...(result.notSetUp && { notSetUp: true as const }),
    startedAt: result.startedAt,
    durationMs: result.durationMs,
    durationSource: result.durationSource,
    timedOut: result.timedOut,
    outcome: {
      ...outcome, verdict: reviewVerdict(outcome),
      ...(route && { routeKind: route.kind }),
      ...(endpoint && { endpoint: endpoint.href }),
      ...(result.idleStalls && { idleStalls: result.idleStalls }),
    },
    score: scoreBucket(outcome),
  };
}

/** Whether this many verdicts form a strict majority of the voting seats. */
export function hasPanelMajority(verdictCount: number, votingCount: number): boolean {
  return verdictCount > votingCount / 2;
}

function panelVerdicts(results: readonly PanelSeatResult[], selectedSeatIds: readonly string[]): Pick<PanelEnvelope, "panelStatus" | "verdictSeatCount"> {
  const observerIds = new Set(results.filter(({ seat }) => seat.voteWeight === 0).map(({ seat }) => seat.id));
  const votingSeatIds = selectedSeatIds.filter(id => !observerIds.has(id));
  const verdictSeatCount = countCompleteReviews(results.filter(({ seat }) => votingSeatIds.includes(seat.id)));
  return { panelStatus: hasPanelMajority(verdictSeatCount, votingSeatIds.length) ? "passed" : "failed", verdictSeatCount };
}

export function buildPanelEnvelope(results: readonly PanelSeatResult[], input: EnvelopeInput): PanelEnvelope {
  return {
    version: results.some(({ outcome }) => isMuseRefusal(outcome.status)) ? currentEnvelopeVersion : previousReviewEnvelopeVersion,
    reviewServiceVersion: REVIEW_SERVICE_VERSION,
    targetBranch: input.targetBranch,
    baseRef: input.baseRef,
    headSha: input.snapshot?.headSha ?? null,
    treeClean: input.snapshot?.treeClean ?? null,
    ...panelVerdicts(results, input.selectedSeatIds),
    billing: input.billing,
    expectedSeats: input.expectedSeats,
    selectedSeatIds: [...input.selectedSeatIds],
    sidecarRunDir: input.sidecarRunDir ?? null,
    sidecarErrors: input.sidecarErrors ?? [],
    ...input.finalDisposition,
    ...(input.stopReason !== undefined && { stopReason: input.stopReason }),
    ...(input.filesNotInPatch && { filesNotInPatch: input.filesNotInPatch }),
    ...(input.pullRequestAgent && { pullRequestAgent: input.pullRequestAgent }),
    seats: results.map(serializeSeatResult),
  };
}

export function writeSeatSidecar(runDirectory: string, result: PanelSeatResult): void {
  ensureReviewRunDirectory(runDirectory);
  const filename = `${encodeURIComponent(result.seat.id)}.json`;
  atomicWriteReviewArtifact(join(runDirectory, filename), serializeSeatResult(result));
}
