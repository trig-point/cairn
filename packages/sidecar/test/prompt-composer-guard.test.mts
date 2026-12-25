import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import test from "node:test";
import type { AgentStateMessage, ServerMessage, SessionPromptMessage } from "@cairn/contract";
import type { UplinkActionName } from "@cairn/contract/fleet";
import type { FeedConsumer } from "../src/feed/index.ts";
import {
  SessionInputHandler,
  type InputOrigin,
} from "../src/input/index.ts";
import { RemoteInputPort } from "../src/input/remote-port.ts";
import { LeaseRegistry, type LeaseScheduler } from "../src/lease/index.ts";
import { REPORT_HOLD_MS, ReportPrompts } from "../src/router/report-prompts.ts";
import { TEST_HANG_CEILING_MILLISECONDS } from "./helpers.mts";
import { drainMicrotasks, SteppedClock } from "./spawn-stages-harness.mts";

const NODE_ID = "node-a";
const SESSION_ID = "session-a";
const PANE_ID = "pane-a";
const OWNER_ID = "owner-a";
const NO_EXPIRY_SCHEDULER: LeaseScheduler = () => () => undefined;
const REMOTE_CAPABILITIES = ["pane.input", "agent.prompt", "pane.keys"] as const satisfies readonly UplinkActionName[];
const hang = { timeout: TEST_HANG_CEILING_MILLISECONDS };

type Settlement =
  | Readonly<{ outcome: "ok"; submission?: "held" }>
  | Readonly<{ outcome: "refused"; code: string }>
  | Readonly<{ outcome: "unknown" }>;

/** A remote port over a fake authority that records each payload and settles as told. */
function remotePort(settlement: Settlement, capabilities: readonly UplinkActionName[] = REMOTE_CAPABILITIES): Readonly<{ remote: RemoteInputPort; payloads: unknown[] }> {
  const payloads: unknown[] = [];
  const remote = new RemoteInputPort({
    authority: {
      dispatch: (_nodeId, _caller, action, payload) => {
        payloads.push(payload);
        const settled = settlement.outcome === "ok"
          ? { requestId: "uplink-1", action, outcome: "ok" as const, cause: "reply", result: { accepted: true, submission: settlement.submission } }
          : settlement.outcome === "refused"
            ? { requestId: "uplink-1", action, outcome: "refused" as const, cause: "reply", reason: { code: settlement.code } }
            : { requestId: "uplink-1", action, outcome: "unknown" as const, cause: "reply-timeout" };
        return {
          kind: "dispatched" as const,
          settled: Promise.resolve({ settlement: settled, provenance: "not-applicable" as const }),
        } as never;
      },
    },
    capabilitiesFor: () => capabilities,
    callDeadlineMs: 2_000,
    clock: () => 1_000,
  });
  return { remote, payloads };
}

/**
 * Reports simulate an already-working agent whose feed state stays fixed, so only a receipt can settle them.
 */
function handlerOver(remote: RemoteInputPort, inputState?: AgentStateMessage["state"], screen = "", onRead?: () => void,
  report?: { leases: LeaseRegistry; questionOpen: boolean }, onFollowUpWritten?: () => void): SessionInputHandler {
  const leases = report?.leases ?? new LeaseRegistry({ ttlMs: 10_000, schedule: NO_EXPIRY_SCHEDULER });
  if (report === undefined) {
    assert.equal(leases.claim({ nodeId: NODE_ID, sessionId: SESSION_ID }, OWNER_ID, "claim-1").type, "lease.granted");
  }
  const workingListeners: Array<(working: boolean) => void> = [];
  return new SessionInputHandler({
    leases,
    ...(onFollowUpWritten === undefined ? {} : { onFollowUpWritten }),
    locator: { locate: () => ({ paneId: PANE_ID }) },
    occurrenceLocator: { locateOccurrence: () => ({ paneId: PANE_ID, agentId: "agent-a", sessionId: SESSION_ID }) },
    port: {
      sendText: (...callArguments) => remote.sendText(...callArguments),
      sendKeys: (...callArguments) => remote.sendKeys(...callArguments),
      submitPrompt: async (...callArguments) => {
        await remote.submitPrompt(...callArguments);
        if (report === undefined) for (const listener of workingListeners) listener(true);
      },
    },
    observer: { readRecent: () => { onRead?.(); return Promise.resolve(screen); } },
    activity: {
      watchSession: (_nodeId, _sessionId, listener) => {
        listener(report !== undefined);
        workingListeners.push(listener);
        return () => undefined;
      },
      watchAgent: () => () => undefined,
    },
    deliveryTimeoutMs: 60_000,
    pollIntervalMs: 60_000,
    observationLines: 40,
    now: () => 0,
    timer: () => () => undefined,
    questionNeedsOpen: () => report?.questionOpen === true,
    ...(inputState === undefined ? {} : { inputStateFor: () => inputState }),
  });
}

function promptMessage(occurrenceId?: string): SessionPromptMessage {
  return { type: "session.prompt", requestId: "prompt-1", nodeId: NODE_ID, sessionId: SESSION_ID, epoch: 1, prompt: "REPORT lane DONE",
    ...(occurrenceId === undefined ? {} : { occurrenceId }) };
}

async function sendAs(origin: InputOrigin, settlement: Settlement): Promise<Readonly<{ reply: ServerMessage; payloads: unknown[] }>> {
  const { remote, payloads } = remotePort(settlement);
  const reply = await handlerOver(remote).handleClientMessage(promptMessage(), OWNER_ID, undefined, undefined, undefined, origin);
  return { reply, payloads };
}

void test("a report or answer to a named occurrence is typed at once with no composer guard, twice in one turn", hang, async () => {
  const { remote, payloads } = remotePort({ outcome: "ok" });
  const handler = handlerOver(remote);
  for (const requestId of ["report-1", "report-2"]) {
    const reply = await handler.handleClientMessage({ ...promptMessage("occurrence-a"), requestId }, OWNER_ID, undefined, undefined, undefined, "automation");
    assert.notEqual(reply.type, "error", JSON.stringify(reply));
  }
  assert.deepEqual(payloads, [{ paneId: PANE_ID, text: "REPORT lane DONE" }, { paneId: PANE_ID, text: "REPORT lane DONE" }]);
});


void test("a report to a pane whose input state is unknown, as a turn ends, is typed; other automation is still refused", hang, async () => {
  const report = remotePort({ outcome: "ok" });
  const reply = await handlerOver(report.remote, "unknown").handleClientMessage(promptMessage("occurrence-a"), OWNER_ID, undefined, undefined, undefined, "automation");
  assert.notEqual(reply.type, "error", JSON.stringify(reply));
  assert.equal(report.payloads.length, 1);
  const other = remotePort({ outcome: "ok" });
  const refused = await handlerOver(other.remote, "unknown").handleClientMessage(promptMessage(), OWNER_ID, undefined, undefined, undefined, "automation");
  assert.equal(refused.type === "error" && refused.code, "operator-session-required");
  assert.equal(other.payloads.length, 0);
});

// The capture keeps its colour codes; a pane read returns plain text.
const MODEL_PICKER = stripVTControlCharacters(readFileSync(new URL("./fixtures/prompt/live-boxes/claude-2.1.289-model-picker-ansi.txt", import.meta.url), "utf8"));

const noticeTarget = { nodeId: NODE_ID, sessionId: SESSION_ID, occurrenceId: "occurrence-a" };
const noticeText = "Automated notice: lane done";
const laneNodeId = "lane-machine";
const senderContext = {
  ownerId: OWNER_ID, nodeIdDefault: NODE_ID, laneNodeId, laneAskOwner: "lane-owner",
  laneCredentialCurrent: () => true, revoked: new AbortController().signal, peerCapabilities: [], version: 1,
  send: () => undefined, sendWithCompletion: () => Promise.resolve(), terminate: () => undefined,
};
const laneState = (name: string): AgentStateMessage => ({ type: "agent.state", agentId: name, name, agentName: name,
  paneId: name, occurrenceId: `occurrence-${name}`, sessionId: `session-${name}`, parentAgentId: null, questionId: null,
  role: "lane", parentRef: { kind: "name", node: NODE_ID, value: "orch" }, state: "running" });

function noticeReportPath(screen = "", questionOpen = false, online = true, getRoster: FeedConsumer["getRoster"] = () => []) {
  const { remote, payloads } = remotePort({ outcome: "ok" });
  const clock = new SteppedClock();
  const leases = new LeaseRegistry({ ttlMs: 10_000, schedule: NO_EXPIRY_SCHEDULER });
  const logs: string[] = [];
  let reads = 0;
  let feedChanged: () => void = () => undefined;
  let admitted: () => void = () => undefined;
  let gone = false;
  const reports = new ReportPrompts({
    authority: { controlReadiness: () => online ? { leg: {}, acknowledgedFence: 1 } : {},
      holderOf: () => leases.heldLeases()[0], onFenceAcknowledged: () => () => undefined, onControlAdmitted: (listener: () => void) => { admitted = listener; return () => undefined; } } as never,
    feed: { locateSession: () => gone ? undefined : noticeTarget, locateOccurrence: () => gone ? undefined : { ...noticeTarget, paneId: PANE_ID },
      rosterGenerationFor: () => 1, onRosterComplete: () => () => undefined, getRoster,
      subscribe: (listener: () => void) => { feedChanged = listener; return () => undefined; } } as never,
    leases, input: handlerOver(remote, "running", screen, () => { reads += 1; }, { leases, questionOpen }),
    diagnostics: (line) => logs.push(String(line)), now: clock.clock, timer: clock.timer,
  });
  return { reports, payloads, leases, logs, clock, reads: () => reads,
    connect: ({ targetGone = false } = {}) => { online = true; gone = targetGone; admitted(); },
    wake: () => { feedChanged(); clock.advance(REPORT_HOLD_MS); } };
}

void test("a notice is typed during the parent's turn and only a lane's report reaches the attempt callbacks, settled as written", async () => {
  const sender = laneState("lane");
  const { reports, payloads, leases } = noticeReportPath("", false, true, () => [{ nodeId: laneNodeId, message: sender }]);
  const events: unknown[] = [];
  const noticeReceipts: string[] = [];
  reports.onReportAttempts({ queued: report => events.push({ ...report, attemptId: typeof report.attemptId }),
    written: (_id, occurrenceId) => events.push(["receipt", occurrenceId]), settled: (_id, outcome, closing) => events.push([outcome, closing]) });
  reports.submitNotice(noticeTarget, noticeText, { written: () => noticeReceipts.push("written"), settled: outcome => noticeReceipts.push(`settled ${outcome}`) });
  await drainMicrotasks();
  assert.deepEqual(payloads, [{ paneId: PANE_ID, text: noticeText }]);
  assert.deepEqual([events, noticeReceipts], [[], ["written", "settled written"]]);
  assert.equal(leases.heldLeases().length, 0);
  reports.submit({ ...promptMessage(noticeTarget.occurrenceId), prompt: "lane to orch: REPORT lane DONE [send 12345678]" }, senderContext);
  await drainMicrotasks();
  assert.deepEqual(payloads.at(-1), { paneId: PANE_ID, text: "lane to orch: REPORT lane DONE [send 12345678]" });
  assert.deepEqual(events, [
    { attemptId: "string", sendId: "12345678", senderNodeId: laneNodeId,
      sender: { nodeId: laneNodeId, sessionId: sender.sessionId, occurrenceId: sender.occurrenceId },
      target: noticeTarget, completionHeadline: undefined },
    ["receipt", noticeTarget.occurrenceId],
    ["written", false],
  ]);
});

void test("a notice that is no longer wanted when its busy pane frees is not typed and settles as not-written", async () => {
  const { reports, payloads, leases, logs } = noticeReportPath();
  const held = leases.claim({ nodeId: NODE_ID, sessionId: SESSION_ID }, OWNER_ID, "claim-1");
  assert.ok(held.type === "lease.granted");
  let wanted = true;
  const settled: string[] = [];
  reports.submitNotice(noticeTarget, noticeText, { written: () => settled.push("written"), settled: outcome => settled.push(outcome), wanted: () => wanted });
  await drainMicrotasks();
  assert.deepEqual([payloads, settled], [[], []]);
  wanted = false;
  leases.release({ nodeId: NODE_ID, sessionId: SESSION_ID }, OWNER_ID, held.epoch, "claim-1");
  await drainMicrotasks();
  assert.deepEqual([payloads, settled, leases.heldLeases().length], [[], ["not-written"], 0]);
  assert.match(logs.at(-1) ?? "", /^notice not sent: no longer wanted: /u);
});

void test("the report queue is not idle while a notice queued by a report's settlement is still being typed", async () => {
  const sender = laneState("lane");
  const { reports } = noticeReportPath("", false, true, () => [{ nodeId: laneNodeId, message: sender }]);
  const order: string[] = [];
  let followUpQueued = false;
  reports.onReportAttempts({ queued: () => undefined, settled: () => {
    if (followUpQueued) return;
    followUpQueued = true;
    reports.submitNotice(noticeTarget, noticeText, { written: () => undefined, settled: () => order.push("notice settled") });
  } });
  reports.submit({ ...promptMessage(noticeTarget.occurrenceId), prompt: "lane to orch: REPORT lane DONE [send 12345679]" }, senderContext);
  void reports.whenIdle().then(() => order.push("idle"));
  await drainMicrotasks();
  assert.equal(followUpQueued, true);
  assert.deepEqual(order, ["notice settled", "idle"]);
});

void test("a report is attributed only to its sending sibling lane, and a nameless one to no lane", () => {
  const first = laneState("first");
  const sibling = laneState("sibling");
  const { reports } = noticeReportPath("", false, true, () => [{ nodeId: laneNodeId, message: first }, { nodeId: laneNodeId, message: sibling }]);
  const senders: unknown[] = [];
  reports.onReportAttempts({ queued: report => senders.push(report.sender?.occurrenceId), settled: (_id, outcome, closing) => senders.push([outcome, closing]) });
  reports.submit({ ...promptMessage(noticeTarget.occurrenceId), prompt: "first to orch: REPORT fix-2758 DONE [send 12345678]" }, senderContext);
  reports.submit({ ...promptMessage(noticeTarget.occurrenceId), prompt: "REPORT lane DONE" }, senderContext);
  reports.close();
  assert.deepEqual(senders, [first.occurrenceId, undefined, ["not-written", true], ["not-written", true]]);
});

void test("a report's log lines name the sending lane and the target lane, and unknown when either has no name", async () => {
  const target = { nodeId: NODE_ID, message: { ...laneState("orch"), occurrenceId: noticeTarget.occurrenceId } };
  const { reports, logs } = noticeReportPath("", false, true, () => [target]);
  reports.submit({ ...promptMessage(noticeTarget.occurrenceId), prompt: "first to orch: REPORT fix-2758 DONE [send 12345678]" }, senderContext);
  await drainMicrotasks();
  const unnamed = noticeReportPath("", false, false);
  unnamed.reports.submit({ ...promptMessage(noticeTarget.occurrenceId), prompt: "cairn-report to orch: REPORT lane DONE [send 87654321]" }, senderContext);
  assert.deepEqual([...logs, ...unnamed.logs].map(line => / from \S+ to \S+$/u.exec(line)?.[0]),
    [" from first to orch", " from first to orch", " from unknown to unknown", " from unknown to unknown"]);
});

void test("a notice for a machine with no control link is written once when the link is admitted", async () => {
  const { reports, logs, payloads, connect } = noticeReportPath("", false, false);
  const receipts: string[] = [];
  reports.submitNotice(noticeTarget, noticeText, { written: () => receipts.push("written"), settled: outcome => receipts.push(`settled ${outcome}`) });
  await drainMicrotasks();
  assert.deepEqual([payloads, receipts], [[], []]);
  connect();
  await drainMicrotasks();
  connect();
  await drainMicrotasks();
  assert.deepEqual(payloads, [{ paneId: PANE_ID, text: noticeText }]);
  assert.deepEqual(receipts, ["written", "settled written"]);
  assert.equal(logs.filter(line => line.startsWith("notice not sent")).length, 0);
});

void test("a held notice ends unwritten when its machine never connects or its target is gone on return", async () => {
  for (const [end, expected] of [["never", /^notice not sent: machine-not-connected Report wait expired: /u],
    ["gone", /^notice not sent: not-found Report target changed: /u]] as const) {
    const { reports, logs, payloads, clock, connect } = noticeReportPath("", false, false);
    const settled: string[] = [];
    reports.submitNotice(noticeTarget, noticeText, { written: () => settled.push("written"), settled: outcome => settled.push(outcome) });
    if (end === "gone") connect({ targetGone: true });
    else {
      clock.advance(REPORT_HOLD_MS - 1);
      assert.deepEqual(settled, []);
      clock.advance(1);
    }
    await drainMicrotasks();
    assert.match(logs[1] ?? "", expected, end);
    assert.deepEqual([payloads, settled], [[], ["not-written"]], end);
  }
});

void test("a lane's report to a machine with no control link is refused at once", () => {
  const { reports, logs } = noticeReportPath("", false, false);
  const replies: ServerMessage[] = [];
  const message = { ...promptMessage(noticeTarget.occurrenceId), prompt: "lane to orch: REPORT lane DONE [send 12345678]" };
  reports.submit(message, { ...senderContext, send: (reply: ServerMessage) => { replies.push(reply); } });
  assert.deepEqual(replies, [{ type: "error", requestId: message.requestId, code: "machine-not-connected", message: "Report target is offline" }]);
  assert.match(logs[1] ?? "", /^report failed: machine-not-connected Report target is offline: /u);
});

void test("menu and open-question refusals log a notice as not sent once", async () => {
  for (const [screen, questionOpen] of [[MODEL_PICKER, false], ["", true]] as const) {
    const notice = noticeReportPath(screen, questionOpen);
    notice.reports.submitNotice(noticeTarget, noticeText);
    await drainMicrotasks();
    assert.match(notice.logs[1] ?? "", /^notice not sent: operator-session-required /u);
    notice.wake();
    await drainMicrotasks();
    assert.deepEqual([notice.logs.length, notice.reads(), notice.payloads.length, notice.leases.heldLeases().length], [2, 1, 0, 0]);
  }
});

void test("a report or slash report to a pane showing the model picker is refused at once with one read and nothing typed", hang, async () => {
  for (const prompt of ["REPORT lane DONE", "/report lane DONE"]) {
    const { remote, payloads } = remotePort({ outcome: "ok" });
    let reads = 0;
    const reply = await handlerOver(remote, undefined, MODEL_PICKER, () => { reads += 1; })
      .handleClientMessage({ ...promptMessage("occurrence-a"), prompt }, OWNER_ID, undefined, undefined, undefined, "automation");
    assert.equal(reply.type === "error" && reply.code, "operator-session-required", prompt);
    assert.match(reply.type === "error" ? reply.message : "", /a menu is open on screen/u, prompt);
    assert.deepEqual([reads, payloads.length], [1, 0], prompt);
  }
});

void test("an automation session.prompt with no named occurrence asks the machine to guard the composer; the operator's does not", hang, async () => {
  const automation = await sendAs("automation", { outcome: "ok" });
  assert.deepEqual(automation.payloads, [{ paneId: PANE_ID, text: "REPORT lane DONE", composerGuard: true }]);
  const first = await sendAs({ firstClaudeTerminalId: "terminal" }, { outcome: "ok" });
  assert.deepEqual(first.payloads, [{ paneId: PANE_ID, text: "REPORT lane DONE", composerGuard: true, firstClaudeBrief: { sessionId: SESSION_ID, terminalId: "terminal" } }]);
  const operator = await sendAs("operator", { outcome: "ok", submission: "held" });
  assert.deepEqual(operator.payloads, [{ paneId: PANE_ID, text: "REPORT lane DONE", verifySubmission: true }]);
  assert.equal(operator.reply.type === "error" && operator.reply.message, "Prompt not submitted");
});

void test("each guard refusal reaches the client as operator-session-required with its own reason", hang, async () => {
  const reasons = [
    ["prompt-menu-open", "a menu or question is open"],
    ["prompt-composer-unconfirmed", "no ready Claude composer was recognised"],
    ["prompt-pane-unread", "the pane could not be read"],
  ] as const;
  for (const [code, reason] of reasons) {
    const { reply } = await sendAs("automation", { outcome: "refused", code });
    assert.equal(reply.type, "error", code);
    assert.equal(reply.type === "error" ? reply.code : undefined, "operator-session-required", code);
    assert.match(reply.type === "error" ? reply.message : "", new RegExp(reason, "u"), code);
  }
});

void test("a command for another agent is typed under the strict check, with no pane read and no follow-up moved", hang, async () => {
  const { remote, payloads } = remotePort({ outcome: "ok" }, [...REMOTE_CAPABILITIES, "agent.command.proof"]);
  let reads = 0;
  let followUps = 0;
  const handler = handlerOver(remote, "unknown", "", () => { reads += 1; }, undefined, () => { followUps += 1; });
  const reply = await handler.handleClientMessage({ ...promptMessage("occurrence-a"), prompt: "/mcp reconnect cairn-corpus" }, OWNER_ID,
    undefined, undefined, undefined, "automation", undefined, undefined, undefined,
    { receiptOnly: true, idleEmpty: { claudeSessionId: SESSION_ID, onMark: () => undefined } });
  assert.equal(reply.type, "prompt.delivered", JSON.stringify(reply));
  assert.deepEqual(payloads, [{ paneId: PANE_ID, text: "/mcp reconnect cairn-corpus", requireIdleEmpty: { claudeSessionId: SESSION_ID } }]);
  assert.deepEqual([reads, followUps], [0, 0]);
});
