import { inferInputState, type ScreenReadOutcome } from "../src/feed/input-inference.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { parseRawFeedEvent } from "@cairn/contract/fleet";
import fc from "fast-check";
import {
  FeedConsumer,
  mapRawAgentSnapshot,
  type AgentFeedMessage,
  type DaemonFeedSource,
  type FeedEventListener,
  type FeedMessageListener,
  type FeedSourceLifecycle,
  type FeedUnsubscribe,
  type RawAgentSnapshot,
  type RawFeedEvent,
} from "../src/feed/index.ts";
import { parseServerMessage, type AgentSpawnedMessage } from "@cairn/contract";
import { CONNECTOR_PROTOCOL_VERSION, type InventoryPosition, type MachineLoadSample } from "@cairn/contract/fleet";
import { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import { sameAgentState } from "../src/feed/consumer.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import { countLiveLanes, laneLoadAllowsStart, readFleetOccupancy } from "../src/feed/lane-counts.ts";
import { TEST_HANG_CEILING_MILLISECONDS } from "./helpers.mts";
import { memoryUplink } from "./connector-uplink-memory-transport.mts";

class ScriptedFeedSource implements DaemonFeedSource {
  public readonly nodeId: string;
  public readonly heartbeatIntervalMs?: number;
  private eventListener: FeedEventListener | undefined;
  private lifecycle: FeedSourceLifecycle | undefined;

  public constructor(nodeId: string, heartbeatIntervalMs?: number) {
    this.nodeId = nodeId;
    if (heartbeatIntervalMs !== undefined) {
      this.heartbeatIntervalMs = heartbeatIntervalMs;
    }
  }

  public subscribe(
    listener: FeedEventListener,
    lifecycle: FeedSourceLifecycle,
  ): FeedUnsubscribe {
    this.eventListener = listener;
    this.lifecycle = lifecycle;
    return () => {
      if (this.eventListener === listener) {
        this.eventListener = undefined;
        this.lifecycle = undefined;
      }
    };
  }

  public open(generation?: number): void {
    this.requireLifecycle().open(generation);
  }

  public inventorySession(sessionId: string): void {
    this.requireLifecycle().inventorySession?.(sessionId);
  }

  public emit(event: RawFeedEvent, inventory?: InventoryPosition | null): void {
    const listener = this.eventListener;
    if (listener === undefined) {
      throw new Error(`${this.nodeId} has no feed listener`);
    }
    listener(event, inventory);
  }

  public close(reason: string): void {
    this.requireLifecycle().closed(reason);
  }

  private requireLifecycle(): FeedSourceLifecycle {
    if (this.lifecycle === undefined) {
      throw new Error(`${this.nodeId} has no feed lifecycle`);
    }
    return this.lifecycle;
  }
}
const MAPPED_OCCURRENCE_ID = "occurrence-mapped";

function rawAgent(
  suffix: string,
  overrides: Partial<RawAgentSnapshot> = {},
): RawAgentSnapshot {
  return {
    terminal_id: `terminal-${suffix}`,
    agent_status: "idle",
    agent: "claude",
    name: `agent-${suffix}`,
    agent_session: {
      source: "herdr:claude",
      agent: "claude",
      kind: "id",
      value: `session-${suffix}`,
    },
    pane_id: `pane-${suffix}`,
    workspace_id: `workspace-${suffix}`,
    ...overrides,
  };
}

void test("metadata cannot keep an empty Fleet roster fresh", (context) => {
  let now = 10;
  context.mock.method(performance, "now", () => now);
  const source = new ScriptedFeedSource("fixture");
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 100 });
  context.after(() => consumer.close());
  source.open();
  source.inventorySession("fixture-feed");
  const empty = { event: "agent.list", agents: [] } as const;
  source.emit(empty, { sessionId: "fixture-feed", sequence: 1 });
  assert.deepEqual(consumer.liveFleetInventory(source.nodeId), { agents: [], panes: new Set() });
  now = 111;
  source.emit({ ...empty, fresh: false }, null);
  assert.equal(consumer.liveFleetInventory(source.nodeId), "stale");
  source.emit(empty, { sessionId: "fixture-feed", sequence: 2 });
  assert.deepEqual(consumer.liveFleetInventory(source.nodeId), { agents: [], panes: new Set() });
});

void test("a feed status says whether the roster has arrived and is published again when it does", context => {
  const source = new ScriptedFeedSource("fixture");
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 100 });
  context.after(() => consumer.close());
  const seen: unknown[] = [];
  consumer.subscribe(({ message }) => {
    if (message.type === "agent.feed.status") seen.push([message.status, message.rosterComplete]);
    else if (message.type === "agent.state") seen.push(message.type);
  });
  const list = { event: "agent.list", agents: [rawAgent("listed")] } as const;
  source.open();
  source.emit(list);
  source.emit(list);
  source.close("connector gone");
  source.open();
  source.emit({ event: "agent.list", agents: [] });
  assert.deepEqual(seen, [
    ["feed-unavailable", undefined], ["feed-available", false], "agent.state", ["feed-available", true],
    ["feed-unavailable", undefined], ["feed-available", false], ["feed-available", true],
  ]);
});

void test("fresh Fleet inventory retains an unclassified pane until it disappears", context => {
  const source = new ScriptedFeedSource("fixture");
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 100 });
  context.after(() => consumer.close());
  source.open();
  source.inventorySession("fixture-feed");
  const { agent: omittedKind, ...unclassified } = rawAgent("unclassified");
  void omittedKind;
  source.emit({ event: "agent.list", agents: [unclassified] }, { sessionId: "fixture-feed", sequence: 1 });
  assert.deepEqual(consumer.liveFleetInventory(source.nodeId), { agents: [], panes: new Set([unclassified.pane_id]) });
  source.emit({ event: "agent.list", agents: [] }, { sessionId: "fixture-feed", sequence: 2 });
  assert.deepEqual(consumer.liveFleetInventory(source.nodeId), { agents: [], panes: new Set() });
});

void test("counts live lanes on their own machine after resolving a same-named parent", (context) => {
  const parentMachine = new ScriptedFeedSource("node-parent");
  const laneMachine = new ScriptedFeedSource("node-lane");
  const consumer = new FeedConsumer([parentMachine, laneMachine], { heartbeatSilenceMs: 200 });
  context.after(() => consumer.close());
  const counts = () => countLiveLanes(consumer.laneCountInventory());
  parentMachine.open();
  laneMachine.open();
  parentMachine.emit({ event: "agent.list", agents: [
    rawAgent("parent", { name: "shared-name", agent_status: "working" }),
    rawAgent("other", { name: "shared-name", agent_status: "working" }),
    rawAgent("head", { role: "orchestrator", agent_status: "working" }),
    rawAgent("director", { role: "director", agent_status: "working", parent_name: "agent-head", parent_node: "node-parent" }),
  ] });
  assert.deepEqual(counts(), { machines: [{ machine: "node-parent", liveLanes: 2 }, { machine: "node-lane", liveLanes: null }], total: null });
  laneMachine.emit({ event: "agent.list", agents: [
    rawAgent("child", { agent_status: "working", parent_link: {
      ref: { kind: "session", node: "node-parent", value: '["claude","session-parent"]' }, label: "shared-name",
    } }),
    rawAgent("worked", { agent_status: "done", agent_session: null }),
    rawAgent("idle"),
  ] });
  assert.deepEqual(counts(), { machines: [{ machine: "node-parent", liveLanes: 1 }, { machine: "node-lane", liveLanes: 2 }], total: 3 });
});

for (const { title, agents, expected } of [
  {
    title: "director, orchestrator, and lane",
    agents: [
      rawAgent("director", { name: "boss", role: "director", agent_status: "working" }),
      rawAgent("lead", { name: "lead", role: "orchestrator", agent_status: "working", parent_name: "boss", parent_node: "node-role" }),
      rawAgent("worker", { name: "worker", role: "lane", agent_status: "working", parent_name: "lead", parent_node: "node-role" }),
    ],
    expected: { total: 1, liveLanes: 1, idleLanes: 0, slotOccupancy: 1 },
  },
  {
    title: "unnamed role under director uses name rule",
    agents: [
      rawAgent("director", { name: "boss", role: "director", agent_status: "working" }),
      rawAgent("crew-orch", { name: "crew-orch", agent_status: "working", parent_name: "boss", parent_node: "node-role" }),
      rawAgent("worker", { name: "worker", agent_status: "working", parent_name: "crew-orch", parent_node: "node-role" }),
    ],
    expected: { total: 1, liveLanes: 1, idleLanes: 0, slotOccupancy: 1 },
  },
  {
    title: "orchestrator under orchestrator",
    agents: [
      rawAgent("top", { name: "top", role: "orchestrator", agent_status: "working" }),
      rawAgent("sub", { name: "sub", role: "orchestrator", agent_status: "working", parent_name: "top", parent_node: "node-role" }),
      rawAgent("worker", { name: "worker", role: "lane", agent_status: "working", parent_name: "sub", parent_node: "node-role" }),
    ],
    expected: { total: 1, liveLanes: 1, idleLanes: 0, slotOccupancy: 1 },
  },
  {
    title: "unparented orchestrator by name",
    agents: [
      rawAgent("solo-orch", { name: "solo-orch", agent_status: "working" }),
    ],
    expected: { total: 0, liveLanes: 0, idleLanes: 0, slotOccupancy: 0 },
  },
  {
    title: "saved lane role overrides orch name",
    agents: [
      rawAgent("director", { name: "boss", role: "director", agent_status: "working" }),
      rawAgent("worker-orch", { name: "worker-orch", role: "lane", agent_status: "working", parent_name: "boss", parent_node: "node-role" }),
    ],
    expected: { total: 1, liveLanes: 1, idleLanes: 0, slotOccupancy: 1 },
  },
  {
    title: "idle orchestrator under director",
    agents: [
      rawAgent("director", { name: "boss", role: "director", agent_status: "idle" }),
      rawAgent("lead", { name: "lead", role: "orchestrator", agent_status: "idle", parent_name: "boss", parent_node: "node-role" }),
      rawAgent("worker", { name: "worker", role: "lane", agent_status: "idle", parent_name: "lead", parent_node: "node-role" }),
    ],
    expected: { total: 0, liveLanes: 0, idleLanes: 1, slotOccupancy: 0 },
  },
  {
    title: "ready sessionless orchestrator under director",
    agents: [
      rawAgent("director", { name: "boss", role: "director", agent_status: "idle" }),
      rawAgent("lead", { name: "lead", role: "orchestrator", agent_status: "idle", agent_session: null, interactive_ready: true, parent_name: "boss", parent_node: "node-role" }),
      rawAgent("worker", { name: "worker", role: "lane", agent_status: "idle", agent_session: null, interactive_ready: true, parent_name: "lead", parent_node: "node-role" }),
    ],
    expected: { total: 0, liveLanes: 0, idleLanes: 1, slotOccupancy: 1 },
  },
  {
    title: "nested lanes under director",
    agents: [
      rawAgent("director", { name: "boss", role: "director", agent_status: "working" }),
      rawAgent("outer", { name: "outer", role: "lane", agent_status: "working", parent_name: "boss", parent_node: "node-role" }),
      rawAgent("inner", { name: "inner", role: "lane", agent_status: "working", parent_name: "outer", parent_node: "node-role" }),
    ],
    expected: { total: 2, liveLanes: 2, idleLanes: 0, slotOccupancy: 2 },
  },
]) {
  void test(`lane counts by role: ${title}`, (context) => {
    const source = new ScriptedFeedSource("node-role");
    const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 200 });
    context.after(() => consumer.close());
    source.open();
    source.emit({ event: "agent.list", agents });
    const counts = countLiveLanes(consumer.laneCountInventory());
    const occupancy = readFleetOccupancy(consumer.occupancyInventory(), [], performance.now(), Infinity, Infinity).nodes[source.nodeId]!;
    assert.deepEqual(
      { total: counts.total, liveLanes: occupancy.liveLanes, idleLanes: occupancy.idleLanes, slotOccupancy: occupancy.slotOccupancy },
      expected,
    );
  });
}

void test("orchestrator on a member node under a director on the host node is not counted as a lane", (context) => {
  const directorSource = new ScriptedFeedSource("host-node");
  const memberSource = new ScriptedFeedSource("member-node");
  const consumer = new FeedConsumer([directorSource, memberSource], { heartbeatSilenceMs: 200 });
  context.after(() => consumer.close());
  directorSource.open();
  memberSource.open();
  directorSource.emit({ event: "agent.list", agents: [
    rawAgent("director", { name: "boss", role: "director", agent_status: "working" }),
  ] });
  memberSource.emit({ event: "agent.list", agents: [
    rawAgent("lead", { name: "lead", role: "orchestrator", agent_status: "working", parent_name: "boss", parent_node: "host-node" }),
    rawAgent("worker", { name: "worker", role: "lane", agent_status: "working", parent_name: "lead", parent_node: "member-node" }),
  ] });
  const counts = countLiveLanes(consumer.laneCountInventory());
  const { nodes } = readFleetOccupancy(consumer.occupancyInventory(), [], performance.now(), Infinity, Infinity);
  const hostNode = nodes["host-node"]!;
  const memberNode = nodes["member-node"]!;
  assert.deepEqual(
    {
      counts,
      hostOccupancy: { liveLanes: hostNode.liveLanes, idleLanes: hostNode.idleLanes, slotOccupancy: hostNode.slotOccupancy },
      memberOccupancy: { liveLanes: memberNode.liveLanes, idleLanes: memberNode.idleLanes, slotOccupancy: memberNode.slotOccupancy },
    },
    {
      counts: { machines: [{ machine: "host-node", liveLanes: 0 }, { machine: "member-node", liveLanes: 1 }], total: 1 },
      hostOccupancy: { liveLanes: 0, idleLanes: 0, slotOccupancy: 0 },
      memberOccupancy: { liveLanes: 1, idleLanes: 0, slotOccupancy: 1 },
    },
  );
});

void test("only the current inventory session can replace a known empty list in source order", (context) => {
  const source = new ScriptedFeedSource("node-ordered");
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 200 });
  context.after(() => consumer.close());
  const occupancy = () => readFleetOccupancy(consumer.occupancyInventory(), [], performance.now(), Infinity, Infinity).nodes[source.nodeId]!;
  source.open();
  source.inventorySession("current");
  const empty = { event: "agent.list" as const, agents: [] };
  const occupied = { ...empty, agents: [rawAgent("ordered", { agent_status: "working" })] };
  assert.equal(countLiveLanes(consumer.laneCountInventory()).total, null);
  source.emit(empty, { sessionId: "current", sequence: 2 });
  source.emit(occupied, { sessionId: "current", sequence: 1 });
  source.emit(occupied, { sessionId: "current", sequence: 2 });
  source.emit(occupied, { sessionId: "previous", sequence: 9 });
  source.emit({ ...occupied, fresh: false }, null);
  assert.equal(consumer.laneCountInventory()[0]?.sequence, 2);
  assert.equal(countLiveLanes(consumer.laneCountInventory()).total, 0);
  assert.equal(occupancy().slotOccupancy, 0);
  source.emit(occupied, { sessionId: "current", sequence: 3 });
  assert.equal(countLiveLanes(consumer.laneCountInventory()).total, 1);
  const [agent] = occupied.agents;
  assert.ok(agent);
  source.emit(statusEvent(agent.pane_id, "unknown"), { sessionId: "current", sequence: 6 });
  source.emit(statusEvent(agent.pane_id, "done"), { sessionId: "current", sequence: 5 });
  source.emit(statusEvent(agent.pane_id, "done"), { sessionId: "previous", sequence: 99 });
  assert.deepEqual([occupancy().slotOccupancy, occupancy().activeAgents, occupancy().idleLanes], [1, null, null]);
  source.emit(statusEvent(agent.pane_id, "blocked"), { sessionId: "current", sequence: 7 });
  assert.deepEqual([occupancy().slotOccupancy, occupancy().activeAgents, occupancy().blockedAgents, occupancy().idleLanes], [1, 0, 1, 0]);
  const link = { ref: { kind: "cairn" as const, node: "node-parent", value: "parent-id" }, label: "new-parent" };
  source.emit({ ...occupied, fresh: false, agents: [{
    ...agent, parent_link: link, parent_agent_id: link.ref.value, parent_label: link.label,
  }] }, null);
  const updated = consumer.getRoster()[0]?.message;
  assert.deepEqual([updated?.parentRef, updated?.parentAgentId, updated?.parentLabel], [link.ref, link.ref.value, link.label]);
  source.emit({ ...occupied, fresh: false, agents: [{
    ...agent, parent_link: null, parent_agent_id: null, parent_label: null,
  }] }, null);
  const cleared = consumer.getRoster()[0]?.message;
  assert.deepEqual([cleared?.parentRef, cleared?.parentAgentId, cleared?.parentLabel], [undefined, null, undefined]);
  assert.equal(consumer.laneCountInventory()[0]?.sequence, 3);
});

void test("a metadata tick sets and clears the dispatch roster flag on the agent's retained record", (context) => {
  const source = new ScriptedFeedSource("node-roster");
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 200 });
  context.after(() => consumer.close());
  source.open();
  const listed = { event: "agent.list" as const, agents: [rawAgent("roster-lane")] };
  source.emit(listed);
  const [agent] = listed.agents;
  assert.ok(agent);
  const flag = () => {
    let value: boolean | undefined;
    consumer.observeRawRecords(source.nodeId, ({ record }) => { value = record.dispatch_roster_unavailable; })();
    return value;
  };
  source.emit({ ...listed, fresh: false, agents: [{ ...agent, dispatch_roster_unavailable: true }] }, null);
  assert.equal(flag(), true);
  source.emit({ ...listed, fresh: false, agents: [agent] }, null);
  assert.equal(flag(), undefined);
});

function managedTarget(agent: RawAgentSnapshot) {
  return { paneId: agent.pane_id, terminalId: agent.terminal_id, agentName: agent.name!, agentKind: agent.agent! };
}

function spawnReceipt(requestId: string, nodeId: string, agent: Extract<AgentFeedMessage, { message: { type: "agent.state" } }>["message"]): AgentSpawnedMessage {
  return {
    type: "agent.spawned", nodeId, requestId, agentId: agent.agentId, paneId: agent.paneId,
    occurrenceId: agent.occurrenceId, sessionId: agent.sessionId, name: agent.name,
    harness: "claude", model: "default", effort: "unknown", parentAgentId: null,
  };
}

void test("lane admission distinguishes fresh, saturated, and unknown load", () => {
  const sample: MachineLoadSample = { sequence: 1, cpuBusy: 0.5, cpuCount: 4, loadAverage: [3, 5, 5], loadAverageUnsupported: false, memory: null };
  const observation = { sessionId: "load-session", receivedAt: 10, sample };
  const read = (fields: Partial<MachineLoadSample>) => laneLoadAllowsStart({ ...observation, sample: { ...sample, ...fields } }, 20, 10);
  assert.equal(read({}), true);
  assert.equal(read({ loadAverage: [4, 5, 5] }), false);
  assert.equal(read({ cpuCount: null }), undefined);
  assert.equal(read({ loadAverage: null }), undefined);
  const withoutLoadAverage = { loadAverage: null, loadAverageUnsupported: true };
  assert.equal(read({ ...withoutLoadAverage, cpuBusy: 1 }), false);
  assert.equal(read(withoutLoadAverage), true);
  assert.equal(read({ ...withoutLoadAverage, cpuBusy: null }), undefined);
  assert.equal(laneLoadAllowsStart(observation, 21, 10), undefined);
  assert.equal(laneLoadAllowsStart(undefined, 20, 10), undefined);
});

void test("an unmatched launch stays unknown until failure or its inventory session ends", (context) => {
  const source = new ScriptedFeedSource("node-pending");
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 200 });
  context.after(() => consumer.close());
  const occupancy = (age = 0) => readFleetOccupancy(
    consumer.occupancyInventory(), [], performance.now() + age, Infinity, Infinity,
  ).nodes[source.nodeId]?.slotOccupancy;
  source.open();
  const empty = { event: "agent.list", agents: [] } as const;
  source.emit(empty);
  const fail = consumer.beginManagedLaunch(source.nodeId, "first", managedTarget(rawAgent("first")));
  source.emit(empty);
  assert.equal(occupancy(60_000), null);
  fail(null);
  assert.equal(occupancy(), 0);
  consumer.beginManagedLaunch(source.nodeId, "second", managedTarget(rawAgent("second")));
  source.close("disconnected");
  assert.equal(occupancy(), null);
  source.open();
  source.emit(empty);
  assert.equal(occupancy(), 0);
});

void test("managed spawn receipts and delivered inventory bind once across a feed gap", (context) => {
  const source = new ScriptedFeedSource("node-managed");
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 200 });
  context.after(() => consumer.close());
  const occupancy = () => readFleetOccupancy(consumer.occupancyInventory(), [], performance.now(), Infinity, Infinity).nodes[source.nodeId]!;
  const launch = rawAgent("managed", { role: "orchestrator", agent_status: "working" });
  source.open();
  const settle = consumer.beginManagedLaunch(source.nodeId, "managed-request", managedTarget(launch));
  settle("delivered");
  source.emit({ event: "agent.list", agents: [launch] });
  assert.deepEqual([occupancy().liveLanes, occupancy().slotOccupancy], [0, 1]);
  source.emit({ event: "agent.list", agents: [{ ...launch, role: "lane" }] });
  assert.deepEqual([occupancy().liveLanes, occupancy().slotOccupancy], [1, 1]);
  source.close("disconnected");
  assert.equal(occupancy().slotOccupancy, null);
  source.open();
  source.emit({ event: "agent.list", agents: [launch] });
  assert.equal(occupancy().slotOccupancy, 1);
  const replacement = { ...launch, agent_session: rawAgent("replacement").agent_session! };
  source.emit({ event: "agent.list", agents: [replacement] });
  assert.equal(occupancy().slotOccupancy, 0);
  const late = consumer.beginManagedLaunch(source.nodeId, "late-request", managedTarget(launch));
  late("delivered");
  source.close("reconnect during dispatch");
  source.open();
  source.emit({ event: "agent.list", agents: [launch] });
  assert.equal(occupancy().slotOccupancy, null);
  late(spawnReceipt("late-request", source.nodeId, consumer.getRoster()[0]!.message));
  assert.deepEqual(occupancy().launchCredits.map(({ requestId }) => requestId), ["late-request"]);
  const short = consumer.beginManagedLaunch(source.nodeId, "short", managedTarget(launch));
  const receipt = spawnReceipt("short", source.nodeId, consumer.getRoster()[0]!.message);
  source.emit({ event: "agent.list", agents: [] });
  short(receipt);
  assert.equal(occupancy().slotOccupancy, null);
  source.emit({ event: "agent.list", agents: [] });
  assert.equal(occupancy().slotOccupancy, 0);
});

void test("reported lane counts agree with source order across feed and control changes", async () => {
  const machines = ["host", "current", "legacy"] as const;
  const credentials = machines.map((nodeId) => ({ nodeId, secret: `inventory-fixture-${nodeId}` }));
  const events = ["worked", "idle", "empty", "replay", "metadata", "handoff", "disconnect", "reconnect", "track", "reorder"] as const;
  const changes = fc.tuple(fc.constantFrom(...machines), fc.constantFrom(...events));
  await fc.assert(fc.asyncProperty(fc.array(changes, { maxLength: 60, size: "large" }), async (schedule) => {
    const wire = memoryUplink((secret) => credentials.find((credential) => credential.secret === secret)?.nodeId);
    const server = await ConnectorUplinkServer.start({ bindHost: "127.0.0.1", port: 0, verifier: new StaticMachineRegistry(credentials), transportFactory: wire.transportFactory });
    const directSource = new ScriptedFeedSource("host");
    const consumer = new FeedConsumer([directSource, server.feedSourceFor("current"), server.feedSourceFor("legacy")], { heartbeatSilenceMs: 200 });
    const connect = (credential: (typeof credentials)[number]) => {
      const leg = wire.dialRawLeg(credential.secret);
      assert.ok(leg);
      leg.send(JSON.stringify({
        type: "connector.hello", forkCommit: "8504e5cf", daemonProtocolVersion: 20,
        protocolVersion: CONNECTOR_PROTOCOL_VERSION - Number(credential.nodeId === "legacy"),
      }));
      leg.send(JSON.stringify({ type: "connector.feed", event: { event: "subscription.started" } }));
      assert.ok(server.hasControlLeg(credential.nodeId));
      return leg;
    };
    const truth = { host: false, current: false, legacy: false };
    const online = { host: true, current: true, legacy: true };
    const ready = { host: false, current: false, legacy: false };
    const legs = new Map<(typeof machines)[number], ReturnType<typeof connect>>();
    let hostGeneration = 0;
    let hostSequence = 0;
    let tracked = false;
    let manager = rawAgent("manager", { role: "orchestrator", agent_status: "working" });
    let managedLaunches = 0;
    const hostSession = () => `host-${hostGeneration}`;
    const handoff = (machine: (typeof machines)[number]) => {
      legs.set(machine, connect(credentials.find(({ nodeId }) => nodeId === machine)!));
      if (machine !== "host") {
        online[machine] = true;
        ready[machine] = false;
      }
    };
    const sendList = (machine: (typeof machines)[number], change: (typeof events)[number]) => {
      const local = machine === "host";
      const legacy = machine === "legacy";
      const fresh = change === "worked" || change === "idle" || change === "empty";
      const lane = rawAgent(local ? `direct-${hostGeneration}` : machine, {
        agent_status: legacy ? "working" : local && change === "idle" ? "idle" : "done",
        ...(local ? { name: "direct", agent_session: null } : {}),
        ...(machine === "current" ? { agent_session: null, parent_node: "host", parent_name: "direct" } : {}),
        ...(change === "metadata" ? { slash_commands: [{ name: "/review", description: "Review" }] } : {}),
      });
      const agents = change === "empty" || change === "replay" ? [] : local && tracked ? [lane, manager] : [lane];
      const event = { event: "agent.list" as const, agents, ...(legacy ? {} : { fresh }) };
      if (local) {
        directSource.emit(event, fresh ? { sessionId: hostSession(), sequence: ++hostSequence } : null);
        return;
      }
      const leg = legs.get(machine);
      if (legacy && fresh) leg?.send(JSON.stringify({ type: "connector.feed.status", status: "feed-available" }));
      leg?.send(JSON.stringify({ type: "connector.feed", event }));
    };
    const track = () => {
      if (!online.host || tracked) return;
      manager = rawAgent(`manager-${++managedLaunches}`, { role: "orchestrator", agent_status: "working" });
      const requestId = `managed-${hostSequence}`;
      const settle = consumer.beginManagedLaunch("host", requestId, managedTarget(manager));
      tracked = true;
      ready.host = true;
      directSource.emit({ event: "agent.list", agents: [
        ...(truth.host ? [rawAgent(`direct-${hostGeneration}`, { name: "direct", agent_session: null, agent_status: "done" })] : []),
        manager,
      ] }, { sessionId: hostSession(), sequence: ++hostSequence });
      const occurrence = consumer.getRoster().find(({ message }) => message.paneId === manager.pane_id)?.message;
      assert.ok(occurrence);
      settle(spawnReceipt(requestId, "host", occurrence));
    };
    const updateModel = (machine: (typeof machines)[number], change: (typeof events)[number]) => {
      if (change === "worked" || change === "idle" || change === "empty") ready[machine] = true;
      if (machine === "host" && change === "empty") tracked = false;
      if (change === "worked" || change === "empty" || (change === "idle" && machine !== "host")) {
        truth[machine] = change !== "empty";
      }
    };
    const apply = (machine: (typeof machines)[number], change: (typeof events)[number]) => {
      switch (change) {
        case "track":
          if (machine === "host") track();
          return;
        case "reorder":
          if (machine === "host" && online.host) {
            const position = hostSequence > 0
              ? { sessionId: hostSession(), sequence: hostSequence - 1 }
              : { sessionId: `host-${hostGeneration - 1}`, sequence: 99 };
            directSource.emit({ event: "agent.list", agents: [] }, position);
          }
          return;
        case "handoff":
          handoff(machine);
          return;
        case "disconnect":
          online[machine] = false;
          ready[machine] = false;
          if (machine === "host") directSource.close("daemon disconnected");
          else legs.get(machine)?.close(1000, "control disconnected");
          return;
        case "reconnect":
          if (online[machine]) return;
          if (machine !== "host") {
            handoff(machine);
            return;
          }
          hostGeneration += 1;
          hostSequence = 0;
          truth.host = false;
          online.host = true;
          directSource.open();
          directSource.inventorySession(hostSession());
          return;
        default:
          if (online[machine]) {
            updateModel(machine, change);
            sendList(machine, change);
          }
      }
    };
    const checkLaneCounts = (expected: Record<(typeof machines)[number], number>, machine: string, change: string) => {
      const { machines: readings } = countLiveLanes(consumer.laneCountInventory());
      assert.equal(readings.length, machines.length);
      for (const { machine: observed, liveLanes } of readings) {
        if (liveLanes !== null) assert.equal(liveLanes, expected[observed as (typeof machines)[number]], `${observed} after ${machine} ${change}`);
      }
    };
    try {
      server.useFeedConsumer(consumer);
      directSource.open();
      directSource.inventorySession(hostSession());
      machines.forEach(handoff);
      for (const [machine, change] of schedule) {
        const wasTracked = tracked;
        apply(machine, change);
        const expected = { host: Number(truth.host && !truth.current), current: Number(truth.current), legacy: Number(truth.legacy) };
        const occupancy = readFleetOccupancy(consumer.occupancyInventory(), [], performance.now(), Infinity, Infinity).nodes;
        for (const nodeId of machines) {
          const reported = occupancy[nodeId]?.slotOccupancy;
          if (!ready[nodeId]) assert.equal(reported, null);
          if (ready[nodeId] && nodeId !== "host") assert.equal(reported, expected[nodeId]);
          if (reported !== null) assert.equal(reported, expected[nodeId] + Number(nodeId === "host" && tracked));
          if (nodeId === "host" && change === "track" && machine === "host" && !truth.current && !wasTracked && tracked) {
            assert.equal(reported, expected.host + 1);
          }
        }
        checkLaneCounts(expected, machine, change);
      }
    } finally {
      consumer.close();
      await server.close();
    }
  }), { seed: 4112, numRuns: 1000 });
});

function statusEvent(
  paneId: string,
  agentStatus: RawAgentSnapshot["agent_status"],
): RawFeedEvent {
  return {
    event: "pane.agent_status_changed",
    data: {
      pane_id: paneId,
      workspace_id: "workspace-scripted",
      agent_status: agentStatus,
    },
  };
}

type StateFeedMessage = Extract<AgentFeedMessage, { message: { type: "agent.state" } }>;
type GoneFeedMessage = Extract<AgentFeedMessage, { message: { type: "agent.gone" } }>;
type StatusFeedMessage = Extract<AgentFeedMessage, { message: { type: "agent.feed.status" } }>;

function stateMessages(messages: readonly AgentFeedMessage[]): StateFeedMessage[] {
  return messages.filter(
    (feedMessage): feedMessage is StateFeedMessage => feedMessage.message.type === "agent.state",
  );
}

function goneMessages(messages: readonly AgentFeedMessage[]): GoneFeedMessage[] {
  return messages.filter(
    (feedMessage): feedMessage is GoneFeedMessage => feedMessage.message.type === "agent.gone",
  );
}

function statusMessages(messages: readonly AgentFeedMessage[]): StatusFeedMessage[] {
  return messages.filter(
    (feedMessage): feedMessage is StatusFeedMessage => feedMessage.message.type === "agent.feed.status",
  );
}

function unavailableState(feedMessage: StatusFeedMessage | undefined): unknown {
  const message = feedMessage?.message;
  return message?.status === "feed-unavailable" && "unavailable" in message
    ? message.unavailable
    : undefined;
}

/** The ids published for one terminal, oldest first, so a departure can be checked against them. */
function occurrenceIdsFor(messages: readonly AgentFeedMessage[], agentId: string): string[] {
  const occurrenceIds: string[] = [];
  for (const feedMessage of stateMessages(messages)) {
    const occurrenceId = feedMessage.message.occurrenceId;
    if (feedMessage.message.agentId === agentId && !occurrenceIds.includes(occurrenceId)) {
      occurrenceIds.push(occurrenceId);
    }
  }
  return occurrenceIds;
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

void test("maps attention states and validates strict contract messages", () => {
  const source = new ScriptedFeedSource("machine-a");
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 200 });
  const messages: Parameters<FeedMessageListener>[0][] = [];
  consumer.subscribe((feedMessage) => messages.push(feedMessage));
  try {
    source.open();
    source.emit({
      event: "agent.list",
      agents: [
        rawAgent("waiting", { interactive_ready: false }),
        rawAgent("ready", { interactive_ready: true }),
        rawAgent("blocked", { agent_status: "blocked" }),
        rawAgent("working", { agent_status: "working" }),
        rawAgent("done", { agent_status: "done" }),
        rawAgent("unknown", { agent_status: "unknown" }),
      ],
    });

    const mappedMessages = stateMessages(messages);
    // Test contract corrected because: under ruling D (CAI-2040) an idle or done agent reads waiting only
    // when its screen shows an empty prompt, and this consumer has no screen reader, so it reads unknown
    // not-observed.
    assert.deepEqual(
      mappedMessages.map((feedMessage) => feedMessage.message.state),
      ["unknown", "unknown", "blocked", "running", "unknown"],
    );
    assert.deepEqual(
      mappedMessages.map((feedMessage) => feedMessage.message.unknownReason),
      ["not-observed", "not-observed", undefined, undefined, "not-observed"],
    );
    assert.deepEqual(
      mappedMessages.map((feedMessage) => feedMessage.nodeId),
      ["machine-a", "machine-a", "machine-a", "machine-a", "machine-a"],
    );
    for (const feedMessage of mappedMessages) {
      const parsedMessage = parseServerMessage(feedMessage.message);
      assert.equal(parsedMessage.type, "agent.state");
    }
    assert.deepEqual(
      mappedMessages.map((feedMessage) => feedMessage.message.questionId),
      [null, null, null, null, null],
    );
    assert.equal(mappedMessages.some((feedMessage) => feedMessage.message.state === "question"), false);
    assert.equal(consumer.getRoster().length, 5);
  } finally {
    consumer.close();
  }
});

void test("locator fails closed on an ambiguous retained session", () => {
  const source = new ScriptedFeedSource("machine-locator-ambiguous");
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 200 });
  try {
    source.open();
    source.emit({
      event: "agent.list",
      agents: [
        rawAgent("ambiguous-first", {
          agent_session: {
            source: "herdr:claude",
            agent: "claude",
            kind: "id",
            value: "session-ambiguous",
          },
        }),
        rawAgent("ambiguous-second", {
          agent_status: "unknown",
          agent_session: {
            source: "herdr:codex",
            agent: "codex",
            kind: "id",
            value: "session-ambiguous",
          },
        }),
      ],
    });
    assert.equal(
      consumer.locate("machine-locator-ambiguous", "session-ambiguous"),
      undefined,
    );
  } finally {
    consumer.close();
  }
});

void test("locator returns unavailable after the source closes", () => {
  const source = new ScriptedFeedSource("machine-locator-unavailable");
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 200 });
  try {
    source.open();
    source.emit({ event: "agent.list", agents: [rawAgent("locator-unavailable")] });
    assert.deepEqual(
      consumer.locate("machine-locator-unavailable", "session-locator-unavailable"),
      { paneId: "pane-locator-unavailable" },
    );
    source.close("source unavailable");
    assert.equal(
      consumer.locate("machine-locator-unavailable", "session-locator-unavailable"),
      undefined,
    );
  } finally {
    consumer.close();
  }
});

void test("publishes pane-closed departure after the agent state for that occurrence", () => {
  const source = new ScriptedFeedSource("machine-pane-closed");
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 200 });
  const messages: AgentFeedMessage[] = [];
  const snapshot = rawAgent("pane-closed", { agent_status: "working" });
  try {
    source.open();
    consumer.subscribe((feedMessage) => messages.push(feedMessage));
    source.emit({ event: "agent.list", agents: [snapshot] });
    source.emit({
      event: "pane.closed",
      data: { pane_id: snapshot.pane_id, workspace_id: snapshot.workspace_id },
    });

    const stateIndex = messages.findIndex(
      (feedMessage) =>
        feedMessage.message.type === "agent.state"
        && feedMessage.message.agentId === snapshot.terminal_id,
    );
    const goneIndex = messages.findIndex(
      (feedMessage) =>
        feedMessage.message.type === "agent.gone"
        && feedMessage.message.agentId === snapshot.terminal_id,
    );
    assert.ok(stateIndex >= 0);
    assert.ok(goneIndex > stateIndex);
    assert.deepEqual(goneMessages(messages).map((feedMessage) => ({
      nodeId: feedMessage.nodeId,
      message: feedMessage.message,
    })), [{
      nodeId: "machine-pane-closed",
      message: {
        type: "agent.gone",
        agentId: snapshot.terminal_id,
        sessionId: "session-pane-closed",
        paneId: snapshot.pane_id,
        occurrenceId: occurrenceIdsFor(messages, snapshot.terminal_id)[0],
        reason: "pane-closed",
      },
    }]);
    assert.deepEqual(consumer.getRoster(), []);
  } finally {
    consumer.close();
  }
});


void test("publishes snapshot-absent departure before a new same-terminal session state", () => {
  const nodeId = "machine-session-change";
  const source = new ScriptedFeedSource(nodeId);
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 200 });
  const messages: AgentFeedMessage[] = [];
  const previousSnapshot = rawAgent("session-change", { agent_status: "working" });
  const incomingSnapshot = rawAgent("session-change", {
    agent_status: "blocked",
    pane_id: "pane-session-change-new",
    agent_session: {
      source: "herdr:claude",
      agent: "claude",
      kind: "id",
      value: "session-session-change-new",
    },
  });
  try {
    source.open();
    consumer.subscribe((feedMessage) => messages.push(feedMessage));
    source.emit({ event: "agent.list", agents: [previousSnapshot] });
    const replacedOccurrenceId = occurrenceIdsFor(messages, previousSnapshot.terminal_id)[0];
    messages.length = 0;

    source.emit({ event: "agent.list", agents: [incomingSnapshot] });

    assert.deepEqual(
      messages.map((feedMessage) => feedMessage.message.type),
      ["agent.gone", "agent.state"],
    );
    assert.deepEqual(goneMessages(messages).map((feedMessage) => ({
      nodeId: feedMessage.nodeId,
      message: feedMessage.message,
    })), [{
      nodeId,
      message: {
        type: "agent.gone",
        agentId: previousSnapshot.terminal_id,
        sessionId: "session-session-change",
        paneId: previousSnapshot.pane_id,
        occurrenceId: replacedOccurrenceId,
        reason: "snapshot-absent",
      },
    }]);
    assert.deepEqual(stateMessages(messages).map((feedMessage) => ({
      sessionId: feedMessage.message.sessionId,
      paneId: feedMessage.message.paneId,
      state: feedMessage.message.state,
    })), [{
      sessionId: "session-session-change-new",
      paneId: "pane-session-change-new",
      state: "blocked",
    }]);
  } finally {
    consumer.close();
  }
});

void test("reports an offline machine as revoked when the registry removes it", () => {
  const source = new ScriptedFeedSource("machine-revoked");
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 200 });
  const messages: AgentFeedMessage[] = [];
  try {
    consumer.subscribe((feedMessage) => messages.push(feedMessage));
    source.open();
    source.close("connector disconnected");
    consumer.removeMachine("machine-revoked");

    const feedStatuses = statusMessages(messages);
    assert.deepEqual(
      feedStatuses.map((feedMessage) => feedMessage.message.status),
      ["feed-unavailable", "feed-available", "feed-unavailable", "feed-unavailable"],
    );
    const revokedMessage = feedStatuses.at(-1);
    assert.equal(unavailableState(revokedMessage), "revoked");
    assert.equal(revokedMessage?.message.reason, "the machine was removed from the fleet registry");
  } finally {
    consumer.close();
  }
});

void test("marks a live source unavailable after bounded heartbeat silence", async () => {
  const source = new ScriptedFeedSource("machine-silent", 15);
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 15 });
  const messages: Parameters<FeedMessageListener>[0][] = [];
  try {
    source.open();
    consumer.subscribe((feedMessage) => messages.push(feedMessage));
    source.emit({ event: "agent.list", agents: [rawAgent("silent")] });
    await wait(40);

    assert.deepEqual(consumer.getRoster(), []);
    const unavailableMessages = statusMessages(messages).filter(
      (feedMessage) => feedMessage.message.status === "feed-unavailable",
    );
    assert.equal(unavailableMessages.length, 1);
    assert.match(unavailableMessages[0]?.message.reason ?? "", /heartbeat silence/u);
  } finally {
    consumer.close();
  }
});

void test("one delayed local feed poll withdraws readiness without announcing an outage after recovery", (context) => {
  const interval = 2_000;
  const silence = 3_000;
  const nodeId = "machine-delayed";
  const source = new ScriptedFeedSource(nodeId, interval);
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: silence });
  const messages: AgentFeedMessage[] = [];
  context.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    consumer.subscribe(message => messages.push(message), { browserDisplay: true });
    const list = { event: "agent.list", agents: [rawAgent("delayed", { agent_status: "working" })] } as const;
    source.open(1);
    source.emit(list);
    assert.equal(consumer.rosterGenerationFor(nodeId), 1);
    context.mock.timers.tick(silence);
    assert.equal(consumer.rosterGenerationFor(nodeId), undefined);
    source.open(2);
    source.emit(list);
    assert.equal(consumer.rosterGenerationFor(nodeId), 2);
    assert.equal(statusMessages(messages).filter(message => unavailableState(message) === "offline").length, 0,
      "a delayed local poll that recovers must not publish an offline frame");
    context.mock.timers.tick(silence);
    const outageWindow = interval + 2 * (silence - interval);
    context.mock.timers.tick(outageWindow - 1);
    assert.equal(unavailableState(statusMessages(messages).at(-1)), undefined);
    context.mock.timers.tick(1);
    assert.equal(unavailableState(statusMessages(messages).at(-1)), "offline");
    source.open(3);
    assert.equal(unavailableState(statusMessages(messages).at(-1)), "offline");
    source.emit(list);
    assert.equal(statusMessages(messages).at(-1)?.message.status, "feed-available");
  } finally {
    consumer.close();
    context.mock.timers.reset();
  }
});

void test("keeps a live machine visible while another machine is unavailable", () => {
  const sourceA = new ScriptedFeedSource("machine-a");
  const sourceB = new ScriptedFeedSource("machine-b");
  const consumer = new FeedConsumer([sourceA, sourceB], { heartbeatSilenceMs: 200 });
  try {
    sourceA.open();
    sourceB.open();
    sourceA.emit({ event: "agent.list", agents: [rawAgent("a")] });
    sourceB.emit({ event: "agent.list", agents: [rawAgent("b")] });
    sourceB.close("machine B dropped");

    assert.deepEqual(
      consumer.getRoster().map((feedMessage) => feedMessage.nodeId),
      ["machine-a"],
    );
    assert.deepEqual(
      consumer
        .getFeedStatuses()
        .map((feedMessage) => [feedMessage.nodeId, feedMessage.message.status]),
      [
        ["machine-a", "feed-available"],
        ["machine-b", "feed-unavailable"],
      ],
    );
  } finally {
    consumer.close();
  }
});


void test("replays the roster before one status per machine on subscribe", () => {
  const sourceA = new ScriptedFeedSource("machine-a");
  const sourceB = new ScriptedFeedSource("machine-b");
  const consumer = new FeedConsumer([sourceA, sourceB], { heartbeatSilenceMs: 200 });
  try {
    sourceA.open();
    sourceB.open();
    sourceA.emit({ event: "agent.list", agents: [rawAgent("replay-a")] });
    sourceB.emit({ event: "agent.list", agents: [rawAgent("replay-b", { agent_status: "blocked" })] });

    const replay: Parameters<FeedMessageListener>[0][] = [];
    const subscription = consumer.handleClientMessage(
      { type: "agent.feed.subscribe", requestId: "replay-subscription" },
      (feedMessage) => replay.push(feedMessage),
    );
    assert.ok(subscription !== undefined);
    assert.deepEqual(
      replay.map((feedMessage) => feedMessage.message.type),
      ["agent.state", "agent.state", "agent.feed.status", "agent.feed.status"],
    );
    assert.deepEqual(
      replay.slice(0, 2).map((feedMessage) => feedMessage.nodeId),
      ["machine-a", "machine-b"],
    );
    assert.deepEqual(
      replay.slice(2).map((feedMessage) => feedMessage.nodeId),
      ["machine-a", "machine-b"],
    );
  } finally {
    consumer.close();
  }
});

void test("updates only the agent targeted by a pane status event", () => {
  const source = new ScriptedFeedSource("machine-targeted-status");
  const consumer = new FeedConsumer([source], {
    heartbeatSilenceMs: 200,
    now: () => "2026-09-18T01:38:16.353Z",
  });
  try {
    source.open();
    source.emit({
      event: "agent.list",
      agents: [
        rawAgent("untargeted", { agent_status: "idle" }),
        rawAgent("targeted", { agent_status: "idle" }),
      ],
    });
    const untargetedBefore = consumer.getRoster().find(
      (feedMessage) => feedMessage.message.agentId === "terminal-untargeted",
    );
    assert.ok(untargetedBefore !== undefined);
    const untargetedBeforeBytes = JSON.stringify(untargetedBefore.message);

    source.emit(statusEvent("pane-targeted", "blocked"));

    const untargetedAfter = consumer.getRoster().find(
      (feedMessage) => feedMessage.message.agentId === "terminal-untargeted",
    );
    const targetedAfter = consumer.getRoster().find(
      (feedMessage) => feedMessage.message.agentId === "terminal-targeted",
    );
    assert.ok(untargetedAfter !== undefined);
    assert.ok(targetedAfter !== undefined);
    assert.equal(JSON.stringify(untargetedAfter.message), untargetedBeforeBytes);
    assert.equal(targetedAfter.message.state, "blocked");
  } finally {
    consumer.close();
  }
});

void test("reopening a source does not restore a stale roster", () => {
  const source = new ScriptedFeedSource("machine-reopen");
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 200 });
  try {
    source.open();
    source.emit({ event: "agent.list", agents: [rawAgent("old")] });
    source.close("connection lost");
    source.open();
    assert.deepEqual(consumer.getRoster(), []);
    source.emit({ event: "agent.list", agents: [rawAgent("new", { agent_status: "blocked" })] });
    assert.deepEqual(
      consumer.getRoster().map((feedMessage) => feedMessage.message.agentId),
      ["terminal-new"],
    );
  } finally {
    consumer.close();
  }
});

void test("maps a session-less agent snapshot to the starting state", () => {
  // Red: restore the old hasRequiredAgentIdentity guard and the mapper returns undefined.
  for (const agentStatus of ["idle", "working", "done", "blocked", "unknown"] as const) {
    for (const sessionOverride of [null, undefined, {
      source: "herdr:codex",
      agent: "codex",
      kind: "id",
      value: "   ",
    }]) {
      const snapshot = rawAgent("starting", {
        agent_status: agentStatus,
        agent_session: sessionOverride,
      });
      assert.deepEqual(mapRawAgentSnapshot(snapshot, MAPPED_OCCURRENCE_ID), {
        type: "agent.state",
        agentId: snapshot.terminal_id,
        name: snapshot.name,
        agentName: snapshot.name,
        sessionId: null,
        paneId: snapshot.pane_id,
        parentAgentId: null,
        agentKind: "claude",
        // Test contract corrected because: agent.state gained the launch trio in CAI-1879, and a
        // mapper called with no context holds no record, which reads unknown rather than blank.
        harness: "claude",
        model: "unknown",
        effort: "unknown",
        // Test contract corrected because: CAI-1931 stamps where the trio came from, and with no
        // record and nothing read from the pane that source is unknown.
        launchSource: "unknown",
        questionId: null,
        occurrenceId: MAPPED_OCCURRENCE_ID,
        // Test contract corrected because: CAI-5425 sends every lane's ticket, unknown when unstamped.
        ticket: { status: "unknown" },
        state: "starting",
      }, `${agentStatus}/${String(sessionOverride?.value)}`);
    }
  }
});

void test("a lane's ticket reads unknown from an older connector, and a new key or a clear is republished", () => {
  const ticketOf = (laneTicket?: string) => mapRawAgentSnapshot(rawAgent("ticketed", laneTicket === undefined ? {} : { lane_ticket: laneTicket }), MAPPED_OCCURRENCE_ID);
  const [unstamped, first, reassigned] = [ticketOf(), ticketOf("CAI-5425"), ticketOf("CAI-5427")];
  assert.deepEqual([unstamped?.ticket, first?.ticket, reassigned?.ticket],
    [{ status: "unknown" }, { status: "known", key: "CAI-5425" }, { status: "known", key: "CAI-5427" }]);
  assert.deepEqual([sameAgentState(first, reassigned!), sameAgentState(first, unstamped!), sameAgentState(first, ticketOf("CAI-5425")!)],
    [false, false, true]);
});

void test("a resting agent carries the run it waits on, a working one does not, and a new or ended run is republished", () => {
  const run = { label: "web tests", started_at: "2026-12-17T12:10:04.512Z" };
  const mapped = (overrides: Partial<RawAgentSnapshot>) => mapRawAgentSnapshot(rawAgent("waiting-on-run", {
    agent: "codex", agent_session: { source: "herdr:codex", agent: "codex", kind: "id", value: "session-run" }, ...overrides,
  }), MAPPED_OCCURRENCE_ID, { kind: "empty-prompt" })!;
  const [waiting, working, ended, rerun] = [mapped({ active_run: run }), mapped({ active_run: run, agent_status: "working" }),
    mapped({}), mapped({ active_run: { ...run, started_at: "2026-12-17T13:00:00.000Z" } })];
  assert.deepEqual([waiting.state, waiting.activeRun], ["waiting", { label: "web tests", startedAt: "2026-12-17T12:10:04.512Z" }]);
  assert.deepEqual([working.state, working.activeRun], ["running", undefined]);
  assert.deepEqual([sameAgentState(waiting, ended), sameAgentState(waiting, rerun), sameAgentState(waiting, mapped({ active_run: run }))],
    [false, false, true]);
});

void test("a Gemini background screen maps to running without an active run and cannot clear a block", () => {
  const outcome: ScreenReadOutcome = { kind: "background-running" };
  const snapshot = rawAgent("background-task", { agent: "gemini", agent_status: "done",
    active_run: { label: "build", started_at: "2026-12-30T12:00:00Z" } });
  assert.deepEqual(inferInputState("done", "gemini", outcome), { state: "running", background: true });
  assert.deepEqual(inferInputState("blocked", "gemini", outcome), { state: "unknown", unknownReason: "screen-unparsed" });
  const mapped = mapRawAgentSnapshot(snapshot, MAPPED_OCCURRENCE_ID, outcome);
  assert.deepEqual([mapped?.state, mapped?.background, mapped?.activeRun], ["running", true, undefined]);
});

void test("a launch's repository reaches the starting and live state, and an older connector's state has none", () => {
  const session = { source: "herdr:codex", agent: "codex", kind: "id", value: "session-repo" };
  const mapped = (overrides: Partial<RawAgentSnapshot>) =>
    mapRawAgentSnapshot(rawAgent("repository", { agent: "codex", ...overrides }), MAPPED_OCCURRENCE_ID, { kind: "empty-prompt" })!;
  const stated = { github_repo: "Owner/name" };
  const [starting, live, older] = [mapped({ ...stated, agent_session: null }), mapped({ ...stated, agent_session: session }), mapped({ agent_session: session })];
  assert.deepEqual([starting.state, starting.githubRepo], ["starting", "Owner/name"]);
  assert.deepEqual([live.state, live.githubRepo], ["waiting", "Owner/name"]);
  assert.equal(Object.hasOwn(older, "githubRepo"), false);
});

void test("carries the daemon parent field into the agent state message", () => {
  const parentAgent = mapRawAgentSnapshot(rawAgent("corpus-lane", {
    parent_agent_id: "corpus-orchestrator",
    parent_label: "fable-corpus-orch",
  }), MAPPED_OCCURRENCE_ID);
  const unparentedAgent = mapRawAgentSnapshot(rawAgent("unparented"), MAPPED_OCCURRENCE_ID);

  assert.equal(parentAgent?.parentAgentId, "corpus-orchestrator");
  assert.equal(parentAgent?.parentLabel, "fable-corpus-orch");
  assert.equal(unparentedAgent?.parentAgentId, null);
});

void test("publishes a native_rows-only change so a watching browser learns the pane's new height", () => {
  const source = new ScriptedFeedSource("machine-native-rows");
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 200 });
  const messages: AgentFeedMessage[] = [];
  consumer.subscribe((feedMessage) => messages.push(feedMessage));
  try {
    source.open();
    source.emit({
      event: "agent.list",
      agents: [rawAgent("native-rows", { native_rows: 49, native_columns: 126 })],
    });
    messages.length = 0;

    source.emit({
      event: "agent.list",
      agents: [rawAgent("native-rows", { native_rows: 50, native_columns: 126 })],
    });

    assert.deepEqual(
      stateMessages(messages).map((feedMessage) => feedMessage.message.nativeRows),
      [50],
    );
  } finally {
    consumer.close();
  }
});

void test("maps an unnamed agent by its pane and leaves a plain shell out", () => {
  for (const nameOverride of [null, undefined, "", "  "]) {
    const unnamedAgent = mapRawAgentSnapshot(rawAgent("unnamed", {
      agent_status: "working",
      agent: "claude",
      name: nameOverride,
    }), MAPPED_OCCURRENCE_ID);
    assert.equal(unnamedAgent?.state, "running", `name=${String(nameOverride)}`);
    assert.equal(unnamedAgent?.name, "unnamed agent (pane-unnamed)", `name=${String(nameOverride)}`);
    assert.equal(unnamedAgent?.agentName, undefined, `name=${String(nameOverride)}`);
  }
  assert.equal(
    mapRawAgentSnapshot(rawAgent("shell", {
      agent_status: "working",
      agent: undefined,
      name: null,
    }), MAPPED_OCCURRENCE_ID),
    undefined,
  );
});

void test("a starting agent carries herdr's input readiness, and a live agent never does", () => {
  for (const interactiveReady of [true, false] as const) {
    const startingAgent = mapRawAgentSnapshot(
      rawAgent("ready-starting", { agent_session: null, interactive_ready: interactiveReady }),
      MAPPED_OCCURRENCE_ID,
    );
    assert.equal(startingAgent?.state, "starting");
    assert.equal(startingAgent?.inputReady, interactiveReady, String(interactiveReady));
  }
  const unreported = mapRawAgentSnapshot(
    rawAgent("unreported-starting", { agent_session: null }),
    MAPPED_OCCURRENCE_ID,
  );
  assert.equal(Object.hasOwn(unreported ?? {}, "inputReady"), false);
  // Test contract corrected because: only a recognized empty prompt maps an idle agent to waiting
  // (CAI-2040); herdr's readiness is never that evidence.
  const liveAgent = mapRawAgentSnapshot(
    rawAgent("ready-live", { interactive_ready: true }),
    MAPPED_OCCURRENCE_ID,
    { kind: "empty-prompt" },
  );
  assert.equal(liveAgent?.state, "waiting");
  assert.equal(Object.hasOwn(liveAgent ?? {}, "inputReady"), false);
});

void test("replays two starting occurrences on one machine as two rows keyed by agent id", () => {
  // Red: key the replay by session and both null-session rows collapse into one.
  const source = new ScriptedFeedSource("machine-starting-replay");
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 200 });
  const firstStarting = rawAgent("starting-first", { agent_session: null, interactive_ready: true });
  const secondStarting = rawAgent("starting-second", { agent_session: null });
  const occupancy = () => readFleetOccupancy(consumer.occupancyInventory(), [], performance.now(), Infinity, Infinity).nodes[source.nodeId]?.slotOccupancy;
  const startingRows = (messages: AgentFeedMessage[]) => stateMessages(messages).map(({ message: { agentId, sessionId, state } }) =>
    ({ agentId, sessionId, state }));
  try {
    source.open();
    source.emit({ event: "agent.list", agents: [firstStarting, secondStarting] });
    assert.equal(occupancy(), 1);

    const replay: AgentFeedMessage[] = [];
    consumer.subscribe((feedMessage) => replay.push(feedMessage));
    assert.deepEqual(startingRows(replay), [
      { agentId: firstStarting.terminal_id, sessionId: null, state: "starting" },
      { agentId: secondStarting.terminal_id, sessionId: null, state: "starting" },
    ]);

    replay.length = 0;
    source.emit({ event: "agent.list", agents: [rawAgent("starting-first", { agent_status: "working" }), secondStarting] });
    assert.deepEqual(goneMessages(replay), []);
    assert.equal(occupancy(), 1);

    const handedOverReplay: AgentFeedMessage[] = [];
    consumer.subscribe((feedMessage) => handedOverReplay.push(feedMessage));
    assert.deepEqual(startingRows(handedOverReplay), [
      { agentId: firstStarting.terminal_id, sessionId: "session-starting-first", state: "running" },
      { agentId: secondStarting.terminal_id, sessionId: null, state: "starting" },
    ]);
  } finally {
    consumer.close();
  }
});

void test("a departure names the launch it buried and the next start names a new one", () => {
  // Red: carry the previous record's id forward after a departure and the departure and the
  // relaunch become indistinguishable to a consumer keying replay on the id.
  const source = new ScriptedFeedSource("machine-departure-boundary");
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 200 });
  const messages: AgentFeedMessage[] = [];
  const snapshot = rawAgent("departure-boundary", { agent_session: null });
  try {
    source.open();
    consumer.subscribe((feedMessage) => messages.push(feedMessage));
    source.emit({ event: "agent.list", agents: [snapshot] });
    source.emit({ event: "agent.list", agents: [] });
    source.emit({ event: "agent.list", agents: [snapshot] });

    const launchIds = occurrenceIdsFor(messages, snapshot.terminal_id);
    const departures = goneMessages(messages);
    assert.equal(departures.length, 1);
    assert.equal(launchIds.length, 2);
    assert.equal(departures[0]?.message.occurrenceId, launchIds[0]);
    assert.deepEqual(
      messages
        .filter((feedMessage) => feedMessage.message.type !== "agent.feed.status")
        .map((feedMessage) => feedMessage.message.type),
      ["agent.state", "agent.gone", "agent.state"],
    );
    const relaunchId = launchIds[1];
    assert.ok(relaunchId !== undefined);
    assert.notEqual(relaunchId, departures[0]?.message.occurrenceId);
  } finally {
    consumer.close();
  }
});

void test("machine commands reach each subscriber once per revision, and reset when the connector stops reporting them", () => {
  const source = new ScriptedFeedSource("machine-a");
  let report: import("@cairn/contract").MachineSlashCommands | undefined = {
    revision: "a".repeat(64), claude: [{ name: "/watch", description: "Watch the lane" }], codex: [], muse: [],
  };
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 200, slashCommandsFor: () => report });
  const messages: AgentFeedMessage[] = [];
  const laterMessages: AgentFeedMessage[] = [];
  consumer.subscribe((message) => messages.push(message));
  try {
    source.open();
    source.emit({ event: "agent.list", agents: [] });
    messages.length = 0;
    consumer.republishStatus("machine-a");
    assert.equal(messages.at(-1)?.message.type, "agent.feed.status");
    assert.equal("slashCommands" in messages.at(-1)!.message, false);
    const unsubscribe = consumer.subscribe((message) => laterMessages.push(message));
    const initial = laterMessages.at(-1)!.message;
    assert.ok(initial.type === "agent.feed.status");
    assert.deepEqual(initial.slashCommands, report);
    report = { revision: "b".repeat(64), claude: [], codex: [{ name: "/prompts:draft", description: "Draft a PR" }], muse: [] };
    consumer.republishStatus("machine-a");
    const updated = messages.at(-1)!.message;
    assert.ok(updated.type === "agent.feed.status");
    assert.deepEqual(updated.slashCommands, report);
    report = undefined;
    consumer.republishStatus("machine-a");
    const cleared = messages.at(-1)!.message;
    assert.ok(cleared.type === "agent.feed.status");
    assert.equal(cleared.slashCommands, null);
    unsubscribe();
  } finally { consumer.close(); }
});

void test("starting and live frames use the stored Director role", () => {
  const mappingContext = {
    nodeId: "node-director",
    nameForTerminalId: () => undefined,
    roleForRefs: (refs: readonly { node: string; value: string }[]) =>
      refs.some(ref => ref.node === "node-director" && ref.value === "0d64dda8-17ab-4b62-85d7-726fb7ad7261") ? "director" as const : undefined,
  };
  const director = rawAgent("director", {
    name: "cairn-director", role: "lane", cairn_agent_id: "0d64dda8-17ab-4b62-85d7-726fb7ad7261", cairn_agent_id_status: "bound",
  });
  const starting = { ...director };
  delete starting.agent_session;
  assert.deepEqual([starting, director].map((snapshot) =>
    mapRawAgentSnapshot(snapshot, MAPPED_OCCURRENCE_ID, undefined, undefined, undefined, mappingContext)?.role),
    ["director", "director"]);
  const sessionDesignation = {
    ...mappingContext,
    roleForRefs: (refs: readonly { kind: string; value: string }[]) =>
      refs.some(ref => ref.kind === "session" && ref.value === '["claude","session-director"]') ? "director" as const : undefined,
  };
  const beforeResume = { ...director };
  delete beforeResume.cairn_agent_id;
  delete beforeResume.cairn_agent_id_status;
  assert.deepEqual([beforeResume, director].map((snapshot) => mapRawAgentSnapshot(
    snapshot, MAPPED_OCCURRENCE_ID, undefined, undefined, undefined, sessionDesignation,
  )?.role), ["director", "director"]);
  const source = new ScriptedFeedSource(mappingContext.nodeId);
  let cairnRole: "director" | undefined;
  const consumer = new FeedConsumer([source], {
    heartbeatSilenceMs: 200,
    roleForRefs: (refs) => sessionDesignation.roleForRefs(refs) ?? (refs.some(ref => ref.kind === "cairn") ? cairnRole : undefined),
  });
  const duplicate = rawAgent("duplicate", { agent_session: director.agent_session ?? null, role: "lane" });
  const rolesFor = (...agents: RawAgentSnapshot[]) => {
    source.emit({ event: "agent.list", agents });
    return consumer.getRoster().map(({ message }) => message.role);
  };
  try {
    source.open();
    assert.deepEqual(rolesFor(beforeResume), ["director"]);
    assert.deepEqual(rolesFor(director, duplicate), [undefined, undefined]);
    assert.deepEqual(rolesFor(director), ["director"]);
    cairnRole = "director";
    assert.deepEqual(rolesFor(director, duplicate), ["director", undefined]);
  } finally { consumer.close(); }
  const started = rawAgent("boss", { name: "boss", role: "lane", started_role: "orchestrator" });
  const bound = { ...started, cairn_agent_id: "boss-id", cairn_agent_id_status: "bound" as const };
  assert.deepEqual([started, bound].map((snapshot) =>
    mapRawAgentSnapshot(snapshot, MAPPED_OCCURRENCE_ID, undefined, undefined, undefined, mappingContext)?.role),
    ["orchestrator", "lane"]);
  const unmatched = [
    rawAgent("orch", { name: "lanes-and-reviews-orch", role: "orchestrator" }),
    rawAgent("lane", { name: "build-lane", role: "lane" }),
    rawAgent("missing-role"),
  ];
  assert.deepEqual(unmatched.map((snapshot) =>
    mapRawAgentSnapshot(snapshot, MAPPED_OCCURRENCE_ID, undefined, undefined, undefined, mappingContext)?.role),
    ["orchestrator", "lane", undefined]);
});

function switchList(terminalId: string, ...agents: RawAgentSnapshot[]): RawFeedEvent {
  return { event: "agent.list", agents, open_switches: [{ id: "switch", state: "waiting", permissionMode: "bypass",
    pane_id: "pane-away", terminal_id: terminalId, session_id: "session-away" }] };
}

function switchRig(context: test.TestContext, reads: string[] = []) {
  const source = new ScriptedFeedSource("node-switch");
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: TEST_HANG_CEILING_MILLISECONDS, question: {
    observer: { observePane: () => undefined, loseContinuity: () => undefined, observe: () => undefined, forgetPane: () => undefined } as never,
    reader: { readPane: (_nodeId: string, paneId: string) => { reads.push(paneId); return Promise.resolve(""); } }, paneReadLines: 80 } });
  context.after(() => consumer.close());
  const messages: AgentFeedMessage[] = [];
  consumer.subscribe((message) => messages.push(message));
  source.open();
  source.inventorySession("feed");
  let sequence = 0;
  const emit = (event: RawFeedEvent) => source.emit(event, { sessionId: "feed", sequence: ++sequence });
  const gone = () => goneMessages(messages).map(({ message }) => message);
  const listed = () => consumer.getRoster().map(({ message }) => message);
  return { source, consumer, emit, gone, listed };
}

const away = rawAgent("away");
const shell = { ...away, agent_session: null };

void test("an agent away for its switch keeps its place and is no target, with a sessionless row or none", (context) => {
  const rig = switchRig(context);
  const { nodeId } = rig.source;
  rig.emit(switchList(away.terminal_id, away));
  const before = rig.listed()[0]!;
  const settled: unknown[] = [];
  const kill = rig.consumer.registerPendingKill(nodeId, { agentId: away.terminal_id, terminalId: away.terminal_id,
    paneId: away.pane_id, occurrenceId: before.occurrenceId, sessionId: before.sessionId!, agentStatus: "idle" }, "member",
  { onSettled: (settlement) => settled.push(settlement), onCancelled: () => undefined });
  kill?.markWriteAttempted();
  for (const event of [switchList(away.terminal_id, shell), switchList(away.terminal_id)]) {
    rig.emit(event);
    assert.deepEqual(rig.gone(), []);
    assert.deepEqual(rig.listed().map(({ name, occurrenceId }) => [name, occurrenceId]), [[before.name, before.occurrenceId]]);
    assert.equal(rig.consumer.lookupKillTarget(nodeId, away.terminal_id), undefined);
    assert.equal(rig.consumer.current(nodeId, away.terminal_id), undefined);
    assert.equal(rig.consumer.locateSession(nodeId, before.sessionId!), undefined);
    assert.equal(rig.consumer.locateOccurrence(nodeId, before.occurrenceId), undefined);
    assert.deepEqual(settled, [{ kind: "confirmed", departure: "snapshot-absent" }]);
  }
});

void test("an away agent's row says which model its switch starts", (context) => {
  const rig = switchRig(context);
  const launch = { to: { model: "gemini-4-neon", effort: null }, from: { model: "gemini-3.8-flash", effort: "low" } } as const;
  const open = switchList(away.terminal_id, away);
  assert.ok(open.event === "agent.list");
  const list = { ...open, open_switches: open.open_switches!.map((entry) => ({ ...entry, launch })) };
  const overTheWire = (event: unknown) => parseRawFeedEvent(JSON.parse(JSON.stringify(event)));
  rig.emit(overTheWire(list));
  rig.emit(overTheWire({ ...list, agents: [] }));
  assert.deepEqual(rig.listed().map((message) => {
    const page = parseServerMessage(JSON.parse(JSON.stringify(message)));
    return page.type === "agent.state" ? [page.away, page.agentSwitch?.launch] : page.type;
  }), [[true, launch]]);
});

void test("an away agent is still no target after the inventory session changes", (context) => {
  const rig = switchRig(context);
  rig.emit(switchList(away.terminal_id, away));
  rig.emit(switchList(away.terminal_id));
  rig.source.inventorySession("next-feed");
  assert.equal(rig.consumer.lookupKillTarget(rig.source.nodeId, away.terminal_id), undefined);
});

void test("an agent back from its switch under the same session is a new occurrence", (context) => {
  const rig = switchRig(context);
  rig.emit(switchList(away.terminal_id, away));
  const before = rig.listed()[0]!;
  rig.emit(switchList(away.terminal_id));
  rig.emit(switchList(away.terminal_id, away));
  const after = rig.listed()[0]!;
  assert.notEqual(after.occurrenceId, before.occurrenceId);
  assert.deepEqual(rig.gone().map(({ occurrenceId, replacedBy, switched }) => [occurrenceId, replacedBy?.occurrenceId, switched]),
    [[before.occurrenceId, after.occurrenceId, true]]);
  assert.equal(after.away, undefined);
  assert.equal(rig.consumer.lookupKillTarget(rig.source.nodeId, away.terminal_id)?.occurrenceId, after.occurrenceId);
});

void test("another session where an agent was away is not named as its successor", (context) => {
  const rig = switchRig(context);
  rig.emit(switchList(away.terminal_id, away));
  rig.emit(switchList(away.terminal_id));
  rig.emit(switchList(away.terminal_id, rawAgent("away", { agent_session: { agent: "claude", source: "herdr:claude", kind: "id", value: "stranger" } })));
  assert.deepEqual(rig.gone().map(({ replacedBy, switched }) => [replacedBy, switched]), [[undefined, true]]);
});

void test("another agent in a switching pane leaves like any other", (context) => {
  const rig = switchRig(context);
  const stranger = rawAgent("away", { agent_session: { agent: "claude", source: "herdr:claude", kind: "id", value: "stranger" } });
  rig.emit(switchList(away.terminal_id, away));
  rig.emit(switchList(away.terminal_id, stranger));
  rig.emit(switchList(away.terminal_id, shell));
  assert.deepEqual(rig.listed(), []);
  assert.deepEqual(rig.gone().map(({ sessionId, switched }) => [sessionId, switched]), [["session-away", true], ["stranger", undefined]]);
});

void test("after a lost feed the shell of a switching pane is no agent", (context) => {
  const rig = switchRig(context);
  rig.emit(switchList(away.terminal_id, away));
  rig.source.close("connector gone");
  rig.source.open();
  rig.source.inventorySession("feed");
  rig.emit(switchList(away.terminal_id, shell));
  assert.deepEqual(rig.listed(), []);
  assert.equal(rig.consumer.lookupKillTarget(rig.source.nodeId, away.terminal_id), undefined);
});

void test("a machine that cannot tell which switches are open leaves them open", (context) => {
  const rig = switchRig(context);
  rig.emit(switchList(away.terminal_id, away));
  rig.emit({ event: "agent.list", agents: [shell] });
  assert.deepEqual(rig.listed().map(({ away: isAway, sessionId }) => [isAway, sessionId]), [[true, "session-away"]]);
  assert.deepEqual(rig.gone(), []);
});

void test("a saved switch whose agent still runs takes a message, and the row says nothing of being away", (context) => {
  const rig = switchRig(context);
  rig.emit(switchList(away.terminal_id, away));
  const before = rig.listed()[0]!;
  rig.emit(switchList(away.terminal_id, away));
  assert.deepEqual(rig.consumer.locateSession(rig.source.nodeId, "session-away")?.occurrenceId, before.occurrenceId);
  assert.deepEqual([rig.listed()[0]?.away, rig.gone()], [undefined, []]);
});

void test("the away agent's conversation resumed in another pane is the only target", (context) => {
  const rig = switchRig(context);
  const elsewhere = rawAgent("elsewhere", { agent_session: away.agent_session! });
  rig.emit(switchList(away.terminal_id, away));
  rig.emit(switchList(away.terminal_id, shell, elsewhere));
  assert.equal(rig.consumer.locateSession(rig.source.nodeId, "session-away")?.agentId, elsewhere.terminal_id);
  assert.equal(rig.consumer.lookupKillTarget(rig.source.nodeId, away.terminal_id), undefined);
});

void test("an away agent's row carries the switch's current state", (context) => {
  const rig = switchRig(context);
  rig.emit(switchList(away.terminal_id, away));
  rig.emit(switchList(away.terminal_id));
  const stopped = switchList(away.terminal_id);
  assert.ok(stopped.event === "agent.list");
  rig.emit({ ...stopped, open_switches: stopped.open_switches!.map((open) => ({ ...open, state: "stopped" as const, reason: "not-stopped" as const })) });
  assert.deepEqual(rig.listed().map(({ away: isAway, agentSwitch }) => [isAway, agentSwitch?.state, agentSwitch?.reason]), [[true, "stopped", "not-stopped"]]);
});

void test("a kill that waits across a reconnect is gone once the list shows the agent away", (context) => {
  const rig = switchRig(context);
  rig.emit(switchList(away.terminal_id, away));
  const before = rig.listed()[0]!;
  const settled: unknown[] = [];
  const kill = rig.consumer.registerPendingKill(rig.source.nodeId, { agentId: away.terminal_id, terminalId: away.terminal_id,
    paneId: away.pane_id, occurrenceId: before.occurrenceId, sessionId: before.sessionId!, agentStatus: "idle" }, "member",
  { onSettled: (settlement) => settled.push(settlement), onCancelled: () => undefined });
  kill?.markWriteAttempted();
  rig.source.close("connector gone");
  rig.source.open();
  rig.source.inventorySession("feed");
  rig.emit(switchList(away.terminal_id, rawAgent("away", { agent_session: { agent: "claude", source: "herdr:claude", kind: "id", value: "stranger" } })));
  assert.deepEqual(settled, [{ kind: "confirmed", departure: "snapshot-absent" }]);
});

void test("a started agent keeps its place while another conversation is in its switching pane", (context) => {
  const rig = switchRig(context);
  const started = rawAgent("away", { role: "orchestrator" });
  const occupancy = () => readFleetOccupancy(rig.consumer.occupancyInventory(), [], performance.now(), Infinity, Infinity).nodes[rig.source.nodeId]?.slotOccupancy;
  const settle = rig.consumer.beginManagedLaunch(rig.source.nodeId, "request", managedTarget(started));
  settle("delivered");
  rig.emit({ event: "agent.list", agents: [started], open_switches: [] });
  rig.emit(switchList(away.terminal_id, rawAgent("away", { role: "orchestrator", agent_session: { agent: "claude", source: "herdr:claude", kind: "id", value: "stranger" } })));
  // Test contract corrected because: a place a switch keeps is one taken place, known.
  assert.equal(occupancy(), 1);
});

void test("an away pane's screen is not read again for a question", async (context) => {
  const reads: string[] = [];
  const rig = switchRig(context, reads);
  rig.emit(switchList(away.terminal_id, rawAgent("away", { agent_status: "blocked" })));
  await new Promise(setImmediate);
  assert.notEqual(reads.length, 0);
  rig.emit(switchList(away.terminal_id, shell));
  const before = reads.length;
  rig.consumer.noteQuestionStale(rig.source.nodeId, away.pane_id);
  assert.equal(reads.length, before);
});

void test("a stopped switch keeps one known place across a reconnect, and none without its pane", (context) => {
  const rig = switchRig(context);
  const started = rawAgent("away", { role: "orchestrator" });
  const occupancy = () => readFleetOccupancy(rig.consumer.occupancyInventory(), [], performance.now(), Infinity, Infinity).nodes[rig.source.nodeId]?.slotOccupancy;
  rig.consumer.beginManagedLaunch(rig.source.nodeId, "request", managedTarget(started))("delivered");
  rig.emit({ event: "agent.list", agents: [started], open_switches: [] });
  const open = switchList(away.terminal_id, { ...shell, pane_id: "pane-away" });
  rig.emit(open);
  rig.source.close("connector gone");
  rig.source.open();
  rig.source.inventorySession("feed");
  rig.emit(open);
  assert.equal(occupancy(), 1);
  rig.emit(switchList(away.terminal_id));
  assert.equal(occupancy(), 0);
});

void test("the first list after a replaced connection calls nobody away", (context) => {
  const rig = switchRig(context);
  rig.emit(switchList(away.terminal_id, away));
  const before = rig.listed()[0]!;
  const settled: unknown[] = [];
  rig.consumer.registerPendingKill(rig.source.nodeId, { agentId: away.terminal_id, terminalId: away.terminal_id, paneId: away.pane_id,
    occurrenceId: before.occurrenceId, sessionId: before.sessionId!, generation: undefined, agentStatus: "idle" }, "member",
  { onSettled: (settlement) => settled.push(settlement), onCancelled: () => undefined })?.markWriteAttempted();
  rig.consumer.evictSessionlessRecords(rig.source.nodeId);
  rig.emit(switchList(away.terminal_id));
  assert.deepEqual([settled, rig.listed()[0]?.away], [[], undefined]);
});

void test("a status event leaves an away row as it is", (context) => {
  const rig = switchRig(context);
  rig.emit(switchList(away.terminal_id, away));
  rig.emit(switchList(away.terminal_id));
  rig.source.emit(statusEvent(away.pane_id, "working"), { sessionId: "feed", sequence: 50 });
  assert.equal(rig.listed()[0]?.away, true);
});

void test("the shell of a switching pane finishes no turn", (context) => {
  const rig = switchRig(context);
  const completed: boolean[] = [];
  rig.consumer.onAuthoritativeList((list) => completed.push(...list.turns.map((turn) => turn.completed)));
  rig.emit(switchList(away.terminal_id, { ...away, agent_status: "idle", state_change_seq: 1 }));
  // A re-sent list moves the rows and reports no turns, so the turn state is still there when the shell speaks.
  rig.source.emit(switchList(away.terminal_id), null);
  assert.equal(rig.listed()[0]?.away, true);
  rig.source.emit(statusEvent(away.pane_id, "working"), { sessionId: "feed", sequence: 50 });
  rig.source.emit(statusEvent(away.pane_id, "done"), { sessionId: "feed", sequence: 51 });
  completed.length = 0;
  rig.source.emit(switchList(away.terminal_id, { ...away, agent_status: "done", state_change_seq: 2 }), { sessionId: "feed", sequence: 60 });
  assert.deepEqual(completed, [false]);
});

void test("a complete list names the away agent, and counts it as listed", (context) => {
  const rig = switchRig(context);
  const lists: [number, string[]][] = [];
  rig.consumer.onAuthoritativeList((list) => lists.push([list.listed.size, [...list.away ?? []]]));
  rig.emit(switchList(away.terminal_id, away));
  rig.emit(switchList(away.terminal_id));
  assert.deepEqual(lists.at(-1), [1, [rig.listed()[0]!.occurrenceId]]);
});

void test("two open switches each hold their own agent", (context) => {
  const rig = switchRig(context);
  const second = rawAgent("second");
  const both = (...agents: RawAgentSnapshot[]): RawFeedEvent => ({ event: "agent.list", agents, open_switches: [away, second].map((agent) => ({
    id: agent.terminal_id, state: "waiting", permissionMode: "bypass", pane_id: agent.pane_id, terminal_id: agent.terminal_id,
    session_id: agent.agent_session!.value })) });
  rig.emit(both(away, second));
  rig.emit(both());
  assert.deepEqual(rig.listed().map(({ agentId, away: isAway }) => [agentId, isAway]).sort(), [[away.terminal_id, true], [second.terminal_id, true]]);
  rig.emit(both(second));
  assert.deepEqual(rig.listed().filter((message) => message.away === true).map(({ agentId }) => agentId), [away.terminal_id]);
});

void test("an away agent does not hold up the inventory of a replaced connection", (context) => {
  const rig = switchRig(context);
  const other = rawAgent("other");
  rig.emit(switchList(away.terminal_id, away, other));
  rig.consumer.evictSessionlessRecords(rig.source.nodeId);
  rig.emit(switchList(away.terminal_id, other));
  // Test contract corrected because: the first list after a replaced connection calls nobody away.
  rig.emit(switchList(away.terminal_id, other));
  const inventory = rig.consumer.liveFleetInventory(rig.source.nodeId);
  assert.ok(typeof inventory === "object");
  assert.deepEqual(inventory.agents.map(({ agentId }) => agentId).sort(), [away.terminal_id, other.terminal_id]);
  rig.emit(switchList(away.terminal_id));
  assert.deepEqual(rig.gone().map(({ agentId }) => agentId), [other.terminal_id]);
});

for (const [moved, to] of [["terminal", { terminal_id: "terminal-moved" }], ["pane", { pane_id: "pane-moved" }]] as const) {
  void test(`a started agent stays one counted place when its switch moves to a new ${moved}`, (context) => {
    const rig = switchRig(context);
    const started = rawAgent("away", { role: "orchestrator" });
    const there = { ...started, ...to, agent_session: started.agent_session };
    const occupancy = () => readFleetOccupancy(rig.consumer.occupancyInventory(), [], performance.now(), Infinity, Infinity).nodes[rig.source.nodeId]?.slotOccupancy;
    rig.consumer.beginManagedLaunch(rig.source.nodeId, "request", managedTarget(started))("delivered");
    rig.emit({ event: "agent.list", agents: [started], open_switches: [] });
    rig.emit(switchList(away.terminal_id, started));
    const moving = switchList(there.terminal_id, { ...shell, pane_id: there.pane_id, terminal_id: there.terminal_id }) as Extract<RawFeedEvent, { event: "agent.list" }>;
    rig.emit({ ...moving, open_switches: moving.open_switches!.map((open) => ({ ...open, pane_id: there.pane_id })) });
    const whileAway = occupancy();
    rig.emit({ event: "agent.list", agents: [there], open_switches: [] });
    assert.deepEqual([whileAway, occupancy()], [1, 1]);
  });
}

void test("agent.feed.status carries os from osFor when reported and omits it when unknown", () => {
  const sourceKnown = new ScriptedFeedSource("machine-os-known");
  const sourceUnknown = new ScriptedFeedSource("machine-os-unknown");
  const osValues: ReadonlyMap<string, "win32" | "darwin" | "linux"> = new Map([["machine-os-known", "win32"]]);
  const consumer = new FeedConsumer([sourceKnown, sourceUnknown], {
    heartbeatSilenceMs: 200,
    osFor: (nodeId) => osValues.get(nodeId),
  });
  try {
    sourceKnown.open();
    sourceUnknown.open();
    const statuses = consumer.getFeedStatuses();
    assert.equal(statuses.find((entry) => entry.nodeId === "machine-os-known")?.message.os, "win32");
    assert.equal(statuses.find((entry) => entry.nodeId === "machine-os-unknown")?.message.os, undefined);
  } finally {
    consumer.close();
  }
});

void test("an away agent's row keeps the mark of a restart for the role", (context) => {
  const rig = switchRig(context);
  rig.emit(switchList(away.terminal_id, away));
  const restarting = switchList(away.terminal_id);
  assert.ok(restarting.event === "agent.list");
  rig.emit({ ...restarting, open_switches: restarting.open_switches!.map((open) => ({ ...open, forRole: true as const })) });
  assert.deepEqual(rig.listed().map(({ agentSwitch }) => agentSwitch?.forRole), [true]);
});
