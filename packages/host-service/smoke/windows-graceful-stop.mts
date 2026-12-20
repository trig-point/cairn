#!/usr/bin/env node
// CAI-5869: stops throwaway packaged-host `always` tasks through the real Task Scheduler and prints what
// each stop did. Each task runs node with a small program that listens on its stop pipe (or does not).
// Needs a built package (`pnpm --filter @cairn/host-service build`) and an interactive Windows session.
// Run: node packages/host-service/smoke/windows-graceful-stop.mts
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  createWindowsTaskServiceManager, parseWindowsTaskName, quote, runScript, stopTaskJob, stopTaskJobLines,
  windowsTaskHostPath, windowsTaskXml, type WindowsTaskName,
} from "../src/index.ts";
import { WINDOWS_ADD_TYPE_PRELUDE } from "../src/windows-powershell.ts";

// Only these two come from the build: the task's program runs the built listener, and the task host
// asset reads its bytes from beside the built module. A computed URL keeps typecheck off `dist`.
const LISTENER_MODULE = pathToFileURL(fileURLToPath(new URL("../dist/windows-stop-pipe.js", import.meta.url))).href;
const { windowsTaskHostAsset } = await import(new URL("../dist/windows-task-host-asset.js", import.meta.url).href) as typeof import("../src/windows-task-host-asset.ts");
const PROGRAM = `import { appendFileSync } from "node:fs";
import { listenForWindowsStop } from ${JSON.stringify(LISTENER_MODULE)};
const [mode, events] = process.argv.slice(2);
const note = (line) => appendFileSync(events, line + "\\n");
note("start " + process.pid + " " + Date.now());
process.on("exit", () => note("exit " + Date.now()));
const keep = setInterval(() => undefined, 1 << 30);
if (mode !== "none") {
  const listener = listenForWindowsStop(() => {
    listener.close();
    note("stop-request " + Date.now());
    // A drain that takes two seconds, well inside the grace.
    setTimeout(() => { note("drained " + Date.now()); clearInterval(keep); }, 2000);
  }, { log: note });
  listener.server.on("listening", () => {
    note("listening " + Date.now());
    if (mode === "block") setTimeout(() => { note("blocking " + Date.now()); for (;;) {} }, 200);
  });
}
`;

const root = mkdtempSync(join(tmpdir(), "cairn-smoke-5869-"));
const launcherDirectory = join(root, "launchers");
mkdirSync(launcherDirectory);
const programPath = join(root, "program.mjs");
writeFileSync(programPath, PROGRAM);
const asset = await windowsTaskHostAsset();
const hostPath = windowsTaskHostPath(asset.metadata.sha256, launcherDirectory);
writeFileSync(hostPath, asset.bytes);
const manager = createWindowsTaskServiceManager({ launcherDirectory });
const suffix = randomBytes(3).toString("hex");
const registered: WindowsTaskName[] = [];
let failures = 0;
let notRun = 0;

function report(label: string, passed: boolean, detail: unknown): void {
  if (!passed) failures += 1;
  console.log(`=== ${passed ? "PASS" : "FAIL"} ${label}`);
  console.log(JSON.stringify(detail, null, 2));
}

function readEvents(events: string): string[] {
  return existsSync(events) ? readFileSync(events, "utf8").split("\n").filter((line) => line !== "") : [];
}

async function until(check: () => boolean, ceilingMilliseconds: number): Promise<boolean> {
  const deadline = Date.now() + ceilingMilliseconds;
  while (Date.now() < deadline) { if (check()) return true; await pause(200); }
  return check();
}

const stamp = (events: readonly string[], word: string): number[] => events.filter((line) => line.startsWith(`${word} `)).map((line) => Number(line.split(" ").at(-1)));

/** Registers and starts a packaged-host `always` task whose program runs in `mode`. */
async function startTask(mode: string): Promise<{ name: WindowsTaskName; events: string }> {
  const name = parseWindowsTaskName(`cairn.smoke.5869.${suffix}.${mode}`);
  if (typeof name !== "string") throw new Error(name.message);
  const events = join(root, `${mode}.events`);
  const spec = { target: { kind: "windows-task", taskName: name }, program: process.execPath, arguments: [programPath, mode, events],
    workingDirectory: root, environment: {}, agentCommands: [], run: { kind: "always" }, logPath: join(root, `${mode}.log`) } as const;
  const rendered = await manager.render(spec);
  if (rendered.status !== "rendered") throw new Error(rendered.message);
  const launcher = rendered.definitions.find((definition) => definition.path.endsWith(".ps1"));
  if (launcher === undefined) throw new Error("no launcher rendered");
  mkdirSync(dirname(launcher.path), { recursive: true });
  writeFileSync(launcher.path, `\uFEFF${launcher.text}`);
  const xml = windowsTaskXml(name, launcher.path, spec.run, undefined, hostPath);
  registered.push(name);
  const started = await runScript(undefined, "smoke-register", `$xml = ${quote(xml)}.Replace('{{SID}}', [Security.Principal.WindowsIdentity]::GetCurrent().User.Value)
Register-ScheduledTask -TaskName ${quote(name)} -Xml $xml | Out-Null
Start-ScheduledTask -TaskName ${quote(name)}
Emit @{ status = 'started' }`);
  if ("failure" in started) throw new Error(`register ${name}: ${started.failure.message}`);
  const ready = mode === "none" ? "start" : mode === "block" ? "blocking" : "listening";
  if (!await until(() => readEvents(events).some((line) => line.startsWith(`${ready} `)), 60_000)) throw new Error(`${name} never reached ${ready}: ${JSON.stringify(readEvents(events))}`);
  return { name, events };
}

/** The real stop lines, with a timestamp written just before Stop-ScheduledTask. */
function stopScript(name: WindowsTaskName, events: string): string {
  return `$name = ${quote(name)}
try {
  $clock = [Diagnostics.Stopwatch]::StartNew()
  ${stopTaskJobLines(name, `[IO.File]::AppendAllText(${quote(events)}, 'stop-scheduled-task ' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + [char]10)
  Stop-ScheduledTask -TaskPath '\\' -TaskName $name`)}
  Emit @{ status = 'stopped'; graceful = $graceful; active = $active; elapsedMilliseconds = $clock.ElapsedMilliseconds; session = (Get-Process -Id $PID).SessionId }
} catch { Emit @{ status = 'failed'; step = $step; message = $_.Exception.Message; graceful = $graceful } ; exit 1 }`;
}

async function stopAndRead(name: WindowsTaskName, events: string): Promise<Record<string, unknown>> {
  const stopped = await runScript(undefined, "smoke-stop", stopScript(name, events), undefined, [name]);
  if ("failure" in stopped) throw new Error(`stop ${name}: ${stopped.failure.message}`);
  return stopped.answer;
}

/** Waits past the launcher's 10 s restart pause and reports whether the program started again. */
async function startsAfterStop(events: string): Promise<number> {
  await pause(14_000);
  return stamp(readEvents(events), "start").length;
}

try {
  // 1. A listener that drains: it exits before the hard stop, and nothing restarts it.
  {
    const { name, events } = await startTask("drain");
    const answer = await stopAndRead(name, events);
    const lines = readEvents(events);
    const [exited] = stamp(lines, "exit");
    const [stopped] = stamp(lines, "stop-scheduled-task");
    const starts = await startsAfterStop(events);
    report("a draining listener exits before Stop-ScheduledTask and no second instance starts",
      (answer.graceful as { outcome?: string } | undefined)?.outcome === "exited" && lines.some((line) => line.startsWith("drained ")) && exited !== undefined && stopped !== undefined && stopped >= exited && starts === 1,
      { answer, events: lines, programExitToStopScheduledTaskMilliseconds: stopped! - exited!, startsSeenAfter14Seconds: starts });
  }
  // 2. A blocked event loop never reads the request: the grace runs out and the hard stop ends it.
  {
    const { name, events } = await startTask("block");
    const answer = await stopAndRead(name, events);
    const lines = readEvents(events);
    report("a blocked event loop is ended by the hard stop after the 12 s grace",
      (answer.graceful as { outcome?: string } | undefined)?.outcome === "timed-out" && answer.active === 0 && Number(answer.elapsedMilliseconds) >= 12_000 && !lines.some((line) => line.startsWith("drained ")),
      { answer, events: lines });
  }
  // 3. No listener: the stop goes straight to the hard path.
  {
    const { name, events } = await startTask("none");
    const answer = await stopAndRead(name, events);
    report("a program with no listener skips the wait", (answer.graceful as { outcome?: string } | undefined)?.outcome === "no-listener" && Number(answer.elapsedMilliseconds) < 12_000,
      { answer, events: readEvents(events) });
  }
  // 4. D6: what Stop-ScheduledTask alone does to a listening program in the packaged host's job.
  {
    const { name, events } = await startTask("alone");
    const before = readEvents(events);
    const [pid] = before.filter((line) => line.startsWith("start ")).map((line) => Number(line.split(" ")[1]));
    const alone = await runScript(undefined, "smoke-stop-alone", `$program = Get-Process -Id ${String(pid)}
$program.Handle | Out-Null
$clock = [Diagnostics.Stopwatch]::StartNew()
Stop-ScheduledTask -TaskPath '\\' -TaskName ${quote(name)}
$returned = $clock.ElapsedMilliseconds
$aliveWhenStopReturned = !$program.HasExited
$ended = $program.WaitForExit(15000)
Emit @{ status = 'stopped'; stopReturnedMilliseconds = $returned; programAliveWhenStopReturned = $aliveWhenStopReturned; programEnded = $ended; programEndedMilliseconds = $clock.ElapsedMilliseconds; programExitCode = $(if ($ended) { $program.ExitCode } else { $null }) }`);
    const lines = readEvents(events);
    report("D6: Stop-ScheduledTask alone ends the listening program within moments, with no stop request, no drain and no exit handler",
      "answer" in alone && alone.answer.programEnded === true && !lines.some((line) => /^(stop-request|drained|exit) /u.test(line)),
      { answer: "answer" in alone ? alone.answer : alone.failure, programPid: pid, events: lines });
  }
  // 5. Session 0: the same graceful stop run from an S4U task, which Windows starts in session 0 without a desktop.
  {
    const { name, events } = await startTask("session0");
    const runner = parseWindowsTaskName(`cairn.smoke.5869.${suffix}.stopper`);
    if (typeof runner !== "string") throw new Error(runner.message);
    const scriptPath = join(root, "session0-stop.ps1");
    const answerPath = join(root, "session0-answer.txt");
    writeFileSync(scriptPath, `\uFEFF${WINDOWS_ADD_TYPE_PRELUDE}
function Emit($value) { [IO.File]::WriteAllText(${quote(answerPath)}, (ConvertTo-Json -InputObject $value -Compress -Depth 6)) }
function Find-Task([string]$name) { try { return Get-ScheduledTask -TaskPath '\\' -TaskName $name -ErrorAction Stop } catch { return $null } }
$ErrorActionPreference = 'Stop'
${stopScript(name, events)}
`);
    registered.push(runner);
    const registration = await runScript(undefined, "smoke-register-s4u", `$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ${quote(`-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${scriptPath}"`)}
$principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType S4U
Register-ScheduledTask -TaskName ${quote(runner)} -Action $action -Principal $principal | Out-Null
Start-ScheduledTask -TaskName ${quote(runner)}
Emit @{ status = 'started' }`);
    if ("failure" in registration) {
      notRun += 1;
      console.log("=== NOT RUN session 0: registering an S4U task was refused here (it needs an elevated shell), so the session-0 stop did not run");
      console.log(JSON.stringify(registration.failure, null, 2));
      await stopTaskJob(undefined, name);
    } else {
      await until(() => existsSync(answerPath), 60_000);
      const answer = existsSync(answerPath) ? JSON.parse(readFileSync(answerPath, "utf8").replace(/^\uFEFF/u, "")) as Record<string, unknown> : undefined;
      const lines = readEvents(events);
      report("session 0: the graceful stop works from a session-0 shell", answer?.session === 0 && (answer.graceful as { outcome?: string } | undefined)?.outcome === "exited"
        && lines.some((line) => line.startsWith("drained ")), { answer, events: lines });
    }
  }
} catch (error) {
  failures += 1;
  console.log(`=== FAIL smoke aborted: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
} finally {
  let remaining = 0;
  for (const name of registered) {
    const stopped = await stopTaskJob(undefined, name);
    const removed = await runScript(undefined, "smoke-unregister", `if ($null -ne (Find-Task ${quote(name)})) { Unregister-ScheduledTask -TaskPath '\\' -TaskName ${quote(name)} -Confirm:$false }
Emit @{ status = 'removed'; present = $null -ne (Find-Task ${quote(name)}) }`);
    console.log(`cleanup ${name}: ${JSON.stringify("failure" in stopped ? stopped.failure : stopped)} ${JSON.stringify("failure" in removed ? removed.failure : removed.answer)}`);
    if ("failure" in stopped) { failures += 1; console.log(`=== FAIL cleanup ${name}: stop failed: ${stopped.failure.message}`); }
    // An unreadable unregister counts as still present: the task may point into the folder.
    if ("failure" in removed || removed.answer.present !== false) {
      failures += 1;
      remaining += 1;
      console.log(`=== FAIL cleanup ${name}: ${"failure" in removed ? `unregister failed: ${removed.failure.message}` : "the task is still registered"}`);
    }
  }
  if (remaining === 0) rmSync(root, { recursive: true, force: true });
  else console.log(`kept ${root}: ${String(remaining)} task(s) still point into it`);
}
// A check that did not run is not a pass, so it exits 2 rather than 0.
console.log(failures > 0 ? `SMOKE FAILED: ${String(failures)} check(s)` : notRun > 0 ? `SMOKE INCOMPLETE: ${String(notRun)} check(s) not run` : "SMOKE PASSED");
process.exitCode = failures > 0 ? 1 : notRun > 0 ? 2 : 0;
