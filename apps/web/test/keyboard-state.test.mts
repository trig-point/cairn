import assert from "node:assert/strict";
import test from "node:test";

import { KeyboardStateStore } from "../src/features/keyboard/state.ts";
import { createFixtureSnapshot } from "../src/shared/fleet/fixtureSource.ts";
import type { FleetSnapshot } from "../src/shared/fleet/model.ts";

const keyboardKey = {
  nodeId: "machine-keyboard",
  sessionId: "session-keyboard",
} as const;

void test("a keyboard request that receives no reply is refused at its deadline", () => {
  let deadlineCallback: (() => void) | undefined;
  let scheduledDelayMs: number | undefined;
  let cancellationCount = 0;
  const store = new KeyboardStateStore({
    requestDeadlineMs: 30_000,
    scheduleDeadline: (delayMs, callback) => {
      scheduledDelayMs = delayMs;
      deadlineCallback = callback;
      return () => {
        cancellationCount += 1;
      };
    },
  });

  assert.equal(store.begin("keyboard-request", keyboardKey), true);
  assert.equal(scheduledDelayMs, 30_000);
  assert.equal(store.get(keyboardKey), null);

  deadlineCallback?.();

  assert.equal(
    store.get(keyboardKey),
    "keyboard request deadline exceeded after 30000ms",
  );
  assert.equal(store.markRequestRefused("keyboard-request", "late refusal"), false);
  assert.equal(cancellationCount, 0);
});

void test("keyboard outcomes expose pending, accepted, and refused states by session", () => {
  const store = new KeyboardStateStore({
    now: () => "2026-09-20T17:30:00.000Z",
    scheduleDeadline: () => () => undefined,
  });

  assert.equal(store.pendingCount(keyboardKey), 0);
  assert.equal(store.lastOutcome(keyboardKey), null);

  assert.equal(store.begin("accepted-keyboard-request", keyboardKey), true);
  assert.equal(store.pendingCount(keyboardKey), 1);
  assert.equal(store.receive({
    type: "keys.accepted",
    requestId: "accepted-keyboard-request",
    ...keyboardKey,
  }), true);
  assert.equal(store.pendingCount(keyboardKey), 0);
  assert.deepEqual(store.lastOutcome(keyboardKey), {
    kind: "accepted",
    at: "2026-09-20T17:30:00.000Z",
  });

  assert.equal(store.begin("refused-keyboard-request", keyboardKey), true);
  assert.equal(store.receive({
    type: "error",
    requestId: "refused-keyboard-request",
    code: "internal",
    message: "Remote pane.keys was refused for machine mac: not-authorized",
  }), true);
  assert.equal(store.pendingCount(keyboardKey), 0);
  assert.deepEqual(store.lastOutcome(keyboardKey), {
    kind: "refused",
    at: "2026-09-20T17:30:00.000Z",
    reason: "internal: Remote pane.keys was refused for machine mac: not-authorized",
  });

  store.clearRefusals(keyboardKey);
  assert.equal(store.pendingCount(keyboardKey), 0);
  assert.equal(store.lastOutcome(keyboardKey), null);
});

function completeList(...occurrenceIds: string[]): FleetSnapshot {
  const agents = createFixtureSnapshot("allLive").agents.slice(0, 1);
  return {
    departures: [],
    transport: { state: "live", since: null, reason: null },
    feeds: [{ machine: keyboardKey.nodeId, feed: "live", since: null, rosterComplete: true }],
    agents: occurrenceIds.flatMap((occurrenceId) => agents.map((row) => ({ ...row, machine: keyboardKey.nodeId, occurrenceId }))),
  };
}

function stopStore(deadlines: (() => void)[] = []): KeyboardStateStore {
  return new KeyboardStateStore({
    scheduleDeadline: (_delayMs, callback) => {
      deadlines.push(callback);
      return () => undefined;
    },
  });
}

const firstPane = { ...keyboardKey, targetOccurrenceId: "occurrence-first" };

void test("a Stop sent to a departed launch stops counting and reports nothing afterwards", () => {
  const deadlines: (() => void)[] = [];
  const store = stopStore(deadlines);
  store.begin("stop", firstPane, undefined, true);

  const incomplete = completeList();
  assert.deepEqual(store.forgetDepartedStops({ ...incomplete, feeds: [] }, keyboardKey.nodeId), []);
  assert.deepEqual(store.forgetDepartedStops(completeList("occurrence-returned"), keyboardKey.nodeId), ["stop"]);
  assert.equal(store.pendingCount(keyboardKey), 0);
  deadlines[0]?.();
  assert.equal(store.markRequestRefused("stop", "late refusal"), false);
  assert.equal(store.lastOutcome(keyboardKey), null);

  store.markInputDropped(keyboardKey, "Not sent");
  store.forgetDepartedStops(completeList("occurrence-returned"), keyboardKey.nodeId);
  assert.equal(store.get(keyboardKey), "Not sent");
});

void test("an unconfirmed Stop notice leaves with its launch after the connection was reset", () => {
  const store = stopStore();
  store.begin("stop", firstPane, undefined, true);
  store.markStopsUnconfirmed();
  store.reset();
  assert.equal(store.get(keyboardKey), "Stop unconfirmed");

  store.forgetDepartedStops(completeList("occurrence-returned"), keyboardKey.nodeId);
  assert.equal(store.get(keyboardKey), null);
});

void test("a Stop stays pending while its launch and another pane of the session are both listed", () => {
  const store = stopStore();
  store.begin("stop", firstPane, undefined, true);
  assert.deepEqual(store.forgetDepartedStops(completeList("occurrence-first", "occurrence-second"), keyboardKey.nodeId), []);
  assert.equal(store.pendingCount(keyboardKey), 1);
});
