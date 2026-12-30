import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { nodeConfigWriteOperations } from "@cairn/contract/config-writer";
import type { RetryClock } from "@cairn/contract/connect-retry";
import { recordMoveOutcome, recordOpenMove, resolveHostRecordPaths } from "@cairn/contract/host-record";
import { openProgramRun, programRunProgress, readProgramRun, resolveProgramRunPath, ROLE_MOVE_RUN, saveProgramRun, saveRoleMoveDecision } from "@cairn/contract/program-run";
import {
  DEFAULT_ROLE_MOVE_STEPS, localRecordCopy, resolveRoleMoveLockPath, ROLE_MOVE_SERVICE_NAME,
  ROLE_MOVE_START_COMMAND, roleMoveId, roleMoveServiceTarget, roleMoveSteps, runRoleMove, tryTakeRunLock,
  type RoleMoveParts, type RoleMoveRequest, type RoleMoveStepRegistry, type ServiceManager,
} from "../src/index.ts";

const target = roleMoveServiceTarget("darwin", ROLE_MOVE_SERVICE_NAME);
const fastClock: RetryClock = { now: () => Date.now(), wait: () => Promise.resolve() };

async function fixture(context: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-move-runner-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const reports: string[] = [];
  const report = (line: string) => { reports.push(line); };
  return { root, environment, reports, report };
}

function fakeParts(request: RoleMoveRequest, environment: { HOME: string }, options: Readonly<{ failCopyOnce?: { failed: boolean } }> = {}): RoleMoveParts {
  const copy = localRecordCopy("host", environment);
  let copied = false;
  return {
    copies: { host: copy, old: copy, new: copy },
    reference: { role: request.role, number: request.number },
    entry: () => Promise.resolve({
      role: request.role, number: request.number, machine: request.targetMachine, previousMachine: "host",
      at: "2027-01-15T18:30:00.000Z", by: "operator", how: "button",
    }),
    prepare: [],
    isOldRunning: () => Promise.resolve(true),
    startOldAgain: () => Promise.resolve(),
    move: [{
      name: "copy-state",
      isDone: () => Promise.resolve(copied),
      run: () => {
        if (options.failCopyOnce !== undefined && !options.failCopyOnce.failed) {
          options.failCopyOnce.failed = true;
          return Promise.reject(new Error("temporary break"));
        }
        copied = true;
        return Promise.resolve();
      },
      undo: () => Promise.resolve(),
    }],
    start: [],
    isOldGivenUp: () => Promise.resolve(false),
    forgetPlan: () => Promise.resolve(),
    report: () => undefined,
  };
}

void test("a decision saved for an earlier journal cannot turn back a later run with the same number", async (context) => {
  const { environment, report } = await fixture(context);
  const request: RoleMoveRequest = { role: "gateways", targetMachine: "next", number: 1 };
  const parts = fakeParts(request, environment);
  const opened = await openProgramRun({ run: ROLE_MOVE_RUN, id: roleMoveId(request), steps: roleMoveSteps(parts).map(({ name }) => name) }, environment);
  await saveRoleMoveDecision({ ...opened, startedAt: "2026-12-28T12:00:00.000Z" }, "go-back", environment);
  const result = await runRoleMove({
    request, target, environment, report, clock: fastClock, steps: { gateways: () => parts },
    manager: { removeSelf: () => Promise.resolve({ outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "unused" }) },
  });
  assert.deepEqual(result, { outcome: "completed", removed: true });
});

void test("the worker keeps a switched journal forward when a rollback request meets a restored open record", async (context) => {
  const { environment, report } = await fixture(context);
  const request: RoleMoveRequest = { role: "gateways", targetMachine: "next", number: 1 };
  const parts = fakeParts(request, environment);
  const entry = await parts.entry();
  await recordOpenMove(entry, environment);
  const opened = await openProgramRun({ run: ROLE_MOVE_RUN, id: roleMoveId(request), steps: roleMoveSteps(parts).map(({ name }) => name) }, environment);
  const completedSteps = new Set(["check-host-installs", "start-old-again", "open", "check-installs", "copy-state", "started"]);
  const switched = { ...opened, steps: opened.steps.map((item) => completedSteps.has(item.name) ? { ...item, state: "finished" as const, at: opened.startedAt } : item) };
  await saveProgramRun(switched, environment);
  await saveRoleMoveDecision(switched, "go-back", environment);
  await runRoleMove({ request, target, environment, report, clock: fastClock, steps: { gateways: () => parts }, manager: {} });
  const reading = await readProgramRun(ROLE_MOVE_RUN, environment);
  assert.equal(reading.kind, "run");
  assert.equal(reading.run.direction, "forward");
  assert.equal(reading.run.end, null);
});

void test("runRoleMove holds the run lock across self-removal so a concurrent start gets busy", async (context) => {
  const { environment, report } = await fixture(context);
  const request: RoleMoveRequest = { role: "gateways", targetMachine: "next", number: 1 };
  const steps: RoleMoveStepRegistry = { gateways: (req) => fakeParts(req, environment) };
  const stepNames = roleMoveSteps(fakeParts(request, environment)).map(({ name }) => name);
  await openProgramRun({ run: ROLE_MOVE_RUN, id: roleMoveId(request), steps: stepNames }, environment);

  let lockAttemptDuringRemove: string | undefined;
  let removeCalls = 0;
  let selfRemoveStarted = false;
  const manager: Pick<ServiceManager, "removeSelf"> = {
    async removeSelf() {
      removeCalls += 1;
      const concurrent = await tryTakeRunLock(resolveRoleMoveLockPath(environment), ROLE_MOVE_START_COMMAND);
      lockAttemptDuringRemove = concurrent.kind;
      if (concurrent.kind === "held") concurrent.lock.release();
      return { outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/cairn.role-move.plist" };
    },
  };

  const result = await runRoleMove({
    request, target, manager, steps, environment, clock: fastClock, report,
    onSelfRemoveStart: () => { selfRemoveStarted = true; },
  });
  assert.deepEqual(result, { outcome: "completed", removed: true });
  assert.equal(removeCalls, 1);
  assert.equal(selfRemoveStarted, true);
  assert.equal(lockAttemptDuringRemove, "busy", "start arriving during removal must get busy");

  // Once the run exits, the lock is free again.
  const after = await tryTakeRunLock(resolveRoleMoveLockPath(environment), ROLE_MOVE_START_COMMAND);
  assert.equal(after.kind, "held");
  after.lock.release();
});

void test("a gateway runner does not report liveness with the host machine credential", async (context) => {
  const { environment, reports, report } = await fixture(context);
  const host = { HOME: join(environment.HOME, "host") };
  const request: RoleMoveRequest = { role: "gateways", targetMachine: "next", number: 1 };
  const base = fakeParts(request, host);
  const parts = { ...base, report, copies: { ...base.copies, old: { ...base.copies.old, machine: "old" } } };
  const entry = await recordOpenMove(await parts.entry(), host);
  await mkdir(resolveHostRecordPaths(environment).recordPath, { recursive: true, mode: 0o700 });
  const run = await openProgramRun({ run: ROLE_MOVE_RUN, id: roleMoveId(request), steps: roleMoveSteps(parts).map(step => step.name) }, environment);
  const open = run.steps.findIndex(step => step.name === "open");
  await saveProgramRun({ ...run, recordAt: entry.at, steps: run.steps.map((step, index) =>
    index <= open ? { ...step, state: "finished", at: entry.at } : step) }, environment);
  const manager: Pick<ServiceManager, "removeSelf"> = { removeSelf: () => Promise.resolve({
    outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/cairn.role-move.plist",
  }) };
  assert.deepEqual(await runRoleMove({ request, target, manager, steps: { gateways: () => parts }, environment, clock: fastClock, report }),
    { outcome: "completed", removed: true });
  assert.equal(reports.find(line => line.includes("can't tell the host")), undefined);
});

void test("a stray tick that finds a newer run in the journal removes nothing", async (context) => {
  const { environment, report } = await fixture(context);
  await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-2", steps: ["open"] }, environment);
  let removeCalls = 0;
  const manager: Pick<ServiceManager, "removeSelf"> = {
    removeSelf() {
      removeCalls += 1;
      return Promise.resolve({ outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/x" });
    },
  };

  const result = await runRoleMove({
    request: { role: "gateways", targetMachine: "old-target", number: 1 },
    target, manager, environment, clock: fastClock, report,
  });
  assert.deepEqual(result, { outcome: "other-run", id: "gateways-2" });
  assert.equal(removeCalls, 0);
});

void test("runRoleMove keeps the job on 'again' and removes it once a later tick finishes", async (context) => {
  const { environment, report } = await fixture(context);
  const request: RoleMoveRequest = { role: "gateways", targetMachine: "next", number: 1 };
  let startFails = true;
  const partsWithStartRetry = (req: RoleMoveRequest): RoleMoveParts => ({
    ...fakeParts(req, environment),
    start: [{
      name: "start-new",
      isDone: () => Promise.resolve(!startFails),
      run: () => startFails ? Promise.reject(new Error("new machine offline")) : Promise.resolve(),
      undo: () => Promise.resolve(),
    }],
  });
  const steps: RoleMoveStepRegistry = { gateways: partsWithStartRetry };
  const stepNames = roleMoveSteps(partsWithStartRetry(request)).map(({ name }) => name);
  await openProgramRun({ run: ROLE_MOVE_RUN, id: roleMoveId(request), steps: stepNames }, environment);

  let removeCalls = 0;
  const manager: Pick<ServiceManager, "removeSelf"> = {
    removeSelf() {
      removeCalls += 1;
      return Promise.resolve({ outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/x" });
    },
  };

  const first = await runRoleMove({ request, target, manager, steps, environment, clock: fastClock, report });
  assert.deepEqual(first, { outcome: "again" });
  assert.equal(removeCalls, 0);

  startFails = false;
  const second = await runRoleMove({ request, target, manager, steps, environment, clock: fastClock, report });
  assert.deepEqual(second, { outcome: "completed", removed: true });
  assert.equal(removeCalls, 1);
  const journal = await readProgramRun(ROLE_MOVE_RUN, environment);
  assert.equal(journal.kind === "run" && journal.run.end, "completed");
});

void test("runRoleMove removes an already-ended or absent run's job, leaves an unreadable journal alone, and refuses an empty registry", async (context) => {
  const { environment, report } = await fixture(context);
  const request: RoleMoveRequest = { role: "host", targetMachine: "next", number: 2 };
  let removeCalls = 0;
  const manager: Pick<ServiceManager, "removeSelf"> = {
    removeSelf() {
      removeCalls += 1;
      return Promise.resolve({ outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/x" });
    },
  };

  // Absent journal -> self-removes leftover job.
  assert.deepEqual(await runRoleMove({ request, target, manager, environment, clock: fastClock, report }), { outcome: "removed", removed: true });
  assert.equal(removeCalls, 1);

  // Open journal with empty default registry -> refuses without removing job.
  const open = await openProgramRun({ run: ROLE_MOVE_RUN, id: "host-2", steps: ["open"] }, environment);
  const empty = await runRoleMove({ request, target, manager, steps: DEFAULT_ROLE_MOVE_STEPS, environment, clock: fastClock, report });
  assert.equal(empty.outcome, "failed");
  assert.equal(removeCalls, 1);

  // Already-ended journal with matching id -> removes job.
  await saveProgramRun({ ...open, end: "went-back" }, environment);
  assert.deepEqual(await runRoleMove({ request, target, manager, environment, clock: fastClock, report }), { outcome: "went-back", removed: true });
  assert.equal(removeCalls, 2);

  // Unreadable journal -> fails without removing job.
  await writeFile(resolveProgramRunPath(ROLE_MOVE_RUN, environment), "{");
  const unreadable = await runRoleMove({ request, target, manager, environment, clock: fastClock, report });
  assert.equal(unreadable.outcome, "failed");
  assert.equal(removeCalls, 2);
});

void test("runRoleMove waits briefly for start handoff lock and succeeds once start releases it", async (context) => {
  const { environment, report } = await fixture(context);
  const lockPath = resolveRoleMoveLockPath(environment);
  const held = await tryTakeRunLock(lockPath, ROLE_MOVE_START_COMMAND);
  assert.equal(held.kind, "held");

  let waits = 0;
  const handoffClock: RetryClock = {
    now: () => waits * 100,
    wait: () => {
      waits += 1;
      if (waits === 2) held.lock.release();
      return Promise.resolve();
    },
  };
  let removed = false;
  const manager: Pick<ServiceManager, "removeSelf"> = {
    removeSelf() {
      removed = true;
      return Promise.resolve({ outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/x" });
    },
  };

  const result = await runRoleMove({
    request: { role: "host", targetMachine: "next", number: 1 },
    target, manager, environment, clock: handoffClock, report,
  });
  assert.deepEqual(result, { outcome: "removed", removed: true });
  assert.equal(waits, 2);
  assert.equal(removed, true);
});

void test("runRoleMove records thrown factory and step-runner errors as the journal reason", async (context) => {
  const { environment, report } = await fixture(context);
  const request: RoleMoveRequest = { role: "gateways", targetMachine: "next", number: 1 };
  let removeCalls = 0;
  const manager: Pick<ServiceManager, "removeSelf"> = {
    removeSelf() {
      removeCalls += 1;
      return Promise.resolve({ outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/x" });
    },
  };

  // Factory throws -> saved on the current step (not journal.reason), job left alone.
  await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-1", steps: ["open", "copy-state"] }, environment);
  const factoryFailed = await runRoleMove({
    request, target, manager, environment, clock: fastClock, report,
    steps: { gateways: () => { throw new Error("fleet config unreadable"); } },
  });
  assert.deepEqual(factoryFailed, { outcome: "failed", message: "fleet config unreadable" });
  assert.equal(removeCalls, 0);
  const afterFactory = await readProgramRun(ROLE_MOVE_RUN, environment);
  assert.equal(afterFactory.kind, "run");
  assert.equal(afterFactory.run.reason, null, "step failure must not be copied onto journal.reason");
  assert.equal(afterFactory.run.steps[0]!.reason, "fleet config unreadable");
  assert.equal(programRunProgress(afterFactory.run).reason, "fleet config unreadable");

  // Step mismatch thrown by continueRoleMove (e.g. after an update) -> saved on the current step too.
  const mismatch = await runRoleMove({
    request, target, manager, environment, clock: fastClock, report,
    steps: { gateways: (req) => fakeParts(req, environment) },
  });
  assert.equal(mismatch.outcome, "failed");
  assert.equal(removeCalls, 0);
  const afterMismatch = await readProgramRun(ROLE_MOVE_RUN, environment);
  assert.equal(afterMismatch.kind, "run");
  assert.equal(afterMismatch.run.reason, null);
  assert.match(afterMismatch.run.steps[0]!.reason ?? "", /was started with other steps/u);
});

void test("bootout failure returns removed false on completed and absent journals, and the next tick finishes after confirming on disk", async (context) => {
  const { environment, report } = await fixture(context);
  const request: RoleMoveRequest = { role: "gateways", targetMachine: "next", number: 1 };
  let failRemove = true;
  const manager: Pick<ServiceManager, "removeSelf"> = {
    removeSelf() {
      return Promise.resolve(failRemove
        ? { outcome: "failed", name: ROLE_MOVE_SERVICE_NAME, step: "bootout", message: "bootout timed out" }
        : { outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/p" });
    },
  };

  // Absent journal with failed self-removal -> removed: false.
  assert.deepEqual(await runRoleMove({ request, target, manager, environment, clock: fastClock, report }), { outcome: "removed", removed: false });

  // Open journal completes, confirms survival on disk, bootout fails on tick 1 -> removed: false.
  const steps: RoleMoveStepRegistry = { gateways: (req) => fakeParts(req, environment) };
  const stepNames = roleMoveSteps(fakeParts(request, environment)).map(({ name }) => name);
  await openProgramRun({ run: ROLE_MOVE_RUN, id: roleMoveId(request), steps: stepNames }, environment);
  const tick1 = await runRoleMove({ request, target, manager, steps, environment, clock: fastClock, report });
  assert.deepEqual(tick1, { outcome: "completed", removed: false });

  // Next tick sees ended journal, confirms survival on disk, and removes job cleanly.
  failRemove = false;
  const tick2 = await runRoleMove({ request, target, manager, steps, environment, clock: fastClock, report });
  assert.deepEqual(tick2, { outcome: "completed", removed: true });
});

void test("removeOwnJob re-reads the journal under the lock and leaves the job alone if a newer run replaced it mid-tick", async (context) => {
  const { environment, report } = await fixture(context);
  const request: RoleMoveRequest = { role: "gateways", targetMachine: "next", number: 1 };
  const baseParts = fakeParts(request, environment);
  const stepNames = roleMoveSteps(baseParts).map(({ name }) => name);
  const opened = await openProgramRun({ run: ROLE_MOVE_RUN, id: roleMoveId(request), steps: stepNames }, environment);
  let removeCalls = 0;
  const manager: Pick<ServiceManager, "removeSelf"> = {
    removeSelf() {
      removeCalls += 1;
      return Promise.resolve({ outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/p" });
    },
  };
  let sawCompletedSave = false;
  const result = await runRoleMove({
    request, target, manager, steps: { gateways: (req) => fakeParts(req, environment) },
    environment, clock: fastClock, report,
    operations: {
      ...nodeConfigWriteOperations,
      writeNewFile: async (path, text) => {
        await nodeConfigWriteOperations.writeNewFile(path, text);
        if (text.includes('"end": "completed"')) sawCompletedSave = true;
      },
      commitReplacing: async (from, to, baseline) => {
        await nodeConfigWriteOperations.commitReplacing(from, to, baseline);
        if (sawCompletedSave) {
          sawCompletedSave = false;
          // Immediately replace the journal with a newer run right before removeOwnJob re-reads it.
          await saveProgramRun({ ...opened, id: "gateways-2", end: null }, environment);
        }
      },
    },
  });
  assert.deepEqual(result, { outcome: "completed", removed: false });
  assert.equal(removeCalls, 0, "re-read under lock must see gateways-2 and refuse to call removeSelf");
});

void test("with no step left, recordRunnerFailure writes journal.reason only going forward (cleared on completed) and preserves the turn-back reason going back", async (context) => {
  // Forward direction with every step already finished (crash before saving end: "completed"):
  // factory throw writes journal.reason, and a subsequent good tick saves end: "completed" with reason cleared to null.
  {
    const { environment, report } = await fixture(context);
    const request: RoleMoveRequest = { role: "gateways", targetMachine: "next", number: 1 };
    const parts = fakeParts(request, environment);
    const stepNames = roleMoveSteps(parts).map(({ name }) => name);
    const opened = await openProgramRun({ run: ROLE_MOVE_RUN, id: roleMoveId(request), steps: stepNames }, environment);
    const moveEntry = await parts.entry();
    await recordOpenMove(moveEntry, environment);
    await recordMoveOutcome(moveEntry, "started", environment);
    await recordMoveOutcome(moveEntry, "done", environment);
    const finishedSteps = opened.steps.map((step) => ({ ...step, state: "finished" as const, at: moveEntry.at }));
    await saveProgramRun({ ...opened, direction: "forward", reason: null, end: null, steps: finishedSteps }, environment);

    const manager: Pick<ServiceManager, "removeSelf"> = {
      removeSelf: () => Promise.resolve({ outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/p" }),
    };
    const failed = await runRoleMove({
      request, target, manager, environment, clock: fastClock, report,
      steps: { gateways: () => { throw new Error("fleet config unreadable"); } },
    });
    assert.deepEqual(failed, { outcome: "failed", message: "fleet config unreadable" });
    const afterFail = await readProgramRun(ROLE_MOVE_RUN, environment);
    assert.equal(afterFail.kind, "run");
    assert.equal(afterFail.run.reason, "fleet config unreadable", "forward with no step left records reason on journal");

    const done = await runRoleMove({
      request, target, manager, environment, clock: fastClock, report,
      steps: { gateways: (req) => fakeParts(req, environment) },
    });
    assert.deepEqual(done, { outcome: "completed", removed: true });
    const afterDone = await readProgramRun(ROLE_MOVE_RUN, environment);
    assert.equal(afterDone.kind, "run");
    assert.equal(afterDone.run.end, "completed");
    assert.equal(afterDone.run.reason, null, "saving completed must clear journal.reason");
  }

  // Back direction with every step already undone/waiting (crash before saving end: "went-back"):
  // factory throw leaves journal.reason untouched (so why the move turned back stays true) while logging the error.
  {
    const { environment, reports, report } = await fixture(context);
    const request: RoleMoveRequest = { role: "gateways", targetMachine: "next", number: 1 };
    const parts = fakeParts(request, environment);
    const stepNames = roleMoveSteps(parts).map(({ name }) => name);
    const opened = await openProgramRun({ run: ROLE_MOVE_RUN, id: roleMoveId(request), steps: stepNames }, environment);
    await saveProgramRun({ ...opened, direction: "back", reason: "New has not reported.", end: null }, environment);

    const manager: Pick<ServiceManager, "removeSelf"> = {
      removeSelf: () => Promise.resolve({ outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/p" }),
    };
    const failed = await runRoleMove({
      request, target, manager, environment, clock: fastClock, report,
      steps: { gateways: () => { throw new Error("fleet config unreadable"); } },
    });
    assert.deepEqual(failed, { outcome: "failed", message: "fleet config unreadable" });
    assert.ok(reports.includes("fleet config unreadable"), reports.join("\n"));
    const afterFail = await readProgramRun(ROLE_MOVE_RUN, environment);
    assert.equal(afterFail.kind, "run");
    assert.equal(afterFail.run.reason, "New has not reported.", "way-back failure with no step left must preserve the turn-back reason");

    const done = await runRoleMove({
      request, target, manager, environment, clock: fastClock, report,
      steps: { gateways: (req) => fakeParts(req, environment) },
    });
    assert.deepEqual(done, { outcome: "went-back", removed: true });
    const afterDone = await readProgramRun(ROLE_MOVE_RUN, environment);
    assert.equal(afterDone.kind, "run");
    assert.equal(afterDone.run.end, "went-back");
    assert.equal(afterDone.run.reason, "New has not reported.");
  }
});

void test("removeOwnJob refuses to call removeSelf and returns removed false when flushFolder cannot confirm the ended journal on disk", async (context) => {
  const { environment, reports, report } = await fixture(context);
  const request: RoleMoveRequest = { role: "gateways", targetMachine: "next", number: 1 };
  const opened = await openProgramRun({ run: ROLE_MOVE_RUN, id: roleMoveId(request), steps: ["open"] }, environment);
  await saveProgramRun({ ...opened, end: "completed" }, environment);

  let removeCalls = 0;
  const manager: Pick<ServiceManager, "removeSelf"> = {
    removeSelf() {
      removeCalls += 1;
      return Promise.resolve({ outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/p" });
    },
  };

  const result = await runRoleMove({
    request, target, manager, environment, clock: fastClock, report,
    operations: {
      ...nodeConfigWriteOperations,
      flushFolder: () => Promise.reject(Object.assign(new Error("disk I/O error"), { code: "EIO" })),
    },
  });
  assert.deepEqual(result, { outcome: "completed", removed: false });
  assert.equal(removeCalls, 0, "removeSelf must not run when ended journal survival on disk cannot be confirmed");
  assert.ok(reports.some((line) => line.includes("Could not confirm ended journal on disk")), reports.join("\n"));
});
