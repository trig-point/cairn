import assert from "node:assert/strict";
import test from "node:test";
import type { RawFeedEvent } from "@cairn/contract/fleet";
import { stampGeminiRoute, type GeminiLaneRecords } from "../src/gemini-route-stamp.ts";

const session = (value: string) => ({ source: "herdr:antigravity_cli", agent: "agy", kind: "id" as const, value });
const list = { event: "agent.list", agents: [
  { agent: "agy", pane_id: "pane-gateway" },
  { agent: "agy", pane_id: "pane-resumed", agent_session: session("gateway-session") },
  { agent: "agy", pane_id: "pane-own", agent_session: session("own-session") },
  { agent: "claude", pane_id: "pane-gateway" },
] } as unknown as RawFeedEvent;
const records: GeminiLaneRecords = {
  hasGeminiGatewayLane: (pane) => pane === "pane-gateway",
  geminiGatewayConversation: (conversation) => conversation === "gateway-session",
};

void test("only agy lanes on the gateway are marked, by their pane or their conversation", () => {
  const stamped = stampGeminiRoute(list, records, () => assert.fail("no diagnostic"));
  assert.ok(stamped.event === "agent.list");
  assert.deepEqual(stamped.agents.map((agent) => agent.gemini_route), ["gateway", "gateway", undefined, undefined]);
});

void test("unreadable lane records leave the list unmarked and are reported", () => {
  const reported: string[] = [];
  const unreadable = { ...records, hasGeminiGatewayLane: () => { throw new Error("locked"); } };
  assert.equal(stampGeminiRoute(list, unreadable, (message) => reported.push(message)), list);
  assert.deepEqual(reported, ["Gemini lane routes could not be read."]);
});
