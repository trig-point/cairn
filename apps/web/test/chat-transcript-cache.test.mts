import assert from "node:assert/strict";
import test, { afterEach } from "node:test";

import { timeoutManager, type ManagedTimerId } from "@tanstack/react-query";

import {
  CACHED_TRANSCRIPT_ITEM_BOUND,
  TRANSCRIPT_READ_DEADLINE_MS,
  TRANSCRIPT_READ_FLOOR_MS,
  type ChatSessionController,
} from "../src/features/chat/controller.ts";
import { COMPACT_LIMIT_MS, COMPACT_QUIET_WAIT_MS, startCompact, type CommandReply } from "../src/features/agent/commandRun.ts";
import { chatSentPrompts } from "../src/features/chat/echo.ts";
import type { TranscriptItem } from "../src/features/chat/merge.ts";
import {
  ChatTranscriptCache,
  chatTranscriptListing,
  chatTranscriptQueryKey,
  ORCHESTRATOR_BACKGROUND_REFRESH_MS,
  type ChatTranscriptKey,
  type ChatTranscriptListing,
  type PageVisibility,
} from "../src/features/chat/transcriptCache.ts";
import type { TranscriptReadOutcome, TranscriptReadRequest } from "../src/features/chat/transport.ts";
import { SendStateStore } from "../src/features/send/state.ts";
import type { AgentRow, MachineFeed } from "../src/shared/fleet/model.ts";
import { floorTransport, SteppedClock } from "./support/transcript-test-support.mts";

interface SentRead {
  readonly request: TranscriptReadRequest;
  readonly atMs: number;
  settled: boolean;
  readonly settle: (outcome: TranscriptReadOutcome) => void;
}

const ORCHESTRATOR: ChatTranscriptKey = { nodeId: "orbit", vendor: "claude", sessionId: "orch-session" };
const LANE: ChatTranscriptKey = { nodeId: "orbit", vendor: "claude", sessionId: "lane-session" };
const SETTING_MS = 1_000;
/** TanStack's default garbage-collection time, which the cache states for every entry. */
const GC_TIME_MS = 5 * 60 * 1_000;

class ToggleVisibility implements PageVisibility {
  #hidden = false;
  readonly #listeners = new Set<() => void>();
  public readonly hidden = (): boolean => this.#hidden;
  public readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };
  public set(hidden: boolean): void {
    this.#hidden = hidden;
    for (const listener of this.#listeners) listener();
  }
}

// TanStack's garbage-collection timers run on the current test's stepped clock, never on real time.
let currentClock: SteppedClock | null = null;
let nextTimerId = 0;
const cancelTimer = new Map<number, () => void>();
timeoutManager.setTimeoutProvider({
  setTimeout: (callback, delayMs) => {
    nextTimerId += 1;
    const timerId = nextTimerId;
    if (currentClock !== null) {
      cancelTimer.set(timerId, currentClock.schedule(() => {
        cancelTimer.delete(timerId);
        callback();
      }, delayMs));
    }
    return timerId;
  },
  clearTimeout: (timerId: ManagedTimerId | undefined) => {
    if (typeof timerId === "number") {
      cancelTimer.get(timerId)?.();
      cancelTimer.delete(timerId);
    }
  },
  setInterval: () => {
    throw new Error("the transcript cache sets no TanStack interval");
  },
  clearInterval: () => undefined,
});

const harnessCaches: ChatTranscriptCache[] = [];
afterEach(() => {
  for (const cache of harnessCaches.splice(0)) cache.dispose();
  currentClock = null;
});

function createHarness() {
  const clock = new SteppedClock();
  currentClock = clock;
  const sent: SentRead[] = [];
  const visibility = new ToggleVisibility();
  const floor = floorTransport(clock, {
    onDispatch: (dispatched) => {
      const read: SentRead = {
        request: dispatched.request,
        atMs: clock.now(),
        settled: false,
        settle: (outcome) => {
          read.settled = true;
          dispatched.settle(outcome);
        },
      };
      sent.push(read);
    },
  });
  const cache = new ChatTranscriptCache({ transport: floor.transport, clock, intervalMs: SETTING_MS, visibility });
  harnessCaches.push(cache);
  return { clock, sent, cache, visibility, floor };
}

type Harness = ReturnType<typeof createHarness>;

void test("a closed chat with an unreceived prompt stays cached until its receipt, its refusal or the time limit", () => {
  const scope = { nodeId: LANE.nodeId, vendor: LANE.vendor, paneId: "pane-lane" };
  const { nodeId, sessionId } = LANE;
  const requestId = "send";
  let endWait: () => void = () => undefined;
  const settled: readonly (readonly [string, (store: SendStateStore) => unknown])[] = [
    ["receipt", (store) => store.receivePage({ nodeId, sessionId, items: [{
      kind: "you", itemId: "record", revision: 1, recordedAt: null, text: "any", clip: { clipped: false }, abandoned: false, sends: [requestId],
    }] })],
    ["refusal", (store) => store.receive({ type: "error", requestId, code: "internal", message: "refused" })],
    ["time limit", () => endWait()],
  ];
  for (const [name, settle] of settled) {
    const { cache, clock } = createHarness();
    const cached = () => cache.queryClient.getQueryCache().getAll().length;
    const store = new SendStateStore({ schedule: (callback) => { endWait = callback; return () => undefined; } });
    cache.echoes.follow(store);
    const hold = cache.hold(LANE);
    cache.echoes.pending(scope, [], sessionId);
    store.begin({ requestId, kind: "prompt", nodeId, sessionId, text: "continue" });
    const sends = chatSentPrompts(store.list(nodeId, sessionId));
    assert.deepEqual(cache.echoes.pending(scope, sends, sessionId), sends);
    hold.release();
    clock.advance(GC_TIME_MS * 2);
    assert.equal(cached(), 1, `${name}: an unreceived prompt prevents idle eviction`);
    settle(store);
    assert.equal(cache.echoes.hasPending(LANE), false, name);
    clock.advance(GC_TIME_MS);
    assert.equal(cached(), 0, name);
  }
});

function message(position: number): TranscriptItem {
  return {
    kind: "agent",
    itemId: `item-${String(position).padStart(5, "0")}`,
    revision: 1,
    recordedAt: new Date(Date.UTC(2026, 9, 11, 22, 0, 0, position)).toISOString(),
    text: `message ${String(position)}`,
    clip: { clipped: false },
    abandoned: false,
  };
}

function range(first: number, last: number): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  for (let position = first; position <= last; position += 1) items.push(message(position));
  return items;
}

function page(items: readonly TranscriptItem[], cursor: string, reachedEnd = true): TranscriptReadOutcome {
  return { kind: "page", items: [...items], cursor, reachedEnd };
}

function readsFor(harness: Harness, key: ChatTranscriptKey): SentRead[] {
  return harness.sent.filter((read) => read.request.sessionId === key.sessionId);
}

function pending(harness: Harness, key: ChatTranscriptKey): SentRead {
  const read = readsFor(harness, key).at(-1);
  assert.ok(read !== undefined && !read.settled, `a read of ${key.sessionId} is waiting`);
  return read;
}

/** Answers the opening pair: the newest items forward, then, after the floor, backward. */
function answerOpening(harness: Harness, key: ChatTranscriptKey, items: readonly TranscriptItem[], tailCursor: string): void {
  const newest = pending(harness, key);
  assert.deepEqual({ direction: newest.request.direction, cursor: newest.request.cursor }, { direction: "after", cursor: undefined });
  newest.settle(page(items, tailCursor));
  harness.clock.advance(TRANSCRIPT_READ_FLOOR_MS);
  const history = pending(harness, key);
  assert.deepEqual({ direction: history.request.direction, cursor: history.request.cursor }, { direction: "before", cursor: undefined });
  history.settle(page([...items].reverse(), "head", true));
}

function queryOf(harness: Harness, key: ChatTranscriptKey) {
  return harness.cache.queryClient.getQueryCache().find({ queryKey: chatTranscriptQueryKey(key), exact: true });
}

/** The cache entry is its query's data; read it as the cache's own TanStack queries hold it. */
function entryOf(harness: Harness, key: ChatTranscriptKey): { readonly controller: ChatSessionController; readonly listed: boolean } | undefined {
  return queryOf(harness, key)?.state.data as { readonly controller: ChatSessionController; readonly listed: boolean } | undefined;
}

function controllerFor(harness: Harness, key: ChatTranscriptKey): ChatSessionController | undefined {
  return entryOf(harness, key)?.controller;
}

/** Cached and still listed by the fleet; a dropped transcript a chat still shows is not counted. */
function isCached(harness: Harness, key: ChatTranscriptKey): boolean {
  return entryOf(harness, key)?.listed === true;
}

function cachedCount(harness: Harness): number {
  return harness.cache.queryClient.getQueryCache().getAll().length;
}

function itemIds(harness: Harness, key: ChatTranscriptKey): readonly string[] {
  return controllerFor(harness, key)?.getState().items.map((item) => item.itemId) ?? [];
}

function listing(orchestrators: readonly ChatTranscriptKey[], sessions: readonly ChatTranscriptKey[] = [], liveNodes = ["orbit"]): ChatTranscriptListing {
  return { liveNodes: new Set(liveNodes), panes: [], sessions: [...orchestrators, ...sessions], orchestrators };
}

function prefetchedOrchestrator(): Harness {
  const harness = createHarness();
  harness.cache.sync(listing([ORCHESTRATOR], [LANE]));
  answerOpening(harness, ORCHESTRATOR, range(1, 3), "after-3");
  return harness;
}

void test("orchestrators are read when the app opens and never collected; other agents wait until opened and are collected after the default gcTime", () => {
  const harness = createHarness();
  harness.cache.sync(listing([ORCHESTRATOR], [LANE]));
  assert.equal(readsFor(harness, ORCHESTRATOR).length, 1, "the orchestrator is read without being opened");
  assert.equal(readsFor(harness, LANE).length, 0, "an agent that is not an orchestrator waits until opened");
  answerOpening(harness, ORCHESTRATOR, range(1, 3), "after-3");
  assert.deepEqual(itemIds(harness, ORCHESTRATOR), ["item-00001", "item-00002", "item-00003"]);

  const hold = harness.cache.hold(LANE);
  hold.controller.setActive(true);
  pending(harness, LANE).settle(page([], "lane-after"));
  hold.controller.setActive(false);
  hold.release();
  assert.equal(queryOf(harness, LANE)?.gcTime, GC_TIME_MS);
  harness.clock.advance(GC_TIME_MS - 1);
  assert.equal(isCached(harness, LANE), true, "kept until its gcTime has passed");
  harness.clock.advance(1);
  assert.equal(isCached(harness, LANE), false, "collected by TanStack after the default gcTime");
  assert.equal(controllerFor(harness, LANE), undefined);

  harness.clock.advance(60 * 60 * 1_000);
  assert.equal(isCached(harness, ORCHESTRATOR), true, "an orchestrator is never collected");
  assert.equal(queryOf(harness, ORCHESTRATOR)?.getObserversCount(), 1, "its pin observer holds it");
});

void test("opening a prefetched orchestrator shows its items at once with no loading state", () => {
  const harness = prefetchedOrchestrator();
  const hold = harness.cache.hold(ORCHESTRATOR);
  assert.equal(hold.controller.getState().status, "ready");
  assert.deepEqual(itemIds(harness, ORCHESTRATOR), ["item-00001", "item-00002", "item-00003"]);
  hold.release();
});

void test("an unviewed orchestrator refreshes every 30 s, a viewed one at the chat setting, and opening refreshes at once", () => {
  const harness = prefetchedOrchestrator();
  const opened = harness.sent.length;
  harness.clock.advance(ORCHESTRATOR_BACKGROUND_REFRESH_MS - TRANSCRIPT_READ_FLOOR_MS - 1);
  assert.equal(harness.sent.length, opened, "no refresh before 30 s");
  harness.clock.advance(1);
  assert.equal(harness.sent.length, opened + 1, "the background refresh at 30 s");
  pending(harness, ORCHESTRATOR).settle(page([], "after-3"));

  harness.clock.advance(5_000);
  const hold = harness.cache.hold(ORCHESTRATOR);
  hold.controller.setActive(true);
  assert.equal(harness.sent.length, opened + 2, "opening the chat refreshes it at once");
  const openedAt = harness.clock.now();
  pending(harness, ORCHESTRATOR).settle(page([], "after-3"));
  for (let step = 0; step < 3; step += 1) {
    harness.clock.advance(SETTING_MS);
    pending(harness, ORCHESTRATOR).settle(page([], "after-3"));
  }
  const viewedTimes = readsFor(harness, ORCHESTRATOR).slice(-4).map((read) => read.atMs - openedAt);
  assert.deepEqual(viewedTimes, [0, SETTING_MS, SETTING_MS * 2, SETTING_MS * 3]);

  hold.controller.setActive(false);
  hold.release();
  const leftAt = harness.clock.now();
  const beforeLeaving = harness.sent.length;
  harness.clock.advance(ORCHESTRATOR_BACKGROUND_REFRESH_MS - 1);
  assert.equal(harness.sent.length, beforeLeaving, "back to the background interval once left");
  harness.clock.advance(1);
  assert.equal(harness.sent.length, beforeLeaving + 1);
  assert.equal((harness.sent.at(-1)?.atMs ?? 0) - leftAt, ORCHESTRATOR_BACKGROUND_REFRESH_MS);
});

void test("every timed refresh asks for the items after the newest cached cursor and appends them, never reading from the start", () => {
  const harness = prefetchedOrchestrator();
  const openingReads = harness.sent.length;
  let newest = 3;
  for (let tick = 0; tick < 20; tick += 1) {
    harness.clock.advance(ORCHESTRATOR_BACKGROUND_REFRESH_MS);
    const refresh = pending(harness, ORCHESTRATOR);
    assert.deepEqual({ direction: refresh.request.direction, cursor: refresh.request.cursor }, { direction: "after", cursor: `after-${String(newest)}` });
    refresh.settle(page([message(newest), message(newest + 1)], `after-${String(newest + 1)}`));
    newest += 1;
  }
  assert.equal(harness.sent.length, openingReads + 20);
  assert.deepEqual(itemIds(harness, ORCHESTRATOR), range(1, newest).map((item) => item.itemId));
});

for (const failure of [
  { name: "passes the deadline", settle: undefined },
  { name: "is refused as too soon", settle: { kind: "refused", code: "too-soon", message: "read again in 500 ms" } },
  { name: "is not sent", settle: { kind: "not-sent", reason: "the socket was not ready" } },
  { name: "is refused by the machine", settle: { kind: "refused", code: "internal", message: "the reader failed" } },
] as const) {
  void test(`a refresh that ${failure.name} keeps the cached items shown with no loading state and tries again`, () => {
    const harness = prefetchedOrchestrator();
    harness.clock.advance(TRANSCRIPT_READ_FLOOR_MS);
    const hold = harness.cache.hold(ORCHESTRATOR);
    hold.controller.setActive(true);
    const refresh = pending(harness, ORCHESTRATOR);
    if (failure.settle === undefined) {
      harness.clock.advance(TRANSCRIPT_READ_DEADLINE_MS);
    } else {
      refresh.settle(failure.settle);
    }
    const state = hold.controller.getState();
    assert.equal(state.status, "ready");
    assert.equal(state.failure, null);
    if (failure.settle?.kind === "refused" && failure.settle.code === "internal") {
      assert.equal(state.connectionNote, "the reader failed", "the refusal is noted over the shown items");
    }
    assert.deepEqual(itemIds(harness, ORCHESTRATOR), ["item-00001", "item-00002", "item-00003"]);
    const readsAfterFailure = harness.sent.length;
    harness.clock.advance(SETTING_MS + TRANSCRIPT_READ_FLOOR_MS);
    assert.ok(harness.sent.length > readsAfterFailure, "the refresh is tried again");
    const retry = harness.sent.at(-1);
    assert.deepEqual({ direction: retry?.request.direction, cursor: retry?.request.cursor }, { direction: "after", cursor: "after-3" });
    retry?.settle(page([message(3), message(4)], "after-4"));
    assert.deepEqual(itemIds(harness, ORCHESTRATOR), ["item-00001", "item-00002", "item-00003", "item-00004"]);
    assert.equal(hold.controller.getState().connectionNote, null);
    hold.release();
  });
}

void test("a session change is a new cache key, and the old entry is removed and stops reading", () => {
  const harness = prefetchedOrchestrator();
  const cleared: ChatTranscriptKey = { ...ORCHESTRATOR, sessionId: "orch-session-after-clear" };
  harness.cache.sync(listing([cleared], [LANE]));
  assert.equal(isCached(harness, ORCHESTRATOR), false);
  assert.equal(isCached(harness, cleared), true);
  answerOpening(harness, cleared, range(10, 11), "after-11");
  const oldReads = readsFor(harness, ORCHESTRATOR).length;
  harness.clock.advance(ORCHESTRATOR_BACKGROUND_REFRESH_MS * 3);
  assert.equal(readsFor(harness, ORCHESTRATOR).length, oldReads, "the old session is read no more");
  assert.equal(harness.cache.queryClient.getQueryCache().find({ queryKey: chatTranscriptQueryKey(ORCHESTRATOR), exact: true }), undefined);
});

void test("killing or closing an agent drops its entry; a machine whose feed is not live keeps its entries", () => {
  const harness = prefetchedOrchestrator();
  harness.cache.hold(LANE).release();
  assert.equal(isCached(harness, LANE), true);
  harness.cache.sync(listing([], [], ["mesa"]));
  assert.equal(isCached(harness, ORCHESTRATOR), true, "orbit's feed dropped: nothing there is judged gone");
  assert.equal(isCached(harness, LANE), true);
  harness.cache.sync(listing([ORCHESTRATOR]));
  assert.equal(isCached(harness, LANE), false, "the killed lane's transcript is dropped");
  harness.cache.sync(listing([]));
  assert.equal(isCached(harness, ORCHESTRATOR), false, "the killed orchestrator's transcript is dropped");
  assert.equal(cachedCount(harness), 0);
});

void test("a rewound transcript replaces the cached items with no stale appended item and no blank in between", () => {
  const harness = prefetchedOrchestrator();
  harness.clock.advance(ORCHESTRATOR_BACKGROUND_REFRESH_MS);
  pending(harness, ORCHESTRATOR).settle(page([message(3), message(4)], "after-4"));
  harness.clock.advance(ORCHESTRATOR_BACKGROUND_REFRESH_MS);
  pending(harness, ORCHESTRATOR).settle({ kind: "refused", code: "transcript-refused", transcriptRefusal: "cursor-stale", message: "the session file changed" });
  assert.deepEqual(itemIds(harness, ORCHESTRATOR), ["item-00001", "item-00002", "item-00003", "item-00004"], "still shown while the session is read again");
  assert.equal(controllerFor(harness, ORCHESTRATOR)?.getState().status, "ready");
  harness.clock.advance(TRANSCRIPT_READ_FLOOR_MS);
  answerOpening(harness, ORCHESTRATOR, [message(1), message(2), message(20)], "after-20");
  assert.deepEqual(itemIds(harness, ORCHESTRATOR), ["item-00001", "item-00002", "item-00020"]);
});

void test("an unviewed transcript that grows past the bound is read again from its newest pages", () => {
  const harness = prefetchedOrchestrator();
  let newest = 3;
  while (newest <= CACHED_TRANSCRIPT_ITEM_BOUND) {
    harness.clock.advance(ORCHESTRATOR_BACKGROUND_REFRESH_MS);
    const refresh = pending(harness, ORCHESTRATOR);
    assert.equal(refresh.request.cursor, `after-${String(newest)}`);
    refresh.settle(page([message(newest), ...range(newest + 1, newest + 100)], `after-${String(newest + 100)}`));
    newest += 100;
  }
  harness.clock.advance(TRANSCRIPT_READ_FLOOR_MS);
  answerOpening(harness, ORCHESTRATOR, range(newest - 49, newest), `after-${String(newest)}`);
  assert.equal(itemIds(harness, ORCHESTRATOR).length, 50);
  assert.ok(itemIds(harness, ORCHESTRATOR).length <= CACHED_TRANSCRIPT_ITEM_BOUND);
});

void test("a hidden page pauses the background refresh until it is shown again", () => {
  const harness = prefetchedOrchestrator();
  harness.visibility.set(true);
  const reads = harness.sent.length;
  harness.clock.advance(ORCHESTRATOR_BACKGROUND_REFRESH_MS * 4);
  assert.equal(harness.sent.length, reads);
  harness.visibility.set(false);
  assert.equal(harness.sent.length, reads + 1, "shown again, the overdue refresh goes at once");
});

for (const transcriptRefusal of ["vendor-unsupported", "reader-version-unsupported"] as const) {
  void test(`a ${transcriptRefusal} refusal fails the chat over its items and stops; Try again keeps the failure until a page lands and keeps older pages`, () => {
    const harness = createHarness();
    harness.cache.sync(listing([ORCHESTRATOR]));
    harness.cache.hold(ORCHESTRATOR).release();
    const newest = pending(harness, ORCHESTRATOR);
    newest.settle(page(range(51, 100), "after-100"));
    harness.clock.advance(TRANSCRIPT_READ_FLOOR_MS);
    pending(harness, ORCHESTRATOR).settle(page(range(51, 100).reverse(), "before-51", false));
    const hold = harness.cache.hold(ORCHESTRATOR);
    hold.controller.setActive(true);
    harness.clock.advance(TRANSCRIPT_READ_FLOOR_MS);
    pending(harness, ORCHESTRATOR).settle(page([], "after-100"));
    hold.controller.loadOlder();
    harness.clock.advance(TRANSCRIPT_READ_FLOOR_MS);
    pending(harness, ORCHESTRATOR).settle(page(range(1, 50).reverse(), "before-1", true));
    assert.equal(itemIds(harness, ORCHESTRATOR).length, 100, "the older page is loaded");

    harness.clock.advance(SETTING_MS);
    pending(harness, ORCHESTRATOR).settle({ kind: "refused", code: "transcript-refused", transcriptRefusal, message: "the reader cannot read this" });
    assert.equal(hold.controller.getState().status, "failed");
    assert.equal(hold.controller.getState().failure?.transcriptRefusal, transcriptRefusal);
    assert.equal(itemIds(harness, ORCHESTRATOR).length, 100, "the items stay on screen");
    const reads = harness.sent.length;
    harness.clock.advance(SETTING_MS * 30);
    assert.equal(harness.sent.length, reads, "a permanent refusal is not retried on a timer");

    hold.controller.retry();
    assert.equal(hold.controller.getState().status, "failed", "the failure and its actions stay until a page lands");
    const retried = pending(harness, ORCHESTRATOR);
    assert.deepEqual({ direction: retried.request.direction, cursor: retried.request.cursor }, { direction: "after", cursor: "after-100" });
    retried.settle(page([message(101)], "after-101"));
    assert.equal(hold.controller.getState().status, "ready");
    assert.equal(hold.controller.getState().failure, null);
    assert.equal(itemIds(harness, ORCHESTRATOR).length, 101, "older pages loaded before the failure are kept");
    hold.release();
  });
}

void test("a reader-unavailable refusal fails the chat visibly and keeps trying at its interval until a page lands", () => {
  const harness = prefetchedOrchestrator();
  harness.clock.advance(ORCHESTRATOR_BACKGROUND_REFRESH_MS);
  pending(harness, ORCHESTRATOR).settle({ kind: "refused", code: "transcript-refused", transcriptRefusal: "reader-unavailable", message: "the reader stopped" });
  const controller = controllerFor(harness, ORCHESTRATOR);
  assert.equal(controller?.getState().status, "failed");
  assert.deepEqual(itemIds(harness, ORCHESTRATOR), ["item-00001", "item-00002", "item-00003"]);
  harness.clock.advance(ORCHESTRATOR_BACKGROUND_REFRESH_MS);
  const retried = pending(harness, ORCHESTRATOR);
  assert.deepEqual({ direction: retried.request.direction, cursor: retried.request.cursor }, { direction: "after", cursor: "after-3" });
  retried.settle(page([message(3), message(4)], "after-4"));
  assert.equal(controller?.getState().status, "ready");
  assert.deepEqual(itemIds(harness, ORCHESTRATOR), ["item-00001", "item-00002", "item-00003", "item-00004"]);
});

for (const refusal of [
  { code: "internal", message: "the reader failed" },
  { code: "machine-not-connected", message: "orbit is not connected" },
] as const) {
  void test(`a ${refusal.code} refusal of an unviewed orchestrator's first read keeps it following, with nothing marked failed`, () => {
    const harness = createHarness();
    harness.cache.sync(listing([ORCHESTRATOR]));
    pending(harness, ORCHESTRATOR).settle({ kind: "refused", ...refusal });
    const controller = controllerFor(harness, ORCHESTRATOR);
    assert.equal(controller?.getState().status, "loading");
    assert.equal(controller?.getState().connectionNote, refusal.message);
    harness.clock.advance(ORCHESTRATOR_BACKGROUND_REFRESH_MS);
    const retried = pending(harness, ORCHESTRATOR);
    assert.deepEqual({ direction: retried.request.direction, cursor: retried.request.cursor }, { direction: "after", cursor: undefined });
  });
}

void test("a socket flap that withdraws every transcript capability keeps the cache, and reconnecting resumes from the cached cursors", () => {
  const harness = prefetchedOrchestrator();
  const lane = harness.cache.hold(LANE);
  lane.controller.setActive(true);
  pending(harness, LANE).settle(page([message(1)], "lane-after-1"));
  harness.clock.advance(TRANSCRIPT_READ_FLOOR_MS);
  pending(harness, LANE).settle(page([message(1)], "lane-head", true));
  lane.controller.setActive(false);
  lane.release();
  const orchestratorController = controllerFor(harness, ORCHESTRATOR);
  const laneController = controllerFor(harness, LANE);
  const agents: Pick<AgentRow, "agentKind" | "machine" | "sessionId" | "paneId">[] = [
    { machine: "orbit", agentKind: "claude", paneId: "orch", sessionId: ORCHESTRATOR.sessionId },
    { machine: "orbit", agentKind: "claude", paneId: "lane", sessionId: LANE.sessionId },
  ];
  const withReader: MachineFeed = { machine: "orbit", feed: "live", since: null, actionCapabilities: ["transcript.read"] };
  // What the page's fleet source reports while its socket is down: the feed stays live, capabilities go.
  const withdrawn: MachineFeed = { ...withReader, actionCapabilities: [] };

  harness.cache.sync(chatTranscriptListing(agents, [withdrawn], [agents[0] as (typeof agents)[number]]));
  assert.equal(controllerFor(harness, ORCHESTRATOR), orchestratorController, "the orchestrator's transcript survives the flap");
  assert.equal(controllerFor(harness, LANE), laneController, "an unviewed lane's transcript survives the flap");

  harness.cache.sync(chatTranscriptListing(agents, [withReader], [agents[0] as (typeof agents)[number]]));
  assert.equal(controllerFor(harness, ORCHESTRATOR), orchestratorController);
  const reopened = harness.cache.hold(LANE);
  assert.equal(reopened.controller, laneController);
  assert.equal(reopened.controller.getState().status, "ready", "no loading state after the reconnect");
  reopened.controller.setActive(true);
  harness.clock.advance(TRANSCRIPT_READ_FLOOR_MS);
  const refresh = pending(harness, LANE);
  assert.deepEqual({ direction: refresh.request.direction, cursor: refresh.request.cursor }, { direction: "after", cursor: "lane-after-1" });
  reopened.release();
});

function compaction(position: number): TranscriptItem {
  const { itemId, recordedAt } = message(position);
  return { kind: "divider", reason: "compaction", itemId, revision: 0, recordedAt };
}

/** A Compact of the lane, over the real cache; the record already holds one older compaction. */
function compactLane(reply: CommandReply = { outcome: "delivered" }, harness = createHarness()) {
  const notices: [string, boolean][] = [];
  const agent = { idle: true, maySend: true, asking: false };
  const commands: string[] = [];
  const cancel = startCompact({
    follow: () => harness.cache.follow(LANE),
    now: harness.clock.now,
    send: (command) => { commands.push(command); return Promise.resolve(reply); },
    maySend: () => agent.maySend,
    idle: () => agent.idle,
    asking: () => agent.asking,
    onNotice: (notice, running) => notices.push([notice, running]),
  });
  /** Waits for the next read and answers it. */
  const answer = async (items: readonly TranscriptItem[]): Promise<void> => {
    harness.clock.advance(SETTING_MS);
    pending(harness, LANE).settle(page(items, "tail"));
    await Promise.resolve();
  };
  const open = async (): Promise<void> => {
    answerOpening(harness, LANE, [compaction(1)], "tail");
    await Promise.resolve();
  };
  return { ...harness, agent, answer, open, cancel, sends: () => commands.length, commands, last: () => notices.at(-1), reads: () => readsFor(harness, LANE).length };
}

/** Lets time pass, answering nothing more, and counts the reads that were sent. */
function readsAfter(run: ReturnType<typeof compactLane>): number {
  const before = run.reads();
  run.clock.advance(SETTING_MS * 10);
  return run.reads() - before;
}

void test("Compact says Compacted only for a compaction later than the send, then stops reading", async () => {
  const run = compactLane();
  await run.open();
  assert.deepEqual(run.commands, ["/compact"]);
  // An earlier compaction the thread has not held yet is still not this send's.
  await run.answer([compaction(0)]);
  assert.ok(run.cache.hold(LANE).controller.getState().items.some((item) => item.itemId === compaction(0).itemId));
  assert.deepEqual(run.last(), ["Compacting", true]);
  await run.answer([compaction(1), compaction(2)]);
  assert.deepEqual(run.last(), ["Compacted", false]);
  assert.equal(readsAfter(run), 0);
});

void test("Compact ends Not compacted once the agent stays idle with no new compaction", async () => {
  const run = compactLane();
  await run.open();
  run.agent.idle = false;
  for (let read = 0; read <= COMPACT_QUIET_WAIT_MS / SETTING_MS; read += 1) await run.answer([]);
  assert.deepEqual(run.last(), ["Compacting", true]);
  run.agent.idle = true;
  for (let read = 0; read <= COMPACT_QUIET_WAIT_MS / SETTING_MS; read += 1) await run.answer([]);
  assert.deepEqual(run.last(), ["Not compacted", false]);
  assert.equal(readsAfter(run), 0);
});

void test("Compact names every other end and stops reading", async () => {
  const ends: [CommandReply, string][] = [
    [{ outcome: "menu-open", reason: "a menu opened" }, "Compact opened a menu"],
    [{ outcome: "refused", reason: "the composer reads draft" }, "Compact refused: the composer reads draft"],
    [{ outcome: "unknown", reason: "no answer" }, "Compact delivery unknown"],
  ];
  for (const [reply, notice] of ends) {
    const run = compactLane(reply);
    await run.open();
    assert.deepEqual(run.last(), [notice, false]);
    assert.equal(readsAfter(run), 0, notice);
  }
  const busy = compactLane();
  busy.agent.maySend = false;
  await busy.open();
  assert.deepEqual([busy.sends(), busy.last()], [0, ["Compact not sent", false]]);
  const unread = compactLane();
  await unread.open();
  for (let read = 0; unread.last()?.[1] !== false && read < 20; read += 1) {
    unread.clock.advance(SETTING_MS);
    pending(unread, LANE).settle({ kind: "no-answer", reason: "no answer" });
  }
  assert.deepEqual(unread.last(), ["Compaction not confirmed", false]);
});

void test("Compact and an open chat share one reader, and the chat keeps reading after either way out", async () => {
  const run = compactLane();
  const chat = run.cache.hold(LANE);
  chat.controller.setActive(true);
  await run.open();
  run.clock.advance(SETTING_MS);
  assert.equal(run.reads(), 3, "one poll for both");
  pending(run, LANE).settle(page([compaction(2)], "tail"));
  assert.deepEqual(run.last(), ["Compacted", false]);
  assert.ok(chat.controller.getState().items.some((item) => item.itemId === compaction(2).itemId));
  run.clock.advance(SETTING_MS);
  assert.equal(run.reads(), 4);

  const left = compactLane();
  await left.open();
  left.cancel();
  assert.equal(readsAfter(left), 0);
});

void test("Compact sends only once the reader has caught up, so an earlier compaction never counts", async () => {
  const harness = createHarness();
  const chat = harness.cache.hold(LANE);
  chat.controller.setActive(true);
  answerOpening(harness, LANE, [message(1)], "tail");
  chat.controller.setActive(false);
  const run = compactLane({ outcome: "delivered" }, harness);
  const poll = async (items: readonly TranscriptItem[], reachedEnd: boolean): Promise<void> => {
    harness.clock.advance(SETTING_MS);
    pending(harness, LANE).settle(page(items, "tail", reachedEnd));
    await Promise.resolve();
  };
  await poll([message(2)], false);
  assert.equal(run.sends(), 0);
  await poll([compaction(3)], true);
  assert.deepEqual([run.sends(), run.last()], [1, ["Compacting", true]]);
  await poll([], true);
  assert.deepEqual(run.last(), ["Compacting", true]);
});

void test("Compact waits for a rejoin, so a compaction still to be placed never counts", async () => {
  const harness = createHarness();
  const chat = harness.cache.hold(LANE);
  chat.controller.setActive(true);
  pending(harness, LANE).settle(page([], "tail"));
  harness.clock.advance(TRANSCRIPT_READ_FLOOR_MS);
  pending(harness, LANE).settle(page([message(1)], "head", true));
  chat.controller.setActive(false);
  const run = compactLane({ outcome: "delivered" }, harness);
  await run.answer([compaction(2)]);
  assert.equal(run.sends(), 0);
  await run.answer([compaction(2), message(1)]);
  assert.deepEqual([run.sends(), run.last()], [1, ["Compacting", true]]);
});

void test("Compact is not confirmed once a question opens, or ten minutes after the send", async () => {
  const asked = compactLane();
  await asked.open();
  asked.agent.idle = false;
  asked.agent.asking = true;
  await asked.answer([]);
  assert.deepEqual(asked.last(), ["Compaction not confirmed", false]);
  const busy = compactLane();
  await busy.open();
  busy.agent.idle = false;
  const sentAt = busy.clock.now();
  while (busy.clock.now() + SETTING_MS - sentAt < COMPACT_LIMIT_MS) await busy.answer([]);
  assert.deepEqual(busy.last(), ["Compacting", true]);
  await busy.answer([]);
  assert.deepEqual(busy.last(), ["Compaction not confirmed", false]);
  assert.equal(readsAfter(busy), 0);
});

void test("Compact waits through a reader that is down for a moment", async () => {
  const run = compactLane();
  await run.open();
  run.clock.advance(SETTING_MS);
  pending(run, LANE).settle({ kind: "refused", code: "internal", message: "reader down", transcriptRefusal: "reader-unavailable" });
  assert.deepEqual(run.last(), ["Compacting", true]);
  await run.answer([compaction(2)]);
  assert.deepEqual(run.last(), ["Compacted", false]);
});
