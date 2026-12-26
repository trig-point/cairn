import assert from "node:assert/strict";
import test from "node:test";

import type { AgentSpawnedMessage } from "@cairn/contract";

import { webConfig } from "../src/app/config.ts";
import { SendStateStore } from "../src/features/send/state.ts";
import {
  emptySpawnDraft,
  readStoredSpawnDraft,
  SpawnStateStore,
  updateSpawnDraft,
  writeSpawnDraft,
} from "../src/features/spawn/state.ts";

const sendInput = {
  requestId: "input-request",
  kind: "input" as const,
  nodeId: "machine-a",
  sessionId: "session-a",
  text: "run tests",
};

const spawnDraft = {
  requestId: "spawn-request",
  machine: "machine-a",
  name: "new-agent",
  kind: "codex",
  workingDirectory: "/workspace",
  parentAgentId: "parent-agent",
  parentNodeId: "machine-a",
  model: "",
  effort: "",
};

function spawnAcknowledgement(requestId = spawnDraft.requestId): AgentSpawnedMessage {
  return {
    type: "agent.spawned",
    occurrenceId: "occurrence-agent-new",
    requestId,
    nodeId: spawnDraft.machine,
    agentId: "agent-new",
    name: spawnDraft.name,
    sessionId: "session-new",
    paneId: "pane-new",
    parentAgentId: spawnDraft.parentAgentId,
  };
}

void test("send store records input and prompt as sent until its own acceptance", () => {
  const store = new SendStateStore({ now: () => "2026-09-06T12:00:00.000Z" });
  store.begin(sendInput);
  store.begin({ ...sendInput, requestId: "prompt-request", kind: "prompt", text: "inspect this" });

  assert.equal(store.get(sendInput.requestId)?.status, "sent");
  assert.equal(store.get("prompt-request")?.status, "sent");
  store.receive({
    type: "input.accepted",
    requestId: sendInput.requestId,
    sessionId: sendInput.sessionId,
    epoch: 1,
  });
  store.receive({
    type: "prompt.accepted",
    requestId: "prompt-request",
    sessionId: sendInput.sessionId,
    epoch: 1,
    startedBy: "text",
  });

  // Test contract corrected because: prompt.accepted is now the prompt's started stage (CAI-2038).
  assert.equal(store.get(sendInput.requestId)?.status, "seen");
  assert.equal(store.get("prompt-request")?.status, "started");
});

void test("delivery-unconfirmed is not seen, while other errors retain their code", () => {
  const store = new SendStateStore();
  store.begin(sendInput);
  store.begin({ ...sendInput, requestId: "failed-request", kind: "prompt" });

  store.receive({
    type: "error",
    requestId: sendInput.requestId,
    code: "delivery-unconfirmed",
    message: "could not tell",
  });
  store.receive({
    type: "error",
    requestId: "failed-request",
    code: "not-implemented",
    message: "unsupported",
  });

  assert.equal(store.get(sendInput.requestId)?.status, "not-seen");
  assert.deepEqual(store.get("failed-request"), {
    id: "failed-request",
    requestId: "failed-request",
    kind: "prompt",
    nodeId: sendInput.nodeId,
    sessionId: sendInput.sessionId,
    text: sendInput.text,
    sentAt: store.get("failed-request")?.sentAt,
    status: "failed",
    errorCode: "not-implemented",
    errorMessage: "unsupported",
  });
});

// Test contract corrected because: a late write confirmation is the delivered stage, not a start,
// so it arrives as prompt.pending and moves the unconfirmed prompt to pending (CAI-2038).
void test("a late prompt acknowledgement corrects an unconfirmed delivery", () => {
  const store = new SendStateStore({ now: () => "2026-09-20T02:27:52.523Z" });
  store.begin({
    requestId: "late-prompt",
    kind: "prompt",
    nodeId: "machine-a",
    sessionId: "session-a",
    text: "/model",
  });
  store.receive({
    type: "error",
    requestId: "late-prompt",
    code: "delivery-unconfirmed",
    message: "the prompt may have landed; check the pane before sending again",
  });
  assert.equal(store.get("late-prompt")?.status, "not-seen");

  assert.equal(store.receive({
    type: "prompt.pending",
    requestId: "late-prompt",
    sessionId: "session-a",
    epoch: 7,
    waitedMs: 12_000,
    deliveryNote: "delivery confirmed after the initial unconfirmed result; start not observed",
  }), true);
  assert.deepEqual(store.get("late-prompt"), {
    id: "late-prompt",
    requestId: "late-prompt",
    kind: "prompt",
    nodeId: "machine-a",
    sessionId: "session-a",
    text: "/model",
    sentAt: "2026-09-20T02:27:52.523Z",
    status: "pending",
    waitedMs: 12_000,
    deliveryNote: "delivery confirmed after the initial unconfirmed result; start not observed",
  });
});

void test("seen and failed sends do not regress, while socket loss marks pending sends unknown", () => {
  const store = new SendStateStore();
  store.begin(sendInput);
  store.begin({ ...sendInput, requestId: "pending-request" });
  store.begin({ ...sendInput, requestId: "failed-request", kind: "prompt" });
  store.receive({
    type: "input.accepted",
    requestId: sendInput.requestId,
    sessionId: sendInput.sessionId,
    epoch: 1,
  });
  store.receive({
    type: "error",
    requestId: "failed-request",
    code: "not-implemented",
    message: "unsupported",
  });
  store.markConnectionLost();
  store.receive({
    type: "input.accepted",
    requestId: sendInput.requestId,
    sessionId: sendInput.sessionId,
    epoch: 1,
  });

  assert.equal(store.get(sendInput.requestId)?.status, "seen");
  assert.equal(store.get("pending-request")?.status, "unknown");
  assert.equal(store.get("pending-request")?.unknownReason, "connection lost while pending");

  assert.equal(store.get("failed-request")?.status, "failed");
  const failedRecord = store.get("failed-request");
  assert.ok(failedRecord);
  store.receive({
    type: "input.accepted",
    requestId: "failed-request",
    sessionId: sendInput.sessionId,
    epoch: 1,
  });
  assert.deepEqual(store.get("failed-request"), failedRecord);
});

void test("spawn store stays pending until its own spawned acknowledgement", () => {
  const store = new SpawnStateStore({ now: () => "2026-09-06T12:00:00.000Z" });
  store.begin(spawnDraft);
  store.receive({
    ...spawnAcknowledgement("foreign-request"),
  });
  assert.equal(store.get(spawnDraft.requestId)?.status, "pending");

  store.receive(spawnAcknowledgement());
  assert.equal(store.get(spawnDraft.requestId)?.status, "acknowledged");
  assert.equal(store.get(spawnDraft.requestId)?.spawnedAgent?.sessionId, "session-new");
});

void test("spawn errors are correlated and validation errors retain their field path", () => {
  const store = new SpawnStateStore();
  store.begin(spawnDraft);
  store.receive({
    type: "error",
    requestId: spawnDraft.requestId,
    code: "validation-failed",
    fieldPath: "kind",
    message: "unsupported kind",
  });

  assert.deepEqual(store.get(spawnDraft.requestId), {
    ...spawnDraft,
    sentAt: store.get(spawnDraft.requestId)?.sentAt,
    status: "failed",
    stage: "sent",
    errorCode: "validation-failed",
    errorMessage: "unsupported kind",
    errorFieldPath: "kind",
  });
});

void test("pending spawns become unknown on socket loss", () => {
  const store = new SpawnStateStore();
  store.begin(spawnDraft);
  store.markConnectionLost();

  assert.equal(store.get(spawnDraft.requestId)?.status, "unknown");
  assert.equal(store.get(spawnDraft.requestId)?.unknownReason, "connection lost while spawn was pending");
});

void test("changing the spawn machine keeps a parent chosen on another machine", () => {
  const updatedDraft = updateSpawnDraft(
    {
      ...emptySpawnDraft,
      machine: "machine-a",
      parentAgentId: "parent-agent",
      parentNodeId: "machine-c",
      model: "",
      effort: "",
    },
    "machine",
    "machine-b",
  );

  assert.equal(updatedDraft.machine, "machine-b");
  assert.equal(updatedDraft.parentAgentId, "parent-agent");
  assert.equal(updatedDraft.parentNodeId, "machine-c");
  assert.equal(updatedDraft.workingDirectory, "");
});

void test("spawn draft storage accepts valid shape and rejects malformed shape", () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string): string | null => values.get(key) ?? null,
    setItem: (key: string, value: string): void => {
      values.set(key, value);
    },
    removeItem: (key: string): void => {
      values.delete(key);
    },
  };
  const draft = {
    machine: "machine-a",
    name: "child-agent",
    kind: "codex",
    workingDirectory: "/workspace",
    parentAgentId: null,
    parentNodeId: null,
    model: "",
    effort: "",
  };

  writeSpawnDraft(draft, storage);
  assert.deepEqual(readStoredSpawnDraft(storage), draft);
  values.set(webConfig.spawnDraftStorageKey, "[]");
  assert.deepEqual(readStoredSpawnDraft(storage), {});
});

void test("send store scopes records and rejects duplicate or unrelated messages", () => {
  const protocolErrors: Error[] = [];
  const store = new SendStateStore({ onProtocolError: (error) => protocolErrors.push(error) });
  store.begin(sendInput);
  store.begin({ ...sendInput, requestId: "other-session", sessionId: "session-other" });

  assert.deepEqual(
    store.list(sendInput.nodeId, sendInput.sessionId).map((record) => record.requestId),
    [sendInput.requestId],
  );
  assert.deepEqual(
    store.list(sendInput.nodeId, "session-other").map((record) => record.requestId),
    ["other-session"],
  );
  assert.deepEqual(store.list("machine-other", sendInput.sessionId), []);
  assert.equal(store.begin(sendInput), false);
  assert.equal(protocolErrors.length, 1);
  assert.equal(store.receive({ type: "error", code: "no-lease", message: "unrelated" }), false);
  assert.equal(store.receive({
    type: "prompt.accepted",
    requestId: sendInput.requestId,
    sessionId: sendInput.sessionId,
    epoch: 1,
    startedBy: "text",
  }), false);
  assert.equal(store.get(sendInput.requestId)?.status, "sent");
  assert.equal(store.markRequestUnknown("send-input-not-found", "missing"), false);
  assert.equal(store.markRequestUnknown(sendInput.requestId, "socket was not ready"), true);
});

void test("spawn store acknowledges a null-session reply and keeps its identity", () => {
  // Red: restore the null-session early return in receive() and the record stays pending
  // forever, because no later agent.spawned arrives for the same request id.
  const store = new SpawnStateStore({ now: () => "2026-09-06T12:00:00.000Z" });
  const notifications: number[] = [];
  store.subscribe(() => notifications.push(notifications.length));
  store.begin(spawnDraft);
  notifications.length = 0;

  const consumed = store.receive({
    ...spawnAcknowledgement(),
    sessionId: null,
  });

  assert.equal(consumed, true);
  assert.equal(store.get(spawnDraft.requestId)?.status, "acknowledged");
  assert.equal(store.get(spawnDraft.requestId)?.spawnedAgent?.sessionId, null);
  assert.equal(store.get(spawnDraft.requestId)?.spawnedAgent?.agentId, "agent-new");
  assert.deepEqual(notifications, [0]);
});
