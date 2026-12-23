import assert from "node:assert/strict";
import { createElement, type ComponentType } from "react";
import test, { before } from "node:test";

import { renderToStaticMarkup } from "react-dom/server";

import type { AgentFeedStatusMessage, AgentStateMessage } from "@cairn/contract";
import type { HarnessReport } from "@cairn/contract/fleet";
import { reduceFleetMessage } from "../src/shared/fleet/liveMapper.ts";
import type { FleetSnapshot, MachineFeed } from "../src/shared/fleet/model.ts";
import type { FleetRailProps } from "../src/features/fleet/types.ts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

let railModule!: { FleetRail: ComponentType<FleetRailProps> };

before(async function setupFleetMachineModules() {
  // The app's Vite config reads this when the module server starts.
  process.env.CAIRN_DOWNLOADS_HOST = "downloads";
  [railModule] = await loadWebSsrModules([
    "/src/features/fleet/components/FleetRail.tsx",
  ]) as [
    { FleetRail: ComponentType<FleetRailProps> },
  ];
}, { timeout: WEB_TEST_HANG_CEILING_MS });






const bothVersionsText = "version mismatch (connector on protocol 8, build a1b2c3d; "
  + "plane on protocol 9, build e4f5a6b)";



void test("a mismatched machine's agents leave the rail rather than showing as live", () => {
  const runningLane: AgentStateMessage = {
    type: "agent.state",
    occurrenceId: "occurrence-behind-lane",
    nodeId: "behind-host",
    agentId: "behind-lane",
    name: "behind-lane",
    sessionId: "session-behind-lane",
    paneId: "pane-behind-lane",
    parentAgentId: null,
    questionId: null,
    state: "running",
  };
  const mismatchStatus: AgentFeedStatusMessage = {
    type: "agent.feed.status",
    nodeId: "behind-host",
    status: "feed-unavailable",
    unavailable: "version-mismatch",
    reason: "connector protocol version 8 is not 9",
    versionMismatch: {
      connector: { protocolVersion: 8, build: "a1b2c3d" },
      plane: { protocolVersion: 9, build: "e4f5a6b" },
    },
  };
  let snapshot: FleetSnapshot = {
    agents: [],
    feeds: [],
    departures: [],
    transport: { state: "live", since: null, reason: null },
  };
  snapshot = reduceFleetMessage(
    snapshot,
    { type: "agent.feed.status", nodeId: "behind-host", status: "feed-available" },
    "2026-09-27T06:20:00.000Z",
  );
  snapshot = reduceFleetMessage(snapshot, runningLane, "2026-09-27T06:20:00.000Z");
  const renderRail = (): string => renderToStaticMarkup(
    createElement(railModule.FleetRail, { machineFeeds: snapshot.feeds, rows: snapshot.agents }),
  );
  assert.match(renderRail(), /behind-lane/u);

  snapshot = reduceFleetMessage(snapshot, mismatchStatus, "2026-09-27T06:30:00.000Z");
  const markup = renderRail();

  assert.doesNotMatch(markup, /behind-lane/u);
  assert.deepEqual(snapshot.agents.filter((agent) => agent.liveness === "live"), []);
  assert.equal(markup.includes(`behind-host: ${bothVersionsText}`), true, markup);
  assert.doesNotMatch(markup, /data-update-system/u, "no host build is known yet");

  const hostBuild = "a".repeat(40);
  const current = { state: "current" } as const;
  const unread = { status: "unknown", reason: "not-installed" } as const;
  const hostReport: HarnessReport = {
    cairn: { status: "read", value: { version: "0.1.0", build: hostBuild, generation: 2 } },
    claudeConfig: unread, claudeCode: unread, codex: unread, codexConfig: unread, routing: { claude: unread, codex: unread },
  };
  const host: MachineFeed = {
    machine: "the-host", isHost: true, feed: "live", since: null,
    harness: { report: hostReport, freshness: "current", drift: { cairn: current, claudeConfig: current, claudeCode: current, codex: current } },
  };
  const withHost = renderToStaticMarkup(createElement(railModule.FleetRail, { machineFeeds: [host, ...snapshot.feeds], rows: [] }));
  assert.equal(withHost.includes(`behind-host: ${bothVersionsText}`), true, "the refusal keeps its remedy");
  assert.match(withHost, /Copy Cairn update command:.*data-update-system="macos">macOS<.*data-update-system="windows">Windows<.*Download missing\? Update the host, then copy again\./u);
});
