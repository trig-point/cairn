import assert from "node:assert/strict";
import { createElement, type ComponentType } from "react";
import test, { before } from "node:test";

import { renderToStaticMarkup } from "react-dom/server";

import type { FleetParentRef } from "@cairn/contract";

import { groupAgents } from "../src/features/fleet/rollup.ts";
import type { AgentGroup, FleetRailProps } from "../src/features/fleet/types.ts";
import type { AgentRow, MachineFeed } from "../src/shared/fleet/model.ts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

let railModule!: { FleetRail: ComponentType<FleetRailProps> };

before(async function setupRailModule() {
  [railModule] = await loadWebSsrModules([
    "/src/features/fleet/components/FleetRail.tsx",
  ]) as [{ FleetRail: ComponentType<FleetRailProps> }];
}, { timeout: WEB_TEST_HANG_CEILING_MS });

const MAC = "mac";
const PARENT_ID = "11111111-1111-4111-8111-111111111111";
const RECORDED_NAME = "claude-cairn-orch";
const feeds: readonly MachineFeed[] = [{ machine: MAC, feed: "live", since: null }];

function row(id: string, name: string, overrides: Partial<AgentRow> = {}): AgentRow {
  return {
    id,
    name,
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
    ...overrides,
  };
}

/** A lane as the sidecar maps it once the connector reports its recorded parent ID as absent. */
function orphanedLane(parentRef: FleetParentRef = { kind: "id", node: MAC, id: PARENT_ID }, parentLabel: string | null = RECORDED_NAME): AgentRow {
  return row("term_lane", "cairn-web-cai-2036", {
    parentId: PARENT_ID,
    parentRef,
    ...(parentLabel === null ? {} : { parentLabel }),
  });
}

/** Another agent that now carries the absent parent's old name; as a name, it cannot answer an id reference. */
const namesake = row("term_namesake", RECORDED_NAME, { role: "orchestrator" });

function groupOfLane(groups: readonly AgentGroup[]): AgentGroup {
  const group = groups.find((candidate) => candidate.lanes.some((lane) => lane.id === "term_lane"));
  assert.ok(group !== undefined, "the lane is in no group, so it is hidden");
  return group;
}

function renderRail(rows: readonly AgentRow[], machineFeeds: readonly MachineFeed[] = feeds): string {
  const groups = groupAgents([...rows]);
  return renderToStaticMarkup(createElement(railModule.FleetRail, {
    rows,
    machineFeeds,
    expandedGroupIds: groups.map((group) => group.id),
  }));
}

function visibleText(markup: string): string {
  return markup.replace(/<[^>]+>/gu, " ").replace(/\s+/gu, " ");
}

void test("a lane whose parent ID is absent shows under the orphaned label naming the parent", () => {
  const rows = [namesake, orphanedLane()];
  const group = groupOfLane(groupAgents(rows));
  assert.equal(group.orchestrator?.isOrphanedParent, true);
  assert.equal(group.orchestrator?.name, `${RECORDED_NAME} (${MAC})`);

  const text = visibleText(renderRail(rows));
  assert.match(text, new RegExp(`orphaned: ${RECORDED_NAME} \\(${MAC}\\)`, "u"));
  assert.match(text, /cairn-web-cai-2036/u);
});

void test("a parent on a machine whose rows are absent reads its plain name, never orphaned", () => {
  const JETLINER = "jetliner";
  const lane = orphanedLane({ kind: "name", node: JETLINER, name: RECORDED_NAME }, null);
  const group = groupOfLane(groupAgents([lane]));
  assert.equal(group.orchestrator?.isParentStub, true);
  assert.notEqual(group.orchestrator?.isOrphanedParent, true);
  assert.equal(group.orchestrator?.name, `${RECORDED_NAME} (${JETLINER})`);

  for (const jetlinerFeed of [
    { machine: JETLINER, feed: "unreachable", since: "2026-09-30T02:00:00.000Z" },
    { machine: JETLINER, feed: "live", since: null },
  ] as const) {
    const text = visibleText(renderRail([lane], [...feeds, jetlinerFeed]));
    assert.match(text, new RegExp(`${RECORDED_NAME} \\(${JETLINER}\\)`, "u"));
    assert.doesNotMatch(text, /orphaned/u);
  }
});

void test("an orphaned lane is never regrouped under another orchestrator", () => {
  const groups = groupAgents([namesake, orphanedLane()]);
  const namesakeGroup = groups.find((group) => group.orchestrator === namesake);
  assert.ok(namesakeGroup !== undefined);
  assert.deepEqual(namesakeGroup.lanes, []);
  assert.notEqual(groupOfLane(groups).orchestrator, namesake);
  assert.equal(groups.find((group) => group.orchestrator === null), undefined);
});

void test("the lane returns to its group when the parent comes back with the same ID, even under a new name", () => {
  const orphanedGroups = groupAgents([namesake, orphanedLane()]);
  assert.equal(groupOfLane(orphanedGroups).orchestrator?.isOrphanedParent, true);

  // The connector binds the returned parent by its Cairn ID and reports the parent's live name.
  const returned = row("term_returned", "renamed-orch", { role: "orchestrator" });
  const regrouped = groupAgents([
    namesake,
    returned,
    orphanedLane({ kind: "name", node: MAC, name: "renamed-orch" }),
  ]);
  assert.equal(groupOfLane(regrouped).orchestrator, returned);
  assert.equal(regrouped.some((group) => group.orchestrator?.isOrphanedParent === true), false);
  assert.doesNotMatch(
    visibleText(renderRail([namesake, returned, orphanedLane({ kind: "name", node: MAC, name: "renamed-orch" })])),
    /orphaned/u,
  );
});
