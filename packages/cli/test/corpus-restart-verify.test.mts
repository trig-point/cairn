import assert from "node:assert/strict";
import test from "node:test";
import { runCorpusRestart } from "../src/corpus-restart-run.ts";
import { FakeMux, PASSED, SteppedClock, fakeRun, replaced, slowCapture, execute, never, publicationWith, settle } from "./support/corpus-restart-fakes.mts";

const READY = { state: "READY", live: true, pid: 910 } as const;

void test("R7 canary outcomes: a wrong build and a failed cleanup are exit 1, an unavailable service is exit 3, a clean pass is exit 0 (red: each result ignored)", async () => {
  const outcomes = [{ ...PASSED, passed: false, outcome: "identity" as const, bundle: "server-other-20261020T100000000Z.mjs" }, { ...PASSED, passed: false, cleanup: "failed" as const },
    { ...PASSED, passed: false, bundle: null, id: null, outcome: "unavailable" as const }];
  for (const [index, canary] of outcomes.entries()) {
    const mux = new FakeMux(1); mux.onRestart = settle(READY);
    const { receipt } = await execute(mux, { canary: () => Promise.resolve(canary) });
    assert.equal(receipt.exitCode, index === 2 ? 3 : 1); assert.equal(receipt.failedStage, ["canary", "canary", "canary-unavailable"][index]);
    assert.equal(receipt.canary.passed, false); assert.equal(receipt.canary.bundle, canary.bundle); assert.equal(receipt.canary.cleanup, canary.cleanup);
  }
  const mux = new FakeMux(1); mux.onRestart = settle(READY);
  const { receipt } = await execute(mux);
  assert.equal(receipt.exitCode, 0); assert.equal(receipt.message, "Corpus server restarted. New sessions use the new build."); assert.equal(receipt.existingSessionsVerified, true);
});

void test("R7 zero owners say no mux-managed owners and still need a passing canary (red: a failed canary is never exit 0)", async () => {
  const empty = (await execute(new FakeMux(0))).receipt;
  assert.equal(empty.exitCode, 0); assert.equal(empty.message, "no mux-managed owners"); assert.equal(empty.existingSessionsVerified, false);
  assert.notEqual((await execute(new FakeMux(0), { canary: () => Promise.resolve({ ...PASSED, passed: false, outcome: "unavailable" as const }) })).receipt.exitCode, 0);
});

void test("R3 the canary starts only while nothing has refused the run (red: it ran after a retirement failure, a changed daemon and a lost lock)", async () => {
  let starts = 0;
  const canary = () => { starts++; return Promise.resolve(PASSED); };
  const stuck = new FakeMux(1); stuck.onRestart = () => undefined;
  await execute(stuck, { canary });
  const swapped = new FakeMux(1); swapped.onRestart = owner => { replaced(owner); swapped.daemon = { pid: 4243, generation: "daemon_b" }; };
  await execute(swapped, { canary });
  assert.equal(starts, 0);
  await execute(new FakeMux(1), { canary }); assert.equal(starts, 1);
  const losing = new FakeMux(1); let held = true;
  losing.onRestart = owner => { replaced(owner); held = false; };
  const lost = (await execute(losing, { canary, publication: publicationWith(() => slowCapture(), () => held) })).receipt;
  assert.equal(starts, 1); assert.equal(lost.exitCode, 4);
});

void test("R7 a hung canary is its own deadline failure and a throwing one a canary failure, never a publication change (red: both were exit 4 or lost the receipt)", async () => {
  const hung = new FakeMux(1); const clock = new SteppedClock();
  const abandoned = await clock.run(runCorpusRestart(fakeRun(hung, clock, { timeoutMilliseconds: 360_000, canary: never })));
  assert.equal(abandoned.exitCode, 1); assert.equal(abandoned.failedStage, "deadline-canary"); assert.equal(abandoned.publication?.unchanged, true);
  assert.equal(abandoned.failures.some(failure => failure.exitCode === 4), false); assert.ok(clock.now() <= 360_000, `took ${clock.now()}`);
  const thrown = new FakeMux(1);
  const { receipt } = await execute(thrown, { canary: () => Promise.reject(new Error("shim exited")) });
  assert.equal(receipt.exitCode, 1); assert.equal(receipt.failedStage, "canary"); assert.deepEqual(receipt.retired, [thrown.owners[0]!.id]);
  const sync = new FakeMux(1);
  assert.equal((await execute(sync, { canary: () => { throw new Error("canary could not start"); } })).receipt.failedStage, "canary");
});

void test("R5 the final census is bounded and leaves the last publication read its time (red: a hung final census spent the run's whole remainder)", async () => {
  const mux = new FakeMux(1); const clock = new SteppedClock();
  const receipt = await clock.run(runCorpusRestart(fakeRun(mux, clock, { timeoutMilliseconds: 360_000, canary: () => { mux.hangSnapshot = true; return Promise.resolve(PASSED); } })));
  assert.equal(receipt.failedStage, "deadline-census"); assert.equal(receipt.publication?.unchanged, true); assert.ok(clock.now() <= 360_000, `took ${clock.now()}`);
});

void test("R6 the final census decides every classification, so a reading that no longer holds never reaches the receipt (red: the earlier ready, exited, readiness failure or retired entry stays)", async () => {
  const vanishing = new FakeMux(1);
  vanishing.onRestart = owner => { replaced(owner); vanishing.admit(owner, "-r1"); };
  const vanished = (await execute(vanishing, { canary: () => { vanishing.owners.splice(1, 1); return Promise.resolve(PASSED); } })).receipt;
  assert.deepEqual(vanished.ready, []); assert.deepEqual(vanished.awaitingDemand, [vanishing.owners[0]!.id]);
  const late = new FakeMux(1); const original = late.owners[0]!;
  late.onRestart = owner => { late.owners.splice(late.owners.indexOf(owner), 1); };
  const appeared = (await execute(late, { canary: () => { late.owners.push({ ...original, generation: "owner_new", ...READY }); return Promise.resolve(PASSED); } })).receipt;
  assert.deepEqual(appeared.exited, []); assert.deepEqual(appeared.ready, [original.id]); assert.equal(appeared.exitCode, 0);
  const stalled = new FakeMux(1); stalled.onRestart = settle({ state: "MATERIALIZING", live: true, pid: 913 });
  const recovered = (await execute(stalled, { canary: () => { stalled.owners[0]!.state = "READY"; return Promise.resolve(PASSED); } })).receipt;
  assert.equal(recovered.exitCode, 0); assert.deepEqual(recovered.failures, []); assert.deepEqual(recovered.readinessIncomplete, []);
  const back = new FakeMux(1); const oldGeneration = back.owners[0]!.generation;
  const returned = (await execute(back, { canary: () => { back.owners[0]!.generation = oldGeneration; return Promise.resolve(PASSED); } })).receipt;
  assert.equal(returned.failedStage, "retirement"); assert.deepEqual(returned.retired, []);
  const bystander = new FakeMux(1);
  const { receipt } = await execute(bystander, { canary: () => { bystander.admit(bystander.owners[0]!, "-r1", { state: "CACHE_ONLY", live: false, pid: 0, args: ["/other/server.mjs"] }); return Promise.resolve(PASSED); } });
  assert.deepEqual(receipt.newAdmissions, [`${bystander.owners[0]!.id}-r1`]);
});

void test("R6 an owner the run never restarted is left as it was by the final census (red: it was re-filed as unretired and failed retirement)", async () => {
  const mux = new FakeMux(2); mux.onRestart = never;
  const { receipt } = await execute(mux);
  assert.deepEqual(receipt.failures.map(failure => failure.stage), ["restart-unsettled"]);
  assert.deepEqual(receipt.retired, []); assert.deepEqual(receipt.outcomeUnknown, [mux.owners[0]!.id]); assert.deepEqual(receipt.notAttempted, [mux.owners[1]!.id]);
  assert.equal(receipt.selected[1]?.replacement, null);
});

const stages = (receipt: { failures: readonly { stage: string }[] }): string[] => receipt.failures.map(failure => failure.stage);

void test("R6 a refused selection leaves the daemon's owners alone: the final census does not file them as new admissions (red: every pre-existing owner was listed as new)", async () => {
  const mux = new FakeMux(2); mux.owners[1]!.args = ["/other/server.mjs"];
  const { receipt } = await execute(mux);
  assert.equal(mux.restarts.length, 0); assert.equal(mux.snapshotStarts, 1); assert.deepEqual(stages(receipt), ["selection"]); assert.deepEqual(receipt.newAdmissions, []); assert.equal(receipt.exitCode, 1);
});
