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
  selectDeparture,
  sessionLeaseKeys,
} from "../src/shared/fleet/derive.ts";
import { rollupGroup } from "../src/features/fleet/rollup.ts";
import {
  isStartingAgentStuck,
  startingAgeText,
  startingStuckThresholdSeconds,
} from "../src/features/fleet/startingAge.ts";
import type { AgentRow, FleetSnapshot } from "../src/shared/fleet/model.ts";

const observedAt = "2026-09-06T12:00:00.000Z";
const startingChangedAt = "2026-09-06T11:57:00.000Z";
const startingSidecarNow = "2026-09-06T12:00:00.000Z";

function emptySnapshot(): FleetSnapshot {
  return {
    agents: [],
    feeds: [],
    departures: [],
    transport: { state: "connecting", since: null, reason: null },
  };
}

function startingState(
  agentId: string,
  overrides: Partial<AgentStateMessage> = {},
): AgentStateMessage {
  return {
    type: "agent.state",
    nodeId: "machine-a",
    agentId,
    name: agentId,
    sessionId: null,
    paneId: `pane-${agentId}`,
    parentAgentId: null,
    questionId: null,
    occurrenceId: `occurrence-${agentId}`,
    state: "starting",
    ...overrides,
  };
}

function runningState(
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

void test("a starting age is calibrated from the sidecar and keeps advancing", () => {
  let monotonicNow = 10_000;
  const source = new LiveFleetSource({ monotonicNow: () => monotonicNow });
  source.receive(startingState("lane-one", {
    changedAt: startingChangedAt,
    sidecarNow: startingSidecarNow,
  }));

  assert.equal(source.snapshot().agents[0]?.startingSeconds, 180);
  monotonicNow += 61_000;
  assert.equal(source.snapshot().agents[0]?.startingSeconds, 241);
});

void test("a starting row becomes stuck at two minutes and names its starting age", () => {
  assert.equal(startingStuckThresholdSeconds, 120);
  assert.equal(isStartingAgentStuck({ liveness: "starting", startingSeconds: 119 }), false);
  assert.equal(isStartingAgentStuck({ liveness: "starting", startingSeconds: 120 }), true);
  assert.equal(isStartingAgentStuck({ liveness: "live", startingSeconds: 120 }), false);
  assert.equal(
    startingAgeText({ liveness: "starting", startingSeconds: 180 }),
    "starting for 3m",
  );
  assert.equal(startingAgeText({ liveness: "live", startingSeconds: null }), "");
});

function startingRowAfter(
  elapsedMs: number,
  overrides: Partial<AgentStateMessage>,
): AgentRow {
  let monotonicNow = 10_000;
  const source = new LiveFleetSource({ monotonicNow: () => monotonicNow });
  source.receive(startingState("codex-lane", {
    agentKind: "codex",
    changedAt: startingSidecarNow,
    sidecarNow: startingSidecarNow,
    ...overrides,
  }));
  monotonicNow += elapsedMs;
  const row = source.snapshot().agents[0];
  if (row === undefined) {
    throw new Error("the starting frame produced no row");
  }
  return row;
}

void test("a never-worked ready starting row reads no session yet and is never stuck", () => {
  const row = startingRowAfter(121_000, { inputReady: true });
  assert.equal(row.startingSeconds, 121);
  assert.equal(row.inputReady, true);
  assert.equal(row.hasWorked, undefined);
  assert.equal(isStartingAgentStuck(row), false);
  assert.equal(startingAgeText(row), "no session yet");
});

// Test contract corrected because: the per-orchestrator overview was replaced by the fleet-wide overview (CAI-2724); its summary and last-output helpers went with it.
void test("a sessionless row that has run a turn never waits for its first prompt and is never stuck", () => {
  for (const inputReady of [true, false]) {
    const row = startingRowAfter(121_000, { inputReady, hasWorked: true });
    assert.equal(row.liveness, "starting", "the session gate still reads the row as starting");
    assert.equal(row.hasWorked, true);
    assert.equal(startingAgeText(row), "no session", `inputReady ${String(inputReady)}`);
    assert.equal(isStartingAgentStuck(row), false, `inputReady ${String(inputReady)}`);
  }
});

void test("the feed's own readiness reading replaces the spawn acknowledgement's", () => {
  const source = new LiveFleetSource({ now: () => observedAt });
  source.registerPendingAgent(agentSpawned("lane-one", {
    sessionId: null,
    startedState: "interactive_ready",
  }));
  source.receive(startingState("lane-one", { inputReady: false }));
  assert.equal(source.snapshot().agents[0]?.inputReady, false);
  source.receive(startingState("lane-one", { inputReady: true }));
  assert.equal(source.snapshot().agents[0]?.inputReady, true);
});

void test("the session-carrying successor replaces the starting row in place", () => {
  let snapshot = reduceFleetMessage(emptySnapshot(), startingState("lane-one"), observedAt);
  snapshot = reduceFleetMessage(snapshot, runningState("lane-two"), observedAt);
  snapshot = reduceFleetMessage(snapshot, runningState("lane-one"), observedAt);

  assert.deepEqual(
    snapshot.agents.map((agent) => ({ id: agent.id, liveness: agent.liveness, sessionId: agent.sessionId })),
    [
      { id: "lane-one", liveness: "live", sessionId: "session-lane-one" },
      { id: "lane-two", liveness: "live", sessionId: "session-lane-two" },
    ],
  );
});

void test("a starting frame for an agent id that already holds a session is a no-op", () => {
  let snapshot = reduceFleetMessage(emptySnapshot(), runningState("lane-one"), observedAt);
  snapshot = reduceFleetMessage(snapshot, startingState("lane-one"), observedAt);

  assert.deepEqual(
    snapshot.agents.map((agent) => ({ liveness: agent.liveness, sessionId: agent.sessionId })),
    [{ liveness: "live", sessionId: "session-lane-one" }],
  );
});

void test("a null-session agent.gone buries the starting row it names", () => {
  let snapshot = reduceFleetMessage(emptySnapshot(), startingState("lane-one"), observedAt);
  snapshot = reduceFleetMessage(
    snapshot,
    agentGone("lane-one", { sessionId: null }),
    observedAt,
  );

  assert.deepEqual(snapshot.agents, []);
  assert.deepEqual(
    snapshot.departures.map((departure) => ({
      agentId: departure.agentId,
      sessionId: departure.sessionId,
    })),
    [{ agentId: "lane-one", sessionId: null }],
  );
});

void test("session replacement into starting keeps one row at its own position", () => {
  let snapshot = reduceFleetMessage(emptySnapshot(), runningState("lane-one"), observedAt);
  snapshot = reduceFleetMessage(snapshot, runningState("lane-two"), observedAt);
  snapshot = reduceFleetMessage(
    snapshot,
    agentGone("lane-one", { reason: "snapshot-absent" }),
    observedAt,
  );
  snapshot = reduceFleetMessage(
    snapshot,
    startingState("lane-one", { occurrenceId: "occurrence-lane-one-second" }),
    observedAt,
  );

  assert.deepEqual(
    snapshot.agents.map((agent) => ({ id: agent.id, liveness: agent.liveness, sessionId: agent.sessionId })),
    [
      { id: "lane-one", liveness: "starting", sessionId: null },
      { id: "lane-two", liveness: "live", sessionId: "session-lane-two" },
    ],
  );
  assert.equal(selectDeparture(snapshot, "session-lane-one")?.reason, "snapshot-absent");
});

void test("agent.gone for the old launch leaves a live row on a newer one alone", () => {
  let snapshot = reduceFleetMessage(emptySnapshot(), runningState("lane-one"), observedAt);
  snapshot = reduceFleetMessage(
    snapshot,
    runningState("lane-one", {
      sessionId: "session-second",
      occurrenceId: "occurrence-lane-one-second",
    }),
    observedAt,
  );
  snapshot = reduceFleetMessage(snapshot, agentGone("lane-one"), observedAt);

  assert.deepEqual(snapshot.agents.map((agent) => agent.sessionId), ["session-second"]);
});

void test("a starting row survives a feed recovery replay keyed by agent id", () => {
  const source = new LiveFleetSource({ now: () => observedAt });
  source.receive({ type: "agent.feed.status", nodeId: "machine-a", status: "feed-available" });
  source.receive({ type: "agent.feed.status", nodeId: "machine-a", status: "feed-unavailable" });
  source.receive(startingState("lane-one"));
  source.receive({ type: "agent.feed.status", nodeId: "machine-a", status: "feed-available" });

  assert.deepEqual(
    source.snapshot().agents.map((agent) => ({ id: agent.id, liveness: agent.liveness })),
    [{ id: "lane-one", liveness: "starting" }],
  );
});

void test("a replayed starting frame never resurrects a buried starting occurrence", () => {
  const source = new LiveFleetSource({ now: () => observedAt });
  source.receive({ type: "agent.feed.status", nodeId: "machine-a", status: "feed-available" });
  source.receive(startingState("lane-one"));
  source.receive(agentGone("lane-one", { sessionId: null }));
  source.receive(startingState("lane-one"));

  assert.deepEqual(source.snapshot().agents, []);
});

void test("a pending spawn row resolves on the starting agent.state for its agent id", () => {
  const source = new LiveFleetSource({ now: () => observedAt });
  source.registerPendingAgent(agentSpawned("lane-one", { sessionId: null }));
  assert.deepEqual(
    source.snapshot().agents.map((agent) => ({ liveness: agent.liveness, sessionId: agent.sessionId })),
    [{ liveness: "pending", sessionId: null }],
  );

  source.receive(startingState("lane-one"));

  assert.deepEqual(
    source.snapshot().agents.map((agent) => ({ liveness: agent.liveness, sessionId: agent.sessionId })),
    [{ liveness: "starting", sessionId: null }],
  );
});

void test("the matching spawn acknowledgement makes a starting row ready for input", () => {
  const source = new LiveFleetSource({ now: () => observedAt });
  source.receive(startingState("lane-one"));
  assert.equal(source.snapshot().agents[0]?.inputReady, undefined);

  source.registerPendingAgent(agentSpawned("lane-one", {
    sessionId: null,
    startedState: "interactive_ready",
  }));
  assert.equal(source.snapshot().agents[0]?.inputReady, true);

  source.receive(startingState("lane-one"));
  assert.equal(source.snapshot().agents[0]?.inputReady, true);

  source.receive(runningState("lane-one"));
  assert.equal(source.snapshot().agents[0]?.inputReady, undefined);

  source.registerPendingAgent(agentSpawned("lane-one", {
    sessionId: null,
    startedState: "interactive_ready",
  }));
  assert.equal(source.snapshot().agents[0]?.inputReady, undefined);
});

void test("only an interactive-ready spawn acknowledgement makes a starting row ready", () => {
  for (const startedState of ["working", "blocked"] as const) {
    const source = new LiveFleetSource({ now: () => observedAt });
    source.receive(startingState("lane-one"));
    source.registerPendingAgent(agentSpawned("lane-one", { sessionId: null, startedState }));
    assert.notEqual(source.snapshot().agents[0]?.inputReady, true);
  }
});

void test("a starting row counts as an agent, never as needing you and never as idle", () => {
  let snapshot = reduceFleetMessage(emptySnapshot(), startingState("lane-one", {
    parentAgentId: "orchestrator",
  }), observedAt);
  snapshot = reduceFleetMessage(snapshot, runningState("orchestrator"), observedAt);

  const rollup = rollupGroup(snapshot.agents.filter((agent) => agent.parentId !== null));
  assert.equal(rollup.laneCount, 1);
  assert.equal(rollup.idleCount, 0);
  assert.equal(rollup.startingCount, 1);
  assert.deepEqual(needsYouItems(snapshot), []);
});

void test("lease keys skip starting rows and parent stubs", () => {
  let snapshot = reduceFleetMessage(emptySnapshot(), runningState("lane-one"), observedAt);
  snapshot = reduceFleetMessage(snapshot, startingState("lane-two"), observedAt);
  snapshot = reduceFleetMessage(
    snapshot,
    runningState("lane-three", { nodeId: "machine-b" }),
    observedAt,
  );

  assert.deepEqual(sessionLeaseKeys(snapshot.agents), [
    { nodeId: "machine-a", sessionId: "session-lane-one" },
    { nodeId: "machine-b", sessionId: "session-lane-three" },
  ]);
  assert.deepEqual(
    sessionLeaseKeys([...snapshot.agents, {
      ...snapshot.agents[0] as AgentRow,
      id: "stub",
      isParentStub: true,
    }]).length,
    2,
  );
});

void test("a buried starting occurrence is matched by machine and agent id together", () => {
  let snapshot = reduceFleetMessage(emptySnapshot(), startingState("lane-one"), observedAt);
  snapshot = reduceFleetMessage(snapshot, agentGone("lane-one", { sessionId: null }), observedAt);

  // The departure names one terminal on one machine, so neither a different agent id
  // nor the same id elsewhere may be suppressed by it.
  snapshot = reduceFleetMessage(snapshot, startingState("lane-two"), observedAt);
  snapshot = reduceFleetMessage(
    snapshot,
    startingState("lane-one", { nodeId: "machine-b" }),
    observedAt,
  );

  assert.deepEqual(
    snapshot.agents.map((agent) => `${agent.machine}/${agent.id}`),
    ["machine-a/lane-two", "machine-b/lane-one"],
  );
});

void test("a spawn reply is stale once its own launch is recorded as departed", () => {
  const source = new LiveFleetSource({ now: () => observedAt });
  source.receive({ type: "agent.feed.status", nodeId: "machine-a", status: "feed-available" });
  source.receive(runningState("lane-one"));
  source.receive(agentGone("lane-one"));

  source.registerPendingAgent(agentSpawned("lane-one", { sessionId: null }));

  assert.deepEqual(source.snapshot().agents, []);
});
