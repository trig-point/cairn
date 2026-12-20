import assert from "node:assert/strict";
import test from "node:test";
import { parseConnectorFrame } from "../src/fleet/uplink-wire.ts";
import { wireMessageTable } from "../src/message-table.ts";
import { agentFeedStatusSchema } from "../src/generated/index.ts";

const olderSample = {
  kind: "sample",
  sample: {
    version: 1, nodeId: "node-a", jobId: "123e4567-e89b-42d3-a456-426614174000", freshness: "current",
    sampledAt: "2026-10-02T12:00:01.000Z", updatedAt: "2026-10-02T12:00:00.000Z", intervalSeconds: 300, streak: 0,
    lastAttempt: null, lastSuccess: null, activeAttempt: null, episode: null, deliveryProblem: null,
  },
} as const;

void test("an older connector's heartbeat sync status is named and dropped, and the rest of the heartbeat stands", () => {
  for (const corpusSync of [olderSample, { kind: "unavailable", reason: "missing" }]) {
    const dropped: string[] = [];
    const frame = parseConnectorFrame(JSON.stringify({
      type: "connector.heartbeat", nonce: "1", sentAtMilliseconds: 4, agentCliPresence: { claude: "present" }, corpusSync,
    }), { onLaunchStatusDropped: (fields) => dropped.push(...fields) });
    assert.deepEqual(frame, { type: "connector.heartbeat", nonce: "1", sentAtMilliseconds: 4, agentCliPresence: { claude: "present" } });
    assert.deepEqual(dropped, ["corpusSync: retired field ignored"]);
  }
  const dropped: string[] = [];
  parseConnectorFrame(JSON.stringify({ type: "connector.heartbeat", nonce: "2", sentAtMilliseconds: 5 }), { onLaunchStatusDropped: (fields) => dropped.push(...fields) });
  assert.deepEqual(dropped, []);
});

void test("the feed status message has no sync field, and a page drops one an older sidecar still sends", () => {
  assert.equal(Object.hasOwn(wireMessageTable["agent.feed.status"].fields, "corpusSync"), false);
  const status = { type: "agent.feed.status", status: "feed-available", actionCapabilities: [] };
  assert.deepEqual(agentFeedStatusSchema.parse({ ...status, corpusSync: olderSample }), status);
});
