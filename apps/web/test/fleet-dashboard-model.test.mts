import assert from "node:assert/strict";
import test from "node:test";

import {
  cardLaunch,
  cardStatus,
  dashboardLines,
  fleetScopeText,
  type CardStatus,
  type DashboardBox,
  type DashboardCard,
  type DashboardLine,
} from "../src/features/fleet/dashboard/dashboardModel.ts";
import { dashboardStorySnapshot } from "../src/features/fleet/dashboard/dashboardStoryFleet.ts";
import { needsYouItems } from "../src/shared/fleet/derive.ts";
import type { AgentRow, MachineFeed } from "../src/shared/fleet/model.ts";

// The stale reading prints a wall-clock time, so the expected text needs a fixed zone.
process.env.TZ = "UTC";

const feeds: MachineFeed[] = [
  { machine: "mac", feed: "live", since: null },
  { machine: "beehive", feed: "dropped", since: "2026-10-10T13:05:00.000Z" },
];

function agent(name: string, overrides: Partial<AgentRow> = {}): AgentRow {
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
    quietSeconds: 3,
    asOf: null,
    feed: "live",
    ...overrides,
  };
}

function orchestrator(name: string): AgentRow {
  return agent(name, { role: "orchestrator" });
}

function lane(name: string, parent: string, overrides: Partial<AgentRow> = {}): AgentRow {
  return agent(name, {
    role: "lane",
    parentId: `name:${parent}`,
    parentRef: { kind: "name", node: "mac", name: parent },
    ...overrides,
  });
}

function boxName(box: DashboardBox): string {
  return box.kind === "orchestrator" ? box.head.row.name : box.label;
}

function lineNames(lines: readonly DashboardLine[]): string[][] {
  return lines.map((line) => line.map(boxName));
}

function cardNames(box: DashboardBox | undefined): string[] {
  assert.ok(box !== undefined && box.kind !== "named");
  return box.cards.map((card) => card.row.name);
}

/** The card the board makes for one agent with no orchestrator. */
function cardFor(row: AgentRow): DashboardCard {
  const [line] = dashboardLines([row], feeds, null);
  const box = line?.[0];
  assert.ok(box?.kind === "standalone" && box.cards.length === 1);
  return box.cards[0] as DashboardCard;
}

function readingOf(row: AgentRow): CardStatus {
  return cardStatus(cardFor(row));
}

function statusOf(row: AgentRow): [string, string] {
  const status = readingOf(row);
  return [status.word, status.time];
}

void test("a waiting agent sorts first in its group, in fleet order among the waiting", () => {
  const rows = [
    orchestrator("cairn-orch"),
    lane("lane-live", "cairn-orch"),
    lane("lane-blocked", "cairn-orch", { liveness: "unknown", assignment: "blocked", quietSeconds: 60 }),
    lane("lane-idle", "cairn-orch", { liveness: "idle" }),
    lane("lane-question", "cairn-orch", {
      liveness: "unknown",
      assignment: "question",
      questionId: "question-1",
      quietSeconds: 240,
    }),
  ];
  const [line] = dashboardLines(rows, feeds, null);
  assert.deepEqual(cardNames(line?.[0]), ["lane-blocked", "lane-question", "lane-live", "lane-idle"]);
});

// Test contract corrected because: CAI-2685, the operator ruled that a card shows one status word:
// working, background, idle, question, blocked or input unknown, starting while launching, and
// unknown when its feed stopped with nothing else to say.
void test("a card shows its one status word and its age", () => {
  assert.deepEqual(statusOf(agent("asking", { liveness: "unknown", assignment: "question", questionId: "q", quietSeconds: 240 })), ["question", "4m"]);
  assert.deepEqual(statusOf(agent("stopped", { liveness: "unknown", assignment: "blocked", quietSeconds: 60 })), ["blocked", "1m"]);
  assert.deepEqual(statusOf(agent("running", { assignment: "working", quietSeconds: 3 })), ["working", "3s"]);
  assert.deepEqual(statusOf(agent("shell", { assignment: "working", background: true, quietSeconds: 3 })), ["background", "3s"]);
  assert.deepEqual(statusOf(agent("live-waiting", { quietSeconds: 3 })), ["idle", "3s"]);
  assert.deepEqual(statusOf(agent("resting", { liveness: "idle", quietSeconds: 1_260 })), ["idle", "21m"]);
  assert.deepEqual(statusOf(agent("booting", {
    sessionId: null,
    liveness: "starting",
    quietSeconds: null,
    startingSeconds: 18,
  })), ["starting", "18s"]);
  assert.deepEqual(statusOf(agent("queued", { sessionId: null, liveness: "pending", quietSeconds: null })), ["starting", ""]);
});

// Test contract corrected because: CAI-2685, the operator ruled that a row with no assignment on a
// stopped feed reads unknown in the needs-human colour, never its last liveness word.
// Test contract corrected because: CAI-7168, the operator ruled that every page uses the rail's words, so a stopped feed reads stale.
void test("a waiting card on a machine whose feed stopped reads stale, never idle, with the rail's as-of time", () => {
  const frozen = agent("frozen", { machine: "beehive", feed: "dropped", quietSeconds: null, asOf: "2026-10-10T13:05:00.000Z" });
  const unknownSince = agent("frozen-unknown", { machine: "beehive", feed: "dropped", quietSeconds: null, asOf: null });
  const status = readingOf(frozen);
  assert.deepEqual([status.word, status.tone, status.time, status.stale], ["stale", "caution", "as of 13:05", true]);
  const unknown = readingOf(unknownSince);
  assert.deepEqual([unknown.word, unknown.time, unknown.stale], ["stale", "as of time unavailable", true]);
});

void test("an operator's named group is a box of its own, ahead of the ungrouped boxes", () => {
  const cairnId = "0b5d3c2e-1f4a-4c6b-9d8e-7a6b5c4d3e2f";
  const rows = [
    agent("cairn-orch", { role: "orchestrator", cairnAgentId: cairnId }),
    lane("cairn-lane", "cairn-orch"),
    orchestrator("other-orch"),
    lane("other-lane", "other-orch"),
    lane("other-lane-2", "other-orch"),
    lane("other-lane-3", "other-orch"),
  ];
  const lines = dashboardLines(rows, feeds, {
    version: 2,
    revision: 1,
    groups: [{ id: "g-cairn", name: "cairn", memberIds: [cairnId], expanded: true }],
  });
  assert.deepEqual(lineNames(lines), [["cairn"], ["other-orch"]]);
  const named = lines[0]?.[0];
  assert.ok(named?.kind === "named");
  assert.deepEqual(named.blocks.map((block) => block.kind === "orchestrator"
    ? [block.head.row.name, ...block.cards.map((card: DashboardCard) => card.row.name)]
    : block.cards.map((card: DashboardCard) => card.row.name)), [["cairn-orch", "cairn-lane"]]);
});

void test("an empty named group still shows, so New group has a visible result", () => {
  const lines = dashboardLines([agent("scratch")], feeds, {
    version: 2,
    revision: 1,
    groups: [{ id: "g-new", name: "new work", memberIds: [], expanded: true }],
  });
  assert.deepEqual(lineNames(lines), [["new work"], ["no orchestrator"]]);
});

void test("the cards mark exactly the agents the Needs you strip lists", () => {
  const snapshot = dashboardStorySnapshot();
  const stripNames = needsYouItems(snapshot).map((item) => item.agentName).sort();
  const cards = dashboardLines(snapshot.agents, snapshot.feeds, null).flatMap((line) => line.flatMap((box) => {
    if (box.kind === "named") {
      return [];
    }
    return box.kind === "orchestrator" ? [box.head, ...box.cards] : [...box.cards];
  }));
  const waitingNames = cards.filter((card) => card.needsYou !== null).map((card) => card.row.name).sort();
  assert.deepEqual(stripNames, ["cairn-web-cai-2565", "cairn-web-cai-2567"]);
  assert.deepEqual(waitingNames, stripNames);
});

void test("the dashboard nests lanes under the director's orchestrator", () => {
  const lines = dashboardLines([
    agent("cairn-director", { role: "director" }),
    agent("v1-fleet-orch", { role: "orchestrator", parentRef: { kind: "name", node: "mac", name: "cairn-director" } }),
    agent("build-lane", { role: "lane", parentRef: { kind: "name", node: "mac", name: "v1-fleet-orch" } }),
  ], feeds, null);
  const boxes = lines.flat();
  assert.deepEqual(boxes.map(boxName), ["cairn-director"]);
  const director = boxes[0];
  assert.ok(director?.kind === "orchestrator");
  assert.deepEqual(director.cards, []);
  assert.deepEqual(
    [director.descendantLanes?.map((lane) => lane.row.name), fleetScopeText(lines)],
    [["build-lane"], "1 director · 1 orchestrator"],
  );
  assert.deepEqual(director.childGroups?.map((group) => [group.head.row.name, cardNames(group)]),
    [["v1-fleet-orch", ["build-lane"]]]);
});

void test("a card in review leaves out its age, and keeps it once the lane works", () => {
  const time = (overrides: Partial<AgentRow>) =>
    cardStatus({ row: agent("lane", { reviewPullRequest: 798, quietSeconds: 240, ...overrides }), needsYou: null }).time;
  assert.deepEqual([time({ assignment: "waiting" }), time({ assignment: "working" })], ["", "4m"]);
});

void test("a card waiting for a merge batch leaves out its age", () => {
  const row = agent("lane", { reviewPullRequest: 42, reviewQueueWaiting: true, quietSeconds: 240, assignment: "waiting" });
  const status = cardStatus({ row, needsYou: null });
  assert.deepEqual([status.word, status.time], ["waiting for batch", ""]);
});

void test("an idle group head keeps its age when its lane has a pull request", () => {
  const row = agent("lead", { role: "lane", reviewPullRequest: 42, quietSeconds: 240, assignment: "waiting" });
  const child = lane("child", "lead", { liveness: "idle" });
  const answers = [row, { ...row, reviewQueueWaiting: true as const }].map((head) => {
    const group = dashboardLines([head, child], feeds, null)[0]?.[0];
    assert.ok(group?.kind === "orchestrator");
    const status = cardStatus(group.head, group.descendantLanes.map((item) => item.row));
    return [status.word, status.time];
  });
  assert.deepEqual(answers, [["idle", "4m"], ["idle", "4m"]]);
});

void test("a card's hover text names the last answer when its values come from it", () => {
  const row = agent("lane", { model: "claude-opus-5-5", effort: "low", harness: "claude", launchSource: "requested",
    modelSource: "live", effortSource: "live" });
  assert.equal(cardLaunch(cardFor(row))?.title, "claude \u00b7 claude-opus-5-5 \u00b7 low (from the last answer)");
});
