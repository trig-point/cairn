import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import type { AgentForgetMessage, AgentSpawnedMessage, ServerMessage } from "@cairn/contract";
import {
  type ConnectorActionRequestFrame,
  type UplinkActionName,
} from "@cairn/contract/fleet";
import { UplinkActionDispatcher } from "../src/connector-uplink/action-dispatcher.ts";
import {
  MachineAuthorityRegistry,
  type AuthorityDispatcherPort,
} from "../src/connector-uplink/machine-authority.ts";
import type { KillTargetRecord } from "../src/feed/index.ts";
import { AgentForgetHandler } from "../src/forget/index.ts";
import { LaneReservations } from "../src/spawn/reservations.ts";

const NODE_ID = "office-mac";
const OPERATOR = "operator-browser";

const capturedFrames = JSON.parse(
  await readFile(
    new URL("../../connector/test/fixtures/agent-forget-daemon-frames.json", import.meta.url),
    "utf8",
  ),
) as Readonly<{
  forgetSessionless: Readonly<{
    terminalId: string;
    agentName: string;
    listBefore: Readonly<{ reply: Readonly<{ result: Readonly<{ agents: readonly unknown[] }> }> }>;
    listAfter: Readonly<{ reply: Readonly<{ result: Readonly<{ agents: readonly unknown[] }> }> }>;
  }>;
}>;
const captured = capturedFrames.forgetSessionless;

function forgetMessage(): AgentForgetMessage {
  return {
    type: "agent.forget",
    requestId: "forget-1",
    nodeId: NODE_ID,
    agentId: captured.terminalId,
    occurrenceId: "occurrence-1",
    paneId: "w1TT:p1",
    agentName: captured.agentName,
  };
}

function sessionlessRecord(): KillTargetRecord {
  return {
    occurrenceId: "occurrence-1",
    paneId: "w1TT:p1",
    sessionId: undefined,
    stateChangeSeq: 2_452,
    generation: 1,
    announced: true,
    terminalId: captured.terminalId,
    agentStatus: "unknown",
  };
}

function world(options: Readonly<{
  capabilities?: readonly UplinkActionName[];
  connected?: boolean;
  record?: KillTargetRecord | undefined;
  reservations?: LaneReservations;
}> = {}) {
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
  dispatcher.controlAdmitted(actionLeg, ["agent.forget"]);
  const authority = new MachineAuthorityRegistry({
    dispatcher: dispatcher as unknown as AuthorityDispatcherPort,
    sendOnControlLeg: () => true,
  });
  const authorityLeg = {};
  authority.controlAdmitted(NODE_ID, authorityLeg);
  authority.fenceAcknowledged(NODE_ID, authorityLeg, {
    type: "connector.fence.ack",
    fence: authority.inspect(NODE_ID).fence,
    legId: "leg-1",
    daemonGeneration: 1,
  });
  const record = "record" in options ? options.record : sessionlessRecord();
  const handler = new AgentForgetHandler({
    authority,
    feed: { lookupKillTarget: () => record },
    capabilitiesFor: () => options.capabilities ?? ["agent.forget", "pane.close"],
    isConnectedFor: () => options.connected ?? true,
    callDeadlineMs: 5_000,
    reservations: options.reservations,
  });
  return { actionLeg, dispatcher, handler, sentFrames };
}

async function flushTurns(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}


function resultKind(response: ServerMessage): string {
  assert.equal(response.type, "agent.forget.result", JSON.stringify(response));
  if (response.type !== "agent.forget.result") {
    throw new Error("expected an agent.forget.result");
  }
  assert.equal(response.requestId, "forget-1");
  assert.equal(response.agentId, captured.terminalId);
  return response.kind;
}

void test("a sessionless agent's forget reaches its connector once and returns the connector's kind", async () => {
  const { actionLeg, dispatcher, handler, sentFrames } = world();

  const pending = handler.handle(forgetMessage(), OPERATOR);
  await flushTurns();
  assert.equal(sentFrames.length, 1);
  const frame = sentFrames[0];
  if (frame === undefined) {
    throw new Error("expected one action frame");
  }
  assert.equal(frame.action, "agent.forget");
  assert.deepEqual(frame.payload, {
    agentId: captured.terminalId,
    paneId: "w1TT:p1",
    expectedStateChangeSeq: 2_452,
    agentName: captured.agentName,
  });

  dispatcher.replyReceived(actionLeg, {
    type: "connector.action.reply",
    requestId: frame.requestId,
    action: "agent.forget",
    outcome: "ok",
    result: { kind: "pane_closed" },
  });
  assert.equal(resultKind(await pending), "pane_closed");
});

void test("connector-confirmed Forget releases the matching start and retains its saved reply", async context => {
  const reservations = LaneReservations.open(":memory:", undefined, () => assert.fail("No capacity reading is needed"));
  context.after(() => reservations.close());
  const message = forgetMessage();
  const identity = { requestId: "start", name: captured.agentName, kind: "codex" };
  const caller = { admissionOwner: OPERATOR };
  const claim = reservations.claim(identity, caller, true);
  assert.ok("reserve" in claim);
  const hold = claim.reserve(NODE_ID, { label: "Own login", revision: "a".repeat(64) });
  hold.beforeCreate();
  hold.bind({ paneId: message.paneId, terminalId: message.agentId, workspaceId: "workspace" });
  hold.beforeStart({});
  const reply: AgentSpawnedMessage = { type: "agent.spawned", requestId: "start", nodeId: NODE_ID,
    name: identity.name, paneId: message.paneId, agentId: message.agentId, occurrenceId: message.occurrenceId,
    parentAgentId: null, sessionId: null };
  hold.finish(reply);
  const { actionLeg, dispatcher, handler, sentFrames } = world({ reservations });
  const forget = async (kind: "unknown_agent" | "pane_closed") => {
    const pending = handler.handle(message, OPERATOR);
    await flushTurns();
    assert.ok(reservations.previewStartRelease(NODE_ID, hold.id));
    const frame = sentFrames.at(-1)!;
    dispatcher.replyReceived(actionLeg, { type: "connector.action.reply", requestId: frame.requestId,
      action: "agent.forget", outcome: "ok", result: { kind } });
    assert.equal(resultKind(await pending), kind);
  };
  await forget("unknown_agent");
  await forget("pane_closed");
  assert.equal(reservations.previewStartRelease(NODE_ID, hold.id), undefined);
  const replay = reservations.readManaged(identity, caller);
  assert.ok(replay);
  assert.partialDeepStrictEqual(await replay.replay(undefined, { owner: OPERATOR }), { reply });
});

void test("an agent the fleet holds with a session is live_agent and nothing is sent", async () => {
  const { handler, sentFrames } = world({ record: { ...sessionlessRecord(), sessionId: "session-1" } });

  assert.equal(resultKind(await handler.handle(forgetMessage(), OPERATOR)), "live_agent");
  assert.deepEqual(sentFrames, []);
});

void test("a forget for an earlier launch on a reused terminal id is unknown_agent and nothing is sent", async () => {
  const { handler, sentFrames } = world({ record: { ...sessionlessRecord(), occurrenceId: "occurrence-successor" } });

  assert.equal(resultKind(await handler.handle(forgetMessage(), OPERATOR)), "unknown_agent");
  assert.deepEqual(sentFrames, []);
});

void test("a connector's own refusal sentence reaches the page in place of the code", async () => {
  const { actionLeg, dispatcher, handler, sentFrames } = world();

  const pending = handler.handle(forgetMessage(), OPERATOR);
  await flushTurns();
  dispatcher.replyReceived(actionLeg, {
    type: "connector.action.reply",
    requestId: sentFrames[0]!.requestId,
    action: "agent.forget",
    outcome: "refused",
    reason: { code: "internal", cause: "Could not check whether Muse is still running" },
  });
  const response = await pending;
  assert.equal(response.type, "error", JSON.stringify(response));
  assert.match(response.type === "error" ? response.message : "", /refused by its machine: Could not check whether Muse is still running$/u);
});
