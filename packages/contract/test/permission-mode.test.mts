import assert from "node:assert/strict";
import test from "node:test";

import {
  agentFeedStatusSchema,
  agentSpawnedSchema,
  agentStateSchema,
  checkAgentLaunchArgs,
} from "../src/index.ts";
import { parseRawFeedEvent } from "../src/fleet/feed-frames.ts";
import { parseConnectorFrame, parseSidecarFrame } from "../src/fleet/uplink-wire.ts";

function startRequest(payload: Record<string, unknown>): string {
  return JSON.stringify({
    type: "connector.action.request",
    requestId: "request-1",
    nodeId: "node-1",
    budgetMs: 10_000,
    fence: 0,
    daemonGeneration: 0,
    action: "agent.start",
    payload: { paneId: "w1:p1", name: "lane-1", kind: "claude", args: [], ...payload },
  });
}

function startedMode(text: string): unknown {
  const parsed = parseSidecarFrame(text);
  return parsed.type === "connector.action.request" && parsed.action === "agent.start"
    ? parsed.payload.permissionMode
    : "not an agent.start";
}

void test("agent.start carries a permission mode of default or bypass, and absent stays absent", () => {
  assert.equal(startedMode(startRequest({ permissionMode: "bypass" })), "bypass");
  assert.equal(startedMode(startRequest({ permissionMode: "default" })), "default");
  assert.equal(startedMode(startRequest({})), undefined);
  for (const malformed of ["bypassPermissions", "yolo", "", 1, null]) {
    assert.throws(() => parseSidecarFrame(startRequest({ permissionMode: malformed })), /permissionMode/u);
  }
});

function helloWith(fields: Record<string, unknown>): string {
  return JSON.stringify({
    type: "connector.hello",
    protocolVersion: 14,
    forkCommit: "commit-a",
    daemonProtocolVersion: 20,
    ...fields,
  });
}

void test("a hello says whether the machine allows bypass; absent means it cannot", () => {
  for (const value of ["allowed", "not-allowed"]) {
    const frame = parseConnectorFrame(helloWith({ bypass: value }));
    assert.equal(frame.type === "connector.hello" ? frame.bypass : "not a hello", value);
  }
  const without = parseConnectorFrame(helloWith({}));
  assert.equal(without.type === "connector.hello" ? without.bypass : "not a hello", undefined);
  for (const malformed of [true, "yes", ""]) {
    assert.throws(() => parseConnectorFrame(helloWith({ bypass: malformed })), /bypass/u);
  }
});

void test("a machine's agent list carries how the last turn ended, and a bad one reads as not known", () => {
  const turn = { id: "turn-1", at: "2026-12-28T08:00:00.000Z", error: { curable: true, code: "server_error", message: "API Error" } };
  const listed = (lastTurn: unknown) => {
    const event = parseRawFeedEvent({ event: "agent.list", agents: [{ terminal_id: "terminal", pane_id: "pane", workspace_id: "workspace",
      agent_status: "idle", last_turn: lastTurn }] });
    return event.event === "agent.list" ? event.agents[0]?.last_turn : "wrong-event";
  };
  assert.deepEqual(listed(turn), turn);
  assert.equal(listed({ ...turn, error: { code: "server_error" } }), undefined);
});

void test("bypass takes no extra launch args, and default keeps today's table", () => {
  assert.equal(checkAgentLaunchArgs("claude", [], "bypass").accepted, true);
  assert.equal(checkAgentLaunchArgs("codex", [], "bypass").accepted, true);
  assert.equal(checkAgentLaunchArgs("codex", ["--sandbox", "read-only"], "bypass").accepted, false);
  assert.equal(checkAgentLaunchArgs("codex", ["--sandbox", "read-only"], "default").accepted, true);
  assert.equal(checkAgentLaunchArgs("codex", ["--sandbox", "read-only"]).accepted, true);
});

void test("the machine status, agent.state and agent.spawned carry bypass", () => {
  const status = { type: "agent.feed.status", nodeId: "node-1", status: "feed-available" };
  for (const bypass of ["allowed", "not-allowed"]) {
    assert.equal(agentFeedStatusSchema.parse({ ...status, bypass }).bypass, bypass);
  }
  assert.equal(agentFeedStatusSchema.safeParse({ ...status, bypass: "maybe" }).success, false);
  const state = {
    type: "agent.state", agentId: "term-1", name: "lane-1", sessionId: "session-1", paneId: "w1:p1",
    parentAgentId: null, questionId: null, occurrenceId: "occurrence-1", state: "waiting",
  };
  assert.equal(agentStateSchema.parse({ ...state, permissionMode: "bypass" }).permissionMode, "bypass");
  assert.equal(agentStateSchema.safeParse({ ...state, permissionMode: "yolo" }).success, false);
  const spawned = {
    type: "agent.spawned", requestId: "request-1", nodeId: "node-1", agentId: "term-1", name: "lane-1",
    sessionId: null, paneId: "w1:p1", parentAgentId: null, occurrenceId: "occurrence-1",
  };
  assert.equal(agentSpawnedSchema.parse({ ...spawned, permissionMode: "bypass" }).permissionMode, "bypass");
});

void test("a raw agent snapshot carries the recorded permission mode", () => {
  const event = parseRawFeedEvent({
    event: "agent.list",
    agents: [{
      terminal_id: "term-1", agent_status: "idle", pane_id: "w1:p1", workspace_id: "w1",
      permission_mode: "bypass",
    }],
  });
  assert.equal(event.event === "agent.list" ? event.agents[0]?.permission_mode : "not a list", "bypass");
  assert.throws(() => parseRawFeedEvent({
    event: "agent.list",
    agents: [{ terminal_id: "term-1", agent_status: "idle", pane_id: "w1:p1", workspace_id: "w1", permission_mode: "yolo" }],
  }), /permission_mode/u);
});

void test("live permission mode is optional and rejects unknown modes at both wire boundaries", () => {
  const raw = { terminal_id: "term", agent_status: "idle", pane_id: "pane", workspace_id: "workspace" };
  for (const mode of ["bypass", "default", "plan", "accept-edits", "auto", "dont-ask"]) {
    const event = parseRawFeedEvent({ event: "agent.list", agents: [{...raw,live_permission_mode:mode}] });
    assert.equal(event.event === "agent.list" ? event.agents[0]?.live_permission_mode : undefined, mode);
    const state = agentStateSchema.parse({type:"agent.state",agentId:"term",name:"lane",sessionId:"session",paneId:"pane",parentAgentId:null,questionId:null,occurrenceId:"occurrence",state:"waiting",livePermissionMode:mode});
    assert.equal(state.livePermissionMode,mode);
  }
  assert.throws(()=>parseRawFeedEvent({event:"agent.list",agents:[{...raw,live_permission_mode:"future"}]}),/live_permission_mode/u);
  assert.throws(()=>parseRawFeedEvent({event:"agent.list",agents:[{...raw,live_permission_mode:null}]}),/live_permission_mode/u);
});

void test("a hello says whether the connector reads Muse conversations, and absent or false means it does not", () => {
  const said = (fields: Record<string, unknown>) => {
    const frame = parseConnectorFrame(helloWith(fields));
    return frame.type === "connector.hello" ? frame.museRead : "not a hello";
  };
  assert.deepEqual([said({ museRead: true }), said({ museRead: false }), said({})], [true, undefined, undefined]);
});

void test("Muse permission switching and reading are independent hello offers", () => {
  const offers = (fields: Record<string, unknown>) => {
    const frame = parseConnectorFrame(helloWith(fields));
    assert.ok(frame.type === "connector.hello");
    return [frame.museSwitch, frame.museRead];
  };
  assert.deepEqual(offers({ museSwitch: true }), [true, undefined]);
  assert.deepEqual(offers({ museRead: true }), [undefined, true]);
  assert.deepEqual(offers({ museSwitch: "true" }), [undefined, undefined]);
});
