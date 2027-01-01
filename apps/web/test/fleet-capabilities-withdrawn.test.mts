import assert from "node:assert/strict";
import test from "node:test";

import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";

function sourceWithFeed(actionCapabilities: readonly string[] | undefined): LiveFleetSource {
  const source = new LiveFleetSource({
    initialSnapshot: {
      agents: [],
      feeds: [{
        machine: "machine-a",
        feed: "live",
        since: null,
        ...(actionCapabilities === undefined ? {} : { actionCapabilities }),
      }],
      departures: [],
      transport: { state: "live", since: null, reason: null },
    },
    now: () => "2026-09-24T00:00:00.000Z",
    onProtocolError: () => undefined,
  });
  return source;
}

void test("a lost fleet connection withdraws the actions its machines offered", () => {
  const source = sourceWithFeed(["pane.read", "pane.keys"]);
  source.setTransportState("down", "socket closed");
  assert.deepEqual(source.snapshot().feeds[0]?.actionCapabilities, []);
});

void test("a withdrawn image offer is awaited until the machine's status answers", () => {
  const source = sourceWithFeed(undefined);
  source.receive({ type: "agent.feed.status", nodeId: "machine-a", status: "feed-available", promptAttachments: true });
  source.setTransportState("down", "socket closed");
  assert.equal(source.snapshot().feeds[0]?.promptAttachmentsAwaited, true);
  source.receive({ type: "agent.feed.status", nodeId: "machine-a", status: "feed-available" });
  assert.equal(source.snapshot().feeds[0]?.promptAttachmentsAwaited, undefined);
});

void test("a lost page connection clears a held machine reason with or without an action list", () => {
  for (const actionCapabilities of [undefined, [] as never[]]) {
    const source = sourceWithFeed(actionCapabilities);
    source.receive({ type: "agent.feed.status", nodeId: "machine-a", status: "feed-available",
      reason: "Reconnecting to machine-a.", ...(actionCapabilities === undefined ? {} : { actionCapabilities }) });
    assert.equal(source.snapshot().feeds[0]?.reason, "Reconnecting to machine-a.");
    source.setTransportState("down", "socket closed");
    assert.equal(source.snapshot().feeds[0]?.reason, undefined);
  }
});
