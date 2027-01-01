import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isOpenAndSerious, type FindingsRecord } from "@cairn/contract/review-history-tools";
import { currentEnvelopeVersion, isMuseRefusal, type ReviewCompany, type SeatOutcome } from "@cairn/contract/review-panel";
import { countOrNotRead, readRunRound, readStoredRun, runRepositories, unrecordedPullRequestRuns, type StoredRun } from "./panel-runs.ts";
import { gaveAnswer, heldSeatId, sameReviewer, type ReviewCount } from "./review-count.ts";
import { normalizeAskedEffort } from "./round/format.ts";
import type { ReviewRoundInput } from "./round/index.ts";
import { callerSeat, ownName, sentName, serializeRoundPayload, unstampedPayload } from "./round/payload.ts";
import { validateReviewRoundInput } from "./round/projection.ts";
import type { ReviewRecordResult } from "./types.ts";

type Seat = StoredRun["seats"][number];
type Census = ReviewRoundInput["census"][number];
type Refusal = { readonly ok: false; readonly code: "INVALID_ROUND" | "ROUND_CONFLICT" | "AMBIGUOUS_REPO" | "RUN_NOT_STORED"; readonly problems: readonly string[] };
type Receipt = { readonly ok: true; readonly status: "recorded" | "already_recorded"; readonly roundKey: string; readonly supersedesRoundKey?: string;
  readonly round: Pick<ReviewRoundInput, "repo" | "correlationId" | "targetRef" | "pr"> };
/** The count and what is still to do come with the answer only, never with the stored receipt. */
export type RunFindingsResult = Refusal | (Receipt & { readonly count?: ReviewCount; readonly next?: readonly string[] });

const isTimed = (seat: Seat) => seat.durationSource !== undefined && seat.timedOut !== undefined;

function outcomeOf(seat: Seat, current: boolean): SeatOutcome {
  const { status, text, verdict, observedModel, usage = null } = seat;
  const reason = seat.reason ?? `${status.replaceAll("_", " ")}, no reason stored`;
  const model = observedModel === undefined ? {} : { observedModel };
  if (status === "reviewed") {
    // A stored round keeps the verdict beside the text, which the outcome's own type does not name.
    const reviewed = { status, text, verdict, usage, ...model } as const;
    return reviewed;
  }
  // The panel's own reader gives these two counts as 0.
  if (status === "under_delivered") return { status, text, reason, announcedCount: 0, deliveredCount: 0, usage, ...model };
  if (status === "harness_error") return { status, reason, ...(text !== "" && { text }) };
  // A round takes Muse's own two reasons only in the current version, which an older run can't have.
  if (isMuseRefusal(status)) return { status: current ? status : "unavailable", reason };
  if (status === "unavailable") return { status, reason };
  return { status, reason, usage } as SeatOutcome;
}

/** What each reviewer did, as the run stored it. A file left out of the patch was read by nobody. */
function censusOf(run: StoredRun, current: boolean): Census[] {
  const left = new Set(run.filesNotInPatch);
  const inPatch = run.changedFiles.filter((path) => !left.has(path));
  return run.seats.map((seat) => {
    const askedEffort = normalizeAskedEffort(seat.askedEffort);
    return {
      seatId: seat.seatId, askedModel: seat.askedModel, outcome: outcomeOf(seat, current), inspected: gaveAnswer(seat) ? inPatch : [], voteWeight: seat.votes ? 1 : 0,
      ...(askedEffort === null ? {} : { askedEffort }),
      ...(isTimed(seat) && { startedAt: seat.startedAt, durationMs: seat.durationMs, durationSource: seat.durationSource, timedOut: seat.timedOut }),
    };
  });
}

/** The recording agent as a finder: no vote, no file read, and no time of its own, so the same decisions give the same round. */
function ownEntry(seatId: string, run: StoredRun, current: boolean): Census {
  const startedAt = run.seats.map((seat) => seat.startedAt).sort().at(-1)!;
  return { seatId, outcome: { status: "reviewed", text: "Found by the agent that recorded the decisions", usage: null }, inspected: [], voteWeight: 0,
    ...(current && { startedAt, durationMs: 0, durationSource: "reported", timedOut: false }) };
}

const unknownReviewer = (name: string, seats: readonly Seat[], what: string) =>
  `"${name}" is not one reviewer of this run with ${what}; use one of: ${seats.map(seat => seat.seatId).join(", ") || "none"}`;

/** Finds the reviewers an agent named, by seat ID or by name, and collects every name that fits none or several. */
function lookUp(problems: string[]) {
  return (name: string, seats: readonly Seat[], what: string): string => {
    const named = seats.filter((seat) => sameReviewer(seat.seatId, name));
    const found = seats.find((seat) => seat.seatId === name) ?? (named.length === 1 ? named[0] : undefined);
    if (found === undefined) problems.push(unknownReviewer(name, seats, what));
    return found?.seatId ?? name;
  };
}

const findingId = (foundBy: string, summary: string, locations: readonly string[]) =>
  createHash("sha256").update(JSON.stringify([sentName(foundBy), summary, [...locations].sort()])).digest("hex").slice(0, 16);

type RoundFinding = ReviewRoundInput["findings"][number];

function downgradedSeriousFinding(prior: RoundFinding, next: RoundFinding): boolean {
  if (prior.critical === true && next.critical !== true) return true;
  return prior.touches !== undefined && prior.touches.some((touch) => !(next.touches ?? []).includes(touch));
}

function declaredWrongWithReason(finding: RoundFinding): boolean {
  return (finding.assessment === "false_positive" || finding.assessment === "hallucination")
    && typeof finding.reason === "string" && finding.reason.trim().length > 0;
}

function keptOrAnsweredSeriousFinding(prior: RoundFinding, next: RoundFinding | undefined): boolean {
  if (next === undefined) return false;
  if (next.assessment === "false_positive" || next.assessment === "hallucination") return declaredWrongWithReason(next);
  return !downgradedSeriousFinding(prior, next);
}

/** Serious findings of the replaced round that this correction leaves out or downgrades without declaring them wrong. */
function droppedSeriousFindingProblems(priorFindings: readonly RoundFinding[], nextFindings: readonly RoundFinding[]): string[] {
  const byId = new Map(nextFindings.map((finding) => [finding.id, finding]));
  const problems: string[] = [];
  for (const prior of priorFindings) {
    if (!isOpenAndSerious({ assessment: prior.assessment, critical: prior.critical, touches: prior.touches === undefined ? undefined : [...prior.touches] })) continue;
    const next = byId.get(prior.id) ?? byId.get(findingId(prior.foundBy, prior.summary, prior.locations));
    if (keptOrAnsweredSeriousFinding(prior, next)) continue;
    problems.push(`finding ${prior.id} ("${prior.summary}") is open and serious: keep it, or list it as declared wrong with a reason`);
  }
  return problems;
}

function decided(run: StoredRun, { findings, declinedHolds }: FindingsRecord, own: string) {
  const problems: string[] = [];
  const seatOf = lookUp(problems);
  const answered = run.seats.filter(gaveAnswer);
  const holding = run.seats.filter((seat) => seat.verdict === "HOLD");
  const finder = (name: string) => name === ownName ? own : seatOf(name, answered, "a review");
  const rows = findings.map((finding) => {
    const foundBy = finder(finding.foundBy);
    const id = findingId(foundBy, finding.summary, finding.locations);
    return { ...finding, id, foundBy, corroboratedBy: finding.corroboratedBy.map(finder) };
  });
  const twice = rows.find((row, index) => rows.findIndex(({ id }) => id === row.id) !== index);
  if (twice) problems.push(`the finding "${twice.summary}" of ${sentName(twice.foundBy)} is listed twice`);
  const holds = declinedHolds.map(({ reviewer, reason }) => {
    const id = heldSeatId(run.seats, reviewer);
    if (id === undefined) problems.push(unknownReviewer(reviewer, holding, "a HOLD"));
    return { machine: run.machine, runId: run.runId, reviewer: id ?? reviewer, reason };
  });
  if (new Set(holds.map((hold) => hold.reviewer)).size !== holds.length) problems.push("a declined HOLD is listed twice");
  return { problems, findings: rows, declinedHolds: holds };
}

/** Each replacement needs a key of its own, so going back to earlier decisions is a new round too. */
function nextLabel(database: DatabaseSync, { machine, runId }: StoredRun): string {
  const label = `run:${machine}:${runId}`;
  const { rounds } = database.prepare("SELECT COUNT(*) AS rounds FROM review_round WHERE correlation_id = ? OR substr(correlation_id, 1, ?) = ?")
    .get(label, label.length + 2, `${label}:r`) as { rounds: number };
  return rounds === 0 ? label : `${label}:r${rounds + 1}`;
}

/** What a repeat is compared by: everything but the label, who sent it and what the host counted then. */
function compared(payloadJson: string): string {
  const payload = JSON.parse(unstampedPayload(payloadJson)) as ReviewRoundInput;
  return JSON.stringify({ ...payload, correlationId: undefined, supersedesRoundKey: undefined, adjudicator: undefined, roundVerdict: undefined, neonVotes: undefined,
    selectedSeatIds: payload.selectedSeatIds?.map(sentName), census: payload.census.map((entry) => ({ ...entry, askedEffort: undefined, askedModel: undefined, seatId: sentName(entry.seatId) })),
    findings: payload.findings.map((finding) => ({ ...finding, foundBy: sentName(finding.foundBy), corroboratedBy: finding.corroboratedBy.map(sentName) })) });
}

/** Builds the round of a stored run from an agent's decisions and records it, inside the caller's transaction. */
export function recordRunFindingsWithin(database: DatabaseSync, input: FindingsRecord, caller: string, required: readonly ReviewCompany[] = [],
  record: (round: ReviewRoundInput) => ReviewRecordResult): RunFindingsResult {
  const { runId, machine = caller } = input;
  const run = readStoredRun(database, machine, runId);
  if (run === undefined) {
    return { ok: false, code: "RUN_NOT_STORED", problems: [`run ${runId} of ${machine} is not stored. ` +
      `If it waits on ${machine}, run there: cairn review-panel record ${runId} --file <path>`] };
  }
  const { round: active, problem } = readRunRound(database, run);
  if (problem !== undefined) return { ok: false, code: "ROUND_CONFLICT", problems: [problem] };
  const own = callerSeat + caller;
  const { problems, findings, declinedHolds } = decided(run, input, own);
  if (problems.length > 0) return { ok: false, code: "INVALID_ROUND", problems };
  const current = run.seats.every(isTimed);
  const runPr = run.pullRequest !== undefined && runRepositories(database, run.repository).includes(run.pullRequest.repository)
    ? run.pullRequest.number : undefined;
  const pr = input.pr ?? active?.payload.pr ?? runPr;
  const census = censusOf(run, current).map((entry) => {
    const askedModel = active?.payload.census.find((prior) => prior.seatId === entry.seatId)?.askedModel ?? entry.askedModel;
    return askedModel === undefined ? entry : { ...entry, askedModel };
  });
  if (findings.some(({ foundBy, corroboratedBy }) => [foundBy, ...corroboratedBy].includes(own))) census.push(ownEntry(own, run, current));
  const seatIds = census.map((entry) => entry.seatId);
  const modelSettings = active?.payload.modelSettings ?? run.modelSettings;
  const fastSeatIds = active?.payload.fastSeatIds ?? run.fastSeatIds;
  const validated = validateReviewRoundInput({
    ...(modelSettings !== undefined && { modelSettings }), ...(fastSeatIds !== undefined && { fastSeatIds }),
    reviewServiceVersion: run.reviewServiceVersion ?? null,
    ...(current && { version: currentEnvelopeVersion }), correlationId: nextLabel(database, run), repo: run.repository, targetRef: run.commit,
    ...(pr !== undefined && { pr }), ...(active && { supersedesRoundKey: active.key }), changedFiles: run.changedFiles,
    selectedSeatIds: seatIds, expectedSeats: seatIds.length, census, findings, adjudicator: caller,
    runs: [{ machine, runId }], declinedHolds,
  }, run.repository);
  if (!validated.ok) return validated;
  const { round } = validated;
  if (active && compared(active.payloadJson) === compared(serializeRoundPayload(round))) {
    const { repo, correlationId, targetRef } = active.payload;
    return { ok: true, status: "already_recorded", roundKey: active.key, round: { repo, correlationId, targetRef, pr } };
  }
  const dropped = droppedSeriousFindingProblems(active?.payload.findings ?? [], findings);
  if (dropped.length > 0) return { ok: false, code: "INVALID_ROUND", problems: dropped };
  const { result } = countOrNotRead(database, run, required,
    { of: active?.key, round: { runs: [{ machine, runId }], declinedHolds, findings } });
  const recorded = record({ ...round, ...(result === "passed" && { roundVerdict: "SHIP" }), ...(result === "held" && { roundVerdict: "HOLD" }) });
  if (!recorded.ok) return recorded;
  const { status, roundKey, supersedesRoundKey } = recorded;
  return { ok: true, status, roundKey, ...(supersedesRoundKey !== undefined && { supersedesRoundKey }),
    round: { repo: round.repo, correlationId: round.correlationId, targetRef: round.targetRef, pr } };
}

/** The count of the run's commit as it is now, and the command for everything that is still open in it. */
export function runFindingsAnswer(database: DatabaseSync, input: FindingsRecord, caller: string,
  required: readonly ReviewCompany[] = []): { count: ReviewCount; next: string[] } {
  const { runId, machine = caller } = input;
  const run = readStoredRun(database, machine, runId);
  if (run === undefined) throw new Error(`Run ${runId} of ${machine} is no longer stored`);
  const count = countOrNotRead(database, run, required);
  const command = (key: { machine: string; runId: string }) =>
    `cairn review-panel record ${key.runId}${key.machine === caller ? "" : ` --machine ${key.machine}`} --file <path>`;
  const pullRequest = run.pullRequest;
  const sameCommit = new Set(count.unrecordedRuns.map((key) => JSON.stringify([key.machine, key.runId])));
  const otherCommits = pullRequest === undefined ? []
    : unrecordedPullRequestRuns(database, pullRequest)
      .filter((other) => !sameCommit.has(JSON.stringify([other.machine, other.runId])))
      .map((other) => `No findings are recorded for run ${other.runId} of ${pullRequest.repository}#${pullRequest.number} (${other.commit}): ${command(other)}`);
  return { count, next: [
    ...count.openHolds.map((hold) => `${hold.reviewer} holds in run ${hold.runId}. To decline it, add {"reviewer":"${hold.reviewer}","reason":"<why>"} ` +
      `to declinedHolds in that run's whole file: ${command(hold)}`),
    ...count.unrecordedRuns.map((key) => `No findings are recorded for run ${key.runId}: ${command(key)}`),
    ...otherCommits,
  ] };
}
