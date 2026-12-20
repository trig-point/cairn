import assert from "node:assert/strict";
import { createElement, type ComponentType } from "react";
import test, { before } from "node:test";

import { renderToStaticMarkup } from "react-dom/server";

import { killTargetForAgent } from "../src/app/pages/agentSend.ts";
import { selectAgent } from "../src/shared/fleet/derive.ts";
import type { AgentRow, FleetSnapshot } from "../src/shared/fleet/model.ts";
import {
  agentRouteSearch,
  selectionForRow,
  selectionFromRoute,
  validateAgentRouteSearch,
  type AgentSelection,
} from "../src/shared/fleet/selection.ts";
import type { FleetRailProps } from "../src/features/fleet/types.ts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

let railModule!: { FleetRail: ComponentType<FleetRailProps> };

before(async function setupRailModule() {
  [railModule] = await loadWebSsrModules([
    "/src/features/fleet/components/FleetRail.tsx",
  ]) as [{ FleetRail: ComponentType<FleetRailProps> }];
}, { timeout: WEB_TEST_HANG_CEILING_MS });

const sharedSession = "6bc22501-2b3e-4afe-8783-97b4bfa216d2";

function row(machine: string, id: string, occurrenceId: string | undefined): AgentRow & { sessionId: string } {
  return {
    id,
    name: `${machine} ${id}`,
    machine,
    parentId: null,
    sessionId: sharedSession,
    paneId: "w1:p1",
    questionId: null,
    liveness: "idle",
    assignment: "waiting",
    quietSeconds: 60,
    asOf: null,
    feed: "live",
    ...(occurrenceId === undefined ? {} : { occurrenceId }),
  };
}

const olderLaunch = row("jetliner", "term_old", "occurrence-old");
const newerLaunch = row("jetliner", "term_new", "occurrence-new");
const otherMachine = row("mac", "term_new", "occurrence-mac");

function snapshotOf(agents: readonly AgentRow[]): FleetSnapshot {
  return {
    agents: [...agents],
    feeds: [
      { machine: "jetliner", feed: "live", since: null },
      { machine: "mac", feed: "live", since: null },
    ],
    departures: [],
    transport: { state: "live", since: null, reason: null },
  };
}

function selectedAgentIds(agents: readonly AgentRow[], selection: AgentSelection | null): string[] {
  const markup = renderToStaticMarkup(createElement(railModule.FleetRail, {
    rows: agents,
    machineFeeds: snapshotOf(agents).feeds,
    selection,
  }));
  const buttons = markup.match(/<button[^>]*>/g) ?? [];
  return buttons
    .filter((button) => button.includes('aria-current="true"'))
    .map((button) => /data-agent-name="([^"]+)"/.exec(button)?.[1] ?? "unnamed");
}

/** The route a rail click writes, read back the way the agent page reads it. */
function throughTheRoute(selection: AgentSelection): AgentSelection {
  const search = validateAgentRouteSearch({ ...agentRouteSearch(selection, "terminal") });
  return selectionFromRoute(selection.sessionId, search);
}

void test("two occurrences sharing a session select independently in the rail", () => {
  const agents = [olderLaunch, newerLaunch, otherMachine];
  assert.deepEqual(selectedAgentIds(agents, selectionForRow(newerLaunch)), ["jetliner term_new"]);
  assert.deepEqual(selectedAgentIds(agents, selectionForRow(olderLaunch)), ["jetliner term_old"]);
  assert.deepEqual(selectedAgentIds(agents, selectionForRow(otherMachine)), ["mac term_new"]);
  assert.deepEqual(selectedAgentIds(agents, null), []);
});

void test("the page and its actions address only the selected occurrence", () => {
  const snapshot = snapshotOf([olderLaunch, newerLaunch, otherMachine]);
  for (const picked of [olderLaunch, newerLaunch, otherMachine]) {
    const selectedAgent = selectAgent(snapshot, throughTheRoute(selectionForRow(picked)));
    assert.ok(selectedAgent !== null, `no row selected for ${picked.name}`);
    assert.equal(selectedAgent.machine, picked.machine);
    assert.equal(selectedAgent.occurrenceId, picked.occurrenceId);
    assert.deepEqual(killTargetForAgent(selectedAgent), {
      nodeId: picked.machine,
      sessionId: sharedSession,
      agentId: picked.id,
      occurrenceId: picked.occurrenceId,
      paneId: "w1:p1",
    });
  }
});

void test("a link naming only the session still opens the first row that holds it", () => {
  const snapshot = snapshotOf([olderLaunch, newerLaunch]);
  assert.equal(selectAgent(snapshot, sharedSession)?.occurrenceId, "occurrence-old");
});
