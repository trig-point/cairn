import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { setImmediate as checkpoint } from "node:timers/promises";
import { readTestTimeout } from "../../../scripts/run-package-tests.mts";
import { ReviewCapacityUnavailable, superviseJudgeSeat } from "../src/judge-seat-supervisor.ts";
import { cacheOwnDarwinBirth, provisionReviewAdmission, ReviewAdmission, reviewAdmissionNotSetUp, reviewRanPastEnd } from "../src/review-admission/admission.ts";
import { reviewBootIdentity, reviewProcessIdentity } from "../src/review-admission/admission-host.ts";
import { inspectReviewProcess, observeCalibrationProcesses, reviewProcessCensus, signalCalibrationProcess } from "../src/review-admission/calibration-processes.ts";
import type { ProcessRow } from "../src/review-admission/process-ownership.ts";
import { reviewReservationMarginMs } from "../src/review-time-limits.ts";
import { DRAIN_MS, preparationGroupGone, runReviewPreparation, runSeatCli, type SeatProcessGate } from "../src/seat-cli-process.ts";
import { startToolProcess } from "../src/seat-stdio.ts";
import { reservationLockHeld, takeReservationLock } from "../src/review-admission/reservation-lock.ts";
import { openSeatTransport } from "../src/seat-transport.ts";
import { createCredentialDirectory, writeOwnerCredential } from "../src/credential-owner-files.ts";
void test("regular admission reclaims a stopped calibration after its runner dies during recovery",
  { skip: process.platform !== "darwin" && process.platform !== "linux" }, async context => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-admission-")));
    const directory = join(root, "admission");
    context.after(() => rmSync(root, { recursive: true, force: true }));
    await provisionReviewAdmission("recovery-fixture", directory);
    const ready = Promise.withResolvers<string>();
    let ownerPid: number | undefined;
    const birth = (pid: number, order: number) => process.platform === "darwin" ? `darwin:${order}` : `linux:${pid}:${order}`;
    const init: ProcessRow = { pid: 1, birth: birth(1, 1), parent: "", parentPid: 0, group: 1, session: 1, live: true };
    const waiter = { ...init, pid: process.pid, birth: birth(process.pid, 10), parent: init.birth, parentPid: 1 };
    const detached = { ...init, pid: 2_000_001, birth: birth(2_000_001, 20), parent: init.birth, parentPid: 1, group: 20, session: 20 };
    const member = { ...detached, pid: 2_000_002, birth: birth(2_000_002, 40), group: 2_000_000, session: 2_000_000 };
    const child = runSeatCli({ command: process.execPath, cwd: root, env: process.env,
      args: ["--input-type=module", "-e", `
        import { mkdirSync, writeFileSync } from "node:fs";
        import { join } from "node:path";
        import { MessageChannel } from "node:worker_threads";
        import { ReviewAdmission } from ${JSON.stringify(new URL("../src/review-admission/admission.ts", import.meta.url).href)};
        import { reviewBootIdentity, reviewProcessIdentity } from ${JSON.stringify(new URL("../src/review-admission/admission-host.ts", import.meta.url).href)};
        const directory = process.argv[1];
        const admission = await ReviewAdmission.open(directory, { boot: reviewBootIdentity(), wall: Date.now,
          now: () => Number(process.hrtime.bigint() / 1_000_000n), inspect: reviewProcessIdentity,
          launchIdentity: () => ${JSON.stringify(birth(2_000_000, 30))},
          observeLaunches: () => ({ complete: true, baseline: { identities: new Set(), groups: new Set() }, live: [] }) });
        const recoveryMs = 500;
        const step = await admission.reserveCalibration({ approval: "fixture", totalStarts: 1, maxConcurrentPanels: 1,
          spacingMs: 0, durationMs: 60000, recoveryMs }, new AbortController().signal);
        const artifacts = join(directory, "calibration-results", step);
        mkdirSync(artifacts, { recursive: true, mode: 0o700 });
        writeFileSync(join(artifacts, "plan.json"), JSON.stringify({ node: "recovery-fixture", approval: "fixture", recoveryMs,
          minLoad: 0, maxLoad: 10, minFreeBytes: 1, maxSwapBytes: 10, maxMemoryPressure: 10 }), { mode: 0o600 });
        const signal = new AbortController().signal;
        admission.enqueue("calibration", "unknown", step);
        await admission.launch("calibration", signal, record => record(2_000_000));
        await admission.finish("calibration", true);
        admission.stopCalibration(step);
        admission.markCalibrationDrained(step);
        new MessageChannel().port1.on("message", () => {});
        console.log(step);
      `, directory], readProcessRows: () => [init, waiter, detached] }, context.signal,
    { record: ready.resolve, finish: ({ diagnostic }) => ({ status: "no_output", reason: diagnostic, usage: null }) },
    start => Promise.resolve(start(pid => { ownerPid = pid; })));
    const step = await Promise.race([ready.promise, child.then(result => assert.fail(JSON.stringify(result)))]);
    assert.ok(ownerPid);
    let now = Number(process.hrtime.bigint() / 1_000_000n);
    let reusedBirth: string | undefined;
    let unreadable = true;
    let hold = true;
    const admission = await ReviewAdmission.open(directory, { boot: reviewBootIdentity(), now: () => now, wall: Date.now,
      inspect: pid => pid === ownerPid && reusedBirth !== undefined ? reusedBirth : reviewProcessIdentity(pid),
      launchIdentity: () => waiter.birth,
      observeLaunches: (launches, known, baseline, regular) => observeCalibrationProcesses(launches, known, baseline, regular, undefined,
        phase => reviewProcessCensus(phase, () => {
          const rows = [init, waiter, detached];
          if (unreadable) { unreadable = false; return [...rows, undefined]; }
          return hold ? [...rows, member] : rows;
        })) });
    const database = new DatabaseSync(join(directory, "admission.sqlite"), { readOnly: true });
    context.after(() => { admission.close(); database.close(); });
    const phase = () => database.prepare("SELECT phase, recovery FROM steps WHERE id=?").get(step);
    process.kill(ownerPid, "SIGKILL");
    assert.equal((await child).canRemoveScratch, true);
    assert.deepEqual(admission.admit("regular", "unknown", "fixture-request"), { kind: "queued" });
    const held = new AbortController();
    const refused = admission.grant("regular", held.signal, () => assert.fail("sampled host while the seat's session has a member"));
    assert.equal(unreadable, false);
    held.abort();
    await assert.rejects(refused, { name: "AbortError" });
    assert.equal(phase()?.phase, "stopped");
    hold = false;
    unreadable = true;
    assert.deepEqual(admission.admit("regular", "unknown", "fixture-request"), { kind: "queued" });
    const sampled = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const cancel = new AbortController();
    let samples = 0;
    const granted = admission.grant("regular", AbortSignal.any([context.signal, cancel.signal]), () => {
      sampled[samples++]?.resolve();
      return Promise.resolve({ load: 0, freeBytes: 100, swapBytes: 0, memoryPressure: 0 });
    });
    try {
      assert.equal(samples, 1);
      await sampled[0]!.promise;
      await checkpoint();
      assert.equal(phase()?.phase, "stopped");
      now += 500;
      reusedBirth = reviewProcessIdentity(process.pid);
      unreadable = true;
      await sampled[1]!.promise;
      await checkpoint();
      assert.deepEqual({ ...phase() }, { phase: "done", recovery: null });
      await granted;
    } finally {
      cancel.abort();
      await Promise.allSettled([granted]);
    }
  });

void test("paid admission fences late permits and keeps ownership until group drain is verified", {
  skip: process.platform !== "darwin" && process.platform !== "linux",
}, async context => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-paid-")));
  const directory = join(root, "admission");
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const nodeId = "paid-fixture";
  await provisionReviewAdmission(nodeId, directory);
  const database = new DatabaseSync(join(directory, "admission.sqlite"));
  context.after(() => database.close());
  const service = { directory, nodeId, uid: process.geteuid!() };
  let now = 0;
  let receiptChecks = 0;
  let expireAtPermit = false;
  const window = { executeUntil: readTestTimeout(), get drainUntil() { return this.executeUntil + 2_000; }, now() {
    if (expireAtPermit && database.prepare("SELECT 1 FROM launches WHERE pid>0").get() && ++receiptChecks === 2) now = this.executeUntil;
    return now;
  } };
  const admit = (id: string, { work, signal = context.signal }: { work: Parameters<typeof ReviewAdmission.runPaid<void>>[5]; signal?: AbortSignal }) =>
    ReviewAdmission.runPaid(service, id, "fixture:fixture", window, signal, work);
  const phases = () => database.prepare("SELECT phase FROM panels").all().map(row => row.phase);
  const complete = () => ({ status: "no_output", reason: "fixture complete", usage: null }) as const;
  const groups = new Set<number>();
  // window.now() never reaches drainUntil, so a drain census must not wait on other host processes.
  const ownRows = (phase: "launch" | "drain") => {
    const rows = reviewProcessCensus("launch").after, byPid = new Map(rows.map(row => [row.pid, row])), ancestors = new Set<number>();
    for (let pid = process.pid; pid > 0 && !ancestors.has(pid); pid = byPid.get(pid)?.parentPid ?? 0) ancestors.add(pid);
    for (const row of rows) if (row.parentPid === process.pid) groups.add(row.group);
    const host = { pid: 2_000_001, birth: `${process.platform}:2000001:${2n ** 62n}`, parent: byPid.get(1)?.birth ?? "", parentPid: 1,
      group: 2_000_001, session: 2_000_001, live: true };
    // Vanished and newly started host processes on every drain probe; only the scope keeps them out.
    return [...rows, ...phase === "drain" ? [undefined, host] : []]
      .filter(row => row && (ancestors.has(row.pid) || row.pid === 1 || groups.has(row.group)));
  };
  const fixture = { command: process.execPath, args: ["-e", "console.log('released')"], cwd: root, env: {}, readProcessRows: ownRows };
  const cutoff = { message: "Paid review deadline expired" };
  now = window.executeUntil;
  await assert.rejects(admit("expired", { work: () => assert.fail("expired admission entered work") }), cutoff);
  now = 0;
  // The clock is read on every try, so a store released on the thirtieth reading was held for several tries.
  const releasedLate = (release: () => void) => {
    let readings = 0;
    return { ...window, get drainUntil() { return window.drainUntil; }, now: () => { if (++readings === 30) release(); return now; } };
  };
  database.exec("BEGIN IMMEDIATE");
  const afterStore = releasedLate(() => database.exec("ROLLBACK"));
  assert.equal(await ReviewAdmission.runPaid(service, "locked", "fixture:fixture", afterStore, context.signal,
    () => Promise.resolve("granted")), "granted");
  const holder = startToolProcess({ command: process.execPath, cwd: root, env: {}, signal: context.signal,
    args: ["--input-type=module", "-e", `
      import { readFileSync, writeSync } from "node:fs";
      import { privateReviewFile, withReviewLaunchLock } from ${moduleUrl("../src/review-admission/admission-host.ts")};
      const file = process.argv[1];
      withReviewLaunchLock(file, privateReviewFile(file), () => { writeSync(1, "held"); readFileSync(0); });
    `, join(directory, "launch.lock")],
    receive: () => lockHeld.resolve(), disconnected: error => lockHeld.reject(error ?? new Error("Lock holder exited")) });
  const lockHeld = Promise.withResolvers<void>();
  context.after(async () => { holder.close(); await holder.exited; });
  await lockHeld.promise;
  await ReviewAdmission.runPaid(service, "lock-held", "fixture:fixture", releasedLate(() => holder.close()), context.signal,
    permit => permit.launch(fixture, { record: () => {}, finish: complete }));
  assert.deepEqual(phases(), []);

  let release: Promise<unknown> | undefined;
  await admit("busy-finish", { async work(permit) {
    await permit.launch(fixture, { record: () => {}, finish: complete });
    database.exec("BEGIN IMMEDIATE");
    release = checkpoint().then(() => database.exec("ROLLBACK"));
  } }).finally(async () => { await release; });

  await admit("verified-finish", { async work(permit, signal) {
    await permit.launch(fixture, { record: () => {}, finish: complete });
    signal.addEventListener("abort", () => { now = window.drainUntil; }, { once: true });
  } });
  now = 0;

  await assert.rejects(admit("scoped", { work: permit => permit.supervise((_gate, retain) => {
    retain();
    return Promise.resolve();
  }) }), { message: "Paid review drain unverified" });
  assert.equal(await ReviewAdmission.paidReservationSettled(service, "scoped"), true);
  assert.equal(await ReviewAdmission.paidReservationSettled(service, "verified-finish"), true);

  const measurement = JSON.stringify({ workloadVersion: "fixture", rosterVersion: "fixture", maxConcurrentPanels: 2,
    minStartSpacingMs: 0, measuredAt: 0, expiresAt: 8_640_000_000_000_000, evidenceRef: "a".repeat(64) });
  database.prepare("INSERT INTO calibration VALUES (?,?),(?,?),(?,?)").run("fixture:fixture", measurement,
    "@review-capacity", "fixture:fixture", "@approval:fixture:fixture", JSON.stringify({
      nodeId, profileKey: "fixture:fixture", measurementDigest: createHash("sha256").update(measurement).digest("hex"),
    }));
  const panels = await ReviewAdmission.open(directory);
  context.after(() => panels.close());
  await panels.reserve("other", "fixture:fixture", context.signal);
  await admit("beside-a-panel", { async work(permit) {
    database.exec("DELETE FROM calibration");
    await permit.launch(fixture, { record: () => {}, finish: complete });
  } });
  panels.enqueue("waiting", "fixture:fixture");
  await admit("beside-a-full-queue", { work: async permit => {
    await permit.launch(fixture, { record: () => {}, finish: complete });
    await assert.rejects(admit("second-judge", { work: () => assert.fail("two judges ran") }),
      (error: unknown) => error instanceof ReviewCapacityUnavailable && error.message === "Review capacity unavailable");
  } });
  await panels.finish("waiting", true);
  await panels.finish("other", true);

  expireAtPermit = true;
  await assert.rejects(admit("late", { async work(permit) {
    await permit.launch(fixture, { record: () => assert.fail("late child received go"), finish: complete });
  } }), cutoff);
  assert.deepEqual(phases(), []);

  expireAtPermit = false;
  now = 0;
  const ready = Promise.withResolvers<number>();
  const cancellation = new AbortController();
  let interruptCensus = true;
  const active = admit("active", { async work(permit) {
    await permit.launch({ ...fixture, command: "/bin/sh",
      args: ["-c", '"$1" -e "$2" & echo "$!"; wait', "fixture", process.execPath,
        'new (require("node:worker_threads").MessageChannel)().port1.on("message", () => {})'],
      readProcessRows(phase) {
        if (phase === "drain" && interruptCensus) { interruptCensus = false; return [undefined]; }
        return ownRows(phase);
      },
    }, { record: line => ready.resolve(Number(line)), finish: complete });
  }, signal: AbortSignal.any([context.signal, cancellation.signal]) });
  try {
    const descendant = await Promise.race([ready.promise, active.then(() => assert.fail("child exited before readiness"))]);
    const owned = inspectReviewProcess(descendant);
    context.after(() => { if (owned) signalCalibrationProcess(owned); });
    assert.deepEqual(phases(), ["running"]);
    const leader = Number(database.prepare("SELECT pid FROM launches").get()?.pid);
    assert.ok(leader > 0);
    process.kill(-leader, 0);
    now = window.executeUntil;
    cancellation.abort();
    await assert.rejects(active, { name: "AbortError" });
    assert.throws(() => process.kill(descendant, 0), { code: "ESRCH" });
    assert.throws(() => process.kill(-leader, 0), { code: "ESRCH" });
    assert.deepEqual(phases(), []);
  } finally { cancellation.abort(); await Promise.allSettled([active]); }
  now = 0;

  await assert.rejects(admit("unproven", { async work(permit) {
    await permit.launch({ ...fixture, readProcessRows(phase) {
      if (phase === "drain") { now = window.drainUntil; return [undefined]; }
      return ownRows(phase);
    } }, { record: () => {}, finish: complete });
  } }), { message: "Paid review drain unverified" });
  // No drain time was left to look at its program, so the record stays; the free lock already gave up the place.
  assert.deepEqual(phases(), ["running"]);
  now = 0;
  assert.equal(await admit("after-unproven", { work: () => Promise.resolve() }).then(() => "granted"), "granted");
  assert.deepEqual(phases(), []);
});

void test("paid admission returns the decision when scratch cleanup crosses the execution cutoff", async context => {
  await checkPaidScratch(context, false);
});

void test("paid admission releases a drained reservation when scratch removal fails", async context => {
  await checkPaidScratch(context, true);
});

async function checkPaidScratch(context: TestContext, removalFails: boolean) {
  if (process.platform !== "darwin" && process.platform !== "linux") return context.skip("Requires native review admission");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-paid-scratch-")));
  const directory = join(root, "admission"), nodeId = "scratch-fixture";
  context.after(() => rmSync(root, { recursive: true, force: true }));
  await provisionReviewAdmission(nodeId, directory);
  const service = { directory, nodeId, uid: process.geteuid!() };
  const timers = new Map<() => void, number>();
  let now = 0;
  const window = { executeUntil: 1_000, drainUntil: 2_000, now: () => now, schedule(deadline: number, callback: () => void) {
    timers.set(callback, deadline);
    return () => { timers.delete(callback); };
  } };
  let scratch: string | undefined;
  const realRemove = fsPromises.rm;
  const remove = context.mock.method(fsPromises, "rm", (path: string, options: Parameters<typeof realRemove>[1]) => {
    if (path !== `${scratch}.retired`) return realRemove(path, options);
    if (removalFails) return Promise.reject(new Error("Fixture could not remove scratch"));
    now = window.executeUntil + 1;
    for (const [callback, deadline] of timers) if (deadline <= now) callback();
    return realRemove(path, options);
  });
  syncBuiltinESMExports();
  const outcome = (error: unknown) => error instanceof Error ? error.message : String(error);
  try {
    const result = await ReviewAdmission.runPaid(service, "scratch", "fixture:fixture", window, context.signal, permit =>
      permit.supervise((gate, unverifiedDrain, signal, executionFinished) => {
        const supervisor = superviseJudgeSeat({ ...window, launchUntil: () => window.executeUntil, signal, gate, unverifiedDrain, executionFinished }, () => 0);
        return supervisor.finish(() => {
          scratch = supervisor.makeScratch("cairn-paid-scratch-");
          return Promise.resolve("decision");
        });
      })).catch(outcome);
    assert.equal(remove.mock.callCount(), 1);
    now = 0;
    const next = await ReviewAdmission.runPaid(service, "next", "fixture:fixture", window, context.signal,
      () => Promise.resolve("next review")).catch(outcome);
    assert.deepEqual([result, next, await ReviewAdmission.paidReservationSettled(service, "scratch")],
      [removalFails ? "Subscription judge scratch cleanup failed" : "decision", "next review", true]);
  } finally {
    remove.mock.restore();
    syncBuiltinESMExports();
    if (scratch) rmSync(`${scratch}.retired`, { recursive: true, force: true });
  }
}

void test("admission opens after the device number changes and still refuses a replaced file", {
  skip: process.platform !== "darwin" && process.platform !== "linux",
}, async context => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-identity-")));
  const directory = join(root, "admission");
  context.after(() => rmSync(root, { recursive: true, force: true }));
  await provisionReviewAdmission("identity-fixture", directory);
  const marker = join(directory, "installation.json");
  const recorded = JSON.parse(readFileSync(marker, "utf8")) as { database: string; lock: string };
  const rewrite = (change: (identity: string) => string) => writeFileSync(marker, JSON.stringify(
    { ...recorded, database: change(recorded.database), lock: change(recorded.lock) }));

  rewrite(identity => `${Number(identity.split(":")[0]) + 3}:${identity.split(":")[1]}`);
  (await ReviewAdmission.open(directory)).close();

  rewrite(identity => `${identity.split(":")[0]}:${BigInt(identity.split(":")[1]!) + 1n}`);
  await assert.rejects(ReviewAdmission.open(directory), /Review ownership unknown/u);
});

const posix = { skip: process.platform !== "darwin" && process.platform !== "linux" };

void test("a missing admission folder names the command that sets it up and creates nothing", posix, async context => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-unset-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "state", "admission"), message = "Review admission is not set up on this machine; run cairn review-panel activate";
  await assert.rejects(ReviewAdmission.open(directory), { message });
  const stderr = context.mock.method(process.stderr, "write", () => true);
  const window = { executeUntil: 1_000, drainUntil: 2_000, now: () => 0, schedule: () => () => {} };
  await assert.rejects(ReviewAdmission.runPaid({ directory, nodeId: "unset", uid: process.geteuid!() }, "judge", "fixture:fixture",
    window, context.signal, () => assert.fail("a judge was admitted")), { message });
  const written = stderr.mock.calls.map(call => String(call.arguments[0]));
  stderr.mock.restore();
  assert.deepEqual(written, [`${reviewAdmissionNotSetUp}\n`]);
  assert.equal(existsSync(join(root, "state")), false);
});

void test("an admission folder without its marker file keeps the ownership text", posix, async context => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "cairn-unmarked-")));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  await assert.rejects(ReviewAdmission.open(directory), { message: "Review ownership unknown" });
});

async function paidFixture(context: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "paid-restart-")));
  const directory = join(root, "admission");
  const service = { directory, nodeId: "paid-restart", uid: process.geteuid!() };
  await provisionReviewAdmission(service.nodeId, directory);
  const database = new DatabaseSync(join(directory, "admission.sqlite"));
  context.after(() => { database.close(); rmSync(root, { recursive: true, force: true }); });
  const window = { now: () => 0, executeUntil: readTestTimeout(), drainUntil: readTestTimeout() + DRAIN_MS };
  const admit = <Result,>(id: string, work: Parameters<typeof ReviewAdmission.runPaid<Result>>[5], profile = "fixture:fixture") =>
    ReviewAdmission.runPaid(service, id, profile, window, context.signal, work);
  const panel = (id: string) => database.prepare("SELECT * FROM panels WHERE id=?").get(`@paid:${id}`);
  const receipt = (id: string) => database.prepare("SELECT * FROM launches WHERE run=?").get(`@paid:${id}`);
  return { root, directory, service, database, window, admit, panel, receipt };
}

void test("paid receipts require explicit zero or a bound identity and accept each intent once", posix, async context => {
  const { admit, receipt, database } = await paidFixture(context);
  await admit("receipt", permit => permit.supervise(async gate => {
    await gate(record => {
      const pending = receipt("receipt");
      assert.equal(pending?.pid, null);
      assert.equal(pending?.birth, null);
      for (const [pid, birth] of [[undefined, undefined], [Number.NaN, null], [-1, null]] as const) {
        assert.throws(() => record(pid, birth), /Review ownership unknown/u);
      }
      assert.deepEqual(receipt("receipt"), pending);
      database.prepare("UPDATE launches SET role='preparation' WHERE id=?").run(Number(pending?.id));
      assert.throws(() => record(0, null), /Review ownership unknown/u);
      database.prepare("UPDATE launches SET role='paid-permit' WHERE id=?").run(Number(pending?.id));
      record(0, null);
      assert.deepEqual({ ...receipt("receipt") }, { ...pending, pid: 0 });
      assert.throws(() => record(0, null), /Review ownership unknown/u);
    });
  }));
});

void test("paid runner records a confirmed no-PID spawn failure under the cutoff", posix, async context => {
  const { admit, receipt, root } = await paidFixture(context);
  await admit("no-spawn", async permit => {
    const result = await permit.launch({ command: process.execPath, args: [], cwd: join(root, "missing"), env: {} },
      { record: () => assert.fail("A command started in a nonexistent directory"), finish: () => assert.fail("A command exited") });
    assert.equal(result.outcome.status, "unavailable");
    assert.equal(result.unverifiedDrain, undefined);
    assert.deepEqual([receipt("no-spawn")?.pid, receipt("no-spawn")?.birth], [0, null]);
  });
});

const noLaunchOptions = { ...posix, timeout: readTestTimeout(undefined, "hangCeilingMs") };

void test("paid supervisor records a zero receipt when it declines a cancelled launch", noLaunchOptions,
  context => checkSupervisorNoLaunchReceipt(context, true));

void test("paid supervisor records a zero receipt when authorization expires before handoff", noLaunchOptions,
  context => checkSupervisorNoLaunchReceipt(context, false));

async function checkSupervisorNoLaunchReceipt(context: TestContext, decline: boolean) {
  const { admit, receipt, root, window } = await paidFixture(context);
  await admit("skipped", permit => permit.supervise(async (gate, unverifiedDrain, signal) => {
    const cancellation = new AbortController();
    const gateEvents = new EventEmitter();
    const receiptReady = once(gateEvents, "paid permit settled", { signal: context.signal }).catch((error: unknown) => {
      throw new Error("Waiting for the skipped paid permit to settle", { cause: error });
    });
    let now = 0;
    const supervisor = superviseJudgeSeat({ ...window, signal, now: () => now, launchUntil: () => window.executeUntil,
      schedule: () => () => {}, unverifiedDrain,
      gate: (start, role) => gate(record => {
        assert.deepEqual([receipt("skipped")?.pid, receipt("skipped")?.birth], [null, null]);
        if (decline) cancellation.abort();
        const lifetime = start(record);
        if (!decline) now = window.executeUntil;
        return lifetime;
      }, role).finally(() => { gateEvents.emit("paid permit settled"); }),
    }, () => 0);
    const result = supervisor.finish(() => supervisor.run(
      { command: process.execPath, args: [], cwd: root, env: {} },
      { record: () => assert.fail("Unexpected seat output"), finish: () => assert.fail("Unexpected seat exit") },
      0, "seat", cancellation.signal));
    await Promise.all([receiptReady, assert.rejects(result, { code: decline ? "transport_failed" : "budget_exhausted" })]);
    assert.deepEqual([receipt("skipped")?.pid, receipt("skipped")?.birth], [0, null], "Known no-launch receipt stayed pending");
  }));
}

void test("paid runner withholds go and reaps the child after setup failure or receipt-time cancellation", posix, async context => {
  const { root, receipt, service, window } = await paidFixture(context);
  const register = Reflect.getOwnPropertyDescriptor(EventEmitter.prototype, "once")!.value as typeof EventEmitter.prototype.once;
  for (const fault of ["bind", "stdio", "cancel"]) {
    const cancellation = new AbortController();
    let launchedPid: number | undefined;
    let cut = false;
    let signalSent: Parameters<ChildProcess["kill"]>[0];
    const hook = context.mock.method(EventEmitter.prototype, "once", function (
      this: EventEmitter & ChildProcess, event: string | symbol, listener: (...args: unknown[]) => void,
    ) {
      if (event === "error" && this.spawnargs?.includes("paid-pre-go")) {
        launchedPid = this.pid;
        const kill = this.kill.bind(this);
        context.mock.method(this, "kill", (signal?: Parameters<ChildProcess["kill"]>[0]) => { signalSent = signal; return kill(signal); });
        if (fault === "bind") {
          Object.defineProperty(this, "pid", { value: 2 ** 31 - 2, configurable: true });
          register.call(this, "exit", () => { Object.defineProperty(this, "pid", { value: launchedPid }); });
        }
        if (fault === "stdio") {
          this.stdio[3]?.destroy();
          (this.stdio as unknown[])[3] = null;
        }
      }
      return register.call(this, event, listener);
    });
    try {
      const signal = AbortSignal.any([context.signal, cancellation.signal]);
      const work = ReviewAdmission.runPaid(service, fault, "fixture:fixture", { ...window, now() {
        if (fault === "cancel" && Number(receipt(fault)?.pid) > 0) {
          cut = true;
          cancellation.abort();
        }
        return 0;
      } }, signal, permit => permit.launch({
        command: process.execPath, cwd: root, env: {}, args: ["-e", "process.stdout.write('released')", "paid-pre-go"],
      }, { record: () => assert.fail("Child received go"), finish: () => assert.fail("Child completed") }));
      if (fault === "cancel") { await assert.rejects(work, { name: "AbortError" }); assert.ok(cut); }
      else assert.equal((await work).outcome.status, fault === "bind" ? "harness_error" : "unavailable");
      assert.equal(signalSent, "SIGKILL", fault);
      assert.ok(launchedPid && preparationGroupGone(launchedPid), fault);
      assert.equal(await ReviewAdmission.paidReservationSettled(service, fault), true);
    } finally { hook.mock.restore(); }
  }
});

type LaunchPath = "permit launch" | "judge supervisor handoff" | "review preparation" | "scorer transport" | "unsupervised transport";
type ConnectorStop = "before receipt" | "after receipt" | "hold after receipt" | "keep running";
type ConnectorOptions = { path?: LaunchPath; stop: ConnectorStop; route?: unknown; endpoint?: string };

const moduleUrl = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);

/** A connector in a paid round that stops inside the launch record callback. */
function paidConnector(context: TestContext, fixture: Awaited<ReturnType<typeof paidFixture>>,
  { path = "review preparation", stop, route, endpoint }: ConnectorOptions) {
  const { root, directory, service, window } = fixture;
  const pidFile = join(root, "child-pid"), marker = join(root, "ran");
  const keepAlive = stop === "keep running" ? 'new (require("node:worker_threads").MessageChannel)().port1.on("message", () => {})' : "";
  const script = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran"); ${keepAlive}`;
  const code = `
    import { readFileSync, writeFileSync, writeSync } from "node:fs";
    import { ReviewAdmission } from ${moduleUrl("../src/review-admission/admission.ts")};
    import { superviseJudgeSeat } from ${moduleUrl("../src/judge-seat-supervisor.ts")};
    import { runReviewPreparation } from ${moduleUrl("../src/seat-cli-process.ts")};
    import { openSeatTransport } from ${moduleUrl("../src/seat-transport.ts")};
    const record = ReviewAdmission.prototype.recordPaidLaunch;
    ReviewAdmission.prototype.recordPaidLaunch = function (...args) {
      if (${JSON.stringify(stop)} !== "before receipt") record.apply(this, args);
      writeFileSync(${JSON.stringify(pidFile)}, String(args[2]));
      if (${JSON.stringify(stop)}.endsWith("receipt")) {
        if (${JSON.stringify(stop)} === "hold after receipt") { writeSync(1, "ready"); readFileSync(0); }
        process.kill(process.pid, "SIGKILL");
      }
    };
    const window = { now: () => 0, executeUntil: ${window.executeUntil}, drainUntil: ${window.drainUntil},
      schedule: () => () => {}, launchUntil: () => ${window.executeUntil} };
    const command = { command: process.execPath, args: ["-e", ${JSON.stringify(script)}], cwd: ${JSON.stringify(root)}, env: {} };
    const capture = { record() {}, finish: () => ({ status: "no_output", reason: "fixture complete", usage: null }) };
    const route = ${JSON.stringify(route ?? null)}, endpoint = ${JSON.stringify(endpoint ?? null)};
    await ReviewAdmission.runPaid(${JSON.stringify(service)}, "old", "fixture:fixture", window, new AbortController().signal, permit => {
      const path = ${JSON.stringify(path)};
      if (path === "permit launch") return permit.launch(command, capture);
      return permit.supervise((gate, unverifiedDrain, signal) => {
        if (path === "review preparation") return runReviewPreparation({ ...command, limit: 1024 }, signal, gate);
        if (path === "judge supervisor handoff") {
          const supervisor = superviseJudgeSeat({ ...window, signal, gate, unverifiedDrain }, () => 0);
          return supervisor.finish(() => supervisor.run(command, capture, 0, "seat", signal));
        }
        const send = openSeatTransport(route, new URL(endpoint), signal, gate, unverifiedDrain, path === "scorer transport");
        return send(endpoint, { method: "POST", body: "{}" });
      });
    });
  `;
  const ready = Promise.withResolvers<void>();
  const owner = startToolProcess({ command: process.execPath, args: ["--input-type=module", "-e", code, directory], cwd: root,
    env: { TMPDIR: root }, signal: context.signal, receive: () => ready.resolve(), disconnected: error => ready.reject(error ?? new Error("Connector exited")) });
  ready.promise.catch(() => {});
  context.after(async () => { owner.close(); await owner.exited; });
  const childPid = () => Number(readFileSync(pidFile, "utf8"));
  async function until(done: () => boolean) {
    while (!done()) { context.signal.throwIfAborted(); await checkpoint(); }
  }
  async function ended() {
    await owner.exited;
    await until(() => preparationGroupGone(childPid()));
  }
  return { owner, ready: ready.promise, childPid, ended, until, marker };
}

function panelHost(now: () => number = () => Number(process.hrtime.bigint() / 1_000_000n),
  inspect: (pid: number) => string = reviewProcessIdentity) {
  return { boot: reviewBootIdentity(), now, wall: Date.now, inspect };
}

async function panelAdmission(context: TestContext, directory: string, host: ReturnType<typeof panelHost>) {
  const admission = await ReviewAdmission.open(directory, host);
  context.after(() => admission.close());
  return admission;
}

void test("a live round keeps its place while this process reads the capacity, and loses it at its end time", posix, async context => {
  const { directory, service, admit } = await paidFixture(context);
  let now = 0;
  const owner = await panelAdmission(context, directory, panelHost(() => now));
  assert.deepEqual(owner.admit("live", "fixture:fixture", "request"), { kind: "queued" });
  await owner.grant("live", context.signal, undefined, undefined, 1_000);
  const next = await panelAdmission(context, directory, panelHost(() => now));
  for (let read = 0; read < 2; read += 1) {
    assert.equal((await ReviewAdmission.readCapacity(service, panelHost(() => now))).activity?.activePanelCount, 1);
    assert.deepEqual(next.lookup("live", "request"), { kind: "wait" });
  }
  const stored = () => owner.lookup("live", "request");
  now += 1_000 + reviewReservationMarginMs;
  assert.equal((await ReviewAdmission.readCapacity(service, panelHost(() => now))).activity?.activePanelCount, 0);
  await next.reserve("after", "fixture:fixture", context.signal);
  assert.deepEqual(stored(), { kind: "finished", result: { exitCode: 2, stdout: "", stderr: "Review run live ended without a result" } });
  await assert.rejects(owner.finish("live", true, { exitCode: 0, stdout: "late", stderr: "" }), { message: reviewRanPastEnd });
  assert.deepEqual(stored(), { kind: "finished", result: { exitCode: 2, stdout: "", stderr: "Review run live ended without a result" } });
  await next.finish("after", true);
  assert.equal(await admit("judge", () => Promise.resolve("granted")), "granted");
});

void test("a launch starts no program when the end time passes while it takes the launch lock", posix, async context => {
  const { directory } = await paidFixture(context);
  let now = 0;
  const owner = await panelAdmission(context, directory, panelHost(() => now));
  await owner.reserve("late", "fixture:fixture", context.signal, undefined, 1_000);
  const cancellation = new AbortController();
  let checks = 0;
  // The second look at the signal is the one made inside the launch lock.
  context.mock.method(cancellation.signal, "throwIfAborted", () => {
    if (++checks === 2) now = 1_000 + reviewReservationMarginMs;
  });
  await assert.rejects(owner.launch("late", cancellation.signal, () => assert.fail("a program started past the end time")),
    { message: reviewRanPastEnd });
});

void test("an unproven end frees the place while the owner lives", posix, async context => {
  const { directory, admit } = await paidFixture(context);
  const owner = await panelAdmission(context, directory, panelHost());
  await owner.reserve("unproven", "fixture:fixture", context.signal);
  await owner.launch("unproven", context.signal, record => record(2 ** 31 - 2));
  await owner.finish("unproven", false);
  await owner.reserve("next", "fixture:fixture", context.signal);
  await owner.finish("next", true);
  assert.equal(await admit("judge", () => Promise.resolve("granted")), "granted");
  assert.deepEqual(readdirSync(directory).filter(name => name.endsWith(".lock") && name !== "launch.lock"), []);
});

void test("a store of the version before is read as it is, and a judge's open upgrades it and drops its rows", posix, async context => {
  const { service, database, panel, admit } = await paidFixture(context);
  database.exec("ALTER TABLE panels DROP COLUMN lock; ALTER TABLE panels DROP COLUMN ends; PRAGMA user_version=2");
  database.prepare("INSERT INTO panels (id,boot,pid,birth,profile,phase) VALUES ('old',?,?,?,'fixture:fixture','unresolved')")
    .run(reviewBootIdentity(), process.pid, reviewProcessIdentity(process.pid));
  assert.equal((await ReviewAdmission.readCapacity(service)).activity?.activePanelCount, 0);
  assert.equal(await admit("judge", () => Promise.resolve("granted")), "granted");
  assert.equal(panel("old"), undefined);
  assert.equal(database.prepare("SELECT 1 FROM panels WHERE id='old'").get(), undefined);
});

void test("a store with rows but no table for request notes opens, keeps its rows and keeps the first note", posix, async context => {
  const { directory, database } = await paidFixture(context);
  const owner = await panelAdmission(context, directory, panelHost());
  owner.admit("kept", "fixture:fixture", "request");
  database.exec("DROP TABLE request_notes");
  const next = await panelAdmission(context, directory, panelHost());
  assert.deepEqual(next.lookup("kept", "request"), { kind: "wait" });
  next.keepNote("kept", "request", "first");
  next.keepNote("kept", "request", "second");
  assert.deepEqual([next.note("kept", "request"), next.note("kept", "other")], ["first", undefined]);
});

for (const entry of ["reserve", "admit then grant"] as const) {
  void test(`an ordinary panel through ${entry} is admitted after a connector dies before recording its launch`, noLaunchOptions, async context => {
    const fixture = await paidFixture(context);
    const connector = paidConnector(context, fixture, { stop: "before receipt" });
    await connector.ended();
    assert.equal(fixture.receipt("old")?.pid, null);
    const admission = await panelAdmission(context, fixture.directory, panelHost());
    if (entry === "reserve") await admission.reserve("panel", "fixture:fixture", context.signal);
    else {
      assert.deepEqual(admission.admit("panel", "fixture:fixture", "request"), { kind: "queued" });
      await admission.grant("panel", context.signal);
    }
    assert.equal(fixture.panel("old"), undefined);
    await admission.finish("panel", true);
    assert.equal(await fixture.admit("next", () => Promise.resolve("granted")), "granted");
  });
}

void test("a new ordinary panel is admitted once a dead connector's recorded process is gone", noLaunchOptions, async context => {
  const fixture = await paidFixture(context);
  const connector = paidConnector(context, fixture, { stop: "after receipt" });
  await connector.ended();
  assert.equal(fixture.receipt("old")?.pid, connector.childPid());
  const admission = await panelAdmission(context, fixture.directory, panelHost());
  for (const id of ["first", "second"]) {
    assert.deepEqual(admission.admit(id, "fixture:fixture", `request-${id}`), { kind: "queued" });
    await admission.grant(id, context.signal);
    await admission.finish(id, true);
  }
  assert.equal(fixture.panel("old"), undefined);
});

void test("a panel already waiting is admitted when the connector holding the machine dies", noLaunchOptions, async context => {
  const fixture = await paidFixture(context);
  const connector = paidConnector(context, fixture, { stop: "hold after receipt" });
  await connector.ready;
  const held = fixture.panel("old");
  const admission = await panelAdmission(context, fixture.directory, panelHost());
  // A judge takes no slot, so another panel is what keeps this one waiting.
  await admission.reserve("ahead", "fixture:fixture", context.signal);
  admission.enqueue("panel", "fixture:fixture");
  const granted = admission.grant("panel", context.signal);
  granted.catch(() => {});
  assert.ok(fixture.panel("old"));
  process.kill(Number(held?.pid), "SIGKILL");
  await connector.ended();
  await admission.finish("ahead", true);
  await granted;
  assert.equal(fixture.panel("old"), undefined);
});

void test("a reviewer left by a dead owner is stopped by the next caller", noLaunchOptions, async context => {
  const fixture = await paidFixture(context);
  const connector = paidConnector(context, fixture, { stop: "keep running" });
  await connector.until(() => existsSync(connector.marker));
  const orphanPid = connector.childPid();
  context.after(() => { if (!preparationGroupGone(orphanPid)) process.kill(-orphanPid, "SIGKILL"); });
  connector.owner.close();
  await connector.owner.exited;
  const admission = await panelAdmission(context, fixture.directory, panelHost());
  await admission.reserve("panel", "fixture:fixture", context.signal);
  await connector.until(() => preparationGroupGone(orphanPid));
  assert.equal(preparationGroupGone(orphanPid), true);
});

/** A reviewer in its own group; an answer proves that nothing killed it. */
async function echoReviewer(context: TestContext, root: string) {
  const started = Promise.withResolvers<number>();
  let answered = Promise.withResolvers<void>();
  const reviewer = startToolProcess({ command: process.execPath, args: ["-e", "process.stdin.pipe(process.stdout)"], cwd: root, env: {},
    signal: context.signal, record: pid => started.resolve(pid!), receive: () => answered.resolve(),
    disconnected: error => answered.reject(error ?? new Error("Reviewer exited")) });
  context.after(async () => { reviewer.close(); await reviewer.exited; });
  const echo = async () => { answered = Promise.withResolvers<void>(); reviewer.send("ping"); await answered.promise; };
  const pid = await started.promise;
  await echo();
  return { reviewer, pid, echo };
}

void test("a row replaced between the look and the cleanup keeps its programs", posix, async context => {
  const { root, directory, database } = await paidFixture(context);
  const { pid, echo } = await echoReviewer(context, root);
  let now = 0;
  const owner = await panelAdmission(context, directory, panelHost(() => now));
  await owner.reserve("again", "fixture:fixture", context.signal, undefined, 1_000);
  now = 1_000 + reviewReservationMarginMs;
  let replaced = false;
  // The clock is read to judge the old row over, which is between the look and the cleanup.
  const next = await panelAdmission(context, directory, panelHost(() => {
    if (!replaced) {
      replaced = true;
      database.exec("DELETE FROM panels WHERE id='again'");
      database.prepare(`INSERT INTO panels (id,boot,pid,birth,profile,phase,lock,ends)
        VALUES ('again',?,?,'','fixture:fixture','running','review-new.lock',?)`).run(reviewBootIdentity(), process.pid, 2 * now);
      database.prepare("INSERT INTO launches (run,pid,birth) VALUES ('again',?,?)").run(pid, inspectReviewProcess(pid)!.birth);
    }
    return now;
  }));
  next.lookup("other", "request");
  assert.equal(replaced, true);
  assert.notEqual(database.prepare("SELECT 1 FROM panels WHERE id='again'").get(), undefined);
  await echo();
});

void test("a judge with no drain time left looks at no program, and the next one stops it", posix, async context => {
  const { root, directory, service, database, window, admit } = await paidFixture(context);
  const { reviewer, pid, echo } = await echoReviewer(context, root);
  const birth = inspectReviewProcess(pid)!.birth;
  let now = 0;
  await assert.rejects(ReviewAdmission.runPaid(service, "overdue", "fixture:fixture", { ...window, now: () => now, schedule: () => () => {} },
    context.signal, permit => permit.supervise(async gate => {
      await gate(record => record(pid, birth));
      now = window.drainUntil;
    })), { name: "TimeoutError" });
  const rows = () => database.prepare("SELECT seq, lock FROM panels").all() as Array<{ seq: number; lock: string }>;
  const records = () => database.prepare("SELECT 1 FROM launches WHERE pid=?").all(pid).length;
  const [left] = rows();
  assert.ok(left);
  assert.equal(records(), 1);
  assert.equal(reservationLockHeld(directory, left.lock), false);
  await echo();
  await admit("overdue", async () => {
    await reviewer.exited;
    assert.deepEqual(rows().map(row => row.seq === left.seq), [false]);
    assert.equal(records(), 0);
  });
});

void test("a judge whose drain time ends between two looks keeps both records until the next one", posix, async context => {
  const { root, directory, service, database, window, admit } = await paidFixture(context);
  const programs = [await echoReviewer(context, root), await echoReviewer(context, root)];
  const [first, second] = programs;
  assert.ok(first && second);
  let now = 0;
  const signal = process.kill.bind(process);
  // The clock passes the drain end with the first program's signal.
  const kill = context.mock.method(process, "kill", (pid: number, name?: string | number) => {
    if (name === "SIGKILL" && Math.abs(pid) === first.pid) now = window.drainUntil;
    return signal(pid, name);
  });
  await Promise.allSettled([ReviewAdmission.runPaid(service, "halfway", "fixture:fixture",
    { ...window, now: () => now, schedule: () => () => {} }, context.signal, permit => permit.supervise(async gate => {
      for (const { pid } of programs) await gate(record => record(pid, inspectReviewProcess(pid)!.birth));
    }))]);
  kill.mock.restore();
  const rows = () => database.prepare("SELECT seq, lock FROM panels").all() as Array<{ seq: number; lock: string }>;
  const records = () => programs.filter(({ pid }) => database.prepare("SELECT 1 FROM launches WHERE pid=?").get(pid)).length;
  const [left] = rows();
  assert.ok(left);
  assert.equal(records(), 2);
  assert.equal(reservationLockHeld(directory, left.lock), false);
  await first.reviewer.exited;
  await second.echo();
  await admit("halfway", async () => {
    await second.reviewer.exited;
    assert.deepEqual(rows().map(row => row.seq === left.seq), [false]);
    assert.equal(records(), 0);
  });
});

for (const recorded of [true, false]) {
  const outcome = recorded ? "is stopped when the round gives up its place" : "is left alone when its identity is not the recorded one";
  void test(`a round's reviewer that leads its group ${outcome}`, posix, async context => {
    const { root, directory, database } = await paidFixture(context);
    const owner = await panelAdmission(context, directory, panelHost());
    const { reviewer, pid, echo } = await echoReviewer(context, root);
    await owner.reserve("round", "fixture:fixture", context.signal);
    await owner.launch("round", context.signal, record => record(pid));
    if (!recorded) database.exec("UPDATE launches SET birth='another'");
    await owner.finish("round", false);
    // A killed process cannot answer, so an answer is proof that no signal was sent.
    if (recorded) {
      await reviewer.exited;
      assert.equal(preparationGroupGone(pid), true);
    } else await echo();
  });
}

void test("a seat POST gives curl a time limit just past what is left of its budget", posix, async context => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-post-limit-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const server = createHttpServer((request, response) => { request.resume(); response.end("{}"); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => { server.closeAllConnections(); server.close(); });
  const base = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`);
  const endpoint = new URL("/v1/chat/completions", base);
  const route = { kind: "gateway" as const, baseUrl: base.href,
    credentialHeaderFile: writeOwnerCredential(createCredentialDirectory(root), "gateway", endpoint, "fixture-only") };
  const launched: string[][] = [];
  const register = Reflect.getOwnPropertyDescriptor(EventEmitter.prototype, "once")!.value as typeof EventEmitter.prototype.once;
  const hook = context.mock.method(EventEmitter.prototype, "once", function (
    this: EventEmitter & ChildProcess, event: string | symbol, listener: (...args: unknown[]) => void,
  ) {
    if (this.spawnargs?.includes(endpoint.href) && !launched.includes(this.spawnargs)) launched.push(this.spawnargs);
    return register.call(this, event, listener);
  });
  const budget = 600_000;
  const send = openSeatTransport(route, endpoint, context.signal, undefined, undefined, false, undefined, undefined,
    { deadline: Date.now() + budget });
  await send(endpoint.href, { method: "POST", body: "{}" }).finally(() => hook.mock.restore());
  const limit = Number(launched[0]?.[launched[0].indexOf("--max-time") + 1]);
  // The margin is a few seconds; the lower bound allows for the time the request took to start.
  assert.ok(limit > budget / 2_000 && limit <= budget / 1_000 + 5, String(limit));
});

void test("a held lock stays held when nothing else refers to it", posix, async context => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "cairn-lock-")));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  setFlagsFromString("--expose-gc");
  const collect = runInNewContext("gc") as () => void;
  const { name } = takeReservationLock(directory);
  // A collected handle closes on a later turn.
  for (let turn = 0; turn < 3; turn += 1) { collect(); await checkpoint(); }
  assert.equal(reservationLockHeld(directory, name), true);
});

/** Puts the retry wait on a stepped clock; the sync is what carries the mock into the module's own import. */
function stepRetryWaits(context: TestContext) {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  syncBuiltinESMExports();
  context.after(() => { context.mock.timers.reset(); syncBuiltinESMExports(); });
}

void test("an active calibration step refuses a judge, and a judge starts once it is done", posix, async context => {
  const { directory, database, admit } = await paidFixture(context);
  const admission = await ReviewAdmission.open(directory, { ...panelHost(),
    observeLaunches: () => ({ complete: true, live: [], baseline: { identities: new Set<string>(), groups: new Set<number>() } }) });
  context.after(() => admission.close());
  await admission.reserveCalibration({ approval: "fixture", maxConcurrentPanels: 1, totalStarts: 1, spacingMs: 0,
    durationMs: 60_000, recoveryMs: 1 }, context.signal);
  await assert.rejects(admit("during", () => assert.fail("a judge ran inside the measurement")), ReviewCapacityUnavailable);
  database.exec("UPDATE steps SET phase='done'");
  assert.equal(await admit("after", () => Promise.resolve("granted")), "granted");
});

void test("calibration starts while a skipped panel still holds its request ID", posix, async context => {
  const { directory, database } = await paidFixture(context);
  const admission = await ReviewAdmission.open(directory, { ...panelHost(),
    observeLaunches: () => ({ complete: true, live: [], baseline: { identities: new Set(), groups: new Set() } }) });
  context.after(() => admission.close());
  const stop = new AbortController();
  assert.deepEqual(admission.admit("pending-skip", null, "skip"), { kind: "queued" });
  const started = admission.reserveCalibration({ approval: "fixture", maxConcurrentPanels: 1, totalStarts: 1, spacingMs: 0,
    durationMs: readTestTimeout(), recoveryMs: 1 }, stop.signal);
  try {
    assert.equal(database.prepare("SELECT phase FROM steps").get()?.phase, "active");
    assert.deepEqual(admission.lookup("pending-skip", "skip"), { kind: "wait" });
  } finally {
    stop.abort();
    await Promise.allSettled([started]);
  }
});

void test("a judge waits a quarter second between tries", posix, async context => {
  const { database, admit } = await paidFixture(context);
  database.exec("BEGIN IMMEDIATE");
  let refused = false;
  const exec = Reflect.get(DatabaseSync.prototype, "exec");
  context.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    try { exec.call(this, sql); }
    catch (error) { refused = true; throw error; }
  });
  stepRetryWaits(context);
  let done = false;
  const running = admit("waits", () => Promise.resolve("granted")).finally(() => { done = true; });
  while (!refused) await checkpoint();
  database.exec("ROLLBACK");
  context.mock.timers.tick(249);
  await checkpoint();
  assert.equal(done, false);
  context.mock.timers.tick(1);
  assert.equal(await running, "granted");
});

for (const path of ["permit launch", "judge supervisor handoff", "review preparation"] as const) {
  void test(`a connector that dies inside the ${path} record callback never runs the command`, noLaunchOptions, async context => {
    const fixture = await paidFixture(context);
    const connector = paidConnector(context, fixture, { path, stop: "before receipt" });
    await connector.ended();
    assert.equal(fixture.receipt("old")?.pid, null);
    assert.equal(existsSync(connector.marker), false);
  });
}

for (const path of ["scorer transport", "unsupervised transport"] as const) {
  void test(`a connector that dies inside the ${path} record callback sends no request`, noLaunchOptions, async context => {
    const fixture = await paidFixture(context);
    const requests: string[] = [];
    const server = createHttpServer((request, response) => { requests.push(request.url ?? ""); request.resume(); response.end("{}"); });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    context.after(() => { server.closeAllConnections(); server.close(); });
    let connections = 0;
    server.on("connection", () => { connections += 1; });
    const base = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`);
    const endpoint = new URL("/v1/chat/completions", base);
    const route = { kind: "gateway" as const, baseUrl: base.href,
      credentialHeaderFile: writeOwnerCredential(createCredentialDirectory(fixture.root), "gateway", endpoint, "fixture-only") };
    const connector = paidConnector(context, fixture, { path, stop: "before receipt", route, endpoint: endpoint.href });
    await connector.ended();
    assert.equal(fixture.receipt("old")?.pid, null);
    // The killed connector cannot remove its relay folder, so it must be one this test removes.
    assert.ok(readdirSync(fixture.root).some(name => name.startsWith("csl-")), "Relay folder left in the shared temp folder");
    // Our own request proves the endpoint was reachable and has seen everything sent before it.
    await (await fetch(new URL("/probe", base))).text();
    assert.deepEqual([connections, requests], [1, ["/probe"]]);
  });
}

void test("a review group that ignores SIGTERM is killed", { skip: process.platform === "win32", timeout: readTestTimeout() }, async context => {
  const ready = Promise.withResolvers<number>();
  const server = createServer(socket => socket.once("data", data => ready.resolve(Number(data.toString()))));
  context.after(() => server.close());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const script = `process.on("SIGTERM", () => {}); require("node:net").connect(${(server.address() as AddressInfo).port}, "127.0.0.1").write(String(process.pid)); setInterval(() => {}, 60_000);`;
  const gate: SeatProcessGate = start => Promise.resolve(start(() => undefined));
  const stop = new AbortController();
  const run = runReviewPreparation({ command: process.execPath, args: ["-e", script], cwd: tmpdir(), env: process.env, limit: 1024,
    unverifiedDrain: () => undefined }, stop.signal, gate);
  const stopped = assert.rejects(run, { code: null });
  const pid = await ready.promise;
  context.after(() => { if (!preparationGroupGone(pid)) process.kill(-pid, "SIGKILL"); });
  context.mock.timers.enable({ apis: ["setTimeout"] });
  stop.abort();
  context.mock.timers.tick(DRAIN_MS / 3);
  await stopped;
  assert.equal(preparationGroupGone(pid), true);
});

void test("only the running command's successful macOS birth is reused", { skip: process.platform !== "darwin" }, () => {
  const asked: number[] = [];
  const otherPid = process.pid + 1;
  const inspect = cacheOwnDarwinBirth(pid => {
    asked.push(pid);
    if (pid === otherPid) return "darwin:20";
    return asked.length === 1 ? "unknown" : asked.length === 2 ? "dead" : "darwin:10";
  });
  assert.deepEqual([inspect(process.pid), inspect(process.pid), inspect(process.pid), inspect(process.pid), inspect(process.pid, 0)],
    ["unknown", "dead", "darwin:10", "darwin:10", "unknown"]);
  assert.deepEqual([inspect(otherPid), inspect(otherPid)], ["darwin:20", "darwin:20"]);
  assert.deepEqual(asked, [process.pid, process.pid, process.pid, otherPid, otherPid]);
});
