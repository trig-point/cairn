import assert from "node:assert/strict";
import test from "node:test";
import { AGENT_SWITCH_REFUSALS } from "../src/agent-switch.ts";
import { z, ZodError } from "zod";
import {
  agentGoneSchema,
  agentFeedStatusSchema,
  agentKillAckSchema,
  agentKillSchema,
  agentKillStalledSchema,
  agentSpawnedSchema,
  agentStateSchema,
  isLoopbackBind,
  paneOutputSchema,
  paneResyncRequiredSchema,
  parseClientMessage,
  parseServerMessage,
  parseWireMessage,
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
  questionAnswerAcceptedSchema,
  signInReadingSchema,
  wireMessageTable,
  type FieldDefinition,
  type LiveFault,
  type MessageDefinition,
  type RefinementCondition,
  trackedWorkDirectorRequestSchema,
} from "../src/index.ts";
import { claudeSignInUrl, providerAccountsRequestSchema } from "../src/provider-accounts.ts";
import { GROK_MODELS, grokModelLimits, otherProvidersKey } from "../src/provider-keys.ts";
import { isStartRefusalCause, paidConversationCause, paidModelCause } from "../src/fleet/uplink-wire.ts";
import { googleSignInUrl } from "../src/provider-accounts.ts";
import { LANE_TICKET_PATTERN } from "../src/fleet/lane-ticket.ts";

function captureParseError(parseMessage: () => unknown): ZodError {
  try {
    parseMessage();
  } catch (error) {
    if (error instanceof ZodError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected message parsing to fail");
}

void test("sign-in readings accept both install modes and older replies without one", () => {
  const base = { mode: "local", person: true };
  for (const reading of [base, { ...base, hostMode: "local" }, { ...base, hostMode: "web-address" }]) {
    assert.deepEqual(signInReadingSchema.parse(reading), reading);
  }
  assert.equal(signInReadingSchema.safeParse({ ...base, hostMode: "access" }).success, false);
});

void test("loopback binds require literal loopback IP addresses", () => {
  assert.equal(isLoopbackBind("127.0.0.1"), true);
  assert.equal(isLoopbackBind("::1"), true);
  assert.equal(isLoopbackBind("0.0.0.0"), false);
  assert.equal(isLoopbackBind("::"), false);
  assert.equal(
    isLoopbackBind("localhost"),
    false,
    "localhost must fail closed because hostname resolution can change after validation",
  );
});

void test("transport reports accept only allowlisted close codes", () => {
  const report = { type: "transport.drop", requestId: "close-code-test", source: "fleet",
    hop: "unknown hop", cause: "socket-closed", startedAtMs: 100, durationMs: 250 };
  assert.equal(parseClientMessage({ ...report, closeCode: 1006 }).type, "transport.drop");
  assert.throws(() => parseClientMessage({ ...report, closeCode: 4999 }), ZodError);
});

void test("transport reports accept the close reason the host sends at a restart", () => {
  const report = { type: "transport.drop", requestId: "close-reason-test", source: "fleet",
    hop: "unknown hop", cause: "socket-closed", startedAtMs: 100, durationMs: 250, closeCode: 1012 };
  const parsed = parseClientMessage({ ...report, closeReason: "service-restart" });
  assert.equal(parsed.type === "transport.drop" ? parsed.closeReason : undefined, "service-restart");
});

const fleetWideClientMessageTypes: ReadonlySet<string> = new Set([
  "hello",
  "transport.drop",
  "agent.feed.subscribe",
  // The host searches the fleet for the target and takes the sender from the lane's machine.
  "agent.message.request",
  "agent.feed.unsubscribe",
  // Answered by the one sidecar the canonical connector reports to, whichever node asks (CAI-2069).
  "corpus.publication",
  "fleet.join.answer", // Answered from the pending-join store, never routed to a node (CAI-3576).
  "profile.read",
  "profile.propose",
  "agent.spawn.managed",
  "usage.get",
  "fleet.health.get",
  "fleet-agents-request",
  "operator.ask.request",
  "operator.ask.run",
  "operator.ask.output",
  "operator.ruling.request",
  "director.inbox.request",
  "agent.inbox.request",
  "agent.previous-conversation.request",
  "workflow-change.request",
  "pull-request-agent.find",
  "design-decision.request",
  "receipt-check.request",
  "pull-request-agent.request",
  "director.startup-asks.request",
  "tracked-work.lifted-stops.get",
  "tracked-work.lifted-stops.result",
  "director.gateway.request", // The gateway machine is set in config.
  "lane-model-settings.request",
  "review-model-settings.request",
  "gateway.pause.request", // One answer for the whole fleet.
  "gateway.move.agents.request", // The lists cover every machine.
  "director.role.request", // The target machine is inside the operation.
  "director.pane-size.request", // The target machine is inside the operation.
  "director.crew.request", // A crew is a name, on whichever machine it runs.
  "repository.rename.request", // A repository belongs to no machine.
  "agent.restarts.request", // No nodeId asks every machine of the fleet.
  "lane.copies.request", // Likewise.
  "fleet.rail-groups.request",
  // The record names the machine of a terminal, so none of these carries one.
  "terminal.keys",
  "terminal.close",
  "terminal.list.subscribe",
  "machine.update.subscribe",
  "terminal.recent.read",
  "agent.roles.request",
  "tracked-work.page.get",
  "tracked-work.summary.get",
  "tracked-work.slice.get",
  "tracked-work.may-start.get",
  "tracked-work.pull-request.get",
  "tracked-work.pull-request.merge-check",
  "tracked-work.register",
  "tracked-work.remove",
  "tracked-work.orchestrator.set",
  "tracked-work.workflow.set",
  "tracked-work.director.request",
  "tracked-work.board-setting.request",
  "tracked-work.workflow-setting.request",
  "glossary.define",
]);

function validValueForField(fieldDefinition: FieldDefinition): unknown {
  if (fieldDefinition.nullable === true) {
    return null;
  }
  switch (fieldDefinition.kind) {
    case "string":
      if (fieldDefinition.pattern === LANE_TICKET_PATTERN) return "CAI-1";
      return fieldDefinition.pattern === undefined ? "value" : "a0000000-0000-4000-8000-000000000000";
    case "base64":
      return "AQ==";
    case "number":
    case "integer":
      return fieldDefinition.values?.[0] ?? fieldDefinition.min ?? 1;
    case "boolean":
      return true;
    case "literal":
      return fieldDefinition.value;
    case "schema":
      throw new Error(`No fixture for schema ${fieldDefinition.schema}`);
    case "enum":
      return fieldDefinition.values[0];
    case "array":
      return Array.from(
        { length: Math.max(fieldDefinition.minItems ?? 0, 1) },
        () => validValueForField(fieldDefinition.items),
      );
    case "object":
      return Object.fromEntries(
        Object.entries(fieldDefinition.fields)
          .filter(([, nestedFieldDefinition]) => nestedFieldDefinition.optional !== true)
          .map(([fieldName, nestedFieldDefinition]) => [
            fieldName,
            validValueForField(nestedFieldDefinition),
          ]),
      );
    case "union": {
      const [discriminatorValue, variantFields] = Object.entries(fieldDefinition.variants)[0] ?? [];
      if (discriminatorValue === undefined || variantFields === undefined) {
        throw new Error("A union field has no variants");
      }
      return {
        [fieldDefinition.discriminator]: discriminatorValue,
        ...(validValueForField({ kind: "object", fields: variantFields }) as Record<string, unknown>),
      };
    }
    default: {
      const unsupportedFieldDefinition: never = fieldDefinition;
      throw new Error(`Unsupported field definition: ${JSON.stringify(unsupportedFieldDefinition)}`);
    }
  }
}

function refinementConditionHolds(
  message: Record<string, unknown>,
  condition: RefinementCondition,
): boolean {
  return condition.operator === "equals"
    ? message[condition.field] === condition.value
    : message[condition.field] !== condition.value;
}

// A row whose validity turns on a refinement cannot be built from its field definitions alone:
// a nullable field reads as null, which a non-null refinement forbids. Applying the row's own
// refinements keeps this builder total without requiring a list of exceptions.
function validMessageForDefinition(messageDefinition: MessageDefinition): Record<string, unknown> {
  const firstVariant = messageDefinition.variants?.[0] ?? {};
  const message: Record<string, unknown> = Object.fromEntries(
    Object.entries({ ...messageDefinition.fields, ...firstVariant })
      .filter(([, fieldDefinition]) => fieldDefinition.optional !== true)
    .map(([fieldName, fieldDefinition]) => [fieldName, validValueForField(fieldDefinition)]),
  );
  for (const refinement of messageDefinition.refinements ?? []) {
    if (refinement.kind !== "field-nullability" || refinement.requirement !== "non-null") {
      continue;
    }
    const fieldDefinition = messageDefinition.fields[refinement.field];
    if (fieldDefinition === undefined || !refinementConditionHolds(message, refinement.when)) {
      continue;
    }
    message[refinement.field] = validValueForField({ ...fieldDefinition, nullable: false });
  }
  return message;
}

void test("the client parser rejects an unknown message type", () => {
  const parseError = captureParseError(() =>
    parseClientMessage({ type: "session.unknown", requestId: 7 }),
  );
  assert.deepEqual(parseError.issues[0]?.path, ["type"]);
  assert.equal(parseError.issues[0]?.code, "invalid_union");
});

void test("all non-fleet-wide client commands require a non-empty node identity", () => {
  const routedClientMessageEntries = Object.entries(wireMessageTable).filter(
    ([messageType, messageDefinition]) =>
      messageDefinition.direction === "client-to-server" &&
      !fleetWideClientMessageTypes.has(messageType),
  );
  const missingNodeIdMessageTypes = routedClientMessageEntries
    .filter(
      // A message may carry it in its agent variants, beside a terminal variant that names no node.
      ([, messageDefinition]: readonly [string, MessageDefinition]) => !Object.hasOwn(messageDefinition.fields, "nodeId")
        && !Object.hasOwn(messageDefinition.variants?.[0] ?? {}, "nodeId"),
    )
    .map(([messageType]) => messageType)
    .sort();

  assert.deepEqual(missingNodeIdMessageTypes, [], "every routed client command must carry nodeId");

  for (const [messageType, messageDefinition] of routedClientMessageEntries) {
    const validMessage = validMessageForDefinition(messageDefinition);
    const missingNodeIdMessage = { ...validMessage };
    delete missingNodeIdMessage.nodeId;
    const missingNodeIdError = captureParseError(() => parseClientMessage(missingNodeIdMessage));
    assert.deepEqual(missingNodeIdError.issues[0]?.path, ["nodeId"], `${messageType} missing nodeId`);

    const emptyNodeIdError = captureParseError(() =>
      parseClientMessage({ ...validMessage, nodeId: "" }),
    );
    assert.deepEqual(emptyNodeIdError.issues[0]?.path, ["nodeId"], `${messageType} empty nodeId`);

    const parsedMessage = parseClientMessage({ ...validMessage, nodeId: "node-1" });
    assert.equal(parsedMessage.type, messageType);
  }
});

void test("wire validators ignore unknown fields on known message types", () => {
  const parsedMessage = parseWireMessage({
    type: "hello",
    requestId: "request-1",
    protocolVersions: { min: 1, max: 1, futureRangeField: true },
    capabilities: [],
    future: 1,
  });
  assert.deepEqual(parsedMessage, {
    type: "hello",
    requestId: "request-1",
    protocolVersions: { min: 1, max: 1 },
    capabilities: [],
  });
  const refusal = { type: "error", requestId: "read-1", code: "file-refused", message: "refused" } as const;
  for (const fileRefusal of ["outside-roots", "not-markdown", "not-found", "file-unreadable", "too-large", "file-changed", "no-working-directory", "cursor-stale", null, 7, {}]) {
    assert.deepEqual(parseServerMessage({ ...refusal, fileRefusal }), refusal);
  }
});

void test("a lease transfer names the key it leaves, the key it lands on and the owner", () => {
  const occurrenceTransfer = parseServerMessage({
    type: "lease.transferred",
    nodeId: "node-transfer",
    sessionId: "session-transfer",
    replacedOccurrenceId: "occurrence-transfer",
    ownerId: "owner-transfer",
    epoch: 2,
    expiresAt: "2026-09-18T12:00:03.000Z",
    expiresInMilliseconds: 3_000,
  });
  assert.equal(occurrenceTransfer.type, "lease.transferred");
  if (occurrenceTransfer.type !== "lease.transferred" || !("replacedOccurrenceId" in occurrenceTransfer)) {
    throw new Error("expected a transfer that replaces an occurrence key");
  }
  assert.equal(occurrenceTransfer.replacedOccurrenceId, "occurrence-transfer");
  assert.equal(occurrenceTransfer.sessionId, "session-transfer");
  assert.equal(occurrenceTransfer.ownerId, "owner-transfer");
  assert.equal(occurrenceTransfer.epoch, 2);

  const sessionTransfer = parseServerMessage({
    type: "lease.transferred",
    nodeId: "node-transfer",
    sessionId: "session-second",
    replacedSessionId: "session-first",
    ownerId: "owner-transfer",
    epoch: 1,
    expiresAt: "2026-09-18T12:00:03.000Z",
  });
  assert.equal(sessionTransfer.type, "lease.transferred");
  if (sessionTransfer.type !== "lease.transferred" || !("replacedSessionId" in sessionTransfer)) {
    throw new Error("expected a transfer that replaces a session key");
  }
  assert.equal(sessionTransfer.replacedSessionId, "session-first");

  const transferWithoutReplacedKey = {
    type: "lease.transferred",
    nodeId: "node-transfer",
    sessionId: "session-transfer",
    ownerId: "owner-transfer",
    epoch: 1,
    expiresAt: "2026-09-18T12:00:03.000Z",
  };
  assert.throws(() => parseServerMessage(transferWithoutReplacedKey), ZodError);
  assert.throws(() => parseServerMessage({
    ...transferWithoutReplacedKey,
    replacedOccurrenceId: "occurrence-transfer",
    replacedSessionId: "session-first",
  }), ZodError);
});

void test("the hello acknowledgement states this connection's owner id", () => {
  const acknowledgement = {
    type: "hello.ack",
    requestId: "request-identity",
    protocolVersion: PROTOCOL_VERSION_MAX,
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities: [],
    ownerId: "owner-connection",
  };
  const parsed = parseServerMessage(acknowledgement);
  assert.equal(parsed.type, "hello.ack");
  if (parsed.type !== "hello.ack") {
    throw new Error("expected a hello acknowledgement");
  }
  assert.equal(parsed.ownerId, "owner-connection");

  const { ownerId: ignoredOwnerId, ...withoutOwner } = acknowledgement;
  void ignoredOwnerId;
  assert.throws(() => parseServerMessage(withoutOwner), ZodError);
  assert.throws(() => parseServerMessage({ ...acknowledgement, ownerId: "" }), ZodError);
});

void test("question answer accepted distinguishes written from partial delivery", () => {
  for (const outcome of ["written", "partial-delivery"] as const) {
    const message = {
      type: "question.answer.accepted",
      requestId: "request-1",
      agentId: "agent-1",
      questionId: "question-1",
      outcome,
    };
    assert.deepEqual(questionAnswerAcceptedSchema.parse(message), message);
  }

  const missingOutcome = questionAnswerAcceptedSchema.safeParse({
    type: "question.answer.accepted",
    requestId: "request-1",
    agentId: "agent-1",
    questionId: "question-1",
  });
  assert.equal(missingOutcome.success, false);
  if (missingOutcome.success) {
    throw new Error("expected an outcome-less answer acknowledgement to fail validation");
  }
  assert.deepEqual(missingOutcome.error.issues[0]?.path, ["outcome"]);
});

void test("hello rejects an inverted protocol version range", () => {
  const parseError = captureParseError(() =>
    parseClientMessage({
      type: "hello",
      requestId: "request-1",
      protocolVersions: { min: 2, max: 1 },
      capabilities: [],
    }),
  );
  assert.deepEqual(parseError.issues[0]?.path, ["protocolVersions", "max"]);
});

void test("state validators enforce question identity conditionally", () => {
  const stateCases = [
    { state: "question", questionId: "question-1", valid: true },
    { state: "question", questionId: null, valid: false },
    { state: "blocked", questionId: null, valid: true },
    { state: "blocked", questionId: "question-1", valid: false },
    { state: "running", questionId: null, valid: true },
    { state: "running", questionId: "question-1", valid: false },
  ] as const;

  for (const stateCase of stateCases) {
    const result = agentStateSchema.safeParse({
      type: "agent.state",
      agentId: "agent-1",
      name: "agent",
      sessionId: "session-1",
      paneId: "pane-1",
      parentAgentId: null,
      questionId: stateCase.questionId,
      occurrenceId: "occurrence-1",
      state: stateCase.state,
    });

    assert.equal(result.success, stateCase.valid, `${stateCase.state}/${stateCase.questionId}`);
    if (stateCase.valid) {
      if (!result.success) {
        throw new Error("expected legal state and question identity to validate");
      }
      continue;
    }
    if (result.success) {
      throw new Error("expected mismatched state and question identity to fail validation");
    }
    assert.deepEqual(result.error.issues[0]?.path, ["questionId"]);
  }
});

void test("state validators bind the session identity to the starting state in both directions", () => {
  const sessionCases = [
    { state: "starting", sessionId: null, valid: true },
    { state: "starting", sessionId: "session-1", valid: false },
    { state: "running", sessionId: "session-1", valid: true },
    { state: "running", sessionId: null, valid: false },
    { state: "waiting", sessionId: null, valid: false },
    { state: "question", sessionId: null, valid: false },
  ] as const;

  for (const sessionCase of sessionCases) {
    const result = agentStateSchema.safeParse({
      type: "agent.state",
      agentId: "agent-1",
      name: "agent",
      sessionId: sessionCase.sessionId,
      paneId: "pane-1",
      parentAgentId: null,
      questionId: sessionCase.state === "question" ? "question-1" : null,
      occurrenceId: "occurrence-1",
      state: sessionCase.state,
    });

    assert.equal(result.success, sessionCase.valid, `${sessionCase.state}/${sessionCase.sessionId}`);
    if (result.success) {
      continue;
    }
    assert.deepEqual(result.error.issues[0]?.path, ["sessionId"]);
  }
});

void test("state validators accept input readiness only on a starting agent", () => {
  const readinessCases = [
    { state: "starting", sessionId: null, inputReady: true, valid: true },
    { state: "starting", sessionId: null, inputReady: false, valid: true },
    { state: "running", sessionId: "session-1", inputReady: true, valid: false },
    { state: "waiting", sessionId: "session-1", inputReady: false, valid: false },
    { state: "waiting", sessionId: "session-1", inputReady: undefined, valid: true },
  ] as const;

  for (const readinessCase of readinessCases) {
    const result = agentStateSchema.safeParse({
      type: "agent.state",
      agentId: "agent-1",
      name: "agent",
      sessionId: readinessCase.sessionId,
      paneId: "pane-1",
      parentAgentId: null,
      questionId: null,
      occurrenceId: "occurrence-1",
      state: readinessCase.state,
      ...(readinessCase.inputReady === undefined ? {} : { inputReady: readinessCase.inputReady }),
    });

    assert.equal(result.success, readinessCase.valid, `${readinessCase.state}/${readinessCase.inputReady}`);
    if (result.success) {
      continue;
    }
    assert.deepEqual(result.error.issues[0]?.path, ["inputReady"]);
  }
});

void test("an unknown input state carries exactly one reason, a session and no question id", () => {
  const unknownCases = [
    { state: "unknown", sessionId: "session-1", unknownReason: "screen-pending", questionId: null, valid: true, path: undefined },
    { state: "unknown", sessionId: "session-1", unknownReason: "screen-unreadable", questionId: null, valid: true, path: undefined },
    { state: "unknown", sessionId: "session-1", unknownReason: "screen-unparsed", questionId: null, valid: true, path: undefined },
    { state: "unknown", sessionId: "session-1", unknownReason: "prompt-unrecognized", questionId: null, valid: true, path: undefined },
    { state: "unknown", sessionId: "session-1", unknownReason: "not-observed", questionId: null, valid: true, path: undefined },
    { state: "unknown", sessionId: "session-1", unknownReason: undefined, questionId: null, valid: false, path: "unknownReason" },
    { state: "unknown", sessionId: "session-1", unknownReason: "guessed", questionId: null, valid: false, path: "unknownReason" },
    { state: "unknown", sessionId: null, unknownReason: "screen-pending", questionId: null, valid: false, path: "sessionId" },
    { state: "unknown", sessionId: "session-1", unknownReason: "screen-pending", questionId: "question-1", valid: false, path: "questionId" },
    { state: "waiting", sessionId: "session-1", unknownReason: "screen-pending", questionId: null, valid: false, path: "unknownReason" },
    { state: "blocked", sessionId: "session-1", unknownReason: "screen-unparsed", questionId: null, valid: false, path: "unknownReason" },
    { state: "blocked", sessionId: "session-1", unknownReason: undefined, questionId: null, valid: true, path: undefined },
  ] as const;

  for (const unknownCase of unknownCases) {
    const result = agentStateSchema.safeParse({
      type: "agent.state",
      agentId: "agent-1",
      name: "agent",
      sessionId: unknownCase.sessionId,
      paneId: "pane-1",
      parentAgentId: null,
      questionId: unknownCase.questionId,
      occurrenceId: "occurrence-1",
      state: unknownCase.state,
      ...(unknownCase.unknownReason === undefined ? {} : { unknownReason: unknownCase.unknownReason }),
    });

    const label = `${unknownCase.state}/${String(unknownCase.unknownReason)}/${String(unknownCase.sessionId)}`;
    assert.equal(result.success, unknownCase.valid, label);
    if (result.success) {
      assert.equal(result.data.unknownReason, unknownCase.unknownReason, label);
      continue;
    }
    assert.ok(
      result.error.issues.some((issue) => issue.path[0] === unknownCase.path),
      `${label}: ${JSON.stringify(result.error.issues)}`,
    );
  }
});

void test("state validators accept the worked mark only on a starting agent", () => {
  const workedCases = [
    { state: "starting", sessionId: null, hasWorked: true, valid: true },
    { state: "starting", sessionId: null, hasWorked: false, valid: true },
    { state: "starting", sessionId: null, hasWorked: undefined, valid: true },
    { state: "running", sessionId: "session-1", hasWorked: true, valid: false },
    { state: "waiting", sessionId: "session-1", hasWorked: false, valid: false },
    { state: "waiting", sessionId: "session-1", hasWorked: undefined, valid: true },
  ] as const;

  for (const workedCase of workedCases) {
    const result = agentStateSchema.safeParse({
      type: "agent.state",
      agentId: "agent-1",
      name: "agent",
      sessionId: workedCase.sessionId,
      paneId: "pane-1",
      parentAgentId: null,
      questionId: null,
      occurrenceId: "occurrence-1",
      state: workedCase.state,
      ...(workedCase.hasWorked === undefined ? {} : { hasWorked: workedCase.hasWorked }),
    });

    assert.equal(result.success, workedCase.valid, `${workedCase.state}/${workedCase.hasWorked}`);
    if (result.success) {
      continue;
    }
    assert.deepEqual(result.error.issues[0]?.path, ["hasWorked"]);
  }
});

void test("departure and spawn replies carry a null session with no state to bind it to", () => {
  const goneResult = agentGoneSchema.safeParse({
    type: "agent.gone",
    agentId: "agent-1",
    sessionId: null,
    paneId: "pane-1",
    occurrenceId: "occurrence-1",
    reason: "pane-closed",
  });
  assert.equal(goneResult.success, true);

  const spawnedMessage = parseServerMessage({
    type: "agent.spawned",
    requestId: "request-1",
    nodeId: "node-1",
    agentId: "agent-1",
    name: "agent",
    sessionId: null,
    paneId: "pane-1",
    parentAgentId: null,
    groupingStatus: "ungrouped",
    groupingReason: "dispatch roster is locked",
    occurrenceId: "occurrence-1",
  });
  assert.equal(spawnedMessage.type, "agent.spawned");
  assert.equal(spawnedMessage.sessionId, null);
  assert.equal(spawnedMessage.groupingStatus, "ungrouped");
  assert.equal(spawnedMessage.groupingReason, "dispatch roster is locked");

  const blockedSpawnedResult = agentSpawnedSchema.safeParse({
    type: "agent.spawned",
    requestId: "request-1",
    nodeId: "node-1",
    agentId: "agent-1",
    name: "agent",
    startedState: "blocked",
    sessionId: null,
    paneId: "pane-1",
    parentAgentId: null,
    occurrenceId: "occurrence-1",
  });
  assert.equal(blockedSpawnedResult.success, true);
  if (blockedSpawnedResult.success) {
    assert.equal(blockedSpawnedResult.data.startedState, "blocked");
  }
});

void test("feed-unavailable preserves its typed state and rejects malformed values", () => {
  for (const unavailable of ["never-connected", "offline", "revoked"]) {
    const parsedMessage = parseServerMessage({
      type: "agent.feed.status",
      nodeId: "node-1",
      status: "feed-unavailable",
      reason: "feed has not opened",
      unavailable,
    });
    assert.equal(parsedMessage.type, "agent.feed.status");
    if (parsedMessage.type !== "agent.feed.status") {
      throw new Error("expected an agent.feed.status message");
    }
    assert.equal("unavailable" in parsedMessage ? parsedMessage.unavailable : undefined, unavailable);
    assert.equal(parsedMessage.reason, "feed has not opened");
  }

  const invalidResult = agentFeedStatusSchema.safeParse({
    type: "agent.feed.status",
    status: "feed-unavailable",
    unavailable: "unknown",
  });
  assert.equal(invalidResult.success, false);
  if (invalidResult.success) {
    throw new Error("expected an unknown unavailable state to fail validation");
  }
  assert.deepEqual(invalidResult.error.issues[0]?.path, ["unavailable"]);

  const availableResult = agentFeedStatusSchema.safeParse({
    type: "agent.feed.status",
    status: "feed-available",
    unavailable: "offline",
  });
  assert.equal(availableResult.success, false);
  if (availableResult.success) {
    throw new Error("expected feed-available to reject an unavailable state");
  }
  assert.deepEqual(availableResult.error.issues[0]?.path, ["unavailable"]);
});

void test("feed-unavailable remains readable when the typed state is missing", () => {
  const parsedMessage = parseServerMessage({
    type: "agent.feed.status",
    nodeId: "node-1",
    status: "feed-unavailable",
    reason: "legacy sidecar status",
  });
  assert.equal(parsedMessage.type, "agent.feed.status");
  if (parsedMessage.type !== "agent.feed.status") {
    throw new Error("expected an agent.feed.status message");
  }
  assert.equal(parsedMessage.reason, "legacy sidecar status");
  assert.equal("unavailable" in parsedMessage, false);
});

void test("feed status carries only known optional action capabilities", () => {
  const parsedMessage = parseServerMessage({
    type: "agent.feed.status",
    status: "feed-available",
    nodeId: "node-1",
    actionCapabilities: ["pane.readiness", "pane.input", "pane.read"],
  });
  assert.equal(parsedMessage.type, "agent.feed.status");
  if (parsedMessage.type !== "agent.feed.status") {
    throw new Error("expected an agent.feed.status message");
  }
  assert.deepEqual(parsedMessage.actionCapabilities, ["pane.readiness", "pane.input", "pane.read"]);

  const invalidResult = agentFeedStatusSchema.safeParse({
    type: "agent.feed.status",
    status: "feed-available",
    actionCapabilities: ["pane.teleport"],
  });
  assert.equal(invalidResult.success, false);
  if (invalidResult.success) {
    throw new Error("expected an unknown action capability to fail validation");
  }
  assert.deepEqual(invalidResult.error.issues[0]?.path, ["actionCapabilities", 0]);
});

// Written out by hand instead of derived from the table: Stryker generates no mutants inside an
// as-const literal, so a wrong or missing row here is invisible to the mutation score (CAI-1611).
void test("the action capability list is exactly the connector actions the sidecar reads", () => {
  const expectedActionCapabilities = [
    "workspace.create",
    "agent.start",
    "pane.occupancy",
    "pane.readiness",
    "pane.input",
    "agent.prompt",
    "pane.keys",
    "pane.close",
    "directory.list",
    "directory.resolve",
    "cancel",
    "pane.read",
    "corpus.write",
    "pane.resize",
    "agent.forget",
    "corpus.inbox",
    "corpus.promote",
    "corpus.discard",
    "pane.processes",
    "process.status",
    "transcript.read",
    "transcript.item.read",
    "agent.rename",
    "agent.parent.set",
    "agent.ticket.set",
    "agent.sessions.list",
    "agent.sessions.tokens",
    "agent.restarts",
    "agent.switch",
    "agent.settings.read",
    "agent.paid-model.read",
    "agent.command.proof",
    "agent.compact.proof",
    "gateway.key.issue",
    "gateway.key.store",
    "gateway.keys.reconcile",
  "balancer.accounts",
  "balancer.gatewayEndpoints",
  "balancer.providerKeys",
    "terminal.run",
    "terminal.run.read",
  ];
  const actionCapabilitiesField =
    wireMessageTable["agent.feed.status"].fields.actionCapabilities;
  assert.equal(actionCapabilitiesField?.kind, "array");
  if (actionCapabilitiesField?.kind !== "array") {
    throw new Error("expected action capabilities to be an array field");
  }
  const capabilityItems = actionCapabilitiesField.items;
  assert.equal(capabilityItems.kind, "enum");
  if (capabilityItems.kind !== "enum") {
    throw new Error("expected action capabilities to hold an enum");
  }
  assert.deepEqual([...capabilityItems.values].sort(), [...expectedActionCapabilities].sort());
  assert.equal(new Set(capabilityItems.values).size, expectedActionCapabilities.length);
});

void test("expiry release does not require request correlation", () => {
  const result = parseServerMessage({
    type: "lease.released",
    sessionId: "session-1",
    epoch: 2,
    reason: "expired",
  });

  assert.deepEqual(result, {
    type: "lease.released",
    sessionId: "session-1",
    epoch: 2,
    reason: "expired",
  });
});

void test("lineage validators preserve an explicit unparented value", () => {
  const result = agentStateSchema.safeParse({
    type: "agent.state",
    agentId: "agent-1",
    name: "agent",
    sessionId: "session-1",
    paneId: "pane-1",
    parentAgentId: null,
    questionId: null,
    occurrenceId: "occurrence-1",
    state: "waiting",
  });

  assert.equal(result.success, true);
  if (!result.success) {
    throw new Error("expected explicit unparented lineage to validate");
  }
  assert.equal(result.data.parentAgentId, null);
});

void test("pane output carries the frame flag, the observer geometry and the epoch reason", () => {
  const frame = {
    type: "pane.output",
    paneId: "pane-1",
    epoch: 1,
    sequence: 3,
    full: false,
    geometry: { width: 120, height: 40 },
    epochReason: "overflow",
    data: "",
  };

  assert.deepEqual(paneOutputSchema.parse(frame), frame);
});

void test("resync-required carries the epoch reason beside why the client must resync", () => {
  const hardFailure = {
    type: "pane.resync-required",
    paneId: "pane-1",
    epoch: 2,
    sequence: 7,
    epochReason: "frame-too-large",
    reason: "frame-too-large",
  };
  const expiredWait = { ...hardFailure, epochReason: "resubscribe", reason: "history-overflow" };

  assert.deepEqual(paneResyncRequiredSchema.parse(hardFailure), hardFailure);
  assert.deepEqual(paneResyncRequiredSchema.parse(expiredWait), expiredWait);
  assert.equal(
    paneResyncRequiredSchema.safeParse({ ...hardFailure, epochReason: undefined }).success,
    false,
  );
});

void test("the three launch-bearing messages each reject a payload without an occurrence id", () => {
  // Red: make occurrenceId optional in the message table and every case below validates.
  const launchBearingPayloads = [
    ["agent.state", agentStateSchema, {
      type: "agent.state",
      agentId: "agent-1",
      name: "agent",
      sessionId: "session-1",
      paneId: "pane-1",
      parentAgentId: null,
      questionId: null,
      state: "waiting",
    }],
    ["agent.gone", agentGoneSchema, {
      type: "agent.gone",
      agentId: "agent-1",
      sessionId: "session-1",
      paneId: "pane-1",
      reason: "pane-closed",
    }],
    ["agent.spawned", agentSpawnedSchema, {
      type: "agent.spawned",
      requestId: "request-1",
      nodeId: "node-1",
      agentId: "agent-1",
      name: "agent",
      sessionId: "session-1",
      paneId: "pane-1",
      parentAgentId: null,
    }],
  ] as const;

  for (const [messageType, schema, payloadWithoutOccurrence] of launchBearingPayloads) {
    const missingResult = schema.safeParse(payloadWithoutOccurrence);
    assert.equal(missingResult.success, false, messageType);
    if (missingResult.success) {
      throw new Error(`expected ${messageType} to require an occurrence id`);
    }
    assert.deepEqual(missingResult.error.issues[0]?.path, ["occurrenceId"], messageType);

    const emptyResult = schema.safeParse({ ...payloadWithoutOccurrence, occurrenceId: "" });
    assert.equal(emptyResult.success, false, messageType);

    const presentResult = schema.safeParse({
      ...payloadWithoutOccurrence,
      occurrenceId: "occurrence-1",
    });
    assert.equal(presentResult.success, true, messageType);
  }
});

void test("every kill message requires each of its identity fields", () => {
  const killPayloads = [
    ["agent.kill", agentKillSchema, {
      type: "agent.kill",
      requestId: "request-1",
      nodeId: "node-1",
      sessionId: "session-1",
      agentId: "agent-1",
      occurrenceId: "occurrence-1",
      paneId: "pane-1",
      epoch: 1,
    }],
    ["agent.kill.ack", agentKillAckSchema, {
      type: "agent.kill.ack",
      requestId: "request-1",
      nodeId: "node-1",
      agentId: "agent-1",
      occurrenceId: "occurrence-1",
      sessionId: "session-1",
      paneId: "pane-1",
      daemonResult: "accepted",
    }],
    ["agent.kill.stalled", agentKillStalledSchema, {
      type: "agent.kill.stalled",
      requestId: "request-1",
      nodeId: "node-1",
      agentId: "agent-1",
      occurrenceId: "occurrence-1",
      sessionId: "session-1",
      paneId: "pane-1",
      waitedMs: 10_000,
      evidence: "departure-timeout",
    }],
  ] as const;

  for (const [messageType, schema, completePayload] of killPayloads) {
    assert.equal(schema.safeParse(completePayload).success, true, messageType);
    for (const fieldName of Object.keys(completePayload)) {
      if (fieldName === "type") {
        continue;
      }
      const withoutField = Object.assign(
        Object.create(null) as Record<string, unknown>,
        completePayload,
      );
      delete withoutField[fieldName];
      assert.equal(
        schema.safeParse(withoutField).success,
        false,
        `${messageType} accepted a payload with no ${fieldName}`,
      );
    }
  }
});

void test("a hello round trips with and without the resume token", () => {
  const withoutToken = parseClientMessage({
    type: "hello",
    requestId: "request-token-absent",
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities: [],
  });
  assert.deepEqual(withoutToken, {
    type: "hello",
    requestId: "request-token-absent",
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities: [],
  });

  const presentedResumeToken = Buffer.alloc(32, "r").toString("base64url");
  const withToken = parseClientMessage({
    type: "hello",
    requestId: "request-token-present",
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities: [],
    resumeToken: presentedResumeToken,
  });
  assert.deepEqual(withToken, {
    type: "hello",
    requestId: "request-token-present",
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities: [],
    resumeToken: presentedResumeToken,
  });
});

void test("a hello cannot carry an owner id at all, and an empty resume token is refused", () => {
  // The owner id is public, so a hello that presented one would be presenting nothing. The field
  // is not optional here, it is absent, and the validator drops it like any unknown key.
  const withOwnerId = parseClientMessage({
    type: "hello",
    requestId: "request-owner-id",
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities: [],
    ownerId: "3f1d2c0e-6a48-4a1b-9c37-2b6f0b9a1d55",
  });
  assert.equal("ownerId" in withOwnerId, false);

  assert.throws(
    () =>
      parseClientMessage({
        type: "hello",
        requestId: "request-token-empty",
        protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
        capabilities: [],
        resumeToken: "",
      }),
    ZodError,
  );
});

void test("the hello acknowledgement carries the public owner id and the private resume token", () => {
  const acknowledgedResumeToken = Buffer.alloc(32, "r").toString("base64url");
  const acknowledged = parseServerMessage({
    type: "hello.ack",
    requestId: "request-ack",
    protocolVersion: PROTOCOL_VERSION_MAX,
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities: [],
    ownerId: "3f1d2c0e-6a48-4a1b-9c37-2b6f0b9a1d55",
    resumeToken: acknowledgedResumeToken,
  });
  assert.equal(acknowledged.type, "hello.ack");
  if (acknowledged.type !== "hello.ack") {
    throw new Error("expected a hello acknowledgement");
  }
  assert.equal(acknowledged.ownerId, "3f1d2c0e-6a48-4a1b-9c37-2b6f0b9a1d55");
  assert.equal(acknowledged.resumeToken, acknowledgedResumeToken);

  // A sidecar that issues no token leaves a client unable to resume, not unable to connect.
  const withoutToken = parseServerMessage({
    type: "hello.ack",
    requestId: "request-ack-no-token",
    protocolVersion: PROTOCOL_VERSION_MAX,
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities: [],
    ownerId: "3f1d2c0e-6a48-4a1b-9c37-2b6f0b9a1d55",
  });
  assert.equal(withoutToken.type, "hello.ack");
  if (withoutToken.type === "hello.ack") {
    assert.equal(withoutToken.resumeToken, undefined);
  }
});

void test("pane.resized accepts its optional settlement fields and refuses illegal values", () => {
  const base = {
    type: "pane.resized",
    requestId: "resize-1",
    nodeId: "jetliner",
    paneId: "w1K:p1",
    geometry: { width: 100, height: 44 },
  };
  assert.deepEqual(parseServerMessage(base), base, "an older sidecar's message with none of them");
  const full = {
    ...base,
    outcome: "reverted",
    requested: { width: 100, height: 30 },
    confirmed: "rows",
  };
  assert.deepEqual(parseServerMessage(full), full);
  assert.deepEqual(captureParseError(() => parseServerMessage({ ...full, outcome: "partial" })).issues[0]?.path, [
    "outcome",
  ]);
  assert.deepEqual(captureParseError(() => parseServerMessage({ ...full, confirmed: "columns" })).issues[0]?.path, [
    "confirmed",
  ]);
  assert.deepEqual(
    captureParseError(() => parseServerMessage({ ...full, requested: { width: 100, height: 0 } })).issues[0]?.path,
    ["requested", "height"],
  );
});

void test("a terminal variant names its terminal and nothing about its pane or lease", () => {
  const attach = { type: "pane.attach", requestId: "r", operatorTerminalId: "one" };
  assert.deepEqual(parseClientMessage(attach), attach);
  for (const mixed of [{ paneId: "p1" }, { nodeId: "node-1" }, { sessionId: "s1" }]) {
    assert.throws(() => parseClientMessage({ ...attach, ...mixed }), Object.keys(mixed)[0]);
  }
  const output = { type: "pane.output", epoch: 1, sequence: 1, full: false, geometry: { width: 1, height: 1 }, epochReason: "resize", data: "" };
  assert.deepEqual(parseWireMessage({ ...output, operatorTerminalId: "one" }), { ...output, operatorTerminalId: "one" });
  assert.throws(() => parseWireMessage({ ...output, operatorTerminalId: "one", paneId: "p1" }));
});

void test("a terminal resize and its reply name the terminal and no pane or lease epoch", () => {
  const resize = { type: "pane.resize", requestId: "r", operatorTerminalId: "one", geometry: { width: 90, height: 20 } };
  assert.deepEqual(parseClientMessage(resize), resize);
  for (const mixed of [{ paneId: "p1" }, { nodeId: "node-1" }, { epoch: 1 }]) {
    assert.throws(() => parseClientMessage({ ...resize, ...mixed }), Object.keys(mixed)[0]);
  }
  const resized = { ...resize, type: "pane.resized" };
  assert.deepEqual(parseWireMessage(resized), resized);
});

void test("the director's tracked-work message is strict, leaves a bad address or name to the host, and answers from one closed list of refusals", () => {
  const request = { type: "tracked-work.director.request", requestId: "r", paneId: "pane-1" };
  const add = { ...request, operation: { action: "add", url: "" } };
  for (const accepted of [add, ...["two\nlines", null].map((name) => ({ ...request, operation: { action: "set-orchestrator", itemId: "item-1", name } }))]) assert.deepEqual(parseClientMessage(accepted), accepted);
  for (const refused of [{ ...add, by: "director" }, { ...add, operation: { ...add.operation, tier: "now" } }, { ...add, operation: { action: "remove", itemId: "item-1" } }, { ...add, paneId: "" }]) {
    assert.throws(() => parseClientMessage(refused), JSON.stringify(refused));
  }
  const answer = (code: string) => ({ type: "tracked-work.director.result", requestId: "r", result: { kind: "error", code } });
  for (const code of ["pane-not-found", "not-the-director", "no-director-named", "not-signed-in-as-lane", "invalid-project-address", "workspace-not-connected", "invalid-name", "project-not-found", "busy", "unavailable", "invalid-setting"]) {
    assert.deepEqual(parseServerMessage(answer(code)), answer(code));
  }
  assert.throws(() => parseServerMessage(answer("host-unreachable")), "the caller's own words are not the host's");
  const missingRole = { type: "tracked-work.director.result", requestId: "r", result: { kind: "orchestrator-set", itemId: "item-1", state: "running", roleMissing: true } };
  assert.deepEqual(parseServerMessage(missingRole), missingRole);
  assert.throws(() => parseServerMessage({ ...missingRole, result: { ...missingRole.result, roleMissing: false } }));
  const savedMissing = { type: "tracked-work.orchestrator.saved", requestId: "r", itemId: "item-1", roleMissing: true };
  assert.deepEqual(parseServerMessage(savedMissing), savedMissing);
  assert.throws(() => parseServerMessage({ ...savedMissing, roleMissing: false }));
});

const hostMachine = { name: "host", connected: true, disk: "Not read" };
const machinesResult = (machines: unknown[]) => ({
  type: "tracked-work.director.result",
  requestId: "r",
  result: { kind: "machines", machines },
});

void test("the old machines decoder strips a newer host row's webAddress", () => {
  const oldDecoder = z.object({
    type: z.literal("tracked-work.director.result"),
    requestId: z.string(),
    result: z.object({
      kind: z.literal("machines"),
      machines: z.array(z.object({
        name: z.string().min(1),
        nodeId: z.string().min(1).optional(),
        connected: z.boolean(),
        build: z.string().min(1).optional(),
        update: z.string().min(1).optional(),
        disk: z.string().min(1),
      })),
    }).strict(),
  }).strict();
  for (const webAddress of [true, false]) {
    assert.deepEqual(oldDecoder.parse(machinesResult([{ ...hostMachine, webAddress }])), machinesResult([hostMachine]));
  }
});

void test("the current machines decoder accepts an omitted or boolean webAddress on a row", () => {
  for (const machines of [[], [hostMachine], [{ ...hostMachine, webAddress: true }], [{ ...hostMachine, webAddress: false }]]) {
    const reply = machinesResult(machines);
    assert.deepEqual(parseServerMessage(reply), reply);
  }
  assert.throws(() => parseServerMessage(machinesResult([{ ...hostMachine, webAddress: "true" }])), ZodError);
  const reply = machinesResult([hostMachine]);
  assert.throws(() => parseServerMessage({ ...reply, result: { ...reply.result, webAddress: true } }), ZodError);
});

void test("the director's union includes the setting actions, and the board change is strict but leaves bad values to the host", () => {
  assert.deepEqual(trackedWorkDirectorRequestSchema.shape.operation.options.map(({ shape }) => shape.action.value), ["add", "set-orchestrator", "directed-crews", "paid-agents", "machines", "move-status", "board-setting", "set-board-setting", "workflow-setting"]);
  const request = { type: "tracked-work.board-setting.request", requestId: "r" };
  for (const accepted of [request, { ...request, change: { limit: 99 } }, { ...request, change: { projects: ["item-1", "item-1"] } }]) assert.deepEqual(parseClientMessage(accepted), accepted);
  for (const refused of [{ ...request, by: "operator" }, { ...request, change: { limit: 1, projcts: [] } }, { ...request, change: { limit: 1.5 } }, { ...request, change: { projects: "item-1" } }]) assert.throws(() => parseClientMessage(refused), JSON.stringify(refused));
});

void test("a Claude sign-in link goes only to Anthropic with its own fields, and a refused code is in no error", () => {
  const link = `https://claude.ai/oauth/authorize?code=true&redirect_uri=${encodeURIComponent("https://console.anthropic.com/oauth/code/callback")}&state=s`;
  assert.equal(claudeSignInUrl.safeParse(link).success, true);
  for (const other of [link.replace("claude.ai", "claude.example"), `${link}&login_hint=a`, `${link}&state=t`, link.replace("console.anthropic.com", "example.invalid"), link.replace("state=s", "state=a%40b")]) {
    assert.equal(claudeSignInUrl.safeParse(other).success, false, other);
  }
  const refused = providerAccountsRequestSchema.safeParse({ balancer: "claude", op: "sign-in-code", attemptId: "a".repeat(22), code: "made up code" });
  assert.equal(refused.success, false);
  assert.doesNotMatch(refused.error.message, /made up code/u);
});

void test("each key field refuses the other provider's key", () => {
  const made = (...parts: string[]) => [...parts, "made", "up", "0123456789"].join("-");
  for (const [shape, key, claude, gemini] of [
    ["Anthropic", made("sk", "ant"), undefined, "not-google-key"],
    ["another provider", made("sk"), "not-anthropic-key", "not-google-key"],
    ["neither", made("google"), "not-anthropic-key", undefined],
  ] as const) {
    assert.deepEqual([otherProvidersKey("claude", key), otherProvidersKey("gemini", key)], [claude, gemini], shape);
    assert.equal(otherProvidersKey("codex", key), shape === "another provider" ? undefined : "not-openai-key", shape);
  }
});

void test("the Google sign-in link is Google's own address with its own redirect", () => {
  const fields = { redirect_uri: "http://localhost:51121/oauth-callback", scope: "https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/aicode", state: "made-up" };
  const link = (change: Record<string, string> = {}, base = "https://accounts.google.com/o/oauth2/v2/auth") => `${base}?${new URLSearchParams({ ...fields, ...change }).toString()}`;
  assert.equal(googleSignInUrl.safeParse(link()).success, true);
  for (const refused of [link({}, "https://accounts.google.example/o/oauth2/v2/auth"), link({ redirect_uri: "http://localhost:51122/oauth-callback" }),
    link({ extra: "1" }), link({ state: "a/b" }), `${link()}&state=again`]) assert.equal(googleSignInUrl.safeParse(refused).success, false, refused);
});

void test("every refused switch step has its fixed words", () => {
  // Written out by hand, so a word added or changed in the table fails here until it is decided.
  assert.deepEqual(AGENT_SWITCH_REFUSALS, {
    unsupported: "This connector saves no switch",
    notBuilt: "Not built yet",
    running: "The switch is still running",
    waiting: "Still waiting for Herdr",
    notFound: "No such switch",
    unrecorded: "Could not record the cancel",
    unreadable: "Saved agents unreadable",
    open: "A switch is already open",
    twice: "Conversation saved twice",
    twoPanes: "Conversation open twice",
    changed: "Conversation changed",
    bypass: "Bypass not allowed here",
    gone: "Agent gone",
    unnamed: "Give it a name first",
    folder: "Folder unread",
    process: "Process unread",
    paneUnread: "Pane unread",
    processChanged: "Process changed",
    folderUnavailable: "Folder unavailable",
    nameTaken: "Agent name is taken",
    conversationUnavailable: "Conversation unavailable",
    conversationUnreadable: "Conversation unreadable",
    profile: "Claude profile unavailable",
    codexProfile: "Codex profile is pinned",
    routeChanged: "Sign-in route changed",
    signIn: "Sign-in unavailable",
    paidChanged: "Paid key changed",
    paidUnreadable: "Paid key unreadable",
    grokChanged: "Grok account changed",
    grokUnreadable: "Grok account unreadable",
    launchUnreadable: "Could not recognize Claude in this pane",
    github: "GitHub worktree unavailable",
    trust: "Claude workspace trust unconfirmed",
    codexTrust: "Codex workspace trust unconfirmed",
    codexHooksUnread: "Codex hook trust unread",
    codexHooksReview: "Codex hooks need review",
    codexLaunchUnreadable: "Could not recognize Codex in this pane",
    geminiTrust: "Gemini workspace trust unconfirmed",
    museTrust: "Muse workspace trust unconfirmed",
    busy: "Agent is busy", question: "A question is waiting", geminiElsewhere: "Another Gemini agent runs here",
    draft: "Input box is not empty",
    input: "Input box unreadable",
    modeUnread: "Cairn can't read this agent's permission mode",
    outsideChild: "Shell has another child",
    tree: "Process tree unreadable",
    endUnrecorded: "Could not record the end",
    endUnconfirmed: "Could not confirm the agent ended",
    endLate: "End took too long",
    endFailed: "Could not end the agent",
    backgroundTask: "A background task is running",
    queued: "A message is queued",
    sameMode: "Already runs that permission mode",
    sameModel: "Already runs that model",
    sameSpeed: "Already runs at that speed",
    otherSpeed: "Codex started at another speed",
    speedUnread: "Codex speed unread",
    anotherModelQueued: "Another model is already queued",
    previousModelUnknown: "Previous model unknown",
    modelNotServed: "That model is not served here",
    modelsUnread: "Model list unread",
    modelNotPassed: "The start would not pass the model",
  });
});

void test("urgent agent messages validate the fault reason and prompt receipt", () => {
  const urgent: LiveFault = { kind: "live-fault", reason: "Service stopped" };
  const request = { type: "agent.message.request", requestId: "fault", agent: "orch", question: false,
    text: "Fault details", senderRef: { kind: "pane", value: "pane" }, urgent };
  assert.deepEqual(parseClientMessage(request), request);
  for (const invalid of [{ kind: "other" }, { reason: "" }, { reason: " " }, { reason: "One\nTwo" },
    { reason: "One\n" }, { reason: "One\u0085Two" }, { reason: "One\u2028Two" }, { reason: "One\u200dTwo" }, { reason: "A".repeat(201) }, { extra: true }]) {
    assert.throws(() => parseClientMessage({ ...request, urgent: { ...urgent, ...invalid } }), ZodError);
  }
  assert.throws(() => parseClientMessage({ ...request, extra: true }), ZodError);
  const result = { type: "agent.message.result", requestId: "fault", outcome: "delivered" };
  for (const urgentPrompt of ["typed", "pending", "unconfirmed"]) {
    assert.deepEqual(parseServerMessage({ ...result, urgentPrompt }), { ...result, urgentPrompt });
  }
  assert.throws(() => parseServerMessage({ ...result, urgentPrompt: "other" }), ZodError);
  const prompt = { type: "session.prompt", requestId: "rpt", nodeId: "n", sessionId: "s", epoch: 1, prompt: "hi" };
  for (const kind of ["live-fault", "operator-waiting"] as const) {
    assert.deepEqual(parseClientMessage({ ...prompt, urgent: { kind, reason: "Needs attention" } }),
      { ...prompt, urgent: { kind, reason: "Needs attention" } });
  }
  assert.throws(() => parseClientMessage({ ...prompt, urgent: { kind: "other", reason: "Needs attention" } }), ZodError);
  assert.throws(() => parseClientMessage({ ...prompt, urgent: { kind: "operator-waiting", reason: "One\nTwo" } }), ZodError);
});

void test("every Grok model in the contract table lists its exact limits and levels", () => {
  assert.deepEqual(Object.keys(GROK_MODELS), ["grok-4.7", "grok-5-beta"]);
  assert.deepEqual(GROK_MODELS, {
    "grok-4.7": { contextWindow: 500_000, levels: ["low", "medium", "high", "xhigh"], defaultLevel: "high", autoCompactTokenLimit: 180_000 },
    "grok-5-beta": { contextWindow: 576_000, levels: ["low", "medium", "high", "max"], defaultLevel: "medium", autoCompactTokenLimit: 240_000 },
  });
  assert.equal(grokModelLimits("paid-grok/grok-4.7"), GROK_MODELS["grok-4.7"]);
  assert.equal(grokModelLimits("grok-5-beta"), GROK_MODELS["grok-5-beta"]);
  assert.equal(grokModelLimits("gpt-5.5"), undefined);
  assert.equal(grokModelLimits("toString"), undefined);
  for (const cause of [paidConversationCause("grok"), paidModelCause("grok", "not-served"), paidModelCause("grok", "unreadable")]) {
    assert.equal(isStartRefusalCause(cause), true, cause);
    assert.doesNotMatch(cause, /paid key/iu);
  }
});
