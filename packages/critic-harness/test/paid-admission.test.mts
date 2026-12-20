import assert from "node:assert/strict";
import { test } from "node:test";
import { withPaidReviewPermit } from "../src/review-admission/paid-admission.ts";
import type { SeatProcessGate } from "../src/seat-cli-process.ts";

const window = { now: () => 0, executeUntil: 10, drainUntil: 20, schedule: () => () => undefined };
const gate: SeatProcessGate = () => assert.fail("no seat launches in these cases");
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
