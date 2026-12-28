import { findingAssessment, scoreBucket } from "./format.ts";
import type { EventVerdict, ReviewRoundInput, SeatCensus, SeatOutcome, ScoreSemantics } from "./format.ts";

type Attribution = "model" | "harness" | "environment";

export interface ReviewEvent {
  readonly schemaVersion: 1;
  readonly ts: string;
  readonly correlationId: string;
  readonly trigger: { readonly key: string; readonly detail: string };
  readonly runtime: string;
  readonly component: string;
  readonly kind: "critic" | "command";
  readonly subject: { readonly key: string; readonly items?: readonly string[] };
  readonly attribution?: Attribution;
  readonly verdict: EventVerdict;
  readonly inspected: { readonly items: readonly string[] };
  readonly reason: string;
  readonly detail: Readonly<Record<string, unknown>> & { readonly score?: ScoreSemantics };
}

const REVIEW_DETAIL_KIND = "review.v1";

export interface Comparability {
  readonly comparable: boolean;
  readonly reason: string;
  readonly comparisonSources: readonly string[];
}
export function comparability(round: ReviewRoundInput): Comparability {
  const comparisonSources = round.census
    .filter((entry) => scoreBucket(entry.outcome).inModelHitRate && entry.inspected.length > 0)
    .map((entry) => entry.seatId);
  if (comparisonSources.length >= 2) {
    return {
      comparable: true,
      reason: `${comparisonSources.length} seats produced reviews`,
      comparisonSources,
    };
  }
  return {
    comparable: false,
    reason: comparisonSources.length === 1
      ? `no-comparison-source: only ${comparisonSources[0]} reviewed, so no seat can be charged a miss`
      : "no-comparison-source: no seat produced a review",
    comparisonSources,
  };
}
function verdictFor(outcome: SeatOutcome, foundAnything: boolean, inspectedAnything: boolean): ReviewEvent["verdict"] {
  switch (outcome.status) {
    case "reviewed":
      if (foundAnything)
        return inspectedAnything ? "block" : "unresolved";
      return "pass";
    case "unavailable":
    case "signed_out":
    case "quota_exhausted":
      return "unavailable";
    case "under_delivered":
    case "no_output":
      return "unresolved";
    case "truncated":
    case "eval_void":
    case "config_error":
    case "harness_error":
      return "error";
  }
}
function attributionFor(outcome: SeatOutcome): Attribution | undefined {
  switch (outcome.status) {
    case "reviewed":
    case "under_delivered":
      return "model";
    case "harness_error":
    case "eval_void":
      return "harness";
    case "unavailable":
    case "signed_out":
    case "quota_exhausted":
    case "config_error":
    case "truncated":
      return "environment";
    case "no_output":
      return undefined;
  }
}
function reasonFor(outcome: SeatOutcome, findingCount: number): string {
  if (outcome.status === "reviewed") {
    return findingCount > 0
      ? `${findingCount} finding(s) surfaced`
      : "reviewed and surfaced no findings";
  }
  return outcome.reason;
}
type ReviewEventBase = Pick<ReviewEvent, "schemaVersion" | "ts" | "correlationId" | "trigger">;
function seatEventFor(round: ReviewRoundInput, base: ReviewEventBase, comparable: Comparability, subjectKey: string, census: SeatCensus): ReviewEvent {
  const seatFindings = census.outcome.status === "reviewed" || census.outcome.status === "under_delivered"
    ? round.findings.filter((finding) => finding.foundBy === census.seatId || finding.corroboratedBy.includes(census.seatId))
    : [];
  const acceptedSeatFindings = seatFindings.filter((finding) => findingAssessment(finding) === "accepted");
  const inspected = { items: [...census.inspected] };
  const verdict = verdictFor(census.outcome, acceptedSeatFindings.length > 0, inspected.items.length > 0);
  const attribution = attributionFor(census.outcome);
  const seatBase = {
    ...base,
    runtime: census.seatId,
    component: `critic:${census.seatId}`,
    kind: "critic" as const,
    subject: { key: subjectKey },
    ...(attribution ? { attribution } : {}),
  };
  const detail = {
    kind: REVIEW_DETAIL_KIND,
    outcomeStatus: census.outcome.status,
    score: scoreBucket(census.outcome),
    usage: "usage" in census.outcome ? census.outcome.usage : null,
    costUsd: census.costUsd ?? null,
    ...(census.startedAt === undefined ? {} : { startedAt: census.startedAt }),
    ...(census.durationMs === undefined ? {} : { durationMs: census.durationMs }),
    ...(census.durationSource === undefined ? {} : { durationSource: census.durationSource }),
    ...(census.timedOut === undefined ? {} : { timedOut: census.timedOut }),
    findings: seatFindings.map((finding) => ({
      id: finding.id,
      severity: finding.severity,
      summary: finding.summary,
      locations: [...finding.locations],
      foundBy: finding.foundBy,
      sourceRole: finding.foundBy === census.seatId ? "finder" : "corroborator",
      corroboratedBy: [...finding.corroboratedBy],
      assessment: findingAssessment(finding),
      unique: findingAssessment(finding) === "accepted" && comparable.comparable
        ? finding.corroboratedBy.length === 0
        : "inapplicable",
    })),
  };
  const reason = reasonFor(census.outcome, acceptedSeatFindings.length);
  return { ...seatBase, verdict, inspected, reason, detail };
}
function roundEventFor(round: ReviewRoundInput, base: ReviewEventBase, comparable: Comparability, selectedSeatIds: readonly string[], subjectKey: string): ReviewEvent {
  const roundReason = comparable.comparable
    ? `round complete: ${comparable.comparisonSources.length} comparison sources`
    : `round complete, rates unavailable: ${comparable.reason}`;
  const inspectedBySeats = [...new Set(round.census.flatMap((entry) => entry.inspected))];
  const roundBase = {
    ...base,
    runtime: round.adjudicator ?? "claude-code",
    component: "skill:pr_review",
    kind: "command" as const,
    subject: { key: subjectKey, items: [...round.changedFiles] },
    reason: roundReason,
    detail: {
      kind: REVIEW_DETAIL_KIND,
      comparable: comparable.comparable,
      comparabilityReason: comparable.reason,
      comparisonSources: [...comparable.comparisonSources],
      selectedSeatIds: [...selectedSeatIds],
      ...(round.expectedSeats === undefined ? {} : { expectedSeats: round.expectedSeats }),
      census: round.census.map((entry) => ({
        seatId: entry.seatId,
        status: entry.outcome.status,
        inspectedCount: entry.inspected.length,
        ...(entry.startedAt === undefined ? {} : { startedAt: entry.startedAt }),
        ...(entry.durationMs === undefined ? {} : { durationMs: entry.durationMs }),
        ...(entry.durationSource === undefined ? {} : { durationSource: entry.durationSource }),
        ...(entry.timedOut === undefined ? {} : { timedOut: entry.timedOut }),
        ...(entry.outcome.status === "reviewed" ? {} : { reason: entry.outcome.reason }),
      })),
      findingCount: round.findings.filter((finding) => findingAssessment(finding) === "accepted").length,
      adjudicatedFindingCount: round.findings.filter((finding) => findingAssessment(finding) !== "unadjudicated").length,
    },
  };
  if (round.changedFiles.length === 0) {
    return {
      ...roundBase,
      verdict: "skipped",
      inspected: { items: inspectedBySeats },
      reason: "no changed files in this round; nothing to review",
    };
  }
  if (round.findings.some((finding) => findingAssessment(finding) === "accepted")) {
    return { ...roundBase, verdict: "block", inspected: { items: inspectedBySeats } };
  }
  return { ...roundBase, verdict: "pass", inspected: { items: inspectedBySeats } };
}
export function roundEvents(round: ReviewRoundInput, timestamp: string, comparable: Comparability): ReviewEvent[] {
  const selectedSeatIds = round.selectedSeatIds ?? round.census.map((seat) => seat.seatId);
  const subjectKey = `${round.repo}@${round.targetRef}`;
  const base = {
    schemaVersion: 1 as const,
    ts: timestamp,
    correlationId: round.correlationId,
    trigger: { key: round.correlationId, detail: `review of ${subjectKey}` },
  };
  return [
    ...round.census.map((census) => seatEventFor(round, base, comparable, subjectKey, census)),
    roundEventFor(round, base, comparable, selectedSeatIds, subjectKey),
  ];
}

export function normalizeVerdict(event: ReviewEvent): ReviewEvent {
  if (event.verdict !== "pass") return event;
  if (event.inspected.items.length === 0) {
    return { ...event, verdict: "no-op", reason: "reported PASS having inspected nothing \u2014 downgraded to no-op. Nonzero work with zero output is a " +
      "harness bug, never a verdict. Absence of a finding is not an all-clear." };
  }
  const inspected = new Set(event.inspected.items);
  const missed = event.subject.items?.filter((item) => !inspected.has(item)) ?? [];
  if (missed.length === 0) return event;
  return { ...event, verdict: "no-op", reason: `reported PASS but never inspected its subject (${missed.join(", ")}) \u2014 downgraded to no-op. ` +
    "Inspecting SOMETHING is not inspecting the RIGHT thing: non-empty proves non-vacuity, never correctness." };
}
