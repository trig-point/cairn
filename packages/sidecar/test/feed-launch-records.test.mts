import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { parseRawFeedEvent } from "@cairn/contract/fleet";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { LaunchRecordStore } from "../src/feed/launch-records.ts";
import { mapRawAgentSnapshot } from "../src/feed/mapping.ts";
import type { RawAgentSnapshot } from "../src/feed/types.ts";
import { Launches } from "../src/spawn/launches.ts";

const NODE_ID = "jetliner";
const PANE_ID = "w1:p2";
const AGENT_NAME = "cairn-web-lane";

function snapshot(overrides: Partial<RawAgentSnapshot> = {}): RawAgentSnapshot {
  return {
    terminal_id: "term_lane",
    agent_status: "working",
    pane_id: PANE_ID,
    workspace_id: "w1",
    name: AGENT_NAME,
    agent: "codex",
    agent_session: { source: "herdr", agent: "codex", kind: "id", value: "session-lane" },
    ...overrides,
  };
}

function contextWith(store: LaunchRecordStore) {
  return {
    nodeId: NODE_ID,
    nameForTerminalId: () => undefined,
    launchRecordFor: (paneId: string, agentName: string) =>
      store.lookup(NODE_ID, paneId, agentName),
  };
}

void test("a recorded launch reaches agent.state and survives a second one", () => {
  const store = new LaunchRecordStore();
  store.record(NODE_ID, PANE_ID, {
    agentName: AGENT_NAME,
    harness: "codex",
    model: "gpt-6.2-sol",
    effort: "max",
  });
  const mappingContext = contextWith(store);

  const first = mapRawAgentSnapshot(snapshot(), "occurrence-1", undefined, undefined, undefined, mappingContext);
  const second = mapRawAgentSnapshot(
    snapshot({ agent_status: "idle" }),
    "occurrence-1",
    undefined,
    undefined,
    undefined,
    mappingContext,
  );

  for (const [label, message] of [["first", first], ["second", second]] as const) {
    assert.equal(message?.harness, "codex", label);
    assert.equal(message?.model, "gpt-6.2-sol", label);
    assert.equal(message?.effort, "max", label);
  }
  assert.notEqual(first?.state, second?.state);
});

void test("two machines can hold the same pane id without colliding", () => {
  const store = new LaunchRecordStore();
  store.record("mac", PANE_ID, { agentName: AGENT_NAME, harness: "claude", model: "claude-opus-5" });
  store.record("jetliner", PANE_ID, { agentName: AGENT_NAME, harness: "codex", model: "gpt-6-sol" });

  assert.equal(store.lookup("mac", PANE_ID, AGENT_NAME)?.model, "claude-opus-5");
  assert.equal(store.lookup("jetliner", PANE_ID, AGENT_NAME)?.model, "gpt-6-sol");
});

void test("a reopened launch record store reads the saved model and effort", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "cairn-launch-records-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "attempts.sqlite");
  const writer = new DatabaseSync(databasePath);
  context.after(() => { if (writer.isOpen) writer.close(); });
  const records = new Launches(writer);
  const target = { nodeId: NODE_ID, generation: 3, management: true };
  const launch = records.transaction(() => records.insert("launch-id", target,
    { agentName: AGENT_NAME, harness: "codex", model: "saved-model", effort: "high" }));
  assert.equal(records.bind(launch, PANE_ID, "term_lane"), true);
  const identity = "00000000-0000-4000-8000-000000000001";
  assert.equal(records.arm(launch, PANE_ID, identity), true);
  records.live(launch, PANE_ID, "term_lane", null);
  writer.close();
  const reader = new DatabaseSync(databasePath);
  try {
    const persisted = new Launches(reader);
    const reopened = new LaunchRecordStore((nodeId, ...agent) => persisted.lookup(nodeId, target.generation, ...agent));
    const state = mapRawAgentSnapshot(snapshot({ cairn_agent_id: identity }), "occurrence-1", undefined, undefined, undefined,
      { ...contextWith(reopened), launchRecordFor: (...keys) => reopened.lookup(NODE_ID, ...keys) });
    assert.partialDeepStrictEqual(state, { model: "saved-model", effort: "high", launchSource: "requested" });
  } finally { reader.close(); }
});

void test("a live Muse feed keeps its requested settings without a Cairn ID", context => {
  const database = new DatabaseSync(":memory:");
  context.after(() => database.close());
  const launches = new Launches(database);
  const settings = { agentName: AGENT_NAME, harness: "muse", model: "muse-wonder-full-1.0", effort: "high" } as const;
  const launch = launches.transaction(() => launches.insert("muse-launch", { nodeId: NODE_ID, generation: 1, management: false }, settings));
  assert.ok(launches.bind(launch, PANE_ID, "term_lane") && launches.arm(launch, PANE_ID, "00000000-0000-4000-8000-000000000001"));
  launches.live(launch, PANE_ID, "term_lane", null);
  const store = new LaunchRecordStore((nodeId, ...keys) => launches.lookup(nodeId, 1, ...keys));
  store.record(NODE_ID, PANE_ID, settings);
  const state = mapRawAgentSnapshot(snapshot({ agent: "muse", agent_session: { source: "herdr:muse", agent: "muse", kind: "id", value: "muse-session" }, cairn_agent_id: null }),
    "occurrence-1", undefined, undefined, undefined, { ...contextWith(store), launchRecordFor: store.lookup.bind(store, NODE_ID) });
  assert.partialDeepStrictEqual(state, { model: "muse-wonder-full-1.0", effort: "high", launchSource: "requested" });
});

void test("a spawn record without model or effort falls back to observed launch values", () => {
  const store = new LaunchRecordStore();
  store.record(NODE_ID, PANE_ID, {
    agentName: AGENT_NAME,
    harness: "gemini",
  });
  const mapped = mapRawAgentSnapshot(
    snapshot({
      agent: "gemini",
      observed_launch: { source: "observed", model: "gemini-4-neon", effort: "high" },
    }),
    "occurrence-1",
    undefined,
    undefined,
    undefined,
    contextWith(store),
  );
  assert.equal(mapped?.harness, "gemini");
  assert.equal(mapped?.model, "gemini-4-neon");
  assert.equal(mapped?.effort, "high");
  assert.equal(mapped?.launchSource, "observed");
});

void test("a launch row takes the model a resume really started with, for that pane and name only", () => {
  const database = new DatabaseSync(":memory:");
  try {
    const launches = new Launches(database);
    const target = { nodeId: NODE_ID, generation: 1, management: false };
    const sent = { agentName: AGENT_NAME, harness: "codex" } as const;
    const key = launches.transaction(() => launches.insert("resumed", target, sent));
    launches.bind(key, PANE_ID, "term_lane");
    launches.arm(key, PANE_ID, "agent-id");
    launches.describe(NODE_ID, PANE_ID, { ...sent, agentName: "another-lane", model: "wrong" });
    launches.describe(NODE_ID, PANE_ID, { ...sent, model: "gpt-saved", effort: "low" });
    assert.deepEqual(launches.lookup(NODE_ID, 1, "term_lane", "agent-id"), { ...sent, model: "gpt-saved", effort: "low" });
  } finally { database.close(); }
});

void test("a launch row forgets its model when a switch is about to change it, and then reads what runs", () => {
  const database = new DatabaseSync(":memory:");
  const store = new LaunchRecordStore();
  try {
    const launches = new Launches(database);
    const row = { agentName: AGENT_NAME, harness: "gemini" } as const;
    const key = launches.transaction(() => launches.insert("switched", { nodeId: NODE_ID, generation: 1, management: false },
      { ...row, model: "gemini-4-neon", effort: "low" }));
    launches.bind(key, PANE_ID, "term_lane");
    launches.arm(key, PANE_ID, "agent-id");
    launches.forgetModel(NODE_ID, PANE_ID);
    assert.deepEqual(launches.lookup(NODE_ID, 1, "term_lane", "agent-id"), row);
    store.record(NODE_ID, PANE_ID, { ...row, model: "gemini-4-neon", effort: "low" });
    store.forgetModel(NODE_ID, PANE_ID);
    const runs = mapRawAgentSnapshot(snapshot({ observed_launch: { source: "observed", model: "gemini-3.8-flash" } }),
      "occurrence-1", undefined, undefined, undefined, contextWith(store));
    assert.equal(runs?.model, "gemini-3.8-flash");
  } finally { database.close(); }
});

void test("the host publishes the last answer's model and effort over the start values, and says which", () => {
  const store = new LaunchRecordStore();
  store.record(NODE_ID, PANE_ID, { agentName: AGENT_NAME, harness: "codex", model: "gpt-6-luna", effort: "max" });
  const published = (live?: RawAgentSnapshot["live_launch"]) => {
    const message = mapRawAgentSnapshot(snapshot(live === undefined ? {} : { live_launch: live }), "occurrence-1",
      undefined, undefined, undefined, contextWith(store));
    return [message?.effort, message?.modelObservation, message?.effortObservation];
  };

  assert.deepEqual(published(), ["max", { value: "gpt-6-luna", source: "at-start" }, { value: "max", source: "at-start" }]);
  assert.deepEqual(published({ model: "gpt-6.3-astra", effort: "low" }),
    ["max", { value: "gpt-6.3-astra", source: "live" }, { value: "low", source: "live" }]);
  assert.deepEqual(published({ effort: "low", unconfirmed: true })[2], { value: "low", source: "unconfirmed" });
  assert.deepEqual(published({ model: "gpt-6.3-astra", effort: "low", switching: true }).slice(1),
    [{ value: "gpt-6.3-astra", source: "unconfirmed" }, { value: "low", source: "unconfirmed" }]);
});

void test("a muse row Cairn started shows what Muse changed to, and no effort Muse no longer has", () => {
  const store = new LaunchRecordStore();
  store.record(NODE_ID, PANE_ID, { agentName: AGENT_NAME, harness: "muse", model: "muse-spark-1.3", effort: "low" });
  const published = (live?: RawAgentSnapshot["live_launch"]) => {
    // Through the wire parser, which drops whatever it does not know.
    const event = parseRawFeedEvent({ event: "agent.list", agents: [snapshot({ agent: "muse", ...(live === undefined ? {} : { live_launch: live }) })] });
    assert.ok(event.event === "agent.list");
    const message = mapRawAgentSnapshot(event.agents[0]!, "occurrence-1", undefined, undefined, undefined, contextWith(store));
    return [message?.effort, message?.modelObservation, message?.effortObservation];
  };

  assert.deepEqual(published(), ["low", { value: "muse-spark-1.3", source: "at-start" }, { value: "low", source: "at-start" }]);
  assert.deepEqual(published({ model: "muse-wonder-full-1.0", effort: "xhigh" }),
    ["low", { value: "muse-wonder-full-1.0", source: "live" }, { value: "xhigh", source: "live" }]);
  assert.deepEqual(published({ model: "muse-spark-1.3", effortUnnamed: true }),
    ["unknown", { value: "muse-spark-1.3", source: "live" }, undefined]);
});

void test("the start role crosses the feed wire into agent.state", () => {
  const event = parseRawFeedEvent({ event: "agent.list", agents: [snapshot({ started_role: "lane" })] });
  assert.ok(event.event === "agent.list");
  assert.equal(mapRawAgentSnapshot(event.agents[0]!, "occurrence-1")?.startedRole, "lane");
});

void test("a Gemini switch that finds another model names the observed launch", () => {
  const store = new LaunchRecordStore();
  store.record(NODE_ID, PANE_ID, { agentName: AGENT_NAME, harness: "gemini", model: "gemini-requested" });
  const message = mapRawAgentSnapshot(snapshot({ agent: "agy", observed_launch: { source: "observed", model: "gemini-running" },
    agent_switch: { id: "switch-1", state: "closed", permissionMode: "default", reason: "other-model" } }),
    "occurrence-1", undefined, undefined, undefined, contextWith(store));
  assert.deepEqual(message?.modelObservation, { value: "gemini-running", source: "at-start" });
  assert.equal(message?.agentSwitch?.reason, "other-model");
});
