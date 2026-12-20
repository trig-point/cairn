import assert from "node:assert/strict";
import test from "node:test";

import { LaunchRecordStore } from "../src/feed/launch-records.ts";
import { mapRawAgentSnapshot } from "../src/feed/mapping.ts";
import type { RawAgentSnapshot } from "../src/feed/types.ts";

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
