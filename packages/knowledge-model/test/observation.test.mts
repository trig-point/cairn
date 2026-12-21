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
    context: {kind: "conversation-session", reference: "session 2026-08-25 morning"},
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

function withoutField(claim: Record<string, unknown>, field: string): Record<string, unknown> {
  const copy = {...claim};
  delete copy[field];
  return copy;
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

void test("the source and event reliability table holds exactly the 32 hand-listed cells, 9 supported and 23 unsupported", () => {
  const expectedEventReliability = {
    live: {
      "answered-question": {status: "supported", reliabilityWeight: 4},
      "corrected-model": {status: "supported", reliabilityWeight: 4},
      "asked-term-meaning": {status: "supported", reliabilityWeight: 4},
      "authored-artifact": {status: "supported", reliabilityWeight: 4},
      attested: {status: "unsupported", reason: "No live-source producer is defined for an attestation."},
      "unprompted-reasoning": {status: "supported", reliabilityWeight: 4},
      "prompted-elaboration": {status: "supported", reliabilityWeight: 4},
      "level-lowered": {status: "unsupported", reason: "Only a confirmed self-report can lower a level."},
    },
    "authored-artifact": {
      "answered-question": {status: "unsupported", reason: "An artifact cannot answer a question."},
      "corrected-model": {status: "unsupported", reason: "An artifact cannot correct a model."},
      "asked-term-meaning": {status: "unsupported", reason: "An artifact cannot ask what a term means."},
      "authored-artifact": {status: "supported", reliabilityWeight: 3},
      attested: {status: "unsupported", reason: "An artifact cannot attest a level."},
      "unprompted-reasoning": {
        status: "unsupported",
        reason: "An artifact cannot perform the operator's reasoning act.",
      },
      "prompted-elaboration": {
        status: "unsupported",
        reason: "An artifact cannot provide the operator's prompted elaboration.",
      },
      "level-lowered": {
        status: "unsupported",
        reason: "An artifact cannot state the operator's request to lower a level.",
      },
    },
    "self-report": {
      "answered-question": {
        status: "unsupported",
        reason: "No V1 writer or event path is defined for this self-report pair.",
      },
      "corrected-model": {
        status: "unsupported",
        reason: "No V1 writer or event path is defined for this self-report pair.",
      },
      "asked-term-meaning": {
        status: "unsupported",
        reason: "No V1 writer or event path is defined for this self-report pair.",
      },
      "authored-artifact": {
        status: "unsupported",
        reason: "No V1 writer or event path is defined for this self-report pair.",
      },
      attested: {status: "supported", reliabilityWeight: 2},
      "unprompted-reasoning": {
        status: "unsupported",
        reason: "No V1 writer or event path is defined for this self-report pair.",
      },
      "prompted-elaboration": {
        status: "unsupported",
        reason: "No V1 writer or event path is defined for this self-report pair.",
      },
      "level-lowered": {status: "supported", reliabilityWeight: 2},
    },
    mined: {
      "answered-question": {status: "unsupported", reason: "mined has no V1 writer or event path."},
      "corrected-model": {status: "unsupported", reason: "mined has no V1 writer or event path."},
      "asked-term-meaning": {status: "unsupported", reason: "mined has no V1 writer or event path."},
      "authored-artifact": {status: "unsupported", reason: "mined has no V1 writer or event path."},
      attested: {status: "unsupported", reason: "mined has no V1 writer or event path."},
      "unprompted-reasoning": {status: "unsupported", reason: "mined has no V1 writer or event path."},
      "prompted-elaboration": {status: "unsupported", reason: "mined has no V1 writer or event path."},
      "level-lowered": {status: "unsupported", reason: "Mined evidence cannot lower a level."},
    },
  };
  const tableEntries = Object.values(SOURCE_EVENT_RELIABILITY)
    .flatMap((eventTable) => Object.values(eventTable));

  assert.deepEqual(SOURCE_RELIABILITY_WEIGHTS, {live: 4, "authored-artifact": 3, "self-report": 2, mined: 1});
  assert.deepEqual(Object.keys(SOURCE_EVENT_RELIABILITY).sort(), Object.keys(expectedEventReliability).sort());
  for (const [source, events] of Object.entries(expectedEventReliability)) {
    const actualEvents = SOURCE_EVENT_RELIABILITY[source as keyof typeof SOURCE_EVENT_RELIABILITY];
    assert.deepEqual(Object.keys(actualEvents).sort(), Object.keys(events).sort(), source);
    assert.deepEqual(actualEvents, events, source);
  }
  assert.equal(tableEntries.length, 32);
  assert.equal(tableEntries.filter((entry) => entry.status === "supported").length, 9);
  assert.equal(tableEntries.filter((entry) => entry.status === "unsupported").length, 23);
});

void test("parses each of the eight observable events with an allowed source kind", () => {
  const termSubject = {kind: "term-in-topic", termId: mintTermId(), topicId: mintTopicId()};
  const validClaims = [
    topicClaim({event: "answered-question", observedLevel: "encountered"}),
    topicClaim({event: "corrected-model", observedLevel: "follows"}),
    topicClaim({event: "asked-term-meaning", subject: termSubject, observedLevel: "unknown"}),
    topicClaim({event: "authored-artifact", sourceKind: "authored-artifact", observedLevel: "follows"}),
    topicClaim({event: "attested", sourceKind: "self-report", observedLevel: "follows"}),
    topicClaim({event: "unprompted-reasoning", observedLevel: "follows"}),
    topicClaim({event: "prompted-elaboration", observedLevel: "follows"}),
    topicClaim({event: "level-lowered", sourceKind: "self-report", observedLevel: "follows"}),
  ];

  assert.deepEqual(validClaims.map((claim) => claim.event), [
    "answered-question",
    "corrected-model",
    "asked-term-meaning",
    "authored-artifact",
    "attested",
    "unprompted-reasoning",
    "prompted-elaboration",
    "level-lowered",
  ]);
  for (const claim of validClaims) assert.deepEqual(parseObservationClaim(claim), claim);
});

const contextRefusals = [
  {name: "is missing", claim: () => withoutField(topicClaim(), "context"), code: "missing-event-field"},
  {name: "is not an object", claim: () => topicClaim({context: "session"}), code: "invalid-context"},
  {
    name: "has no kind",
    claim: () => topicClaim({context: {reference: "session one"}}),
    code: "missing-event-field",
  },
  {
    name: "has no reference",
    claim: () => topicClaim({context: {kind: "meeting"}}),
    code: "missing-event-field",
  },
  {
    name: "names an unknown kind",
    claim: () => topicClaim({context: {kind: "chat-thread", reference: "thread one"}}),
    code: "invalid-context-kind",
  },
  {
    name: "names an inherited key as its kind",
    claim: () => topicClaim({context: {kind: "toString", reference: "thread one"}}),
    code: "invalid-context-kind",
  },
  {
    name: "carries an extra field",
    claim: () => topicClaim({context: {kind: "meeting", reference: "standup", minted: true}}),
    code: "unknown-event-field",
  },
  {
    name: "has a whitespace-only reference",
    claim: () => topicClaim({context: {kind: "document", reference: "  \t "}}),
    code: "empty-string",
  },
  {
    name: "has a reference with surrounding whitespace",
    claim: () => topicClaim({context: {kind: "document", reference: " design notes "}}),
    code: "untrimmed-context-reference",
  },
];

for (const refusal of contextRefusals) {
  void test(`refuses a claim whose context ${refusal.name}`, () => {
    assertValidationCode(() => parseObservationClaim(refusal.claim()), refusal.code);
  });
}

void test("parses each of the six context kinds into a fresh frozen context", () => {
  const contextKinds = [
    "conversation-session",
    "pull-request",
    "tracker-issue",
    "meeting",
    "document",
    "calibration-run",
  ];

  for (const kind of contextKinds) {
    const suppliedContext = {kind, reference: `${kind} reference`};
    const parsedContext = parseObservationClaim(topicClaim({context: suppliedContext})).context;

    assert.deepEqual(parsedContext, suppliedContext);
    assert.notEqual(parsedContext, suppliedContext);
    assert.equal(Object.isFrozen(parsedContext), true);
  }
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

void test("claim parsing leaves the calibration-era cap to append", () => {
  const authorship = topicClaim({event: "authored-artifact", sourceKind: "authored-artifact", observedLevel: "fluent"});

  assert.deepEqual(parseObservationClaim(authorship), authorship);
});

void test("caps a lowering at follows independent of era", () => {
  assertValidationCode(
    () => parseObservationClaim(topicClaim({event: "level-lowered", sourceKind: "self-report", observedLevel: "fluent"})),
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

const subjectLevelCapCases = [
  {event: "unprompted-reasoning", sourceKind: "live", level: "follows", calibrationEra: false, accepted: true},
  {event: "unprompted-reasoning", sourceKind: "live", level: "follows", calibrationEra: true, accepted: true},
  {event: "unprompted-reasoning", sourceKind: "live", level: "fluent", calibrationEra: false, accepted: false},
  {event: "unprompted-reasoning", sourceKind: "live", level: "fluent", calibrationEra: true, accepted: false},
  {event: "prompted-elaboration", sourceKind: "live", level: "follows", calibrationEra: false, accepted: true},
  {event: "prompted-elaboration", sourceKind: "live", level: "follows", calibrationEra: true, accepted: true},
  {event: "prompted-elaboration", sourceKind: "live", level: "fluent", calibrationEra: false, accepted: false},
  {event: "prompted-elaboration", sourceKind: "live", level: "fluent", calibrationEra: true, accepted: false},
  {event: "attested", sourceKind: "self-report", level: "fluent", calibrationEra: false, accepted: true},
  {event: "attested", sourceKind: "self-report", level: "fluent", calibrationEra: true, accepted: false},
  {
    event: "authored-artifact",
    sourceKind: "authored-artifact",
    level: "fluent",
    calibrationEra: false,
    accepted: true,
  },
  {
    event: "authored-artifact",
    sourceKind: "authored-artifact",
    level: "fluent",
    calibrationEra: true,
    accepted: false,
  },
] as const;
const sourceWeights = {live: 4, "authored-artifact": 3, "self-report": 2} as const;

void test("caps each event's stored level by calibration era", () => {
  for (const capCase of subjectLevelCapCases) {
    const stored = persistedObservation({
      event: capCase.event,
      sourceKind: capCase.sourceKind,
      observedLevel: capCase.level,
      reliabilityWeight: sourceWeights[capCase.sourceKind],
      calibrationEra: capCase.calibrationEra,
    });
    const label = JSON.stringify(capCase);
    if (capCase.accepted) {
      const parsed = parseObservation(stored);
      assert.equal(parsed.observedLevel, capCase.level, label);
      assert.equal(parsed.reliabilityWeight, sourceWeights[capCase.sourceKind], label);
    } else {
      assertValidationCode(() => parseObservation(stored), "observed-level-exceeds-event-cap");
    }
  }
});

void test("names calibration in a cap refusal only when calibration lowered the cap", () => {
  const capMessage = (overrides: Partial<Record<string, unknown>>): string => {
    try {
      parseObservation(persistedObservation({observedLevel: "fluent", ...overrides}));
    } catch (error: unknown) {
      if (error instanceof ContractValidationError) return error.issues[0]?.message ?? "";
    }
    assert.fail("expected a cap refusal");
  };

  assert.equal(
    capMessage({event: "unprompted-reasoning", calibrationEra: false}),
    "unprompted-reasoning can demonstrate at most follows, not fluent",
  );
  assert.equal(
    capMessage({event: "unprompted-reasoning", calibrationEra: true}),
    "unprompted-reasoning can demonstrate at most follows, not fluent",
  );
  assert.equal(
    capMessage({event: "attested", sourceKind: "self-report", reliabilityWeight: 2, calibrationEra: true}),
    "attested can demonstrate at most follows in a calibration-era observation, not fluent",
  );
});

for (const attestationSource of [
  {sourceKind: "live", reason: "No live-source producer is defined for an attestation."},
  {sourceKind: "authored-artifact", reason: "An artifact cannot attest a level."},
  {sourceKind: "mined", reason: "mined has no V1 writer or event path."},
]) {
  void test(`refuses an attestation from ${attestationSource.sourceKind} with the spec reason`, () => {
    assert.throws(
      () => parseObservationClaim(topicClaim({
        event: "attested",
        sourceKind: attestationSource.sourceKind,
        observedLevel: "follows",
      })),
      (error: unknown) => error instanceof UnsupportedObservationCombinationError
        && error.sourceKind === attestationSource.sourceKind
        && error.event === "attested"
        && error.reason === attestationSource.reason,
    );
  });
}

void test("refuses known term familiarity on a term-in-topic attestation", () => {
  assertValidationCode(
    () => parseObservationClaim(topicClaim({
      subject: {kind: "term-in-topic", termId: mintTermId(), topicId: mintTopicId()},
      event: "attested",
      sourceKind: "self-report",
      observedLevel: "known",
    })),
    "invalid-subject-level",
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
  "context",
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
  assertValidationCode(
    () => parseObservationClaim(topicClaim({axis: "apply", event: "unprompted-reasoning", observedLevel: "follows"})),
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
