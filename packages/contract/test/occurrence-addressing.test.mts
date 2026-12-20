import assert from "node:assert/strict";
import test from "node:test";

import { parseClientMessage, parseServerMessage } from "../src/index.ts";

const clientAddressedMessages = [
  {
    type: "pane.attach",
    requestId: "attach-request",
    nodeId: "node-1",
    paneId: "pane-1",
  },
  {
    type: "pane.detach",
    requestId: "detach-request",
    nodeId: "node-1",
    paneId: "pane-1",
  },
  {
    type: "lease.claim",
    requestId: "claim-request",
    nodeId: "node-1",
  },
  {
    type: "lease.release",
    requestId: "release-request",
    nodeId: "node-1",
    epoch: 3,
  },
] as const;

const serverAddressedMessages = [
  {
    type: "pane.attached",
    requestId: "attach-request",
    paneId: "pane-1",
    epoch: 1,
    sequence: 0,
  },
  {
    type: "pane.detached",
    requestId: "detach-request",
    paneId: "pane-1",
  },
  {
    type: "lease.granted",
    requestId: "claim-request",
    nodeId: "node-1",
    ownerId: "client-1",
    epoch: 3,
    expiresAt: "2026-09-16T00:00:00.000Z",
  },
  {
    type: "lease.rejected",
    requestId: "claim-request",
    nodeId: "node-1",
    reason: "already-owned",
    ownerId: "client-1",
    epoch: 3,
  },
  {
    type: "lease.released",
    requestId: "release-request",
    nodeId: "node-1",
    epoch: 3,
    reason: "released",
  },
  {
    type: "keys.accepted",
    requestId: "keys-request",
    nodeId: "node-1",
  },
] as const;

void test("every occurrence-addressed client control accepts exactly one address variant", () => {
  for (const message of clientAddressedMessages) {
    const sessionMessage = { ...message, sessionId: "session-1" };
    const occurrenceMessage = { ...message, occurrenceId: "occurrence-1" };
    assert.deepEqual(parseClientMessage(sessionMessage), sessionMessage);
    assert.deepEqual(parseClientMessage(occurrenceMessage), occurrenceMessage);
    assert.throws(() => parseClientMessage(message), { name: "ZodError" });
    assert.throws(
      () => parseClientMessage({ ...sessionMessage, occurrenceId: "occurrence-1" }),
      { name: "ZodError" },
    );
  }
});

void test("every occurrence-addressed server control accepts exactly one address variant", () => {
  for (const message of serverAddressedMessages) {
    const sessionMessage = { ...message, sessionId: "session-1" };
    const occurrenceMessage = { ...message, occurrenceId: "occurrence-1" };
    assert.deepEqual(parseServerMessage(sessionMessage), sessionMessage);
    assert.deepEqual(parseServerMessage(occurrenceMessage), occurrenceMessage);
    assert.throws(() => parseServerMessage(message), { name: "ZodError" });
    assert.throws(
      () => parseServerMessage({ ...sessionMessage, occurrenceId: "occurrence-1" }),
      { name: "ZodError" },
    );
  }
});

void test("occurrence.keys preserves arbitrary key bytes and its occurrence acknowledgement", () => {
  const request = {
    type: "occurrence.keys",
    requestId: "keys-request",
    nodeId: "node-1",
    agentId: "agent-1",
    occurrenceId: "occurrence-1",
    epoch: 3,
    data: "\u0000\u001b[B\r",
  } as const;
  assert.deepEqual(parseClientMessage(request), request);

  const acknowledgement = {
    type: "keys.accepted",
    requestId: request.requestId,
    nodeId: request.nodeId,
    occurrenceId: request.occurrenceId,
  } as const;
  assert.deepEqual(parseServerMessage(acknowledgement), acknowledgement);
});
