import {readFile} from "node:fs/promises";

import {isAbsentLog} from "./absent-log.ts";
import {appendSynced, syncLog} from "./synced-append.ts";

import {
  freezeTermRecord,
  freezeTopicRecord,
  parseTermId,
  parseTopicId,
  termInTopicMapKey,
  topicMatches,
  type IdentityState,
  type MembershipStatus,
  type TermId,
  type TermRecord,
  type TopicId,
  type TopicRecord,
} from "./identity.ts";
import {normalizeSurfaceForm} from "./normalization.ts";
import {
  assertExactFields,
  ContractValidationError,
  isRecord,
  validationIssue,
} from "./validation.ts";

export const MAX_IDENTITY_EVENT_BYTES = 64 * 1024;

export interface TopicCreatedEvent {
  readonly type: "topic-created";
  readonly topicId: TopicId;
  readonly displayName: string;
  readonly surfaceForms: readonly string[];
  readonly corpusSlug: string | null;
}

export interface TopicJoinedEvent {
  readonly type: "topic-joined";
  readonly topicId: TopicId;
  readonly corpusSlug: string | null;
}

export interface TopicNamedEvent {
  readonly type: "topic-named";
  readonly topicId: TopicId;
  readonly surfaceForm: string;
}

export interface TermCreatedEvent {
  readonly type: "term-created";
  readonly termId: TermId;
  readonly writtenForm: string;
  readonly topicIds: readonly TopicId[];
}

export interface TermInTopicAssertedEvent {
  readonly type: "term-in-topic-asserted";
  readonly termId: TermId;
  readonly topicId: TopicId;
}

export interface TermInTopicTombstonedEvent {
  readonly type: "term-in-topic-tombstoned";
  readonly termId: TermId;
  readonly topicId: TopicId;
}

export type IdentityEvent =
  | TopicCreatedEvent
  | TopicJoinedEvent
  | TopicNamedEvent
  | TermCreatedEvent
  | TermInTopicAssertedEvent
  | TermInTopicTombstonedEvent;

export interface IdentityStore {
  load(): Promise<IdentityState>;
  append(event: IdentityEvent): Promise<void>;
  /** Flushes the log, so identity read back from it is durable before a record depends on it. */
  sync(): Promise<void>;
}

export class IdentityStoreReadError extends Error {
  override readonly cause: unknown;

  constructor(filePath: string, cause: unknown) {
    super(`failed to read identity log ${filePath}`);
    this.name = "IdentityStoreReadError";
    this.cause = cause;
  }
}

export class IdentityStoreCorruptionError extends Error {
  readonly code = "knowledge-log-corrupt";
  readonly lineNumber: number;
  override readonly cause: unknown;

  constructor(filePath: string, lineNumber: number, cause: unknown) {
    super(`invalid identity log ${filePath} at line ${lineNumber}`);
    this.name = "IdentityStoreCorruptionError";
    this.lineNumber = lineNumber;
    this.cause = cause;
  }
}

export class IdentityEventTooLargeError extends Error {
  readonly encodedBytes: number;

  constructor(encodedBytes: number) {
    super(`identity event is ${encodedBytes} bytes, exceeding the ${MAX_IDENTITY_EVENT_BYTES}-byte cap`);
    this.name = "IdentityEventTooLargeError";
    this.encodedBytes = encodedBytes;
  }
}

export class IdentityStoreAppendError extends Error {
  override readonly cause: unknown;

  constructor(filePath: string, cause: unknown) {
    super(`failed to append the complete identity event to ${filePath}`);
    this.name = "IdentityStoreAppendError";
    this.cause = cause;
  }
}

export class TopicNameHeldError extends Error {
  readonly code = "topic-name-held";
  readonly topicId: TopicId;
  readonly displayName: string;

  constructor(surfaceForm: string, holder: TopicRecord) {
    super(`${surfaceForm} is already a name of topic ${holder.displayName} (${holder.id})`);
    this.name = "TopicNameHeldError";
    this.topicId = holder.id;
    this.displayName = holder.displayName;
  }
}

interface MutableIdentityState {
  readonly topics: Map<TopicId, TopicRecord>;
  readonly terms: Map<TermId, TermRecord>;
  readonly memberships: Map<string, MembershipStatus>;
}

function emptyMutableState(): MutableIdentityState {
  return {topics: new Map(), terms: new Map(), memberships: new Map()};
}

function freezeState(state: MutableIdentityState): IdentityState {
  return Object.freeze({
    topics: state.topics,
    terms: state.terms,
    memberships: state.memberships,
  });
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new ContractValidationError("invalid identity event", [
      validationIssue("invalid-string", `${field} must be a string`, field),
    ]);
  }
  return value;
}

function requireSurfaceForm(value: unknown, field: string): string {
  const surfaceForm = requireString(value, field);
  if (normalizeSurfaceForm(surfaceForm).length === 0) {
    throw new ContractValidationError("invalid identity event", [
      validationIssue("empty-surface-form", `${field} must not normalize to an empty string`, field),
    ]);
  }
  return surfaceForm;
}

function requireCorpusSlug(value: unknown): string | null {
  if (value === null) return null;
  const corpusSlug = requireString(value, "corpusSlug");
  if (corpusSlug.length === 0) {
    throw new ContractValidationError("invalid identity event", [
      validationIssue("empty-corpus-slug", "corpusSlug must be null or a non-empty string", "corpusSlug"),
    ]);
  }
  return corpusSlug;
}

function requireStringArray(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value)) {
    throw new ContractValidationError("invalid identity event", [
      validationIssue("invalid-string-array", `${field} must be an array of strings`, field),
    ]);
  }
  const items: string[] = [];
  for (let itemIndex = 0; itemIndex < value.length; itemIndex += 1) {
    const itemField = `${field}[${itemIndex}]`;
    if (!Object.hasOwn(value, itemIndex)) {
      throw new ContractValidationError("invalid identity event", [
        validationIssue("invalid-string-array", `${itemField} must be a string`, itemField),
      ]);
    }
    items.push(requireSurfaceForm(value[itemIndex], itemField));
  }
  return Object.freeze(items);
}

function requireTopicIdArray(value: unknown): readonly TopicId[] {
  if (!Array.isArray(value)) {
    throw new ContractValidationError("invalid identity event", [
      validationIssue("invalid-topic-list", "topicIds must be an array of topic ids", "topicIds"),
    ]);
  }
  const topicIds = value.map((item) => parseTopicId(item));
  if (topicIds.length === 0) {
    throw new ContractValidationError("invalid identity event", [
      validationIssue("empty-topic-list", "term-created requires at least one topic id", "topicIds"),
    ]);
  }
  if (new Set(topicIds).size !== topicIds.length) {
    throw new ContractValidationError("invalid identity event", [
      validationIssue("duplicate-topic-id", "topicIds must not contain duplicates", "topicIds"),
    ]);
  }
  return Object.freeze(topicIds);
}

export function parseIdentityEvent(value: unknown): IdentityEvent {
  if (!isRecord(value)) {
    throw new ContractValidationError("invalid identity event", [
      validationIssue("invalid-event", "identity event must be an object"),
    ]);
  }
  const eventType = value.type;
  switch (eventType) {
    case "topic-created":
      assertExactFields(value, ["type", "topicId", "displayName", "surfaceForms", "corpusSlug"]);
      return Object.freeze({
        type: eventType,
        topicId: parseTopicId(value.topicId),
        displayName: requireSurfaceForm(value.displayName, "displayName"),
        surfaceForms: requireStringArray(value.surfaceForms, "surfaceForms"),
        corpusSlug: requireCorpusSlug(value.corpusSlug),
      });
    case "topic-joined":
      assertExactFields(value, ["type", "topicId", "corpusSlug"]);
      return Object.freeze({
        type: eventType,
        topicId: parseTopicId(value.topicId),
        corpusSlug: requireCorpusSlug(value.corpusSlug),
      });
    case "topic-named":
      assertExactFields(value, ["type", "topicId", "surfaceForm"]);
      return Object.freeze({
        type: eventType,
        topicId: parseTopicId(value.topicId),
        surfaceForm: requireSurfaceForm(value.surfaceForm, "surfaceForm"),
      });
    case "term-created":
      assertExactFields(value, ["type", "termId", "writtenForm", "topicIds"]);
      return Object.freeze({
        type: eventType,
        termId: parseTermId(value.termId),
        writtenForm: requireSurfaceForm(value.writtenForm, "writtenForm"),
        topicIds: requireTopicIdArray(value.topicIds),
      });
    case "term-in-topic-asserted":
    case "term-in-topic-tombstoned":
      assertExactFields(value, ["type", "termId", "topicId"]);
      return Object.freeze({
        type: eventType,
        termId: parseTermId(value.termId),
        topicId: parseTopicId(value.topicId),
      });
    default:
      throw new ContractValidationError("invalid identity event", [
        validationIssue("unknown-event-type", `identity event type ${String(eventType)} is not allowed`, "type"),
      ]);
  }
}

function assertIdAvailable(state: MutableIdentityState, id: TopicId | TermId): void {
  if (!state.topics.has(id as TopicId) && !state.terms.has(id as TermId)) return;
  throw new ContractValidationError("invalid identity event sequence", [
    validationIssue("duplicate-id", `identity id ${id} was created more than once`),
  ]);
}

function assertSlugAvailable(
  state: MutableIdentityState,
  corpusSlug: string | null,
  claimantTopicId: TopicId,
): void {
  if (corpusSlug === null) return;
  for (const topic of state.topics.values()) {
    if (topic.id !== claimantTopicId && topic.corpusSlug === corpusSlug) {
      throw new ContractValidationError("invalid identity event sequence", [
        validationIssue(
          "duplicate-corpus-slug",
          `corpus slug ${corpusSlug} is already held by topic ${topic.id}`,
          "corpusSlug",
        ),
      ]);
    }
  }
}

function requireTerm(state: MutableIdentityState, termId: TermId): TermRecord {
  const term = state.terms.get(termId);
  if (term !== undefined) return term;
  throw new ContractValidationError("invalid identity event sequence", [
    validationIssue("unknown-term", `term ${termId} does not exist`, "termId"),
  ]);
}

function requireTopic(state: MutableIdentityState, topicId: TopicId): TopicRecord {
  const topic = state.topics.get(topicId);
  if (topic !== undefined) return topic;
  throw new ContractValidationError("invalid identity event sequence", [
    validationIssue("unknown-topic", `topic ${topicId} does not exist`, "topicId"),
  ]);
}

function assertTermNamesTopic(term: TermRecord, topicId: TopicId): void {
  if (term.topicIds.includes(topicId)) return;
  throw new ContractValidationError("invalid identity event sequence", [
    validationIssue(
      "term-topic-membership-mismatch",
      `term ${term.id} does not name topic ${topicId}`,
      "topicId",
    ),
  ]);
}

function applyEvent(state: MutableIdentityState, event: IdentityEvent): void {
  switch (event.type) {
    case "topic-created": {
      assertIdAvailable(state, event.topicId);
      assertSlugAvailable(state, event.corpusSlug, event.topicId);
      state.topics.set(event.topicId, freezeTopicRecord({
        kind: "topic",
        id: event.topicId,
        displayName: event.displayName,
        surfaceForms: event.surfaceForms,
        corpusSlug: event.corpusSlug,
      }));
      return;
    }
    case "topic-joined": {
      const topic = requireTopic(state, event.topicId);
      assertSlugAvailable(state, event.corpusSlug, event.topicId);
      state.topics.set(event.topicId, freezeTopicRecord({...topic, corpusSlug: event.corpusSlug}));
      return;
    }
    case "topic-named": {
      const topic = requireTopic(state, event.topicId);
      const surfaceForms = [...topic.surfaceForms, event.surfaceForm];
      state.topics.set(event.topicId, freezeTopicRecord({...topic, surfaceForms}));
      return;
    }
    case "term-created": {
      assertIdAvailable(state, event.termId);
      for (const topicId of event.topicIds) requireTopic(state, topicId);
      state.terms.set(event.termId, freezeTermRecord({
        kind: "term",
        id: event.termId,
        writtenForm: event.writtenForm,
        topicIds: event.topicIds,
      }));
      return;
    }
    case "term-in-topic-asserted": {
      const term = requireTerm(state, event.termId);
      requireTopic(state, event.topicId);
      assertTermNamesTopic(term, event.topicId);
      const mapKey = termInTopicMapKey(event.termId, event.topicId);
      if (state.memberships.get(mapKey) === "tombstoned") {
        throw new ContractValidationError("invalid identity event sequence", [
          validationIssue(
            "term-in-topic-tombstoned",
            `term ${event.termId} in topic ${event.topicId} is terminally tombstoned`,
          ),
        ]);
      }
      state.memberships.set(mapKey, "active");
      return;
    }
    case "term-in-topic-tombstoned": {
      const term = requireTerm(state, event.termId);
      requireTopic(state, event.topicId);
      assertTermNamesTopic(term, event.topicId);
      state.memberships.set(termInTopicMapKey(event.termId, event.topicId), "tombstoned");
      return;
    }
  }
}

// Checked only when planning: a log that already holds a shared name has to keep loading.
function assertNamesAvailable(state: MutableIdentityState, event: IdentityEvent): void {
  if (event.type !== "topic-created" && event.type !== "topic-named") return;
  const names = event.type === "topic-named" ? [event.surfaceForm] : [event.displayName, ...event.surfaceForms];
  for (const name of names) {
    const normalized = normalizeSurfaceForm(name);
    for (const topic of state.topics.values()) {
      if (topic.id !== event.topicId && topicMatches(topic, normalized)) throw new TopicNameHeldError(name, topic);
    }
  }
}

/**
 * Returns the state after the planned events, without writing them: each event is parsed, applied to a
 * copy of the given state and checked against the line byte cap, as append would.
 */
export function planIdentityEvents(
  identityState: IdentityState,
  events: readonly IdentityEvent[],
): IdentityState {
  const state: MutableIdentityState = {
    topics: new Map(identityState.topics),
    terms: new Map(identityState.terms),
    memberships: new Map(identityState.memberships),
  };
  for (const event of events) {
    const parsedEvent = parseIdentityEvent(event);
    assertNamesAvailable(state, parsedEvent);
    applyEvent(state, parsedEvent);
    encodeIdentityEvent(parsedEvent);
  }
  return freezeState(state);
}

function encodeIdentityEvent(event: IdentityEvent): string {
  const line = `${JSON.stringify(event)}\n`;
  const encodedBytes = Buffer.byteLength(line, "utf8");
  if (encodedBytes > MAX_IDENTITY_EVENT_BYTES) throw new IdentityEventTooLargeError(encodedBytes);
  return line;
}

export function foldIdentityEvents(events: readonly IdentityEvent[]): IdentityState {
  const state = emptyMutableState();
  for (const event of events) applyEvent(state, parseIdentityEvent(event));
  return freezeState(state);
}

function isFileNotFound(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}

/**
 * V1 requires exclusive workflow execution for appending callers. This store does not provide
 * interprocess locking. Each load reads and folds the complete log again.
 */
export class JsonLinesIdentityStore implements IdentityStore {
  readonly #filePath: string;

  constructor(filePath: string) {
    this.#filePath = filePath;
  }

  async load(): Promise<IdentityState> {
    let contents: string;
    try {
      contents = await readFile(this.#filePath, "utf8");
    } catch (error: unknown) {
      if (isFileNotFound(error) && (await isAbsentLog(this.#filePath))) {
        return freezeState(emptyMutableState());
      }
      throw new IdentityStoreReadError(this.#filePath, error);
    }
    if (contents.length === 0) return freezeState(emptyMutableState());
    if (!contents.endsWith("\n")) {
      const lineNumber = contents.split("\n").length;
      throw new IdentityStoreCorruptionError(
        this.#filePath,
        lineNumber,
        new Error("identity log ends with a truncated record"),
      );
    }

    const state = emptyMutableState();
    const lines = contents.slice(0, -1).split("\n");
    for (const [lineIndex, line] of lines.entries()) {
      const lineNumber = lineIndex + 1;
      try {
        if (Buffer.byteLength(line, "utf8") + 1 > MAX_IDENTITY_EVENT_BYTES) {
          throw new IdentityEventTooLargeError(Buffer.byteLength(line, "utf8") + 1);
        }
        const parsed: unknown = JSON.parse(line);
        applyEvent(state, parseIdentityEvent(parsed));
      } catch (error: unknown) {
        throw new IdentityStoreCorruptionError(this.#filePath, lineNumber, error);
      }
    }
    return freezeState(state);
  }

  async append(event: IdentityEvent): Promise<void> {
    const parsedEvent = parseIdentityEvent(event);
    planIdentityEvents(await this.load(), [parsedEvent]);
    const line = encodeIdentityEvent(parsedEvent);
    try {
      await appendSynced(this.#filePath, line);
    } catch (error: unknown) {
      throw new IdentityStoreAppendError(this.#filePath, error);
    }
  }

  async sync(): Promise<void> {
    await syncLog(this.#filePath);
  }
}
