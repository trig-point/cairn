import assert from "node:assert/strict";
import test from "node:test";

import { parseServerMessage } from "../src/index.ts";

function feedStatus(fields: Record<string, unknown>): Record<string, unknown> {
  return { type: "agent.feed.status", status: "feed-available", nodeId: "mac", ...fields };
}

void test("a feed status carries each route state and the key baseline with its age", () => {
  const message = feedStatus({
    launchRoutes: {
      claude: { route: "configured", label: "teamclaude pool" },
      codex: { route: "unusable", reason: "bad-provider-name" },
    },
    launchEnvironment: { anthropicApiKey: { status: "present" }, observedAgeMilliseconds: 120_000 },
  });
  assert.deepEqual(parseServerMessage(message), message);
  const noRoute = feedStatus({
    launchRoutes: { claude: { route: "none" } },
    launchEnvironment: { anthropicApiKey: { status: "could-not-check", reason: "probe-pending" } },
  });
  assert.deepEqual(parseServerMessage(noRoute), noRoute);
});
