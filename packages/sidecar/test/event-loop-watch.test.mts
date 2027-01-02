import assert from "node:assert/strict";
import test from "node:test";
import {
  createStallSectionTracker,
  EVENT_LOOP_LAG_THRESHOLD_MS,
  EVENT_LOOP_RATE_LIMIT_MS,
  EventLoopWatcher,
  UNNAMED_SECTION,
  type EventLoopClock,
  type EventLoopLagRecord,
} from "../src/event-loop-watch.ts";

function createFakeClock(startMs = 1_700_000_000_000) {
  let currentMs = startMs;
  let nextId = 1;
  const timers = new Map<number, { dueAt: number; callback: () => void }>();

  const clock: EventLoopClock = {
    now: () => currentMs,
    setTimeout(callback, delayMilliseconds) {
      const id = nextId++;
      timers.set(id, { dueAt: currentMs + delayMilliseconds, callback });
      return id;
    },
    clearTimeout(timer) {
      timers.delete(timer as number);
    },
  };

  return {
    clock,
    now: () => currentMs,
    advance(milliseconds: number) {
      currentMs += milliseconds;
    },
    fireNext() {
      const entry = [...timers.entries()].sort((left, right) => left[1].dueAt - right[1].dueAt)[0];
      assert.ok(entry !== undefined, "expected a scheduled timer");
      timers.delete(entry[0]);
      entry[1].callback();
    },
  };
}

function createHarness() {
  const fakeClock = createFakeClock();
  const sections = createStallSectionTracker(fakeClock.now);
  const records: EventLoopLagRecord[] = [];
  const watcher = new EventLoopWatcher({
    clock: fakeClock.clock,
    wallNow: fakeClock.now,
    cpuUsage: () => ({ user: 0, system: 0 }),
    sections,
    onRecord: (record) => records.push(record),
  });
  return { fakeClock, sections, records, watcher };
}

void test("a named section that blocks past the limit gives one record with its name and length", () => {
  const { fakeClock, sections, records, watcher } = createHarness();
  const blockMs = EVENT_LOOP_LAG_THRESHOLD_MS + 1_200;
  const startedAtMs = fakeClock.now();

  sections.run("board-pass", () => {
    fakeClock.advance(blockMs);
  });
  const emitted = watcher.check({ lagMs: blockMs, elapsedMs: blockMs, cpuMs: blockMs - 100 });

  assert.equal(records.length, 1);
  assert.deepEqual(emitted, records[0]);
  assert.deepEqual(emitted, {
    event: "event-loop-lag",
    startedAt: new Date(startedAtMs).toISOString(),
    startedAtMs,
    durationMs: blockMs,
    cpuMs: blockMs - 100,
    cause: "busy",
    section: "board-pass",
    suppressedCount: 0,
  });
});

void test("a block in no section gives unnamed, even after a brief section ran earlier", () => {
  const { fakeClock, sections, records, watcher } = createHarness();
  const blockMs = EVENT_LOOP_LAG_THRESHOLD_MS + 800;

  sections.run("agent-list", () => {
    fakeClock.advance(5);
  });
  fakeClock.advance(blockMs);
  const emitted = watcher.check({ lagMs: blockMs, elapsedMs: blockMs, cpuMs: blockMs });

  assert.equal(records.length, 1);
  assert.equal(emitted?.section, UNNAMED_SECTION);
  assert.equal(emitted?.cause, "busy");
});

void test("elapsed time without used processor time is recorded as not running", () => {
  const { fakeClock, records, watcher } = createHarness();
  const blockMs = EVENT_LOOP_LAG_THRESHOLD_MS + 1_500;

  fakeClock.advance(blockMs);
  const emitted = watcher.check({ lagMs: blockMs, elapsedMs: blockMs, cpuMs: 20 });

  assert.equal(records.length, 1);
  assert.equal(emitted?.cause, "not running");
  assert.equal(emitted?.section, UNNAMED_SECTION);
  assert.equal(emitted?.cpuMs, 20);
});

void test("a second block within the minute raises the count only", () => {
  const { fakeClock, records, watcher } = createHarness();
  const blockMs = EVENT_LOOP_LAG_THRESHOLD_MS + 500;

  fakeClock.advance(blockMs);
  const first = watcher.check({ lagMs: blockMs, elapsedMs: blockMs, cpuMs: blockMs });
  assert.equal(first?.suppressedCount, 0);

  fakeClock.advance(10_000);
  assert.equal(watcher.check({ lagMs: blockMs, elapsedMs: blockMs, cpuMs: blockMs }), undefined);
  assert.equal(watcher.suppressedCount, 1);

  fakeClock.advance(15_000);
  assert.equal(watcher.check({ lagMs: blockMs, elapsedMs: blockMs, cpuMs: blockMs }), undefined);
  assert.equal(watcher.suppressedCount, 2);
  assert.equal(records.length, 1);

  fakeClock.advance(EVENT_LOOP_RATE_LIMIT_MS);
  const next = watcher.check({ lagMs: blockMs, elapsedMs: blockMs, cpuMs: blockMs });
  assert.equal(records.length, 2);
  assert.equal(next?.suppressedCount, 2);
  assert.equal(watcher.suppressedCount, 0);
});

void test("a block under or at the limit gives nothing", () => {
  const { fakeClock, sections, records, watcher } = createHarness();

  sections.run("review-store-read", () => {
    fakeClock.advance(EVENT_LOOP_LAG_THRESHOLD_MS - 1);
  });
  assert.equal(watcher.check({ lagMs: EVENT_LOOP_LAG_THRESHOLD_MS - 1, elapsedMs: EVENT_LOOP_LAG_THRESHOLD_MS - 1, cpuMs: 1_900 }), undefined);

  sections.run("backup", () => {
    fakeClock.advance(EVENT_LOOP_LAG_THRESHOLD_MS);
  });
  assert.equal(watcher.check({ lagMs: EVENT_LOOP_LAG_THRESHOLD_MS, elapsedMs: EVENT_LOOP_LAG_THRESHOLD_MS, cpuMs: 1_900 }), undefined);

  assert.equal(records.length, 0);
  assert.equal(watcher.suppressedCount, 0);
});

void test("nested sections record the inner name and a throwing section is closed", () => {
  const { fakeClock, sections, records, watcher } = createHarness();
  const blockMs = EVENT_LOOP_LAG_THRESHOLD_MS + 900;

  // Inner section active when check runs directly.
  sections.run("board-pass", () => {
    sections.run("agent-db-read", () => {
      const duringInner = watcher.check({ lagMs: blockMs, elapsedMs: blockMs, cpuMs: blockMs });
      assert.equal(duringInner?.section, "agent-db-read");
    });
  });

  // Inner section exits by throwing after blocking; outer work outside it must not steal attribution.
  fakeClock.advance(EVENT_LOOP_RATE_LIMIT_MS);
  assert.throws(() => {
    sections.run("board-pass", () => {
      fakeClock.advance(10);
      sections.run("backup", () => {
        fakeClock.advance(blockMs);
        throw new Error("boom");
      });
    });
  }, /boom/u);

  const afterThrow = watcher.check({ lagMs: blockMs, elapsedMs: blockMs, cpuMs: blockMs });
  assert.equal(afterThrow?.section, "backup");
  assert.equal(sections.activeSection(), undefined);

  fakeClock.advance(EVENT_LOOP_RATE_LIMIT_MS);
  const later = watcher.check({ lagMs: blockMs, elapsedMs: blockMs, cpuMs: blockMs });
  assert.equal(later?.section, UNNAMED_SECTION);
  assert.equal(records.length, 3);
});

void test("timer polling detects a standstill from monotonic clock drift", () => {
  const fakeClock = createFakeClock();
  const sections = createStallSectionTracker(fakeClock.now);
  const records: EventLoopLagRecord[] = [];
  let cpuMicroseconds = 0;
  const watcher = new EventLoopWatcher({
    clock: fakeClock.clock,
    wallNow: fakeClock.now,
    cpuUsage: (previousValue) => ({
      user: cpuMicroseconds - (previousValue?.user ?? 0),
      system: 0,
    }),
    sections,
    intervalMs: 500,
    onRecord: (record) => records.push(record),
  });

  watcher.start();
  sections.run("review-store-read", () => {
    fakeClock.advance(3_000);
    cpuMicroseconds += 2_900_000;
  });
  fakeClock.fireNext();
  watcher.stop();

  assert.equal(records.length, 1);
  assert.equal(records[0]?.durationMs, 2_500);
  assert.equal(records[0]?.section, "review-store-read");
  assert.equal(records[0]?.cause, "busy");
});
