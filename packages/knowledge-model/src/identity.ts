import {randomUUID} from "node:crypto";

import {normalizeSurfaceForm} from "./normalization.ts";
import {
  ContractValidationError,
  validationIssue,
  type ContractValidationIssue,
} from "./validation.ts";

declare const TOPIC_ID_BRAND: unique symbol;
declare const TERM_ID_BRAND: unique symbol;

export type TopicId = string & {readonly [TOPIC_ID_BRAND]: "topic-id"};
export type TermId = string & {readonly [TERM_ID_BRAND]: "term-id"};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export interface TopicRecord {
  readonly kind: "topic";
  readonly id: TopicId;
  readonly displayName: string;
  readonly surfaceForms: readonly string[];
  readonly corpusSlug: string | null;
}

export interface TermRecord {
  readonly kind: "term";
  readonly id: TermId;
  readonly writtenForm: string;
  readonly topicIds: readonly TopicId[];
}

export type IdentityRecord = TopicRecord | TermRecord;

export interface TermInTopic {
  readonly termId: TermId;
  readonly topicId: TopicId;
}

export type MembershipStatus = "active" | "tombstoned";

export interface IdentityState {
  readonly topics: ReadonlyMap<TopicId, TopicRecord>;
  readonly terms: ReadonlyMap<TermId, TermRecord>;
  readonly memberships: ReadonlyMap<string, MembershipStatus>;
}

interface TopicResolutionCandidate {
  readonly kind: "topic";
  readonly id: TopicId;
}

interface TermResolutionCandidate {
  readonly kind: "term";
  readonly id: TermId;
  readonly termInTopic: TermInTopic;
}

export type ResolutionCandidate = TopicResolutionCandidate | TermResolutionCandidate;

export interface MatchResolution {
  readonly status: "match";
  readonly candidate: ResolutionCandidate;
}

export interface UnknownResolution {
  readonly status: "unknown";
}

export interface AmbiguousResolution {
  readonly status: "ambiguous";
  readonly candidates: readonly ResolutionCandidate[];
}

export type ResolutionResult = MatchResolution | UnknownResolution | AmbiguousResolution;

function isOpaqueId(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function identityValidationIssue(
  identityKind: "topic-id" | "term-id",
  value: unknown,
): ContractValidationIssue {
  const fieldName = identityKind === "topic-id" ? "topicId" : "termId";
  const code = value === undefined ? `missing-${identityKind}` : `invalid-${identityKind}`;
  return validationIssue(code, `${fieldName} must be a minted ${identityKind}`, fieldName);
}

export function mintTopicId(): TopicId {
  return randomUUID() as TopicId;
}

export function mintTermId(): TermId {
  return randomUUID() as TermId;
}

export function isTopicId(value: unknown): value is TopicId {
  return isOpaqueId(value);
}

export function isTermId(value: unknown): value is TermId {
  return isOpaqueId(value);
}

export function parseTopicId(value: unknown): TopicId {
  if (!isTopicId(value)) {
    throw new ContractValidationError("invalid topic id", [identityValidationIssue("topic-id", value)]);
  }
  return value;
}

export function parseTermId(value: unknown): TermId {
  if (!isTermId(value)) {
    throw new ContractValidationError("invalid term id", [identityValidationIssue("term-id", value)]);
  }
  return value;
}

export function termInTopicMapKey(termId: TermId, topicId: TopicId): string {
  return `${termId}:${topicId}`;
}

export function freezeTopicRecord(record: TopicRecord): TopicRecord {
  return Object.freeze({...record, surfaceForms: Object.freeze([...record.surfaceForms])});
}

export function freezeTermRecord(record: TermRecord): TermRecord {
  return Object.freeze({...record, topicIds: Object.freeze([...record.topicIds])});
}

export function mintTermInTopic(
  state: IdentityState,
  termId: TermId,
  topicId: TopicId,
): TermInTopic {
  const term = state.terms.get(termId);
  if (term === undefined) {
    throw new ContractValidationError("cannot mint term-in-topic", [
      validationIssue("unknown-term", `term ${termId} does not exist`, "termId"),
    ]);
  }
  if (!term.topicIds.includes(topicId)) {
    throw new ContractValidationError("cannot mint term-in-topic", [
      validationIssue(
        "term-topic-membership-mismatch",
        `term ${termId} does not name topic ${topicId}`,
        "topicId",
      ),
    ]);
  }
  if (state.memberships.get(termInTopicMapKey(termId, topicId)) === "tombstoned") {
    throw new ContractValidationError("cannot mint term-in-topic", [
      validationIssue(
        "term-in-topic-tombstoned",
        `term ${termId} in topic ${topicId} is tombstoned`,
        "topicId",
      ),
    ]);
  }
  return Object.freeze({termId, topicId});
}

export function findTopicByCorpusSlug(
  state: IdentityState,
  corpusSlug: string,
): TopicRecord | undefined {
  for (const topic of state.topics.values()) {
    if (topic.corpusSlug === corpusSlug) return topic;
  }
  return undefined;
}

export function topicMatches(record: TopicRecord, normalizedSurfaceForm: string): boolean {
  return [record.displayName, ...record.surfaceForms]
    .some((surfaceForm) => normalizeSurfaceForm(surfaceForm) === normalizedSurfaceForm);
}

function activeTermCandidates(
  state: IdentityState,
  record: TermRecord,
  topicId: TopicId | undefined,
): readonly TermResolutionCandidate[] {
  const candidates: TermResolutionCandidate[] = [];
  for (const candidateTopicId of record.topicIds) {
    if (topicId !== undefined && candidateTopicId !== topicId) continue;
    if (state.memberships.get(termInTopicMapKey(record.id, candidateTopicId)) !== "active") continue;
    candidates.push(Object.freeze({
      kind: "term",
      id: record.id,
      termInTopic: Object.freeze({termId: record.id, topicId: candidateTopicId}),
    }));
  }
  return candidates;
}

export function resolveSurfaceForm(
  state: IdentityState,
  surfaceForm: string,
  topicId?: TopicId,
): ResolutionResult {
  const normalizedSurfaceForm = normalizeSurfaceForm(surfaceForm);
  const candidates: ResolutionCandidate[] = [];

  for (const topic of state.topics.values()) {
    if (topicMatches(topic, normalizedSurfaceForm)) {
      candidates.push(Object.freeze({kind: "topic", id: topic.id}));
    }
  }
  for (const term of state.terms.values()) {
    if (normalizeSurfaceForm(term.writtenForm) === normalizedSurfaceForm) {
      candidates.push(...activeTermCandidates(state, term, topicId));
    }
  }

  if (candidates.length === 0) return Object.freeze({status: "unknown"});
  if (candidates.length === 1) return Object.freeze({status: "match", candidate: candidates[0]!});
  return Object.freeze({status: "ambiguous", candidates: Object.freeze(candidates)});
}

export type ResolutionKind = ResolutionCandidate["kind"];

type CandidateOfKind<Kind extends ResolutionKind> = Extract<ResolutionCandidate, {readonly kind: Kind}>;

export type KindResolution<Kind extends ResolutionKind> =
  | {readonly status: "match"; readonly candidate: CandidateOfKind<Kind>}
  | UnknownResolution
  | {readonly status: "ambiguous"; readonly candidates: readonly CandidateOfKind<Kind>[]};

/** For a caller that states a kind: a candidate of the other kind neither matches nor blocks. */
export function resolveSurfaceFormAs<Kind extends ResolutionKind>(
  state: IdentityState,
  surfaceForm: string,
  kind: Kind,
  topicId?: TopicId,
): KindResolution<Kind> {
  const resolution = resolveSurfaceForm(state, surfaceForm, topicId);
  const resolved = resolution.status === "match" ? [resolution.candidate]
    : resolution.status === "ambiguous" ? resolution.candidates : [];
  const candidates = resolved.filter((candidate): candidate is CandidateOfKind<Kind> => candidate.kind === kind);
  const [candidate, second] = candidates;
  if (candidate === undefined) return Object.freeze({status: "unknown"});
  if (second === undefined) return Object.freeze({status: "match", candidate});
  return Object.freeze({status: "ambiguous", candidates: Object.freeze(candidates)});
}

/** Message text saying which topics hold a name as an active term; null when none does. */
export function describeTermMatch(state: IdentityState, name: string): string | null {
  const resolution = resolveSurfaceFormAs(state, name, "term");
  const candidates = resolution.status === "match" ? [resolution.candidate]
    : resolution.status === "ambiguous" ? resolution.candidates : [];
  const topicIds = [...new Set(candidates.map((candidate) => candidate.termInTopic.topicId))];
  if (topicIds.length === 0) return null;
  const topicNames = topicIds.map((topicId) => state.topics.get(topicId)!.displayName);
  return `${name} is a term in ${topicNames.length === 1 ? "topic" : "topics"} ${topicNames.join(", ")}`;
}
