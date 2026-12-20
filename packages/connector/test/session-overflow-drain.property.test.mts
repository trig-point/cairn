import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { BoundedFrameQueue, ReobserveBudget, SessionObserver } from "../src/index.ts";
import { fakeObservations, recordingSink, type FakeObservation, type RecordedFrame } from "./support/fake-observation.mts";
import { ManualTimer } from "./support/manual-timer.mts";
import { awaitWithDeadline } from "./support/await-with-deadline.mts";

const MAX_PENDING_FRAMES = 3;
const MAX_PENDING_BYTES = 65_536;
const BASELINE_TIMEOUT_MS = 60_000;

type Command =
  | Readonly<{ kind: "frame"; full: boolean; byteLength: number }>
  | Readonly<{ kind: "burst"; frames: number }>
  | Readonly<{ kind: "backlog"; bytes: number }>
  | Readonly<{ kind: "tick" }>
  | Readonly<{ kind: "resize"; width: number }>
  | Readonly<{ kind: "deadline" }>;

const commandArbitrary: fc.Arbitrary<Command> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("frame" as const), full: fc.boolean(), byteLength: fc.integer({ min: 1, max: 512 }) }) },
  // Consecutive diffs cross the frame bound; single random frames rarely do.
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("burst" as const), frames: fc.integer({ min: 1, max: 6 }) }) },
  // Zero is weighted higher because it is the only value that ends a drain wait.
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("backlog" as const), bytes: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 4_096 }), fc.constant(MAX_PENDING_BYTES * 2)) }) },
  { weight: 3, arbitrary: fc.constant({ kind: "tick" as const }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("resize" as const), width: fc.integer({ min: 80, max: 200 }) }) },
  // Every pending baseline deadline elapses, which is what a slow drain does to a waiting re-observe.
  { weight: 1, arbitrary: fc.constant({ kind: "deadline" as const }) },
);

/**
 * An empty backlog admits any baseline, so the one the daemon just sent must open the drain's
 * epoch; with a backlog it may overflow again, starting a new wait.
 */
function assertDrainBaselineOpened(delivered: readonly RecordedFrame[], modelBacklog: number): void {
  if (modelBacklog !== 0) {
    return;
  }
  assert.equal(delivered.length, 1, "the drain re-observe's baseline was not delivered");
  assert.equal(delivered[0]?.full, true, "the drain re-observe opened on a diff");
  assert.equal(delivered[0]?.epochReason, "overflow", "the drain re-observe is not marked overflow");
}

/**
 * The link is always live here, so the only legitimate failure is a deadline that elapsed with a
 * baseline outstanding and no drain wait to account for it.
 */
function assertLegitimateFailure(kind: Command["kind"], drainArmed: boolean, failures: readonly string[]): void {
  assert.equal(kind, "deadline", `a ${kind} command failed the session: ${failures.join("; ")}`);
  assert.equal(drainArmed, false, `the session failed while a drain wait was armed: ${failures.join("; ")}`);
}

void test("an overflow re-observes only on a drain-poll tick that finds the backlog empty, one budget unit each", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  await fc.assert(
    fc.asyncProperty(fc.array(commandArbitrary, { minLength: 20, maxLength: 60 }), async (commands) => {
      const world = fakeObservations();
      const sink = recordingSink();
      const timer = new ManualTimer();
      const failures: string[] = [];
      const budget = new ReobserveBudget({ maxReobserves: 1_000, windowMs: 60_000, clock: () => 0 });
      const queue = new BoundedFrameQueue({ maxPendingFrames: MAX_PENDING_FRAMES, maxPendingBytes: MAX_PENDING_BYTES, sink });
      const observer = new SessionObserver({
        target: "w0P:p1",
        daemonSocketPath: "/unused",
        pinnedProtocolVersion: 20,
        helloTimeoutMs: 1_000,
        maxFrameBytes: 4_194_304,
        baselineTimeoutMs: BASELINE_TIMEOUT_MS,
        geometry: { width: 120, height: 40 },
        queue,
        budget,
        onFailure: (reason) => failures.push(reason),
        observationFactory: world.factory,
        drainTimer: timer,
      });
      try {
        const started = observer.start();
        world.latest().emit({ sequence: 0, full: true });
        await awaitWithDeadline(started, "property observer baseline");
        // The model's own record, never the observer's stats: what the backlog is, how many
        // re-observes each kind of command caused, and which observation a drain tick opened.
        let modelBacklog = 0;
        let resizes = 0;
        let drainReobserves = 0;
        let awaitingDrainBaseline: FakeObservation | undefined;
        let sequence = 1;
        for (const command of commands) {
          const observationsBefore = world.observations.length;
          const framesBefore = sink.frames.length;
          const failuresBefore = failures.length;
          const drainArmed = timer.countDelay(25) > 0;
          switch (command.kind) {
            case "frame": {
              const observation = world.latest();
              observation.emit({ sequence, full: command.full, bytes: Buffer.alloc(command.byteLength, 1) });
              sequence += 1;
              if (command.full && observation === awaitingDrainBaseline) {
                assertDrainBaselineOpened(sink.frames.slice(framesBefore), modelBacklog);
                awaitingDrainBaseline = undefined;
              }
              break;
            }
            case "burst":
              for (let frame = 0; frame < command.frames; frame += 1) {
                world.latest().emit({ sequence, full: false });
                sequence += 1;
              }
              break;
            case "backlog":
              modelBacklog = command.bytes;
              sink.buffered = command.bytes;
              break;
            case "tick":
              if (timer.countDelay(25) > 0) {
                timer.runDelay(25);
              }
              break;
            case "resize":
              resizes += 1;
              awaitingDrainBaseline = undefined;
              void observer.resize({ width: command.width, height: 40 }).catch(() => undefined);
              break;
            case "deadline":
              context.mock.timers.tick(BASELINE_TIMEOUT_MS + 1);
              break;
          }
          await Promise.resolve();
          const opened = world.observations.length - observationsBefore;
          if (command.kind === "tick" && opened > 0) {
            assert.equal(modelBacklog, 0, "a drain re-observe opened while the backlog was not empty");
            assert.equal(opened, 1, "one tick opens at most one re-observe");
            drainReobserves += 1;
            awaitingDrainBaseline = world.latest();
          } else if (command.kind === "resize") {
            assert.equal(opened, 1, "a resize re-observes exactly once");
          } else {
            assert.equal(opened, 0, `a ${command.kind} command opened a re-observe`);
          }
          assert.equal(budget.grantsInWindow, resizes + drainReobserves, "every re-observe spends exactly one budget unit");
          assert.ok(queue.pendingFrames <= MAX_PENDING_FRAMES, `pendingFrames ${queue.pendingFrames} is past its bound`);
          if (failures.length > failuresBefore) {
            assertLegitimateFailure(command.kind, drainArmed, failures);
            break;
          }
        }
      } finally {
        observer.close();
      }
    }),
    { numRuns: 500 },
  );
});
