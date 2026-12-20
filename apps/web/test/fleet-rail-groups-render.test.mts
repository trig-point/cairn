import { directorForLegacyPeer, groupFleetAgents } from "@cairn/contract";

import assert from "node:assert/strict";
import { createElement, type ComponentType } from "react";
import test, { before } from "node:test";

import { renderToStaticMarkup } from "react-dom/server";

import type { RailGroup } from "../src/features/fleet/railGroups.ts";
import type { RailGroupsRead } from "../src/features/fleet/state/railGroupsStore.ts";
import type { RailGroupsControls } from "../src/features/fleet/state/useRailGroups.ts";
import type { FleetRailProps } from "../src/features/fleet/types.ts";
import type { AgentRow, MachineFeed } from "../src/shared/fleet/model.ts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

const ceiling = { timeout: WEB_TEST_HANG_CEILING_MS };
let railModule!: { FleetRail: ComponentType<FleetRailProps> };

before(async function setupRailModule() {
  [railModule] = await loadWebSsrModules([
    "/src/features/fleet/components/FleetRail.tsx",
  ]) as [{ FleetRail: ComponentType<FleetRailProps> }];
}, ceiling);

function agent(id: string, name: string, overrides: Partial<AgentRow> = {}): AgentRow {
  return {
    id,
    name,
    agentName: name,
    machine: "mac",
    parentId: null,
    sessionId: `session-${id}`,
    paneId: `pane-${id}`,
    questionId: null,
    liveness: "live",
    assignment: "waiting",
    quietSeconds: 3,
    asOf: null,
    feed: "live",
    ...overrides,
  };
}

const feeds: MachineFeed[] = [{ machine: "mac", feed: "live", since: null }];

function controls(read: RailGroupsRead, overrides: Partial<RailGroupsControls["snapshot"]> = {}): RailGroupsControls {
  return {
    snapshot: { read, writable: true, notSaved: false, ...overrides },
    apply: () => undefined,
  };
}

function withGroups(groups: readonly RailGroup[]): RailGroupsControls {
  return controls({ kind: "valid", document: { version: 2, revision: 1, groups } });
}

function render(rows: readonly AgentRow[], railGroups?: RailGroupsControls, props: Partial<FleetRailProps> = {}): string {
  return renderToStaticMarkup(createElement(railModule.FleetRail, {
    ...props,
    rows,
    machineFeeds: feeds,
    ...(railGroups === undefined ? {} : { railGroups }),
  }));
}

function sectionMarkup(markup: string, groupId: string): string {
  const start = markup.indexOf(`data-rail-group="${groupId}"`);
  assert.notEqual(start, -1, `${groupId} renders`);
  return markup.slice(start, markup.indexOf("</section>", start));
}

const flakeId = "3e8a6f51-4c7d-4f9e-b1a2-ad9e8f7a6152";
const fleet = [
  agent("term_1", "claude-cairn-orch", { role: "orchestrator" }),
  agent("term_6", "test-flake-ts", { assignment: "question", liveness: "unknown", cairnAgentId: flakeId }),
  agent("term_7", "scratch"),
];

void test("a collapsed group shows its count and a Needs You badge, and hides its rows", ceiling, () => {
  const unknownId = "12f1ecc8-391a-4334-86ca-bdd60fd78eb7";
  const unknown = agent("term_unknown", "unreadable", {
    assignment: "unknown", inputUnknownReason: "prompt-unrecognized", cairnAgentId: unknownId,
  });
  const markup = render([...fleet, unknown], withGroups([
    { id: "g-cg", name: "acme web", memberIds: [flakeId, unknownId], expanded: false },
  ]));
  const section = sectionMarkup(markup, "g-cg");
  assert.match(section, /aria-expanded="false"/);
  assert.match(section, /2 agents</);
  assert.match(section, /data-rail-group-needs-you="1"[^>]*>1 needs you</);
  assert.doesNotMatch(section, /data-agent-name="test-flake-ts"/);
  assert.equal(markup.match(/data-agent-name="test-flake-ts"/gu)?.length ?? 0, 0);
});

void test("a member not in the roster renders nothing and stays in the document, and an empty group still renders", ceiling, () => {
  const absentId = "4f9b7a62-5d8e-4a0f-82b3-be0f9a8b7263";
  const railGroups = withGroups([
    { id: "g-gone", name: "paused work", memberIds: [absentId], expanded: true },
    { id: "g-empty", name: "cairn", memberIds: [], expanded: true },
  ]);
  const markup = render(fleet, railGroups);
  const gone = sectionMarkup(markup, "g-gone");
  assert.match(gone, />paused work</);
  assert.doesNotMatch(gone, /data-agent-name=/);
  assert.match(sectionMarkup(markup, "g-empty"), />cairn</);
  assert.equal(markup.match(/data-agent-name="(claude-cairn-orch|test-flake-ts|scratch)"/gu)?.length, 3, "every live row still renders once");
  const read = railGroups.snapshot.read;
  assert.deepEqual(read.kind === "valid" ? read.document.groups[0]?.memberIds : undefined, [absentId]);
});

const director = agent("director", "release-director", { role: "director" });
const orchestrator = agent("orchestrator", "web-orch", { role: "orchestrator" });
const linkedOrchestrator = { ...orchestrator, parentRef: { kind: "name", node: "mac", name: director.name } } as const;
const lane = agent("lane", "web-lane", { parentRef: { kind: "name", node: "mac", name: orchestrator.name } });

void test("the rail shows working lane counts only while the orchestrator is collapsed", ceiling, () => {
  const rows: AgentRow[] = [
    { ...orchestrator, agentKind: "claude", livePermissionMode: "bypass" },
    { ...lane, assignment: "working" },
  ];
  const collapsed = render(rows, undefined, { expandedGroupIds: [] });
  const expanded = render(rows);

  assert.match(collapsed, />1 lane working</u);
  assert.doesNotMatch(collapsed, /data-agent-name="web-lane"/u);
  assert.match(expanded, /data-agent-name="web-lane"/u);
  assert.doesNotMatch(expanded, /1 lane working/u);
  for (const markup of [collapsed, expanded]) {
    assert.match(markup, /title="idle">idle</u);
    assert.match(markup, /class="fleet-rail__bypass-mark">Bypass</u);
  }
});

void test("the rail nests an orchestrator and its lane under their director", ceiling, () => {
  const markup = render([lane, linkedOrchestrator, director]);
  assert.match(markup, /<section aria-label="release-director"[^>]*>(?:(?!<\/section>)[\s\S])*<section aria-label="web-orch"[^>]*>(?:(?!<\/section>)[\s\S])*data-agent-name="web-lane"/u);
  assert.equal(markup.match(/data-agent-name="web-orch"/gu)?.length, 1);
});

void test("an orchestrator without a director keeps its lane", ceiling, () => {
  assert.match(render([lane, orchestrator]), /<section aria-label="web-orch"[^>]*>(?:(?!<\/section>)[\s\S])*data-agent-name="web-lane"/u);
});

void test("a director without orchestrators has an empty group", ceiling, () => {
  assert.match(render([director]), /<section aria-label="release-director"[^>]*>(?:(?!<section|group-box__lanes)[\s\S])*>Director<(?:(?!<section|group-box__lanes)[\s\S])*<\/section>/u);
});

void test("the rail keeps legacy director roles flattened", ceiling, () => {
  const legacy = directorForLegacyPeer({ ...director, parentAgentId: null });
  const markup = render([lane, linkedOrchestrator, legacy]);
  assert.match(markup, /<section aria-label="release-director"[^>]*>(?:(?!<section|<\/section>)[\s\S])*data-agent-name="web-orch"/u);
  assert.doesNotMatch(markup, /<section aria-label="web-orch"|>Director</u);
});

void test("the shared grouping default retains the flat director group", ceiling, () => {
  const rows = [lane, linkedOrchestrator, director];
  assert.equal(JSON.stringify(groupFleetAgents(rows, assert.fail)), JSON.stringify([
    { id: "mac::name:release-director", orchestrator: director, lanes: [lane, linkedOrchestrator] },
  ]));
});

void test("a collapsed director shows nested question and stale alerts", ceiling, () => {
  const staleLane = { ...lane, feed: "dropped", assignment: "question", questionId: "open-question" } as const;
  const markup = render([staleLane, linkedOrchestrator, director], undefined, { expandedGroupIds: [] });
  assert.match(markup, />1 question</u);
  assert.match(markup, />1 stale</u);
  assert.match(markup, />frozen</u);
  assert.doesNotMatch(markup, /data-agent-name="web-lane"/u);
});

void test("a collapsed director counts a lane two levels down once", ceiling, () => {
  const markup = render([lane, linkedOrchestrator, director], undefined, { expandedGroupIds: [] });
  assert.match(markup, />2 lanes</u);
});
