import assert from "node:assert/strict";
import test from "node:test";

import fc from "fast-check";
import type { ActionStage, ServerMessage } from "@cairn/contract";

import { SpawnStateStore, type SpawnDraft } from "../src/features/spawn/state.ts";
import {
  spawnDeliveredNotice,
  spawnErrorNotice,
  spawnStartUnconfirmedNotice,
} from "../src/features/spawn/statusCopy.ts";

const requestId = "spawn-stage-request";

void test("a busy profile read says to retry and nothing was created", () => {
  const store = new SpawnStateStore();
  store.prepareRequest(draft, requestId);
  store.receive({ type: "error", requestId, code: "spawn-failed", fieldPath: "profile", message: "profile-busy", dispatch: "not dispatched" });
  const record = store.get(requestId);
  assert.ok(record);
  assert.equal(spawnErrorNotice(record), "Cairn is busy. Try again. Nothing was created.");
});

void test("a busy placement says to retry and nothing was created", () => {
  const store = new SpawnStateStore();
  const request = store.prepareRequest({ ...draft, machine: "" }, requestId);
  assert.ok(request?.type === "agent.spawn.managed");
  store.receive({ type: "agent.spawn.placement", requestId, status: "reusable", message: "profile-busy (not dispatched)" });
  const record = store.get(requestId);
  assert.ok(record);
  assert.equal(spawnErrorNotice(record), "Cairn is busy. Try again. Nothing was created.");
});
const draft: SpawnDraft = {
  machine: "jetliner",
  name: "lane-one",
  kind: "codex",
  workingDirectory: "repo",
  parentAgentId: null,
  parentNodeId: null,
  model: "",
  effort: "",
};

const delivered: ServerMessage = {
  type: "agent.spawn.delivered",
  requestId,
  nodeId: "jetliner",
  name: "lane-one",
  paneId: "w3:p1",
};
const pending: ServerMessage = {
  type: "agent.spawn.pending",
  requestId,
  nodeId: "jetliner",
  name: "lane-one",
  paneId: "w3:p1",
  waitedMs: 180_000,
};
const spawned: ServerMessage = {
  type: "agent.spawned",
  requestId,
  nodeId: "jetliner",
  agentId: "terminal-1",
  name: "lane-one",
  sessionId: "session-1",
  paneId: "w3:p1",
  parentAgentId: null,
  occurrenceId: "occurrence-1",
};
const refused: ServerMessage = {
  type: "error",
  requestId,
  code: "agent-name-taken",
  message: "An agent named lane-one already exists on jetliner; pick another name",
};

function storeWith(...messages: readonly ServerMessage[]): SpawnStateStore {
  const store = new SpawnStateStore({ now: () => "2026-09-27T00:00:00.000Z" });
  store.begin({ ...draft, requestId });
  for (const message of messages) {
    store.receive(message);
  }
  return store;
}

void test("accepted keys with no session show delivered and not started, with the time waited", () => {
  const whileWaiting = storeWith(delivered).get(requestId);
  assert.equal(whileWaiting?.status, "pending");
  assert.equal(whileWaiting?.stage, "delivered");
  assert.equal(
    whileWaiting === undefined ? null : spawnDeliveredNotice(whileWaiting),
    "Delivered: jetliner created pane w3:p1; waiting for lane-one to start",
  );

  const settled = storeWith(delivered, pending).get(requestId);
  assert.equal(settled?.status, "start-unconfirmed");
  assert.equal(settled?.stage, "delivered");
  assert.equal(settled?.startWaitedMs, 180_000);
  assert.equal(
    settled === undefined ? null : spawnStartUnconfirmedNotice(settled),
    "Start unconfirmed",
  );
});

const stageRank: Readonly<Record<ActionStage, number>> = { sent: 0, delivered: 1, started: 2 };

void test("the page's spawn stage only moves forward and reads started only after agent.spawned", () => {
  fc.assert(fc.property(
    fc.array(fc.constantFrom(delivered, pending, spawned, refused), { maxLength: 6 }),
    (messages) => {
      const store = new SpawnStateStore();
      store.begin({ ...draft, requestId });
      let previous: ActionStage = "sent";
      let spawnedReceived = false;
      for (const message of messages) {
        const wasPending = store.get(requestId)?.status === "pending";
        store.receive(message);
        spawnedReceived ||= wasPending && message.type === "agent.spawned";
        const stage = store.get(requestId)?.stage ?? "sent";
        assert.ok(stageRank[stage] >= stageRank[previous], `${message.type} moved ${previous} back to ${stage}`);
        assert.equal(stage === "started", spawnedReceived);
        previous = stage;
      }
    },
  ), { numRuns: 300 });
});


void test("an unconfirmed automatic preview takes its node from a correlated saved replay", () => {
  const store = new SpawnStateStore();
  const request = store.prepareRequest({ ...draft, machine: "" }, "automatic")!;
  assert.ok(request.type === "agent.spawn.managed");
  assert.equal(request.placement.mode, "automatic");
  const result = { nodeId: "fixture-node", name: spawned.name, agentId: spawned.agentId, sessionId: spawned.sessionId,
    paneId: spawned.paneId, parentAgentId: spawned.parentAgentId, occurrenceId: spawned.occurrenceId };
  const reply = { type: "agent.spawn.placement", status: "replay", nodeId: result.nodeId, result } as const;
  assert.equal(store.receive({ ...reply, requestId: "unrelated" }), false);
  store.receive({ ...reply, requestId: request.requestId });
  assert.equal(store.get(request.requestId)?.status, "acknowledged");
  assert.equal(store.get(request.requestId)?.spawnedAgent?.nodeId, result.nodeId);
});

void test("retry after a failed start sends a fresh start ID", () => {
  const store = new SpawnStateStore();
  const preview = store.prepareRequest(draft, "preview");
  assert.ok(preview?.type === "agent.spawn.managed");
  const offer = {
    nodeId: draft.machine, startId: preview.placement.startId, kind: draft.kind,
    route: { label: "Own login", revision: "a".repeat(64) },
  };
  store.receive({ type: "agent.spawn.placement", requestId: preview.requestId, status: "confirm", offer });
  const confirmed = store.prepareRequest(draft, "confirmed", preview.requestId);
  assert.ok(confirmed?.type === "agent.spawn.managed");
  assert.deepEqual(confirmed.placement.confirmation, offer);
  store.receive({ type: "error", requestId: confirmed.requestId, code: "spawn-failed", message: "Agent exited after starting" });

  const retry = store.prepareRequest(draft, "retry", confirmed.requestId);
  assert.ok(retry?.type === "agent.spawn.managed");
  assert.notEqual(retry.placement.startId, confirmed.placement.startId);
  assert.equal(retry.placement.confirmation, undefined);
  assert.equal(store.prepareRequest(draft, "duplicate-retry", confirmed.requestId), undefined);
});

void test("a failed start keeps its reason after a late placement reply", () => {
  for (const [message, notice] of [
    ["Agent exited after starting (request=spawn-3)", "Agent exited after starting"],
    [
      "Model gateway unreachable (agent.start request=spawn-3). close unconfirmed, pane w3:p1 is possibly live: daemon refused (pane.close request=spawn-4)",
      "Model gateway unreachable. close unconfirmed, pane w3:p1 is possibly live: daemon refused",
    ],
  ] as const) {
    const store = new SpawnStateStore();
    store.prepareRequest(draft, requestId);
    store.receive(delivered);
    store.receive({ type: "error", requestId, code: "spawn-failed", message });
    assert.equal(store.receive({ type: "agent.spawn.placement", requestId, status: "consumed" }), false);
    const record = store.get(requestId);
    assert.ok(record);
    assert.equal(spawnErrorNotice(record), notice);
  }
});

void test("a signed-out start names the CLI and machine from the refusal", () => {
  for (const { kind, message, notice } of [
    {
      kind: "claude",
      message: "Claude Code is not signed in on fixture-host; run claude auth login (request=spawn-3)",
      notice: "Claude is signed out on fixture-host.",
    },
    {
      kind: "codex",
      message: "Codex is not signed in on fixture-host; run codex login (request=spawn-3). close unconfirmed, pane w3:p1 is possibly live: daemon refused",
      notice: "Codex is signed out on fixture-host. close unconfirmed, pane w3:p1 is possibly live: daemon refused",
    },
  ]) {
    const store = new SpawnStateStore();
    store.prepareRequest({ ...draft, machine: "", kind }, requestId);
    store.receive({ type: "error", requestId, code: "spawn-failed", message });
    const record = store.get(requestId);
    assert.ok(record);
    assert.equal(spawnErrorNotice(record), notice);
  }
});

void test("an unknown start asks the operator to check the fleet list", () => {
  const store = new SpawnStateStore();
  store.prepareRequest({ ...draft, machine: "" }, requestId);
  store.receive({ ...delivered, nodeId: "fixture-host" });
  store.markConnectionLost();
  const record = store.get(requestId);
  assert.ok(record);
  assert.equal(
    spawnErrorNotice(record),
    "Delivered: fixture-host created pane w3:p1. connection lost while spawn was pending. Couldn't confirm the start. Check the fleet list before trying again.",
  );

  store.prepareRequest(draft, "missing-receipt", requestId);
  store.receive({
    type: "agent.spawn.placement", requestId: "missing-receipt", status: "consumed", nodeId: draft.machine,
    message: "profile-unverified (request=create-3)",
  });
  const missingReceipt = store.get("missing-receipt");
  assert.ok(missingReceipt);
  assert.equal(
    spawnErrorNotice(missingReceipt),
    "Agent profile could not be verified. Couldn't confirm the start. Check the fleet list before trying again.",
  );
});

// Test contract corrected because: SpawnForm already hides gemini under Automatic, and silent undefined from prepareRequest gave no outcome.
void test("gemini sends direct agent.spawn on an explicit machine", () => {
  const store = new SpawnStateStore();
  assert.deepEqual(store.prepareRequest({ ...draft, kind: "gemini" }, "direct-gemini"), {
    type: "agent.spawn", requestId: "direct-gemini", nodeId: draft.machine, name: draft.name, kind: "gemini", workingDirectory: draft.workingDirectory, parentAgentId: null,
  });
});

void test("a resumed Muse conversation goes to the chosen machine as a direct agent.spawn", () => {
  const sent = new SpawnStateStore().prepareRequest({ ...draft, kind: "muse", resumeSessionId: "session-a" }, "direct-muse") as Readonly<{ type: string; nodeId?: string; resumeSessionId?: string }>;
  assert.deepEqual([sent.type, sent.nodeId, sent.resumeSessionId], ["agent.spawn", draft.machine, "session-a"]);
});

void test("muse sends direct agent.spawn on an explicit machine", () => {
  const message = new SpawnStateStore().prepareRequest({ ...draft, kind: "muse" }, "direct-muse");
  assert.equal(message?.type, "agent.spawn");
});

void test("an unconfirmed direct gemini spawn releases the form for a new spawn", () => {
  const store = new SpawnStateStore();
  assert.equal(store.prepareRequest({ ...draft, kind: "gemini" }, "direct-pending")?.type, "agent.spawn");
  assert.equal(store.activeRequestId, "direct-pending");
  store.receive({ ...pending, requestId: "direct-pending" });
  assert.equal(store.get("direct-pending")?.status, "start-unconfirmed");
  assert.equal(store.activeRequestId, null);
  assert.equal(store.prepareRequest(draft, "follow-up")?.type, "agent.spawn.managed");
});

void test("a direct gemini spawn that loses its connection releases the form for a new spawn", () => {
  const store = new SpawnStateStore();
  assert.equal(store.prepareRequest({ ...draft, kind: "gemini" }, "direct-lost")?.type, "agent.spawn");
  store.markConnectionLost();
  assert.equal(store.get("direct-lost")?.status, "unknown");
  assert.equal(store.activeRequestId, null);
  assert.equal(store.prepareRequest(draft, "after-drop")?.type, "agent.spawn.managed");
});
