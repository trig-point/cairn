import {randomUUID} from "node:crypto";

import type {TermId, TopicId} from "./identity.ts";

declare const SOURCE_ID_BRAND: unique symbol;

export type SourceId = string & {readonly [SOURCE_ID_BRAND]: "source-id"};

export type ObservationAxis = "follow" | "apply";

export type SubjectLevel = "new" | "encountered" | "follows" | "fluent";

export type TermFamiliarity = "unknown" | "known";

export type SourceKind = "live" | "authored-artifact" | "self-report" | "mined";

export type ObservableEvent =
  | "answered-question"
  | "corrected-model"
  | "asked-term-meaning"
  | "authored-artifact"
  | "attested"
  | "unprompted-reasoning"
  | "prompted-elaboration"
  | "level-lowered";

export type ContextKind =
  | "conversation-session"
  | "pull-request"
  | "tracker-issue"
  | "meeting"
  | "document"
  | "calibration-run";

/** Two contexts are the same context exactly when both kind and reference match. */
export interface ObservationContext {
  readonly kind: ContextKind;
  readonly reference: string;
}

export type ReliabilityWeight = 4 | 3 | 2 | 1;

export const SOURCE_RELIABILITY_WEIGHTS = Object.freeze({
  live: 4,
  "authored-artifact": 3,
  "self-report": 2,
  mined: 1,
} as const satisfies Record<SourceKind, ReliabilityWeight>);

interface SupportedSourceEventPair {
  readonly status: "supported";
  readonly reliabilityWeight: ReliabilityWeight;
}

interface UnsupportedSourceEventPair {
  readonly status: "unsupported";
  readonly reason: string;
}

export type SourceEventReliability = SupportedSourceEventPair | UnsupportedSourceEventPair;

function supported(reliabilityWeight: ReliabilityWeight): SupportedSourceEventPair {
  return Object.freeze({status: "supported", reliabilityWeight});
}

function unsupported(reason: string): UnsupportedSourceEventPair {
  return Object.freeze({status: "unsupported", reason});
}

const SELF_REPORT_UNSUPPORTED_REASON =
  "No V1 writer or event path is defined for this self-report pair.";
const MINED_UNSUPPORTED_REASON = "mined has no V1 writer or event path.";

export const SOURCE_EVENT_RELIABILITY = Object.freeze({
  live: Object.freeze({
    "answered-question": supported(SOURCE_RELIABILITY_WEIGHTS.live),
    "corrected-model": supported(SOURCE_RELIABILITY_WEIGHTS.live),
    "asked-term-meaning": supported(SOURCE_RELIABILITY_WEIGHTS.live),
    "authored-artifact": supported(SOURCE_RELIABILITY_WEIGHTS.live),
    attested: unsupported("No live-source producer is defined for an attestation."),
    "unprompted-reasoning": supported(SOURCE_RELIABILITY_WEIGHTS.live),
    "prompted-elaboration": supported(SOURCE_RELIABILITY_WEIGHTS.live),
    "level-lowered": unsupported("Only a confirmed self-report can lower a level."),
  }),
  "authored-artifact": Object.freeze({
    "answered-question": unsupported("An artifact cannot answer a question."),
    "corrected-model": unsupported("An artifact cannot correct a model."),
    "asked-term-meaning": unsupported("An artifact cannot ask what a term means."),
    "authored-artifact": supported(SOURCE_RELIABILITY_WEIGHTS["authored-artifact"]),
    attested: unsupported("An artifact cannot attest a level."),
    "unprompted-reasoning": unsupported("An artifact cannot perform the operator's reasoning act."),
    "prompted-elaboration": unsupported(
      "An artifact cannot provide the operator's prompted elaboration.",
    ),
    "level-lowered": unsupported("An artifact cannot state the operator's request to lower a level."),
  }),
  "self-report": Object.freeze({
    "answered-question": unsupported(SELF_REPORT_UNSUPPORTED_REASON),
    "corrected-model": unsupported(SELF_REPORT_UNSUPPORTED_REASON),
    "asked-term-meaning": unsupported(SELF_REPORT_UNSUPPORTED_REASON),
    "authored-artifact": unsupported(SELF_REPORT_UNSUPPORTED_REASON),
    attested: supported(SOURCE_RELIABILITY_WEIGHTS["self-report"]),
    "unprompted-reasoning": unsupported(SELF_REPORT_UNSUPPORTED_REASON),
    "prompted-elaboration": unsupported(SELF_REPORT_UNSUPPORTED_REASON),
    "level-lowered": supported(SOURCE_RELIABILITY_WEIGHTS["self-report"]),
  }),
  mined: Object.freeze({
    "answered-question": unsupported(MINED_UNSUPPORTED_REASON),
    "corrected-model": unsupported(MINED_UNSUPPORTED_REASON),
    "asked-term-meaning": unsupported(MINED_UNSUPPORTED_REASON),
    "authored-artifact": unsupported(MINED_UNSUPPORTED_REASON),
    attested: unsupported(MINED_UNSUPPORTED_REASON),
    "unprompted-reasoning": unsupported(MINED_UNSUPPORTED_REASON),
    "prompted-elaboration": unsupported(MINED_UNSUPPORTED_REASON),
    "level-lowered": unsupported("Mined evidence cannot lower a level."),
  }),
} as const satisfies Record<SourceKind, Record<ObservableEvent, SourceEventReliability>>);

export interface TopicObservationSubject {
  readonly kind: "topic";
  readonly topicId: TopicId;
}

export interface TermObservationSubject {
  readonly kind: "term-in-topic";
  readonly termId: TermId;
  readonly topicId: TopicId;
}

export type ObservationSubject = TopicObservationSubject | TermObservationSubject;

interface ObservationClaimFields {
  readonly axis: ObservationAxis;
  readonly event: ObservableEvent;
  readonly evidence: string;
  readonly sourceKind: SourceKind;
  readonly date: string;
  readonly context: ObservationContext;
}

export interface SubjectLevelObservationClaim extends ObservationClaimFields {
  readonly subject: ObservationSubject;
  readonly observedLevel: SubjectLevel;
}

export interface TermFamiliarityObservationClaim extends ObservationClaimFields {
  readonly subject: TermObservationSubject;
  readonly observedLevel: TermFamiliarity;
}

export type ObservationClaim = SubjectLevelObservationClaim | TermFamiliarityObservationClaim;

interface StampedObservationFields {
  readonly sourceId: SourceId;
  readonly reliabilityWeight: ReliabilityWeight;
  readonly calibrationEra: boolean;
}

export interface SubjectLevelObservation
  extends SubjectLevelObservationClaim, StampedObservationFields {}

export interface TermFamiliarityObservation
  extends TermFamiliarityObservationClaim, StampedObservationFields {}

export type Observation = SubjectLevelObservation | TermFamiliarityObservation;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export function mintSourceId(): SourceId {
  return randomUUID() as SourceId;
}

export function isSourceId(value: unknown): value is SourceId {
  return typeof value === "string" && UUID_PATTERN.test(value);
}
