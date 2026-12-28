import assert from "node:assert/strict";
import test from "node:test";

import { parseServerMessage } from "@cairn/contract";

import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { effortOptionsForKind, knownModelsForKind, withModelEffort } from "../src/features/spawn/launchOptions.ts";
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
  const model = "gemini-4-helium-high";
  const snapshot = reduceFleetMessage(emptySnapshot(), feedStatus("member", { gemini: [model] }), OBSERVED_AT);
  const feed = feedOf(snapshot, "member");
  assert.deepEqual(knownModelsForKind("gemini", feed), [model]);
  assert.deepEqual(effortOptionsForKind("gemini", model, feed), []);
  assert.ok(effortOptionsForKind("gemini", "gemini-4-helium", feed).includes("high"));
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
});
