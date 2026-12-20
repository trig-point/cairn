import assert from "node:assert/strict";
import test from "node:test";
import { AtomicOpenError } from "../src/windows-atomic-client.ts";
import { decodeBudgetPayload } from "../src/windows-atomic-frame.ts";
import { openAtomicSessionWith, type AtomicOpenOptions, type AtomicOpenSeams } from "../src/windows-atomic-transport.ts";
import { FakeGuardian } from "./support/fake-atomic-guardian.mts";
import { HOST_SERVICE_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

const RUN = "00000000-0000-4000-8000-000000000001";
const BUDGET = { runMs: 60_000, callerRemainingMs: 60_000, graceMs: 10_000 };
const bounded = { timeout: HOST_SERVICE_TEST_HANG_CEILING_MS };

/** Seams that record every asset check and spawn, read the clock from `ticks` in order, and hand back `guardian`. */
function counted(guardian: FakeGuardian, ticks: number[]) {
  const record = { executables: 0, spawns: 0 };
  const seams: AtomicOpenSeams = {
    executable: () => { record.executables += 1; return Promise.resolve("C:\\guardian.exe"); },
    spawn: () => { record.spawns += 1; return guardian; },
    now: () => ticks.shift() ?? assert.fail("the opener read the clock more often than expected"),
  };
  return { record, seams };
}

const refusal = (options: AtomicOpenOptions, seams: AtomicOpenSeams): Promise<unknown> =>
  openAtomicSessionWith(options, seams).then(() => assert.fail("opened"), (error: unknown) => error);

const REFUSED: readonly (readonly [string, AtomicOpenOptions])[] = [
  ["a caller budget already spent", { runId: RUN, budget: BUDGET, source: "exit 0", openOrigin: 1_000 - 60_000 }],
  ["a run budget over 2 h", { runId: RUN, budget: { ...BUDGET, runMs: 7_200_001 }, source: "exit 0", openOrigin: 1_000 }],
  ["a grace over 10 s", { runId: RUN, budget: { ...BUDGET, graceMs: 10_001 }, source: "exit 0", openOrigin: 1_000 }],
  ["a fractional caller budget", { runId: RUN, budget: { ...BUDGET, callerRemainingMs: 1.5 }, source: "exit 0", openOrigin: 1_000 }],
];

for (const [name, options] of REFUSED) {
  void test(`${name} is refused as bounds before the asset is checked or any process starts`, bounded, async () => {
    const { record, seams } = counted(new FakeGuardian({ runId: RUN }), [1_000]);
    const error = await refusal(options, seams);
    assert.ok(error instanceof AtomicOpenError);
    assert.equal(error.reason, "bounds");
    assert.deepEqual(record, { executables: 0, spawns: 0 });
  });
}

void test("an asset that fails its check starts no process", bounded, async () => {
  const { record, seams } = counted(new FakeGuardian({ runId: RUN }), [1_000, 1_000]);
  const broken: AtomicOpenSeams = { ...seams, executable: () => Promise.reject(new Error("Windows atomic executable digest mismatch")) };
  const error = await refusal({ runId: RUN, budget: BUDGET, source: "exit 0" }, broken);
  assert.ok(error instanceof Error && /digest mismatch/u.test(error.message));
  assert.equal(record.spawns, 0);
});

void test("a budget spent while the asset is checked and the guardian spawns is refused and the guardian ended", bounded, async () => {
  const guardian = new FakeGuardian({ runId: RUN });
  const { record, seams } = counted(guardian, [1_000, 1_000 + 60_000]);
  const error = await refusal({ runId: RUN, budget: BUDGET, source: "exit 0", openOrigin: 1_000 }, seams);
  assert.ok(error instanceof AtomicOpenError);
  assert.equal(error.reason, "bounds");
  assert.equal(record.spawns, 1);
  assert.deepEqual(guardian.killed, ["killed"]);
  assert.equal(guardian.bootstrapped, false);
});

void test("the caller is charged from its origin to the spawn, and the session's clock starts at that same sample", bounded, async () => {
  const guardian = new FakeGuardian({ runId: RUN });
  guardian.clock = 1_401;
  const { seams } = counted(guardian, [1_000, 1_400]);
  const session = await openAtomicSessionWith({ runId: RUN, budget: BUDGET, source: "exit 0", openOrigin: 1_000 }, seams);
  const sent = guardian.sent.find((frame) => frame.kind === "budget");
  assert.ok(sent !== undefined);
  // 400 ms charged by the opener, then 1 ms between the shared sample and the transfer.
  assert.equal(decodeBudgetPayload(sent.payload).callerRemaining, 59_599);
  guardian.endStreams();
  guardian.finish(0);
  guardian.exit(0);
  guardian.present.clear();
  await session.close();
});

void test("a raw performance.now() origin is floored, not refused", bounded, async () => {
  // The same millisecond, floored: below the raw origin unless the opener floors it too.
  const raw = Math.floor(performance.now()) + 0.5;
  const tick = Math.floor(raw);
  const guardian = new FakeGuardian({ runId: RUN });
  guardian.clock = tick;
  const { seams } = counted(guardian, [tick, tick]);
  const session = await openAtomicSessionWith({ runId: RUN, budget: BUDGET, source: "exit 0", openOrigin: raw }, seams);
  guardian.endStreams();
  guardian.finish(0);
  guardian.exit(0);
  guardian.present.clear();
  await session.close();
});