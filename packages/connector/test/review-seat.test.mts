import assert from "node:assert/strict";
import { once } from "node:events";
import test, { type TestContext } from "node:test";
import { MAX_REVIEW_SEAT_REPLY_BYTES, MEMBER_QUALIFICATION_REPLY, parseSidecarFrame, serializeFrame, REVIEW_SEAT_BUDGET_MS,
  REVIEW_SEAT_DRAIN_MS, REVIEW_SEAT_REQUEST, REVIEW_SEAT_SETTLE_MS, reviewSeatCancel, reviewSeatReply, type MemberQualification,
  type ReviewSeatClock, type ReviewSeatStart } from "@cairn/contract/fleet";
import type { WebSocket } from "ws";
import { ReviewSeatClient, reviewSeatHubName } from "../src/uplink/review-seat.ts";
import { closePeer, edgeShapedPeer } from "./support/edge-shaped-peer.mts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

const start: ReviewSeatStart = {
  type: REVIEW_SEAT_REQUEST, kind: "start", attempt: "a5f5dcb1-0402-4f67-81c6-87205d662f97", requestId: "panel123:codex",
  fingerprint: "a".repeat(64), repository: "cairn", pr: 1, head: "b".repeat(40), baseTip: "c".repeat(40), mergeBase: "d".repeat(40),
  baseBranch: "main", focus: "lens", budgetMs: REVIEW_SEAT_BUDGET_MS,
};
const fixture = () => {
  let time = 0;
  const timers = new Map<() => void, number>();
  const timerCleared = Promise.withResolvers<void>();
  const clock: ReviewSeatClock = {
    now: () => time,
    after: (delay, callback) => { timers.set(callback, time + delay); return () => { timers.delete(callback); timerCleared.resolve(); }; },
  };
  const advance = (by: number) => {
    time += by;
    for (const [callback, until] of timers) if (until <= time) { timers.delete(callback); callback(); }
  };
  const sent: string[] = [];
  let next = Promise.withResolvers<string>();
  return { clock, advance, sent, workerFinished: timerCleared.promise, nextFrame: () => next.promise, link: { sendChecked(text: string) {
    sent.push(text); next.resolve(text); next = Promise.withResolvers<string>(); return true;
  } } };
};
const expired = { outcome: "refused", code: "expired" } as const;

function pingPeer(socket: WebSocket) {
  const response = Promise.race([
    once(socket, "pong").then(() => "pong"),
    once(socket, "close").then(([code]) => Number(code)),
  ]);
  socket.ping();
  return response;
}

async function hubNameProbe(context: TestContext) {
  const { clock, advance } = fixture();
  context.mock.method(AbortSignal, "timeout", (delay: number) => {
    const timeout = new AbortController();
    clock.after(delay, () => timeout.abort());
    return timeout.signal;
  });
  const peer = await edgeShapedPeer();
  context.after(() => closePeer(peer));
  const connected = new Promise<WebSocket>(resolve => peer.server.once("connection", resolve));
  const caller = new AbortController();
  const answer = reviewSeatHubName(peer.url, { nodeId: "review-service", secret: "" }, caller.signal);
  const socket = await connected;
  assert.equal(await pingPeer(socket), "pong", "the client completed the upgrade");
  return { advance, caller, answer, socket, fallback: new URL(peer.url).hostname };
}

const hubNameTestOptions = { timeout: CONNECTOR_TEST_HANG_CEILING_MS };
const abnormalClosure = 1006;

void test("falls back at the deadline when the upgraded hub is silent", hubNameTestOptions, async context => {
  const { advance, answer, socket, fallback } = await hubNameProbe(context);
  advance(REVIEW_SEAT_SETTLE_MS - 1);
  assert.equal(await pingPeer(socket), "pong", "the socket stays open until the deadline");
  advance(1);
  assert.equal(await pingPeer(socket), abnormalClosure, "the deadline terminates the upgraded socket");
  assert.equal(await answer, fallback);
});

void test("falls back when the caller aborts after the hub upgrades", hubNameTestOptions, async context => {
  const { caller, answer, socket, fallback } = await hubNameProbe(context);
  caller.abort();
  assert.equal(await pingPeer(socket), abnormalClosure, "caller abort terminates the upgraded socket");
  assert.equal(await answer, fallback);
});

void test("returns the hub node ID when qualification arrives before the deadline", hubNameTestOptions, async context => {
  const { answer, socket } = await hubNameProbe(context);
  const qualification: MemberQualification = {
    type: MEMBER_QUALIFICATION_REPLY, nodeId: "gateway", hostNodeId: "qualified-hub", incarnation: start.attempt,
    controlLegId: null, readiness: null,
  };
  socket.send(JSON.stringify(qualification));
  assert.equal(await answer, qualification.hostNodeId);
});

void test("preserves the upgrade reply when the hub fallback is not a node ID", async () => {
  const signal = AbortSignal.abort();
  const replies = [];
  for (const hostname of ["a".repeat(39) + "." + "b".repeat(39), "[::1]"]) {
    const nodeId = await reviewSeatHubName(`ws://${hostname}/connector`, { nodeId: "review-service", secret: "" }, signal);
    const frame = parseSidecarFrame(JSON.stringify({ ...reviewSeatReply(start, expired), result: { outcome: "upgrade", nodeId } }));
    replies.push(parseSidecarFrame(serializeFrame(frame)));
  }
  const upgrade = { ...reviewSeatReply(start, expired), result: { outcome: "upgrade" } };
  assert.deepEqual(replies, [upgrade, upgrade]);
});

void test("expires an unanswered M5 call and cancels its uplink request", async () => {
  const { clock, advance, sent, link } = fixture();
  const answer = new ReviewSeatClient(undefined, clock).request(link, start, new AbortController().signal);
  assert.partialDeepStrictEqual(parseSidecarFrame(sent[0]!), { type: REVIEW_SEAT_REQUEST, budgetMs: REVIEW_SEAT_BUDGET_MS - REVIEW_SEAT_SETTLE_MS });
  advance(REVIEW_SEAT_BUDGET_MS);
  assert.deepEqual(await answer, expired);
  assert.equal(sent.length, 2);
  assert.deepEqual(parseSidecarFrame(sent[1]!), reviewSeatCancel(start));
});

void test("rejects zero and negative M1 budgets and reserves time to drain", async () => {
  const { clock, advance, sent, link, nextFrame } = fixture();
  const entered = Promise.withResolvers<AbortSignal>();
  const settled = Promise.withResolvers<void>();
  const client = new ReviewSeatClient(async (frame, signal) => {
    assert.equal(frame.budgetMs, REVIEW_SEAT_BUDGET_MS - REVIEW_SEAT_DRAIN_MS);
    entered.resolve(signal);
    await settled.promise;
    return { outcome: "reviewed", text: "late" };
  }, clock);
  for (const budgetMs of [0, -1, REVIEW_SEAT_DRAIN_MS]) {
    client.receive(link, { ...start, budgetMs });
    assert.deepEqual(parseSidecarFrame(sent.at(-1)!), reviewSeatReply(start, { outcome: "refused", code: "expired" }));
  }
  client.receive(link, { ...start, budgetMs: 2 * REVIEW_SEAT_BUDGET_MS });
  const stop = await entered.promise;
  advance(REVIEW_SEAT_BUDGET_MS - REVIEW_SEAT_DRAIN_MS);
  assert.equal(stop.aborted, true);
  const reply = nextFrame();
  settled.resolve();
  assert.deepEqual(parseSidecarFrame(await reply), reviewSeatReply(start, { outcome: "refused", code: "expired" }));
});

void test("keeps the M1 slot until a canceled worker settles", async () => {
  const { clock, sent, link, nextFrame, workerFinished } = fixture();
  const running = Promise.withResolvers<AbortSignal>();
  const finish = Promise.withResolvers<void>();
  const worker = new ReviewSeatClient(async (frame, signal) => {
    if (frame.requestId === start.requestId) running.resolve(signal);
    await finish.promise;
    return { outcome: "reviewed", text: "canceled" };
  }, clock);
  worker.receive(link, start);
  const stop = await running.promise;
  worker.receive(link, reviewSeatCancel(start));
  assert.equal(stop.aborted, true);
  worker.receive(link, { ...start, requestId: "panel456:codex" });
  assert.partialDeepStrictEqual(parseSidecarFrame(sent[0]!), { result: { outcome: "refused", code: "busy" } });
  finish.resolve();
  await workerFinished;
  const reply = nextFrame();
  const nextStart = { ...start, requestId: "panel456:codex" };
  worker.receive(link, nextStart);
  assert.deepEqual(parseSidecarFrame(await reply), reviewSeatReply(nextStart, { outcome: "reviewed", text: "canceled" }));
  assert.equal(sent.length, 2);
});

void test("refuses an oversized worker outcome by name", async () => {
  const { clock } = fixture();
  const sent = Promise.withResolvers<string>();
  const worker = new ReviewSeatClient(() => Promise.resolve({ outcome: "reviewed", text: "x".repeat(MAX_REVIEW_SEAT_REPLY_BYTES) }), clock);
  worker.receive({ sendChecked: text => { sent.resolve(text); return true; } }, start);
  assert.deepEqual(JSON.parse(await sent.promise), reviewSeatReply(start, { outcome: "refused", code: "reply-too-large" }));
});
