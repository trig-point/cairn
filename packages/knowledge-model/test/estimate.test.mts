import assert from "node:assert/strict";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";

import {
  CONFIDENCE_FLOOR,
  ContractValidationError,
  deriveSubjectEstimate,
  ESTIMATE_FOLD_VERSION,
  foldIdentityEvents,
  JsonLinesCalibrationStore,
  JsonLinesIdentityStore,
  JsonLinesObservationStore,
  mintSourceId,
  mintTermId,
  mintTopicId,
  readTermFamiliarity,
  recordKnowledgeStatement,
  RELIABILITY_CONFIDENCE,
  SOURCE_RELIABILITY_WEIGHTS,
  type CalibrationExit,
  type KnowledgeLogs,
  type KnowledgeStatement,
  type Observation,
  type ObservationAxis,
  type ObservationContext,
  type ObservationSubject,
  type SubjectEstimate,
  type TermObservationSubject,
  type TopicId,
} from "../src/index.ts";

const now = new Date("2026-12-21T10:00:00.000Z");
const topicId = mintTopicId();
const otherTopicId = mintTopicId();
const termId = mintTermId();
const otherTermId = mintTermId();
const topicSubject: ObservationSubject = {kind: "topic", topicId};
const otherTopicSubject: ObservationSubject = {kind: "topic", topicId: otherTopicId};
const termSubject: TermObservationSubject = {kind: "term-in-topic", termId, topicId};
const otherTermSubject: TermObservationSubject = {kind: "term-in-topic", termId: otherTermId, topicId};
const termInOtherTopic: TermObservationSubject = {kind: "term-in-topic", termId, topicId: otherTopicId};

const identityEvents = [
  {type: "topic-created" as const, topicId, displayName: "Raft", surfaceForms: [], corpusSlug: null},
  {type: "topic-created" as const, topicId: otherTopicId, displayName: "Paxos", surfaceForms: [], corpusSlug: null},
  {type: "term-created" as const, termId, writtenForm: "quorum", topicIds: [topicId, otherTopicId]},
  {type: "term-created" as const, termId: otherTermId, writtenForm: "lease", topicIds: [topicId]},
  {type: "term-in-topic-asserted" as const, termId, topicId},
  {type: "term-in-topic-asserted" as const, termId, topicId: otherTopicId},
  {type: "term-in-topic-asserted" as const, termId: otherTermId, topicId},
];

type Overrides = Partial<Record<keyof Observation, unknown>>;

function observe(subject: ObservationSubject, event: string, observedLevel: string, overrides: Overrides = {}): Observation {
  const sourceKind = overrides.sourceKind ?? (event === "attested" || event === "level-lowered" ? "self-report" : "live");
  return {
    subject,
    axis: "follow",
    observedLevel,
    event,
    evidence: "The operator's words.",
    sourceKind,
    date: "2026-12-20",
    context: {kind: "conversation-session", reference: "session-1"},
    sourceId: mintSourceId(),
    reliabilityWeight: SOURCE_RELIABILITY_WEIGHTS[sourceKind as keyof typeof SOURCE_RELIABILITY_WEIGHTS],
    calibrationEra: false,
    ...overrides,
  } as Observation;
}

const topic = (event: string, level: string, overrides?: Overrides): Observation => observe(topicSubject, event, level, overrides);
const term = (event: string, level: string, overrides?: Overrides): Observation => observe(termSubject, event, level, overrides);
const reasoned = (subject: ObservationSubject, reference: string, overrides: Overrides = {}): Observation =>
  observe(subject, "unprompted-reasoning", "follows", {context: {kind: "conversation-session", reference}, ...overrides});
const mined: Overrides = {sourceKind: "mined"};
const placement: Overrides = {context: {kind: "calibration-run", reference: "placement:run-7"} satisfies ObservationContext};

function logsOf(
  observations: readonly Observation[],
  tombstonedIndexes: readonly number[] = [],
  calibratedTopics: readonly TopicId[] = [topicId],
  exit: CalibrationExit = "attested",
): KnowledgeLogs {
  return {
    identityState: foldIdentityEvents(identityEvents),
    calibrationState: new Map(calibratedTopics.map((calibrated) =>
      [calibrated, {exit, at: "2026-12-01T09:00:00.000Z"}])),
    observationState: {
      observations,
      tombstones: tombstonedIndexes.map((index) =>
        ({type: "source-tombstoned", sourceId: observations[index]!.sourceId, reason: "wrong"})),
    },
  };
}

/** Level, whether it is inherited, confidence score, and the log positions of its evidence. */
type Reading = readonly [string, "own" | "inherited", number, readonly number[]];

function readingOf(estimate: SubjectEstimate, observations: readonly Observation[]): Reading | string {
  if (estimate.status !== "measured") return estimate.status === "no-data" ? estimate.reason : estimate.status;
  assert.equal(estimate.confidence.meetsFloor, estimate.confidence.score >= 0.5);
  return [
    estimate.level,
    estimate.inherited ? "inherited" : "own",
    estimate.confidence.score,
    estimate.evidence.map((observation) => observations.indexOf(observation)),
  ];
}

type FoldCase = readonly [
  name: string,
  subject: ObservationSubject,
  observations: readonly Observation[],
  expected: Reading | string,
  tombstonedIndexes?: readonly number[],
  exit?: CalibrationExit,
];

function assertReadings(cases: readonly FoldCase[]): void {
  for (const [name, subject, observations, expected, tombstonedIndexes, exit] of cases) {
    const estimate = deriveSubjectEstimate(logsOf(observations, tombstonedIndexes, [topicId], exit), subject, "follow", now);
    assert.deepEqual(readingOf(estimate, observations), expected, name);
  }
}

function assertInvalidRead(action: () => unknown, code: string): void {
  assert.throws(action, (error: unknown) =>
    error instanceof ContractValidationError && error.issues.some((issue) => issue.code === code));
}

const fluentTopic = topic("attested", "fluent");
const exitAtNew = topic("attested", "new");

void test("a topic keeps its highest floor and only a level-lowered lowers it, from its place in the log", () => {
  assertReadings([
    ["a measured low is a level", topicSubject, [exitAtNew], ["new", "own", 0.5, [0]]],
    ["a lower floor", topicSubject, [exitAtNew, topic("corrected-model", "follows"), topic("answered-question", "encountered")],
      ["follows", "own", 1, [1]]],
    ["agreeing floors", topicSubject, [topic("attested", "follows"), topic("corrected-model", "follows")], ["follows", "own", 1, [0, 1]]],
    ["one lowering", topicSubject, [fluentTopic, topic("level-lowered", "follows")], ["follows", "own", 0.5, [1]]],
    ["evidence after a lowering", topicSubject, [fluentTopic, topic("level-lowered", "encountered"), topic("corrected-model", "follows")],
      ["follows", "own", 1, [2]]],
    ["a second lowering", topicSubject, [fluentTopic, topic("level-lowered", "follows"), topic("level-lowered", "encountered")],
      ["encountered", "own", 0.5, [2]]],
    ["a lowering at the level in force", topicSubject, [exitAtNew, topic("corrected-model", "follows"), topic("level-lowered", "follows")],
      ["follows", "own", 1, [1]]],
    ["a lowering before a late exit observation", topicSubject, [topic("level-lowered", "encountered"), fluentTopic],
      ["fluent", "own", 0.5, [1]]],
    ["a floor, a lowering, then a late new attestation", topicSubject,
      [topic("corrected-model", "follows"), topic("level-lowered", "encountered"), exitAtNew], ["encountered", "own", 0.5, [1]]],
    ["a tombstoned lowering", topicSubject, [fluentTopic, topic("level-lowered", "follows")], ["fluent", "own", 0.5, [0]], [1]],
  ]);
});

void test("a term inherits its topic's level unless its own evidence matches or exceeds it", () => {
  const ownFollows = term("corrected-model", "follows");
  assertReadings([
    ["no own evidence", termSubject, [fluentTopic], ["fluent", "inherited", 0.5, [0]]],
    ["an inherited new", termSubject, [exitAtNew], ["new", "inherited", 0.5, [0]]],
    ["a lower own floor", termSubject, [fluentTopic, ownFollows], ["fluent", "inherited", 0.5, [0]]],
    ["a higher own floor", termSubject, [topic("attested", "encountered"), ownFollows], ["follows", "own", 1, [1]]],
    ["a tie", termSubject, [topic("attested", "follows"), ownFollows], ["follows", "own", 1, [1]]],
    ["own familiarity", termSubject, [fluentTopic, term("asked-term-meaning", "unknown")], ["fluent", "inherited", 0.5, [0]]],
    ["another term's floor", termSubject, [exitAtNew, observe(otherTermSubject, "corrected-model", "follows")], ["new", "inherited", 0.5, [0]]],
    ["another term's lowering and reasoning", termSubject,
      [fluentTopic, observe(otherTermSubject, "level-lowered", "follows"), reasoned(otherTermSubject, "session-1"), reasoned(otherTermSubject, "session-2")],
      ["fluent", "inherited", 0.5, [0]]],
    ["a term's floor leaves the topic alone", topicSubject, [exitAtNew, ownFollows], ["new", "own", 0.5, [0]]],
  ]);
});

void test("a term lowering acts on the level in force and holds until the topic meets it", () => {
  const lowered = term("level-lowered", "follows");
  const topicFalls = topic("level-lowered", "follows");
  const fluentAgain = topic("attested", "fluent");
  const ownEncountered = term("answered-question", "encountered");
  assertReadings([
    ["an inherited level", termSubject, [fluentTopic, lowered], ["follows", "own", 0.5, [1]]],
    ["a topic rise", termSubject, [topic("attested", "follows"), term("level-lowered", "encountered"), fluentAgain],
      ["encountered", "own", 0.5, [1]]],
    ["a topic fall to the term's level", termSubject, [fluentTopic, lowered, topicFalls], ["follows", "own", 0.5, [1]]],
    ["a topic rise after that fall", termSubject, [fluentTopic, lowered, topicFalls, fluentAgain], ["fluent", "inherited", 0.5, [3]]],
    ["a topic fall below a term with no own floor", termSubject, [fluentTopic, lowered, topic("level-lowered", "encountered")],
      ["encountered", "inherited", 0.5, [2]]],
    ["a topic fall below a term's own lower floor", termSubject, [fluentTopic, ownEncountered, lowered, topic("level-lowered", "new")],
      ["encountered", "own", 1, [1]]],
    ["a topic fall below a term's lowered own floor", termSubject,
      [fluentTopic, term("attested", "fluent"), lowered, topic("level-lowered", "encountered")], ["follows", "own", 0.5, [2]]],
    ["a lowering at the inherited level", termSubject, [topic("attested", "follows"), lowered, fluentAgain], ["fluent", "inherited", 0.5, [2]]],
    ["a second lowering above the level in force", termSubject, [fluentTopic, term("level-lowered", "encountered"), lowered],
      ["encountered", "own", 0.5, [1]]],
    ["later evidence still below the topic", termSubject, [fluentTopic, term("level-lowered", "encountered"), term("corrected-model", "follows")],
      ["follows", "own", 1, [2]]],
    ["later evidence reaching the topic, then a topic move", termSubject,
      [fluentTopic, lowered, term("attested", "fluent"), topicFalls, fluentAgain], ["fluent", "own", 0.5, [2]]],
    ["later evidence meeting the topic, then a topic rise", termSubject,
      [topic("attested", "follows"), term("level-lowered", "encountered"), term("corrected-model", "follows"), fluentAgain],
      ["fluent", "inherited", 0.5, [3]]],
    ["a lowering that stays above the topic, then a topic rise", termSubject,
      [exitAtNew, term("corrected-model", "follows"), term("level-lowered", "encountered"), fluentAgain], ["fluent", "inherited", 0.5, [3]]],
    ["a lowering before the topic has a level", termSubject, [term("attested", "fluent"), lowered, fluentTopic], ["fluent", "inherited", 0.5, [2]]],
    ["a weaker agreeing record", termSubject, [fluentTopic, lowered, term("corrected-model", "follows", mined)], ["follows", "own", 0.5, [1, 2]]],
    ["nothing in force", termSubject, [lowered, fluentTopic], ["fluent", "inherited", 0.5, [1]]],
    ["a tombstoned term lowering", termSubject, [fluentTopic, lowered], ["fluent", "inherited", 0.5, [0]], [1]],
  ]);
});

void test("unprompted reasoning reaches fluent only from two distinct contexts after the subject's last lowering", () => {
  const first = reasoned(topicSubject, "session-1");
  const second = reasoned(topicSubject, "session-2");
  assertReadings([
    ["one context", topicSubject, [exitAtNew, first], ["follows", "own", 1, [1]]],
    ["two contexts", topicSubject, [exitAtNew, first, second], ["fluent", "own", 1, [1, 2]]],
    ["two in one context", topicSubject, [exitAtNew, first, reasoned(topicSubject, "session-1")], ["follows", "own", 1, [1, 2]]],
    ["one reference under two kinds", topicSubject,
      [exitAtNew, first, reasoned(topicSubject, "session-1", {context: {kind: "meeting", reference: "session-1"}})],
      ["fluent", "own", 1, [1, 2]]],
    ["one before and one after a lowering", topicSubject, [exitAtNew, first, topic("level-lowered", "encountered"), second],
      ["follows", "own", 1, [3]]],
    ["a lowering that changes no level still separates them", topicSubject, [exitAtNew, first, topic("level-lowered", "follows"), second],
      ["follows", "own", 1, [1, 3]]],
    ["a second context below follows", topicSubject,
      [exitAtNew, first, reasoned(topicSubject, "session-2", {observedLevel: "encountered"})], ["follows", "own", 1, [1]]],
    ["a correction in a second context", topicSubject,
      [exitAtNew, first, topic("corrected-model", "follows", {context: {kind: "meeting", reference: "review"}})], ["follows", "own", 1, [1, 2]]],
    ["topic and term contexts do not pool", termSubject, [exitAtNew, first, reasoned(termSubject, "session-2")], ["follows", "own", 1, [2]]],
    ["a term's contexts while it inherits", termSubject,
      [fluentTopic, reasoned(termSubject, "session-1"), reasoned(termSubject, "session-2")], ["fluent", "own", 1, [1, 2]]],
    ["a term's contexts split by its own lowering", termSubject,
      [exitAtNew, reasoned(termSubject, "session-1"), term("level-lowered", "encountered"), reasoned(termSubject, "session-2")],
      ["follows", "own", 1, [3]]],
    ["the weaker side of a pair", topicSubject, [exitAtNew, first, reasoned(topicSubject, "session-2", mined)], ["fluent", "own", 0.25, [1, 2]]],
    ["the strongest pair of three", topicSubject,
      [exitAtNew, first, reasoned(topicSubject, "session-2", mined), reasoned(topicSubject, "session-3")], ["fluent", "own", 1, [1, 2, 3]]],
  ]);
});

void test("the confidence table holds exactly the hand-listed weights", () => {
  assert.deepEqual(RELIABILITY_CONFIDENCE, {1: 0.25, 2: 0.5, 3: 0.75, 4: 1});
  assert.equal(CONFIDENCE_FLOOR, 0.5);
});

void test("confidence comes only from the evidence the level rests on, never from its count", () => {
  const minedFluent = (): Observation => topic("authored-artifact", "fluent", mined);
  const liveFluent = topic("authored-artifact", "fluent");
  assertReadings([
    ["one mined observation over a stronger lower floor", topicSubject, [exitAtNew, topic("answered-question", "encountered"), minedFluent()],
      ["fluent", "own", 0.25, [2]]],
    ["many mined observations", topicSubject, [exitAtNew, minedFluent(), minedFluent(), minedFluent(), minedFluent(), minedFluent()],
      ["fluent", "own", 0.25, [1, 2, 3, 4, 5]]],
    ["an authored artifact", topicSubject, [exitAtNew, topic("authored-artifact", "fluent", {sourceKind: "authored-artifact"})],
      ["fluent", "own", 0.75, [1]]],
    ["a live artifact, then a lowering", topicSubject, [exitAtNew, liveFluent, topic("level-lowered", "follows")], ["follows", "own", 0.5, [2]]],
  ]);
});

void test("retrievability counts UTC calendar days from the newest supporting date and never moves the level", () => {
  const observations = [
    topic("attested", "follows", {date: "2026-10-01"}),
    topic("corrected-model", "follows", {date: "2026-11-21"}),
    topic("corrected-model", "follows", {date: "2026-11-01"}),
    topic("answered-question", "encountered", {date: "2026-12-19"}),
  ];
  const read = (records: readonly Observation[], at: string): unknown => {
    const estimate = deriveSubjectEstimate(logsOf(records), topicSubject, "follow", new Date(at));
    assert.ok(estimate.status === "measured");
    const {ageDays, isLow, score, lastEvidenceDate} = estimate.retrievability;
    return [estimate.level, estimate.confidence.score, ageDays, isLow, score, lastEvidenceDate];
  };

  assert.deepEqual(read(observations, "2026-12-20T23:59:59.999Z"), ["follows", 1, 29, false, 0.5 ** (29 / 30), "2026-11-21"]);
  assert.deepEqual(read(observations, "2026-12-21T00:00:00.000Z"), ["follows", 1, 30, true, 0.5, "2026-11-21"]);
  assert.deepEqual(read(observations, "2027-01-20T12:00:00.000Z"), ["follows", 1, 60, true, 0.25, "2026-11-21"]);
  assert.deepEqual(read(observations, "2026-11-20T12:00:00.000Z"), ["follows", 1, 0, false, 1, "2026-11-21"]);
  const lowered = [...observations, topic("level-lowered", "encountered", {date: "2026-12-20"})];
  assert.deepEqual(read(lowered, "2026-12-21T00:00:00.000Z"), ["encountered", 0.5, 1, false, 0.5 ** (1 / 30), "2026-12-20"]);
});

void test("the read gate opens only on a surviving exit observation of the topic being read", () => {
  const placementAnswer = topic("answered-question", "encountered", placement);
  const eraRecord = topic("corrected-model", "follows", {calibrationEra: true});
  assertReadings([
    ["a tombstoned exit", topicSubject, [fluentTopic, topic("corrected-model", "follows")], "exit-observation-missing", [0]],
    ["a new attestation after it", topicSubject, [fluentTopic, topic("attested", "follows")], ["follows", "own", 0.5, [1]], [0]],
    ["a later attestation after a lost placement answer", topicSubject, [placementAnswer, topic("corrected-model", "follows"), exitAtNew],
      ["follows", "own", 1, [1]], [0], "placement-floor"],
    ["a placement answer", topicSubject, [placementAnswer], ["encountered", "own", 1, [0]], [], "placement-floor"],
    ["an ordinary answer first", topicSubject, [topic("answered-question", "encountered"), exitAtNew], ["encountered", "own", 1, [0]]],
    ["only an ordinary answer", topicSubject, [topic("answered-question", "encountered")], "exit-observation-missing"],
    ["calibration-era evidence", topicSubject, [eraRecord, exitAtNew], ["new", "own", 0.5, [1]]],
    ["a term under a closed gate", termSubject, [term("corrected-model", "follows")], "exit-observation-missing"],
  ]);

  const bothTopics = [fluentTopic, observe(otherTopicSubject, "corrected-model", "follows")];
  const calibratedOnly = (calibrated: readonly TopicId[]): unknown => [topicSubject, otherTopicSubject].map((subject) =>
    readingOf(deriveSubjectEstimate(logsOf(bothTopics, [], calibrated), subject, "follow", now), bothTopics));
  assert.deepEqual(calibratedOnly([topicId]), [["fluent", "own", 0.5, [0]], "uncalibrated-topic"]);
  assert.deepEqual(calibratedOnly([topicId, otherTopicId]), [["fluent", "own", 0.5, [0]], "exit-observation-missing"]);
});

void test("no data carries a reason in a fixed order and an unusable read throws", () => {
  const retired = foldIdentityEvents([...identityEvents, {type: "term-in-topic-tombstoned" as const, termId, topicId}]);
  const uncalibrated = logsOf([term("corrected-model", "follows")], [], []);
  const reasonFor = (logs: KnowledgeLogs): unknown =>
    [deriveSubjectEstimate(logs, termSubject, "follow", now), readTermFamiliarity(logs, termSubject)];
  const noData = (reason: string): unknown =>
    ({status: "no-data", foldVersion: ESTIMATE_FOLD_VERSION, subject: termSubject, axis: "follow", reason});

  assert.deepEqual(reasonFor({...uncalibrated, identityState: retired}), [noData("inactive-term-in-topic"), noData("inactive-term-in-topic")]);
  assert.deepEqual(reasonFor(uncalibrated), [noData("uncalibrated-topic"), noData("uncalibrated-topic")]);
  assert.deepEqual(reasonFor(logsOf([])), [noData("exit-observation-missing"), noData("exit-observation-missing")]);
  assert.deepEqual(readTermFamiliarity(logsOf([fluentTopic]), termSubject), noData("no-eligible-evidence"));

  const logs = logsOf([fluentTopic]);
  const derive = (subject: ObservationSubject, axis: ObservationAxis = "follow", at = now) => () =>
    deriveSubjectEstimate(logs, subject, axis, at);
  assertInvalidRead(derive({kind: "topic", topicId: mintTopicId()}), "unknown-topic");
  assertInvalidRead(derive({kind: "term-in-topic", termId: mintTermId(), topicId}), "unknown-term");
  assertInvalidRead(derive(topicSubject, "apply"), "unsupported-axis");
  assertInvalidRead(derive(topicSubject, "follow", new Date("never")), "invalid-now");
});

void test("a measured read is plain JSON whose evidence keeps each observation of a shared source", () => {
  const sourceId = mintSourceId();
  const batch = [
    topic("attested", "follows", {sourceId}),
    topic("corrected-model", "follows", {sourceId}),
    topic("answered-question", "encountered", {sourceId}),
  ];
  const estimate = deriveSubjectEstimate(logsOf(batch), termSubject, "follow", now);

  assert.deepEqual(JSON.parse(JSON.stringify(estimate)), {
    status: "measured",
    foldVersion: 1,
    subject: termSubject,
    axis: "follow",
    level: "follows",
    inherited: true,
    confidence: {score: 1, meetsFloor: true},
    retrievability: {score: 0.5 ** (1 / 30), isLow: false, ageDays: 1, lastEvidenceDate: "2026-12-20"},
    evidence: [batch[0], batch[1]],
  });
});

void test("term familiarity reports its own reading or both sides of a conflict without a winner", () => {
  const asked = (overrides?: Overrides): Observation => term("asked-term-meaning", "unknown", overrides);
  const knows = (overrides?: Overrides): Observation => term("attested", "known", overrides);
  const read = (observations: readonly Observation[], tombstonedIndexes?: readonly number[]): unknown => {
    const estimate = readTermFamiliarity(logsOf(observations, tombstonedIndexes), termSubject);
    if (estimate.status === "no-data") return estimate.reason;
    const {score, meetsFloor} = estimate.confidence;
    if (estimate.status === "measured") return [estimate.familiarity, score, meetsFloor, estimate.evidence.length];
    return [estimate.readings.map(({reading, evidence}) => [reading, evidence.map((item) => observations.indexOf(item))]), score, meetsFloor];
  };
  const disputed = [fluentTopic, knows(), asked(), asked(), asked()];

  assert.deepEqual(read(disputed), [[["unknown", [2, 3, 4]], ["known", [1]]], 0.25, false]);
  assert.deepEqual(readingOf(deriveSubjectEstimate(logsOf(disputed), termSubject, "follow", now), disputed), ["fluent", "inherited", 0.5, [0]]);
  assert.deepEqual(read([fluentTopic, asked(mined), knows(mined)]), [[["unknown", [1]], ["known", [2]]], 0, false]);
  assert.deepEqual(read([fluentTopic, asked(), knows({sourceKind: "live"})]), [[["unknown", [1]], ["known", [2]]], 0.75, true]);
  assert.deepEqual(read([fluentTopic, asked(), knows()], [1]), ["known", 0.5, true, 1]);
  assert.deepEqual(read([fluentTopic, asked(), knows({axis: "apply"})]), ["unknown", 1, true, 1]);
  assert.deepEqual(read([fluentTopic, asked({calibrationEra: true}), observe(termInOtherTopic, "asked-term-meaning", "unknown"),
    observe(otherTermSubject, "asked-term-meaning", "unknown")]), "no-eligible-evidence");
});

void test("statements recorded to real log files derive the same level at two dates", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-estimate-"));
  context.after(() => rm(directory, {recursive: true, force: true}));
  const identityStore = new JsonLinesIdentityStore(join(directory, "identity.jsonl"));
  const calibrationStore = new JsonLinesCalibrationStore(join(directory, "calibration.jsonl"));
  const observationStore = new JsonLinesObservationStore(join(directory, "observations.jsonl"));
  const record = (statement: Pick<KnowledgeStatement, "subject"> & Partial<KnowledgeStatement>) => recordKnowledgeStatement(
    {identityStore, calibrationStore, observationStore, mintTopicId, mintTermId, now: () => now},
    {event: "attested", level: "fluent", evidence: "I run it.", context: {kind: "conversation-session", reference: "session-1"}, ...statement} as KnowledgeStatement,
  );
  const recorded = await record({subject: {kind: "topic", topic: {name: "Raft", newTopicConfirmed: true}}});
  await record({subject: {kind: "topic", topic: {topicId: recorded.topicId}}, event: "level-lowered", level: "follows"});

  const identityState = await identityStore.load();
  const logs = {
    identityState,
    calibrationState: await calibrationStore.load(identityState),
    observationState: await observationStore.load(),
  };
  const readAt = (at: string): unknown => {
    const estimate = deriveSubjectEstimate(logs, {kind: "topic", topicId: recorded.topicId}, "follow", new Date(at));
    assert.ok(estimate.status === "measured");
    return [estimate.level, estimate.confidence, estimate.retrievability.isLow, estimate.evidence.map(({event}) => event)];
  };

  assert.deepEqual(readAt("2026-12-22T00:00:00.000Z"), ["follows", {score: 0.5, meetsFloor: true}, false, ["level-lowered"]]);
  assert.deepEqual(readAt("2027-12-22T00:00:00.000Z"), ["follows", {score: 0.5, meetsFloor: true}, true, ["level-lowered"]]);
});
