import assert from "node:assert/strict";
import test from "node:test";

import {
  BUILT_IN_LAUNCH_MODELS,
  CLAUDE_MODEL_ALIASES,
  DEFAULT_LANE_MODEL_SETTINGS,
  SUPPORTED_AGENT_KINDS,
  agentKindAcceptsEffort,
  laneModelSettingsSchema,
  parseServerMessage,
} from "../src/index.ts";
import { parseConnectorFrame, UplinkWireError, type ConnectorHelloFrame } from "../src/fleet.ts";

// Written by hand, never derived from the tables: Stryker cannot see inside an as-const literal.
const expectedBuiltInLaunchModels = {
  claude: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"],
  // Test contract corrected because: Terra is now a built-in Codex choice.
  codex: ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-luna", "gpt-5.6-sol", "gpt-6.1-terra"],
  // Test contract corrected because: Muse offers muse-ember-1.1 first while keeping Wonder and Spark selectable.
  muse: ["muse-ember-1.1", "muse-wonder-full-1.0", "muse-spark-1.3"], gemini: [],
};
const expectedClaudeAliases = ["opus", "fable", "sonnet", "haiku"];

function helloText(launchModels: unknown): string {
  return JSON.stringify({
    type: "connector.hello",
    protocolVersion: 4,
    forkCommit: "commit-a",
    daemonProtocolVersion: 20,
    launchModels,
  });
}

void test("the built-in launch table holds exactly the hand-written models for every kind", () => {
  assert.deepEqual(Object.keys(BUILT_IN_LAUNCH_MODELS).sort(), [...SUPPORTED_AGENT_KINDS].sort());
  assert.deepEqual(BUILT_IN_LAUNCH_MODELS, expectedBuiltInLaunchModels);
  assert.deepEqual(CLAUDE_MODEL_ALIASES, expectedClaudeAliases);
});

void test("the defaults match every approved model line and saved Wonder settings stay valid", () => {
  // Test contract corrected because: the approved defaults set new lines and provider order.
  assert.deepEqual(DEFAULT_LANE_MODEL_SETTINGS, {
    version: 1,
    providers: {
      claude: {
        steps: [
          { model: "claude-opus-5-6", effort: "low" }, { model: "claude-opus-5-6", effort: "medium" },
          { model: "claude-opus-5-6", effort: "high" }, { model: "claude-opus-5-6", effort: "xhigh" },
        ],
        starts: { helper: 0, normal: 0, hard: 0, orchestrator: 2 }, workerRetryThrough: 3,
      },
      codex: {
        steps: [
          { model: "gpt-6.1-terra", effort: "high" }, { model: "gpt-6.1-terra", effort: "xhigh" },
          { model: "gpt-6.2-sol", effort: "medium" },
          { model: "gpt-6.2-sol", effort: "high" }, { model: "gpt-6.2-sol", effort: "xhigh" }, { model: "gpt-6.2-sol", effort: "max" },
        ],
        starts: { helper: 0, normal: 1, hard: 2, orchestrator: 3 }, workerRetryThrough: 5,
      },
      gemini: {
        steps: [
          { model: "gemini-helium", effort: "minimal" }, { model: "gemini-helium", effort: "low" },
          { model: "gemini-helium", effort: "medium" }, { model: "gemini-helium", effort: "high" }, { model: "gemini-helium", effort: "xhigh" },
          { model: "gemini-4-neon", effort: "high" }, { model: "gemini-4-neon", effort: "xhigh", neverByItself: true },
        ],
        starts: { helper: 2, normal: 3, hard: 4, orchestrator: 5 }, workerRetryThrough: 4,
      },
      muse: {
        steps: [
          { model: "muse-ember-1.1", effort: "high" }, { model: "muse-ember-1.1", effort: "xhigh" },
          { model: "muse-ember-1.1", effort: "max" },
        ],
        starts: { helper: 0, normal: 2, hard: 2, orchestrator: 2 }, workerRetryThrough: 2,
      },
    },
    newLanes: { providers: ["muse", "codex", "gemini", "claude"] },
  });
  assert.equal(agentKindAcceptsEffort("muse", "max"), true);
  const savedWonder = {
    ...DEFAULT_LANE_MODEL_SETTINGS,
    providers: {
      ...DEFAULT_LANE_MODEL_SETTINGS.providers,
      muse: {
        steps: [{ model: "muse-wonder-full-1.0", effort: "high" }],
        starts: { helper: 0, normal: 0, hard: 0, orchestrator: 0 },
        workerRetryThrough: 0,
      },
    },
  };
  // Test contract corrected because: a saved line keeps its entire document across a default change.
  assert.deepEqual(laneModelSettingsSchema.parse(savedWonder), savedWonder);
});

void test("a connector hello carries a per-kind launch list", () => {
  const frame = parseConnectorFrame(helloText({ codex: ["gpt-6.3-astra", "gpt-5.5"] }));
  assert.equal(frame.type, "connector.hello");
  assert.deepEqual(frame.type === "connector.hello" ? frame.launchModels : null, {
    codex: ["gpt-6.3-astra", "gpt-5.5"],
  });
});

function parsedHello(launchModels: unknown): Readonly<{ frame: ConnectorHelloFrame; dropped: string[][] }> {
  const dropped: string[][] = [];
  const frame = parseConnectorFrame(helloText(launchModels), {
    onLaunchModelsDropped: (entries) => dropped.push([...entries]),
  });
  assert.ok(frame.type === "connector.hello");
  return { frame, dropped };
}

const droppedKindCases: ReadonlyArray<Readonly<{ launchModels: Record<string, unknown>; dropped: string }>> = [
  { launchModels: { zed: ["example-model"] }, dropped: "zed: unknown agent kind" },
  { launchModels: { claude: [] }, dropped: "claude: empty list" },
  { launchModels: { claude: "opus" }, dropped: "claude: not a list" },
  { launchModels: { claude: ["opus", ""] }, dropped: "claude: an entry that is not a non-empty string" },
  { launchModels: { claude: ["opus", 7] }, dropped: "claude: an entry that is not a non-empty string" },
];

for (const { launchModels, dropped } of droppedKindCases) {
  void test(`a connector hello with ${JSON.stringify(launchModels)} drops that kind alone and reports "${dropped}"`, () => {
    const parsed = parsedHello({ ...launchModels, codex: ["gpt-6.2-sol"] });
    assert.deepEqual(parsed.frame.launchModels, { codex: ["gpt-6.2-sol"] });
    assert.deepEqual(parsed.dropped, [[dropped]]);
  });
}

void test("a feed status accepts a per-kind launch list and refuses malformed ones", () => {
  const accepted = parseServerMessage({
    type: "agent.feed.status",
    status: "feed-available",
    launchModels: { claude: ["opus"], codex: ["gpt-6.2-sol"] },
  });
  assert.deepEqual(accepted.type === "agent.feed.status" ? accepted.launchModels : null, {
    claude: ["opus"],
    codex: ["gpt-6.2-sol"],
  });
  for (const launchModels of [{ codex: [] }, { codex: [""] }, { claude: "opus" }, ["opus"]]) {
    assert.throws(() => parseServerMessage({
      type: "agent.feed.status",
      status: "feed-available",
      launchModels,
    }), JSON.stringify(launchModels));
  }
});

void test("hello and browser feed preserve omitted uninstalled CLI kinds", () => {
  for (const agentCliPresence of [{}, { claude: "present" }, { codex: "present" }]) {
    const status = parseServerMessage({
      type: "agent.feed.status", status: "feed-available", agentCliPresence });
    assert.deepEqual(status.type === "agent.feed.status" ? status.agentCliPresence : undefined, agentCliPresence);
    const hello = parseConnectorFrame(JSON.stringify({ type: "connector.hello", protocolVersion: 26, forkCommit: "commit-a", daemonProtocolVersion: 20, agentCliPresence }));
    assert.deepEqual(hello.type === "connector.hello" ? hello.agentCliPresence : undefined, agentCliPresence);
  }
});

void test("a heartbeat preserves recovered presence and rejects malformed presence", () => {
  const frame = { type: "connector.heartbeat", nonce: "recovered", sentAtMilliseconds: 1, agentCliPresence: { claude: "present" } };
  assert.deepEqual(parseConnectorFrame(JSON.stringify(frame)), frame);
  assert.throws(() => parseConnectorFrame(JSON.stringify({ ...frame, agentCliPresence: { claude: "logged-in" } })), UplinkWireError);
});
