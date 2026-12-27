import assert from "node:assert/strict";
import { createElement, type ComponentType } from "react";
import test, { before } from "node:test";

import { renderToStaticMarkup } from "react-dom/server";

import type {
  AgentFeedStatusMessage,
  AgentGoneMessage,
  AgentSpawnedMessage,
  AgentStateMessage,
} from "@cairn/contract";

import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";
import type { FleetSnapshot } from "../src/shared/fleet/model.ts";
import type { FleetRailProps } from "../src/features/fleet/types.ts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

let railModule!: { FleetRail: ComponentType<FleetRailProps> };

before(async function setupRailModule() {
  [railModule] = await loadWebSsrModules([
    "/src/features/fleet/components/FleetRail.tsx",
  ]) as [{ FleetRail: ComponentType<FleetRailProps> }];
}, { timeout: WEB_TEST_HANG_CEILING_MS });

const jetliner = "jetliner";
const mac = "mac";
const claudeSession = "6bc22501-2b3e-4afe-8783-97b4bfa216d2";

function agentState(
  nodeId: string,
  agentId: string,
  occurrenceId: string,
  overrides: Partial<AgentStateMessage> = {},
): AgentStateMessage {
  return {
    type: "agent.state",
    nodeId,
    agentId,
    name: "unnamed agent (w1:p1)",
    sessionId: claudeSession,
    paneId: "w1:p1",
    parentAgentId: null,
    questionId: null,
    occurrenceId,
    state: "waiting",
    ...overrides,
  };
}

function agentGone(nodeId: string, agentId: string, occurrenceId: string): AgentGoneMessage {
  return {
    type: "agent.gone",
    nodeId,
    agentId,
    sessionId: claudeSession,
    paneId: "w1:p1",
    occurrenceId,
    reason: "pane-closed",
  };
}

function feedStatus(
  nodeId: string,
  status: AgentFeedStatusMessage["status"],
): AgentFeedStatusMessage {
  return status === "feed-available"
    ? { type: "agent.feed.status", nodeId, status }
    : { type: "agent.feed.status", nodeId, status, unavailable: "offline", reason: "feed connection closed" };
}

function agentSpawned(nodeId: string, agentId: string, occurrenceId: string): AgentSpawnedMessage {
  return {
    type: "agent.spawned",
    requestId: `spawn-${agentId}`,
    nodeId,
    agentId,
    name: agentId,
    sessionId: `session-${agentId}`,
    paneId: `pane-${agentId}`,
    parentAgentId: null,
    occurrenceId,
  };
}

function rowKeys(snapshot: FleetSnapshot, machine?: string): string[] {
  return snapshot.agents
    .filter((agent) => machine === undefined || agent.machine === machine)
    .map((agent) => `${agent.machine}/${agent.id}/${agent.occurrenceId ?? "none"}`);
}

function renderRail({ agents, feeds }: FleetSnapshot, expandedGroupIds?: readonly string[]): string {
  return renderToStaticMarkup(createElement(railModule.FleetRail, {
    rows: agents,
    machineFeeds: feeds,
    ...(expandedGroupIds === undefined ? {} : { expandedGroupIds }),
  }));
}

function railRowsNamed(markup: string, agentName: string): number {
  return markup.split(`data-agent-name="${agentName}"`).length - 1;
}

/** Occurrence A on terminal T1, as the page held it before jetliner's herdr restarted. */
function pageOpenBeforeRestart(): LiveFleetSource {
  const source = new LiveFleetSource({ monotonicNow: () => 0, now: () => "2026-09-29T05:16:08.546Z" });
  source.receive(agentState(jetliner, "term_65c7b0ec35c931", "2b6b5488-f064-42fe-b970-a0d9d0a22b38"));
  source.receive(feedStatus(jetliner, "feed-available"));
  source.setTransportState("live");
  return source;
}

void test("a page open across a machine's herdr restart shows one row for an agent that came back on a new terminal with the same session", () => {
  const source = pageOpenBeforeRestart();

  // The plane outage drops the page's socket while jetliner still reads live in the page; the
  // new subscription replays the machine's retained rows before its status, as the sidecar does.
  source.markTransportUnavailable();
  source.beginTransportRecovery();
  source.receive(agentState(jetliner, "term_65c9ee2b956a11", "e8ecd0b1-6954-4884-8cd2-10c6ba6bbb3a"));
  source.receive(feedStatus(jetliner, "feed-available"));
  source.setTransportState("live");

  const snapshot = source.snapshot();
  assert.deepEqual(rowKeys(snapshot), [
    "jetliner/term_65c9ee2b956a11/e8ecd0b1-6954-4884-8cd2-10c6ba6bbb3a",
  ]);
  assert.equal(railRowsNamed(renderRail(snapshot), "unnamed agent (w1:p1)"), 1);
});

void test("a machine whose feed drops and returns on a live socket shows one row for the returning agent, in either frame order", () => {
  for (const rowsBeforeStatus of [true, false]) {
    const source = pageOpenBeforeRestart();
    source.receive(feedStatus(jetliner, "feed-unavailable"));
    if (rowsBeforeStatus) {
      source.receive(agentState(jetliner, "term_new", "occurrence-new"));
      source.receive(feedStatus(jetliner, "feed-available"));
    } else {
      source.receive(feedStatus(jetliner, "feed-available"));
      source.receive(agentState(jetliner, "term_new", "occurrence-new"));
    }

    assert.deepEqual(
      rowKeys(source.snapshot()),
      ["jetliner/term_new/occurrence-new"],
      `rows before status: ${String(rowsBeforeStatus)}`,
    );
  }
});

void test("a lane that finished during a disconnect is excluded from the reconnect count", () => {
  const member = "member";
  const source = new LiveFleetSource({ monotonicNow: () => 0, now: () => "2026-09-29T12:00:00.000Z" });
  source.receive(agentState(member, "term_kept", "occurrence-kept", { sessionId: "session-kept", name: "kept" }));
  source.receive(agentState(member, "term_lost", "occurrence-lost", { sessionId: "session-lost", name: "lost",
    state: "running", parentRef: { kind: "name", node: mac, value: "on-mac" },
  }));
  source.receive(agentState(mac, "term_mac", "occurrence-mac", { sessionId: "session-mac", name: "on-mac" }));
  source.receive(feedStatus(member, "feed-available"));
  source.receive(feedStatus(mac, "feed-available"));
  source.registerPendingAgent(agentSpawned(member, "term_spawned", "occurrence-spawned"));

  const railMarkup = () => renderRail(source.snapshot(), []);
  // Test contract corrected because: CAI-7167 counts lanes by their row's word on the card's second line.
  assert.match(railMarkup(), />1 live</u);
  source.markTransportUnavailable();
  source.beginTransportRecovery();
  source.setTransportState("live");
  source.receive(agentState(member, "term_kept", "occurrence-kept", { sessionId: "session-kept", name: "kept" }));
  source.receive(agentState(mac, "term_mac", "occurrence-mac", { sessionId: "session-mac", name: "on-mac" }));
  // Test contract corrected because: CAI-7167 counts what a lane's row says, and an unconfirmed lane still reads working.
  assert.match(railMarkup(), />1 live</u);
  source.receive(feedStatus(member, "feed-available"));

  // The mac status has not arrived yet, so the member's reconciliation must leave its rows alone.
  assert.deepEqual(rowKeys(source.snapshot(), mac), ["mac/term_mac/occurrence-mac"]);
  source.receive(feedStatus(mac, "feed-available"));
  assert.doesNotMatch(railMarkup(), />1 live</u);

  assert.deepEqual(rowKeys(source.snapshot()), [
    "member/term_kept/occurrence-kept",
    "mac/term_mac/occurrence-mac",
    "member/term_spawned/occurrence-spawned",
  ]);
});

void test("an occurrence the returning feed carried and then reported gone stays gone after the status", () => {
  const source = pageOpenBeforeRestart();
  source.markTransportUnavailable();
  source.beginTransportRecovery();
  source.receive(agentState(jetliner, "term_new", "occurrence-new"));
  source.receive(agentGone(jetliner, "term_new", "occurrence-new"));
  source.receive(feedStatus(jetliner, "feed-available"));

  assert.deepEqual(rowKeys(source.snapshot()), []);
});

void test("a machine that returns unavailable on the new subscription keeps no feed rows, and its later return keeps what it carries", () => {
  const source = pageOpenBeforeRestart();
  source.markTransportUnavailable();
  source.beginTransportRecovery();
  source.receive(feedStatus(jetliner, "feed-unavailable"));
  assert.deepEqual(rowKeys(source.snapshot()), []);

  source.receive(feedStatus(jetliner, "feed-available"));
  source.receive(agentState(jetliner, "term_new", "occurrence-new"));
  assert.deepEqual(rowKeys(source.snapshot()), ["jetliner/term_new/occurrence-new"]);
});
