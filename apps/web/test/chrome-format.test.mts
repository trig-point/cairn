import assert from "node:assert/strict";
import test from "node:test";

import type { MachineFeed } from "../src/shared/fleet/model.ts";
import { CONNECTOR_RESTART_COMMAND } from "@cairn/contract/config-values";
import {
  connectorRestartInstruction,
  formatAsOf,
  machineRemedyInstruction,
  needsYouSummary,
} from "../src/shared/chromeFormat.ts";

const liveFeed: MachineFeed = {
  machine: "atlas",
  feed: "live",
  since: null,
};

const droppedFeed: MachineFeed = {
  machine: "foundry",
  feed: "dropped",
  since: "2026-09-02T20:41:00.000Z",
};




void test("unreachable notices name the restart command and the machine that needs it", () => {
  const machines = ["quarry", "foundry"];
  assert.deepEqual(
    machines.map(connectorRestartInstruction),
    machines.map((machine) => `Run "${CONNECTOR_RESTART_COMMAND}" on ${machine} to restart its connector.`),
  );
  assert.equal(
    needsYouSummary([], [{ machine: "quarry", feed: "unreachable", since: "2026-09-26T21:11:00Z" }]),
    `nothing needs you · quarry unreachable since ${formatAsOf("2026-09-26T21:11:00Z").replace(/^as of /u, "")}; ${connectorRestartInstruction("quarry")}`,
  );
});

function mismatchFeed(connectorVersion: number, planeVersion: number, connectorBuild: string): MachineFeed {
  return {
    machine: "behind-host",
    feed: "unreachable",
    since: "2026-09-27T06:30:00.000Z",
    unavailable: "version-mismatch",
    versionMismatch: {
      connector: { protocolVersion: connectorVersion, build: connectorBuild },
      plane: { protocolVersion: planeVersion, build: "e4f5a6b" },
    },
  };
}

void test("the needs-you strip names both versions and the side to upgrade for a mismatch", () => {
  const summary = needsYouSummary([], [mismatchFeed(8, 9, "a1b2c3d")]);

  assert.match(
    summary,
    /^nothing needs you · behind-host version mismatch \(connector on protocol 8, build a1b2c3d; plane on protocol 9, build e4f5a6b\) since \d{2}:\d{2}; Upgrade the connector on behind-host; it is behind the plane\.$/u,
  );
});

void test("an unreachable machine keeps the restart instruction and a revoked one gets none", () => {
  const unreachableFeed: MachineFeed = { machine: "dark-host", feed: "unreachable", since: null };

  assert.equal(machineRemedyInstruction(unreachableFeed), connectorRestartInstruction("dark-host"));
  assert.equal(machineRemedyInstruction({ ...unreachableFeed, unavailable: "revoked" }), null);
  assert.equal(machineRemedyInstruction(liveFeed), null);
  assert.equal(machineRemedyInstruction(droppedFeed), null);
});
