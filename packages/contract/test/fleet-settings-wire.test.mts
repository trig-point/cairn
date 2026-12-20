import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConnectorFrame, parseSidecarFrame, serializeFrame, serializeHeartbeat } from "../src/fleet/uplink-wire.ts";

const version = "a".repeat(64);
const settings = { family: "models", appliedVersion: version, pinned: ["MODEL_LANE_X"], recordState: "present", freshness: "current" } as const;

void test("fleet settings survive the heartbeat parser and serializer", () => {
  const parsed = parseConnectorFrame(JSON.stringify({
    type: "connector.heartbeat", nonce: "1", sentAtMilliseconds: 1, fleetSettings: settings,
  }));
  assert.deepEqual((JSON.parse(serializeFrame(parsed)) as Record<string, unknown>).fleetSettings, settings);
  assert.deepEqual((JSON.parse(serializeHeartbeat({ nonce: "2", sentAtMilliseconds: 2, fleetSettings: settings })) as Record<string, unknown>).fleetSettings, settings);
});

void test("fleet defaults survive the heartbeat acknowledgement parser", () => {
  const defaults = { family: "models", version, values: { MODEL_LANE_X: "gpt-6-luna", EFFORT_LANE_X: "high", POOL_LANE_X: "codex-cap" } };
  const parsed = parseSidecarFrame(JSON.stringify({ type: "connector.heartbeat.ack", nonce: "1", fleetDefaults: defaults }));
  assert.deepEqual((JSON.parse(serializeFrame(parsed)) as Record<string, unknown>).fleetDefaults, defaults);
});
