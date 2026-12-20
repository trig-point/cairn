import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentFeedStatusMessage } from "@cairn/contract";
import { reduceFleetMessage } from "../src/shared/fleet/liveMapper.ts";
import type { FleetSnapshot } from "../src/shared/fleet/model.ts";

void test("fleet mapping retains last observed settings as stale offline and replaces them with fresh samples", () => {
  const empty: FleetSnapshot = { agents: [], feeds: [], departures: [], transport: { state: "connecting", since: null, reason: null } };
  const settings: NonNullable<AgentFeedStatusMessage["fleetSettings"]> = {
    family: "models", appliedVersion: "a".repeat(64), pinned: ["MODEL_ROLE"], recordState: "present", freshness: "current",
  };
  const current = reduceFleetMessage(empty, { type: "agent.feed.status", nodeId: "machine-a", status: "feed-available", fleetSettings: settings }, "2026-10-04T12:00:00.000Z");
  assert.deepEqual(current.feeds[0]?.fleetSettings, settings);
  const offline = reduceFleetMessage(current, { type: "agent.feed.status", nodeId: "machine-a", status: "feed-unavailable" }, "2026-10-04T12:00:01.000Z");
  assert.deepEqual(offline.feeds[0]?.fleetSettings, { ...settings, freshness: "stale" });
  const reportedOffline = reduceFleetMessage(empty, { type: "agent.feed.status", nodeId: "machine-a", status: "feed-unavailable", fleetSettings: settings }, "2026-10-04T12:00:01.000Z");
  assert.deepEqual(reportedOffline.feeds[0]?.fleetSettings, { ...settings, freshness: "stale" });
  const fresh = { ...settings, appliedVersion: "b".repeat(64), pinned: [] };
  const restored = reduceFleetMessage(offline, { type: "agent.feed.status", nodeId: "machine-a", status: "feed-available", fleetSettings: fresh }, "2026-10-04T12:00:02.000Z");
  assert.deepEqual(restored.feeds[0]?.fleetSettings, fresh);
  const unsupported = reduceFleetMessage(offline, { type: "agent.feed.status", nodeId: "machine-a", status: "feed-available" }, "2026-10-04T12:00:02.000Z");
  assert.equal(unsupported.feeds[0]?.fleetSettings, undefined);
  assert.equal(JSON.stringify(restored).includes('"values"'), false);
});
