import assert from "node:assert/strict";
import test from "node:test";

import { TRANSCRIPT_READ_DEADLINE_MS } from "../src/features/chat/index.ts";
import {
  LAST_OUTPUT_REFRESH_MS,
  LastOutputStore,
  type LastOutputRow,
  type LastOutputStoreOptions,
  type PageVisibility,
} from "../src/features/fleet/lastOutput.ts";
import {
  SIDECAR_READ_FLOOR_MS,
  SteppedClock,
  agentItem,
  floorTransport,
  page,
  row,
  targetOf,
  toolItem,
  watchRow,
} from "./support/transcript-test-support.mts";

type ExtraOptions = Omit<LastOutputStoreOptions, "clock" | "transport">;

function sidecarLike(
  clock: SteppedClock,
  alreadyReadAtMs: ReadonlyMap<string, number> = new Map(),
  extra: ExtraOptions = {},
) {
  const double = floorTransport(clock, { alreadyReadAtMs });
  const store = new LastOutputStore({ ...extra, clock, transport: double.transport });
  return { ...double, store };
}

/** Page visibility toggled manually by the test. */
function switchableVisibility(hidden: boolean) {
  let isHidden = hidden;
  const listeners = new Set<() => void>();
  const visibility: PageVisibility = {
    hidden: () => isHidden,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const set = (next: boolean): void => {
    isHidden = next;
    for (const listener of listeners) listener();
  };
  return { visibility, set };
}

function keyOf(agent: LastOutputRow): string {
  return targetOf(agent).key;
}

void test("a backward page runs newest first, so the line comes from its first agent message", () => {
  const clock = new SteppedClock();
  const { dispatched, store } = sidecarLike(clock);
  const agent = row();
  watchRow(store, agent);
  dispatched[0]?.settle(page([agentItem("Finished.", "agent-2"), toolItem("tool-1"), agentItem("Starting.", "agent-1")]));
  assert.deepEqual(store.reading(keyOf(agent)), { kind: "line", text: "Finished." });
});

void test("the next page waits out the sidecar's read floor and keeps its cursor", () => {
  const clock = new SteppedClock();
  const { dispatched, tooSoon, store } = sidecarLike(clock);
  const agent = row();
  watchRow(store, agent);
  dispatched[0]?.settle(page([toolItem("tool-2"), toolItem("tool-1")], false, "cursor-2"));
  clock.advance(SIDECAR_READ_FLOOR_MS);
  assert.deepEqual(tooSoon, []);
  assert.equal(dispatched[1]?.request.cursor, "cursor-2");
  dispatched[1]?.settle(page([agentItem("Found two pages back.", "agent-1")]));
  assert.deepEqual(store.reading(keyOf(agent)), { kind: "line", text: "Found two pages back." });
});

void test("a too-soon refusal from another reader of the session is retried after the floor", () => {
  const clock = new SteppedClock();
  clock.advance(1_000);
  // The chat on the open agent page read this session just before the rail did.
  const { dispatched, tooSoon, store } = sidecarLike(clock, new Map([["mac\u0000session-a", 900]]));
  const agent = row();
  watchRow(store, agent);
  assert.deepEqual(tooSoon, ["session-a"]);
  clock.advance(SIDECAR_READ_FLOOR_MS);
  assert.equal(dispatched.length, 1);
  dispatched[0]?.settle(page([agentItem("Read after the floor.", "agent-1")]));
  assert.deepEqual(store.reading(keyOf(agent)), { kind: "line", text: "Read after the floor." });
});

void test("an unanswered read is abandoned at its deadline and frees its slot", () => {
  const clock = new SteppedClock();
  const { dispatched, transcriptStore, store } = sidecarLike(clock);
  const unwatchers = ["one", "two", "three", "four"].map((sessionId) => watchRow(store, row({ sessionId })));
  for (const unwatch of unwatchers) unwatch();
  const fifth = row({ sessionId: "five" });
  watchRow(store, fifth);
  assert.equal(dispatched.length, 4, "the four unanswered reads hold every slot");
  clock.advance(TRANSCRIPT_READ_DEADLINE_MS);
  assert.deepEqual(transcriptStore.abandoned, ["read-1", "read-2", "read-3", "read-4"]);
  assert.equal(dispatched.at(-1)?.request.sessionId, "five");
  dispatched.at(-1)?.settle(page([agentItem("Fifth.", "agent-1")]));
  assert.deepEqual(store.reading(keyOf(fifth)), { kind: "line", text: "Fifth." });
});

void test("a clipped newest message shows unavailable rather than a line from its prefix", () => {
  const clock = new SteppedClock();
  const { dispatched, store } = sidecarLike(clock);
  const agent = row();
  watchRow(store, agent);
  dispatched[0]?.settle(page([agentItem("Long report.\nStep one done.", "agent-2", { clipped: true }), agentItem("Earlier.", "agent-1")]));
  assert.deepEqual(store.reading(keyOf(agent)), { kind: "unavailable" });
});

void test("a background tab makes no reads and no refreshes, and catches up when shown", () => {
  const clock = new SteppedClock();
  const { visibility, set } = switchableVisibility(true);
  const { dispatched, store } = sidecarLike(clock, new Map(), { visibility });
  watchRow(store, row({ assignment: "working", liveness: "live" }));
  assert.equal(dispatched.length, 0, "no read while hidden");
  set(false);
  assert.equal(dispatched.length, 1);
  dispatched[0]?.settle(page([agentItem("first", "agent-1")]));
  set(true);
  clock.advance(LAST_OUTPUT_REFRESH_MS * 2);
  assert.equal(dispatched.length, 1, "no refresh while hidden");
  assert.equal(clock.pendingTasks, 0, "no timer runs while hidden");
  set(false);
  assert.equal(dispatched.length, 2, "the overdue refresh runs when shown");
});
