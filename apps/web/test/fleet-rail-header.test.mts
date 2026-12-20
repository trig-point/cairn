import assert from "node:assert/strict";
import { createElement, type ComponentType } from "react";
import test, { before } from "node:test";

import { renderToStaticMarkup } from "react-dom/server";

import type { AgentRow, MachineFeed } from "../src/shared/fleet/model.ts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

interface FleetCountProps {
  readonly rows: readonly AgentRow[];
  readonly machineFeeds: readonly MachineFeed[];
}
let countModule!: { FleetCount: ComponentType<FleetCountProps> };

before(async function setupRailModule() {
  [ countModule] = await loadWebSsrModules([
    "/src/features/fleet/components/FleetCount.tsx",
  ]) as [ { FleetCount: ComponentType<FleetCountProps> }];
}, { timeout: WEB_TEST_HANG_CEILING_MS });

const MAC = "mac";
const JETLINER = "jetliner";
const feeds: readonly MachineFeed[] = [
  { machine: MAC, feed: "live", since: null },
  { machine: JETLINER, feed: "live", since: null },
];

function row(id: string, overrides: Partial<AgentRow> = {}): AgentRow {
  return {
    id,
    name: id,
    machine: MAC,
    parentId: null,
    sessionId: `session-${id}`,
    paneId: `pane-${id}`,
    questionId: null,
    liveness: "live",
    assignment: "waiting",
    quietSeconds: 12,
    asOf: null,
    feed: "live",
    agentKind: "claude",
    ...overrides,
  };
}

function lane(id: string, overrides: Partial<AgentRow> = {}): AgentRow {
  return row(id, { parentRef: { kind: "name", node: MAC, name: "orch" }, ...overrides });
}


interface CountReading {
  /** The sentence the app bar shows. */
  readonly shown: string;
  /** The hover title, which breaks the agents down by state. */
  readonly breakdown: string;
}

function readCount(rows: readonly AgentRow[], machineFeeds: readonly MachineFeed[]): CountReading {
  const markup = renderToStaticMarkup(createElement(countModule.FleetCount, { rows, machineFeeds }));
  const match = /<span[^>]*data-fleet-count=""[^>]*title="([^"]*)"[^>]*>(.*?)<\/span>/u.exec(markup);
  assert.ok(match !== null, `the count has no hover title: ${markup}`);
  return { breakdown: match[1] ?? "", shown: (match[2] ?? "").replace(/<!-- -->/gu, "") };
}

function countBreakdown(rows: readonly AgentRow[], machineFeeds: readonly MachineFeed[]): string {
  return readCount(rows, machineFeeds).breakdown;
}


const orchestrator = row("orch", { role: "orchestrator", model: "claude-opus-5-5", effort: "high" });

// Test contract corrected because: CAI-2577 moves the count from the rail header to the app bar, with the breakdown on hover.
void test("the app bar count's hover title counts active and idle agents, and the counts add up to the total", () => {
  const rows = [
    orchestrator,
    lane("working-1"),
    lane("working-2", { machine: JETLINER }),
    lane("idle-1", { liveness: "idle" }),
    lane("idle-question", { liveness: "idle", assignment: "question" }),
    lane("idle-blocked", { liveness: "idle", assignment: "blocked" }),
  ];
  assert.equal(countBreakdown(rows, feeds), "6 agents (3 active, 3 idle) · 2 machines");
});
