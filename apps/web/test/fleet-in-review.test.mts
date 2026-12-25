import assert from "node:assert/strict";
import test from "node:test";

import { cardStatus } from "../src/features/fleet/dashboard/dashboardModel.ts";
import { laneStatus } from "../src/features/fleet/overview/overviewModel.ts";
import type { AgentRow } from "../src/shared/fleet/model.ts";
import { statusWord } from "../src/shared/fleet/statusWord.ts";

const lane = (overrides: Partial<AgentRow> = {}) =>
  ({ feed: "live", liveness: "idle", assignment: "waiting", reviewPullRequest: 798, ...overrides }) as AgentRow;

void test("a lane at rest with an open pull request reads In review, and any busier or unread state keeps its own word", () => {
  const run = { label: "web tests", elapsedSeconds: 1 };
  assert.deepEqual(
    [lane(), lane({ assignment: "working" }), lane({ assignment: "blocked" }), lane({ activeRun: run }), lane({ feed: "dropped" })]
      .map((row) => statusWord(row).word),
    ["In review #798", "working", "blocked", "idle", "unknown"],
  );
  assert.deepEqual([laneStatus(lane()), laneStatus(lane({ feed: "dropped" }))], ["idle", "unknown"]);
  assert.deepEqual([cardStatus({ row: lane({ quietSeconds: 240 }), needsYou: null }).time, cardStatus({ row: lane({ assignment: "working", quietSeconds: 240 }), needsYou: null }).time], ["", "4m"]);
});
