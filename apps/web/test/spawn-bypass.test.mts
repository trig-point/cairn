import assert from "node:assert/strict";
import { chromium, type Browser } from "playwright";
import { createElement, type ComponentType } from "react";
import test, { after, before } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";


import { webConfig } from "../src/app/config.ts";
import { bypassAvailability, spawnSubmitStep } from "../src/features/spawn/bypass.ts";
import { agentSpawnMessage, draftFromTemplate, emptySpawnDraft, templateFromDraft, readStoredSpawnDraft, SpawnStateStore, updateSpawnDraft, type SpawnDraft } from "../src/features/spawn/state.ts";
import type { FleetDashboardProps } from "../src/features/fleet/dashboard/FleetDashboard.tsx";
import type { FleetOverviewProps } from "../src/features/fleet/overview/FleetOverview.tsx";
import type { FleetRailProps } from "../src/features/fleet/types.ts";
import type { AgentRow, MachineFeed } from "../src/shared/fleet/model.ts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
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

void test("muse cannot start in bypass, and choosing it drops a ticked box", () => {
  const allowed: MachineFeed = { ...liveFeed, bypass: "allowed" };
  assert.deepEqual(bypassAvailability(allowed, "muse"), { available: false, reason: "Not available for Muse" });
  assert.deepEqual(bypassAvailability(allowed, "claude"), { available: true });
  const ticked: SpawnDraft = { ...emptySpawnDraft, machine: "mac", kind: "claude", bypass: true };
  assert.equal(updateSpawnDraft(ticked, "kind", "muse").bypass, undefined);
  assert.equal(updateSpawnDraft(ticked, "kind", "codex").bypass, true);
  const template = { id: "lane", kind: "muse", folder: "/repo", bypass: true } as const;
  assert.equal(draftFromTemplate(template).bypass, undefined);
  assert.equal(draftFromTemplate({ ...template, kind: "claude" }).bypass, true);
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
let dashboardModule!: { FleetDashboard: ComponentType<FleetDashboardProps> };
let overviewModule!: { FleetOverview: ComponentType<FleetOverviewProps> };

before(async function setupRailModule() {
  [railModule, dashboardModule, overviewModule] = await loadWebSsrModules([
    "/src/features/fleet/components/FleetRail.tsx",
    "/src/features/fleet/dashboard/FleetDashboard.tsx",
    "/src/features/fleet/overview/FleetOverview.tsx",
  ]) as [typeof railModule, typeof dashboardModule, typeof overviewModule];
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
  assert.equal(readStoredSpawnDraft(storage).name, "lane-a", "the stored draft itself is read");
  assert.equal("oneShot" in readStoredSpawnDraft(storage), false);
});

void test("an orchestrator start sends no parent, keeps the one chosen for a lane, and is off where it cannot be", () => {
  const lane: SpawnDraft = { ...emptySpawnDraft, machine: "mac", name: "boss", kind: "claude", workingDirectory: "code",
    parentAgentId: "term-parent", parentNodeId: "mac" };
  const sent = (draft: SpawnDraft) => {
    const message = agentSpawnMessage(draft, "request");
    return [message.orchestrator, message.parentAgentId, message.parentNodeId];
  };
  const chosen = { ...lane, orchestrator: true };
  assert.deepEqual(sent(chosen), [true, null, undefined]);
  assert.deepEqual(sent({ ...chosen, kind: "muse" }), [true, null, undefined]);
  assert.deepEqual(sent({ ...chosen, orchestrator: false }), [undefined, "term-parent", "mac"]);
  for (const off of [{ oneShot: true }, { resumeSessionId: "0198c1de-0000-7000-8000-000000000000" }]) {
    assert.equal(sent({ ...chosen, ...off })[0], undefined, JSON.stringify(off));
  }
  assert.equal(updateSpawnDraft(chosen, "machine", "other").orchestrator, true);
  const template = templateFromDraft("boss", chosen)!;
  assert.deepEqual([template.orchestrator, draftFromTemplate(template).orchestrator], [true, true]);
});

void test("the one-shot mark survives route confirmation and a retry", () => {
  const store = new SpawnStateStore();
  const startId = (message: ReturnType<SpawnStateStore["prepareRequest"]>) => {
    assert.equal(message?.type, "agent.spawn.managed");
    assert.equal(message?.oneShot, true);
    return message.placement.startId;
  };
  const id = startId(store.prepareRequest({ ...draft, oneShot: true }, "first"));
  store.receive({ type: "agent.spawn.placement", requestId: "first", status: "confirm",
    offer: { nodeId: "mac", startId: id, kind: "claude", route: { label: "Own login", revision: "a".repeat(64) } } });
  startId(store.prepareRequest(draft, "confirmed", "first"));
  store.receive({ type: "agent.spawn.placement", requestId: "confirmed", status: "reusable", message: "Request a new offer" });
  startId(store.prepareRequest(draft, "retried", "confirmed"));
});

void test("the rail marks a one-shot lane and no other", ceiling, () => {
  const markup = renderToStaticMarkup(createElement(railModule.FleetRail, {
    rows: [row("once-lane", { oneShot: true, reviewPullRequest: 798 }), row("plain-lane")],
    machineFeeds: [liveFeed],
  }));
  assert.equal(markup.match(/one-shot-mark"/gu)?.length, 1);
  const onceRow = markup.slice(markup.indexOf("once-lane"), markup.indexOf("plain-lane"));
  assert.match(onceRow, />One-shot</u);
});

void test("the dashboard card and the list row mark a one-shot lane and no other", ceiling, () => {
  const rows = [row("boss", { role: "orchestrator" }), row("once-lane", { role: "lane", parentId: "name:boss", oneShot: true }),
    row("plain-lane", { role: "lane", parentId: "name:boss" })];
  const shared = { rows, machineFeeds: [liveFeed], onAgentSelect: () => undefined, onPreSessionSelect: () => undefined };
  for (const markup of [
    renderToStaticMarkup(createElement(dashboardModule.FleetDashboard, { ...shared, creatingGroup: false, onCreatingGroupChange: () => undefined,
      railGroups: { snapshot: { read: { kind: "missing" }, writable: true, notSaved: false } } as unknown as FleetDashboardProps["railGroups"] })),
    renderToStaticMarkup(createElement(dashboardModule.FleetDashboard, { ...shared, variant: "list", creatingGroup: false, onCreatingGroupChange: () => undefined,
      railGroups: { snapshot: { read: { kind: "missing" }, writable: true, notSaved: false } } as unknown as FleetDashboardProps["railGroups"] })),
    renderToStaticMarkup(createElement(overviewModule.FleetOverview, { ...shared, fragment: "", railGroups: { read: { kind: "missing" }, writable: true, notSaved: false } })),
  ]) {
    assert.equal(markup.match(/>One-shot</gu)?.length, 1);
    assert.match(markup.slice(markup.indexOf("once-lane"), markup.indexOf("plain-lane")), />One-shot</u);
  }
});

let browser: Browser;
before(async () => { browser = await chromium.launch({ headless: true }); }, ceiling);
after(async () => { await browser.close(); });

/** The real form in a browser, holding a filled one-shot bypass draft under an orchestrator. */
async function openSpawnForm(name: string) {
  const page = await browser.newPage();
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  await page.evaluate(async ({ origin, name }) => {
    const load = (path: string) => import(/* @vite-ignore */ `${origin}${path}`);
    const { createElement, createRoot } = await load("/kill-confirmation-hook-harness.js") as Readonly<{
      createElement: typeof import("react").createElement;
      createRoot: typeof import("react-dom/client").createRoot;
    }>;
    const { createFixtureSnapshot } = await load("/src/shared/fleet/fixtureSource.ts") as typeof import("../src/shared/fleet/fixtureSource.ts");
    const { SpawnForm } = await load("/src/features/spawn/components/SpawnForm.tsx") as typeof import("../src/features/spawn/components/SpawnForm.tsx");
    const { SPAWN_ACTION_CAPABILITIES, DIRECTORY_LIST_ACTION_CAPABILITY } = await load("/src/features/spawn/capabilities.ts") as typeof import("../src/features/spawn/capabilities.ts");
    const fleet = createFixtureSnapshot("allLive");
    const snapshot = { ...fleet, feeds: fleet.feeds.map(feed => ({ ...feed, bypass: "allowed" as const,
      actionCapabilities: [...SPAWN_ACTION_CAPABILITIES, DIRECTORY_LIST_ACTION_CAPABILITY], agentCliPresence: { claude: "present" as const, codex: "present" as const } })) };
    const parent = snapshot.agents.find(agent => agent.id === "atlas-orch")!;
    const host = document.body.appendChild(document.createElement("div"));
    createRoot(host).render(createElement(SpawnForm, { snapshot, initialDraft: { machine: parent.machine, name, kind: "claude", workingDirectory: "/repo",
      parentAgentId: parent.id, parentNodeId: parent.machine, model: "opus", effort: "high", bypass: true, oneShot: true } }));
  }, { origin: sharedWebTestServerUrl(), name });
  const box = page.getByRole("checkbox", { name: /Close after its report/u });
  await box.waitFor();
  return { page, box };
}

void test("clearing one-shot while the bypass confirmation shows takes the confirmation away", ceiling, async () => {
  const { page, box } = await openSpawnForm("lane-a");
  await page.locator('[data-walk=spawn-submit]').click();
  const confirmation = page.locator('[data-walk=spawn-bypass-confirm]');
  await confirmation.waitFor();
  await box.uncheck();
  assert.equal(await confirmation.count(), 0);
  await page.close();
});

void test("the form shuts one-shot for an orchestrator name", ceiling, async () => {
  const { page } = await openSpawnForm("review-orch");
  assert.equal(await page.getByText("(Orchestrators cannot be one-shot)").count(), 1);
  await page.close();
});
