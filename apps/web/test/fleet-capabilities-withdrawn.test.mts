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
