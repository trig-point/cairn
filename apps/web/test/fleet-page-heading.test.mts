import assert from "node:assert/strict";
import test from "node:test";

import { dashboardLines, fleetScopeText } from "../src/features/fleet/dashboard/dashboardModel.ts";
import { dashboardStorySnapshot } from "../src/features/fleet/dashboard/dashboardStoryFleet.ts";






void test("the design's fleet reads 3 orchestrators and 1 independent", () => {
  const snapshot = dashboardStorySnapshot();
  assert.equal(fleetScopeText(dashboardLines(snapshot.agents, snapshot.feeds, null)), "3 orchestrators · 1 independent");
});
