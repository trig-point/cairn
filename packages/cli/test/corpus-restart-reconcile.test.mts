import assert from "node:assert/strict";
import test from "node:test";
import { reconcileCorpusRestart, type CorpusRestartRun } from "../src/corpus-restart-run.ts";
import { FakeMux, PASSED, PUBLICATION, SteppedClock, execute, fakeRun, never, publicationWith, replaced, settle, slowCapture } from "./support/corpus-restart-fakes.mts";

const changed = { ...PUBLICATION, bundleDigest: "other" };

async function reconcile(prior: Parameters<typeof reconcileCorpusRestart>[0], mux: FakeMux, overrides: Partial<CorpusRestartRun> = {}) {
  const clock = new SteppedClock();
  return { clock, receipt: await clock.run(reconcileCorpusRestart(prior, fakeRun(mux, clock, overrides))) };
}

void test("R5 reconcile settles a waiting owner from one read-only status and never sends a restart (red: still CACHE_ONLY stays exit 3)", async () => {
  const mux = new FakeMux(1);
  const { receipt } = await execute(mux);
  assert.equal(receipt.exitCode, 3);
  assert.equal((await reconcile(receipt, mux)).receipt.exitCode, 3);
  Object.assign(mux.owners[0]!, { state: "READY", live: true, pid: 903 });
  const done = (await reconcile(receipt, mux)).receipt;
  assert.equal(mux.restarts.length, 1); assert.equal(done.exitCode, 0); assert.deepEqual(done.ready, [mux.owners[0]!.id]); assert.deepEqual(done.awaitingDemand, []);
  const hung = new FakeMux(2); hung.onRestart = never;
  const unknown = (await execute(hung)).receipt;
  const later = new FakeMux(2);
  const stays = (await reconcile(unknown, later)).receipt;
  assert.equal(later.restarts.length, 0); assert.equal(stays.exitCode, 1); assert.deepEqual(stays.outcomeUnknown, unknown.outcomeUnknown);
});

void test("R5 reconcile re-reads every attempted owner, so a ready owner that has since been blocked, and a daemon swapped after the canary, are not certified (red: the earlier ready stayed, the swap went unseen)", async () => {
  const mux = new FakeMux(2);
  mux.onRestart = owner => { replaced(owner); if (owner.id === mux.owners[0]!.id) Object.assign(owner, { state: "READY", live: true, pid: 907 }); };
  const { receipt } = await execute(mux);
  assert.deepEqual(receipt.ready, [mux.owners[0]!.id]);
  const [first, second] = [mux.owners[0]!, mux.owners[1]!];
  Object.assign(first, { state: "FINALIZE_BLOCKED", error: "index build failed" }); Object.assign(second, { state: "READY", live: true, pid: 908 });
  const stale = (await reconcile(receipt, mux)).receipt;
  assert.equal(stale.failedStage, "finalization"); assert.deepEqual(stale.ready, [second.id]);
  Object.assign(first, { state: "READY", error: "", pid: 907 });
  const swapped = (await reconcile(receipt, mux, { canary: () => { mux.daemon = { pid: 4244, generation: "daemon_c" }; return Promise.resolve(PASSED); } })).receipt;
  assert.equal(swapped.exitCode, 1); assert.ok(swapped.failures.some(failure => failure.stage === "daemon"));
});

void test("R4 reconcile checks the lock before its canary and the publication after the final census (red: a tree changed during the canary, or a lock lost before it, was certified)", async () => {
  const mux = new FakeMux(1); mux.onRestart = settle({ state: "READY", live: true, pid: 911 });
  const { receipt: clean } = await execute(mux);
  assert.equal(clean.exitCode, 0);
  let capture: typeof PUBLICATION = PUBLICATION;
  const during = (await reconcile(clean, mux, { canary: () => { capture = changed; return Promise.resolve(PASSED); }, publication: publicationWith(() => slowCapture(capture)) })).receipt;
  assert.equal(during.exitCode, 4); assert.equal(during.publication?.unchanged, false);
  let starts = 0; let held = true;
  const reads = publicationWith(() => slowCapture(), () => { const value = held; held = false; return value; });
  const lost = (await reconcile(clean, mux, { canary: () => { starts++; return Promise.resolve(PASSED); }, publication: reads })).receipt;
  assert.equal(starts, 0); assert.equal(lost.exitCode, 4); assert.equal(lost.publication?.lockHeld, false);
});
