import { preparePowerShellScript, windowsAtomicAsset, windowsToolCommandLine } from "@cairn/host-service";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";

type JobReceipt<TValue> = { kind: "absent" } | { kind: "invalid"; reason: string }
  | { kind: "unreadable"; reason: string } | { kind: "present"; value: TValue };
type JobMarker = { helperPid: number; birth: string };
type JobResult = { helperExit: number; jobEmpty: true; confirmedMs: number };
type JobStopState = { cancelled: boolean; timedOut: boolean; forced: boolean };

const WRAPPER = String.raw`$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$directory = $null; $job = $null; $child = $null; $stage = 'setup'
function Put-Json([string]$name, $value) {
  $temporary = [IO.Path]::Combine($directory, ($name + '.tmp'))
  [IO.File]::WriteAllText($temporary, ($value | ConvertTo-Json -Compress))
  [IO.File]::Move($temporary, [IO.Path]::Combine($directory, $name))
}
try {
  $spec = [Environment]::GetEnvironmentVariable('CAIRN_TOOL_SPEC') | ConvertFrom-Json
  foreach ($name in 'CAIRN_TOOL_SPEC', 'CAIRN_TOOL_ASSET') { [Environment]::SetEnvironmentVariable($name, $null) }
  $directory = $spec.directory
  foreach ($entry in $spec.environment.PSObject.Properties) {
    if ([Environment]::GetEnvironmentVariable($entry.Name) -ceq $entry.Value) { continue }
    [Environment]::SetEnvironmentVariable($entry.Name, $entry.Value)
    if ([Environment]::GetEnvironmentVariable($entry.Name) -cne $entry.Value) { throw ('cannot restore ' + $entry.Name) }
  }
  foreach ($name in [Environment]::GetEnvironmentVariables().Keys) {
    if ($spec.environmentNames -notcontains $name.ToUpperInvariant()) { [Environment]::SetEnvironmentVariable($name, $null) }
  }
  $bytes = [IO.File]::ReadAllBytes([IO.Path]::Combine($directory, 'atomic-job.bin'))
  $hasher = [Security.Cryptography.SHA256]::Create()
  try { $digest = ([BitConverter]::ToString($hasher.ComputeHash($bytes))).Replace('-', '').ToLowerInvariant() }
  finally { $hasher.Dispose() }
  if ($digest -cne $spec.sha256) { throw 'asset digest mismatch' }
  [void][Reflection.Assembly]::Load($bytes)
  $job = [CairnAtomicJob]::new()
  $child = $job.Create($spec.program, $spec.commandLine, $spec.cwd, '')
  $job.Verify($child)
  Put-Json 'contained.json' @{ helperPid = $child.Pid; birth = [CairnAtomicJob]::Birth($child.Process) }
  $stage = 'running'
  [CairnAtomicJob]::Resume($child)
  $waitResult = [CairnAtomicJob]::WaitForSingleObject($child.Process, [uint32]::MaxValue)
  if ($waitResult -ne 0) { throw ('helper wait failed: ' + $waitResult) }
  $stage = 'cleanup'
  $helperExit = [CairnAtomicJob]::ExitCode($child.Process)
  $job.Terminate()
  $clock = [Diagnostics.Stopwatch]::StartNew()
  while ($job.Active() -ne 0) {
    if ($clock.ElapsedMilliseconds -ge 5000) { throw 'job cleanup unconfirmed' }
    [Threading.Thread]::Sleep(1)
  }
  Put-Json 'result.json' @{ helperExit = $helperExit; jobEmpty = $true; confirmedMs = [Math]::Min([long]5000, $clock.ElapsedMilliseconds) }
  exit ([BitConverter]::ToInt32([BitConverter]::GetBytes([uint32]$helperExit), 0))
} catch {
  $message = $_.Exception.GetBaseException().Message -replace '[\r\n]+', ' '
  [Console]::Error.WriteLine('cairn-containment: ' + $stage + ': ' + $message)
  if ($null -ne $directory) {
    try { Put-Json 'result.json' @{ failure = $message; jobEmpty = $false } }
    catch { [Console]::Error.WriteLine('cairn-containment: receipt write failed') }
  }
  exit 1
} finally {
  if ($null -ne $child) { [void][CairnAtomicJob]::CloseHandle($child.Thread); [void][CairnAtomicJob]::CloseHandle($child.Process) }
  if ($null -ne $job) { $job.Dispose() }
}`;

export function decodeWindowsToolError(stderr: string): string {
  if (!stderr.startsWith("#< CLIXML")) return stderr.trim();
  const message = stderr.match(/<S\b[^>]*\bS="Error"[^>]*>([\s\S]*?)<\/S>/u)?.[1];
  return (message || stderr).replace(/_x([0-9a-f]{4})_/giu, (_whole, digits: string) => String.fromCharCode(Number.parseInt(digits, 16)))
    .replace(/&(?:lt|gt|amp|quot|apos);/gu, (entity) => ({ "&lt;": "<", "&gt;": ">", "&amp;": "&", "&quot;": '"', "&apos;": "'" })[entity]!)
    .replace(/\s+/gu, " ").trim();
}

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const unsigned = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
const marker = (value: unknown): value is JobMarker => record(value) && unsigned(value.helperPid) && value.helperPid > 0
  && typeof value.birth === "string" && /^[1-9][0-9]{0,19}$/u.test(value.birth);
const result = (value: unknown): value is JobResult => record(value) && unsigned(value.helperExit) && value.jobEmpty === true
  && typeof value.confirmedMs === "number" && Number.isFinite(value.confirmedMs) && value.confirmedMs >= 0 && value.confirmedMs <= 5000;

async function readReceipt<TValue>(path: string, validate: (value: unknown) => value is TValue): Promise<JobReceipt<TValue>> {
  let handle;
  try { handle = await open(path, "r"); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "unreadable", reason: String(error) }; }
  try {
    const details = await handle.stat();
    if (!details.isFile()) return { kind: "unreadable", reason: "Receipt is not a regular file" };
    if (details.size > 4096) return { kind: "invalid", reason: "Receipt exceeds 4096 bytes" };
    const bytes = Buffer.alloc(4097);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead > 4096) return { kind: "invalid", reason: "Receipt exceeds 4096 bytes" };
    let value: unknown;
    try { value = JSON.parse(bytes.subarray(0, bytesRead).toString("utf8").replace(/^\uFEFF/u, "")); }
    catch { return { kind: "invalid", reason: "Malformed receipt" }; }
    return validate(value) ? { kind: "present", value } : { kind: "invalid", reason: "Invalid receipt fields" };
  } catch (error) { return { kind: "unreadable", reason: String(error) }; }
  finally { await handle.close(); }
}

export const readWindowsJobMarker = (directory: string): Promise<JobReceipt<JobMarker>> => readReceipt(join(directory, "contained.json"), marker);
export const readWindowsJobResult = (directory: string): Promise<JobReceipt<JobResult>> => readReceipt(join(directory, "result.json"), result);
export function windowsJobFallbackAllowed(receipt: JobReceipt<JobMarker>, exited: boolean, stop: JobStopState): boolean {
  return exited && receipt.kind === "absent" && !stop.cancelled && !stop.timedOut && !stop.forced;
}

async function requireConsoleExecutable(program: string): Promise<void> {
  const handle = await open(program, "r");
  try {
    const header = Buffer.alloc(96);
    const first = await handle.read(header, 0, 64, 0);
    if (first.bytesRead !== 64 || header.readUInt16LE(0) !== 0x5a4d) throw new Error("Invalid executable header");
    const offset = header.readUInt32LE(60);
    if (offset > 1024 * 1024) throw new Error("Invalid executable offset");
    const second = await handle.read(header, 0, header.length, offset);
    if (second.bytesRead !== header.length || header.readUInt32LE(0) !== 0x4550 || header.readUInt16LE(92) !== 3) throw new Error("Tool must use the console subsystem");
  } finally { await handle.close(); }
}

function windowsToolEnvironmentValue(environment: NodeJS.ProcessEnv, name: string): string | null {
  const key = Object.keys(environment).filter((candidate) => environment[candidate] !== undefined).sort().find((candidate) => candidate.toUpperCase() === name.toUpperCase());
  return key === undefined ? null : environment[key]!;
}

export async function prepareWindowsToolJob(program: string, argumentsList: readonly string[], environment: NodeJS.ProcessEnv, cwd = process.cwd()) {
  const commandLine = windowsToolCommandLine(program, argumentsList);
  await requireConsoleExecutable(program);
  const asset = await windowsAtomicAsset();
  const lookup = (name: string): string | null => windowsToolEnvironmentValue(environment, name);
  const root = lookup("SystemRoot");
  if (root === null || !win32.isAbsolute(root)) throw new Error("SystemRoot missing");
  if (lookup("CAIRN_TOOL_SPEC") !== null || lookup("CAIRN_TOOL_ASSET") !== null) throw new Error("Reserved tool environment variable");
  // This directory isolates runs, not identities: same-user processes can forge receipts.
  const directory = await mkdtemp(join(tmpdir(), "cairn-tool-job-"));
  const spec = JSON.stringify({ program, commandLine, cwd, directory, sha256: asset.metadata.sha256,
    environmentNames: Object.keys(environment).filter((name) => environment[name] !== undefined).map((name) => name.toUpperCase()),
    environment: { PSModulePath: lookup("PSModulePath"), PSExecutionPolicyPreference: lookup("PSExecutionPolicyPreference") } });
  if (spec.length >= 32767) { await rm(directory, { recursive: true }); throw new Error("Tool environment exceeds Windows limit"); }
  try { await writeFile(join(directory, "atomic-job.bin"), asset.bytes, { flag: "wx" }); }
  catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
  let scriptFile: ReturnType<typeof preparePowerShellScript>;
  try { scriptFile = preparePowerShellScript(WRAPPER); }
  catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
  const definedEnvironment = Object.fromEntries(Object.entries(environment).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const childEnvironment: NodeJS.ProcessEnv = { ...definedEnvironment, CAIRN_TOOL_SPEC: spec };
  const invocation = { executable: win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    argumentsList: [...scriptFile.argumentList],
    options: { env: childEnvironment, cwd,
      detached: false as const, windowsHide: true as const, stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"] } };
  let child: ChildProcessWithoutNullStreams | undefined;
  let started = false; let closed = false; let settled = false; let disposed = false;
  return { directory, invocation,
    start() {
      if (started || disposed) throw new Error("Tool wrapper already started or disposed");
      started = true;
      child = spawn(invocation.executable, invocation.argumentsList, { ...invocation.options, windowsHide: true });
      child.once("close", () => { closed = true; });
      return child;
    },
    async settle(stop: JobStopState) {
      if (!closed || settled) throw new Error("Tool wrapper must close before settlement, exactly once");
      const contained = await readWindowsJobMarker(directory);
      const completed = await readWindowsJobResult(directory);
      settled = true;
      return { contained, completed, fallbackAllowed: windowsJobFallbackAllowed(contained, closed, stop),
        cleanupConfirmed: contained.kind === "present" && completed.kind === "present" };
    },
    async dispose() {
      if (child !== undefined && !settled) throw new Error("Tool receipts must remain until settlement");
      scriptFile.close();
      await rm(directory, { recursive: true, force: true }); disposed = true;
    },
  };
}
