import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, truncate, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { test } from "node:test";
import { windowsTaskXml } from "../src/windows-task-xml.ts";
import { WINDOWS_GRACEFUL_STOP_SECONDS } from "../src/windows-job.ts";
import { windowsServiceLogLines } from "../src/windows-service-log.ts";
import { definitionFields, hasPowerShell, normalizeXmlCases } from "./windows-task-xml-check.mts";
import { WINDOWS_ADD_TYPE_PRELUDE, quote, runInSharedPowerShell, runToolProcess, withSharedPowerShell } from "../src/windows-powershell.ts";
import { answerOf, as, capture, replay, reply, RESULT_MARKER, said, withAnswer, type Call, type Capture } from "./support/windows-task-replay.mts";
import {
  checkWindowsTaskTimeLimits,
  createWindowsTaskServiceManager,
  parseWindowsTaskName,
  windowsPathRefreshSource,
  type ServiceSpec,
  type ToolRun,
} from "../src/index.ts";
import { windowsLauncherOwnership } from "../src/windows-task-startup.ts";
import { HOST_SERVICE_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
const REPLACE_SEQUENCE = ["replace-read", "disable-disabled", "stop-job-ended"] as const;

void test("the Windows service log keeps every archive while the active file is locked and rotates in order after release", { skip: process.platform !== "win32" }, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cairn-windows-service-log-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "connector.log");
  const capacity = 10 * 1024 * 1024;
  await writeFile(path, "active");
  await truncate(path, capacity);
  for (const [index, text] of [[1, "newest"], [2, "middle"], [3, "oldest"]] as const) await writeFile(`${path}.${String(index)}`, text);
  const archives = `@(1, 2, 3 | ForEach-Object { [IO.File]::ReadAllText(${quote(path)} + '.' + $_) }) -join ','`;
  const script = `
${WINDOWS_ADD_TYPE_PRELUDE}
${windowsServiceLogLines(path).join("\n")}
$stream = [IO.File]::Open(${quote(path)}, 'Open', 'Read', 'Read')
try {
  foreach ($attempt in 1..3) { $serviceLog.Writer.Invoke("dropped while locked $attempt") }
  [Console]::WriteLine($stream.Length)
  [Console]::WriteLine(${archives})
} finally { $stream.Dispose() }
$serviceLog.Writer.Invoke('written after unlock')
`;
  const result = await runToolProcess("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/u), [String(capacity), "newest,middle,oldest"]);
  assert.match(result.stderr, /Cairn service log unavailable/u);
  assert.deepEqual((await readdir(root)).filter((name) => name.startsWith("connector.log")).sort(),
    ["connector.log", "connector.log.1", "connector.log.2", "connector.log.3"]);
  assert.equal((await stat(`${path}.1`)).size, capacity);
  assert.equal(await readFile(`${path}.2`, "utf8"), "newest");
  assert.equal(await readFile(`${path}.3`, "utf8"), "middle");
  assert.equal(await readFile(path, "utf8"), "written after unlock\r\n");
});
const REMOVE_SEQUENCE = ["remove-check-present", "disable-disabled", "stop-job-ended"] as const;
const TASK = "cairn-lane-smoke-cai-2041";
function parsedTask() {
  const name = parseWindowsTaskName(TASK);
  if (typeof name !== "string") throw new Error(name.message);
  return name;
}
const MIXED_CASE_TASK = "Cairn-Lane-Smoke-Cai-2041";
// The smoke's work directory, read from the registration capture so the module's read-back matches.
const WORK = (() => {
  const task = answerOf(capture("register-registered")).task as Readonly<{ actions: readonly string[] }>;
  const directory = new RegExp(`-File "(.+)\\\\launchers\\\\${TASK}\\.ps1"`, "u").exec(task.actions[0] ?? "")?.[1];
  assert.ok(directory !== undefined, "the registration capture names its launcher");
  return directory;
})();
function spec(overrides: Partial<ServiceSpec> = {}): ServiceSpec {
  return {
    target: { kind: "windows-task", taskName: TASK },
    program: "C:\\Windows\\System32\\cmd.exe",
    arguments: ["/c", "echo cai2041-smoke-run %DATE% %TIME% & ping -n 20 127.0.0.1 >nul & exit 3"],
    workingDirectory: WORK,
    environment: { XDG_STATE_HOME: `${WORK}\\state` },
    agentCommands: ["cmd"],
    run: { kind: "always" },
    logPath: `${WORK}\\service.log`,
    ...overrides,
  };
}

function manager(runTool: ReturnType<typeof replay>["runTool"]) {
  return createWindowsTaskServiceManager({ platform: "win32", launcherDirectory: `${WORK}\\launchers`, runTool });
}

function launcherOf(script: string): string {
  const encoded = /FromBase64String\('([^']+)'\)/u.exec(script)?.[1];
  assert.ok(encoded !== undefined, "the registration script carries the launcher");
  return Buffer.from(encoded, "base64").toString("utf8");
}

function xmlOf(script: string): string {
  const encoded = /UTF8.GetString\(\[Convert\]::FromBase64String\('([^']+)'\)\)\.Replace/u.exec(script)?.[1];
  assert.ok(encoded, "the script carries the shared task XML");
  return Buffer.from(encoded, "base64").toString("utf8");
}

void test("Windows refuses paired and guarded service apply before contacting Task Scheduler", async () => {
  const tool = replay(capture("resolve-cli-found"), capture("register-registered"));
  const service = manager(tool.runTool);
  const paired = { ...spec(), antigravityPaths: { binary: "C:\\Tools\\agy.exe", launcher: "C:\\Tools\\agy-launcher.exe" } };
  const guard = { revalidate: () => Promise.resolve(undefined) };
  assert.equal((await service.register(paired)).outcome, "refused");
  assert.equal((await service.register(spec(), guard)).outcome, "refused");
  assert.equal((await service.replace(paired)).outcome, "refused");
  assert.equal((await service.replace(spec(), undefined, guard)).outcome, "refused");
  assert.deepEqual(tool.calls, []);
});

void test("a registered task restarts on failure", async () => {
  const tool = replay(capture("resolve-cli-found"), capture("register-registered"));
  const result = await manager(tool.runTool).register(spec());
  assert.deepEqual(result, {
    outcome: "registered",
    name: TASK,
    definitionPath: `${WORK}\\launchers\\${TASK}.ps1`,
    path: "C:\\Windows\\System32",
  });
  const register = tool.calls.find((call) => call.operation === "register");
  assert.ok(register !== undefined);
  // Task Scheduler reruns a task only when it fails to start, never on a non-zero exit (measured on
  // the Windows host), so the launcher itself must rerun the program after every exit.
  const launcher = launcherOf(register.script);
  const loop = launcher.slice(launcher.indexOf("while ($true) {"));
  assert.ok(launcher.includes("while ($true) {"), launcher);
  assert.ok(loop.includes("& $program @programArguments"), "the program runs inside the loop");
  assert.match(loop, /Start-Sleep -Seconds 10\r\n\}/u, "each exit is followed by a pause and another run");
  assert.ok(xmlOf(register.script).includes("<Interval>PT1M</Interval><Count>999</Count>"));
});

// The 10.1 captures predate the run-level read, so each test sets it on one field of the real answer.
function withRunLevels(previous: string, replaced: string): Capture[] {
  const read = withAnswer(capture("replace-read"), (answer) => {
    answer.runLevel = previous;
  });
  const install = withAnswer(capture("replace-replaced"), (answer) => {
    (answer.task as Record<string, unknown>).runLevel = replaced;
  });
  return [capture("resolve-cli-found"), read, capture("disable-disabled"), capture("stop-job-ended"), install];
}

void test("a replace that lowers a Highest task to Limited names the change", async () => {
  const tool = replay(...withRunLevels("Highest", "Limited"));
  const result = await manager(tool.runTool).replace(spec());
  assert.equal(result.outcome, "replaced");
  assert.deepEqual(result.outcome === "replaced" ? result.runLevelChange : undefined, { from: "Highest", to: "Limited" });
  const read = tool.calls.find((call) => call.operation === "replace-read");
  assert.match(read?.script ?? "", /runLevel = \[string\]\$existing\.Principal\.RunLevel/u, "the previous task's run level is read");
});

void test("guarded Windows replacement checks after preparation and before disabling or stopping the task", async () => {
  const refusal = "Herdr restart blocked by running lanes";
  const inputs = withRunLevels("Limited", "Limited");
  const blocked = replay(...inputs.slice(0, 2));
  const stopped = await manager(blocked.runTool).replace(spec(), () => Promise.resolve(refusal));
  assert.deepEqual(stopped, { outcome: "refused", name: TASK, reason: "replacement-blocked", message: refusal });
  assert.equal(blocked.calls.at(-1)?.operation, "replace-read");

  const permitted = replay(...inputs.filter((input) => input !== inputs[2]));
  const replaced = await manager(permitted.runTool).replace(spec(), () => {
    assert.equal(permitted.calls.at(-1)?.operation, "replace-read");
    return Promise.resolve(undefined);
  });
  assert.equal(replaced.outcome, "replaced");
  const stop = permitted.calls.find((call) => call.operation === "stop-job");
  assert.match(stop?.script ?? "", /Disable-ScheduledTask[\s\S]*Stop-ScheduledTask/u);
});

const HERDR_TASK = "cairn.herdr";
const HERDR_EXE = "C:\\tools\\herdr.exe";
const HERDR_SOCKET = "C:\\managed\\override.sock";
const HERDR_LAUNCHER = `${WORK}\\launchers\\${HERDR_TASK}.ps1`;
const HERDR_SPEC = spec({ target: { kind: "windows-task", taskName: HERDR_TASK }, arguments: ["--socket-path", "C:\\other\\herdr.sock"] });

const GUARD_LAUNCHER = `$programArguments = @('headless-herdr-start.js', '--herdr', ${quote(HERDR_EXE)}, '--socket-path', ${quote(HERDR_SOCKET)})\r\n`;
const DIRECT_SOCKET = "D:\\Profiles\\Jane Doe\\.config\\herdr\\herdr.sock";
const FIXTURE_POWERSHELL = "powershell.exe";
const PACKAGED_HOST = `${WORK}\\launchers${process.platform === "win32" ? "\\" : "/"}cairn-task-host-${"a".repeat(64)}.exe`;
const DIRECT_LAUNCHER = `$program = ${quote(HERDR_EXE)}\r\n$programArguments = @('server')\r\n$env:HERDR_SOCKET_PATH = ${quote(DIRECT_SOCKET)}\r\n`;

function herdrReplacement(launcher = GUARD_LAUNCHER) {
  const inputs = withRunLevels("Limited", "Limited").filter((input) => input.operation !== "disable");
  return inputs.map((input) => withAnswer(input, (answer) => {
    if (input.operation === "replace-read") {
      answer.launcher = launcher;
      answer.wasRunning = true;
      if (launcher === DIRECT_LAUNCHER) answer.xml = packagedHerdrXml();
    } else if (input.operation === "replace-install") {
      const task = answer.task as { name: string; actions: string[] };
      task.name = HERDR_TASK;
      task.actions = task.actions.map((action) => action.replace(TASK, HERDR_TASK));
    }
  }));
}

void test("Windows stops the scheduled Herdr launcher before sending shutdown on its verified pipe", { timeout: HOST_SERVICE_TEST_HANG_CEILING_MS }, async () => {
  const tool = replay(...herdrReplacement());
  const result = await manager(tool.runTool).replace(HERDR_SPEC, () => Promise.resolve(undefined));
  assert.equal(result.outcome, "replaced");
  const script = tool.calls.find((call) => call.operation === "stop-job")?.script ?? "";
  assert.match(script, /::OpenHerdrPipe\('C:\\managed\\override\.sock',[\s\S]*Disable-ScheduledTask[\s\S]*Stop-ScheduledTask[\s\S]*::SendHerdrStop\(/u);
  if (process.platform === "win32") await withSharedPowerShell(() => checkHerdrStopPipe(script));
});

void test("a Windows Herdr stop reads the direct launcher's program and socket, and refuses a launcher that mixes both shapes", { timeout: HOST_SERVICE_TEST_HANG_CEILING_MS }, async () => {
  const stopScript = async (launcher: string): Promise<string> => {
    const tool = replay(...herdrReplacement(launcher));
    await manager(tool.runTool).replace(HERDR_SPEC, () => Promise.resolve(undefined));
    return tool.calls.find((call) => call.operation === "stop-job")?.script ?? "";
  };
  const direct = await stopScript(DIRECT_LAUNCHER);
  assert.ok(direct.includes(`::OpenHerdrPipe(${quote(DIRECT_SOCKET)},`) && direct.includes(`$_.Path, ${quote(HERDR_EXE)},`), direct);
  for (const launcher of [`${GUARD_LAUNCHER}$env:HERDR_SOCKET_PATH = ${quote(DIRECT_SOCKET)}\r\n`, DIRECT_LAUNCHER.replace(/^\$env:HERDR_SOCKET_PATH.*\r\n/mu, "$env:HERDR_SOCKET_PATH = $null\r\n")]) {
    const unknown = await stopScript(launcher);
    assert.ok(unknown.includes("throw 'Herdr socket path unknown. Stop Herdr and retry.'") && !unknown.includes("OpenHerdrPipe("), launcher);
  }
});

const herdrScenarioOptions = { skip: !hasPowerShell, timeout: HOST_SERVICE_TEST_HANG_CEILING_MS };
const gracefulStopEvents = ["verify-pipe", "disable", "protect-job", "stop-task", "send-stop", "wait-server"];

void test("an unverified Windows Herdr pipe refuses replacement before anything stops", herdrScenarioOptions,
  () => checkHerdrReplacement("unverified", ["verify-pipe"], /socket ownership unverified/u));
void test("a Windows Herdr graceful shutdown timeout leaves the server alive and refuses replacement", herdrScenarioOptions,
  () => checkHerdrReplacement("timeout", gracefulStopEvents, /Herdr did not exit/u));
void test("a legacy Windows Herdr socket outside the old log tail refuses replacement", herdrScenarioOptions,
  () => checkHerdrReplacement("legacy", [], /socket path unknown/u));
void test("an active packaged Windows task host and its Herdr are untouched on refusal", herdrScenarioOptions,
  () => checkHerdrReplacement("packaged", [], /packaged task host/u));
void test("a consented packaged Windows task stops Herdr before stopping the host", herdrScenarioOptions,
  () => checkHerdrReplacement("packaged", ["verify-pipe", "disable", "send-stop", "wait-server", "stop-task"], undefined, true));
void test("a packaged launcher that respawns Herdr before task stop is left running", herdrScenarioOptions,
  () => checkHerdrReplacement("packaged-respawn", ["verify-pipe", "disable", "send-stop", "wait-server", "respawn:14", "enable"], /Herdr restarted before task stop.*14/u, true));
void test("a packaged task refuses a censused Herdr PID with no readable path", herdrScenarioOptions,
  () => checkHerdrReplacement("packaged-respawn-missing-path", ["verify-pipe", "disable", "send-stop", "wait-server", "respawn:14", "enable"], /Herdr job member unverified.*14/u, true));
void test("a packaged task refuses a censused Herdr PID with no process row", herdrScenarioOptions,
  () => checkHerdrReplacement("packaged-respawn-missing-row", ["verify-pipe", "disable", "send-stop", "wait-server", "respawn:14", "enable"], /Herdr job member unverified.*14/u, true));
void test("a packaged task stays running when Herdr does not exit", herdrScenarioOptions,
  () => checkHerdrReplacement("packaged-timeout", ["verify-pipe", "disable", "send-stop", "wait-server", "enable"], /Herdr did not exit/u, true));
void test("a packaged timeout keeps an initially disabled task disabled", herdrScenarioOptions,
  () => checkHerdrReplacement("packaged-disabled-timeout", ["verify-pipe", "send-stop", "wait-server"], /Herdr did not exit/u, true));
void test("a packaged timeout refuses to enable a changed task definition", herdrScenarioOptions,
  () => checkHerdrReplacement("packaged-changed-timeout", ["verify-pipe", "disable", "send-stop", "wait-server"],
    /Herdr did not exit.*Task enable state was not restored: task definition ownership changed/u, true));
void test("the stopped Windows Herdr launcher cannot respawn after graceful shutdown", herdrScenarioOptions,
  () => checkHerdrReplacement("verified", gracefulStopEvents));

void test("Windows upgrades Herdr with a PowerShell pane in its job", herdrScenarioOptions,
  () => checkHerdrReplacement("powershell-pane", gracefulStopEvents));
void test("a packaged upgrade goes on past a suspended node.exe member with no readable path", herdrScenarioOptions,
  () => checkHerdrReplacement("packaged-suspended", ["verify-pipe", "disable", "send-stop", "wait-server", "stop-task"], undefined, true));

void test("a packaged upgrade goes on past a nameless member that has left the job when listed again", herdrScenarioOptions,
  () => checkHerdrReplacement("packaged-exited", ["verify-pipe", "disable", "send-stop", "wait-server", "stop-task"], undefined, true));

void test("a packaged task refuses a restarted Herdr that appears only when the job is listed again", herdrScenarioOptions,
  () => checkHerdrReplacement("packaged-respawn-late", ["verify-pipe", "disable", "send-stop", "wait-server", "respawn:14", "enable"], /Herdr restarted before task stop.*14/u, true));

async function checkHerdrReplacement(mode: string, expectedEvents: string[], reason?: RegExp, restartHerdr = false) {
  return withSharedPowerShell(async () => {
    const root = await mkdtemp(join(tmpdir(), "cairn-herdr-replace-"));
    const inputs = herdrReplacement(mode.startsWith("packaged") ? DIRECT_LAUNCHER : GUARD_LAUNCHER);
    const read = inputs[1]!;
    if (mode === "legacy") {
      inputs[1] = withAnswer(read, (answer) => {
        answer.launcher = String(answer.launcher).replace(`, '--socket-path', ${quote(HERDR_SOCKET)}`, "");
      });
    }
    const tool = replay(...inputs);
    try {
      const logPath = join(root, "herdr.log");
      const launcherPath = join(root, "herdr.ps1");
      await writeFile(launcherPath, DIRECT_LAUNCHER);
      await writeFile(logPath, `api socket: ${HERDR_SOCKET}\n${"ordinary output\n".repeat(81)}`);
      const result = await manager(async (executable, args) => {
        const reply = await tool.runTool(executable, args);
        const { operation, script } = tool.calls.at(-1)!;
        if (operation !== "stop-job") return reply;
        const stop = mode === "legacy" ? script.replaceAll(quote(HERDR_SPEC.logPath!), quote(logPath)) : script;
        const fixtureStop = stop.replaceAll(`[IO.File]::ReadAllText(${quote(HERDR_LAUNCHER)})`, `[IO.File]::ReadAllText(${quote(launcherPath)})`);
        return runPowerShell(root, herdrStopFixture(mode) + fixtureStop);
      }).replace(HERDR_SPEC, () => Promise.resolve(undefined), undefined, undefined, restartHerdr);
      const eventsPath = join(root, "events");
      const events = await access(eventsPath).then(() => readFileSync(eventsPath, "utf8").trim().split(/\r?\n/u), () => []);
      assert.deepEqual(events, expectedEvents, JSON.stringify({ events, result }));
      if (reason === undefined) {
        assert.equal(result.outcome, "replaced", JSON.stringify(result));
      } else {
        assert.ok(result.outcome === "refused", JSON.stringify(result));
        assert.match(result.message, /^Herdr not upgraded\. /u);
        assert.match(result.message, reason);
        assert.equal(tool.calls.at(-1)?.operation, "stop-job");
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}

function packagedHerdrXml(): string {
  const name = parseWindowsTaskName(HERDR_TASK);
  if (typeof name !== "string") throw new Error(name.message);
  return windowsTaskXml(name, HERDR_LAUNCHER, { kind: "always" }, undefined, PACKAGED_HOST).replaceAll("{{SID}}", "S-1-5-21-1-2-3-1001");
}

function herdrStopFixture(mode: string): string {
  return `
$global:fixtureMode = ${quote(mode)}
$global:packaged = $global:fixtureMode.StartsWith('packaged')
$global:launcherAlive = $true
$global:serverAlive = $true
$global:replacementAlive = $false
$global:jobProtected = $false
$global:stopSent = $false
$global:listings = 0
$global:enabled = !$global:fixtureMode.Contains('disabled')
class FixtureProcess {
  [string]$Path
  [string]$ProcessName
  [int]$Id
  [int]$Handle = 1
  [int]$ExitCode = 0
  FixtureProcess([int]$id, [string]$path, [string]$name) { $this.Id = $id; $this.Path = $path; $this.ProcessName = $name }
  [bool] WaitForExit([int]$remaining) {
    if ($this.Id -eq 11) { return !$global:launcherAlive }
    [IO.File]::AppendAllText('events', "wait-server\`n")
    if (!$global:stopSent -or $global:fixtureMode.EndsWith('timeout')) { return $false }
    $global:serverAlive = $false
    if ($global:fixtureMode.StartsWith('packaged-respawn')) {
      $global:replacementAlive = $true
      [IO.File]::AppendAllText('events', "respawn:14\`n")
    }
    return $true
  }
  [void] Dispose() {}
}
class CairnTaskJob {
  static [IntPtr] Open([string]$name) { return [IntPtr]1 }
  static [int] ActiveProcesses([IntPtr]$job) { return [int]$global:launcherAlive + [int]$global:serverAlive }
  static [int] TerminateAndWait([IntPtr]$job, [int]$remaining) {
    [IO.File]::AppendAllText('events', "force-kill\`n")
    $global:serverAlive = $false
    return 0
  }
  static [void] Close([IntPtr]$job) {
    if (!$global:launcherAlive -and $global:serverAlive -and !$global:jobProtected) {
      [IO.File]::AppendAllText('events', "kill-on-close\`n")
      $global:serverAlive = $false
    }
  }
  static [void] WaitUntilGone([string]$name, [int]$remaining) {}
}
class CairnTaskJobProcesses {
  static [void] PreserveOnClose([string]$name) { $global:jobProtected = $true; [IO.File]::AppendAllText('events', "protect-job\`n") }
  static [long[]] List([IntPtr]$job) {
    if ($global:fixtureMode -eq 'powershell-pane') { return @(11, 12, 13) }
    if ($global:replacementAlive -and $global:fixtureMode.EndsWith('late') -and ++$global:listings -eq 1) { return @(11) }
    if ($global:replacementAlive) { return @(11, 14) }
    if (!$global:serverAlive -and $global:fixtureMode -eq 'packaged-exited') {
      $global:listings++
      if ($global:listings -eq 1) { return @(11, 15) }
    }
    if (!$global:serverAlive) { return @(@(11) + @(if ($global:fixtureMode -eq 'packaged-suspended') { 15 })) }
    return @(11, 12)
  }
  static [IO.MemoryStream] OpenHerdrPipe([string]$path, [uint32]$id) {
    [IO.File]::AppendAllText('events', "verify-pipe\`n")
    $expected = if ($global:packaged) { ${quote(DIRECT_SOCKET)} } else { ${quote(HERDR_SOCKET)} }
    if ($global:fixtureMode -eq 'unverified' -or $path -cne $expected -or $id -ne 12) { return $null }
    return [IO.MemoryStream]::new()
  }
  static [void] SendHerdrStop([IO.MemoryStream]$pipe) {
    $global:stopSent = $true
    [IO.File]::AppendAllText('events', "send-stop\`n")
    if ($global:launcherAlive -and !$global:packaged) { [IO.File]::AppendAllText('events', "respawn\`n") }
  }
  static [IO.MemoryStream] StopHerdr([string]$path, [uint32[]]$ids) {
    $pipe = [CairnTaskJobProcesses]::OpenHerdrPipe($path, $ids[0])
    if ($null -ne $pipe) { [CairnTaskJobProcesses]::SendHerdrStop($pipe) }
    return $pipe
  }
}
function Add-Type {}
function Get-Process {
  param($Id)
  if ($global:launcherAlive -and $Id -contains 11) { [FixtureProcess]::new(11, 'C:\\Windows\\powershell.exe', 'powershell') }
  if ($global:serverAlive -and $Id -contains 12) { [FixtureProcess]::new(12, ${quote(HERDR_EXE)}, 'herdr') }
  if ($global:replacementAlive -and $Id -contains 14 -and !$global:fixtureMode.EndsWith('missing-row')) {
    $path = if (!$global:fixtureMode.EndsWith('missing-path')) { ${quote(HERDR_EXE)} }
    [FixtureProcess]::new(14, $path, 'herdr')
  }
  if ($Id -contains 13) { [FixtureProcess]::new(13, 'powershell.exe', 'powershell') }
  if ($global:fixtureMode -eq 'packaged-suspended' -and $Id -contains 15) { [FixtureProcess]::new(15, $null, 'node') }
}
function Get-CimInstance {
  param($ClassName, $Filter)
  if ($Filter -eq 'ProcessId = 13') { return @{ CommandLine = 'powershell.exe -NoLogo' } }
  if ($global:packaged) {
    if ($Filter -eq 'ProcessId = 10') { return @{ ExecutablePath = ${quote(PACKAGED_HOST)} } }
    return @{ ParentProcessId = 10; CommandLine = ${quote(`powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${HERDR_LAUNCHER}"`)} }
  }
  $task = Get-ScheduledTask
  @{ CommandLine = $task.Actions[0].Execute + ' ' + $task.Actions[0].Arguments }
}
function Get-ScheduledTask {
  $command = if ($global:packaged) { ${quote(PACKAGED_HOST)} } else { ${quote(FIXTURE_POWERSHELL)} }
  $arguments = if ($global:packaged) { ${quote(`"${HERDR_LAUNCHER}"`)} } else {
    ${quote(`-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${HERDR_LAUNCHER}"`)}
  }
  $state = if ($global:launcherAlive) { 'Running' } else { 'Disabled' }
  @{ TaskName = ${quote(HERDR_TASK)}; TaskPath = '\\'; State = $state; Settings = @{ Enabled = $global:enabled }; Actions = @(@{
    Execute = $command; Arguments = $arguments
  }) }
}
function Export-ScheduledTask {
  $xml = ${quote(packagedHerdrXml())}
  if (!$global:enabled) { $xml = [regex]::Replace($xml, '(<Settings>.*?)<Enabled>true</Enabled>', '$1<Enabled>false</Enabled>') }
  if ($global:stopSent -and $global:fixtureMode.Contains('changed')) { $xml = $xml.Replace('<Hidden>false</Hidden>', '<Hidden>true</Hidden>') }
  $xml
}
function Enable-ScheduledTask { $global:enabled = $true; [IO.File]::AppendAllText('events', "enable\`n") }
function Disable-ScheduledTask { $global:enabled = $false; [IO.File]::AppendAllText('events', "disable\`n") }
function Stop-ScheduledTask { $global:launcherAlive = $false; [IO.File]::AppendAllText('events', "stop-task\`n") }
`;
}

async function checkHerdrStopPipe(script: string) {
  const managed = `C:\\managed\\override-${randomUUID()}.sock`;
  let request = "";
  const server = createServer((socket) => socket.on("data", (data) => { request += data.toString(); }));
  server.listen(`\\\\.\\pipe\\${managed}`);
  try {
    await once(server, "listening");
    const lines = script.split("\n").map((line) => line.trim());
    const loadProcessesType = lines.find((line) => line.startsWith("Add-CairnType -TypeDefinition") && line.endsWith(".ReadToEnd()"));
    const pipeCall = lines.find((line) => line.includes("::OpenHerdrPipe"));
    assert.ok(loadProcessesType && pipeCall);
    const native = await runPowerShell(process.cwd(), `
function Add-CairnType([string]$TypeDefinition) { Add-Type -TypeDefinition $TypeDefinition }
${loadProcessesType}
$decoyName = 'cairn-herdr-${randomUUID()}'
$decoy = [IO.Pipes.NamedPipeServerStream]::new($decoyName, [IO.Pipes.PipeDirection]::InOut)
try {
  if ($null -ne [CairnTaskJobProcesses]::OpenHerdrPipe($decoyName, ${process.pid})) { throw 'verified a foreign process' }
  $server = @{ Id = ${process.pid} }
  ${pipeCall.replace(quote(HERDR_SOCKET), quote(managed))}
  if ($null -eq $pipe) { throw 'managed pipe not verified' }
  try { [CairnTaskJobProcesses]::SendHerdrStop($pipe) } finally { $pipe.Dispose() }
} finally { $decoy.Dispose() }`);
    assert.equal(native.exitCode, 0, native.stderr);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
  assert.deepEqual(JSON.parse(request), { id: "cairn:stop", method: "server.stop", params: {} });
}

void test("a guarded replacement whose disable fails inside the stop call puts the task back as restored", async () => {
  const inputs = withRunLevels("Limited", "Limited");
  const deniedDisable = failedAt(capture("stop-job-ended"), "stop-job", "disable", "Access is denied.");
  const tool = replay(inputs[0]!, inputs[1]!, deniedDisable, restoredAnswer());
  const result = await manager(tool.runTool).replace(spec(), () => Promise.resolve(undefined));
  assert.ok(result.outcome === "failed" && result.step === "disable" && result.previousJob === "restored", JSON.stringify(result));
  assert.equal(tool.remaining(), 0);
});

void test("a disabled task whose job still holds processes reports the live job", async () => {
  const runTool = () => Promise.resolve(reply({ status: "present", definition: "disabled task", launcher: "launcher", enabled: false, running: false, jobActive: 2, jobPids: [42, 43] }));
  const observed = await manager(runTool).inspect(spec().target, { processIds: true });
  assert.equal(observed.status === "present" && observed.jobHoldsProcesses, true);
  assert.deepEqual(observed.status === "present" && observed.processIds, [42, 43]);
});

void test("a re-registration that Task Scheduler reads back with PT72H is a failure naming the limit", async () => {
  const keptDefault = withAnswer(capture("replace-replaced"), (answer) => {
    (answer.task as Record<string, unknown>).timeLimit = "PT72H";
  });
  const tool = replay(capture("resolve-cli-found"), ...REPLACE_SEQUENCE.map(capture), keptDefault);
  const result = await manager(tool.runTool).replace(spec());
  assert.ok(result.outcome === "failed" && result.step === "verify", JSON.stringify(result));
  assert.ok(result.message.includes("time limit is PT72H, not PT0S"), result.message);
});

void test("the deploy preflight passes only when every matching Cairn task holds PT0S, and names any other limit", async () => {
  const unset = withAnswer(capture("preflight-passed"), (answer) => { ((answer.tasks as Record<string, unknown>[])[0] as Record<string, unknown>).timeLimit = ""; });
  const none = withAnswer(capture("preflight-passed"), (answer) => { answer.tasks = []; });
  const read = async (answer: ReturnType<typeof capture>, prefix = TASK) => {
    const result = await checkWindowsTaskTimeLimits(prefix, { runTool: replay(answer).runTool });
    if (result.outcome === "passed") return [result.outcome, ...result.tasks.map((task) => `${task.name} ${task.timeLimit}`)];
    return result.outcome === "failed" ? [result.outcome, result.message, ...result.offences.map((offence) => `${offence.taskPath}${offence.name} ${offence.limit}`)] : [result.outcome];
  };
  assert.deepEqual(await read(capture("preflight-passed")), ["passed", `${TASK} PT0S`]);
  const limited = await read(capture("preflight-pt72h"));
  assert.deepEqual([limited[0], limited.slice(2)], ["failed", [`\\${TASK}-limit PT72H`]]);
  assert.ok(limited[1]?.includes(`\\${TASK}-limit (PT72H)`), limited[1]);
  assert.deepEqual((await read(unset)).at(-1), `\\${TASK} unset, so Task Scheduler's PT72H default`);
  assert.deepEqual(await read(none, "tester-services"), ["no-matching-tasks"], "a preflight that matches no task is never a pass");
});

void test("removal leaves no task behind", async () => {
  const tool = replay(...REMOVE_SEQUENCE.map(capture), capture("remove-removed"));
  const result = await manager(tool.runTool).remove(spec().target);
  assert.deepEqual(result, { outcome: "removed", name: TASK, definitionPath: `${WORK}\\launchers\\${TASK}.ps1` });
  // Stop-ScheduledTask left a running child behind on the Windows host, so the job is ended before the unregister.
  const operations = tool.calls.map((call) => call.operation);
  assert.ok(operations.indexOf("disable") < operations.indexOf("stop-job") && operations.indexOf("stop-job") < operations.indexOf("remove"), operations.join(" "));
  assert.equal(tool.remaining(), 0);
});

void test("CAI-5869: a replace or removal whose stop needed the hard path names why in its result", async () => {
  const timedOut = () => withAnswer(capture("stop-job-ended"), (answer) => { answer.graceful = { outcome: "timed-out" }; });
  const note = `graceful stop timed out after ${String(WINDOWS_GRACEFUL_STOP_SECONDS)} s, so the program was ended`;
  const removal = replay(capture("remove-check-present"), capture("disable-disabled"), timedOut(), capture("remove-removed"));
  assert.deepEqual(await manager(removal.runTool).remove(spec().target), { outcome: "removed", name: TASK, definitionPath: LAUNCHER_PATH, gracefulStop: note });
  const replacement = replay(capture("resolve-cli-found"), capture("replace-read"), capture("disable-disabled"), timedOut(), capture("replace-replaced"));
  const replaced = await manager(replacement.runTool).replace(spec());
  assert.ok(replaced.outcome === "replaced" && replaced.gracefulStop === note, JSON.stringify(replaced));
  const exited = replay(capture("remove-check-present"), capture("disable-disabled"),
    withAnswer(capture("stop-job-ended"), (answer) => { answer.graceful = { outcome: "exited" }; }), capture("remove-removed"));
  assert.equal("gracefulStop" in await manager(exited.runTool).remove(spec().target), false, "a stop the program ended itself adds no note");
});

void test("a removal whose read-back still shows the task, or processes in its job, is a failure", async () => {
  for (const [field, value, named] of [["taskRemains", true, "the scheduled task"], ["jobActive", 1, "1 running processes in the task's job"]] as const) {
    const tool = replay(...REMOVE_SEQUENCE.map(capture), withAnswer(capture("remove-removed"), (answer) => { answer[field] = value; }));
    const result = await manager(tool.runTool).remove(spec().target);
    assert.ok(result.outcome === "failed" && result.step === "verify" && result.message.includes(named), JSON.stringify(result));
  }
});

void test("removing a task that does not exist says so by name", async () => {
  const tool = replay(capture("remove-not-registered"));
  const result = await manager(tool.runTool).remove(spec().target);
  assert.equal(result.outcome, "refused");
  assert.ok(result.outcome === "refused" && result.reason === "not-registered");
  assert.ok(result.message.includes(TASK), result.message);
});

void test("mixed-case task operations use one lowercase task, job and launcher identity", async () => {
  const mixedSpec = spec({ target: { kind: "windows-task", taskName: MIXED_CASE_TASK } });
  const inspectAnswer = withAnswer(as(capture("replace-read"), "inspect"), (answer) => {
    Object.assign(answer, { status: "present", enabled: true, running: false, jobActive: 0, definition: answer.xml });
  });
  const tool = replay(capture("resolve-cli-found"), capture("register-registered"), inspectAnswer,
    capture("resolve-cli-found"), ...REPLACE_SEQUENCE.map(capture), capture("replace-replaced"),
    ...REMOVE_SEQUENCE.map(capture), capture("remove-removed"));
  const services = manager(tool.runTool);
  assert.equal((await services.register(mixedSpec)).outcome, "registered");
  assert.equal((await services.inspect(mixedSpec.target)).status, "present");
  assert.equal((await services.replace(mixedSpec)).outcome, "replaced");
  assert.deepEqual(await services.remove(mixedSpec.target), { outcome: "removed", name: TASK, definitionPath: LAUNCHER_PATH });
  for (const call of tool.calls.filter((call) => call.operation !== "resolve-cli")) {
    assert.ok(call.script.includes(quote(TASK)), `${call.operation} uses the lowercase task name`);
    assert.ok(!call.script.includes(MIXED_CASE_TASK), `${call.operation} carries no mixed-case identity`);
    if (["register", "replace-install", "inspect", "remove"].includes(call.operation)) {
      assert.ok(call.script.includes(quote(LAUNCHER_PATH)), `${call.operation} uses the same launcher`);
    }
    if (["inspect", "stop-job", "remove"].includes(call.operation)) {
      assert.ok(call.script.includes(quote(`Global\\cairn-task-${TASK}`)), `${call.operation} uses the same job`);
    }
    if (["register", "replace-install"].includes(call.operation)) {
      assert.ok(launcherOf(call.script).includes(`Join('Global\\cairn-task-${TASK}')`));
    }
  }
  assert.equal(tool.remaining(), 0);
});

for (const raw of ["cairn-\u212A", "cairn-\u0130", "cairn-\uFF2B"]) void test(`non-ASCII task ${raw} refuses before inspecting or stopping a colliding task`, async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-invalid-task-"));
  const launcher = join(root, "cairn-k.ps1");
  const tasks = new Set(["cairn-k"]);
  const calls: string[] = [];
  await writeFile(launcher, "owned launcher");
  const services = manager(async (_executable, argumentsList) => {
    const script = readFileSync(argumentsList.at(-1)!, "utf8").replace(/^\uFEFF/u, "");
    const operation = /# cairn-operation: (\S+)/u.exec(script)?.[1];
    assert.ok(operation);
    calls.push(operation);
    if (operation === "remove") { tasks.delete("cairn-k"); await rm(launcher); }
    const answer = operation === "inspect" ? { status: "present", definition: "owned task", launcher: "owned launcher", enabled: true, running: false, jobActive: 0 }
      : answerOf(capture(operation === "remove-check" ? "remove-check-present" : operation === "disable" ? "disable-disabled" : operation === "stop-job" ? "stop-job-ended" : "remove-removed"));
    return reply(answer);
  });
  try {
    const target = { kind: "windows-task" as const, taskName: raw };
    assert.equal((await services.inspect(target)).status, "unreadable");
    assert.equal((await services.remove(target)).outcome, "refused");
    assert.equal((await services.register(spec({ target }))).outcome, "refused");
    assert.equal((await services.replace(spec({ target }))).outcome, "refused");
    assert.deepEqual(calls, [], "no inspect, disable, stop or unregister reaches the tool");
    assert.deepEqual([...tasks], ["cairn-k"]);
    assert.equal(readFileSync(launcher, "utf8"), "owned launcher");
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("registering a name Task Scheduler already holds is refused", async () => {
  const tool = replay(capture("resolve-cli-found"), capture("register-exists"));
  const result = await manager(tool.runTool).register(spec());
  assert.ok(result.outcome === "refused" && result.reason === "already-registered", JSON.stringify(result));
});

// A PowerShell run that failed or printed nothing readable must never be taken for a success.
void test("an unreadable Task Scheduler answer is a failure, not a pass", async (context) => {
  const failedPowerShell = capture("powershell-error");
  const present = capture("remove-check-present");
  const silent: Capture = { ...present, stdout: "" };
  const notJson: Capture = { ...present, stdout: `${RESULT_MARKER}{"status":"present",\r\n` };
  const twice: Capture = { ...present, stdout: `${present.stdout}${present.stdout}` };
  await context.test("remove with PowerShell's own error", async () => {
    const result = await manager(replay(as(failedPowerShell, "remove-check")).runTool).remove(spec().target);
    assert.ok(result.outcome === "failed", JSON.stringify(result));
    assert.ok(result.message.includes("No MSFT_ScheduledTask objects found"), result.message);
  });
  for (const [label, answer] of [["no result line", silent], ["a result that is not JSON", notJson], ["two result lines", twice]] as const) {
    await context.test(`remove with ${label}`, async () => {
      const result = await manager(replay(answer).runTool).remove(spec().target);
      assert.equal(result.outcome, "failed");
    });
  }
  await context.test("replace whose install and restore both fail reports the previous task as lost", async () => {
    const tool = replay(
      capture("resolve-cli-found"), ...REPLACE_SEQUENCE.map(capture), as(failedPowerShell, "replace-install"),
      capture("disable-disabled"), capture("stop-job-ended"), as(failedPowerShell, "replace-restore"),
    );
    const result = await manager(tool.runTool).replace(spec());
    assert.ok(result.outcome === "failed" && result.previousJob === "lost", JSON.stringify(result));
  });
  await context.test("preflight with PowerShell's own error", async () => {
    const result = await checkWindowsTaskTimeLimits(TASK, { runTool: replay(as(failedPowerShell, "preflight")).runTool });
    assert.equal(result.outcome, "unreadable");
  });
});

void test("an agent CLI PowerShell cannot find refuses the registration, naming it", async () => {
  const tool = replay(capture("resolve-cli-missing"));
  const result = await manager(tool.runTool).register(spec({ agentCommands: ["cairn-no-such-cli"] }));
  assert.ok(result.outcome === "refused" && result.reason === "agent-cli-unresolved", JSON.stringify(result));
  assert.deepEqual(result.commands, ["cairn-no-such-cli"]);
  assert.equal(tool.remaining(), 0);
  assert.ok(!tool.calls.some((call) => call.operation === "register"), "nothing is registered");
});

void test("a spec PowerShell would pass on wrongly is refused before anything runs", async () => {
  const tool = replay();
  const refusals = await Promise.all([
    manager(tool.runTool).register(spec({ arguments: ["say \"hi\""] })),
    manager(tool.runTool).register(spec({ arguments: [""] })),
    manager(tool.runTool).register(spec({ program: "cmd.exe" })),
    manager(tool.runTool).register(spec({ environment: { ANTHROPIC_API_KEY: "never" } })),
    manager(tool.runTool).register(spec({ run: { kind: "every", intervalSeconds: 30 } })),
    manager(tool.runTool).register(spec({ target: { kind: "launchd", label: "net.example.cairn" } })),
  ]);
  assert.deepEqual(refusals.map((result) => (result.outcome === "refused" ? result.reason : result.outcome)), [
    "invalid-spec",
    "invalid-spec",
    "invalid-spec",
    "invalid-spec",
    "invalid-spec",
    "unsupported-target",
  ]);
  assert.equal(tool.calls.length, 0);
});

type FakeProcess = {
  processId: number;
  parentProcessId: number;
  created: bigint;
  name: string;
  commandLine: string | null;
  inJob: boolean;
  alive: boolean;
  /** Which task definition started it, when the test tracks that. */
  generation?: "old" | "new";
};
type FakeTask = { registered: boolean; enabled: boolean; generation: "old" | "new" };
const LAUNCHER_PATH = `${WORK}\\launchers\\${TASK}.ps1`;
const ownershipXml = String(answerOf(capture("replace-read")).xml).replace("Jetliner\\mavis", "S-1-5-21-1-2-3-1001");
let ownershipReading: ReturnType<typeof normalizeXmlCases> | undefined;
let ownershipRendering: ReturnType<ReturnType<typeof manager>["render"]> | undefined;
async function runPowerShell(directory: string, script: string): Promise<ToolRun> {
  const body = `Set-Location -LiteralPath ${quote(directory)}
[Environment]::CurrentDirectory = ${quote(directory)}
try {
${script}
} finally {
  Set-Location -LiteralPath ${quote(process.cwd())}
  [Environment]::CurrentDirectory = ${quote(process.cwd())}
}`;
  if (process.platform !== "win32") return runToolProcess("pwsh", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(body, "utf16le").toString("base64")]);
  const result = await runInSharedPowerShell("task-test", body);
  if (result === undefined || "failure" in result) throw new Error(result?.failure.message ?? "no shared PowerShell session");
  return result;
}

void test("managed Herdr takes precedence only after User Path exposure", { skip: !hasPowerShell }, () => withSharedPowerShell(async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-herdr-path-"));
  const legacy = join(root, "Cairn", "tools", "herdr-0.9.1");
  const older = join(root, "Cairn", "tools", "herdr-0.9.0");
  const pinned = join(root, "Cairn", "tools", "herdr-0.9.5");
  try {
    await mkdir(pinned, { recursive: true });
    await writeFile(join(pinned, "herdr.exe"), "");
    for (const exposed of [false, true]) {
      const userPath = exposed ? `${older};${pinned}` : older;
      const run = await runPowerShell(root, `$previousLocal = $env:LOCALAPPDATA
$previousPath = $env:Path
try {
  $env:LOCALAPPDATA = ${quote(root)}
  $env:Path = ${quote(exposed ? legacy : `${pinned};${legacy}`)}
  ${windowsPathRefreshSource(true).replace("[Environment]::GetEnvironmentVariable('Path','User')", quote(userPath))}
  Write-Output $env:Path
} finally {
  $env:LOCALAPPDATA = $previousLocal
  $env:Path = $previousPath
}`);
      assert.equal(run.exitCode, 0, run.stderr);
      assert.deepEqual(run.stdout.trim().split(";").filter(entry => [pinned, legacy, older].includes(entry)), exposed ? [pinned, legacy, older] : [legacy, older]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}));

void test("CAI-2433 A1: absent-task script emits the job count before claiming absence", { skip: hasPowerShell ? false : "PowerShell parser required" }, () => withSharedPowerShell(async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-task-absent-"));
  try {
    for (const active of [0, 2]) {
      let wire: Record<string, unknown> | undefined;
      const runTool = async (_executable: string, argumentsList: readonly string[]): Promise<ToolRun> => {
        const script = readFileSync(argumentsList.at(-1)!, "utf8").replace(/^\uFEFF/u, "");
        const prefix = `function Get-ScheduledTask { $null }
class CairnTaskJob { static [IntPtr] Open([string] $name) { return [IntPtr]::new(1) } static [int] ActiveProcesses([IntPtr] $handle) { return ${String(active)} } static [void] Close([IntPtr] $handle) {} }
function Add-Type {}
`;
        const result = await runPowerShell(root, prefix + script);
        assert.equal(result.exitCode, 0, result.stderr);
        wire = JSON.parse(result.stdout.split(/\r?\n/u).find((line) => line.startsWith(RESULT_MARKER))!.slice(RESULT_MARKER.length)) as Record<string, unknown>;
        return result;
      };
      const actual = await manager(runTool).inspect(spec().target);
      assert.equal(wire?.status, "absent");
      assert.equal(wire?.jobActive, active);
      assert.equal(actual.status, active === 0 ? "absent" : "unreadable");
    }
  } finally { await rm(root, { recursive: true, force: true }); }
}));

for (const operation of ["disable", "stop-job", "remove"]) {
  void test(`CAI-2433 A1: ${operation} refuses task ownership changes in real PowerShell`, { skip: hasPowerShell ? false : "PowerShell parser required" }, () => withSharedPowerShell(async () => {
    const root = await mkdtemp(join(tmpdir(), "cairn-task-owner-"));
    try {
      const source = ownershipXml;
      const normalized = await (ownershipReading ??= normalizeXmlCases({ owned: source }));
      assert.ok(normalized.owned?.definition);
      ownershipRendering ??= manager(replay(capture("resolve-cli-found"), as(withAnswer(capture("replace-read"), (answer) => {
        Object.assign(answer, { status: "rendered", definition: normalized.owned!.definition });
      }), "render")).runTool).render(spec());
      const proposal = await ownershipRendering;
      assert.equal(proposal.status, "rendered");
      if (proposal.status !== "rendered") throw new Error("owned launcher rendering refused");
      const launcherText = proposal.definitions[1]!.text;
      const launcherDirectory = process.platform === "win32" ? join(root, "launchers") : "C:\\scratch\\launchers";
      const launcherPath = process.platform === "win32" ? join(launcherDirectory, `${TASK}.ps1`) : `${launcherDirectory}\\${TASK}.ps1`;
      await mkdir(join(root, "launchers"));
      const expected = [{ path: `windows-task:\\${TASK}`, text: normalized.owned.definition }, { path: launcherPath, text: launcherText }];
      await writeFile(process.platform === "win32" ? launcherPath : join(root, launcherPath), launcherText);
      let actualXml = source.replace("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>", "<ExecutionTimeLimit>PT72H</ExecutionTimeLimit>");
      let enabled = true;
      let changeAfterRead = true;
      const calls: string[] = [];
      const scripts: string[] = [];
      const runTool = async (_executable: string, argumentsList: readonly string[]): Promise<ToolRun> => {
        const fromFile = argumentsList.includes("-File");
        const contents = fromFile ? readFileSync(argumentsList.at(-1)!, "utf8") : readFileSync(argumentsList.at(-1)!, "utf8").replace(/^\uFEFF/u, "");
        const script = contents.startsWith("\uFEFF") ? contents.slice(1) : contents;
        if (fromFile) scripts.push(argumentsList.at(-1)!);
        const current = script.split("\n")[0]!.slice("# cairn-operation: ".length);
        calls.push(current);
        if (current !== operation) {
          const answer = current === "remove-check" ? capture("remove-check-present") : current === "disable" ? capture("disable-disabled") : current === "stop-job" ? capture("stop-job-ended") : capture("remove-removed");
          return { exitCode: answer.exitCode, stdout: answer.stdout, stderr: answer.stderr };
        }
        const prefix = `$script:reads = 0
function Get-ScheduledTask { if (![IO.File]::Exists('removed')) { [pscustomobject]@{ TaskPath = '\\'; TaskName = ${quote(TASK)}; State = 'Running'; Settings = @{ Enabled = (${enabled ? "$true" : "$false"} -and ![IO.File]::Exists('disabled')) } } } }
function Export-ScheduledTask { $script:reads++; if (${changeAfterRead ? "$true" : "$false"} -and $script:reads -eq 1) { ${quote(source)} } else { ${quote(actualXml)} } }
function Disable-ScheduledTask { [IO.File]::WriteAllText('disabled', 'disabled') }
function Stop-ScheduledTask { [IO.File]::WriteAllText('stopped', 'stopped') }
function Unregister-ScheduledTask { [IO.File]::WriteAllText('removed', 'removed') }
function Test-Path { param([string]$LiteralPath); [IO.File]::Exists($LiteralPath) }
function Remove-Item { param([string]$LiteralPath, [switch]$Force); [IO.File]::Delete($LiteralPath) }
Add-Type 'public static class CairnTaskJob { public static System.IntPtr Open(string name) { return new System.IntPtr(1); } public static int ActiveProcesses(System.IntPtr handle) { return 0; } public static void Close(System.IntPtr handle) {} public static int TerminateAndWait(System.IntPtr handle, int ceiling) { return 0; } public static void WaitUntilGone(string name, int ceiling) { if (name != "Global\\\\cairn-task-${TASK}" || ceiling != 15000) throw new System.Exception("job wait identity or ceiling differs"); System.IO.File.WriteAllText("job-gone", name); } }'
${operation === "stop-job" ? `Add-Type 'public static class CairnTaskJobProcesses { public static long[] List(System.IntPtr job) { return new long[] { 12 }; } public static object OpenStopPipe(uint id, int timeout) { System.IO.File.WriteAllText("pipe-opened", "opened"); return new CairnFixturePipe(); } public static void SendStop(object pipe, int timeout) { System.IO.File.WriteAllText("stop-sent", "sent"); } public static bool WaitForAnyExit(System.IntPtr[] handles, int timeout) { return true; } }
public class CairnFixturePipe : System.IDisposable { public void Dispose() { System.IO.File.WriteAllText("pipe-disposed", "disposed"); } }'
function Get-Process { param([long[]]$Id) $Id | ForEach-Object { [pscustomobject]@{ Id = $_; Handle = [IntPtr]1 } | Add-Member -MemberType ScriptMethod -Name Dispose -Value {} -PassThru } }
` : ""}function Add-Type {}
`;
        return runPowerShell(root, prefix + script);
      };
      const services = createWindowsTaskServiceManager({ platform: "win32", launcherDirectory, runTool });
      const result = await services.remove(spec().target, expected);
      assert.ok(result.outcome === "failed" && result.step === "ownership", JSON.stringify(result));
      assert.match(result.message, /ownership/u);
      if (operation === "stop-job") {
        assert.doesNotMatch(result.message, /is left disabled/u);
        // CAI-5869: the ownership check runs after the stop pipe opens and before the stop request is sent.
        assert.match(result.message, /graceful stop: failed: task definition ownership changed/u);
        assert.equal(readFileSync(join(root, "pipe-opened"), "utf8"), "opened");
        await assert.rejects(access(join(root, "stop-sent")), { code: "ENOENT" });
        assert.equal(readFileSync(join(root, "pipe-disposed"), "utf8"), "disposed", "the refused send still closes the pipe");
      }
      assert.equal(calls.at(-1), operation);
      for (const marker of ["disabled", "stopped", "removed", "job-gone"]) await assert.rejects(access(join(root, marker)), { code: "ENOENT" });
      actualXml = source.replace("<Settings>", "<Settings><Enabled>false</Enabled>");
      enabled = false;
      changeAfterRead = false;
      await writeFile(process.platform === "win32" ? launcherPath : join(root, launcherPath), launcherText);
      const retried = await services.remove(spec().target, expected);
      assert.equal(retried.outcome, "removed", JSON.stringify(retried));
      if (operation === "stop-job") {
        assert.equal(readFileSync(join(root, "job-gone"), "utf8"), `Global\\cairn-task-${TASK}`);
        assert.equal(readFileSync(join(root, "stop-sent"), "utf8"), "sent");
      }
      for (const path of scripts) await assert.rejects(access(path), { code: "ENOENT" });
    } finally { await rm(root, { recursive: true, force: true }); }
  }));
}
const LAUNCHER_COMMAND = `"powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${LAUNCHER_PATH}"`;
/** The task's launcher and the program it started, both in the task's job. */
function runningTask(): FakeProcess[] {
  return [
    { processId: 4100, parentProcessId: 1200, created: 639263000000000000n, name: "powershell.exe", commandLine: LAUNCHER_COMMAND, inJob: true, alive: true },
    { processId: 4200, parentProcessId: 4100, created: 639263000010000000n, name: "cmd.exe", commandLine: null, inJob: true, alive: true },
  ];
}

const alive = (table: readonly FakeProcess[]): FakeProcess[] => table.filter((entry) => entry.alive);
function failedStop(table: readonly FakeProcess[], operation: string): ToolRun {
  if (operation !== "stop-job") return { ...as(capture("powershell-error"), operation) };
  return withAnswer(capture("stop-job-ended"), (recorded) => { recorded.active = alive(table).filter((entry) => entry.inJob).length; });
}

function listing(table: readonly FakeProcess[]): ToolRun {
  return reply({
    status: "listed",
    processes: alive(table).map((entry) => ({
      processId: entry.processId, parentProcessId: entry.parentProcessId, name: entry.name,
      creationTicks: String(entry.created), commandLine: entry.commandLine,
    })),
  });
}

// Stop-ScheduledTask ends only the task's own process, the launcher; each listed id is ended only if its start time matches.
function stopTree(table: readonly FakeProcess[], script: string): ToolRun {
  if (script.includes("Stop-ScheduledTask")) {
    for (const entry of alive(table)) if (entry.commandLine?.endsWith(`-File "${LAUNCHER_PATH}"`) === true) entry.alive = false;
  }
  const results = [...script.matchAll(/@\{ id = (\d+); ticks = '(\d+)' \}/gu)].map(([, id, ticks]) => {
    const holder = alive(table).find((entry) => entry.processId === Number(id));
    if (holder === undefined) return { processId: Number(id), result: "gone" };
    if (String(holder.created) !== ticks) return { processId: Number(id), result: "other-process" };
    holder.alive = false;
    return { processId: Number(id), result: "ended" };
  });
  return reply({ status: "stopped", results });
}

function stopJob(table: readonly FakeProcess[]): ToolRun {
  const members = alive(table).filter((entry) => entry.inJob);
  for (const entry of members) entry.alive = false;
  return { ...capture(members.length === 0 ? "stop-job-absent" : "stop-job-ended") };
}

// Task Scheduler starts a launcher only for a registered, enabled task, and IgnoreNew drops a start
// while a launcher of the task runs.
function startLauncher(task: FakeTask, table: FakeProcess[]): void {
  const running = alive(table).some((entry) => entry.commandLine === LAUNCHER_COMMAND);
  if (!task.registered || !task.enabled || running) return;
  table.push({
    processId: 6000 + table.length, parentProcessId: 1200, created: 639263000200000000n + BigInt(table.length),
    name: "powershell.exe", commandLine: LAUNCHER_COMMAND, inJob: true, alive: true, generation: task.generation,
  });
}

function schedulerAnswer(task: FakeTask, table: FakeProcess[], operation: string): ToolRun | undefined {
  if (operation === "interval-read") return reply({ status: "seed", boundary: "2026-10-03T00:00:00.000Z" });
  if (operation === "disable") {
    task.enabled = false;
    return { ...capture("disable-disabled") };
  }
  if (operation === "replace-install") {
    Object.assign(task, { registered: true, enabled: true, generation: "new" });
    startLauncher(task, table);
    return { ...capture("replace-replaced") };
  }
  if (operation === "remove") {
    task.registered = false;
    return withAnswer(capture("remove-removed"), (recorded) => { recorded.jobActive = alive(table).filter((entry) => entry.inJob).length; });
  }
  return undefined;
}

function inspectionClock() {
  let instant = 0;
  const timers = new Map<() => void, number>();
  const clock = {
    now: () => instant,
    elapse(milliseconds: number) { instant += milliseconds; },
    schedule(callback: () => void, milliseconds: number) { timers.set(callback, instant + milliseconds); return () => { timers.delete(callback); }; },
    wait(milliseconds: number, signal: AbortSignal) {
      if (signal.aborted) return Promise.resolve();
      instant += milliseconds;
      for (const [callback, deadline] of timers) if (deadline <= instant) { timers.delete(callback); callback(); }
      return Promise.resolve();
    },
  };
  return clock;
}

for (const running of [false, true]) void test(`first interval run settles ${running ? "running" : "completed"} when inspect() follows register()`, async () => {
  const starting = as(withAnswer(capture("replace-read"), (answer) => {
    Object.assign(answer, { status: "present", definition: "matching interval task", enabled: true, running: true, jobActive: 0 });
  }), "inspect");
  const settled = withAnswer(starting, (answer) => { Object.assign(answer, { running, jobActive: running ? 2 : 0 }); });
  const seed = as(withAnswer(capture("replace-read"), (answer) => { Object.assign(answer, { status: "seed", boundary: "2026-10-17T06:39:04.000Z" }); }), "interval-read");
  const tool = replay(seed, capture("resolve-cli-found"), capture("register-registered"), starting, settled);
  const clock = inspectionClock();
  const services = createWindowsTaskServiceManager({ platform: "win32", launcherDirectory: `${WORK}\\launchers`, runTool: tool.runTool, clock });
  assert.equal((await services.register(spec({ run: { kind: "every", intervalSeconds: 300 } }))).outcome, "registered");
  const observed = await services.inspect(spec().target);
  assert.equal(observed.status, "present");
  assert.ok(observed.status === "present" && observed.loaded && observed.running === running);
  assert.ok(clock.now() > 0);
  assert.equal(tool.remaining(), 0);
  assert.ok(xmlOf(tool.calls.find((call) => call.operation === "register")!.script).includes("2026-10-17T06:39:04.000Z"));
});

void test("an interval task whose first run never confirms its job refuses at the inspection deadline", async () => {
  const clock = inspectionClock();
  const services = createWindowsTaskServiceManager({ platform: "win32", launcherDirectory: `${WORK}\\launchers`, clock,
    runTool: () => Promise.resolve(reply({ status: "present", definition: "matching interval task", launcher: "matching launcher", enabled: true, running: true, jobActive: 0 })) });
  const observed = await services.inspect(spec().target);
  assert.equal(observed.status, "unreadable");
  assert.equal(clock.now(), 15_000);
  assert.ok(observed.status === "unreadable" && observed.message.includes(TASK));
  assert.equal(observed.status === "unreadable" && observed.message, `${TASK} inspection timed out; check Task Scheduler`);
});

void test("a blocked read after unconfirmed startup cannot outlive the inspection deadline", async () => {
  const clock = inspectionClock();
  const entered = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<ToolRun>();
  let startingRead = false;
  const services = createWindowsTaskServiceManager({ platform: "win32", launcherDirectory: `${WORK}\\launchers`, clock,
    runTool: () => {
      if (!startingRead) { startingRead = true; return Promise.resolve(reply({ status: "present", definition: "task", launcher: "launcher", enabled: true, running: true, jobActive: 0 })); }
      entered.resolve(); return answer.promise;
    } });
  try {
    const inspecting = services.inspect(spec().target);
    await entered.promise;
    await clock.wait(15_000, new AbortController().signal);
    const observed = await inspecting;
    assert.ok(observed.status === "unreadable" && observed.message.includes(TASK));
    assert.ok(observed.status === "unreadable" && observed.message.includes("inspection timed out"));
  } finally { answer.resolve(reply({ status: "absent", jobActive: 0 })); }
});

void test("Windows render and inspect compare complete Scheduler and launcher definitions", async () => {
  const rendered = as(withAnswer(capture("replace-read"), (answer) => {
    Object.assign(answer, { status: "rendered", definition: "independent scheduler fields" });
  }), "render");
  const inspected = as(withAnswer(capture("replace-read"), (answer) => {
    Object.assign(answer, { status: "present", definition: "independent scheduler fields", launcher: "foreign launcher", enabled: true, running: true, jobActive: 2 });
  }), "inspect");
  const absent = as(withAnswer(capture("remove-not-registered"), (answer) => { Object.assign(answer, { status: "absent", jobActive: answerOf(capture("remove-removed")).jobActive }); }), "inspect");
  const malformed = as(withAnswer(inspected, (answer) => { delete answer.enabled; }), "inspect");
  const disabled = withAnswer(inspected, (answer) => { answer.enabled = false; });
  const tool = replay(capture("resolve-cli-found"), rendered, inspected, disabled, absent, malformed);
  const services = manager(tool.runTool);
  const proposal = await services.render(spec());
  assert.equal(proposal.status, "rendered");
  if (proposal.status !== "rendered") throw new Error("render refused");
  assert.deepEqual(proposal.definitions.map((entry) => entry.path), [`windows-task:\\${TASK}`, LAUNCHER_PATH]);
  assert.equal(proposal.definitions[0]?.text, "independent scheduler fields");
  assert.ok(proposal.definitions[1]?.text.includes("$programArguments = "));
  const observed = await services.inspect({ kind: "windows-task", taskName: TASK.toUpperCase() });
  assert.equal(observed.status, "present");
  if (observed.status !== "present") throw new Error("inspect refused");
  assert.equal(observed.running, true);
  assert.equal(observed.loaded, true);
  assert.equal(observed.definitions[1]?.text, "foreign launcher");
  assert.notDeepEqual(observed.definitions, proposal.definitions);
  const disabledReading = await services.inspect(spec().target);
  assert.ok(disabledReading.status === "present" && !disabledReading.running);
  assert.equal((await services.inspect(spec().target)).status, "absent");
  assert.equal((await services.inspect(spec().target)).status, "unreadable");
  assert.equal(tool.remaining(), 0);
});

void test("Windows control plane and Herdr task XML explicitly request Normal priority", () => {
  for (const serviceName of ["cairn.sidecar", "cairn.connector", "cairn.relay", "cairn.tunnel", "cairn.herdr"]) {
    const name = parseWindowsTaskName(serviceName);
    assert.ok(typeof name === "string");
    assert.match(windowsTaskXml(name, LAUNCHER_PATH, { kind: "always" }), /<Priority>4<\/Priority>/u, serviceName);
  }
});

void test("closed Windows XML matches captured defaults and refuses changed or unknown behavior", { skip: hasPowerShell ? false : "native XML parser requires PowerShell" }, async () => {
  const reading = answerOf(capture("replace-read"));
  const source = String(reading.xml);
  const identity = "S-1-5-21-1111111111-2222222222-3333333333-1001";
  const captured = source.replace("Jetliner\\mavis", identity);
  const proposed = windowsTaskXml(parsedTask(), LAUNCHER_PATH, { kind: "always" }).replaceAll("{{SID}}", identity);
  const documents = {
    captured, proposed,
    equivalent: captured.replace("<UserId>", "\n<UserId>").replace("<StartWhenAvailable>true</StartWhenAvailable>", "<StartWhenAvailable>1</StartWhenAvailable>"),
    changed: captured.replace("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>", "<ExecutionTimeLimit>PT72H</ExecutionTimeLimit>"),
    higher: captured.replace("<LogonType>InteractiveToken</LogonType>", "<LogonType>InteractiveToken</LogonType><RunLevel>HighestAvailable</RunLevel>"),
    disabled: captured.replace("<Settings>", "<Settings><Enabled>false</Enabled>"),
    unknown: captured.replace("<Settings>", "<Settings><MaintenanceSettings />"),
    duplicate: captured.replace("<Exec>", "<Exec><Command>foreign.exe</Command>"),
    malformed: "<Task>", empty: "", missing: proposed.replace("<LogonType>InteractiveToken</LogonType>", ""),
    interval: windowsTaskXml(parsedTask(), LAUNCHER_PATH, { kind: "every", intervalSeconds: 120 }, "2026-10-03T00:00:00.000Z").replaceAll("{{SID}}", identity),
    extraEmptyTrigger: windowsTaskXml(parsedTask(), LAUNCHER_PATH, { kind: "every", intervalSeconds: 120 }, "2026-10-03T00:00:00.000Z").replaceAll("{{SID}}", identity).replace("</Triggers>", "<LogonTrigger/></Triggers>"),
    intervalEquivalent: windowsTaskXml(parsedTask(), LAUNCHER_PATH, { kind: "every", intervalSeconds: 120 }, "2026-10-02T20:00:00-04:00").replaceAll("{{SID}}", identity).replace("PT120S", "PT2M"),
  };
  const results = await normalizeXmlCases(documents);
  for (const name of ["captured", "proposed", "equivalent", "interval", "intervalEquivalent"]) assert.equal(results[name]?.error, undefined, name);
  assert.equal(results.captured?.definition, results.proposed?.definition);
  assert.equal(results.captured?.definition, results.equivalent?.definition);
  assert.equal(results.interval?.definition, results.intervalEquivalent?.definition);
  for (const name of ["changed", "higher", "disabled"]) assert.notEqual(results[name]?.definition, results.proposed?.definition, name);
  for (const name of ["unknown", "duplicate", "malformed", "empty", "missing"]) assert.ok(results[name]?.error, name);
  assert.equal(results.extraEmptyTrigger?.error, "exactly one task trigger is required");
  const fields = definitionFields(results.proposed?.definition ?? "");
  assert.equal(fields["Task/Settings/ExecutionTimeLimit"], "PT0S");
  assert.equal(fields["Task/Settings/RestartOnFailure/Count"], "999");
  assert.equal(fields["Task/Settings/RestartOnFailure/Interval"], "PT1M");
  assert.equal(fields["Task/Principals/Principal/RunLevel"], "LeastPrivilege");
  assert.equal(fields["Task/Principals/Principal/UserId"], identity);
  assert.equal(fields["Task/Actions/Exec/Command"], "powershell.exe");
  assert.equal(fields["Task/Settings/MultipleInstancesPolicy"], "IgnoreNew");
  assert.equal(fields["Task/Settings/Enabled"], "true");
  assert.equal(fields["Task/Settings/Priority"], "7");
});

void test("register and replace transport the same XML bytes used by render", { skip: hasPowerShell ? false : "native XML parser requires PowerShell" }, async () => {
  const proposed = windowsTaskXml(parsedTask(), LAUNCHER_PATH, { kind: "always" });
  const identity = "S-1-5-21-1-2-3-1001";
  const normalized = await normalizeXmlCases({ proposed: proposed.replaceAll("{{SID}}", identity) });
  assert.equal(normalized.proposed?.error, undefined);
  const rendered = as(withAnswer(capture("replace-read"), (answer) => {
    Object.assign(answer, { status: "rendered", definition: normalized.proposed?.definition });
  }), "render");
  const tool = replay(capture("resolve-cli-found"), capture("resolve-cli-found"), capture("resolve-cli-found"), rendered,
    capture("register-registered"), ...REPLACE_SEQUENCE.map(capture), capture("replace-replaced"));
  const services = manager(tool.runTool);
  const rendering = await services.render(spec());
  assert.ok(rendering.status === "rendered");
  assert.equal((await services.register(spec())).outcome, "registered");
  assert.equal((await services.replace(spec())).outcome, "replaced");
  const payloads = tool.calls.filter((call) => ["render", "register", "replace-install"].includes(call.operation));
  assert.equal(payloads.length, 3);
  const renderBytes = Buffer.from(xmlOf(payloads[0]!.script), "utf8");
  for (const payload of payloads) assert.deepEqual(Buffer.from(xmlOf(payload.script), "utf8"), renderBytes);
  const sent = await normalizeXmlCases({ registered: xmlOf(payloads[1]!.script).replaceAll("{{SID}}", identity) });
  assert.equal(rendering.definitions[0]?.text, sent.registered?.definition);
  assert.equal(tool.remaining(), 0);
});

for (const clockBoundary of ["2026-10-06T23:50:28.155Z", "2026-10-06T23:50:28.000Z"]) {
  void test(`CAI-2455: first interval boundary and seed match Task Scheduler at ${clockBoundary}`, async () => {
    const boundary = "2026-10-06T23:50:28.000Z";
    // StartBoundary from native-2331/diag12-5ef5e093/defs-actual.txt, checked at the XML level.
    const storedBoundary = Buffer.from("MjAyNi0xMC0wNlQyMzo1MDoyOC4wMDAwMDAwKzAwOjAw", "base64").toString("utf8");
    const render = as(withAnswer(capture("replace-read"), (answer) => { Object.assign(answer, { status: "rendered", definition: "interval model" }); }), "render");
    const tool = replay(capture("resolve-cli-found"), capture("resolve-cli-found"), render, capture("register-registered"));
    let clock = new Date(clockBoundary);
    const services = createWindowsTaskServiceManager({ platform: "win32", launcherDirectory: `${WORK}\\launchers`, runTool: tool.runTool, now: () => new Date(clock) });
    const intervalSpec = spec({ run: { kind: "every", intervalSeconds: 120 } });
    assert.equal((await services.render(intervalSpec)).status, "rendered");
    clock = new Date("2026-10-07T00:00:00.999Z");
    assert.equal((await services.register(intervalSpec)).outcome, "registered");
    const payloads = tool.calls.filter((call) => ["render", "register"].includes(call.operation));
    assert.equal(payloads.length, 2);
    for (const payload of payloads) {
      const renderedBoundary = /<StartBoundary>([^<]+)<\/StartBoundary>/u.exec(xmlOf(payload.script))?.[1];
      assert.equal(renderedBoundary, boundary);
      assert.equal(new Date(renderedBoundary).toISOString(), new Date(storedBoundary).toISOString());
    }
    assert.ok(payloads[1]!.script.includes(`GetBytes('${boundary}')`));
    const seed = as(withAnswer(capture("replace-read"), (answer) => { Object.assign(answer, { status: "seed", boundary }); }), "interval-read");
    const seededTool = replay(capture("resolve-cli-found"), seed, render);
    const seeded = createWindowsTaskServiceManager({ platform: "win32", launcherDirectory: `${WORK}\\launchers`, runTool: seededTool.runTool, now: () => { throw new Error("an existing seed must not read the clock"); } });
    assert.equal((await seeded.render(intervalSpec)).status, "rendered");
    assert.ok(xmlOf(seededTool.calls.find((call) => call.operation === "render")!.script).includes(`<StartBoundary>${boundary}</StartBoundary>`));
    assert.equal(tool.remaining() + seededTool.remaining(), 0);
  });
}

void test("CAI-2455: an interval seed with milliseconds is refused before registration", async () => {
  const seed = as(withAnswer(capture("replace-read"), (answer) => { Object.assign(answer, { status: "seed", boundary: "2026-10-06T23:50:28.155Z" }); }), "interval-read");
  const tool = replay(capture("resolve-cli-found"), seed, capture("register-registered"));
  const result = await manager(tool.runTool).register(spec({ run: { kind: "every", intervalSeconds: 120 } }));
  assert.ok(result.outcome === "refused" && result.reason === "invalid-spec", JSON.stringify(result));
  assert.ok(result.message.includes("interval seed missing or unreadable"));
  assert.equal(tool.calls.some((call) => call.operation === "register"), false);
});

void test("interval seed reaches backup-shaped services and identical render and registration", async () => {
  const boundary = "2026-10-03T00:00:00.000Z";
  const seed = as(withAnswer(capture("replace-read"), (answer) => { Object.assign(answer, { status: "seed", boundary }); }), "interval-read");
  const render = as(withAnswer(capture("replace-read"), (answer) => { Object.assign(answer, { status: "rendered", definition: "stable interval model" }); }), "render");
  const tool = replay(seed, seed, seed, capture("resolve-cli-found"), capture("resolve-cli-found"), capture("resolve-cli-found"), render, render, capture("register-registered"));
  const services = manager(tool.runTool);
  const intervalSpec = spec({ arguments: ["C:\\cairn\\cli.js", "backup", "run", "--job", "C:\\backup\\job.json"], run: { kind: "every", intervalSeconds: 120 } });
  const first = await services.render(intervalSpec);
  assert.equal(first.status, "rendered");
  assert.deepEqual(await services.render(intervalSpec), first);
  const registered = await services.register(intervalSpec);
  assert.equal(registered.outcome, "registered", JSON.stringify(registered));
  const scripts = tool.calls.filter((call) => ["render", "register"].includes(call.operation));
  assert.equal(scripts.length, 3);
  assert.deepEqual(scripts.map((call) => xmlOf(call.script)), [xmlOf(scripts[0]!.script), xmlOf(scripts[0]!.script), xmlOf(scripts[0]!.script)]);
  assert.ok(xmlOf(scripts[0]!.script).includes(`<StartBoundary>${boundary}</StartBoundary>`));
  const registration = scripts[2]!.script;
  assert.ok(registration.includes("[IO.FileMode]::CreateNew"));
  assert.ok(registration.includes(`GetBytes('${boundary}')`));
  assert.equal(tool.remaining(), 0);
  const missing = as(withAnswer(seed, (answer) => { Object.assign(answer, { status: "missing", taskPresent: true }); }), "interval-read");
  const refusedTool = replay(capture("resolve-cli-found"), missing);
  const refusal = await manager(refusedTool.runTool).register(intervalSpec);
  assert.equal(refusal.outcome, "refused");
  assert.ok(refusal.outcome === "refused" && refusal.message.includes("interval seed missing"));
  assert.equal(refusedTool.calls.some((call) => call.operation === "register"), false);
});

/**
 * A fake Windows host with a process table, so a stop is judged by what is still running after it.
 * A job stop is answered from Windows host captures. A process listing and per-pid stops are answered
 * from the table too, so a stop built either way is held to the same outcome.
 */
function fakeWindows(
  table: FakeProcess[],
  answers: Record<string, Capture[]>,
  options: Readonly<{ afterFirstStop?: () => void; stopsFailAfter?: string; triggerAfterStop?: boolean }> = {},
) {
  const calls: Call[] = [];
  const task: FakeTask = { registered: true, enabled: true, generation: "old" };
  let stopped = false;
  const stopOperations = ["processes", "stop-tree", "stop-job"];
  const answer = (operation: string, script: string): ToolRun => {
    const queued = answers[operation]?.shift();
    if (queued !== undefined) return { exitCode: queued.exitCode, stdout: queued.stdout, stderr: queued.stderr };
    const failing = options.stopsFailAfter !== undefined && calls.some((call) => call.operation === options.stopsFailAfter);
    if (failing && stopOperations.includes(operation)) return failedStop(table, operation);
    const scheduled = schedulerAnswer(task, table, operation);
    if (scheduled !== undefined) return scheduled;
    if (operation === "processes") return listing(table);
    if (operation === "stop-tree") return stopTree(table, script);
    if (operation === "stop-job") return stopJob(table);
    assert.fail(`the fake Windows host has no answer for a ${operation} call`);
  };
  const runTool = (executable: string, argumentList: readonly string[]): Promise<ToolRun> => {
    const script = readFileSync(argumentList.at(-1) ?? "", "utf8").replace(/^\uFEFF/u, "");
    const operation = /# cairn-operation: (\S+)/u.exec(script)?.[1] ?? "unknown";
    const result = answer(operation, script);
    calls.push({ executable, operation, script, length: argumentList.at(-1)?.length ?? 0 });
    // A trigger that fires right after a stop step tries to start the task again.
    if (options.triggerAfterStop === true && (operation === "stop-tree" || operation === "stop-job")) startLauncher(task, table);
    if (!stopped && (operation === "stop-tree" || operation === "stop-job")) {
      stopped = true;
      options.afterFirstStop?.();
    }
    return Promise.resolve(result);
  };
  return { calls, runTool };
}

/** A restore that read the previous definition back enabled, as the replace-read capture had it. */
const restoredAnswer = (): Capture =>
  withAnswer(as(capture("remove-check-present"), "replace-restore"), (recorded) => { Object.assign(recorded, { status: "restored", enabled: true }); });
void test("a replace whose new job cannot be stopped does not restore the previous task beside it", async () => {
  const table = runningTask();
  const host = fakeWindows(
    table,
    {
      "resolve-cli": [capture("resolve-cli-found")],
      "replace-read": [capture("replace-read")],
      "replace-install": [as(capture("powershell-error"), "replace-install")],
      "replace-restore": [restoredAnswer()],
    },
    {
      stopsFailAfter: "replace-install",
      // The new launcher started before the install failed.
      afterFirstStop: () => table.push({ ...runningTask()[0]!, processId: 5100, created: 639263000100000000n }),
    },
  );
  const result = await manager(host.runTool).replace(spec());
  assert.ok(!host.calls.some((call) => call.operation === "replace-restore"), "the previous task was restored beside a running job");
  assert.ok(result.outcome === "failed" && result.previousJob === "lost", JSON.stringify(result));
  assert.ok(result.message.includes("Global\\cairn-task-cairn-lane-smoke-cai-2041 still holds 1 running processes"), result.message);
});

void test("a trigger that fires after the remove's stop starts nothing, so remove never reports removed over a running job", async () => {
  const table = runningTask();
  const host = fakeWindows(table, { "remove-check": [capture("remove-check-present")] }, { triggerAfterStop: true });
  const result = await manager(host.runTool).remove(spec({ run: { kind: "every", intervalSeconds: 120 } }).target);
  const running = table.filter((entry) => entry.alive && entry.inJob);
  assert.ok(!(result.outcome === "removed" && running.length > 0), "remove reported removed while a launcher the trigger started runs");
  assert.equal(result.outcome, "removed", JSON.stringify(result));
  assert.deepEqual(running, []);
});

void test("a trigger that fires after the replace's stop starts nothing of the old definition, so the new one starts", async () => {
  const table: FakeProcess[] = runningTask().map((entry) => ({ ...entry, generation: "old" }));
  const answers = { "resolve-cli": [capture("resolve-cli-found")], "replace-read": [capture("replace-read")] };
  const host = fakeWindows(table, answers, { triggerAfterStop: true });

  const result = await manager(host.runTool).replace(spec({ run: { kind: "every", intervalSeconds: 120 } }));

  const oldRunning = table.filter((entry) => entry.alive && entry.generation === "old");
  assert.ok(!(result.outcome === "replaced" && oldRunning.length > 0), "replace reported replaced while the old definition's launcher runs");
  assert.equal(result.outcome, "replaced", JSON.stringify(result));
  assert.ok(table.some((entry) => entry.alive && entry.generation === "new"), "the new definition started");
});

void test("a PowerShell call that never returns fails at the 120 s ceiling", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const calls: string[] = [];
  let complete: (result: ToolRun) => void = () => undefined;
  let scriptPath = "";
  const hung = (_executable: string, argumentList: readonly string[]): Promise<ToolRun> => {
    calls.push(/# cairn-operation: (\S+)/u.exec(readFileSync(argumentList.at(-1) ?? "", "utf8").replace(/^\uFEFF/u, ""))?.[1] ?? "unknown");
    scriptPath = argumentList.at(-1)!;
    return new Promise<ToolRun>((settle) => { complete = settle; });
  };
  const turn = (): Promise<void> => new Promise((settle) => { setImmediate(settle); });
  const outcome: { settled?: Awaited<ReturnType<ReturnType<typeof manager>["remove"]>> } = {};
  void manager(hung).remove(spec().target).then((result) => { outcome.settled = result; });
  await turn();
  assert.deepEqual(calls, ["remove-check"]);

  context.mock.timers.tick(119_999);
  await turn();
  const early = outcome.settled;
  assert.equal(early, undefined, "the call failed before its ceiling");
  context.mock.timers.tick(1);
  await turn();
  await turn();

  const { settled } = outcome;
  assert.ok(settled !== undefined, "the call is still waiting after the 120 s ceiling");
  assert.ok(settled.outcome === "failed" && settled.message.includes("ran past the 120 s ceiling"), JSON.stringify(settled));
  await access(scriptPath);
  complete({ exitCode: 1, stdout: "", stderr: "terminated" });
  await turn();
  await assert.rejects(access(scriptPath), { code: "ENOENT" });
});

void test("a job that still holds processes after the stop's ceiling fails the stop, naming the count", async () => {
  const stuck = withAnswer(capture("stop-job-ended"), (recorded) => { recorded.active = 2; });
  const tool = replay(capture("remove-check-present"), capture("disable-disabled"), stuck);

  const result = await manager(tool.runTool).remove(spec().target);

  assert.ok(result.outcome === "failed" && result.step === "stop-job", JSON.stringify(result));
  assert.ok(result.message.includes("still holds 2 running processes 15 s after it was terminated"), result.message);
  assert.ok(!tool.calls.some((call) => call.operation === "remove"), "the task is not unregistered while its processes run");
});

void test("a register that fails after starting stops the job before unregistering", async () => {
  const failedAfterStart = withAnswer(capture("register-registered"), (recorded) => {
    Object.assign(recorded, { status: "failed", step: "read-back", message: "read-back failed", launcherWritten: true, registered: true, started: true });
    delete recorded.task;
  });
  const cleaned = withAnswer(as(capture("remove-removed"), "unregister"), (recorded) => {
    recorded.status = "cleaned";
  });
  const table = runningTask();
  const host = fakeWindows(table, { "resolve-cli": [capture("resolve-cli-found")], register: [{ ...failedAfterStart, exitCode: 1 }], unregister: [cleaned] });

  const result = await manager(host.runTool).register(spec());

  assert.ok(result.outcome === "failed" && result.message.endsWith("nothing was left behind"), JSON.stringify(result));
  const operations = host.calls.map((call) => call.operation);
  assert.ok(operations.includes("stop-job") && operations.indexOf("stop-job") < operations.indexOf("unregister"), operations.join(" "));
  assert.deepEqual(table.filter((entry) => entry.alive), [], "what the register started is stopped");
  assert.ok(host.calls.find((call) => call.operation === "unregister")?.script.includes("Unregister-ScheduledTask"), "the task it registered is unregistered");
});

void test("a register that fails before starting leaves any existing task alone", async () => {
  const failedEarly = withAnswer(capture("register-registered"), (recorded) => {
    Object.assign(recorded, { status: "failed", step: "write-launcher", message: "access denied", launcherWritten: false, registered: false, started: false });
    delete recorded.task;
  });
  const cleaned = withAnswer(as(capture("remove-removed"), "unregister"), (recorded) => {
    recorded.status = "cleaned";
  });
  const table = runningTask();
  const host = fakeWindows(table, { "resolve-cli": [capture("resolve-cli-found")], register: [{ ...failedEarly, exitCode: 1 }], unregister: [cleaned] });

  const result = await manager(host.runTool).register(spec());

  assert.equal(result.outcome, "failed");
  assert.ok(!host.calls.some((call) => call.operation === "stop-job"), "nothing is stopped");
  assert.ok(table.every((entry) => entry.alive), "the running task was left alone");
  const cleanup = host.calls.find((call) => call.operation === "unregister");
  assert.ok(cleanup !== undefined && !cleanup.script.includes("Unregister-ScheduledTask"), "nothing is unregistered");
});

void test("a replace whose install fails after starting stops the new job before restoring", async () => {
  const table = runningTask();
  const host = fakeWindows(
    table,
    {
      "resolve-cli": [capture("resolve-cli-found")],
      "replace-read": [capture("replace-read")],
      "replace-install": [withAnswer(as(capture("replace-replaced"), "replace-install"), (recorded) => {
        Object.assign(recorded, { status: "failed", step: "read-back", message: "read-back failed" });
        delete recorded.task;
      })],
      "replace-restore": [restoredAnswer()],
    },
    { afterFirstStop: () => table.push({ ...runningTask()[0]!, processId: 5100, created: 639263000100000000n }) },
  );

  const result = await manager(host.runTool).replace(spec());

  assert.ok(result.outcome === "failed" && result.previousJob === "restored", JSON.stringify(result));
  assert.equal(result.previousStarted, true, "the running task was started again");
  const operations = host.calls.map((call) => call.operation);
  assert.ok(operations.lastIndexOf("stop-job") > operations.indexOf("replace-install"), "the new job is stopped after the failed install");
  assert.ok(operations.lastIndexOf("stop-job") < operations.indexOf("replace-restore"), operations.join(" "));
  assert.deepEqual(table.filter((entry) => entry.alive), [], "the new launcher was ended before the restore");
});

/** A real capture turned into a failed answer from the named step, as a script's catch block emits it. */
function failedAt(recorded: Capture, operation: string, step: string, message: string): Capture {
  const failure = withAnswer(as(recorded, operation), (answer) => {
    for (const key of Object.keys(answer)) Reflect.deleteProperty(answer, key);
    Object.assign(answer, { status: "failed", step, message });
  });
  return { ...failure, exitCode: 1 };
}

const stuckJob = (active: number): Capture => withAnswer(capture("stop-job-ended"), (recorded) => { recorded.active = active; });

void test("a remove whose disable fails stops nothing and unregisters nothing", async () => {
  const table = runningTask();
  const denied = failedAt(capture("disable-disabled"), "disable", "disable", "Access is denied.");
  const host = fakeWindows(table, { "remove-check": [capture("remove-check-present")], disable: [denied] });

  const result = await manager(host.runTool).remove(spec().target);

  assert.ok(result.outcome === "failed" && result.step === "disable", JSON.stringify(result));
  assert.deepEqual(host.calls.map((call) => call.operation), ["remove-check", "disable"]);
  assert.ok(table.every((entry) => entry.alive), "nothing was stopped");
});

void test("a replace whose disable fails puts the previous definition back, and reports it lost if it reads back disabled", async () => {
  const denied = failedAt(capture("disable-disabled"), "disable", "disable", "Access is denied.");
  for (const [restored, previousJob] of [[restoredAnswer(), "restored"], [withAnswer(restoredAnswer(), (recorded) => { recorded.enabled = false; }), "lost"]] as const) {
    const answers = { "resolve-cli": [capture("resolve-cli-found")], "replace-read": [capture("replace-read")], disable: [denied], "replace-restore": [restored] };
    const host = fakeWindows(runningTask(), answers);
    const result = await manager(host.runTool).replace(spec());
    assert.ok(result.outcome === "failed" && result.step === "disable" && result.previousJob === previousJob, JSON.stringify(result));
    assert.ok(previousJob === "restored" || result.message.includes("reads back as"), result.message);
    assert.deepEqual(host.calls.map((call) => call.operation), ["resolve-cli", "replace-read", "disable", "replace-restore"]);
  }
});

void test("a refused Windows rollback never registers or starts the previous task", async () => {
  const answers = { "resolve-cli": [capture("resolve-cli-found")], "replace-read": [capture("replace-read")],
    "stop-job": [stuckJob(1)], "replace-restore": [restoredAnswer()] };
  const host = fakeWindows(runningTask(), answers);
  const result = await manager(host.runTool).replace(spec(), undefined, undefined, () => Promise.resolve("rollback refused"));
  assert.ok(result.outcome === "failed" && result.step === "rollback" && result.message === "rollback refused", JSON.stringify(result));
  assert.ok(!host.calls.some((call) => call.operation === "replace-restore"));
});

void test("a replace whose stop of the previous job fails puts the definition back but reports the previous task lost", async () => {
  const answers = { "resolve-cli": [capture("resolve-cli-found")], "replace-read": [capture("replace-read")], "stop-job": [stuckJob(1)], "replace-restore": [restoredAnswer()] };
  const host = fakeWindows(runningTask(), answers);

  const result = await manager(host.runTool).replace(spec());

  assert.ok(result.outcome === "failed" && result.step === "stop-job" && result.previousJob === "lost", JSON.stringify(result));
  assert.ok(result.message.includes("the previous definition was put back, but its job did not end cleanly"), result.message);
  assert.deepEqual(host.calls.map((call) => call.operation), ["resolve-cli", "replace-read", "disable", "stop-job", "replace-restore"]);
});

void test("a register cleanup whose stop fails leaves the task registered and disabled, and says so", async () => {
  const failedAfterStart = withAnswer(capture("register-registered"), (recorded) => {
    Object.assign(recorded, { status: "failed", step: "read-back", message: "read-back failed", launcherWritten: true, registered: true, started: true });
    delete recorded.task;
  });
  const answers = { "resolve-cli": [capture("resolve-cli-found")], register: [{ ...failedAfterStart, exitCode: 1 }], "stop-job": [stuckJob(1)] };
  const host = fakeWindows(runningTask(), answers);

  const result = await manager(host.runTool).register(spec());

  assert.ok(result.outcome === "failed" && result.message.endsWith("is left registered and disabled"), JSON.stringify(result));
  assert.ok(!host.calls.some((call) => call.operation === "unregister"), "nothing is unregistered while its job may run");
});

void test("captured Scheduler Running with zero job members refuses to establish stopped state", async () => {
  // The captured launcher path uses the existing synthetic fixture path.
  const captured = JSON.parse(gunzipSync(Buffer.from("H4sIAAAAAAAAE71YaZObyJb9K4oax7MdcpUkhDa/qAkjQIhdYhPQmuhgSRYJJYgd9ev/PonKLrfdtud9mHj1oQrIc2/ePU/WHw+JU0EvAvnDx4f/GgifXwZBmg/KCAwK9OZXCfAHpVOcB54T5/CpiH3gOfmHQZPHZQngwO0Gn+5LoygtyscC5HXsgaeBArLE8cAgBz0SFIO4fDrmR/iGzvM0J7wyTuEuBwHIAUSw58FbMoVlDCvwtof9ht6KNAH/8/GjXJVZVdLQS/0Yhgj5mwba8unLB4TQtc2yFyrzbvBH/zAYEL7/qHUZGNx/UyCIYdxvOXgngeZRdk/AKwes/KSWOXAuCnB85Pl3a2R6yXJQFEjsibHj7AU7ePcdTASXNO++LH7oLa9BXiK7Nnl6WTsFmONoFZn67u0WL1ji8w9ZGJY63blSRA6HE1D4jsBQtI+Bc3y1Dp7e6otSEWgHA7LtwyvRcTpLNpxlrRNBC26B3BABfpZ4/KZqZsTuD/LthGGrKXsATNeZYpnazU678U4yWh/4icYZW1UR9fSQglo2St62om0GzY61d/SkjTz1zJfjCF5PtxtZloqUZtuNSc63CnbGNreG3OMtvuY2YVuQlqdO6ssm8a9aspRDAbfG1jwehj42v4r1rhuVkxvT7G+jLiFUey6MuDaEa35o4T69qCuLhvP1XpgpXhNpE4Mv2JN7nlyZEc5kmO42w2oidK2strWdNGrFj4XGdi5YPlwl1D6hFLEaapk77S4rHLKz/Sxv6xWzJf1yXM5KXmm37WkS4RNKcfhoWW6StsNOVq2dDPNSSpgrbjtLsRKGAWQ3N11GFE56yywMRjYwS7W3B94Ohw1V1OFc8TCWx5JlJcleIcxabQ+vw9RZLQ+ZcCBS0+kCOClH4XR0YXTRssoZ56gLxTXik4Hnib41CKElAW7AzBXlNX9T6kDH1Dwqu7LRTkF+1srJyaPxSeMr9nYy5mz6PBencRamF3CCEFspaqttlEKQNpRhekbVAZdcjIeqLM+6jjPmjcaR1NVdqxFTaZMDeZmaBCnNT6ZJCWRFpVkDl2Ur63PDvi6nRW4HJn5oaWEccGFUH2TmlhsH5syG0KF3OK5ljMLTM/WKJ1qritp1b65HBOUwB51RipyjFfMKZ6ugAeyI513dOQ+19jai+LNgx2ru0qPRmh6aDmrOFp+5m+SsB5soz/aEEO305JyPbq4so35bRnCfbcbX2vSNSSgkptcOC2XSVIZEJxI5c/zDfufdmLV3hpw/2lVlc5usrnB4dVp/hk3RPtz8ZCtZHGxHiym5SODQ6zrpNNywh8iMTytYerkkefO8tvMoXwfXqtpAinION2GGlwzVmiYzV9rsZPB8LIxR5cN0yLVsR+3kSF9NVdpcbsI0XCw7Zl8U7HjqJRPxwB8gywUYSU67ek5ziZha+xtsLDKo95g9qyuSpli7GwIZnzpgYa1JZrmSyoI/r2R/bHklM5zREjikS7wkGaaRlUJcw5mMzxjxOurwAm26XEvLW+TVOZ/GzU6SIj5J5EnTCCdeMksmo5itE41Xeza0Io0LMVLZrS/tTZG7eQCHh2aVeptyvI2b8RzaM1QQgRI27okYMkHaWGetA6uDF+NJs1clSy/HqL/zOejAnh8F86F3y+pEFDiuydzTeF5PjZ3iRJcgXqutQJyuPNaBoc+L2/rKHUbOSicCggFVuyE1Z79LmNNEJ7ZmPGvm2areYIbWrAO1wEN7K+zWk6rEcmCurAtTxFO+dL1l3JocU+50CeNQ4dsBQx1CIpkSRFs0XMVfGF/1YFIUe/twnljVdkQ10C1bsiB9gl+n2LwBnU1hvJBR6fS0X+4EyVpVLlBP6lCri4jjh7Pr0ITxWDPoshadJMhHQWet1mGkm3h2UW8dZ0r6FRNXBxHDhVt8PuSXcrjNlsr6NsREnjJWWSANQyz2Vb7BUkK57Tets7qRVSlBqZvSCzHAVjM+xW1Nty+ClBrGOsJ9xbrgQII0tVvPoXOh5Ijb2Vc3wgPIsPJYm2gpUbM14H1jbflzYyEtgmC9ujCBt6sdZS5pkrSaQcXNG5zlwmnltpDJHU3zh9cc6NwyTSzeGSetQra8kVY3LI1xESrDyGGuVE2rp5FnR5NAyB1sF9hilVvzoNS32HhRz/JIi9ZGx2WMYYLRph0tTnpmZcvNyB7v9vtKbhaRsV6fuCG7aBfnot1fZqPzeYjTUhuiQVGo571vwQLoYFE5mhdfK3vGo0RfA3Wt2wrBbdRxCMkpvexYx7zuKOwQBOcY3+8o7zpfNERHjSYHjkLtSa01f64W9AbwRkgSO3xEnaeM3QhJdBXn2JYUhtvhnKhF74Yls7rd7b2NyPIumDukN0lXi7MZ7OQSYJez5os3Nji1ixFhjq11MwJ0SBBv379//2Hw23cH+1+exdTv+QYFvM/fkMBTTw20lIb+u/cvzOLNne1wqdszEbJ/1hA9Qu9IlEtj+O4tk6SukxyPd+BjT54evyFPb++a/kSMqvSiL4Tl+HDHfPyWZw28tEr8AUzLgYf4RQkGiJyd0C6IThXowf0wKNI7W8vyNMwRAWmc4g4vSicvgf9x8Obdm9+f6NYDWc9/EFspCicE748Pg38NELV63MQJYkn9751TRoiGfTwedUTjiuPR8S8xPB6fktTr/UEqS/DZreMxSUME+WwngoRvB49ElgHoDx5fyVpVBssX/0Abl4PJ3fE7DQSw/rgjtO2d+aEtd5/t7w1BeiHKxan459vBcPAKfZUzKeZ3UpY2LPP7VhbpLyq+s9pLYRCHb7+RUjVCo38l9FdXv4r+TOArQldpZafIG1b4OVAF5aOA9N956KOAWHHuJD8O+oviLzn9VYhe/j6BFnwjQ+RhdQEQFcnz4NO7H3j6UpwuAEkMz4+u452r7BEbY/PJeIIfjxn6gMrka4aPRz8uyuPRjeHTqXgp4Sbqa+fdmzKvwPsvhfwmr6D6Unx9h1AokFp86RtLLz0pbT6jwnuTfBQIVaNNViNlqg/c4+Rl+R+DV+c//c0j7L//MUHFu0lz2vGiL0z8D9RCb35HZf3nf7aw3/SVTaIcIPPf/NWdX/Z1L4QC9Cr8T3RRurdsrxy192Q8KP7TLXrP2qOaAJANHlU0BaFfIENee/bhwwPKLURCDx/7lH948F/vVegK2Y/B0Sd09eln6bOo4rfjfTSOXi57xehTf8NDV7fnvWmMHWbVfbdOt8Abvab5WdBntb7lavuSFLZKlNplVamH2dg2uciaKpl/0UNBN3D7IE18JqndZF27THIC6poE5jrypmIoGH7mXpTan0hjcGgTlo4ym1ESNyZK5UVvvL9lnodJnWUqJ2fTFpZpVBYWJR6UPAvbZN4FrzwsOaN9Ig+RGu9Gxz+yHJ0kFwf6zx6zmiIbbw5jFC45SwCjP/8If0jzM4olFeeofNEN8gtoh66KXpw5SfH1cfQp9r8P2w9xQhqmsL/yPn8bKkN3sTJxw+df7qJUUAA1SJ41xkDxU/beJcEcFDcb038p2Fcj6z/r3bgVNL0UT3QpauFMPOmIkHs3MR7fREpvJW0/lTViKmgiJlLnmah5Y4nqsUQj7l9tU0CIZk1+H5QsDNKRrrDPJiNFjslVApRQCo2TZbJf8Giw9n1TjIgkSZutk/sayFFfoF549rfcxP6q+lvoveJlSIF74n4GpeLCeUWzgQzXTolmdwyKZ/uyKbyvsXkVoaHjJuDnKvsCqHr3+tEoxJe4fNY3+0Zv/g7dxr4P4E93Yv0EfLW0eglar6wV6fGv0crLxJFh//Xf20At0+wFT/8iYN+IHJy47L1Mq7uPrUr8XUCskjLOEsBCZBH0QLFLk9jrUA37lTvlEu1iTL+XQcWX5nHZPUs/CNqraxsnTqocoOasYPksa+fZ/wll0ZDKaye5W6v9wD3UJTJMOjb4ZdxeURIoG9TqRI3091XxU4l7fR0iAL9CfxbhPg9swCAiGP475YjaU4dxEAN0kbr/Uw99pWEYw5/vcHDOQEuRE98r1fI4DNGQ/zxqXt5GFEic7vsa/jH0J73xY/D/02BBRxciy/34rcHDx/GHh/6grAp0avVEHx03CABe7Ho52/78X5HplsMeFQAA", "base64")).toString("utf8")) as Record<string, unknown>;
  assert.equal(captured.running, true);
  assert.equal(captured.enabled, true);
  assert.equal(captured.jobActive, 0);
  const services = createWindowsTaskServiceManager({ platform: "win32", launcherDirectory: "C:\\scratch\\launchers", runTool: () => Promise.resolve(reply(captured)), clock: inspectionClock() });
  const observed = await services.inspect({ kind: "windows-task", taskName: "cairn.sidecar" });
  assert.equal(observed.status, "unreadable", "contradictory captured state cannot prove the live sidecar stopped");
});

void test("a Windows start asserts ownership before enabling and running, refuses a held job, and never stops anything", async () => {
  const launcher = `${WORK}\\launchers\\${TASK}.ps1`;
  const expected = [{ path: `windows-task:\\${TASK}`, text: "owned task" }, { path: launcher, text: "owned launcher" }];
  const target = { kind: "windows-task", taskName: TASK } as const;
  const answers = [said("start", { status: "started" }), said("start", { status: "running" }), said("start", { status: "job-holds", jobActive: 2 }), said("start", { status: "not-registered" })];
  const tool = replay(...answers);
  const service = manager(tool.runTool);
  assert.deepEqual(await service.start(target, expected), { outcome: "started", name: TASK, definitionPath: launcher });
  assert.deepEqual(await service.start(target, expected), { outcome: "started", name: TASK, definitionPath: launcher, alreadyRunning: true });
  const held = await service.start(target, expected);
  assert.equal(held.outcome === "refused" ? held.reason : held.outcome, "job-holds-processes");
  assert.equal((await service.start(target, expected)).outcome, "refused");
  const script = tool.calls[0]!.script;
  assert.deepEqual(tool.calls.map((call) => call.operation), ["start", "start", "start", "start"]);
  for (const write of ["Enable-ScheduledTask", "Start-ScheduledTask"]) {
    assert.ok(script.includes(`Assert-CairnTaskOwnership; ${write} -TaskPath '\\' -TaskName $name`), `${write} runs only after an ownership check`);
    assert.ok(script.indexOf("if ($jobActive -gt 0)") < script.indexOf(write), `the job check precedes ${write}`);
  }
  assert.doesNotMatch(script, /Disable-ScheduledTask|Stop-ScheduledTask|Unregister-ScheduledTask|Register-ScheduledTask|TerminateAndWait/u);
});

void test("Windows removeSelf runs disable, unregister, launcher, interval in order without stopping its own job and names leftovers on failure", async () => {
  const launcher = `${WORK}\\launchers\\${TASK}.ps1`;
  const interval = `${launcher}.interval`;
  const target = { kind: "windows-task", taskName: TASK } as const;
  const answers = [
    said("remove-self", { status: "removed", step: null, errors: [], taskRemains: false, launcherRemains: false, intervalRemains: false }),
    said("remove-self", { status: "not-registered" }),
    said("remove-self", { status: "incomplete", step: "delete-launcher", errors: ["delete-launcher: file locked"], taskRemains: false, launcherRemains: true, intervalRemains: true }),
    said("remove-self", { status: "incomplete", step: "disable", errors: ["disable: access denied"], taskRemains: true, launcherRemains: true, intervalRemains: true }),
  ];
  const tool = replay(...answers);
  const service = manager(tool.runTool);
  assert.deepEqual(await service.removeSelf!(target), { outcome: "removed", name: TASK, definitionPath: launcher });
  const absent = await service.removeSelf!(target);
  assert.equal(absent.outcome === "refused" && absent.reason, "not-registered");
  const leftover = await service.removeSelf!(target);
  assert.equal(leftover.outcome, "failed");
  if (leftover.outcome !== "failed") throw new Error("expected failed");
  assert.match(leftover.message, /the scheduled task .* is gone, but left behind/u);
  assert.ok(leftover.message.includes(launcher), leftover.message);
  assert.ok(leftover.message.includes(interval), leftover.message);
  const disableFailed = await service.removeSelf!(target);
  assert.equal(disableFailed.outcome, "failed");
  if (disableFailed.outcome !== "failed") throw new Error("expected failed");
  assert.equal(disableFailed.step, "disable");
  assert.match(disableFailed.message, /the scheduled task/u);

  const script = tool.calls[0]!.script;
  const disableAt = script.indexOf("Disable-ScheduledTask");
  const unregisterAt = script.indexOf("Unregister-ScheduledTask");
  const launcherAt = script.indexOf("Remove-Item -LiteralPath $launcherPath");
  const intervalAt = script.indexOf("Remove-Item -LiteralPath $intervalPath");
  assert.ok(disableAt > 0 && disableAt < unregisterAt && unregisterAt < launcherAt && launcherAt < intervalAt, "order must be disable, unregister, launcher, interval");
  assert.doesNotMatch(script, /Stop-ScheduledTask|TerminateAndWait|SendStop/u, "removeSelf must not stop its own running job");
  assert.equal(tool.remaining(), 0);
});

void test("Windows removeSelf re-enables the task when unregister fails and catches unexpected script errors with partial state", async () => {
  const launcher = `${WORK}\\launchers\\${TASK}.ps1`;
  const target = { kind: "windows-task", taskName: TASK } as const;
  const answers = [
    said("remove-self", { status: "incomplete", step: "unregister", errors: ["unregister: access denied"], taskRemains: true, launcherRemains: true, intervalRemains: true }),
    said("remove-self", { status: "incomplete", step: "unregister", errors: ["unregister: access denied", "re-enable: task disabled"], taskRemains: true, launcherRemains: true, intervalRemains: true }),
    said("remove-self", { status: "failed", step: "find", message: "find: scheduler unreachable", errors: ["find: scheduler unreachable"], taskRemains: null, launcherRemains: null, intervalRemains: null }, 1),
    said("remove-self", { status: "failed", step: "delete-launcher", message: "delete-launcher: file locked; read-back: access denied", errors: ["delete-launcher: file locked", "read-back: access denied"], taskRemains: false, launcherRemains: true, intervalRemains: null }, 1),
  ];
  const tool = replay(...answers);
  const service = manager(tool.runTool);

  const unregisterFailed = await service.removeSelf!(target);
  assert.equal(unregisterFailed.outcome, "failed");
  if (unregisterFailed.outcome !== "failed") throw new Error("expected failed");
  assert.equal(unregisterFailed.step, "unregister");
  assert.match(unregisterFailed.message, /the scheduled task.*unregister: access denied/u);

  const reenableFailed = await service.removeSelf!(target);
  assert.equal(reenableFailed.outcome, "failed");
  if (reenableFailed.outcome !== "failed") throw new Error("expected failed");
  assert.equal(reenableFailed.step, "unregister");
  assert.ok(reenableFailed.message.includes("unregister: access denied"), reenableFailed.message);
  assert.ok(reenableFailed.message.includes("re-enable: task disabled"), reenableFailed.message);

  const earlyCatch = await service.removeSelf!(target);
  assert.equal(earlyCatch.outcome, "failed");
  if (earlyCatch.outcome !== "failed") throw new Error("expected failed");
  assert.equal(earlyCatch.step, "find");
  assert.ok(earlyCatch.message.includes("find: scheduler unreachable"), earlyCatch.message);

  const lateCatch = await service.removeSelf!(target);
  assert.equal(lateCatch.outcome, "failed");
  if (lateCatch.outcome !== "failed") throw new Error("expected failed");
  assert.equal(lateCatch.step, "delete-launcher");
  assert.ok(lateCatch.message.includes(launcher), lateCatch.message);
  assert.ok(lateCatch.message.includes("delete-launcher: file locked"), lateCatch.message);
  assert.ok(lateCatch.message.includes("read-back: access denied"), lateCatch.message);

  // Verify the generated script re-enables after failed unregister and wraps the body in an outer try/catch.
  const script = tool.calls[0]!.script;
  const outerTry = script.indexOf("try {\n  $hadTask = $null -ne (Find-Task $name)");
  const unregisterAt = script.indexOf("Unregister-ScheduledTask");
  const reenableAt = script.indexOf("Enable-ScheduledTask -TaskPath '\\' -TaskName $name");
  const readBackAt = script.indexOf("$step = 'read-back'");
  const outerCatch = script.lastIndexOf("} catch {");
  assert.ok(outerTry > 0, "outer try must wrap Find-Task and Test-Path");
  assert.ok(unregisterAt > outerTry && reenableAt > unregisterAt, "Enable-ScheduledTask must follow failed Unregister-ScheduledTask");
  assert.ok(outerCatch > readBackAt, "outer catch must wrap read-back too");
  assert.ok(script.slice(outerCatch).includes("status = 'failed'") && script.slice(outerCatch).includes("taskRemains = $taskRemains"), "outer catch must emit partial state");
  assert.equal(tool.remaining(), 0);
});

void test("Windows removeSelf re-enables before looking up the task after a failed unregister so a throwing lookup still leaves the task enabled", async () => {
  const target = { kind: "windows-task", taskName: TASK } as const;
  const tool = replay(
    said("remove-self", {
      status: "incomplete", step: "unregister",
      errors: ["unregister: access denied", "check-after-re-enable: scheduler rpc unavailable"],
      taskRemains: true, launcherRemains: true, intervalRemains: true,
    }),
    said("remove-self", {
      status: "failed", step: "unregister",
      message: "unregister: access denied; check-after-re-enable: scheduler rpc unavailable; read-back: scheduler rpc unavailable",
      errors: ["unregister: access denied", "check-after-re-enable: scheduler rpc unavailable", "read-back: scheduler rpc unavailable"],
      taskRemains: true, launcherRemains: null, intervalRemains: null,
    }, 1),
  );
  const service = manager(tool.runTool);

  const incomplete = await service.removeSelf!(target);
  assert.equal(incomplete.outcome, "failed");
  if (incomplete.outcome !== "failed") throw new Error("expected failed");
  assert.equal(incomplete.step, "unregister");
  assert.ok(incomplete.message.includes("unregister: access denied"), incomplete.message);
  assert.ok(incomplete.message.includes("check-after-re-enable: scheduler rpc unavailable"), incomplete.message);

  const failedReadBack = await service.removeSelf!(target);
  assert.equal(failedReadBack.outcome, "failed");
  if (failedReadBack.outcome !== "failed") throw new Error("expected failed");
  assert.equal(failedReadBack.step, "unregister");
  assert.ok(failedReadBack.message.includes("unregister: access denied"), failedReadBack.message);
  assert.ok(failedReadBack.message.includes("check-after-re-enable: scheduler rpc unavailable"), failedReadBack.message);
  assert.ok(failedReadBack.message.includes("read-back: scheduler rpc unavailable"), failedReadBack.message);

  const script = tool.calls[0]!.script;
  const notClearedBlock = script.slice(script.indexOf("if (-not $taskCleared)"));
  const enableAt = notClearedBlock.indexOf("Enable-ScheduledTask -TaskPath '\\' -TaskName $name");
  const lookupAt = notClearedBlock.indexOf("Find-Task $name");
  assert.ok(enableAt > 0, "Enable-ScheduledTask must run when task is not cleared");
  assert.ok(lookupAt > enableAt, "re-enable must run BEFORE any post-unregister Find-Task lookup so a throwing lookup cannot skip re-enable");
  assert.equal(tool.remaining(), 0);
});

void test("Windows task launcher writes set this user as owner on register, replace and restore so strict launcher ownership holds", async () => {
  const hostDigest = "ab".repeat(32);
  const hostPath = `${WORK}\\launchers\\cairn-task-host-${hostDigest}.exe`;
  const launcherPath = `${WORK}\\launchers\\${TASK}.ps1`;
  const hostAction = `${hostPath} "${launcherPath}"`;
  const taskHost = {
    digest: hostDigest,
    files: {
      write: () => Promise.resolve({ created: true }),
      remove: () => Promise.resolve("removed" as const),
      candidates: () => Promise.resolve([]),
    },
  };
  const assertOwnedLauncherWrite = (script: string, label: string, expectSetAccessControl: boolean) => {
    assert.ok(script.includes("$ownerUser = [Security.Principal.WindowsIdentity]::GetCurrent().User"), `${label}: missing current user lookup`);
    assert.ok(script.includes("$launcherSecurity = [Security.AccessControl.FileSecurity]::new()"), `${label}: missing FileSecurity`);
    assert.ok(script.includes("$launcherSecurity.SetOwner($ownerUser)"), `${label}: missing SetOwner on launcher FileSecurity`);
    assert.ok(script.includes("$launcherSecurity.SetAccessRuleProtection($true, $false)"), `${label}: missing protected DACL`);
    assert.ok(script.includes("FileSystemAccessRule]::new($ownerUser, 'FullControl', 'Allow')"), `${label}: missing owner FullControl rule`);
    assert.ok(!script.includes("[IO.File]::WriteAllText($launcherPath"), `${label}: must not write launcher with default owner`);
    if (expectSetAccessControl) {
      assert.ok(script.includes("[IO.FileMode]::Create,"), `${label}: expected FileMode::Create`);
      assert.ok(script.includes("$stream.SetAccessControl($launcherSecurity)"), `${label}: overwriting an existing launcher must set owner on the handle`);
    } else {
      assert.ok(script.includes("[IO.FileMode]::CreateNew,"), `${label}: guarded register must use FileMode::CreateNew with security`);
    }
  };

  // Unguarded register (including interval seed and missing launcher directory).
  const intervalTool = replay(
    capture("resolve-cli-found"),
    said("interval-read", { status: "missing", taskPresent: false }),
    capture("register-registered"),
  );
  const intervalResult = await manager(intervalTool.runTool).register(spec({ run: { kind: "every", intervalSeconds: 120 } }));
  assert.equal(intervalResult.outcome, "registered");
  const registerScriptText = intervalTool.calls.find((call) => call.operation === "register")!.script;
  assertOwnedLauncherWrite(registerScriptText, "register", true);
  assert.ok(registerScriptText.includes("$dirSecurity.SetOwner($ownerUser)"), "missing launcher directory must be created with this user as owner");
  assert.ok(registerScriptText.includes("[IO.Directory]::CreateDirectory($launcherDir, $dirSecurity)"), "directory creation must pass DirectorySecurity");
  assert.ok(registerScriptText.includes("$handle = [IO.FileStream]::new($seed, [IO.FileMode]::CreateNew, [Security.AccessControl.FileSystemRights]::FullControl, [IO.FileShare]::None, 4096, [IO.FileOptions]::None, $launcherSecurity)"), "interval seed must be created with owner FileSecurity");

  // Guarded register (createNew = true).
  const guardedRegistered = withAnswer(capture("register-registered"), (answer) => {
    (answer.task as Record<string, unknown>).actions = [hostAction];
  });
  const guardedTool = replay(
    capture("resolve-cli-found"),
    said("render", { status: "rendered", definition: "rendered-xml" }),
    guardedRegistered,
    said("host-health", { status: "hashed", digest: hostDigest }),
  );
  const guardedService = createWindowsTaskServiceManager({ platform: "win32", launcherDirectory: `${WORK}\\launchers`, runTool: guardedTool.runTool, taskHost });
  const guardedResult = await guardedService.register(spec(), { expectedDefinitions: [] });
  assert.equal(guardedResult.outcome, "registered", JSON.stringify(guardedResult));
  const guardedRegisterScript = guardedTool.calls.find((call) => call.operation === "register")!.script;
  assertOwnedLauncherWrite(guardedRegisterScript, "guarded register", false);

  // Replace-install and replace-restore (rollback).
  const table = runningTask();
  const host = fakeWindows(
    table,
    {
      "resolve-cli": [capture("resolve-cli-found")],
      "replace-read": [capture("replace-read")],
      "replace-install": [as(capture("powershell-error"), "replace-install")],
      "replace-restore": [restoredAnswer()],
    },
  );
  const failedReplace = await manager(host.runTool).replace(spec());
  assert.ok(failedReplace.outcome === "failed" && failedReplace.previousJob === "restored", JSON.stringify(failedReplace));
  const replaceInstallScriptText = host.calls.find((call) => call.operation === "replace-install")!.script;
  const replaceRestoreScriptText = host.calls.find((call) => call.operation === "replace-restore")!.script;
  assertOwnedLauncherWrite(replaceInstallScriptText, "replace-install", true);
  assertOwnedLauncherWrite(replaceRestoreScriptText, "replace-restore", true);

  // Ownership verification stays strict (this user only, never widening to Administrators).
  const ownershipCheck = windowsLauncherOwnership(launcherPath);
  assert.ok(ownershipCheck.includes("$security.Owner -ne $user"), "windowsLauncherOwnership must require this user as owner");
  assert.ok(!ownershipCheck.includes("$security.Owner.Value -in"), "windowsLauncherOwnership must not widen owner acceptance");
});
