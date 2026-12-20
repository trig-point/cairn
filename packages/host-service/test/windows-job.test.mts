import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { gracefulStopNote, stopTaskJob, stopTaskJobLines, WINDOWS_GRACEFUL_STOP_SECONDS, type GracefulStop } from "../src/windows-job.ts";
import { windowsStopPipePath } from "../src/windows-stop-pipe.ts";
import { parseWindowsTaskName } from "../src/windows-task-name.ts";
import { POWERSHELL_CALL_CEILING_SECONDS, quote, runScript, runToolProcess } from "../src/windows-powershell.ts";
import type { ToolRunner } from "../src/launchd.ts";
import { hasPowerShell } from "./windows-task-xml-check.mts";
import { HOST_SERVICE_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";


void test("an unreadable or timed-out teardown is a failed stop, never permission to replace", async () => {
  const name = parseWindowsTaskName("cairn.sidecar");
  if (typeof name !== "string") throw new Error(name.message);
  for (const message of ["job still exists after waiting for teardown", "open job failed: Access is denied (5)"]) {
    const result = await stopTaskJob(() => Promise.resolve({ exitCode: 1, stdout: `cairn-task-result:${JSON.stringify({ status: "failed", step: "wait-job-gone", message })}`, stderr: "" }), name);
    assert.deepEqual(result, { failure: { step: "wait-job-gone", message } });
  }
});

const TASK = (() => {
  const name = parseWindowsTaskName("cairn-graceful-stop-cai-5869");
  if (typeof name !== "string") throw new Error(name.message);
  return name;
})();

/**
 * Stands in for the job and its two members: the launcher (11), which serves no stop pipe, and the
 * program (12), which does. In `member-exits` a third member (13) exits before its handle is held.
 * Every call appends an event, so a row reads as the order things happened.
 */
function fixture(mode: string, events: string): string {
  const processesType = mode === "type-load-fails" ? "function Add-Type { throw 'injected compile failure' }" : `class FixturePipe {
  [void] Dispose() { [IO.File]::AppendAllText($global:events, "pipe-dispose\`n") }
}
class CairnTaskJobProcesses {
  static [long[]] List([IntPtr]$job) {
    [IO.File]::AppendAllText($global:events, "list\`n")
    if ($global:mode -eq 'member-exits') { return @(11, 12, 13) }
    return @(11, 12)
  }
  static [object] OpenStopPipe([uint32]$id, [int]$timeout) {
    [IO.File]::AppendAllText($global:events, "open:$id\`n")
    if ($global:mode -eq 'no-listener' -or $id -ne 12) { return $null }
    return [FixturePipe]::new()
  }
  static [void] SendStop([object]$pipe, [int]$timeout) {
    [IO.File]::AppendAllText($global:events, "send\`n")
    if ($global:mode -eq 'send-fails') { throw 'injected send failure' }
  }
  static [bool] WaitForAnyExit([IntPtr[]]$handles, [int]$timeout) {
    [IO.File]::AppendAllText($global:events, "wait:$($timeout):$($handles -join ',')\`n")
    return $global:mode -in @('exits', 'member-exits')
  }
}`;
  return `$global:mode = ${quote(mode)}
$global:events = ${quote(events)}
class FixtureProcess {
  [int]$Id
  [IntPtr]$Handle
  FixtureProcess([int]$id) { $this.Id = $id; $this.Handle = [IntPtr]($id * 100) }
  [void] Dispose() { [IO.File]::AppendAllText($global:events, "dispose:$($this.Id)\`n") }
}
class CairnTaskJob {
  static [IntPtr] Open([string]$name) { return [IntPtr]1 }
  static [int] TerminateAndWait([IntPtr]$job, [int]$ceiling) { [IO.File]::AppendAllText($global:events, "terminate\`n"); return 0 }
  static [void] Close([IntPtr]$job) {}
  static [void] WaitUntilGone([string]$name, [int]$ceiling) {}
}
${processesType}
function Get-Process {
  param([long[]]$Id)
  foreach ($member in $Id) {
    if ($member -ne 13) { [FixtureProcess]::new($member); continue }
    [pscustomobject]@{ Id = 13 } |
      Add-Member -MemberType ScriptProperty -Name Handle -Value { throw 'Cannot process request because the process (13) has exited.' } -PassThru |
      Add-Member -MemberType ScriptMethod -Name Dispose -Value { [IO.File]::AppendAllText($global:events, "dispose:13\`n") } -PassThru
  }
}
function Get-ScheduledTask { [pscustomobject]@{ TaskPath = '\\'; TaskName = ${quote(TASK)}; State = 'Running' } }
function Stop-ScheduledTask { [IO.File]::AppendAllText($global:events, "stop-task\`n") }
`;
}

/** Runs the real stop script in real PowerShell with the fixture in front of it. */
function fixtureRunner(root: string, mode: string, events: string): ToolRunner {
  return async (executable, argumentList) => {
    const script = readFileSync(argumentList.at(-1)!, "utf8").replace(/^\uFEFF/u, "");
    const path = join(root, "stop.ps1");
    writeFileSync(path, `\uFEFF${fixture(mode, events)}${script}`);
    return runToolProcess(process.platform === "win32" ? executable : "pwsh", [...argumentList.slice(0, -1), path]);
  };
}

const GRACE = String(WINDOWS_GRACEFUL_STOP_SECONDS * 1000);
const rows: readonly Readonly<{ name: string; mode: string; graceful: GracefulStop; events: readonly string[] }>[] = [
  { name: "a program that exits within the grace is stopped before the hard stop", mode: "exits", graceful: { outcome: "exited" },
    events: ["list", "list", "open:11", "open:12", "send", "pipe-dispose", `wait:${GRACE}:1200`, "dispose:11", "dispose:12", "stop-task", "terminate"] },
  { name: "a hung program is ended by the hard stop after the grace", mode: "hangs", graceful: { outcome: "timed-out" },
    events: ["list", "list", "open:11", "open:12", "send", "pipe-dispose", `wait:${GRACE}:1200`, "dispose:11", "dispose:12", "stop-task", "terminate"] },
  { name: "a job with no listener goes straight to the hard stop", mode: "no-listener", graceful: { outcome: "no-listener" },
    events: ["list", "list", "open:11", "open:12", "dispose:11", "dispose:12", "stop-task", "terminate"] },
  { name: "a failed send falls through to the hard stop, says so and still closes the pipe", mode: "send-fails", graceful: { outcome: "failed", message: "injected send failure" },
    events: ["list", "list", "open:11", "open:12", "send", "pipe-dispose", "dispose:11", "dispose:12", "stop-task", "terminate"] },
  { name: "a member whose handle cannot be held gets no request and the program still gets one", mode: "member-exits", graceful: { outcome: "exited" },
    events: ["list", "list", "open:11", "open:12", "send", "pipe-dispose", `wait:${GRACE}:1200`, "dispose:11", "dispose:12", "dispose:13", "stop-task", "terminate"] },
  { name: "a type that fails to load falls through to the hard stop and says so", mode: "type-load-fails", graceful: { outcome: "failed", message: "injected compile failure" },
    events: ["stop-task", "terminate"] },
];

for (const row of rows) {
  void test(`CAI-5869: ${row.name}`, { skip: hasPowerShell ? false : "PowerShell required", timeout: HOST_SERVICE_TEST_HANG_CEILING_MS }, async () => {
    const root = await mkdtemp(join(tmpdir(), "cairn-graceful-"));
    try {
      const events = join(root, "events");
      writeFileSync(events, "");
      const stopped = await stopTaskJob(fixtureRunner(root, row.mode, events), TASK);
      assert.deepEqual(stopped, { job: "ended", graceful: row.graceful });
      assert.deepEqual((await readFile(events, "utf8")).split("\n").filter((line) => line !== ""), row.events);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}

void test("CAI-5869: the grace, terminate and teardown of one stop fit inside one PowerShell call", async () => {
  const scripts: string[] = [];
  await stopTaskJob((_executable, argumentList) => {
    scripts.push(readFileSync(argumentList.at(-1)!, "utf8"));
    return Promise.resolve({ exitCode: 0, stdout: `cairn-task-result:${JSON.stringify({ status: "stopped", job: "absent", graceful: { outcome: "no-listener" } })}\r\n`, stderr: "" });
  }, TASK);
  assert.equal(scripts.length, 1);
  const script = scripts[0]!;
  const ceilings = (pattern: RegExp): number[] => [...script.matchAll(pattern)].map((match) => Number(match[1]));
  // Each script stops one task, so one grace and one hard stop are all a call ever waits through.
  assert.deepEqual(ceilings(/WaitForAnyExit\(.*, (\d+)\)/gu), [WINDOWS_GRACEFUL_STOP_SECONDS * 1000]);
  const pipeBounds = ceilings(/(?:OpenStopPipe|SendStop)\(\[?[^,]+, (\d+)\)/gu);
  const terminate = ceilings(/TerminateAndWait\(\$job, (\d+)\)/gu);
  const teardown = ceilings(/WaitUntilGone\(\$jobName, (\d+)\)/gu);
  assert.deepEqual([pipeBounds.length, terminate.length, teardown.length], [2, 1, 1]);
  const total = WINDOWS_GRACEFUL_STOP_SECONDS * 1000 + terminate[0]! + teardown[0]! + pipeBounds.reduce((sum, bound) => sum + bound, 0);
  assert.ok(total < POWERSHELL_CALL_CEILING_SECONDS * 1000, `${String(total)} ms of waiting must leave room inside the ${String(POWERSHELL_CALL_CEILING_SECONDS)} s call`);
});

const answering = (exitCode: number, answer: Record<string, unknown>): ToolRunner => () =>
  Promise.resolve({ exitCode, stdout: `cairn-task-result:${JSON.stringify(answer)}\r\n`, stderr: "" });

void test("CAI-5869: the stop answer's graceful outcome is read, absent stays absent, and a malformed one does not parse", async () => {
  assert.deepEqual(await stopTaskJob(answering(0, { status: "stopped", job: "ended", active: 0, graceful: { outcome: "timed-out" } }), TASK),
    { job: "ended", graceful: { outcome: "timed-out" } });
  assert.deepEqual(await stopTaskJob(answering(0, { status: "stopped", job: "absent" }), TASK), { job: "absent" });
  for (const graceful of [{ outcome: "drained" }, { outcome: "failed" }, "exited", null]) {
    const stopped = await stopTaskJob(answering(0, { status: "stopped", job: "ended", active: 0, graceful }), TASK);
    assert.ok("failure" in stopped && /did not parse/u.test(stopped.failure.message), JSON.stringify(stopped));
  }
});

void test("CAI-5869: a failed hard stop still names what the graceful stop did", async () => {
  const failed = await stopTaskJob(answering(1, { status: "failed", step: "end-job", message: "terminate failed", graceful: { outcome: "failed", message: "pipe busy" } }), TASK);
  assert.deepEqual(failed, { failure: { step: "end-job", message: "terminate failed; graceful stop: failed: pipe busy" } });
  const held = await stopTaskJob(answering(0, { status: "stopped", job: "ended", active: 2, graceful: { outcome: "timed-out" } }), TASK);
  assert.ok("failure" in held && held.failure.message.endsWith("after it was terminated; graceful stop: timed-out"), JSON.stringify(held));
});

void test("CAI-5869: a stop pipe served by another process, or stuck busy, fails the graceful stop with its Win32 error instead of reading as no listener", {
  skip: process.platform === "win32" ? false : "Windows named pipes", timeout: HOST_SERVICE_TEST_HANG_CEILING_MS,
}, async () => {
  const sender = [...stopTaskJobLines(TASK, "").matchAll(/FromBase64String\('([^']+)'\)/gu)]
    .map((match) => gunzipSync(Buffer.from(match[1]!, "base64")).toString("utf8"))
    .find((source) => source.includes("class CairnTaskJobProcesses"));
  assert.ok(sender !== undefined, "the stop lines carry the C# sender");
  // No process has these pids, so the pipe named for the second one is served by this test, not by its owner.
  const [missing, served, busy] = [4_000_000_001, 4_000_000_002, 4_000_000_003];
  const server = createServer((socket) => { socket.destroy(); });
  server.listen(windowsStopPipePath(served));
  await once(server, "listening");
  try {
    const outcome = await runScript(runToolProcess, "open-stop-pipe", `Add-CairnType -TypeDefinition ${quote(sender)}
$missing = [CairnTaskJobProcesses]::OpenStopPipe([uint32]${String(missing)}, 500)
$served = 'opened'
try {
  $pipe = [CairnTaskJobProcesses]::OpenStopPipe([uint32]${String(served)}, 500)
  if ($null -eq $pipe) { $served = 'no-listener' } else { $pipe.Dispose() }
} catch { $served = [string]$_.Exception.InnerException.Message }
# One instance, already taken by a client, so the open finds the pipe busy until the wait runs out.
$busyOwner = New-Object IO.Pipes.NamedPipeServerStream('cairn-stop-${String(busy)}', [IO.Pipes.PipeDirection]::InOut, 1, [IO.Pipes.PipeTransmissionMode]::Byte, [IO.Pipes.PipeOptions]::Asynchronous)
$busyHolder = New-Object IO.Pipes.NamedPipeClientStream('.', 'cairn-stop-${String(busy)}', [IO.Pipes.PipeDirection]::InOut)
$busy = 'opened'; $busyGraceful = ''
try {
  $busyOwner.BeginWaitForConnection($null, $null) | Out-Null
  $busyHolder.Connect(5000)
  try { $pipe = [CairnTaskJobProcesses]::OpenStopPipe([uint32]${String(busy)}, 300); if ($null -ne $pipe) { $pipe.Dispose() } }
  catch { $busy = [string]$_.Exception.InnerException.Message; $busyGraceful = [string]$_.Exception.Message }
} finally { $busyHolder.Dispose(); $busyOwner.Dispose() }
Emit @{ status = 'read'; missing = ($null -eq $missing); served = $served; busy = $busy; busyGraceful = $busyGraceful }`);
    assert.ok("answer" in outcome, JSON.stringify(outcome));
    assert.equal(outcome.answer.missing, true);
    assert.equal(outcome.answer.served, `the stop pipe for ${String(served)} is served by another process`);
    // The graceful lines record Exception.Message, so the Win32 text and code must reach it.
    assert.match(String(outcome.answer.busy), new RegExp(`^open the stop pipe for ${String(busy)} failed: .+ [(]121[)]$`, "u"));
    assert.ok(String(outcome.answer.busyGraceful).includes(String(outcome.answer.busy)), String(outcome.answer.busyGraceful));
  } finally { server.close(); }
});

void test("CAI-5869: only a stop that needed the hard path gets a graceful note", () => {
  assert.equal(gracefulStopNote({ job: "ended", graceful: { outcome: "exited" } }), undefined);
  assert.equal(gracefulStopNote({ job: "ended", graceful: { outcome: "no-listener" } }), undefined);
  assert.equal(gracefulStopNote({ job: "absent" }), undefined);
  assert.equal(gracefulStopNote({ failure: { step: "end-job", message: "x" } }), undefined);
  assert.equal(gracefulStopNote({ job: "ended", graceful: { outcome: "timed-out" } }), `graceful stop timed out after ${String(WINDOWS_GRACEFUL_STOP_SECONDS)} s, so the program was ended`);
  assert.equal(gracefulStopNote({ job: "ended", graceful: { outcome: "failed", message: "Access is denied" } }), "graceful stop failed: Access is denied");
});
