import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_CONNECTOR_SESSION_MAX_PENDING_BYTES,
  DEFAULT_CONNECTOR_SESSION_MAX_PENDING_FRAMES,
} from "@cairn/contract/config";
import {
  BoundedFrameQueue,
  ReobserveBudget,
  SessionObserver,
  SessionObserverFailedError,
} from "../src/index.ts";
import { fakeObservations, recordingSink, type RecordingSink } from "./support/fake-observation.mts";
import { ManualTimer } from "./support/manual-timer.mts";
import { awaitWithDeadline } from "./support/await-with-deadline.mts";

type Harness = Readonly<{
  observer: SessionObserver;
  sink: RecordingSink;
  world: ReturnType<typeof fakeObservations>;
  failures: string[];
  diagnostics: string[];
  leaked: string[];
}>;

function harness(
  overrides: Partial<{
    maxPendingFrames: number;
    maxPendingBytes: number;
    reobserveBudget: number;
    baselineTimeoutMs: number;
    onFailure: (reason: string) => void;
    onDiagnostic: (message: string) => void;
    onLeaked: (label: string, reason: string) => void;
    drainTimer: ManualTimer;
  }> = {},
): Harness {
  const world = fakeObservations();
  const sink = recordingSink();
  const failures: string[] = [];
  const diagnostics: string[] = [];
  const leaked: string[] = [];
  const observer = new SessionObserver({
    target: "w0P:p1",
    daemonSocketPath: "/unused",
    pinnedProtocolVersion: 20,
    helloTimeoutMs: 1_000,
    maxFrameBytes: 4_194_304,
    baselineTimeoutMs: overrides.baselineTimeoutMs ?? 10_000,
    geometry: { width: 120, height: 40 },
    queue: new BoundedFrameQueue({
      maxPendingFrames: overrides.maxPendingFrames ?? DEFAULT_CONNECTOR_SESSION_MAX_PENDING_FRAMES,
      maxPendingBytes: overrides.maxPendingBytes ?? DEFAULT_CONNECTOR_SESSION_MAX_PENDING_BYTES,
      sink,
    }),
    budget: new ReobserveBudget({
      maxReobserves: overrides.reobserveBudget ?? 8,
      windowMs: 60_000,
    }),
    onFailure: overrides.onFailure ?? ((reason) => failures.push(reason)),
    onDiagnostic: overrides.onDiagnostic ?? ((message) => diagnostics.push(message)),
    onLeaked: overrides.onLeaked ?? ((label, reason) => leaked.push(`${label}: ${reason}`)),
    observationFactory: world.factory,
    ...(overrides.drainTimer === undefined ? {} : { drainTimer: overrides.drainTimer }),
  });
  return { observer, sink, world, failures, diagnostics, leaked };
}

async function startWithBaseline(subject: Harness): Promise<void> {
  const started = subject.observer.start();
  subject.world.latest().emit({ sequence: 1, full: true });
  await awaitWithDeadline(started, "session observer baseline", 1_000);
}

void test("a 120 by 40 full-screen redraw burst stays below the observer transport bound", async () => {
  const subject = harness();
  await startWithBaseline(subject);
  const redrawBytes = Buffer.alloc(120 * 40 * 4, 0x61);
  for (let sequence = 2; sequence <= 24; sequence += 1) {
    subject.world.latest().emit({
      sequence,
      full: false,
      bytes: redrawBytes,
    });
  }

  assert.deepEqual(subject.failures, []);
  assert.equal(subject.observer.stats.overflowResets, 0);
  assert.equal(subject.sink.frames.at(-1)?.sequence, 24);
  subject.observer.close();
});

void test("a resize re-observes at the new geometry in a greater epoch whose first frame is full", async () => {
  const subject = harness();
  await startWithBaseline(subject);
  subject.world.latest().emit({ sequence: 2, full: false });
  const resized = subject.observer.resize({ width: 200, height: 60 });
  subject.world.latest().emit({ sequence: 1, full: true });
  await awaitWithDeadline(resized, "resized session observer baseline", 1_000);
  assert.deepEqual(subject.world.latest().geometry, { width: 200, height: 60 });
  const afterResize = subject.sink.frames.filter((frame) => frame.observationEpoch === 2);
  assert.equal(afterResize.length, 1);
  assert.equal(afterResize[0]?.full, true);
  assert.equal(afterResize[0]?.width, 200);
  assert.equal(subject.observer.stats.observationEpoch, 2);
  subject.observer.close();
});

void test("a baseline that never arrives fails loudly inside its bound", async () => {
  const subject = harness({ baselineTimeoutMs: 20 });
  await awaitWithDeadline(
    assert.rejects(() => subject.observer.start(), SessionObserverFailedError),
    "missing session observer baseline rejection",
    1_000,
  );
  assert.equal(subject.failures.length, 1);
  assert.match(subject.failures[0] ?? "", /no full frame for w0P:p1 within 20 ms/u);
});

void test("an exhausted re-observe budget fails loudly rather than re-observing forever", async () => {
  const subject = harness({ reobserveBudget: 1 });
  await startWithBaseline(subject);
  const first = subject.observer.refresh("resubscribe");
  subject.world.latest().emit({ sequence: 1, full: true });
  await awaitWithDeadline(first, "first session observer refresh", 1_000);
  await awaitWithDeadline(
    assert.rejects(
      () => subject.observer.refresh("resubscribe"),
      SessionObserverFailedError,
    ),
    "exhausted session observer refresh rejection",
    1_000,
  );
  assert.equal(subject.failures.length, 1);
  assert.match(subject.failures[0] ?? "", /re-observe budget of 1 per 60000 ms is exhausted/u);
});

void test("an observation the daemon drops fails loudly rather than going quiet", async () => {
  const subject = harness();
  await startWithBaseline(subject);
  subject.world.latest().drop("daemon observation socket closed");
  assert.equal(subject.failures.length, 1);
  assert.match(subject.failures[0] ?? "", /observation of w0P:p1 closed/u);
});

void test("a frame from an abandoned observation is rejected, never mixed into the new epoch", async () => {
  const subject = harness();
  await startWithBaseline(subject);
  const stale = subject.world.latest();
  const resized = subject.observer.resize({ width: 80, height: 24 });
  subject.world.latest().emit({ sequence: 1, full: true });
  await awaitWithDeadline(resized, "abandoned observation replacement baseline", 1_000);
  stale.emit({ sequence: 9, full: false });
  assert.equal(
    subject.sink.frames.some((frame) => frame.sequence === 9),
    false,
    "the abandoned observation's frame never reaches the sink",
  );
  subject.observer.close();
});

void test("a re-observe is not mistaken for a dropped leg when the old observation closes", async () => {
  const subject = harness();
  await startWithBaseline(subject);
  const resized = subject.observer.resize({ width: 200, height: 60 });
  subject.world.latest().emit({ sequence: 1, full: true });
  await awaitWithDeadline(resized, "re-observe replacement baseline", 1_000);
  assert.deepEqual(subject.failures, [], "closing the abandoned observation is not a failure");
  assert.equal(subject.world.observations[0]?.closed, true, "the old observation is closed");
  subject.observer.close();
});
