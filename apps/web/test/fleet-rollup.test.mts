import assert from "node:assert/strict";
import test from "node:test";

import {
  groupAgents,
  rollupGroup,
  workingLanesStatus,
} from "../src/features/fleet/rollup.ts";
import { lineageLabel } from "../src/features/agent/identityText.ts";
import type { AgentRow } from "../src/features/fleet/types.ts";

/**
 * Test contract corrected because: the sidecar now stamps a machine-qualified reference on every
 * parented row, so a fixture naming only a parent id describes a row the feed cannot produce.
 */
function under(parentName: string, parentMachine = "atlas"): Pick<AgentRow, "parentId" | "parentRef"> {
  return {
    parentId: `name:${parentName}`,
    parentRef: { kind: "name", node: parentMachine, name: parentName },
  };
}

function createRow(
  id: string,
  name: string,
  overrides: Partial<AgentRow> = {},
): AgentRow {
  return {
    id,
    name,
    machine: "atlas",
    parentId: null,
    sessionId: `session-${id}`,
    paneId: `pane-${id}`,
    questionId: null,
    liveness: "live",
    assignment: "waiting",
    quietSeconds: 12,
    asOf: null,
    feed: "live",
    ...overrides,
  };
}

// Test contract corrected because: the rollup gains a named input-unknown count (CAI-2040).
void test("rollupGroup counts states and ignores stale quiet age", () => {
  const lanes = [
    createRow("question-one", "question-one", {
      liveness: "unknown",
      assignment: "question",
      quietSeconds: 90,
    }),
    createRow("question-two", "question-two", {
      liveness: "unknown",
      assignment: "question",
      quietSeconds: 3600,
    }),
    createRow("blocked-one", "blocked-one", {
      liveness: "unknown",
      assignment: "blocked",
      quietSeconds: 7200,
    }),
    createRow("stale-one", "stale-one", {
      feed: "dropped",
      quietSeconds: null,
      asOf: "14:02",
    }),
    createRow("pending-one", "pending-one", {
      liveness: "pending",
      assignment: "waiting",
      quietSeconds: null,
    }),
  ];

  assert.deepEqual(rollupGroup(lanes), {
    laneCount: 5,
    liveCount: 0,
    idleCount: 0,
    questionCount: 2,
    blockedCount: 1,
    pendingCount: 1,
    startingCount: 0,
    quietMaxSeconds: 7200,
    quietMaxCount: 1,
    staleCount: 1,
  });
});

void test("rollupGroup excludes an unreachable parent stub from counts", () => {
  const parentStub = createRow("parent-agent", "parent-agent", {
    feed: "unreachable",
    quietSeconds: null,
    asOf: "2026-09-06T12:01:00.000Z",
    isParentStub: true,
  });
  const pendingChild = createRow("child-agent", "child-agent", {
    ...under("parent-agent"),
    liveness: "pending",
    assignment: "waiting",
    feed: "unreachable",
    quietSeconds: null,
    asOf: "2026-09-06T12:01:00.000Z",
  });

  assert.deepEqual(rollupGroup([parentStub, pendingChild]), {
    laneCount: 1,
    liveCount: 0,
    idleCount: 0,
    questionCount: 0,
    blockedCount: 0,
    pendingCount: 1,
    startingCount: 0,
    quietMaxSeconds: null,
    quietMaxCount: 0,
    staleCount: 1,
  });
});

void test("groupAgents preserves orchestrator order and creates missing parent groups", () => {
  const rows = [
    createRow("second-orch", "second-orch"),
    createRow("orphan", "orphan", under("missing-orch")),
    createRow("first-orch", "first-orch"),
    createRow("second-lane", "second-lane", under("second-orch")),
    createRow("first-lane", "first-lane", under("first-orch")),
    createRow("unparented-lane", "unparented-lane"),
  ];

  const groups = groupAgents(rows);

  assert.deepEqual(
    groups.map((group) => group.orchestrator?.name ?? group.id),
    ["missing-orch (atlas)", "second-orch", "first-orch", "unparented"],
  );
  assert.deepEqual(
    groups[1]?.lanes.map((lane) => lane.id),
    ["second-lane"],
  );
  assert.deepEqual(
    groups[0]?.lanes.map((lane) => lane.id),
    ["orphan"],
  );
  assert.deepEqual(
    groups[3]?.lanes.map((lane) => lane.id),
    ["unparented-lane"],
  );
});

void test("an orchestrator role opens an empty group without a roster parent or child", () => {
  const groups = groupAgents([
    createRow("term-orch", "fable-cairn-orch", { role: "orchestrator" }),
  ]);

  assert.equal(groups.length, 1);
  assert.equal(groups[0]?.orchestrator?.id, "term-orch");
  assert.deepEqual(groups[0]?.lanes, []);
});

void test("a parented director leads a group without adding to lane counts", () => {
  const orchestrator = createRow("orch", "orch", { role: "orchestrator" });
  const director = createRow("director", "director", { role: "director", ...under("orch") });
  const lane = createRow("lane", "lane", { role: "lane", ...under("director") });
  assert.deepEqual(groupAgents([orchestrator, director, lane]).map(group =>
    [group.orchestrator?.id, group.lanes.map(row => row.id)]), [["orch", []], ["director", ["lane"]]]);
  assert.equal(rollupGroup([director, lane]).laneCount, 1);
  assert.equal(lineageLabel(director), "director");
});

void test("same-named parents on two machines produce independent groups", () => {
  const groups = groupAgents([
    createRow("first-lane", "first-lane", {
      machine: "first-machine",
      ...under("shared-parent", "first-machine"),
    }),
    createRow("second-lane", "second-lane", {
      machine: "second-machine",
      ...under("shared-parent", "second-machine"),
    }),
  ]);

  assert.equal(groups.length, 2);
  assert.notEqual(groups[0]?.id, groups[1]?.id);
  assert.deepEqual(groups.map((group) => ({
    machine: group.orchestrator?.machine,
    lanes: group.lanes.map((lane) => lane.id),
  })), [
    { machine: "first-machine", lanes: ["first-lane"] },
    { machine: "second-machine", lanes: ["second-lane"] },
  ]);
});

void test("a lane that has a child of its own stays a lane instead of opening a group", () => {
  // Red: rollup.ts:33, the parentId check dropped from the orchestrator filter, and any row
  // with children opens its own group, so the tree grows a second level.
  const rows = [
    createRow("orch", "orch"),
    createRow("lane-with-child", "lane-with-child", under("orch")),
    createRow("grandchild", "grandchild", under("lane-with-child")),
  ];

  const groups = groupAgents(rows);

  assert.deepEqual(
    groups.map((group) => group.orchestrator?.id ?? group.id),
    ["orch"],
  );
  assert.deepEqual(groups[0]?.lanes.map((lane) => lane.id), ["lane-with-child", "grandchild"]);
});

void test("an idle orchestrator counts a lane running a background shell as working", () => {
  const orchestrator = createRow("orch", "orch");
  const backgroundLane = createRow("background-lane", "background-lane", { ...under("orch"), assignment: "working", background: true });
  const workingLane = createRow("working-lane", "working-lane", { ...under("orch"), assignment: "working" });
  const idleLane = createRow("idle-lane", "idle-lane", under("orch"));

  assert.deepEqual(workingLanesStatus(orchestrator, [backgroundLane, idleLane]), {
    word: "1 lane working",
    tone: "ok",
    title: "1 lane working",
  });
  assert.equal(workingLanesStatus(orchestrator, [backgroundLane, workingLane])?.word, "2 lanes working");
  assert.equal(workingLanesStatus(orchestrator, [idleLane]), null);
  assert.equal(workingLanesStatus(orchestrator, []), null);
  // A background lane on a dropped feed is not known to be running.
  assert.equal(workingLanesStatus(orchestrator, [{ ...backgroundLane, feed: "dropped" }]), null);
});

void test("an idle orchestrator counts a lane waiting on its own run as working, and not after the run", () => {
  const orchestrator = createRow("orch", "orch");
  const lane = createRow("run-lane", "run-lane", under("orch"));
  const waiting = { ...lane, activeRun: { label: "web tests", elapsedSeconds: 60 } };

  assert.equal(workingLanesStatus(orchestrator, [waiting])?.word, "1 lane working");
  assert.equal(workingLanesStatus(orchestrator, [lane]), null);
});

void test("the director role keeps orchestrators and their lanes in separate levels", () => {
  const director = createRow("director", "cairn-director", { role: "director" });
  const orchestrator = createRow("orch", "v1-fleet-orch", { role: "orchestrator", ...under("cairn-director") });
  const firstLane = createRow("first", "first-lane", { role: "lane", ...under("v1-fleet-orch") });
  const secondLane = createRow("second", "second-lane", { role: "lane", ...under("v1-fleet-orch") });
  const summarize = (head: AgentRow) => groupAgents([head, orchestrator, firstLane, secondLane], true).map((group) => ({
    head: group.orchestrator?.name,
    lanes: group.lanes.map((lane) => lane.name),
    children: group.childGroups?.map((child) => [child.orchestrator?.name, child.lanes.map((lane) => lane.name)]),
  }));
  assert.deepEqual(summarize(director), [{
    head: "cairn-director", lanes: [], children: [["v1-fleet-orch", ["first-lane", "second-lane"]]],
  }]);
  assert.deepEqual(summarize({ ...director, role: "lane" }), [{
    head: "cairn-director", lanes: ["v1-fleet-orch", "first-lane", "second-lane"], children: undefined,
  }]);
});
