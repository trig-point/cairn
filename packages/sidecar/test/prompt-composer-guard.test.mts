import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import test from "node:test";
import type { AgentStateMessage, ServerMessage, SessionPromptMessage, SupportedAgentKind } from "@cairn/contract";
import type { UplinkActionName } from "@cairn/contract/fleet";
import type { FeedConsumer } from "../src/feed/index.ts";
import {
  SessionInputHandler,
  type InputOrigin,
  type PromptSenderRecorder,
  OCCUPIED_LINE_RETRY_MS,
} from "../src/input/index.ts";
import { RemoteInputPort } from "../src/input/remote-port.ts";
import { occupiedLineReason } from "../src/input/occupied-line.ts";
import { LeaseRegistry, occurrenceLeaseKey, type LeaseScheduler } from "../src/lease/index.ts";
import { REPORT_HOLD_MS, ReportPrompts } from "../src/router/report-prompts.ts";
import { sendDecisionStartNotice } from "../src/crew-notice.ts";
import { agentList, createQuestionHarness, rawAgent, readPromptFixture, withFakeClock } from "./feed-question-harness.mts";
import { TEST_HANG_CEILING_MILLISECONDS } from "./helpers.mts";
import { drainMicrotasks, SteppedClock } from "./spawn-stages-harness.mts";

const NODE_ID = "node-a";
const SESSION_ID = "session-a";
const PANE_ID = "pane-a";
const OWNER_ID = "owner-a";
const NO_EXPIRY_SCHEDULER: LeaseScheduler = () => () => undefined;
const REMOTE_CAPABILITIES = ["pane.input", "agent.prompt", "pane.keys"] as const satisfies readonly UplinkActionName[];
const hang = { timeout: TEST_HANG_CEILING_MILLISECONDS };

void test("Claude readers distinguish highlighted hints from drafts", () => {
  const rule = "─".repeat(60);
  const cases = [
    ["recorded hint", "\u001b[0m\u001b[7mS\u001b[0m\u001b[2mend a message to try again\u001b[0m", false],
    ["ordinary hint", "\u001b[2mAsk a question\u001b[0m", false],
    ["single cursor letter", "\u001b[7mS\u001b[0m", true],
    ["single typed letter with completion", "S\u001b[2mend a message\u001b[0m", true],
    ["cursor on first typed letter", "\u001b[7mS\u001b[0mend", true],
    ["typed with completion", "Send\u001b[2m a message\u001b[0m", true],
    ["cursor on completion", "Send \u001b[7;2ma\u001b[0;2m message\u001b[0m", true],
    ["queued hint", "\u001b[2mPress up to edit queued messages\u001b[0m", false],
    ["typed queued text", "Press up to edit queued messages", true],
  ] as const;
  for (const [name, content, occupied] of cases) {
    const screen = [rule, `❯\u00a0${content}\r`, rule].join("\n");
    assert.equal(occupiedLineReason(screen, "claude") !== undefined, occupied, name);
  }
});

type Settlement =
  | Readonly<{ outcome: "ok"; submission?: "held"; attachmentPaths?: readonly string[]; onDispatch?: (() => void) | undefined }>
  | Readonly<{ outcome: "refused"; code: string }>
  | Readonly<{ outcome: "unknown" }>;

/** A remote port over a fake authority that records each payload and settles as told. */
function remotePort(settlement: Settlement, capabilities: readonly UplinkActionName[] = REMOTE_CAPABILITIES, strict = false): Readonly<{ remote: RemoteInputPort; payloads: unknown[] }> {
  const payloads: unknown[] = [];
  const remote = new RemoteInputPort({
    authority: {
      dispatch: (_nodeId, _caller, action, payload) => {
        payloads.push(payload);
        if (settlement.outcome === "ok") settlement.onDispatch?.();
        const settled = settlement.outcome === "ok"
          ? { requestId: "uplink-1", action, outcome: "ok" as const, cause: "reply", result: {
              accepted: true, submission: settlement.submission, transcriptMark: 41,
              ...(settlement.attachmentPaths === undefined ? {} : { attachmentPaths: settlement.attachmentPaths }),
            } }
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
    promptAttachmentsFor: () => true,
    strictInputLineFor: () => strict,
    sessionCommandsFor: () => true,
    callDeadlineMs: 2_000,
    clock: () => 1_000,
  });
  return { remote, payloads };
}

/** The target's real terminal: what it shows now, and what Herdr says of it. */
type Pane = { screen: string; kind: SupportedAgentKind | undefined; status: string; name?: string; sessionId?: null; clock: SteppedClock; unconfirmed?: boolean | (() => boolean);
  read?: () => Promise<string>; recent?: string; unreadable?: boolean; offFeed?: boolean; offline?: boolean; reconnected?: () => void };

/**
 * Reports simulate an already-working agent whose feed state stays fixed, so only a receipt can settle them.
 */
function handlerOver(remote: RemoteInputPort, inputState?: AgentStateMessage["state"], screen = "", onRead?: () => void,
  report?: { leases: LeaseRegistry; questionOpen: boolean }, onFollowUpWritten?: () => void, pane?: Pane, promptSender?: PromptSenderRecorder,
  sentImages?: { save: () => Promise<never[]>; settle: (id: string) => void; discard: (id: string) => void }): SessionInputHandler {
  const leases = report?.leases ?? new LeaseRegistry({ ttlMs: 10_000, schedule: NO_EXPIRY_SCHEDULER });
  if (report === undefined) {
    assert.equal(leases.claim({ nodeId: NODE_ID, sessionId: SESSION_ID }, OWNER_ID, "claim-1").type, "lease.granted");
  }
  const workingListeners: Array<(working: boolean) => void> = [];
  return new SessionInputHandler({
    leases,
    promptSender,
    ...(sentImages === undefined ? {} : { sentImages }),
    ...(onFollowUpWritten === undefined ? {} : { onFollowUpWritten }),
    locator: { locate: () => pane?.offFeed ? undefined : ({ paneId: PANE_ID, ...(pane === undefined ? {} : { occurrenceId: "occurrence-a" }) }) },
    occurrenceLocator: { locateOccurrence: () => pane?.offFeed ? undefined : ({ paneId: PANE_ID, agentId: "agent-a", sessionId: SESSION_ID,
      ...(pane === undefined ? {} : { agentKind: pane.kind, agentStatus: pane.status, name: pane.name, ...(pane.sessionId === null ? { sessionId: null } : {}) }) }) },
    inputUnconfirmedForAgent: () => typeof pane?.unconfirmed === "function" ? pane.unconfirmed() : pane?.unconfirmed === true,
    ...(pane === undefined ? {} : { readScreen: () => pane.read?.() ?? (pane.unreadable ? Promise.reject(new Error("read failed")) : Promise.resolve(pane.screen)), occupiedLineReason,
      isConnectedFor: () => pane.offline !== true, onReconnect: (_nodeId: string, listener: () => void) => { pane.reconnected = listener; return () => undefined; } }),
    port: {
      sendText: (...callArguments) => remote.sendText(...callArguments),
      sendKeys: (...callArguments) => remote.sendKeys(...callArguments),
      clearLineOffered: () => pane?.kind === "claude" || pane?.kind === "gemini",
      submitPrompt: async (...callArguments) => {
        await remote.submitPrompt(...callArguments);
        if (report === undefined) for (const listener of workingListeners) listener(true);
      },
    },
    observer: { readRecent: () => { onRead?.(); return pane?.unreadable ? Promise.reject(new Error("read failed")) : Promise.resolve(pane === undefined ? screen : stripVTControlCharacters(pane.recent ?? pane.screen)); } },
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
    now: pane?.clock.clock ?? (() => 0),
    timer: pane?.clock.timer ?? (() => () => undefined),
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

function noticeReportPath(screen = "", questionOpen = false, online = true, getRoster: FeedConsumer["getRoster"] = () => [], pane?: Pane, onDispatch?: () => void, inbox?: ConstructorParameters<typeof ReportPrompts>[0]["inbox"], onRead?: () => void) {
  const { remote, payloads } = remotePort({ outcome: "ok", onDispatch });
  const clock = pane?.clock ?? new SteppedClock();
  const leases = new LeaseRegistry({ ttlMs: 10_000, schedule: NO_EXPIRY_SCHEDULER });
  const logs: string[] = [];
  let reads = 0;
  let feedChanged: () => void = () => undefined;
  let rosterComplete: (nodeId: string) => void = () => undefined;
  let admitted: () => void = () => undefined;
  let gone = false;
  let occurrenceId = noticeTarget.occurrenceId;
  let previousOccurrenceId: string | undefined;
  const target = () => ({ ...noticeTarget, occurrenceId });
  const input = handlerOver(remote, "running", screen, () => { reads += 1; onRead?.(); }, { leases, questionOpen }, undefined, pane);
  const reports = new ReportPrompts({
    authority: { controlReadiness: () => online ? { leg: {}, acknowledgedFence: 1 } : {},
      holderOf: () => leases.heldLeases()[0], onFenceAcknowledged: () => () => undefined, onControlAdmitted: (listener: () => void) => { admitted = listener; return () => undefined; } } as never,
    feed: { locateSession: () => gone || pane?.offFeed ? undefined : target(), locateOccurrence: (_nodeId: string, id: string) => gone || pane?.offFeed || id !== occurrenceId ? undefined : { ...target(), paneId: PANE_ID, agentKind: pane?.kind },
      occurrenceAfterReconnect: (_nodeId: string, id: string) => id === previousOccurrenceId ? occurrenceId : undefined,
      rosterGenerationFor: () => pane?.offFeed ? undefined : 1, onRosterComplete: (listener: (nodeId: string) => void) => { rosterComplete = listener; return () => undefined; }, getRoster,
      subscribe: (listener: () => void) => { feedChanged = listener; return () => undefined; } } as never,
    ...(inbox && { inbox }), holdsOperatorView: owner => owner === "web", leases, input,
    diagnostics: (line) => logs.push(String(line)), now: clock.clock, timer: clock.timer,
  });
  return { reports, input, payloads, leases, logs, clock, reads: () => reads,
    reconnect: (id: string) => { previousOccurrenceId = occurrenceId; occurrenceId = id; rosterComplete(NODE_ID); },
    connect: ({ targetGone = false } = {}) => { online = true; gone = targetGone; admitted(); },
    feedChanged: () => feedChanged(), wake: () => { feedChanged(); clock.advance(REPORT_HOLD_MS); } };
}

void test("a notice is typed during the parent's turn and only a lane's report reaches the attempt callbacks, settled as written", async () => {
  const sender = laneState("lane");
  const { reports, payloads, leases, connect } = noticeReportPath("", false, true,
    () => [{ nodeId: laneNodeId, message: sender }], undefined, () => { if (payloads.length === 2) connect({ targetGone: true }); });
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
  let reads = 0, stored = 0;
  const rerouted = noticeReportPath("", false, true, undefined, undefined, undefined, () => ({
    destination: () => reads < 2 ? "direct" : { kind: "orchestrator", ref: { kind: "session", node: NODE_ID, value: SESSION_ID } }, report: () => assert.fail(),
    notice: () => { if (++reads <= 2) return false; stored += 1; return true; },
  }));
  rerouted.reports.submitNotice(noticeTarget, noticeText); await drainMicrotasks();
  assert.deepEqual([stored, rerouted.payloads], [1, []]);
  rerouted.leases.claim(noticeTarget, OWNER_ID, "busy");
  rerouted.reports.submit({ ...reportMessage, attachments: [{ data: "iVBORw0KGgo=" }] }, senderContext);
  rerouted.reports.submitNotice(noticeTarget, noticeText); await drainMicrotasks();
  assert.deepEqual([stored, rerouted.payloads], [2, []]); rerouted.reports.close();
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

void test("an ask's answer to a slash list is refused for the text in the line, ahead of the menu", hang, async () => {
  const { remote, payloads } = remotePort({ outcome: "ok" });
  const screen = readFileSync(new URL("../../connector/test/fixtures/claude-input/input-line-wrapped-ansi.txt", import.meta.url), "utf8");
  const reply = await handlerOver(remote, undefined, MODEL_PICKER, undefined, undefined, undefined, { kind: "claude", status: "idle", screen, recent: MODEL_PICKER, clock: new SteppedClock() })
    .handleClientMessage({ ...promptMessage("occurrence-a"), prompt: "/model" }, OWNER_ID, undefined, undefined, undefined, "operator", undefined, undefined, undefined, { sender: { kind: "operator", via: "ask" } });
  assert.equal(reply.type === "error" && reply.inputLine?.rows?.at(-1), "tools.");
  assert.equal(payloads.length, 0);
});

void test("an ask's answer to an open menu over a grey suggestion is refused without any text in the line", hang, async () => {
  const { remote, payloads } = remotePort({ outcome: "ok" });
  const screen = readFileSync(new URL("../../connector/test/fixtures/claude-input/input-line-suggestion-ansi.txt", import.meta.url), "utf8");
  const reply = await handlerOver(remote, undefined, MODEL_PICKER, undefined, undefined, undefined, { kind: "claude", status: "idle", screen, recent: MODEL_PICKER, clock: new SteppedClock() })
    .handleClientMessage({ ...promptMessage("occurrence-a"), prompt: "/model" }, OWNER_ID, undefined, undefined, undefined, "operator", undefined, undefined, undefined, { sender: { kind: "operator", via: "ask" } });
  assert.match(reply.type === "error" ? reply.message : "", /a menu is open on screen/u);
  assert.equal(reply.type === "error" && reply.inputLine, undefined);
  assert.equal(payloads.length, 0);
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
    { receiptOnly: true, sender: { kind: "automation" }, idleEmpty: { claudeSessionId: SESSION_ID, onMark: () => undefined } });
  assert.equal(reply.type, "prompt.delivered", JSON.stringify(reply));
  assert.deepEqual(payloads, [{ paneId: PANE_ID, text: "/mcp reconnect cairn-corpus", requireIdleEmpty: { claudeSessionId: SESSION_ID } }]);
  assert.deepEqual([reads, followUps], [0, 0]);
});

void test("the handoff question and a guarded compact are sent under the strict guard, and a refusal says why", hang, async () => {
  let mark: number | undefined;
  const drafts: Parameters<PromptSenderRecorder["recordDelivery"]>[0][] = [];
  const promptSender: PromptSenderRecorder = {
    mintDeliveryId: () => "abcdef123456",
    recordDelivery: (record) => { drafts.push(record); return "recorded"; },
    recordImages: () => true,
    deleteDelivery: () => undefined,
  };
  const send = async (settlement: Settlement, prompt: string, guard: Readonly<Record<string, unknown>>) => {
    const { remote, payloads } = remotePort(settlement, [...REMOTE_CAPABILITIES, "agent.command.proof"]);
    const reply = await handlerOver(remote, "unknown", "", () => undefined, undefined, undefined, undefined, promptSender).handleClientMessage({ ...promptMessage("occurrence-a"), prompt },
      OWNER_ID, undefined, undefined, undefined, "operator", undefined, undefined, undefined,
      { receiptOnly: true, idleEmpty: { claudeSessionId: SESSION_ID, onMark: (at: number) => { mark = at; }, ...guard } });
    return { reply, sent: (payloads as { requireIdleEmpty?: unknown }[]).map((payload) => payload.requireIdleEmpty) };
  };
  const asked = await send({ outcome: "ok" }, "Bring the handoff up to date", { handoffAsk: true });
  assert.equal(asked.reply.type, "prompt.delivered", JSON.stringify(asked.reply));
  assert.deepEqual(asked.sent, [{ claudeSessionId: SESSION_ID, handoffAsk: true }]);
  assert.equal(mark, 41);
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0]?.operatorText, undefined);
  const compact = { sessionCommand: true, compact: { confirmed: { pressId: "press-1", from: 41 } } };
  const refused = await send({ outcome: "refused", code: "handoff-outdated" }, "/compact", compact);
  assert.deepEqual(refused.sent, [{ claudeSessionId: SESSION_ID, ...compact }]);
  assert.equal(refused.reply.type === "error" ? refused.reply.message : "", "Handoff out of date");
});

const CLAUDE_EMPTY = readPromptFixture("claude-2.1.355-mac-compact-next-idle-ansi.txt");
void test("a refused send names the text in a Gemini input line, so Clear line is offered", hang, async () => {
  const { remote, payloads } = remotePort({ outcome: "ok" });
  const rule = "\u2500".repeat(120);
  const screen = [rule, "> left over", rule, "? for shortcuts"].join("\r\n");
  const reply = await handlerOver(remote, undefined, MODEL_PICKER, undefined, undefined, undefined, { kind: "gemini", status: "idle", screen, recent: MODEL_PICKER, clock: new SteppedClock() })
    .handleClientMessage({ ...promptMessage("occurrence-a"), prompt: "/model" }, OWNER_ID, undefined, undefined, undefined, "operator", undefined, undefined, undefined, { sender: { kind: "operator", via: "ask" } });
  assert.deepEqual(reply.type === "error" && reply.inputLine?.rows, ["left over"], JSON.stringify(reply));
  assert.equal(payloads.length, 0);
});

const CODEX_EMPTY = readPromptFixture("codex-0.174.0-idle-ansi.txt");
const OCCUPIED = [
  ["a Claude draft", "claude", "claude-mac-typed-suggestion-ansi.txt", CLAUDE_EMPTY],
  ["the /resume list of Claude", "claude", "claude-2.1.358-windows-resume-picker-ansi.txt", CLAUDE_EMPTY],
  ["a Codex draft", "codex", "codex-0.174.0-draft-ansi.txt", CODEX_EMPTY],
  ["a Codex picker", "codex", "codex-0.175.0-permissions-modal-ansi.txt", CODEX_EMPTY],
  ["a draft in a named Claude session", "claude", "claude-2.1.358-windows-named-draft-ansi.txt", CLAUDE_EMPTY],
  ["a queued Codex question over an empty line", "codex", "codex-0.162.1-queued-question-collapsed-ansi.txt", CODEX_EMPTY],
  ["a queued Codex question known only by its footer", "codex", "codex-0.162.1-windows-queued-question-footer-only-ansi.txt", CODEX_EMPTY],
] as const;
const restingPane = (kind: SupportedAgentKind, screen: string): Pane => ({ kind, screen, status: "done", clock: new SteppedClock() });
const reportMessage = { ...promptMessage(noticeTarget.occurrenceId), prompt: "lane to orch: REPORT lane DONE [send 12345678]" };
const sentReport = { paneId: PANE_ID, text: reportMessage.prompt };

void test("nothing but the operator types over an occupied input line of a resting agent", hang, async () => {
  for (const [label, kind, fixture] of OCCUPIED) {
    const { remote, payloads } = remotePort({ outcome: "ok" });
    const handler = handlerOver(remote, "waiting", "", undefined, undefined, undefined, restingPane(kind, readPromptFixture(fixture)));
    const sent = { nodeId: NODE_ID, sessionId: SESSION_ID, epoch: 1, requestId: "write-1" };
    const sends = [
      handler.handleClientMessage(promptMessage(), OWNER_ID),
      handler.handleClientMessage(promptMessage("occurrence-a"), OWNER_ID),
      handler.handleClientMessage({ ...sent, type: "session.input", data: "text" }, OWNER_ID),
      handler.deliverKeys({ ...sent, type: "session.keys", data: "\r" }, OWNER_ID),
    ];
    await drainMicrotasks();
    assert.deepEqual(payloads, [], label);
    assert.deepEqual((await Promise.all(sends)).map(reply => reply.type === "error" && reply.code), Array(4).fill("operator-session-required"), label);
    assert.deepEqual(payloads, [], label);
    void handler.handleClientMessage(promptMessage(), OWNER_ID, undefined, undefined, undefined, "operator");
    await drainMicrotasks();
    assert.equal(payloads.length, 1, `${label}: the operator's own text`);
  }
});

void test("a report over an occupied line waits without the lease and is typed once after the line is empty", hang, async () => {
  for (const [label, kind, fixture, empty] of OCCUPIED) {
    const pane = restingPane(kind, readPromptFixture(fixture));
    const { reports, payloads, leases, logs, clock } = noticeReportPath("", false, true, () => [], pane);
    const outcomes: string[] = [];
    reports.onReportAttempts({ queued: () => undefined, settled: (_id, outcome) => outcomes.push(outcome) });
    const replies: ServerMessage[] = [];
    reports.submit(reportMessage, { ...senderContext, peerCapabilities: ["report.queued"], send: reply => { replies.push(reply); } });
    await drainMicrotasks();
    assert.deepEqual([payloads, outcomes, leases.heldLeases()], [[], [], []], label);
    assert.partialDeepStrictEqual(replies.at(-1), { type: "report.status", status: "queued", held: true }, label);
    assert.match(logs.at(-1) ?? "", /^report held: .*(?:recognised|is open|on screen): /u, label);
    clock.advance(OCCUPIED_LINE_RETRY_MS);
    await drainMicrotasks();
    assert.deepEqual([payloads, leases.heldLeases()], [[], []], label);
    pane.screen = empty;
    clock.advance(OCCUPIED_LINE_RETRY_MS);
    await drainMicrotasks();
    clock.advance(OCCUPIED_LINE_RETRY_MS);
    await drainMicrotasks();
    assert.deepEqual([payloads, outcomes], [[sentReport], ["written"]], label);
  }
});

void test("reports and notices refused during idle confirmation are retried once the read settles", hang, async () => {
  const held = [];
  for (const delivery of ["report", "notice", "expires"] as const) {
    const pane = { ...restingPane("claude", CLAUDE_EMPTY), unconfirmed: true };
    const { reports, payloads, leases, clock } = noticeReportPath("", false, true, () => [], pane);
    const outcomes: string[] = [];
    const replies: ServerMessage[] = [];
    reports.onReportAttempts({ queued: () => undefined, settled: (_id, outcome) => outcomes.push(outcome) });
    if (delivery === "notice") reports.submitNotice(noticeTarget, noticeText, { written: () => undefined, settled: outcome => outcomes.push(outcome) });
    else reports.submit(reportMessage, { ...senderContext, send: reply => { replies.push(reply); } });
    await drainMicrotasks();
    held.push({ delivery, pane, payloads, outcomes, leases, clock, replies, before: [payloads.length, outcomes.length, leases.heldLeases().length] });
  }
  assert.deepEqual(held.map(({ delivery, before }) => [delivery, ...before]), [["report", 0, 0, 0], ["notice", 0, 0, 0], ["expires", 0, 0, 0]]);
  for (const { delivery, pane, payloads, outcomes, leases, clock, replies } of held) {
    if (delivery === "expires") {
      clock.advance(REPORT_HOLD_MS - 1);
      await drainMicrotasks();
      assert.deepEqual([payloads, outcomes], [[], []]);
      clock.advance(1);
      assert.partialDeepStrictEqual(replies.at(-1), { type: "error", code: "operator-session-required", message: "Agent input is being checked" });
      assert.deepEqual([payloads, outcomes], [[], ["not-written"]]);
      continue;
    }
    pane.unconfirmed = false;
    clock.advance(OCCUPIED_LINE_RETRY_MS);
    await drainMicrotasks();
    assert.equal(payloads.length, 1, delivery);
    assert.deepEqual(outcomes, ["written"], delivery);
    assert.deepEqual(leases.heldLeases(), [], delivery);
  }
});

async function verifyRecipientReadWaits() {
  for (const scenario of ["unread", "throws", "different"] as const) {
    const pane = { ...restingPane("claude", CLAUDE_EMPTY), unconfirmed: true };
    const { reports, payloads, clock } = noticeReportPath("", false, true, () => [], pane);
    let reading: "readable" | typeof scenario = "readable";
    const failures: unknown[] = [];
    const recipients = () => {
      if (reading === "throws") throw new Error("Roster unreadable");
      if (reading === "unread") return { directed: false, unknown: false, unread: true };
      return { crew: { ...noticeTarget, sessionId: reading === "different" ? "other-session" : noticeTarget.sessionId }, directed: false, unknown: false, unread: false };
    };
    sendDecisionStartNotice({ kind: "standalone" }, undefined, "FOX-1", true, undefined, recipients, reports, error => failures.push(error));
    await drainMicrotasks(); reading = scenario; pane.unconfirmed = false;
    clock.advance(OCCUPIED_LINE_RETRY_MS); await drainMicrotasks();
    assert.deepEqual(payloads, [], `${scenario}: not typed while unread or changed`);
    reading = "readable"; clock.advance(OCCUPIED_LINE_RETRY_MS); await drainMicrotasks();
    assert.deepEqual(payloads, scenario === "different" ? [] : [{ paneId: PANE_ID, text: "FOX-1 started before a conflict with an operator decision was confirmed. Bring the proposed change to the operator." }], scenario);
    if (scenario === "throws") assert.ok(failures.length > 0);
  }

  {
    let unread = false, firstRead = true;
    const pane = { ...restingPane("claude", CLAUDE_EMPTY), unconfirmed: false };
    const { reports, payloads, clock } = noticeReportPath("", false, true, () => [], pane, undefined, undefined, () => {
      if (firstRead) { firstRead = false; unread = true; }
    });
    const recipients = () => unread ? { directed: false, unknown: false, unread: true }
      : { crew: noticeTarget, directed: false, unknown: false, unread: false };
    sendDecisionStartNotice({ kind: "standalone" }, undefined, "FOX-1", true, undefined, recipients, reports, assert.fail);
    await drainMicrotasks(); assert.deepEqual(payloads, [], "unread after claiming");
    unread = false; clock.advance(OCCUPIED_LINE_RETRY_MS); await drainMicrotasks();
    assert.deepEqual(payloads, [{ paneId: PANE_ID, text: "FOX-1 started before a conflict with an operator decision was confirmed. Bring the proposed change to the operator." }]);
  }

}

void test("held reports and notices follow two reconnects and send once in pane order", hang, async () => {
  for (const [kind, fixture, empty] of [
    ["claude", "claude-mac-typed-suggestion-ansi.txt", CLAUDE_EMPTY],
    ["codex", "codex-0.174.0-draft-ansi.txt", CODEX_EMPTY],
  ] as const) {
    for (const first of ["notice", "report"] as const) {
      const label = `${kind}, ${first} first`;
      const pane = { ...restingPane(kind, empty), unconfirmed: true };
      const { reports, payloads, clock, reconnect } = noticeReportPath("", false, true, () => [], pane);
      const outcomes: string[] = [];
      reports.onReportAttempts({ queued: () => undefined, settled: (_id, outcome) => outcomes.push(outcome) });
      const receipts = { written: () => undefined, settled: (outcome: string) => outcomes.push(outcome) };
      if (first === "notice") reports.submitNotice(noticeTarget, noticeText, receipts);
      else reports.submit(reportMessage, senderContext);
      await drainMicrotasks();
      if (first === "notice") reports.submit(reportMessage, senderContext);
      else reports.submitNotice(noticeTarget, noticeText, receipts);
      reports.submitNotice(noticeTarget, "Later notice", receipts);
      reconnect("occurrence-b");
      await drainMicrotasks();
      pane.screen = readPromptFixture(fixture);
      reconnect("occurrence-c");
      await drainMicrotasks();
      assert.deepEqual([payloads, outcomes], [[], []], label);
      pane.unconfirmed = false;
      clock.advance(OCCUPIED_LINE_RETRY_MS);
      await drainMicrotasks();
      assert.deepEqual([payloads, outcomes], [[], []], `${label}: draft is still present`);
      pane.screen = empty;
      clock.advance(OCCUPIED_LINE_RETRY_MS);
      await drainMicrotasks();
      const sentNotice = { paneId: PANE_ID, text: noticeText };
      const firstTwo = first === "notice" ? [sentNotice, sentReport] : [sentReport, sentNotice];
      assert.deepEqual(payloads, [...firstTwo, { paneId: PANE_ID, text: "Later notice" }], label);
      assert.deepEqual(outcomes, ["written", "written", "written"], label);
      clock.advance(OCCUPIED_LINE_RETRY_MS);
      await drainMicrotasks();
      assert.equal(payloads.length, 3, label);
    }
  }
  for (const scenario of ["reconnect", "lifted"] as const) {
    const pane = { ...restingPane("claude", CLAUDE_EMPTY), unconfirmed: true };
    const { reports, payloads, clock, reconnect } = noticeReportPath("", false, true, () => [], pane);
    let occurrenceId = noticeTarget.occurrenceId, conflict = true;
    const recipients = () => ({ crew: { ...noticeTarget, occurrenceId }, directed: false, unknown: false, unread: false });
    sendDecisionStartNotice({ kind: "standalone" }, undefined, "FOX-1", true, () => conflict, recipients, reports, assert.fail);
    await drainMicrotasks();
    if (scenario === "reconnect") { occurrenceId = "occurrence-b"; reconnect(occurrenceId); }
    else conflict = false;
    pane.unconfirmed = false; clock.advance(OCCUPIED_LINE_RETRY_MS); await drainMicrotasks();
    assert.deepEqual(payloads, scenario === "reconnect" ? [{ paneId: PANE_ID, text: "FOX-1 started before a conflict with an operator decision was confirmed. Bring the proposed change to the operator." }] : [], scenario);
  }

  await verifyRecipientReadWaits();

});

void test("a report in delivery takes its new occurrence when it must retry after reconnect", hang, async () => {
  const pane = { ...restingPane("claude", CLAUDE_EMPTY), unconfirmed: false };
  const startedRead = Promise.withResolvers<void>();
  const finishRead = Promise.withResolvers<string>();
  const { reports, payloads, clock, reconnect } = noticeReportPath("", false, true, () => [], {
    ...pane, unconfirmed: () => pane.unconfirmed,
    read: () => { startedRead.resolve(); return finishRead.promise; },
  });
  const outcomes: string[] = [];
  reports.onReportAttempts({ queued: () => undefined, settled: (_id, outcome) => outcomes.push(outcome) });
  reports.submit(reportMessage, senderContext);
  await startedRead.promise;
  reconnect("occurrence-b");
  pane.unconfirmed = true;
  finishRead.resolve(CLAUDE_EMPTY);
  await drainMicrotasks();
  assert.deepEqual([payloads, outcomes], [[], []]);
  pane.unconfirmed = false;
  clock.advance(OCCUPIED_LINE_RETRY_MS);
  await drainMicrotasks();
  assert.deepEqual([payloads, outcomes], [[sentReport], ["written"]]);
});

void test("a working turn permits prompts and reports even when its last idle read failed", hang, () => withFakeClock(async clock => {
  const { source, reader, consumer, close } = createQuestionHarness({ nodeId: NODE_ID, now: () => clock.now() });
  const pane = { ...restingPane("claude", CLAUDE_EMPTY), unconfirmed: () => consumer.inputUnconfirmedForAgent(NODE_ID, "terminal-a") };
  const { reports, input, payloads, leases, clock: reportClock } = noticeReportPath("", false, true, () => [], pane);
  const replies: ServerMessage[] = [];
  const context = { ...senderContext, send: (reply: ServerMessage) => { replies.push(reply); } };
  const emit = (status: "idle" | "working", sequence: number) => {
    pane.status = status;
    source.emit(agentList([rawAgent("a", { agent_status: status, state_change_seq: sequence })]));
  };
  const send = async (requestId: string) => {
    const claim = leases.claim(noticeTarget, OWNER_ID, requestId);
    assert.equal(claim.type, "lease.granted");
    try {
      return await input.handleClientMessage({ ...promptMessage(noticeTarget.occurrenceId), requestId, epoch: claim.epoch }, OWNER_ID,
        undefined, undefined, undefined, "automation", undefined, undefined, undefined, { receiptOnly: true });
    } finally { leases.release(noticeTarget, OWNER_ID, claim.epoch, requestId); }
  };
  try {
    reader.screens.set(PANE_ID, CLAUDE_EMPTY);
    source.open(1);
    emit("idle", 1);
    await clock.flush();
    reader.manual = true;
    emit("idle", 2);
    reader.failOldest();
    await clock.flush();
    assert.equal(pane.unconfirmed(), true);
    emit("working", 3);
    reports.submit(reportMessage, context);
    await drainMicrotasks();
    const workingPrompt = await send("working-prompt");
    assert.deepEqual([workingPrompt.type, payloads.length], ["prompt.delivered", 2]);
    source.close("link interrupted");
    source.open(2);
    emit("working", 3);
    assert.equal((await send("reconnected-working-prompt")).type, "prompt.delivered");
    emit("idle", 4);
    assert.partialDeepStrictEqual(await send("idle-prompt"), { type: "error", code: "operator-session-required" });
    reports.submit({ ...reportMessage, requestId: "idle-report", prompt: reportMessage.prompt.replace("12345678", "12345679") }, context);
    await drainMicrotasks();
    assert.equal(payloads.length, 3);
    reader.settleOldest();
    await clock.flush();
    assert.equal((await send("confirmed-prompt")).type, "prompt.delivered");
    reportClock.advance(OCCUPIED_LINE_RETRY_MS);
    await drainMicrotasks();
    assert.equal(payloads.length, 5);
    assert.ok(replies.some(reply => reply.type === "prompt.delivered" && reply.requestId === "idle-report"));
  } finally { close(); }
}));

void test("a held report ends as not sent only after 30 minutes, and its sender can still cancel it", hang, async () => {
  for (const end of ["expired", "canceled"] as const) {
    const pane = restingPane("claude", readPromptFixture("claude-mac-typed-suggestion-ansi.txt"));
    const { reports, payloads, clock, leases, feedChanged } = noticeReportPath("", false, true, () => [], pane);
    const outcomes: string[] = [];
    reports.onReportAttempts({ queued: () => undefined, settled: (_id, outcome) => outcomes.push(outcome) });
    const replies: ServerMessage[] = [];
    const context = { ...senderContext, send: (reply: ServerMessage) => { replies.push(reply); } };
    reports.submit(reportMessage, context);
    await drainMicrotasks();
    if (end === "canceled") {
      const granted = replies.find(reply => reply.type === "lease.granted");
      assert.equal(reports.release({ type: "lease.release", requestId: "release-1", nodeId: NODE_ID, sessionId: SESSION_ID, epoch: granted!.epoch }, context), true);
    } else {
      pane.read = () => new Promise(() => undefined);
      clock.advance(REPORT_HOLD_MS - 1);
      const draft = leases.claim(noticeTarget, "web", "draft");
      feedChanged(); await drainMicrotasks();
      assert.deepEqual([draft.type, outcomes, leases.heldLeases()[0]?.ownerId], ["lease.granted", [], "web"]);
      clock.advance(1);
      assert.match(JSON.stringify(replies.at(-1)), /no ready Claude composer was recognised/u);
    }
    pane.screen = CLAUDE_EMPTY;
    clock.advance(OCCUPIED_LINE_RETRY_MS);
    await drainMicrotasks();
    assert.deepEqual([payloads, outcomes], [[], ["not-written"]], end);
  }
});

void test("a waiting report can be cancelled between two tries and while its target is off the feed", hang, async () => {
  for (const moment of ["the line is empty, another sender has the agent", "the target is off the feed"] as const) {
    const pane = restingPane("claude", readPromptFixture("claude-mac-typed-suggestion-ansi.txt"));
    const { reports, payloads, clock, leases } = noticeReportPath("", false, true, () => [], pane, undefined,
      () => ({ destination: () => "direct", report: () => "direct", notice: () => undefined }));
    reports.submitNotice(noticeTarget, noticeText);
    const replies: ServerMessage[] = [];
    const context = { ...senderContext, send: (reply: ServerMessage) => { replies.push(reply); } };
    reports.submit(reportMessage, context);
    await drainMicrotasks();
    const granted = replies.find(reply => reply.type === "lease.granted")!;
    if (moment === "the target is off the feed") pane.offFeed = true;
    else {
      pane.screen = CLAUDE_EMPTY;
      leases.claim({ nodeId: NODE_ID, sessionId: SESSION_ID }, "another sender", "claim-2");
    }
    clock.advance(OCCUPIED_LINE_RETRY_MS);
    await drainMicrotasks();
    assert.equal(reports.release({ type: "lease.release", requestId: "release-1", nodeId: NODE_ID, sessionId: SESSION_ID, epoch: granted.epoch }, context), true, moment);
    assert.match(JSON.stringify(replies.at(-1)), /Report canceled/u, moment);
    assert.deepEqual(payloads, [], moment); reports.close();
  }
});

void test("a waiting report stays held while its target cannot be read, and ends when its target is gone", hang, async () => {
  for (const trouble of ["off the feed", "a failed read", "gone"] as const) {
    const pane = restingPane("claude", readPromptFixture("claude-mac-typed-suggestion-ansi.txt"));
    const { reports, payloads, clock, connect } = noticeReportPath("", false, true, () => [], pane);
    const replies: ServerMessage[] = [];
    reports.submit(reportMessage, { ...senderContext, send: reply => { replies.push(reply); } });
    await drainMicrotasks();
    if (trouble === "gone") connect({ targetGone: true });
    else Object.assign(pane, trouble === "off the feed" ? { offFeed: true } : { unreadable: true });
    clock.advance(OCCUPIED_LINE_RETRY_MS);
    await drainMicrotasks();
    Object.assign(pane, { offFeed: false, unreadable: false });
    connect({ targetGone: trouble === "gone" });
    await drainMicrotasks();
    assert.equal(replies.filter(reply => reply.type === "lease.granted").length, 1, `${trouble}: no try before the line is read`);
    pane.screen = CLAUDE_EMPTY;
    clock.advance(OCCUPIED_LINE_RETRY_MS);
    await drainMicrotasks();
    assert.deepEqual(payloads, trouble === "gone" ? [] : [sentReport], trouble);
    if (trouble === "gone") assert.partialDeepStrictEqual(replies.at(-1), { type: "error", code: "not-found" });
  }
});

void test("a report refused for anything but a readable occupied line ends at once", hang, async () => {
  const draft = readPromptFixture("claude-mac-typed-suggestion-ansi.txt");
  for (const [label, questionOpen, pane] of [
    ["a question that must be opened first", true, restingPane("codex", CODEX_EMPTY)],
    ["a menu only in the recent text", false, { ...restingPane("claude", CLAUDE_EMPTY), recent: MODEL_PICKER }],
    ["an agent of unknown kind", false, { ...restingPane("claude", draft), kind: undefined }],
  ] as const) {
    const { reports, payloads, clock } = noticeReportPath("", questionOpen, true, () => [], pane);
    const replies: ServerMessage[] = [];
    reports.submit(reportMessage, { ...senderContext, send: reply => { replies.push(reply); } });
    await drainMicrotasks();
    assert.partialDeepStrictEqual(replies.at(-1), { type: "error", code: "operator-session-required" }, label);
    clock.advance(OCCUPIED_LINE_RETRY_MS);
    await drainMicrotasks();
    assert.deepEqual([payloads, replies.filter(reply => reply.type === "lease.granted").length], [[], 1], label);
  }
});

void test("neither a report nor an ask's answer is typed into an open picker whose screen cannot be read", hang, async () => {
  const picker = () => ({ ...restingPane("claude", readPromptFixture("live-boxes/claude-2.1.289-model-picker-ansi.txt")), unreadable: true });
  const { reports, payloads, logs } = noticeReportPath("", false, true, () => [], picker());
  const replies: ServerMessage[] = [];
  reports.submit(reportMessage, { ...senderContext, peerCapabilities: ["report.queued"], send: reply => { replies.push(reply); } });
  await drainMicrotasks();
  assert.deepEqual(payloads, []);
  assert.partialDeepStrictEqual(replies.at(-1), { type: "report.status", status: "queued", held: true });
  assert.match(logs.at(-1) ?? "", /^report held: .*the pane could not be read/u);

  const pane = picker();
  const answer = remotePort({ outcome: "ok" });
  const send = () => handlerOver(answer.remote, "waiting", "", undefined, undefined, undefined, pane).handleClientMessage(promptMessage("occurrence-a"),
    OWNER_ID, undefined, undefined, undefined, "operator", undefined, undefined, undefined, { receiptOnly: true, sender: { kind: "operator", via: "ask" } });
  assert.partialDeepStrictEqual(await send(), { type: "error", code: "operator-session-required" });
  assert.deepEqual(answer.payloads, []);
  pane.status = "working";
  void send();
  await drainMicrotasks();
  assert.equal(answer.payloads.length, 1, "a working agent takes the answer as before");
});

void test("a held first brief waits for a connector that redials long after the first try", hang, async () => {
  const pane: Pane = { ...restingPane("codex", readPromptFixture("codex-0.174.0-draft-ansi.txt")), name: "lane" };
  const { remote, payloads } = remotePort({ outcome: "ok" });
  void handlerOver(remote, "waiting", "", undefined, undefined, undefined, pane).handleClientMessage(promptMessage("occurrence-a"), OWNER_ID,
    undefined, undefined, new AbortController().signal, "automation", undefined, undefined, undefined, { kickoff: true });
  await drainMicrotasks();
  Object.assign(pane, { offline: true, screen: CODEX_EMPTY });
  pane.clock.advance(60_000);
  await drainMicrotasks();
  pane.offline = false;
  pane.reconnected?.();
  await drainMicrotasks();
  assert.equal(payloads.length, 1);
});

void test("a notice is typed while an earlier report waits for the same input line", hang, async () => {
  const pane = restingPane("claude", readPromptFixture("claude-mac-typed-suggestion-ansi.txt"));
  const stored: string[] = [], progress = { ...reportMessage, prompt: "Progress [send 11111111]" };
  let moved = false;
  const { reports, payloads, clock } = noticeReportPath("", false, true, () => [], pane, undefined, () => ({
    destination: () => moved ? { kind: "orchestrator", ref: { kind: "session", node: NODE_ID, value: SESSION_ID } } : "direct",
    notice: () => false, report: (owner, report) => { if (owner === "direct") return "direct"; stored.push(report.text); },
  }));
  reports.submit(progress, senderContext);
  await drainMicrotasks();
  reports.submitNotice(noticeTarget, noticeText);
  await drainMicrotasks();
  assert.deepEqual(payloads, [{ paneId: PANE_ID, text: noticeText }]);
  moved = true; reports.submit(reportMessage, senderContext); await drainMicrotasks();
  const beforeTick = [...stored]; clock.advance(OCCUPIED_LINE_RETRY_MS); await drainMicrotasks();
  assert.deepEqual([beforeTick, stored], [[], [progress.prompt, reportMessage.prompt]]);
});

void test("a notice that respects drafts is refused at delivery if a draft appeared while queued", hang, async () => {
  const pane = restingPane("claude", CLAUDE_EMPTY);
  const { reports, payloads, connect, leases } = noticeReportPath("", false, false, () => [], pane);
  const leaseEvents: unknown[] = [];
  leases.onLeaseEvent(event => { leaseEvents.push(event); });
  const outcomes: string[] = [];
  reports.submitNotice(noticeTarget, noticeText, {
    respectDraft: true, written: () => assert.fail("notice was typed over a draft"), settled: outcome => outcomes.push(outcome),
  });
  pane.screen = readPromptFixture("claude-mac-typed-suggestion-ansi.txt");
  connect();
  await drainMicrotasks();
  assert.deepEqual([payloads, outcomes], [[], ["not-written"]]);
  assert.equal(leaseEvents.length, 0);
});

void test("a retry refused by the screen guard carries the connector code to the retry caller", hang, async () => {
  const { remote } = remotePort({ outcome: "refused", code: "prompt-composer-unconfirmed" });
  const codes: (string | undefined)[] = [];
  const reply = await handlerOver(remote).handleClientMessage(promptMessage("occurrence-a"), OWNER_ID,
    undefined, undefined, undefined, "automation", undefined, undefined, (_busy, code) => codes.push(code),
    { receiptOnly: true, failedTurn: { sessionId: SESSION_ID, turnId: "failed" } });
  assert.equal(reply.type, "error");
  assert.deepEqual(codes, ["prompt-composer-unconfirmed"]);
});

void test("a draft-safe notice carries the strongest input check the receiver announced", hang, async () => {
  for (const strict of [false, true]) {
    const { remote, payloads } = remotePort({ outcome: "ok" }, REMOTE_CAPABILITIES, strict);
    const reply = await handlerOver(remote, undefined, "", undefined, undefined, undefined, restingPane("claude", CLAUDE_EMPTY))
      .handleClientMessage(promptMessage("occurrence-a"), OWNER_ID,
      undefined, undefined, undefined, "automation", undefined, undefined, undefined, { receiptOnly: true, respectDraft: true });
    assert.notEqual(reply.type, "error");
    assert.deepEqual(payloads, [{ paneId: PANE_ID, text: "REPORT lane DONE",
      ...(strict ? { requireEmptyInputLine: true } : { inputLineCheck: true }) }]);
  }
});

void test("a report is typed once on an idle Claude screen with a row under its footer, and to a working Gemini agent", hang, async () => {
  const working = readPromptFixture("agy-1.5.27-working-plain.txt");
  for (const [label, kind, screen, status] of [
    ["a row under the footer", "claude", `${CLAUDE_EMPTY.trimEnd()}\n  one more row`, "done"],
    ["Gemini at work", "gemini", working, "working"],
    ["Gemini at work that Herdr calls done", "gemini", working, "done"],
  ] as const) {
    const { reports, payloads, clock } = noticeReportPath("", false, true, () => [], { ...restingPane(kind, screen), status });
    reports.submit(reportMessage, senderContext);
    await drainMicrotasks();
    clock.advance(OCCUPIED_LINE_RETRY_MS);
    await drainMicrotasks();
    assert.deepEqual(payloads, [sentReport], label);
  }
});

void test("a report is typed once on an idle named Claude session, and to a Codex agent that ended on a question in prose", hang, async () => {
  for (const [kind, fixture] of [
    ["claude", "claude-2.1.358-windows-named-idle-ansi.txt"], ["claude", "live-boxes/meeting-orch-box-ansi.txt"],
    ["codex", "codex-mac-prose-question-0159-ansi.txt"], ["codex", "codex-0.174.0-question-12h-ansi.txt"],
  ] as const) {
    const { reports, payloads, clock } = noticeReportPath("", false, true, () => [], restingPane(kind, readPromptFixture(fixture)));
    reports.submit(reportMessage, senderContext);
    await drainMicrotasks();
    clock.advance(OCCUPIED_LINE_RETRY_MS);
    await drainMicrotasks();
    assert.deepEqual(payloads, [sentReport], fixture);
  }
});

void test("a report is typed at once on an idle Muse line on Windows, and waits while the line holds a draft", hang, async () => {
  const empty = readPromptFixture("muse-1.5.5-windows-empty-ansi.txt");
  const idle = noticeReportPath("", false, true, () => [], restingPane("muse", empty));
  idle.reports.submit(reportMessage, senderContext);
  await drainMicrotasks();
  assert.deepEqual(idle.payloads, [sentReport]);

  const pane = restingPane("muse", readPromptFixture("muse-1.5.5-windows-draft-ansi.txt"));
  const { reports, payloads, clock } = noticeReportPath("", false, true, () => [], pane);
  reports.submit(reportMessage, senderContext);
  await drainMicrotasks();
  clock.advance(OCCUPIED_LINE_RETRY_MS);
  await drainMicrotasks();
  assert.deepEqual(payloads, []);
  pane.screen = empty;
  clock.advance(OCCUPIED_LINE_RETRY_MS);
  await drainMicrotasks();
  assert.deepEqual(payloads, [sentReport]);
});

void test("a refused first brief or setup marker is typed once the line is empty, or not at all when its start ends", hang, async () => {
  for (const [name, kickoff] of [["lane", true], ["setup-check-0123456789abcdef0123", false]] as const) {
    for (const end of ["emptied", "aborted"] as const) {
      const pane: Pane = { ...restingPane("codex", readPromptFixture("codex-0.174.0-draft-ansi.txt")), name };
      const { remote, payloads } = remotePort({ outcome: "ok" });
      const start = new AbortController();
      let writeIssued = false;
      const reply = handlerOver(remote, "waiting", "", undefined, undefined, undefined, pane).handleClientMessage(promptMessage("occurrence-a"), OWNER_ID,
        undefined, undefined, start.signal, "automation", undefined, () => { writeIssued = true; }, undefined, { kickoff });
      await drainMicrotasks();
      pane.clock.advance(OCCUPIED_LINE_RETRY_MS);
      await drainMicrotasks();
      assert.deepEqual([payloads, writeIssued], [[], false], name);
      if (end === "emptied") pane.screen = CODEX_EMPTY;
      else start.abort();
      pane.clock.advance(OCCUPIED_LINE_RETRY_MS);
      await drainMicrotasks();
      assert.equal(payloads.length, end === "emptied" ? 1 : 0, `${name} ${end}`);
      if (end === "aborted") assert.partialDeepStrictEqual(await reply, { type: "error", code: "operator-session-required" });
    }
  }
});

void test("effort keys reach a resting Claude agent only over an empty line", hang, async () => {
  for (const [screen, status, typed] of [
    [CLAUDE_EMPTY, "done", 1], [readPromptFixture("claude-mac-typed-suggestion-ansi.txt"), "done", 0],
    [readPromptFixture("claude-mac-typed-suggestion-ansi.txt"), "working", 1],
  ] as const) {
    const { remote, payloads } = remotePort({ outcome: "ok" });
    const handler = handlerOver(remote, "waiting", "", undefined, undefined, undefined, { ...restingPane("claude", screen), status });
    await handler.deliverKeys({ type: "session.keys", requestId: "effort-1", nodeId: NODE_ID, sessionId: SESSION_ID, epoch: 1, data: "\x1b[1;2A", effort: true }, OWNER_ID, "operator");
    assert.equal(payloads.length, typed, status);
  }
});

void test("a first brief still reaches an agent without a session whose line is not recognised as empty", hang, async () => {
  const pane: Pane = { ...restingPane("muse", "a Muse screen on Windows"), status: "idle", sessionId: null };
  const { remote, payloads } = remotePort({ outcome: "ok" });
  const leases = new LeaseRegistry({ ttlMs: 10_000, schedule: NO_EXPIRY_SCHEDULER });
  leases.claim(occurrenceLeaseKey(NODE_ID, "occurrence-a"), OWNER_ID, "claim-1");
  void handlerOver(remote, "waiting", "", undefined, { leases, questionOpen: false }, undefined, pane).deliverOccurrenceKeys(
    { type: "occurrence.keys", requestId: "brief-1", nodeId: NODE_ID, agentId: "agent-a", occurrenceId: "occurrence-a", epoch: 1, data: "First brief\r" },
    OWNER_ID, undefined, undefined, undefined, "automation", undefined, undefined, undefined, { kickoff: true });
  await drainMicrotasks();
  assert.deepEqual(payloads, [{ paneId: PANE_ID, text: "First brief" }]);
});

void test("a Gemini or Codex pane quoting menu words above its box is not refused by readOccurrenceBaseline", hang, async () => {
  const quoted = "  • Menu words: Esc to cancel / Enter to select / Do you want to proceed?.\n\n";
  const agyScreen = `${quoted}${"─".repeat(60)}\n>\n${"─".repeat(60)}\n? for shortcuts   Gemini 4 · high`;
  const unruledCodex = readPromptFixture("codex-0.162.1-resumed-idle-ansi.txt").replace("Worked for 2m 25s", `${quoted.trim()}\n\n  Worked for 2m 25s`);
  const approval = readPromptFixture("agy-1.5.27-approval-plain.txt");
  for (const [kind, screen, refused] of [["gemini", agyScreen, false], ["codex", `${quoted}${CODEX_EMPTY}`, false], ["codex", unruledCodex, false], ["gemini", approval, true]] as const) {
    const { remote, payloads } = remotePort({ outcome: "ok" });
    const pane: Pane = { ...restingPane(kind, screen), recent: stripVTControlCharacters(screen) };
    const reply = await handlerOver(remote, "waiting", "", undefined, undefined, undefined, pane)
      .handleClientMessage(promptMessage("occurrence-a"), OWNER_ID, undefined, undefined, undefined, "automation");
    assert.deepEqual([reply.type === "error" ? reply.code : "ok", payloads.length], [refused ? "operator-session-required" : "ok", refused ? 0 : 1], kind);
  }
});

const TINY_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
void test("a held image delivery keeps the delivery claim and saved images", hang, async () => {
  const events: string[] = [];
  const promptSender: PromptSenderRecorder = {
    mintDeliveryId: () => "0123456789abcdef",
    recordDelivery: () => "recorded",
    recordImages: () => true,
    deleteDelivery: (id) => { events.push(`delete:${id}`); },
  };
  const sentImages = {
    save: () => { events.push("save"); return Promise.resolve([]); },
    settle: (id: string) => { events.push(`settle:${id}`); },
    discard: (id: string) => { events.push(`discard:${id}`); },
  };
  const reply = await handlerOver(remotePort({ outcome: "ok", submission: "held", attachmentPaths: ["/tmp/img.png"] }).remote,
    undefined, "", undefined, undefined, undefined, undefined, promptSender, sentImages).handleClientMessage(
    { ...promptMessage(), delivery: "queue", attachments: [{ mediaType: "image/png", data: TINY_PNG }] }, OWNER_ID, undefined, undefined, undefined, "operator");
  assert.deepEqual([reply.type === "error" ? reply.code : reply.type, events], ["delivery-unconfirmed", ["save", "settle:0123456789abcdef"]]);
});
