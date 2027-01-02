import assert from "node:assert/strict";
import test from "node:test";

import type {
  AgentFeedStatusMessage,
  AgentStateMessage,
} from "@cairn/contract";
import { parseServerMessage } from "@cairn/contract";

import {
  mapAgentStateMessage,
  pendingAgentFromSpawn,
  reduceFleetMessage,
} from "../src/shared/fleet/liveMapper.ts";
import { groupAgents } from "../src/features/fleet/rollup.ts";
import { inputUnknownDetail, inputUnknownShortReason } from "../src/shared/fleet/inputUnknownCopy.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";
import type { FleetSnapshot } from "../src/shared/fleet/model.ts";

const firstObservedAt = "2026-09-05T12:00:00.000Z";
const secondObservedAt = "2026-09-05T12:01:00.000Z";

void test("record reasons reuse the existing not-observed detail and short copy", () => {
  for (const reason of ["record-unreadable", "record-unrecognized", "record-gap"] as const) {
    assert.equal(inputUnknownDetail(reason), inputUnknownDetail("not-observed"));
    assert.equal(inputUnknownShortReason(reason), inputUnknownShortReason("not-observed"));
  }
});

function emptySnapshot(): FleetSnapshot {
  return {
    agents: [],
    feeds: [],
    departures: [],
    transport: { state: "connecting", since: null, reason: null },
  };
}

function feedStatus(
  nodeId: string,
  status: AgentFeedStatusMessage["status"],
): AgentFeedStatusMessage {
  return {
    type: "agent.feed.status",
    nodeId,
    status,
  };
}

type UnavailableState = NonNullable<AgentFeedStatusMessage["unavailable"]>;
type ClassifiedUnavailableMessage = AgentFeedStatusMessage & { unavailable: UnavailableState };

function unavailableFeedStatus(
  nodeId: string,
  unavailable: UnavailableState,
  reason: string,
): ClassifiedUnavailableMessage {
  return {
    ...feedStatus(nodeId, "feed-unavailable"),
    reason,
    unavailable,
  };
}

function propertyValue(record: object | undefined, propertyName: PropertyKey): unknown {
  return record !== undefined && propertyName in record
    ? Reflect.get(record, propertyName)
    : undefined;
}

type LiveAgentState = AgentStateMessage & {
  sessionId: string;
  state: Exclude<AgentStateMessage["state"], "starting">;
};

function agentState(
  nodeId: string,
  agentId: string,
  state: LiveAgentState["state"] = "running",
): LiveAgentState {
  return {
    type: "agent.state",
    occurrenceId: "occurrence-1",
    nodeId,
    agentId,
    name: agentId,
    sessionId: `session-${agentId}`,
    paneId: `pane-${agentId}`,
    parentAgentId: null,
    questionId: state === "question" ? `question-${agentId}` : null,
    state,
  };
}

void test("a queue wait in the agent message reaches the Fleet row", () => {
  const message = { ...agentState("machine-a", "lane", "waiting"), reviewPullRequest: 42, reviewQueueWaiting: true as const };
  assert.equal(mapAgentStateMessage(message, "live").reviewQueueWaiting, true);
  assert.equal(mapAgentStateMessage(agentState("machine-a", "lane", "waiting"), "live").reviewQueueWaiting, undefined);
});

void test("lists a never-connected machine by name and keeps its reason as detail", () => {
  const snapshot = reduceFleetMessage(
    emptySnapshot(),
    unavailableFeedStatus("machine-first-boot", "never-connected", "feed has not opened"),
    firstObservedAt,
  );
  const [machineFeed] = snapshot.feeds;

  assert.equal(machineFeed?.machine, "machine-first-boot");
  assert.equal(propertyValue(machineFeed, "unavailable"), "never-connected");
  assert.equal(propertyValue(machineFeed, "reason"), "feed has not opened");
});

void test("recovery clears the previous unavailable state and reason", () => {
  const offlineSnapshot = reduceFleetMessage(
    emptySnapshot(),
    unavailableFeedStatus("machine-recovered", "offline", "connector disconnected"),
    firstObservedAt,
  );
  const [offlineFeed] = offlineSnapshot.feeds;
  assert.equal(propertyValue(offlineFeed, "unavailable"), "offline");
  assert.equal(propertyValue(offlineFeed, "reason"), "connector disconnected");

  const recoveredSnapshot = reduceFleetMessage(
    offlineSnapshot,
    { ...feedStatus("machine-recovered", "feed-available"), machineName: "Recovered Machine" },
    secondObservedAt,
  );
  const [machineFeed] = recoveredSnapshot.feeds;

  assert.deepEqual([machineFeed?.machine, machineFeed?.machineName, machineFeed?.feed], ["machine-recovered", "Recovered Machine", "live"]);
  assert.equal(machineFeed?.since, null);
  assert.equal(propertyValue(machineFeed, "unavailable"), undefined);
  assert.equal(propertyValue(machineFeed, "reason"), undefined);
});

void test("shows per machine whether it can clear an input line", () => {
  const offered = reduceFleetMessage(emptySnapshot(), { ...feedStatus("machine-a", "feed-available"), clearLine: true }, firstObservedAt);
  assert.equal(offered.feeds[0]?.clearLine, true);
  const withdrawn = reduceFleetMessage(offered, feedStatus("machine-a", "feed-available"), secondObservedAt);
  assert.equal(withdrawn.feeds[0]?.clearLine, undefined);
});

void test("keeps an unfinished agent list on the machine's feed until a status stops saying so", () => {
  const unfinished = reduceFleetMessage(
    emptySnapshot(),
    { ...feedStatus("machine-a", "feed-available"), rosterComplete: false },
    firstObservedAt,
  );
  assert.equal(unfinished.feeds[0]?.rosterComplete, false);
  const finished = reduceFleetMessage(unfinished, { ...feedStatus("machine-a", "feed-available"), rosterComplete: true }, secondObservedAt);
  assert.equal(finished.feeds[0]?.rosterComplete, true);
});

void test("maps a qualified parent reference into a synthetic orchestrator group", () => {
  // Test contract corrected because: the group a row joins is now decided by the reference the
  // sidecar stamps, so a dispatch label no longer names the stub that stands in for the parent.
  const mappedAgent = mapAgentStateMessage({
    ...agentState("machine-a", "lane"),
    parentAgentId: "wM4:pBX",
    parentLabel: "fable-corpus-orch",
    parentRef: { kind: "name", node: "machine-b", value: "fable-corpus-orch" },
  }, "live");

  assert.equal(mappedAgent.parentId, "wM4:pBX");
  assert.equal(mappedAgent.parentLabel, "fable-corpus-orch");
  assert.deepEqual(mappedAgent.parentRef, {
    kind: "name",
    node: "machine-b",
    name: "fable-corpus-orch",
  });
  const groups = groupAgents([mappedAgent]);
  assert.equal(groups[0]?.orchestrator?.name, "fable-corpus-orch (machine-b)");
});

void test("an id parent reference resolves to the live unnamed parent without a duplicate stub", () => {
  const paneId = "w2:p1";
  const unnamedParent = mapAgentStateMessage({
    ...agentState("machine-a", "term-unnamed"),
    name: `unnamed agent (${paneId})`,
    paneId,
    parentAgentId: null,
  }, "live");
  const child = mapAgentStateMessage({
    ...agentState("machine-a", "term-child"),
    parentAgentId: "term-unnamed",
    parentRef: { kind: "id", node: "machine-a", value: "term-unnamed" },
  }, "live");

  const groups = groupAgents([unnamedParent, child]);
  const parentRows = groups.flatMap((group) => [
    ...(group.orchestrator === null ? [] : [group.orchestrator]),
    ...group.lanes,
  ]).filter((row) => row.id === unnamedParent.id);
  const parentGroup = groups.find((group) => group.orchestrator?.id === unnamedParent.id);

  assert.equal(parentRows.length, 1);
  assert.equal(parentGroup?.orchestrator?.isParentStub, undefined);
  assert.deepEqual(parentGroup?.lanes.map((lane) => lane.id), [child.id]);
  assert.equal(groups.some((group) => group.id === "unparented"), false);
});

void test("carries the feed's saved permission switch to the agent row", () => {
  const agentSwitch = { id: "switch-1", permissionMode: "bypass", state: "waiting" } as const;
  assert.deepEqual(mapAgentStateMessage({ ...agentState("machine-a", "lane"), agentSwitch }, "live").agentSwitch, agentSwitch);
});

void test("another agent does not take the board slot a switch took from a row", () => {
  let snapshot = reduceFleetMessage(emptySnapshot(), feedStatus("machine-a", "feed-available"), firstObservedAt);
  for (const agentId of ["first", "second"]) snapshot = reduceFleetMessage(snapshot, agentState("machine-a", agentId), firstObservedAt);
  snapshot = reduceFleetMessage(snapshot, { type: "agent.gone", nodeId: "machine-a", agentId: "first", sessionId: "session-first",
    paneId: "pane-first", occurrenceId: "occurrence-1", reason: "snapshot-absent", switched: true }, secondObservedAt);
  snapshot = reduceFleetMessage(snapshot, { ...agentState("machine-a", "first"), occurrenceId: "occurrence-2", sessionId: "stranger" }, secondObservedAt);
  assert.deepEqual(snapshot.agents.map(({ id }) => id), ["second", "first"]);
});

void test("a stranger in a second switch does not take the place the first switch left", () => {
  const gone = (occurrenceId: string, successor?: string) => ({ type: "agent.gone", nodeId: "machine-a", agentId: "first", sessionId: "session-first",
    paneId: "pane-first", occurrenceId, reason: "snapshot-absent", switched: true,
    ...(successor === undefined ? {} : { replacedBy: { occurrenceId: successor, sessionId: "session-first" } }) }) as const;
  let snapshot = reduceFleetMessage(emptySnapshot(), feedStatus("machine-a", "feed-available"), firstObservedAt);
  for (const agentId of ["first", "second"]) snapshot = reduceFleetMessage(snapshot, agentState("machine-a", agentId), firstObservedAt);
  snapshot = reduceFleetMessage(snapshot, gone("occurrence-1", "occurrence-2"), secondObservedAt);
  snapshot = reduceFleetMessage(snapshot, { ...agentState("machine-a", "first"), occurrenceId: "occurrence-2" }, secondObservedAt);
  snapshot = reduceFleetMessage(snapshot, gone("occurrence-2"), secondObservedAt);
  snapshot = reduceFleetMessage(snapshot, { ...agentState("machine-a", "first"), occurrenceId: "occurrence-3", sessionId: "stranger" }, secondObservedAt);
  assert.deepEqual(snapshot.agents.map(({ id }) => id), ["second", "first"]);
});

void test("carries that an agent is away from the message to its row", () => {
  const agentSwitch = { id: "switch-1", permissionMode: "bypass", state: "stopped" } as const;
  assert.equal(mapAgentStateMessage({ ...agentState("machine-a", "lane"), agentSwitch, away: true }, "live").away, true);
});

void test("carries the host's API retry notice and omits it when cleared", () => {
  const message = agentState("machine-a", "lane", "waiting");
  const apiErrorRetry = { kind: "waiting", nextTryAt: "2026-12-17T14:01:00.000Z" } as const;
  assert.deepEqual(mapAgentStateMessage({ ...message, apiErrorRetry }, "live").apiErrorRetry, apiErrorRetry);
  assert.equal("apiErrorRetry" in mapAgentStateMessage(message, "live"), false);
});

void test("keeps native pane dimensions on the selected agent row", () => {
  const mappedAgent = mapAgentStateMessage({
    ...agentState("machine-a", "native-pane"),
    nativeRows: 61,
    nativeColumns: 107,
  }, "live");

  assert.equal(mappedAgent.nativeRows, 61);
  assert.equal(mappedAgent.nativeColumns, 107);
});

void test("carries the verified repository to the agent row and adds no key without one", () => {
  const verified = mapAgentStateMessage({ ...agentState("machine-a", "verified"), githubRepo: "trig-point/cairn" }, "live");
  const unverified = mapAgentStateMessage(agentState("machine-a", "unverified"), "live");

  assert.equal(verified.githubRepo, "trig-point/cairn");
  assert.equal("githubRepo" in unverified, false);
});

void test("drops every agent on an unreachable machine without remembering its count", () => {
  let snapshot = emptySnapshot();
  snapshot = reduceFleetMessage(
    snapshot,
    feedStatus("machine-a", "feed-available"),
    firstObservedAt,
  );
  for (const agentNumber of [1, 2, 3]) {
    snapshot = reduceFleetMessage(
      snapshot,
      agentState("machine-a", `agent-${agentNumber}`),
      firstObservedAt,
    );
  }
  assert.equal(snapshot.agents.length, 3);

  snapshot = reduceFleetMessage(
    snapshot,
    feedStatus("machine-a", "feed-unavailable"),
    secondObservedAt,
  );
  const snapshotAfterDuplicate = reduceFleetMessage(
    snapshot,
    feedStatus("machine-a", "feed-unavailable"),
    "2026-09-05T12:02:00.000Z",
  );

  assert.deepEqual(snapshot, {
    agents: [],
    feeds: [
      {
        machine: "machine-a",
        feed: "unreachable",
        since: secondObservedAt,
      },
    ],
    departures: [],
    transport: { state: "connecting", since: null, reason: null },
  });
  assert.deepEqual(snapshotAfterDuplicate, snapshot);
  assert.equal(JSON.stringify(snapshot).includes("agent-1"), false);
});

void test("re-derives live idle age when the source snapshot is read again", () => {
  let now = secondObservedAt;
  let monotonicNow = 0;
  const source = new LiveFleetSource({ now: () => now, monotonicNow: () => monotonicNow });
  source.receive({
    ...agentState("machine-a", "agent-a", "waiting"),
    changedAt: firstObservedAt,
    sidecarNow: secondObservedAt,
  });

  assert.equal(source.snapshot().agents[0]?.quietSeconds, 60);
  now = "2026-09-05T12:02:00.000Z";
  monotonicNow = 60_000;
  assert.equal(source.snapshot().agents[0]?.quietSeconds, 120);
});

void test("does not attach idle age to a working row", () => {
  const workingMessage = {
    ...agentState("machine-a", "agent-working", "running"),
    changedAt: firstObservedAt,
    sidecarNow: secondObservedAt,
  };

  const mappedAgent = mapAgentStateMessage(workingMessage, "live", 10_000);

  assert.equal(mappedAgent.liveness, "live");
  assert.equal(mappedAgent.assignment, "working");
  assert.equal(mappedAgent.quietSeconds, null);
  assert.equal(mappedAgent.quietSecondsUnavailableReason, "working");
});

void test("buffers a feed-flap roster frame until the available status arrives", () => {
  const source = new LiveFleetSource({ now: () => secondObservedAt });
  source.receive(feedStatus("machine-a", "feed-available"));
  source.receive(agentState("machine-a", "agent-a"));
  source.receive(feedStatus("machine-a", "feed-unavailable"));

  source.receive(agentState("machine-a", "agent-a", "blocked"));
  assert.deepEqual(source.snapshot().agents, []);

  source.receive(feedStatus("machine-a", "feed-available"));
  assert.equal(source.snapshot().agents[0]?.liveness, "unknown");
  assert.equal(source.snapshot().agents[0]?.assignment, "blocked");
  assert.equal(source.snapshot().agents[0]?.id, "agent-a");
});

void test("a sessionless blocked spawn keeps pane input disabled", () => {
  const pendingAgent = pendingAgentFromSpawn({
    type: "agent.spawned",
    occurrenceId: "occurrence-trust-prompt",
    requestId: "spawn-trust-prompt",
    nodeId: "jetliner",
    agentId: "term-trust-prompt",
    name: "trust-prompt-agent",
    startedState: "blocked",
    sessionId: null,
    paneId: "trust-prompt-pane",
    parentAgentId: null,
  }, "live");

  assert.equal(pendingAgent.inputReady, false);
});

void test("a spawn that lost grouping stays under no orchestrator with its caution", () => {
  const source = new LiveFleetSource({ now: () => firstObservedAt });
  source.receive(feedStatus("machine-a", "feed-available"));
  source.registerPendingAgent({
    type: "agent.spawned",
    occurrenceId: "occurrence-agent-ungrouped",
    requestId: "spawn-request-ungrouped",
    nodeId: "machine-a",
    agentId: "agent-ungrouped",
    name: "agent-ungrouped",
    sessionId: "session-ungrouped",
    paneId: "pane-ungrouped",
    parentAgentId: null,
    groupingStatus: "ungrouped",
    groupingReason: "dispatch roster is locked",
  });

  const pendingRow = source.snapshot().agents[0];
  assert.equal(pendingRow?.groupingStatus, "ungrouped");
  assert.equal(pendingRow?.groupingReason, "dispatch roster is locked");
  const groups = groupAgents(source.snapshot().agents);
  assert.equal(groups[0]?.orchestrator, null);
  assert.equal(groups[0]?.lanes[0]?.id, "agent-ungrouped");
});

void test("does not regress a state row when the spawn acknowledgement arrives second", () => {
  const source = new LiveFleetSource({ now: () => firstObservedAt });
  source.receive(feedStatus("machine-a", "feed-available"));
  source.receive(agentState("machine-a", "agent-new", "running"));

  source.registerPendingAgent({
    type: "agent.spawned",
    occurrenceId: "occurrence-agent-new",
    requestId: "spawn-request",
    nodeId: "machine-a",
    agentId: "agent-new",
    name: "agent-new",
    sessionId: "session-agent-new",
    paneId: "pane-new",
    parentAgentId: null,
  });

  assert.equal(
    source.snapshot().agents.find((agent) => agent.sessionId === "session-agent-new")?.liveness,
    "live",
  );
});

void test("keeps pending rows through feed loss and replay omission until their session state arrives", () => {
  const source = new LiveFleetSource({ now: () => secondObservedAt });
  source.receive(feedStatus("machine-a", "feed-available"));
  source.registerPendingAgent({
    type: "agent.spawned",
    occurrenceId: "occurrence-agent-new",
    requestId: "spawn-request",
    nodeId: "machine-a",
    agentId: "agent-new",
    name: "agent-new",
    sessionId: "session-new",
    paneId: "pane-new",
    parentAgentId: null,
  });

  source.receive(feedStatus("machine-a", "feed-unavailable"));
  assert.equal(source.snapshot().agents[0]?.liveness, "pending");

  source.markTransportUnavailable();
  source.beginTransportRecovery();
  source.receive(feedStatus("machine-a", "feed-available"));
  assert.equal(source.snapshot().agents[0]?.liveness, "pending");

  source.receive({
    type: "agent.state",
    occurrenceId: "occurrence-agent-new",
    nodeId: "machine-a",
    agentId: "agent-new",
    name: "agent-new",
    sessionId: "session-new",
    paneId: "pane-new",
    parentAgentId: null,
    questionId: null,
    state: "running",
  });
  assert.equal(source.snapshot().agents[0]?.liveness, "live");
});

void test("removes an unreachable parent stub before the real parent recovers", () => {
  const source = new LiveFleetSource({ now: () => firstObservedAt });
  source.receive(feedStatus("machine-a", "feed-unavailable"));
  source.registerPendingAgent({
    type: "agent.spawned",
    occurrenceId: "occurrence-child-agent",
    requestId: "spawn-request",
    nodeId: "machine-a",
    agentId: "child-agent",
    name: "child-agent",
    sessionId: "session-child-agent",
    paneId: "pane-child-agent",
    parentAgentId: "parent-agent",
    parentRef: { kind: "name", node: "machine-a", value: "parent-agent" },
  });

  assert.equal(source.snapshot().agents.some((agent) => agent.isParentStub === true), true);
  source.receive(feedStatus("machine-a", "feed-available"));
  assert.equal(source.snapshot().agents.some((agent) => agent.isParentStub === true), false);
  source.receive({
    type: "agent.state",
    occurrenceId: "occurrence-parent-agent",
    nodeId: "machine-a",
    agentId: "parent-agent",
    name: "parent-agent",
    sessionId: "session-parent-agent",
    paneId: "pane-parent-agent",
    parentAgentId: null,
    questionId: null,
    state: "running",
  });

  const snapshot = source.snapshot();
  const parentRows = snapshot.agents.filter((agent) => agent.id === "parent-agent");
  const childRow = snapshot.agents.find((agent) => agent.id === "child-agent");
  const groups = groupAgents(snapshot.agents);

  assert.equal(parentRows.length, 1);
  assert.equal(parentRows[0]?.isParentStub, undefined);
  assert.equal(parentRows[0]?.liveness, "live");
  assert.equal(childRow?.parentId, "parent-agent");
  assert.deepEqual(groups.map((group) => group.orchestrator?.id ?? group.id), ["parent-agent"]);
  assert.deepEqual(groups[0]?.lanes.map((lane) => lane.id), ["child-agent"]);
});

void test("an unreachable feed keeps its pending director without a parent stub", () => {
  const source = new LiveFleetSource({ now: () => firstObservedAt });
  source.registerPendingAgent({
    type: "agent.spawned", nodeId: "machine-a", agentId: "director", name: "director", role: "director",
    occurrenceId: "director-start", requestId: "spawn", sessionId: null, paneId: "pane-director",
    parentAgentId: "parent", parentRef: { kind: "name", node: "machine-a", value: "parent" },
  });
  source.receive(feedStatus("machine-a", "feed-unavailable"));
  assert.deepEqual(source.snapshot().agents.map(agent => agent.id), ["director"]);
});

void test("replaces a live row by agent id when a session id changes", () => {
  const source = new LiveFleetSource();
  source.receive(feedStatus("machine-a", "feed-available"));
  source.receive(agentState("machine-a", "agent-a"));
  source.receive({
    ...agentState("machine-a", "agent-a", "blocked"),
    sessionId: "session-restarted",
    paneId: "pane-restarted",
  });

  assert.deepEqual(
    source.snapshot().agents.map(
      (agent) => [agent.id, agent.sessionId, agent.liveness, agent.assignment],
    ),
    [["agent-a", "session-restarted", "unknown", "blocked"]],
  );
});

void test("LiveFleetSource preserves feed rows and agents when the browser transport closes", () => {
  const publishedSnapshots: FleetSnapshot[] = [];
  const source = new LiveFleetSource({
    now: () => secondObservedAt,
    onProtocolError: (error) => {
      throw error;
    },
  });
  const unsubscribe = source.subscribe((snapshot) => {
    publishedSnapshots.push(snapshot);
  });

  source.receive(feedStatus("machine-a", "feed-available"));
  source.receive(agentState("machine-a", "agent-a"));
  const readSnapshot = source.snapshot();
  readSnapshot.agents.length = 0;
  const readAgent = source.snapshot().agents[0];
  assert.ok(readAgent);
  readAgent.name = "mutated outside the source";
  assert.equal(source.snapshot().agents[0]?.name, "agent-a");
  source.markTransportUnavailable();
  assert.deepEqual(publishedSnapshots[2], {
    joinRequests: { state: "disconnected", requests: [] },
    joinAnswers: { sending: [], notices: [] },
    agents: [{
      id: "agent-a",
      name: "agent-a",
      agentName: "agent-a",
      machine: "machine-a",
      parentId: null,
      sessionId: "session-agent-a",
      paneId: "pane-agent-a",
      questionId: null,
      liveness: "live",
      assignment: "working",
      quietSeconds: null,
      quietSecondsUnavailableReason: "working",
      asOf: null,
      feed: "live",
      occurrenceId: "occurrence-1",
    }],
    feeds: [{ machine: "machine-a", feed: "live", since: null }],
    departures: [],
    transport: { state: "down", since: secondObservedAt, reason: null },
  });
  unsubscribe();
  source.receive(feedStatus("machine-a", "feed-available"));

  assert.equal(publishedSnapshots.length, 3);
  assert.deepEqual(source.snapshot(), {
    joinRequests: { state: "disconnected", requests: [] },
    joinAnswers: { sending: [], notices: [] },
    agents: [{
      id: "agent-a",
      name: "agent-a",
      agentName: "agent-a",
      machine: "machine-a",
      parentId: null,
      sessionId: "session-agent-a",
      paneId: "pane-agent-a",
      questionId: null,
      liveness: "live",
      assignment: "working",
      quietSeconds: null,
      quietSecondsUnavailableReason: "working",
      asOf: null,
      feed: "live",
      occurrenceId: "occurrence-1",
    }],
    feeds: [
      {
        machine: "machine-a",
        feed: "live",
        since: null,
      },
    ],
    departures: [],
    transport: { state: "down", since: secondObservedAt, reason: null },
  });
});

void test("a machine returning to available clears only its own parent stubs", () => {
  // Red: liveMapper.ts:310, the machine comparison dropped from the sweep, and one machine
  // recovering deletes the parent stub still holding a pending child on the other.
  const source = new LiveFleetSource({ now: () => firstObservedAt });
  source.receive(feedStatus("machine-a", "feed-unavailable"));
  source.receive(feedStatus("machine-b", "feed-unavailable"));
  for (const machine of ["machine-a", "machine-b"]) {
    source.registerPendingAgent({
      type: "agent.spawned",
      occurrenceId: `occurrence-child-${machine}`,
      requestId: `spawn-request-${machine}`,
      nodeId: machine,
      agentId: `child-${machine}`,
      name: `child-${machine}`,
      sessionId: `session-child-${machine}`,
      paneId: `pane-child-${machine}`,
      parentAgentId: `parent-${machine}`,
      parentRef: { kind: "name", node: machine, value: `parent-${machine}` },
    });
  }

  assert.equal(source.snapshot().agents.filter((agent) => agent.isParentStub === true).length, 2);
  source.receive(feedStatus("machine-b", "feed-available"));

  assert.deepEqual(
    source.snapshot().agents
      .filter((agent) => agent.isParentStub === true)
      .map((agent) => [agent.id, agent.machine]),
    [["parent-machine-a", "machine-a"]],
  );
});

const behindConnector = {
  connector: { protocolVersion: 8, build: "a1b2c3d" },
  plane: { protocolVersion: 9, build: "e4f5a6b" },
};

function versionMismatchStatus(nodeId: string): AgentFeedStatusMessage {
  return {
    ...unavailableFeedStatus(nodeId, "version-mismatch", "connector protocol version 8 is not 9"),
    versionMismatch: behindConnector,
  };
}

void test("a version mismatch keeps both versions on the machine feed until the machine recovers", () => {
  const mismatchSnapshot = reduceFleetMessage(
    emptySnapshot(),
    versionMismatchStatus("machine-behind"),
    firstObservedAt,
  );
  const [mismatchFeed] = mismatchSnapshot.feeds;

  assert.equal(mismatchFeed?.feed, "unreachable");
  assert.equal(propertyValue(mismatchFeed, "unavailable"), "version-mismatch");
  assert.deepEqual(propertyValue(mismatchFeed, "versionMismatch"), behindConnector);

  const recoveredSnapshot = reduceFleetMessage(
    mismatchSnapshot,
    feedStatus("machine-behind", "feed-available"),
    secondObservedAt,
  );
  assert.equal(propertyValue(recoveredSnapshot.feeds[0], "versionMismatch"), undefined);
});

void test("no agent on a version-mismatched machine reads live, even when a stray frame follows", () => {
  const source = new LiveFleetSource({ now: () => firstObservedAt });
  source.receive(feedStatus("machine-behind", "feed-available"));
  source.receive(feedStatus("machine-current", "feed-available"));
  source.receive(agentState("machine-behind", "behind-lane"));
  source.receive(agentState("machine-current", "current-lane"));
  assert.deepEqual(
    source.snapshot().agents.map((agent) => [agent.machine, agent.id, agent.liveness]),
    [["machine-behind", "behind-lane", "live"], ["machine-current", "current-lane", "live"]],
  );

  source.receive(versionMismatchStatus("machine-behind"));
  source.receive(agentState("machine-behind", "behind-late"));

  assert.deepEqual(
    source.snapshot().agents.map((agent) => [agent.machine, agent.id, agent.liveness]),
    [["machine-current", "current-lane", "live"]],
  );
});

void test("machine command revisions survive unrelated statuses and clear explicitly without affecting another machine", () => {
  const macCommands = { revision: "a".repeat(64), claude: [{ name: "/watch", description: "Mac command" }], codex: [], muse: [] };
  const remoteCommands = { revision: "b".repeat(64), claude: [{ name: "/deploy", description: "Remote command" }], codex: [], muse: [] };
  let snapshot = reduceFleetMessage(emptySnapshot(), { ...feedStatus("mac", "feed-available"), slashCommands: macCommands }, firstObservedAt);
  snapshot = reduceFleetMessage(snapshot, { ...feedStatus("remote", "feed-available"), slashCommands: remoteCommands }, firstObservedAt);
  snapshot = reduceFleetMessage(snapshot, feedStatus("mac", "feed-available"), secondObservedAt);
  assert.deepEqual(snapshot.feeds.find((feed) => feed.machine === "mac")?.slashCommands, macCommands);
  snapshot = reduceFleetMessage(snapshot, { ...feedStatus("mac", "feed-available"), slashCommands: null }, secondObservedAt);
  assert.equal(snapshot.feeds.find((feed) => feed.machine === "mac")?.slashCommands, undefined);
  assert.deepEqual(snapshot.feeds.find((feed) => feed.machine === "remote")?.slashCommands, remoteCommands);
});

void test("a feed keeps the terminal support it was told of until the connection drops", () => {
  const parsed = parseServerMessage({ ...feedStatus("member-a", "feed-available"), terminals: true });
  assert.equal(parsed.type, "agent.feed.status");
  const source = new LiveFleetSource({ now: () => firstObservedAt });
  source.receive(parsed);
  assert.equal(source.snapshot().feeds[0]?.terminals, true);
  source.setTransportState("down");
  assert.equal(source.snapshot().feeds[0]?.terminals, undefined);
});

void test("carries a Gemini lane's confirmed route to the agent row and adds no key when unknown", () => {
  const gateway = mapAgentStateMessage({ ...agentState("machine-a", "gateway"), geminiRoute: "gateway" }, "live");
  const own = mapAgentStateMessage({ ...agentState("machine-a", "own"), geminiRoute: "own-login" }, "live");
  const unknown = mapAgentStateMessage(agentState("machine-a", "unknown"), "live");

  assert.equal(gateway.geminiRoute, "gateway");
  assert.equal(own.geminiRoute, "own-login");
  assert.equal("geminiRoute" in unknown, false);
});

void test("carries Gemini route model lists onto MachineFeed and omits unreadable routes", () => {
  const both = reduceFleetMessage(emptySnapshot(), {
    ...feedStatus("node-g", "feed-available"),
    geminiRouteModels: { gateway: ["gemini-helium", "gemini-4-neon"], "own-login": ["gemini-4-neon-high", "gemini-4-carbon-high"] },
  }, firstObservedAt);
  const onlyOwn = reduceFleetMessage(emptySnapshot(), {
    ...feedStatus("node-o", "feed-available"),
    geminiRouteModels: { "own-login": ["gemini-4-neon-high"] },
  }, firstObservedAt);
  const neither = reduceFleetMessage(emptySnapshot(), feedStatus("node-u", "feed-available"), firstObservedAt);

  assert.deepEqual(both.feeds[0]?.geminiRouteModels, {
    gateway: ["gemini-helium", "gemini-4-neon"], "own-login": ["gemini-4-neon-high", "gemini-4-carbon-high"],
  });
  assert.deepEqual(onlyOwn.feeds[0]?.geminiRouteModels, { "own-login": ["gemini-4-neon-high"] });
  assert.equal(neither.feeds[0]?.geminiRouteModels, undefined);
});

void test("carries reported os onto MachineFeed and omits it when absent", () => {
  const withOs = reduceFleetMessage(emptySnapshot(), { ...feedStatus("win-node", "feed-available"), os: "win32" }, firstObservedAt);
  const withoutOs = reduceFleetMessage(emptySnapshot(), feedStatus("unknown-node", "feed-available"), firstObservedAt);

  assert.equal(withOs.feeds[0]?.os, "win32");
  assert.equal(withoutOs.feeds[0]?.os, undefined);
});

void test("carries the start role to the agent row", () => {
  assert.equal(mapAgentStateMessage({ ...agentState("machine-a", "started"), startedRole: "lane" }, "live").startedRole, "lane");
});

void test("the agent row carries the host's kept size, so every device shows the same switch", () => {
  const row = mapAgentStateMessage({ ...agentState("machine-a", "kept"), paneSize: "kept" }, "live");

  assert.equal(row.paneSize, "kept");
  assert.equal("paneSize" in mapAgentStateMessage(agentState("machine-a", "older-host"), "live"), false);
});
