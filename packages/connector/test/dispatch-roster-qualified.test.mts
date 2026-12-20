import assert from "node:assert/strict";
import test from "node:test";
import {
  type RawAgentSnapshot,
  type RawFeedEvent,
} from "@cairn/contract/fleet";

import { mergeDispatchRoster, parseDispatchRoster } from "../src/dispatch-roster.ts";

const OWN_NODE = "host-a";

function roster(agents: Record<string, unknown>): ReturnType<typeof parseDispatchRoster> {
  return parseDispatchRoster(JSON.stringify({ version: 2, agents }));
}

function snapshot(
  name: string,
  terminalId: string,
  paneId: string,
  overrides: Record<string, unknown> = {},
): RawAgentSnapshot {
  return {
    terminal_id: terminalId,
    agent_status: "working",
    pane_id: paneId,
    workspace_id: "w1",
    name,
    ...overrides,
  };
}

function mergeAgents(
  agents: readonly RawAgentSnapshot[],
  entries: ReturnType<typeof parseDispatchRoster>,
  diagnostics: string[] = [],
): readonly RawAgentSnapshot[] {
  const event: RawFeedEvent = { event: "agent.list", agents };
  const merged = mergeDispatchRoster(event, entries, OWN_NODE, (message) => diagnostics.push(message));
  assert.ok(merged.event === "agent.list");
  return merged.agents;
}

function merged(agents: readonly RawAgentSnapshot[], name: string): RawAgentSnapshot {
  const found = agents.find((candidate) => candidate.name === name);
  assert.ok(found !== undefined, `no merged snapshot named ${name}`);
  return found;
}

const localOrchestrator = snapshot("fable-cairn-orch", "term_orch_local", "w1:p1");
const lanePane = "w1:p2";

/**
 * AMENDMENT-3 calls an entry qualified when it carries parentNode, so an entry holding only
 * parentName emits no node: on this daemon's own roster a bare name can only mean this node,
 * and stamping that in would be indistinguishable on the wire from a node the operator chose.
 */
const parentFieldNames = ["parent_agent_id", "parent_node", "parent_name"] as const;

function parentFieldsOf(snapshot: RawAgentSnapshot): Record<string, string | null> {
  const present = new Map<string, string | null>();
  for (const fieldName of parentFieldNames) {
    const fieldValue = snapshot[fieldName];
    if (fieldValue !== undefined) {
      present.set(fieldName, fieldValue);
    }
  }
  return Object.fromEntries(present);
}

void test("G2 fix round 1: the emission is total over every roster entry shape", () => {
  const goneParentName = "fable-cairn-orch";
  // Each expectation is written out by hand rather than read back from the emitter, so a change to
  // the rule fails here instead of agreeing with itself.
  const shapes = [
    {
      shape: "qualified on this node, parent live",
      entry: { parentName: goneParentName, parentNode: OWN_NODE, pane: lanePane },
      alsoLive: [localOrchestrator],
      expected: {
        parent_agent_id: "term_orch_local",
        parent_node: OWN_NODE,
        parent_name: goneParentName,
      },
    },
    {
      shape: "qualified on this node, parent gone",
      entry: { parentName: goneParentName, parentNode: OWN_NODE, pane: lanePane },
      alsoLive: [],
      expected: {
        parent_agent_id: `name:${goneParentName}`,
        parent_node: OWN_NODE,
        parent_name: goneParentName,
      },
    },
    {
      shape: "qualified on another node",
      entry: { parentName: goneParentName, parentNode: "mac", pane: lanePane },
      alsoLive: [localOrchestrator],
      expected: {
        parent_agent_id: `name:${goneParentName}`,
        parent_node: "mac",
        parent_name: goneParentName,
      },
    },
    {
      shape: "unqualified, parent live",
      entry: { parentName: goneParentName, pane: lanePane },
      alsoLive: [localOrchestrator],
      expected: { parent_agent_id: "term_orch_local", parent_name: goneParentName },
    },
    {
      shape: "unqualified, parent gone",
      entry: { parentName: goneParentName, pane: lanePane },
      alsoLive: [],
      expected: { parent_agent_id: `name:${goneParentName}`, parent_name: goneParentName },
    },
  ] as const;

  for (const { shape, entry, alsoLive, expected } of shapes) {
    const agents = mergeAgents(
      [...alsoLive, snapshot("cairn-web-lane", "term_lane", lanePane)],
      roster({ "cairn-web-lane": entry }),
    );
    assert.deepEqual(parentFieldsOf(merged(agents, "cairn-web-lane")), expected, shape);
  }
});
