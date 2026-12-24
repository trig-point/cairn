import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import type { ServerMessage } from "@cairn/contract";
import { PROMPT_RECEIPT_TIMEOUT_MS, SendStateStore } from "../src/features/send/state.ts";
import { ChatEchoStore, chatSentPrompts } from "../src/features/chat/echo.ts";
import { latestSendOutcomeLine } from "../src/features/agent/surfaceState.ts";

const requestId = "prompt-stage-request", sessionId = "session-a";

function beginPrompt(text = "summarize the open review threads"): SendStateStore {
  const store = new SendStateStore({ now: () => "2026-09-27T22:00:00.000Z" });
  store.begin({ requestId, kind: "prompt", nodeId: "machine-a", sessionId, text });
  return store;
}

const delivered: ServerMessage = {
  type: "prompt.delivered",
  requestId, sessionId, epoch: 2,
};
const pending: ServerMessage = {
  type: "prompt.pending",
  requestId, sessionId, epoch: 2, waitedMs: 8_000,
};
const startedByWorking: ServerMessage = {
  type: "prompt.accepted",
  requestId, sessionId, epoch: 2, startedBy: "working",
};
const startedByText: ServerMessage = { ...startedByWorking, startedBy: "text" };

void test("a delivered prompt shows delivered, then pending with the time waited", () => {
  const store = beginPrompt();
  assert.equal(store.receive(delivered), true);
  assert.equal(store.get(requestId)?.status, "delivered");
  assert.equal(store.receive(pending), true);
  assert.equal(store.get(requestId)?.status, "pending");
  assert.equal(store.get(requestId)?.waitedMs, 8_000);
});

void test("a started prompt names what was seen", () => {
  for (const [frame] of [
    [startedByWorking, "the agent went to working"], [startedByText, "the prompt appeared in the pane"],
  ] as const) {
    const store = beginPrompt();
    store.receive(delivered);
    store.receive(frame);
    assert.equal(store.get(requestId)?.status, "started");
  }
});

void test("a lost connection after delivery says the prompt was delivered and not yet seen starting", () => {
  const store = beginPrompt();
  store.receive(delivered);
  store.markConnectionLost();
  assert.equal(store.get(requestId)?.status, "unknown");
  assert.match(store.get(requestId)?.unknownReason ?? "", /delivered and not yet seen starting/u);
});

void test("the prompt's stage only moves forward and reads started only after a prompt.accepted", () => {
  const frames = [delivered, pending, startedByWorking, startedByText];
  fc.assert(fc.property(fc.array(fc.constantFrom(...frames), { maxLength: 8 }), (sequence) => {
    const store = beginPrompt();
    let reached = 0;
    let acceptedSeen = false;
    for (const frame of sequence) {
      store.receive(frame);
      acceptedSeen ||= frame.type === "prompt.accepted";
      const status = store.get(requestId)!.status;
      const stage = status === "started" ? 2 : status === "pending" || status === "delivered" ? 1 : 0;
      assert.ok(stage >= reached, `${frame.type} moved the stage back`);
      assert.ok(status !== "started" || acceptedSeen, "started without a prompt.accepted frame");
      reached = stage;
    }
  }), { numRuns: 300 });
});

const occurrenceRequestId = "occurrence-prompt-request";
const occurrenceAddress = { nodeId: "machine-a", occurrenceId: "occurrence-a" } as const;

function beginOccurrencePrompt(acknowledged = true): SendStateStore {
  const store = new SendStateStore({ now: () => "2026-09-27T22:00:00.000Z" });
  store.begin({
    requestId: occurrenceRequestId, kind: "prompt", ...occurrenceAddress, sessionId: "starting-row",
    text: "summarize the open review threads",
  });
  if (acknowledged) store.receive({
    type: "keys.accepted",
    requestId: occurrenceRequestId, ...occurrenceAddress,
  });
  return store;
}

void test("a starting agent's prompt settles as started or pending by its node and occurrence", () => {
  const started = beginOccurrencePrompt();
  assert.equal(started.receive({
    type: "prompt.accepted",
    requestId: occurrenceRequestId, ...occurrenceAddress, epoch: 1, startedBy: "working",
  }), true);
  assert.equal(started.get(occurrenceRequestId)?.status, "started");
  const waited = beginOccurrencePrompt();
  assert.equal(waited.receive({
    type: "prompt.pending",
    requestId: occurrenceRequestId, ...occurrenceAddress, epoch: 1, waitedMs: 8_000,
  }), true);
  assert.equal(waited.get(occurrenceRequestId)?.status, "pending");
  assert.equal(waited.get(occurrenceRequestId)?.waitedMs, 8_000);
});

void test("unreceived prompts fail within ten minutes of sending across every intermediate state", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  for (const stage of ["pending", "not-seen", "unknown", "sent", "delivered", "started", "unconfirmed"]) {
    const store = new SendStateStore();
    const changes: string[] = [];
    store.subscribe(() => changes.push(store.get(requestId)?.status ?? "reset"));
    store.begin({ requestId, kind: "prompt", nodeId: "machine-a", sessionId, text: "check delivery",
      ...(stage === "unconfirmed" ? { attachments: [] } : {}) });
    context.mock.timers.tick(PROMPT_RECEIPT_TIMEOUT_MS - 1);
    if (stage === "delivered") store.receive(delivered);
    if (stage === "started") store.receive(startedByWorking);
    if (stage === "pending") store.receive(pending);
    if (stage === "not-seen" || stage === "unconfirmed") store.receive({
      type: "error", requestId, code: "delivery-unconfirmed", message: "Receipt unavailable",
    });
    if (stage === "unknown") store.markConnectionLost();
    assert.equal(store.get(requestId)?.status, stage);
    context.mock.timers.tick(1);
    assert.equal(changes.at(-1), "failed", stage);
    const records = store.list("machine-a", sessionId);
    assert.deepEqual(latestSendOutcomeLine(records), { text: "Send failed", detail: "Receipt not confirmed" });
    assert.deepEqual(chatSentPrompts(records), []);
    assert.equal(store.receive(pending), false);
  }
});

void test("transcript receipts settle identical prompts separately and reset cancels expiry", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const store = beginPrompt("same prompt");
  const echoes = new ChatEchoStore();
  const scope = { nodeId: "machine-a", vendor: "claude", paneId: "pane-a" } as const;
  echoes.pending(scope, [], [], sessionId);
  store.begin({ requestId: "second", kind: "prompt", nodeId: "machine-a", sessionId, text: "same prompt" });
  const sends = () => chatSentPrompts(store.list("machine-a", sessionId));
  store.receive(pending);
  const item = { kind: "you", itemId: "receipt", revision: 1, recordedAt: null,
    text: "same prompt", clip: { clipped: false }, abandoned: false } as const;
  assert.deepEqual(echoes.pending(scope, sends(), [item], sessionId).map((send) => send.sendId), ["second"]);
  for (const received of echoes.received(scope)) store.confirmReceipt(received);
  assert.deepEqual(latestSendOutcomeLine([store.get(requestId)!]), { text: "Sent", detail: null, seenAt: "2026-09-27T22:00:00.000Z" });
  context.mock.timers.tick(PROMPT_RECEIPT_TIMEOUT_MS - 1);
  store.reset();
  const changes: string[] = [];
  store.subscribe(() => changes.push(store.get("second")!.status));
  store.begin({ requestId: "second", kind: "prompt", nodeId: "machine-a", sessionId, text: "new prompt" });
  context.mock.timers.tick(1);
  assert.deepEqual(changes, ["sent"]);
  store.confirmReceipt("second");
  context.mock.timers.tick(PROMPT_RECEIPT_TIMEOUT_MS);
  assert.deepEqual(changes, ["sent", "seen"]);
});

void test("unsubmitted prompts keep a truthful echo until the transcript arrives", () => {
  for (const [message, label] of [["Prompt not submitted", "Not sent"], ["Prompt submission unconfirmed", "Not confirmed"]] as const) {
    const store = beginPrompt("check delivery");
    store.receive({ type: "error", requestId, code: "delivery-unconfirmed", message });
    const sends = chatSentPrompts(store.list("machine-a", sessionId));
    const echoes = new ChatEchoStore();
    const scope = { nodeId: "machine-a", vendor: "claude", paneId: "pane-a" } as const;
    echoes.pending(scope, [], [], sessionId);
    assert.equal(echoes.pending(scope, sends, [], sessionId)[0]?.statusLabel, label);
    assert.deepEqual(echoes.pending(scope, sends, [{ kind: "you", itemId: "receipt", revision: 1, recordedAt: null,
      text: "check delivery", clip: { clipped: false }, abandoned: false }], sessionId), []);
    store.reset();
  }
});
