import assert from "node:assert/strict";
import test from "node:test";
import { LEASE_RENEW_CAPABILITY, PROTOCOL_VERSION_MIN } from "@cairn/contract";

import { AnswerStateStore } from "../src/features/answer/state.ts";
import { LeaseStateStore } from "../src/features/lease/state.ts";
import { createLiveFleetSocketBridge } from "../src/features/transport/useLiveFleetSource.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";

const leaseKey = {
  nodeId: "machine-a",
  sessionId: "session-a",
} as const;

void test("opening a queued question sends explicit intent through the answer transport", () => {
  const { bridge, sentPayloads } = createAnswerBridgeFixture();
  assert.ok(bridge.sendAnswer(leaseKey, "agent-a", "question-footer", 4, "Open", false, true));
  const message = JSON.parse(sentPayloads.at(-1) ?? "null") as Record<string, unknown>;
  assert.equal(message.type, "agent.question.answer");
  assert.equal(message.open, true);
  assert.equal(message.answer, "Open");
  assert.equal(message.freeText, undefined);
});

function createAnswerBridgeFixture(sendResult = true, protocolVersion = PROTOCOL_VERSION_MIN): {
  bridge: ReturnType<typeof createLiveFleetSocketBridge>;
  answerStore: AnswerStateStore;
  sentPayloads: string[];
} {
  const sentPayloads: string[] = [];
  // The hello always goes out; sendResult governs only the sends a test makes afterwards.
  let sendSucceeds = true;
  const leaseStore = new LeaseStateStore();
  const answerStore = new AnswerStateStore({ now: () => "2026-09-10T16:00:00.000Z" });
  const bridge = createLiveFleetSocketBridge(
    new LiveFleetSource(),
    {
      sendRef: {
        current: (payload: string): boolean => {
          sentPayloads.push(payload);
          return sendSucceeds;
        },
      },
      closeForReconnectRef: { current: (): void => undefined },
    },
    leaseStore,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    answerStore,
  );
  bridge.callbacks.onOpen({} as Event, () => true, () => undefined);
  const hello = JSON.parse(sentPayloads.at(-1) ?? "null") as { type: string; requestId: string };
  assert.equal(hello.type, "hello");
  deliverMessage(bridge, {
    type: "hello.ack",
    requestId: hello.requestId,
    protocolVersion,
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: protocolVersion },
    capabilities: [LEASE_RENEW_CAPABILITY],
    ownerId: "operator",
    nodeId: "machine-a",
  });
  leaseStore.beginClaim(leaseKey, "claim-request");
  leaseStore.receive({
    type: "lease.granted",
    nodeId: leaseKey.nodeId,
    requestId: "claim-request",
    sessionId: leaseKey.sessionId,
    ownerId: "operator",
    epoch: 4,
    expiresAt: "2026-09-10T16:05:00.000Z",
  });
  sentPayloads.length = 0;
  sendSucceeds = sendResult;
  return { bridge, answerStore, sentPayloads };
}

function deliverMessage(
  bridge: ReturnType<typeof createLiveFleetSocketBridge>,
  message: object,
): void {
  bridge.callbacks.onMessage({ data: JSON.stringify(message) } as MessageEvent);
}

void test("answer send carries the lease epoch and stays pending until accepted", () => {
  const fixture = createAnswerBridgeFixture();

  const requestId = fixture.bridge.sendAnswer(
    leaseKey,
    "agent-a",
    "question-a",
    4,
    "Production",
  );
  assert.notEqual(requestId, null);

  const payload = JSON.parse(fixture.sentPayloads[0] ?? "null") as Record<string, unknown>;
  assert.deepEqual(
    {
      type: payload.type,
      requestId: payload.requestId,
      nodeId: payload.nodeId,
      sessionId: payload.sessionId,
      agentId: payload.agentId,
      questionId: payload.questionId,
      epoch: payload.epoch,
      answer: payload.answer,
    },
    {
      type: "agent.question.answer",
      requestId,
      nodeId: leaseKey.nodeId,
      sessionId: leaseKey.sessionId,
      agentId: "agent-a",
      questionId: "question-a",
      epoch: 4,
      answer: "Production",
    },
  );
  assert.equal(fixture.answerStore.get(requestId ?? "")?.status, "sent");

  deliverMessage(fixture.bridge, {
    type: "question.answer.accepted",
    requestId,
    agentId: "agent-a",
    questionId: "question-a",
    outcome: "written",
  });
  assert.equal(fixture.answerStore.get(requestId ?? "")?.status, "accepted");
});

void test("stale answer errors are correlated to the question and shown as changed", () => {
  const fixture = createAnswerBridgeFixture();
  const requestId = fixture.bridge.sendAnswer(leaseKey, "agent-a", "question-a", 4, "Production");

  deliverMessage(fixture.bridge, {
    type: "error",
    requestId,
    code: "question-stale",
    message: "The question changed before the answer was applied",
  });

  assert.equal(fixture.answerStore.get(requestId ?? "")?.status, "question-changed");
  assert.equal(
    fixture.answerStore.get(requestId ?? "")?.errorMessage,
    "The question changed before the answer was applied",
  );
});

void test("answers require the current lease epoch and connection loss makes pending outcome unknown", () => {
  const fixture = createAnswerBridgeFixture();

  assert.equal(
    fixture.bridge.sendAnswer(leaseKey, "agent-a", "question-a", 3, "Production"),
    null,
  );
  assert.equal(fixture.sentPayloads.length, 0);

  const requestId = fixture.bridge.sendAnswer(leaseKey, "agent-a", "question-a", 4, "Production");
  fixture.bridge.callbacks.onClose({} as CloseEvent);

  assert.equal(fixture.answerStore.get(requestId ?? "")?.status, "unknown");
});

void test("a socket send failure records an unknown answer outcome instead of clearing it", () => {
  const fixture = createAnswerBridgeFixture(false);
  const requestId = fixture.bridge.sendAnswer(leaseKey, "agent-a", "question-a", 4, "Production");

  assert.notEqual(requestId, null);
  assert.equal(fixture.answerStore.get(requestId ?? "")?.status, "unknown");
  assert.equal(fixture.answerStore.get(requestId ?? "")?.answer, "Production");
});

void test("a free-text answer carries the marker, and an option answer leaves it off", () => {
  const fixture = createAnswerBridgeFixture();

  assert.notEqual(fixture.bridge.sendAnswer(leaseKey, "agent-a", "question-a", 4, "green please", true), null);
  assert.notEqual(fixture.bridge.sendAnswer(leaseKey, "agent-a", "question-b", 4, "Production"), null);

  const freeTextPayload = JSON.parse(fixture.sentPayloads[0] ?? "null") as Record<string, unknown>;
  const optionPayload = JSON.parse(fixture.sentPayloads[1] ?? "null") as Record<string, unknown>;
  assert.equal(freeTextPayload.freeText, true);
  assert.equal(freeTextPayload.answer, "green please");
  assert.equal("freeText" in optionPayload, false);
});
