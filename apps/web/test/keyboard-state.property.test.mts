import assert from "node:assert/strict";
import test from "node:test";

import fc from "fast-check";

import { KeyboardStateStore } from "../src/features/keyboard/state.ts";

type KeyboardSettlementOperation = "acknowledgement" | "deadline" | "clear-refusals";

const keyboardKey = {
  nodeId: "machine-keyboard-property",
  sessionId: "session-keyboard-property",
} as const;
const deadlineReason = "keyboard request deadline exceeded after 30000ms";
const operationSequenceArbitrary = fc.array(
  fc.constantFrom<KeyboardSettlementOperation>("acknowledgement", "deadline", "clear-refusals"),
  { minLength: 1, maxLength: 30 },
);

void test("property: a pending keyboard request settles at most once", () => {
  fc.assert(
    fc.property(operationSequenceArbitrary, (operations) => {
      let deadlineCallback: () => void = () => undefined;
      let cancellationCount = 0;
      let publicationCount = 0;
      const store = new KeyboardStateStore({
        requestDeadlineMs: 30_000,
        scheduleDeadline: (_delayMs, callback) => {
          deadlineCallback = callback;
          return () => {
            cancellationCount += 1;
          };
        },
      });
      store.subscribe(() => {
        publicationCount += 1;
      });
      assert.equal(store.begin("keyboard-property-request", keyboardKey), true);

      let modelPending = true;
      let modelRefusal: string | null = null;
      let modelCancellationCount = 0;
      let modelPublicationCount = 1;
      let observedSettlementCount = 0;

      for (const operation of operations) {
        const wasPending: boolean = modelPending;
        const cancellationsBefore = cancellationCount;
        if (operation === "acknowledgement") {
          const received = store.receive({
            type: "keys.accepted",
            requestId: "keyboard-property-request",
            ...keyboardKey,
          });
          assert.equal(received, wasPending);
          if (wasPending) {
            modelPending = false;
            modelCancellationCount += 1;
            modelPublicationCount += 1;
            observedSettlementCount += 1;
          }
        } else if (operation === "deadline") {
          deadlineCallback();
          if (wasPending) {
            modelPending = false;
            modelRefusal = deadlineReason;
            modelPublicationCount += 1;
            observedSettlementCount += 1;
          }
        } else {
          // The operator typed again: a refusal stops showing, and a request in flight stays tracked.
          store.clearRefusals(keyboardKey);
          if (modelRefusal !== null) {
            modelRefusal = null;
            modelPublicationCount += 1;
          }
        }

        assert.equal(store.get(keyboardKey), modelRefusal);
        assert.equal(store.pendingCount(keyboardKey), modelPending ? 1 : 0);
        assert.equal(cancellationCount, modelCancellationCount);
        assert.equal(publicationCount, modelPublicationCount);
        assert.ok(cancellationCount - cancellationsBefore <= 1);
        assert.ok(observedSettlementCount <= 1);
      }
      assert.equal(observedSettlementCount, modelPending ? 0 : 1);
    }),
    { numRuns: 300 },
  );
});
