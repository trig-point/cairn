import assert from "node:assert/strict";
import test from "node:test";
import { ZodError } from "zod";

import {
  DROPPED_FLAG_MAX_LENGTH,
  DROPPED_FLAGS_MAX,
  OTHER_ARGUMENTS_ENTRY,
  parseClientMessage,
  parseServerMessage,
} from "../src/index.ts";
import { parseConnectorFrame, parseRawFeedEvent, parseSidecarFrame } from "../src/fleet.ts";

const request = {
  type: "agent.restart",
  requestId: "restart-1",
  nodeId: "office-mac",
  agentId: "term_1",
  occurrenceId: "occurrence-1",
  epoch: 2,
  permissionMode: "bypass",
} as const;

const restarted = {
  type: "agent.restart.result",
  requestId: "restart-1",
  nodeId: "office-mac",
  agentId: "term_1",
  occurrenceId: "occurrence-1",
  permissionMode: "bypass",
  outcome: "restarted",
  sessionId: "c67c2421-4c47-42ef-b73d-a7566dd5cb1b",
} as const;

void test("the restart request names the agent, its launch, the lease epoch and the mode", () => {
  assert.deepEqual(parseClientMessage(request), request);
  assert.deepEqual(parseClientMessage({ ...request, permissionMode: "default" }), { ...request, permissionMode: "default" });
  for (const malformed of ["bypassPermissions", "acceptEdits", "", undefined]) {
    assert.throws(() => parseClientMessage({ ...request, permissionMode: malformed }), ZodError);
  }
  assert.throws(() => parseClientMessage({ ...request, epoch: 0 }), ZodError);
  assert.throws(() => parseClientMessage({ ...request, occurrenceId: "" }), ZodError);
});

function listWith(observed: unknown): unknown {
  return {
    event: "agent.list",
    agents: [{ terminal_id: "term-1", agent_status: "idle", pane_id: "w1:p1", workspace_id: "w1", observed_launch: observed }],
  };
}

function otherFlagsOf(value: unknown): unknown {
  const event = parseRawFeedEvent(value);
  return event.event === "agent.list" ? event.agents[0]?.observed_launch?.otherFlags : "not a list";
}

void test("an observed launch carries the names of the flags a relaunch would not rebuild, and absent stays absent", () => {
  assert.deepEqual(otherFlagsOf(listWith({ source: "observed", model: "opus", otherFlags: ["--add-dir", OTHER_ARGUMENTS_ENTRY] })), [
    "--add-dir",
    OTHER_ARGUMENTS_ENTRY,
  ]);
  assert.deepEqual(otherFlagsOf(listWith({ source: "observed", otherFlags: [] })), []);
  const atHome = parseRawFeedEvent(listWith({ source: "observed", homeFolder: true }));
  assert.equal(atHome.event === "agent.list" && atHome.agents[0]?.observed_launch?.homeFolder, true);
  for (const homeFolder of [false, "true", 1, null]) {
    assert.throws(() => parseRawFeedEvent(listWith({ source: "observed", homeFolder })), /homeFolder/u);
  }
  assert.equal(otherFlagsOf(listWith({ source: "observed", model: "opus" })), undefined);
  assert.throws(() => parseRawFeedEvent(listWith({ source: "observed", otherFlags: "--add-dir" })), /otherFlags/u);
  assert.throws(() => parseRawFeedEvent(listWith({ source: "observed", otherFlags: [7] })), /otherFlags/u);
  const tooMany = Array.from({ length: DROPPED_FLAGS_MAX + 1 }, (_unused, index) => `--flag-${String(index)}`);
  assert.throws(() => parseRawFeedEvent(listWith({ source: "observed", otherFlags: tooMany })), /otherFlags/u);
  const tooLong = `--${"x".repeat(DROPPED_FLAG_MAX_LENGTH)}`;
  assert.throws(() => parseRawFeedEvent(listWith({ source: "observed", otherFlags: [tooLong] })), /otherFlags/u);
});

void test("an observed launch whose dropped list carries a flag's value is refused, never passed on", () => {
  const frame = {
    event: "agent.list",
    agents: [{
      terminal_id: "term_lane",
      agent_status: "idle",
      pane_id: "w1:p1",
      workspace_id: "w1",
      agent: "claude",
      observed_launch: { source: "observed", otherFlags: ["--settings", "{\"env\":{\"ANTHROPIC_API_KEY\":\"test-credential-value\"}}"] },
    }],
  };
  assert.throws(() => parseRawFeedEvent(frame), /observed_launch/u);
  for (const value of ["/work/other", "test-credential-value", "--settings={}", "fix the build", "-xyz"]) {
    assert.throws(() => parseRawFeedEvent(listWith({ source: "observed", otherFlags: [value] })), /otherFlags/u, value);
    assert.throws(() => parseServerMessage({ ...restarted, droppedFlags: [value] }), ZodError, value);
  }
});

void test("the feed carries a pane's paid key to the parsed agent", () => {
  const listed = listWith(undefined) as { agents: Record<string, unknown>[] };
  const event = parseRawFeedEvent({ ...listed, agents: [{ ...listed.agents[0], observed_launch: undefined, paid_key: "work" }] });
  assert.equal(event.event === "agent.list" ? event.agents[0]?.paid_key : "not a list", "work");
});

const modelRequest = { type: "agent.model.restart", requestId: "model-1", nodeId: "office-mac", agentId: "term_1",
  occurrenceId: "occurrence-1", epoch: 2, model: "gemini-4-neon", effort: "high" } as const;

void test("a model restart names a model and an effort or null, and its result has outcomes of its own", () => {
  for (const effort of ["high", null]) {
    assert.deepEqual(parseClientMessage({ ...modelRequest, effort }), { ...modelRequest, effort });
  }
  for (const malformed of [{ effort: undefined }, { effort: "none" }, { model: "" }, { model: "a b" }]) {
    assert.throws(() => parseClientMessage({ ...modelRequest, ...malformed }), ZodError, JSON.stringify(malformed));
  }
  const { requestId, nodeId, agentId, occurrenceId, model, effort } = modelRequest;
  const result = { requestId, nodeId, agentId, occurrenceId, model, effort, type: "agent.model.restart.result", outcome: "background-task" } as const;
  assert.deepEqual(parseServerMessage(result), result);
  assert.throws(() => parseServerMessage({ ...result, outcome: "wrap-up-timeout" }), ZodError);
});

void test("a saved switch crosses the uplink with a mode or a pair to start, and shows the pair it leaves", () => {
  const launch = { to: { model: "gemini-4-neon", effort: null }, from: { model: "gemini-3.8-flash", effort: "low" } } as const;
  const action = (payload: object) => parseSidecarFrame(JSON.stringify({ type: "connector.action.request", requestId: "save-1",
    nodeId: "office-mac", fence: 1, daemonGeneration: 1, budgetMs: 1_000, action: "agent.switch", payload }));
  const save = { step: "save", switchId: "switch-1", paneId: "w1:p1", terminalId: "term-1", sessionId: "session-1" };
  const sent = action({ ...save, launch: { to: launch.to } });
  assert.deepEqual(sent.type === "connector.action.request" && sent.payload, { ...save, launch: { to: launch.to } });
  for (const aim of [{}, { permissionMode: "default", launch: { to: launch.to } }, { launch: { to: { model: "gemini-4-neon" } } }]) {
    assert.throws(() => action({ ...save, ...aim }), JSON.stringify(aim));
  }
  const shown = { id: "switch-1", permissionMode: "default", state: "stopped", reason: "other-model", launch } as const;
  const reply = parseConnectorFrame(JSON.stringify({ type: "connector.action.reply", requestId: "save-1", action: "agent.switch",
    outcome: "ok", result: { switch: shown } }));
  assert.deepEqual(reply.type === "connector.action.reply" && reply.outcome === "ok" && reply.result, { switch: shown });
  const list = parseRawFeedEvent({ event: "agent.list", agents: [],
    open_switches: [{ ...shown, pane_id: "w1:p1", terminal_id: "term-1", session_id: "session-1" }] });
  assert.deepEqual(list.event === "agent.list" && list.open_switches?.[0]?.launch, launch);
});

void test("the feed preserves the Muse permission switch offer", () => {
  const offer = { type: "agent.feed.status", nodeId: "office-mac", status: "feed-available", museSwitch: true };
  assert.deepEqual(parseServerMessage(offer), offer);
});

void test("Codex speed survives the switch wire while old permission switches still read", () => {
  const save = { step: "save", switchId: "switch-1", paneId: "w1:p1", terminalId: "term-1", sessionId: "session-1" };
  const action = (aim: object) => parseSidecarFrame(JSON.stringify({ type: "connector.action.request", requestId: "save-1",
    nodeId: "office-mac", fence: 1, daemonGeneration: 1, budgetMs: 1_000, action: "agent.switch", payload: { ...save, ...aim } }));
  for (const aim of [{ codexSpeed: "priority" }, { codexSpeed: "default" }, { permissionMode: "bypass" }]) {
    const sent = action(aim);
    assert.deepEqual(sent.type === "connector.action.request" && sent.payload, { ...save, ...aim });
  }
  for (const aim of [{ codexSpeed: "fast" }, { codexSpeed: null }, { codexSpeed: "priority", permissionMode: "default" }]) {
    assert.throws(() => action(aim));
  }
  const shown = { id: "switch-1", permissionMode: "default", state: "stopped", codexSpeed: "priority" };
  const list = parseRawFeedEvent({ event: "agent.list", agents: [],
    open_switches: [{ ...shown, pane_id: "w1:p1", terminal_id: "term-1", session_id: "session-1" }] });
  assert.equal(list.event === "agent.list" && list.open_switches?.[0]?.codexSpeed, "priority");
});

void test("the old model selection and late model reason survive the host and connector wire", () => {
  const action = { step: "start", switchId: "switch-1", next: "from" };
  const start = { type: "agent.restarts.request", requestId: "start-1", nodeId: request.nodeId,
    switchId: action.switchId, switchStep: action.step, next: action.next };
  assert.deepEqual(parseClientMessage(start), start);
  assert.throws(() => parseClientMessage({ ...start, next: "other" }), ZodError);
  const parsed = parseSidecarFrame(JSON.stringify({ type: "connector.action.request", requestId: "start-1", nodeId: request.nodeId,
    fence: 1, daemonGeneration: 1, budgetMs: 1_000, action: "agent.switch", payload: action }));
  assert.deepEqual(parsed.type === "connector.action.request" && parsed.payload, action);
  const saved = { id: "switch-1", permissionMode: "default", state: "closed", reason: "other-model",
    launch: { to: { model: "gemini-new", effort: null }, from: { model: "gemini-old", effort: null }, next: "from" } };
  const result = { state: "listed", since: "2026-12-23T12:00:00.000Z",
    entries: [{ cairnAgentId: "agent-1", kind: "gemini", reason: "switch open", working: false, switch: saved }] };
  const reply = parseConnectorFrame(JSON.stringify({ type: "connector.action.reply", requestId: "list-1", action: "agent.restarts",
    outcome: "ok", result }));
  assert.deepEqual(reply.type === "connector.action.reply" && reply.outcome === "ok" && reply.result, result);
  const listed = { type: "agent.restarts.result", requestId: "list-1", machines: [{ nodeId: request.nodeId, ...result }] };
  assert.deepEqual(parseServerMessage(listed), listed);
  const open = { ...saved, pane_id: "pane", terminal_id: "term", session_id: "session" };
  const feed = parseRawFeedEvent({ event: "agent.list", agents: [], open_switches: [open] });
  assert.deepEqual(feed.event === "agent.list" && feed.open_switches?.[0]?.launch, saved.launch);
  assert.throws(() => parseRawFeedEvent({ event: "agent.list", agents: [], open_switches: [{
    ...saved, launch: { to: saved.launch.to, next: "from" }, pane_id: "pane", terminal_id: "term", session_id: "session",
  }] }), /no previous model/u);
});
