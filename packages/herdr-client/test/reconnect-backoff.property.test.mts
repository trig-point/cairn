import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { FeedReconnectBackoff } from "../src/reconnect-backoff.ts";

void test("feed reconnect backoff doubles monotonically and saturates at its cap", () => {
  fc.assert(fc.property(
    fc.integer({ min: 1, max: 100_000 }),
    fc.integer({ min: 1, max: 100_000 }),
    (initialDelayMs, maxDelayMs) => {
      const backoff = new FeedReconnectBackoff({ initialDelayMs, maxDelayMs });
      const cappedInitialDelayMs = Math.min(initialDelayMs, maxDelayMs);
      let previousDelayMs = 0;

      for (let attemptNumber = 1; attemptNumber <= 24; attemptNumber += 1) {
        const delayMs = backoff.nextDelayMs();
        if (previousDelayMs === 0) {
          assert.equal(delayMs, cappedInitialDelayMs);
        } else {
          assert.equal(delayMs, Math.min(previousDelayMs * 2, maxDelayMs));
        }
        assert.ok(delayMs <= maxDelayMs);
        previousDelayMs = delayMs;
      }

      assert.equal(previousDelayMs, maxDelayMs);
      backoff.reset();
      assert.equal(backoff.nextDelayMs(), cappedInitialDelayMs);
    },
  ));
});
