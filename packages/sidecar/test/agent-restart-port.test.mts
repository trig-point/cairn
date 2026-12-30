import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_CONNECTOR_UPLINK_MAX_BUDGET_MILLISECONDS } from "@cairn/contract/config";
import type { ConnectorActionReplyFrame, ConnectorActionRequestFrame, UplinkActionName } from "@cairn/contract/fleet";
import { CONVERSATION_CHECKS, type ConversationCheck } from "@cairn/contract/fleet";

import { UplinkActionDispatcher } from "../src/connector-uplink/action-dispatcher.ts";
import {
  MachineAuthorityRegistry,
  type AuthorityCaller,
  type AuthorityDispatcherPort,
} from "../src/connector-uplink/machine-authority.ts";
import { sendActionOnLeg } from "../src/connector-uplink/server.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { RemoteRestartPort } from "../src/restart/remote-port.ts";

const NODE_ID = "office-mac";
const OPERATOR = "operator-browser";
const SESSION_ID = "c67c2421-4c47-42ef-b73d-a7566dd5cb1b";
const PANE = "w38G:p1";
const CALLER: AuthorityCaller = { sessionKey: { nodeId: NODE_ID, sessionId: SESSION_ID }, ownerId: OPERATOR, epoch: 1 };

function world(options: Readonly<{ capabilities?: readonly UplinkActionName[]; claimLease?: boolean; waitForFence?: boolean; clock?: () => number; offersPaidModel?: true }> = {}) {
  const sentFrames: ConnectorActionRequestFrame[] = [];
  const firstFrame = Promise.withResolvers<ConnectorActionRequestFrame>();
  const actionLeg = { nodeId: NODE_ID, credentialGeneration: 1, terminals: true as const, boundPrompt: true as const, socket: {
    isOpen: () => true,
    send: (serialized: string) => {
      const frame = JSON.parse(serialized) as ConnectorActionRequestFrame;
      sentFrames.push(frame);
      firstFrame.resolve(frame);
    },
    close: () => undefined,
    terminate: () => undefined,
  } };
  const dispatcher = new UplinkActionDispatcher({
    resolveControlLeg: () => actionLeg,
    trySend: (_leg, frame, beforeSend) => sendActionOnLeg(actionLeg, frame, beforeSend),
    initialTransitAllowanceMs: 1_000,
    maxPendingActions: 8,
  });
  dispatcher.controlAdmitted(actionLeg, ["pane.occupancy", "pane.read", "pane.input", "pane.keys", "agent.prompt", "agent.start", "agent.sessions.list", "agent.switch",
    ...(options.offersPaidModel === true ? ["agent.paid-model.read" as const] : [])]);
  const startsAsked: unknown[] = [];
  const authority = new MachineAuthorityRegistry({
    managedStartRefusal: (_nodeId, start) => {
      startsAsked.push([start.paneId, start.resumeSessionId]);
      return undefined;
    },
    dispatcher: dispatcher as unknown as AuthorityDispatcherPort,
    sendOnControlLeg: () => true,
  });
  const leases = new LeaseRegistry({ ttlMs: 20_000, onListenerError: () => undefined, schedule: () => () => undefined });
  authority.observeLeases(leases);
  if (options.claimLease !== false) {
    leases.claim({ nodeId: NODE_ID, sessionId: SESSION_ID }, OPERATOR, "claim-1");
  }
  const authorityLeg = {};
  authority.controlAdmitted(NODE_ID, authorityLeg);
  const acknowledgeFence = () => authority.fenceAcknowledged(NODE_ID, authorityLeg, {
    type: "connector.fence.ack",
    fence: authority.inspect(NODE_ID).fence,
    legId: "leg-1",
    daemonGeneration: 1,
  });
  if (options.waitForFence !== true) acknowledgeFence();
  const port = new RemoteRestartPort({
    authority,
    capabilitiesFor: () => options.capabilities ?? ["agent.sessions.list"],
    callDeadlineMs: 5_000,
    startDeadlineMs: 600_000,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  });
  type ReplyOutcome = Readonly<{ outcome: "ok"; result: unknown }> | Readonly<{ outcome: "refused"; reason: unknown }>;
  const reply = (frame: ConnectorActionRequestFrame, outcome: ReplyOutcome): void => {
    dispatcher.replyReceived(actionLeg, {
      type: "connector.action.reply",
      requestId: frame.requestId,
      action: frame.action,
      ...outcome,
    } as unknown as ConnectorActionReplyFrame);
  };
  const raiseFence = () => authority.credentialGenerationChanged([NODE_ID]);
  return { port, raiseFence, startsAsked, sentFrames, reply, acknowledgeFence, dispatcher, firstFrame: firstFrame.promise };
}

async function nextFrame(target: ReturnType<typeof world>, count: number): Promise<ConnectorActionRequestFrame> {
  for (let turn = 0; turn < 10_000 && target.sentFrames.length < count; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  const frame = target.sentFrames[count - 1];
  assert.ok(frame !== undefined, `frame ${String(count)} was never sent`);
  return frame;
}

void test("only a complete list that lacks the conversation proves it is not held", async () => {
  const listing = async (
    result: Readonly<{ entries: readonly Readonly<{ sessionId: string; title: string; lastActiveAt: string }>[]; olderCount: number; complete: boolean; unreadable: number; conversation?: ConversationCheck }>,
  ): Promise<string> => {
    const target = world();
    const pending = target.port.holdsConversation(NODE_ID, "claude", "/work/scratch", SESSION_ID);
    const frame = await nextFrame(target, 1);
    assert.deepEqual([frame.action, frame.payload], ["agent.sessions.list", { kind: "claude", workingDirectory: "/work/scratch", sessionId: SESSION_ID }]);
    target.reply(frame, { outcome: "ok", result });
    return await pending;
  };
  const entry = { sessionId: SESSION_ID, title: "scratch", lastActiveAt: "2026-10-09T16:30:00.000Z" };
  const other = { ...entry, sessionId: "9d3b0c1e-0000-4000-8000-000000000000" };
  assert.equal(await listing({ entries: [other, entry], olderCount: 0, complete: true, unreadable: 0 }), "held");
  assert.equal(await listing({ entries: [other], olderCount: 0, complete: true, unreadable: 0 }), "not-held");
  assert.equal(await listing({ entries: [other], olderCount: 3, complete: true, unreadable: 0 }), "unknown");
  assert.equal(await listing({ entries: [other], olderCount: 0, complete: false, unreadable: 0 }), "unknown");
  assert.equal(await listing({ entries: [other], olderCount: 0, complete: true, unreadable: 1 }), "unknown");
  const answer = { entries: [], olderCount: 0, complete: false, unreadable: 0 };
  for (const conversation of CONVERSATION_CHECKS) {
    assert.equal(await listing({ ...answer, conversation }), conversation, "the machine's own answer");
  }
  const unlisted = world({ capabilities: [] });
  assert.equal(await unlisted.port.holdsConversation(NODE_ID, "claude", "/work/scratch", SESSION_ID), "unknown");
  assert.equal(unlisted.sentFrames.length, 0);
});

void test("the paid model question passes on its machine's answer, and is unreadable when the machine gives none", async () => {
  const question = { name: "work", model: "gpt-5.5" };
  const old = world();
  assert.deepEqual(await old.port.readPaidModel(NODE_ID, question), { answer: "unreadable" });
  assert.equal(old.sentFrames.length, 0);

  const target = world({ offersPaidModel: true });
  const served = { answer: "served", route: { label: "paid-work", revision: "a".repeat(64) } };
  const rows = [[{ outcome: "ok", result: served }, served], [{ outcome: "ok", result: { answer: "not-served" } }, { answer: "not-served" }],
    [{ outcome: "refused", reason: { code: "busy" } }, { answer: "unreadable" }]] as const;
  for (const [index, [reply, expected]] of rows.entries()) {
    const read = target.port.readPaidModel(NODE_ID, question);
    const frame = await nextFrame(target, index + 1);
    assert.deepEqual([frame.action, frame.payload], ["agent.paid-model.read", question]);
    target.reply(frame, reply);
    assert.deepEqual(await read, expected);
  }
});

void test("a switch's end goes out as the operator's own act, and its wrap-up prompt reports what became of it", async () => {
  const rig = world();
  const at = { paneId: PANE, terminalId: "terminal", sessionId: "session" };
  const leg = rig.port.connection(NODE_ID)!;
  const prompted = rig.port.promptWrapUp(NODE_ID, CALLER, at, "wrap up", leg, "claude");
  const prompt = await rig.firstFrame;
  // What the machine must find, so that it refuses to type over anything else.
  assert.partialDeepStrictEqual(prompt.payload,
    { verifySubmission: true, composerGuard: true, inputLineCheck: true, expectedAgent: { sessionId: "session", terminalId: "terminal" } });
  rig.reply(prompt, { outcome: "ok", result: { accepted: true, submission: "held" } });
  assert.deepEqual(await prompted, { kind: "done", submission: "held" });
  const saved = { id: "switch", permissionMode: "bypass", state: "waiting" } as const;
  const ended = rig.port.switchStep(NODE_ID, CALLER, { step: "end", switchId: "switch" }, leg);
  assert.equal(rig.sentFrames.length, 2, "the end was sent");
  // The machine's uplink refuses an action that asks for more than a minute.
  assert.ok(rig.sentFrames[1]!.budgetMs <= DEFAULT_CONNECTOR_UPLINK_MAX_BUDGET_MILLISECONDS, `end budget ${String(rig.sentFrames[1]!.budgetMs)}`);
  rig.reply(rig.sentFrames[1]!, { outcome: "ok", result: { switch: saved } });
  assert.deepEqual(await ended, { kind: "done", switch: saved });
  const escaped = rig.port.escapeQuestion(NODE_ID, CALLER, at, leg);
  const keys = await nextFrame(rig, 3);
  assert.partialDeepStrictEqual(keys, { action: "pane.keys", payload: { expectedTerminalId: "terminal" } });
  rig.reply(keys, { outcome: "refused", reason: { code: "not-found" } });
  assert.deepEqual(await escaped, { kind: "refused", code: "not-found" });
  // A write meant for another connection is not sent over the current one.
  assert.deepEqual(await rig.port.switchStep(NODE_ID, CALLER, { step: "cancel", switchId: "switch" }, {}),
    { kind: "refused", code: "stale-daemon-generation" });
  assert.equal(rig.sentFrames.length, 3);
  for (const write of [rig.port.promptWrapUp(NODE_ID, CALLER, at, "wrap up", {}, "claude"), rig.port.escapeQuestion(NODE_ID, CALLER, at, {})]) {
    assert.deepEqual(await write, { kind: "refused", code: "stale-daemon-generation" });
  }
  assert.equal(rig.sentFrames.length, 3);
});

void test("a Muse wrap-up requires the input line to be empty", async () => {
  const rig = world();
  const at = { paneId: PANE, terminalId: "terminal", sessionId: "session" };
  const prompted = rig.port.promptWrapUp(NODE_ID, CALLER, at, "wrap up", rig.port.connection(NODE_ID)!, "muse");
  const frame = await rig.firstFrame;
  rig.reply(frame, { outcome: "ok", result: { accepted: true, submission: "held" } });
  assert.deepEqual(await prompted, { kind: "done", submission: "held" });
  assert.partialDeepStrictEqual(frame.payload, { requireEmptyInputLine: true, composerGuard: true, inputLineCheck: true,
    expectedAgent: { sessionId: "session", terminalId: "terminal" } });
});
