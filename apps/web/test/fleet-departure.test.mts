import assert from "node:assert/strict";
import test from "node:test";

import type {
  AgentGoneMessage,
  AgentSpawnedMessage,
  AgentStateMessage,
} from "@cairn/contract";

import { reduceFleetMessage } from "../src/shared/fleet/liveMapper.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";
import {
  needsYouItems,
  selectAgent,
} from "../src/shared/fleet/derive.ts";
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


function agentState(
  agentId: string,
  overrides: Partial<AgentStateMessage> = {},
): AgentStateMessage {
  return {
    type: "agent.state",
    nodeId: "machine-a",
    agentId,
    name: agentId,
    sessionId: `session-${agentId}`,
    paneId: `pane-${agentId}`,
    parentAgentId: null,
    questionId: null,
    occurrenceId: `occurrence-${agentId}`,
    state: "running",
    ...overrides,
  };
}

function agentGone(
  agentId: string,
  overrides: Partial<AgentGoneMessage> = {},
): AgentGoneMessage {
  return {
    type: "agent.gone",
    nodeId: "machine-a",
    agentId,
    sessionId: `session-${agentId}`,
    paneId: `pane-${agentId}`,
    occurrenceId: `occurrence-${agentId}`,
    reason: "pane-closed",
    ...overrides,
  };
}

function agentSpawned(
  agentId: string,
  overrides: Partial<AgentSpawnedMessage> = {},
): AgentSpawnedMessage {
  return {
    type: "agent.spawned",
    requestId: `spawn-${agentId}`,
    nodeId: "machine-a",
    agentId,
    name: agentId,
    sessionId: `session-${agentId}`,
    paneId: `pane-${agentId}`,
    parentAgentId: null,
    occurrenceId: `occurrence-${agentId}`,
    ...overrides,
  };
}

void test("agent.gone removes the row keyed by machine and session", () => {
  let snapshot = reduceFleetMessage(emptySnapshot(), agentState("lane-one"), observedAt);
  snapshot = reduceFleetMessage(snapshot, agentState("lane-two"), observedAt);
  assert.equal(snapshot.agents.length, 2);

  snapshot = reduceFleetMessage(snapshot, agentGone("lane-one"), observedAt);

  assert.deepEqual(snapshot.agents.map((agent) => agent.id), ["lane-two"]);
  assert.deepEqual(snapshot.departures, [{
    machine: "machine-a",
    sessionId: "session-lane-one",
    agentId: "lane-one",
    occurrenceId: "occurrence-lane-one",
    name: "lane-one",
    paneId: "pane-lane-one",
    reason: "pane-closed",
    boardIndex: 0,
  }]);
});

void test("agent.gone keeps a row whose agent id matches on an earlier launch", () => {
  let snapshot = reduceFleetMessage(emptySnapshot(), agentState("lane-one"), observedAt);
  snapshot = reduceFleetMessage(
    snapshot,
    agentGone("lane-one", {
      sessionId: "session-earlier-occurrence",
      occurrenceId: "occurrence-earlier",
    }),
    observedAt,
  );

  assert.deepEqual(snapshot.agents.map((agent) => agent.sessionId), ["session-lane-one"]);
  assert.deepEqual(
    snapshot.departures.map((departure) => departure.sessionId),
    ["session-earlier-occurrence"],
  );
});

void test("agent.gone for a session the snapshot does not hold records the departure only", () => {
  const snapshot = reduceFleetMessage(emptySnapshot(), agentGone("never-seen"), observedAt);

  assert.deepEqual(snapshot.agents, []);
  assert.deepEqual(snapshot.departures.map((departure) => departure.name), ["never-seen"]);
});

void test("agent.state for a departed session never resurrects the row", () => {
  let snapshot = reduceFleetMessage(emptySnapshot(), agentState("lane-one"), observedAt);
  snapshot = reduceFleetMessage(snapshot, agentGone("lane-one"), observedAt);

  snapshot = reduceFleetMessage(snapshot, agentState("lane-one", { state: "question" }), observedAt);

  assert.deepEqual(snapshot.agents, []);
});

void test("a new occurrence on the same terminal begins after its predecessor departs", () => {
  let snapshot = reduceFleetMessage(emptySnapshot(), agentState("lane-one"), observedAt);
  snapshot = reduceFleetMessage(
    snapshot,
    agentGone("lane-one", { reason: "snapshot-absent" }),
    observedAt,
  );
  snapshot = reduceFleetMessage(
    snapshot,
    agentState("lane-one", {
      sessionId: "session-second-occurrence",
      occurrenceId: "occurrence-second",
    }),
    observedAt,
  );

  assert.deepEqual(
    snapshot.agents.map((agent) => agent.sessionId),
    ["session-second-occurrence"],
  );
  assert.deepEqual(
    snapshot.departures.map((departure) => departure.reason),
    ["snapshot-absent"],
  );
});

void test("a pending row whose session departs before its first state is removed", () => {
  const source = new LiveFleetSource({ now: () => observedAt });
  source.registerPendingAgent(agentSpawned("lane-one"));
  assert.deepEqual(source.snapshot().agents.map((agent) => agent.liveness), ["pending"]);

  source.receive(agentGone("lane-one"));

  const snapshot = source.snapshot();
  assert.deepEqual(snapshot.agents, []);
  assert.deepEqual(snapshot.departures.map((departure) => departure.name), ["lane-one"]);
});

void test("a departure received during feed recovery survives the replay", () => {
  const source = new LiveFleetSource({ now: () => observedAt });
  source.receive({ type: "agent.feed.status", nodeId: "machine-a", status: "feed-available" });
  source.receive(agentState("lane-one"));
  source.receive({ type: "agent.feed.status", nodeId: "machine-a", status: "feed-unavailable" });
  source.receive(agentState("lane-one", { state: "question" }));
  source.receive(agentGone("lane-one"));

  source.receive({ type: "agent.feed.status", nodeId: "machine-a", status: "feed-available" });

  const snapshot = source.snapshot();
  assert.deepEqual(snapshot.agents, []);
  assert.deepEqual(snapshot.departures.map((departure) => departure.reason), ["pane-closed"]);
});

void test("a departed question agent stops counting as needing you", () => {
  let snapshot = reduceFleetMessage(
    emptySnapshot(),
    agentState("lane-one", { state: "question", questionId: "question-lane-one" }),
    observedAt,
  );
  assert.equal(needsYouItems(snapshot).length, 1);

  snapshot = reduceFleetMessage(snapshot, agentGone("lane-one"), observedAt);

  assert.deepEqual(needsYouItems(snapshot), []);
  assert.equal(selectAgent(snapshot, "session-lane-one"), null);
});
