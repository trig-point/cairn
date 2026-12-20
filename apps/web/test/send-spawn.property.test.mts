import assert from "node:assert/strict";
import test from "node:test";

import fc from "fast-check";
import type { ServerMessage } from "@cairn/contract";

import { SendStateStore } from "../src/features/send/state.ts";
import { SpawnStateStore } from "../src/features/spawn/state.ts";

const propertyRunCount = 250;
const sendRequestId = "send-property";
const spawnRequestId = "spawn-property";

type GeneratedMessage =
  | { readonly kind: "input-accepted"; readonly requestId: string; readonly sessionId: string }
  | { readonly kind: "prompt-accepted"; readonly requestId: string; readonly sessionId: string }
  | { readonly kind: "delivery-unconfirmed"; readonly requestId: string }
  | { readonly kind: "error"; readonly requestId: string; readonly code: "no-lease" | "not-implemented" }
  | { readonly kind: "spawned"; readonly requestId: string };

type GeneratedOperation =
  | { readonly kind: "message"; readonly message: GeneratedMessage }
  | { readonly kind: "connection-lost" };

const requestIds = [sendRequestId, spawnRequestId, "foreign-request"] as const;
const messageArbitrary: fc.Arbitrary<GeneratedMessage> = fc.oneof(
  fc.record({
    kind: fc.constant("input-accepted" as const),
    requestId: fc.constantFrom(...requestIds),
    sessionId: fc.constantFrom("session-a", "foreign-session"),
  }),
  fc.record({
    kind: fc.constant("prompt-accepted" as const),
    requestId: fc.constantFrom(...requestIds),
    sessionId: fc.constantFrom("session-a", "foreign-session"),
  }),
  fc.record({
    kind: fc.constant("delivery-unconfirmed" as const),
    requestId: fc.constantFrom(...requestIds),
  }),
  fc.record({
    kind: fc.constant("error" as const),
    requestId: fc.constantFrom(...requestIds),
    code: fc.constantFrom("no-lease" as const, "not-implemented" as const),
  }),
  fc.record({
    kind: fc.constant("spawned" as const),
    requestId: fc.constantFrom(...requestIds),
  }),
);

const operationArbitrary: fc.Arbitrary<GeneratedOperation> = fc.oneof(
  messageArbitrary.map((message): GeneratedOperation => ({ kind: "message", message })),
  fc.constant({ kind: "connection-lost" as const }),
);

function toWireMessage(message: GeneratedMessage): ServerMessage {
  switch (message.kind) {
    case "input-accepted":
      return {
        type: "input.accepted",
        requestId: message.requestId,
        sessionId: message.sessionId,
        epoch: 1,
      };
    case "prompt-accepted":
      return {
        type: "prompt.accepted",
        requestId: message.requestId,
        sessionId: message.sessionId,
        epoch: 1,
        startedBy: "text",
      };
    case "delivery-unconfirmed":
      return {
        type: "error",
        requestId: message.requestId,
        code: "delivery-unconfirmed",
        message: "could not tell",
      };
    case "error":
      return {
        type: "error",
        requestId: message.requestId,
        code: message.code,
        message: "wire error",
      };
    case "spawned":
      return {
        type: "agent.spawned",
        occurrenceId: "occurrence-agent-new",
        requestId: message.requestId,
        nodeId: "machine-a",
        agentId: "agent-new",
        name: "new-agent",
        sessionId: "session-new",
        paneId: "pane-new",
        parentAgentId: null,
      };
  }
}

void test("property: request correlation prevents foreign messages from changing send or spawn state", () => {
  const details = fc.check(
    fc.property(
      fc.array(operationArbitrary, { minLength: 1, maxLength: 50 }),
      (operations) => {
        const sendStore = new SendStateStore();
        const spawnStore = new SpawnStateStore();
        sendStore.begin({
          requestId: sendRequestId,
          kind: "input",
          nodeId: "machine-a",
          sessionId: "session-a",
          text: "run tests",
        });
        spawnStore.begin({
          requestId: spawnRequestId,
          machine: "machine-a",
          name: "new-agent",
          kind: "codex",
          workingDirectory: "/workspace",
          parentAgentId: null,
          parentNodeId: null,
          model: "",
          effort: "",
        });

        for (const operation of operations) {
          const previousSendRecord = sendStore.get(sendRequestId);
          const previousSpawnRecord = spawnStore.get(spawnRequestId);
          if (operation.kind === "connection-lost") {
            sendStore.markConnectionLost();
            spawnStore.markConnectionLost();
          } else {
            const wireMessage = toWireMessage(operation.message);
            sendStore.receive(wireMessage);
            spawnStore.receive(wireMessage);
          }

          const sendRecord = sendStore.get(sendRequestId);
          const spawnRecord = spawnStore.get(spawnRequestId);
          assert.ok(sendRecord);
          assert.ok(spawnRecord);
          if (operation.kind === "message") {
            if (operation.message.requestId !== sendRequestId) {
              assert.deepEqual(sendRecord, previousSendRecord);
            }
            if (operation.message.requestId !== spawnRequestId) {
              assert.deepEqual(spawnRecord, previousSpawnRecord);
            }
          }
          if (previousSendRecord !== undefined && isTerminalSendStatus(previousSendRecord.status)) {
            assert.deepEqual(sendRecord, previousSendRecord);
          }
          if (previousSpawnRecord !== undefined && isTerminalSpawnStatus(previousSpawnRecord.status)) {
            assert.deepEqual(spawnRecord, previousSpawnRecord);
          }
        }
      },
    ),
    { numRuns: propertyRunCount },
  );

  assert.equal(details.failed, false, String(details.errorInstance));
  assert.equal(details.numRuns, propertyRunCount);
  console.log(`send/spawn request property generated cases=${details.numRuns}`);
});

function isTerminalSendStatus(status: string): boolean {
  return status === "seen"
    || status === "started"
    || status === "pending"
    || status === "failed"
    || status === "unknown";
}

function isTerminalSpawnStatus(status: string): boolean {
  return status === "acknowledged" || status === "failed" || status === "unknown";
}
