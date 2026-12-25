import assert from "node:assert/strict";
import { linkSync, lstatSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { namesHoldingRun, provisionReviewAdmission, ReviewAdmission } from "../src/review-admission/admission.ts";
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
  for (const event of ["queued", "waiting", "granted", "worker", "holder"]) messages.set(event, Promise.withResolvers<number>());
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
        const admission = await ReviewAdmission.open(directory, { boot, now: () => now += step,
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
        if (mode === "launch" || mode === "run") await admission.launch(id, signal, record => record(process.pid, "win32job:2000000000"));
        if (mode === "run") admission.endBurst(id);
        if (mode === "job") {
          const { runWindowsReviewJob } = await import(${JSON.stringify(jobUrl)});
          await admission.launch(id, signal, record => runWindowsReviewJob({
            command: process.env.ComSpec, args: ["/d", "/c", "ping", "-n", "3600", "127.0.0.1"], cwd: process.cwd(),
            deadline: Date.now() + 150_000, capture: ({ stdout, stderr }) => { stdout.resume(); stderr.resume(); },
            record: Object.assign((pid, holder) => {
              record(pid, holder);
              if (pid === undefined) return;
              send("worker", pid);
              send("holder", Number(holder?.split(":")[1]));
            }, { ended: record.ended }),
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
      record(process.pid, "win32job:2000000000");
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

void test("Windows leaves a hard-killed holder unresolved after a launch", windows, async context => {
  const fixture = scratch(context);
  await provisionReviewAdmission(nodeId, fixture.directory);
  const first = contender(context, fixture, "first", "launch");
  const holder = await first.next("granted");
  process.kill(holder, "SIGKILL");
  await first.tool.exited;
  // A row written by a release that recorded no job holder.
  const stored = new DatabaseSync(join(fixture.directory, "admission.sqlite"));
  try { assert.equal(stored.prepare("UPDATE launches SET birth=NULL WHERE run='first'").run().changes, 1); }
  finally { stored.close(); }
  const admission = await ReviewAdmission.open(fixture.directory, host);
  try {
    assert.deepEqual(admission.admit("second", "fixture", "next-round"), { kind: "queued" });
    await assert.rejects(admission.grant("second", context.signal), /^Error: Review held by run first \(process \d+\); restart this machine to clear it$/u);
    assert.equal(readPhase(fixture.directory, "first"), "unresolved");
    assert.equal(readPhase(fixture.directory, "second"), undefined);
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

const goneOwner = 111, program = 222, holder = 333;
type Seed = { name: string; expected: "free" | "exit" | "restart" | "unknown"; phase?: string; id?: string; step?: string;
  owner?: string; launches?: Array<[number | null, string | null]>; seen?: Record<number, string> };
const held: Array<[number | null, string | null]> = [[program, `win32job:${holder}`]];
const seeds: Seed[] = [
  { name: "running with only ended launches", expected: "free", launches: [[0, null], [0, "win32job:333"]] },
  { name: "a launch that never recorded a program", expected: "free", launches: [[null, null]] },
  { name: "running with holder and program gone", expected: "free", launches: held },
  { name: "unresolved with holder and program gone", expected: "free", phase: "unresolved", launches: held },
  { name: "holder alive", expected: "exit", launches: held, seen: { [holder]: `win32pid:${holder}` } },
  { name: "program alive or its PID reused", expected: "exit", launches: held, seen: { [program]: `win32pid:${program}` } },
  { name: "holder unknown", expected: "exit", launches: held, seen: { [holder]: "unknown" } },
  { name: "program unknown", expected: "exit", launches: held, seen: { [program]: "unknown" } },
  { name: "one launch of two still held", expected: "exit", launches: [...held, [444, "win32job:555"]], seen: { 555: "win32pid:555" } },
  { name: "program without a holder", expected: "restart", launches: [[program, null]] },
  { name: "malformed holder", expected: "restart", launches: [[program, "win32job:0333"]] },
  { name: "owner alive", expected: "exit", phase: "unresolved", launches: held, owner: "owner-birth" },
  { name: "owner unknown", expected: "unknown", launches: held, owner: "unknown" },
  { name: "paid row", expected: "restart", phase: "unresolved", id: "@paid:judge", launches: [[0, null]] },
  { name: "calibration row", expected: "unknown", phase: "unresolved", step: "measured", launches: [[0, null]] },
];

void test("Windows frees a gone owner's place only when every holder and program is gone", windows, async context => {
  const { directory } = scratch(context);
  await provisionReviewAdmission(nodeId, directory);
  let seen: Record<number, string> = {};
  const admission = await ReviewAdmission.open(directory, { ...host,
    inspect: pid => pid === process.pid ? `win32pid:${pid}` : seen[pid] ?? "dead" });
  const database = new DatabaseSync(join(directory, "admission.sqlite"));
  try {
    for (const [index, seed] of seeds.entries()) {
      database.exec("DELETE FROM panels; DELETE FROM requests");
      const id = seed.id ?? "broken";
      seen = { [goneOwner]: seed.owner ?? "dead", ...seed.seen };
      database.prepare("INSERT INTO panels (id,boot,pid,birth,profile,step,phase) VALUES (?,?,?,'owner-birth','fixture',?,?)")
        .run(id, boot, goneOwner, seed.step ?? null, seed.phase ?? "running");
      for (const [pid, birth] of seed.launches ?? []) {
        database.prepare("INSERT INTO launches (run,pid,birth) VALUES (?,?,?)").run(id, pid, birth);
      }
      const next = `next-${index}`;
      admission.admit(next, "fixture", next);
      const refusal = await admission.grant(next, context.signal).then(() => undefined, (error: Error) => error.message);
      const name = id.replace("@paid:", "");
      const owner = id.startsWith("@paid:") ? "" : ` (process ${goneOwner})`;
      const message = { free: undefined, unknown: "Review ownership unknown",
        exit: `Review held by run ${name}${owner}; wait, or restart if it stays held`,
        restart: `Review held by run ${name}${owner}; restart this machine to clear it` }[seed.expected];
      assert.equal(refusal, message, seed.name);
      assert.equal(readPhase(directory, id) === undefined, seed.expected === "free", seed.name);
      if (seed.expected === "exit" || seed.expected === "restart") assert.equal(namesHoldingRun(message!), true, seed.name);
      if (refusal === undefined) await admission.finish(next, true);
    }
  } finally { database.close(); admission.close(); }
});

function launchRows(directory: string) {
  const database = new DatabaseSync(join(directory, "admission.sqlite"), { readOnly: true });
  try { return database.prepare("SELECT pid, birth FROM launches ORDER BY id").all().map(row => ({ ...row })); }
  finally { database.close(); }
}

void test("Windows refuses to record a program without a well-formed job holder", windows, async context => {
  const { directory } = scratch(context);
  await provisionReviewAdmission(nodeId, directory);
  const admission = await ReviewAdmission.open(directory, host);
  try {
    admission.enqueue("unheld", "fixture");
    await admission.grant("unheld", context.signal);
    await admission.launch("unheld", context.signal, record => {
      for (const holder of [undefined, null, "", "win32job:0", "win32job:12x", "win32job:9999999999", "333"]) {
        assert.throws(() => record(process.pid, holder), /^Error: Review ownership unknown$/u, String(holder));
      }
      assert.deepEqual(launchRows(directory), [{ pid: null, birth: null }]);
      record(process.pid, "win32job:333");
      assert.deepEqual(launchRows(directory), [{ pid: process.pid, birth: "win32job:333" }]);
    });
  } finally { admission.close(); }
});

void test("Windows clears a launch whose end is confirmed after the round was aborted", windows, async context => {
  const { directory } = scratch(context);
  await provisionReviewAdmission(nodeId, directory);
  const admission = await ReviewAdmission.open(directory, host);
  const abort = new AbortController();
  const lines: string[] = [];
  let ended: (() => void) | undefined;
  try {
    admission.enqueue("aborted", "fixture");
    await admission.grant("aborted", context.signal);
    await admission.launch("aborted", abort.signal, record => {
      record(process.pid, "win32job:333");
      ended = record.ended;
    });
    abort.abort();
    assert.ok(ended);
    ended();
    assert.deepEqual(launchRows(directory), [{ pid: 0, birth: "win32job:333" }]);
  } finally { admission.close(); }
  context.mock.method(process.stderr, "write", (line: string) => { lines.push(line); return true; });
  assert.doesNotThrow(ended);
  assert.match(lines.join(""), /^Review launch end not recorded: .+\n$/u);
});

/** One PowerShell session for the native calls Node has no way to make. */
function powershellSession(context: TestContext) {
  let pending = "";
  let output: string[] = [];
  let answer = Promise.withResolvers<string>();
  const tool = startToolProcess({ command: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", "-"],
    cwd: process.cwd(), env: process.env, signal: context.signal,
    receive(chunk) {
      pending += chunk.toString();
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines.map(line => line.trim())) {
        if (line !== "<<done>>") { output.push(line); continue; }
        answer.resolve(output.join("\n").trim());
        output = [];
      }
    }, disconnected: error => answer.reject(error ?? new Error("PowerShell ended")),
  });
  const run = async (command: string) => {
    answer = Promise.withResolvers<string>();
    tool.send(`${command}; [Console]::Out.WriteLine('<<done>>')\n`);
    return answer.promise;
  };
  return { run, async close() { answer.promise.catch(() => {}); tool.close(); await tool.exited; } };
}

const processById = (pid: number) => `[System.Diagnostics.Process]::GetProcessById(${pid})`;

void test("Windows keeps a broken round's place while its holder lives and frees it once the holder ends", windows, async context => {
  const fixture = scratch(context);
  const shell = powershellSession(context);
  const left: number[] = [];
  // A failed step must still end the suspended holder.
  context.after(async () => {
    for (const pid of left) {
      try { process.kill(pid, "SIGKILL"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
    await shell.close();
  });
  await shell.run(`$ErrorActionPreference='Stop'; Add-Type -Namespace Cairn -Name Native -MemberDefinition '[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(System.IntPtr handle);'`);
  await provisionReviewAdmission(nodeId, fixture.directory);
  const review = contender(context, fixture, "broken", "job");
  const worker = await review.next("worker");
  const holder = await review.next("holder");
  left.push(holder, worker);
  const parent = (pid: number) => shell.run(`(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').ParentProcessId`);
  const guardian = Number(await parent(holder));
  assert.ok(guardian > 0);
  left.push(guardian);
  const grandchild = Number(await shell.run(
    `do { $g = Get-CimInstance Win32_Process -Filter "ParentProcessId=${worker} AND Name='PING.EXE'" } until ($g); $g.ProcessId`));
  assert.ok(grandchild > 0);
  left.push(grandchild);
  assert.equal(await shell.run(`[Cairn.Native]::NtSuspendProcess(${processById(holder)}.Handle)`), "0");
  const end = (pid: number) => shell.run(`$p=${processById(pid)}; $null=$p.Handle; $p.Kill(); $p.WaitForExit()`);
  await end(guardian);
  review.tool.close();
  await review.tool.exited;
  await end(worker);
  const admission = await ReviewAdmission.open(fixture.directory, host);
  try {
    assert.equal(reviewProcessIdentity(worker), "dead");
    assert.equal(reviewProcessIdentity(holder), `win32pid:${holder}`);
    assert.equal(reviewProcessIdentity(grandchild), `win32pid:${grandchild}`);
    admission.admit("second", "fixture", "second");
    await assert.rejects(admission.grant("second", context.signal),
      /^Error: Review held by run broken \(process \d+\); wait, or restart if it stays held$/u);
    const outlived = Number(await shell.run(`$h=${processById(holder)}; $g=${processById(grandchild)}; $null=$h.Handle; $null=$g.Handle; `
      + "$h.Kill(); $h.WaitForExit(); $clock=[System.Diagnostics.Stopwatch]::StartNew(); $g.WaitForExit(); $clock.Elapsed.TotalMilliseconds"));
    assert.ok(Number.isFinite(outlived));
    context.diagnostic(`Grandchild outlived its holder by ${outlived} ms`);
    admission.admit("third", "fixture", "third");
    await admission.grant("third", context.signal);
    assert.equal(readPhase(fixture.directory, "broken"), undefined);
    await admission.finish("third", true);
  } finally { admission.close(); }
});
