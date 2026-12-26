import assert from "node:assert/strict";
import test from "node:test";

import type { AgentStateMessage } from "@cairn/contract";

import { railRowGroupItems } from "../src/features/fleet/components/railGroupMenu.ts";
import { groupAgents } from "../src/features/fleet/rollup.ts";
import {
  railGroupsDocumentFrom,
  rowsByMemberId,
  rowMemberId,
  applyRailGroupsAction,
  type RailGroupsDocument,
} from "../src/features/fleet/railGroups.ts";
import { placeRailGroups, unitRows } from "../src/features/fleet/railGroupsPlacement.ts";
import { mapAgentStateMessage } from "../src/shared/fleet/liveMapper.ts";
import type { AgentRow } from "../src/shared/fleet/model.ts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

const ceiling = { timeout: WEB_TEST_HANG_CEILING_MS };
const cairnId = "0b5d3c2e-1f4a-4c6b-9d8e-7a6b5c4d3e2f";

/** The row the feed reports for one terminal; a rename, a new session or a bind changes only what is passed. */
function reported(overrides: Partial<AgentStateMessage> = {}): AgentRow {
  return mapAgentStateMessage({
    type: "agent.state",
    nodeId: "mac",
    agentId: "term-1",
    name: "foo",
    sessionId: "s1",
    paneId: "w2XS:p1",
    parentAgentId: null,
    questionId: null,
    occurrenceId: "occurrence-1",
    state: "waiting",
    ...overrides,
  }, "live");
}

const bound = { cairnAgentId: cairnId, cairnAgentIdStatus: "bound" } as const;

/** The stored group a row lands in, or "top". */
function placeOf(rows: readonly AgentRow[], document: RailGroupsDocument | null, row: AgentRow): string {
  const placement = placeRailGroups(groupAgents([...rows]), document);
  return placement.named.find((placed) => placed.units.flatMap(unitRows).includes(row))?.group.name ?? "top";
}

const twoGroups: RailGroupsDocument = {
  version: 2,
  revision: 1,
  groups: [
    { id: "g1", name: "G1", memberIds: [cairnId], expanded: true },
    { id: "g2", name: "G2", memberIds: [], expanded: true },
  ],
};

void test("a rename, a new session or a new terminal leaves the member where it is", ceiling, () => {
  const original = reported(bound);
  assert.equal(placeOf([original], twoGroups, original), "G1");
  for (const changed of [
    reported({ ...bound, name: "bar" }),
    reported({ ...bound, sessionId: "s2" }),
    reported({ ...bound, agentId: "term-2", paneId: "w3:p1" }),
  ]) {
    assert.equal(rowMemberId(changed), cairnId);
    assert.equal(placeOf([changed], twoGroups, changed), "G1");
  }
});

void test("moving a member changes only its group placement", ceiling, () => {
  const groups = applyRailGroupsAction(twoGroups.groups, { kind: "move", groupId: "g2", memberId: cairnId });
  assert.notEqual(groups, null);
  const fresh = reported({ ...bound, name: "renamed" });
  assert.equal(placeOf([fresh], { ...twoGroups, groups: groups ?? [] }, fresh), "G2");
  assert.deepEqual(groups?.map(group => group.memberIds), [[], [cairnId]]);
});

void test("a manually started row stays grouped after a reload and leaves on rename", ceiling, () => {
  const row = reported();
  const memberId = rowMemberId(row);
  assert.ok(memberId);
  const groups = applyRailGroupsAction(twoGroups.groups, { kind: "move", groupId: "g1", memberId });
  assert.ok(groups);
  const document = railGroupsDocumentFrom(JSON.parse(JSON.stringify({ ...twoGroups, groups })));
  const restarted = reported({ agentId: "term-2" });
  const renamed = reported({ name: "bar" });
  const otherMachine = reported({ nodeId: "other" });
  assert.equal(placeOf([restarted, otherMachine], document, restarted), "G1");
  assert.equal(placeOf([restarted, otherMachine], document, otherMachine), "top");
  assert.equal(placeOf([renamed], document, renamed), "top");
  const reordered = applyRailGroupsAction(document?.groups ?? [], {
    kind: "reorder", groupId: "g1", memberId, beforeMemberId: cairnId,
  });
  assert.ok(reordered);
  const placement = placeRailGroups(groupAgents([reported({ ...bound, name: "peer" }), restarted]), { ...twoGroups, groups: reordered });
  assert.equal(placement.named[0]?.units.flatMap(unitRows)[0], restarted);
  const removed = applyRailGroupsAction(reordered, { kind: "remove", memberId });
  assert.ok(removed);
  assert.equal(placeOf([restarted], { ...twoGroups, groups: removed }, restarted), "top");
});

void test("two manually started rows with the same machine and name cannot move", ceiling, () => {
  const row = reported();
  const duplicate = reported({ agentId: "term-2" });
  const [move] = railRowGroupItems({
    row, currentGroupId: null, document: twoGroups, answers: rowsByMemberId([row, duplicate]),
    writable: true, apply: () => assert.fail("ambiguous move"),
  });
  assert.ok(move);
  assert.equal(move.disabled, true);
  assert.equal(move.title, "Another agent has this name");
});

void test("the Move callback carries the named row key and blocks a bound namesake", ceiling, () => {
  const row = reported();
  const applied: unknown[] = [];
  const input = { row, currentGroupId: null, document: twoGroups, writable: true, apply: (action: unknown) => applied.push(action) };
  const [move] = railRowGroupItems({ ...input, answers: rowsByMemberId([row]) });
  assert.ok(move);
  assert.equal(move.label, "Move to G1");
  move.onSelect();
  assert.deepEqual(applied, [{ kind: "move", groupId: "g1", memberId: rowMemberId(row) }]);
  const otherMachine = reported({ nodeId: "other" });
  assert.equal(railRowGroupItems({ ...input, answers: rowsByMemberId([row, otherMachine]) })[0]?.label, "Move to G1");
  const [blocked] = railRowGroupItems({ ...input, answers: rowsByMemberId([row, reported({ ...bound, agentId: "term-2" })]) });
  assert.equal(blocked?.title, "Another agent has this name");
});
