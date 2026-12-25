import assert from "node:assert/strict";
import { createElement, type ComponentType } from "react";
import test, { before } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";


import { webConfig } from "../src/app/config.ts";
import { bypassAvailability, spawnSubmitStep } from "../src/features/spawn/bypass.ts";
import { agentSpawnMessage, emptySpawnDraft, readStoredSpawnDraft, updateSpawnDraft, type SpawnDraft } from "../src/features/spawn/state.ts";
import type { FleetRailProps } from "../src/features/fleet/types.ts";
import type { AgentRow, MachineFeed } from "../src/shared/fleet/model.ts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

const ceiling = { timeout: WEB_TEST_HANG_CEILING_MS };

const liveFeed: MachineFeed = { machine: "mac", feed: "live", since: null };

void test("bypass is available only on a live machine that allows it, and says why otherwise", () => {
  assert.deepEqual(bypassAvailability({ ...liveFeed, bypass: "allowed" }), { available: true });
  assert.deepEqual(bypassAvailability({ ...liveFeed, bypass: "not-allowed" }), {
    available: false,
    reason: "Not allowed on this machine",
  });
  assert.deepEqual(bypassAvailability(liveFeed), { available: false, reason: "Update Cairn on this machine" });
  assert.deepEqual(bypassAvailability(undefined), { available: false, reason: "Choose a machine first" });
  assert.deepEqual(bypassAvailability({ ...liveFeed, feed: "unreachable", bypass: "allowed" }), {
    available: false,
    reason: "Machine is not connected",
  });
});

const draft: SpawnDraft = {
  ...emptySpawnDraft,
  machine: "mac",
  name: "lane-a",
  kind: "claude",
  workingDirectory: "/repo",
};

void test("a bypass draft needs one confirmation before it is sent, and an unchecked draft never does", () => {
  assert.equal(spawnSubmitStep({ ...draft, bypass: true }, false), "confirm");
  assert.equal(spawnSubmitStep({ ...draft, bypass: true }, true), "send");
  assert.equal(spawnSubmitStep(draft, false), "send");
});

void test("the spawn message carries bypass only when checked, and an unchecked one is unchanged", () => {
  assert.equal(agentSpawnMessage({ ...draft, bypass: true }, "request-1").permissionMode, "bypass");
  const startId = "0d64dda8-17ab-4b62-85d7-726fb7ad7261";
  const unchecked = agentSpawnMessage(draft, "request-2", startId);
  assert.equal("permissionMode" in unchecked, false);
  assert.deepEqual(unchecked, {
    type: "agent.spawn.managed",
    requestId: "request-2",
    placement: { mode: "explicit", version: "1", nodeId: "mac", startId },
    name: "lane-a",
    kind: "claude",
    workingDirectory: "/repo",
    parentAgentId: null,
  });
});

void test("changing the machine clears the box, and a stored draft never restores it", () => {
  assert.equal(updateSpawnDraft({ ...draft, bypass: true }, "machine", "jetliner").bypass, undefined);
  const stored = new Map<string, string>([[webConfig.spawnDraftStorageKey, JSON.stringify({ ...draft, bypass: true })]]);
  const storage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  };
  assert.equal(readStoredSpawnDraft(storage).name, "lane-a", "the stored draft itself is read");
  assert.equal("bypass" in readStoredSpawnDraft(storage), false);
});


let railModule!: { FleetRail: ComponentType<FleetRailProps> };

before(async function setupRailModule() {
  [railModule] = await loadWebSsrModules([
    "/src/features/fleet/components/FleetRail.tsx",
  ]) as [{ FleetRail: ComponentType<FleetRailProps> }];
}, ceiling);

function row(id: string, overrides: Partial<AgentRow> = {}): AgentRow {
  return {
    id,
    name: id,
    agentName: id,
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

void test("the rail marks a bypass agent and no other", ceiling, () => {
  const markup = renderToStaticMarkup(createElement(railModule.FleetRail, {
    rows: [row("bypass-lane", { permissionMode: "bypass", livePermissionMode: "bypass", agentKind: "claude" }), row("plain-lane")],
    machineFeeds: [liveFeed],
  }));
  assert.equal(markup.match(/fleet-rail__bypass-mark/gu)?.length, 1);
  const bypassRow = markup.slice(markup.indexOf("bypass-lane"), markup.indexOf("plain-lane"));
  assert.match(bypassRow, />Bypass</u);
});

void test("a start carries one-shot only when the box is checked, and a stored draft never restores it", () => {
  const checked = updateSpawnDraft({ ...draft, oneShot: true }, "machine", "jetliner");
  assert.equal(agentSpawnMessage(checked, "request-1").oneShot, true, "a machine change keeps the box");
  assert.equal("oneShot" in agentSpawnMessage(draft, "request-2"), false);
  const storage = { getItem: () => JSON.stringify({ ...draft, oneShot: true }), setItem: () => undefined, removeItem: () => undefined };
  assert.equal("oneShot" in readStoredSpawnDraft(storage), false);
});

void test("the rail marks a one-shot lane and no other", ceiling, () => {
  const markup = renderToStaticMarkup(createElement(railModule.FleetRail, {
    rows: [row("once-lane", { oneShot: true, reviewPullRequest: 798 }), row("plain-lane")],
    machineFeeds: [liveFeed],
  }));
  assert.equal(markup.match(/fleet-rail__one-shot-mark/gu)?.length, 1);
  const onceRow = markup.slice(markup.indexOf("once-lane"), markup.indexOf("plain-lane"));
  assert.match(onceRow, />One-shot</u);
});
