import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";

import {
  fleetParentRefFromWire,
  fleetParentRefKey,
  fleetParentRefToWire,
  parseConnectorFrame,
  parseRawFeedEvent,
  parseSidecarFrame,
  resolveFleetParentRef,
  walkFleetGroupingParent,
  serializeFrame,
  type FleetParentRef,
} from "../src/fleet.ts";
import { agentSpawnSchema, agentSpawnedSchema, agentStateSchema } from "../src/generated/validators.ts";

type ResolvableAgent = Readonly<{ nodeId: string; agentId: string; name: string }>;

function agent(nodeId: string, agentId: string, name: string): ResolvableAgent {
  return { nodeId, agentId, name };
}

const macOrchestrator = agent("mac", "term_1", "fable-cairn-orch");
const jetlinerOrchestrator = agent("jetliner", "term_1", "fable-cairn-orch");

void test("a name reference resolves to the one agent of that name on that node", () => {
  const resolved = resolveFleetParentRef(
    [macOrchestrator, jetlinerOrchestrator],
    { kind: "name", node: "mac", name: "fable-cairn-orch" },
  );

  assert.equal(resolved, macOrchestrator);
});

void test("equal terminal ids on two nodes do not alias, because no lookup is by id", () => {
  const resolved = resolveFleetParentRef(
    [macOrchestrator, jetlinerOrchestrator],
    { kind: "name", node: "jetliner", name: "fable-cairn-orch" },
  );

  assert.equal(resolved, jetlinerOrchestrator);
});

void test("a name that is live only on another node resolves absent", () => {
  assert.equal(
    resolveFleetParentRef([macOrchestrator], { kind: "name", node: "jetliner", name: "fable-cairn-orch" }),
    undefined,
  );
});

void test("a duplicated name on one node resolves absent rather than picking one", () => {
  const firstDuplicate = agent("mac", "term_1", "twin");
  const secondDuplicate = agent("mac", "term_2", "twin");

  assert.equal(
    resolveFleetParentRef([firstDuplicate, secondDuplicate], { kind: "name", node: "mac", name: "twin" }),
    undefined,
  );
});

// CAI-2752. Text pieces chosen to sit near any escape a lone surrogate could be given, so a
// collision between an escaped surrogate and literal text has a real chance to be generated.
const nearEscapeText = fc.constantFrom("%", "u", "U", "D", "d", "8", "3", "F", "%25", "%u", ":", "::name:", "\ufffd", "~");
const anyCodeUnit = fc.integer({ min: 0, max: 0xffff }).map((unit) => String.fromCharCode(unit));
const loneSurrogate = fc.integer({ min: 0xd800, max: 0xdfff }).map((unit) => String.fromCharCode(unit));
const textWithLoneSurrogates = fc.array(fc.oneof(nearEscapeText, anyCodeUnit, loneSurrogate), { maxLength: 8 })
  .map((pieces) => pieces.join(""));
const wellFormedText = fc.string({ unit: "binary", maxLength: 12 });

function referenceOf(kind: "name" | "id", node: string, value: string): FleetParentRef {
  return kind === "name" ? { kind, node, name: value } : { kind, node, id: value };
}

const anyReference = fc.tuple(fc.constantFrom("name" as const, "id" as const), textWithLoneSurrogates, textWithLoneSurrogates)
  .map(([kind, node, value]) => referenceOf(kind, node, value));

void test("CAI-2752: two different references never share a key, lone surrogates included", () => {
  fc.assert(fc.property(fc.uniqueArray(anyReference, {
    minLength: 2,
    maxLength: 24,
    selector: (reference) => JSON.stringify(fleetParentRefToWire(reference)),
  }), (references) => {
    const keys = new Set(references.map((reference) => fleetParentRefKey(reference)));
    assert.equal(keys.size, references.length);
  }), { numRuns: 1_000 });
});

void test("CAI-2752: a well-formed reference keeps the key it had before, byte for byte", () => {
  fc.assert(fc.property(fc.constantFrom("name" as const, "id" as const), wellFormedText, wellFormedText, (kind, node, value) => {
    const expected = `${encodeURIComponent(node)}::${kind}:${encodeURIComponent(value)}`;
    assert.equal(fleetParentRefKey(referenceOf(kind, node, value)), expected);
  }), { numRuns: 2_000 });
});

void test("CAI-2752: a lone surrogate keeps a key apart from its replacement character, its escape spelled out and its whole pair", () => {
  const high = String.fromCharCode(0xd83d);
  const low = String.fromCharCode(0xde00);
  const values = [`orch-${high}`, "orch-\ufffd", "orch-%uD83D", "orch-%25uD83D", `orch-${low}`, `orch-${low}${high}`, `orch-${high}${high}`, `orch-${high}${low}`];
  const keys = values.map((value) => fleetParentRefKey({ kind: "name", node: "mac", name: value }));
  assert.equal(new Set(keys).size, values.length);
  assert.equal(new Set(values.map((value) => fleetParentRefKey({ kind: "name", node: value, name: "lane" }))).size, values.length);
});

void test("both reference kinds survive the wire round trip", () => {
  const nameRef: FleetParentRef = { kind: "name", node: "mac", name: "fable-cairn-orch" };
  const idRef: FleetParentRef = { kind: "id", node: "jetliner", id: "term_old" };

  assert.deepEqual(fleetParentRefToWire(nameRef), { kind: "name", node: "mac", value: "fable-cairn-orch" });
  assert.deepEqual(fleetParentRefFromWire(fleetParentRefToWire(nameRef)), nameRef);
  assert.deepEqual(fleetParentRefFromWire(fleetParentRefToWire(idRef)), idRef);
});

void test("the agent.start payload carries the parent's node beside its name", () => {
  const frame = parseSidecarFrame(JSON.stringify({
    type: "connector.action.request",
    requestId: "spawn-1",
    nodeId: "jetliner",
    budgetMs: 1_000,
    fence: 2,
    daemonGeneration: 3,
    action: "agent.start",
    payload: {
      paneId: "pane-a",
      name: "cairn-web-lane",
      kind: "claude",
      args: [],
      parentName: "fable-cairn-orch",
      parentNode: "mac",
    },
  }));

  assert.ok(frame.type === "connector.action.request" && frame.action === "agent.start");
  assert.deepEqual(frame.payload, {
    paneId: "pane-a",
    name: "cairn-web-lane",
    kind: "claude",
    args: [],
    parentName: "fable-cairn-orch",
    parentNode: "mac",
  });
});

void test("a connector advertises qualified grouping on its hello frame", () => {
  const frame = parseConnectorFrame(serializeFrame({
    type: "connector.hello",
    protocolVersion: 3,
    forkCommit: "abc1234",
    daemonProtocolVersion: 1,
    grouping: "qualified",
  }));

  assert.deepEqual(frame, {
    type: "connector.hello",
    protocolVersion: 3,
    forkCommit: "abc1234",
    daemonProtocolVersion: 1,
    grouping: "qualified",
  });
});

/**
 * The finding AMENDMENT-2 asked the lane to read from the parser rather than assume: an older
 * sidecar drops a field it does not know instead of failing the hello.
 */
void test("the hello parser drops an unknown field instead of refusing the frame", () => {
  const frame = parseConnectorFrame(JSON.stringify({
    type: "connector.hello",
    protocolVersion: 3,
    forkCommit: "abc1234",
    daemonProtocolVersion: 1,
    somethingLaterVersionsAdded: "value",
  }));

  assert.equal("somethingLaterVersionsAdded" in frame, false);
  assert.equal(frame.type, "connector.hello");
});

void test("a raw agent snapshot carries the parent's node and name", () => {
  const event = parseRawFeedEvent({
    event: "agent.list",
    agents: [{
      terminal_id: "term_2",
      agent_status: "working",
      pane_id: "pane-a",
      workspace_id: "workspace-a",
      name: "cairn-web-lane",
      parent_agent_id: "name:fable-cairn-orch",
      parent_node: "mac",
      parent_name: "fable-cairn-orch",
    }],
  });

  assert.ok(event.event === "agent.list");
  assert.equal(event.agents[0]?.parent_node, "mac");
  assert.equal(event.agents[0]?.parent_name, "fable-cairn-orch");
});

const agentStateBase = {
  type: "agent.state" as const,
  nodeId: "jetliner",
  agentId: "term_2",
  name: "cairn-web-lane",
  sessionId: "session-2",
  paneId: "pane-a",
  parentAgentId: "name:fable-cairn-orch",
  questionId: null,
  occurrenceId: "occurrence-2",
  state: "running" as const,
};

void test("agent.state accepts a qualified parent reference", () => {
  const parsed = agentStateSchema.parse({
    ...agentStateBase,
    parentRef: { kind: "name", node: "mac", value: "fable-cairn-orch" },
  });

  assert.deepEqual(parsed.parentRef, { kind: "name", node: "mac", value: "fable-cairn-orch" });
});

void test("agent.spawn carries the node the selected parent lives on", () => {
  const parsed = agentSpawnSchema.parse({
    type: "agent.spawn",
    requestId: "spawn-1",
    nodeId: "jetliner",
    name: "cairn-web-lane",
    kind: "claude",
    workingDirectory: "/repo",
    parentAgentId: "term_1",
    parentNodeId: "mac",
  });

  assert.equal(parsed.parentNodeId, "mac");
  assert.equal(agentSpawnSchema.parse({
    type: "agent.spawn",
    requestId: "spawn-2",
    nodeId: "jetliner",
    name: "cairn-web-lane",
    kind: "claude",
    workingDirectory: "/repo",
    parentAgentId: "term_1",
  }).parentNodeId, undefined);
});

void test("agent.spawned carries the reference the pending row groups under", () => {
  const parsed = agentSpawnedSchema.parse({
    type: "agent.spawned",
    requestId: "spawn-1",
    nodeId: "jetliner",
    agentId: "term_2",
    name: "cairn-web-lane",
    sessionId: null,
    paneId: "pane-a",
    parentAgentId: "name:fable-cairn-orch",
    parentRef: { kind: "name", node: "mac", value: "fable-cairn-orch" },
    occurrenceId: "occurrence-2",
  });

  assert.deepEqual(parsed.parentRef, { kind: "name", node: "mac", value: "fable-cairn-orch" });
});

// CAI-1877. Every outcome written out by hand, because the picker and the spawn handler each
// branch on all five and a missed one is a silently dropped link.
const orchestratorAgent = { nodeId: "mac", agentId: "term_orch", name: "fable-cairn-orch", role: "orchestrator" } as const;
const laneUnderOrchestrator = {
  nodeId: "mac",
  agentId: "term_lane",
  name: "cai1877-linked",
  role: "lane",
  parentRef: { kind: "name", node: "mac", name: "fable-cairn-orch" },
} as const;
const topLevelLane = { nodeId: "mac", agentId: "term_step2", name: "step2", role: "lane" } as const;

void test("CAI-1877: the grouping walk answers each of its five outcomes", () => {
  assert.deepEqual(
    walkFleetGroupingParent([orchestratorAgent], "mac", "term_orch"),
    { kind: "orchestrator", orchestrator: orchestratorAgent },
  );
  assert.deepEqual(
    walkFleetGroupingParent([orchestratorAgent, laneUnderOrchestrator], "mac", "term_lane"),
    { kind: "orchestrator", orchestrator: orchestratorAgent },
  );
  assert.deepEqual(
    walkFleetGroupingParent([topLevelLane], "mac", "term_step2"),
    { kind: "no-orchestrator", selectedName: "step2" },
  );
  assert.deepEqual(
    walkFleetGroupingParent([laneUnderOrchestrator], "mac", "term_lane"),
    {
      kind: "broken",
      selectedName: "cai1877-linked",
      brokenAt: { kind: "name", node: "mac", name: "fable-cairn-orch" },
    },
  );
  const linkedOrchestrator = { ...orchestratorAgent, parentRef: { kind: "name", node: "mac", name: topLevelLane.name } } as const;
  assert.deepEqual(
    walkFleetGroupingParent([linkedOrchestrator], "mac", "term_orch", laneUnderOrchestrator),
    { kind: "broken", selectedName: linkedOrchestrator.name, brokenAt: linkedOrchestrator.parentRef },
  );
  assert.deepEqual(
    walkFleetGroupingParent([linkedOrchestrator, topLevelLane], "mac", "term_orch", laneUnderOrchestrator),
    { kind: "orchestrator", orchestrator: linkedOrchestrator },
  );
  assert.deepEqual(walkFleetGroupingParent([orchestratorAgent], "mac", "term_missing"), { kind: "absent" });
  assert.deepEqual(
    walkFleetGroupingParent([
      { nodeId: "mac", agentId: "term_a", name: "loop-a", role: "lane", parentRef: { kind: "name", node: "mac", name: "loop-b" } },
      { nodeId: "mac", agentId: "term_b", name: "loop-b", role: "lane", parentRef: { kind: "name", node: "mac", name: "loop-a" } },
    ], "mac", "term_a"),
    { kind: "cycle", selectedName: "loop-a" },
  );
});

void test("stable parent references follow a rename and refuse ambiguous identities and legacy orphan ids", () => {
  const agent = { nodeId: "parent-node", agentId: "term-2", name: "renamed-orch", agentKind: "codex", sessionId: "session-2", cairnAgentId: "11111111-1111-4111-8111-111111111111", cairnAgentIdStatus: "bound" };
  for (const reference of [{ kind: "session", node: "parent-node", id: '["codex","session-2"]' }, { kind: "cairn", node: "parent-node", id: agent.cairnAgentId }] as const) {
    assert.equal(resolveFleetParentRef([agent], reference), agent);
    assert.equal(resolveFleetParentRef([agent, { ...agent, agentId: "duplicate" }], reference), undefined);
    assert.equal(resolveFleetParentRef([{ ...agent, nodeId: "other" }], reference), undefined);
  }
  assert.equal(resolveFleetParentRef([agent], { kind: "id", node: "parent-node", id: "term-2" }), undefined);
});
