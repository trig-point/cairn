import assert from "node:assert/strict";
import { createElement, type ComponentType } from "react";
import test, { before } from "node:test";

import { renderToStaticMarkup } from "react-dom/server";

import type { AgentStateMessage } from "@cairn/contract";

import { needsYouItems } from "../src/shared/fleet/derive.ts";
import { mapAgentStateMessage } from "../src/shared/fleet/liveMapper.ts";
import type {
  AgentRow,
  FleetSnapshot,
  MachineFeed,
  NeedsYouItem,
} from "../src/shared/fleet/model.ts";
import type { NeedsYouStripProps } from "../src/shared/components/NeedsYouStrip.tsx";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";
let needsYouModule!: { NeedsYouStrip: ComponentType<NeedsYouStripProps> };

before(async function setupFleetBlockedWaitModules() {
  [ needsYouModule] = await loadWebSsrModules([
    "/src/shared/components/NeedsYouStrip.tsx",
  ]) as [
    { NeedsYouStrip: ComponentType<NeedsYouStripProps> },
  ];
}, { timeout: WEB_TEST_HANG_CEILING_MS });

const receivedAtMs = 1_700_000_000_000;
const liveFeeds: readonly MachineFeed[] = [{ machine: "orbit", feed: "live", since: null }];

function stateFrame(state: AgentStateMessage["state"]): AgentStateMessage {
  return {
    type: "agent.state",
    occurrenceId: `occurrence-${state}`,
    nodeId: "orbit",
    agentId: `lane-${state}`,
    name: `lane-${state}`,
    sessionId: `session-${state}`,
    paneId: `pane-${state}`,
    parentAgentId: null,
    questionId: state === "question" ? "question-1" : null,
    changedAt: "2026-09-23T12:00:00.000Z",
    sidecarNow: "2026-09-23T12:04:00.000Z",
    state,
  };
}

function snapshotOf(agents: readonly AgentRow[]): FleetSnapshot {
  return {
    agents: [...agents],
    feeds: [...liveFeeds],
    departures: [],
    transport: { state: "live", since: null, reason: null },
  };
}

function rowsFor(states: readonly AgentStateMessage["state"][]): AgentRow[] {
  return states.map((state) => mapAgentStateMessage(stateFrame(state), "live", receivedAtMs));
}


function renderNeedsYou(items: readonly NeedsYouItem[]): string {
  return renderToStaticMarkup(
    createElement(needsYouModule.NeedsYouStrip, { feeds: liveFeeds, items }),
  );
}

void test("a blocked frame carries the age of the question it raised", () => {
  const [row] = rowsFor(["blocked"]);

  assert.equal(row?.quietSeconds, 240);
  assert.deepEqual(row?.quietAgeReference, { baseSeconds: 240, receivedAtMs });
  assert.equal(row?.quietSecondsUnavailableReason, undefined);
});

void test("Needs You renders a blocked row's wait as a duration", () => {
  const markup = renderNeedsYou(needsYouItems(snapshotOf(rowsFor(["blocked"]))));

  assert.match(markup, /\b4m\b/u);
});
