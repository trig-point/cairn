import assert from "node:assert/strict";
import test from "node:test";

import { parseServerMessage } from "@cairn/contract";

import { effortOptionsForKind, knownModelsForKind } from "../src/features/spawn/launchOptions.ts";
import { reduceFleetMessage, type FleetFeedMessage } from "../src/shared/fleet/liveMapper.ts";
import type { FleetSnapshot, MachineFeed } from "../src/shared/fleet/model.ts";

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
function feedStatus(machine: string, launchModels?: unknown): FleetFeedMessage {
  const message = parseServerMessage({
    type: "agent.feed.status",
    nodeId: machine,
    status: "feed-available",
    ...(launchModels === undefined ? {} : { launchModels }),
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

void test("Spawn offers the five Helium efforts on the base model", () => {
  assert.deepEqual(effortOptionsForKind("gemini", "gemini-helium"), ["minimal", "low", "medium", "high", "xhigh"]);
  assert.deepEqual(effortOptionsForKind("gemini", "gemini-helium-minimal"), []);
  assert.equal(effortOptionsForKind("gemini", "gemini-4-neon").includes("minimal"), false);
});

void test("a machine's reported muse models replace the built-in list", () => {
  const snapshot = reduceFleetMessage(emptySnapshot(), feedStatus("member", { muse: ["muse-reported-1"] }), OBSERVED_AT);
  const feed = snapshot.feeds.find((candidate) => candidate.machine === "member");
  assert.deepEqual(knownModelsForKind("muse", feed), ["muse-reported-1"]);
});
