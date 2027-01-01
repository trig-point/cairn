import { grok5ReviewerName, reviewSeatIdentity } from "@cairn/contract";
import { REVIEW_TOUCHES } from "@cairn/contract/tracked-work";
import { findingAssessment, isObject, normalizeAskedEffort } from "./format.ts";
import type { EventVerdict, ReviewRoundInput } from "./format.ts";


export function canonicalizeReviewRoundSeatIds(round: ReviewRoundInput): {
  readonly round: ReviewRoundInput;
  readonly problems: readonly string[];
} {
  const problems: string[] = [];
  let verdictsBySeat: Readonly<Record<string, EventVerdict>> | undefined;
  if (round.verdictsBySeat !== undefined) {
    const canonicalVerdicts = Object.create(null) as Record<string, EventVerdict>;
    const originalIds = new Map<string, string>();
    for (const [seatId, verdict] of Object.entries(round.verdictsBySeat)) {
      const canonicalSeatId = canonicalReviewSeatId(seatId);
      const priorSeatId = originalIds.get(canonicalSeatId);
      if (priorSeatId !== undefined) {
        problems.push(`verdictsBySeat aliases '${priorSeatId}' and '${seatId}' to the same seat '${canonicalSeatId}'`);
        continue;
      }
      originalIds.set(canonicalSeatId, seatId);
      canonicalVerdicts[canonicalSeatId] = verdict;
    }
    verdictsBySeat = canonicalVerdicts;
  }
  return {
    problems,
    round: {
      ...round,
      census: round.census.map((entry) => isObject(entry) ? { ...entry, seatId: canonicalReviewSeatId(entry.seatId) } : entry),
      findings: round.findings.map((finding) => isObject(finding) ? {
        ...finding,
        foundBy: canonicalReviewSeatId(finding.foundBy),
        corroboratedBy: Array.isArray(finding.corroboratedBy) ? finding.corroboratedBy.map(canonicalReviewSeatId) : finding.corroboratedBy,
      } : finding),
      ...(round.selectedSeatIds === undefined
        ? {}
        : { selectedSeatIds: round.selectedSeatIds.map(canonicalReviewSeatId) }),
      ...(round.fastSeatIds === undefined ? {} : { fastSeatIds: round.fastSeatIds.map(canonicalReviewSeatId) }),
      ...(verdictsBySeat === undefined ? {} : { verdictsBySeat }),
    },
  };
}
export function roundKey(round: ReviewRoundInput): string {
  return JSON.stringify([round.repo, round.correlationId, round.targetRef]);
}
export function serializeRoundPayload(round: ReviewRoundInput): string {
  const sortedStrings = (values: readonly string[]): string[] => [...values].sort((left, right) => left.localeCompare(right));
  return JSON.stringify({
    ...(round.version === undefined ? {} : { version: round.version }),
    ...(round.modelSettings === undefined ? {} : { modelSettings: round.modelSettings }),
    correlationId: round.correlationId,
    repo: round.repo,
    targetRef: round.targetRef,
    ...(round.pr === undefined ? {} : { pr: round.pr }),
    ...(round.supersedesRoundKey === undefined ? {} : { supersedesRoundKey: round.supersedesRoundKey }),
    // An empty list is how a correction clears them, so it is not stored: the same as never named.
    ...(round.runs?.length ? { runs: sortedStrings(round.runs.map((run) => JSON.stringify([run.machine, run.runId])))
      .map((key) => JSON.parse(key) as [string, string]).map(([machine, runId]) => ({ machine, runId })) } : {}),
    ...(round.declinedHolds?.length ? { declinedHolds: [...round.declinedHolds]
      .map(({ machine, runId, reviewer, reason }) => ({ machine, runId, reviewer, reason }))
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))) } : {}),
    changedFiles: sortedStrings(round.changedFiles),
    ...(round.selectedSeatIds === undefined ? {} : { selectedSeatIds: sortedStrings(round.selectedSeatIds) }),
    ...(round.fastSeatIds === undefined ? {} : { fastSeatIds: sortedStrings(round.fastSeatIds) }),
    ...(round.expectedSeats === undefined ? {} : { expectedSeats: round.expectedSeats }),
    ...(round.neonVotes === undefined ? {} : { neonVotes: round.neonVotes }),
    ...(round.verdictsBySeat === undefined
      ? {}
      : {
        verdictsBySeat: Object.fromEntries(Object.entries(round.verdictsBySeat).sort(([leftSeat], [rightSeat]) => leftSeat.localeCompare(rightSeat))),
      }),
    census: [...round.census].sort((left, right) => left.seatId.localeCompare(right.seatId)).map((entry) => {
      const askedEffort = normalizeAskedEffort(entry.askedEffort);
      return {
        seatId: entry.seatId,
        outcome: entry.outcome,
        ...(entry.askedModel === undefined ? {} : { askedModel: entry.askedModel }),
        ...(askedEffort === null ? {} : { askedEffort }),
        ...(entry.startedAt === undefined ? {} : { startedAt: entry.startedAt }),
        ...(entry.durationMs === undefined ? {} : { durationMs: entry.durationMs }),
        ...(entry.durationSource === undefined ? {} : { durationSource: entry.durationSource }),
        ...(entry.timedOut === undefined ? {} : { timedOut: entry.timedOut }),
        ...(entry.voteWeight === undefined ? {} : { voteWeight: entry.voteWeight }),
        inspected: sortedStrings(entry.inspected),
        costUsd: entry.costUsd ?? null,
      };
    }),
    findings: [...round.findings].sort((left, right) => left.id.localeCompare(right.id)).map((finding) => ({
      id: finding.id,
      summary: finding.summary,
      severity: finding.severity,
      locations: sortedStrings(finding.locations),
      foundBy: finding.foundBy,
      corroboratedBy: sortedStrings(finding.corroboratedBy),
      assessment: findingAssessment(finding),
      ...(finding.critical === undefined ? {} : { critical: finding.critical }),
      ...(finding.touches === undefined ? {} : { touches: REVIEW_TOUCHES.filter((touch) => finding.touches?.includes(touch)) }),
      ...(finding.reason === undefined ? {} : { reason: finding.reason }),
    })),
    adjudicator: round.adjudicator ?? "claude-code",
    ...(round.warnedFamilyIds === undefined
      ? {}
      : { warnedFamilyIds: sortedStrings(round.warnedFamilyIds) }),
    ...(round.disposition === undefined
      ? {}
      : {
        disposition: round.disposition,
        dispositionReason: round.dispositionReason,
        survivingRequirements: round.survivingRequirements,
      }),
    ...(round.roundVerdict === undefined ? {} : { roundVerdict: round.roundVerdict }),
  });
}
export type StampedHold = NonNullable<ReviewRoundInput["declinedHolds"]>[number] & { recordedBy?: string; recordedAt?: string };
export const unstamped = ({ machine, runId, reviewer, reason }: StampedHold) => ({ machine, runId, reviewer, reason });

export function unstampedPayload(payloadJson: string): string {
  const payload = JSON.parse(payloadJson) as { declinedHolds?: StampedHold[] };
  return payload.declinedHolds ? JSON.stringify({ ...payload, declinedHolds: payload.declinedHolds.map(unstamped) }) : payloadJson;
}

const REVIEW_VERDICT_VALUES: ReadonlySet<string> = new Set([
  "pass",
  "block",
  "skipped",
  "unavailable",
  "unresolved",
  "error",
  "no-op",
]);
export function seatPriceProblems(census: ReviewRoundInput["census"][number]): string[] {
  const problems: string[] = [];
  const usage = "usage" in census.outcome ? census.outcome.usage : null;
  const usageCost = usage?.costUsd;
  if (census.costUsd != null && usage?.costUnavailable != null) {
    problems.push(`seat '${census.seatId}' census costUsd contradicts usage.costUnavailable`);
  }
  if (usageCost == null)
    return problems;
  if (usage?.pool !== "dollars") {
    problems.push(`seat '${census.seatId}' usage costUsd requires the dollars pool`);
  }
  if (!Number.isFinite(usageCost) || usageCost < 0) {
    problems.push(`seat '${census.seatId}' usage costUsd must be a finite non-negative number`);
  }
  else if (census.costUsd != null && census.costUsd !== usageCost) {
    problems.push(`seat '${census.seatId}' census costUsd disagrees with outcome.usage.costUsd`);
  }
  return problems;
}
export function adjudicatedVerdictProblems(round: ReviewRoundInput): string[] {
  if (round.verdictsBySeat === undefined)
    return [];
  const problems: string[] = [];
  const censusBySeat = new Map(round.census.filter(isObject).map((entry) => [entry.seatId, entry]));
  for (const [seatId, verdict] of Object.entries(round.verdictsBySeat)) {
    if (!REVIEW_VERDICT_VALUES.has(verdict)) {
      problems.push(`verdictsBySeat.${seatId} has an unrecognized verdict '${verdict}'`);
    }
    const censusEntry = censusBySeat.get(seatId);
    if (censusEntry === undefined) {
      problems.push(`verdictsBySeat names unknown seat '${seatId}'`);
      continue;
    }
    const outcome = censusEntry.outcome;
    const hasReviewText = isObject(outcome) && outcome.status === "reviewed" &&
      typeof outcome.text === "string" && outcome.text.trim() !== "";
    if (!hasReviewText) {
      problems.push(`verdictsBySeat names '${seatId}', which produced no review this round`);
    }
  }
  return problems;
}
export function finalDispositionProblems(round: ReviewRoundInput): string[] {
  const problems: string[] = [];
  const hasReason = round.dispositionReason !== undefined;
  const hasRequirements = round.survivingRequirements !== undefined;
  if (round.disposition === undefined) {
    if (hasReason || hasRequirements) {
      problems.push("dispositionReason and survivingRequirements require disposition needs-rewrite");
    }
    return problems;
  }
  if (round.disposition !== "needs-rewrite") {
    problems.push(`disposition must be needs-rewrite; received ${String(round.disposition)}`);
  }
  if (typeof round.dispositionReason !== "string" || round.dispositionReason.trim() === "") {
    problems.push("dispositionReason is required and cannot be blank for needs-rewrite");
  }
  if (typeof round.survivingRequirements !== "string" || round.survivingRequirements.trim() === "") {
    problems.push("survivingRequirements is required and cannot be blank for needs-rewrite");
  }
  return problems;
}

const REVIEW_SEAT_ID_ALIASES: ReadonlyMap<string, string> = new Map([
  ["Devin", "devin:bot"],
  ["devin", "devin:bot"],
  ["devin-bot", "devin:bot"],
  ["devin (bot, iterative)", "devin:bot"],
  ["Devin (bot, iterative)", "devin:bot"],
  ["devin-ai-integration[bot]", "devin:bot"],
  ["Greptile", "greptile"],
  ["greptile-bot", "greptile"],
  ["greptile:bot", "greptile"],
  ["greptile (bot)", "greptile"],
  ["Greptile (bot)", "greptile"],
  ["greptile-apps[bot]", "greptile"],
  ["cubic-bot", "cubic"],
  ["cubic:bot", "cubic"],
  ["cubic (bot)", "cubic"],
  ["cubic-dev-ai[bot]", "cubic"],
  ["cubic-cli", "cubic:cli"],
  ["cubic (bot, gated)", "cubic:bot:gated"],
  ["Aikido", "aikido"],
  ["aikido-bot", "aikido"],
  ["aikido:bot", "aikido"],
  ["aikido (bot)", "aikido"],
  ["Aikido (bot)", "aikido"],
  ["aikido-pr-checks[bot]", "aikido"],
  ["CodeRabbit", "coderabbit"],
  ["coderabbit-bot", "coderabbit"],
  ["coderabbit:bot", "coderabbit"],
  ["coderabbit (bot)", "coderabbit"],
  ["CodeRabbit (bot)", "coderabbit"],
  ["coderabbitai[bot]", "coderabbit"],
  ["Cursor", "cursor-bot"],
  ["cursor[bot]", "cursor-bot"],
  ["Cursor Bugbot", "cursor-bot"],
  ["cursor-bugbot", "cursor-bot"],
  ["Cursor Bugbot (bot)", "cursor-bot"],
  ["cursor", "cursor-bot"],
  ["cursor:bot", "cursor-bot"],
  ["cursor (bot)", "cursor-bot"],
  ["muse-spark-1.2-contributor", "musespark-1.2-contributor"],
  ["muse-wonder-full-1.0", "musewonder-full-1.0"],
  ["muse-wonder-1.0", "musewonder-1.0"],
  ["muse-spark-1.3-contributor", "musespark-1.3-contributor"],
]);
/** Starts the seat ID of the caller's own review, which is not a panel seat. */
export const callerSeat = "caller:";
/** The name an agent sends for itself. */
export const ownName = "me";
/** A finder in the shape decisions are sent in, whichever computer recorded them. */
export const sentName = (seatId: string) => seatId.startsWith(callerSeat) ? ownName : seatId;

const grok5Scorecard = reviewSeatIdentity("review", grok5ReviewerName);

export function canonicalReviewSeatId(seatId: string): string {
  if (seatId.toLowerCase() === grok5Scorecard.label.toLowerCase()) return grok5Scorecard.scoreKey;
  return REVIEW_SEAT_ID_ALIASES.get(seatId) ?? seatId;
}
