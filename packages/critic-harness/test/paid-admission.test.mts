import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as checkpoint } from "node:timers/promises";
import { withPaidReviewPermit } from "../src/review-admission/paid-admission.ts";

const window = { now: () => 0, executeUntil: 10, drainUntil: 20, schedule: () => () => undefined };
const gate: Parameters<typeof withPaidReviewPermit>[2] = () => assert.fail("no seat launches in these cases");
const finishFailure = new Error("scratch cleanup failed");
const failingFinish = () => Promise.reject(finishFailure);

void test("a failed drain after failed work keeps both errors and names the drain failure as the cause", async () => {
  const workFailure = new Error("review work failed");
  const rejection: unknown = await withPaidReviewPermit(window, new AbortController().signal, gate, failingFinish,
    () => Promise.reject(workFailure)).then(() => assert.fail("expected a rejection"), (error: unknown) => error);
  assert.ok(rejection instanceof AggregateError);
  assert.equal(rejection.message, "Paid review drain unverified");
  assert.deepEqual(rejection.errors, [workFailure, finishFailure]);
  assert.equal(rejection.cause, finishFailure);
});

void test("a failed drain after successful work names the drain failure as the cause", async () => {
  const rejection: unknown = await withPaidReviewPermit(window, new AbortController().signal, gate, failingFinish,
    () => Promise.resolve("decision")).then(() => assert.fail("expected a rejection"), (error: unknown) => error);
  assert.ok(rejection instanceof Error && !(rejection instanceof AggregateError));
  assert.equal(rejection.message, "Paid review drain unverified");
  assert.equal(rejection.cause, finishFailure);
});

void test("a program still running at the drain deadline is not waited for, and the place is freed", async () => {
  let now = 0;
  let expire = () => {};
  let finished = 0;
  const stepped = { now: () => now, executeUntil: 10, drainUntil: 20,
    schedule(deadline: number, callback: () => void) { if (deadline === 20) expire = callback; return () => {}; } };
  const cancellation = new AbortController();
  const started = Promise.withResolvers<void>();
  const run = withPaidReviewPermit(stepped, cancellation.signal, gate, () => { finished += 1; return Promise.resolve(); },
    permit => permit.supervise(() => {
      started.resolve();
      return new Promise<never>(() => {});
    }));
  const rejected = assert.rejects(run, { message: "Paid review drain unverified" });
  await started.promise;
  cancellation.abort();
  while (finished === 0) {
    await checkpoint();
    now = 20;
    expire();
  }
  await rejected;
  assert.equal(finished, 1);
});
