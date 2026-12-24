import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readRunJobAnswer, runJobScriptInvocation, withPowerShellScript, type RunJobAnswer } from "@cairn/host-service";
import { readStatus } from "../src/backup/status-file.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS, jobFor, makeSandbox, remoteTip, roleDirectory, runWorker, writeJob, type Sandbox } from "./support/backup-sandbox.mts";
import { aliveIdentities, waitFor, windowsIdentities } from "./support/processes.mts";

const WINDOWS_ONLY = process.platform === "win32" ? false : "Windows only: the run job, launcher and named pipe exist only on win32 (run on a Windows host)";
/** Hangs are bounded here; the fixture steps production deadlines. */
const options = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS, skip: WINDOWS_ONLY };
const fixture = fileURLToPath(new URL("./fixtures/backup-windows-cli.mts", import.meta.url));

type Run = Readonly<{ sandbox: Sandbox; jobPath: string; control: string; marker: string }>;

async function prepare(): Promise<Run> {
  const sandbox = await makeSandbox();
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));
  const control = join(sandbox.root, "control.txt");
  const marker = join(sandbox.root, "marker.txt");
  await writeFile(control, "");
  await writeFile(marker, "");
  return { sandbox, jobPath, control, marker };
}

type Started = Readonly<{ exited: Promise<number | null>; output: () => string; closed: () => boolean }>;

function startRun(run: Run, seams: Readonly<Record<string, string>> = {}, marker = run.marker): Started {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", fixture, "backup", "run", "--job", run.jobPath], {
    env: { ...process.env, CAIRN_TEST_CONTROL: run.control, CAIRN_TEST_MARKER: marker, ...seams },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let output = "";
  let closed = false;
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  const exited = new Promise<number | null>((settle) => child.once("close", (code) => {
    closed = true;
    settle(code);
  }));
  return { exited, output: () => output, closed: () => closed };
}

const say = (run: Run, word: string): Promise<void> => appendFile(run.control, `${word}\n`);
const markerLines = async (path: string): Promise<string[]> => (await readFile(path, "utf8")).split(/\r?\n/u).filter((line) => line !== "");
const seen = (run: Run, pattern: RegExp, signal: AbortSignal): Promise<string> =>
  waitFor(async () => (await markerLines(run.marker)).find((line) => pattern.test(line)), `a marker line matching ${String(pattern)}`, signal);

function seenInOutput(started: Started, pattern: RegExp, signal: AbortSignal): Promise<string> {
  return waitFor(() => {
    const output = started.output();
    const line = output.split(/\r?\n/u).slice(0, -1).find((candidate) => pattern.test(candidate));
    if (line === undefined && started.closed()) assert.fail(`run exited before ${String(pattern)}: ${output}`);
    return Promise.resolve(line);
  }, `an output line matching ${String(pattern)}`, signal);
}

/** A process that has exited, or whose ID is gone, is not alive. */
function isAlive(processId: number): boolean {
  try {
    process.kill(processId, 0);
    return true;
  } catch {
    return false;
  }
}

async function pidsOf(run: Run, role: string): Promise<number[]> {
  return (await markerLines(run.marker)).flatMap((line) => {
    const match = new RegExp(`^${role} (\\d+)$`, "u").exec(line);
    return match?.[1] === undefined ? [] : [Number(match[1])];
  });
}

/** A second `cairn backup run` of the same role, with no seams, started now. */
async function competingRunReads(run: Run): Promise<string> {
  const competitor = startRun(run, {}, join(run.sandbox.root, `competitor-${String(Date.now())}.txt`));
  const code = await competitor.exited;
  assert.equal(code, 1, competitor.output());
  return competitor.output().trim();
}

function runScriptFor(kind: "count" | "terminate", jobName: string): Promise<RunJobAnswer> {
  const invocation = runJobScriptInvocation(kind, jobName, process.pid);
  if ("failure" in invocation) return Promise.resolve({ kind: "failed", failure: invocation.failure });
  return withPowerShellScript(invocation.script, (argumentList) => new Promise((settle) => {
    execFile(invocation.executable, [...argumentList], { encoding: "utf8", windowsHide: true }, (error, stdout, stderr) => {
      settle(readRunJobAnswer(kind, { exitCode: error === null ? 0 : typeof error.code === "number" ? error.code : 1, stdout, stderr }));
    });
  }));
}

async function jobNameOf(run: Run, signal: AbortSignal): Promise<string> {
  return (await seen(run, /^job-name /u, signal)).slice("job-name ".length);
}

async function lastAttempt(run: Run) {
  const reading = await readStatus(join(roleDirectory(run.sandbox, "canonical"), "status.json"));
  return reading.kind === "read" ? reading.status.lastAttempt : assert.fail(`no status: ${reading.kind}`);
}

void test("a run pushes the canonical role to a local bare remote, and its job is gone afterwards", options, async (context) => {
  const run = await prepare();
  const started = startRun(run);
  const jobName = await jobNameOf(run, context.signal);

  assert.equal(await started.exited, 0, started.output());
  const attempt = await lastAttempt(run);
  assert.equal(attempt.outcome, "pushed");
  assert.equal(remoteTip(run.sandbox, "canonical"), attempt.commit);
  const lines = await markerLines(run.marker);
  assert.ok(lines.indexOf("lock released") > lines.findIndex((line) => line === "script count 1 answer counted 0"), lines.join("\n"));
  assert.match(JSON.stringify(await runScriptFor("count", jobName)), /does not exist/u);
});

void test("the deadline ends every process of a run, including a child that ignores termination and an orphaned grandchild, and records timed-out, with the first terminate script stalled", options, async (context) => {
  const run = await prepare();
  const started = startRun(run, { CAIRN_TEST_INBOX_HOOK: "block", CAIRN_TEST_STALL_TERMINATE: "1" });
  const jobName = await jobNameOf(run, context.signal);
  await seen(run, /^blocked inbox$/u, context.signal);
  await seen(run, /^orphan \d+$/u, context.signal);
  const members = await windowsIdentities([...(await pidsOf(run, "worker")), ...(await pidsOf(run, "ignorer")), ...(await pidsOf(run, "orphan"))]);
  assert.equal(members.length, 3);
  assert.equal(await competingRunReads(run), "already-running");
  const counted = await runScriptFor("count", jobName);
  assert.ok(counted.kind === "counted" && counted.active >= 4, JSON.stringify(counted));

  await say(run, "fire deadline");
  const opened = await seenInOutput(started, /^stalled-holder opened [1-9]\d* pid \d+$/u, context.signal);
  assert.equal(await competingRunReads(run), "already-running");
  assert.ok(isAlive(Number(opened.split(" ").at(-1))), "the holder stays alive until its grace is stepped");
  const beforeGrace = await markerLines(run.marker);
  const stalled = beforeGrace.findLastIndex((line) => line.endsWith("start (stalled holder)"));
  assert.ok(stalled >= 0);
  const armed = beforeGrace.slice(stalled + 1).find((line) => /^armed script grace \d+$/u.test(line));
  assert.ok(armed, "the stalled script has its own armed grace");
  const grace = armed.slice("armed ".length);
  await say(run, `fire ${grace}`);
  await seen(run, new RegExp(`^fired ${grace}$`, "u"), context.signal);
  await seen(run, /^stalled-holder killed$/u, context.signal);

  assert.equal(await started.exited, 1, started.output());
  assert.deepEqual(await aliveIdentities(members), [], "no process of the run is alive");
  const attempt = await lastAttempt(run);
  assert.equal(attempt.outcome, "timed-out");
  assert.deepEqual(attempt.misses, ["timed-out inbox"]);
  const lines = await markerLines(run.marker);
  const releasing = lines.findLastIndex((line) => / answer empty$/u.test(line));
  assert.ok(releasing > lines.indexOf(lines.find((line) => line.startsWith("launcher exit")) ?? ""), lines.join("\n"));
  assert.ok(lines.indexOf("record timed-out inbox") > releasing && lines.indexOf("lock released") > releasing, lines.join("\n"));
  assert.match(JSON.stringify(await runScriptFor("count", jobName)), /does not exist/u);
  assert.equal(remoteTip(run.sandbox, "canonical"), null);
});

for (const stall of ["before-join", "after-join", "before-hello"] as const) {
  void test(`A1.9: ${stall === "before-hello" ? "node stalls before hello" : `the launcher stalls ${stall.replace("-", " ")}`}: the startup ceiling ends it, and a competing run is refused until the release`, options, async (context) => {
    const run = await prepare();
    const started = startRun(run, stall === "before-hello" ? { CAIRN_TEST_STALL_BEFORE_HELLO: "1" } : { CAIRN_TEST_LAUNCHER_PAUSE: stall });
    const paused = stall === "before-hello"
      ? await seen(run, /^worker stalled before hello \d+$/u, context.signal)
      : await seenInOutput(started, new RegExp(`^launcher paused ${stall} \\d+$`, "u"), context.signal);
    const pausedPid = Number(paused.split(" ").at(-1));
    assert.equal(await competingRunReads(run), "already-running");

    await say(run, "fire startup");

    assert.equal(await started.exited, 1, started.output());
    assert.equal(isAlive(pausedPid), false);
    assert.deepEqual((await lastAttempt(run)).misses, ["startup-timed-out"]);
    const lines = await markerLines(run.marker);
    assert.ok(!lines.some((line) => /^worker \d+$/u.test(line)), "no worker ever ran a step");
    assert.ok(lines.indexOf("lock released") > lines.findLastIndex((line) => / answer empty$/u.test(line)));
  });
}


void test("W8: a leftover run directory held open by another process fails the run by name and pushes nothing", options, async () => {
  const sandbox = await makeSandbox();
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));
  const leftover = join(roleDirectory(sandbox, "canonical"), "run-00000000000000dd");
  await mkdir(leftover, { recursive: true });
  const holder = holdWithoutDeleteSharing(join(leftover, "held"));
  try {
    await holder.held;
    const result = await runWorker(sandbox, jobPath);
    assert.equal(result.exitCode, 1);
    const reading = await readStatus(join(roleDirectory(sandbox, "canonical"), "status.json"));
    assert.deepEqual(reading.kind === "read" ? reading.status.lastAttempt.misses : [], ["leftover-run-busy run-00000000000000dd"]);
    assert.equal(remoteTip(sandbox, "canonical"), null);
  } finally {
    await holder.end();
  }
});

/** Node opens every file shared for delete, so a PowerShell process holds this one with FileShare.None. */
function holdWithoutDeleteSharing(path: string): { held: Promise<void>; end: () => Promise<void> } {
  const script = `$stream = [IO.File]::Open('${path.replaceAll("'", "''")}', 'OpenOrCreate', 'ReadWrite', 'None'); [Console]::Out.WriteLine('held'); [Console]::In.ReadLine() | Out-Null; $stream.Dispose()`;
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  const closed = new Promise<void>((settle) => { child.once("close", () => settle()); });
  const held = new Promise<void>((settle, reject) => {
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (output.includes("held")) settle();
    });
    child.on("close", (code) => reject(new Error(`the holder exited ${String(code)} before holding the file: ${output}`)));
  });
  // Windows frees the file only when the process has ended, and the cleanup deletes it next.
  return { held, end: async () => { child.kill(); await closed; } };
}
