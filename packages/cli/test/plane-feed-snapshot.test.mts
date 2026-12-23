import assert from "node:assert/strict";
import test from "node:test";
import type { AgentFeedStatusMessage, ClientMessage, ServerMessage } from "@cairn/contract";
import { awaitFeedSnapshot } from "../src/plane-feed-snapshot.ts";
import type { PlaneConnection } from "@cairn/host-service/plane-client";

const MACHINE = "machine-a";
const OPEN = new AbortController().signal;
const FEED_STATUS: AgentFeedStatusMessage = { type: "agent.feed.status", nodeId: MACHINE, status: "feed-available" };
type ErrorMessage = Extract<ServerMessage, { type: "error" }>;
const refusal = (requestId: string, code: ErrorMessage["code"]): ServerMessage => ({ type: "error", requestId, code, message: "refused" });
const nextTurn = (): Promise<void> => new Promise(resolve => { setImmediate(resolve); });

type FakePlane = PlaneConnection & { sent: ClientMessage[]; deliverNext(): void; deliverAll(): void };

/** The plane replays the feed on subscribe and answers the release after it; replies wait until the test delivers them. */
function fakePlane(seeded: readonly ServerMessage[], subscribeReply: ServerMessage = FEED_STATUS): FakePlane {
  const history: ServerMessage[] = [...seeded];
  const sent: ClientMessage[] = [];
  const queued: ServerMessage[] = [];
  const waiters = new Set<(message: ServerMessage) => void>();
  const deliverNext = (): void => {
    const message = queued.shift();
    if (message === undefined) throw new Error("no queued reply");
    history.push(message);
    for (const waiter of [...waiters]) waiter(message);
  };
  return {
    sent,
    deliverNext,
    deliverAll: () => { while (queued.length > 0) deliverNext(); },
    send: message => {
      sent.push(message);
      if (message.type === "agent.feed.subscribe") queued.push(subscribeReply);
      if (message.type === "lease.release") queued.push(refusal(message.requestId, "no-lease"));
    },
    history: () => [...history],
    waitFor: (match, signal, fromIndex = 0) => new Promise((resolve, reject) => {
      const offer = (message: ServerMessage): boolean => {
        try { const value = match(message); if (value === undefined) return false; resolve(value); } catch (error) { reject(error instanceof Error ? error : new Error(String(error))); }
        return true;
      };
      for (const message of history.slice(fromIndex)) if (offer(message)) return;
      const waiter = (message: ServerMessage): void => { if (offer(message)) waiters.delete(waiter); };
      signal.addEventListener("abort", () => { waiters.delete(waiter); reject(new Error("aborted")); }, { once: true });
      waiters.add(waiter);
    }),
    closedError: () => undefined,
    close: () => undefined,
  };
}

void test("the snapshot resolves after the fence reply, with the feed replay already in history", async () => {
  const plane = fakePlane([]);
  let settled = false;
  const waiting = awaitFeedSnapshot(plane, { feedId: "feed-1", fenceId: "fence-1", nodeId: MACHINE, signal: OPEN }).finally(() => { settled = true; });
  assert.deepEqual(plane.sent, [
    { type: "agent.feed.subscribe", requestId: "feed-1" },
    { type: "lease.release", requestId: "fence-1", nodeId: MACHINE, sessionId: "fence-1", epoch: 1 },
  ]);
  plane.deliverNext();
  await nextTurn();
  assert.equal(settled, false, "resolved before the fence reply");
  plane.deliverNext();
  await waiting;
  assert.deepEqual(plane.history(), [FEED_STATUS, refusal("fence-1", "no-lease")]);
});

void test("a refused subscription fails fast only when the caller asks", async () => {
  const cases: readonly [string, ((message: ErrorMessage) => Error) | undefined, RegExp | undefined][] = [
    ["caller error", message => new Error(`refused (${message.code})`), /^Error: refused \(unauthorized\)$/u],
    ["no handler waits for the fence", undefined, undefined],
  ];
  for (const [label, onFeedError, expected] of cases) {
    const plane = fakePlane([], refusal("feed-1", "unauthorized"));
    const waiting = awaitFeedSnapshot(plane, { feedId: "feed-1", fenceId: "fence-1", nodeId: MACHINE, signal: OPEN, ...onFeedError === undefined ? {} : { onFeedError } });
    plane.deliverAll();
    if (expected === undefined) await waiting;
    else await assert.rejects(waiting, error => expected.test(String(error)), label);
  }
});

void test("fromIndex skips an earlier refusal of the same feed id", async () => {
  const plane = fakePlane([refusal("feed-1", "unauthorized")]);
  const waiting = awaitFeedSnapshot(plane, { feedId: "feed-1", fenceId: "fence-1", nodeId: MACHINE, signal: OPEN,
    fromIndex: 1, onFeedError: () => new Error("stale refusal read") });
  plane.deliverAll();
  await assert.doesNotReject(waiting);
});
