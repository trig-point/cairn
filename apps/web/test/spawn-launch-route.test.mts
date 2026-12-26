import assert from "node:assert/strict";
import { createElement, type ComponentType } from "react";
import test, { before } from "node:test";

import { renderToStaticMarkup } from "react-dom/server";

import { parseServerMessage } from "@cairn/contract";

import { launchRouteView, type LaunchRouteView } from "../src/features/spawn/launchRoute.ts";
import { emptySpawnDraft, listSpawnMachineOptions, updateSpawnDraft } from "../src/features/spawn/state.ts";
import type { SpawnFormProps } from "../src/features/spawn/components/SpawnForm.tsx";
import { reduceFleetMessage, type FleetFeedMessage } from "../src/shared/fleet/liveMapper.ts";
import type { FleetSnapshot, MachineFeed } from "../src/shared/fleet/model.ts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

const OBSERVED_AT = "2026-09-29T06:00:00.000Z";
const SPAWN_CAPABILITIES = [
  "workspace.create",
  "agent.start",
  "pane.occupancy",
  "pane.readiness",
  "pane.close",
  "directory.list",
];

let spawnFormModule!: { SpawnForm: ComponentType<SpawnFormProps> };

before(async function setupSpawnFormModule() {
  [spawnFormModule] = await loadWebSsrModules([
    "/src/features/spawn/components/SpawnForm.tsx",
  ]) as [{ SpawnForm: ComponentType<SpawnFormProps> }];
}, { timeout: WEB_TEST_HANG_CEILING_MS });

// Parsed as the browser parses a sidecar frame, so a field the contract strips never reaches here.
function feedStatus(fields: Record<string, unknown>): FleetFeedMessage {
  const message = parseServerMessage({
    type: "agent.feed.status",
    nodeId: "mac",
    status: "feed-available",
    actionCapabilities: SPAWN_CAPABILITIES,
    agentCliPresence: { claude: "present", codex: "present" },
    ...fields,
  });
  assert.equal(message.type, "agent.feed.status");
  return message;
}

function snapshotWith(fields: Record<string, unknown>): FleetSnapshot {
  return reduceFleetMessage(
    { agents: [], feeds: [], departures: [], transport: { state: "live", since: null, reason: null } },
    feedStatus(fields),
    OBSERVED_AT,
  );
}

function macFeed(snapshot: FleetSnapshot): MachineFeed {
  const feed = snapshot.feeds.find((machineFeed) => machineFeed.machine === "mac");
  assert.ok(feed);
  return feed;
}

function renderForm(snapshot: FleetSnapshot, kind: string, machine = "mac"): string {
  return renderToStaticMarkup(createElement(spawnFormModule.SpawnForm, {
    snapshot,
    initialDraft: { machine, kind, name: "route-check", workingDirectory: "/workspace/route-check" },
  }));
}

function submitDisabled(markup: string): boolean {
  const submit = /<button data-walk="spawn-submit"[^>]*>/u.exec(markup)?.[0];
  assert.ok(submit, "the form renders its submit button");
  return /\sdisabled=""/u.test(submit);
}

const KEY_ABSENT = { anthropicApiKey: { status: "absent" }, observedAgeMilliseconds: 60_000 };

for (const present of ["claude", "codex"]) void test(`spawn offers only the reported ${present} CLI`, () => {
  const snapshot = snapshotWith({ agentCliPresence: {
    claude: present === "claude" ? "present" : "missing",
    codex: present === "codex" ? "present" : "missing",
  } });
  const markup = renderForm(snapshot, present);
  assert.match(markup, new RegExp(`<option[^>]*value="${present}"`, "u"));
  const missing = present === "claude" ? "codex" : "claude";
  assert.doesNotMatch(markup, new RegExp(`<option[^>]*value="${missing}"`, "u"));
  assert.equal(submitDisabled(renderForm(snapshot, missing)), true);
});

void test("spawn picker offers raw gemini only on an explicit machine and never under Automatic or with muse", () => {
  const snapshot = snapshotWith({ agentCliPresence: { codex: "present", muse: "present", gemini: "present" } });
  const explicit = renderForm(snapshot, "gemini", "mac");
  assert.match(explicit, /<option[^>]*value="gemini"[^>]*>gemini<\/option>/u);
  assert.doesNotMatch(explicit, /value="muse"/u);
  assert.doesNotMatch(renderForm(snapshot, "gemini", ""), /value="gemini"/u);
});

void test("Automatic machine shows the gemini note only when a live machine reports gemini present", () => {
  const withGemini = snapshotWith({ agentCliPresence: { codex: "present", gemini: "present" } });
  assert.match(renderForm(withGemini, "", ""), /Choose a machine for gemini\./u);
  assert.doesNotMatch(renderForm(withGemini, "", "mac"), /Choose a machine for gemini\./u);
  const withoutGemini = snapshotWith({ agentCliPresence: { claude: "present", codex: "present" } });
  assert.doesNotMatch(renderForm(withoutGemini, "", ""), /Choose a machine for gemini\./u);
  const offline = reduceFleetMessage(withGemini, parseServerMessage({
    type: "agent.feed.status", nodeId: "mac", status: "feed-unavailable", reason: "offline", unavailable: "offline",
  }) as FleetFeedMessage, OBSERVED_AT);
  assert.doesNotMatch(renderForm(offline, "", ""), /Choose a machine for gemini\./u);
});

void test("Automatic machine hides the gemini note when the only gemini machine is disabled in the picker", () => {
  const disabledGemini = snapshotWith({
    actionCapabilities: [],
    agentCliPresence: { codex: "present", gemini: "present" },
  });
  const markup = renderForm(disabledGemini, "", "");
  assert.match(markup, /data-machine="mac"[^>]*disabled=""/u);
  assert.doesNotMatch(markup, /Choose a machine for gemini\./u);
});

function lineValues(view: LaunchRouteView | null): Record<string, string | undefined> {
  return { route: view?.route.value, billing: view?.billing.value, apiKey: view?.apiKey?.value };
}

void test("with no wrapper and the key absent the form reads CLI login, the login account, and not set", () => {
  const snapshot = snapshotWith({ launchRoutes: { claude: { route: "none" } }, launchEnvironment: KEY_ABSENT });
  const view = launchRouteView("claude", macFeed(snapshot));
  assert.equal(view?.routeState, "cli-login");
  assert.deepEqual(lineValues(view), { route: "CLI login", billing: "Login account", apiKey: "Not set" });
  assert.equal(view?.route.detail, "mac's own Claude Code login, settings and shell apply.");
  assert.equal(view?.billing.detail, "Bills to the account mac's Claude Code login uses.");
  const markup = renderForm(snapshot, "claude");
  assert.match(markup, /data-route-state="cli-login"/u);
  assert.match(markup, /<dt[^>]*title="mac&#x27;s own Claude Code login, settings and shell apply\."[^>]*>Route<\/dt>/u);
  assert.match(markup, /<dd data-walk="spawn-launch-route-name"[^>]*>CLI login<\/dd>/u);
  assert.match(markup, /<dd data-walk="spawn-launch-billing"[^>]*>Login account<\/dd>/u);
  assert.match(markup, /data-api-key-state="not-set"[^>]*>Not set<\/dd>/u);
  assert.equal(submitDisabled(markup), false);
});

void test("with a wrapper the form names it and bills to the route's account", () => {
  const snapshot = snapshotWith({ launchRoutes: { codex: { route: "configured", label: "codex-lb pool" } } });
  const view = launchRouteView("codex", macFeed(snapshot));
  assert.equal(view?.routeState, "configured");
  assert.deepEqual(lineValues(view), { route: "codex-lb pool", billing: "Route account", apiKey: undefined });
  assert.equal(view?.billing.detail, "Bills to the account behind the route.");
  const markup = renderForm(snapshot, "codex");
  assert.match(markup, />codex-lb pool<\/dd>/u);
  assert.equal(submitDisabled(markup), false);
});

void test("with the key set the form reads per-token billing for Claude Code, and not for Codex", () => {
  const snapshot = snapshotWith({
    launchRoutes: { claude: { route: "none" }, codex: { route: "none" } },
    launchEnvironment: { anthropicApiKey: { status: "present" }, observedAgeMilliseconds: 60_000 },
  });
  const view = launchRouteView("claude", macFeed(snapshot));
  assert.equal(view?.apiKey?.state, "per-token");
  assert.deepEqual(lineValues(view), { route: "CLI login", billing: "Per token (ANTHROPIC_API_KEY set)", apiKey: "Set" });
  const markup = renderForm(snapshot, "claude");
  assert.match(markup, /data-api-key-state="per-token"[^>]*>Set<\/dd>/u);
  assert.equal(markup.includes(">Login account<"), false);
  assert.equal(launchRouteView("codex", macFeed(snapshot))?.apiKey, null);
  assert.equal(launchRouteView("codex", macFeed(snapshot))?.billing.value, "Login account");
  assert.doesNotMatch(renderForm(snapshot, "codex"), /ANTHROPIC_API_KEY/u);
});

void test("the form reads not reported when the machine has not reported a route", () => {
  const unreported = snapshotWith({});
  const view = launchRouteView("claude", macFeed(unreported));
  assert.equal(view?.routeState, "unknown");
  assert.deepEqual(lineValues(view), { route: "Not reported", billing: "Unknown", apiKey: "Not reported" });
  assert.equal(view?.route.detail, "mac has not reported its Claude Code route.");
  assert.equal(view?.apiKey?.state, "unknown");
  assert.match(renderForm(unreported, "claude"), /data-route-state="unknown"/u);
  // A machine that reported only the other CLI's route is still unknown for this one.
  const otherOnly = snapshotWith({ launchRoutes: { codex: { route: "none" } } });
  assert.equal(launchRouteView("claude", macFeed(otherOnly))?.routeState, "unknown");
});

void test("a route the machine reported as unusable shows its reason and the form does not offer the spawn", () => {
  const snapshot = snapshotWith({
    launchRoutes: { claude: { route: "unusable", reason: "route-target-missing" }, codex: { route: "none" } },
    launchEnvironment: KEY_ABSENT,
  });
  const view = launchRouteView("claude", macFeed(snapshot));
  assert.equal(view?.routeState, "unusable");
  assert.deepEqual(lineValues(view), { route: "Unusable (route-target-missing)", billing: "None", apiKey: "Not set" });
  assert.equal(view?.billing.detail, "Cairn will not fall back to the CLI login.");
  assert.equal(view?.refusal, "mac's route for Claude Code is unusable (route-target-missing). Nothing was created.");
  const markup = renderForm(snapshot, "claude");
  assert.match(markup, />Unusable \(route-target-missing\)<\/dd>/u);
  assert.equal(submitDisabled(markup), true);
  // Control: the same machine's usable Codex route leaves the spawn offered.
  assert.equal(submitDisabled(renderForm(snapshot, "codex")), false);
});

void test("a key probe that could not run reads not checked, never not set, and billing reads unknown", () => {
  const snapshot = snapshotWith({
    launchRoutes: { claude: { route: "none" } },
    launchEnvironment: { anthropicApiKey: { status: "could-not-check", reason: "probe-pending" } },
  });
  const view = launchRouteView("claude", macFeed(snapshot));
  assert.equal(view?.apiKey?.state, "could-not-check");
  assert.deepEqual(lineValues(view), { route: "CLI login", billing: "Unknown", apiKey: "Not checked" });
  assert.equal(view?.apiKey?.detail, "The check on mac did not run (probe-pending).");
  const markup = renderForm(snapshot, "claude");
  assert.match(markup, /title="The check on mac did not run \(probe-pending\)\."[^>]*>ANTHROPIC_API_KEY<\/dt>/u);
  assert.equal(markup.includes(">Login account<"), false);
});

void test("a machine whose feed drops loses its reported route, so the form reads unknown rather than a stale route", () => {
  const reported = snapshotWith({ launchRoutes: { claude: { route: "configured", label: "MITM" } } });
  const dropped = reduceFleetMessage(reported, parseServerMessage({
    type: "agent.feed.status",
    nodeId: "mac",
    status: "feed-unavailable",
    reason: "connector closed",
    unavailable: "offline",
  }) as FleetFeedMessage, OBSERVED_AT);
  assert.equal(macFeed(dropped).launchRoutes, undefined);
});

void test("a template saved with bypass waits for the bypass confirmation; one without bypass starts at once", async () => {
  const [formModule] = await loadWebSsrModules(["/src/features/spawn/components/SpawnForm.tsx"]) as [typeof import("../src/features/spawn/components/SpawnForm.tsx")];
  const snapshot = snapshotWith({ bypass: "allowed" });
  const started: string[] = [];
  const confirming: string[] = [];
  const handlers = formModule.templateHandlers({
    formLocked: false, draft: emptySpawnDraft, snapshot, machineOptions: listSpawnMachineOptions(snapshot),
    onSubmit: (draft) => started.push(draft.name), onSaveTemplate: undefined,
    setLocalError: (error) => assert.equal(error, null), showDraft: () => undefined,
    confirmBypass: (draft) => confirming.push(draft.name),
  });
  handlers.start({ id: "risky", machine: "mac", kind: "codex", folder: "/workspace", bypass: true });
  handlers.start({ id: "plain", machine: "mac", kind: "codex", folder: "/workspace" });
  assert.deepEqual({ started, confirming }, { started: ["plain"], confirming: ["risky"] });
});

void test("a saved setup whose machine is gone or not connected says so at the click and starts nothing", async () => {
  const [formModule] = await loadWebSsrModules(["/src/features/spawn/components/SpawnForm.tsx"]) as [typeof import("../src/features/spawn/components/SpawnForm.tsx")];
  const connected = snapshotWith({});
  const offline = reduceFleetMessage(connected, parseServerMessage({
    type: "agent.feed.status", nodeId: "mac", status: "feed-unavailable", reason: "connector closed", unavailable: "offline",
  }) as FleetFeedMessage, OBSERVED_AT);
  const click = (snapshot: FleetSnapshot, machine: string): string | null => {
    let said: string | null = null;
    formModule.templateHandlers({
      formLocked: false, draft: emptySpawnDraft, snapshot, machineOptions: listSpawnMachineOptions(snapshot),
      onSubmit: () => assert.fail("nothing starts"), onSaveTemplate: undefined,
      setLocalError: (error) => { said = error; }, showDraft: () => undefined,
      confirmBypass: () => assert.fail("nothing starts"),
    }).start({ id: "misc", machine, kind: "codex", folder: "/workspace" });
    return said;
  };
  assert.equal(click(connected, "retired"), "The selected machine is not in the current fleet snapshot. Nothing was created.");
  assert.equal(click(offline, "mac"), "The selected machine feed is unreachable. Nothing was created.");
});

void test("saving a Gemini catalog model drops the effort carried over from Claude", async () => {
  const [formModule] = await loadWebSsrModules(["/src/features/spawn/components/SpawnForm.tsx"]) as [typeof import("../src/features/spawn/components/SpawnForm.tsx")];
  const model = "gemini-4-neon-low";
  const snapshot = snapshotWith({ agentCliPresence: { gemini: "present" }, launchModels: { gemini: [model] } });
  const claude = { ...emptySpawnDraft, machine: "mac", kind: "claude", effort: "high", workingDirectory: "/workspace" };
  const draft = updateSpawnDraft(updateSpawnDraft(claude, "kind", "gemini"), "model", model);
  assert.equal(draft.effort, "high");
  const saved: unknown[] = [];
  const handlers = formModule.templateHandlers({
    formLocked: false, draft, snapshot, machineOptions: listSpawnMachineOptions(snapshot),
    onSubmit: undefined, onSaveTemplate: (template) => { saved.push(template); },
    setLocalError: (error) => assert.equal(error, null), showDraft: () => undefined,
    confirmBypass: () => assert.fail("saving should not ask to bypass"),
  });
  handlers.save?.("gemini-low");
  assert.deepEqual(saved, [{ id: "gemini-low", machine: "mac", kind: "gemini", folder: "/workspace", model }]);
});

void test("a Gemini preview names the gateway or the own sign-in", () => {
  const gateway = macFeed(snapshotWith({ launchRoutes: { gemini: { route: "configured", label: "Gemini gateway" } } }));
  const own = macFeed(snapshotWith({ launchRoutes: { gemini: { route: "none" } } }));

  assert.equal(launchRouteView("gemini", gateway)?.route.value, "Gateway");
  assert.equal(launchRouteView("gemini", own)?.route.value, "Own sign-in");
});

void test("a resumed Gemini conversation is neither previewed nor refused by the machine's route", () => {
  const snapshot = snapshotWith({
    agentCliPresence: { codex: "present", gemini: "present" },
    launchRoutes: { gemini: { route: "unusable", reason: "mode-unreadable" }, codex: { route: "configured", label: "codex-lb pool" } },
  });
  const resumed = (kind: string): string => renderToStaticMarkup(createElement(spawnFormModule.SpawnForm, {
    snapshot,
    initialDraft: { machine: "mac", kind, name: "route-check", workingDirectory: "/workspace/route-check", resumeSessionId: "session-1" },
  }));

  assert.doesNotMatch(resumed("gemini"), /data-route-state/u);
  assert.equal(submitDisabled(resumed("gemini")), false);
  // Controls: a new Gemini start is still refused, and another CLI's resume still previews its route.
  assert.equal(submitDisabled(renderForm(snapshot, "gemini")), true);
  assert.match(resumed("codex"), /data-route-state="configured"/u);
});

void test("a Gemini route's refusal key reads as its sentence", () => {
  const view = (reason: string): LaunchRouteView | null =>
    launchRouteView("gemini", macFeed(snapshotWith({ launchRoutes: { gemini: { route: "unusable", reason } } })));

  assert.equal(view("mode-unreadable")?.route.value, "Unusable: Provider mode cannot be read.");
  assert.equal(view("mode-unreadable")?.refusal, "Provider mode cannot be read.");
});
