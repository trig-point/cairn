import assert from "node:assert/strict";
import test from "node:test";

import type { FleetRailGroupsRequestMessage, FleetRailGroupsSnapshotMessage } from "@cairn/contract";

import { groupAgents } from "../src/features/fleet/rollup.ts";
import {
  applyRailGroupsAction,
  railGroupsDocumentFrom,
  rowsByMemberId,
  serializeRailGroupsDocument,
  type RailGroup,
  type RailGroupsDocument,
} from "../src/features/fleet/railGroups.ts";
import { placeRailGroups, unitRows, type RailPlacement } from "../src/features/fleet/railGroupsPlacement.ts";
import { railRowGroupItems, type RailRowGroupMenuInput } from "../src/features/fleet/components/railGroupMenu.ts";
import { parseRailGroupsDocument, RAIL_GROUPS_STATUS_TEXT, RailGroupsStore } from "../src/features/fleet/state/railGroupsStore.ts";
import { pendingAgentFromSpawn } from "../src/shared/fleet/liveMapper.ts";
import type { AgentRow } from "../src/shared/fleet/model.ts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

const ceiling = { timeout: WEB_TEST_HANG_CEILING_MS };
const ids = {
  cairnOrch: "0b5d3c2e-1f4a-4c6b-9d8e-7a6b5c4d3e2f",
  onboardingOrch: "1c6e4d3f-2a5b-4d7c-8e9f-8b7c6d5e4f30",
  corpusOrch: "2d7f5e40-3b6c-4e8d-a0f1-9c8d7e6f5041",
  flake: "3e8a6f51-4c7d-4f9e-b1a2-ad9e8f7a6152",
  other: "4f9b7a62-5d8e-4a0f-82b3-be0f9a8b7263",
} as const;

function agent(id: string, name: string, overrides: Partial<AgentRow> = {}): AgentRow {
  return {
    id,
    name,
    agentName: name,
    machine: "mac",
    parentId: null,
    sessionId: `session-${id}`,
    paneId: `pane-${id}`,
    questionId: null,
    liveness: "live",
    assignment: "waiting",
    quietSeconds: 3,
    asOf: null,
    feed: "live",
    ...overrides,
  };
}

function lane(id: string, name: string, parentName: string, overrides: Partial<AgentRow> = {}): AgentRow {
  return agent(id, name, {
    parentId: `name:${parentName}`,
    parentRef: { kind: "name", node: "mac", name: parentName },
    role: "lane",
    ...overrides,
  });
}

function orchestrator(id: string, name: string, overrides: Partial<AgentRow> = {}): AgentRow {
  return agent(id, name, { role: "orchestrator", ...overrides });
}

function documentOf(groups: readonly RailGroup[], revision = 1): RailGroupsDocument {
  return { version: 2, revision, groups };
}

function group(id: string, name: string, memberIds: readonly string[], expanded = true): RailGroup {
  return { id, name, memberIds, expanded };
}

/** Where each row was placed: a stored group's name, or "top" for the rail's own groups. */
function placementOf(placement: RailPlacement): Map<string, string> {
  const places = new Map<string, string>();
  for (const placed of placement.named) {
    for (const unit of placed.units) {
      for (const row of unitRows(unit)) {
        assert.equal(places.has(row.name), false, `${row.name} placed once`);
        places.set(row.name, placed.group.name);
      }
    }
  }
  for (const agentGroup of placement.ungrouped) {
    for (const row of [...(agentGroup.orchestrator === null ? [] : [agentGroup.orchestrator]), ...agentGroup.lanes]) {
      assert.equal(places.has(row.name), false, `${row.name} placed once`);
      places.set(row.name, "top");
    }
  }
  return places;
}

// claude-cairn-orch has an id; meeting-orch and scratch were started by hand in herdr and have none.
const acceptanceFleet: AgentRow[] = [
  orchestrator("term_1", "claude-cairn-orch", { cairnAgentId: ids.cairnOrch }),
  lane("term_2", "cairn-web-cai-2422", "claude-cairn-orch", { cairnAgentId: ids.other }),
  orchestrator("term_3", "claude-onboarding-orch", { cairnAgentId: ids.onboardingOrch }),
  orchestrator("term_4", "claude-corpus-orch", { cairnAgentId: ids.corpusOrch }),
  orchestrator("term_5", "meeting-orch"),
  agent("term_6", "test-flake-ts", { cairnAgentId: ids.flake }),
  agent("term_7", "scratch"),
];

const acceptanceDocument = documentOf([
  group("g-cairn", "cairn", [ids.cairnOrch, ids.onboardingOrch, ids.corpusOrch]),
  group("g-cg", "acme web", [ids.flake]),
]);

void test("orchestrators keep their lanes inside a group, rows without an id stay at the top, and parents are untouched", ceiling, () => {
  const agentGroups = groupAgents(acceptanceFleet);
  const places = placementOf(placeRailGroups(agentGroups, acceptanceDocument));
  assert.equal(places.get("claude-cairn-orch"), "cairn");
  assert.equal(places.get("cairn-web-cai-2422"), "cairn");
  assert.equal(places.get("claude-corpus-orch"), "cairn");
  assert.equal(places.get("meeting-orch"), "top");
  assert.equal(places.get("test-flake-ts"), "acme web");
  assert.equal(places.get("scratch"), "top");
  assert.equal(places.size, acceptanceFleet.length);
  assert.deepEqual(groupAgents(acceptanceFleet), agentGroups);
  const cairn = placeRailGroups(agentGroups, acceptanceDocument).named[0];
  assert.deepEqual(cairn?.units.map((unit) => unit.kind), ["orchestrator", "orchestrator", "orchestrator"]);
});

void test("create, rename and delete a group; deleting returns its rows to the top level", ceiling, () => {
  const created = applyRailGroupsAction([], { kind: "create", groupId: "g-1", name: "cairn" });
  assert.deepEqual(created, [group("g-1", "cairn", [])]);
  const renamed = applyRailGroupsAction(created ?? [], { kind: "rename", groupId: "g-1", name: "cairn 1.0" });
  assert.equal(renamed?.[0]?.name, "cairn 1.0");
  const moved = applyRailGroupsAction(renamed ?? [], { kind: "move", groupId: "g-1", memberId: ids.flake });
  assert.equal(placementOf(placeRailGroups(groupAgents(acceptanceFleet), documentOf(moved ?? []))).get("test-flake-ts"), "cairn 1.0");
  const deleted = applyRailGroupsAction(moved ?? [], { kind: "delete", groupId: "g-1" });
  assert.deepEqual(deleted, []);
  assert.equal(placementOf(placeRailGroups(groupAgents(acceptanceFleet), documentOf(deleted ?? []))).get("test-flake-ts"), "top");
});

void test("an action on a group another tab deleted, or a move of something that is not a Cairn id, does not fit", ceiling, () => {
  for (const action of [
    { kind: "rename", groupId: "gone", name: "x" },
    { kind: "delete", groupId: "gone" },
    { kind: "set-expanded", groupId: "gone", expanded: false },
    { kind: "move", groupId: "gone", memberId: ids.flake },
  ] as const) {
    assert.equal(applyRailGroupsAction([], action), null, action.kind);
  }
  assert.equal(applyRailGroupsAction([group("g", "a", [])], { kind: "move", groupId: "g", memberId: "name:mac/test-flake-ts" }), null);
  assert.equal(applyRailGroupsAction([], { kind: "create", groupId: "g", name: " padded " }), null);
  assert.equal(applyRailGroupsAction([], { kind: "create", groupId: "g", name: "x".repeat(41) }), null);
});

void test("a move is a transfer: the agent leaves every other group in the same write", ceiling, () => {
  const groups = [group("g-a", "a", [ids.flake, ids.other]), group("g-b", "b", [ids.cairnOrch])];
  const moved = applyRailGroupsAction(groups, { kind: "move", groupId: "g-b", memberId: ids.flake });
  assert.deepEqual(moved, [group("g-a", "a", [ids.other]), group("g-b", "b", [ids.cairnOrch, ids.flake])]);
  const again = applyRailGroupsAction(moved ?? [], { kind: "move", groupId: "g-b", memberId: ids.flake });
  assert.deepEqual(again, moved, "moving into its own group keeps one copy");
  const removed = applyRailGroupsAction(moved ?? [], { kind: "remove", memberId: ids.cairnOrch });
  assert.deepEqual(removed, [group("g-a", "a", [ids.other]), group("g-b", "b", [ids.flake])]);
});

void test("reorder puts a member before a neighbour or at the end of the newest list, and hidden members keep their place", ceiling, () => {
  const [one, two, hidden, three] = [ids.cairnOrch, ids.onboardingOrch, ids.other, ids.corpusOrch];
  const stored = [group("g", "cg", [one, two, hidden, three]), group("h", "x", [ids.flake])];
  const cases: readonly [name: string, groupId: string, memberId: string, before: string | null, expected: readonly string[] | null][] = [
    ["up", "g", two, one, [two, one, hidden, three]],
    ["down", "g", one, three, [two, hidden, one, three]],
    ["first", "g", three, one, [three, one, two, hidden]],
    ["last", "g", one, null, [two, hidden, three, one]],
    ["before a neighbour, across a hidden member", "g", three, two, [one, three, two, hidden]],
    ["the member left", "g", ids.flake, one, null],
    ["the neighbour left", "g", one, ids.flake, null],
    ["the group is gone", "gone", one, null, null],
  ];
  for (const [name, groupId, memberId, beforeMemberId, expected] of cases) {
    const result = applyRailGroupsAction(stored, { kind: "reorder", groupId, memberId, beforeMemberId });
    assert.deepEqual(result, expected === null ? null : [group("g", "cg", expected), stored[1]], name);
  }
});

void test("a member that vanished renders nothing, stays stored, and comes back by the same id", ceiling, () => {
  const fleetWithout = acceptanceFleet.filter((row) => row.name !== "test-flake-ts");
  const placement = placeRailGroups(groupAgents(fleetWithout), acceptanceDocument);
  assert.deepEqual(placement.named[1]?.units, []);
  assert.equal(placementOf(placement).has("test-flake-ts"), false);
  const back = placeRailGroups(groupAgents(acceptanceFleet), acceptanceDocument);
  assert.equal(placementOf(back).get("test-flake-ts"), "acme web");
});

void test("a renamed agent keeps its place, and a newcomer with the old name gets none", ceiling, () => {
  const renamed = acceptanceFleet.map((row) => row.name === "test-flake-ts" ? { ...row, name: "flake", agentName: "flake" } : row);
  assert.equal(placementOf(placeRailGroups(groupAgents(renamed), acceptanceDocument)).get("flake"), "acme web");
  const newcomer = [...renamed, agent("term_9", "test-flake-ts")];
  assert.equal(placementOf(placeRailGroups(groupAgents(newcomer), acceptanceDocument)).get("test-flake-ts"), "top");
});

void test("the stored document round-trips, and every semantic rule rejects", ceiling, () => {
  assert.deepEqual(parseRailGroupsDocument(serializeRailGroupsDocument(acceptanceDocument)), acceptanceDocument);
  const rejected: Record<string, unknown> = {
    "legacy version": { version: 1, revision: 1, groups: [] },
    "future version": { version: 3, revision: 1, groups: [] },
    "negative revision": { version: 2, revision: -1, groups: [] },
    "duplicate group id": { version: 2, revision: 1, groups: [group("g", "a", []), group("g", "b", [])] },
    "id in two groups": { version: 2, revision: 1, groups: [group("g", "a", [ids.flake]), group("h", "b", [ids.flake])] },
    "id twice in one group": { version: 2, revision: 1, groups: [group("g", "a", [ids.flake, ids.flake])] },
    "empty name": { version: 2, revision: 1, groups: [group("g", "", [])] },
    "long name": { version: 2, revision: 1, groups: [group("g", "x".repeat(41), [])] },
    "expanded not boolean": { version: 2, revision: 1, groups: [{ id: "g", name: "a", memberIds: [], expanded: "yes" }] },
    "name key": { version: 2, revision: 1, groups: [group("g", "a", ["name:mac/test-flake-ts"])] },
    "terminal id": { version: 2, revision: 1, groups: [group("g", "a", ["term_1"])] },
    "old field name": { version: 2, revision: 1, groups: [{ id: "g", name: "a", memberKeys: [ids.flake], expanded: true }] },
    "array": [],
  };
  for (const [reason, value] of Object.entries(rejected)) {
    assert.equal(railGroupsDocumentFrom(value), null, reason);
  }
  assert.equal(parseRailGroupsDocument("{"), null, "not json");
});

void test("the menu offers Move on uniquely identified rows", ceiling, () => {
  const fleet = [
    agent("term_1", "test-flake-ts", { cairnAgentId: ids.flake }),
    agent("term_2", "hand-started"),
    agent("term_3", "starting", { sessionId: null, agentName: null }),
    agent("term_4", "twin-a", { cairnAgentId: ids.other }),
    agent("term_5", "twin-b", { cairnAgentId: ids.other }),
  ];
  const answers = rowsByMemberId(fleet);
  const document = documentOf([group("g", "cg", [])]);
  const applied: unknown[] = [];
  const base: Omit<RailRowGroupMenuInput, "row"> = {
    currentGroupId: null,
    document,
    answers,
    writable: true,
    apply: (action) => applied.push(action),
  };
  const itemsFor = (index: number, overrides: Partial<RailRowGroupMenuInput> = {}) => railRowGroupItems({ ...base, ...overrides, row: fleet[index] as AgentRow });
  const movable = itemsFor(0);
  assert.deepEqual(movable.map((item) => item.label), ["Move to cg"]);
  movable[0]?.onSelect();
  assert.deepEqual(applied, [{ kind: "move", groupId: "g", memberId: ids.flake }]);
  assert.deepEqual(itemsFor(1).map((item) => item.label), ["Move to cg"]);
  assert.deepEqual(itemsFor(2).map((item) => [item.label, item.disabled, item.title]), [["Move to group", true, "Name this agent first"]]);
  assert.deepEqual(itemsFor(3).map((item) => [item.label, item.disabled, item.title]), [["Move to group", true, "Another agent has this id"]]);
  assert.deepEqual(itemsFor(0, { currentGroupId: "g" }).map((item) => item.label), ["Remove from group"]);
  assert.deepEqual(itemsFor(0, { document: null }).map((item) => item.title), ["Make a group first"]);
  assert.deepEqual(itemsFor(0, { writable: false }).map((item) => item.title), ["Not available"]);
  assert.equal(applied.length, 1, "no disabled item wrote anything");
});

void test("an edit after a timed-out save preserves the group already committed by the host", ceiling, (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const requests: FleetRailGroupsRequestMessage[] = [];
  const store = new RailGroupsStore(text => {
    requests.push(JSON.parse(text) as FleetRailGroupsRequestMessage);
    return true;
  }, () => ({ getItem: () => null, removeItem: () => undefined }));
  const reply = (request: FleetRailGroupsRequestMessage, groups: FleetRailGroupsSnapshotMessage["groups"]) =>
    store.receive({ type: "fleet.rail-groups.snapshot", requestId: request.requestId, groups });

  store.connect();
  reply(requests[0]!, []);
  store.apply({ kind: "create", groupId: "first", name: "First" });
  const replacement = requests[1]!;
  assert.equal(replacement.operation.action, "replace");
  const committed = replacement.operation.groups;

  context.mock.timers.tick(10_000);
  reply(replacement, committed);
  assert.equal(store.getSnapshot().writable, false, "edits must wait for the committed state");
  const readback = requests[2]!;
  assert.deepEqual(readback.operation, { action: "read" });
  store.apply({ kind: "create", groupId: "second", name: "Second" });
  assert.equal(requests.length, 3);
  reply(readback, committed);
  assert.equal(store.getSnapshot().writable, true);
  store.apply({ kind: "create", groupId: "second", name: "Second" });
  assert.deepEqual(requests[3]?.operation, {
    action: "replace",
    groups: [...committed, { id: "second", name: "Second", expanded: true, memberIds: [] }],
  });
  store.disconnect();
});

function retryClient(send = () => true, legacyText: string | null = null) {
  const requests: FleetRailGroupsRequestMessage[] = [];
  const storage = { getItem: () => legacyText, removeItem: () => { legacyText = null; } };
  const store = new RailGroupsStore(text => {
    requests.push(JSON.parse(text) as FleetRailGroupsRequestMessage);
    return send();
  }, () => storage);
  return { store, requests, storage };
}

void test("a timed-out rail groups read retries and restores the groups", ceiling, (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { store, requests } = retryClient();
  store.connect();

  context.mock.timers.tick(10_000);
  assert.equal(store.getSnapshot().read.kind, "unreadable");
  assert.equal(requests.length, 1);
  context.mock.timers.tick(1_000);
  const retry = requests[1];
  assert.deepEqual(retry?.operation, { action: "read" });
  assert.notEqual(retry?.requestId, requests[0]?.requestId);
  assert.equal(store.receive({ type: "fleet.rail-groups.snapshot", requestId: retry.requestId, groups: [] }), true);
  assert.equal(store.getSnapshot().read.kind, "valid");
  assert.equal(store.getSnapshot().writable, true);
  context.mock.timers.tick(40_000);
  assert.equal(requests.length, 2);
});

void test("a rejected send and a host error retry with capped backoff", ceiling, (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let canSend = false;
  const { store, requests } = retryClient(() => canSend);
  store.connect();
  canSend = true;

  for (const [index, delay] of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000].entries()) {
    if (index > 0) {
      assert.equal(store.receive({
        type: "error", requestId: requests[index]!.requestId, code: "unauthorized", message: "Groups unavailable",
      }), true);
      assert.equal(store.getSnapshot().read.kind, "unreadable");
    }
    context.mock.timers.tick(delay - 1);
    assert.equal(requests.length, index + 1);
    context.mock.timers.tick(1);
    assert.deepEqual(requests[index + 1]?.operation, { action: "read" });
  }

  assert.equal(store.receive({ type: "fleet.rail-groups.snapshot", requestId: requests[7]!.requestId, groups: [] }), true);
  assert.equal(store.getSnapshot().read.kind, "valid");
});

void test("disconnect cancels a queued rail groups retry", ceiling, (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { store, requests } = retryClient(() => false);
  store.connect();
  context.mock.timers.tick(1_000);
  assert.equal(requests.length, 2, "the failed retry queued another attempt");

  store.disconnect();
  context.mock.timers.tick(40_000);
  assert.equal(requests.length, 2);
  assert.equal(store.getSnapshot().read.kind, "unreadable");
});

void test("a fresh connect replaces queued and pending rail groups attempts", ceiling, (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let canSend = false;
  const { store, requests } = retryClient(() => canSend);
  store.connect();
  context.mock.timers.tick(500);
  store.connect();
  context.mock.timers.tick(500);
  assert.equal(requests.length, 2, "the old retry is canceled");
  context.mock.timers.tick(500);
  assert.equal(requests.length, 3, "the fresh retry starts after one second");

  canSend = true;
  store.connect();
  context.mock.timers.tick(500);
  store.connect();
  assert.equal(store.receive({ type: "fleet.rail-groups.snapshot", requestId: requests[3]!.requestId, groups: [] }), false);
  context.mock.timers.tick(9_500);
  assert.equal(store.receive({ type: "fleet.rail-groups.snapshot", requestId: requests[4]!.requestId, groups: [] }), true);
  assert.equal(store.getSnapshot().writable, true);
});

void test("a rail groups snapshot cancels a queued retry", ceiling, (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { store, requests } = retryClient(() => false);
  store.connect();
  context.mock.timers.tick(1_000);
  assert.equal(requests.length, 2);

  assert.equal(store.receive({ type: "fleet.rail-groups.snapshot", groups: [] }), true);
  context.mock.timers.tick(40_000);
  assert.equal(requests.length, 2);
  assert.equal(store.getSnapshot().writable, true);
});

void test("a rail groups import retry keeps the legacy text until acknowledgment", ceiling, (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const groups = [{ id: "legacy", name: "Legacy", expanded: true, memberIds: [] }];
  const legacyText = serializeRailGroupsDocument(documentOf(groups));
  const { store, requests, storage } = retryClient(() => true, legacyText);
  store.connect();
  context.mock.timers.tick(10_000);
  context.mock.timers.tick(1_000);
  const retry = requests[1];
  assert.deepEqual(retry?.operation, { action: "import", groups });
  assert.equal(storage.getItem(), legacyText);
  assert.equal(store.receive({ type: "fleet.rail-groups.snapshot", requestId: retry.requestId, groups }), true);
  assert.equal(storage.getItem(), null);
  assert.deepEqual(store.getSnapshot().read, { kind: "valid", document: documentOf(groups, 0) });
});

void test("the status table holds exactly these lines", ceiling, () => {
  assert.deepEqual(RAIL_GROUPS_STATUS_TEXT, {
    unavailable: "Groups unavailable",
    "not-saved": "Groups not saved",
  });
});

void test("a pending spawn row carries the Cairn id its acknowledgement recorded, and only a recorded one", ceiling, () => {
  const spawned = {
    type: "agent.spawned",
    requestId: "request-1",
    nodeId: "mac",
    agentId: "term_9",
    name: "cairn-web-cai-9999",
    sessionId: null,
    paneId: "w9:p1",
    parentAgentId: null,
    occurrenceId: "occurrence-9",
  } as const;
  const recorded = pendingAgentFromSpawn({ ...spawned, cairnAgentId: ids.other, cairnAgentIdStatus: "recorded" }, "live");
  assert.equal(recorded.cairnAgentId, ids.other);
  const menu = railRowGroupItems({
    row: recorded,
    currentGroupId: null,
    document: documentOf([group("g", "cg", [])]),
    answers: rowsByMemberId([recorded]),
    writable: true,
    apply: () => undefined,
  });
  assert.deepEqual(menu.map((item) => item.label), ["Move to cg"], "a recorded pending spawn can be grouped before its first state frame");
  const unrecorded = pendingAgentFromSpawn({ ...spawned, cairnAgentId: ids.other, cairnAgentIdStatus: "unrecorded" }, "live");
  assert.equal("cairnAgentId" in unrecorded, false);
  assert.equal("cairnAgentId" in pendingAgentFromSpawn(spawned, "live"), false);
});
