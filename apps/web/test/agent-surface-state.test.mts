import assert from "node:assert/strict";
import test from "node:test";

import {
  apiErrorRetryNotice,
  answerComposerState,
  shouldRenderDidNotTake,
  keyboardDisabledHint,
  promptComposerState,
  sendSubmissionSucceeded,
  latestSendOutcomeLine,
  heldSendOutcome,
  type KillEvidence,
  type RecentSend,
} from "../src/features/agent/surfaceState.ts";
import type { AgentRow } from "../src/shared/fleet/model.ts";
import { commandSender, startNewConversation, type CommandReply } from "../src/features/agent/commandRun.ts";
import { NOTICE_VISIBLE_MS, noticeExpired } from "../src/features/agent/stopControl.ts";
import type { AnswerRecord } from "../src/features/answer/state.ts";
import type { LeaseState } from "../src/features/lease/state.ts";

const killEvidence: KillEvidence = {
  runtime: "2h 04m",
  lastOutputAge: "12s",
  parent: "atlas-orch",
  // Test contract corrected because: the operator vocabulary replaced the lease state words (CAI-1850).
  boundedWaitSeconds: 30,
};

void test("the agent API retry notice uses Eastern time and short copy for each host state", () => {
  const now = new Date("2026-03-08T06:30:00.000Z");
  const notice = (apiErrorRetry: AgentRow["apiErrorRetry"]) => apiErrorRetryNotice({ feed: "live", apiErrorRetry }, false, now);
  assert.equal(notice({ kind: "waiting", nextTryAt: "2026-03-08T07:32:00.000Z" }), "Stopped on an API error, next try 3:32 AM ET");
  assert.equal(notice({ kind: "waiting" }), "Stopped on an API error");
  assert.equal(notice({ kind: "waiting", nextTryAt: "invalid" }), "Stopped on an API error");
  assert.equal(notice({ kind: "continued", continuedAt: "2026-03-08T06:27:00.000Z" }), "Continued after an API error, 1:27 AM ET");
  assert.equal(notice({ kind: "continued", continuedAt: "invalid" }), undefined);
  assert.equal(notice({ kind: "not-curable", label: "Wrong model name" }), "Wrong model name");
  assert.equal(notice({ kind: "exhausted", reason: "tries-used" }), "Stopped on an API error, no more tries");
  assert.equal(notice({ kind: "exhausted", reason: "too-old" }), "Stopped on an API error");
  assert.equal(notice(undefined), undefined);
});

void test("the agent API retry notice stays hidden until both feeds are ready", () => {
  const apiErrorRetry = { kind: "waiting" } as const;
  assert.equal(apiErrorRetryNotice({ feed: "dropped", apiErrorRetry }, false), undefined);
  assert.equal(apiErrorRetryNotice({ feed: "unreachable", apiErrorRetry }, false), undefined);
  assert.equal(apiErrorRetryNotice({ feed: "live", apiErrorRetry }, true), undefined);
  const replaying: Pick<AgentRow, "feed" | "apiErrorRetry" | "rosterPending"> = { feed: "live", apiErrorRetry, rosterPending: true };
  assert.deepEqual([
    apiErrorRetryNotice(replaying, false),
    apiErrorRetryNotice({ feed: "live", apiErrorRetry }, false, undefined, "down"),
    apiErrorRetryNotice({ feed: "live", apiErrorRetry }, false, undefined, "connecting"),
  ], [undefined, undefined, undefined]);
  assert.equal(apiErrorRetryNotice({ feed: "live", apiErrorRetry }, false), "Stopped on an API error");
});
const connectionLostLease: LeaseState = {
  kind: "lease-unknown",
  ownerId: "operator",
  epoch: 4,
  expiresAt: "2026-09-03T16:48:00.000Z",
  reason: "connection-lost",
  requestId: null,
  asOf: "2026-09-03T16:43:00.000Z",
};

function createAnswer(overrides: Partial<AnswerRecord> = {}): AnswerRecord {
  return {
    id: "answer-1",
    requestId: "answer-1",
    nodeId: "machine-a",
    sessionId: "session-a",
    agentId: "agent-a",
    questionId: "question-a",
    answer: "Production",
    sentAt: "2026-09-03T16:42:00Z",
    status: "sent",
    ...overrides,
  };
}

const availableLease: LeaseState = {
  ...connectionLostLease,
  kind: "unclaimed",
  ownerId: null,
  reason: null,
  epoch: 0,
  expiresAt: null,
};
const heldByOtherLease: LeaseState = {
  ...connectionLostLease,
  kind: "held-by-someone-else",
  ownerId: "another-operator",
  reason: null,
};
const heldByCurrentUserLease: LeaseState = {
  ...connectionLostLease,
  kind: "yours",
  ownerId: "operator",
  reason: null,
};
const claimPendingLease: LeaseState = {
  ...availableLease,
  kind: "claim-pending",
  requestId: "claim-1",
};

// this composer's own claim in flight, a reconnect or a dead feed holds the composer back.
void test("prompt control state sends from any tab, and waits only on a reconnect or a dropped feed", () => {
  const sendable = { inputDisabled: false, buttonDisabled: false };
  const waiting = { inputDisabled: true, buttonDisabled: true };
  for (const leaseState of [claimPendingLease, availableLease, heldByOtherLease, heldByCurrentUserLease]) {
    assert.deepEqual(
      promptComposerState({ feed: "live", leaseOwner: leaseState.ownerId, currentUser: "operator", leaseState }),
      sendable,
      leaseState.kind,
    );
  }
  assert.deepEqual(
    promptComposerState({
      feed: "live",
      leaseOwner: null,
      currentUser: "operator",
      leaseState: { ...availableLease, resumePending: true },
    }),
    waiting,
  );
  assert.deepEqual(
    promptComposerState({ feed: "dropped", leaseOwner: null, currentUser: "operator", leaseState: availableLease }),
    waiting,
  );
  assert.equal(
    keyboardDisabledHint({
      feed: "live",
      leaseOwner: heldByOtherLease.ownerId,
      currentUser: "operator",
      leaseState: heldByOtherLease,
    }),
    null,
  );
  assert.equal(
    keyboardDisabledHint({
      feed: "live",
      leaseOwner: null,
      currentUser: "operator",
      leaseState: { ...availableLease, kind: "lease-unknown" },
    }),
    null,
  );
  assert.equal(
    keyboardDisabledHint({
      feed: "live",
      leaseOwner: null,
      currentUser: "operator",
      leaseState: { ...availableLease, kind: "lease-unknown", resumePending: true },
    }),
    "Keyboard disconnected",
  );
});

void test("input and prompt text clears only when the send callback does not report failure", () => {
  assert.equal(sendSubmissionSucceeded(false), false);
  assert.equal(sendSubmissionSucceeded(true), true);
  assert.equal(sendSubmissionSucceeded(undefined), true);
});

void test("did-not-take report renders for live evidence", () => {
  assert.equal(
    shouldRenderDidNotTake("did-not-take", "live", killEvidence),
    true,
  );
});

void test("did-not-take report stays hidden when the feed has dropped", () => {
  assert.equal(
    shouldRenderDidNotTake("did-not-take", "dropped", killEvidence),
    false,
  );
});

void test("the answer composer is open when nothing stands in the way", () => {
  assert.deepEqual(
    answerComposerState({ feed: "live", leaseOwner: "operator", currentUser: "operator" }),
    { disabled: false, notice: null },
  );
});

void test("the answer composer exposes each answer outcome", () => {
  const baseProps = {
    feed: "live" as const,
    leaseOwner: "operator",
    currentUser: "operator",
  };
  assert.deepEqual(
    answerComposerState({ ...baseProps, answerRecord: createAnswer({ status: "sent" }) }),
    { disabled: true, notice: "answer pending" },
  );
  assert.deepEqual(
    answerComposerState({ ...baseProps, answerRecord: createAnswer({ status: "accepted" }) }),
    { disabled: true, notice: "answer accepted" },
  );
  assert.deepEqual(
    answerComposerState({
      ...baseProps,
      answerRecord: createAnswer({ status: "partial" }),
    }),
    {
      disabled: true,
      notice: "Check the pane before sending Enter",
      detail: "Enter not confirmed",
    },
  );
  assert.deepEqual(
    answerComposerState({
      ...baseProps,
      answerRecord: createAnswer({ status: "question-changed" }),
    }),
    { disabled: false, notice: "question changed" },
  );
  assert.deepEqual(
    answerComposerState({
      ...baseProps,
      answerRecord: createAnswer({ status: "failed", errorMessage: "wire error" }),
    }),
    { disabled: false, notice: "answer failed", detail: "wire error" },
  );
  assert.deepEqual(
    answerComposerState({
      ...baseProps,
      answerRecord: createAnswer({ status: "unknown", unknownReason: "socket closed" }),
    }),
    { disabled: true, notice: "answer outcome unknown", detail: "socket closed" },
  );
});

void test("a stale result for an earlier question leaves the newly rendered composer enabled", () => {
  // Test contract corrected because: a stale outcome must not disable later questions (panel R1 A1).
  assert.deepEqual(
    answerComposerState({
      feed: "live",
      leaseOwner: "operator",
      currentUser: "operator",
      questionId: "question-b",
      answerRecord: createAnswer({
        questionId: "question-a",
        status: "question-changed",
      }),
    }),
    { disabled: false, notice: null },
  );
  assert.deepEqual(
    answerComposerState({
      feed: "live",
      leaseOwner: "operator",
      currentUser: "operator",
      questionId: "question-b",
      answerRecord: createAnswer({
        questionId: "question-a",
        status: "accepted",
      }),
    }),
    { disabled: false, notice: null },
  );
});

function send(id: string, sentAt: string, status: RecentSend["status"], extra: Partial<RecentSend> = {}): RecentSend {
  return { id, requestId: id, kind: "prompt", nodeId: "machine-a", sessionId: "session-a", text: id, sentAt, status, ...extra };
}

void test("the send line names the latest send's outcome when it went wrong or is unknown, and nothing otherwise", () => {
  const expected = [
    ["sent", null],
    ["delivered", null],
    ["started", null],
    ["seen", "Sent"],
    ["pending", "Send not started yet"],
    ["not-seen", "Send not seen in the pane"],
    ["unconfirmed", "Send not confirmed"],
    ["failed", "Send failed"],
    ["unknown", "Send outcome unknown"],
  ] as const;
  for (const [status, text] of expected) {
    assert.deepEqual(
      latestSendOutcomeLine([send("only", "2026-09-03T16:42:00Z", status)]),
      text === null ? null : { text, detail: null },
      status,
    );
  }
  assert.equal(latestSendOutcomeLine([]), null, "no sends, no line");
});

void test("a notice expires once its time is up, and one without a time stays", () => {
  const at = "2026-09-03T16:42:00.000Z";
  const endMs = Date.parse(at) + NOTICE_VISIBLE_MS;
  assert.deepEqual(
    [noticeExpired(at, endMs - 1), noticeExpired(at, endMs), noticeExpired(undefined, endMs)],
    [false, true, false],
  );
});

void test("Compact is offered for Claude where the machine takes session commands, and sends /compact", async () => {
  const sent: unknown[] = [];
  let offered = true;
  const transport = {
    sessionCommandsAvailable: () => offered,
    sendSessionCommand: (...args: unknown[]): Promise<CommandReply> => { sent.push(args); return Promise.resolve({ outcome: "delivered" }); },
  };
  const agent = { agentKind: "claude" as const, machine: "machine-a", sessionId: "session-a", occurrenceId: "occurrence-a" };
  await commandSender(agent, connectionLostLease, transport)?.("/compact");
  assert.deepEqual(sent, [[{ nodeId: "machine-a", sessionId: "session-a", targetOccurrenceId: "occurrence-a" }, 4, "/compact"]]);
  assert.equal(commandSender({ ...agent, agentKind: "codex" }, connectionLostLease, transport), undefined);
  offered = false;
  assert.equal(commandSender(agent, connectionLostLease, transport), undefined);
});

void test("New conversation names every end and never claims the new session", async () => {
  const run = async (reply: CommandReply, maySend = true, cancelAtOnce = false) => {
    const notices: [string, boolean][] = [];
    const sent: string[] = [];
    const waits: { milliseconds: number; end: () => void }[] = [];
    let cancelled = 0;
    const cancel = startNewConversation({
      send: (command) => { sent.push(command); return Promise.resolve(reply); },
      maySend: () => maySend,
      onNotice: (notice, running) => notices.push([notice, running]),
      after: (milliseconds, end) => { waits.push({ milliseconds, end }); return () => { cancelled += 1; }; },
    });
    if (cancelAtOnce) cancel();
    await Promise.resolve();
    return { notices, sent, waits, cancel, cancelled: () => cancelled };
  };
  const delivered = await run({ outcome: "delivered" });
  assert.deepEqual([delivered.sent, delivered.notices], [["/clear"], [["Starting", true]]]);
  assert.deepEqual(delivered.waits.map((wait) => wait.milliseconds), [10_000]);
  const early = await run({ outcome: "delivered" }, true, true);
  assert.deepEqual([early.notices, early.waits], [[["Starting", true]], []], "cancelled before the reply");
  delivered.waits[0]?.end();
  assert.deepEqual(delivered.notices.at(-1), ["New conversation not confirmed", false]);
  // The new session remounts the buttons, which cancels the run and its wait.
  const followed = await run({ outcome: "delivered" });
  followed.cancel();
  assert.equal(followed.cancelled(), 1);
  const ends: [CommandReply, string][] = [
    [{ outcome: "refused", reason: "Agent session changed" }, "New conversation refused: Agent session changed"],
    [{ outcome: "unknown" } as CommandReply, "New conversation delivery unknown"],
    [{ outcome: "menu-open" } as CommandReply, "New conversation opened a menu"],
  ];
  for (const [reply, notice] of ends) assert.deepEqual((await run(reply)).notices.at(-1), [notice, false]);
  const held = await run({ outcome: "delivered" }, false);
  assert.deepEqual([held.sent, held.notices], [[], [["New conversation not sent", false]]]);
});

void test("heldSendOutcome surfaces delivery refusal lines with text restored, and leaves held out of the box", () => {
  const notProven = send("refused-proven", "2026-09-03T16:42:00Z", "failed", {
    errorMessage: "Prompt not typed: this delivery way is not proven for this agent on this machine",
  });
  assert.deepEqual(
    latestSendOutcomeLine([send("queued-1", "2026-09-03T16:42:00Z", "delivered", { delivery: "queue" })]),
    { text: "Queued", detail: null },
  );
  assert.deepEqual(
    latestSendOutcomeLine([send("held-1", "2026-09-03T16:42:00Z", "not-seen", { delivery: "now", deliveryOutcome: "held", deliveryNote: "Prompt not submitted" })]),
    { text: "Send held", detail: "Prompt not submitted" },
  );
  assert.deepEqual(
    heldSendOutcome(notProven),
    { kind: "refused", notice: "this delivery way is not proven for this agent on this machine" },
  );
});
