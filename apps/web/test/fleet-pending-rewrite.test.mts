import assert from "node:assert/strict";
import test from "node:test";

import { rollupGroup } from "../src/features/fleet/rollup.ts";
import { retainUnreachableAgents } from "../src/shared/fleet/pendingRows.ts";
import type { AgentRow } from "../src/shared/fleet/model.ts";

/**
 * Test contract corrected because: the sidecar now stamps a machine-qualified reference on every
 * parented row, so a fixture naming only a parent id describes a row the feed cannot produce.
 */
function under(
  parentName: string,
  parentMachine = "machine-a",
): Pick<AgentRow, "parentId" | "parentRef"> {
  return {
    parentId: `name:${parentName}`,
    parentRef: { kind: "name", node: parentMachine, name: parentName },
  };
}

function createRow(
  id: string,
  overrides: Partial<AgentRow> = {},
): AgentRow {
  return {
    id,
    name: id,
    machine: "machine-a",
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



void test("a retained parent stub reaches no rollup bucket beside a live lane", () => {
  const unreachableFeed = { machine: "machine-a", feed: "unreachable" as const, since: "14:20" };
  const namedParent = createRow("named-parent", { liveness: "live" });
  const unreachableChild = createRow("child", { liveness: "pending", ...under("named-parent") });
  const liveLane = createRow("live-lane", { machine: "machine-b", ...under("named-parent") });

  const retained = retainUnreachableAgents(
    [namedParent, unreachableChild, liveLane],
    unreachableFeed,
  );
  const stub = retained.find((agent) => agent.id === "named-parent");

  assert.equal(stub?.liveness, "unknown");
  // rollupGroup has no unknown bucket, so deepEqual asserts that the stub goes
  // uncounted: laneCount drops it and every reading count stays on the lanes.
  assert.deepEqual(rollupGroup(retained), {
    laneCount: 2,
    liveCount: 1,
    idleCount: 0,
    questionCount: 0,
    blockedCount: 0,
    pendingCount: 1,
    startingCount: 0,
    quietMaxSeconds: 12,
    quietMaxCount: 1,
    staleCount: 1,
  });
});
