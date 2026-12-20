#!/usr/bin/env node
import { withPowerShellScript } from "../src/windows-powershell.ts";
// Registers, restarts, replaces, preflights and removes throwaway scheduled tasks through the real
// Task Scheduler. On Windows it runs PowerShell locally; elsewhere pass `--ssh <host>` to send each
// script to a Windows host. `--capture <dir>` keeps every PowerShell call and answer as JSON.
// Run: node packages/host-service/smoke/windows-task.mts --ssh <ssh-alias> --work 'C:\cairn-smoke' --capture ./capture
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { parseArgs } from "node:util";
import {
  checkWindowsTaskTimeLimits,
  createWindowsTaskServiceManager,
  parseWindowsTaskName,
  type ServiceResult,
  type ServiceSpec,
  type ToolRun,
  type ToolRunner,
} from "../src/index.ts";
import { launcherJobLines } from "../src/windows-job.ts";

const SMOKE_TASK = "cairn-lane-smoke-cai-2041";
const LIMITED_TASK = `${SMOKE_TASK}-limit`;
const RESTART_WAIT_CEILING_MILLISECONDS = 180_000;
const CHILD_RUN_SECONDS = 19;
const PING_ARGUMENTS = `-n ${String(CHILD_RUN_SECONDS + 1)} 127.0.0.1`;
const POLL_SPACING_MILLISECONDS = 3_000;
const RUN_MARKER = "cai2041-smoke-run";
const REPLACED_MARKER = "cai2041-replaced-run";
const SPAWNED_PING = "-n 30 127.0.0.1";
const THROTTLE_SECONDS = 20;
const ORPHAN_PING = "-n 601 127.0.0.1";
const EVERY_OLD_PING = "-n 150 127.0.0.1";
const EVERY_NEW_PING = "-n 151 127.0.0.1";
/** Each job stop's answer, so the output shows whether a stop found the job or found it gone. */
const jobStops: string[] = [];

const { values: flags } = parseArgs({
  options: { ssh: { type: "string" }, work: { type: "string" }, capture: { type: "string" } },
});
const work = flags.work;
if (work === undefined || !/^[A-Za-z]:\\/u.test(work)) throw new Error("--work must name an absolute Windows directory");

let callNumber = 0;
const runTool: ToolRunner = async (executable, argumentList) => {
  const [command, commandArguments] = flags.ssh === undefined
    ? [executable, [...argumentList]]
    : ["ssh", [flags.ssh, executable, ...argumentList]];
  const result = await new Promise<ToolRun>((settle) => {
    execFile(command, commandArguments, { encoding: "utf8", maxBuffer: 16 << 20, windowsHide: true }, (error, stdout, stderr) => {
      settle({ exitCode: error === null ? 0 : typeof error.code === "number" ? error.code : 1, stdout, stderr });
    });
  });
  const script = readFileSync(argumentList.at(-1)!, "utf8").replace(/^\uFEFF/u, "");
  if (script.includes("# cairn-operation: stop-job")) jobStops.push(result.stdout.trim());
  if (flags.capture !== undefined) {
    const operation = /# cairn-operation: (\S+)/u.exec(script)?.[1];
    if (operation === undefined) throw new Error("Missing captured PowerShell operation");
    mkdirSync(flags.capture, { recursive: true });
    callNumber += 1;
    const file = join(flags.capture, `${String(callNumber).padStart(2, "0")}-${operation}.json`);
    const record = { capturedAt: new Date().toISOString(), host: flags.ssh ?? "local", operation, script, ...result };
    writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
  }
  return result;
};

// Reads a task outside the module under test, so its own read-back is not the only witness.
async function readTaskIndependently(name: string): Promise<string> {
  const script = [
    "$ProgressPreference = 'SilentlyContinue'",
    `$task = Get-ScheduledTask | Where-Object TaskName -eq '${name}'`,
    "if ($null -eq $task) { 'absent'; exit 0 }",
    "$info = Get-ScheduledTaskInfo -InputObject $task",
    "[pscustomobject]@{ TaskName = $task.TaskName; State = [string]$task.State; ExecutionTimeLimit = $task.Settings.ExecutionTimeLimit;",
    "  RestartCount = $task.Settings.RestartCount; RestartInterval = $task.Settings.RestartInterval;",
    "  Triggers = ($task.Triggers | ForEach-Object { $_.CimClass.CimClassName + ' repeat=' + $_.Repetition.Interval + ' duration=[' + $_.Repetition.Duration + ']' }) -join '; ';",
    "  Action = ($task.Actions | ForEach-Object { $_.Execute + ' ' + $_.Arguments }) -join '; ';",
    "  LastRunTime = [string]$info.LastRunTime; LastTaskResult = $info.LastTaskResult } | Format-List | Out-String -Width 400",
  ].join("\n");
  return (await runRaw(script)).stdout.trim();
}

async function runRaw(script: string): Promise<ToolRun> {
  return withPowerShellScript(`# cairn-operation: smoke-read\n${script}`, (argumentList) => runTool("powershell.exe", argumentList));
}

const processQuery = (fragment: string): string =>
  `@(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${fragment}*' -and $_.CommandLine -notlike '*Get-CimInstance*' })`;
async function countProcesses(fragment: string): Promise<number> {
  const answer = (await runRaw(`${processQuery(fragment)}.Count`)).stdout.trim();
  if (!/^\d+$/u.test(answer)) throw new Error(`process count for ${fragment} did not parse: ${answer}`);
  return Number(answer);
}
async function listProcesses(fragment: string): Promise<string> {
  const answer = await runRaw(`${processQuery(fragment)} | ForEach-Object { [string]$_.ProcessId + ' ' + $_.Name + ' ' + $_.CommandLine }`);
  return `processes matching ${fragment}: ${answer.stdout.trim() === "" ? "none" : `\n${answer.stdout.trim()}`}`;
}

type Child = Readonly<{ processId: number; ageSeconds: number; startedAt: string }>;
async function youngestChild(fragment: string): Promise<Child | undefined> {
  const answer = (await runRaw(`${processQuery(fragment)} | Sort-Object CreationDate -Descending | Select-Object -First 1 | ForEach-Object { [string]$_.ProcessId + ' ' + [int]((Get-Date) - $_.CreationDate).TotalSeconds + ' ' + $_.CreationDate.ToString('o') }`)).stdout.trim();
  const [processId, ageSeconds, startedAt] = answer.split(" ");
  return processId === undefined || startedAt === undefined ? undefined : { processId: Number(processId), ageSeconds: Number(ageSeconds), startedAt };
}
async function processAge(processId: number): Promise<string> {
  const answer = (await runRaw(`$found = Get-Process -Id ${String(processId)} -ErrorAction SilentlyContinue; if ($null -eq $found) { 'gone' } else { 'running ' + $found.ProcessName }`)).stdout.trim();
  return answer;
}
async function secondsSince(isoTime: string): Promise<string> {
  return (await runRaw(`[int]((Get-Date) - [DateTime]::Parse('${isoTime}')).TotalSeconds`)).stdout.trim();
}

// Waits for a child program under five seconds into its run, so only a stop can end it in time.
async function checkChildStoppedBy(verb: string, act: () => Promise<ServiceResult>, expected = `${verb}d`): Promise<void> {
  let child = await youngestChild(RUN_MARKER);
  const deadline = Date.now() + RESTART_WAIT_CEILING_MILLISECONDS;
  while ((child === undefined || child.ageSeconds > 5) && Date.now() < deadline) child = await youngestChild(RUN_MARKER);
  check(`a child program started under five seconds ago is running just before the ${verb}`, child !== undefined && child.ageSeconds <= 5, child ?? "none");
  const result = await act();
  check(verb, result.outcome === expected, result);
  const survivor = child === undefined ? undefined : await processAge(child.processId);
  const runningPings = await countProcesses(PING_ARGUMENTS);
  check(
    `the ${verb} stopped the running child instead of leaving it to finish its ${String(CHILD_RUN_SECONDS)} s run`,
    child !== undefined && survivor === "gone" && (await countProcesses(RUN_MARKER)) === 0 && runningPings === 0,
    { child, afterwards: survivor, pings: await listProcesses(PING_ARGUMENTS), sinceChildStartSeconds: child === undefined ? undefined : await secondsSince(child.startedAt) },
  );
}

async function waitForProcess(fragment: string): Promise<boolean> {
  const deadline = Date.now() + RESTART_WAIT_CEILING_MILLISECONDS;
  while (Date.now() < deadline) {
    if ((await countProcesses(fragment)) > 0) return true;
    await pause(POLL_SPACING_MILLISECONDS);
  }
  return false;
}

// Replaces the task with a throttled program and returns the seconds between its run starts.
async function runStartGaps(marker: string, command: string): Promise<number[]> {
  const replaced = await manager.replace({ ...spec, arguments: ["/c", command], run: { kind: "always", restartThrottleSeconds: THROTTLE_SECONDS } });
  check(`replace with ${marker}`, replaced.outcome === "replaced", replaced);
  let starts: number[] = [];
  const deadline = Date.now() + RESTART_WAIT_CEILING_MILLISECONDS;
  while (starts.length < 3 && Date.now() < deadline) {
    await pause(POLL_SPACING_MILLISECONDS);
    starts = (await readLog()).split(/\r?\n/u).filter((line) => line.includes(marker)).flatMap((line) => {
      const clock = /(\d{1,2}):(\d{2}):(\d{2})\.(\d{2})/u.exec(line);
      return clock === null ? [] : [Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3]) + Number(clock[4]) / 100];
    });
  }
  console.log(`\n=== INFO ${marker} log lines:\n${(await readLog()).split(/\r?\n/u).filter((line) => line.includes(marker) || line.includes("restarting")).slice(-8).join("\n")}`);
  return starts.slice(1).map((start, index) => Math.round((start - (starts[index] ?? start)) * 10) / 10);
}

let strayProcessId = 0;
let holderProcessId = 0;
const failures: string[] = [];
function check(step: string, passed: boolean, detail: unknown): void {
  console.log(`\n=== ${passed ? "PASS" : "FAIL"} ${step}\n${typeof detail === "string" ? detail : JSON.stringify(detail, null, 2)}`);
  if (!passed) failures.push(step);
}

const logPath = `${work}\\service.log`;
const readLog = async (): Promise<string> =>
  (await runRaw(`if (Test-Path -LiteralPath '${logPath}') { Get-Content -LiteralPath '${logPath}' }`)).stdout.trim();

const manager = createWindowsTaskServiceManager({ platform: "win32", launcherDirectory: `${work}\\launchers`, runTool });
const spec: ServiceSpec = {
  target: { kind: "windows-task", taskName: SMOKE_TASK },
  program: "C:\\Windows\\System32\\cmd.exe",
  // Each run lives CHILD_RUN_SECONDS, so a replace can land while a child program is running.
  arguments: ["/c", `echo ${RUN_MARKER} %DATE% %TIME% & ping ${PING_ARGUMENTS} >nul & exit 3`],
  workingDirectory: work,
  environment: { XDG_STATE_HOME: `${work}\\state` },
  agentCommands: ["cmd"],
  run: { kind: "always" },
  logPath,
};

try {
  await runRaw(`New-Item -ItemType Directory -Force -Path '${work}' | Out-Null; Remove-Item -Force -ErrorAction SilentlyContinue '${logPath}'`);
  const refusal = await manager.register({ ...spec, agentCommands: ["cmd", "cairn-no-such-cli"] });
  check("an unresolvable CLI is refused", refusal.outcome === "refused" && refusal.reason === "agent-cli-unresolved", refusal);

  // A launcher that cannot create its job must not start the program: hold the job's name first.
  // Held from another logon session, the name is refused as access denied rather than as existing.
  const holderLog = `${work}\\job-holder.log`;
  const holderName = parseWindowsTaskName(SMOKE_TASK);
  if (typeof holderName !== "string") throw new Error(holderName.message);
  const holder = [
    ...launcherJobLines(holderName, (text) => `  ${text} | Out-File -FilePath '${holderLog}' -Append -Encoding utf8`),
    `'holding' | Out-File -FilePath '${holderLog}' -Append -Encoding utf8`,
    "Start-Sleep -Seconds 300",
  ].join("\r\n");
  const holderPath = `${work}\\job-holder.ps1`;
  const started = await runRaw([
    `[IO.File]::WriteAllText('${holderPath}', [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(holder, "utf8").toString("base64")}')))`,
    `Remove-Item -Force -ErrorAction SilentlyContinue '${holderLog}'`,
    `$created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""${holderPath}""" }`,
    "[string]$created.ProcessId",
  ].join("\n"));
  holderProcessId = Number(started.stdout.trim());
  let holding = "";
  const holdDeadline = Date.now() + RESTART_WAIT_CEILING_MILLISECONDS;
  while (!holding.includes("holding") && Date.now() < holdDeadline) {
    await pause(POLL_SPACING_MILLISECONDS);
    holding = (await runRaw(`if (Test-Path -LiteralPath '${holderLog}') { Get-Content -LiteralPath '${holderLog}' }`)).stdout;
  }
  check("another process holds the task's job name", holding.includes("holding"), holding);
  const blocked = await manager.register(spec);
  check("register while the job name is held", blocked.outcome === "registered", blocked);
  let refusalLog = "";
  const refusalDeadline = Date.now() + RESTART_WAIT_CEILING_MILLISECONDS;
  while (!refusalLog.includes("could not create or join its job") && Date.now() < refusalDeadline) {
    await pause(POLL_SPACING_MILLISECONDS);
    refusalLog = await readLog();
  }
  check(
    "a launcher that cannot create its job exits naming why and never starts the program",
    refusalLog.includes("could not create or join its job") && !refusalLog.includes(RUN_MARKER) && (await countProcesses(RUN_MARKER)) === 0,
    { log: refusalLog, task: await readTaskIndependently(SMOKE_TASK) },
  );
  await runRaw(`Stop-Process -Id ${String(holderProcessId)} -Force -ErrorAction SilentlyContinue`);
  holderProcessId = 0;
  const clearBlocked = await manager.remove(spec.target);
  check("remove the task whose launcher never ran", clearBlocked.outcome === "removed", { removal: clearBlocked, jobStop: jobStops.at(-1) });
  await runRaw(`Remove-Item -Force -ErrorAction SilentlyContinue '${logPath}'`);

  const registration = await manager.register(spec);
  check("register", registration.outcome === "registered", registration);
  const afterRegister = await readTaskIndependently(SMOKE_TASK);
  check("Task Scheduler holds PT0S and restart on failure", /ExecutionTimeLimit\s*: PT0S/u.test(afterRegister) && /RestartCount\s*: 999/u.test(afterRegister), afterRegister);
  const again = await manager.register(spec);
  check("a second register is refused", again.outcome === "refused" && again.reason === "already-registered", again);

  let runs = 0;
  const deadline = Date.now() + RESTART_WAIT_CEILING_MILLISECONDS;
  let log = "";
  while (runs < 3 && Date.now() < deadline) {
    await pause(POLL_SPACING_MILLISECONDS);
    log = await readLog();
    runs = log.split(/\r?\n/u).filter((line) => line.includes("exited 3; restarting")).length;
  }
  check("the failing program is restarted (three failed runs seen)", runs >= 3, log);
  check("the task is still running after its program failed", /State\s*: Running/u.test(await readTaskIndependently(SMOKE_TASK)), await readTaskIndependently(SMOKE_TASK));
  check("the launcher loop is visible as a process while the task runs", (await countProcesses(`${SMOKE_TASK}.ps1`)) > 0, await listProcesses(`${SMOKE_TASK}.ps1`));

  // restartThrottleSeconds: a run shorter than the throttle restarts about that long after it
  // started; a longer run restarts at once. The old fixed pause would give 10 s and 35 s here.
  const fastGaps = await runStartGaps("cai2041-throttle-fast", `echo cai2041-throttle-fast %TIME% & exit 3`);
  check(
    `with restartThrottleSeconds ${String(THROTTLE_SECONDS)}, an instant exit restarts about ${String(THROTTLE_SECONDS)} s after it started`,
    fastGaps.length >= 2 && fastGaps.every((gap) => gap >= THROTTLE_SECONDS - 1 && gap <= THROTTLE_SECONDS + 4),
    { runStartGapsSeconds: fastGaps },
  );
  const longGaps = await runStartGaps("cai2041-throttle-long", `echo cai2041-throttle-long %TIME% & ping -n 26 127.0.0.1 >nul & exit 3`);
  check(
    `with restartThrottleSeconds ${String(THROTTLE_SECONDS)}, a 25 s run restarts at once`,
    longGaps.length >= 2 && longGaps.every((gap) => gap >= 24 && gap <= 29),
    { runStartGapsSeconds: longGaps },
  );
  const backToPlain = await manager.replace(spec);
  check("replace back to the plain always-running service", backToPlain.outcome === "replaced", backToPlain);

  await checkChildStoppedBy("replace", () => manager.replace({
    ...spec,
    arguments: ["/c", `echo ${REPLACED_MARKER} %DATE% %TIME% & exit 3`],
    run: { kind: "every", intervalSeconds: 120 },
  }));
  const afterReplace = await readTaskIndependently(SMOKE_TASK);
  check("the every-interval trigger repeats indefinitely (empty duration)", /repeat=PT2M duration=\[\]/u.test(afterReplace), afterReplace);
  check("the re-registration still holds PT0S", /ExecutionTimeLimit\s*: PT0S/u.test(afterReplace) && /repeat=PT2M/u.test(afterReplace), afterReplace);

  const cleanPreflight = await checkWindowsTaskTimeLimits(SMOKE_TASK, { runTool });
  check("the preflight passes while every matching task holds PT0S", cleanPreflight.outcome === "passed", cleanPreflight);

  const limited = await runRaw([
    "$ErrorActionPreference = 'Stop'",
    `$action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument '/c exit 0'`,
    "$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Hours 72)",
    `Register-ScheduledTask -TaskName '${LIMITED_TASK}' -Action $action -Settings $settings | Out-Null`,
    "'registered'",
  ].join("\n"));
  check(`a second scratch task is registered with PT72H outside the module`, limited.stdout.includes("registered"), limited);
  const failingPreflight = await checkWindowsTaskTimeLimits(SMOKE_TASK, { runTool });
  check(
    "the preflight fails naming the PT72H task",
    failingPreflight.outcome === "failed" &&
      failingPreflight.offences.length === 1 &&
      failingPreflight.offences[0]?.name === LIMITED_TASK &&
      failingPreflight.offences[0].limit === "PT72H",
    failingPreflight,
  );

  // A PowerShell process that only names the launcher file is not the task's; it must outlive the
  // removal, and its lifetime does not depend on the file that removal deletes.
  const launcherPath = `${work}\\launchers\\${SMOKE_TASK}.ps1`;
  const stray = await runRaw(
    `$created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = "powershell.exe -NoProfile -WindowStyle Hidden -Command ""Start-Sleep -Seconds 600; Write-Output '${launcherPath}'""" }; [string]$created.ProcessId`,
  );
  strayProcessId = Number(stray.stdout.trim());
  check("a stray process naming the launcher path is running", Number.isSafeInteger(strayProcessId) && strayProcessId > 0 && (await processAge(strayProcessId)).startsWith("running"), await listProcesses(launcherPath));

  // A program that starts a 29-second child every second, so a child can appear while the replace runs.
  const spawner = await manager.replace({
    ...spec,
    arguments: ["/c", `for /l %i in (1,1,100000) do @(start /b ping ${SPAWNED_PING} >nul & ping -n 2 127.0.0.1 >nul)`],
  });
  check("replace back to an always-running service that keeps starting children", spawner.outcome === "replaced", spawner);
  const spawnDeadline = Date.now() + RESTART_WAIT_CEILING_MILLISECONDS;
  let spawned = 0;
  while (spawned < 3 && Date.now() < spawnDeadline) spawned = await countProcesses(SPAWNED_PING);
  check("the service has started at least three children", spawned >= 3, await listProcesses(SPAWNED_PING));

  // cmd starts a long ping and exits at once, so the ping's parent is gone before any stop looks.
  const orphaning = await manager.replace({
    ...spec,
    arguments: ["/c", `start /b ping ${ORPHAN_PING}`],
    run: { kind: "always", restartThrottleSeconds: 300 },
  });
  check("replace with a service whose cmd starts a long ping and exits", orphaning.outcome === "replaced", { replacement: orphaning, jobStop: jobStops.at(-1) });
  check("the replace left no child of the previous service running", (await countProcesses(SPAWNED_PING)) === 0, await listProcesses(SPAWNED_PING));
  let orphan = "";
  const orphanDeadline = Date.now() + RESTART_WAIT_CEILING_MILLISECONDS;
  while (!orphan.startsWith("orphan") && Date.now() < orphanDeadline) {
    await pause(POLL_SPACING_MILLISECONDS);
    orphan = (await runRaw(`${processQuery(ORPHAN_PING)} | ForEach-Object { $parent = Get-Process -Id $_.ParentProcessId -ErrorAction SilentlyContinue; if ($null -eq $parent -or $parent.StartTime -gt $_.CreationDate) { 'orphan ping ' + $_.ProcessId + ' whose parent ' + $_.ParentProcessId + ' has exited' } else { 'ping ' + $_.ProcessId + ' parent ' + $_.ParentProcessId + ' ' + $parent.ProcessName + ' still running' } }`)).stdout.trim();
  }
  check("a ping whose cmd parent has exited is running", orphan.startsWith("orphan"), orphan);
  const removal = await manager.remove(spec.target);
  check("remove", removal.outcome === "removed", { removal, jobStop: jobStops.at(-1) });
  check("the orphaned ping ended with the job", (await countProcesses(ORPHAN_PING)) === 0, await listProcesses(ORPHAN_PING));
  check("the stray process naming the launcher path survived the remove", (await processAge(strayProcessId)).startsWith("running"), await listProcesses(launcherPath));

  // An every task, whose own trigger could fire between a stop and a change to its definition.
  const everySpec: ServiceSpec = { ...spec, arguments: ["/c", `echo cai2041-every-old %TIME% & ping ${EVERY_OLD_PING} >nul`], run: { kind: "every", intervalSeconds: 60 } };
  const everyRegistration = await manager.register(everySpec);
  check("register an every task whose run outlasts its 60 s interval", everyRegistration.outcome === "registered", everyRegistration);
  check("the every task's first run is going", await waitForProcess(EVERY_OLD_PING), await listProcesses(EVERY_OLD_PING));
  const gap = await runRaw([
    "$ProgressPreference = 'SilentlyContinue'",
    `$name = '${SMOKE_TASK}'`,
    "Disable-ScheduledTask -TaskPath '\\' -TaskName $name | Out-Null",
    "Stop-ScheduledTask -TaskPath '\\' -TaskName $name",
    "Start-Sleep -Seconds 3",
    "$before = (Get-ScheduledTaskInfo -TaskPath '\\' -TaskName $name).LastRunTime",
    "try { Start-ScheduledTask -TaskPath '\\' -TaskName $name -ErrorAction Stop; 'Start-ScheduledTask: returned without error' } catch { 'Start-ScheduledTask: ' + $_.Exception.Message }",
    "Start-Sleep -Seconds 5",
    "$task = Get-ScheduledTask -TaskPath '\\' -TaskName $name",
    "$after = (Get-ScheduledTaskInfo -TaskPath '\\' -TaskName $name).LastRunTime",
    "'enabled=' + $task.Settings.Enabled + ' state=' + $task.State + ' lastRunBefore=' + $before + ' lastRunAfter=' + $after + ' unchanged=' + ($before -eq $after)",
    `'launchers running: ' + @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*-File "${launcherPath}"*' }).Count`,
  ].join("\n"));
  check(
    "after the disable step, Start-ScheduledTask starts nothing",
    gap.stdout.includes("enabled=False") && gap.stdout.includes("unchanged=True") && gap.stdout.includes("launchers running: 0") && (await countProcesses(EVERY_OLD_PING)) === 0,
    gap.stdout.trim(),
  );
  await runRaw(`Enable-ScheduledTask -TaskPath '\\' -TaskName '${SMOKE_TASK}' | Out-Null; Start-ScheduledTask -TaskPath '\\' -TaskName '${SMOKE_TASK}'`);
  check("the every task runs again once enabled", await waitForProcess(EVERY_OLD_PING), await listProcesses(EVERY_OLD_PING));
  const everyReplaced = await manager.replace({ ...everySpec, arguments: ["/c", `echo cai2041-every-new %TIME% & ping ${EVERY_NEW_PING} >nul`] });
  check("replace the running every task", everyReplaced.outcome === "replaced", { replacement: everyReplaced, jobStop: jobStops.at(-1) });
  check("no process of the old every definition is left after the replace", (await countProcesses(EVERY_OLD_PING)) === 0, await listProcesses(EVERY_OLD_PING));
  check("the new every definition runs", await waitForProcess(EVERY_NEW_PING), await listProcesses(EVERY_NEW_PING));
  const everyRemoved = await manager.remove(spec.target);
  check("remove the running every task", everyRemoved.outcome === "removed", { removal: everyRemoved, jobStop: jobStops.at(-1) });
  // Counts launchers by the action's own shape, so the stray that only names the path is not one.
  const launchers = `-File "${launcherPath}"`;
  check("no process of the every task's job is left after the remove", (await countProcesses(EVERY_NEW_PING)) === 0 && (await countProcesses(launchers)) === 0, `${await listProcesses(EVERY_NEW_PING)}\n${await listProcesses(launchers)}`);
} catch (error) {
  check("the smoke ran without throwing", false, error instanceof Error ? error.stack ?? error.message : String(error));
} finally {
  for (const taskName of [SMOKE_TASK, LIMITED_TASK]) {
    if ((await readTaskIndependently(taskName)) !== "absent") {
      const removal = await manager.remove({ kind: "windows-task", taskName });
      check(`remove ${taskName}`, removal.outcome === "removed", removal);
    }
    const gone = await readTaskIndependently(taskName);
    check(`Task Scheduler no longer has ${taskName}`, gone === "absent", gone);
    const secondRemoval = await manager.remove({ kind: "windows-task", taskName });
    check(`a second remove of ${taskName} is refused by name`, secondRemoval.outcome === "refused" && secondRemoval.reason === "not-registered", secondRemoval);
  }
  for (const processId of [strayProcessId, holderProcessId].filter((id) => id > 0)) {
    await runRaw(`Stop-Process -Id ${String(processId)} -Force -ErrorAction SilentlyContinue`);
  }
  console.log(`\n=== INFO job stop answers, in order:\n${jobStops.join("\n")}`);
  const leftovers = (await countProcesses(SPAWNED_PING)) + (await countProcesses(ORPHAN_PING)) + (await countProcesses(SMOKE_TASK)) +
    (await countProcesses(RUN_MARKER)) + (await countProcesses(REPLACED_MARKER)) + (await countProcesses("job-holder.ps1")) +
    (await countProcesses(EVERY_OLD_PING)) + (await countProcesses(EVERY_NEW_PING));
  check("no launcher or child process is left running", leftovers === 0, `${await listProcesses(SMOKE_TASK)}\n${await listProcesses("cai2041-")}\n${await listProcesses("127.0.0.1")}`);
}

console.log(failures.length === 0 ? "\nSMOKE PASSED" : `\nSMOKE FAILED: ${failures.join("; ")}`);
process.exitCode = failures.length === 0 ? 0 : 1;
