import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import fc from "fast-check";
import { runLaneBenchmark, type LaneBenchmarkSession } from "../src/lane-benchmark/benchmark.ts";
import { managedLaneProfile, readLaneBenchmarkBuildResult, validateLaneCalibration, type BenchmarkAttempt, type BenchmarkRuntime } from "../src/lane-benchmark/evidence.ts";

const identity = { nodeId: "bench-node", fingerprint: "runtime-hardware" };
const commit = "a".repeat(40);
const runtime = (kind: BenchmarkRuntime["kind"]): BenchmarkRuntime =>
  ({ kind, version: "1.0", route: "direct", model: "test-model", standIn: false });
const preflight = [runtime("claude"), runtime("codex")];
const sample = { freeBytes: 1024 ** 3, load: 1, swapBytes: 0 };
type BuildBehavior = (attempt: BenchmarkAttempt) => void;

async function run(ceiling: number, options: {
  failAt?: number; unresolved?: boolean; onStart?: BuildBehavior; signal?: AbortSignal;
  separate?: boolean; reuseWorkspace?: boolean; malformedBuild?: boolean; onContinue?: (level: number) => void;
  readSample?: () => Promise<typeof sample>;
} = {}) {
  let time = 1000;
  let activeLevel = 0;
  let buildSlot = 0;
  let removed = false;
  let builds = 0;
  let continuations = 0;
  const dispatches = new Map<string, number>();
  const session: LaneBenchmarkSession = {
    preflight: () => Promise.resolve(preflight),
    start: attempt => {
      dispatches.set(attempt.id, time);
      options.onStart?.(attempt);
      return Promise.resolve({ paneId: attempt.id, sessionId: attempt.kind + attempt.id, runtime: runtime(attempt.kind) });
    },
    build: (attempt, lane, revision) => {
      builds += 1;
      if (options.malformedBuild) return Promise.resolve(null as never);
      const start = options.separate ? ++buildSlot * 2 : 0;
      return Promise.resolve({
        attemptId: attempt.id, sessionId: lane.sessionId, workspace: attempt.workspace, commit: revision,
        startedAt: time + start, endedAt: time + start + 1, outputHash: "f".repeat(64),
        exitCode: activeLevel === options.failAt ? 1 : 0, timedOut: false,
      });
    },
    continue: () => { options.onContinue?.(activeLevel); continuations += 1; time += 30; return Promise.resolve(true); },
    reconcile: attempt => Promise.resolve({
      attemptId: attempt.id, name: attempt.name, requestId: attempt.requestId, paneId: attempt.id, dispatchedAt: dispatches.get(attempt.id) ?? null,
      dispatchSettled: true, sessionGone: true, paneGone: !options.unresolved, buildGone: true,
    }),
    fingerprint: () => Promise.resolve(identity.fingerprint),
  };
  const evidence = await runLaneBenchmark({ ...identity, runId: "run", commit, ceiling, signal: options.signal ?? new AbortController().signal }, {
    now: () => time += 30, cpuCount: 4, sample: options.readSample ?? (() => Promise.resolve(sample)), session,
    workspaces: {
      prepare: level => { activeLevel = level; return Promise.resolve(Array.from({ length: level }, (_, slot) => `level-${options.reuseWorkspace ? 1 : level}-copy-${slot}`)); },
      remove: () => { removed = true; return Promise.resolve(true); },
    },
  });
  return { evidence, removed, builds, continuations };
}

void test("solo control verifies both providers before reporting capacity", async () => {
  const { evidence } = await run(1);
  assert.deepEqual(evidence.levels[0]?.repeats.map(repeat => repeat.copies[0]?.lane?.runtime.kind), ["claude", "codex"]);
  assert.deepEqual(validateLaneCalibration(evidence, identity), { maxVerifiedLanes: 1, stop: "sampled-ceiling" });
});

void test("only consecutive complete and overlapping levels qualify", async () => {
  const { evidence } = await run(3);
  assert.equal(validateLaneCalibration(evidence, identity)?.maxVerifiedLanes, 3);
  const duplicatedPane = structuredClone(evidence);
  const [first, second] = duplicatedPane.levels[1]!.repeats[0]!.copies;
  second!.lane = { ...second!.lane!, paneId: first!.lane!.paneId };
  second!.cleanup = { ...second!.cleanup!, paneId: first!.lane!.paneId };
  assert.equal(validateLaneCalibration(duplicatedPane, identity), null);
  const beforePeerDispatch = structuredClone(evidence);
  const [lead, peer] = beforePeerDispatch.levels[1]!.repeats[0]!.copies;
  const lateStart = lead!.build!.startedAt + 1;
  lead!.build = { ...lead!.build!, endedAt: lateStart + 2 };
  peer!.build = { ...peer!.build!, startedAt: lateStart, endedAt: lateStart + 2 };
  peer!.cleanup = { ...peer!.cleanup!, dispatchedAt: lateStart };
  assert.equal(validateLaneCalibration(beforePeerDispatch, identity), null);
  const earlyRepeat = beforePeerDispatch.levels[1]!.repeats[0]!;
  earlyRepeat.samples.push({ ...sample, at: earlyRepeat.endedAt, freeBytes: 0 });
  delete peer!.build;
  beforePeerDispatch.levels.splice(2);
  beforePeerDispatch.levels[1]!.repeats.splice(1);
  assert.equal(validateLaneCalibration(beforePeerDispatch, identity), null);
  const nonoverlapping = structuredClone(evidence);
  const [earlier, later] = nonoverlapping.levels[1]!.repeats[0]!.copies;
  later!.build = { ...later!.build!, startedAt: earlier!.build!.endedAt, endedAt: earlier!.build!.endedAt + 1 };
  assert.equal(validateLaneCalibration(nonoverlapping, identity), null);
  const unsafeRepeat = nonoverlapping.levels[1]!.repeats[0]!;
  unsafeRepeat.samples.push({ ...sample, at: unsafeRepeat.endedAt, freeBytes: 0 });
  nonoverlapping.levels.splice(2);
  nonoverlapping.levels[1]!.repeats.splice(1);
  assert.equal(validateLaneCalibration(nonoverlapping, identity), null);
  evidence.levels.splice(1, 1);
  assert.equal(validateLaneCalibration(evidence, identity), null);
  assert.equal(validateLaneCalibration((await run(2, { separate: true })).evidence, identity), null);
  assert.match((await run(2, { reuseWorkspace: true })).evidence.errors.join("\n"), /Incomplete isolated workspaces/u);
});

void test("a fully dispatched unsafe next level with verified cleanup preserves the lower cap", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async context => {
  const { evidence } = await run(3, { failAt: 2 });
  assert.deepEqual(validateLaneCalibration(evidence, identity), { maxVerifiedLanes: 1, stop: "witnessed-unsafe" });
  const attempt = evidence.levels[1]!.repeats[0]!.copies[1]!;
  attempt.cleanup = { ...attempt.cleanup!, dispatchedAt: null };
  assert.equal(validateLaneCalibration(evidence, identity), null);
  attempt.cleanup = { ...attempt.cleanup, dispatchedAt: evidence.levels[1]!.repeats[0]!.endedAt };
  delete attempt.build;
  assert.equal(validateLaneCalibration(evidence, identity), null);

  context.mock.timers.enable({ apis: ["setInterval"] });
  const samplingStarted = Promise.withResolvers<void>();
  const reading = Promise.withResolvers<typeof sample>();
  let reads = 0;
  let advanced = false;
  const pending = run(2, {
    onContinue(level) {
      if (level === 2 && !advanced) { advanced = true; context.mock.timers.tick(managedLaneProfile.sampleMs); }
    },
    readSample() {
      if (++reads !== 4) return Promise.resolve(sample);
      samplingStarted.resolve();
      return reading.promise;
    },
  });
  await samplingStarted.promise;
  await nextTurn();
  reading.resolve({ ...sample, freeBytes: 0 });
  assert.deepEqual(validateLaneCalibration((await pending).evidence, identity), { maxVerifiedLanes: 1, stop: "witnessed-unsafe" });
});

void test("interrupting dispatch still reconciles the attempt and prevents publication", async () => {
  const interruption = new AbortController();
  const { evidence, removed, builds, continuations } = await run(2, { signal: interruption.signal, onStart: () => interruption.abort() });
  assert.equal(evidence.interrupted, true);
  assert.equal(builds + continuations, 0);
  assert.equal(evidence.levels.length, 1);
  assert.equal(evidence.levels[0]?.repeats[0]?.copies[0]?.cleanup?.paneGone, true);
  assert.equal(removed, true);
  assert.equal(validateLaneCalibration(evidence, identity), null);
  const complete = (await run(1)).evidence;
  complete.interrupted = true;
  assert.equal(validateLaneCalibration(complete, identity), null);
});

void test("an unresolved pane stops ascent and leaves its workspace intact", async () => {
  const { evidence, removed } = await run(2, { unresolved: true });
  assert.match(evidence.errors.join("\n"), /Cleanup .* pane still unresolved/u);
  assert.equal(evidence.levels[0]?.repeats.length, 1);
  assert.equal(removed, false);
  assert.equal(validateLaneCalibration(evidence, identity), null);
  const complete = (await run(1)).evidence;
  const copy = complete.levels[0]!.repeats[0]!.copies[0]!;
  copy.cleanup = { ...copy.cleanup!, buildGone: false };
  assert.equal(validateLaneCalibration(complete, identity), null);
});

void test("a malformed build receipt cannot skip lane cleanup", async () => {
  const result = { itemId: "tool", revision: 1, recordedAt: null, text: "CAIRN_MANAGED_BUILD null", clip: { clipped: false as const }, abandoned: false };
  const command = "node lane-benchmark/build.js attempt session " + commit;
  const tool = { ...result, kind: "tool" as const, toolName: "shell", inputSummary: command };
  assert.throws(() => readLaneBenchmarkBuildResult(tool, command), /Malformed benchmark build tool receipt/u);
  assert.throws(() => readLaneBenchmarkBuildResult({ ...result, kind: "agent" }, command), /Expected completed benchmark build tool output/u);
  assert.throws(() => readLaneBenchmarkBuildResult({ ...tool, toolName: "Read" }, command), /Expected completed benchmark build tool output/u);
  assert.throws(() => readLaneBenchmarkBuildResult({ ...tool, inputSummary: "echo something" }, command), /Expected completed benchmark build tool output/u);
  const longCommand = command.replace("lane-benchmark/", "wrapper".repeat(30) + "/lane-benchmark/");
  const spacedCommand = command.replace("lane-benchmark/build.js", '"wrapper  path/lane-benchmark/build.js"');
  for (const unsupported of [longCommand, spacedCommand]) {
    assert.throws(() => readLaneBenchmarkBuildResult({ ...tool, inputSummary: unsupported.replace(/ +/gu, " ") }, unsupported),
      /Expected completed benchmark build tool output/u);
  }
  const { evidence, removed } = await run(1, { malformedBuild: true });
  assert.match(evidence.errors.join("\n"), /Build tool receipt does not match the lane/u);
  assert.equal(evidence.levels[0]?.repeats[0]?.copies[0]?.cleanup?.paneGone, true);
  assert.equal(removed, true);
  assert.equal(validateLaneCalibration(evidence, identity), null);
  const receipt = (await run(1)).evidence.levels[0]!.repeats[0]!.copies[0]!.build!;
  assert.deepEqual(readLaneBenchmarkBuildResult({ ...tool, text: "CAIRN_MANAGED_BUILD " + JSON.stringify(receipt) }, command), receipt);
});

void test("the selected cap agrees with a model of the passing prefix", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 5 }), async outcomes => {
    const firstFailure = outcomes.indexOf(false);
    const expected = firstFailure === -1 ? outcomes.length : firstFailure;
    const { evidence } = await run(outcomes.length, firstFailure < 0 ? {} : { failAt: firstFailure + 1 });
    assert.equal(validateLaneCalibration(evidence, identity)?.maxVerifiedLanes ?? 0, expected);
  }));
});
