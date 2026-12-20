import assert from "node:assert/strict";
import test from "node:test";

import type {
  AgentGoneMessage,
  AgentSpawnedMessage,
  AgentStateMessage,
} from "@cairn/contract";

import { reduceFleetMessage } from "../src/shared/fleet/liveMapper.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";
import { handoverDeparted, handoverSessionId } from "../src/features/spawn/handover.ts";
import type { FleetSnapshot } from "../src/shared/fleet/model.ts";

const observedAt = "2026-09-07T12:00:00.000Z";
const machine = "machine-a";
const reusedTerminal = "term-reused";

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
  occurrenceId: string,
  overrides: Partial<AgentStateMessage> = {},
): AgentStateMessage {
  return {
    type: "agent.state",
    nodeId: machine,
    agentId,
    name: agentId,
    sessionId: null,
    paneId: `pane-${agentId}`,
    parentAgentId: null,
    questionId: null,
    occurrenceId,
    state: "starting",
    ...overrides,
  };
}

function agentGone(
  agentId: string,
  occurrenceId: string,
  overrides: Partial<AgentGoneMessage> = {},
): AgentGoneMessage {
  return {
    type: "agent.gone",
    nodeId: machine,
    agentId,
    sessionId: null,
    paneId: `pane-${agentId}`,
    occurrenceId,
    reason: "snapshot-absent",
    ...overrides,
  };
}

function agentSpawned(
  agentId: string,
  occurrenceId: string,
  overrides: Partial<AgentSpawnedMessage> = {},
): AgentSpawnedMessage {
  return {
    type: "agent.spawned",
    requestId: `spawn-${agentId}`,
    nodeId: machine,
    agentId,
    name: agentId,
    sessionId: null,
    paneId: `pane-${agentId}`,
    parentAgentId: null,
    occurrenceId,
    ...overrides,
  };
}

function rowSummary(
  snapshot: FleetSnapshot,
): { id: string; name: string; liveness: string; sessionId: string | null }[] {
  return snapshot.agents.map((agent) => ({
    id: agent.id,
    name: agent.name,
    liveness: agent.liveness,
    sessionId: agent.sessionId,
  }));
}

function reduceAll(
  snapshot: FleetSnapshot,
  messages: readonly (AgentStateMessage | AgentGoneMessage)[],
): FleetSnapshot {
  let nextSnapshot = snapshot;
  for (const message of messages) {
    nextSnapshot = reduceFleetMessage(nextSnapshot, message, observedAt);
  }
  return nextSnapshot;
}

void test("a second launch on a reused terminal renders its own starting row", () => {
  const snapshot = reduceAll(emptySnapshot(), [
    agentState("term-neighbour", "occurrence-neighbour", {
      name: "neighbour",
      sessionId: "session-neighbour",
      state: "running",
    }),
    agentState(reusedTerminal, "occurrence-first", { name: "first" }),
    agentGone(reusedTerminal, "occurrence-first"),
    agentState(reusedTerminal, "occurrence-second", { name: "second" }),
  ]);

  assert.deepEqual(rowSummary(snapshot), [
    {
      id: "term-neighbour",
      name: "neighbour",
      liveness: "live",
      sessionId: "session-neighbour",
    },
    { id: reusedTerminal, name: "second", liveness: "starting", sessionId: null },
  ]);
});

void test("a delayed agent.state from the departed launch does not revive it", () => {
  let snapshot = reduceAll(emptySnapshot(), [
    agentState(reusedTerminal, "occurrence-first", { name: "first" }),
    agentState(reusedTerminal, "occurrence-first", {
      name: "first",
      sessionId: "session-first",
      state: "running",
    }),
    agentGone(reusedTerminal, "occurrence-first", { sessionId: "session-first" }),
    agentState(reusedTerminal, "occurrence-second", { name: "second" }),
  ]);

  snapshot = reduceFleetMessage(
    snapshot,
    agentState(reusedTerminal, "occurrence-first", { name: "first" }),
    observedAt,
  );

  assert.deepEqual(rowSummary(snapshot), [
    { id: reusedTerminal, name: "second", liveness: "starting", sessionId: null },
  ]);
});

void test("a delayed agent.gone for the departed launch does not remove the live row", () => {
  let snapshot = reduceAll(emptySnapshot(), [
    agentState(reusedTerminal, "occurrence-first", {
      name: "first",
      sessionId: "session-first",
      state: "running",
    }),
    agentGone(reusedTerminal, "occurrence-first", { sessionId: "session-first" }),
    agentState(reusedTerminal, "occurrence-second", { name: "second" }),
  ]);

  snapshot = reduceFleetMessage(
    snapshot,
    agentGone(reusedTerminal, "occurrence-first"),
    observedAt,
  );

  assert.deepEqual(rowSummary(snapshot), [
    { id: reusedTerminal, name: "second", liveness: "starting", sessionId: null },
  ]);
});

void test("a spawn reply for the departed launch never hands over to the new launch", () => {
  const source = new LiveFleetSource();
  const spawnedFirst = agentSpawned(reusedTerminal, "occurrence-first", { name: "first" });

  source.receive(agentState(reusedTerminal, "occurrence-first", { name: "first" }));
  source.registerPendingAgent(spawnedFirst);
  source.receive(agentGone(reusedTerminal, "occurrence-first"));
  source.receive(agentState(reusedTerminal, "occurrence-second", { name: "second" }));
  source.receive(agentState(reusedTerminal, "occurrence-second", {
    name: "second",
    sessionId: "session-second",
    state: "running",
  }));

  const snapshot = source.snapshot();

  assert.equal(handoverSessionId(snapshot, spawnedFirst), null);
  assert.equal(handoverDeparted(snapshot, spawnedFirst), true);
  assert.deepEqual(rowSummary(snapshot), [
    {
      id: reusedTerminal,
      name: "second",
      liveness: "live",
      sessionId: "session-second",
    },
  ]);
});

void test("a spawn reply for a live launch hands over to its own session", () => {
  const source = new LiveFleetSource();
  const spawnedSecond = agentSpawned(reusedTerminal, "occurrence-second", { name: "second" });

  source.receive(agentState(reusedTerminal, "occurrence-first", { name: "first" }));
  source.receive(agentGone(reusedTerminal, "occurrence-first"));
  source.registerPendingAgent(spawnedSecond);
  source.receive(agentState(reusedTerminal, "occurrence-second", { name: "second" }));
  source.receive(agentState(reusedTerminal, "occurrence-second", {
    name: "second",
    sessionId: "session-second",
    state: "running",
  }));

  const snapshot = source.snapshot();

  assert.equal(handoverSessionId(snapshot, spawnedSecond), "session-second");
  assert.equal(handoverDeparted(snapshot, spawnedSecond), false);
});

void test("a feed reset that re-mints occurrence ids keeps one row per terminal in place", () => {
  const beforeReset = reduceAll(emptySnapshot(), [
    agentState("term-one", "occurrence-one-a", {
      name: "one",
      sessionId: "session-one",
      state: "running",
    }),
    agentState("term-two", "occurrence-two-a", {
      name: "two",
      sessionId: "session-two",
      state: "running",
    }),
  ]);

  const afterReset = reduceAll(beforeReset, [
    agentState("term-one", "occurrence-one-b", {
      name: "one",
      sessionId: "session-one",
      state: "running",
    }),
    agentState("term-two", "occurrence-two-b", {
      name: "two",
      sessionId: "session-two",
      state: "running",
    }),
  ]);

  assert.deepEqual(rowSummary(afterReset), [
    { id: "term-one", name: "one", liveness: "live", sessionId: "session-one" },
    { id: "term-two", name: "two", liveness: "live", sessionId: "session-two" },
  ]);
  assert.deepEqual(afterReset.departures, []);
});

void test("a replayed frame from the departed launch is dropped during feed recovery", () => {
  const source = new LiveFleetSource();

  source.receive({ type: "agent.feed.status", nodeId: machine, status: "feed-available" });
  source.receive(agentState(reusedTerminal, "occurrence-first", { name: "first" }));
  source.receive(agentGone(reusedTerminal, "occurrence-first"));
  source.receive({ type: "agent.feed.status", nodeId: machine, status: "feed-unavailable" });
  source.receive(agentState(reusedTerminal, "occurrence-first", { name: "first" }));
  source.receive({ type: "agent.feed.status", nodeId: machine, status: "feed-available" });

  assert.deepEqual(rowSummary(source.snapshot()), []);
});

void test("a departed launch on one machine leaves the same terminal id elsewhere alone", () => {
  const snapshot = reduceAll(emptySnapshot(), [
    agentState(reusedTerminal, "occurrence-first", { name: "first" }),
    agentGone(reusedTerminal, "occurrence-first"),
    agentState(reusedTerminal, "occurrence-first", {
      name: "far-side",
      nodeId: "machine-b",
    }),
  ]);

  assert.deepEqual(rowSummary(snapshot), [
    { id: reusedTerminal, name: "far-side", liveness: "starting", sessionId: null },
  ]);
});

void test("a later launch's starting frame wins the buffered slot during recovery", () => {
  const source = new LiveFleetSource();

  source.receive({ type: "agent.feed.status", nodeId: machine, status: "feed-available" });
  source.receive({ type: "agent.feed.status", nodeId: machine, status: "feed-unavailable" });
  source.receive(agentState(reusedTerminal, "occurrence-first", {
    name: "first",
    sessionId: "session-first",
    state: "running",
  }));
  source.receive(agentState(reusedTerminal, "occurrence-second", { name: "second" }));
  source.receive({ type: "agent.feed.status", nodeId: machine, status: "feed-available" });

  assert.deepEqual(rowSummary(source.snapshot()), [
    { id: reusedTerminal, name: "second", liveness: "starting", sessionId: null },
  ]);
});

void test("a later frame for one launch replaces the buffered frame during recovery", () => {
  const source = new LiveFleetSource();

  source.receive({ type: "agent.feed.status", nodeId: machine, status: "feed-available" });
  source.receive({ type: "agent.feed.status", nodeId: machine, status: "feed-unavailable" });
  source.receive(agentState(reusedTerminal, "occurrence-first", {
    name: "first",
    sessionId: "session-first",
    state: "running",
  }));
  source.receive(agentState(reusedTerminal, "occurrence-first", {
    name: "first",
    sessionId: "session-first",
    state: "blocked",
  }));
  source.receive({ type: "agent.feed.status", nodeId: machine, status: "feed-available" });

  assert.deepEqual(rowSummary(source.snapshot()), [
    {
      id: reusedTerminal,
      name: "first",
      liveness: "unknown",
      sessionId: "session-first",
    },
  ]);
});
