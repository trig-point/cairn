import assert from "node:assert/strict";
import { linkSync, lstatSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setImmediate as checkpoint } from "node:timers/promises";
import { provisionReviewAdmission, ReviewAdmission } from "../src/review-admission/admission.ts";
import { privateReviewFile, reviewProcessIdentity, withReviewLaunchLock } from "../src/review-admission/admission-host.ts";
import { currentCredentialBoot } from "../src/seat-credential.ts";
import { startToolProcess } from "../src/seat-stdio.ts";
import { profileScratchParent } from "../../../test-support/fixture-privacy.mts";

const windows = { skip: process.platform !== "win32" };
const nodeId = "review-fixture";
const boot = "fixture-boot";
const host = { boot, now: () => 0, wall: () => 0, inspect: reviewProcessIdentity };

void test("Windows credential boot preserves the platform boot identity", windows, () => {
  assert.match(currentCredentialBoot(), /^[1-9]\d*\/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}Z$/u);
});

function scratch(context: TestContext, parent = tmpdir()) {
  const root = mkdtempSync(join(parent, "cairn-review-windows-"));
  const controllers: Array<{ close(): void; exited: Promise<void> }> = [];
  context.after(async () => {
    for (const controller of controllers) controller.close();
    await Promise.all(controllers.map(controller => controller.exited));
    rmSync(root, { recursive: true, force: true });
  });
  return { root, directory: join(root, "admission"), controllers };
}

const admissionUrl = new URL("../src/review-admission/admission.ts", import.meta.url).href;
const jobUrl = new URL("../src/review-job-windows.ts", import.meta.url).href;
const hostUrl = new URL("../src/review-admission/admission-host.ts", import.meta.url).href;

function contender(context: TestContext, fixture: ReturnType<typeof scratch>, id: string, mode = "reserve", slots = 1) {
  const messages = new Map<string, ReturnType<typeof Promise.withResolvers<number>>>();
  for (const event of ["queued", "waiting", "granted", "worker", "running"]) messages.set(event, Promise.withResolvers<number>());
  let pending = "";
  const disconnected = Promise.withResolvers<Error>();
  const tool = startToolProcess({ command: process.execPath, cwd: fixture.root, env: process.env, signal: context.signal,
    args: ["--input-type=module", "-e", `
      import { once } from "node:events";
      import { join } from "node:path";
      import { DatabaseSync } from "node:sqlite";
      import { ReviewAdmission } from ${JSON.stringify(admissionUrl)};
      import { reviewProcessIdentity } from ${JSON.stringify(hostUrl)};
      const [directory, id, mode, boot, slots] = process.argv.slice(1);
      const send = (event, pid = process.pid) => console.log(event, pid);
      const finish = once(process.stdin, "data");
      if (mode === "lock") {
        const database = new DatabaseSync(join(directory, "launch.lock"));
        database.exec("BEGIN IMMEDIATE");
        send("granted");
        await finish;
        database.exec("ROLLBACK");
        database.close();
        process.stdin.pause();
      } else {
        const signal = new AbortController().signal;
        let now = 0;
        const step = mode === "run" ? 40_000 : mode === "launch" || mode === "job" ? 0 : 2_000;
        // Past the start spacing, and never far enough to reach a row's end time.
        const admission = await ReviewAdmission.open(directory, { boot, now: () => now = Math.min(now + step, 1_400_000),
          wall: () => 0, inspect: reviewProcessIdentity });
        admission.panelSlots = Number(slots);
        const stderr = process.stderr.write.bind(process.stderr);
        process.stderr.write = line => {
          if (line.startsWith("Waiting for review capacity")) {
            const held = /PID (\\d+)/u.exec(line);
            send("waiting", Number(held?.[1]));
          }
          return stderr(line);
        };
        admission.enqueue(id, "seats-" + id);
        send("queued");
        await admission.grant(id, signal);
        if (mode === "launch" || mode === "run") await admission.launch(id, signal, record => record(process.pid));
        if (mode === "run") admission.endBurst(id);
        if (mode === "job") {
          const { runWindowsReviewJob } = await import(${JSON.stringify(jobUrl)});
          await admission.launch(id, signal, record => runWindowsReviewJob({
            command: process.env.ComSpec, args: ["/d", "/c", "ping", "-n", "3600", "127.0.0.1"], cwd: process.cwd(),
            deadline: Date.now() + 150_000, capture: ({ stdout, stderr }) => { stdout.once("data", () => send("running")); stdout.resume(); stderr.resume(); },
            record: pid => {
              record(pid);
              if (pid !== undefined) send("worker", pid);
            },
          }, signal).then(job => {
            if (!job.started) console.log("refused", JSON.stringify(String(job.failure)));
          }));
        }
        send("granted");
        await finish;
        await admission.finish(id, true);
        admission.close();
        process.stdin.pause();
      }
    `, fixture.directory, id, mode, boot, String(slots)],
    receive(chunk) {
      pending += chunk.toString();
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        const [event, pid] = line.trim().split(" ");
        if (event === "refused") disconnected.resolve(new Error(`Review job did not start: ${line.trim().slice(event.length + 1)}`));
        messages.get(event!)?.resolve(Number(pid));
      }
    }, disconnected: error => disconnected.resolve(error ?? new Error(`Review fixture ${id} exited`)),
  });
  fixture.controllers.push(tool);
  return { tool, async next(event: string) {
    const message = messages.get(event);
    assert.ok(message);
    return Promise.race([message.promise, disconnected.promise.then(error => { throw error; })]);
  } };
}

async function shortPath(context: TestContext, cwd: string): Promise<string> {
  const command = process.env.ComSpec;
  assert.ok(command, "Windows command interpreter unavailable");
  const result = Promise.withResolvers<string>();
  let pending = "";
  const child = startToolProcess({ command, cwd, env: process.env, signal: context.signal,
    args: ["/d", "/c", "for", "%I", "in", "(.)", "do", "@echo", "%~sI", "&", "pause", ">", "nul"],
    receive(chunk) {
      pending += chunk.toString();
      const newline = pending.indexOf("\n");
      if (newline !== -1) result.resolve(pending.slice(0, newline).trim());
    },
    disconnected: error => result.reject(error ?? new Error("Windows short path lookup exited")),
  });
  try { return await result.promise; }
  finally { child.close(); await child.exited; }
}

function readPhase(directory: string, id: string) {
  const database = new DatabaseSync(join(directory, "admission.sqlite"), { readOnly: true });
  try { return database.prepare("SELECT phase FROM panels WHERE id=?").get(id)?.phase; }
  finally { database.close(); }
}

void test("Windows refuses a replacement lock file opened before BEGIN IMMEDIATE", windows, context => {
  const { root } = scratch(context);
  const file = join(root, "launch.lock");
  writeFileSync(file, "");
  const identity = privateReviewFile(file);
  const sqlite = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  const replaceBeforeOpen = context.mock.method(sqlite, "DatabaseSync", class extends DatabaseSync {
    constructor(path: string) {
      assert.equal(path, file);
      renameSync(file, join(root, "displaced.lock"));
      writeFileSync(file, "");
      super(path);
    }
  });
  let entered = false;
  assert.throws(() => withReviewLaunchLock(file, identity, () => { entered = true; }), /^Error: Review launch lock unavailable$/u);
  assert.equal(entered, false);
  assert.equal(replaceBeforeOpen.mock.callCount(), 1);
});

void test("Windows refuses recording a worker after its pending launch row disappears", windows, async context => {
  const { directory } = scratch(context);
  await provisionReviewAdmission(nodeId, directory);
  const admission = await ReviewAdmission.open(directory, host);
  try {
    admission.enqueue("pending-row", "fixture");
    await admission.grant("pending-row", context.signal);
    await assert.rejects(admission.launch("pending-row", context.signal, async record => {
      await Promise.resolve();
      const database = new DatabaseSync(join(directory, "admission.sqlite"));
      try { assert.equal(database.prepare("DELETE FROM launches WHERE run=? AND pid IS NULL").run("pending-row").changes, 1); }
      finally { database.close(); }
      record(process.pid);
    }), /Review ownership unknown/u);
  } finally { admission.close(); }
});

void test("Windows grants the last review slot to one process at a time and names the holder", windows, async context => {
  const fixture = scratch(context);
  await provisionReviewAdmission(nodeId, fixture.directory);
  const first = contender(context, fixture, "first");
  const holder = await first.next("granted");
  const second = contender(context, fixture, "second");
  assert.notEqual(await second.next("queued"), holder);
  assert.equal(await Promise.race([second.next("waiting"), second.next("granted")]), holder);
  assert.equal(readPhase(fixture.directory, "first"), "reserved");
  assert.equal(readPhase(fixture.directory, "second"), "queued");
  first.tool.send("finish");
  await first.tool.exited;
  assert.notEqual(await second.next("granted"), holder);
  assert.equal(readPhase(fixture.directory, "first"), undefined);
  assert.equal(readPhase(fixture.directory, "second"), "reserved");
  second.tool.send("finish");
  await second.tool.exited;
  assert.equal(readPhase(fixture.directory, "second"), undefined);
});

void test("Windows runs panels with different seats together up to the setting and holds the next", windows, async context => {
  const fixture = scratch(context);
  await provisionReviewAdmission(nodeId, fixture.directory);
  const first = contender(context, fixture, "first", "run", 2);
  const holder = await first.next("granted");
  const second = contender(context, fixture, "second", "run", 2);
  await second.next("granted");
  const third = contender(context, fixture, "third", "run", 2);
  assert.equal(await Promise.race([third.next("waiting"), third.next("granted")]), holder);
  assert.equal(readPhase(fixture.directory, "third"), "queued");
  first.tool.send("finish");
  await first.tool.exited;
  await third.next("granted");
  for (const running of [second, third]) {
    running.tool.send("finish");
    await running.tool.exited;
  }
});

void test("Windows names no holder while only the start spacing holds a panel back", windows, async context => {
  const fixture = scratch(context);
  await provisionReviewAdmission(nodeId, fixture.directory);
  const first = contender(context, fixture, "first", "run", 2);
  await first.next("granted");
  const second = contender(context, fixture, "second", "reserve", 2);
  await second.next("queued");
  assert.ok(Number.isNaN(await Promise.race([second.next("waiting"), second.next("granted")])));
  first.tool.send("finish");
  await first.tool.exited;
});

void test("Windows launch lock excludes another process and preserves the lock file", windows, async context => {
  const fixture = scratch(context);
  const { root } = fixture;
  const file = join(root, "launch.lock");
  writeFileSync(file, "");
  const entry = lstatSync(file, { bigint: true });
  const identity = `${entry.dev}:${entry.ino}`;
  const holder = contender(context, { ...fixture, directory: root }, "holder", "lock");
  assert.notEqual(await holder.next("granted"), process.pid);
  assert.throws(() => withReviewLaunchLock(file, identity, () => assert.fail("lock entered"), 100), /Review launch lock unavailable/u);
  holder.tool.send("finish");
  await holder.tool.exited;
  assert.equal(withReviewLaunchLock(file, identity, () => "held", 100), "held");
  assert.throws(() => withReviewLaunchLock(file, `${entry.dev + 1n}:${entry.ino}`, () => assert.fail("wrong file entered")), /Review ownership unknown/u);
  const missing = `${file}.missing`;
  assert.throws(() => withReviewLaunchLock(missing, identity, () => assert.fail("missing file entered")), /ENOENT/u);
  assert.equal(lstatSync(missing, { throwIfNoEntry: false, bigint: true }), undefined);
  assert.equal(readFileSync(file).length, 0);
  linkSync(file, `${file}.linked`);
  assert.throws(() => withReviewLaunchLock(file, identity, () => assert.fail("hard link entered")), /Review ownership unknown/u);
});

void test("Windows reclaims a hard-killed review holder before any launch", windows, async context => {
  const fixture = scratch(context);
  await provisionReviewAdmission(nodeId, fixture.directory);
  const first = contender(context, fixture, "first");
  const holder = await first.next("granted");
  assert.equal(reviewProcessIdentity(holder), `win32pid:${holder}`);
  process.kill(holder, "SIGKILL");
  await first.tool.exited;
  assert.equal(reviewProcessIdentity(holder), "dead");
  assert.equal(reviewProcessIdentity(0), "unknown");
  const refusedSignal = context.mock.method(process, "kill", () => {
    throw Object.assign(new Error("Permission denied"), { code: "EPERM" });
  });
  try { assert.equal(reviewProcessIdentity(holder), "unknown"); }
  finally { refusedSignal.mock.restore(); }
  const admission = await ReviewAdmission.open(fixture.directory, host);
  try {
    await admission.reserve("second", "fixture", context.signal);
    assert.equal(readPhase(fixture.directory, "first"), undefined);
    assert.equal(readPhase(fixture.directory, "second"), "reserved");
    await admission.finish("second", true);
  } finally { admission.close(); }
});

void test("Windows frees a hard-killed holder's place after a launch", windows, async context => {
  const fixture = scratch(context);
  await provisionReviewAdmission(nodeId, fixture.directory);
  const first = contender(context, fixture, "first", "launch");
  const holder = await first.next("granted");
  process.kill(holder, "SIGKILL");
  await first.tool.exited;
  const admission = await ReviewAdmission.open(fixture.directory, host);
  try {
    await admission.reserve("second", "fixture", context.signal);
    assert.equal(readPhase(fixture.directory, "first"), undefined);
    assert.equal(readPhase(fixture.directory, "second"), "reserved");
    await admission.finish("second", true);
  } finally { admission.close(); }
});

void test("Windows admission accepts canonical temp aliases and refuses a junction ancestor", windows, async context => {
  // The system drive keeps 8.3 short names; a CI temp folder on another drive does not.
  const { root, directory } = scratch(context, profileScratchParent());
  const alias = await shortPath(context, root);
  assert.equal(realpathSync.native(alias), realpathSync.native(root));
  const aliased = alias.toLowerCase() !== realpathSync.native(root).toLowerCase();
  assert.ok(aliased || !process.env.CI, `no 8.3 short name for ${root}`);
  context.diagnostic(aliased ? "Opened an NTFS 8.3 temp alias" : "NTFS short names unavailable for this temp folder");
  const mixedCase = join(alias, "ADmission");
  await provisionReviewAdmission(nodeId, mixedCase);
  const canonical = realpathSync.native(mixedCase);
  const marker = JSON.parse(readFileSync(join(directory, "installation.json"), "utf8")) as { path: string };
  assert.equal(marker.path, canonical, "marker must expand a short CI temp path");
  const admission = await ReviewAdmission.open(directory, host);
  try { assert.equal(admission.credentialEvidenceDirectory(), canonical); }
  finally { admission.close(); }
  assert.match(privateReviewFile(join(canonical, "launch.lock")), /^\d+:\d+$/u);
  const junction = join(root, "junction");
  symlinkSync(root, junction, "junction");
  await assert.rejects(ReviewAdmission.open(join(junction, "admission"), host), /Review ownership unknown/u);
});

void test("Windows provisioned admission still refuses paid, capacity and calibration requests", windows, async context => {
  const { directory } = scratch(context);
  const service = { directory, nodeId, uid: -1 };
  const window = { now: () => 0, executeUntil: 1, drainUntil: 2 };
  await provisionReviewAdmission(nodeId, directory);
  await assert.rejects(ReviewAdmission.runPaid(service, "round", "fixture", window, context.signal,
    () => assert.fail("paid review started")), /Review ownership unknown/u);
  assert.equal(await ReviewAdmission.paidReservationSettled(service, "round"), false);
  assert.deepEqual(await ReviewAdmission.readCapacity(service, host), { activity: null, calibration: null });
  const admission = await ReviewAdmission.open(directory, host);
  try {
    const measurement = { workloadVersion: "test", rosterVersion: "test", maxConcurrentPanels: 1, minStartSpacingMs: 0,
      measuredAt: 0, expiresAt: 1, evidenceRef: "a".repeat(64) };
    assert.throws(() => admission.activateCalibration(service, { nodeId, profile: { seatIds: [] }, measurement,
      measurementDigest: "test" }, new Uint8Array()), /Review ownership unknown/u);
  } finally { admission.close(); }
});

void test("Windows ends a hard-killed round's reviewers with it and frees its place", windows, async context => {
  const fixture = scratch(context);
  await provisionReviewAdmission(nodeId, fixture.directory);
  const review = contender(context, fixture, "broken", "job");
  const owner = await review.next("queued");
  const worker = await review.next("worker");
  await review.next("running");
  process.kill(owner, "SIGKILL");
  await review.tool.exited;
  while (reviewProcessIdentity(worker) !== "dead") {
    context.signal.throwIfAborted();
    await checkpoint();
  }
  const admission = await ReviewAdmission.open(fixture.directory, host);
  try {
    await admission.reserve("second", "fixture", context.signal);
    assert.equal(readPhase(fixture.directory, "broken"), undefined);
    await admission.finish("second", true);
  } finally { admission.close(); }
});
