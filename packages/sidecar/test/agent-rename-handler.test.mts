import assert from "node:assert/strict";
import test from "node:test";
import type { AgentRenameMessage, ServerMessage } from "@cairn/contract";
import type { ConnectorActionRequestFrame, UplinkActionName } from "@cairn/contract/fleet";
import { UplinkActionDispatcher } from "../src/connector-uplink/action-dispatcher.ts";
import {
  MachineAuthorityRegistry,
  type AuthorityDispatcherPort,
} from "../src/connector-uplink/machine-authority.ts";
import type { KillTargetRecord } from "../src/feed/index.ts";
import { LeaseRegistry, occurrenceLeaseKey, type LeaseKey } from "../src/lease/index.ts";
import { AgentRenameHandler } from "../src/rename/index.ts";

const NODE_ID = "office-mac";
const OPERATOR = "operator-browser";
const SESSION_ID = "session-1";
const FEED_DUE_MS = 30_000;

function renameMessage(overrides: Partial<AgentRenameMessage> = {}): AgentRenameMessage {
  return {
    type: "agent.rename",
    requestId: "rename-1",
    nodeId: NODE_ID,
    agentId: "terminal-1",
    occurrenceId: "occurrence-1",
    epoch: 1,
    name: "web-lane",
    ...overrides,
  };
}

function liveRecord(overrides: Partial<KillTargetRecord> = {}): KillTargetRecord {
  return {
    occurrenceId: "occurrence-1",
    paneId: "w1TT:p1",
    sessionId: SESSION_ID,
    generation: 1,
    announced: true,
    terminalId: "terminal-1",
    agentStatus: "idle",
    ...overrides,
  };
}

function world(options: Readonly<{
  capabilities?: readonly UplinkActionName[];
  record?: KillTargetRecord | undefined;
  leaseKey?: LeaseKey | "none";
}> = {}) {
  const feed = { record: "record" in options ? options.record : liveRecord() };
  const sentFrames: ConnectorActionRequestFrame[] = [];
  const actionLeg = { nodeId: NODE_ID, credentialGeneration: 1 };
  const dispatcher = new UplinkActionDispatcher({
    resolveControlLeg: () => actionLeg,
    trySend: (_leg, frame) => {
      sentFrames.push(frame);
      return { sent: true };
    },
    initialTransitAllowanceMs: 1_000,
    maxPendingActions: 4,
  });
  dispatcher.controlAdmitted(actionLeg, ["agent.rename"]);
  const authority = new MachineAuthorityRegistry({
    dispatcher: dispatcher as unknown as AuthorityDispatcherPort,
    sendOnControlLeg: () => true,
  });
  const leases = new LeaseRegistry({ ttlMs: 20_000, onListenerError: () => undefined, schedule: () => () => undefined });
  authority.observeLeases(leases);
  const leaseKey = options.leaseKey ?? { nodeId: NODE_ID, sessionId: SESSION_ID };
  if (leaseKey !== "none") {
    const granted = leases.claim(leaseKey, OPERATOR, "claim-1");
    assert.equal(granted.type, "lease.granted");
  }
  const authorityLeg = {};
  authority.controlAdmitted(NODE_ID, authorityLeg);
  authority.fenceAcknowledged(NODE_ID, authorityLeg, {
    type: "connector.fence.ack",
    fence: authority.inspect(NODE_ID).fence,
    legId: "leg-1",
    daemonGeneration: 1,
  });
  const handler = new AgentRenameHandler({
    authority,
    feed: { lookupKillTarget: () => feed.record },
    leases,
    capabilitiesFor: () => options.capabilities ?? ["agent.rename"],
    isConnectedFor: () => true,
    callDeadlineMs: 5_000,
    feedDueMs: FEED_DUE_MS,
  });
  return { actionLeg, dispatcher, feed, handler, leases, sentFrames };
}

async function untilSent(target: ReturnType<typeof world>, pending: Promise<ServerMessage>): Promise<ConnectorActionRequestFrame> {
  let answered: unknown;
  void pending.then((response) => { answered = response; }, (error: unknown) => { answered = error; });
  while (target.sentFrames.length === 0) {
    assert.equal(answered, undefined, `answered without sending: ${JSON.stringify(answered)}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
  return target.sentFrames[0]!;
}

function renameResult(response: ServerMessage): Readonly<{ outcome: string; name: string }> {
  assert.equal(response.type, "agent.rename.result", JSON.stringify(response));
  if (response.type !== "agent.rename.result") {
    throw new Error("expected an agent.rename.result");
  }
  assert.equal(response.requestId, "rename-1");
  assert.equal(response.occurrenceId, "occurrence-1");
  assert.equal(response.feedDueMs, FEED_DUE_MS);
  return { outcome: response.outcome, name: response.name };
}

void test("a sessionless agent is renamed under its occurrence lease", async () => {
  const target = world({
    record: liveRecord({ sessionId: undefined }),
    leaseKey: occurrenceLeaseKey(NODE_ID, "occurrence-1"),
  });
  const pending = target.handler.handle(renameMessage(), OPERATOR);
  const frame = await untilSent(target, pending);
  assert.ok(frame.action === "agent.rename");
  assert.deepEqual(frame.payload.occupant, { terminalId: "terminal-1", sessionId: null });
  target.dispatcher.replyReceived(target.actionLeg, {
    type: "connector.action.reply",
    requestId: frame.requestId,
    action: "agent.rename",
    outcome: "ok",
    result: { name: "web-lane" },
  });
  assert.equal(renameResult(await pending).outcome, "renamed");
});

void test("a pane reused after the record was read is checked against the agent the request meant", async () => {
  const target = world();
  const pending = target.handler.handle(renameMessage(), OPERATOR);
  target.feed.record = liveRecord({ occurrenceId: "occurrence-2", terminalId: "terminal-2", sessionId: "session-2" });
  const frame = await untilSent(target, pending);
  assert.ok(frame.action === "agent.rename");
  assert.deepEqual(frame.payload.occupant, { terminalId: "terminal-1", sessionId: SESSION_ID });
  target.dispatcher.replyReceived(target.actionLeg, {
    type: "connector.action.reply",
    requestId: frame.requestId,
    action: "agent.rename",
    outcome: "refused",
    reason: { code: "not-found" },
  });
  const response = await pending;
  assert.equal(response.type === "error" ? response.code : response.type, "target-not-found");
});

void test("a rename without the lease is refused with no-lease and nothing is sent", async () => {
  const target = world({ leaseKey: "none" });
  const response = await target.handler.handle(renameMessage(), OPERATOR);
  assert.equal(response.type, "error");
  assert.equal(response.type === "error" ? response.code : undefined, "no-lease");
  assert.equal(target.sentFrames.length, 0);
});

void test("herdr's refusals come back as results the rename field can show", async () => {
  const cases = [
    ["name-taken", "name-taken"],
    ["invalid-name", "invalid-name"],
    ["busy", "agent-starting"],
  ] as const;
  for (const [code, outcome] of cases) {
    const target = world();
    const pending = target.handler.handle(renameMessage(), OPERATOR);
    const frame = await untilSent(target, pending);
    target.dispatcher.replyReceived(target.actionLeg, {
      type: "connector.action.reply",
      requestId: frame.requestId,
      action: "agent.rename",
      outcome: "refused",
      reason: { code },
    });
    assert.equal(renameResult(await pending).outcome, outcome, code);
  }
});

void test("a rename takes over an agent another browser holds and is dispatched once", async () => {
  const target = world({ leaseKey: "none" });
  const key = { nodeId: NODE_ID, sessionId: SESSION_ID };
  target.leases.claim(key, "other-browser", "claim-other");
  const pending = target.handler.handle(renameMessage(), OPERATOR, undefined, (leaseKey) => {
    const grant = target.leases.claim(leaseKey, OPERATOR, "rename-1", { takeover: true });
    assert.ok(grant.type === "lease.granted");
    return { epoch: grant.epoch };
  });
  const frame = await untilSent(target, pending);
  target.dispatcher.replyReceived(target.actionLeg, {
    type: "connector.action.reply", requestId: frame.requestId, action: "agent.rename", outcome: "ok", result: { name: "web-lane" },
  });
  assert.equal(renameResult(await pending).outcome, "renamed");
  assert.equal(target.sentFrames.length, 1);
});

void test("a rename whose take-over is refused answers with that refusal and sends nothing", async () => {
  const target = world({ leaseKey: "none" });
  const refusal = { type: "error", requestId: "rename-1", code: "unauthorized", message: "refused" } as const;
  assert.deepEqual(await target.handler.handle(renameMessage(), OPERATOR, undefined, () => refusal), refusal);
  assert.equal(target.sentFrames.length, 0);
});
