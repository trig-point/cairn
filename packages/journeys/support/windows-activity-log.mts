// Records which program in the Windows test machine reads and writes while a stage runs, so a slow run names its cause.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunEvidence } from "./install-macos.mts";

const STAGES = ["install", "reinstall", "uninstall"];
const STOP_CEILING_MS = 30_000;

// Every count is a total since the process or Windows started, so two lines are subtracted. No command line is recorded.
export const WINDOWS_ACTIVITY_SOURCE = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$path = $env:CAIRN_ACTIVITY_LOG
$script = [int]$env:CAIRN_ACTIVITY_SCRIPT
$seen = @{}
function Line {
  $cells = foreach ($cell in $args) { if ($null -eq $cell -or "$cell" -eq '') { 'unreadable' } else { "$cell" } }
  $cells -join [char]9
}
function Processes($now, [bool]$full) {
  $all = @(Get-CimInstance Win32_Process)
  $other = @{}
  # A window without administrator rights may get no counts here for other users' programs.
  if (@($all | Where-Object { $null -eq $_.ReadTransferCount -or $null -eq $_.WriteTransferCount }).Count) {
    try { Get-CimInstance Win32_PerfRawData_PerfProc_Process | Where-Object { $_.Name -ne '_Total' } | ForEach-Object { $other[[int]$_.IDProcess] = $_ } }
    catch { Line $now 'error' "second process counts: $($_.Exception.Message)" }
  }
  foreach ($one in $all) {
    $second = $other[[int]$one.ProcessId]
    $read = $one.ReadTransferCount; if ($null -eq $read -and $second) { $read = $second.IOReadBytesPersec }
    $written = $one.WriteTransferCount; if ($null -eq $written -and $second) { $written = $second.IOWriteBytesPersec }
    $started = if ($one.CreationDate) { $one.CreationDate.ToUniversalTime().ToString('o') }
    $key = "$($one.ProcessId) $started"
    if (!$full -and $seen[$key] -eq "$read $written") { continue }
    $seen[$key] = "$read $written"
    Line $now 'process' $one.ProcessId $one.Name $started $read $written $one.WorkingSetSize $one.PrivatePageCount
  }
}
function Machine($now) {
  $memory = Get-CimInstance Win32_PerfRawData_PerfOS_Memory
  Line $now 'memory' $memory.AvailableBytes $memory.CommittedBytes $memory.CommitLimit $memory.PagesInputPersec $memory.PagesOutputPersec
  $disk = Get-CimInstance Win32_PerfRawData_PerfDisk_PhysicalDisk -Filter "Name='_Total'"
  Line $now 'disk' $disk.DiskReadBytesPersec $disk.DiskWriteBytesPersec $disk.DiskReadsPersec $disk.DiskWritesPersec
}
function Take([bool]$full) {
  $now = [DateTime]::UtcNow.ToString('o')
  $lines = @(
    try { Processes $now $full } catch { Line $now 'error' "processes: $($_.Exception.Message)" }
    try { Machine $now } catch { Line $now 'error' "memory and disk: $($_.Exception.Message)" }
  )
  [IO.File]::AppendAllText($path, ($lines -join [char]10) + [char]10)
}
[IO.File]::AppendAllText($path, @(
  (Line 'time' 'process' 'id' 'name' 'started' 'bytes read' 'bytes written' 'working set' 'private bytes')
  (Line 'time' 'memory' 'free bytes' 'committed bytes' 'commit limit' 'pages in' 'pages out')
  (Line 'time' 'disk' 'bytes read' 'bytes written' 'reads' 'writes')
  ''
) -join [char]10)
Take $true
$next = [DateTime]::UtcNow.AddSeconds(10)
while (!(Test-Path -LiteralPath "$path.stop") -and (Get-Process -Id $script -ErrorAction SilentlyContinue)) {
  Start-Sleep -Milliseconds 500
  if ([DateTime]::UtcNow -ge $next) { Take $false; $next = [DateTime]::UtcNow.AddSeconds(10) }
}
Take $true
`;

const spawnReader = (path: string) => spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(WINDOWS_ACTIVITY_SOURCE, "utf16le").toString("base64")],
  { env: { ...process.env, CAIRN_ACTIVITY_LOG: path, CAIRN_ACTIVITY_SCRIPT: String(process.pid) }, stdio: "ignore", windowsHide: true });

/** The reader's log for a stage that has one. */
export const activityLog = (folder: string, run: string, stage: string): string | undefined =>
  STAGES.includes(stage) ? join(folder, `activity-${run}-${stage}.txt`) : undefined;

/** Runs `action` beside the reader. A reader that fails is named in its log and never changes the action's result. */
export async function withActivityLog<Result>(path: string | undefined, action: () => Promise<Result>, startReader = spawnReader): Promise<Result> {
  if (path === undefined) return action();
  const stop = await startActivityLog(path, startReader);
  try { return await action(); }
  finally { await stop(); }
}

async function startActivityLog(path: string, startReader: typeof spawnReader): Promise<() => Promise<void>> {
  const note = (text: string) => appendFile(path, `${new Date().toISOString()}\terror\treader: ${text}\n`)
    .catch((error: unknown) => { console.error(`Activity log not written: ${String(error)}`); });
  try {
    await rm(`${path}.stop`, { force: true });
    const reader = startReader(path);
    const ended = new Promise<string | undefined>(resolveEnd => {
      reader.once("error", error => { resolveEnd(error.message); });
      reader.once("close", (code, signal) => { resolveEnd(code === 0 ? undefined : `ended with ${String(signal ?? code)}`); });
    });
    return async () => {
      const ceiling = setTimeout(() => { reader.kill(); }, STOP_CEILING_MS);
      await writeFile(`${path}.stop`, "").catch(() => { reader.kill(); });
      const problem = await ended;
      clearTimeout(ceiling);
      if (problem !== undefined) await note(problem);
    };
  } catch (error) {
    await note(error instanceof Error ? error.message : String(error));
    return () => Promise.resolve();
  }
}

/** The logs of the stages that ran, or were cut off, for the evidence. */
export function activityEvidence(state: (RunEvidence & { run: string }) | undefined, folder: string, stages: readonly string[]): Record<string, () => Promise<string>> {
  if (state === undefined) return {};
  const logs = stages.flatMap(stage => { const path = activityLog(folder, state.run, stage); return path !== undefined && (state.stageTimes?.[stage] !== undefined || existsSync(path)) ? [[stage, path] as const] : []; });
  return Object.fromEntries(logs.map(([stage, path]) => [`activity-${stage}.txt`, () => readFile(path, "utf8")]));
}
