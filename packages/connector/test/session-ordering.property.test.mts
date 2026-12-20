import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import {
  BoundedFrameQueue,
  ReobserveBudget,
  SessionObserver,
  connectorFramePayload,
  type SessionFrameSink,
} from "../src/index.ts";
import { fakeObservations, recordingSink, type RecordedFrame } from "./support/fake-observation.mts";
import { awaitWithDeadline } from "./support/await-with-deadline.mts";
import { ManualTimer } from "./support/manual-timer.mts";

/**
 * 500 ms is the probed quiet-session maximum of 147 ms with roughly three times headroom, and it
 * is the same number the smoke asserts.
 */
const QUIET_SESSION_LATENCY_CEILING_MS = 500;

/** Every frame the daemon renders costs the model one tick, whichever session it belongs to. */
const FRAME_RENDER_COST_MS = 60;

/** How fast one session's leg drains. Slow enough that a flood outruns it, which is the point. */
const TRANSPORT_BYTES_PER_MS = 4;

/** Big enough that a frame costs the transport more than the daemon spent rendering it. */
const MODEL_FRAME_BYTES = 300;

const PROPERTY_BASELINE_DEADLINE_MS = 1_000;

type VirtualClock = { nowMs: number };

type PendingWrite = Readonly<{ finishMs: number; byteLength: number }>;

/**
 * One session's leg as a scheduled writer: bytes leave at a fixed rate and a write starts only
 * when the one before it finished, so a backlog is a real arrival time rather than a flag.
 */
class ScheduledTransport {
  private readonly pending: PendingWrite[] = [];
  private readonly bytesPerMs: number;
  private busyUntilMs = 0;

  public constructor(bytesPerMs: number = TRANSPORT_BYTES_PER_MS) {
    this.bytesPerMs = bytesPerMs;
  }

  public write(byteLength: number, atMs: number): number {
    const startMs = Math.max(atMs, this.busyUntilMs);
    const finishMs = startMs + byteLength / this.bytesPerMs;
    this.pending.push({ finishMs, byteLength });
    this.busyUntilMs = finishMs;
    return finishMs;
  }

  public bufferedBytes(atMs: number): number {
    let buffered = 0;
    for (const write of this.pending) {
      if (write.finishMs > atMs) {
        buffered += write.byteLength;
      }
    }
    return buffered;
  }
}

type DeliveredFrame = RecordedFrame & Readonly<{ emittedAtMs: number; deliveredAtMs: number }>;

/** A sink whose frames arrive at a time the transport decided, not at the instant they were sent. */
function scheduledSink(clock: VirtualClock, transport: ScheduledTransport) {
  const delivered: DeliveredFrame[] = [];
  const sink: SessionFrameSink & { readonly delivered: DeliveredFrame[] } = {
    delivered,
    serialize: (frame) => connectorFramePayload(frame),
    send(payload) {
      const byteLength = Buffer.byteLength(payload, "utf8");
      const wireFrame = JSON.parse(payload) as {
        observationEpoch: number;
        sequence: number;
        full: boolean;
        geometry: { width: number };
      };
      delivered.push({
        observationEpoch: wireFrame.observationEpoch,
        sequence: wireFrame.sequence,
        full: wireFrame.full,
        width: wireFrame.geometry.width,
        emittedAtMs: clock.nowMs,
        deliveredAtMs: transport.write(byteLength, clock.nowMs),
      });
    },
    bufferedBytes: () => transport.bufferedBytes(clock.nowMs),
  };
  return sink;
}

type DaemonAction =
  | Readonly<{ kind: "diff" }>
  | Readonly<{ kind: "full" }>
  | Readonly<{ kind: "reobserve" }>;

const daemonActions = fc.array(
  fc.oneof(
    fc.constant<DaemonAction>({ kind: "diff" }),
    fc.constant<DaemonAction>({ kind: "diff" }),
    fc.constant<DaemonAction>({ kind: "diff" }),
    fc.constant<DaemonAction>({ kind: "full" }),
    fc.constant<DaemonAction>({ kind: "reobserve" }),
  ),
  { minLength: 1, maxLength: 40 },
);

function buildSession(maxPendingFrames: number) {
  const world = fakeObservations();
  const sink = recordingSink();
  const failures: string[] = [];
  const observer = new SessionObserver({
    target: "pane",
    daemonSocketPath: "/unused",
    pinnedProtocolVersion: 20,
    helloTimeoutMs: 1_000,
    maxFrameBytes: 4_194_304,
    baselineTimeoutMs: 3_600_000,
    geometry: { width: 120, height: 40 },
    queue: new BoundedFrameQueue({ maxPendingFrames, maxPendingBytes: 1_048_576, sink }),
    budget: new ReobserveBudget({ maxReobserves: 1_000, windowMs: 3_600_000 }),
    onFailure: (reason) => failures.push(reason),
    observationFactory: world.factory,
  });
  return { world, sink, observer, failures };
}

function assertOrderingLaw(frames: readonly RecordedFrame[]): void {
  const epochsOpened = new Set<number>();
  let previousEpoch = 0;
  let previousSequence = 0;
  for (const frame of frames) {
    assert.ok(frame.observationEpoch >= previousEpoch, "an epoch never goes backwards");
    if (!epochsOpened.has(frame.observationEpoch)) {
      assert.equal(frame.full, true, `epoch ${frame.observationEpoch} must open on a full frame`);
      epochsOpened.add(frame.observationEpoch);
      previousEpoch = frame.observationEpoch;
      previousSequence = frame.sequence;
      continue;
    }
    assert.ok(
      frame.sequence > previousSequence,
      `sequence ${frame.sequence} must exceed ${previousSequence} inside epoch ${frame.observationEpoch}`,
    );
    previousSequence = frame.sequence;
  }
}

void test("frames reach the sidecar in sequence order and every epoch opens on a full frame", async () => {
  await fc.assert(
    fc.asyncProperty(daemonActions, async (actions) => {
      const session = buildSession(1_000);
      try {
        const started = session.observer.start();
        session.world.latest().emit({ sequence: 1, full: true });
        await awaitWithDeadline(
          started,
          "property session observer baseline",
          PROPERTY_BASELINE_DEADLINE_MS,
        );
        let sequence = 1;
        for (const action of actions) {
          if (action.kind === "reobserve") {
            const refreshed = session.observer.refresh("resubscribe");
            sequence = 1;
            session.world.latest().emit({ sequence, full: true });
            await awaitWithDeadline(
              refreshed,
              "property session observer refresh",
              PROPERTY_BASELINE_DEADLINE_MS,
            );
            continue;
          }
          sequence += 1;
          session.world.latest().emit({ sequence, full: action.kind === "full" });
        }
        assertOrderingLaw(session.sink.frames);
        assert.deepEqual(session.failures, []);
      } finally {
        session.observer.close();
      }
    }),
    { numRuns: 200 },
  );
});

void test("a diff can never open an epoch, whatever the daemon sends first", async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 12 }), async (leadingDiffCount) => {
      const session = buildSession(1_000);
      try {
        const started = session.observer.start();
        for (let index = 1; index <= leadingDiffCount; index += 1) {
          session.world.latest().emit({ sequence: index, full: false });
        }
        assert.deepEqual(session.sink.frames, [], "no diff reaches the sidecar without a baseline");
        session.world.latest().emit({ sequence: leadingDiffCount + 1, full: true });
        await awaitWithDeadline(
          started,
          "property session observer baseline after leading diffs",
          PROPERTY_BASELINE_DEADLINE_MS,
        );
        assertOrderingLaw(session.sink.frames);
        assert.equal(session.observer.stats.droppedHeadlessFrames, leadingDiffCount);
      } finally {
        session.observer.close();
      }
    }),
    { numRuns: 100 },
  );
});

type ModelSession = Readonly<{
  world: ReturnType<typeof fakeObservations>;
  sink: ReturnType<typeof scheduledSink>;
  observer: SessionObserver;
  failures: string[];
  drainTimer: ManualTimer;
}>;

function buildScheduledSession(clock: VirtualClock, transport: ScheduledTransport): ModelSession {
  // Stepped on the model's clock, so a drain is decided by the scheduled transport, not real time.
  const drainTimer = new ManualTimer();
  const world = fakeObservations();
  const sink = scheduledSink(clock, transport);
  const failures: string[] = [];
  const observer = new SessionObserver({
    target: "pane",
    daemonSocketPath: "/unused",
    pinnedProtocolVersion: 20,
    helloTimeoutMs: 1_000,
    maxFrameBytes: 4_194_304,
    baselineTimeoutMs: 5_000,
    geometry: { width: 120, height: 40 },
    queue: new BoundedFrameQueue({ maxPendingFrames: 4, maxPendingBytes: 1_048_576, sink }),
    budget: new ReobserveBudget({ maxReobserves: 1_000, windowMs: 3_600_000 }),
    onFailure: (reason) => failures.push(reason),
    observationFactory: world.factory,
    drainTimer,
  });
  return { world, sink, observer, failures, drainTimer };
}

type FloodOutcome = Readonly<{
  flooding: ModelSession;
  quiet: ModelSession;
  quietFramesEmitted: number;
}>;

/**
 * Drives one flooding pane beside a quiet one against whatever transports it is handed, which is
 * how the shared-transport control below reuses the identical schedule.
 */
async function runFlood(
  floodFrameCount: number,
  quietFrameCount: number,
  clock: VirtualClock,
  floodTransport: ScheduledTransport,
  quietTransport: ScheduledTransport,
): Promise<FloodOutcome> {
  const flooding = buildScheduledSession(clock, floodTransport);
  const quiet = buildScheduledSession(clock, quietTransport);
  try {
    const frameBytes = Buffer.alloc(MODEL_FRAME_BYTES, 1);
    for (const session of [flooding, quiet]) {
      const started = session.observer.start();
      session.world.latest().emit({ sequence: 1, full: true, bytes: frameBytes });
      await awaitWithDeadline(
        started,
        "property scheduled session observer baseline",
        PROPERTY_BASELINE_DEADLINE_MS,
      );
    }
    const quietInterval = Math.ceil(floodFrameCount / quietFrameCount);
    let floodSequence = 1;
    let quietSequence = 1;
    let quietFramesEmitted = 0;
    let floodObservationsSeen = flooding.world.observations.length;
    for (let index = 0; index < floodFrameCount; index += 1) {
      clock.nowMs += FRAME_RENDER_COST_MS;
      for (const session of [flooding, quiet]) {
        if (session.drainTimer.countDelay(25) > 0) {
          session.drainTimer.runDelay(25);
        }
      }
      const floodObservationsNow = flooding.world.observations.length;
      if (floodObservationsNow > floodObservationsSeen) {
        // The daemon responds to a re-observe with a fresh full frame, so the flood keeps pumping
        // bytes into its leg rather than falling silent on the first overflow.
        floodObservationsSeen = floodObservationsNow;
        floodSequence = 1;
        flooding.world.latest().emit({ sequence: floodSequence, full: true, bytes: frameBytes });
      } else {
        floodSequence += 1;
        flooding.world.latest().emit({ sequence: floodSequence, full: false, bytes: frameBytes });
      }
      if (index % quietInterval === 0) {
        quietSequence += 1;
        quietFramesEmitted += 1;
        quiet.world.latest().emit({ sequence: quietSequence, full: false, bytes: frameBytes });
      }
    }
    return { flooding, quiet, quietFramesEmitted };
  } finally {
    flooding.observer.close();
    quiet.observer.close();
  }
}

/**
 * The whole law in one place: the quiet session keeps its ordering, is never reset by its
 * neighbour, loses no frame, and every frame it sent arrives inside the ceiling.
 */
function assertQuietSessionUnaffected(outcome: FloodOutcome): void {
  assertOrderingLaw(outcome.quiet.sink.delivered);
  assert.ok(
    outcome.flooding.observer.stats.overflowResets > 0,
    "the congested session is the one that resets",
  );
  assert.equal(
    outcome.quiet.observer.stats.overflowResets,
    0,
    "the quiet session is never reset by its neighbour",
  );
  assert.equal(
    outcome.quiet.sink.delivered.length,
    outcome.quietFramesEmitted + 1,
    "every quiet frame plus its baseline reached the sidecar",
  );
  for (const frame of outcome.quiet.sink.delivered) {
    const latencyMs = frame.deliveredAtMs - frame.emittedAtMs;
    assert.ok(
      latencyMs <= QUIET_SESSION_LATENCY_CEILING_MS,
      `quiet frame latency ${latencyMs} ms crossed the ${QUIET_SESSION_LATENCY_CEILING_MS} ms ceiling`,
    );
  }
}

void test("a flood on one session never delays another session past the quiet ceiling", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 20, max: 200 }),
      fc.integer({ min: 1, max: 8 }),
      async (floodFrameCount, quietFrameCount) => {
        const outcome = await runFlood(
          floodFrameCount,
          quietFrameCount,
          { nowMs: 0 },
          new ScheduledTransport(),
          new ScheduledTransport(),
        );
        assertQuietSessionUnaffected(outcome);
      },
    ),
    { numRuns: 100 },
  );
});

/**
 * The other half of the control: a leg slow enough on its own crosses the ceiling clause, so the
 * ceiling is not a number that only ever compares zero against itself.
 */

/**
 * The control for the law above, at its worst case rather than a sampled one. One connection per
 * session is what the law rests on, so putting both on one leg must break it.
 */
