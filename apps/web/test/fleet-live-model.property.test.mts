import assert from "node:assert/strict";
import test from "node:test";

import fc from "fast-check";
import { fleetParentRefKey } from "@cairn/contract";
import type {
  AgentFeedStatusMessage,
  AgentGoneMessage,
  AgentSpawnedMessage,
  AgentStateMessage,
} from "@cairn/contract";

import {
  FLEET_WIRE_MAPPING,
  mapAgentStateMessage,
  reduceFleetMessage,
} from "../src/shared/fleet/liveMapper.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";
import type {
  AgentAssignment,
  AgentLiveness,
  AgentReadings,
  AgentRow,
  DepartedAgent,
  FeedState,
  FleetSnapshot,
  MachineFeed,
} from "../src/shared/fleet/model.ts";

const machineIds = ["machine-a", "machine-b", "machine-c"] as const;
const observedAtBase = "2026-09-05T12:00:00.";

type ModelState = {
  agents: AgentRow[];
  feeds: Map<string, MachineFeed>;
  departures: DepartedAgent[];
};

type FleetFeedMessage =
  | AgentFeedStatusMessage
  | AgentGoneMessage
  | AgentStateMessage;

type Operation = {
  message: FleetFeedMessage;
  observedAt: string;
};

const randomMessageArbitrary: fc.Arbitrary<FleetFeedMessage> = fc.oneof(
  fc.record({
    kind: fc.constant("status" as const),
    machine: fc.constantFrom(...machineIds),
    status: fc.constantFrom<AgentFeedStatusMessage["status"]>(
      "feed-available",
      "feed-unavailable",
    ),
  }).map(({ machine, status }) => ({
    type: "agent.feed.status" as const,
    nodeId: machine,
    status,
  })),
  fc.record({
    kind: fc.constant("gone" as const),
    machine: fc.constantFrom(...machineIds),
    agentNumber: fc.integer({ min: 1, max: 8 }),
    // Two launches per terminal make a replacement reachable; each can depart before
    // or after reaching a session.
    launchNumber: fc.constantFrom(1, 2),
    reachedSession: fc.boolean(),
    reason: fc.constantFrom<AgentGoneMessage["reason"]>(
      "pane-closed",
      "snapshot-absent",
    ),
  }).map(({ machine, agentNumber, launchNumber, reachedSession, reason }) => ({
    type: "agent.gone" as const,
    nodeId: machine,
    agentId: `agent-${agentNumber}`,
    sessionId: reachedSession
      ? `session-${agentNumber}-${launchNumber}`
      : null,
    paneId: `pane-${agentNumber}`,
    occurrenceId: `occurrence-${agentNumber}-${launchNumber}`,
    reason,
  })),
  fc.record({
    kind: fc.constant("state" as const),
    machine: fc.constantFrom(...machineIds),
    agentNumber: fc.integer({ min: 1, max: 8 }),
    launchNumber: fc.constantFrom(1, 2),
    parentNumber: fc.option(fc.integer({ min: 1, max: 8 }), { nil: null }),
    state: fc.constantFrom<AgentStateMessage["state"]>(
      "waiting",
      "blocked",
      "question",
      "running",
      "starting",
      "unknown",
    ),
  }).map(({ machine, agentNumber, launchNumber, parentNumber, state }) => ({
    type: "agent.state" as const,
    nodeId: machine,
    agentId: `agent-${agentNumber}`,
    name: `agent-${agentNumber}`,
    sessionId: state === "starting"
      ? null
      : `session-${agentNumber}-${launchNumber}`,
    paneId: `pane-${agentNumber}`,
    parentAgentId: parentNumber === null ? null : `agent-${parentNumber}`,
    questionId: state === "question" ? `question-${agentNumber}` : null,
    occurrenceId: `occurrence-${agentNumber}-${launchNumber}`,
    ...(state === "unknown" ? { unknownReason: "screen-unreadable" as const } : {}),
    state,
  })),
);

function operationAt(message: FleetFeedMessage, operationNumber: number): Operation {
  return {
    message,
    observedAt: `${observedAtBase}${String(operationNumber).padStart(3, "0")}Z`,
  };
}

function operationSequenceArbitrary(): fc.Arbitrary<Operation[]> {
  return fc.array(randomMessageArbitrary, { minLength: 0, maxLength: 28 }).map((randomMessages) => {
    const requiredOperations: Operation[] = [
      operationAt({
        type: "agent.feed.status",
        nodeId: "machine-a",
        status: "feed-available",
      }, 0),
      operationAt({
        type: "agent.feed.status",
        nodeId: "machine-b",
        status: "feed-available",
      }, 1),
      operationAt({
        type: "agent.feed.status",
        nodeId: "machine-a",
        status: "feed-unavailable",
      }, 2),
      operationAt({
        type: "agent.feed.status",
        nodeId: "machine-a",
        status: "feed-unavailable",
      }, 2),
      operationAt({
        type: "agent.feed.status",
        nodeId: "machine-a",
        status: "feed-available",
      }, 3),
      operationAt({
        type: "agent.state",
        occurrenceId: "occurrence-agent-fixed",
        nodeId: "machine-b",
        agentId: "agent-fixed",
        name: "agent-fixed",
        sessionId: "session-fixed-1",
        paneId: "pane-fixed",
        parentAgentId: null,
        questionId: null,
        state: "running",
      }, 4),
      // A sessionless row followed by a gone that carries a session. The random
      // arbitrary reaches this only about once in a thousand runs, so the pair is
      // fixed rather than left to chance.
      operationAt({
        type: "agent.state",
        occurrenceId: "occurrence-agent-replaced",
        nodeId: "machine-c",
        agentId: "agent-replaced",
        name: "agent-replaced",
        sessionId: null,
        paneId: "pane-replaced",
        parentAgentId: null,
        questionId: null,
        state: "starting",
      }, 5),
      operationAt({
        type: "agent.gone",
        occurrenceId: "occurrence-agent-replaced",
        nodeId: "machine-c",
        agentId: "agent-replaced",
        sessionId: "session-replaced-1",
        paneId: "pane-replaced",
        reason: "snapshot-absent",
      }, 6),
    ];
    const randomOperations = randomMessages.map((message, messageIndex) => (
      operationAt(message, messageIndex + requiredOperations.length)
    ));
    const duplicateOperation = randomOperations[0];
    return duplicateOperation === undefined
      ? [...requiredOperations, ...randomOperations]
      : [...requiredOperations, ...randomOperations, duplicateOperation];
  });
}

function createModelState(): ModelState {
  return {
    agents: [],
    feeds: new Map(),
    departures: [],
  };
}

function agentIndexOf(state: ModelState, machine: string, agentId: string): number {
  return state.agents.findIndex(
    (agent) => agent.machine === machine && agent.id === agentId,
  );
}

function hasDepartedLaunch(
  state: ModelState,
  machine: string,
  occurrenceId: string,
): boolean {
  return state.departures.some(
    (departure) => departure.machine === machine
      && departure.occurrenceId === occurrenceId,
  );
}

function vacatedSlot(state: ModelState, machine: string, agentId: string): number | undefined {
  const matching = state.departures.filter(
    (departure) => departure.machine === machine
      && departure.agentId === agentId
      && departure.boardIndex !== undefined,
  );
  return matching[matching.length - 1]?.boardIndex;
}

function buryAgent(
  state: ModelState,
  message: AgentGoneMessage,
  machine: string,
  departingIndex: number,
): void {
  state.departures.push({
    machine,
    sessionId: message.sessionId,
    agentId: message.agentId,
    occurrenceId: message.occurrenceId,
    name: departingIndex === -1
      ? message.agentId
      : state.agents[departingIndex]?.name ?? message.agentId,
    paneId: message.paneId,
    reason: message.reason,
    ...(departingIndex === -1 ? {} : { boardIndex: departingIndex }),
  });
  if (departingIndex !== -1) {
    state.agents.splice(departingIndex, 1);
  }
}

function foldFeedStatus(
  state: ModelState,
  message: AgentFeedStatusMessage,
  observedAt: string,
): ModelState {
  const machine = requireNodeId(message.nodeId);
  const feed: FeedState = message.status === "feed-available"
    ? "live"
    : "unreachable";
  const currentFeed = state.feeds.get(machine);
  const since = feed === "live"
    ? null
    : currentFeed?.feed === feed && currentFeed.since !== null
      ? currentFeed.since
      : observedAt;
  state.feeds.set(machine, {
    machine,
    feed,
    since,
  });
  if (feed === "unreachable") {
    state.agents = state.agents.filter((agent) => agent.machine !== machine);
  }
  return state;
}

function foldAgentGone(
  state: ModelState,
  message: AgentGoneMessage,
  machine: string,
): ModelState {
  if (hasDepartedLaunch(state, machine, message.occurrenceId)) {
    return state;
  }
  const departingIndex = state.agents.findIndex(
    (agent) => agent.machine === machine
      && agent.id === message.agentId
      && agent.occurrenceId === message.occurrenceId
      && (message.sessionId !== null || agent.sessionId === null),
  );
  if (departingIndex === -1 && message.sessionId === null) {
    return state;
  }
  buryAgent(state, message, machine, departingIndex);
  return state;
}

function foldAgentState(
  state: ModelState,
  message: AgentStateMessage,
  machine: string,
  currentFeed: MachineFeed | undefined,
): ModelState {
  if (hasDepartedLaunch(state, machine, message.occurrenceId)) {
    return state;
  }
  if (currentFeed?.feed === "unreachable") {
    return state;
  }
  const existingIndex = agentIndexOf(state, machine, message.agentId);
  const existingAgent = existingIndex === -1 ? undefined : state.agents[existingIndex];
  if (
    message.sessionId === null
    && existingAgent?.sessionId != null
    && existingAgent.occurrenceId === message.occurrenceId
  ) {
    return state;
  }
  if (currentFeed === undefined) {
    state.feeds.set(machine, {
      machine,
      feed: "live",
      since: null,
    });
  }
  // These frames carry no timestamps, so every state that would show an age reports that it
  // could not compute one. waiting is idle time; blocked and question track time spent waiting
  // on the operator. running shows no age, and starting reports its own separately.
  const showsAnAge = message.state === "waiting"
    || message.state === "blocked"
    || message.state === "question"
    || message.state === "unknown";
  const quietSecondsUnavailableReason = message.state === "running"
    ? "working" as const
    : showsAnAge
      ? "unknown" as const
      : undefined;
  const modelRow: AgentRow = {
    id: message.agentId,
    name: message.name,
    agentName: modelAgentName(message),
    machine,
    parentId: message.parentAgentId,
    sessionId: message.sessionId,
    paneId: message.paneId,
    questionId: message.questionId,
    ...modelReadingsFor(message.state),
    ...(message.unknownReason === undefined ? {} : { inputUnknownReason: message.unknownReason }),
    quietSeconds: null,
    ...(quietSecondsUnavailableReason === undefined ? {} : { quietSecondsUnavailableReason }),
    asOf: null,
    feed: currentFeed?.feed ?? "live",
    occurrenceId: message.occurrenceId,
  };
  if (existingIndex !== -1) {
    state.agents[existingIndex] = modelRow;
    return state;
  }
  const slot = vacatedSlot(state, machine, message.agentId);
  if (slot === undefined || slot > state.agents.length) {
    state.agents.push(modelRow);
    return state;
  }
  state.agents.splice(slot, 0, modelRow);
  return state;
}

// The model keys agents by machine plus agent ID and holds them in board order.
// It reclaims a vacated slot the way the reducer does when a replacement lands.
function foldModel(state: ModelState, operation: Operation): ModelState {
  const message = operation.message;
  if (message.type === "agent.feed.status") {
    return foldFeedStatus(state, message, operation.observedAt);
  }

  const machine = requireNodeId(message.nodeId);
  const currentFeed = state.feeds.get(machine);
  if (message.type === "agent.gone") {
    return foldAgentGone(state, message, machine);
  }
  return foldAgentState(state, message, machine, currentFeed);
}

/**
 * The pair the model expects for a wire value, written out here rather than read from the
 * mapper's own table, so a wrong table entry cannot make this property agree with itself.
 */
function modelReadingsFor(wireState: AgentStateMessage["state"]): AgentReadings {
  if (wireState === "waiting") {
    return { liveness: "idle", assignment: "waiting" };
  }
  if (wireState === "running") {
    return { liveness: "live", assignment: "working" };
  }
  if (wireState === "starting") {
    return { liveness: "starting", assignment: "waiting" };
  }
  return { liveness: "unknown", assignment: wireState };
}

function modelAgentName(message: AgentStateMessage): string | null {
  if (message.agentName !== undefined) {
    return message.agentName.trim().length === 0 ? null : message.agentName;
  }
  return message.name.trim().length === 0
    || message.name === `unnamed agent (${message.paneId})`
    ? null
    : message.name;
}

function requireNodeId(nodeId: string | undefined): string {
  if (nodeId === undefined) {
    throw new Error("property operation requires nodeId");
  }
  return nodeId;
}

function modelSnapshot(state: ModelState): FleetSnapshot {
  return {
    agents: [...state.agents],
    feeds: [...state.feeds.values()],
    departures: [...state.departures],
    transport: { state: "connecting", since: null, reason: null },
  };
}

/** The reference other rows point at when they name this row as their parent. */
function identityKeyOf(agent: AgentRow): string {
  return fleetParentRefKey(
    agent.identityRef ?? { kind: "name", node: agent.machine, name: agent.name },
  );
}

function assertSnapshotInvariants(snapshot: FleetSnapshot): void {
  const occurrenceKeys = new Set<string>();
  for (const agent of snapshot.agents) {
    const occurrenceKey = `${agent.machine}\u0000${agent.id}`;
    assert.equal(
      occurrenceKeys.has(occurrenceKey),
      false,
      `machine ${agent.machine} must hold one row for agent ${agent.id}`,
    );
    occurrenceKeys.add(occurrenceKey);
  }
  for (const departure of snapshot.departures) {
    assert.equal(
      snapshot.agents.some(
        (agent) => agent.machine === departure.machine
          && agent.occurrenceId === departure.occurrenceId,
      ),
      false,
      `departed launch ${departure.occurrenceId} must not be on the board`,
    );
  }
  const feedRowsByMachine = new Map<string, number>();
  for (const machineFeed of snapshot.feeds) {
    feedRowsByMachine.set(
      machineFeed.machine,
      (feedRowsByMachine.get(machineFeed.machine) ?? 0) + 1,
    );
  }
  for (const [machine, feedRowCount] of feedRowsByMachine) {
    assert.equal(feedRowCount, 1, `machine ${machine} must have one feed row`);
    const machineFeed = snapshot.feeds.find((feed) => feed.machine === machine);
    assert.ok(machineFeed);
    const machineAgents = snapshot.agents.filter((agent) => agent.machine === machine);
    if (machineFeed.feed === "live") {
      assert.equal(
        machineAgents.some((agent) => agent.isParentStub === true),
        false,
        `live machine ${machine} must not show parent stubs`,
      );
      continue;
    }
    if (machineFeed.feed === "unreachable") {
      // A stub stands in for one reference this machine's pending rows name and that no live row
      // on this machine already answers. A reference to another machine is left to the rollup,
      // which can see that machine's rows, so it mints nothing here.
      const answeredIdentityKeys = new Set(
        machineAgents
          .filter((agent) => agent.isParentStub !== true)
          .map((agent) => identityKeyOf(agent)),
      );
      const expectedStubIdentityKeys = new Set(
        machineAgents
          .filter((agent) => agent.liveness === "pending" && agent.parentRef !== undefined)
          .map((agent) => agent.parentRef!)
          .filter((reference) => reference.node === machine)
          .map((reference) => fleetParentRefKey(reference))
          .filter((referenceKey) => !answeredIdentityKeys.has(referenceKey)),
      );
      const actualStubIdentityKeys = new Set(
        machineAgents
          .filter((agent) => agent.isParentStub === true)
          .map((agent) => identityKeyOf(agent)),
      );
      assert.equal(
        machineAgents.every((agent) => agent.liveness === "pending" || agent.isParentStub === true),
        true,
        `unreachable machine ${machine} may only show pending rows and parent stubs`,
      );
      assert.deepEqual(
        actualStubIdentityKeys,
        expectedStubIdentityKeys,
        `unreachable machine ${machine} must show exactly pending parent stubs`,
      );
    }
  }
}

void test("property: live feed folding matches an independent model and is idempotent", () => {
  fc.assert(
    fc.property(operationSequenceArbitrary(), (operations) => {
      let actualSnapshot: FleetSnapshot = {
        agents: [],
        feeds: [],
        departures: [],
        transport: { state: "connecting", since: null, reason: null },
      };
      const expectedState = createModelState();
      for (const operation of operations) {
        const beforeOperation = actualSnapshot;
        actualSnapshot = reduceFleetMessage(
          actualSnapshot,
          operation.message,
          operation.observedAt,
        );
        foldModel(expectedState, operation);
        assert.deepEqual(actualSnapshot, modelSnapshot(expectedState));
        const redeliveredSnapshot = reduceFleetMessage(
          actualSnapshot,
          operation.message,
          operation.observedAt,
        );
        assert.deepEqual(redeliveredSnapshot, actualSnapshot);
        assert.notEqual(beforeOperation, actualSnapshot);
        assertSnapshotInvariants(actualSnapshot);
      }
    }),
    { numRuns: 100 },
  );
});

const pendingSpawnArbitrary: fc.Arbitrary<AgentSpawnedMessage> = fc.record({
  machine: fc.constantFrom(...machineIds),
  parentMachine: fc.constantFrom(...machineIds),
  agentNumber: fc.integer({ min: 1, max: 8 }),
  parentNumber: fc.option(fc.integer({ min: 1, max: 8 }), { nil: null }),
}).map(({ machine, parentMachine, agentNumber, parentNumber }) => ({
  type: "agent.spawned" as const,
  requestId: `spawn-request-${machine}-${agentNumber}`,
  nodeId: machine,
  agentId: `spawn-agent-${agentNumber}`,
  name: `spawn-agent-${agentNumber}`,
  sessionId: `spawn-session-${agentNumber}`,
  paneId: `spawn-pane-${agentNumber}`,
  parentAgentId: parentNumber === null ? null : `agent-${parentNumber}`,
  // The sidecar stamps the reference on every parented record, and the parent may be anywhere.
  ...(parentNumber === null
    ? {}
    : {
      parentRef: {
        kind: "name" as const,
        node: parentMachine,
        value: `agent-${parentNumber}`,
      },
    }),
  role: agentNumber % 2 === 0 ? "orchestrator" as const : "lane" as const,
  occurrenceId: `occurrence-spawn-${agentNumber}`,
}));

void test("property: unreachable machines show pending rows and exactly their parent stubs", () => {
  fc.assert(
    fc.property(fc.array(pendingSpawnArbitrary, { minLength: 1, maxLength: 20 }), (messages) => {
      const source = new LiveFleetSource({ now: () => "2026-09-06T16:01:00.000Z" });
      for (const message of messages) {
        source.registerPendingAgent(message);
      }
      for (const machine of machineIds) {
        source.receive({
          type: "agent.feed.status",
          nodeId: machine,
          status: "feed-unavailable",
        });
      }

      assertSnapshotInvariants(source.snapshot());
    }),
    { numRuns: 100 },
  );
});

const declaredLiveness: readonly AgentLiveness[] = [
  "pending",
  "starting",
  "live",
  "idle",
  "unknown",
];
const declaredAssignment: readonly AgentAssignment[] = ["waiting", "working", "blocked", "question", "unknown"];

/**
 * The pair each input is required to produce, written out independently of the mapper so a
 * wrong entry in FLEET_WIRE_MAPPING cannot make this property agree with itself.
 */
const requiredReadings = Object.assign(
  Object.create(null) as Record<string, AgentReadings>,
  {
    "wire:waiting": { liveness: "idle", assignment: "waiting" },
    "wire:blocked": { liveness: "unknown", assignment: "blocked" },
    "wire:question": { liveness: "unknown", assignment: "question" },
    "wire:running": { liveness: "live", assignment: "working" },
    "wire:starting": { liveness: "starting", assignment: "waiting" },
    // CAI-2040: the wire carries no daemon status, so an unknown input state says nothing about the
    // process either; it is never idle or live.
    "wire:unknown": { liveness: "unknown", assignment: "unknown" },
    "local:pending": { liveness: "pending", assignment: "waiting" },
    "local:starting": { liveness: "starting", assignment: "waiting" },
  },
) as Readonly<Record<string, AgentReadings>>;

function assertDeclaredPair(readings: AgentReadings, label: string): void {
  assert.ok(declaredLiveness.includes(readings.liveness), `${label} liveness`);
  assert.ok(declaredAssignment.includes(readings.assignment), `${label} assignment`);
}

void test("property: every wire state maps to exactly one declared pair, whatever else the frame carries", () => {
  fc.assert(
    fc.property(randomMessageArbitrary, (message) => {
      if (message.type !== "agent.state") {
        return;
      }
      const required = requiredReadings[`wire:${message.state}`];
      assert.notEqual(required, undefined, `no required pair for wire ${message.state}`);
      const mapped = mapAgentStateMessage(message, "live");
      const mappedAgain = mapAgentStateMessage(message, "live");
      assert.equal(mapped.liveness, required?.liveness, message.state);
      assert.equal(mapped.assignment, required?.assignment, message.state);
      assert.equal(mappedAgain.liveness, mapped.liveness);
      assert.equal(mappedAgain.assignment, mapped.assignment);
      assertDeclaredPair(mapped, `wire:${message.state}`);
    }),
    { numRuns: 300 },
  );
});

void test("the mapping table covers every wire state and local origin, and nothing else", () => {
  const tableEntries: [string, AgentReadings][] = [
    ...Object.entries(FLEET_WIRE_MAPPING.agentState)
      .map(([wireState, readings]): [string, AgentReadings] => [`wire:${wireState}`, readings]),
    ...Object.entries(FLEET_WIRE_MAPPING.localOrigin)
      .map(([origin, readings]): [string, AgentReadings] => [`local:${origin}`, readings]),
  ];

  assert.deepEqual(
    tableEntries.map(([label]) => label).sort(),
    Object.keys(requiredReadings).sort(),
  );
  for (const [label, readings] of tableEntries) {
    assert.deepEqual(readings, requiredReadings[label], label);
    assertDeclaredPair(readings, label);
  }
});
