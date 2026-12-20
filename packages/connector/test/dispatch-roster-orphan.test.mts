import assert from "node:assert/strict";
import test from "node:test";

import type { RawAgentSnapshot, RawFeedEvent } from "@cairn/contract/fleet";
import { mergeDispatchRoster, parseDispatchRoster } from "../src/dispatch-roster.ts";

const NODE = "node-a";
const PARENT_ID = "11111111-1111-4111-8111-111111111111";
const LANE_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_ID = "33333333-3333-4333-8333-333333333333";

function snapshot(fields: Partial<RawAgentSnapshot> & Pick<RawAgentSnapshot, "terminal_id" | "pane_id">): RawAgentSnapshot {
  return { agent_status: "idle", workspace_id: "w1", ...fields };
}

function laneOf(event: RawFeedEvent): RawAgentSnapshot {
  if (event.event !== "agent.list") {
    assert.fail(`expected an agent.list, got ${event.event}`);
  }
  const lane = event.agents.find((agent) => agent.name === "lane");
  assert.ok(lane !== undefined);
  return lane;
}

function rosterWith(entry: Record<string, unknown>): ReturnType<typeof parseDispatchRoster> {
  return parseDispatchRoster(JSON.stringify({ version: 2, agents: { lane: { pane: "w1:p2", cairnAgentId: LANE_ID, ...entry } } }));
}

const recordedParent = rosterWith({ parentName: "claude-cairn-orch", parentLabel: "claude-cairn-orch", parentAgentId: PARENT_ID });
const liveLane = snapshot({ terminal_id: "lane-terminal", pane_id: "w1:p2", name: "lane" });

void test("a lane whose recorded parent is absent with no namesake names that ID and the parent's recorded name", () => {
  const lane = laneOf(mergeDispatchRoster({ event: "agent.list", agents: [liveLane] }, recordedParent, NODE));
  assert.equal(lane.parent_agent_id, PARENT_ID);
  assert.equal(lane.parent_name, undefined);
  assert.equal(lane.parent_node, undefined);
  assert.equal(lane.parent_label, "claude-cairn-orch");
});

void test("an absent parent's lane is never regrouped under another agent now carrying the parent's old name", () => {
  const namesake = snapshot({
    terminal_id: "namesake-terminal", pane_id: "w1:p9", name: "claude-cairn-orch", cairn_agent_id: OTHER_ID, cairn_agent_id_status: "bound",
  });
  const lane = laneOf(mergeDispatchRoster({ event: "agent.list", agents: [namesake, liveLane] }, recordedParent, NODE));
  assert.equal(lane.parent_agent_id, PARENT_ID);
  assert.equal(lane.parent_name, undefined);
  assert.equal(lane.parent_label, "claude-cairn-orch");
});

void test("an absent parent qualified with this node is not answered by a namesake bound to another ID either", () => {
  const entries = rosterWith({ parentName: "claude-cairn-orch", parentNode: NODE, parentAgentId: PARENT_ID });
  const namesake = snapshot({
    terminal_id: "namesake-terminal", pane_id: "w1:p9", name: "claude-cairn-orch", cairn_agent_id: OTHER_ID, cairn_agent_id_status: "bound",
  });
  const lane = laneOf(mergeDispatchRoster({ event: "agent.list", agents: [namesake, liveLane] }, entries, NODE));
  assert.equal(lane.parent_agent_id, PARENT_ID);
  assert.equal(lane.parent_name, undefined);
  assert.equal(lane.parent_node, undefined);
  assert.equal(lane.parent_label, "claude-cairn-orch");
});

void test("a namesake with no bound ID keeps the lane grouped by name, so an unproven parent does not flicker to orphaned", () => {
  for (const namesake of [
    snapshot({ terminal_id: "orch-terminal", pane_id: "w1:p1", name: "claude-cairn-orch", cairn_agent_id: null, cairn_agent_id_status: "unproven" }),
    snapshot({ terminal_id: "orch-terminal", pane_id: "w1:p1", name: "claude-cairn-orch", cairn_agent_id: null, cairn_agent_id_status: "none" }),
    snapshot({ terminal_id: "orch-terminal", pane_id: "w1:p1", name: "claude-cairn-orch" }),
  ]) {
    const lane = laneOf(mergeDispatchRoster({ event: "agent.list", agents: [namesake, liveLane] }, recordedParent, NODE));
    assert.equal(lane.parent_agent_id, "orch-terminal");
    assert.equal(lane.parent_name, "claude-cairn-orch");
  }
});

void test("the lane returns to its parent when the parent comes back with the same ID under a new name", () => {
  const namesake = snapshot({
    terminal_id: "namesake-terminal", pane_id: "w1:p9", name: "claude-cairn-orch", cairn_agent_id: OTHER_ID, cairn_agent_id_status: "bound",
  });
  const absent = laneOf(mergeDispatchRoster({ event: "agent.list", agents: [namesake, liveLane] }, recordedParent, NODE));
  assert.equal(absent.parent_agent_id, PARENT_ID);

  const returned = snapshot({
    terminal_id: "returned-terminal", pane_id: "w1:p7", name: "renamed-orch", cairn_agent_id: PARENT_ID, cairn_agent_id_status: "bound",
  });
  const lane = laneOf(mergeDispatchRoster({ event: "agent.list", agents: [namesake, returned, liveLane] }, recordedParent, NODE));
  assert.equal(lane.parent_agent_id, "returned-terminal");
  assert.equal(lane.parent_name, "renamed-orch");
});

void test("a parent on another node keeps resolving by name and node", () => {
  const entries = rosterWith({ parentName: "claude-cairn-orch", parentNode: "node-b", parentAgentId: PARENT_ID });
  const lane = laneOf(mergeDispatchRoster({ event: "agent.list", agents: [liveLane] }, entries, NODE));
  assert.equal(lane.parent_agent_id, "name:claude-cairn-orch");
  assert.equal(lane.parent_node, "node-b");
  assert.equal(lane.parent_name, "claude-cairn-orch");
});
