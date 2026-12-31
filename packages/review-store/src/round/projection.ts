import { comparability, normalizeVerdict, roundEvents } from "./events.ts";
import { findingAssessment, isObject, isStringArray, roundVerdicts } from "./format.ts";
import type { ReviewFinding, ReviewRoundInput } from "./format.ts";
import {
  adjudicatedVerdictProblems, canonicalizeReviewRoundSeatIds, serializeRoundPayload,
  finalDispositionProblems, roundKey, seatPriceProblems,
} from "./payload.ts";
import { isISO8601DateTime } from "@cairn/contract/review-panel";
import { validateRound } from "./validate.ts";
import { isPrNumber } from "./format.ts";

const identityVersion = "exact:v1";

export function findingClusterKey(finding: Pick<ReviewFinding, "summary" | "locations">): string {
  const normalize = (text: string) => text.normalize("NFKC").trim().replace(/\s+/gu, " ");
  const locations = [...new Set(finding.locations.map(normalize).filter(Boolean))].sort((left, right) => left.localeCompare(right));
  if (locations.length) return `${identityVersion}:location:${JSON.stringify(locations)}`;
  return `${identityVersion}:summary:${normalize(finding.summary).toLowerCase()}`;
}

interface RoundContext {
  readonly timestamp: string;
  readonly repo: string;
  readonly clusterLabels: ReadonlyMap<string, {
    readonly identityKeyVersion: string;
    readonly familyLabel: string | null;
  }>;
}

export function validateReviewRound(input: ReviewRoundInput, timestamp: string, repo: string) {
  return validateReviewRoundInput(input, repo, isISO8601DateTime(timestamp) ? [] : ["timestamp must be an ISO-8601 timestamp"]);
}

export function validateReviewRoundInput(input: ReviewRoundInput, repo: string, problems: string[] = []) {
  if (typeof repo !== "string" || repo.trim() === "") problems.push("resolved repo must be nonblank");
  if (!isObject(input)) {
    return { ok: false, code: "INVALID_ROUND", problems: [...problems, "round must be an object"] } as const;
  }
  if (!Array.isArray(input.census) || !Array.isArray(input.findings)) problems.push("census and findings must be arrays");
  if (input.pr !== undefined && !isPrNumber(input.pr)) problems.push("pr must be a positive integer");
  if (input.selectedSeatIds !== undefined && !isStringArray(input.selectedSeatIds)) problems.push("selectedSeatIds must be strings");
  if (input.fastSeatIds !== undefined && !isStringArray(input.fastSeatIds)) problems.push("fastSeatIds must be strings");
  if (input.warnedFamilyIds !== undefined && !isStringArray(input.warnedFamilyIds)) problems.push("warnedFamilyIds must be strings");
  if (input.verdictsBySeat !== undefined &&
      !isObject(input.verdictsBySeat)) {
    problems.push("verdictsBySeat must be an object");
  }
  if (input.roundVerdict !== undefined && !roundVerdicts.has(input.roundVerdict)) problems.push("roundVerdict must be SHIP or HOLD");
  if (input.supersedesRoundKey !== undefined &&
      (typeof input.supersedesRoundKey !== "string" || input.supersedesRoundKey.trim() === "")) {
    problems.push("supersedesRoundKey must be nonblank");
  }
  if (problems.length) return { ok: false, code: "INVALID_ROUND", problems } as const;

  const canonical = canonicalizeReviewRoundSeatIds(input);
  const round = canonical.round;
  problems.push(...canonical.problems, ...validateRound(round), ...finalDispositionProblems(round), ...adjudicatedVerdictProblems(round));
  if (problems.length) return { ok: false, code: "INVALID_ROUND", problems } as const;
  problems.push(...round.census.flatMap(seatPriceProblems));
  if (problems.length) return { ok: false, code: "INVALID_ROUND", problems } as const;
  return { ok: true, round } as const;
}

export function projectValidatedReviewRound(round: ReviewRoundInput, context: RoundContext) {
  const resolved = { ...round, repo: context.repo };
  const key = roundKey(resolved);
  if (resolved.supersedesRoundKey === key) {
    return { ok: false, code: "INVALID_ROUND", problems: ["supersedesRoundKey cannot name the new round itself"] } as const;
  }
  const comparison = comparability(resolved);
  const events = roundEvents(resolved, context.timestamp, comparison).map((event) => {
    const normalized = normalizeVerdict(event);
    if (!event.component.startsWith("critic:")) return normalized;
    const verdict = resolved.verdictsBySeat?.[event.runtime];
    return verdict === undefined ? normalized : { ...normalized, verdict };
  });
  const findings = resolved.findings.map((finding) => {
    const clusterKey = findingClusterKey(finding);
    const label = context.clusterLabels.get(clusterKey);
    const assessment = findingAssessment(finding);
    const warnedFamilyId = assessment === "accepted" && label?.identityKeyVersion === identityVersion &&
      label.familyLabel !== null && resolved.warnedFamilyIds?.includes(label.familyLabel) ? label.familyLabel : null;
    return {
      ...finding, assessment, clusterKey, warnedFamilyId,
      sources: [
        { seatId: finding.foundBy, role: "finder" as const },
        ...finding.corroboratedBy.map((seatId) => ({ seatId, role: "corroborator" as const })),
      ],
    };
  });
  return { ok: true, round: resolved, roundKey: key, payloadJson: serializeRoundPayload(resolved), comparison, events, findings } as const;
}

export function projectReviewRound(input: ReviewRoundInput, context: RoundContext) {
  const validated = validateReviewRound(input, context.timestamp, context.repo);
  return validated.ok ? projectValidatedReviewRound(validated.round, context) : validated;
}
