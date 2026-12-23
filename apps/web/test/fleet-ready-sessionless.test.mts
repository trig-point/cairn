import assert from "node:assert/strict";
import { createElement, type ComponentType } from "react";
import test, { before } from "node:test";

import { renderToStaticMarkup } from "react-dom/server";

import type { AgentStateMessage } from "@cairn/contract";

import { mapAgentStateMessage } from "../src/shared/fleet/liveMapper.ts";
import type { AgentRow, MachineFeed } from "../src/shared/fleet/model.ts";
import { rollupGroup } from "../src/features/fleet/rollup.ts";
import { isStartingAgentStuck } from "../src/features/fleet/startingAge.ts";
import { railRowTitle } from "../src/features/fleet/components/railRowTitle.ts";
import type { FleetRailProps } from "../src/features/fleet/types.ts";
import type { AgentSurfaceProps } from "../src/features/agent/components/AgentSurface.tsx";
import { railWidthBounds } from "../src/shared/railWidth.ts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

// Test contract corrected because: blocked and question are labelled as screen inferences (CAI-2040).

let railModule!: { FleetRail: ComponentType<FleetRailProps> };
let surfaceModule!: { AgentSurface: ComponentType<AgentSurfaceProps> };
let surfaceStories!: { LiveNoQuestion: { args: AgentSurfaceProps } };

before(async function setupReadySessionlessModules() {
  [railModule, surfaceModule, surfaceStories] = await loadWebSsrModules([
    "/src/features/fleet/components/FleetRail.tsx",
    "/src/features/agent/components/AgentSurface.tsx",
    "/src/features/agent/components/AgentSurface.stories.tsx",
  ]) as [
    { FleetRail: ComponentType<FleetRailProps> },
    { AgentSurface: ComponentType<AgentSurfaceProps> },
    { LiveNoQuestion: { args: AgentSurfaceProps } },
  ];
}, { timeout: WEB_TEST_HANG_CEILING_MS });

const receivedAtMs = 1_700_000_000_000;
const sidecarNow = "2026-09-30T12:10:00.000Z";
const liveFeeds: readonly MachineFeed[] = [{ machine: "orbit", feed: "live", since: null }];

/** A frame changed `ageSeconds` before the sidecar's clock, so the row's age is fixed by the frame. */
function frame(ageSeconds: number, overrides: Partial<AgentStateMessage>): AgentStateMessage {
  return {
    type: "agent.state",
    nodeId: "orbit",
    agentId: "term-codex",
    name: "codex-lane",
    sessionId: null,
    paneId: "w1:p1",
    parentAgentId: null,
    questionId: null,
    occurrenceId: "occurrence-codex",
    agentKind: "codex",
    changedAt: new Date(Date.parse(sidecarNow) - ageSeconds * 1000).toISOString(),
    sidecarNow,
    state: "starting",
    ...overrides,
  };
}

interface Reading {
  readonly chip: string;
  readonly activity: string;
  readonly narrowMarker: string | null;
  readonly title: string | undefined;
  readonly rollup: { readonly starting: number; readonly idle: number; readonly live: number };
  readonly header: string;
  readonly headerNote: string;
  readonly stuck: boolean;
}

interface Combination {
  readonly name: string;
  readonly herdr: string;
  readonly frame: AgentStateMessage;
  readonly expected: Reading;
}

// Each herdr combination is written out by hand from the ruled mapping, never derived from code.
// launch_pending and agent_status never reach the web for a sessionless agent; interactive_ready
// arrives as inputReady and the sidecar's done latch as hasWorked.
const combinations: readonly Combination[] = [
  {
    name: "a Codex still launching reads starting",
    herdr: "launch_pending true, agent_status unknown, interactive_ready absent, no session",
    frame: frame(4, {}),
    expected: {
      chip: "starting",
      activity: "starting for 4s",
      narrowMarker: "starting",
      title: "starting, no session yet",
      rollup: { starting: 1, idle: 0, live: 0 },
      header: "starting",
      headerNote: "idle time unavailable",
      stuck: false,
    },
  },
  {
    name: "a sessionless agent that herdr never marks ready keeps its starting reading, and turns stuck",
    herdr: "launch_pending true for three minutes, interactive_ready absent, no session",
    frame: frame(180, {}),
    expected: {
      chip: "starting",
      activity: "starting for 3m",
      narrowMarker: "starting",
      title: "starting, no session yet",
      rollup: { starting: 1, idle: 0, live: 0 },
      header: "starting",
      headerNote: "idle time unavailable",
      stuck: true,
    },
  },
  {
    name: "a sessionless agent herdr reports not ready keeps its starting reading",
    herdr: "agent_status idle, interactive_ready false, no session",
    frame: frame(4, { inputReady: false }),
    expected: {
      chip: "starting",
      activity: "starting for 4s",
      narrowMarker: "starting",
      title: "starting, no session yet",
      rollup: { starting: 1, idle: 0, live: 0 },
      header: "starting",
      headerNote: "idle time unavailable",
      stuck: false,
    },
  },
  {
    name: "a Codex up at its prompt with no session reads idle, not starting",
    herdr: "agent_status idle, interactive_ready true, no session, never done",
    frame: frame(300, { inputReady: true }),
    expected: {
      chip: "idle",
      activity: "no session yet",
      narrowMarker: null,
      title: "idle, no session yet",
      rollup: { starting: 0, idle: 1, live: 0 },
      header: "idle",
      headerNote: "no session yet",
      stuck: false,
    },
  },
  {
    // Test contract corrected because: CAI-2685, a row shows one word, and the done latch proves a past
    // turn, not rest, so the word is running; the group counts the agent live, as its row reads.
    name: "a sessionless agent that has run a turn and is back at its prompt reads running, not idle",
    herdr: "agent_status done then idle, interactive_ready true, no session",
    frame: frame(300, { inputReady: true, hasWorked: true }),
    expected: {
      chip: "running",
      activity: "no session",
      narrowMarker: null,
      title: "starting, no session yet",
      rollup: { starting: 0, idle: 0, live: 1 },
      header: "running",
      headerNote: "idle time unavailable",
      stuck: false,
    },
  },
  {
    // A second turn after done leaves the frame unchanged: starting, ready, worked. The row cannot
    // tell it from rest, so it must not read idle.
    name: "a sessionless agent that starts another turn after done reads running, not idle",
    herdr: "agent_status done then working, interactive_ready true, no session",
    frame: frame(5, { inputReady: true, hasWorked: true }),
    expected: {
      chip: "running",
      activity: "no session",
      narrowMarker: null,
      title: "starting, no session yet",
      rollup: { starting: 0, idle: 0, live: 1 },
      header: "running",
      headerNote: "idle time unavailable",
      stuck: false,
    },
  },
  {
    name: "an agent that gains a session reads its session state",
    herdr: "agent_status idle, interactive_ready true, session present",
    frame: frame(60, { sessionId: "session-codex", state: "waiting", inputReady: true }),
    expected: {
      chip: "idle",
      activity: "1m",
      narrowMarker: null,
      title: undefined,
      rollup: { starting: 0, idle: 1, live: 0 },
      header: "idle",
      headerNote: "1m",
      stuck: false,
    },
  },
  {
    name: "a blocked agent with a session keeps its blocked reading",
    herdr: "agent_status blocked, session present",
    frame: frame(60, { sessionId: "session-codex", state: "blocked" }),
    expected: {
      // Test contract corrected because: CAI-2685, the operator ruled that a row shows its one word, not a hidden liveness.
      chip: "blocked",
      activity: "1m",
      narrowMarker: null,
      title: undefined,
      rollup: { starting: 0, idle: 0, live: 0 },
      header: "blocked",
      headerNote: "1m",
      stuck: false,
    },
  },
];

function rowFor(combination: Combination): AgentRow {
  return mapAgentStateMessage(combination.frame, "live", receivedAtMs);
}


function renderRail(row: AgentRow, railWidth?: number): string {
  return renderToStaticMarkup(createElement(railModule.FleetRail, {
    machineFeeds: liveFeeds,
    rows: [row],
    ...(railWidth === undefined ? {} : { railWidth }),
  }));
}

function wideReading(row: AgentRow): { chip: string; activity: string } {
  const markup = renderRail(row);
  const status = /<span class="fleet-rail__row-status">(.*?)<\/span><\/span>|<span class="fleet-rail__row-status">(.*)$/su.exec(markup);
  const chip = /class="state status--[\w-]+"[^>]*>(\w+)<|fleet-rail__hidden-text--status">(\w+)</u.exec(markup);
  const activity = /<span class="num quieter">([^<]*)<\/span>/u.exec(markup);
  assert.ok(status !== null, "the rail rendered no row status");
  return {
    chip: chip?.[1] ?? chip?.[2] ?? "",
    activity: activity?.[1] ?? "",
  };
}

function narrowMarkerText(row: AgentRow): string | null {
  const markup = renderRail(row, railWidthBounds.minimum);
  assert.ok(markup.includes("fleet-rail__row-status"), "the narrow rail rendered no row status");
  return /<span class="tag tag--\w+"[^>]*>([^<]*)<\/span>/u.exec(markup)?.[1] ?? null;
}

function rollupOf(row: AgentRow): { starting: number; idle: number; live: number } {
  const rollup = rollupGroup([row]);
  return { starting: rollup.startingCount, idle: rollup.idleCount, live: rollup.liveCount };
}

function headerReading(row: AgentRow): { header: string; note: string } {
  const base = surfaceStories.LiveNoQuestion.args;
  const markup = renderToStaticMarkup(createElement(surfaceModule.AgentSurface, { ...base, agent: row }));
  const header = /<header[^>]*data-walk="agent-identity"[^>]*>(.*?)<\/header>/su.exec(markup)?.[1] ?? "";
  assert.ok(header.length > 0, "the surface rendered no identity header");
  // Test contract corrected because: CAI-2685, the agent page header shows the row's one status word.
  const badge = /data-agent-status="(\w+)"/u.exec(header)?.[1] ?? "";
  const note = /<span [^>]*data-agent-feed="live"[^>]*>([^<]*)<\/span>/u.exec(header)?.[1] ?? "";
  return { header: badge, note };
}

// Test contract corrected because: the per-orchestrator overview was replaced by the fleet-wide overview (CAI-2724); its last-output copy went with it.
for (const combination of combinations) {
  void test(`${combination.name} (${combination.herdr})`, () => {
    const row = rowFor(combination);
    const wide = wideReading(row);
    const header = headerReading(row);
    const actual: Reading = {
      chip: wide.chip,
      activity: wide.activity,
      narrowMarker: narrowMarkerText(row),
      title: railRowTitle(row),
      rollup: rollupOf(row),
      header: header.header,
      headerNote: header.note,
      stuck: isStartingAgentStuck(row),
    };

    assert.deepEqual(actual, combination.expected);
  });
}

void test("a starting agent on a stopped feed shows the stale tag beside its unknown dot, not starting", () => {
  const stale = { ...rowFor(combinations[0]!), feed: "dropped" } satisfies AgentRow;
  const markup = renderRail(stale, railWidthBounds.minimum);

  const rowStatus = /<span class="fleet-rail__row-status">(.*?)<\/span><\/span>/su.exec(markup)?.[1] ?? "";

  assert.match(rowStatus, /fleet-rail__state-dot status--needs-human/u);
  assert.deepEqual([...rowStatus.matchAll(/class="tag tag--(\w+)"/gu)].map((match) => match[1]), ["stale"]);
});

void test("a resting lane waiting on a live run reads waiting on run with its label and elapsed time, and idle without one", () => {
  const run = { label: "web tests", startedAt: new Date(Date.parse(sidecarNow) - 720_000).toISOString() };
  const resting = (overrides: Partial<AgentStateMessage>) => renderRail(mapAgentStateMessage(
    frame(300, { sessionId: "session-codex", inputReady: true, state: "waiting", ...overrides }), "live", receivedAtMs));
  const rowStatus = (markup: string) => /<span class="fleet-rail__row-status">(.*?)<\/span><\/span>/su.exec(markup)?.[1] ?? "";

  const waiting = rowStatus(resting({ activeRun: run }));
  assert.match(waiting, /title="waiting on run: web tests, 12m">waiting on run<\/span> · <span class="num quieter">web tests, 12m/u);
  assert.match(rowStatus(resting({})), />idle<\/span>/u);
});

void test("the rail marks a stuck starting agent without saying it has no terminal", () => {
  const markup = renderRail(mapAgentStateMessage(frame(300, {}), "live", receivedAtMs));
  assert.match(markup, /class="fleet-rail__stuck-copy">Stuck starting</);
  assert.doesNotMatch(markup, /No terminal for this agent/);
});
