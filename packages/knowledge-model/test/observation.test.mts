import assert from "node:assert/strict";
import test from "node:test";

import {
  ContractValidationError,
  isSourceId,
  mintSourceId,
  mintTermId,
  mintTopicId,
  ObservationDerivedFieldError,
  parseObservation,
  parseObservationClaim,
  SOURCE_EVENT_RELIABILITY,
  SOURCE_RELIABILITY_WEIGHTS,
  UnsupportedObservationCombinationError,
  type ObservationClaim,
  type SourceId,
} from "../src/index.ts";

function topicClaim(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    subject: {kind: "topic", topicId: mintTopicId()},
    axis: "follow",
    observedLevel: "encountered",
    event: "answered-question",
    evidence: "Answered the placement question correctly.",
    sourceKind: "live",
    date: "2026-08-25",
    ...overrides,
  };
}

function persistedObservation(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    ...topicClaim(),
    sourceId: mintSourceId(),
    reliabilityWeight: SOURCE_RELIABILITY_WEIGHTS.live,
    calibrationEra: true,
    ...overrides,
  };
}

function assertValidationCode(action: () => unknown, expectedCode: string): void {
  assert.throws(action, (error: unknown) => {
    return error instanceof ContractValidationError
      && error.issues.some((issue) => issue.code === expectedCode);
  });
}

void test("mints opaque source ids that survive serialization", () => {
  const sourceId = mintSourceId();

  assert.equal(isSourceId(sourceId), true);
  assert.equal(isSourceId(JSON.parse(JSON.stringify(sourceId)) as unknown), true);
  assert.equal(isSourceId("source-one"), false);
});

void test("defines one total reliability table with five supported pairs", () => {
  const tableEntries = Object.values(SOURCE_EVENT_RELIABILITY)
    .flatMap((eventTable) => Object.values(eventTable));
  const supportedEntries = tableEntries.filter((entry) => entry.status === "supported");
  const unsupportedEntries = tableEntries.filter((entry) => entry.status === "unsupported");

  assert.equal(tableEntries.length, 16);
  assert.equal(supportedEntries.length, 5);
  assert.equal(unsupportedEntries.length, 11);
  assert.ok(SOURCE_RELIABILITY_WEIGHTS.live > SOURCE_RELIABILITY_WEIGHTS["authored-artifact"]);
  assert.ok(SOURCE_RELIABILITY_WEIGHTS["authored-artifact"] > SOURCE_RELIABILITY_WEIGHTS["self-report"]);
  assert.ok(SOURCE_RELIABILITY_WEIGHTS["self-report"] > SOURCE_RELIABILITY_WEIGHTS.mined);
});

for (const derivedField of ["sourceId", "reliabilityWeight", "calibrationEra"] as const) {
  void test(`rejects caller-supplied ${derivedField} by name`, () => {
    assert.throws(
      () => parseObservationClaim(topicClaim({[derivedField]: "caller-value"})),
      (error: unknown) => error instanceof ObservationDerivedFieldError
        && error.field === derivedField
        && error.message.includes(derivedField),
    );
  });
}

void test("rejects unknown observable events at runtime", () => {
  assertValidationCode(
    () => parseObservationClaim(topicClaim({event: "watched-explanation"})),
    "unknown-observable-event",
  );
});

void test("rejects assistant judgment by name at runtime", () => {
  assertValidationCode(
    () => parseObservationClaim(topicClaim({event: "assistant-judgment"})),
    "assistant-judgment-not-observable",
  );
});

void test("requires asked-term-meaning to name a term-in-topic subject", () => {
  const topicId = mintTopicId();

  assertValidationCode(
    () => parseObservationClaim(topicClaim({
      subject: {kind: "topic", topicId},
      event: "asked-term-meaning",
      observedLevel: "unknown",
    })),
    "term-event-requires-term-subject",
  );
});

void test("requires asked-term-meaning to record unknown familiarity", () => {
  const termId = mintTermId();
  const topicId = mintTopicId();
  const validClaim = topicClaim({
    subject: {kind: "term-in-topic", termId, topicId},
    event: "asked-term-meaning",
    observedLevel: "unknown",
  });

  assert.deepEqual(parseObservationClaim(validClaim), validClaim);
  assertValidationCode(
    () => parseObservationClaim({...validClaim, observedLevel: "known"}),
    "asked-term-meaning-requires-unknown",
  );
});

void test("caps answered questions at encountered", () => {
  assertValidationCode(
    () => parseObservationClaim(topicClaim({observedLevel: "follows"})),
    "observed-level-exceeds-event-cap",
  );
});

void test("caps corrections at follows", () => {
  assertValidationCode(
    () => parseObservationClaim(topicClaim({event: "corrected-model", observedLevel: "fluent"})),
    "observed-level-exceeds-event-cap",
  );
});

void test("prevents calibration-era authorship from minting fluent", () => {
  assertValidationCode(
    () => parseObservationClaim(topicClaim({event: "authored-artifact", observedLevel: "fluent"})),
    "observed-level-exceeds-event-cap",
  );
});

void test("allows non-calibration authorship to demonstrate fluent", () => {
  assert.equal(
    parseObservation(persistedObservation({
      event: "authored-artifact",
      sourceKind: "authored-artifact",
      observedLevel: "fluent",
      reliabilityWeight: SOURCE_RELIABILITY_WEIGHTS["authored-artifact"],
      calibrationEra: false,
    })).observedLevel,
    "fluent",
  );
});

void test("rejects unsupported source and event pairs with the table reason", () => {
  assert.throws(
    () => parseObservationClaim(topicClaim({sourceKind: "authored-artifact"})),
    (error: unknown) => error instanceof UnsupportedObservationCombinationError
      && error.sourceKind === "authored-artifact"
      && error.event === "answered-question"
      && error.reason === "An artifact cannot answer a question.",
  );
});

for (const field of [
  "subject",
  "axis",
  "observedLevel",
  "event",
  "evidence",
  "sourceKind",
  "date",
]) {
  void test(`requires claimable field ${field}`, () => {
    const claim = topicClaim();
    delete claim[field];
    assertValidationCode(() => parseObservationClaim(claim), "missing-event-field");
  });
}

void test("rejects the unpopulated apply axis", () => {
  assertValidationCode(
    () => parseObservationClaim(topicClaim({axis: "apply"})),
    "unsupported-axis",
  );
});

void test("rejects invalid calendar dates", () => {
  assertValidationCode(
    () => parseObservationClaim(topicClaim({date: "2026-02-30"})),
    "invalid-date",
  );
});

void test("parses persisted observations with their table-derived reliability", () => {
  const sourceId = mintSourceId();
  const observation = persistedObservation({sourceId});

  assert.deepEqual(parseObservation(observation), observation);
});

void test("rejects a persisted reliability weight that disagrees with the table", () => {
  const observation = persistedObservation();

  assertValidationCode(
    () => parseObservation({...observation, reliabilityWeight: 1}),
    "invalid-reliability-weight",
  );
});

void test("rejects a persisted source id that was not minted", () => {
  const observation = persistedObservation();

  assertValidationCode(
    () => parseObservation({...observation, sourceId: "not-minted" as SourceId}),
    "invalid-source-id",
  );
});

void test("does not use term familiarity as a topic subject level", () => {
  assertValidationCode(
    () => parseObservationClaim(topicClaim({observedLevel: "known"})),
    "invalid-subject-level",
  );
});

void test("does not use a subject level as term familiarity", () => {
  const termSubject = {kind: "term-in-topic", termId: mintTermId(), topicId: mintTopicId()};

  assertValidationCode(
    () => parseObservationClaim(topicClaim({
      subject: termSubject,
      event: "asked-term-meaning",
      observedLevel: "encountered",
    })),
    "invalid-term-familiarity",
  );
});

void test("exposes claim types without stamped fields", () => {
  const claim = topicClaim() as unknown as ObservationClaim;

  assert.equal(Object.hasOwn(parseObservationClaim(claim), "sourceId"), false);
});
