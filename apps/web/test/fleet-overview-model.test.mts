import assert from "node:assert/strict";
import test, { before } from "node:test";

import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  laneStatus,
  overviewCards,
  overviewCardAnchor,
  overviewBoard,
  overviewCardTree,
  type OverviewGroup,
} from "../src/features/fleet/overview/overviewModel.ts";
import type { FleetOverviewProps } from "../src/features/fleet/overview/FleetOverview.tsx";
import type { RailGroupsDocument } from "../src/features/fleet/railGroups.ts";
import { overviewStorySnapshot } from "../src/features/fleet/overview/overviewStoryFleet.ts";
import { NO_ORCHESTRATOR_LABEL } from "../src/features/fleet/rowReadings.ts";
import { needsYouItems } from "../src/shared/fleet/derive.ts";
import type { AgentRow } from "../src/shared/fleet/model.ts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

function row(name: string, overrides: Partial<AgentRow> = {}): AgentRow {
  return {
    id: `term-${name}`,
    name,
    machine: "mac",
    parentId: null,
    sessionId: `session-${name}`,
    paneId: `pane-${name}`,
    questionId: null,
    liveness: "live",
    assignment: "waiting",
    quietSeconds: 5,
    asOf: null,
    feed: "live",
    ...overrides,
  };
}


/** One agent in every state a row can show, written out by hand with the bucket each must land in. */
const everyStatus: readonly (readonly [AgentRow, string])[] = [
  [row("question", { assignment: "question", questionId: "q-1" }), "question"],
  [row("blocked", { assignment: "blocked" }), "blocked"],
  [row("input-unknown", { assignment: "unknown", inputUnknownReason: "inference-unavailable" }), "unknown"],
  [row("quiet-unknown", { assignment: "unknown", inputUnknownReason: "screen-pending" }), "unknown"],
  [row("feed-dropped", { feed: "dropped", liveness: "idle" }), "unknown"],
  [row("liveness-unknown", { liveness: "unknown" }), "unknown"],
  [row("working", { assignment: "working" }), "working"],
  [row("background", { assignment: "working", background: true }), "working"],
  [row("running", { liveness: "starting", sessionId: null, hasWorked: true }), "working"],
  [row("idle", { liveness: "idle" }), "idle"],
  [row("starting", { liveness: "starting", sessionId: null }), "idle"],
  [row("pending", { liveness: "pending", sessionId: null }), "idle"],
];

void test("each status lands in exactly one bucket", () => {
  assert.deepEqual(
    everyStatus.map(([agent]) => [agent.name, laneStatus(agent)]),
    everyStatus.map(([agent, bucket]) => [agent.name, bucket]),
  );
});

// Test contract corrected because: the standalone card shares the rail's lowercase label, NO_ORCHESTRATOR_LABEL (panel round 2, item 5).
void test("cards follow the rail's order, lanes sort question, blocked, unknown, working, idle", () => {
  const cards = overviewCards(overviewStorySnapshot().agents);
  assert.deepEqual(cards.map((card) => [card.kind, card.label, card.lanes.map((lane) => lane.name)]), [
    ["orchestrator", "claude-cairn-orch", ["cairn-web-cai-2565", "cairn-web-cai-2567", "cairn-web-cai-2568", "cairn-web-cai-2566", "codex-cairn-orch"]],
    ["orchestrator", "claude-onboarding-orch", ["onboarding-beehive-join", "onboarding-m1-smoke"]],
    ["orchestrator", "pwa-orch", ["design-muse"]],
    ["standalone", NO_ORCHESTRATOR_LABEL, ["scratch-grok"]],
  ]);
  assert.deepEqual(cards[0]?.rollup, { question: 1, blocked: 1, unknown: 1, working: 1, idle: 1 });
});

const liveFleet = (agents: AgentRow[]) => ({
  agents,
  feeds: [{ machine: "mac", feed: "live" as const, since: null }],
  departures: [],
  transport: { state: "live" as const, since: null, reason: null },
});

void test("a lane waits on you exactly when the Needs you strip lists it", () => {
  const rows = [
    row("loud-unknown", { assignment: "unknown", inputUnknownReason: "screen-unreadable" }),
    row("dismissed-unknown", { assignment: "unknown", inputUnknownReason: "screen-unreadable", inputUnknownDismissed: true }),
    row("sessionless-question", { assignment: "question", questionId: "q-3", sessionId: null, liveness: "starting" }),
    row("sessionless-blocked", { assignment: "blocked", sessionId: null, liveness: "starting" }),
    row("question", { assignment: "question", questionId: "q-4" }),
    row("blocked", { assignment: "blocked" }),
  ];
  const waiting = new Set(["question", "blocked"]);
  assert.deepEqual(rows.map((agent) => [agent.name, waiting.has(laneStatus(agent))]), [
    ["loud-unknown", false],
    ["dismissed-unknown", false],
    ["sessionless-question", false],
    ["sessionless-blocked", false],
    ["question", true],
    ["blocked", true],
  ]);
  assert.deepEqual(
    rows.map((agent) => waiting.has(laneStatus(agent))),
    rows.map((agent) => needsYouItems(liveFleet([agent])).length === 1),
  );
});

void test("the overview nests lanes under the director's orchestrator", () => {
  const rows = [
    row("cairn-director", { role: "director" }),
    row("v1-fleet-orch", { role: "orchestrator", parentRef: { kind: "name", node: "mac", name: "cairn-director" } }),
    row("build-lane", { role: "lane", parentRef: { kind: "name", node: "mac", name: "v1-fleet-orch" } }),
  ];
  const cards = overviewCards(rows);
  assert.deepEqual(cards.map((card) => card.head?.name), ["cairn-director"]);
  const director = cards[0];
  assert.deepEqual(director?.lanes, []);
  assert.deepEqual(
    [overviewCardAnchor(rows, row("cairn-director"), { asHead: true }), director?.descendantLanes?.map((lane) => lane.name), director?.rollup],
    [director?.anchor, ["build-lane"], { question: 0, blocked: 0, unknown: 0, working: 0, idle: 1 }],
  );
  assert.deepEqual(director?.childGroups?.map((group) => [group.head?.name, group.lanes.map((lane) => lane.name)]),
    [["v1-fleet-orch", ["build-lane"]]]);
  assert.equal(overviewCardAnchor(rows, row("build-lane")), director?.childGroups?.[0]?.anchor);
});

void test("a lane in review counts as idle, and one on a stopped feed as unknown", () => {
  assert.deepEqual(
    [laneStatus(row("in-review", { reviewPullRequest: 798 })), laneStatus(row("stopped", { reviewPullRequest: 798, feed: "dropped" }))],
    ["idle", "unknown"],
  );
});

void test("a lane waiting for a merge batch counts as idle", () => {
  assert.equal(laneStatus(row("lane", { reviewPullRequest: 42, reviewQueueWaiting: true })), "idle");
});

const agentId = (digit: number): string => `${String(digit).repeat(8)}-1111-4111-8111-111111111111`;

const groupedRows = [
  row("loose"),
  row("solo-b", { cairnAgentId: agentId(2) }),
  row("alpha-orch", { role: "orchestrator", cairnAgentId: agentId(1) }),
  row("alpha-lane", { role: "lane", parentRef: { kind: "name", node: "mac", name: "alpha-orch" } }),
  row("solo-a", { cairnAgentId: agentId(3), assignment: "blocked" }),
];

// Member order puts the idle agent ahead of the blocked one, which a status sort would reverse.
const groups: RailGroupsDocument = {
  version: 2,
  revision: 1,
  groups: [
    { id: "first", name: "Ship it", memberIds: [agentId(2), agentId(3), agentId(1), agentId(9)], expanded: false },
    { id: "away", name: "All away", memberIds: [agentId(8)], expanded: true },
  ],
};

const names = (cards: ReturnType<typeof overviewCards>) => cards.map((card) => [card.head?.name ?? null, card.lanes.map((lane) => lane.name)]);

void test("the wide page places cards in the rail's groups and order, each agent once", () => {
  const board = overviewBoard(groupedRows, groups);
  assert.deepEqual(board.groups.map((group) => [group.name, names(group.cards)]), [
    ["Ship it", [[null, ["solo-b", "solo-a"]], ["alpha-orch", ["alpha-lane"]]]],
    ["All away", []],
  ]);
  assert.deepEqual(names(board.ungrouped), [[null, ["loose"]]]);
});

void test("with no groups the wide page's cards are the same as with no document", () => {
  const empty: RailGroupsDocument = { version: 2, revision: 0, groups: [] };
  assert.deepEqual(overviewBoard(groupedRows, empty), { groups: [], ungrouped: overviewCards(groupedRows) });
});

void test("a card with no orchestrator stays itself while its agents come and go", () => {
  const identity = (cards: OverviewGroup["cards"] | undefined) => cards?.map((card) => [card.key, card.anchor]);
  const first = overviewBoard(groupedRows, groups).groups[0]?.cards;
  const changed = overviewBoard(groupedRows.filter((agent) => agent.name !== "solo-b"), groups).groups[0]?.cards;
  assert.deepEqual(identity(changed), identity(first));
  assert.equal(first?.every((card) => !`${card.key}${card.anchor}`.includes("\u0000")), true);
});

void test("each of two orchestrators with one name keeps its link when one is in a group", () => {
  const orch = (digit: number) => row("twin-orch", { id: `term-${String(digit)}`, role: "orchestrator", cairnAgentId: agentId(digit), cairnAgentIdStatus: "bound" });
  const lane = (name: string, digit: number) => row(name, { role: "lane", parentRef: { kind: "cairn", node: "mac", id: agentId(digit) } });
  const loose = orch(4);
  const grouped = orch(5);
  const rows = [loose, lane("loose-lane", 4), grouped, lane("grouped-lane", 5)];
  const document: RailGroupsDocument = { version: 2, revision: 1, groups: [{ id: "g", name: "G", memberIds: [agentId(5)], expanded: true }] };
  const anchorsById = (board: ReturnType<typeof overviewBoard>) => new Map(
    overviewCardTree([...board.groups.flatMap((group) => group.cards), ...board.ungrouped]).map((card) => [card.head?.id, card.anchor]),
  );
  const without = anchorsById(overviewBoard(rows, null));
  const withGroups = anchorsById(overviewBoard(rows, document));
  assert.equal(overviewBoard(rows, document).groups[0]?.cards[0]?.head?.id, grouped.id);
  for (const agent of [loose, grouped]) {
    const link = overviewCardAnchor(rows, agent, { asHead: true });
    assert.deepEqual([without.get(agent.id), withGroups.get(agent.id)], [link, link], agent.id);
  }
});

void test("a link names a card only when an orchestrator heads it", () => {
  assert.deepEqual(
    ["solo-a", "loose", "alpha-lane", "alpha-orch"].map((name) => overviewCardAnchor(groupedRows, groupedRows.find((agent) => agent.name === name) as AgentRow)),
    [null, null, "alpha-orch@mac", "alpha-orch@mac"],
  );
});

let overviewModule!: { FleetOverview: ComponentType<FleetOverviewProps> };
before(async () => {
  [overviewModule] = await loadWebSsrModules(["/src/features/fleet/overview/FleetOverview.tsx"]) as [typeof overviewModule];
}, { timeout: WEB_TEST_HANG_CEILING_MS });

void test("the wide page heads each group with its name and keeps a closed group's cards on screen", () => {
  const markup = renderToStaticMarkup(createElement(overviewModule.FleetOverview, {
    rows: groupedRows,
    machineFeeds: [{ machine: "mac", feed: "live", since: null }],
    railGroups: { read: { kind: "valid", document: groups }, writable: true, notSaved: false },
    fragment: "",
    onAgentSelect: () => undefined,
    onPreSessionSelect: () => undefined,
  }));
  const order = [">Ship it<", 'data-overview-lane="solo-b"', 'data-overview-lane="solo-a"', 'data-overview-head="alpha-orch"', ">All away<", 'data-overview-lane="loose"'];
  const at = order.map((part) => markup.indexOf(part));
  assert.equal(at.includes(-1), false, String(at));
  assert.deepEqual(at, at.toSorted((left, right) => left - right));
  assert.equal(markup.match(/>no orchestrator</gu)?.length, 1, "only the ungrouped card is labelled");
  assert.equal(markup.match(/aria-label="no orchestrator"/gu)?.length, 1, "a grouped card with no head is no region");
});
