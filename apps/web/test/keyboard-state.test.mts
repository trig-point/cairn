import assert from "node:assert/strict";
import test from "node:test";

import { KeyboardStateStore } from "../src/features/keyboard/state.ts";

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

void test("a Stop sent to an earlier occurrence stops counting and reports nothing on the new one", () => {
  const deadlines: (() => void)[] = [];
  const store = new KeyboardStateStore({
    scheduleDeadline: (_delayMs, callback) => {
      deadlines.push(callback);
      return () => undefined;
    },
  });
  const sentTo = { ...keyboardKey, targetOccurrenceId: "occurrence-first" };

  store.begin("stop", sentTo, undefined, true);
  store.forgetEarlierStops(keyboardKey, "occurrence-first");
  assert.equal(store.pendingCount(keyboardKey), 1);

  store.forgetEarlierStops(keyboardKey, "occurrence-returned");
  assert.equal(store.pendingCount(keyboardKey), 0);
  deadlines[0]?.();
  assert.equal(store.markRequestRefused("stop", "late refusal"), false);
  assert.equal(store.lastOutcome(keyboardKey), null);
  assert.equal(store.get(keyboardKey), null);

  store.begin("expired-before-return", sentTo, undefined, true);
  deadlines[1]?.();
  assert.equal(store.get(keyboardKey), "Stop unconfirmed");
  store.forgetEarlierStops(keyboardKey, "occurrence-returned");
  assert.equal(store.get(keyboardKey), null);

  store.markInputDropped(keyboardKey, "Not sent");
  store.forgetEarlierStops(keyboardKey, "occurrence-returned");
  assert.equal(store.get(keyboardKey), "Not sent");
});
