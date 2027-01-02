import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import type { ServerMessage } from "@cairn/contract";
import { PROMPT_RECEIPT_TIMEOUT_MS, SendStateStore } from "../src/features/send/state.ts";
import { ChatEchoStore, chatSentPrompts } from "../src/features/chat/echo.ts";
import type { TranscriptItem } from "../src/features/chat/merge.ts";
import { heldSendOutcome, latestSendOutcomeLine } from "../src/features/agent/surfaceState.ts";

const requestId = "prompt-stage-request", sessionId = "session-a";

function beginPrompt(text = "summarize the open review threads"): SendStateStore {
  const store = new SendStateStore({ now: () => "2026-09-27T22:00:00.000Z" });
  store.begin({ requestId, kind: "prompt", nodeId: "machine-a", sessionId, text });
  return store;
}

const recordNaming = (...sends: string[]): Extract<TranscriptItem, { kind: "you" }> =>
  ({ kind: "you", itemId: "receipt", revision: 1, recordedAt: null, text: "any text", clip: { clipped: false }, abandoned: false, sends });
const receipt = (...sends: string[]) => ({ nodeId: "machine-a", sessionId, items: [recordNaming(...sends)] });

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

void test("a prompt without a receipt reads not confirmed after ten minutes in every state, and a later record still settles it", (context) => {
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
    assert.equal(changes.at(-1), "not-received", stage);
    const records = store.list("machine-a", sessionId);
    assert.deepEqual(latestSendOutcomeLine(records), { text: "Receipt not confirmed", detail: records[0]?.unknownReason ?? records[0]?.deliveryNote ?? null });
    assert.deepEqual(chatSentPrompts(records), []);
    assert.equal(store.receive(pending), false);
    store.receivePage(receipt(requestId));
    assert.equal(store.get(requestId)?.status, "seen", stage);
  }
});

void test("transcript receipts settle identical prompts separately and reset cancels expiry", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const store = beginPrompt("same prompt");
  const echoes = new ChatEchoStore();
  const scope = { nodeId: "machine-a", vendor: "claude", paneId: "pane-a" } as const;
  echoes.pending(scope, [], sessionId);
  store.begin({ requestId: "second", kind: "prompt", nodeId: "machine-a", sessionId, text: "same prompt" });
  const sends = () => chatSentPrompts(store.list("machine-a", sessionId));
  store.receive(pending);
  store.receivePage(receipt(requestId));
  assert.deepEqual(echoes.pending(scope, sends(), sessionId).map((send) => send.sendId), ["second"]);
  assert.deepEqual(latestSendOutcomeLine([store.get(requestId)!]), { text: "Sent", detail: null, seenAt: "2026-09-27T22:00:00.000Z" });
  context.mock.timers.tick(PROMPT_RECEIPT_TIMEOUT_MS - 1);
  store.reset();
  const changes: string[] = [];
  store.subscribe(() => changes.push(store.get("second")!.status));
  store.begin({ requestId: "second", kind: "prompt", nodeId: "machine-a", sessionId, text: "new prompt" });
  context.mock.timers.tick(1);
  assert.deepEqual(changes, ["sent"]);
  store.receivePage(receipt("second"));
  context.mock.timers.tick(PROMPT_RECEIPT_TIMEOUT_MS);
  assert.deepEqual(changes, ["sent", "seen"]);
});

void test("unsubmitted prompts keep a truthful echo until the transcript arrives", () => {
  for (const [message, label] of [["Prompt not submitted", "Not sent"], ["Prompt submission unconfirmed", "Not confirmed"]] as const) {
    const store = beginPrompt("check delivery");
    const echoes = new ChatEchoStore();
    const scope = { nodeId: "machine-a", vendor: "claude", paneId: "pane-a" } as const;
    const shown = () => echoes.pending(scope, chatSentPrompts(store.list("machine-a", sessionId)), sessionId);
    echoes.pending(scope, [], sessionId);
    assert.equal(shown()[0]?.statusLabel, undefined);
    store.receive({ type: "error", requestId, code: "delivery-unconfirmed", message });
    assert.equal(shown()[0]?.statusLabel, label);
    store.receivePage(receipt(requestId));
    assert.deepEqual(shown(), []);
    store.reset();
  }
});

void test("only a page of the send's own machine and session receives it, a refusal stays, and a lost or repeated reply decides nothing", () => {
  const refused: ServerMessage = { type: "error", requestId, code: "no-lease", message: "Another tab holds the agent" };
  const repeated: ServerMessage = { type: "error", requestId, code: "delivery-unconfirmed", message: "Message already sent" };
  for (const [name, before, page, expected] of [
    ["wrong machine", () => undefined, { ...receipt(requestId), nodeId: "machine-b" }, "sent"],
    ["wrong session", () => undefined, { ...receipt(requestId), sessionId: "session-b" }, "sent"],
    ["another send's record", () => undefined, receipt("another"), "sent"],
    ["a lost reply", (store) => store.markConnectionLost(), receipt(requestId), "seen"],
    ["a repeated send", (store) => store.receive(repeated), receipt(requestId), "seen"],
    ["a refusal", (store) => store.receive(refused), receipt(requestId), "failed"],
  ] as readonly (readonly [string, (store: SendStateStore) => unknown, ReturnType<typeof receipt>, string])[]) {
    const store = beginPrompt();
    before(store);
    store.receivePage(page);
    assert.equal(store.get(requestId)?.status, expected, name);
    if (expected !== "seen") continue;
    for (const late of [refused, repeated, pending]) store.receive(late);
    store.markConnectionLost();
    assert.equal(store.get(requestId)?.status, "seen", `${name}, then late replies`);
  }
});

void test("a prompt sent before its chat was ever opened is never shown there and still received", () => {
  const store = beginPrompt();
  const echoes = new ChatEchoStore();
  echoes.follow(store);
  const scope = { nodeId: "machine-a", vendor: "claude", paneId: "pane-a" } as const;
  assert.deepEqual(echoes.pending(scope, chatSentPrompts(store.list("machine-a", sessionId)), sessionId), []);
  store.receivePage(receipt(requestId));
  assert.equal(store.get(requestId)?.status, "seen");
});

void test("a queued send shows Queued until the transcript receives it, never Sent before", () => {
  const store = new SendStateStore({ now: () => "2026-09-27T22:00:00.000Z" });
  const echoes = new ChatEchoStore();
  const scope = { nodeId: "machine-a", vendor: "claude", paneId: "pane-a" } as const;
  echoes.pending(scope, [], sessionId);
  store.begin({ requestId, kind: "prompt", nodeId: "machine-a", sessionId, text: "queued task", delivery: "queue" });

  assert.deepEqual(latestSendOutcomeLine(store.list("machine-a", sessionId)), { text: "Queued", detail: null });
  assert.equal(echoes.pending(scope, chatSentPrompts(store.list("machine-a", sessionId)), sessionId)[0]?.statusLabel, "Queued");

  assert.equal(store.receive(delivered), true);
  assert.deepEqual(latestSendOutcomeLine(store.list("machine-a", sessionId)), { text: "Queued", detail: null });
  assert.equal(echoes.pending(scope, chatSentPrompts(store.list("machine-a", sessionId)), sessionId)[0]?.statusLabel, "Queued");

  store.begin({ requestId: "now-1", kind: "prompt", nodeId: "machine-a", sessionId, text: "now prompt", delivery: "now" });
  assert.equal(echoes.pending(scope, chatSentPrompts(store.list("machine-a", sessionId)), sessionId).at(-1)?.statusLabel, "Sending");
  assert.equal(store.receive({ type: "prompt.delivered", requestId: "now-1", sessionId, epoch: 7 }), true);
  assert.equal(echoes.pending(scope, chatSentPrompts(store.list("machine-a", sessionId)), sessionId).at(-1)?.statusLabel, undefined);

  store.begin({ requestId: "lost-1", kind: "prompt", nodeId: "machine-a", sessionId, text: "lost connection", delivery: "now" });
  store.markConnectionLost();
  assert.equal(echoes.pending(scope, chatSentPrompts(store.list("machine-a", sessionId)), sessionId).at(-1)?.statusLabel, "Not confirmed");

  store.receivePage(receipt(requestId));
  store.receivePage(receipt("now-1"));
  store.receivePage(receipt("lost-1"));
  assert.deepEqual(echoes.pending(scope, chatSentPrompts(store.list("machine-a", sessionId)), sessionId), []);
  assert.deepEqual(latestSendOutcomeLine(store.list("machine-a", sessionId)), { text: "Sent", detail: null, seenAt: "2026-09-27T22:00:00.000Z" });
});

void test("waiting queued message can be canceled and shows Canceled without Queued or Send held", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const store = new SendStateStore({ now: () => "2026-09-27T22:00:00.000Z" });
  store.begin({ requestId: "q-cancel", kind: "prompt", nodeId: "machine-a", sessionId, text: "queued to cancel", delivery: "queue" });
  store.receive({ type: "prompt.delivered", requestId: "q-cancel", sessionId, epoch: 7 });
  store.receivePage({ nodeId: "machine-a", sessionId, items: [], waiting: ["q-cancel"] });
  context.mock.timers.tick(PROMPT_RECEIPT_TIMEOUT_MS + 1);
  assert.equal(store.get("q-cancel")?.status, "delivered");
  assert.equal(chatSentPrompts(store.list("machine-a", sessionId))[0]?.statusLabel, "Queued");

  store.receivePage({ ...receipt("q-cancel"), items: receipt("q-cancel").items.map((item) => ({ ...item, canceled: true })), waiting: [] });
  assert.equal(store.get("q-cancel")?.status, "canceled");
  assert.equal(latestSendOutcomeLine(store.list("machine-a", sessionId))?.text, "Canceled");
  assert.deepEqual(chatSentPrompts(store.list("machine-a", sessionId)), []);
});

void test("delivery held names Held without restoring text, while unconfirmed keeps existing wording and refusals restore text", () => {
  const store = new SendStateStore({ now: () => "2026-09-27T22:00:00.000Z" });
  store.begin({ requestId: "held-1", kind: "prompt", nodeId: "machine-a", sessionId, text: "held prompt", delivery: "queue" });
  store.receive({ type: "error", requestId: "held-1", code: "delivery-unconfirmed", message: "Prompt not submitted" });
  assert.equal(store.get("held-1")?.deliveryOutcome, "held");
  assert.equal(chatSentPrompts([store.get("held-1")!])[0]?.statusLabel, "Held");
  assert.deepEqual(latestSendOutcomeLine([store.get("held-1")!]), { text: "Send held", detail: "Prompt not submitted" });
  assert.equal(heldSendOutcome(store.get("held-1")).kind, "settled");

  store.receivePage(receipt("held-1"));
  assert.equal(store.get("held-1")?.status, "seen");
  assert.equal(store.get("held-1")?.deliveryOutcome, undefined);
  assert.deepEqual(latestSendOutcomeLine([store.get("held-1")!]), { text: "Sent", detail: null, seenAt: "2026-09-27T22:00:00.000Z" });
  assert.deepEqual(chatSentPrompts([store.get("held-1")!]), []);

  store.begin({ requestId: "held-2", kind: "prompt", nodeId: "machine-a", sessionId, text: "held canceled", delivery: "now" });
  store.receive({ type: "error", requestId: "held-2", code: "delivery-unconfirmed", message: "Prompt not submitted" });
  store.receivePage({ ...receipt("held-2"), items: receipt("held-2").items.map((item) => ({ ...item, canceled: true })) });
  assert.equal(store.get("held-2")?.status, "canceled");
  assert.equal(store.get("held-2")?.deliveryOutcome, undefined);
  assert.equal(latestSendOutcomeLine([store.get("held-2")!])?.text, "Canceled");

  store.begin({ requestId: "unconf-1", kind: "prompt", nodeId: "machine-a", sessionId, text: "unconf prompt", delivery: "now" });
  store.receive({ type: "error", requestId: "unconf-1", code: "delivery-unconfirmed", message: "Prompt submission unconfirmed" });
  assert.equal(store.get("unconf-1")?.deliveryOutcome, "unconfirmed");
  assert.equal(chatSentPrompts([store.get("unconf-1")!])[0]?.statusLabel, "Not confirmed");
  assert.deepEqual(latestSendOutcomeLine([store.get("unconf-1")!]), { text: "Send not seen in the pane", detail: "Prompt submission unconfirmed" });
  assert.equal(heldSendOutcome(store.get("unconf-1")).kind, "settled");

  store.begin({ requestId: "refused-1", kind: "prompt", nodeId: "machine-a", sessionId, text: "refused prompt", delivery: "queue" });
  store.receive({ type: "error", requestId: "refused-1", code: "operator-session-required", message: "Prompt not typed on machine m1: Gemini Queued Messages setting is not Queue or could not be read" });
  assert.deepEqual(heldSendOutcome(store.get("refused-1")), {
    kind: "refused",
    notice: "Gemini Queued Messages setting is not Queue or could not be read",
  });
});

void test("a refused plain text with a long technical line says Not sent, keeps the line as detail and adds nothing to the chat", () => {
  const store = beginPrompt();
  const message = "Failed to deliver session input to pane p1: Remote agent.prompt was refused for machine machine-a: internal";
  store.receive({ type: "error", requestId, code: "internal", message });
  const sends = store.list("machine-a", sessionId);
  assert.deepEqual(heldSendOutcome(store.get(requestId)), { kind: "refused", notice: "Not sent" });
  assert.equal(latestSendOutcomeLine(sends)?.detail, message);
  assert.deepEqual(chatSentPrompts(sends), []);
});

void test("a canceled record ends the echo of its own send only, and a later receipt still counts", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const store = beginPrompt("same prompt");
  const echoes = new ChatEchoStore();
  const scope = { nodeId: "machine-a", vendor: "claude", paneId: "pane-a" } as const;
  echoes.pending(scope, [], sessionId);
  store.begin({ requestId: "second", kind: "prompt", nodeId: "machine-a", sessionId, text: "same prompt" });
  const sends = () => chatSentPrompts(store.list("machine-a", sessionId));
  const takenBack = receipt(requestId);
  const picture = { id: "picture-1", type: "png", sizeBytes: 1, state: "kept" } as const;
  store.receivePage({ ...takenBack, items: takenBack.items.map((item) => ({ ...item, canceled: true, images: [picture] })) });
  assert.equal(store.get(requestId)?.status, "canceled");
  assert.deepEqual(store.get(requestId)?.pageImageIds, ["picture-1"]);
  assert.deepEqual(echoes.pending(scope, sends(), sessionId).map((send) => send.sendId), ["second"]);
  context.mock.timers.tick(PROMPT_RECEIPT_TIMEOUT_MS);
  assert.equal(store.get(requestId)?.status, "canceled");
  store.receivePage(receipt(requestId));
  assert.equal(store.get(requestId)?.status, "seen");
});

void test("a send the machine names as waiting outlives the receipt limit and keeps its pictures", () => {
  const timers: { run: () => void; live: boolean }[] = [];
  const store = new SendStateStore({ now: () => "2026-09-27T22:00:00.000Z", schedule: (run) => {
    const timer = { run, live: true };
    timers.push(timer);
    return () => { timer.live = false; };
  } });
  const pass = () => { for (const timer of timers.splice(0)) if (timer.live) timer.run(); };
  const named = (...waiting: string[]) => store.receivePage({ nodeId: "machine-a", sessionId, items: [], waiting });
  store.begin({ requestId, kind: "prompt", nodeId: "machine-a", sessionId, text: "wait", attachments: [{ data: "aGk=" }] as never });
  named(requestId);
  pass();
  assert.equal(store.get(requestId)?.status, "sent");
  named();
  pass();
  assert.equal(store.get(requestId)?.status, "not-received");
  named(requestId);
  assert.deepEqual([store.get(requestId)?.status, store.attachmentsFor(requestId)?.length], ["sent", 1]);
  // A page that does not say what waits starts no limit.
  store.receivePage({ nodeId: "machine-a", sessionId, items: [] });
  pass();
  assert.equal(store.get(requestId)?.status, "sent");
});

void test("a delivery not-sent error shows Not sent and restores text and images without Held", () => {
  const store = new SendStateStore({ now: () => "2026-09-27T22:00:00.000Z" });
  for (const [id, message, notice, attachments] of [
    ["empty-1", "Prompt not sent", "Not sent", undefined],
    ["empty-img", "Image message was not sent.", "Image message was not sent.", [{ data: "aGk=" }] as never],
  ] as const) {
    store.begin({ requestId: id, kind: "prompt", nodeId: "machine-a", sessionId, text: "lost", delivery: "queue", ...(attachments === undefined ? {} : { attachments }) });
    store.receive({ type: "error", requestId: id, code: "not-sent", message });
    const record = store.get(id)!;
    assert.deepEqual([record.deliveryOutcome, chatSentPrompts([record]), latestSendOutcomeLine([record]), heldSendOutcome(record)],
      [undefined, [], { text: "Not sent", detail: message }, { kind: "refused", notice }], id);
  }
});
