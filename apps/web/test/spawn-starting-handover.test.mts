import assert from "node:assert/strict";
import test from "node:test";

import type { AgentSpawnedMessage } from "@cairn/contract";

import { SpawnStateStore } from "../src/features/spawn/state.ts";
import {
  handoverDeparted,
  handoverSessionId,
  pinnedOccurrenceView,
  spawnDestination,
} from "../src/features/spawn/handover.ts";
import { spawnStartedState, spawnStartingNotice } from "../src/features/spawn/statusCopy.ts";
import { reduceFleetMessage } from "../src/shared/fleet/liveMapper.ts";
import type { FleetSnapshot } from "../src/shared/fleet/model.ts";

const observedAt = "2026-09-06T12:00:00.000Z";

function emptySnapshot(): FleetSnapshot {
  return {
    agents: [],
    feeds: [],
    departures: [],
    transport: { state: "connecting", since: null, reason: null },
  };
}

function startingSpawn(overrides: Partial<AgentSpawnedMessage> = {}): AgentSpawnedMessage {
  return {
    type: "agent.spawned",
    occurrenceId: "occurrence-lane-one",
    requestId: "spawn-request-1",
    nodeId: "machine-a",
    agentId: "lane-one",
    name: "docs-gardener",
    sessionId: null,
    paneId: "pane-lane-one",
    parentAgentId: null,
    ...overrides,
  };
}

function beganDraft(store: SpawnStateStore): void {
  store.begin({
    requestId: "spawn-request-1",
    machine: "machine-a",
    name: "docs-gardener",
    kind: "codex",
    workingDirectory: "/workspace/project",
    parentAgentId: null,
    parentNodeId: null,
    model: "",
    effort: "",
  });
}

void test("a null-session agent.spawned acknowledges the record by machine and agent id", () => {
  const store = new SpawnStateStore({ now: () => observedAt });
  beganDraft(store);

  assert.equal(store.receive(startingSpawn()), true);

  const record = store.get("spawn-request-1");
  assert.equal(record?.status, "acknowledged");
  assert.equal(record?.spawnedAgent?.agentId, "lane-one");
  assert.equal(record?.spawnedAgent?.sessionId, null);
});

void test("R1: a null-session spawn immediately targets its occurrence route", () => {
  assert.deepEqual(spawnDestination(emptySnapshot(), startingSpawn()), {
    kind: "pre-session",
    nodeId: "machine-a",
    agentId: "lane-one",
    occurrenceId: "occurrence-lane-one",
  });
});

void test("a live blocked state overrides a ready acknowledgement after hand-over", () => {
  const store = new SpawnStateStore({ now: () => observedAt });
  beganDraft(store);
  store.receive(startingSpawn({ startedState: "interactive_ready" }));
  const record = store.get("spawn-request-1");
  assert.ok(record);

  const snapshot = reduceFleetMessage(emptySnapshot(), {
    type: "agent.state",
    occurrenceId: "occurrence-lane-one",
    nodeId: "machine-a",
    agentId: "lane-one",
    name: "docs-gardener",
    sessionId: "session-lane-one",
    paneId: "pane-lane-one",
    parentAgentId: null,
    questionId: null,
    state: "blocked",
  }, observedAt);
  const liveAgent = snapshot.agents[0];
  assert.ok(liveAgent);

  assert.equal(spawnStartedState(record, liveAgent), "blocked");
});

void test("a starting hand-over waits for the session-carrying state before navigating", () => {
  const spawnedAgent = startingSpawn();
  let snapshot = reduceFleetMessage(emptySnapshot(), {
    type: "agent.state",
    occurrenceId: "occurrence-lane-one",
    nodeId: "machine-a",
    agentId: "lane-one",
    name: "docs-gardener",
    sessionId: null,
    paneId: "pane-lane-one",
    parentAgentId: null,
    questionId: null,
    state: "starting",
  }, observedAt);

  assert.equal(handoverSessionId(snapshot, spawnedAgent), null);

  snapshot = reduceFleetMessage(snapshot, {
    type: "agent.state",
    occurrenceId: "occurrence-lane-one",
    nodeId: "machine-a",
    agentId: "lane-one",
    name: "docs-gardener",
    sessionId: "session-lane-one",
    paneId: "pane-lane-one",
    parentAgentId: null,
    questionId: null,
    state: "running",
  }, observedAt);

  assert.equal(handoverSessionId(snapshot, spawnedAgent), "session-lane-one");
});

void test("a starting hand-over reads no session from another machine's row", () => {
  const snapshot = reduceFleetMessage(emptySnapshot(), {
    type: "agent.state",
    occurrenceId: "occurrence-lane-one",
    nodeId: "machine-b",
    agentId: "lane-one",
    name: "docs-gardener",
    sessionId: "session-elsewhere",
    paneId: "pane-lane-one",
    parentAgentId: null,
    questionId: null,
    state: "running",
  }, observedAt);

  assert.equal(handoverSessionId(snapshot, startingSpawn()), null);
});

void test("a session from another occurrence cannot replace the spawned hand-over", () => {
  const snapshot = reduceFleetMessage(emptySnapshot(), {
    type: "agent.state",
    occurrenceId: "occurrence-other-lane",
    nodeId: "machine-a",
    agentId: "lane-one",
    name: "replacement",
    sessionId: "session-other-lane",
    paneId: "pane-other-lane",
    parentAgentId: null,
    questionId: null,
    state: "running",
  }, observedAt);

  assert.equal(handoverSessionId(snapshot, startingSpawn()), null);
});

void test("a starting occurrence that departs before its session fails the spawn record", () => {
  const store = new SpawnStateStore({ now: () => observedAt });
  beganDraft(store);
  store.receive(startingSpawn());

  let snapshot = reduceFleetMessage(emptySnapshot(), {
    type: "agent.state",
    occurrenceId: "occurrence-lane-one",
    nodeId: "machine-a",
    agentId: "lane-one",
    name: "docs-gardener",
    sessionId: null,
    paneId: "pane-lane-one",
    parentAgentId: null,
    questionId: null,
    state: "starting",
  }, observedAt);
  assert.equal(handoverDeparted(snapshot, startingSpawn()), false);

  snapshot = reduceFleetMessage(snapshot, {
    type: "agent.gone",
    occurrenceId: "occurrence-lane-one",
    nodeId: "machine-a",
    agentId: "lane-one",
    sessionId: null,
    paneId: "pane-lane-one",
    reason: "pane-closed",
  }, observedAt);

  assert.equal(handoverDeparted(snapshot, startingSpawn()), true);
  assert.equal(
    store.markSpawnedAgentDeparted("spawn-request-1", "departed before a session arrived"),
    true,
  );
  const record = store.get("spawn-request-1");
  assert.equal(record?.status, "failed");
  assert.equal(record?.departedReason, "departed before a session arrived");
  assert.ok(record);
  assert.equal(spawnStartingNotice(record), null);
});

void test("a pinned departure survives agent id reuse by another occurrence", () => {
  let snapshot = reduceFleetMessage(emptySnapshot(), {
    type: "agent.state",
    occurrenceId: "occurrence-lane-one",
    nodeId: "machine-a",
    agentId: "lane-one",
    name: "docs-gardener",
    sessionId: null,
    paneId: "pane-lane-one",
    parentAgentId: null,
    questionId: null,
    state: "starting",
  }, observedAt);
  snapshot = reduceFleetMessage(snapshot, {
    type: "agent.gone",
    occurrenceId: "occurrence-lane-one",
    nodeId: "machine-a",
    agentId: "lane-one",
    sessionId: null,
    paneId: "pane-lane-one",
    reason: "pane-closed",
  }, observedAt);
  snapshot = reduceFleetMessage(snapshot, {
    type: "agent.state",
    occurrenceId: "occurrence-lane-two",
    nodeId: "machine-a",
    agentId: "lane-one",
    name: "replacement",
    sessionId: "session-replacement",
    paneId: "pane-lane-one",
    parentAgentId: null,
    questionId: null,
    state: "running",
  }, observedAt);

  const view = pinnedOccurrenceView(
    snapshot,
    "machine-a",
    "lane-one",
    "occurrence-lane-one",
  );
  assert.equal(view.kind, "departed");
});

function precedenceSnapshot(): FleetSnapshot {
  return {
    ...emptySnapshot(),
    agents: [{
      id: "pinned-agent",
      name: "pinned-agent",
      machine: "machine-a",
      parentId: null,
      sessionId: "pinned-session",
      paneId: "pinned-pane",
      questionId: null,
      liveness: "idle",
      assignment: "waiting",
      quietSeconds: null,
      asOf: null,
      feed: "live",
      occurrenceId: "pinned-occurrence",
    }, {
      id: "successor-agent",
      name: "successor-agent",
      machine: "machine-a",
      parentId: null,
      sessionId: "successor-session",
      paneId: "successor-pane",
      questionId: null,
      liveness: "idle",
      assignment: "waiting",
      quietSeconds: null,
      asOf: null,
      feed: "live",
      occurrenceId: "successor-occurrence",
      cairnAgentId: "recorded-identity",
      cairnAgentIdStatus: "bound",
    }],
  };
}

void test("1a: a listed pinned row takes precedence over a unique bound successor", () => {
  assert.deepEqual(
    pinnedOccurrenceView(precedenceSnapshot(), "machine-a", "pinned-agent", "pinned-occurrence", "recorded-identity"),
    { kind: "session", sessionId: "pinned-session" },
  );
});

void test("1b: a unique bound successor takes precedence over the pinned departure", () => {
  const departure = {
    machine: "machine-a",
    agentId: "pinned-agent",
    occurrenceId: "pinned-occurrence",
    sessionId: "pinned-session",
    name: "pinned-agent",
    reason: "snapshot-absent" as const,
    paneId: "pinned-pane",
  };
  const snapshot: FleetSnapshot = {
    ...precedenceSnapshot(),
    agents: precedenceSnapshot().agents.filter((agent) => agent.id === "successor-agent"),
    departures: [departure],
  };
  assert.deepEqual(
    pinnedOccurrenceView(snapshot, "machine-a", "pinned-agent", "pinned-occurrence", "recorded-identity"),
    { kind: "session", sessionId: "successor-session", occurrenceId: "successor-occurrence" },
  );
  assert.deepEqual(
    pinnedOccurrenceView({ ...snapshot, agents: [] }, "machine-a", "pinned-agent", "pinned-occurrence", "recorded-identity"),
    { kind: "departed", departure },
  );
});
