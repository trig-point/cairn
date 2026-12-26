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
import { parseRawFeedEvent } from "../src/fleet.ts";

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

void test("a failure after the stop carries the session and the machine's refusal code", () => {
  const failed = { ...restarted, outcome: "start-failed", startCode: "bypass-unrecorded" } as const;
  assert.deepEqual(parseServerMessage(failed), failed);
  const dropped = { ...restarted, droppedFlags: ["--add-dir", "--allowedTools", "-n", OTHER_ARGUMENTS_ENTRY] } as const;
  assert.deepEqual(parseServerMessage(dropped), dropped);
  assert.deepEqual(parseServerMessage({ ...restarted, droppedFlags: [] }), { ...restarted, droppedFlags: [] });
  assert.throws(() => parseServerMessage({ ...restarted, sessionId: "" }), ZodError);
  assert.throws(() => parseServerMessage({ ...restarted, permissionMode: undefined }), ZodError);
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
