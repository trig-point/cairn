import assert from "node:assert/strict";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";

import {
  ContractValidationError,
  foldIdentityEvents,
  foldObservationEvents,
  JsonLinesIdentityStore,
  JsonLinesObservationStore,
  MAX_OBSERVATION_EVENT_BYTES,
  mintSourceId,
  mintTermId,
  mintTopicId,
  ObservationDerivedFieldError,
  ObservationEmptyBatchError,
  ObservationEventTooLargeError,
  ObservationStoreAppendError,
  ObservationStoreCorruptionError,
  ObservationStoreReadError,
  parseObservationEvent,
  planIdentityEvents,
  SOURCE_RELIABILITY_WEIGHTS,
  TopicUncalibratedError,
  UnsupportedObservationCombinationError,
  validateObservationAppend,
  type CalibrationState,
  type IdentityState,
  type Observation,
  type ObservationClaim,
  type ObservationEvent,
  type SourceId,
  type TermId,
  type TopicId,
} from "../src/index.ts";
import {SUBJECT_LEVEL_ORDER} from "../src/observation-store.ts";

const uncalibrated: CalibrationState = new Map();

function calibratedControl(topicId: TopicId): CalibrationState {
  return new Map([[topicId, {exit: "attested", at: "2026-08-25T09:00:00.000Z"}]]);
}

const temporaryDirectories: string[] = [];

void test.after(async () => {
  for (const temporaryDirectory of temporaryDirectories) {
    await rm(temporaryDirectory, {recursive: true, force: true});
  }
});

interface IdentityFixture {
  readonly state: IdentityState;
  readonly topicId: TopicId;
  readonly termId: TermId;
}

function createIdentityFixture(activeMembership = true): IdentityFixture {
  const topicId = mintTopicId();
  const termId = mintTermId();
  const events = [
    {
      type: "topic-created" as const,
      topicId,
      displayName: "Distributed systems",
      surfaceForms: [],
      corpusSlug: null,
    },
    {
      type: "term-created" as const,
      termId,
      writtenForm: "quorum",
      topicIds: [topicId],
    },
  ];
  const membershipEvents = activeMembership
    ? [{type: "term-in-topic-asserted" as const, termId, topicId}]
    : [];
  return {state: foldIdentityEvents([...events, ...membershipEvents]), topicId, termId};
}

function topicClaim(topicId: TopicId, overrides: Partial<Record<string, unknown>> = {}): ObservationClaim {
  return {
    subject: {kind: "topic", topicId},
    axis: "follow",
    observedLevel: "encountered",
    event: "answered-question",
    evidence: "Answered the question and explained the tradeoff.",
    sourceKind: "live",
    date: "2026-08-25",
    context: {kind: "conversation-session", reference: "session 2026-08-25 morning"},
    ...overrides,
  };
}

function termFamiliarityClaim(fixture: IdentityFixture): ObservationClaim {
  return {
    subject: {kind: "term-in-topic", termId: fixture.termId, topicId: fixture.topicId},
    axis: "follow",
    observedLevel: "unknown",
    event: "asked-term-meaning",
    evidence: "Asked what quorum meant in this topic.",
    sourceKind: "live",
    date: "2026-08-25",
    context: {kind: "conversation-session", reference: "session 2026-08-25 morning"},
  };
}

async function createStore(sourceIdFactory?: () => SourceId): Promise<{
  readonly filePath: string;
  readonly store: JsonLinesObservationStore;
}> {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-observation-store-"));
  temporaryDirectories.push(temporaryDirectory);
  const filePath = join(temporaryDirectory, "observations.jsonl");
  return {
    filePath,
    store: sourceIdFactory === undefined
      ? new JsonLinesObservationStore(filePath)
      : new JsonLinesObservationStore(filePath, sourceIdFactory),
  };
}

function assertValidationCode(action: () => unknown, expectedCode: string): void {
  assert.throws(action, (error: unknown) => {
    return error instanceof ContractValidationError
      && error.issues.some((issue) => issue.code === expectedCode);
  });
}

async function assertRejectsValidationCode(
  action: () => Promise<unknown>,
  expectedCode: string,
): Promise<void> {
  await assert.rejects(action, (error: unknown) => {
    return error instanceof ContractValidationError
      && error.issues.some((issue) => issue.code === expectedCode);
  });
}

void test("the subject level order table holds exactly the hand-listed levels and ranks", () => {
  const expectedOrder = {new: 0, encountered: 1, follows: 2, fluent: 3};

  assert.deepEqual(Object.keys(SUBJECT_LEVEL_ORDER).sort(), Object.keys(expectedOrder).sort());
  assert.deepEqual(SUBJECT_LEVEL_ORDER, expectedOrder);
});

void test("stamps one source id, reliability rank, and calibration flag across a batch", async () => {
  const fixture = createIdentityFixture();
  const fixedSourceId = mintSourceId();
  let mintCount = 0;
  const {filePath, store} = await createStore(() => {
    mintCount += 1;
    return fixedSourceId;
  });

  const returnedSourceId = await store.append(
    [topicClaim(fixture.topicId), termFamiliarityClaim(fixture)],
    fixture.state,
    uncalibrated,
  );
  const state = await store.load();
  const contents = await readFile(filePath, "utf8");

  assert.equal(returnedSourceId, fixedSourceId);
  assert.equal(mintCount, 1);
  assert.equal(state.observations.length, 2);
  assert.equal(Object.isFrozen(state.observations), true);
  assert.equal(Object.isFrozen(state.observations[0]), true);
  assert.equal(Object.isFrozen(state.observations[0]?.subject), true);
  assert.deepEqual(state.observations.map((observation) => observation.sourceId), [
    fixedSourceId,
    fixedSourceId,
  ]);
  assert.deepEqual(state.observations.map((observation) => observation.reliabilityWeight), [4, 4]);
  assert.deepEqual(state.observations.map((observation) => observation.calibrationEra), [true, true]);
  assert.equal(contents.split("\n").filter(Boolean).length, 2);
});

void test("handles a single claim through the same batch operation", async () => {
  const fixture = createIdentityFixture();
  const {store} = await createStore();

  const sourceId = await store.append([topicClaim(fixture.topicId)], fixture.state, uncalibrated);
  const state = await store.load();

  assert.equal(state.observations.length, 1);
  assert.equal(state.observations[0]?.sourceId, sourceId);
});

void test("rejects direct mutation of a loaded observation", async () => {
  const fixture = createIdentityFixture();
  const {store} = await createStore();
  await store.append([topicClaim(fixture.topicId)], fixture.state, uncalibrated);
  const state = await store.load();
  const observation = state.observations[0];

  assert.ok(observation);
  assert.equal(Reflect.set(observation, "evidence", "Rewritten evidence."), false);
  assert.equal(observation.evidence, "Answered the question and explained the tradeoff.");
});

void test("rejects an empty batch before minting a source id", async () => {
  const fixture = createIdentityFixture();
  let mintCount = 0;
  const {filePath, store} = await createStore(() => {
    mintCount += 1;
    return mintSourceId();
  });

  await assert.rejects(() => store.append([], fixture.state, uncalibrated), ObservationEmptyBatchError);
  assert.equal(mintCount, 0);
  await assert.rejects(() => readFile(filePath), {code: "ENOENT"});
});

for (const derivedField of ["sourceId", "reliabilityWeight", "calibrationEra"] as const) {
  void test(`append rejects caller-supplied ${derivedField} before writing`, async () => {
    const fixture = createIdentityFixture();
    const {filePath, store} = await createStore();
    const claim = topicClaim(fixture.topicId, {[derivedField]: "caller-value"});
    await assert.rejects(
      () => store.append([claim], fixture.state, uncalibrated),
      (error: unknown) => error instanceof ObservationDerivedFieldError
        && error.field === derivedField,
    );
    await assert.rejects(() => readFile(filePath), {code: "ENOENT"});
  });
}

void test("append rejects assistant judgment at runtime", async () => {
  const fixture = createIdentityFixture();
  const {filePath, store} = await createStore();

  await assertRejectsValidationCode(
    () => store.append([topicClaim(fixture.topicId, {event: "assistant-judgment"})], fixture.state, uncalibrated),
    "assistant-judgment-not-observable",
  );
  await assert.rejects(() => readFile(filePath), {code: "ENOENT"});
});

void test("append rejects unknown observable events at runtime", async () => {
  const fixture = createIdentityFixture();
  const {filePath, store} = await createStore();

  await assertRejectsValidationCode(
    () => store.append([topicClaim(fixture.topicId, {event: "watched-explanation"})], fixture.state, uncalibrated),
    "unknown-observable-event",
  );
  await assert.rejects(() => readFile(filePath), {code: "ENOENT"});
});

void test("append rejects unsupported source and event pairs", async () => {
  const fixture = createIdentityFixture();
  const {filePath, store} = await createStore();

  await assert.rejects(
    () => store.append([
      topicClaim(fixture.topicId, {sourceKind: "authored-artifact"}),
    ], fixture.state, uncalibrated),
    UnsupportedObservationCombinationError,
  );
  await assert.rejects(() => readFile(filePath), {code: "ENOENT"});
});

const uncalibratedRefusals = [
  {name: "an attestation at follows", event: "attested", levels: ["follows"]},
  {name: "an attestation at fluent", event: "attested", levels: ["fluent"]},
  {name: "a mixed batch holding an attestation", event: "attested", levels: [null, "follows"]},
  {name: "a lowering", event: "level-lowered", levels: ["encountered"]},
] as const;
const uncalibratedCodes = {
  attested: "attestation-topic-uncalibrated",
  "level-lowered": "lowering-topic-uncalibrated",
} as const;

for (const batch of uncalibratedRefusals) {
  void test(`append refuses ${batch.name} on an uncalibrated topic before minting or writing`, async () => {
    const fixture = createIdentityFixture();
    let mintCount = 0;
    const {filePath, store} = await createStore(() => {
      mintCount += 1;
      return mintSourceId();
    });
    const claims = batch.levels.map((level) => level === null
      ? topicClaim(fixture.topicId)
      : topicClaim(fixture.topicId, {event: batch.event, sourceKind: "self-report", observedLevel: level}));

    await assert.rejects(
      () => store.append(claims, fixture.state, uncalibrated),
      (error: unknown) => error instanceof TopicUncalibratedError
        && error.code === uncalibratedCodes[batch.event]
        && error.topicId === fixture.topicId
        && error.claimIndex === batch.levels.length - 1,
    );
    assert.equal(mintCount, 0);
    await assert.rejects(() => readFile(filePath), {code: "ENOENT"});
  });
}

void test("append refuses an attestation before reading a corrupt log", async () => {
  const fixture = createIdentityFixture();
  let mintCount = 0;
  const {filePath, store} = await createStore(() => {
    mintCount += 1;
    return mintSourceId();
  });
  await writeFile(filePath, "not json\n", "utf8");

  await assert.rejects(
    () => store.append([
      topicClaim(fixture.topicId, {event: "attested", sourceKind: "self-report", observedLevel: "follows"}),
    ], fixture.state, uncalibrated),
    (error: unknown) => error instanceof TopicUncalibratedError && error.claimIndex === 0,
  );
  assert.equal(mintCount, 0);
  assert.equal(await readFile(filePath, "utf8"), "not json\n");
});

void test("append derives each claim's era from the control for its own topic", async () => {
  const calibratedFixture = createIdentityFixture();
  const otherTopicId = mintTopicId();
  const identityState = planIdentityEvents(calibratedFixture.state, [{
    type: "topic-created",
    topicId: otherTopicId,
    displayName: "Compilers",
    surfaceForms: [],
    corpusSlug: null,
  }]);
  const {store} = await createStore();

  await store.append([
    topicClaim(calibratedFixture.topicId, {event: "attested", sourceKind: "self-report", observedLevel: "fluent"}),
    topicClaim(otherTopicId),
  ], identityState, calibratedControl(calibratedFixture.topicId));
  const observations = (await store.load()).observations;

  assert.deepEqual(observations.map((observation) => observation.calibrationEra), [false, true]);
  assert.deepEqual(observations.map((observation) => observation.observedLevel), ["fluent", "encountered"]);
});

void test("append takes a term-in-topic claim's era from its topic's control", async () => {
  const fixture = createIdentityFixture();
  const {filePath, store} = await createStore();
  const termAttestation = {
    ...termFamiliarityClaim(fixture),
    event: "attested",
    sourceKind: "self-report",
    observedLevel: "fluent",
  } as ObservationClaim;

  await assert.rejects(
    () => store.append([termAttestation], fixture.state, uncalibrated),
    (error: unknown) => error instanceof TopicUncalibratedError
      && error.code === "attestation-topic-uncalibrated"
      && error.topicId === fixture.topicId,
  );
  await assert.rejects(() => readFile(filePath), {code: "ENOENT"});
  await store.append([termAttestation, termFamiliarityClaim(fixture)], fixture.state, calibratedControl(fixture.topicId));
  assert.deepEqual((await store.load()).observations.map((observation) => observation.calibrationEra), [false, false]);
});

void test("validateObservationAppend refuses what append refuses and accepts a valid claim", () => {
  const fixture = createIdentityFixture();
  const attestation = topicClaim(fixture.topicId, {event: "attested", sourceKind: "self-report", observedLevel: "fluent"});

  assert.throws(
    () => validateObservationAppend([attestation], fixture.state, uncalibrated),
    (error: unknown) => error instanceof TopicUncalibratedError && error.code === "attestation-topic-uncalibrated",
  );
  assert.equal(validateObservationAppend([attestation], fixture.state, calibratedControl(fixture.topicId)), undefined);
});

void test("append applies the era-true fluent cap only after deriving the era", async () => {
  const fixture = createIdentityFixture();
  const {filePath, store} = await createStore();
  const authorship = topicClaim(fixture.topicId, {
    event: "authored-artifact",
    sourceKind: "authored-artifact",
    observedLevel: "fluent",
  });

  await assertRejectsValidationCode(
    () => store.append([authorship], fixture.state, uncalibrated),
    "observed-level-exceeds-event-cap",
  );
  await assert.rejects(() => readFile(filePath), {code: "ENOENT"});
  await store.append([authorship], fixture.state, calibratedControl(fixture.topicId));
  assert.equal((await store.load()).observations[0]?.calibrationEra, false);
});

void test("append caps a lowering at follows on a calibrated topic", async () => {
  const fixture = createIdentityFixture();
  const {store} = await createStore();
  const lowering = (observedLevel: string) => topicClaim(fixture.topicId, {
    event: "level-lowered",
    sourceKind: "self-report",
    observedLevel,
  });

  await assertRejectsValidationCode(
    () => store.append([lowering("fluent")], fixture.state, calibratedControl(fixture.topicId)),
    "observed-level-exceeds-event-cap",
  );
  await store.append([lowering("follows")], fixture.state, calibratedControl(fixture.topicId));
  assert.equal((await store.load()).observations[0]?.reliabilityWeight, 2);
});

for (const event of ["unprompted-reasoning", "prompted-elaboration"]) {
  void test(`append and load round trip ${event} with its context`, async () => {
    const fixture = createIdentityFixture();
    const {store} = await createStore();
    const context = {kind: "pull-request", reference: "trig-point/cairn#42"};

    await store.append(
      [topicClaim(fixture.topicId, {event, observedLevel: "follows", context})],
      fixture.state,
      uncalibrated,
    );
    const loaded = (await store.load()).observations[0];

    assert.equal(loaded?.event, event);
    assert.equal(loaded?.calibrationEra, true);
    assert.deepEqual(loaded?.context, context);
    assert.equal(Object.isFrozen(loaded?.context), true);
  });
}

void test("load accepts a stored post-calibration attestation at fluent with weight 2", async () => {
  const fixture = createIdentityFixture();
  const {filePath, store} = await createStore();
  const storedEvent = {
    type: "observation-appended",
    observation: {
      ...topicClaim(fixture.topicId, {event: "attested", sourceKind: "self-report", observedLevel: "fluent"}),
      sourceId: mintSourceId(),
      reliabilityWeight: 2,
      calibrationEra: false,
    },
  };
  await writeFile(filePath, `${JSON.stringify(storedEvent)}\n`, "utf8");

  assert.deepEqual((await store.load()).observations, [storedEvent.observation]);
});

void test("load refuses a stored record without context as corruption", async () => {
  const fixture = createIdentityFixture();
  const {filePath, store} = await createStore();
  const storedObservation: Record<string, unknown> = {
    ...topicClaim(fixture.topicId),
    sourceId: mintSourceId(),
    reliabilityWeight: SOURCE_RELIABILITY_WEIGHTS.live,
    calibrationEra: true,
  };
  delete storedObservation.context;
  const storedEvent = {type: "observation-appended", observation: storedObservation};
  await writeFile(filePath, `${JSON.stringify(storedEvent)}\n`, "utf8");

  assert.equal(Object.keys(storedObservation).length, 10);
  await assert.rejects(() => store.load(), (error: unknown) => {
    if (!(error instanceof ObservationStoreCorruptionError)) return false;
    if (!(error.cause instanceof ContractValidationError)) return false;
    return error.cause.issues.some((issue) => issue.code === "missing-event-field" && issue.field === "context");
  });
});

void test("rejects an unknown topic subject against the supplied identity state", async () => {
  const fixture = createIdentityFixture();
  const {filePath, store} = await createStore();

  await assertRejectsValidationCode(
    () => store.append([topicClaim(mintTopicId())], fixture.state, uncalibrated),
    "unknown-topic",
  );
  await assert.rejects(() => readFile(filePath), {code: "ENOENT"});
});

void test("rejects an inactive term subject against the supplied identity state", async () => {
  const inactiveFixture = createIdentityFixture(false);
  const {filePath, store} = await createStore();

  await assertRejectsValidationCode(
    () => store.append([termFamiliarityClaim(inactiveFixture)], inactiveFixture.state, uncalibrated),
    "inactive-term-in-topic",
  );
  await assert.rejects(() => readFile(filePath), {code: "ENOENT"});
});

void test("accepts an active term subject from the supplied identity state", async () => {
  const fixture = createIdentityFixture();
  const {filePath, store} = await createStore();

  await store.append([termFamiliarityClaim(fixture)], fixture.state, uncalibrated);
  assert.equal((await readFile(filePath, "utf8")).split("\n").filter(Boolean).length, 1);
});

void test("rejects oversized events before writing and accepts the byte-cap boundary", async () => {
  const fixture = createIdentityFixture();
  const fixedSourceId = mintSourceId();
  const baseClaim = topicClaim(fixture.topicId, {evidence: ""});
  const baseEvent: ObservationEvent = {
    type: "observation-appended",
    observation: {
      ...baseClaim,
      sourceId: fixedSourceId,
      reliabilityWeight: SOURCE_RELIABILITY_WEIGHTS.live,
      calibrationEra: true,
    } as Observation,
  };
  const fixedBytes = Buffer.byteLength(JSON.stringify(baseEvent), "utf8") + 1;
  const exactEvidence = "a".repeat(MAX_OBSERVATION_EVENT_BYTES - fixedBytes);
  const exactStore = await createStore(() => fixedSourceId);

  await exactStore.store.append(
    [topicClaim(fixture.topicId, {evidence: exactEvidence})],
    fixture.state,
    uncalibrated,
  );
  assert.equal((await readFile(exactStore.filePath)).byteLength, MAX_OBSERVATION_EVENT_BYTES);

  const oversizedStore = await createStore(() => fixedSourceId);
  await assert.rejects(
    () => oversizedStore.store.append(
      [topicClaim(fixture.topicId, {evidence: `${exactEvidence}a`})],
      fixture.state,
      uncalibrated,
    ),
    ObservationEventTooLargeError,
  );
  await assert.rejects(() => readFile(oversizedStore.filePath), {code: "ENOENT"});
});

void test("tombstones a whole existing source while retaining its observations", async () => {
  const fixture = createIdentityFixture();
  const {store} = await createStore();
  const sourceId = await store.append(
    [topicClaim(fixture.topicId), termFamiliarityClaim(fixture)],
    fixture.state,
    uncalibrated,
  );

  await store.tombstoneSource(sourceId, "The source artifact was attributed incorrectly.");
  const state = await store.load();

  assert.equal(state.observations.length, 2);
  assert.deepEqual(state.tombstones, [{
    type: "source-tombstoned",
    sourceId,
    reason: "The source artifact was attributed incorrectly.",
  }]);
});

for (const forbiddenField of ["subject", "observedLevel", "observationIds"]) {
  void test(`rejects tombstones carrying selective field ${forbiddenField}`, () => {
    const sourceId = mintSourceId();
    assertValidationCode(
      () => parseObservationEvent({
        type: "source-tombstoned",
        sourceId,
        reason: "Retracted.",
        [forbiddenField]: [],
      }),
      "unknown-event-field",
    );
  });
}

void test("rejects tombstones for absent sources", async () => {
  const sourceId = mintSourceId();
  const {filePath, store} = await createStore();
  await assertRejectsValidationCode(
    () => store.tombstoneSource(sourceId, "No matching source."),
    "unknown-source-id",
  );
  await assert.rejects(() => readFile(filePath), {code: "ENOENT"});
});

void test("rejects mutation event kinds with an append-only error", () => {
  assert.throws(
    () => parseObservationEvent({type: "observation-updated"}),
    (error: unknown) => error instanceof ContractValidationError
      && error.message.includes("append-only")
      && error.issues.some((issue) => issue.code === "unknown-event-type"),
  );
  assertValidationCode(
    () => parseObservationEvent({type: "observation-deleted"}),
    "unknown-event-type",
  );
});

void test("folds later contradictory observations without rewriting earlier records", () => {
  const fixture = createIdentityFixture();
  const firstSourceId = mintSourceId();
  const secondSourceId = mintSourceId();
  const firstObservation = {
    ...topicClaim(fixture.topicId),
    sourceId: firstSourceId,
    reliabilityWeight: SOURCE_RELIABILITY_WEIGHTS.live,
    calibrationEra: true,
  } as Observation;
  const secondObservation = {
    ...topicClaim(fixture.topicId, {observedLevel: "new", date: "2026-08-26"}),
    sourceId: secondSourceId,
    reliabilityWeight: SOURCE_RELIABILITY_WEIGHTS.live,
    calibrationEra: true,
  } as Observation;
  const state = foldObservationEvents([
    {type: "observation-appended", observation: firstObservation},
    {type: "observation-appended", observation: secondObservation},
  ]);

  assert.deepEqual(state.observations, [firstObservation, secondObservation]);
  assert.equal(state.observations[0]?.observedLevel, "encountered");
  assert.equal(state.observations[1]?.observedLevel, "new");
});

void test("loads historical observations after identity tombstones their term subject", async () => {
  const fixture = createIdentityFixture();
  const {store} = await createStore();
  await store.append([termFamiliarityClaim(fixture)], fixture.state, uncalibrated);
  const tombstonedIdentityState = foldIdentityEvents([
    {
      type: "topic-created",
      topicId: fixture.topicId,
      displayName: "Distributed systems",
      surfaceForms: [],
      corpusSlug: null,
    },
    {
      type: "term-created",
      termId: fixture.termId,
      writtenForm: "quorum",
      topicIds: [fixture.topicId],
    },
    {
      type: "term-in-topic-tombstoned",
      termId: fixture.termId,
      topicId: fixture.topicId,
    },
  ]);

  assert.equal(tombstonedIdentityState.memberships.size, 1);
  assert.equal((await store.load()).observations.length, 1);
  await assertRejectsValidationCode(
    () => store.append([termFamiliarityClaim(fixture)], tombstonedIdentityState, uncalibrated),
    "inactive-term-in-topic",
  );
});

void test("applies record domain validation while loading", async () => {
  const fixture = createIdentityFixture();
  const {filePath, store} = await createStore();
  const invalidEvent = {
    type: "observation-appended",
    observation: {
      ...topicClaim(fixture.topicId, {event: "assistant-judgment"}),
      sourceId: mintSourceId(),
      reliabilityWeight: SOURCE_RELIABILITY_WEIGHTS.live,
      calibrationEra: true,
    },
  };
  await writeFile(filePath, `${JSON.stringify(invalidEvent)}\n`, "utf8");

  await assert.rejects(() => store.load(), (error: unknown) => {
    if (!(error instanceof ObservationStoreCorruptionError)) return false;
    if (!(error.cause instanceof ContractValidationError)) return false;
    return error.cause.issues.some((issue) => issue.code === "assistant-judgment-not-observable");
  });
});

void test("observation corruption does not block a separate identity store", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-separate-stores-"));
  temporaryDirectories.push(temporaryDirectory);
  const identityPath = join(temporaryDirectory, "identity.jsonl");
  const observationPath = join(temporaryDirectory, "observations.jsonl");
  const identityStore = new JsonLinesIdentityStore(identityPath);
  const observationStore = new JsonLinesObservationStore(observationPath);
  const topicId = mintTopicId();
  await identityStore.append({
    type: "topic-created",
    topicId,
    displayName: "Databases",
    surfaceForms: [],
    corpusSlug: null,
  });
  await writeFile(observationPath, "{malformed}\n", "utf8");

  await assert.rejects(() => observationStore.load(), ObservationStoreCorruptionError);
  assert.equal((await identityStore.load()).topics.has(topicId), true);
});

void test("loads an empty observation state when the log and its parent folders do not exist", async () => {
  const {filePath} = await createStore();
  const state = await new JsonLinesObservationStore(join(filePath, "..", "missing", "deeper", "observations.jsonl")).load();

  assert.equal(state.observations.length, 0);
  assert.equal(state.tombstones.length, 0);
});

void test("types read, corruption, and append failures without silent success", async () => {
  const first = await createStore();
  const directoryStore = new JsonLinesObservationStore(join(first.filePath, "child.jsonl"));
  await writeFile(first.filePath, "not a directory\n", "utf8");
  await assert.rejects(() => directoryStore.load(), ObservationStoreReadError);

  const second = await createStore();
  await writeFile(second.filePath, "{\"type\":\"observation-appended\"}", "utf8");
  await assert.rejects(() => second.store.load(), ObservationStoreCorruptionError);

  const fixture = createIdentityFixture();
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-observation-store-"));
  temporaryDirectories.push(temporaryDirectory);
  const missingPath = join(temporaryDirectory, "missing", "observations.jsonl");
  const missingStore = new JsonLinesObservationStore(missingPath);
  await assert.rejects(
    () => missingStore.append([topicClaim(fixture.topicId)], fixture.state, uncalibrated),
    ObservationStoreAppendError,
  );
  await assert.rejects(() => readFile(missingPath), {code: "ENOENT"});
});
