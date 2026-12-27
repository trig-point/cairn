import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { DEFAULT_CONNECTOR_UPLINK_MAX_BUDGET_MILLISECONDS } from "@cairn/contract/config";
import type { ConnectorActionReplyFrame, ConnectorActionRequestFrame, UplinkActionName } from "@cairn/contract/fleet";
import { CONVERSATION_CHECKS, type ConversationCheck } from "@cairn/contract/fleet";

import { BulkMoveStore } from "../src/bulk-moves.ts";
import { UplinkActionDispatcher } from "../src/connector-uplink/action-dispatcher.ts";
import {
  MachineAuthorityRegistry,
  type AuthorityCaller,
  type AuthorityDispatcherPort,
} from "../src/connector-uplink/machine-authority.ts";
import { sendActionOnLeg } from "../src/connector-uplink/server.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { RemoteRestartPort } from "../src/restart/remote-port.ts";
import { Launches } from "../src/spawn/launches.ts";
import { composeRestartLaunches } from "../src/compose.ts";
import { readFleetOccupancy } from "../src/feed/lane-counts.ts";
import { LaneReservations } from "../src/spawn/reservations.ts";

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

void test("the exit, Enter, the wrap-up and the relaunch go out as the lease holder's writes", async () => {
  const target = world();
  const typed = target.port.sendText(NODE_ID, CALLER, PANE, "/exit");
  const typeFrame = await nextFrame(target, 1);
  assert.deepEqual([typeFrame.action, typeFrame.payload], ["pane.input", { paneId: PANE, text: "/exit" }]);
  target.reply(typeFrame, { outcome: "ok", result: { accepted: true } });
  assert.deepEqual(await typed, { kind: "done" });

  const entered = target.port.sendKeys(NODE_ID, CALLER, PANE, ["Enter"]);
  const keysFrame = await nextFrame(target, 2);
  assert.deepEqual([keysFrame.action, keysFrame.payload], ["pane.keys", { paneId: PANE, keys: ["Enter"] }]);
  target.reply(keysFrame, { outcome: "refused", reason: { code: "not-found" } });
  assert.deepEqual(await entered, { kind: "refused", code: "not-found" });

  let sent = 0;
  const started = target.port.start(NODE_ID, CALLER, { paneId: PANE, name: "lane", kind: "claude", args: [], resumeSessionId: SESSION_ID },
    undefined, undefined, () => { sent += 1; });
  const startFrame = await nextFrame(target, 3);
  assert.equal(sent, 1, "the port says when the start is sent");
  assert.deepEqual(target.startsAsked, [[PANE, SESSION_ID]], "the host is asked about the pane and the conversation");
  assert.equal(startFrame.action, "agent.start");
  assert.ok(startFrame.budgetMs <= 300_000, `budget ${String(startFrame.budgetMs)} is within the connector's ceiling`);
  target.reply(startFrame, { outcome: "refused", reason: { code: "session-live" } });
  assert.deepEqual(await started, { kind: "refused", code: "session-live" });
});

void test("a restart write waiting for the connector fence loses expired approval", async () => {
  const target = world({ waitForFence: true });
  const expiresAt = 2_000;
  let now = 1_000;
  const caller = { ...CALLER, operatorCurrent: () => now < expiresAt };
  const pending = target.port.sendKeys(NODE_ID, caller, PANE, ["Enter"]);
  now = expiresAt;
  target.acknowledgeFence();
  const result = await Promise.race([pending, target.firstFrame]);
  if ("action" in result) target.reply(result, { outcome: "ok", result: { accepted: true } });
  assert.deepEqual(await pending, { kind: "refused", code: "operator-session-required" });
  assert.deepEqual(target.sentFrames, []);
});

void test("restart writes the launch before sending the action frame", async (context) => {
  const target = world();
  const database = new DatabaseSync(":memory:");
  context.after(() => database.close());
  const launches = new Launches(database);
  const started = target.port.start(NODE_ID, CALLER, { paneId: PANE, name: "lane", kind: "claude", args: [] }, undefined,
    () => launches.transaction(() => launches.insert("restart-launch", { nodeId: NODE_ID, generation: 1, management: false },
      { agentName: "lane", harness: "claude" })));
  const frame = await nextFrame(target, 1);
  const saved = launches.read("restart-launch");
  target.reply(frame, { outcome: "ok", result: { agentId: "terminal", sessionId: SESSION_ID, paneId: PANE } });
  assert.equal((await started).kind, "done");
  assert.partialDeepStrictEqual(saved, { nodeId: NODE_ID, generation: 1, phase: "pending" });
  const member = composeRestartLaunches(undefined, () => undefined);
  const payload = { paneId: PANE, name: "lane", kind: "claude" as const, args: [] };
  member.requireLaunchSlot?.(NODE_ID);
  const untracked = target.port.start(NODE_ID, CALLER, payload, undefined, () => { member.trackLaunch?.(NODE_ID, payload, "terminal", "old"); });
  target.reply(await nextFrame(target, 2), { outcome: "ok", result: { agentId: "terminal", sessionId: SESSION_ID, paneId: PANE } });
  assert.equal((await untracked).kind, "done");
});

void test("expiry while preparing a connector frame leaves its effect unsent", async (context) => {
  let operatorCurrent = true;
  const target = world();
  const database = new DatabaseSync(":memory:");
  context.after(() => database.close());
  const moves = new BulkMoveStore(database);
  const admission = moves.restarts.start(NODE_ID, { paneId: PANE, sessionId: SESSION_ID }, () => true);
  admission?.stopped();
  const effect = admission?.effect("relaunch");
  assert.ok(admission !== undefined && effect !== undefined);
  const payload = { paneId: PANE, name: "lane", kind: "claude" as const, args: [], resumeSessionId: SESSION_ID };
  const serializingPayload = {
    ...payload, toJSON() {
      operatorCurrent = false;
      return payload;
    },
  };
  const request = target.port.start(NODE_ID, { ...CALLER, operatorCurrent: () => operatorCurrent }, serializingPayload, effect);
  const result = await Promise.race([request, target.firstFrame]);
  if ("action" in result) target.reply(result, { outcome: "ok", result: { agentId: "terminal", sessionId: SESSION_ID, paneId: PANE } });
  assert.deepEqual(await request, { kind: "refused", code: "operator-session-required" });
  assert.deepEqual(target.sentFrames, []);
  admission.finish();
  assert.equal(moves.restarts.running(NODE_ID), false);
});

void test("a restart action whose budget expires during admission sends nothing", async (context) => {
  let now = 0;
  const target = world({ clock: () => now });
  const database = new DatabaseSync(":memory:");
  context.after(() => database.close());
  const moves = new BulkMoveStore(database);
  const admission = moves.restarts.start(NODE_ID, { paneId: PANE, sessionId: SESSION_ID }, () => {
    now = 5_000;
    return true;
  });
  assert.ok(admission);
  const effect = admission.effect("enter");
  assert.ok(effect);
  now = 0;
  const request = target.port.sendKeys(NODE_ID, { ...CALLER, operatorCurrent: () => true }, PANE, ["Enter"], effect);
  const result = await Promise.race([request, target.firstFrame]);
  if ("action" in result) target.reply(result, { outcome: "ok", result: { accepted: true } });
  assert.deepEqual(await request, { kind: "refused", code: "deadline" });
  assert.deepEqual(target.sentFrames, []);
  assert.deepEqual(target.dispatcher.unresolvedMutations(NODE_ID), []);
  admission.finish();
  assert.equal(moves.restarts.running(NODE_ID), false);
});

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

void test("a relaunch names a fence raise or an expired fence wait, not a lost right", async () => {
  const target = world();
  const payload = { paneId: PANE, name: "lane", kind: "claude" as const, args: [], resumeSessionId: SESSION_ID };
  const raised = target.port.start(NODE_ID, CALLER, payload, undefined, () => { target.raiseFence(); });
  assert.deepEqual(await raised, { kind: "refused", code: "stale-fence" });
  assert.deepEqual(target.sentFrames, []);
  const waiting = target.port.start(NODE_ID, CALLER, payload, undefined, undefined, undefined, { leftMs: 1, minimumMs: 0 });
  assert.deepEqual(await waiting, { kind: "refused", code: "fence-wait-expired" });
  assert.deepEqual(target.sentFrames, []);
});

void test("a repeat with too little time left after the fence wait is not sent", async () => {
  const target = world();
  const payload = { paneId: PANE, name: "lane", kind: "claude" as const, args: [], resumeSessionId: SESSION_ID };
  const late = target.port.start(NODE_ID, CALLER, payload, undefined, undefined, undefined, { leftMs: 19_999, minimumMs: 20_000 });
  assert.deepEqual(await late, { kind: "refused", code: "fence-wait-expired" });
  assert.deepEqual(target.sentFrames, []);
});

void test("only a pane the machine reads as empty counts as empty for a repeat", async () => {
  const target = world();
  for (const [count, status, empty] of [[1, "empty", true], [2, "occupied", false], [3, "unknown", false]] as const) {
    const read = target.port.paneEmpty(NODE_ID, PANE);
    target.reply(await nextFrame(target, count), { outcome: "ok", result: { status } });
    assert.equal(await read, empty, status);
  }
});

void test("a refused relaunch gives its launch slot back", (context) => {
  const reservations = LaneReservations.open(":memory:", undefined, () => readFleetOccupancy([], [], 0, 0, 0));
  context.after(() => reservations.close());
  const tracking = composeRestartLaunches(reservations, (nodeId) => ({ nodeId, generation: 1, management: true }));
  const payload = { paneId: PANE, name: "lane", kind: "claude" as const, args: [], cairnAgentId: "0f8f5d9e-3c2b-4a1d-9e8f-7a6b5c4d3e2f" };
  tracking.trackLaunch?.(NODE_ID, payload, "terminal", "old")?.(undefined, undefined, true);
  assert.doesNotThrow(() => tracking.requireLaunchSlot?.(NODE_ID));
  tracking.trackLaunch?.(NODE_ID, payload, "terminal", "old")?.(undefined);
  assert.throws(() => tracking.requireLaunchSlot?.(NODE_ID), "a start with no answer keeps the slot");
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
  const prompted = rig.port.promptWrapUp(NODE_ID, CALLER, at, "wrap up", leg);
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
  for (const write of [rig.port.promptWrapUp(NODE_ID, CALLER, at, "wrap up", {}), rig.port.escapeQuestion(NODE_ID, CALLER, at, {})]) {
    assert.deepEqual(await write, { kind: "refused", code: "stale-daemon-generation" });
  }
  assert.equal(rig.sentFrames.length, 3);
});
