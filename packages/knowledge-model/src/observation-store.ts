import {readFile} from "node:fs/promises";

import {isAbsentLog} from "./absent-log.ts";
import type {CalibrationState, TopicCalibration} from "./calibration-store.ts";

import {
  isTermId,
  isTopicId,
  termInTopicMapKey,
  type IdentityState,
  type TopicId,
} from "./identity.ts";
import {
  isSourceId,
  mintSourceId,
  SOURCE_EVENT_RELIABILITY,
  type ContextKind,
  type ObservableEvent,
  type Observation,
  type ObservationAxis,
  type ObservationClaim,
  type ObservationContext,
  type ObservationSubject,
  type ReliabilityWeight,
  type SourceId,
  type SourceKind,
  type SubjectLevel,
  type TermFamiliarity,
  type TermObservationSubject,
} from "./observation.ts";
import {appendSynced, syncLog} from "./synced-append.ts";
import {
  assertExactFields,
  ContractValidationError,
  isRecord,
  validationIssue,
} from "./validation.ts";

export const MAX_OBSERVATION_EVENT_BYTES = 64 * 1024;

export interface ObservationAppendedEvent {
  readonly type: "observation-appended";
  readonly observation: Observation;
}

export interface SourceTombstonedEvent {
  readonly type: "source-tombstoned";
  readonly sourceId: SourceId;
  readonly reason: string;
}

export type ObservationEvent = ObservationAppendedEvent | SourceTombstonedEvent;

export interface ObservationState {
  readonly observations: readonly Observation[];
  readonly tombstones: readonly SourceTombstonedEvent[];
}

/** The era stamp establishes order relative to calibration control across the two logs. */
export function isCalibrationExitWitness(
  observation: Observation,
  topicId: TopicId,
  calibration: TopicCalibration | undefined,
  tombstonedSources: ReadonlySet<SourceId>,
): boolean {
  return calibration !== undefined
    && !tombstonedSources.has(observation.sourceId)
    && observation.subject.kind === "topic"
    && observation.subject.topicId === topicId
    && observation.axis === "follow"
    && observation.calibrationEra === false
    && ((observation.sourceKind === "self-report" && observation.event === "attested")
      || (observation.sourceKind === "live" && observation.context.kind === "calibration-run"
        && (observation.event === "answered-question" || observation.event === "prompted-elaboration")));
}

export interface ObservationStore {
  load(): Promise<ObservationState>;

  /**
   * Live callers must show the proposed observation to the operator and receive his confirmation first.
   * Each claim's context reference must name something with an identity of its own (a session, pull
   * request, issue, meeting, document or calibration run), never a value minted for the observation.
   * A reference carries its issuer, such as a repository with a pull request number, because it is
   * unique only within that issuer. The store checks only the context's shape. Each claim's era comes
   * from the loaded calibration control for its topic.
   */
  append(
    claims: readonly ObservationClaim[],
    identityState: IdentityState,
    calibrationState: CalibrationState,
  ): Promise<SourceId>;

  tombstoneSource(sourceId: SourceId, reason: string): Promise<void>;

  /** Flushes the log, so an observation read back from it is durable before its source id is returned. */
  sync(): Promise<void>;
}

export class ObservationStoreReadError extends Error {
  override readonly cause: unknown;

  constructor(filePath: string, cause: unknown) {
    super(`failed to read observation log ${filePath}`);
    this.name = "ObservationStoreReadError";
    this.cause = cause;
  }
}

export class ObservationStoreCorruptionError extends Error {
  readonly code = "knowledge-log-corrupt";
  readonly lineNumber: number;
  override readonly cause: unknown;

  constructor(filePath: string, lineNumber: number, cause: unknown) {
    super(`invalid observation log ${filePath} at line ${lineNumber}`);
    this.name = "ObservationStoreCorruptionError";
    this.lineNumber = lineNumber;
    this.cause = cause;
  }
}

export class ObservationEventTooLargeError extends Error {
  readonly encodedBytes: number;

  constructor(encodedBytes: number) {
    super(
      `observation event is ${encodedBytes} bytes, exceeding the ${MAX_OBSERVATION_EVENT_BYTES}-byte cap`,
    );
    this.name = "ObservationEventTooLargeError";
    this.encodedBytes = encodedBytes;
  }
}

export class ObservationStoreAppendError extends Error {
  override readonly cause: unknown;

  constructor(filePath: string, cause: unknown) {
    super(`failed to append the complete observation event to ${filePath}`);
    this.name = "ObservationStoreAppendError";
    this.cause = cause;
  }
}

export class ObservationDerivedFieldError extends Error {
  readonly field: "sourceId" | "reliabilityWeight" | "calibrationEra";

  constructor(field: "sourceId" | "reliabilityWeight" | "calibrationEra") {
    super(`observation append input must not supply derived field ${field}`);
    this.name = "ObservationDerivedFieldError";
    this.field = field;
  }
}

export class ObservationEmptyBatchError extends Error {
  constructor() {
    super("observation append requires at least one claim");
    this.name = "ObservationEmptyBatchError";
  }
}

export class TopicUncalibratedError extends Error {
  readonly code: "attestation-topic-uncalibrated" | "lowering-topic-uncalibrated";
  readonly claimIndex: number;
  readonly topicId: TopicId;

  constructor(event: "attested" | "level-lowered", claimIndex: number, topicId: TopicId) {
    const code = event === "attested" ? "attestation-topic-uncalibrated" : "lowering-topic-uncalibrated";
    super(`observation claim ${claimIndex} is ${event} on topic ${topicId}, which is uncalibrated`);
    this.name = "TopicUncalibratedError";
    this.code = code;
    this.claimIndex = claimIndex;
    this.topicId = topicId;
  }
}

export class UnsupportedObservationCombinationError extends Error {
  readonly sourceKind: SourceKind;
  readonly event: ObservableEvent;
  readonly reason: string;

  constructor(sourceKind: SourceKind, event: ObservableEvent, reason: string) {
    super(`unsupported observation combination ${sourceKind}/${event}: ${reason}`);
    this.name = "UnsupportedObservationCombinationError";
    this.sourceKind = sourceKind;
    this.event = event;
    this.reason = reason;
  }
}

interface ParsedClaim {
  readonly claim: ObservationClaim;
  readonly reliabilityWeight: ReliabilityWeight;
}

interface PlannedClaim extends ParsedClaim {
  readonly calibrationEra: boolean;
}

interface MutableObservationState {
  readonly observations: Observation[];
  readonly tombstones: SourceTombstonedEvent[];
}

export const SUBJECT_LEVEL_ORDER = Object.freeze({
  new: 0,
  encountered: 1,
  follows: 2,
  fluent: 3,
} as const satisfies Record<SubjectLevel, number>);

const SUBJECT_LEVELS = new Set<SubjectLevel>(["new", "encountered", "follows", "fluent"]);
const TERM_FAMILIARITIES = new Set<TermFamiliarity>(["unknown", "known"]);
const SOURCE_KINDS = new Set<SourceKind>(["live", "authored-artifact", "self-report", "mined"]);
const OBSERVABLE_EVENTS: Readonly<Record<ObservableEvent, true>> = Object.freeze({
  "answered-question": true,
  "corrected-model": true,
  "asked-term-meaning": true,
  "authored-artifact": true,
  attested: true,
  "unprompted-reasoning": true,
  "prompted-elaboration": true,
  "level-lowered": true,
});
const CONTEXT_KINDS: Readonly<Record<ContextKind, true>> = Object.freeze({
  "conversation-session": true,
  "pull-request": true,
  "tracker-issue": true,
  meeting: true,
  document: true,
  "calibration-run": true,
});
const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/u;

function requireString(value: unknown, field: string): string {
  if (typeof value === "string") return value;
  throw new ContractValidationError("invalid observation", [
    validationIssue("invalid-string", `${field} must be a string`, field),
  ]);
}

function requireNonEmptyString(value: unknown, field: string): string {
  const stringValue = requireString(value, field);
  if (stringValue.trim().length > 0) return stringValue;
  throw new ContractValidationError("invalid observation", [
    validationIssue("empty-string", `${field} must not be empty`, field),
  ]);
}

function parseObservationDate(value: unknown): string {
  const date = requireString(value, "date");
  const match = ISO_DATE_PATTERN.exec(date);
  if (match !== null) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const parsedDate = new Date(Date.UTC(year, month - 1, day));
    if (
      parsedDate.getUTCFullYear() === year
      && parsedDate.getUTCMonth() === month - 1
      && parsedDate.getUTCDate() === day
    ) {
      return date;
    }
  }
  throw new ContractValidationError("invalid observation", [
    validationIssue("invalid-date", "date must be a real calendar date in YYYY-MM-DD form", "date"),
  ]);
}

function parseAxis(value: unknown): ObservationAxis {
  if (value === "follow") return value;
  if (value === "apply") {
    throw new ContractValidationError("invalid observation", [
      validationIssue("unsupported-axis", "V1 does not populate the apply axis", "axis"),
    ]);
  }
  throw new ContractValidationError("invalid observation", [
    validationIssue("invalid-axis", "axis must be follow or apply", "axis"),
  ]);
}

function parseSourceKind(value: unknown): SourceKind {
  if (typeof value === "string" && SOURCE_KINDS.has(value as SourceKind)) {
    return value as SourceKind;
  }
  throw new ContractValidationError("invalid observation", [
    validationIssue("invalid-source-kind", `source kind ${String(value)} is not allowed`, "sourceKind"),
  ]);
}

function parseObservableEvent(value: unknown): ObservableEvent {
  if (value === "assistant-judgment") {
    throw new ContractValidationError("invalid observation", [
      validationIssue(
        "assistant-judgment-not-observable",
        "assistant-judgment is not an admissible observable event",
        "event",
      ),
    ]);
  }
  if (typeof value === "string" && Object.hasOwn(OBSERVABLE_EVENTS, value)) {
    return value as ObservableEvent;
  }
  throw new ContractValidationError("invalid observation", [
    validationIssue(
      "unknown-observable-event",
      `observable event ${String(value)} is not allowed`,
      "event",
    ),
  ]);
}

function parseContext(value: unknown): ObservationContext {
  if (!isRecord(value)) {
    throw new ContractValidationError("invalid observation", [
      validationIssue("invalid-context", "context must be an object", "context"),
    ]);
  }
  assertExactFields(value, ["kind", "reference"], "observation context");
  if (typeof value.kind !== "string" || !Object.hasOwn(CONTEXT_KINDS, value.kind)) {
    throw new ContractValidationError("invalid observation", [
      validationIssue("invalid-context-kind", `context kind ${String(value.kind)} is not allowed`, "kind"),
    ]);
  }
  const reference = requireNonEmptyString(value.reference, "reference");
  if (reference !== reference.trim()) {
    throw new ContractValidationError("invalid observation", [
      validationIssue(
        "untrimmed-context-reference",
        "context reference must not start or end with whitespace",
        "reference",
      ),
    ]);
  }
  return Object.freeze({kind: value.kind as ContextKind, reference});
}

function parseSourceId(value: unknown): SourceId {
  if (isSourceId(value)) return value;
  throw new ContractValidationError("invalid observation", [
    validationIssue("invalid-source-id", "sourceId must be a minted source id", "sourceId"),
  ]);
}

function parseTopicSubject(value: Record<string, unknown>): ObservationSubject {
  assertExactFields(value, ["kind", "topicId"], "observation subject");
  if (!isTopicId(value.topicId)) {
    throw new ContractValidationError("invalid observation", [
      validationIssue("invalid-topic-id", "topicId must be a minted topic id", "topicId"),
    ]);
  }
  return Object.freeze({kind: "topic", topicId: value.topicId});
}

function parseTermSubject(value: Record<string, unknown>): TermObservationSubject {
  assertExactFields(value, ["kind", "termId", "topicId"], "observation subject");
  if (!isTermId(value.termId)) {
    throw new ContractValidationError("invalid observation", [
      validationIssue("invalid-term-id", "termId must be a minted term id", "termId"),
    ]);
  }
  if (!isTopicId(value.topicId)) {
    throw new ContractValidationError("invalid observation", [
      validationIssue("invalid-topic-id", "topicId must be a minted topic id", "topicId"),
    ]);
  }
  return Object.freeze({kind: "term-in-topic", termId: value.termId, topicId: value.topicId});
}

function parseSubject(value: unknown): ObservationSubject {
  if (!isRecord(value)) {
    throw new ContractValidationError("invalid observation", [
      validationIssue("invalid-subject", "subject must be an object", "subject"),
    ]);
  }
  if (value.kind === "topic") return parseTopicSubject(value);
  if (value.kind === "term-in-topic") return parseTermSubject(value);
  throw new ContractValidationError("invalid observation", [
    validationIssue("invalid-subject-kind", `subject kind ${String(value.kind)} is not allowed`, "kind"),
  ]);
}

function parseSubjectLevel(value: unknown): SubjectLevel {
  if (typeof value === "string" && SUBJECT_LEVELS.has(value as SubjectLevel)) {
    return value as SubjectLevel;
  }
  throw new ContractValidationError("invalid observation", [
    validationIssue("invalid-subject-level", `subject level ${String(value)} is not allowed`, "observedLevel"),
  ]);
}

function parseTermFamiliarity(value: unknown): TermFamiliarity {
  if (typeof value === "string" && TERM_FAMILIARITIES.has(value as TermFamiliarity)) {
    return value as TermFamiliarity;
  }
  throw new ContractValidationError("invalid observation", [
    validationIssue(
      "invalid-term-familiarity",
      `term familiarity ${String(value)} is not allowed`,
      "observedLevel",
    ),
  ]);
}

type SubjectLevelEvent = Exclude<ObservableEvent, "asked-term-meaning">;

interface SubjectLevelCap {
  readonly maximumLevel: SubjectLevel;
  readonly loweredByCalibration: boolean;
}

function subjectLevelCap(event: SubjectLevelEvent, calibrationEra: boolean): SubjectLevelCap {
  switch (event) {
    case "answered-question":
      return {maximumLevel: "encountered", loweredByCalibration: false};
    case "corrected-model":
    case "prompted-elaboration":
    case "unprompted-reasoning":
    case "level-lowered":
      return {maximumLevel: "follows", loweredByCalibration: false};
    case "attested":
    case "authored-artifact":
      return calibrationEra
        ? {maximumLevel: "follows", loweredByCalibration: true}
        : {maximumLevel: "fluent", loweredByCalibration: false};
  }
}

function assertSubjectLevelCap(
  event: SubjectLevelEvent,
  level: SubjectLevel,
  calibrationEra: boolean,
): void {
  const cap = subjectLevelCap(event, calibrationEra);
  if (SUBJECT_LEVEL_ORDER[level] <= SUBJECT_LEVEL_ORDER[cap.maximumLevel]) return;
  const capScope = cap.loweredByCalibration ? " in a calibration-era observation" : "";
  throw new ContractValidationError("invalid observation", [
    validationIssue(
      "observed-level-exceeds-event-cap",
      `${event} can demonstrate at most ${cap.maximumLevel}${capScope}, not ${level}`,
      "observedLevel",
    ),
  ]);
}

function parseObservedLevel(
  value: unknown,
  subject: ObservationSubject,
  event: ObservableEvent,
  calibrationEra: boolean,
): SubjectLevel | TermFamiliarity {
  if (event === "asked-term-meaning") {
    if (subject.kind !== "term-in-topic") {
      throw new ContractValidationError("invalid observation", [
        validationIssue(
          "term-event-requires-term-subject",
          "asked-term-meaning requires a term-in-topic subject",
          "subject",
        ),
      ]);
    }
    const familiarity = parseTermFamiliarity(value);
    if (familiarity === "unknown") return familiarity;
    throw new ContractValidationError("invalid observation", [
      validationIssue(
        "asked-term-meaning-requires-unknown",
        "asked-term-meaning can demonstrate only unknown term familiarity",
        "observedLevel",
      ),
    ]);
  }
  const level = parseSubjectLevel(value);
  assertSubjectLevelCap(event, level, calibrationEra);
  return level;
}

function reliabilityFor(sourceKind: SourceKind, event: ObservableEvent): ReliabilityWeight {
  const tableEntry = SOURCE_EVENT_RELIABILITY[sourceKind][event];
  if (tableEntry.status === "supported") return tableEntry.reliabilityWeight;
  throw new UnsupportedObservationCombinationError(sourceKind, event, tableEntry.reason);
}

function parseClaimableFields(value: Record<string, unknown>, calibrationEra: boolean): ParsedClaim {
  const subject = parseSubject(value.subject);
  const axis = parseAxis(value.axis);
  const event = parseObservableEvent(value.event);
  const sourceKind = parseSourceKind(value.sourceKind);
  const reliabilityWeight = reliabilityFor(sourceKind, event);
  const observedLevel = parseObservedLevel(value.observedLevel, subject, event, calibrationEra);
  const sharedFields = {
    subject,
    axis,
    event,
    evidence: requireNonEmptyString(value.evidence, "evidence"),
    sourceKind,
    date: parseObservationDate(value.date),
    context: parseContext(value.context),
  };
  const claim: ObservationClaim = observedLevel === "unknown" || observedLevel === "known"
    ? Object.freeze({...sharedFields, subject: subject as TermObservationSubject, observedLevel})
    : Object.freeze({...sharedFields, observedLevel});
  return {claim, reliabilityWeight};
}

const CLAIM_FIELDS = [
  "subject",
  "axis",
  "observedLevel",
  "event",
  "evidence",
  "sourceKind",
  "date",
  "context",
] as const;

// Checks only the era-free ceilings; append applies the calibration-era cap once it knows the era.
function parseClaimInput(value: unknown): ParsedClaim {
  if (!isRecord(value)) {
    throw new ContractValidationError("invalid observation claim", [
      validationIssue("invalid-observation-claim", "observation claim must be an object"),
    ]);
  }
  for (const derivedField of ["sourceId", "reliabilityWeight", "calibrationEra"] as const) {
    if (Object.hasOwn(value, derivedField)) throw new ObservationDerivedFieldError(derivedField);
  }
  assertExactFields(value, CLAIM_FIELDS, "observation claim");
  return parseClaimableFields(value, false);
}

export function parseObservationClaim(value: unknown): ObservationClaim {
  return parseClaimInput(value).claim;
}

export function parseObservation(value: unknown): Observation {
  if (!isRecord(value)) {
    throw new ContractValidationError("invalid observation", [
      validationIssue("invalid-observation", "observation must be an object"),
    ]);
  }
  assertExactFields(
    value,
    [...CLAIM_FIELDS, "sourceId", "reliabilityWeight", "calibrationEra"],
    "observation",
  );
  if (typeof value.calibrationEra !== "boolean") {
    throw new ContractValidationError("invalid observation", [
      validationIssue(
        "invalid-calibration-era",
        "calibrationEra must be a boolean",
        "calibrationEra",
      ),
    ]);
  }
  const parsedClaim = parseClaimableFields(value, value.calibrationEra);
  if (value.reliabilityWeight !== parsedClaim.reliabilityWeight) {
    throw new ContractValidationError("invalid observation", [
      validationIssue(
        "invalid-reliability-weight",
        `reliabilityWeight must be ${parsedClaim.reliabilityWeight} for this source and event`,
        "reliabilityWeight",
      ),
    ]);
  }
  return Object.freeze({
    ...parsedClaim.claim,
    sourceId: parseSourceId(value.sourceId),
    reliabilityWeight: parsedClaim.reliabilityWeight,
    calibrationEra: value.calibrationEra,
  });
}

function parseTombstone(value: Record<string, unknown>): SourceTombstonedEvent {
  assertExactFields(value, ["type", "sourceId", "reason"], "observation event");
  return Object.freeze({
    type: "source-tombstoned",
    sourceId: parseSourceId(value.sourceId),
    reason: requireNonEmptyString(value.reason, "reason"),
  });
}

export function parseObservationEvent(value: unknown): ObservationEvent {
  if (!isRecord(value)) {
    throw new ContractValidationError("invalid observation event", [
      validationIssue("invalid-event", "observation event must be an object"),
    ]);
  }
  if (value.type === "observation-appended") {
    assertExactFields(value, ["type", "observation"], "observation event");
    return Object.freeze({type: "observation-appended", observation: parseObservation(value.observation)});
  }
  if (value.type === "source-tombstoned") return parseTombstone(value);
  throw new ContractValidationError("invalid observation event", [
    validationIssue(
      "unknown-event-type",
      `observation log is append-only; event type ${String(value.type)} is not allowed`,
      "type",
    ),
  ]);
}

function emptyMutableState(): MutableObservationState {
  return {observations: [], tombstones: []};
}

function freezeState(state: MutableObservationState): ObservationState {
  return Object.freeze({
    observations: Object.freeze([...state.observations]),
    tombstones: Object.freeze([...state.tombstones]),
  });
}

function applyEvent(state: MutableObservationState, event: ObservationEvent): void {
  if (event.type === "observation-appended") {
    state.observations.push(event.observation);
    return;
  }
  if (!state.observations.some((observation) => observation.sourceId === event.sourceId)) {
    throw new ContractValidationError("invalid observation event sequence", [
      validationIssue(
        "unknown-source-id",
        `source tombstone names source ${event.sourceId}, which has no observations`,
        "sourceId",
      ),
    ]);
  }
  state.tombstones.push(event);
}

export function foldObservationEvents(events: readonly ObservationEvent[]): ObservationState {
  const state = emptyMutableState();
  for (const event of events) applyEvent(state, parseObservationEvent(event));
  return freezeState(state);
}

function assertSubjectExists(subject: ObservationSubject, identityState: IdentityState): void {
  if (subject.kind === "topic") {
    if (identityState.topics.has(subject.topicId)) return;
    throw new ContractValidationError("invalid observation subject", [
      validationIssue("unknown-topic", `topic ${subject.topicId} does not exist`, "topicId"),
    ]);
  }
  const term = identityState.terms.get(subject.termId);
  const topicExists = identityState.topics.has(subject.topicId);
  const termNamesTopic = term?.topicIds.includes(subject.topicId) === true;
  const membershipIsActive = identityState.memberships.get(
    termInTopicMapKey(subject.termId, subject.topicId),
  ) === "active";
  if (term !== undefined && topicExists && termNamesTopic && membershipIsActive) return;
  throw new ContractValidationError("invalid observation subject", [
    validationIssue(
      "inactive-term-in-topic",
      `term ${subject.termId} in topic ${subject.topicId} is not an active loaded subject`,
      "subject",
    ),
  ]);
}

function planClaims(
  claims: readonly ObservationClaim[],
  identityState: IdentityState,
  calibrationState: CalibrationState,
): PlannedClaim[] {
  if (!Array.isArray(claims)) {
    throw new ContractValidationError("invalid observation batch", [
      validationIssue("invalid-observation-batch", "observation claims must be an array"),
    ]);
  }
  if (claims.length === 0) throw new ObservationEmptyBatchError();
  const plannedClaims: PlannedClaim[] = [];
  for (let claimIndex = 0; claimIndex < claims.length; claimIndex += 1) {
    if (!Object.hasOwn(claims, claimIndex)) {
      throw new ContractValidationError("invalid observation batch", [
        validationIssue(
          "sparse-observation-batch",
          `observation claim ${claimIndex} is missing`,
          `claims[${claimIndex}]`,
        ),
      ]);
    }
    const {claim, reliabilityWeight} = parseClaimInput(claims[claimIndex]);
    assertSubjectExists(claim.subject, identityState);
    const calibrationEra = !calibrationState.has(claim.subject.topicId);
    if (calibrationEra && (claim.event === "attested" || claim.event === "level-lowered")) {
      throw new TopicUncalibratedError(claim.event, claimIndex, claim.subject.topicId);
    }
    if (claim.observedLevel !== "unknown" && claim.observedLevel !== "known") {
      assertSubjectLevelCap(claim.event as SubjectLevelEvent, claim.observedLevel, calibrationEra);
    }
    plannedClaims.push({claim, reliabilityWeight, calibrationEra});
  }
  return plannedClaims;
}

function encodePlannedClaims(plannedClaims: readonly PlannedClaim[], sourceId: SourceId): string {
  return plannedClaims.map(({claim, reliabilityWeight, calibrationEra}) => encodeEvent({
    type: "observation-appended",
    observation: Object.freeze({...claim, sourceId, reliabilityWeight, calibrationEra}),
  })).join("");
}

// Minted source ids are fixed-length UUIDs, so this stands in for one when measuring a line.
const PLANNING_SOURCE_ID = "00000000-0000-4000-8000-000000000000" as SourceId;

/**
 * Runs append's claim checks without reading the log or writing: batch shape, claim fields,
 * subject existence, the era from the given control with its refusals and cap, and the line size.
 */
export function validateObservationAppend(
  claims: readonly ObservationClaim[],
  identityState: IdentityState,
  calibrationState: CalibrationState,
): void {
  encodePlannedClaims(planClaims(claims, identityState, calibrationState), PLANNING_SOURCE_ID);
}

function encodeEvent(event: ObservationEvent): string {
  const line = `${JSON.stringify(event)}\n`;
  const encodedBytes = Buffer.byteLength(line, "utf8");
  if (encodedBytes > MAX_OBSERVATION_EVENT_BYTES) {
    throw new ObservationEventTooLargeError(encodedBytes);
  }
  return line;
}

function isFileNotFound(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}

export class JsonLinesObservationStore implements ObservationStore {
  readonly #filePath: string;
  readonly #sourceIdFactory: () => SourceId;

  constructor(filePath: string, sourceIdFactory: () => SourceId = mintSourceId) {
    this.#filePath = filePath;
    this.#sourceIdFactory = sourceIdFactory;
  }

  async load(): Promise<ObservationState> {
    let contents: string;
    try {
      contents = await readFile(this.#filePath, "utf8");
    } catch (error: unknown) {
      if (isFileNotFound(error) && (await isAbsentLog(this.#filePath))) {
        return freezeState(emptyMutableState());
      }
      throw new ObservationStoreReadError(this.#filePath, error);
    }
    if (contents.length === 0) return freezeState(emptyMutableState());
    if (!contents.endsWith("\n")) {
      const lineNumber = contents.split("\n").length;
      throw new ObservationStoreCorruptionError(
        this.#filePath,
        lineNumber,
        new Error("observation log ends with a truncated record"),
      );
    }

    const state = emptyMutableState();
    const lines = contents.slice(0, -1).split("\n");
    for (const [lineIndex, line] of lines.entries()) {
      const lineNumber = lineIndex + 1;
      try {
        const encodedBytes = Buffer.byteLength(line, "utf8") + 1;
        if (encodedBytes > MAX_OBSERVATION_EVENT_BYTES) {
          throw new ObservationEventTooLargeError(encodedBytes);
        }
        const parsed: unknown = JSON.parse(line);
        applyEvent(state, parseObservationEvent(parsed));
      } catch (error: unknown) {
        throw new ObservationStoreCorruptionError(this.#filePath, lineNumber, error);
      }
    }
    return freezeState(state);
  }

  /**
   * The store never performs a calibration exit; a caller that has one fires the transition first and
   * passes the resulting control, so the exit observation is stamped post-calibration.
   */
  async append(
    claims: readonly ObservationClaim[],
    identityState: IdentityState,
    calibrationState: CalibrationState,
  ): Promise<SourceId> {
    const plannedClaims = planClaims(claims, identityState, calibrationState);
    await this.load();
    const sourceId = parseSourceId(this.#sourceIdFactory());
    const lines = encodePlannedClaims(plannedClaims, sourceId);
    try {
      await appendSynced(this.#filePath, lines);
    } catch (error: unknown) {
      throw new ObservationStoreAppendError(this.#filePath, error);
    }
    return sourceId;
  }

  async tombstoneSource(sourceId: SourceId, reason: string): Promise<void> {
    const event = parseObservationEvent({type: "source-tombstoned", sourceId, reason});
    if (event.type !== "source-tombstoned") {
      throw new Error("source tombstone parsing returned an observation append event");
    }
    const currentState = await this.load();
    const mutableState: MutableObservationState = {
      observations: [...currentState.observations],
      tombstones: [...currentState.tombstones],
    };
    applyEvent(mutableState, event);
    const line = encodeEvent(event);
    try {
      await appendSynced(this.#filePath, line);
    } catch (error: unknown) {
      throw new ObservationStoreAppendError(this.#filePath, error);
    }
  }

  async sync(): Promise<void> {
    await syncLog(this.#filePath);
  }
}
