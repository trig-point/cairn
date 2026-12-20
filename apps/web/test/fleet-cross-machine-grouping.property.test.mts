import assert from "node:assert/strict";
import test from "node:test";

import fc from "fast-check";
import { fleetParentRefKey, type FleetParentRef } from "@cairn/contract";

import { groupAgents } from "../src/features/fleet/rollup.ts";
import type { AgentGroup } from "../src/features/fleet/types.ts";
import type { AgentRow } from "../src/shared/fleet/model.ts";

const nodes = ["mac", "jetliner"] as const;
const names = ["orch-one", "orch-two", "lane-one", "lane-two"] as const;
// Names no generated row answers to, so a reference to one always dangles instead of chaining.
const terminalIds = ["term_1", "term_2", "term_3"] as const;

type GeneratedAgent = Readonly<{
  node: string;
  name: string;
  terminalId: string;
  parent: Readonly<{ node: string; name: string }> | null;
}>;

const generatedAgent = fc.record({
  node: fc.constantFrom(...nodes),
  name: fc.constantFrom(...names),
  terminalId: fc.constantFrom(...terminalIds),
  parent: fc.option(
    fc.record({ node: fc.constantFrom(...nodes), name: fc.constantFrom(...names) }),
    { nil: null },
  ),
});

/**
 * One occurrence per (node, name), because a daemon holds names unique and the generator would
 * otherwise produce a fleet the feed cannot report.
 */
const generatedFleet = fc.array(generatedAgent, { maxLength: 8 }).map((agents) => {
  const seenIdentities = new Set<string>();
  return agents.filter((agent) => {
    const identity = `${agent.node}\u0000${agent.name}`;
    if (seenIdentities.has(identity)) {
      return false;
    }
    seenIdentities.add(identity);
    return true;
  });
});

function nameRef(node: string, name: string): FleetParentRef {
  return { kind: "name", node, name };
}

function toRow(agent: GeneratedAgent): AgentRow {
  return {
    id: agent.terminalId,
    name: agent.name,
    machine: agent.node,
    parentId: agent.parent === null ? null : `name:${agent.parent.name}`,
    ...(agent.parent === null ? {} : { parentRef: nameRef(agent.parent.node, agent.parent.name) }),
    sessionId: `session-${agent.node}-${agent.terminalId}`,
    paneId: `pane-${agent.node}-${agent.terminalId}`,
    questionId: null,
    liveness: "live",
    assignment: "waiting",
    quietSeconds: 4,
    asOf: null,
    feed: "live",
  };
}

function rowKey(row: AgentRow): string {
  return `${row.machine}\u0000${row.id}\u0000${row.name}`;
}

function identityOf(agent: Readonly<{ node: string; name: string }>): string {
  return `${agent.node}\u0000${agent.name}`;
}

/**
 * The oracle: walk the generated fleet's own parent links, keyed by the pair the wire carries, and
 * name the group each agent lands in without consulting the rollup's own index or ordering. A root
 * with nothing under it and no orchestrator role heads no group, per the rail's own rule.
 */
function expectedGroupKey(
  agent: GeneratedAgent,
  fleet: readonly GeneratedAgent[],
): string {
  const agentsByIdentity = new Map(
    fleet.map((candidate) => [identityOf(candidate), candidate]),
  );
  const visitedIdentities = new Set<string>();
  let current = agent;
  while (current.parent !== null) {
    if (visitedIdentities.has(identityOf(current))) {
      return "unparented";
    }
    visitedIdentities.add(identityOf(current));
    const parent = agentsByIdentity.get(identityOf(current.parent));
    if (parent === undefined) {
      return fleetParentRefKey(nameRef(current.parent.node, current.parent.name));
    }
    current = parent;
  }
  const rootIdentity = identityOf(current);
  const headsAGroup = fleet.some((candidate) => (
    candidate !== current && expectedRootIdentity(candidate, agentsByIdentity) === rootIdentity
  ));
  return headsAGroup ? fleetParentRefKey(nameRef(current.node, current.name)) : "unparented";
}

/** The identity a chain settles on, or null when it dangles or cycles. */
function expectedRootIdentity(
  agent: GeneratedAgent,
  agentsByIdentity: ReadonlyMap<string, GeneratedAgent>,
): string | null {
  const visitedIdentities = new Set<string>();
  let current = agent;
  while (current.parent !== null) {
    if (visitedIdentities.has(identityOf(current))) {
      return null;
    }
    visitedIdentities.add(identityOf(current));
    const parent = agentsByIdentity.get(identityOf(current.parent));
    if (parent === undefined) {
      return null;
    }
    current = parent;
  }
  return identityOf(current);
}

function realRowsByGroup(groups: readonly AgentGroup[]): Map<string, string[]> {
  const rowsByGroup = new Map<string, string[]>();
  for (const group of groups) {
    const members: string[] = [];
    if (group.orchestrator !== null && group.orchestrator.isParentStub !== true) {
      members.push(rowKey(group.orchestrator));
    }
    for (const lane of group.lanes) {
      if (lane.isParentStub !== true) {
        members.push(rowKey(lane));
      }
    }
    rowsByGroup.set(group.id, members.sort());
  }
  return rowsByGroup;
}

function groupIdByRow(groups: readonly AgentGroup[]): Map<string, string[]> {
  const groupsByRow = new Map<string, string[]>();
  for (const [groupId, members] of realRowsByGroup(groups)) {
    for (const member of members) {
      groupsByRow.set(member, [...(groupsByRow.get(member) ?? []), groupId]);
    }
  }
  return groupsByRow;
}

void test("B.4: every real agent belongs to exactly one group, and it is the group the oracle names", () => {
  fc.assert(fc.property(generatedFleet, (fleet) => {
    const groups = groupAgents(fleet.map(toRow));
    const groupsByRow = groupIdByRow(groups);

    assert.equal(groupsByRow.size, fleet.length);
    for (const agent of fleet) {
      const membership = groupsByRow.get(rowKey(toRow(agent)));
      assert.deepEqual(membership, [expectedGroupKey(agent, fleet)]);
    }
  }));
});

void test("B.4: group membership is invariant under input permutation", () => {
  fc.assert(fc.property(generatedFleet, fc.array(fc.integer(), { maxLength: 8 }), (fleet, seeds) => {
    const rows = fleet.map(toRow);
    const shuffled = rows
      .map((row, rowIndex) => ({ row, sortKey: seeds[rowIndex] ?? rowIndex }))
      .sort((firstEntry, secondEntry) => firstEntry.sortKey - secondEntry.sortKey)
      .map((entry) => entry.row);

    assert.deepEqual(
      Object.fromEntries(realRowsByGroup(groupAgents(shuffled))),
      Object.fromEntries(realRowsByGroup(groupAgents(rows))),
    );
  }));
});
