import assert from "node:assert/strict";
import test from "node:test";

import fc from "fast-check";

import { groupAgents } from "../src/features/fleet/rollup.ts";
import {
  serializeRailGroupsDocument,
  type RailGroup,
  type RailGroupsDocument,
} from "../src/features/fleet/railGroups.ts";
import { parseRailGroupsDocument } from "../src/features/fleet/state/railGroupsStore.ts";
import { placeRailGroups, unitRows } from "../src/features/fleet/railGroupsPlacement.ts";
import type { AgentGroup, AgentRow } from "../src/features/fleet/types.ts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

const ceiling = { timeout: WEB_TEST_HANG_CEILING_MS };
const nodes = ["mac", "jetliner"] as const;
// Names and Cairn ids repeat on purpose: two live rows sharing an id is the ambiguous case the overlay must survive.
const names = ["claude-cairn-orch", "meeting-orch", "test-flake-ts", "lane-one", "gone-orch"] as const;
const cairnIds = [
  "0b5d3c2e-1f4a-4c6b-9d8e-7a6b5c4d3e2f",
  "1c6e4d3f-2a5b-4d7c-8e9f-8b7c6d5e4f30",
  "2d7f5e40-3b6c-4e8d-a0f1-9c8d7e6f5041",
  "3e8a6f51-4c7d-4f9e-b1a2-ad9e8f7a6152",
] as const;

const generatedAgent = fc.record({
  node: fc.constantFrom(...nodes),
  name: fc.option(fc.constantFrom(...names), { nil: null }),
  cairnAgentId: fc.option(fc.constantFrom(...cairnIds), { nil: null }),
  orchestrator: fc.boolean(),
  sessionless: fc.boolean(),
  parent: fc.option(
    fc.oneof(
      fc.record({ kind: fc.constant("name" as const), node: fc.constantFrom(...nodes), name: fc.constantFrom(...names) }),
      fc.record({ kind: fc.constant("id" as const), node: fc.constantFrom(...nodes), id: fc.constantFrom(...cairnIds) }),
    ),
    { nil: null },
  ),
});

const generatedFleet = fc.array(generatedAgent, { maxLength: 9 }).map((agents) => agents.map((agent, index): AgentRow => ({
  id: `term_${index}`,
  name: agent.name ?? `unnamed agent (pane-${index})`,
  agentName: agent.name,
  machine: agent.node,
  parentId: agent.parent === null ? null : "parent",
  ...(agent.parent === null ? {} : { parentRef: agent.parent }),
  ...(agent.orchestrator ? { role: "orchestrator" as const } : {}),
  ...(agent.cairnAgentId === null ? {} : { cairnAgentId: agent.cairnAgentId }),
  sessionId: agent.sessionless ? null : `session-${index}`,
  paneId: `pane-${index}`,
  questionId: null,
  liveness: "live",
  assignment: "waiting",
  quietSeconds: 1,
  asOf: null,
  feed: "live",
})));

/** Groups that share out a unique list of members by seat, as validation requires. */
function seatedGroups<Member>(members: readonly Member[], groupCount: number, seats: readonly number[], expanded: readonly boolean[]) {
  return Array.from({ length: groupCount }, (_unused, groupIndex) => ({
    id: `group-${groupIndex}`,
    name: `group ${groupIndex}`,
    members: members.filter((_member, memberIndex) => (seats[memberIndex] ?? 0) % groupCount === groupIndex),
    expanded: expanded[groupIndex] ?? true,
  }));
}

const seating = {
  groupCount: fc.integer({ min: 0, max: 3 }),
  seats: fc.array(fc.nat(), { minLength: cairnIds.length, maxLength: cairnIds.length }),
  expanded: fc.array(fc.boolean(), { minLength: 3, maxLength: 3 }),
};

const generatedDocument = fc.record({
  memberIds: fc.uniqueArray(fc.constantFrom(...cairnIds), { maxLength: cairnIds.length }),
  ...seating,
}).map(({ memberIds, groupCount, seats, expanded }): RailGroupsDocument => ({
  version: 2,
  revision: 1,
  groups: seatedGroups(memberIds, groupCount, seats, expanded)
    .map(({ members, ...group }): RailGroup => ({ ...group, memberIds: members })),
}));

function rowsOf(agentGroups: readonly AgentGroup[]): readonly AgentRow[] {
  return agentGroups.flatMap((agentGroup) => [
    ...(agentGroup.orchestrator === null ? [] : [agentGroup.orchestrator]),
    ...agentGroup.lanes,
  ]);
}

/** Row identities as a sorted list, so equal lists mean equal multisets. */
function multiset(rows: readonly AgentRow[]): readonly string[] {
  return rows.map((row) => `${row.machine}\u0000${row.id}\u0000${row.isParentStub === true ? "stub" : "live"}`).sort();
}

function placedRows(agentGroups: readonly AgentGroup[], document: RailGroupsDocument): readonly AgentRow[] {
  const placement = placeRailGroups(agentGroups, document);
  return [
    ...placement.named.flatMap((placed) => placed.units.flatMap(unitRows)),
    ...rowsOf(placement.ungrouped),
  ];
}

void test("every fleet row is placed exactly once for any fleet and stored document", ceiling, () => {
  fc.assert(fc.property(generatedFleet, generatedDocument, (fleet, document) => {
    const agentGroups = groupAgents(fleet);
    assert.deepEqual(multiset(placedRows(agentGroups, document)), multiset(rowsOf(agentGroups)));
  }), { numRuns: 500 });
});

/**
 * Stored text tagged with what it must read as, decided by how it was made: a generated document
 * reads as itself; a cut-short document, any other JSON value or any string reads as no groups.
 */
const generatedStoredText = fc.oneof(
  generatedDocument.map((document) => ({ text: serializeRailGroupsDocument(document), expected: document })),
  generatedDocument.chain((document) => {
    const text = serializeRailGroupsDocument(document);
    return fc.nat({ max: text.length - 1 }).map((cut) => ({ text: text.slice(0, cut), expected: null }));
  }),
  fc.json().map((text) => ({ text, expected: null })),
  fc.string().map((text) => ({ text, expected: null })),
);

void test("legacy text reads as a valid version 2 document or as no groups", ceiling, () => {
  fc.assert(fc.property(generatedStoredText, ({ text, expected }) => {
    assert.deepEqual(parseRailGroupsDocument(text), expected);
  }), { numRuns: 500 });
});
