import assert from "node:assert/strict";
import test from "node:test";
import { FakeMux, PUBLICATION, SteppedClock, fakeRun, replaced, slowCapture, execute, never, publicationWith, settle } from "./support/corpus-restart-fakes.mts";


void test("R3 every selected owner is restarted once and a CACHE_ONLY replacement waits for demand (red: an unchanged generation is never retired)", async () => {
  const mux = new FakeMux(2);
  const { receipt } = await execute(mux);
  assert.deepEqual(mux.restarts, mux.owners.map(owner => owner.id));
  assert.deepEqual(receipt.retired, mux.restarts); assert.deepEqual(receipt.awaitingDemand, mux.restarts); assert.deepEqual(receipt.failures, []);
  const stuck = new FakeMux(1);
  stuck.onRestart = () => undefined;
  const refused = (await execute(stuck)).receipt;
  assert.equal(refused.failedStage, "retirement"); assert.deepEqual(refused.retired, []);
});

void test("R6 only a READY live child with a new PID is ready; MATERIALIZING and a dead READY child wait (red: either counted as ready)", async () => {
  const ready = new FakeMux(1); ready.onRestart = settle({ state: "READY", live: true, pid: 900 });
  assert.deepEqual((await execute(ready)).receipt.ready, [ready.owners[0]!.id]);
  const gone = new FakeMux(1); gone.onRestart = owner => { gone.owners.splice(gone.owners.indexOf(owner), 1); };
  assert.deepEqual((await execute(gone)).receipt.exited, [gone.owners.length === 0 ? "isolated-1111111111111111" : ""]);
  const deadChild = new FakeMux(1); deadChild.onRestart = settle({ state: "READY", live: false, pid: 0 });
  const dead = (await execute(deadChild)).receipt;
  assert.deepEqual(dead.ready, []); assert.deepEqual(dead.readinessIncomplete, [deadChild.owners[0]!.id]);
  const stalled = new FakeMux(1); stalled.onRestart = settle({ state: "MATERIALIZING", live: true, pid: 901 });
  const incomplete = (await execute(stalled)).receipt;
  assert.deepEqual(incomplete.ready, []); assert.deepEqual(incomplete.readinessIncomplete, [stalled.owners[0]!.id]); assert.equal(incomplete.failedStage, "readiness");
});

void test("R6 FINALIZE_BLOCKED and any finalization error fail with exit 1 (red: READY with no error passes)", async () => {
  for (const change of [{ state: "FINALIZE_BLOCKED" }, { state: "READY", error: "index build failed" }] as const) {
    const mux = new FakeMux(1); mux.onRestart = settle({ live: true, pid: 902, ...change });
    const { receipt } = await execute(mux);
    assert.equal(receipt.exitCode, 1); assert.equal(receipt.failedStage, "finalization");
  }
});

void test("R6 readiness arrives under a suffixed sibling the daemon admitted for the reconnecting client (red: the same-ID owner stays CACHE_ONLY)", async () => {
  const mux = new FakeMux(1);
  mux.onRestart = owner => { replaced(owner); mux.admit(owner, "-r1"); };
  const { receipt } = await execute(mux);
  const owner = mux.owners[0]!;
  assert.deepEqual(receipt.ready, [owner.id]); assert.equal(receipt.selected[0]?.replacement?.id, `${owner.id}-r1`);
});

void test("R3 an unreadable daemon, or one whose PID or generation alone changes, sends nothing more (red: either identity check removed)", async () => {
  for (const change of [{ pid: 4243 }, { generation: "daemon_b" }]) {
    const mux = new FakeMux(2);
    mux.onRestart = owner => { replaced(owner); mux.daemon = { ...mux.daemon, ...change }; };
    const { receipt } = await execute(mux);
    assert.equal(receipt.failedStage, "daemon"); assert.equal(receipt.daemon?.unchanged, false); assert.equal(mux.restarts.length, 1);
  }
  const unreadable = new FakeMux(2); unreadable.failSnapshot = true;
  const { receipt } = await execute(unreadable);
  assert.equal(unreadable.restarts.length, 0); assert.equal(receipt.censusComplete, false);
});

void test("R4 a wrong expected bundle restarts nothing (red: the live bundle name proceeds)", async () => {
  const mux = new FakeMux(1);
  const { receipt } = await execute(mux, { identity: { ...fakeRun(mux, new SteppedClock()).identity, expectedBundle: "server-other-20261020T100000000Z.mjs" } });
  assert.equal(mux.restarts.length, 0); assert.equal(receipt.failedStage, "expected-bundle"); assert.deepEqual(receipt.notAttempted, [mux.owners[0]!.id]);
});

void test("R5 a restart that never settles, is rejected, or throws before returning is outcomeUnknown and stops sending (red: it appears in neither list)", async () => {
  const hung = new FakeMux(2); hung.onRestart = never;
  const stalled = (await execute(hung)).receipt;
  assert.deepEqual(stalled.outcomeUnknown, [hung.owners[0]!.id]); assert.deepEqual(stalled.notAttempted, [hung.owners[1]!.id]); assert.equal(stalled.failedStage, "restart-unsettled");
  const rejected = new FakeMux(1); rejected.onRestart = () => Promise.reject(new Error("control channel closed"));
  const refused = (await execute(rejected)).receipt;
  assert.equal(refused.failedStage, "restart-refused"); assert.deepEqual(refused.outcomeUnknown, [rejected.owners[0]!.id]);
  const thrown = new FakeMux(1); thrown.onRestart = () => { throw new Error("control client already closed"); };
  const escaped = (await execute(thrown)).receipt;
  assert.equal(escaped.failedStage, "restart-refused"); assert.deepEqual(escaped.outcomeUnknown, [thrown.owners[0]!.id]);
});

void test("R4 the lock is checked at the moment of each restart, after every await that precedes it (red: the lock lost during the capture still sent)", async () => {
  const mux = new FakeMux(2); let held = true;
  const afterCapture = publicationWith(async () => { const captured = await slowCapture(); held = false; return captured; }, () => held);
  const lost = (await execute(mux, { publication: afterCapture })).receipt;
  assert.equal(mux.restarts.length, 0); assert.equal(lost.exitCode, 4); assert.deepEqual(lost.notAttempted, mux.owners.map(owner => owner.id));
  const between = new FakeMux(2); let still = true;
  between.onRestart = owner => { still = false; replaced(owner); };
  const dropped = (await execute(between, { publication: publicationWith(() => slowCapture(), () => still) })).receipt;
  assert.equal(dropped.exitCode, 4); assert.equal(between.restarts.length, 1); assert.deepEqual(dropped.notAttempted, [between.owners[1]!.id]);
  const throwing = new FakeMux(1); let reads = 0;
  const failed = (await execute(throwing, { publication: publicationWith(() => slowCapture(), () => { if (++reads > 2) throw new Error("lock fd closed"); return true; }) })).receipt;
  assert.equal(failed.exitCode, 4);
});

void test("R4 a publication change or lost lock seen once stays seen, even if the tree is restored or the lock returns (red: a later clean read cleared it)", async () => {
  const changed = { ...PUBLICATION, bundleDigest: "other" };
  const changing = new FakeMux(2); let reads = 0;
  const swapped = (await execute(changing, { publication: publicationWith(() => slowCapture(++reads === 2 ? changed : PUBLICATION)) })).receipt;
  assert.equal(swapped.exitCode, 4); assert.equal(swapped.publication?.unchanged, false); assert.equal(changing.restarts.length, 1);
  const flickering = new FakeMux(1); let checks = 0;
  const lost = (await execute(flickering, { publication: publicationWith(() => slowCapture(), () => ++checks > 1) })).receipt;
  assert.equal(lost.exitCode, 4); assert.equal(flickering.restarts.length, 0);
});
