import assert from "node:assert/strict";
import test from "node:test";

import { parseServerMessage, SPAWN_ACTION_CAPABILITIES } from "@cairn/contract";

import { Children, createElement, isValidElement, type ComponentType, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { effortOptionsForKind, knownModelsForKind, reachableFeeds, withModelEffort } from "../src/features/spawn/launchOptions.ts";
import { emptySpawnDraft, SpawnStateStore, type SpawnDraft } from "../src/features/spawn/state.ts";
import { reduceFleetMessage, type FleetFeedMessage } from "../src/shared/fleet/liveMapper.ts";
import type { FleetSnapshot, MachineFeed } from "../src/shared/fleet/model.ts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

const OBSERVED_AT = "2026-09-25T06:00:00.000Z";
const builtInCodex = ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-luna", "gpt-5.6-sol"];
const builtInClaude = ["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"];

function emptySnapshot(): FleetSnapshot {
  return {
    agents: [],
    feeds: [],
    departures: [],
    transport: { state: "live", since: null, reason: null },
  };
}

// Parsed as the browser parses a sidecar frame, so a field the contract strips never reaches here.
function feedStatus(machine: string, launchModels?: unknown, codexModelEfforts?: unknown): FleetFeedMessage {
  const message = parseServerMessage({
    type: "agent.feed.status",
    nodeId: machine,
    status: "feed-available",
    ...(launchModels === undefined ? {} : { launchModels }),
    ...(codexModelEfforts === undefined ? {} : { codexModelEfforts }),
  });
  assert.equal(message.type, "agent.feed.status");
  return message;
}

function feedOf(snapshot: FleetSnapshot, machine: string): MachineFeed | undefined {
  return snapshot.feeds.find((machineFeed) => machineFeed.machine === machine);
}

void test("each machine offers its own list, and a kind it did not report falls back to the table", () => {
  let snapshot = reduceFleetMessage(
    emptySnapshot(),
    feedStatus("mac", { claude: ["opus", "claude-opus-5-5"], codex: ["gpt-6.2-sol"] }),
    OBSERVED_AT,
  );
  snapshot = reduceFleetMessage(snapshot, feedStatus("jetliner", { claude: ["fable"] }), OBSERVED_AT);

  assert.deepEqual([...knownModelsForKind("claude", feedOf(snapshot, "mac"))], ["opus", "claude-opus-5-5"]);
  assert.deepEqual([...knownModelsForKind("codex", feedOf(snapshot, "mac"))], ["gpt-6.2-sol"]);
  assert.deepEqual([...knownModelsForKind("claude", feedOf(snapshot, "jetliner"))], ["fable"]);
  assert.deepEqual([...knownModelsForKind("codex", feedOf(snapshot, "jetliner"))], builtInCodex);

  snapshot = reduceFleetMessage(snapshot, feedStatus("bare"), OBSERVED_AT);
  assert.deepEqual([...knownModelsForKind("claude", feedOf(snapshot, "bare"))], builtInClaude);
});

void test("Spawn offers a Gemini catalog ID with its effort and no separate effort options", () => {
  const model = "gemini-4-neon-high";
  const snapshot = reduceFleetMessage(emptySnapshot(), feedStatus("member", { gemini: [model] }), OBSERVED_AT);
  const feed = feedOf(snapshot, "member");
  assert.deepEqual(knownModelsForKind("gemini", feed), [model]);
  assert.deepEqual(effortOptionsForKind("gemini", model, feed), []);
  assert.ok(effortOptionsForKind("gemini", "gemini-4-neon", feed).includes("high"));
  assert.ok(feed);
  // Test contract corrected because: Automatic now reaches Gemini gateway feeds, so a catalog ID carrying its own effort clears separate effort.
  const shared = {
    machine: "member",
    disabled: false,
    feed: { ...feed, agentCliPresence: { gemini: "present" as const }, launchModels: { gemini: ["gemini-helium", model] } },
  };
  const draft = { kind: "gemini", model, effort: "high" };
  assert.equal(withModelEffort(draft, reachableFeeds("", [shared], draft.kind)).effort, "");
});

void test("Gemini spawn keeps the machine's gateway catalog without adding built-in models", () => {
  const catalog = ["gemini-helium", "gemini-4-neon-high", "gemini-4-hydrogen"];
  const snapshot = reduceFleetMessage(emptySnapshot(), feedStatus("member", { gemini: catalog }), OBSERVED_AT);
  const feed = feedOf(snapshot, "member");
  assert.ok(feed);
  assert.deepEqual(knownModelsForKind("gemini", feed), catalog);
  assert.deepEqual(knownModelsForKind("gemini", reachableFeeds("", [{ machine: "member", disabled: false,
    feed: { ...feed, agentCliPresence: { gemini: "present" } } }], "gemini")), catalog);
});

const lunaLevels = ["low", "medium"];
const codexFeed = (): MachineFeed | undefined => feedOf(reduceFleetMessage(emptySnapshot(),
  feedStatus("mac", { codex: ["gpt-6-luna", "gpt-unreadable"] }, [{ model: "gpt-6-luna", efforts: lunaLevels }, { model: "gpt-hidden", efforts: ["high"] }]),
  OBSERVED_AT), "mac");
const codexDraft = (model: string, effort: string) => ({ kind: "codex", model, effort });

void test("Codex offers the chosen model's levels, a hidden model's too, and none for an unknown or unchosen one", () => {
  const feed = codexFeed();
  assert.deepEqual(effortOptionsForKind("codex", "gpt-6-luna", feed), lunaLevels);
  assert.deepEqual(effortOptionsForKind("codex", "gpt-hidden", feed), ["high"]);
  assert.deepEqual(effortOptionsForKind("codex", "gpt-unreadable", feed), []);
  assert.deepEqual(effortOptionsForKind("codex", "", feed), []);
  assert.deepEqual(withModelEffort(codexDraft("gpt-6-luna", "medium"), feed), codexDraft("gpt-6-luna", "medium"));
  assert.deepEqual(withModelEffort(codexDraft("gpt-unreadable", "medium"), feed), codexDraft("gpt-unreadable", ""));
  assert.deepEqual(withModelEffort(codexDraft("gpt-hidden", "medium"), feed), codexDraft("gpt-hidden", ""));
});

void test("a chosen Codex effort stands until the machine's model list has arrived", () => {
  const unread = feedOf(reduceFleetMessage(emptySnapshot(), feedStatus("mac"), OBSERVED_AT), "mac");
  for (const feed of [unread, undefined]) {
    assert.deepEqual(withModelEffort(codexDraft("gpt-6-luna", "ultra"), feed), codexDraft("gpt-6-luna", "ultra"));
  }
});

void test("the effort field reads Agent decides when the model does not take the chosen level", async () => {
  const [form] = await loadWebSsrModules(["/src/features/spawn/components/SpawnForm.tsx"]) as
    [{ ModelAndEffortFields: ComponentType<Record<string, unknown>> }];
  const markup = renderToStaticMarkup(createElement(form.ModelAndEffortFields, {
    kind: "codex", draft: { model: "gpt-6-luna", effort: "ultra" }, machineFeed: codexFeed(), disabled: false, onChange: () => undefined,
  }));
  assert.match(markup, /<option value="" selected="">Agent decides<\/option>/u);
  const resumed = renderToStaticMarkup(createElement(form.ModelAndEffortFields, {
    kind: "codex", draft: { model: "", effort: "", resumeSessionId: "session" }, machineFeed: codexFeed(),
    disabled: false, onChange: () => undefined,
  }));
  assert.match(resumed, /<option value="" selected="">Use session setting<\/option>/u);
  assert.match(resumed, /<option value="ultra">ultra<\/option>/u);
});

const allCodexLevels = ["low", "medium", "high", "xhigh", "max", "ultra"];
void test("Codex names without effort levels leave every level available", () => {
  const model = "gpt-6-luna";
  const namesOnly = feedOf(reduceFleetMessage(emptySnapshot(), feedStatus("names", { codex: [model] }), OBSERVED_AT), "names");
  assert.ok(namesOnly);
  assert.deepEqual(effortOptionsForKind("codex", model, namesOnly), allCodexLevels);
  assert.equal(withModelEffort(codexDraft(model, "ultra"), namesOnly).effort, "ultra");
  assert.deepEqual(effortOptionsForKind("codex", model, [namesOnly, machineOption("ready", ["low"]).feed]), ["low"]);
});

function machineOption(machine: string, levels: readonly string[] | undefined) {
  const status = levels === undefined ? feedStatus(machine)
    : feedStatus(machine, { codex: ["gpt-6-luna"] }, [{ model: "gpt-6-luna", efforts: levels }]);
  const feed = feedOf(reduceFleetMessage(emptySnapshot(), status, OBSERVED_AT), machine);
  assert.ok(feed);
  return { machine, disabled: false, feed: { ...feed, agentCliPresence: { codex: "present" as const } } };
}

void test("every cell of the Codex effort table: new start, resume and confirmation by named machine, Automatic and no list", () => {
  const disabled = { ...machineOption("disabled", ["high"]), disabled: true };
  const withoutCodex = machineOption("without-codex", ["high"]);
  const listed = [
    machineOption("a", ["low", "medium"]),
    machineOption("b", ["medium", "high"]),
    machineOption("late", undefined),
    disabled,
    { ...withoutCodex, feed: { ...withoutCodex.feed, agentCliPresence: { codex: "missing" as const } } },
  ];
  const unread = [machineOption("a", undefined), machineOption("b", undefined)];
  const columns = [reachableFeeds("a", listed, "codex"), reachableFeeds("", listed, "codex"), reachableFeeds("", unread, "codex")];
  const rows = [
    ["new start and template", "gpt-6-luna", false, [["low", "medium"], ["medium"], allCodexLevels]],
    ["resume without a model", "", true, [allCodexLevels, allCodexLevels, allCodexLevels]],
    ["resume with a typed model", "gpt-6-luna", true, [["low", "medium"], ["medium"], allCodexLevels]],
    ["a model no machine knows", "gpt-9", false, [[], [], allCodexLevels]],
  ] as const;
  for (const [row, model, resuming, cells] of rows) {
    cells.forEach((offered, column) => {
      assert.deepEqual(effortOptionsForKind("codex", model, columns[column], resuming), offered, `${row}, column ${String(column)}`);
      const draft = { ...codexDraft(model, "high"), ...(resuming ? { resumeSessionId: "session" } : {}) };
      const kept = (offered as readonly string[]).includes("high") ? "high" : "";
      assert.equal(withModelEffort(draft, columns[column]).effort, kept, `${row}, column ${String(column)}`);
    });
  }
  // Confirm and start: the host has named the machine, whatever the form said.
  assert.equal(withModelEffort(codexDraft("gpt-6-luna", "high"), listed[1]?.feed).effort, "high");
  assert.equal(withModelEffort(codexDraft("gpt-6-luna", "high"), listed[0]?.feed).effort, "");
  assert.equal(withModelEffort(codexDraft("gpt-6-luna", "high"), listed[2]?.feed).effort, "high");
});

void test("a template on Automatic is started and saved with no level one possible machine would refuse", async () => {
  const [form] = await loadWebSsrModules(["/src/features/spawn/components/SpawnForm.tsx"]) as
    [{ templateHandlers: (input: Record<string, unknown>) => { start: (template: unknown) => void; save?: (id: string) => void } }];
  const sent: Array<{ effort: string }> = [];
  const filled: SpawnDraft[] = [];
  const saved: Array<{ effort?: string }> = [];
  const draft = { machine: "", name: "lane", kind: "codex", workingDirectory: "work", model: "gpt-6-luna", effort: "high", parentAgentId: null, parentNodeId: null };
  const handlers = form.templateHandlers({
    formLocked: false, draft, snapshot: emptySnapshot(),
    machineOptions: [machineOption("a", ["low", "medium"]), machineOption("b", ["medium", "high"])],
    onSubmit: (record: { effort: string }) => sent.push(record), onSaveTemplate: (template: { effort?: string }) => saved.push(template),
    setLocalError: () => undefined, showDraft: (entry: SpawnDraft) => filled.push(entry), confirmBypass: () => undefined,
  });
  const template = { id: "lane", kind: "codex", folder: "work", model: "gpt-6-luna", effort: "high" };
  handlers.start(template);
  handlers.save?.("lane");
  assert.deepEqual(filled.map((entry) => entry.effort), [""]);
  assert.deepEqual(sent.map((record) => record.effort), [""]);
  assert.deepEqual(saved.map((entry) => entry.effort), [undefined]);
  assert.equal(template.effort, "high");
});

void test("Confirm and start says that the named machine does not take the level, and sends none", async () => {
  const [form] = await loadWebSsrModules(["/src/features/spawn/components/SpawnForm.tsx"]) as
    [{ PlacementActions: ComponentType<Record<string, unknown>> }];
  const named = machineOption("a", ["low"]).feed;
  const store = new SpawnStateStore();
  const draft = { ...emptySpawnDraft, ...codexDraft("gpt-6-luna", "ultra"), name: "lane", workingDirectory: "work" };
  const preview = store.prepareRequest(draft, "preview");
  assert.ok(preview?.type === "agent.spawn.managed");
  const offer = { nodeId: "a", startId: preview.placement.startId, kind: "codex",
    route: { label: "Own login", revision: "a".repeat(64) } };
  store.receive({ type: "agent.spawn.placement", requestId: preview.requestId, status: "confirm", offer });
  const record = store.get(preview.requestId);
  assert.equal(record?.status, "confirm");
  const sent: Array<ReturnType<SpawnStateStore["prepareRequest"]>> = [];
  const props = { record, snapshot: { ...emptySnapshot(), feeds: [named] },
    onSubmit: (updated: SpawnDraft, previousRequestId?: string) => sent.push(store.prepareRequest(updated, "confirmed", previousRequestId)) };
  const markup = renderToStaticMarkup(createElement(form.PlacementActions, props));
  assert.match(markup, /a does not offer effort ultra\. The agent decides\./u);
  const rendered = (form.PlacementActions as (input: typeof props) => ReactElement<{ children: ReactNode }>)(props);
  const press = Children.toArray(rendered.props.children).find((child): child is ReactElement<{ onClick: () => void }> =>
    isValidElement(child) && child.type === "button");
  assert.ok(press);
  press.props.onClick();
  assert.equal(sent.length, 1);
  const confirmed = sent[0];
  assert.ok(confirmed?.type === "agent.spawn.managed");
  assert.equal(confirmed.effort, undefined);
  assert.deepEqual(confirmed.placement.confirmation, offer);
  store.receive({ type: "error", requestId: confirmed.requestId, code: "internal", message: "Connection lost" });
  const retry = store.prepareRequest(draft, "retry", confirmed.requestId);
  assert.ok(retry?.type === "agent.spawn.managed");
  assert.equal(retry.effort, undefined);
  assert.deepEqual(retry.placement.confirmation, offer);
});

void test("Retry start checks reusable Codex effort and preserves an unknown start", async () => {
  const [form] = await loadWebSsrModules(["/src/features/spawn/components/SpawnForm.tsx"]) as
    [{ PlacementActions: ComponentType<Record<string, unknown>> }];
  const feeds = [machineOption("mac", ["low"]), machineOption("runner", ["low", "high"])]
    .map(({ feed }) => ({ ...feed, actionCapabilities: SPAWN_ACTION_CAPABILITIES }));
  const cases = [
    { machine: "mac", status: "reusable", effort: "high", expected: undefined, notice: "mac" },
    { machine: "", status: "reusable", effort: "high", expected: undefined, notice: "An eligible machine" },
    { machine: "mac", status: "reusable", effort: "low", expected: "low" },
    { machine: "mac", status: "unknown", effort: "high", expected: "high" },
  ] as const;
  for (const { machine, status, effort, expected, ...message } of cases) {
    const store = new SpawnStateStore();
    const draft = { ...emptySpawnDraft, ...codexDraft("gpt-6-luna", effort), machine, name: "lane", workingDirectory: "work" };
    const preview = store.prepareRequest(draft, "preview");
    assert.ok(preview?.type === "agent.spawn.managed");
    store.receive(status === "reusable"
      ? { type: "agent.spawn.placement", requestId: preview.requestId, status, message: "Try again" }
      : { type: "error", requestId: preview.requestId, code: "internal", message: "Connection lost" });
    const record = store.get(preview.requestId);
    assert.equal(record?.status, status);
    const sent: Array<ReturnType<SpawnStateStore["prepareRequest"]>> = [];
    const props = { record, snapshot: { ...emptySnapshot(), feeds },
      onSubmit: (updated: SpawnDraft, previousRequestId?: string) => sent.push(store.prepareRequest(updated, "retry", previousRequestId)) };
    const markup = renderToStaticMarkup(createElement(form.PlacementActions, props));
    if ("notice" in message) assert.ok(markup.includes(`${message.notice} does not offer effort ${effort}. The agent decides.`));
    else assert.doesNotMatch(markup, /does not offer effort/u);
    const rendered = (form.PlacementActions as (input: typeof props) => ReactElement<{ children: ReactNode }>)(props);
    const retry = Children.toArray(rendered.props.children).find((child): child is ReactElement<{ onClick: () => void }> =>
      isValidElement(child) && child.type === "button");
    assert.ok(retry);
    retry.props.onClick();
    assert.equal(sent.length, 1);
    const request = sent[0];
    assert.ok(request?.type === "agent.spawn.managed");
    assert.equal(request.effort, expected);
    assert.equal(request.placement.startId, preview.placement.startId);
  }
});

void test("Spawn offers the five Helium efforts on the base model", () => {
  assert.deepEqual(effortOptionsForKind("gemini", "gemini-helium"), ["minimal", "low", "medium", "high", "xhigh"]);
  assert.deepEqual(effortOptionsForKind("gemini", "gemini-helium-minimal"), []);
  assert.equal(effortOptionsForKind("gemini", "gemini-4-neon").includes("minimal"), false);
});

void test("a machine's reported muse models replace the built-in list", () => {
  assert.deepEqual(knownModelsForKind("muse"), ["muse-ember-1.1", "muse-wonder-full-1.0", "muse-spark-1.3"]);
  assert.equal(effortOptionsForKind("muse", "muse-ember-1.1").includes("max"), true);
  const snapshot = reduceFleetMessage(emptySnapshot(), feedStatus("member", { muse: ["muse-reported-1"] }), OBSERVED_AT);
  const feed = snapshot.feeds.find((candidate) => candidate.machine === "member");
  assert.deepEqual(knownModelsForKind("muse", feed), ["muse-reported-1"]);
});

function geminiOption(machine: string, models: readonly string[]) {
  const feed = feedOf(reduceFleetMessage(emptySnapshot(), feedStatus(machine, { gemini: models }), OBSERVED_AT), machine);
  assert.ok(feed);
  return { machine, disabled: false, feed: { ...feed, agentCliPresence: { gemini: "present" as const } } };
}

void test("Automatic offers gemini-helium first when any reachable Gemini machine serves it, and hides it otherwise", async () => {
  const gatewayModels = ["gemini-4-neon-high", "gemini-4-neon-low", "gemini-4-hydrogen", "gemini-3.8-flash"];
  const ownLoginModels = ["gemini-4-neon-high", "gemini-4-carbon-high", "gemini-3.8-flash-high"];
  const gatewayOption = geminiOption("gateway-box", ["gemini-helium", ...gatewayModels]);
  const plainOption = geminiOption("plain-box", ownLoginModels);

  for (const options of [[gatewayOption, plainOption], [plainOption, gatewayOption]]) {
    const feeds = reachableFeeds("", options, "gemini");
    assert.deepEqual(feeds.map((feed) => feed.machine), ["gateway-box"]);
    assert.deepEqual(knownModelsForKind("gemini", feeds), ["gemini-helium", ...gatewayModels]);
    assert.deepEqual(effortOptionsForKind("gemini", "gemini-helium", feeds), ["minimal", "low", "medium", "high", "xhigh"]);
    assert.deepEqual(effortOptionsForKind("gemini", "gemini-4-neon-high", feeds), []);
    assert.deepEqual(effortOptionsForKind("gemini", "gemini-3.8-flash-high", feeds), []);
    assert.equal(withModelEffort({ kind: "gemini", model: "gemini-3.8-flash-high", effort: "high" }, feeds).effort, "");
    for (const baseModel of ["gemini-3.8-flash", "gemini-4-hydrogen"]) {
      const levels = effortOptionsForKind("gemini", baseModel, feeds);
      assert.ok(levels.includes("high") && !levels.includes("minimal"));
    }
  }

  const plainOnlyFeeds = reachableFeeds("", [plainOption, { ...gatewayOption, disabled: true }], "gemini");
  assert.deepEqual(plainOnlyFeeds, []);
  assert.deepEqual(knownModelsForKind("gemini", plainOnlyFeeds), []);

  const [form] = await loadWebSsrModules(["/src/features/spawn/components/SpawnForm.tsx"]) as
    [{ ModelAndEffortFields: ComponentType<Record<string, unknown>> }];
  const automaticFeeds = reachableFeeds("", [plainOption, gatewayOption], "gemini");
  const heliumMarkup = renderToStaticMarkup(createElement(form.ModelAndEffortFields, {
    kind: "gemini",
    draft: { model: "gemini-helium", effort: "" },
    machineFeed: undefined,
    effortFeeds: automaticFeeds,
    disabled: false,
    onChange: () => undefined,
  }));
  assert.match(heliumMarkup, /<datalist id="spawn-model-options"><option value="gemini-helium"><\/option>/u);
  assert.equal(heliumMarkup.includes("gemini-4-carbon-high"), false);
  assert.equal(heliumMarkup.includes("gemini-3.8-flash-high"), false);
  for (const level of ["minimal", "low", "medium", "high", "xhigh"]) {
    assert.match(heliumMarkup, new RegExp(`<option value="${level}">${level}</option>`, "u"));
  }

  const suffixedMarkup = renderToStaticMarkup(createElement(form.ModelAndEffortFields, {
    kind: "gemini",
    draft: { model: "gemini-4-neon-high", effort: "" },
    machineFeed: undefined,
    effortFeeds: automaticFeeds,
    disabled: false,
    onChange: () => undefined,
  }));
  assert.match(suffixedMarkup, /<option value="" selected="">set by model<\/option>/u);
  assert.match(suffixedMarkup, /<select[^>]*id="spawn-effort"[^>]*disabled=""/u);
});

void test("Automatic keeps built-in model lists for Claude and Codex instead of merging machine reports", async () => {
  const snapshot = reduceFleetMessage(
    emptySnapshot(),
    feedStatus("reported-box", { claude: ["custom-claude-only"], codex: ["custom-codex-only"], muse: ["custom-muse-only"] }),
    OBSERVED_AT,
  );
  const feed = feedOf(snapshot, "reported-box");
  assert.ok(feed);
  const option = {
    machine: "reported-box",
    disabled: false,
    feed: { ...feed, agentCliPresence: { claude: "present" as const, codex: "present" as const, muse: "present" as const } },
  };
  assert.deepEqual(reachableFeeds("", [option], "claude"), []);
  assert.deepEqual(reachableFeeds("", [option], "muse"), []);

  const [form] = await loadWebSsrModules(["/src/features/spawn/components/SpawnForm.tsx"]) as
    [{ ModelAndEffortFields: ComponentType<Record<string, unknown>> }];
  for (const [kind, expectedModel, reportedModel] of [
    ["claude", builtInClaude[0], "custom-claude-only"],
    ["codex", builtInCodex[0], "custom-codex-only"],
  ] as const) {
    const markup = renderToStaticMarkup(createElement(form.ModelAndEffortFields, {
      kind,
      draft: { model: "", effort: "" },
      machineFeed: undefined,
      effortFeeds: reachableFeeds("", [option], kind),
      disabled: false,
      onChange: () => undefined,
    }));
    assert.match(markup, new RegExp(`<option value="${expectedModel}">`, "u"));
    assert.equal(markup.includes(reportedModel), false);
  }
});
