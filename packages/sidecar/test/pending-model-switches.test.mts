import assert from "node:assert/strict";
import test from "node:test";

import type { AgentStateMessage } from "@cairn/contract";

import { PendingModelSwitches } from "../src/feed/pending-model-switches.ts";

const reading = (value: string, source: "live" | "at-start") =>
  ({ nodeId: "node-1", sessionId: "session-1", modelObservation: { value, source } }) as AgentStateMessage;

void test("the old model reads as changing until an answer reports the picked one", () => {
  const switches = new PendingModelSwitches();
  switches.switched("node-1", "session-1", "claude", "opus");
  assert.equal(switches.apply(reading("claude-sonnet-5-6", "live")).modelObservation?.source, "unconfirmed");
  assert.equal(switches.apply(reading("claude-opus-5-6", "at-start")).modelObservation?.source, "unconfirmed");
  assert.equal(switches.apply(reading("claude-opus-5-6", "live")).modelObservation?.source, "live");
  assert.equal(switches.apply(reading("claude-sonnet-5-6", "live")).modelObservation?.source, "live");
});
