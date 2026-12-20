import assert from "node:assert/strict";
import test from "node:test";

import { fleetParentRefKey, type FleetParentRef } from "@cairn/contract";

import { fleetGroupExpansionId, groupAgents } from "../src/features/fleet/rollup.ts";
import type { AgentGroup } from "../src/features/fleet/types.ts";
import type { AgentRow } from "../src/shared/fleet/model.ts";

const MAC = "mac";
const JETLINER = "jetliner";
const ORCHESTRATOR_NAME = "fable-cairn-orch";

function nameRef(node: string, name: string): FleetParentRef {
  return { kind: "name", node, name };
}


function row(
  id: string,
  name: string,
  machine: string,
  overrides: Partial<AgentRow> = {},
): AgentRow {
  return {
    id,
    name,
    machine,
    parentId: null,
    sessionId: `session-${machine}-${id}`,
    paneId: `pane-${machine}-${id}`,
    questionId: null,
    liveness: "live",
    assignment: "waiting",
    quietSeconds: 12,
    asOf: null,
    feed: "live",
    ...overrides,
  };
}

function orchestratorRow(machine: string, id = "term_orch", name = ORCHESTRATOR_NAME): AgentRow {
  return row(id, name, machine, { role: "orchestrator" });
}

function childRow(
  id: string,
  machine: string,
  parentRef: FleetParentRef,
  overrides: Partial<AgentRow> = {},
): AgentRow {
  return row(id, `lane-${machine}-${id}`, machine, {
    parentId: `name:${parentRef.kind === "name" ? parentRef.name : parentRef.id}`,
    parentRef,
    ...overrides,
  });
}

function groupShape(groups: readonly AgentGroup[]): Array<Readonly<{
  id: string;
  header: string | null;
  stub: boolean;
  lanes: string[];
}>> {
  return groups.map((group) => ({
    id: group.id,
    header: group.orchestrator?.name ?? null,
    stub: group.orchestrator?.isParentStub === true,
    lanes: group.lanes.map((lane) => lane.id),
  }));
}

function stubCount(groups: readonly AgentGroup[]): number {
  return groups.filter((group) => group.orchestrator?.isParentStub === true).length;
}

const MAC_ORCHESTRATOR_KEY = fleetParentRefKey(nameRef(MAC, ORCHESTRATOR_NAME));

void test("same-named orchestrators keep their rail lanes until a qualified child selects a parent", () => {
  const parent = orchestratorRow(MAC, "parent");
  parent.agentKind = "claude";
  const namesake = orchestratorRow(MAC, "namesake");
  namesake.agentKind = "claude";
  assert.deepEqual(groupAgents([parent, namesake]), [
    { id: "unparented", orchestrator: null, lanes: [parent, namesake] },
  ]);
  const lane = childRow("worker", "node-lane", { kind: "session", node: MAC, id: JSON.stringify(["claude", parent.sessionId]) });
  assert.deepEqual(groupAgents([parent, namesake, lane]), [
    { id: MAC_ORCHESTRATOR_KEY + "#" + fleetParentRefKey({ kind: "id", node: MAC, id: parent.id }), orchestrator: parent, lanes: [lane] },
    { id: "unparented", orchestrator: null, lanes: [namesake] },
  ]);
});

void test("stable parent identities survive rename and cyclic ancestry leaves visible unparented rows", () => {
  const parent = orchestratorRow(MAC, "parent", "renamed-orch");
  parent.agentKind = "claude"; parent.sessionId = "parent-session";
  const child = childRow("child", "node-b", { kind: "session", node: MAC, id: '["claude","parent-session"]' }, { agentKind: "codex", sessionId: "child-session" });
  const grouped = groupAgents([parent, child]);
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0]?.orchestrator?.name, "renamed-orch");
  assert.deepEqual(grouped[0]?.lanes.map((lane) => lane.id), ["child"]);
  const cyclic = groupAgents([{ ...parent, parentRef: { kind: "session", node: "node-b", id: '["codex","child-session"]' } }, child]);
  assert.deepEqual(cyclic.map((group) => ({ header: group.orchestrator, lanes: group.lanes.map((lane) => lane.id).sort() })), [{ header: null, lanes: ["child", "parent"] }]);
});

void test("B.3 row 3: a parent that departs keeps the group key and gains one stub", () => {
  const live = groupAgents([
    orchestratorRow(MAC),
    childRow("term_lane", JETLINER, nameRef(MAC, ORCHESTRATOR_NAME)),
  ]);
  const departed = groupAgents([childRow("term_lane", JETLINER, nameRef(MAC, ORCHESTRATOR_NAME))]);

  assert.equal(departed[0]?.id, live[0]?.id);
  assert.equal(stubCount(departed), 1);
  assert.deepEqual(groupShape(departed), [
    {
      id: MAC_ORCHESTRATOR_KEY,
      header: `${ORCHESTRATOR_NAME} (${MAC})`,
      stub: true,
      lanes: ["term_lane"],
    },
  ]);
});

void test("B.3 row 4: a parent that restarts with a new terminal id keeps its group and relinks", () => {
  const before = groupAgents([
    orchestratorRow(MAC, "term_first"),
    childRow("term_lane", JETLINER, nameRef(MAC, ORCHESTRATOR_NAME)),
  ]);
  const after = groupAgents([
    orchestratorRow(MAC, "term_second"),
    childRow("term_lane", JETLINER, nameRef(MAC, ORCHESTRATOR_NAME)),
  ]);

  assert.equal(after[0]?.id, before[0]?.id);
  assert.equal(after[0]?.orchestrator?.id, "term_second");
  assert.equal(stubCount(after), 0);
});

void test("B.3 row 7: a legacy child and a qualified child of one parent share one group", () => {
  const legacyChild = childRow("term_mac_lane", MAC, nameRef(MAC, ORCHESTRATOR_NAME));
  const qualifiedChild = childRow("term_jetliner_lane", JETLINER, nameRef(MAC, ORCHESTRATOR_NAME));

  const live = groupAgents([orchestratorRow(MAC, "term_first"), legacyChild, qualifiedChild]);
  const departed = groupAgents([legacyChild, qualifiedChild]);
  const restarted = groupAgents([orchestratorRow(MAC, "term_second"), legacyChild, qualifiedChild]);

  assert.equal(live.length, 1);
  assert.equal(stubCount(live), 0);
  assert.equal(departed.length, 1);
  assert.equal(stubCount(departed), 1);
  assert.equal(restarted.length, 1);
  assert.equal(restarted[0]?.orchestrator?.id, "term_second");
  assert.equal(restarted[0]?.id, live[0]?.id);
});

void test("group expansion survives a parent departing and restarting", () => {
  const child = childRow("term_lane", JETLINER, nameRef(MAC, ORCHESTRATOR_NAME));
  const liveGroup = groupAgents([orchestratorRow(MAC, "term_first"), child])[0];
  const departedGroup = groupAgents([child])[0];
  const restartedGroup = groupAgents([orchestratorRow(MAC, "term_second"), child])[0];

  assert.ok(liveGroup !== undefined && departedGroup !== undefined && restartedGroup !== undefined);
  const expanded = new Set([fleetGroupExpansionId(liveGroup)]);
  assert.equal(expanded.has(fleetGroupExpansionId(departedGroup)), true);
  assert.equal(expanded.has(fleetGroupExpansionId(restartedGroup)), true);
});
