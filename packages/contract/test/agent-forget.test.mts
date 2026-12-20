import assert from "node:assert/strict";
import test from "node:test";
import { parseClientMessage, parseServerMessage } from "../src/index.ts";
import {
  parseConnectorFrame,
  parseSidecarFrame,
  serializeFrame,
} from "../src/fleet.ts";

// Written out by hand rather than read from the table, so a wrong or missing row goes red here.
const browserForgetKinds = [
  "pane_closed",
  "record_dropped",
  "unknown_agent",
  "no_leg",
  "live_agent",
  "record_kept",
] as const;
const connectorForgetKinds = [
  "pane_closed",
  "record_dropped",
  "unknown_agent",
  "live_agent",
  "record_kept",
] as const;

const forgetRequest = {
  type: "agent.forget",
  requestId: "request-1",
  nodeId: "node-a",
  agentId: "term_65c2ae3553e3fb4",
  occurrenceId: "occurrence-1",
  paneId: "w1TT:p1",
  agentName: "cai1872-strand-droid",
} as const;

const forgetResult = {
  type: "agent.forget.result",
  requestId: "request-1",
  nodeId: "node-a",
  agentId: "term_65c2ae3553e3fb4",
  occurrenceId: "occurrence-1",
  kind: "pane_closed",
} as const;

void test("an agent.forget request parses terminal, pane, occurrence and raw name without lease fields", () => {
  assert.deepEqual(parseClientMessage(forgetRequest), forgetRequest);
});

void test("agent.forget.result parses every kind the operator can see", () => {
  for (const kind of browserForgetKinds) {
    const reply = { ...forgetResult, kind };
    assert.deepEqual(parseServerMessage(reply), reply);
  }
});

void test("the uplink carries agent.forget down and its outcome back", () => {
  const request = {
    type: "connector.action.request",
    requestId: "request-1",
    nodeId: "node-a",
    budgetMs: 1_000,
    fence: 1,
    daemonGeneration: 1,
    action: "agent.forget",
    payload: {
      agentId: "term_65c2ae3553e3fb4",
      paneId: "w1TT:p1",
      expectedStateChangeSeq: 2_452,
      agentName: "cai1872-strand-droid",
    },
  } as const;
  assert.deepEqual(parseSidecarFrame(serializeFrame(request)), request);

  for (const kind of connectorForgetKinds) {
    const reply = {
      type: "connector.action.reply",
      requestId: "request-1",
      action: "agent.forget",
      outcome: "ok",
      result: { kind },
    } as const;
    assert.deepEqual(parseConnectorFrame(serializeFrame(reply)), reply);
  }
});

void test("the connector uplink requires a non-negative state sequence for pane-scoped Forget", () => {
  const request = {
    type: "connector.action.request",
    requestId: "request-1",
    nodeId: "node-a",
    budgetMs: 1_000,
    fence: 1,
    daemonGeneration: 1,
    action: "agent.forget",
    payload: {
      agentId: "term_65c2ae3553e3fb4",
      paneId: "w1TT:p1",
      expectedStateChangeSeq: -1,
    },
  };
  assert.throws(() => parseSidecarFrame(JSON.stringify(request)), /expectedStateChangeSeq/u);
  assert.throws(() => parseSidecarFrame(JSON.stringify({
    ...request,
    payload: { agentId: "term_65c2ae3553e3fb4", paneId: "w1TT:p1" },
  })), /expectedStateChangeSeq/u);
});
