import assert from "node:assert/strict";
import test from "node:test";
import { parseRawFeedEvent } from "../src/fleet.ts";
const agent = { terminal_id: "terminal", agent_status: "working", pane_id: "pane", workspace_id: "workspace", agent: "claude" };

void test("wire parsers retain machine revisions and reject malformed or oversized command metadata", async () => {
  const { parseConnectorFrame } = await import("../src/fleet.ts");
  const { parseServerMessage } = await import("../src/index.ts");
  const report = { revision: "a".repeat(64), claude: [{ name: "/watch", description: "Watch" }], codex: [], muse: [] };
  const heartbeat = { type: "connector.heartbeat", nonce: "nonce", sentAtMilliseconds: 1, slashCommands: report };
  assert.deepEqual(parseConnectorFrame(JSON.stringify(heartbeat)), heartbeat);
  const status = {
    type: "agent.feed.status",
    status: "feed-available",
    slashCommands: report,
  };
  assert.deepEqual(parseServerMessage(status), status);
  for (const invalid of [
    [{ name: "/bad name", description: "" }],
    [{ name: "/good", description: "a".repeat(241) }],
    [{ name: "/good", description: "multiple\nlines" }],
    Array.from({ length: 501 }, () => ({ name: "/good", description: "" })),
  ]) {
    assert.throws(() => parseRawFeedEvent({ event: "agent.list", agents: [{ ...agent, slash_commands: invalid }] }));
    assert.throws(() => parseConnectorFrame(JSON.stringify({ ...heartbeat, slashCommands: { ...report, claude: invalid } })));
  }
});
