import assert from "node:assert/strict";
import {appendFile, mkdtemp, readFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";

import {
  isCalibrationExitWitness,
  JsonLinesCalibrationStore,
  JsonLinesIdentityStore,
  JsonLinesObservationStore,
  KnowledgeRecorderError,
  mintTermId,
  mintTopicId,
  recordKnowledgeStatement,
  recordNewTopic,
  recordTopicName,
  type CalibrationStore,
  type IdentityStore,
  type KnowledgeRecorderDependencies,
  type KnowledgeStatement,
  type ObservationContext,
  type ObservationStore,
  type TermId,
  type RecordedSubject,
  type TopicId,
} from "../src/index.ts";

const temporaryDirectories: string[] = [];

void test.after(async () => {
  for (const temporaryDirectory of temporaryDirectories) {
    await rm(temporaryDirectory, {recursive: true, force: true});
  }
});

interface Logs {
  readonly dependencies: KnowledgeRecorderDependencies;
  readonly identityStore: JsonLinesIdentityStore;
  readonly identityPath: string;
  readonly clock: {current: Date};
  readonly read: () => Promise<{readonly identity: string; readonly calibration: string; readonly observations: string}>;
}

async function readOrEmpty(filePath: string): Promise<string> {
  return readFile(filePath, "utf8").catch(() => "");
}

async function createLogs(): Promise<Logs> {
  const directory = await mkdtemp(join(tmpdir(), "cairn-recorder-"));
  temporaryDirectories.push(directory);
  const paths = {
    identity: join(directory, "identity.jsonl"),
    calibration: join(directory, "calibration.jsonl"),
    observations: join(directory, "observations.jsonl"),
  };
  const identityStore = new JsonLinesIdentityStore(paths.identity);
  const clock = {current: new Date("2026-12-21T10:00:00.000Z")};
  return {
    identityStore,
    identityPath: paths.identity,
    clock,
    dependencies: {
      identityStore,
      calibrationStore: new JsonLinesCalibrationStore(paths.calibration),
      observationStore: new JsonLinesObservationStore(paths.observations),
      mintTopicId,
      mintTermId,
      now: () => clock.current,
    },
    read: async () => ({
      identity: await readOrEmpty(paths.identity),
      calibration: await readOrEmpty(paths.calibration),
      observations: await readOrEmpty(paths.observations),
    }),
  };
}

function lines(text: string): readonly Record<string, unknown>[] {
  return text.split("\n").filter((line) => line.length > 0).map((line) => JSON.parse(line) as Record<string, unknown>);
}

const newTopic: RecordedSubject = {kind: "topic", topic: {name: "Distributed systems", newTopicConfirmed: true}};
const placementContext: ObservationContext = {kind: "calibration-run", reference: "placement:run-7"};

function statement(overrides: Partial<KnowledgeStatement> & Record<string, unknown> = {}): KnowledgeStatement {
  return {
    subject: newTopic,
    event: "attested",
    level: "fluent",
    evidence: "I have run Raft clusters in production for years.",
    context: {kind: "conversation-session", reference: "claude-code:session-1"},
    ...overrides,
  } as KnowledgeStatement;
}

function rejectsWith(code: string, topicId?: TopicId | null): (error: unknown) => boolean {
  return (error) => {
    assert.ok(error instanceof KnowledgeRecorderError);
    assert.equal(error.code, code);
    if (topicId !== undefined) assert.equal(error.topicId, topicId);
    return true;
  };
}

const diskError = (): Promise<never> => Promise.reject(new Error("EIO: write failed"));

// Each double wraps the real filesystem store and replaces only the append or sync under test.
function calibrationWith(real: CalibrationStore, overrides: Partial<CalibrationStore>): CalibrationStore {
  return {load: (state) => real.load(state), append: (event, state) => real.append(event, state), sync: () => real.sync(), ...overrides};
}

function observationsWith(real: ObservationStore, overrides: Partial<ObservationStore>): ObservationStore {
  return {
    load: () => real.load(),
    append: (claims, identityState, calibrationState) => real.append(claims, identityState, calibrationState),
    tombstoneSource: (sourceId, reason) => real.tombstoneSource(sourceId, reason),
    sync: () => real.sync(),
    ...overrides,
  };
}

function eras(observations: string): readonly unknown[] {
  return lines(observations).map((event) => (event.observation as Record<string, unknown>).calibrationEra);
}

async function readExitWitness(logs: Logs, topicId: TopicId) {
  const {calibrationStore, observationStore} = logs.dependencies;
  const calibration = (await calibrationStore.load(await logs.identityStore.load())).get(topicId);
  const {observations, tombstones} = await observationStore.load();
  const tombstoned = new Set(tombstones.map((tombstone) => tombstone.sourceId));
  return observations.find((observation) => isCalibrationExitWitness(observation, topicId, calibration, tombstoned));
}

// The store refuses a shared name, so a log that already holds one is written directly.
async function seedSharedName(logs: Logs, displayName: string, surfaceForms: readonly string[]): Promise<void> {
  const event = {type: "topic-created", topicId: mintTopicId(), displayName, surfaceForms, corpusSlug: null};
  await appendFile(logs.identityPath, `${JSON.stringify(event)}\n`);
}

async function seedTopic(logs: Logs, displayName: string, surfaceForms: readonly string[], corpusSlug: string | null): Promise<TopicId> {
  const topicId = mintTopicId();
  await logs.identityStore.append({type: "topic-created", topicId, displayName, surfaceForms, corpusSlug});
  return topicId;
}

void test("a confirmed attestation creates its topic, exits calibration, then appends a post-calibration exit observation", async () => {
  const logs = await createLogs();

  const recorded = await recordKnowledgeStatement(logs.dependencies, statement());

  const written = await logs.read();
  assert.deepEqual(lines(written.identity).map((event) => [event.type, event.topicId]), [["topic-created", recorded.topicId]]);
  assert.deepEqual(lines(written.calibration), [
    {type: "topic-calibrated", topicId: recorded.topicId, exit: "attested", at: "2026-12-21T10:00:00.000Z"},
  ]);
  const [observation] = lines(written.observations).map((event) => event.observation as Record<string, unknown>);
  assert.deepEqual(
    [observation?.sourceId, observation?.sourceKind, observation?.observedLevel, observation?.calibrationEra, observation?.date],
    [recorded.sourceId, "self-report", "fluent", false, "2026-12-21"],
  );
  assert.deepEqual([recorded.calibration, recorded.alreadyRecorded], ["exited", false]);
});

void test("a re-submission after a failed exit observation writes it without a second transition", async () => {
  const logs = await createLogs();
  const failingObservations = observationsWith(logs.dependencies.observationStore, {append: diskError});

  let topicId: TopicId | null = null;
  await assert.rejects(
    () => recordKnowledgeStatement({...logs.dependencies, observationStore: failingObservations}, statement()),
    (error) => {
      topicId = error instanceof KnowledgeRecorderError ? error.topicId : null;
      return rejectsWith("exit-observation-not-recorded")(error);
    },
  );
  assert.ok(topicId !== null);
  const recorded = await recordKnowledgeStatement(logs.dependencies, statement({subject: {kind: "topic", topic: {topicId}}}));

  const written = await logs.read();
  assert.equal(lines(written.identity).length, 1);
  assert.equal(lines(written.calibration).length, 1);
  assert.equal(lines(written.observations).length, 1);
  assert.deepEqual([recorded.topicId, recorded.calibration, recorded.alreadyRecorded], [topicId, "exited", false]);
});

void test("a failed transition leaves the observation unwritten and a re-submission converges", async () => {
  const logs = await createLogs();
  const failingCalibration = calibrationWith(logs.dependencies.calibrationStore, {append: diskError});

  await assert.rejects(
    () => recordKnowledgeStatement({...logs.dependencies, calibrationStore: failingCalibration}, statement()),
    rejectsWith("knowledge-append-failed"),
  );
  const afterFailure = await logs.read();
  assert.deepEqual([afterFailure.calibration, afterFailure.observations], ["", ""]);
  await recordKnowledgeStatement(logs.dependencies, statement());

  const written = await logs.read();
  assert.deepEqual(
    [lines(written.identity).length, lines(written.calibration).length, lines(written.observations).length],
    [1, 1, 1],
  );
});

void test("a placement floor with the same fields as an earlier ordinary answer records its own exit observation", async () => {
  const logs = await createLogs();
  const topicId = await seedTopic(logs, "Raft", [], null);
  const {calibrationStore, observationStore} = logs.dependencies;
  const identity = await logs.identityStore.load();
  const evidence = "Did not recognize any option.";
  const ordinarySource = await observationStore.append([{
    subject: {kind: "topic", topicId}, axis: "follow", event: "answered-question", observedLevel: "new",
    evidence, sourceKind: "live", date: "2026-12-21", context: placementContext,
  }], identity, await calibrationStore.load(identity));
  const floor = statement({
    subject: {kind: "topic", topic: {topicId}}, event: "answered-question", level: "new",
    placementFloor: true, evidence, context: placementContext,
  });
  const failing = {...logs.dependencies, observationStore: observationsWith(observationStore, {append: diskError})};

  await assert.rejects(() => recordKnowledgeStatement(failing, floor), rejectsWith("exit-observation-not-recorded", topicId));
  const retried = await recordKnowledgeStatement(logs.dependencies, floor);

  assert.deepEqual([retried.alreadyRecorded, retried.calibration, retried.sourceId === ordinarySource], [false, "exited", false]);
  const replay = await recordKnowledgeStatement(logs.dependencies, floor);

  assert.deepEqual([replay.sourceId, replay.alreadyRecorded, replay.calibration], [retried.sourceId, true, "calibrated"]);
  const written = await logs.read();
  assert.deepEqual([lines(written.calibration).length, eras(written.observations)], [1, [true, false]]);
});

void test("a placement floor outside a calibration run leaves all logs untouched", async () => {
  const logs = await createLogs();
  const before = await logs.read();
  const floor = statement({event: "prompted-elaboration", level: "follows", placementFloor: true});
  await assert.rejects(() => recordKnowledgeStatement(logs.dependencies, floor), rejectsWith("invalid-statement"));
  assert.deepEqual(await logs.read(), before);
});

void test("an ordinary answer leaves a lost placement exit for the measured new retry", async () => {
  const logs = await createLogs();
  const topicId = await seedTopic(logs, "Raft", [], null);
  const subject = {kind: "topic", topic: {topicId}} as const;
  const answer = {subject, event: "answered-question", level: "new", evidence: "I do not know."} as const;
  const floor = statement({...answer, context: placementContext, placementFloor: true});
  const {calibrationStore, observationStore} = logs.dependencies;
  const failing = {...logs.dependencies, observationStore: observationsWith(observationStore, {append: diskError})};
  await assert.rejects(() => recordKnowledgeStatement(failing, floor), rejectsWith("exit-observation-not-recorded", topicId));

  const before = await logs.read();
  await assert.rejects(() => recordKnowledgeStatement(
    logs.dependencies,
    statement({...answer, context: placementContext, placementFloor: false}),
  ), rejectsWith("invalid-statement"));
  assert.deepEqual(await logs.read(), before);

  await recordKnowledgeStatement(logs.dependencies, statement({...answer, placementFloor: false}));
  const identity = await logs.identityStore.load();
  await observationStore.append([{
    subject: {kind: "topic", topicId}, axis: "follow", event: "corrected-model", observedLevel: "follows",
    evidence: "Explained the current design after a correction.", sourceKind: "live",
    date: "2026-12-21", context: placementContext,
  }], identity, await calibrationStore.load(identity));
  assert.equal(await readExitWitness(logs, topicId), undefined);

  logs.clock.current = new Date("2026-12-20T23:59:00.000Z");
  const retry = await recordKnowledgeStatement(logs.dependencies, floor);
  const witness = await readExitWitness(logs, topicId);
  assert.deepEqual([retry.calibration, retry.alreadyRecorded], ["exited", false]);
  assert.deepEqual([witness?.sourceId, witness?.observedLevel, witness?.calibrationEra], [retry.sourceId, "new", false]);
  assert.equal((await logs.read()).calibration, before.calibration);
});

void test("a topic attestation witnesses a placement transition whose observation was lost", async () => {
  const logs = await createLogs();
  const topicId = await seedTopic(logs, "Raft", [], null);
  const subject = {kind: "topic", topic: {topicId}} as const;
  const floor = statement({
    subject, event: "answered-question", level: "new", evidence: "I do not know.",
    context: placementContext, placementFloor: true,
  });
  const failing = {...logs.dependencies, observationStore: observationsWith(logs.dependencies.observationStore, {append: diskError})};
  await assert.rejects(() => recordKnowledgeStatement(failing, floor), rejectsWith("exit-observation-not-recorded", topicId));
  const {calibration} = await logs.read();

  const recorded = await recordKnowledgeStatement(logs.dependencies, statement({subject}));
  const witness = await readExitWitness(logs, topicId);
  assert.equal(recorded.calibration, "exited");
  assert.deepEqual([witness?.sourceId, witness?.event], [recorded.sourceId, "attested"]);
  assert.equal((await logs.read()).calibration, calibration);
});

void test("a transition written before its append threw returns delivery-unconfirmed", async () => {
  const logs = await createLogs();
  const real = logs.dependencies.calibrationStore;
  const landsThenThrows = calibrationWith(real, {append: async (event, state) => real.append(event, state).then(diskError)});

  await assert.rejects(
    () => recordKnowledgeStatement({...logs.dependencies, calibrationStore: landsThenThrows}, statement()),
    rejectsWith("delivery-unconfirmed"),
  );
  const written = await logs.read();
  assert.deepEqual([lines(written.calibration).length, written.observations], [1, ""]);
});

void test("a re-submission syncs the reused calibration log before the observation append", async () => {
  const logs = await createLogs();
  const {calibrationStore, observationStore} = logs.dependencies;
  const landsThenThrows = calibrationWith(calibrationStore, {append: async (event, state) => calibrationStore.append(event, state).then(diskError)});
  await assert.rejects(() => recordKnowledgeStatement({...logs.dependencies, calibrationStore: landsThenThrows}, statement()));
  const calls: string[] = [];
  const spied = {
    ...logs.dependencies,
    calibrationStore: calibrationWith(calibrationStore, {
      sync: async () => {
        calls.push("calibration-sync");
        await calibrationStore.sync();
      },
    }),
    observationStore: observationsWith(observationStore, {
      append: async (claims, identityState, control) => {
        calls.push("observation-append");
        return observationStore.append(claims, identityState, control);
      },
    }),
  };

  const recorded = await recordKnowledgeStatement(spied, statement());

  assert.deepEqual([calls, recorded.calibration], [["calibration-sync", "observation-append"], "exited"]);
});

void test("a failed sync of a reused identity log returns delivery-unconfirmed", async () => {
  const logs = await createLogs();
  const topicId = await seedTopic(logs, "Raft", [], null);
  const unsyncedIdentity: IdentityStore = {
    load: () => logs.identityStore.load(),
    append: (event) => logs.identityStore.append(event),
    sync: diskError,
  };
  const answer = statement({subject: {kind: "topic", topic: {topicId}}, event: "answered-question", level: "encountered", placementFloor: false});

  await assert.rejects(
    () => recordKnowledgeStatement({...logs.dependencies, identityStore: unsyncedIdentity}, answer),
    rejectsWith("delivery-unconfirmed", topicId),
  );
  assert.equal((await logs.read()).observations, "");
});

void test("a torn identity line from a failed append on an existing topic reports knowledge-log-corrupt", async () => {
  const logs = await createLogs();
  const topicId = await seedTopic(logs, "Raft", [], null);
  const tornIdentity = {
    load: () => logs.identityStore.load(),
    sync: () => logs.identityStore.sync(),
    append: async () => appendFile(logs.identityPath, '{"type":"term-cre').then(diskError),
  };
  const subject: RecordedSubject = {kind: "term-in-topic", topic: {topicId}, writtenForm: "Leader lease"};
  const answer = statement({subject, event: "answered-question", level: "encountered", placementFloor: false});

  await assert.rejects(
    () => recordKnowledgeStatement({...logs.dependencies, identityStore: tornIdentity}, answer),
    rejectsWith("knowledge-log-corrupt", topicId),
  );
});

void test("a re-submission after a lost reply returns the first source id and appends nothing, a day later", async () => {
  const logs = await createLogs();
  const first = await recordKnowledgeStatement(logs.dependencies, statement());
  const before = await logs.read();

  logs.clock.current = new Date("2026-12-22T01:00:00.000Z");
  const replay = await recordKnowledgeStatement(logs.dependencies, statement());

  assert.deepEqual([replay.sourceId, replay.topicId, replay.alreadyRecorded], [first.sourceId, first.topicId, true]);
  assert.deepEqual(await logs.read(), before);
});

void test("a replayed first attestation after a later lowering returns the first source id", async () => {
  const logs = await createLogs();
  const attestation = await recordKnowledgeStatement(logs.dependencies, statement());
  const existing: RecordedSubject = {kind: "topic", topic: {topicId: attestation.topicId}};
  await recordKnowledgeStatement(logs.dependencies, statement({
    subject: existing,
    event: "level-lowered",
    level: "encountered",
    evidence: "It has been a while; take it down a notch.",
  }));

  const replay = await recordKnowledgeStatement(logs.dependencies, statement());

  assert.deepEqual([replay.sourceId, replay.alreadyRecorded], [attestation.sourceId, true]);
  assert.deepEqual(
    lines((await logs.read()).observations).map((event) => (event.observation as Record<string, unknown>).event),
    ["attested", "level-lowered"],
  );
});

void test("an ordinary answer never exits calibration and a placement floor at new does", async () => {
  const logs = await createLogs();
  const answer = statement({event: "answered-question", level: "encountered", placementFloor: false, evidence: "Picked B."});
  const ordinary = await recordKnowledgeStatement(logs.dependencies, answer);
  assert.equal((await logs.read()).calibration, "");

  const floor = await recordKnowledgeStatement(logs.dependencies, statement({
    subject: {kind: "topic", topic: {topicId: ordinary.topicId}},
    event: "answered-question",
    level: "new",
    placementFloor: true,
    evidence: "Did not recognize any option.",
    context: placementContext,
  }));

  const written = await logs.read();
  assert.deepEqual(lines(written.calibration).map((event) => event.exit), ["placement-floor"]);
  assert.deepEqual(
    lines(written.observations).map((event) => {
      const observation = event.observation as Record<string, unknown>;
      return [observation.sourceKind, observation.observedLevel, observation.calibrationEra];
    }),
    [["live", "encountered", true], ["live", "new", false]],
  );
  assert.deepEqual([ordinary.calibration, floor.calibration], ["uncalibrated", "exited"]);
});

void test("a term statement resolves its written form within the topic and creates the term once", async () => {
  const logs = await createLogs();
  const term: RecordedSubject = {kind: "term-in-topic", topic: newTopic.topic, writtenForm: "Leader lease"};
  const answer = {subject: term, event: "answered-question", level: "encountered", placementFloor: false} as const;
  const first = await recordKnowledgeStatement(logs.dependencies, statement({...answer, evidence: "Picked A."}));
  await recordKnowledgeStatement(logs.dependencies, statement({
    ...answer,
    subject: {kind: "term-in-topic", topic: {topicId: first.topicId}, writtenForm: "  leader   LEASE "},
    evidence: "Picked C.",
  }));

  const written = await logs.read();
  assert.deepEqual(
    lines(written.identity).map((event) => event.type),
    ["topic-created", "term-created", "term-in-topic-asserted"],
  );
  const subjects = lines(written.observations).map((event) => JSON.stringify((event.observation as Record<string, unknown>).subject));
  assert.equal(new Set(subjects).size, 1);
});

void test("the recorder refuses an unresolvable subject or an uncalibrated self-report and writes nothing", async (context) => {
  const logs = await createLogs();
  const raftId = await seedTopic(logs, "Raft", [], "distributed-systems");
  await seedSharedName(logs, "Replicated logs", ["raft"]);
  const before = await logs.read();
  const raftTerm: RecordedSubject = {kind: "term-in-topic", topic: {topicId: raftId}, writtenForm: "Leader lease"};
  const refusals: readonly {readonly name: string; readonly statement: KnowledgeStatement; readonly code: string}[] = [
    {name: "a name two topics share", statement: statement({subject: {kind: "topic", topic: {name: "RAFT"}}}), code: "ambiguous-topic"},
    {
      name: "a slug and a name for different topics",
      statement: statement({subject: {kind: "topic", topic: {corpusSlug: "distributed-systems", name: "Replicated logs"}}}),
      code: "conflicting-topic-identity",
    },
    {name: "a lowering on a topic the store lacks", statement: statement({event: "level-lowered", level: "encountered"}), code: "unknown-topic"},
    {name: "a new topic the operator did not confirm", statement: statement({subject: {kind: "topic", topic: {name: "Gossip"}}}), code: "new-topic-unconfirmed"},
    {name: "a lowering on a term the topic lacks", statement: statement({subject: raftTerm, event: "level-lowered", level: "new"}), code: "unknown-term"},
    {name: "a term attestation on an uncalibrated topic", statement: statement({subject: raftTerm, level: "follows"}), code: "attestation-topic-uncalibrated"},
    {
      name: "a lowering on an uncalibrated topic",
      statement: statement({subject: {kind: "topic", topic: {topicId: raftId}}, event: "level-lowered", level: "new"}),
      code: "lowering-topic-uncalibrated",
    },
  ];

  for (const refusal of refusals) {
    await context.test(refusal.name, async () => {
      await assert.rejects(() => recordKnowledgeStatement(logs.dependencies, refusal.statement), rejectsWith(refusal.code));
      assert.deepEqual(await logs.read(), before);
    });
  }
});

void test("a malformed attestation leaves the identity and calibration control unchanged", async (context) => {
  const malformed: readonly {readonly name: string; readonly overrides: Record<string, unknown>}[] = [
    {name: "blank evidence", overrides: {evidence: "   "}},
    {name: "a padded context reference", overrides: {context: {kind: "conversation-session", reference: " claude-code:s1"}}},
    {name: "a level outside the scale", overrides: {level: "expert"}},
    {
      name: "a blank topic name under a term",
      overrides: {subject: {kind: "term-in-topic", topic: {name: " ", newTopicConfirmed: true}, writtenForm: "Leader lease"}},
    },
  ];

  for (const attempt of malformed) {
    await context.test(attempt.name, async () => {
      const logs = await createLogs();
      await assert.rejects(
        () => recordKnowledgeStatement(logs.dependencies, statement(attempt.overrides)),
        rejectsWith("invalid-statement", null),
      );
      assert.deepEqual(await logs.read(), {identity: "", calibration: "", observations: ""});
    });
  }
});

async function seedTerm(logs: Logs, writtenForm: string, topicId: TopicId): Promise<TermId> {
  const termId = mintTermId();
  await logs.identityStore.append({type: "term-created", termId, writtenForm, topicIds: [topicId]});
  await logs.identityStore.append({type: "term-in-topic-asserted", termId, topicId});
  return termId;
}

function refusesWithMessage(code: string, message: RegExp): (error: unknown) => boolean {
  return (error) => {
    assert.ok(rejectsWith(code, null)(error));
    assert.match((error as KnowledgeRecorderError).message, message);
    return true;
  };
}

const named = (name: string, fields: Record<string, unknown> = {}): RecordedSubject =>
  ({kind: "topic", topic: {name, ...fields}});

void test("an unmatched topic name that terms hold is refused with each topic that holds it, writing nothing", async () => {
  const logs = await createLogs();
  const raftId = await seedTopic(logs, "Raft", [], null);
  const storageId = await seedTopic(logs, "Storage", [], null);
  await seedTerm(logs, "Lease", raftId);
  await seedTerm(logs, "lease", raftId);
  await seedTerm(logs, "lease", storageId);
  const before = await logs.read();
  const hint = /lease is a term in topics Raft, Storage; nothing was written/u;

  await assert.rejects(
    () => recordKnowledgeStatement(logs.dependencies, statement({subject: named("lease")})),
    refusesWithMessage("new-topic-unconfirmed", hint),
  );
  await assert.rejects(
    () => recordKnowledgeStatement(logs.dependencies, statement({subject: named("lease"), event: "level-lowered", level: "new"})),
    refusesWithMessage("unknown-topic", hint),
  );
  assert.deepEqual(await logs.read(), before);
});

void test("a confirmed topic is created under a name only terms hold and is then found by that name", async () => {
  const logs = await createLogs();
  await seedTerm(logs, "lease", await seedTopic(logs, "Raft", [], null));
  await seedTerm(logs, "lease", await seedTopic(logs, "Storage", [], null));

  const created = await recordKnowledgeStatement(logs.dependencies, statement({subject: named("Lease", {newTopicConfirmed: true})}));
  const found = await recordKnowledgeStatement(logs.dependencies, statement({subject: named("lease")}));

  assert.deepEqual([found.topicId, found.alreadyRecorded], [created.topicId, true]);
  const topics = lines((await logs.read()).identity).filter((event) => event.type === "topic-created");
  assert.equal(topics.length, 3);
});

void test("a term that has its topic's own name does not stop a re-submission by that name", async () => {
  const logs = await createLogs();
  const answer = statement({
    subject: {kind: "term-in-topic", topic: {name: "Raft", newTopicConfirmed: true}, writtenForm: "Raft"},
    event: "answered-question",
    level: "encountered",
    placementFloor: false,
  });
  const first = await recordKnowledgeStatement(logs.dependencies, answer);
  const before = await logs.read();

  const second = await recordKnowledgeStatement(logs.dependencies, answer);

  assert.deepEqual([second.sourceId, second.alreadyRecorded], [first.sourceId, true]);
  assert.deepEqual(await logs.read(), before);
});

void test("a term does not block a topic matched by one of its other names", async () => {
  const logs = await createLogs();
  const consensusId = await seedTopic(logs, "Consensus", ["quorum"], null);
  await seedTerm(logs, "quorum", consensusId);

  const recorded = await recordKnowledgeStatement(logs.dependencies, statement({subject: named("Quorum")}));

  assert.equal(recorded.topicId, consensusId);
});

void test("a topic id does not settle a name that two topics hold", async () => {
  const logs = await createLogs();
  const raftId = await seedTopic(logs, "Raft", [], null);
  await seedSharedName(logs, "Replicated logs", ["raft"]);

  await assert.rejects(
    () => recordKnowledgeStatement(logs.dependencies, statement({subject: named("Raft", {topicId: raftId})})),
    refusesWithMessage("ambiguous-topic", /Raft names more than one topic/u),
  );
});

void test("a name only a term holds records against a known topic id or slug, and an unknown slug still needs confirmation", async () => {
  const logs = await createLogs();
  const raftId = await seedTopic(logs, "Raft", [], "distributed-systems");
  await seedTerm(logs, "lease", raftId);

  const byId = await recordKnowledgeStatement(logs.dependencies, statement({subject: named("lease", {topicId: raftId})}));
  const bySlug = await recordKnowledgeStatement(logs.dependencies, statement({
    subject: named("lease", {corpusSlug: "distributed-systems"}),
    evidence: "Said by slug.",
  }));

  assert.deepEqual([byId.topicId, bySlug.topicId], [raftId, raftId]);
  await assert.rejects(
    () => recordKnowledgeStatement(logs.dependencies, statement({subject: named("lease", {corpusSlug: "leases"})})),
    refusesWithMessage("new-topic-unconfirmed", /lease is a term in topic Raft/u),
  );
});

void test("a name whose only term is tombstoned takes the ordinary create path with no term hint", async () => {
  const logs = await createLogs();
  const raftId = await seedTopic(logs, "Raft", [], null);
  const termId = await seedTerm(logs, "lease", raftId);
  await logs.identityStore.append({type: "term-in-topic-tombstoned", termId, topicId: raftId});

  await assert.rejects(
    () => recordKnowledgeStatement(logs.dependencies, statement({subject: named("lease")})),
    refusesWithMessage("new-topic-unconfirmed", /new topic lease; nothing was written$/u),
  );
  const created = await recordKnowledgeStatement(logs.dependencies, statement({subject: named("lease", {newTopicConfirmed: true})}));
  assert.notEqual(created.topicId, raftId);
});

void test("a new name is stored as written and records later statements against its topic", async () => {
  const logs = await createLogs();
  const topicId = await seedTopic(logs, "Raft", [], null);

  const named = await recordTopicName(logs.dependencies, topicId, "Raft Consensus");
  const recorded = await recordKnowledgeStatement(logs.dependencies, statement({subject: {kind: "topic", topic: {name: "raft consensus"}}}));

  assert.deepEqual([named, recorded.topicId], [{topicId, alreadyRecorded: false}, topicId]);
  assert.deepEqual(lines((await logs.read()).identity).at(-1), {type: "topic-named", topicId, surfaceForm: "Raft Consensus"});
});

void test("a name the topic already holds is synced, reported as recorded and not appended", async (context) => {
  const logs = await createLogs();
  const topicId = await seedTopic(logs, "Raft", ["Raft consensus"], null);
  const before = await logs.read();

  for (const held of ["RAFT", "raft  consensus"]) {
    await context.test(held, async () => {
      let syncs = 0;
      const identityStore: IdentityStore = {
        load: () => logs.identityStore.load(),
        append: (event) => logs.identityStore.append(event),
        sync: async () => {
          syncs += 1;
          await logs.identityStore.sync();
        },
      };

      const named = await recordTopicName({identityStore}, topicId, held);

      assert.deepEqual([named, syncs, await logs.read()], [{topicId, alreadyRecorded: true}, 1, before]);
    });
  }
});

void test("a held name whose line cannot be synced returns delivery-unconfirmed", async () => {
  const logs = await createLogs();
  const topicId = await seedTopic(logs, "Raft", [], null);
  const identityStore: IdentityStore = {
    load: () => logs.identityStore.load(),
    append: (event) => logs.identityStore.append(event),
    sync: diskError,
  };

  await assert.rejects(() => recordTopicName({identityStore}, topicId, "Raft"), rejectsWith("delivery-unconfirmed", topicId));
});

void test("a failed name write reports whether the line landed", async (context) => {
  const logs = await createLogs();
  const topicId = await seedTopic(logs, "Raft", [], null);
  const real = logs.identityStore;
  const failures: readonly {readonly name: string; readonly append: IdentityStore["append"]; readonly code: string}[] = [
    {name: "nothing written", append: diskError, code: "knowledge-append-failed"},
    {name: "written before the failure", append: (event) => real.append(event).then(diskError), code: "delivery-unconfirmed"},
  ];

  for (const failure of failures) {
    await context.test(failure.name, async () => {
      const identityStore: IdentityStore = {load: () => real.load(), sync: () => real.sync(), append: failure.append};

      await assert.rejects(() => recordTopicName({identityStore}, topicId, "Consensus"), rejectsWith(failure.code, topicId));
    });
  }
});

void test("a name another topic holds is refused with that topic, on naming and on creation", async (context) => {
  const logs = await createLogs();
  const raftId = await seedTopic(logs, "Raft", [], null);
  const gossipId = await seedTopic(logs, "Gossip", [], null);
  const before = await logs.read();
  const creation: RecordedSubject = {kind: "topic", topic: {name: "Paxos", surfaceForms: ["raft"], newTopicConfirmed: true}};
  const attempts: readonly {readonly name: string; readonly write: () => Promise<unknown>}[] = [
    {name: "naming", write: () => recordTopicName(logs.dependencies, gossipId, "raft")},
    {name: "creating a topic", write: () => recordKnowledgeStatement(logs.dependencies, statement({subject: creation}))},
    {
      name: "creating a topic for a term",
      write: () => recordKnowledgeStatement(logs.dependencies, statement({subject: {...creation, kind: "term-in-topic", writtenForm: "Ballot"}})),
    },
  ];

  for (const attempt of attempts) {
    await context.test(attempt.name, async () => {
      await assert.rejects(attempt.write, (error: unknown) => {
        rejectsWith("topic-name-held", raftId)(error);
        assert.match((error as Error).message, /topic Raft \(/u);
        return true;
      });
      assert.deepEqual(await logs.read(), before);
    });
  }
});

const raft = {name: "Raft", corpusSlug: "raft", surfaceForms: ["Raft consensus"]};

void test("a confirmed new topic is created without a level and a repeat returns it", async () => {
  const logs = await createLogs();

  const created = await recordNewTopic(logs.dependencies, raft);
  const after = await logs.read();
  const repeated = await recordNewTopic(logs.dependencies, {...raft, name: "RAFT"});

  assert.deepEqual([created.alreadyRecorded, repeated], [false, {topicId: created.topicId, alreadyRecorded: true}]);
  assert.deepEqual([await logs.read(), after.calibration, after.observations], [after, "", ""]);
});

void test("a creation that matches only part of a topic is refused", async (context) => {
  const logs = await createLogs();
  const {topicId} = await recordNewTopic(logs.dependencies, raft);
  const before = await logs.read();
  const partial = [
    {name: "another name it lacks", topic: {...raft, surfaceForms: ["Paxos"]}, code: "topic-name-held"},
    {name: "no slug", topic: {...raft, corpusSlug: null}, code: "topic-name-held"},
    {name: "the slug without the name", topic: {...raft, name: "Paxos"}, code: "conflicting-topic-identity"},
    {name: "an other name it holds", topic: {name: "Paxos", corpusSlug: null, surfaceForms: ["raft"]}, code: "topic-name-held"},
  ];

  for (const attempt of partial) {
    await context.test(attempt.name, async () => {
      await assert.rejects(() => recordNewTopic(logs.dependencies, attempt.topic), rejectsWith(attempt.code, topicId));
      assert.deepEqual(await logs.read(), before);
    });
  }
});

// Only an older log holds two topics with one name, so it is written directly.
void test("a creation never converges on a name two topics share", async () => {
  const logs = await createLogs();
  const [firstId, secondId] = [mintTopicId(), mintTopicId()];
  for (const [topicId, corpusSlug] of [[firstId, "raft"], [secondId, null]] as const) {
    await appendFile(logs.identityPath, `${JSON.stringify({type: "topic-created", topicId, displayName: "Raft", surfaceForms: [], corpusSlug})}\n`);
  }
  const before = await logs.read();

  await assert.rejects(() => recordNewTopic(logs.dependencies, {...raft, surfaceForms: []}), rejectsWith("topic-name-held", firstId));
  assert.deepEqual(await logs.read(), before);
});

void test("a failed topic creation names no topic unless its line landed", async () => {
  const logs = await createLogs();
  const real = logs.identityStore;
  const failing = (append: IdentityStore["append"]) => ({
    identityStore: {load: () => real.load(), sync: () => real.sync(), append}, mintTopicId,
  });

  await assert.rejects(() => recordNewTopic(failing(diskError), raft), rejectsWith("knowledge-append-failed", null));
  await assert.rejects(() => recordNewTopic(failing((event) => real.append(event).then(diskError)), raft), (error: unknown) => {
    assert.ok(error instanceof KnowledgeRecorderError);
    assert.deepEqual([error.code, error.topicId !== null], ["delivery-unconfirmed", true]);
    return true;
  });
});

void test("a statement with names the matched topic lacks is refused", async (context) => {
  const logs = await createLogs();
  const {topicId} = await recordNewTopic(logs.dependencies, raft);
  const before = await logs.read();
  const subjects: readonly {readonly name: string; readonly subject: RecordedSubject}[] = [
    {name: "a name beside the slug", subject: {kind: "topic", topic: {name: "Paxos", corpusSlug: "raft"}}},
    {name: "another name beside the id", subject: {kind: "topic", topic: {topicId, surfaceForms: ["Paxos"]}}},
  ];

  for (const {name, subject} of subjects) {
    await context.test(name, async () => {
      await assert.rejects(() => recordKnowledgeStatement(logs.dependencies, statement({subject})), (error: unknown) => {
        rejectsWith("topic-name-not-held", topicId)(error);
        assert.match((error as Error).message, /add it with knowledge_name_topic, or leave it out/u);
        return true;
      });
      assert.deepEqual(await logs.read(), before);
    });
  }
});

void test("naming refuses an unknown topic, an invalid name, and a log it cannot load or read back", async (context) => {
  const logs = await createLogs();
  const topicId = await seedTopic(logs, "Raft", [], null);
  const real = logs.identityStore;

  await context.test("an unknown topic", async () => {
    await assert.rejects(() => recordTopicName(logs.dependencies, mintTopicId(), "Consensus"), rejectsWith("unknown-topic", null));
  });
  await context.test("an invalid name", async () => {
    await assert.rejects(() => recordTopicName(logs.dependencies, topicId, "  "), rejectsWith("invalid-statement", topicId));
  });
  await context.test("a log that cannot be loaded", async () => {
    const identityStore: IdentityStore = {load: diskError, append: (event) => real.append(event), sync: () => real.sync()};
    await assert.rejects(() => recordTopicName({identityStore}, topicId, "Consensus"), rejectsWith("knowledge-log-unreadable", null));
  });
  await context.test("an append whose readback fails", async () => {
    let loads = 0;
    const identityStore: IdentityStore = {
      load: () => loads++ === 0 ? real.load() : diskError(),
      append: diskError,
      sync: () => real.sync(),
    };
    await assert.rejects(() => recordTopicName({identityStore}, topicId, "Consensus"), rejectsWith("delivery-unconfirmed", topicId));
  });
});
