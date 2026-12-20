import assert from "node:assert/strict";
import test from "node:test";

import fc from "fast-check";

import { dashboardLines, type DashboardCard, type DashboardLine } from "../src/features/fleet/dashboard/dashboardModel.ts";
import type { RailGroupsDocument } from "../src/features/fleet/railGroups.ts";
import type { AgentRow, MachineFeed } from "../src/shared/fleet/model.ts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

const ceiling = { timeout: WEB_TEST_HANG_CEILING_MS };
const machines = ["mac", "jetliner"] as const;
const feeds: MachineFeed[] = machines.map((machine) => ({ machine, feed: "live", since: null }));
/** The most rows one generated fleet holds: four orchestrators of six, four loose agents, two orphans. */
const MAX_ROWS = 4 * 7 + 4 + 2;

const machine = fc.constantFrom(...machines);
// Small name pools make the same name repeat, on one machine and across both.
const nameSlot = fc.nat({ max: 2 });

const generatedFleet = fc.record({
  orchestrators: fc.array(fc.record({
    machine,
    nameSlot,
    waiting: fc.boolean(),
    named: fc.boolean(),
    lanesOnOtherMachine: fc.boolean(),
    lanes: fc.array(fc.record({ machine, nameSlot, waiting: fc.boolean() }), { maxLength: 6 }),
  }), { maxLength: 4 }),
  loose: fc.array(fc.record({ machine, nameSlot, waiting: fc.boolean(), named: fc.boolean() }), { maxLength: 4 }),
  orphans: fc.array(fc.record({ machine, waiting: fc.boolean() }), { maxLength: 2 }),
  emptyNamedGroup: fc.boolean(),
  // Sort keys that shuffle the fleet order the board receives.
  order: fc.array(fc.double({ min: 0, max: 1, noNaN: true }), { minLength: MAX_ROWS, maxLength: MAX_ROWS }),
});

type GeneratedFleet = typeof generatedFleet extends fc.Arbitrary<infer Shape> ? Shape : never;


function otherMachine(name: string): string {
  return name === "mac" ? "jetliner" : "mac";
}

function cairnId(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
}

function rowKey(row: Pick<AgentRow, "machine" | "id">): string {
  return `${row.machine}\u0000${row.id}`;
}

function asWaiting(row: AgentRow, waiting: boolean): AgentRow {
  return {
    ...row,
    questionId: waiting ? `question-${row.id}` : null,
    liveness: waiting ? "unknown" : "live",
    assignment: waiting ? "question" : "waiting",
  };
}

interface BuiltFleet {
  readonly rows: AgentRow[];
  /** Whether each generated row, by machine and id, was built waiting. */
  readonly waiting: ReadonlyMap<string, boolean>;
  readonly document: RailGroupsDocument;
}

function buildFleet(fleet: GeneratedFleet): BuiltFleet {
  const built: AgentRow[] = [];
  const named = new Set<string>();
  const add = (name: string, rowMachine: string, waiting: boolean, overrides: Partial<AgentRow> = {}): AgentRow => {
    const index = built.length;
    const agent = asWaiting({
      id: `term-${String(index)}`,
      name,
      machine: rowMachine,
      parentId: null,
      sessionId: `session-${String(index)}`,
      paneId: `pane-${String(index)}`,
      questionId: null,
      liveness: "live",
      assignment: "waiting",
      quietSeconds: 30,
      asOf: null,
      feed: "live",
      cairnAgentId: cairnId(index),
      ...overrides,
    }, waiting);
    built.push(agent);
    return agent;
  };
  for (const orchestrator of fleet.orchestrators) {
    const name = `orch-${String(orchestrator.nameSlot)}`;
    const head = add(name, orchestrator.machine, orchestrator.waiting, { role: "orchestrator" });
    if (orchestrator.named) {
      named.add(rowKey(head));
    }
    for (const lane of orchestrator.lanes) {
      add(`lane-${String(lane.nameSlot)}`, orchestrator.lanesOnOtherMachine ? otherMachine(orchestrator.machine) : lane.machine, lane.waiting, {
        role: "lane",
        parentId: `name:${name}`,
        parentRef: { kind: "name", node: orchestrator.machine, name },
      });
    }
  }
  for (const loose of fleet.loose) {
    const agent = add(`loose-${String(loose.nameSlot)}`, loose.machine, loose.waiting);
    if (loose.named) {
      named.add(rowKey(agent));
    }
  }
  for (const orphan of fleet.orphans) {
    add("orphan-lane", orphan.machine, orphan.waiting, {
      role: "lane",
      parentId: "name:gone-orch",
      parentRef: { kind: "name", node: orphan.machine, name: "gone-orch" },
    });
  }
  assert.ok(built.length <= fleet.order.length, `${String(built.length)} rows, ${String(fleet.order.length)} sort keys`);
  const rows = built
    .map((agent, index) => {
      const key = fleet.order[index];
      assert.ok(key !== undefined);
      return { agent, key };
    })
    .sort((left, right) => left.key - right.key)
    .map(({ agent }) => agent);
  // A named group lists its members in the operator's order; here that order follows the fleet's,
  // so one fleet position decides order in every list.
  const memberIds = rows.flatMap((agent) => named.has(rowKey(agent)) && agent.cairnAgentId !== undefined ? [agent.cairnAgentId] : []);
  const groups = [
    ...(memberIds.length === 0 ? [] : [{ id: "g-named", name: "named", memberIds, expanded: true }]),
    ...(fleet.emptyNamedGroup ? [{ id: "g-empty", name: "empty", memberIds: [], expanded: true }] : []),
  ];
  return {
    rows,
    waiting: new Map(built.map((agent) => [rowKey(agent), agent.assignment === "question"])),
    document: { version: 2, revision: 1, groups },
  };
}

/** Every list of cards on the board, and every head, in board order. */
function boardParts(lines: readonly DashboardLine[]): { heads: DashboardCard[]; cardLists: (readonly DashboardCard[])[] } {
  const heads: DashboardCard[] = [];
  const cardLists: (readonly DashboardCard[])[] = [];
  for (const box of lines.flat()) {
    const blocks = box.kind === "named" ? box.blocks : [box];
    for (const block of blocks) {
      if (block.kind === "orchestrator") {
        heads.push(block.head);
      }
      cardLists.push(block.cards);
    }
  }
  return { heads, cardLists };
}

function fleetPositions(rows: readonly AgentRow[]): ReadonlyMap<string, number> {
  return new Map(rows.map((agent, index) => [rowKey(agent), index]));
}

/** The laws for one built fleet, judged against the generator's own flags and order. */
function assertBoard(built: BuiltFleet): ReturnType<typeof boardParts> {
  const parts = boardParts(dashboardLines(built.rows, feeds, built.document));
  const position = fleetPositions(built.rows);
  const generated = (card: DashboardCard): boolean | undefined => built.waiting.get(rowKey(card.row));

  const placed = [...parts.heads, ...parts.cardLists.flat()]
    .filter((card) => card.row.isParentStub !== true)
    .map((card) => rowKey(card.row))
    .sort();
  assert.deepEqual(placed, built.rows.map(rowKey).sort(), "every generated row is placed exactly once");

  for (const card of [...parts.heads, ...parts.cardLists.flat()]) {
    if (card.row.isParentStub === true) {
      assert.equal(built.waiting.has(rowKey(card.row)), false, "a stand-in head is never a generated row");
      continue;
    }
    assert.equal(card.needsYou !== null, generated(card), `${card.row.name} waits as generated`);
  }

  for (const cards of parts.cardLists) {
    const flags = cards.map((card) => generated(card) === true);
    const firstResting = flags.indexOf(false);
    assert.equal(firstResting !== -1 && flags.slice(firstResting).includes(true), false, "waiting cards lead the list");
    for (const wantWaiting of [true, false]) {
      const order = cards.filter((card) => (generated(card) === true) === wantWaiting).map((card) => position.get(rowKey(card.row)) ?? -1);
      assert.deepEqual(order, [...order].sort((left, right) => left - right), "each part keeps fleet order");
    }
  }
  return parts;
}

void test("every generated row is placed once, waits as generated, waiting cards lead each list, and each part keeps fleet order", ceiling, () => {
  fc.assert(fc.property(generatedFleet, (fleet) => {
    assertBoard(buildFleet(fleet));
  }));
});
