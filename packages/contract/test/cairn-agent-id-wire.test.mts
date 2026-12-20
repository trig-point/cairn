import assert from "node:assert/strict";
import test from "node:test";

import { agentSpawnedSchema, agentStateSchema } from "../src/index.ts";
import { parseRawFeedEvent } from "../src/fleet/feed-frames.ts";
import { parseConnectorFrame } from "../src/fleet/uplink-wire.ts";

const CAIRN_ID = "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d";

const stateBase = {
  type: "agent.state",
  agentId: "term-1",
  name: "lane-1",
  sessionId: "session-1",
  paneId: "w1:p1",
  parentAgentId: null,
  questionId: null,
  occurrenceId: "occurrence-1",
  state: "waiting",
} as const;

const spawnedBase = {
  type: "agent.spawned",
  requestId: "request-1",
  nodeId: "node-1",
  agentId: "term-1",
  name: "lane-1",
  sessionId: null,
  paneId: "w1:p1",
  parentAgentId: null,
  occurrenceId: "occurrence-1",
} as const;

void test("agent.state carries a Cairn agent ID exactly when it is bound", () => {
  assert.equal(agentStateSchema.safeParse({ ...stateBase, cairnAgentId: CAIRN_ID, cairnAgentIdStatus: "bound" }).success, true);
  assert.equal(agentStateSchema.safeParse({ ...stateBase, cairnAgentId: null, cairnAgentIdStatus: "bound" }).success, false);
  for (const status of ["unproven", "none", "store-unreadable"]) {
    assert.equal(agentStateSchema.safeParse({ ...stateBase, cairnAgentId: null, cairnAgentIdStatus: status }).success, true);
    assert.equal(agentStateSchema.safeParse({ ...stateBase, cairnAgentId: CAIRN_ID, cairnAgentIdStatus: status }).success, false);
  }
  assert.equal(agentStateSchema.safeParse({ ...stateBase, cairnAgentIdStatus: "confirming" }).success, false);
  assert.equal(agentStateSchema.safeParse(stateBase).success, true, "a sidecar that predates the ID still parses");
});

void test("agent.spawned carries the minted ID with its record outcome, and a reason only when unrecorded", () => {
  assert.equal(agentSpawnedSchema.safeParse({ ...spawnedBase, cairnAgentId: CAIRN_ID, cairnAgentIdStatus: "recorded" }).success, true);
  assert.equal(agentSpawnedSchema.safeParse({
    ...spawnedBase, cairnAgentId: CAIRN_ID, cairnAgentIdStatus: "unrecorded", cairnAgentIdReason: "no-store",
  }).success, true);
  assert.equal(agentSpawnedSchema.safeParse({ ...spawnedBase, cairnAgentId: CAIRN_ID, cairnAgentIdStatus: "unrecorded" }).success, false);
  assert.equal(agentSpawnedSchema.safeParse({
    ...spawnedBase, cairnAgentId: CAIRN_ID, cairnAgentIdStatus: "recorded", cairnAgentIdReason: "no-store",
  }).success, false);
});

function startReply(result: Record<string, unknown>): string {
  return JSON.stringify({
    type: "connector.action.reply",
    requestId: "request-1",
    action: "agent.start",
    outcome: "ok",
    result: { agentId: "term-1", sessionId: null, paneId: "w1:p1", ...result },
  });
}

void test("an agent.start result names its record outcome, with a reason exactly when unrecorded", () => {
  assert.doesNotThrow(() => parseConnectorFrame(startReply({ identity: "recorded" })));
  assert.doesNotThrow(() => parseConnectorFrame(startReply({ identity: "unrecorded", identityReason: "session-already-listed" })));
  assert.throws(() => parseConnectorFrame(startReply({ identity: "unrecorded" })), /identityReason/u);
  assert.throws(() => parseConnectorFrame(startReply({ identity: "recorded", identityReason: "no-store" })), /identityReason/u);
  assert.throws(() => parseConnectorFrame(startReply({ identity: "bound" })), /identity/u);
});

function listWith(fields: Record<string, unknown>): unknown {
  return {
    event: "agent.list",
    agents: [{ terminal_id: "term-1", pane_id: "w1:p1", workspace_id: "w1", agent_status: "idle", ...fields }],
  };
}

void test("a feed snapshot's stamp is strict: both fields or neither, and an ID only when bound", () => {
  const bound = parseRawFeedEvent(listWith({ cairn_agent_id: CAIRN_ID, cairn_agent_id_status: "bound" }));
  assert.equal(bound.event === "agent.list" ? bound.agents[0]?.cairn_agent_id : undefined, CAIRN_ID);
  assert.doesNotThrow(() => parseRawFeedEvent(listWith({ cairn_agent_id: null, cairn_agent_id_status: "unproven" })));
  assert.doesNotThrow(() => parseRawFeedEvent(listWith({})));
  for (const malformed of [
    { cairn_agent_id: null, cairn_agent_id_status: "bound" },
    { cairn_agent_id: CAIRN_ID, cairn_agent_id_status: "unproven" },
    { cairn_agent_id: CAIRN_ID },
    { cairn_agent_id_status: "none" },
    { cairn_agent_id: null, cairn_agent_id_status: "confirming" },
    { cairn_agent_id: "lane-1", cairn_agent_id_status: "bound" },
  ]) {
    assert.throws(() => parseRawFeedEvent(listWith(malformed)), /cairn_agent_id/u);
  }
});
