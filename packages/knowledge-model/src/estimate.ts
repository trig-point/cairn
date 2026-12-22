import type {CalibrationState} from "./calibration-store.ts";
import {termInTopicMapKey, type IdentityState, type TermId} from "./identity.ts";
import type {
  Observation,
  ObservationAxis,
  ObservationSubject,
  ReliabilityWeight,
  SubjectLevelObservation,
  TermFamiliarity,
  TermFamiliarityObservation,
  TermObservationSubject,
} from "./observation.ts";
import {isCalibrationExitWitness, type ObservationState} from "./observation-store.ts";
import {compareSubjectLevels, isSubjectLevel, type SubjectLevel} from "./subject-level.ts";
import {ContractValidationError, validationIssue} from "./validation.ts";

/** Raise this whenever a fold change can alter how an existing log reads. */
export const ESTIMATE_FOLD_VERSION = 1;

/** Inclusive: a score equal to the floor meets it. Every consumer's "low confidence" means below it. */
export const CONFIDENCE_FLOOR = 0.5;

export const CONFLICT_PENALTY = 0.25;

/** Confidence supported by one observation at each stamped reliability weight. */
export const RELIABILITY_CONFIDENCE = Object.freeze({
  1: 0.25,
  2: 0.5,
  3: 0.75,
  4: 1,
} as const satisfies Record<ReliabilityWeight, number>);

export const RETRIEVABILITY_HALF_LIFE_DAYS = 30;

/** The one definition of low retrievability, by age in whole UTC calendar days. */
export function isLowRetrievability(ageDays: number): boolean {
  return ageDays >= RETRIEVABILITY_HALF_LIFE_DAYS;
}

const MILLISECONDS_PER_DAY = 86_400_000;

export interface KnowledgeLogs {
  readonly identityState: IdentityState;
  readonly calibrationState: CalibrationState;
  readonly observationState: ObservationState;
}

interface EstimateConfidence {
  readonly score: number;
  readonly meetsFloor: boolean;
}

interface EstimateRetrievability {
  readonly score: number;
  readonly isLow: boolean;
  readonly ageDays: number;
  readonly lastEvidenceDate: string;
}

/** One competing reading with only its own evidence. Groups never mark a winner. */
export interface ReadingGroup<Reading, Evidence extends Observation> {
  readonly reading: Reading;
  readonly evidence: readonly Evidence[];
}

interface EstimateFields<Subject extends ObservationSubject> {
  readonly foldVersion: number;
  readonly subject: Subject;
  readonly axis: "follow";
}

type SubjectNoDataReason = "inactive-term-in-topic" | "uncalibrated-topic" | "exit-observation-missing";

type TermFamiliarityNoDataReason = SubjectNoDataReason | "no-eligible-evidence";

interface NoDataEstimate<Subject extends ObservationSubject, Reason extends string>
  extends EstimateFields<Subject> {
  readonly status: "no-data";
  readonly reason: Reason;
}

interface SubjectEstimateFields extends EstimateFields<ObservationSubject> {
  /** The containing topic supplied this result. */
  readonly inherited: boolean;
  readonly confidence: EstimateConfidence;
  readonly retrievability: EstimateRetrievability;
}

interface MeasuredSubjectEstimate extends SubjectEstimateFields {
  readonly status: "measured";
  readonly level: SubjectLevel;
  /** Only the observations the level rests on, in log order. */
  readonly evidence: readonly SubjectLevelObservation[];
}

/** No V1 event produces this: subject floors are compatible and a lowering is ordered, not competing. */
interface ConflictSubjectEstimate extends SubjectEstimateFields {
  readonly status: "conflict";
  /** Lowest band first. */
  readonly readings: readonly ReadingGroup<SubjectLevel, SubjectLevelObservation>[];
}

export type SubjectEstimate =
  | MeasuredSubjectEstimate
  | ConflictSubjectEstimate
  | NoDataEstimate<ObservationSubject, SubjectNoDataReason>;

interface MeasuredTermFamiliarity extends EstimateFields<TermObservationSubject> {
  readonly status: "measured";
  readonly familiarity: TermFamiliarity;
  readonly confidence: EstimateConfidence;
  readonly evidence: readonly TermFamiliarityObservation[];
}

interface ConflictTermFamiliarity extends EstimateFields<TermObservationSubject> {
  readonly status: "conflict";
  readonly confidence: EstimateConfidence;
  /** `unknown` first, then `known`. */
  readonly readings: readonly ReadingGroup<TermFamiliarity, TermFamiliarityObservation>[];
}

export type TermFamiliarityEstimate =
  | MeasuredTermFamiliarity
  | ConflictTermFamiliarity
  | NoDataEstimate<TermObservationSubject, TermFamiliarityNoDataReason>;

function invalidRead(code: string, message: string, field: string): ContractValidationError {
  return new ContractValidationError("invalid estimate read", [validationIssue(code, message, field)]);
}

type GatedObservations =
  | {readonly blocked: SubjectNoDataReason}
  | {readonly blocked: null; readonly eligible: readonly Observation[]};

/** Eligible means: of this topic, on the follow axis, post-calibration, and not tombstoned. */
function gateObservations(logs: KnowledgeLogs, subject: ObservationSubject): GatedObservations {
  const {topics, terms, memberships} = logs.identityState;
  if (!topics.has(subject.topicId)) {
    throw invalidRead("unknown-topic", `topic ${subject.topicId} does not exist`, "topicId");
  }
  if (subject.kind === "term-in-topic") {
    if (!terms.has(subject.termId)) {
      throw invalidRead("unknown-term", `term ${subject.termId} does not exist`, "termId");
    }
    if (memberships.get(termInTopicMapKey(subject.termId, subject.topicId)) !== "active") {
      return {blocked: "inactive-term-in-topic"};
    }
  }
  const calibration = logs.calibrationState.get(subject.topicId);
  if (calibration === undefined) return {blocked: "uncalibrated-topic"};
  const {observations, tombstones} = logs.observationState;
  const tombstoned = new Set(tombstones.map((tombstone) => tombstone.sourceId));
  if (!observations.some((observation) =>
    isCalibrationExitWitness(observation, subject.topicId, calibration, tombstoned))) {
    return {blocked: "exit-observation-missing"};
  }
  return {
    blocked: null,
    eligible: observations.filter((observation) => observation.subject.topicId === subject.topicId
      && observation.axis === "follow"
      && !observation.calibrationEra
      && !tombstoned.has(observation.sourceId)),
  };
}

function isLevelObservation(observation: Observation): observation is SubjectLevelObservation {
  return isSubjectLevel(observation.observedLevel);
}

function strongestSupport(evidence: readonly Observation[]): number {
  return Math.max(0, ...evidence.map((observation) => RELIABILITY_CONFIDENCE[observation.reliabilityWeight]));
}

function confidenceOf(score: number): EstimateConfidence {
  return {score, meetsFloor: score >= CONFIDENCE_FLOOR};
}

/** A level and the observations it rests on. */
interface Support {
  readonly level: SubjectLevel;
  readonly evidence: ReadonlySet<SubjectLevelObservation>;
}

/** One subject's own evidence. Topic and term observations never share a track. */
interface Track {
  floor: Support | null;
  /** Unprompted reasoning at `follows` since the subject's last lowering. */
  reasoning: readonly SubjectLevelObservation[];
}

/** A term's lowering, held apart from its floor because a ceiling supplies no floor. */
interface TermHold extends Support {
  /** The topic has met the lowered level, so the topic's next move ends the hold. */
  readonly topicMet: boolean;
}

function contextKey({context}: Observation): string {
  return JSON.stringify([context.kind, context.reference]);
}

function raise(track: Track, level: SubjectLevel, supporting: readonly SubjectLevelObservation[], hold: TermHold | null): void {
  const difference = track.floor === null ? 1 : compareSubjectLevels(level, track.floor.level);
  if (difference < 0) return;
  const agreeing = difference === 0 ? track.floor?.evidence : hold?.level === level ? hold.evidence : undefined;
  track.floor = {level, evidence: new Set([...agreeing ?? [], ...supporting])};
}

function applyFloor(track: Track, observation: SubjectLevelObservation, hold: TermHold | null = null): void {
  raise(track, observation.observedLevel, [observation], hold);
  if (observation.event !== "unprompted-reasoning" || observation.observedLevel !== "follows") return;
  track.reasoning = [...track.reasoning, observation];
  if (new Set(track.reasoning.map(contextKey)).size >= 2) raise(track, "fluent", track.reasoning, hold);
}

/** Returns the lowered level's support, or null when the ceiling is not below the level in force. */
function applyLowering(track: Track, inForce: Support | null, lowering: SubjectLevelObservation): Support | null {
  track.reasoning = [];
  const ceiling = lowering.observedLevel;
  if (inForce === null || compareSubjectLevels(ceiling, inForce.level) >= 0) return null;
  const lowered: Support = {level: ceiling, evidence: new Set([lowering])};
  if (track.floor !== null && compareSubjectLevels(track.floor.level, ceiling) >= 0) track.floor = lowered;
  return lowered;
}

/** The higher support; `first` wins a tie. */
function higher(first: Support | null, second: Support | null): Support | null {
  if (first === null || second === null) return first ?? second;
  return compareSubjectLevels(first.level, second.level) >= 0 ? first : second;
}

/** Ends a hold once the topic drops below the term or moves up after meeting it. */
function settleHold(topic: Support | null, term: Track, hold: TermHold | null): TermHold | null {
  const held = higher(term.floor, hold);
  if (hold === null || held === null || topic === null) return null;
  const topicAbove = compareSubjectLevels(topic.level, held.level);
  if (topicAbove === 0) return {...hold, topicMet: true};
  return topicAbove > 0 && !hold.topicMet ? hold : null;
}

function levelInForce(topic: Support | null, term: Track, hold: TermHold | null): Support | null {
  return hold === null ? higher(term.floor, topic) : higher(term.floor, hold);
}

/** Folds topic and term records in one pass, because a term lowering acts on the topic's level at its position. */
function foldLevel(observations: readonly SubjectLevelObservation[], termId: TermId | null): Support | null {
  const topic: Track = {floor: null, reasoning: []};
  const term: Track = {floor: null, reasoning: []};
  let hold: TermHold | null = null;
  for (const observation of observations) {
    const lowers = observation.event === "level-lowered";
    if (observation.subject.kind === "topic") {
      if (lowers) applyLowering(topic, topic.floor, observation);
      else applyFloor(topic, observation);
    } else if (observation.subject.termId !== termId) {
      continue;
    } else if (lowers) {
      const lowered = applyLowering(term, levelInForce(topic.floor, term, hold), observation);
      if (lowered !== null) hold = {...lowered, topicMet: false};
    } else {
      applyFloor(term, observation, hold);
    }
    hold = settleHold(topic.floor, term, hold);
  }
  return levelInForce(topic.floor, term, hold);
}

/** Two-context fluency is only as strong as the weaker observation of its strongest pair of contexts. */
function levelConfidence({level, evidence}: Support): EstimateConfidence {
  const direct = [...evidence].filter((observation) => observation.observedLevel === level);
  const strongestByContext = new Map<string, number>();
  for (const observation of evidence) {
    if (observation.observedLevel === level) continue;
    const key = contextKey(observation);
    strongestByContext.set(key, Math.max(strongestByContext.get(key) ?? 0, strongestSupport([observation])));
  }
  const pairSupport = [...strongestByContext.values()].sort((left, right) => right - left)[1] ?? 0;
  return confidenceOf(Math.max(strongestSupport(direct), pairSupport));
}

function retrievabilityOf(evidence: readonly Observation[], now: Date): EstimateRetrievability {
  const lastEvidenceDate = evidence.map((observation) => observation.date).sort().at(-1);
  if (lastEvidenceDate === undefined) throw new Error("retrievability needs at least one observation");
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const ageDays = Math.max(0, (today - Date.parse(lastEvidenceDate)) / MILLISECONDS_PER_DAY);
  return {
    score: 0.5 ** (ageDays / RETRIEVABILITY_HALF_LIFE_DAYS),
    isLow: isLowRetrievability(ageDays),
    ageDays,
    lastEvidenceDate,
  };
}

/**
 * Derives one subject's level from the loaded logs, storing nothing. Observed levels are used as
 * given: the store already refused any above its event's cap.
 */
export function deriveSubjectEstimate(
  logs: KnowledgeLogs,
  subject: ObservationSubject,
  axis: ObservationAxis,
  now: Date,
): SubjectEstimate {
  if (axis !== "follow") throw invalidRead("unsupported-axis", `V1 does not derive the ${axis} axis`, "axis");
  if (Number.isNaN(now.getTime())) throw invalidRead("invalid-now", "now must be a valid date", "now");
  const fields = {foldVersion: ESTIMATE_FOLD_VERSION, subject, axis};
  const gated = gateObservations(logs, subject);
  if (gated.blocked !== null) return {status: "no-data", ...fields, reason: gated.blocked};
  const levelObservations = gated.eligible.filter(isLevelObservation);
  const support = foldLevel(levelObservations, subject.kind === "topic" ? null : subject.termId);
  if (support === null) throw new Error("a topic with an exit observation derived no level");
  const evidence = levelObservations.filter((observation) => support.evidence.has(observation));
  return {
    status: "measured",
    ...fields,
    level: support.level,
    inherited: evidence.some((observation) => observation.subject.kind !== subject.kind),
    confidence: levelConfidence(support),
    retrievability: retrievabilityOf(evidence, now),
    evidence,
  };
}

/** Looks up one term's familiarity from that pair's own observations; it never inherits. */
export function readTermFamiliarity(logs: KnowledgeLogs, subject: TermObservationSubject): TermFamiliarityEstimate {
  const fields = {foldVersion: ESTIMATE_FOLD_VERSION, subject, axis: "follow" as const};
  const gated = gateObservations(logs, subject);
  if (gated.blocked !== null) return {status: "no-data", ...fields, reason: gated.blocked};
  const own = gated.eligible.filter((observation): observation is TermFamiliarityObservation =>
    !isLevelObservation(observation) && observation.subject.kind === "term-in-topic"
      && observation.subject.termId === subject.termId);
  const readings = (["unknown", "known"] as const)
    .map((reading) => ({reading, evidence: own.filter((observation) => observation.observedLevel === reading)}))
    .filter(({evidence}) => evidence.length > 0);
  const [first, second] = readings;
  if (first === undefined) return {status: "no-data", ...fields, reason: "no-eligible-evidence"};
  if (second === undefined) {
    const {reading, evidence} = first;
    return {status: "measured", ...fields, familiarity: reading, confidence: confidenceOf(strongestSupport(evidence)), evidence};
  }
  const weakerSide = Math.min(strongestSupport(first.evidence), strongestSupport(second.evidence));
  return {status: "conflict", ...fields, confidence: confidenceOf(Math.max(0, weakerSide - CONFLICT_PENALTY)), readings};
}
