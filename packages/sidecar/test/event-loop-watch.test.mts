import assert from "node:assert/strict";
import test from "node:test";
import {
  createStallSectionTracker, EVENT_LOOP_LAG_THRESHOLD_MS, EVENT_LOOP_RATE_LIMIT_MS,
  EventLoopWatcher, setDefaultStallSectionClock, UNNAMED_SECTION, type EventLoopClock, type EventLoopLagRecord,
} from "../src/event-loop-watch.ts";
import { BoardPasses } from "../src/tracked-work-board-pass.ts";
import { fleetOf, host, MINUTE } from "./support/tracked-work-board-host.mts";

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
    clearTimeout(timer) { timers.delete(timer as number); },
  };
  return {
    clock,
    now: () => currentMs,
    advance(milliseconds: number) { currentMs += milliseconds; },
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
    clock: fakeClock.clock, wallNow: fakeClock.now, cpuUsage: () => ({ user: 0, system: 0 }),
    sections, onRecord: (record) => records.push(record),
  });
  return { fakeClock, sections, records, watcher };
}

void test("a named section that blocks past the limit gives one record with its name and length", () => {
  const { fakeClock, sections, records, watcher } = createHarness();
  const blockMs = EVENT_LOOP_LAG_THRESHOLD_MS + 1_200;
  const startedAtMs = fakeClock.now();
  sections.run("board-pass", () => { fakeClock.advance(blockMs); });
  const emitted = watcher.check({ lagMs: blockMs, elapsedMs: blockMs, cpuMs: blockMs - 100 });
  assert.equal(records.length, 1);
  assert.deepEqual(emitted, records[0]);
  assert.deepEqual(emitted, {
    event: "event-loop-lag", startedAt: new Date(startedAtMs).toISOString(), startedAtMs,
    durationMs: blockMs, cpuMs: blockMs - 100, cause: "busy", section: "board-pass", suppressedCount: 0,
  });
});

void test("a block in no section gives unnamed, even after a brief section ran earlier", () => {
  const { fakeClock, sections, records, watcher } = createHarness();
  const blockMs = EVENT_LOOP_LAG_THRESHOLD_MS + 800;
  sections.run("agent-list", () => { fakeClock.advance(5); });
  fakeClock.advance(blockMs);
  const emitted = watcher.check({ lagMs: blockMs, elapsedMs: blockMs, cpuMs: blockMs });
  assert.equal(records.length, 1);
  assert.equal(emitted?.section, UNNAMED_SECTION);
  assert.equal(emitted?.cause, "busy");
});

void test("elapsed time without used processor time is recorded as low processor use", () => {
  const { fakeClock, records, watcher } = createHarness();
  const blockMs = EVENT_LOOP_LAG_THRESHOLD_MS + 1_500;
  fakeClock.advance(blockMs);
  const emitted = watcher.check({ lagMs: blockMs, elapsedMs: blockMs, cpuMs: 20 });
  assert.equal(records.length, 1);
  assert.equal(emitted?.cause, "low processor use");
  assert.equal(emitted?.section, UNNAMED_SECTION);
  assert.equal(emitted?.cpuMs, 20);
});

void test("a second block within the minute raises the count only", () => {
  const { fakeClock, records, watcher } = createHarness();
  const blockMs = EVENT_LOOP_LAG_THRESHOLD_MS + 500;
  fakeClock.advance(blockMs);
  assert.equal(watcher.check({ lagMs: blockMs, elapsedMs: blockMs, cpuMs: blockMs })?.suppressedCount, 0);
  fakeClock.advance(10_000);
  assert.equal(watcher.check({ lagMs: blockMs, elapsedMs: blockMs, cpuMs: blockMs }), undefined);
  assert.equal(watcher.suppressedCount, 1);
  fakeClock.advance(15_000);
  assert.equal(watcher.check({ lagMs: blockMs, elapsedMs: blockMs, cpuMs: blockMs }), undefined);
  assert.equal(watcher.suppressedCount, 2);
  assert.equal(records.length, 1);
  fakeClock.advance(EVENT_LOOP_RATE_LIMIT_MS);
  assert.equal(watcher.check({ lagMs: blockMs, elapsedMs: blockMs, cpuMs: blockMs })?.suppressedCount, 2);
  assert.equal(records.length, 2);
  assert.equal(watcher.suppressedCount, 0);
});

void test("a block under the limit gives nothing and a block at the limit is recorded", () => {
  const { fakeClock, sections, records, watcher } = createHarness();
  sections.run("review-store-read", () => { fakeClock.advance(EVENT_LOOP_LAG_THRESHOLD_MS - 1); });
  assert.equal(watcher.check({ lagMs: EVENT_LOOP_LAG_THRESHOLD_MS - 1, elapsedMs: EVENT_LOOP_LAG_THRESHOLD_MS - 1, cpuMs: 1_900 }), undefined);
  assert.equal(records.length, 0);
  sections.run("backup", () => { fakeClock.advance(EVENT_LOOP_LAG_THRESHOLD_MS); });
  const atLimit = watcher.check({ lagMs: EVENT_LOOP_LAG_THRESHOLD_MS, elapsedMs: EVENT_LOOP_LAG_THRESHOLD_MS, cpuMs: 1_900 });
  assert.equal(atLimit?.durationMs, EVENT_LOOP_LAG_THRESHOLD_MS);
  assert.equal(atLimit?.section, "backup");
  assert.equal(records.length, 1);
});

void test("nested sections record the inner name and a throwing section is closed", () => {
  const { fakeClock, sections, records, watcher } = createHarness();
  const blockMs = EVENT_LOOP_LAG_THRESHOLD_MS + 900;
  sections.run("board-pass", () => {
    sections.run("agent-db-read", () => {
      assert.equal(watcher.check({ lagMs: blockMs, elapsedMs: blockMs, cpuMs: blockMs })?.section, "agent-db-read");
    });
  });
  fakeClock.advance(EVENT_LOOP_RATE_LIMIT_MS);
  assert.throws(() => {
    sections.run("board-pass", () => {
      fakeClock.advance(10);
      sections.run("backup", () => { fakeClock.advance(blockMs); throw new Error("boom"); });
    });
  }, /boom/u);
  assert.equal(watcher.check({ lagMs: blockMs, elapsedMs: blockMs, cpuMs: blockMs })?.section, "backup");
  assert.equal(sections.activeSection(), undefined);
  fakeClock.advance(EVENT_LOOP_RATE_LIMIT_MS);
  assert.equal(watcher.check({ lagMs: blockMs, elapsedMs: blockMs, cpuMs: blockMs })?.section, UNNAMED_SECTION);
  assert.equal(records.length, 3);
});

void test("timer polling records a 2,000 ms block that begins right after the timer was set", () => {
  const fakeClock = createFakeClock();
  const sections = createStallSectionTracker(fakeClock.now);
  const records: EventLoopLagRecord[] = [];
  let cpuMicroseconds = 0;
  const watcher = new EventLoopWatcher({
    clock: fakeClock.clock, wallNow: fakeClock.now,
    cpuUsage: (previousValue) => ({ user: cpuMicroseconds - (previousValue?.user ?? 0), system: 0 }),
    sections, onRecord: (record) => records.push(record),
  });
  watcher.start();
  sections.run("review-store-read", () => { fakeClock.advance(2_000); cpuMicroseconds += 1_900_000; });
  fakeClock.fireNext();
  watcher.stop();
  assert.equal(records.length, 1);
  assert.equal(records[0]?.durationMs, 2_000);
  assert.equal(records[0]?.section, "review-store-read");
  assert.equal(records[0]?.cause, "busy");
});

void test("a failing record callback reports the error and keeps polling", () => {
  const fakeClock = createFakeClock();
  const errors: unknown[] = [];
  const emitted: EventLoopLagRecord[] = [];
  let failNext = true;
  const watcher = new EventLoopWatcher({
    clock: fakeClock.clock, wallNow: fakeClock.now, cpuUsage: () => ({ user: 2_500_000, system: 0 }),
    onRecord: (record) => { if (failNext) { failNext = false; throw new Error("disk full"); } emitted.push(record); },
    onRecordError: (error) => errors.push(error),
  });
  watcher.start();
  fakeClock.advance(2_200);
  fakeClock.fireNext();
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]), /disk full/u);
  fakeClock.advance(EVENT_LOOP_RATE_LIMIT_MS + 2_200);
  fakeClock.fireNext();
  watcher.stop();
  assert.equal(emitted.length, 1);
});

void test("a slow project in the board pass is recorded as board-pass through default wiring", async (context) => {
  const fakeClock = createFakeClock();
  context.after(setDefaultStallSectionClock(fakeClock.now));
  const run = host(context, { "CAI-1": "started" }, ["CAI-1"]);
  const itemId = run.store.listItems()[0]!.itemId;
  assert.equal(run.store.changeBoardSetting({ projects: [itemId], limit: 9 }, { kind: "host-command" }).kind, "saved");
  run.now += MINUTE;
  run.poll();
  const records: EventLoopLagRecord[] = [];
  const watcher = new EventLoopWatcher({
    clock: fakeClock.clock, wallNow: fakeClock.now, cpuUsage: () => ({ user: 0, system: 0 }),
    onRecord: (record) => records.push(record),
  });
  const passes = new BoardPasses({
    store: run.store, sessions: run.sessions, starts: run.pool,
    questions: () => [], hasTeam: () => true, now: () => run.now,
    fleet: () => { fakeClock.advance(2_100); return fleetOf([]); },
  });
  await passes.pass(() => 60 * MINUTE, new AbortController().signal);
  watcher.check({ lagMs: 2_000, elapsedMs: 2_100, cpuMs: 2_000 });
  assert.equal(records.length, 1);
  assert.equal(records[0]?.section, "board-pass");
});
