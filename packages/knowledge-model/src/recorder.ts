import {
  planCalibrationTransition,
  type CalibrationExit,
  type CalibrationState,
  type CalibrationStore,
  type TopicCalibratedEvent,
  type TopicCalibration,
} from "./calibration-store.ts";
import {
  describeTermMatch,
  findTopicByCorpusSlug,
  resolveSurfaceFormAs,
  termInTopicMapKey,
  topicMatches,
  type IdentityState,
  type TermId,
  type TopicId,
  type TopicRecord,
} from "./identity.ts";
import {normalizeSurfaceForm} from "./normalization.ts";
import type {
  ObservationClaim,
  ObservationContext,
  ObservationSubject,
  SourceId,
} from "./observation.ts";
import {
  isCalibrationExitWitness,
  TopicUncalibratedError,
  validateObservationAppend,
  type ObservationState,
  type ObservationStore,
} from "./observation-store.ts";
import {
  planIdentityEvents,
  TopicNameHeldError,
  type IdentityEvent,
  type IdentityStore,
  type TopicCreatedEvent,
  type TopicNamedEvent,
} from "./store.ts";
import type {SubjectLevel} from "./subject-level.ts";

/** Names a topic by an id returned earlier, its corpus slug, or a name only one topic holds. */
export interface RecordedTopic {
  readonly topicId?: TopicId;
  readonly name?: string;
  readonly corpusSlug?: string | null;
  /** Written only when the topic is created. */
  readonly surfaceForms?: readonly string[];
  /** The operator confirmed creating the topic if nothing in the store matches it. */
  readonly newTopicConfirmed?: boolean;
}

export type RecordedSubject =
  | {readonly kind: "topic"; readonly topic: RecordedTopic}
  | {readonly kind: "term-in-topic"; readonly topic: RecordedTopic; readonly writtenForm: string};

interface StatementFields {
  readonly subject: RecordedSubject;
  readonly level: SubjectLevel;
  readonly evidence: string;
  readonly context: ObservationContext;
}

/** The operator's confirmed statement about his own level. */
export interface SelfReportStatement extends StatementFields {
  readonly event: "attested" | "level-lowered";
}

/** A confirmed quiz answer; only a topic's placement floor ends its calibration. */
export interface QuizAnswerStatement extends StatementFields {
  readonly event: "answered-question" | "prompted-elaboration";
  readonly placementFloor: boolean;
}

export type KnowledgeStatement = SelfReportStatement | QuizAnswerStatement;

/** `exited` means this call recorded the topic's exit observation. */
export type CalibrationOutcome = "exited" | "calibrated" | "uncalibrated";

export interface RecordedStatement {
  readonly topicId: TopicId;
  readonly sourceId: SourceId;
  readonly calibration: CalibrationOutcome;
  /** An earlier call already recorded this statement, so nothing was appended. */
  readonly alreadyRecorded: boolean;
}

export interface KnowledgeRecorderDependencies {
  readonly identityStore: IdentityStore;
  readonly calibrationStore: CalibrationStore;
  readonly observationStore: ObservationStore;
  readonly mintTopicId: () => TopicId;
  readonly mintTermId: () => TermId;
  readonly now: () => Date;
}

export type KnowledgeRecorderErrorCode =
  | "ambiguous-topic"
  | "conflicting-topic-identity"
  | "unknown-topic"
  | "new-topic-unconfirmed"
  | "topic-name-held"
  | "topic-name-not-held"
  | "ambiguous-term"
  | "unknown-term"
  | "term-in-topic-tombstoned"
  | "attestation-topic-uncalibrated"
  | "lowering-topic-uncalibrated"
  | "invalid-statement"
  | "knowledge-log-corrupt"
  | "knowledge-log-unreadable"
  | "knowledge-append-failed"
  | "exit-observation-not-recorded"
  | "delivery-unconfirmed";

export class KnowledgeRecorderError extends Error {
  readonly code: KnowledgeRecorderErrorCode;
  /** The topic a re-submission should name, when one exists in the log. */
  readonly topicId: TopicId | null;
  override readonly cause: unknown;

  constructor(code: KnowledgeRecorderErrorCode, message: string, topicId: TopicId | null, cause?: unknown) {
    super(message);
    this.name = "KnowledgeRecorderError";
    this.code = code;
    this.topicId = topicId;
    this.cause = cause;
  }
}

interface LoadedLogs {
  readonly identityState: IdentityState;
  readonly calibrationState: CalibrationState;
  readonly observationState: ObservationState;
}

interface ResolvedSubject {
  readonly topicId: TopicId;
  readonly subject: ObservationSubject;
  readonly identityEvents: readonly IdentityEvent[];
}

const REFUSED = "the statement was refused; nothing was written";

function refuse(code: KnowledgeRecorderErrorCode, message: string, topicId: TopicId | null = null): never {
  throw new KnowledgeRecorderError(code, `${message}; nothing was written`, topicId);
}

function isCorrupt(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "knowledge-log-corrupt";
}

function loadFailure(error: unknown): KnowledgeRecorderError {
  const code = isCorrupt(error) ? "knowledge-log-corrupt" : "knowledge-log-unreadable";
  return new KnowledgeRecorderError(code, "the knowledge log could not be loaded; nothing was written", null, error);
}

// A held name points the re-submission at the topic that holds it.
function nameHeldFailure(error: TopicNameHeldError): KnowledgeRecorderError {
  const message = `${error.message}; nothing was written`;
  return new KnowledgeRecorderError(error.code, message, error.topicId, error);
}

async function loadLogs(dependencies: KnowledgeRecorderDependencies): Promise<LoadedLogs> {
  try {
    const identityState = await dependencies.identityStore.load();
    const calibrationState = await dependencies.calibrationStore.load(identityState);
    const observationState = await dependencies.observationStore.load();
    return {identityState, calibrationState, observationState};
  } catch (error: unknown) {
    throw loadFailure(error);
  }
}

// A matched topic takes no names from a statement, so accepting one it lacks would drop it unseen.
// A name a term holds is stored already, and may sit beside the topic's id or slug.
function assertNamesHeld(state: IdentityState, held: TopicRecord, topic: RecordedTopic): void {
  const named = topic.name === undefined || describeTermMatch(state, topic.name) !== null ? [] : [topic.name];
  const missing = [...named, ...(topic.surfaceForms ?? [])]
    .filter((name) => !topicMatches(held, normalizeSurfaceForm(name)));
  if (missing.length === 0) return;
  const nextStep = "confirm the name with the operator and add it with knowledge_name_topic, or leave it out";
  const message = `topic ${held.displayName} (${held.id}) does not hold the name ${missing.join(", ")}; ${nextStep}`;
  refuse("topic-name-not-held", message, held.id);
}

function resolveTopic(
  state: IdentityState,
  topic: RecordedTopic,
  mayCreate: boolean,
  mintTopicId: () => TopicId,
): {readonly topicId: TopicId; readonly events: readonly IdentityEvent[]} {
  const matchedIds = new Set<TopicId>();
  if (topic.topicId !== undefined) {
    if (!state.topics.has(topic.topicId)) refuse("unknown-topic", `topic ${topic.topicId} does not exist`);
    matchedIds.add(topic.topicId);
  }
  const corpusSlug = topic.corpusSlug ?? null;
  if (corpusSlug !== null) {
    const slugTopic = findTopicByCorpusSlug(state, corpusSlug);
    if (slugTopic !== undefined) matchedIds.add(slugTopic.id);
  }
  if (topic.name !== undefined) {
    const resolution = resolveSurfaceFormAs(state, topic.name, "topic");
    if (resolution.status === "match") matchedIds.add(resolution.candidate.id);
    else if (resolution.status === "ambiguous") refuse("ambiguous-topic", `${topic.name} names more than one topic`);
  }
  if (matchedIds.size > 1) {
    refuse("conflicting-topic-identity", "the topic id, corpus slug and name name different topics");
  }
  const [matchedId] = matchedIds;
  if (matchedId !== undefined) {
    if (corpusSlug !== null && state.topics.get(matchedId)?.corpusSlug !== corpusSlug) {
      refuse("conflicting-topic-identity", `topic ${matchedId} does not hold corpus slug ${corpusSlug}`, matchedId);
    }
    assertNamesHeld(state, state.topics.get(matchedId)!, topic);
    return {topicId: matchedId, events: []};
  }
  const termNote = topic.name === undefined ? null : describeTermMatch(state, topic.name);
  const hint = termNote === null ? "" : `; ${termNote}`;
  if (!mayCreate || topic.name === undefined) refuse("unknown-topic", `no existing topic matches the statement${hint}`);
  if (topic.newTopicConfirmed !== true) {
    refuse("new-topic-unconfirmed", `the operator has not confirmed a new topic ${topic.name}${hint}`);
  }
  const topicId = mintTopicId();
  return {
    topicId,
    events: [{
      type: "topic-created",
      topicId,
      displayName: topic.name,
      surfaceForms: topic.surfaceForms ?? [],
      corpusSlug,
    }],
  };
}

function resolveTerm(
  state: IdentityState,
  topicId: TopicId,
  writtenForm: string,
  mayCreate: boolean,
  mintTermId: () => TermId,
): {readonly termId: TermId; readonly events: readonly IdentityEvent[]} {
  const resolution = resolveSurfaceFormAs(state, writtenForm, "term", topicId);
  const ambiguous = `${writtenForm} names more than one term in topic ${topicId}`;
  if (resolution.status === "ambiguous") refuse("ambiguous-term", ambiguous, topicId);
  if (resolution.status === "match") return {termId: resolution.candidate.id, events: []};
  if (!mayCreate) refuse("unknown-term", `${writtenForm} is not an active term in topic ${topicId}`, topicId);

  const listedTerms = [...state.terms.values()].filter((term) => term.topicIds.includes(topicId)
    && normalizeSurfaceForm(term.writtenForm) === normalizeSurfaceForm(writtenForm));
  const assertable = listedTerms.filter((term) => !state.memberships.has(termInTopicMapKey(term.id, topicId)));
  if (assertable.length > 1) refuse("ambiguous-term", ambiguous, topicId);
  if (assertable[0] !== undefined) {
    return {termId: assertable[0].id, events: [{type: "term-in-topic-asserted", termId: assertable[0].id, topicId}]};
  }
  if (listedTerms.length > 0) {
    refuse("term-in-topic-tombstoned", `${writtenForm} is tombstoned in topic ${topicId}`, topicId);
  }
  const termId = mintTermId();
  return {
    termId,
    events: [
      {type: "term-created", termId, writtenForm, topicIds: [topicId]},
      {type: "term-in-topic-asserted", termId, topicId},
    ],
  };
}

// A lowering may only name identity the store already holds.
function resolveSubject(
  dependencies: KnowledgeRecorderDependencies,
  state: IdentityState,
  statement: KnowledgeStatement,
): ResolvedSubject {
  const mayCreate = statement.event !== "level-lowered";
  const topic = resolveTopic(state, statement.subject.topic, mayCreate, dependencies.mintTopicId);
  if (statement.subject.kind === "topic") {
    return {topicId: topic.topicId, subject: {kind: "topic", topicId: topic.topicId}, identityEvents: topic.events};
  }
  const stateWithTopic = topic.events.length === 0 ? state : planIdentityEvents(state, topic.events);
  const {writtenForm} = statement.subject;
  const term = resolveTerm(stateWithTopic, topic.topicId, writtenForm, mayCreate, dependencies.mintTermId);
  return {
    topicId: topic.topicId,
    subject: {kind: "term-in-topic", termId: term.termId, topicId: topic.topicId},
    identityEvents: [...topic.events, ...term.events],
  };
}

function resolveStatementSubject(
  dependencies: KnowledgeRecorderDependencies,
  state: IdentityState,
  statement: KnowledgeStatement,
): ResolvedSubject {
  try {
    return resolveSubject(dependencies, state, statement);
  } catch (error: unknown) {
    if (error instanceof KnowledgeRecorderError) throw error;
    if (error instanceof TopicNameHeldError) throw nameHeldFailure(error);
    throw new KnowledgeRecorderError("invalid-statement", REFUSED, null, error);
  }
}

function exitOf(statement: KnowledgeStatement): CalibrationExit | null {
  if (statement.event === "attested") return statement.subject.kind === "topic" ? "attested" : null;
  if (statement.event !== "answered-question" && statement.event !== "prompted-elaboration") return null;
  const placementContext = statement.context?.kind === "calibration-run";
  if (statement.placementFloor === true) {
    if (statement.subject.kind !== "topic") refuse("invalid-statement", "a placement floor must name a topic");
    if (!placementContext) refuse("invalid-statement", "a placement floor requires a calibration run");
    return "placement-floor";
  }
  if (placementContext && statement.subject.kind === "topic") {
    refuse("invalid-statement", "a topic answer in a calibration run requires a placement floor");
  }
  return null;
}

function sameSubject(left: ObservationSubject, right: ObservationSubject): boolean {
  return left.topicId === right.topicId
    && (left.kind === "topic"
      ? right.kind === "topic"
      : right.kind === "term-in-topic" && left.termId === right.termId);
}

/**
 * The dedupe key is subject, event, level, evidence and context. An exit also needs a stored witness.
 */
function findRecorded(
  state: ObservationState,
  claim: ObservationClaim,
  exitCalibration: TopicCalibration | null,
): SourceId | undefined {
  const tombstoned = new Set(state.tombstones.map((tombstone) => tombstone.sourceId));
  return state.observations.find((observation) => (exitCalibration === null
    ? !tombstoned.has(observation.sourceId)
    : isCalibrationExitWitness(observation, claim.subject.topicId, exitCalibration, tombstoned))
    && sameSubject(observation.subject, claim.subject)
    && observation.event === claim.event
    && observation.observedLevel === claim.observedLevel
    && observation.evidence === claim.evidence
    && observation.context.kind === claim.context.kind
    && observation.context.reference === claim.context.reference)?.sourceId;
}

// An earlier call may have made the transition and then failed before its exit observation.
function hasExitObservation(state: ObservationState, topicId: TopicId, calibration: TopicCalibration): boolean {
  const tombstoned = new Set(state.tombstones.map((tombstone) => tombstone.sourceId));
  return state.observations.some((observation) => isCalibrationExitWitness(observation, topicId, calibration, tombstoned));
}

function validatePlan(
  logs: LoadedLogs,
  resolved: ResolvedSubject,
  transition: TopicCalibratedEvent | null,
  claim: ObservationClaim,
): {readonly nextIdentity: IdentityState; readonly nextCalibration: CalibrationState} {
  try {
    const nextIdentity = planIdentityEvents(logs.identityState, resolved.identityEvents);
    const nextCalibration = transition === null
      ? logs.calibrationState
      : planCalibrationTransition(logs.calibrationState, transition, nextIdentity);
    validateObservationAppend([claim], nextIdentity, nextCalibration);
    return {nextIdentity, nextCalibration};
  } catch (error: unknown) {
    if (error instanceof TopicNameHeldError) throw nameHeldFailure(error);
    const code = error instanceof TopicUncalibratedError ? error.code : "invalid-statement";
    const knownTopic = logs.identityState.topics.has(resolved.topicId) ? resolved.topicId : null;
    throw new KnowledgeRecorderError(code, REFUSED, knownTopic, error);
  }
}

type Step = "identity" | "calibration" | "observation";

interface StepFailure {
  readonly step: Step;
  readonly cause: unknown;
  readonly failedEvent: IdentityEvent | undefined;
  readonly topicExisted: boolean;
  readonly exitCalibration: TopicCalibration | null;
  readonly exitPending: boolean;
}

function identityEventLanded(state: IdentityState, event: IdentityEvent): boolean {
  if (event.type === "topic-created") return state.topics.has(event.topicId);
  if (event.type === "term-created") return state.terms.has(event.termId);
  if (event.type === "topic-named") {
    return state.topics.get(event.topicId)?.surfaceForms.includes(event.surfaceForm) === true;
  }
  return event.type === "term-in-topic-asserted"
    && state.memberships.get(termInTopicMapKey(event.termId, event.topicId)) === "active";
}

/** Reads the failed step's log back: a line that landed after its append threw is not confirmed durable. */
async function stepFailure(
  dependencies: KnowledgeRecorderDependencies,
  failure: StepFailure,
  nextIdentity: IdentityState,
  claim: ObservationClaim,
): Promise<KnowledgeRecorderError> {
  const {step, cause} = failure;
  const topicId = claim.subject.topicId;
  let topicInLog = failure.topicExisted || step !== "identity";
  let landed: boolean;
  try {
    if (step === "identity") {
      const identityState = await dependencies.identityStore.load();
      topicInLog ||= identityState.topics.has(topicId);
      landed = failure.failedEvent === undefined || identityEventLanded(identityState, failure.failedEvent);
    } else if (step === "calibration") {
      landed = (await dependencies.calibrationStore.load(nextIdentity)).has(topicId);
    } else {
      landed = findRecorded(await dependencies.observationStore.load(), claim, failure.exitCalibration) !== undefined;
    }
  } catch (readbackError: unknown) {
    const code = isCorrupt(readbackError) ? "knowledge-log-corrupt" : "delivery-unconfirmed";
    const message = `the ${step} write could not be confirmed`;
    return new KnowledgeRecorderError(code, message, topicInLog ? topicId : null, cause);
  }
  const knownTopic = topicInLog ? topicId : null;
  if (landed) {
    const message = `the ${step} write landed but was not confirmed durable`;
    return new KnowledgeRecorderError("delivery-unconfirmed", message, knownTopic, cause);
  }
  if (step === "observation" && failure.exitPending) {
    return new KnowledgeRecorderError(
      "exit-observation-not-recorded",
      `topic ${topicId} is calibrated but its exit observation was not recorded`,
      topicId,
      cause,
    );
  }
  return new KnowledgeRecorderError(
    "knowledge-append-failed",
    `the ${step} write failed; the statement was not recorded`,
    knownTopic,
    cause,
  );
}

/**
 * Records one operator-confirmed statement: identity, then any calibration transition, then the
 * observation, each synced before the next. Callers hold the corpus write lock across the call.
 * Re-submitting the same statement converges: identity resolves, the transition is skipped and an
 * identical observation returns its existing source id.
 */
export async function recordKnowledgeStatement(
  dependencies: KnowledgeRecorderDependencies,
  statement: KnowledgeStatement,
): Promise<RecordedStatement> {
  const logs = await loadLogs(dependencies);
  const exit = exitOf(statement);
  const resolved = resolveStatementSubject(dependencies, logs.identityState, statement);
  const {topicId} = resolved;
  const now = dependencies.now();
  const claim: ObservationClaim = {
    subject: resolved.subject,
    axis: "follow",
    observedLevel: statement.level,
    event: statement.event,
    evidence: statement.evidence,
    sourceKind: statement.event === "attested" || statement.event === "level-lowered" ? "self-report" : "live",
    date: now.toISOString().slice(0, 10),
    context: statement.context,
  };
  const calibration = logs.calibrationState.get(topicId);
  const exitCalibration = exit === null ? null : calibration ?? {exit, at: now.toISOString()};
  const transition: TopicCalibratedEvent | null = calibration === undefined && exitCalibration !== null
    ? {type: "topic-calibrated", topicId, ...exitCalibration}
    : null;
  const exitPending = transition !== null
    || exitCalibration !== null && !hasExitObservation(logs.observationState, topicId, exitCalibration);
  const outcome: CalibrationOutcome = exitPending ? "exited"
    : calibration === undefined ? "uncalibrated" : "calibrated";

  const recordedSourceId = transition === null ? findRecorded(logs.observationState, claim, exitCalibration) : undefined;
  if (recordedSourceId !== undefined) {
    try {
      await dependencies.observationStore.sync();
    } catch (error: unknown) {
      const message = "the recorded observation could not be confirmed durable";
      throw new KnowledgeRecorderError("delivery-unconfirmed", message, topicId, error);
    }
    return {topicId, sourceId: recordedSourceId, calibration: outcome, alreadyRecorded: true};
  }

  const {nextIdentity, nextCalibration} = validatePlan(logs, resolved, transition, claim);
  let step: Step = "identity";
  let failedEvent: IdentityEvent | undefined;
  try {
    // A reused line may come from an earlier attempt whose append threw after writing it.
    if (resolved.identityEvents.length === 0) await dependencies.identityStore.sync();
    for (const event of resolved.identityEvents) {
      failedEvent = event;
      await dependencies.identityStore.append(event);
    }
    failedEvent = undefined;
    step = "calibration";
    if (transition !== null) await dependencies.calibrationStore.append(transition, nextIdentity);
    else if (calibration !== undefined) await dependencies.calibrationStore.sync();
    step = "observation";
    const sourceId = await dependencies.observationStore.append([claim], nextIdentity, nextCalibration);
    return {topicId, sourceId, calibration: outcome, alreadyRecorded: false};
  } catch (error: unknown) {
    const topicExisted = logs.identityState.topics.has(topicId);
    const failure = {step, cause: error, failedEvent, topicExisted, exitCalibration, exitPending};
    throw await stepFailure(dependencies, failure, nextIdentity, claim);
  }
}

export interface RecordedTopicName {
  readonly topicId: TopicId;
  /** The topic already held the name, so nothing was appended. */
  readonly alreadyRecorded: boolean;
}

// A topic whose creation did not land has no id a re-submission could name.
async function topicNameFailure(
  identityStore: IdentityStore,
  event: TopicNamedEvent | TopicCreatedEvent,
  cause: unknown,
): Promise<KnowledgeRecorderError> {
  const existingId = event.type === "topic-named" ? event.topicId : null;
  let landed: boolean;
  try {
    landed = identityEventLanded(await identityStore.load(), event);
  } catch (readbackError: unknown) {
    const code = isCorrupt(readbackError) ? "knowledge-log-corrupt" : "delivery-unconfirmed";
    const causes = new AggregateError([cause, readbackError], "the name append and its readback both failed");
    return new KnowledgeRecorderError(code, "the name write could not be confirmed", existingId, causes);
  }
  return landed
    ? new KnowledgeRecorderError("delivery-unconfirmed", "the name write landed but was not confirmed durable", event.topicId, cause)
    : new KnowledgeRecorderError("knowledge-append-failed", "the name write failed; the name was not recorded", existingId, cause);
}

function loadIdentity(identityStore: IdentityStore): Promise<IdentityState> {
  return identityStore.load().catch((error: unknown) => {
    throw loadFailure(error);
  });
}

async function syncRecordedName(identityStore: IdentityStore, topicId: TopicId): Promise<RecordedTopicName> {
  try {
    await identityStore.sync();
  } catch (error: unknown) {
    throw new KnowledgeRecorderError("delivery-unconfirmed", "the recorded name could not be confirmed durable", topicId, error);
  }
  return {topicId, alreadyRecorded: true};
}

async function appendName(
  identityStore: IdentityStore,
  state: IdentityState,
  event: TopicNamedEvent | TopicCreatedEvent,
): Promise<RecordedTopicName> {
  try {
    planIdentityEvents(state, [event]);
  } catch (error: unknown) {
    if (error instanceof TopicNameHeldError) throw nameHeldFailure(error);
    const topicId = state.topics.has(event.topicId) ? event.topicId : null;
    throw new KnowledgeRecorderError("invalid-statement", "the name was refused; nothing was written", topicId, error);
  }
  try {
    await identityStore.append(event);
  } catch (error: unknown) {
    throw await topicNameFailure(identityStore, event, error);
  }
  return {topicId: event.topicId, alreadyRecorded: false};
}

/**
 * Adds one operator-confirmed name to a topic. Callers hold the corpus write lock across the call.
 * A name the topic already answers to is synced and reported as recorded.
 */
export async function recordTopicName(
  dependencies: Pick<KnowledgeRecorderDependencies, "identityStore">,
  topicId: TopicId,
  surfaceForm: string,
): Promise<RecordedTopicName> {
  const {identityStore} = dependencies;
  const state = await loadIdentity(identityStore);
  const topic = state.topics.get(topicId);
  if (topic === undefined) refuse("unknown-topic", `topic ${topicId} does not exist`);
  if (topicMatches(topic, normalizeSurfaceForm(surfaceForm))) return syncRecordedName(identityStore, topicId);
  return appendName(identityStore, state, {type: "topic-named", topicId, surfaceForm});
}

export interface NewTopic {
  readonly name: string;
  readonly corpusSlug: string | null;
  readonly surfaceForms: readonly string[];
}

/**
 * Creates one operator-confirmed topic with no observation. Callers hold the corpus write lock across
 * the call. It converges only on a single topic holding the same name, slug and every other name.
 */
export async function recordNewTopic(
  dependencies: Pick<KnowledgeRecorderDependencies, "identityStore" | "mintTopicId">,
  topic: NewTopic,
): Promise<RecordedTopicName> {
  const {identityStore} = dependencies;
  const state = await loadIdentity(identityStore);
  const {name, corpusSlug, surfaceForms} = topic;
  const named = [...state.topics.values()].filter((held) => topicMatches(held, normalizeSurfaceForm(name)));
  const [first] = named;
  if (named.length === 1 && first !== undefined && first.corpusSlug === corpusSlug
    && surfaceForms.every((form) => topicMatches(first, normalizeSurfaceForm(form)))) {
    return syncRecordedName(identityStore, first.id);
  }
  const slugTopic = corpusSlug === null ? undefined : findTopicByCorpusSlug(state, corpusSlug);
  if (slugTopic !== undefined && !named.includes(slugTopic)) {
    const message = `corpus slug ${corpusSlug} belongs to topic ${slugTopic.displayName}, which does not hold the name ${name}`;
    refuse("conflicting-topic-identity", message, slugTopic.id);
  }
  return appendName(identityStore, state, {
    type: "topic-created",
    topicId: dependencies.mintTopicId(),
    displayName: name,
    surfaceForms,
    corpusSlug,
  });
}
