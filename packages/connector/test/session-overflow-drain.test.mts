import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  BoundedFrameQueue,
  ReobserveBudget,
  SessionObserver,
  SessionObserverSupersededError,
} from "../src/index.ts";
import { fakeObservations, recordingSink, type RecordingSink } from "./support/fake-observation.mts";
import { ManualTimer } from "./support/manual-timer.mts";
import { awaitWithDeadline } from "./support/await-with-deadline.mts";

type Subject = Readonly<{
  observer: SessionObserver;
  sink: RecordingSink;
  world: ReturnType<typeof fakeObservations>;
  timer: ManualTimer;
  budget: ReobserveBudget;
  failures: string[];
}>;

/** A two-frame ceiling, so the third diff sent into a backlog is the overflow. */
function subject(baselineTimeoutMs = 10_000): Subject {
  const world = fakeObservations();
  const sink = recordingSink();
  const timer = new ManualTimer();
  const failures: string[] = [];
  // A clock that never moves keeps every grant inside the window, so the count is exact.
  const budget = new ReobserveBudget({ maxReobserves: 8, windowMs: 60_000, clock: () => 0 });
  const observer = new SessionObserver({
    target: "w0P:p1",
    daemonSocketPath: "/unused",
    pinnedProtocolVersion: 20,
    helloTimeoutMs: 1_000,
    maxFrameBytes: 4_194_304,
    baselineTimeoutMs,
    geometry: { width: 120, height: 40 },
    queue: new BoundedFrameQueue({ maxPendingFrames: 2, maxPendingBytes: 1_048_576, sink }),
    budget,
    onFailure: (reason) => failures.push(reason),
    observationFactory: world.factory,
    drainTimer: timer,
  });
  return { observer, sink, world, timer, budget, failures };
}

async function overflowIntoBacklog(target: Subject): Promise<void> {
  const started = target.observer.start();
  target.world.latest().emit({ sequence: 1, full: true });
  await awaitWithDeadline(started, "session observer baseline");
  target.sink.buffered = 4_096;
  target.world.latest().emit({ sequence: 2, full: false });
  target.world.latest().emit({ sequence: 3, full: false });
  target.world.latest().emit({ sequence: 4, full: false });
  await Promise.resolve();
  assert.equal(target.observer.stats.overflowResets, 1, "the third diff overflowed the two-frame ceiling");
}

void test("one overflow yields exactly one re-baseline, full and marked overflow, for one budget unit", async () => {
  const target = subject();
  await overflowIntoBacklog(target);
  // The daemon keeps sending full frames while the leg is behind, and each one used to re-trip the
  // ceiling and re-observe again: the storm that spent the whole budget in 1.4 s under S5.
  for (let sequence = 5; sequence < 9; sequence += 1) {
    target.world.latest().emit({ sequence, full: true });
  }
  await Promise.resolve();
  assert.equal(target.world.observations.length, 1, "no re-observe storm into the backlog");
  assert.equal(target.budget.grantsInWindow, 0);
  target.timer.runNext();
  target.sink.buffered = 0;
  target.timer.runNext();
  // With low water at zero, "drained" means the backlog reached zero; the baseline then goes
  // out while the transport is empty and cannot re-trip the frame ceiling it overflowed.
  target.world.latest().emit({ sequence: 1, full: true });
  target.world.latest().emit({ sequence: 2, full: false });
  const secondEpoch = target.sink.frames.filter((frame) => frame.observationEpoch === 2);
  assert.equal(secondEpoch[0]?.full, true, "the overflow epoch opens on a full frame");
  assert.equal(secondEpoch[0]?.epochReason, "overflow");
  assert.equal(secondEpoch.length, 2, "the diff after the baseline is delivered, not overflowed again");
  assert.equal(target.world.observations.length, 2, "exactly one re-observe");
  assert.equal(target.budget.grantsInWindow, 1, "exactly one budget unit");
  assert.equal(target.observer.stats.overflowResets, 1);
  assert.equal(target.observer.stats.framesDroppedWhileDraining, 4, "frames during the wait are dropped");
  assert.deepEqual(target.failures, []);
  target.observer.close();
});

/** Two diffs into a backlog fill the two-frame ceiling, so the next baseline offered overflows. */
async function congestBehindBaseline(target: Subject): Promise<void> {
  const started = target.observer.start();
  target.world.latest().emit({ sequence: 1, full: true });
  await awaitWithDeadline(started, "session observer baseline");
  target.sink.buffered = 4_096;
  target.world.latest().emit({ sequence: 2, full: false });
  target.world.latest().emit({ sequence: 3, full: false });
}

/**
 * A re-observe whose own baseline overflows a congested leg, then a drain far longer than its
 * baseline deadline. The deadline runs on mocked timers, so the test steps it rather than waiting.
 */
async function reobserveThroughSlowDrain(
  context: TestContext,
  reobserve: (observer: SessionObserver) => Promise<void>,
): Promise<void> {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const target = subject(1_000);
  await congestBehindBaseline(target);
  const waiter = reobserve(target.observer).then(
    () => undefined,
    (error: unknown) => error,
  );
  target.world.latest().emit({ sequence: 1, full: true });
  await Promise.resolve();
  assert.equal(target.observer.stats.overflowResets, 1, "the re-observe's own baseline overflowed");
  context.mock.timers.tick(5_000);
  assert.deepEqual(target.failures, [], "a drain that outlasts the baseline deadline is not a failure");
  target.timer.runNext();
  target.sink.buffered = 0;
  target.timer.runNext();
  target.world.latest().emit({ sequence: 1, full: true });
  assert.ok(
    (await waiter) instanceof SessionObserverSupersededError,
    "the waiting caller is superseded by the overflow re-observe, as a second resize would be",
  );
  const overflowEpochs = target.sink.frames.filter((frame) => frame.full && frame.epochReason === "overflow");
  assert.equal(overflowEpochs.length, 1, "the drain ends in exactly one overflow epoch");
  context.mock.timers.tick(5_000);
  assert.deepEqual(target.failures, [], "the overflow epoch's own deadline was met by its baseline");
  target.observer.close();
}

void test("a resize whose baseline overflows survives a drain longer than its baseline deadline", async (context) => {
  await reobserveThroughSlowDrain(context, (observer) => observer.resize({ width: 200, height: 60 }));
});

void test("a refresh whose baseline overflows survives a drain longer than its baseline deadline", async (context) => {
  await reobserveThroughSlowDrain(context, (observer) => observer.refresh("resubscribe"));
});
