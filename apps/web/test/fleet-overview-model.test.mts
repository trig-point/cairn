import assert from "node:assert/strict";
import test from "node:test";

import {
  laneStatus,
  overviewCards,
  overviewCardAnchor,
} from "../src/features/fleet/overview/overviewModel.ts";
import { overviewStorySnapshot } from "../src/features/fleet/overview/overviewStoryFleet.ts";
import { NO_ORCHESTRATOR_LABEL } from "../src/features/fleet/rowReadings.ts";
import { needsYouItems } from "../src/shared/fleet/derive.ts";
import type { AgentRow } from "../src/shared/fleet/model.ts";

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
