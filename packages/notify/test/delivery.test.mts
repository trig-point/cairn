import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { DeliveryQueue } from "../src/delivery.ts";
import { NotificationStore } from "../src/store.ts";
import { NOTIFICATION_LIMITS as limits } from "../src/limits.ts";
import type { NotificationLog } from "../src/log.ts";
import {  event, sandbox, steppedClock } from "./support.mts";

void test("ntfy 500 retries with backoff, never accepts; eventual 2xx records ntfy acceptance", async () => sandbox(async (root) => {
  const store = new NotificationStore(join(root, "queue.db"));
  const logs: NotificationLog[] = [];
  const clock = steppedClock();
  let attempts = 0;
  const queue = new DeliveryQueue(store, () => {
    attempts += 1;
    return Promise.resolve(attempts === 1 ? { accepted: false, status: 500 } : { accepted: true, status: 200 });
  }, (entry) => { logs.push(entry); }, clock);
  try {
    store.enqueue(event(), 0); queue.wake();
    await clock.step(0);
    assert.equal(attempts, 1);
    assert.deepEqual(logs, [{ source: "email", decision: "retry", attempt: 1, status: 500 }]);
    await clock.step(999); assert.equal(attempts, 1);
    await clock.step(1); queue.wake(); await clock.step(0);
    assert.equal(attempts, 2); assert.equal(store.usage().entries, 0);
    assert.deepEqual(logs[1], { source: "email", decision: "ntfy-accepted", attempt: 2, status: 200 });
  } finally { await queue.close(); store.close(); }
}));

void test("delivery timeout steps the clock; retries exhaust after four attempts without unbounded work", async () => sandbox(async (root) => {
  const store = new NotificationStore(join(root, "queue.db"));
  const clock = steppedClock();
  const logs: NotificationLog[] = [];
  let attempts = 0;
  const queue = new DeliveryQueue(store, (_job, signal) => new Promise((resolve) => {
    attempts += 1;
    signal.addEventListener("abort", () => resolve({ accepted: false, status: "timeout" }), { once: true });
  }), (entry) => { logs.push(entry); }, clock);
  try {
    store.enqueue(event(), 0); queue.wake(); await clock.step(0);
    for (let attempt = 1; attempt <= limits.attempts; attempt += 1) {
      await clock.step(limits.deliveryMilliseconds);
      assert.equal(logs[attempt - 1]?.status, "timeout");
      assert.equal(logs[attempt - 1]?.decision, attempt === limits.attempts ? "attempts-exhausted" : "retry");
      if (attempt < limits.attempts) { await clock.step(limits.retryBaseMilliseconds * 2 ** (attempt - 1)); queue.wake(); await clock.step(0); }
    }
    assert.equal(attempts, limits.attempts); assert.equal(store.usage().entries, 0);
    assert.ok(logs.every((entry) => entry.decision !== "ntfy-accepted"));
  } finally { await queue.close(); store.close(); }
}));

void test("delivery concurrency is bounded and a stopped queue retains interrupted work", async () => sandbox(async (root) => {
  const path = join(root, "queue.db");
  const store = new NotificationStore(path);
  const clock = steppedClock();
  let active = 0;
  const queue = new DeliveryQueue(store, (_job, signal) => new Promise((resolve) => {
    active += 1;
    signal.addEventListener("abort", () => { active -= 1; resolve({ accepted: false, status: "timeout" }); }, { once: true });
  }), () => undefined, clock);
  for (let index = 0; index < 10; index += 1) store.enqueue(event({ sourceId: String(index) }), 0);
  queue.wake(); await clock.step(0);
  assert.equal(active, limits.concurrency);
  await queue.close(); assert.equal(active, 0); assert.equal(store.usage().entries, 10); store.close();
  const restarted = new NotificationStore(path);
  assert.equal(restarted.usage().entries, 10); restarted.close();
}));

void test("four restarts after reservation never exhaust delivery without a publisher call", async () => sandbox(async (root) => {
  const path = join(root, "queue.db");
  const first = new NotificationStore(path);
  first.enqueue(event(), 0); first.close();
  let now = 0;
  for (let restart = 0; restart < limits.attempts; restart += 1) {
    const interrupted = new NotificationStore(path);
    assert.equal(interrupted.due(now, new Set()).length, 1);
    interrupted.close(); now += limits.deliveryMilliseconds;
  }
  const store = new NotificationStore(path);
  const clock = steppedClock(); await clock.step(now);
  const logs: NotificationLog[] = [];
  let calls = 0;
  const queue = new DeliveryQueue(store, () => {
    calls += 1; return Promise.resolve({ accepted: true, status: 200 });
  }, (entry) => logs.push(entry), clock);
  try {
    queue.wake(); await clock.step(0);
    assert.equal(calls, 1);
    assert.deepEqual(logs, [{ source: "email", decision: "ntfy-accepted", attempt: 1, status: 200 }]);
    assert.equal(store.usage().entries, 0);
  } finally { await queue.close(); store.close(); }
}));

void test("an interrupted started publish consumes one durable attempt", async () => sandbox(async (root) => {
  const path = join(root, "queue.db");
  const store = new NotificationStore(path);
  const inspection = new DatabaseSync(path);
  const clock = steppedClock();
  let calls = 0;
  let attemptsAtStart: unknown;
  const queue = new DeliveryQueue(store, (_job, signal) => new Promise((resolve) => {
    calls += 1;
    attemptsAtStart = inspection.prepare("SELECT attempts FROM queue").get()?.attempts;
    signal.addEventListener("abort", () => resolve({ accepted: false, status: "timeout" }), { once: true });
  }), () => undefined, clock);
  try {
    store.enqueue(event(), 0); queue.wake(); await clock.step(0);
    assert.equal(calls, 1);
    assert.equal(attemptsAtStart, 0);
    assert.equal(inspection.prepare("SELECT attempts FROM queue").get()?.attempts, 1);
  } finally { await queue.close(); inspection.close(); store.close(); }
  const restarted = new NotificationStore(path);
  try { assert.equal(restarted.due(limits.deliveryMilliseconds, new Set())[0]?.attempt, 2); }
  finally { restarted.close(); }
}));
