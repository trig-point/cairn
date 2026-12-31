import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { REVIEW_CALIBRATION_RECOVERY_PREFIX, REVIEW_CALIBRATION_RESULTS_DIRECTORY } from "@cairn/contract/host-state-list";
import { provisionReviewAdmission, ReviewAdmission, reviewBootIdentity } from "@cairn/critic-harness";
import { calibrationNow } from "../src/review-panel/calibration-host.ts";
import { loadCalibrationPlan } from "../src/review-panel/calibration-plan.ts";
import { runCalibrationStep } from "../src/review-panel/calibration.ts";

const posix = { skip: process.platform !== "darwin" && process.platform !== "linux" };
const host = { load: 1, freeBytes: 1_000, swapBytes: 0, memoryPressure: 1 };

async function calibrationFixture(context: TestContext) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "cairn-calibration-step-test-")));
  context.after(() => rmSync(repo, { recursive: true, force: true }));
  const directory = join(repo, "admission");
  await provisionReviewAdmission("fixture", directory);
  const previousBilling = process.env.CRITIC_BILLING;
  process.env.CRITIC_BILLING = "work";
  context.after(() => {
    if (previousBilling === undefined) delete process.env.CRITIC_BILLING;
    else process.env.CRITIC_BILLING = previousBilling;
  });
  const file = join(repo, "plan.json");
  writeFileSync(join(repo, "prompt.txt"), "Check the change.");
  writeFileSync(file, JSON.stringify({
    approval: "fixture", node: "fixture", repo, promptFile: "prompt.txt", head: "a".repeat(40), base: "b".repeat(40),
    baseRemote: "origin", targetBranch: "main", include: ["sonnet"], billing: "work",
    panels: [1, 2], soloRuns: 1, timeoutMs: 1_000, durationMs: 20_000, spacingMs: 0, recoveryMs: 1,
    minLoad: 0, maxLoad: 3, minFreeBytes: 500, maxSwapBytes: 1, maxMemoryPressure: 5,
  }));
  const open = () => ReviewAdmission.open(directory, { boot: reviewBootIdentity(), now: calibrationNow, wall: Date.now,
    inspect: () => "fixture", observeLaunches: () => ({ complete: true, live: [],
      baseline: { identities: new Set<string>(), groups: new Set<number>() } }) });
  return { directory, file, plan: loadCalibrationPlan(file), open };
}

void test("resumes a saved calibration step whose plan includes the retired tool capability", posix, async context => {
  const { directory, file, open } = await calibrationFixture(context);
  const legacyPlan = { toolCapability: "degraded", ...(JSON.parse(readFileSync(file, "utf8")) as object) };
  writeFileSync(file, JSON.stringify(legacyPlan));
  const loaded = loadCalibrationPlan(file);
  const fingerprint = createHash("sha256").update(JSON.stringify(
    ["review-calibration-v1", legacyPlan, loaded.prompt, loaded.panel.identity],
  )).digest("hex");
  const previous = "12345678-1234-1234-1234-123456789abc";
  const prior = join(directory, REVIEW_CALIBRATION_RESULTS_DIRECTORY, previous);
  mkdirSync(prior, { recursive: true, mode: 0o700 });
  writeFileSync(join(prior, "result.json"), JSON.stringify({
    step: previous, fingerprint, node: "fixture", passed: true, level: 0, soloP99Ms: { sonnet: 10 },
  }), { mode: 0o600 });
  writeFileSync(join(directory, `${REVIEW_CALIBRATION_RECOVERY_PREFIX}${previous}.json`), JSON.stringify({ step: previous }), { mode: 0o600 });
  const result = await runCalibrationStep(loaded, directory, previous, context.signal, {
    open, host: () => Promise.resolve(host), launch: (_input, run) => Promise.resolve({ run, code: 2 }),
  });
  assert.equal(result.level, 1);
  assert.equal(result.solo, previous);
});

void test("recovers regular admission after a monitor error and verified drain", posix, async context => {
  const { directory, plan, open } = await calibrationFixture(context);
  const database = new DatabaseSync(join(directory, "admission.sqlite"));
  context.after(() => database.close());
  database.exec(`CREATE TRIGGER fail_renewal BEFORE UPDATE OF lease ON steps
    WHEN OLD.phase = 'active' BEGIN SELECT RAISE(FAIL, 'fixture renewal failed'); END`);
  const result = await runCalibrationStep(plan, directory, undefined, new AbortController().signal, {
    open, host: () => Promise.resolve(host),
    launch: async (input, run) => {
      const phase = database.prepare("SELECT phase FROM steps WHERE id=?");
      while (phase.get(input.step)?.phase === "active") await nextTurn();
      return { run, code: 2 };
    },
  });
  assert.equal(result.passed, false);
  assert.ok(result.reasons.includes("monitor failure"));
  assert.match(result.recoveryReceipt, /^[a-f0-9]{64}$/u);
  assert.equal(database.prepare("SELECT phase FROM steps WHERE id=?").get(result.step)?.phase, "done");
});

void test("keeps regular admission fenced while recovering from a safety stop", posix, async context => {
  const { directory, plan, open } = await calibrationFixture(context);
  const admission = await open();
  context.after(() => admission.close());
  const recovering = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const controller = new AbortController();
  let preflightSamples = 0;
  await assert.rejects(runCalibrationStep(plan, directory, undefined, controller.signal, {
    open,
    host: () => Promise.resolve(++preflightSamples === 1 ? { ...host, memoryPressure: null } : host),
    launch: (_input, run) => Promise.resolve({ run, code: 2 }),
  }), /preflight/u);
  let samples = 0;
  let dispatches = 0;
  let entered = false;
  const step = runCalibrationStep(plan, directory, undefined, controller.signal, {
    open,
    host: async () => {
      samples += 1;
      if (samples === 1) return host;
      if (samples === 2) return { ...host, memoryPressure: 20 };
      recovering.resolve();
      await resume.promise;
      assert.equal(entered, false);
      return host;
    },
    launch: (_input, run) => { dispatches += 1; return Promise.resolve({ run, code: 2 }); },
  });
  try {
    await Promise.race([recovering.promise, step.then(() => assert.fail("Step finished before recovery"))]);
    const normal = admission.reserve("regular-fixture", "fixture", controller.signal).then(() => { entered = true; });
    resume.resolve();
    const result = await step;
    assert.equal(dispatches, 0);
    assert.equal(result.passed, false);
    const evidence = JSON.parse(readFileSync(join(result.artifacts, "evidence.json"), "utf8")) as { stoppedBy: string };
    assert.equal(evidence.stoppedBy, "safety");
    assert.match(result.recoveryReceipt, /^[a-f0-9]{64}$/u);
    await normal;
    assert.equal(entered, true);
    await admission.finish("regular-fixture", true);
    await assert.rejects(runCalibrationStep(plan, directory, result.step, controller.signal, { open }), /Previous successful step/u);
    let recoverySamples = 0;
    const root = join(directory, "calibration-results");
    const hostWithWriteFailure = () => {
      if (++recoverySamples === 4) {
        const attempt = readdirSync(root).find(id => id !== result.step)!;
        mkdirSync(join(root, attempt, "evidence.json"));
      }
      return Promise.resolve(recoverySamples === 2 ? { ...host, memoryPressure: 20 } : host);
    };
    await assert.rejects(runCalibrationStep(plan, directory, undefined, controller.signal, { open, host: hostWithWriteFailure }), /EISDIR|ENOTEMPTY/u);
    const database = new DatabaseSync(join(directory, "admission.sqlite"), { readOnly: true });
    try { assert.deepEqual(database.prepare("SELECT phase FROM steps WHERE phase != 'done'").all(), []); }
    finally { database.close(); }
  } finally {
    resume.resolve();
    controller.abort();
  }
});
