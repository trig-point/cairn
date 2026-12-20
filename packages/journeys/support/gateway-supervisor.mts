import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pollDelay } from "node:timers/promises";
import { promisify } from "node:util";
import { taskXmlPolicy } from "./gateway-task-xml.mts";

export type ReplicaPlatform = "darwin" | "win32";
export type Command = (file: string, args: readonly string[], signal: AbortSignal, env?: NodeJS.ProcessEnv) =>
  Promise<{ code: number; stdout: string; stderr: string }>;
type Definition = { path: string; text: string };
export type ServiceGenerations = { pending: readonly Definition[] | null; recorded: readonly Definition[] | null };
export type SupervisorState = { definition: string | undefined; task: string | undefined; loaded: boolean; active: boolean };
const runFile = promisify(execFile);
export const command: Command = async (file, args, signal, env) => {
  try { return { code: 0, ...await runFile(file, args, { env, signal, windowsHide: true }) }; }
  catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    if (typeof failure.code !== "number") throw new Error(`Could not run ${file}`, { cause: error });
    return { code: failure.code, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
  }
};

export async function poll<Value>(label: string, signal: AbortSignal, read: () => Promise<Value | undefined>): Promise<Value> {
  try {
    for (;;) {
      signal.throwIfAborted();
      const result = await read();
      if (result !== undefined) return result;
      await pollDelay(250, undefined, { signal });
    }
  } catch (error) { throw new Error(`Could not confirm ${label}`, { cause: error }); }
}

export async function supervisorPowerShell(run: Command, script: string, signal: AbortSignal, env?: NodeJS.ProcessEnv): Promise<string> {
  const result = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference='Stop'; ${script}`], signal, env);
  assert.equal(result.code, 0, "Gateway PowerShell operation failed");
  return result.stdout.trim();
}

export const jobApi = `Add-Type @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
public static class JourneyJob {
  [StructLayout(LayoutKind.Sequential)] struct Accounting { public long TotalUserTime, TotalKernelTime, PeriodUserTime, PeriodKernelTime; public uint Faults, Total, Active, Exited; }
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateJobObject(IntPtr job, uint code);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, out Accounting info, int size, IntPtr returned);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);
  public static IntPtr Open(string name) {
    var job = OpenJobObject(12u, false, name);
    if (job != IntPtr.Zero) return job;
    int error = Marshal.GetLastWin32Error();
    if (error == 2) return IntPtr.Zero;
    throw new Win32Exception(error);
  }
  public static uint ActiveProcesses(IntPtr job) {
    Accounting info;
    if (!QueryInformationJobObject(job, 1, out info, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero)) throw new Win32Exception(Marshal.GetLastWin32Error());
    return info.Active;
  }
  public static uint TerminateAndWait(IntPtr job) {
    if (!TerminateJobObject(job, 1)) throw new Win32Exception(Marshal.GetLastWin32Error());
    var clock = Stopwatch.StartNew();
    uint active;
    while ((active = ActiveProcesses(job)) != 0 && clock.ElapsedMilliseconds < 15000) Thread.Sleep(100);
    return active;
  }
}
'@`;

export const taskPath = (name: string) => `windows-task:\\${name}`;
const taskNameScript = (name: string) => {
  assert.match(name, /^cairn\.[a-z][a-z-]*$/u, "Unexpected Cairn service name");
  return `$name='${name}';`;
};
const stateScript = (name: string) => `${taskNameScript(name)} $task=Get-ScheduledTask -TaskPath '\\' | Where-Object TaskName -eq $name;`;
const job = (name: string) => `'Global\\cairn-task-${name}'`;
const taskIdentity = (text: string) => text.split(/\r?\n/u).filter((line) =>
  !/^Task\/Settings\/Enabled=(?:dHJ1ZQ==|ZmFsc2U=)$/u.test(line)).join("\n");

function matches(state: SupervisorState, path: string, name: string, generation: readonly Definition[] | null | undefined): boolean {
  if (state.definition === undefined || !generation?.some((file) => file.path === path && file.text === state.definition)) return false;
  const task = state.task;
  return task === undefined ? !state.active :
    generation.some((file) => file.path === taskPath(name) && taskIdentity(file.text) === taskIdentity(task));
}

async function readDefinition(path: string, platform: ReplicaPlatform): Promise<string | undefined> {
  try {
    assert.ok((await lstat(path)).isFile(), "Gateway definition must be a regular file");
    const bytes = await readFile(path);
    return platform === "win32" ? new TextDecoder("utf-8", { fatal: true }).decode(bytes) : bytes.toString("utf8");
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; return undefined; }
}

function launchdPath(output: string, target: string): string | undefined {
  const [header, ...lines] = output.trimEnd().split(/\r?\n/u);
  if (header !== target + " = {" || lines.pop() !== "}") return undefined;
  let indent: string | undefined;
  const blocks: string[] = [], paths: string[] = [];
  for (const line of lines.filter((row) => row.trim())) {
    const field = line.trim();
    const fieldIndent = /^[\t ]*/u.exec(line)![0];
    if (field === "}") { if (blocks.pop() !== fieldIndent) return undefined; continue; }
    if (blocks.length === 0) {
      indent ??= fieldIndent;
      if (!fieldIndent || fieldIndent !== indent || !field.includes(" = ")) return undefined;
      if (field.startsWith("path = ")) paths.push(field.slice("path = ".length));
    }
    if (field.endsWith("= {")) blocks.push(fieldIndent);
  }
  return blocks.length === 0 && paths.length === 1 ? paths[0] : undefined;
}

function ownedWindowsScript(name: string): string {
  return `${taskNameScript(name)}
${taskXmlPolicy}
$owner = ConvertFrom-Json $env:CAIRN_JOURNEY_SERVICE_OWNER
function Read-OwnedLauncher {
  $item = Get-Item -LiteralPath $owner.path -Force
  if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
      [IO.File]::ReadAllText($owner.path) -cne $owner.launcher) { throw 'Launcher ownership changed' }
}
function Read-OwnedTask([bool]$registered) {
  $current = Get-ScheduledTask -TaskPath '\\' | Where-Object TaskName -eq $name
  if ([bool]$current -ne $registered) { throw 'Task registration changed' }
  if ($registered) {
    if ($current.TaskPath -cne '\\' -or $current.TaskName -ine $name) { throw 'Task identity changed' }
    $xml = Normalize-JourneyTask ([string](Export-ScheduledTask -TaskPath '\\' -TaskName $name))
    $identity = ($xml.Split([char]10) | Where-Object { $_ -cnotmatch '^Task/Settings/Enabled=(dHJ1ZQ==|ZmFsc2U=)$' }) -join [char]10
    if ($identity -cne $owner.task) { throw 'Task definition changed' }
  }
  Read-OwnedLauncher
  return $current
}`;
}

export function gatewaySupervisor(platform: ReplicaPlatform, directory: string, run: Command = command, uid = process.getuid?.()) {
  const definitionPath = (name: string) => join(directory, `${name}.${platform === "darwin" ? "plist" : "ps1"}`);
  const ownedGeneration = (name: string, state: SupervisorState, saved: ServiceGenerations | undefined) =>
    [saved?.pending, saved?.recorded].find((generation) => matches(state, definitionPath(name), name, generation));
  const owns = (name: string, state: SupervisorState, saved: ServiceGenerations | undefined) => !!ownedGeneration(name, state, saved);
  const target = (name: string) => {
    assert.ok(uid !== undefined, "Launchd GUI UID is missing");
    return `gui/${uid}/${name}`;
  };
  const ps = (script: string, signal: AbortSignal) => supervisorPowerShell(run, script, signal);

  async function launchdLoaded(name: string, signal: AbortSignal): Promise<boolean> {
    const result = await run("/bin/launchctl", ["print", target(name)], signal);
    if (result.code === 113 && /Could not find service/iu.test(result.stderr)) return false;
    assert.equal(result.code, 0, `Could not inspect ${name}`);
    assert.equal(launchdPath(result.stdout, target(name)), definitionPath(name), `Unexpected definition for ${name}`);
    return true;
  }
  async function jobActive(name: string, signal: AbortSignal): Promise<boolean> {
    const reply = await ps(`${jobApi}
$held = [JourneyJob]::Open(${job(name)})
if ($held -eq [IntPtr]::Zero) { 0 }
else { try { [JourneyJob]::ActiveProcesses($held) } finally { $null = [JourneyJob]::CloseHandle($held) } }`, signal);
    assert.match(reply, /^\d+$/u, "Task job inspection returned no active count");
    return Number(reply) > 0;
  }
  async function inspect(name: string, signal: AbortSignal): Promise<SupervisorState> {
    const definition = await readDefinition(definitionPath(name), platform);
    if (platform === "darwin") return { definition, task: undefined, loaded: await launchdLoaded(name, signal), active: false };
    const reply = await ps(`${stateScript(name)} if ($task) {
${taskXmlPolicy}
Normalize-JourneyTask ([string](Export-ScheduledTask -TaskPath '\\' -TaskName $name))
} else { 'ABSENT' }`, signal);
    assert.ok(reply === "ABSENT" || reply.startsWith("Task/"), "Task Scheduler inspection returned no definition");
    return { definition, task: reply === "ABSENT" ? undefined : reply, loaded: reply !== "ABSENT", active: await jobActive(name, signal) };
  }
  async function tearDownWindows(name: string, current: SupervisorState, saved: ServiceGenerations | undefined,
    remove: boolean, signal: AbortSignal): Promise<void> {
    assert.ok(current.loaded || !current.active, "Task job is active without a Scheduler registration");
    const generation = ownedGeneration(name, current, saved);
    assert.ok(generation, `${name} service ownership changed`);
    const path = definitionPath(name);
    const launcher = generation.find((file) => file.path === path)!.text;
    const expected = current.loaded ? taskIdentity(generation.find((file) => file.path === taskPath(name))!.text) : null;
    const env = { ...process.env, CAIRN_JOURNEY_SERVICE_OWNER: JSON.stringify({ path, launcher, task: expected }) };
    const active = await supervisorPowerShell(run, `${ownedWindowsScript(name)}
${jobApi}
$registered = $null -ne $owner.task
$remove = ${remove ? "$true" : "$false"}
$held = [JourneyJob]::Open(${job(name)})
try {
  $task = Read-OwnedTask $registered
  if ($registered) {
    Disable-ScheduledTask -InputObject $task | Out-Null
    $task = Read-OwnedTask $true
    if ($held -eq [IntPtr]::Zero) { $held = [JourneyJob]::Open(${job(name)}) }
    if ($task.State -eq 'Running') { Stop-ScheduledTask -InputObject $task | Out-Null }
  }
  $active = 0
  if ($held -ne [IntPtr]::Zero) {
    if (!$registered) {
      if ([JourneyJob]::ActiveProcesses($held) -ne 0) { throw 'Task job is active without a Scheduler registration' }
    } else {
      $null = Read-OwnedTask $true
      $active = [JourneyJob]::TerminateAndWait($held)
    }
  }
  if ($active -eq 0) {
    if ($registered) {
      $task = Read-OwnedTask $true
      if ($task.State -ne 'Disabled') { throw ('Task remains ' + $task.State + ' after disable and stop') }
      if ($remove) { Unregister-ScheduledTask -InputObject $task -Confirm:$false }
    }
    if ($remove) {
      $null = Read-OwnedTask $false
      Remove-Item -LiteralPath $owner.path -Force
    }
  }
  $active
} finally { if ($held -ne [IntPtr]::Zero) { $null = [JourneyJob]::CloseHandle($held) } }`, signal, env);
    assert.equal(active, "0", `${name} job still has active processes`);
  }
  async function stopLaunchd(name: string, saved: ServiceGenerations | undefined, signal: AbortSignal): Promise<void> {
    const current = await inspect(name, signal);
    if (!current.loaded) return;
    assert.ok(owns(name, current, saved), `${name} service ownership changed`);
    const result = await run("/bin/launchctl", ["bootout", target(name)], signal);
    if (result.code !== 0) {
      assert.ok(!await launchdLoaded(name, signal), `Could not unload ${name}`);
      return;
    }
    await poll(`launchd job ${name} removed`, signal, async () => await launchdLoaded(name, signal) ? undefined : true);
  }
  async function stop(name: string, signal: AbortSignal, saved: ServiceGenerations | undefined): Promise<void> {
    if (platform === "win32") await tearDownWindows(name, await inspect(name, signal), saved, false, signal);
    else await stopLaunchd(name, saved, signal);
  }
  async function remove(name: string, saved: ServiceGenerations | undefined, signal: AbortSignal): Promise<void> {
    const current = await inspect(name, signal);
    if (!current.loaded && !current.active && current.definition === undefined) return;
    if (platform === "win32") {
      await tearDownWindows(name, current, saved, true, signal);
      const remaining = await inspect(name, signal);
      assert.ok(!remaining.loaded && !remaining.active && remaining.definition === undefined, `${name} remains or changed after removal`);
      return;
    }
    assert.ok(owns(name, current, saved), `${name} service ownership changed`);
    await stopLaunchd(name, saved, signal);
    const remaining = await inspect(name, signal);
    assert.ok(!remaining.loaded && owns(name, remaining, saved), `${name} remains or changed after removal`);
    await rm(definitionPath(name));
  }
  async function start(name: string, signal: AbortSignal): Promise<void> {
    if (platform === "win32") {
      await ps(`${stateScript(name)} if (!$task) { throw 'Cairn task missing' }; Enable-ScheduledTask -InputObject $task | Out-Null; Start-ScheduledTask -InputObject $task`, signal);
      await poll(`running ${name} job`, signal, async () => await jobActive(name, signal) ? true : undefined);
    } else {
      assert.equal((await run("/bin/launchctl", ["bootstrap", `gui/${uid}`, definitionPath(name)], signal)).code, 0, `Could not load ${name}`);
      assert.ok(await launchdLoaded(name, signal), `${name} did not load`);
    }
  }
  return { definitionPath, inspect, owns, stop, start, remove };
}
