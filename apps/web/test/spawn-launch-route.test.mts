import assert from "node:assert/strict";
import { createElement, type ComponentType } from "react";
import test, { before } from "node:test";

import { renderToStaticMarkup } from "react-dom/server";

import { parseClientMessage, parseServerMessage } from "@cairn/contract";

import { launchRouteView, offeredLaunchRoute, type LaunchRouteView } from "../src/features/spawn/launchRoute.ts";
import { agentSpawnMessage, emptySpawnDraft, listSpawnMachineOptions, readStoredSpawnDraft, updateSpawnDraft, writeSpawnDraft, type SpawnDraft } from "../src/features/spawn/state.ts";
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

void test("spawn picker offers raw gemini and muse only on an explicit machine, and muse only where its program is installed", () => {
  const snapshot = snapshotWith({ agentCliPresence: { codex: "present", muse: "present", gemini: "present" } });
  const explicit = renderForm(snapshot, "gemini", "mac");
  assert.match(explicit, /<option[^>]*value="gemini"[^>]*>gemini<\/option>/u);
  assert.match(explicit, /<option[^>]*value="muse"[^>]*>muse<\/option>/u);
  assert.doesNotMatch(renderForm(snapshot, "gemini", ""), /value="(?:gemini|muse)"/u);
  assert.match(renderForm(snapshot, "", ""), /Choose a machine for muse or gemini\./u);
  assert.doesNotMatch(renderForm(snapshotWith({ agentCliPresence: { codex: "present" } }), "codex"), /value="muse"/u);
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
  const numbered: (boolean | undefined)[] = [];
  const handlers = formModule.templateHandlers({
    formLocked: false, draft: emptySpawnDraft, snapshot, machineOptions: listSpawnMachineOptions(snapshot),
    onSubmit: (draft) => { started.push(draft.name); numbered.push(draft.numberTakenName); }, onSaveTemplate: undefined,
    setLocalError: (error) => assert.equal(error, null), showDraft: () => undefined,
    confirmBypass: (draft) => confirming.push(draft.name),
  });
  handlers.start({ id: "risky", machine: "mac", kind: "codex", folder: "/workspace", bypass: true });
  handlers.start({ id: "plain", machine: "mac", kind: "codex", folder: "/workspace" });
  assert.deepEqual({ started, confirming }, { started: ["plain"], confirming: ["risky"] });
  assert.deepEqual(numbered, [true]);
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
    launchRoutes: { gemini: { route: "unusable", reason: "kinds-unreadable" }, codex: { route: "configured", label: "codex-lb pool" } },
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

  assert.equal(view("kinds-unreadable")?.route.value, "Unusable: Gateway agent kinds are unreadable.");
  assert.equal(view("kinds-unreadable")?.refusal, "Gateway agent kinds are unreadable.");
});

void test("a start with a ticket sends it in capitals in both message types, and refuses a wrong one before sending", async () => {
  const [formModule] = await loadWebSsrModules(["/src/features/spawn/components/SpawnForm.tsx"]) as [typeof import("../src/features/spawn/components/SpawnForm.tsx")];
  const snapshot = snapshotWith({ agentCliPresence: { codex: "present" } });
  const sent: SpawnDraft[] = [];
  const errors: (string | null)[] = [];
  const startWith = (ticket: string | undefined): void => formModule.templateHandlers({
    formLocked: false, draft: { ...emptySpawnDraft, ...(ticket === undefined ? {} : { ticket }) }, snapshot,
    machineOptions: listSpawnMachineOptions(snapshot), onSubmit: (draft) => { sent.push(draft); }, onSaveTemplate: undefined,
    setLocalError: (error) => { errors.push(error); }, showDraft: () => undefined, confirmBypass: () => undefined,
  }).start({ id: "lane", machine: "mac", kind: "codex", folder: "/workspace" });

  startWith(" cai-7561 ");
  startWith(undefined);
  startWith("  ");
  startWith("7561");
  assert.deepEqual(sent.map((draft) => draft.ticket), ["CAI-7561", undefined, undefined]);
  assert.deepEqual(errors, [null, null, null, "Not a ticket key, such as ABC-123."]);

  const [ticketed, plain] = sent as [SpawnDraft, SpawnDraft];
  for (const draft of [ticketed, { ...ticketed, kind: "gemini" }]) {
    const message = parseClientMessage(agentSpawnMessage(draft, "request-ticket"));
    assert.equal(message.type === "agent.spawn" || message.type === "agent.spawn.managed" ? message.ticket : null, "CAI-7561");
  }
  assert.equal("ticket" in agentSpawnMessage(plain, "request-plain"), false);
});

void test("the ticket survives a change of machine and is never kept over a reload", () => {
  const stored = new Map<string, string>();
  const storage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { stored.set(key, value); },
    removeItem: (key: string) => { stored.delete(key); },
  };
  const typed = updateSpawnDraft({ ...emptySpawnDraft, name: "lane" }, "ticket", "CAI-7561");
  assert.equal(updateSpawnDraft(typed, "machine", "m5").ticket, "CAI-7561");
  writeSpawnDraft(typed, storage);
  assert.equal([...stored.values()].join("").includes("CAI-7561"), false);
  assert.equal(readStoredSpawnDraft(storage).name, "lane");
});

void test("a start without a copy keeps the page with its reason, and Open agent is the only next step", () => {
  const line = "No own copy: not a main checkout.";
  const snapshot = snapshotWith({ agentCliPresence: { codex: "present" } });
  const record = { ...emptySpawnDraft, machine: "mac", kind: "codex", name: "lane", workingDirectory: "/workspace", requestId: "request-stays",
    sentAt: OBSERVED_AT, status: "acknowledged", stage: "sent", spawnedAgent: { ownCopyLine: line, nodeId: "mac", agentId: "a", occurrenceId: "o" } };
  const markup = renderToStaticMarkup(createElement(spawnFormModule.SpawnForm, {
    snapshot, pendingRecord: record as unknown as NonNullable<SpawnFormProps["pendingRecord"]>, onOpenAgent: () => undefined,
  }));
  assert.ok(markup.includes(line));
  assert.match(markup, />Open agent<\/button>/u);
  assert.equal(markup.includes('data-walk="spawn-submit"'), false);
  assert.match(markup, /<fieldset[^>]*disabled=""/u);
  assert.equal(markup.includes("Reset form"), false);
});

void test("a Muse route reads as the gateway, and its refusal in Muse's words", () => {
  const view = (muse: { route: "configured"; label: string } | { route: "unusable"; reason: string }): LaunchRouteView | null =>
    launchRouteView("muse", macFeed(snapshotWith({ launchRoutes: { muse } })));

  assert.equal(view({ route: "configured", label: "Muse gateway" })?.route.value, "Gateway");
  assert.equal(view({ route: "unusable", reason: "model-not-served" })?.refusal, "Muse is not served by the gateway.");
});

for (const [kind, label] of [["muse", "Muse gateway"], ["gemini", "Gemini gateway"]] as const) {
  void test(`an offered ${kind} gateway route keeps the billing the machine reported`, () => {
    const feed = macFeed(snapshotWith({ launchRoutes: { [kind]: { route: "configured", label } } }));
    const offer = { nodeId: "mac", startId: "0d64dda8-17ab-4b62-85d7-726fb7ad7261", kind, route: { label, revision: "a".repeat(64) } };
    assert.deepEqual(offeredLaunchRoute(offer, feed), launchRouteView(kind, feed));
  });
}

void test("a Muse start on a machine with no gateway is refused in the form, not offered on a CLI login", () => {
  const snapshot = snapshotWith({ agentCliPresence: { muse: "present" }, launchRoutes: { muse: { route: "none" } } });
  const view = launchRouteView("muse", macFeed(snapshot));

  assert.equal(view?.route.value, "Muse needs a gateway");
  assert.equal(view?.refusal, "Muse needs a gateway");
  assert.equal(submitDisabled(renderForm(snapshot, "muse")), true);
});

void test("a Muse start from the form is sent directly to the named machine", () => {
  const message = agentSpawnMessage({ ...emptySpawnDraft, machine: "mac", name: "spark", kind: "muse", workingDirectory: "/workspace/spark" }, "request");

  assert.equal(message.type, "agent.spawn");
  assert.equal("nodeId" in message && message.nodeId, "mac");
});

void test("Muse models from the gateway replace the built-in list, an empty report offers none, and no report keeps it", () => {
  const form = (launchModels?: { muse: string[] }) => renderForm(snapshotWith({ agentCliPresence: { muse: "present" }, ...(launchModels === undefined ? {} : { launchModels }) }), "muse");

  assert.match(form({ muse: ["muse-from-gateway"] }), /value="muse-from-gateway"/u);
  assert.doesNotMatch(form({ muse: ["muse-from-gateway"] }), /value="muse-spark-1\.3"/u);
  assert.match(form({ muse: [] }), /No Muse models offered\./u);
  assert.doesNotMatch(form({ muse: [] }), /value="muse-spark-1\.3"/u);
  assert.match(form(), /value="muse-spark-1\.3"/u);
  assert.doesNotMatch(form(), /No Muse models offered/u);
});
