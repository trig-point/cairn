import { isISO8601DateTime, isMuseRefusal, museRefusalStatuses, previousReviewEnvelopeVersion } from "@cairn/contract/review-panel";
import { parseReviewSeatId, reviewSettingsUsedSchema } from "@cairn/contract";
import { REVIEW_TOUCHES } from "@cairn/contract/tracked-work";
import { currentEnvelopeVersion, legacyEnvelopeVersion, isObject, isStringArray } from "./format.ts";
import type { ReviewRoundInput } from "./format.ts";

const SEAT_STATUSES: ReadonlySet<string> = new Set([
  "reviewed",
  "unavailable",
  "no_output",
  "truncated",
  "eval_void",
  "under_delivered",
  "config_error",
  "harness_error",
  ...museRefusalStatuses,
]);
function isNonBlankStringArray(value: unknown): value is string[] {
  return isStringArray(value) && value.every((item) => item.trim() !== "");
}
function isNonBlankText(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}
function timingProblems(entry: Record<string, unknown>, seatId: string, version: number | undefined): string[] {
  const timingFields = ["startedAt", "durationMs", "durationSource", "timedOut"] as const;
  const hasTiming = timingFields.some((fieldName) => entry[fieldName] !== undefined);
  if (!hasTiming) {
    return version !== undefined && version >= previousReviewEnvelopeVersion
      ? [`seat '${seatId}' is missing per-seat timing fields in current envelope v${String(version)}`]
      : [];
  }
  const problems: string[] = [];
  const startedAt = entry.startedAt;
  if (!isISO8601DateTime(startedAt))
    problems.push(`seat '${seatId}' has startedAt that is not an ISO-8601 timestamp`);
  const durationMs = entry.durationMs;
  if (typeof durationMs !== "number" || !Number.isSafeInteger(durationMs) || durationMs < 0) {
    problems.push(`seat '${seatId}' has durationMs that is not a non-negative safe integer`);
  }
  const durationSource = entry.durationSource;
  if (durationSource !== "reported" && durationSource !== "measured") {
    problems.push(`seat '${seatId}' has durationSource outside reported or measured`);
  }
  if (typeof entry.timedOut !== "boolean")
    problems.push(`seat '${seatId}' has timedOut that is not a boolean`);
  return problems;
}
function askedEffortProblems(entry: Record<string, unknown>, seatId: string): string[] {
  return entry.askedEffort !== undefined && entry.askedEffort !== null && typeof entry.askedEffort !== "string"
    ? [`seat '${seatId}' has an askedEffort that is not null or a string`]
    : [];
}
function askedModelProblems(entry: Record<string, unknown>, seatId: string): string[] {
  return entry.askedModel !== undefined && !isNonBlankText(entry.askedModel) ? [`seat '${seatId}' has an invalid askedModel`] : [];
}
function outcomeProblems(entry: Record<string, unknown>, seatId: string, version: number | undefined): {
  problems: string[];
  isReviewingSource: boolean;
} {
  const problems: string[] = [...timingProblems(entry, seatId, version), ...askedEffortProblems(entry, seatId), ...askedModelProblems(entry, seatId)];
  const status: unknown = isObject(entry.outcome) ? entry.outcome.status : undefined;
  if (entry.costUsd !== undefined &&
    entry.costUsd !== null &&
    (typeof entry.costUsd !== "number" || !Number.isFinite(entry.costUsd) || entry.costUsd < 0)) {
    problems.push(`seat '${seatId}' has a costUsd that is not null or a finite non-negative number`);
  }
  if (typeof status !== "string" || !SEAT_STATUSES.has(status)) {
    problems.push(`seat '${seatId}' has an unrecognized outcome.status ${JSON.stringify(status)}; expected one of ${[...SEAT_STATUSES].join(", ")}`);
  }
  else if (status !== "reviewed") {
    const outcome = isObject(entry.outcome) ? entry.outcome : undefined;
    const reason = outcome?.reason;
    if (typeof reason !== "string" || reason.trim() === "") {
      problems.push(`seat '${seatId}' is '${status}' but carries no reason; a non-review with no explanation is a shrug`);
    }
    if (isMuseRefusal(status) && outcome && (version !== currentEnvelopeVersion || parseReviewSeatId(seatId)?.provider !== "muse" ||
      "usage" in outcome || entry.costUsd != null || ("verdict" in outcome && outcome.verdict !== null))) {
      problems.push(`'${status}' requires a version ${currentEnvelopeVersion} Muse seat without usage, cost or verdict`);
    }
  }
  const statusLabel = typeof status === "string" ? status : "unknown";
  let isReviewingSource = status === "reviewed" || status === "under_delivered";
  if (status === "reviewed") {
    const text: unknown = isObject(entry.outcome) ? entry.outcome.text : undefined;
    if (!isNonBlankText(text)) {
      problems.push(`seat '${seatId}' is '${statusLabel}' but carries no non-blank review text`);
      isReviewingSource = false;
    }
  }
  if (!isNonBlankStringArray(entry.inspected)) {
    problems.push(`seat '${seatId}' has an 'inspected' that is not an array of non-empty strings`);
    return { problems, isReviewingSource: false };
  }
  return {
    problems,
    isReviewingSource,
  };
}
function censusProblems(round: ReviewRoundInput): {
  seatIds: Set<string>;
  reviewingSeatIds: Set<string>;
  problems: string[];
} {
  const problems: string[] = [];
  const seatIds = new Set<string>();
  const reviewingSeatIds = new Set<string>();
  if (round.census.length === 0) {
    problems.push("census is empty; a round in which no seat ran is not a round, it is a failed launch");
  }
  for (const [index, entry] of round.census.entries()) {
    if (!isObject(entry)) {
      problems.push(`census[${index}] is not an object`);
      continue;
    }
    if (typeof entry.seatId !== "string" || entry.seatId.trim() === "") {
      problems.push(`census[${index}].seatId is missing, empty, or not a string`);
      continue;
    }
    const seatId = entry.seatId;
    if (seatIds.has(seatId))
      problems.push(`seat '${seatId}' appears twice in the census`);
    seatIds.add(seatId);
    const outcomeIssues = outcomeProblems(entry, seatId, round.version);
    problems.push(...outcomeIssues.problems);
    if (outcomeIssues.isReviewingSource)
      reviewingSeatIds.add(seatId);
  }
  return { seatIds, reviewingSeatIds, problems };
}
const SEVERITIES: ReadonlySet<string> = new Set(["high", "medium", "low"]);
const FINDING_ASSESSMENTS: ReadonlySet<string> = new Set([
  "accepted",
  "false_positive",
  "hallucination",
  "unadjudicated",
]);
const TOUCHES: ReadonlySet<unknown> = new Set(REVIEW_TOUCHES);
function markProblems({ critical, touches }: Record<string, unknown>, label: string): string[] {
  const problems: string[] = [];
  if (critical !== undefined && typeof critical !== "boolean") problems.push(`${label} has a 'critical' that is not a boolean`);
  if (touches === undefined) return problems;
  if (!Array.isArray(touches) || !Array.from(touches).every((touch) => TOUCHES.has(touch))) {
    problems.push(`${label} has 'touches' that is not a list of ${REVIEW_TOUCHES.join(", ")}`);
  }
  else if (new Set(touches).size !== touches.length) problems.push(`${label} lists a touch more than once`);
  return problems;
}
function findingProblems(finding: unknown, label: string, seatIds: ReadonlySet<string>, reviewingSeatIds: ReadonlySet<string>): string[] {
  const problems: string[] = [];
  if (!isObject(finding))
    return [`${label} is not an object`];
  if (typeof finding.severity !== "string" || !SEVERITIES.has(finding.severity)) {
    problems.push(`${label} has an unrecognized severity ${JSON.stringify(finding.severity)}; expected high, medium, or low`);
  }
  if (finding.assessment !== undefined &&
    (typeof finding.assessment !== "string" || !FINDING_ASSESSMENTS.has(finding.assessment))) {
    problems.push(`${label} has an unrecognized assessment ${JSON.stringify(finding.assessment)}: expected accepted, false_positive, hallucination, or unadjudicated`);
  }
  if (typeof finding.summary !== "string" || finding.summary.trim() === "") {
    problems.push(`${label} has a missing or empty summary`);
  }
  problems.push(...markProblems(finding, label));
  if (!isStringArray(finding.locations)) {
    problems.push(`${label} has 'locations' that is not an array of strings`);
  }
  if (typeof finding.foundBy !== "string") {
    problems.push(`${label} has a missing or non-string 'foundBy'`);
  }
  else if (!seatIds.has(finding.foundBy)) {
    problems.push(`${label} is attributed to '${finding.foundBy}', which is not in the census`);
  }
  else if (!reviewingSeatIds.has(finding.foundBy)) {
    problems.push(`${label} is attributed to '${finding.foundBy}', which produced no review this round; a seat that did not speak cannot have found anything`);
  }
  if (!isStringArray(finding.corroboratedBy)) {
    problems.push(`${label} has 'corroboratedBy' that is not an array of strings`);
    return problems;
  }
  for (const corroborator of finding.corroboratedBy) {
    if (!seatIds.has(corroborator)) {
      problems.push(`${label} claims corroboration from '${corroborator}', which is not in the census`);
    }
    else if (!reviewingSeatIds.has(corroborator)) {
      problems.push(`${label} claims corroboration from '${corroborator}', which produced no review this round`);
    }
    if (corroborator === finding.foundBy) {
      problems.push(`${label} lists its own finder '${corroborator}' as a corroborator`);
    }
  }
  if (new Set(finding.corroboratedBy).size !== finding.corroboratedBy.length) {
    problems.push(`${label} lists a corroborator more than once`);
  }
  return problems;
}
function selectedRosterProblems(selectedSeatIds: unknown, censusSeatIds: ReadonlySet<string>): string[] {
  if (!isNonBlankStringArray(selectedSeatIds)) {
    return ["selectedSeatIds is not an array of non-empty strings"];
  }
  const problems: string[] = [];
  const selectedIds = new Set(selectedSeatIds);
  if (selectedIds.size !== selectedSeatIds.length) {
    problems.push("selectedSeatIds contains a duplicate seat id");
  }
  for (const seatId of censusSeatIds) {
    if (!selectedIds.has(seatId)) {
      problems.push(`census seat '${seatId}' is absent from selectedSeatIds`);
    }
  }
  for (const seatId of selectedIds) {
    if (!censusSeatIds.has(seatId)) {
      problems.push(`selected seat '${seatId}' has no census entry`);
    }
  }
  return problems;
}
function envelopeVersionProblems(version: unknown): string[] {
  if (version === undefined)
    return [];
  if (typeof version !== "number" ||
    !Number.isInteger(version) ||
    version < 1 ||
    version > currentEnvelopeVersion) {
    return [
      `version must be an integer from 1 through ${String(currentEnvelopeVersion)}`,
    ];
  }
  return [];
}
function selectedRosterProblemsForRound(round: ReviewRoundInput, censusSeatIds: ReadonlySet<string>): string[] {
  if (round.selectedSeatIds !== undefined)
    return selectedRosterProblems(round.selectedSeatIds, censusSeatIds);
  if (round.version === undefined || round.version <= legacyEnvelopeVersion)
    return [];
  return ["selectedSeatIds is required for current envelope rounds"];
}
function expectedSeatProblems(expectedSeats: unknown, censusSeatCount: number): string[] {
  if (expectedSeats === undefined)
    return [];
  if (typeof expectedSeats !== "number" || !Number.isSafeInteger(expectedSeats) || expectedSeats < 0) {
    return ["expectedSeats must be a non-negative integer"];
  }
  if (expectedSeats !== censusSeatCount) {
    return [`expectedSeats must equal census length (${String(censusSeatCount)})`];
  }
  return [];
}
function settingsProblems(round: ReviewRoundInput): string[] {
  return [
    ...(round.modelSettings !== undefined && !reviewSettingsUsedSchema.safeParse(round.modelSettings).success ? ["modelSettings is invalid"] : []),
    ...(round.fastSeatIds !== undefined && (!isNonBlankStringArray(round.fastSeatIds) || round.fastSeatIds.length === 0) ? ["fastSeatIds must be a non-empty array of non-blank strings"] : []),
  ];
}
export function validateRound(round: ReviewRoundInput): string[] {
  const problems: string[] = settingsProblems(round);
  problems.push(...envelopeVersionProblems(round.version));
  for (const field of ["correlationId", "repo", "targetRef"] as const) {
    const value: unknown = round[field];
    if (typeof value !== "string" || value.trim() === "") {
      problems.push(`${field} is missing, empty, or not a string`);
    }
  }
  if (!isStringArray(round.changedFiles)) {
    problems.push("changedFiles is not an array of strings");
  }
  if (round.adjudicator !== undefined && (typeof round.adjudicator !== "string" || round.adjudicator.trim() === "")) {
    problems.push("adjudicator is present but is not a non-empty string");
  }
  const census = censusProblems(round);
  problems.push(...census.problems);
  problems.push(...selectedRosterProblemsForRound(round, census.seatIds));
  problems.push(...expectedSeatProblems(round.expectedSeats, round.census.length));
  if (round.neonVotes !== undefined && typeof round.neonVotes !== "boolean") problems.push("neonVotes must be a boolean");
  const findingIds = new Set<string>();
  for (const [index, finding] of round.findings.entries()) {
    const rawId: unknown = isObject(finding) ? finding.id : undefined;
    const hasUsableId = typeof rawId === "string" && rawId.trim() !== "";
    const label = hasUsableId ? `finding '${rawId}'` : `findings[${index}]`;
    if (!hasUsableId) {
      problems.push(`${label} has a missing, empty, or non-string id`);
    }
    else if (findingIds.has(rawId)) {
      problems.push(`finding id '${rawId}' appears twice; corroboration would be ambiguous`);
    }
    if (hasUsableId)
      findingIds.add(rawId);
    problems.push(...findingProblems(finding, label, census.seatIds, census.reviewingSeatIds));
  }
  return problems;
}
