#!/usr/bin/env node
// Throwaway hosted Windows verification of all five CAI-8333 proof scripts on commit 7602728198b2dea8ed72074989781c4f2a6c12aa.
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { SIDECAR_HEALTHZ_PATH, missingLaunchdService } from "@cairn/contract";
import { resolveSetupLockPath } from "@cairn/contract/install-config";
import { readReceipt, receiptPath, type ReceiptRun } from "@cairn/contract/install-receipt";
import { RELEASE_DOWNLOADS, archiveName, bootstrapName, checksumLine } from "../../../scripts/archive-names.mts";
import { stageBootstrap } from "../../../scripts/archive-bootstrap.mts";
import { fetchDownload } from "../../../scripts/bootstrap-checkout.mts";
import { LAUNCHER_HERDR, LAUNCHER_SOCKET } from "../../../scripts/host-deploy-go.mts";
import { ASCII_EMIT, WINDOWS_ADD_TYPE_PRELUDE, readScriptResult } from "../../../packages/host-service/src/windows-powershell.ts";
import { isEntry } from "./driver-entry.mts";
import { FIXTURE_EMAIL } from "./install-fixture-identity.mts";
import { captureCommandOutput, fetchPublished, publishedCli, type PublishedBuild } from "./install-download.mts";
import { oneLine, type HostedOutcome, type HostedStage } from "./install-hosted-result.mts";
import { CHECK_STAGES, cairnKeyPaths, changedOwnedFiles, existingPaths, keychainLabels, macRunning, plantOwnedFiles, runUninstallChecks, unnamedKeys, type CheckStage, type Planted } from "./install-inventory.mts";
import { managedCodexInstall } from "./managed-codex.mts";
import { isInstallMachine, writeInstallJson, writeReceiptFile, type InstallMachine, type InstallPlatform } from "./install-stage-receipts.mts";
import { psQuote } from "./install-guests.mts";

export const ELEVATED_REFUSAL = "Open a normal PowerShell window and rerun.";
export const DRIVER_STAGES = ["fetch", "installer-refusal", "install", "setup", "health-local", "product-uninstall", "checks"] as const;
export type DriverStage = typeof DRIVER_STAGES[number];
export const STAGE_MINUTES = { plant: 2, "gui-probe": 1, fetch: 9.5, "installer-refusal": 6.5, install: 2.5, setup: 12, "health-local": 4, "product-uninstall": 8, checks: 4 } as const;
const BRANCH_COMMIT = "7602728198b2dea8ed72074989781c4f2a6c12aa";
export type PlanState = { installStarted: boolean; guiDomain?: boolean; guiError?: string; outcomes: Partial<Record<HostedStage, HostedOutcome>> };
type State = PlanState & { machine: InstallMachine; nodeId: string; bootstrap?: string; cli?: string; planted?: Planted;
  stageRoot?: string; codexDir?: string;
  runningBefore?: string[]; keysBefore?: string[]; unavailable?: Partial<Record<CheckStage, string>>; uninstallOutput?: string };
type Run = (program: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number; signal: AbortSignal }) => Promise<{ code: number; stdout: string; output: string }>;

const NODE_ID = "hosted";
const notTested = (reason: string) => ({ run: false as const, reason });
type Decision = { run: true } | { run: false; reason: string; failed?: true };

const noGui = ({ guiDomain, guiError }: PlanState): Decision => guiDomain === false ? notTested("no gui domain")
  : { run: false, failed: true, reason: guiError ? `gui probe failed: ${guiError}` : "gui domain not probed" };

export function stageDecision(platform: InstallPlatform, stage: DriverStage, state: PlanState): Decision {
  const passed = (prior: HostedStage) => state.outcomes[prior] === "passed";
  if (stage === "fetch") return { run: true };
  if (platform === "windows") {
    if (stage === "installer-refusal") return passed("fetch") ? { run: true } : notTested("fetch did not pass");
    if (stage === "install") return passed("installer-refusal") ? { run: true } : notTested("installer-refusal did not pass");
    return notTested("hosted script verification finishes in install");
  }
  if (stage === "installer-refusal") return notTested("Windows only");
  if (stage === "install") return passed("fetch") ? { run: true } : notTested("fetch did not pass");
  if (stage === "product-uninstall" || stage === "checks") return state.installStarted ? { run: true } : notTested("install never started");
  if (!passed("install")) return notTested("install did not pass");
  if (state.guiDomain !== true) return noGui(state);
  return stage === "health-local" && !passed("setup") ? notTested("setup did not pass") : { run: true };
}

export function hostedMachine(environment: NodeJS.ProcessEnv, platform: InstallPlatform, build: string): InstallMachine {
  const { GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt, ImageOS: image, ImageVersion: version } = environment;
  const machine = { platform, run: run ?? "", attempt: attempt ?? "", image: `github-hosted:${image ?? ""}-${version ?? ""}`, instance: `github-hosted:run-${run ?? ""}-${attempt ?? ""}-${platform}`, build };
  if (!image || !version || !isInstallMachine(machine)) throw new Error("Hosted runner identity is incomplete");
  return machine;
}

export const refusedElevated = (result: { code: number; output: string }) => result.code !== 0 && result.output.includes(ELEVATED_REFUSAL);

export const followRedirects = (read: Parameters<typeof fetchDownload>[2] = fetch, stage?: AbortSignal): typeof fetch => (input, init) =>
  fetchDownload(input instanceof Request ? input.url : String(input), AbortSignal.any([init?.signal ?? AbortSignal.timeout(600_000), ...stage ? [stage] : []]), read);

export function hostAnswers(nodeId: string) {
  const domain = FIXTURE_EMAIL.slice(FIXTURE_EMAIL.indexOf("@") + 1);
  return { confirmed: true, answers: { version: 1, role: "host", nodeId, agents: ["codex"], gatewayKinds: [],
    destination: { hostNodeId: nodeId, uplinkUrl: `wss://uplink.${domain}/connector`, reviewResearchHost: nodeId, modelGatewayMachine: null },
    cloudflare: { domain, browserHostname: `browser.${domain}`, uplinkHostname: `uplink.${domain}`, allowedEmail: FIXTURE_EMAIL } } };
}

function descendants(pid: number): number[] {
  const listing = spawnSync("/bin/ps", ["-axo", "pid=,ppid="], { encoding: "utf8", timeout: 3_000 });
  if (listing.status !== 0) { console.error(`Could not list the descendants of ${pid}`); return []; }
  const rows = listing.stdout.trim().split("\n").map(row => row.trim().split(/\s+/u).map(Number));
  const tree = new Set([pid]);
  for (let size = 0; size !== tree.size;) {
    size = tree.size;
    for (const [child, parent] of rows) if (tree.has(parent!)) tree.add(child!);
  }
  return [...tree];
}

function stopTree(pid: number): void {
  const found = descendants(pid);
  for (const target of [-pid, ...found]) {
    try { process.kill(target, "SIGKILL"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") console.error(`Could not stop process ${target}: ${String(error)}`); }
  }
}

export const run: Run = (program, args, { cwd, env, timeout, signal }) => new Promise((resolveRun, reject) => {
  const limit = timeout === undefined ? signal : AbortSignal.any([AbortSignal.timeout(timeout), signal]), group = process.platform !== "win32";
  const stopped = () => new Error(`${program} stopped at its time limit`);
  if (limit.aborted) { reject(stopped()); return; }
  const child = spawn(program, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: group, windowsHide: true });
  const captured = captureCommandOutput(child.stdout, child.stderr);
  const stop = () => {
    if (group && child.pid) stopTree(child.pid); else child.kill("SIGKILL");
    child.stdout.destroy(); child.stderr.destroy();
  };
  limit.addEventListener("abort", stop, { once: true });
  child.once("error", error => { limit.removeEventListener("abort", stop); reject(error); });
  child.once("close", code => {
    limit.removeEventListener("abort", stop);
    if (limit.aborted) reject(stopped()); else resolveRun({ code: code ?? 1, ...captured() });
  });
});

const checkedWithin = (signal: AbortSignal) => async (program: string, args: string[]) => {
  const result = await run(program, args, { timeout: 30_000, signal });
  if (result.code !== 0) throw new Error(`${program} exited ${result.code}`);
  return result.stdout;
};

const lastLine = (text: string) => oneLine(text.trim().split(/\r?\n/u).at(-1) ?? "");

async function launcherVersion(launcher: string, build: string, signal: AbortSignal): Promise<void> {
  const version = await run(launcher, ["--version"], { timeout: 60_000, signal });
  if (version.code !== 0 || version.stdout.trim() !== `cairn ${build}`) throw new Error(`Installed launcher reported "${lastLine(version.stdout)}", expected "cairn ${build}"`);
}

async function installRuns(home: string): Promise<readonly ReceiptRun[]> {
  const receipt = await readReceipt(receiptPath({ HOME: home }, "darwin")!);
  if (receipt && (receipt.torn || receipt.unreadable.length > 0)) throw new Error("Install receipt is unreadable");
  return receipt?.runs ?? [];
}

export async function sidecarReady(port: number, build: string, signal: AbortSignal, request: typeof fetch = fetch): Promise<void> {
  const started = Date.now();
  let last = "no answer";
  while (!signal.aborted) {
    const response = await request(`http://127.0.0.1:${port}${SIDECAR_HEALTHZ_PATH}`, { redirect: "error", signal: AbortSignal.any([AbortSignal.timeout(10_000), signal]) }).catch((error: unknown) => error as Error);
    if (!(response instanceof Error)) {
      const body = await response.json().catch(() => ({})) as { ready?: unknown; build?: unknown };
      if (response.status === 200 && body.ready === true && body.build === build) return;
      last = `HTTP ${response.status}, ready ${String(body.ready)}, build ${String(body.build)}`;
    } else last = response.message;
    console.log(`Waiting for loopback health (${Math.round((Date.now() - started) / 1000)}s): ${last}`);
    await delay(3_000, undefined, { signal }).catch(() => undefined);
  }
  throw new Error(`Loopback health did not pass: ${last}`);
}

async function localHealth(state: State, home: string, uid: number, signal: AbortSignal): Promise<void> {
  const build = state.machine.build, launcher = join(home, ".local/bin/cairn");
  await launcherVersion(launcher, build, signal);
  const receipt = await readReceipt(receiptPath({ HOME: home }, "darwin")!);
  const services = receipt?.entries.filter(entry => entry.kind === "launchd") ?? [];
  if (services.length === 0) throw new Error("Install receipt lists no launchd services");
  for (const { label } of services) {
    const service = await run("/bin/launchctl", ["print", `gui/${uid}/${label}`], { timeout: 60_000, signal });
    if (service.code !== 0 || !/^\s*state = running\s*$/mu.test(service.stdout)) throw new Error(`Service is not running: ${label}`);
  }
  const config = JSON.parse(await readFile(resolveConfigFilePath(process.env), "utf8")) as { sidecar?: { port?: unknown } };
  const port = config.sidecar?.port;
  if (typeof port !== "number") throw new Error("Installed config names no sidecar port");
  await sidecarReady(port, build, signal);
}

type Context = { state: State; selected: PublishedBuild; work: string; home: string; launcher: string; signal: AbortSignal;
  record: (stage: HostedStage, outcome: HostedOutcome, reason?: string) => Promise<void> };
const ran = (name: string, result: { code: number; output: string }) => {
  console.log(result.output);
  if (result.code !== 0) throw new Error(`${name} exited ${result.code}: ${lastLine(result.output)}`);
};

async function setup({ state, selected, work, home, launcher, signal }: Context): Promise<void> {
  ran("npm install codex", await run("npm", managedCodexInstall(), { signal }));
  const answers = join(work, "answers.json");
  await writeFile(answers, JSON.stringify(hostAnswers(state.nodeId)), { mode: 0o600 });
  const before = (await installRuns(home)).map(({ writer, run: id }) => `${writer}/${id}`);
  ran("cairn setup install", await run(launcher, ["setup", "install", "--answers", answers], { signal }));
  const fresh = (await installRuns(home)).filter(entry => entry.writer === "setup" && !before.includes(`${entry.writer}/${entry.run}`));
  if (fresh.length !== 1 || !fresh[0]!.ended) throw new Error(`Expected one ended setup run, found ${fresh.length}`);
  const parts = JSON.parse(await readFile(join(dirname(resolveSetupLockPath(process.env)), "setup-parts.json"), "utf8")) as { parts?: { install?: { build?: unknown } } };
  if (parts.parts?.install?.build !== selected.build) throw new Error("setup-parts.json does not record install at the selected build");
}

async function productUninstall({ state, launcher, signal }: Context): Promise<void> {
  const installed = (await existingPaths([launcher])).length > 0;
  if (!installed && !state.cli) throw new Error("Neither the installed launcher nor the published CLI is available");
  const result = installed ? await run(launcher, ["uninstall", "--yes"], { signal })
    : await run(process.execPath, ["--disable-warning=ExperimentalWarning", state.cli!, "uninstall", "--yes"], { signal });
  console.log(result.output);
  state.uninstallOutput = result.output;
  if (result.code !== 0 || !result.output.split(/\r?\n/u).includes("Cairn uninstall completed.")) throw new Error(`cairn uninstall did not complete (exit ${result.code}): ${lastLine(result.output)}`);
}

async function uninstallChecks({ state, home, record, signal }: Context): Promise<void> {
  const stateHome = process.env.XDG_STATE_HOME || join(home, ".local/state"), reasons = new Map<CheckStage, string>();
  const unset = (stage: CheckStage) => stage !== "owned-files-unchanged" && state.guiDomain !== true;
  const found = (stage: CheckStage, check: () => Promise<string[]>) => async () => {
    if (unset(stage)) return [];
    try { const lines = await check(); reasons.set(stage, lines.join("; ")); return lines; }
    catch (error) { reasons.set(stage, `check could not run: ${error instanceof Error ? error.message : String(error)}`); throw error; }
  };
  await runUninstallChecks({
    "nothing-running": found("nothing-running", async () => {
      if (!state.runningBefore) return [];
      return (await macRunning(home, checkedWithin(signal))).filter(line => !state.runningBefore!.includes(line));
    }),
    "keys-removed": found("keys-removed", async () => {
      if (!state.keysBefore) return [];
      const left = [...await existingPaths(cairnKeyPaths(stateHome, home, state.nodeId)), ...keychainLabels(await checkedWithin(signal)("/usr/bin/security", ["dump-keychain"]))];
      return unnamedKeys(left, state.keysBefore, state.uninstallOutput ?? "");
    }),
    "owned-files-unchanged": found("owned-files-unchanged", async () => {
      if (!state.planted) return [];
      return changedOwnedFiles(state.planted);
    }),
  }, {}, (check, passed) => {
    const result = unset(check) ? { outcome: "not tested" as const, reason: "setup did not run" } : checkResult(state.unavailable?.[check], passed, reasons.get(check));
    return record(check, result.outcome, result.reason);
  });
}

export const checkResult = (unavailable: string | undefined, passed: boolean, reason: string | undefined): { outcome: HostedOutcome; reason?: string } =>
  unavailable !== undefined ? { outcome: "not tested", reason: `baseline unavailable: ${unavailable}` } : { outcome: passed ? "passed" : "failed", ...reason ? { reason } : {} };

// Exact PowerShell scripts from cairn-install-ops/proof/admin-window.mts (cbd6079), using $env:USERPROFILE for the hosted runner.
const MAX_LISTED_PATHS = 100;
function withSafeErrorTrap(body: string): string {
  return `try {\n${body}\n} catch {\n  Emit @{ psErrorId = [string]$_.FullyQualifiedErrorId; psErrorLine = [int]$_.InvocationInfo.ScriptLineNumber }\n}`;
}

const LIVE_TOKEN_PROBE_PS = String.raw`${WINDOWS_ADD_TYPE_PRELUDE}
Add-CairnType @'
using System;
using System.Runtime.InteropServices;
using System.Security.Principal;

public static class LiveTokenProbe {
  const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  const uint TOKEN_QUERY = 0x0008;
  const int TokenElevation = 20;
  const int TokenIntegrityLevel = 25;

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint desiredAccess, bool inheritHandle, uint processId);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr handle);

  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool OpenProcessToken(IntPtr processHandle, uint desiredAccess, out IntPtr tokenHandle);

  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool GetTokenInformation(IntPtr tokenHandle, int tokenInformationClass, IntPtr tokenInformation, int tokenInformationLength, out int returnLength);

  [StructLayout(LayoutKind.Sequential)]
  struct TOKEN_ELEVATION {
    public uint TokenIsElevated;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct SID_AND_ATTRIBUTES {
    public IntPtr Sid;
    public uint Attributes;
  }

  public sealed class ProbeResult {
    public bool? Elevated;
    public string IntegritySid;
    public string Error;
  }

  public static ProbeResult Inspect(uint processId) {
    var result = new ProbeResult();
    IntPtr processHandle = IntPtr.Zero;
    IntPtr tokenHandle = IntPtr.Zero;
    IntPtr elevationPtr = IntPtr.Zero;
    IntPtr labelPtr = IntPtr.Zero;
    try {
      processHandle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, processId);
      if (processHandle == IntPtr.Zero) {
        result.Error = "OpenProcess win32=" + Marshal.GetLastWin32Error();
        return result;
      }
      if (!OpenProcessToken(processHandle, TOKEN_QUERY, out tokenHandle)) {
        result.Error = "OpenProcessToken win32=" + Marshal.GetLastWin32Error();
        return result;
      }
      int elevationSize = Marshal.SizeOf(typeof(TOKEN_ELEVATION));
      elevationPtr = Marshal.AllocHGlobal(elevationSize);
      int returnLength;
      if (!GetTokenInformation(tokenHandle, TokenElevation, elevationPtr, elevationSize, out returnLength)) {
        result.Error = "GetTokenInformation(TokenElevation) win32=" + Marshal.GetLastWin32Error();
        return result;
      }
      var elevation = (TOKEN_ELEVATION)Marshal.PtrToStructure(elevationPtr, typeof(TOKEN_ELEVATION));
      result.Elevated = elevation.TokenIsElevated != 0;

      GetTokenInformation(tokenHandle, TokenIntegrityLevel, IntPtr.Zero, 0, out returnLength);
      if (returnLength > 0) {
        labelPtr = Marshal.AllocHGlobal(returnLength);
        if (GetTokenInformation(tokenHandle, TokenIntegrityLevel, labelPtr, returnLength, out returnLength)) {
          var label = (SID_AND_ATTRIBUTES)Marshal.PtrToStructure(labelPtr, typeof(SID_AND_ATTRIBUTES));
          result.IntegritySid = new SecurityIdentifier(label.Sid).Value;
        }
      }
      return result;
    } finally {
      if (labelPtr != IntPtr.Zero) Marshal.FreeHGlobal(labelPtr);
      if (elevationPtr != IntPtr.Zero) Marshal.FreeHGlobal(elevationPtr);
      if (tokenHandle != IntPtr.Zero) CloseHandle(tokenHandle);
      if (processHandle != IntPtr.Zero) CloseHandle(processHandle);
    }
  }
}
'@
`;

const CAIRN_ROOTS_HELPER_PS = String.raw`
$userHome = $env:USERPROFILE
$localAppData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $userHome 'AppData\Local' }
$rootSpecs = @(
  @{ label = 'LocalAppData/Cairn'; path = (Join-Path $localAppData 'Cairn') },
  @{ label = '.config/cairn'; path = (Join-Path $userHome '.config\cairn') },
  @{ label = '.local/state/cairn'; path = (Join-Path $userHome '.local\state\cairn') },
  @{ label = '.cache/cairn'; path = (Join-Path $userHome '.cache\cairn') },
  @{ label = '.config/herdr'; path = (Join-Path $userHome '.config\herdr') },
  @{ label = '.local/state/herdr'; path = (Join-Path $userHome '.local\state\herdr') },
  @{ label = '.config/aidb-corpus'; path = (Join-Path $userHome '.config\aidb-corpus') }
)
function To-RelativeCairnPath([string]$rootLabel, [string]$rootFullPath, [string]$fullPath) {
  $trimmedRoot = $rootFullPath.TrimEnd('\', '/')
  if ($fullPath.Equals($trimmedRoot, [StringComparison]::OrdinalIgnoreCase)) { return $rootLabel }
  if ($fullPath.Length -gt $trimmedRoot.Length -and $fullPath.StartsWith($trimmedRoot + '\', [StringComparison]::OrdinalIgnoreCase)) {
    return $rootLabel + '/' + $fullPath.Substring($trimmedRoot.Length + 1).Replace('\', '/')
  }
  return $null
}
function Get-CairnRole([string]$procName, [string]$procCmd, [int]$procId, [int]$shellPid, [int]$standInPid) {
  if ($standInPid -gt 0 -and $procId -eq $standInPid) { return 'pane:stand-in' }
  if ($shellPid -gt 0 -and $procId -eq $shellPid) { return 'pane:shell' }
  $lowerName = $procName.ToLowerInvariant()
  $lowerCmd = if ($null -eq $procCmd) { '' } else { $procCmd.ToLowerInvariant() }
  if ($lowerName -eq 'herdr.exe') { return 'herdr' }
  if ($lowerName -eq 'cloudflared.exe') { return 'tunnel' }
  if ($lowerName -eq 'claude.exe' -or $lowerCmd -match '@anthropic-ai[/\\]claude-code') { return 'agent:claude' }
  if ($lowerName -eq 'codex.exe' -or $lowerCmd -match '@openai[/\\]codex') { return 'agent:codex' }
  if ($lowerName -eq 'agy.exe') { return 'agent:gemini' }
  if ($lowerCmd -match 'packages[/\\]sidecar[/\\]dist[/\\]bin\.js') { return 'service:sidecar' }
  if ($lowerCmd -match 'packages[/\\]connector[/\\]dist[/\\]bin\.js') { return 'service:connector' }
  if ($lowerCmd -match 'packages[/\\]model-relay[/\\]dist[/\\]bin\.js') { return 'service:model-relay' }
  if ($lowerName -like 'cairn-task-host*' -or $lowerCmd -match 'cairn-task-host') { return 'service:task-host' }
  return $null
}
`;

const RUN_CHILD_HELPER_PS = String.raw`
function Run-CapturedCmd([string]$cmdArgs, [string]$workDir, [int]$timeoutSeconds) {
  $emptyIn = Join-Path $env:TEMP ('cairn-empty-' + [guid]::NewGuid().ToString('N') + '.txt')
  $outFile = Join-Path $env:TEMP ('cairn-out-' + [guid]::NewGuid().ToString('N') + '.txt')
  $errFile = Join-Path $env:TEMP ('cairn-err-' + [guid]::NewGuid().ToString('N') + '.txt')
  [IO.File]::WriteAllText($emptyIn, '')
  $savedPsModulePath = $env:PSModulePath
  try {
    Remove-Item Env:PSModulePath -ErrorAction SilentlyContinue
    $startInfo = @{
      FilePath = $(if ($env:ComSpec) { $env:ComSpec } else { 'cmd.exe' })
      ArgumentList = ('/d /c "' + $cmdArgs + '"')
      WorkingDirectory = $workDir
      RedirectStandardInput = $emptyIn
      RedirectStandardOutput = $outFile
      RedirectStandardError = $errFile
      WindowStyle = 'Hidden'
      PassThru = $true
    }
    $child = Start-Process @startInfo
    [void]$child.Handle
    if (-not $child.WaitForExit($timeoutSeconds * 1000)) {
      & taskkill.exe /T /F /PID $child.Id 2>&1 | Out-Null
      [void]$child.WaitForExit(10000)
      return @{ exitCode = -1; timedOut = $true; stdout = ''; output = '' }
    }
    $stdoutText = if (Test-Path -LiteralPath $outFile) { [IO.File]::ReadAllText($outFile) } else { '' }
    $stderrText = if (Test-Path -LiteralPath $errFile) { [IO.File]::ReadAllText($errFile) } else { '' }
    return @{ exitCode = [int]$child.ExitCode; timedOut = $false; stdout = $stdoutText; output = ($stdoutText + [string][char]10 + $stderrText) }
  } finally {
    if ($null -ne $savedPsModulePath) { $env:PSModulePath = $savedPsModulePath }
    Remove-Item -LiteralPath $emptyIn, $outFile, $errFile -Force -ErrorAction SilentlyContinue
  }
}
`;

function uninstallMainScript(): string {
  return withSafeErrorTrap(String.raw`${CAIRN_ROOTS_HELPER_PS}
${RUN_CHILD_HELPER_PS}
$launcher = Join-Path $localAppData 'Cairn\bin\cairn.cmd'
if (-not (Test-Path -LiteralPath $launcher)) {
  Emit @{ present = $false }
  return
}
$runResult = Run-CapturedCmd ('"' + $launcher + '" uninstall --yes') $userHome 210
$lines = $runResult.output -split "\r?\n"
$confirmed = ($lines -contains 'Cairn uninstall completed.') -or ($lines -contains 'Nothing to remove.') -or ($lines -contains 'Nothing else to remove; remove the items above by hand.')
$toolsDir = Join-Path $localAppData 'Cairn\tools'
$clock = [Diagnostics.Stopwatch]::StartNew()
while (((Test-Path -LiteralPath $toolsDir) -or (Test-Path -LiteralPath $launcher)) -and $clock.Elapsed.TotalSeconds -lt 60) {
  Start-Sleep -Milliseconds 500
}
$afterExitGone = (-not (Test-Path -LiteralPath $toolsDir)) -and (-not (Test-Path -LiteralPath $launcher))
$remainingTasks = @(Get-ScheduledTask -TaskName 'cairn.*' -ErrorAction SilentlyContinue | ForEach-Object { [string]$_.TaskName })
$remainingRoles = New-Object Collections.Generic.List[string]
foreach ($proc in Get-CimInstance Win32_Process) {
  $role = Get-CairnRole $proc.Name $proc.CommandLine ([int]$proc.ProcessId) 0 0
  if ($null -ne $role) { $remainingRoles.Add($role) }
}
$remainingPaths = New-Object Collections.Generic.List[string]
$remainingCount = 0
foreach ($spec in $rootSpecs) {
  if (-not (Test-Path -LiteralPath $spec.path)) { continue }
  $queue = New-Object Collections.Generic.Queue[string]
  $queue.Enqueue($spec.path)
  while ($queue.Count -gt 0) {
    $current = $queue.Dequeue()
    try {
      $entry = Get-Item -LiteralPath $current -Force
      $rel = To-RelativeCairnPath $spec.label $spec.path $current
      if ($null -ne $rel) {
        $remainingCount++
        if ($remainingPaths.Count -lt ${String(MAX_LISTED_PATHS)}) { $remainingPaths.Add($rel) }
      }
      $isReparse = ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0
      if ($entry.PSIsContainer -and -not $isReparse) {
        foreach ($child in Get-ChildItem -LiteralPath $current -Force -ErrorAction SilentlyContinue) {
          $queue.Enqueue($child.FullName)
        }
      }
    } catch {
      $remainingCount++
    }
  }
}
Emit @{
  present = $true
  exitCode = $runResult.exitCode
  timedOut = $runResult.timedOut
  confirmed = $confirmed
  afterExitGone = $afterExitGone
  remainingTaskCount = $remainingTasks.Count
  remainingTasks = $remainingTasks
  remainingProcessCount = $remainingRoles.Count
  remainingProcessRoles = $remainingRoles.ToArray()
  remainingPathCount = $remainingCount
  remainingPaths = $remainingPaths.ToArray()
}`);
}

function unpackAndPrepareAnswersScript(stageRoot: string, commit: string): string {
  const bootstrapArchive = bootstrapName(commit);
  const bootstrapRootName = bootstrapArchive.replace(/\.tar\.gz$/u, "");
  return withSafeErrorTrap(String.raw`$stage = ${psQuote(stageRoot)}
$bootstrapArchive = Join-Path $stage ('bootstrap\' + ${psQuote(bootstrapArchive)})
$bootstrapOut = Join-Path $stage 'bootstrap\unpacked'
if (Test-Path -LiteralPath $bootstrapOut) { Remove-Item -LiteralPath $bootstrapOut -Recurse -Force }
New-Item -ItemType Directory -Force -Path $bootstrapOut | Out-Null
& "$env:SystemRoot\System32\tar.exe" -xzf $bootstrapArchive -C $bootstrapOut
if ($LASTEXITCODE -ne 0) { throw "Bootstrap tar unpack failed ($LASTEXITCODE)" }
$bootstrapDir = Join-Path $bootstrapOut ${psQuote(bootstrapRootName)}
$hasCmd = Test-Path -LiteralPath (Join-Path $bootstrapDir 'install.cmd') -PathType Leaf
$hasPs1 = Test-Path -LiteralPath (Join-Path $bootstrapDir 'install.ps1') -PathType Leaf
$hasTools = Test-Path -LiteralPath (Join-Path $bootstrapDir 'scripts\bootstrap-tools.mts') -PathType Leaf
$sourceCommitPath = Join-Path $bootstrapDir 'scripts\bootstrap-source-commit.txt'
$sourceCommit = if (Test-Path -LiteralPath $sourceCommitPath -PathType Leaf) { ([IO.File]::ReadAllText($sourceCommitPath)).Trim() } else { '' }
$env:PATH = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User') + ';' + $env:PATH
$selectedAgent = ''
if (Get-Command codex -ErrorAction SilentlyContinue) { $selectedAgent = 'codex' }
elseif (Get-Command claude -ErrorAction SilentlyContinue) { $selectedAgent = 'claude' }
$answersWritten = $false
if ($selectedAgent) {
  $answersPath = Join-Path $stage 'answers.json'
  $answersObj = @{
    confirmed = $true
    answers = @{
      version = 1
      role = 'host'
      hostMode = 'local'
      nodeId = 'hosted'
      agents = @($selectedAgent)
      gatewayKinds = @()
      destination = @{ hostNodeId = 'hosted'; reviewResearchHost = 'hosted'; modelGatewayMachine = $null }
    }
  }
  [IO.File]::WriteAllText($answersPath, ($answersObj | ConvertTo-Json -Depth 6), (New-Object Text.UTF8Encoding $false))
  $userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  & icacls.exe $answersPath /inheritance:r /grant:r "*$($userSid):F" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "icacls on answers failed ($LASTEXITCODE)" }
  $answersWritten = $true
}
Emit @{
  unpacked = ($hasCmd -and $hasPs1 -and $hasTools -and ($sourceCommit -ceq ${psQuote(commit)}))
  selectedAgent = $selectedAgent
  answersWritten = $answersWritten
}`);
}

function adminInstallScript(stageRoot: string, commit: string, requireDesktopSession: boolean): string {
  const bootstrapRootName = bootstrapName(commit).replace(/\.tar\.gz$/u, "");
  return withSafeErrorTrap(String.raw`${LIVE_TOKEN_PROBE_PS}
${RUN_CHILD_HELPER_PS}
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
$isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$probe = [LiveTokenProbe]::Inspect([uint32]$PID)
$mySession = [Diagnostics.Process]::GetCurrentProcess().SessionId
$explorerSessions = if ($isAdmin) { @(Get-Process explorer -IncludeUserName -ErrorAction SilentlyContinue | Where-Object { $_.UserName -like ('*\' + $env:USERNAME) } | ForEach-Object { [int]$_.SessionId }) } else { @(Get-Process explorer -ErrorAction SilentlyContinue | ForEach-Object { [int]$_.SessionId }) }
$desktopSessionMatched = ($mySession -gt 0) -and ($explorerSessions -contains $mySession)
$installerElevated = ($probe.Elevated -eq $true)
if (${requireDesktopSession ? "(-not $desktopSessionMatched) -or " : ""}(-not $installerElevated) -or (-not $isAdmin)) {
  Emit @{
    desktopSessionMatched = $desktopSessionMatched
    installerElevated = $installerElevated
    installerInAdminRole = $isAdmin
    installerIntegritySid = [string]$probe.IntegritySid
    installRan = $false
  }
  return
}
$stage = ${psQuote(stageRoot)}
$downloadsRoot = Join-Path $stage 'downloads'
$bootstrapDir = Join-Path $stage ('bootstrap\unpacked\' + ${psQuote(bootstrapRootName)})
$answersPath = Join-Path $stage 'answers.json'
$serverScript = Join-Path $stage 'serve-archive.ps1'
$portFile = Join-Path $stage 'server.port'
$stopFile = Join-Path $stage 'server.stop'
Remove-Item -LiteralPath $portFile, $stopFile -Force -ErrorAction SilentlyContinue
$serverBody = @'
param([string]$RootDir, [string]$PortFile, [string]$StopFile, [string]$CommitSha)
$ErrorActionPreference = 'Stop'
$listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, 0)
$listener.Start()
$boundPort = ([System.Net.IPEndPoint]$listener.LocalEndpoint).Port
[IO.File]::WriteAllText("$PortFile.part", [string]$boundPort)
Move-Item -Force -LiteralPath "$PortFile.part" -Destination $PortFile
$allowed = @{
  "/build-$CommitSha/cairn-$CommitSha.tar.gz" = (Join-Path $RootDir "build-$CommitSha\cairn-$CommitSha.tar.gz")
  "/build-$CommitSha/cairn-$CommitSha.tar.gz.sha256" = (Join-Path $RootDir "build-$CommitSha\cairn-$CommitSha.tar.gz.sha256")
}
$serverClock = [Diagnostics.Stopwatch]::StartNew()
try {
  while (-not (Test-Path -LiteralPath $StopFile) -and $serverClock.Elapsed.TotalMinutes -lt 11) {
    if (-not $listener.Pending()) {
      Start-Sleep -Milliseconds 50
      continue
    }
    $client = $listener.AcceptTcpClient()
    try {
      $client.ReceiveTimeout = 15000
      $client.SendTimeout = 120000
      $stream = $client.GetStream()
      $reader = New-Object System.IO.StreamReader($stream, [Text.Encoding]::ASCII, $false, 4096, $true)
      $requestLine = $reader.ReadLine()
      while ($true) {
        $headerLine = $reader.ReadLine()
        if ([string]::IsNullOrEmpty($headerLine)) { break }
      }
      $parts = if ($null -ne $requestLine) { $requestLine.Split(' ') } else { @() }
      $reqMethod = if ($parts.Length -ge 1) { $parts[0] } else { '' }
      $reqPath = if ($parts.Length -ge 2) { $parts[1] } else { '' }
      if (($reqMethod -eq 'GET' -or $reqMethod -eq 'HEAD') -and $allowed.ContainsKey($reqPath) -and (Test-Path -LiteralPath $allowed[$reqPath])) {
        $targetFile = $allowed[$reqPath]
        $fileInfo = Get-Item -LiteralPath $targetFile
        $crlf = [string][char]13 + [string][char]10
        $headerBytes = [Text.Encoding]::ASCII.GetBytes('HTTP/1.1 200 OK' + $crlf + 'Content-Length: ' + $fileInfo.Length + $crlf + 'Connection: close' + $crlf + $crlf)
        $stream.Write($headerBytes, 0, $headerBytes.Length)
        if ($reqMethod -eq 'GET') {
          $fileStream = [IO.File]::OpenRead($targetFile)
          try { $fileStream.CopyTo($stream, 65536) } finally { $fileStream.Dispose() }
        }
        $stream.Flush()
      } else {
        $crlf = [string][char]13 + [string][char]10
        $notFoundBytes = [Text.Encoding]::ASCII.GetBytes('HTTP/1.1 404 Not Found' + $crlf + 'Content-Length: 0' + $crlf + 'Connection: close' + $crlf + $crlf)
        $stream.Write($notFoundBytes, 0, $notFoundBytes.Length)
        $stream.Flush()
      }
    } catch {
      # Keep serving subsequent installer requests if one client socket closes early.
    } finally {
      $client.Close()
    }
  }
} finally {
  $listener.Stop()
}
'@
[IO.File]::WriteAllText($serverScript, $serverBody, (New-Object Text.UTF8Encoding $true))
$serverProc = Start-Process -FilePath "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -ArgumentList @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $serverScript, $downloadsRoot, $portFile, $stopFile, ${psQuote(commit)}) -WindowStyle Hidden -PassThru
$installExitCode = -1
$installTimedOut = $false
$serverReady = $false
try {
  $portClock = [Diagnostics.Stopwatch]::StartNew()
  while (-not (Test-Path -LiteralPath $portFile) -and $portClock.Elapsed.TotalSeconds -lt 20) {
    Start-Sleep -Milliseconds 100
  }
  if (Test-Path -LiteralPath $portFile) {
    $portText = ([IO.File]::ReadAllText($portFile)).Trim()
    if ($portText -match '^\d+$') {
      $serverReady = $true
      $downloadsUrl = 'http://127.0.0.1:' + $portText
      $cmdLine = 'install.cmd --ref ' + ${psQuote(commit)} + ' --downloads ' + $downloadsUrl + ' --answers "' + $answersPath + '"'
      $installRun = Run-CapturedCmd $cmdLine $bootstrapDir 360
      $installExitCode = $installRun.exitCode
      $installTimedOut = $installRun.timedOut
    }
  }
} finally {
  [IO.File]::WriteAllText($stopFile, 'stop')
  if ($null -ne $serverProc -and -not $serverProc.HasExited) {
    if (-not $serverProc.WaitForExit(3000)) {
      & taskkill.exe /T /F /PID $serverProc.Id 2>&1 | Out-Null
    }
  }
  Remove-Item -LiteralPath $portFile, $stopFile, $serverScript -Force -ErrorAction SilentlyContinue
}
$sidecarHealthy = $false
$servedMatchesTarget = $false
if ($serverReady -and $installExitCode -eq 0) {
  $configPath = Join-Path $env:USERPROFILE '.config\cairn\config.json'
  $healthClock = [Diagnostics.Stopwatch]::StartNew()
  while ($healthClock.Elapsed.TotalSeconds -lt 90) {
    try {
      if (Test-Path -LiteralPath $configPath) {
        $configObj = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
        $sidecarPort = $configObj.sidecar.port
        if ($null -ne $sidecarPort) {
          $servedSha = "$(Invoke-RestMethod -TimeoutSec 5 -Uri ('http://127.0.0.1:' + $sidecarPort + '/source-sha.txt'))".Trim()
          $healthReply = Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 -Uri ('http://127.0.0.1:' + $sidecarPort + '/healthz')
          if ($healthReply.StatusCode -eq 200) { $sidecarHealthy = $true }
          if ($servedSha -ceq ${psQuote(commit)}) { $servedMatchesTarget = $true }
          if ($sidecarHealthy -and $servedMatchesTarget) { break }
        }
      }
    } catch {
      # Sidecar may still be starting its HTTP listener right after install finishes.
    }
    Start-Sleep -Seconds 2
  }
}
Emit @{
  desktopSessionMatched = $desktopSessionMatched
  installerElevated = $installerElevated
  installerInAdminRole = $isAdmin
  installerIntegritySid = [string]$probe.IntegritySid
  installRan = $serverReady
  installExitCode = $installExitCode
  installTimedOut = $installTimedOut
  sidecarHealthy = $sidecarHealthy
  servedMatchesTarget = $servedMatchesTarget
}`);
}

function startPaneStandInScript(stageRoot: string): string {
  return withSafeErrorTrap(String.raw`$stage = ${psQuote(stageRoot)}
New-Item -ItemType Directory -Force -Path $stage | Out-Null
$waitClock = [Diagnostics.Stopwatch]::StartNew()
$herdrTaskReady = $false
while ($waitClock.Elapsed.TotalSeconds -lt 60) {
  $herdrTask = Get-ScheduledTask -TaskPath '\' -TaskName 'cairn.herdr' -ErrorAction SilentlyContinue
  $sidecarTask = Get-ScheduledTask -TaskPath '\' -TaskName 'cairn.sidecar' -ErrorAction SilentlyContinue
  $connectorTask = Get-ScheduledTask -TaskPath '\' -TaskName 'cairn.connector' -ErrorAction SilentlyContinue
  if ($null -ne $herdrTask -and $herdrTask.State -eq 'Running' -and $null -ne $sidecarTask -and $sidecarTask.State -eq 'Running' -and $null -ne $connectorTask -and $connectorTask.State -eq 'Running') {
    $herdrTaskReady = $true
    break
  }
  Start-Sleep -Seconds 1
}
$herdrTask = Get-ScheduledTask -TaskPath '\' -TaskName 'cairn.herdr' -ErrorAction SilentlyContinue
if ($null -eq $herdrTask) {
  Emit @{ paneCreated = $false; reason = 'herdr-task-missing' }
  return
}
$launcherArg = [string]$herdrTask.Actions[0].Arguments
$launcherPath = $launcherArg.Trim('"')
if (-not (Test-Path -LiteralPath $launcherPath -PathType Leaf)) {
  $fallbackLauncher = Join-Path $env:USERPROFILE '.local\state\cairn\launchers\cairn.herdr.ps1'
  if (Test-Path -LiteralPath $fallbackLauncher -PathType Leaf) { $launcherPath = $fallbackLauncher }
}
$launcherText = if (Test-Path -LiteralPath $launcherPath -PathType Leaf) { [string](Get-Content -LiteralPath $launcherPath -Raw) } else { '' }
function Pick-LauncherValue([string[]]$patterns) {
  foreach ($pattern in $patterns) {
    $found = [regex]::Match($launcherText, $pattern, 'Multiline')
    if ($found.Success) { return $found.Groups[1].Value.Replace("''", "'") }
  }
  return ''
}
$socketPath = Pick-LauncherValue @(${LAUNCHER_SOCKET.map(psQuote).join(", ")})
$herdrExe = Pick-LauncherValue @(${LAUNCHER_HERDR.map(psQuote).join(", ")})
if (-not $socketPath -or -not $herdrExe) {
  Emit @{ paneCreated = $false; reason = 'herdr-launcher-unreadable' }
  return
}
$env:HERDR_SOCKET_PATH = $socketPath
$localAppData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $env:USERPROFILE 'AppData\Local' }
$nodeExe = Join-Path $localAppData 'Cairn\tools\node-v22.23.4\node.exe'
$standInMjs = Join-Path $stage 'standin.mjs'
$standInCmd = Join-Path $stage 'standin.cmd'
$readyFile = Join-Path $stage 'standin-ready.json'
$stopFile = Join-Path $stage 'standin-stop'
Remove-Item -LiteralPath $readyFile, $stopFile -Force -ErrorAction SilentlyContinue
$standInCode = @'
import { existsSync, writeFileSync } from "node:fs";
const [readyPath, stopPath] = process.argv.slice(2);
writeFileSync(readyPath, JSON.stringify({ pid: process.pid, ppid: process.ppid }));
const deadline = Date.now() + 180_000;
const timer = setInterval(() => {
  if (existsSync(stopPath) || Date.now() >= deadline) {
    clearInterval(timer);
    process.exit(0);
  }
}, 250);
'@
[IO.File]::WriteAllText($standInMjs, $standInCode, (New-Object Text.UTF8Encoding $false))
Set-Content -Encoding ascii -LiteralPath $standInCmd -Value @(
  '@echo off',
  ('"' + $nodeExe + '" "' + $standInMjs + '" "' + $readyFile + '" "' + $stopFile + '"')
)
$createClock = [Diagnostics.Stopwatch]::StartNew()
$workspaceId = ''
$paneId = ''
while ($createClock.Elapsed.TotalSeconds -lt 30 -and -not $paneId) {
  try {
    $createdRaw = (& $herdrExe workspace create --cwd $stage --label admin-proof-8333 --no-focus 2>$null | Out-String)
    if ($LASTEXITCODE -eq 0 -and $createdRaw.Trim()) {
      $created = $createdRaw | ConvertFrom-Json
      $workspaceId = [string]$created.result.workspace.workspace_id
      $paneId = [string]$created.result.root_pane.pane_id
      if ($workspaceId -and $paneId) { break }
    }
  } catch {
    # Herdr socket may still be binding right after service start.
  }
  Start-Sleep -Seconds 1
}
if (-not $workspaceId -or -not $paneId) {
  Emit @{ paneCreated = $false; reason = 'herdr-workspace-create-failed'; tasksReady = $herdrTaskReady }
  return
}
$shellPid = 0
$infoClock = [Diagnostics.Stopwatch]::StartNew()
while ($infoClock.Elapsed.TotalSeconds -lt 30 -and $shellPid -le 0) {
  try {
    $infoRaw = (& $herdrExe pane process-info --pane $paneId 2>$null | Out-String)
    if ($LASTEXITCODE -eq 0 -and $infoRaw.Trim()) {
      $infoObj = $infoRaw | ConvertFrom-Json
      $candidatePid = $infoObj.result.process_info.shell_pid
      if ($null -ne $candidatePid -and [int]$candidatePid -gt 0) {
        $shellPid = [int]$candidatePid
        break
      }
    }
  } catch {
    # Shell inside the new pane may still be starting.
  }
  Start-Sleep -Milliseconds 500
}
& $herdrExe pane run $paneId $standInCmd 2>&1 | Out-Null
$runExit = $LASTEXITCODE
$standInPid = 0
if ($runExit -eq 0) {
  $readyClock = [Diagnostics.Stopwatch]::StartNew()
  while (-not (Test-Path -LiteralPath $readyFile) -and $readyClock.Elapsed.TotalSeconds -lt 30) {
    Start-Sleep -Milliseconds 250
  }
  if (Test-Path -LiteralPath $readyFile) {
    try {
      $readyObj = [IO.File]::ReadAllText($readyFile) | ConvertFrom-Json
      if ($null -ne $readyObj.pid -and [int]$readyObj.pid -gt 0) { $standInPid = [int]$readyObj.pid }
    } catch {
      $standInPid = 0
    }
  }
}
Emit @{
  paneCreated = $true
  workspaceId = $workspaceId
  paneId = $paneId
  shellPid = $shellPid
  standInPid = $standInPid
  socketPath = $socketPath
  herdrExe = $herdrExe
}`);
}

function stopPaneStandInScript(stageRoot: string, workspaceId: string, standInPid: number, socketPath: string, herdrExe: string): string {
  return withSafeErrorTrap(String.raw`$stage = ${psQuote(stageRoot)}
$stopFile = Join-Path $stage 'standin-stop'
[IO.File]::WriteAllText($stopFile, 'stop')
$env:HERDR_SOCKET_PATH = ${psQuote(socketPath)}
$closeExit = -1
if (${psQuote(herdrExe)} -and ${psQuote(workspaceId)}) {
  & ${psQuote(herdrExe)} workspace close ${psQuote(workspaceId)} 2>&1 | Out-Null
  $closeExit = $LASTEXITCODE
}
$targetPid = ${String(standInPid)}
$gone = $true
if ($targetPid -gt 0) {
  $clock = [Diagnostics.Stopwatch]::StartNew()
  while ((Get-Process -Id $targetPid -ErrorAction SilentlyContinue) -and $clock.Elapsed.TotalSeconds -lt 15) {
    Start-Sleep -Milliseconds 250
  }
  $gone = ($null -eq (Get-Process -Id $targetPid -ErrorAction SilentlyContinue))
}
Remove-Item -LiteralPath (Join-Path $stage 'standin.mjs'), (Join-Path $stage 'standin.cmd'), (Join-Path $stage 'standin-ready.json'), $stopFile -Force -ErrorAction SilentlyContinue
Emit @{ closeExit = $closeExit; standInGone = $gone }`);
}

function liveRightsAuditScript(shellPid: number, standInPid: number): string {
  return withSafeErrorTrap(String.raw`${LIVE_TOKEN_PROBE_PS}
${CAIRN_ROOTS_HELPER_PS}
$reader = [LiveTokenProbe]::Inspect([uint32]$PID)
$processRows = New-Object Collections.Generic.List[object]
foreach ($proc in Get-CimInstance Win32_Process) {
  $role = Get-CairnRole $proc.Name $proc.CommandLine ([int]$proc.ProcessId) ${String(shellPid)} ${String(standInPid)}
  if ($null -eq $role) { continue }
  $probe = [LiveTokenProbe]::Inspect([uint32]$proc.ProcessId)
  $processRows.Add([pscustomobject]@{
    role = $role
    processName = [string]$proc.Name
    elevated = $probe.Elevated
    integritySid = $probe.IntegritySid
    readable = ([string]::IsNullOrEmpty($probe.Error) -and $null -ne $probe.Elevated)
  })
}
$adminSid = 'S-1-5-32-544'
$adminOwnedPaths = New-Object Collections.Generic.List[string]
$adminOwnedCount = 0
$unreadablePaths = New-Object Collections.Generic.List[string]
$unreadableCount = 0
foreach ($spec in $rootSpecs) {
  if (-not (Test-Path -LiteralPath $spec.path)) { continue }
  $queue = New-Object Collections.Generic.Queue[string]
  $queue.Enqueue($spec.path)
  while ($queue.Count -gt 0) {
    $current = $queue.Dequeue()
    $rel = To-RelativeCairnPath $spec.label $spec.path $current
    try {
      $item = Get-Item -LiteralPath $current -Force
      $isReparse = ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0
      $acl = Get-Acl -LiteralPath $current
      $ownerSid = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
      if ($ownerSid -eq $adminSid) {
        $adminOwnedCount++
        if ($null -ne $rel -and $adminOwnedPaths.Count -lt ${String(MAX_LISTED_PATHS)}) { $adminOwnedPaths.Add($rel) }
      }
      if ($item.PSIsContainer -and -not $isReparse) {
        foreach ($child in Get-ChildItem -LiteralPath $current -Force) {
          $queue.Enqueue($child.FullName)
        }
      }
    } catch {
      $unreadableCount++
      if ($null -ne $rel -and $unreadablePaths.Count -lt ${String(MAX_LISTED_PATHS)}) { $unreadablePaths.Add($rel) }
    }
  }
}
Emit @{
  readerElevated = $reader.Elevated
  readerIntegritySid = $reader.IntegritySid
  processes = $processRows.ToArray()
  adminOwnedCount = $adminOwnedCount
  adminOwnedPaths = $adminOwnedPaths.ToArray()
  unreadablePathCount = $unreadableCount
  unreadablePaths = $unreadablePaths.ToArray()
}`);
}

function normalWindowChecksScript(stageRoot: string, commit: string): string {
  return withSafeErrorTrap(String.raw`${LIVE_TOKEN_PROBE_PS}
${CAIRN_ROOTS_HELPER_PS}
${RUN_CHILD_HELPER_PS}
$windowProbe = [LiveTokenProbe]::Inspect([uint32]$PID)
$cairnCmd = Join-Path $localAppData 'Cairn\bin\cairn.cmd'
$connectorCmd = Join-Path $localAppData 'Cairn\bin\cairn-connector.cmd'
$versionRun = if (Test-Path -LiteralPath $cairnCmd) { Run-CapturedCmd ('"' + $cairnCmd + '" --version') $userHome 60 } else { @{ exitCode = -1; stdout = ''; output = '' } }
$versionMatches = ($versionRun.exitCode -eq 0) -and ($versionRun.stdout.Trim() -ceq ('cairn ' + ${psQuote(commit)}))
$checkRun = if (Test-Path -LiteralPath $cairnCmd) { Run-CapturedCmd ('"' + $cairnCmd + '" setup check --machine-only') $userHome 150 } else { @{ exitCode = -1; stdout = ''; output = '' } }
$restartRun = if (Test-Path -LiteralPath $connectorCmd) { Run-CapturedCmd ('"' + $connectorCmd + '" restart') $userHome 90 } else { @{ exitCode = -1; stdout = ''; output = '' } }
$restartConfirmed = ($restartRun.exitCode -eq 0) -and ($restartRun.output -like '*restart requested through the configured machine supervisor*')
$uninstallRun = if (Test-Path -LiteralPath $cairnCmd) { Run-CapturedCmd ('"' + $cairnCmd + '" uninstall --yes') $userHome 210 } else { @{ exitCode = -1; stdout = ''; output = '' } }
$uninstallLines = $uninstallRun.output -split "\r?\n"
$uninstallConfirmed = ($uninstallLines -contains 'Cairn uninstall completed.') -or ($uninstallLines -contains 'Nothing to remove.') -or ($uninstallLines -contains 'Nothing else to remove; remove the items above by hand.')
$toolsDir = Join-Path $localAppData 'Cairn\tools'
$clock = [Diagnostics.Stopwatch]::StartNew()
while (((Test-Path -LiteralPath $toolsDir) -or (Test-Path -LiteralPath $cairnCmd)) -and $clock.Elapsed.TotalSeconds -lt 60) {
  Start-Sleep -Milliseconds 500
}
$afterExitGone = (-not (Test-Path -LiteralPath $toolsDir)) -and (-not (Test-Path -LiteralPath $cairnCmd))
$remainingTasks = @(Get-ScheduledTask -TaskName 'cairn.*' -ErrorAction SilentlyContinue)
$remainingProcCount = 0
foreach ($proc in Get-CimInstance Win32_Process) {
  $role = Get-CairnRole $proc.Name $proc.CommandLine ([int]$proc.ProcessId) 0 0
  if ($null -ne $role) { $remainingProcCount++ }
}
$adminSid = 'S-1-5-32-544'
$remainingAdminOwned = 0
foreach ($spec in $rootSpecs) {
  if (-not (Test-Path -LiteralPath $spec.path)) { continue }
  $queue = New-Object Collections.Generic.Queue[string]
  $queue.Enqueue($spec.path)
  while ($queue.Count -gt 0) {
    $current = $queue.Dequeue()
    try {
      $item = Get-Item -LiteralPath $current -Force
      $isReparse = ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0
      $ownerSid = (Get-Acl -LiteralPath $current).GetOwner([Security.Principal.SecurityIdentifier]).Value
      if ($ownerSid -eq $adminSid) { $remainingAdminOwned++ }
      if ($item.PSIsContainer -and -not $isReparse) {
        foreach ($child in Get-ChildItem -LiteralPath $current -Force -ErrorAction SilentlyContinue) {
          $queue.Enqueue($child.FullName)
        }
      }
    } catch {
      # Unreadable entries after uninstall are counted separately if needed.
    }
  }
}
$stage = ${psQuote(stageRoot)}
if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue }
$checkHasPermFailure = ($checkRun.output -match '\b(EPERM|EACCES|Access is denied|unauthorized|permission denied)\b')
$checkSignedOutOnly = ($checkRun.exitCode -eq 1) -and (-not $checkHasPermFailure) -and ($checkRun.output -match '\(outside,\s*(codex|claude)-signed-out\)') -and (($checkRun.output -like '*saving check output*') -or ($checkRun.output -like '*Check output:*'))
$setupCheckClass = if ($checkRun.exitCode -eq 0) { 'passed' } elseif ($checkSignedOutOnly) { 'agent-sign-in-only' } else { 'failed' }
Emit @{
  windowElevated = $windowProbe.Elevated
  windowIntegritySid = $windowProbe.IntegritySid
  versionExitCode = $versionRun.exitCode
  versionMatchesTarget = $versionMatches
  setupCheckExitCode = $checkRun.exitCode
  setupCheckClass = $setupCheckClass
  restartExitCode = $restartRun.exitCode
  restartConfirmed = $restartConfirmed
  uninstallExitCode = $uninstallRun.exitCode
  uninstallConfirmed = $uninstallConfirmed
  afterExitGone = $afterExitGone
  remainingTaskCount = $remainingTasks.Count
  remainingProcessCount = $remainingProcCount
  remainingAdminOwnedCount = $remainingAdminOwned
}`);
}

function runVmStyleScript(workDir: string, operation: string, body: string, timeoutSeconds = 300): Record<string, unknown> {
  const scriptDir = join(workDir, "ps-scripts");
  mkdirSync(scriptDir, { recursive: true });
  const scriptPath = join(scriptDir, `${operation}.ps1`);
  const fullSource = `$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'\n${ASCII_EMIT}${body}`;
  writeFileSync(scriptPath, `\uFEFF${fullSource}`, "utf8");
  const cleanEnv: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "psmodulepath"));
  const psExe = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const result = spawnSync(psExe, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath], {
    env: cleanEnv,
    encoding: "utf8",
    timeout: timeoutSeconds * 1000,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  console.log(`=== SCRIPT ${operation} (exit ${String(result.status)}) ===`);
  if (result.stderr.trim()) console.log(`STDERR:\n${result.stderr.trim().slice(0, 1500)}`);
  const outcome = readScriptResult(operation, { exitCode: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" });
  if ("failure" in outcome) {
    console.log(`SCRIPT_RESULT_FAILURE ${operation}: ${outcome.failure.step}: ${outcome.failure.message}`);
    throw new Error(`${operation} failed: ${outcome.failure.message}`);
  }
  console.log(`ANSWER ${operation}: ${JSON.stringify(outcome.answer)}`);
  if (outcome.answer.psErrorId !== undefined || outcome.answer.psErrorLine !== undefined) {
    throw new Error(`${operation} threw PowerShell error: ${String(outcome.answer.psErrorId)} at line ${String(outcome.answer.psErrorLine)}`);
  }
  return { ...outcome.answer };
}

async function prepareWindowsBranchStage(context: Context): Promise<void> {
  const checkout = process.cwd();
  const comspec = process.env.ComSpec ?? "cmd.exe";
  const stageRoot = join(context.home, "deploy-work", "admin-window-stage");
  const downloadsDir = join(stageRoot, "downloads", `build-${BRANCH_COMMIT}`);
  const bootstrapDir = join(stageRoot, "bootstrap");
  const codexDir = join(context.work, "codex");
  const startedAt = Date.now();
  const mark = (label: string) => console.log(`[8333b fetch ${Math.round((Date.now() - startedAt) / 1000)}s] ${label}`);

  writeFileSync(join(checkout, "SOURCE_SHA.txt"), `${BRANCH_COMMIT}\n`);
  mark("building branch packages with pnpm build --force");
  ran("pnpm build --force", await run(comspec, ["/d", "/c", "pnpm", "build", "--force"], { cwd: checkout, signal: context.signal }));
  mark("setting git core.longpaths true");
  ran("git config core.longpaths", await run("git.exe", ["config", "--global", "core.longpaths", "true"], { signal: context.signal }));
  mark("installing managed codex CLI and adding to User PATH");
  ran("npm install codex", await run(comspec, ["/d", "/c", "npm", ...managedCodexInstall(codexDir)], { signal: context.signal }));
  const addPathPs = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  ran("add codex to User PATH", await run(addPathPs, ["-NoProfile", "-NonInteractive", "-Command",
    `$userPath=[Environment]::GetEnvironmentVariable('Path','User'); [Environment]::SetEnvironmentVariable('Path',${psQuote(codexDir)}+';'+$userPath,'User')`], { signal: context.signal }));

  mark("deploying @cairn/cli prod node_modules");
  const rootName = `cairn-${BRANCH_COMMIT}`;
  const deployed = join(context.work, `${rootName}.deploy`);
  const stage = join(context.work, rootName);
  rmSync(deployed, { recursive: true, force: true });
  rmSync(stage, { recursive: true, force: true });
  rmSync(stageRoot, { recursive: true, force: true });
  mkdirSync(downloadsDir, { recursive: true });
  mkdirSync(bootstrapDir, { recursive: true });

  const statePath = join(checkout, "node_modules", ".pnpm-workspace-state-v1.json");
  const savedState = existsSync(statePath) ? readFileSync(statePath) : undefined;
  try {
    ran("pnpm deploy", await run(comspec, ["/d", "/c", "pnpm", "--filter", "@cairn/cli", "deploy", "--prod", "--ignore-scripts",
      "--config.inject-workspace-packages=true", "--config.node-linker=hoisted", deployed], { cwd: checkout, signal: context.signal }));
  } finally {
    if (savedState === undefined) rmSync(statePath, { force: true });
    else writeFileSync(statePath, savedState);
  }
  mkdirSync(stage, { recursive: true });
  renameSync(join(deployed, "node_modules"), join(stage, "node_modules"));
  rmSync(deployed, { recursive: true, force: true });
  rmSync(join(stage, "node_modules", ".bin"), { recursive: true, force: true });
  for (const file of [".nvmrc", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "SOURCE_SHA.txt"]) {
    cpSync(join(checkout, file), join(stage, file));
  }
  for (const group of ["packages", "apps"]) {
    const groupDir = join(checkout, group);
    if (!existsSync(groupDir)) continue;
    for (const entry of readdirSync(groupDir)) {
      const source = join(groupDir, entry);
      if (entry === "journeys" || !existsSync(join(source, "package.json"))) continue;
      const target = join(stage, group, entry);
      mkdirSync(target, { recursive: true });
      cpSync(join(source, "package.json"), join(target, "package.json"));
      if (existsSync(join(source, "dist"))) cpSync(join(source, "dist"), join(target, "dist"), { recursive: true });
    }
  }

  mark("packing runtime archive");
  const runtimeFile = archiveName(BRANCH_COMMIT);
  const runtimeArchive = join(downloadsDir, runtimeFile);
  ran("tar pack runtime", await run("tar.exe", ["-czf", runtimeArchive, "-C", context.work, rootName], { signal: context.signal }));
  writeFileSync(`${runtimeArchive}.sha256`, checksumLine(readFileSync(runtimeArchive), runtimeFile));
  rmSync(stage, { recursive: true, force: true });

  mark("packing bootstrap archive");
  const stagedBoot = stageBootstrap(checkout, BRANCH_COMMIT, context.work, "https://github.com/trig-point/cairn/releases/download");
  const bootFile = bootstrapName(BRANCH_COMMIT);
  const bootRoot = bootFile.replace(/\.tar\.gz$/u, "");
  const bootArchive = join(bootstrapDir, bootFile);
  try {
    ran("tar pack bootstrap", await run("tar.exe", ["-czf", bootArchive, "-C", context.work, bootRoot], { signal: context.signal }));
    writeFileSync(`${bootArchive}.sha256`, checksumLine(readFileSync(bootArchive), bootFile));
  } finally {
    rmSync(stagedBoot.stage, { recursive: true, force: true });
  }

  mark("performing initial Cairn install so step 1 uninstallMainScript tests a real installed host");
  const bootPrep = runVmStyleScript(context.work, "initial-unpack", unpackAndPrepareAnswersScript(stageRoot, BRANCH_COMMIT), 120);
  if (bootPrep.unpacked !== true || bootPrep.answersWritten !== true) throw new Error("Initial unpack failed");
  const initialInstall = runVmStyleScript(context.work, "initial-install", adminInstallScript(stageRoot, BRANCH_COMMIT, false), 360);
  if (initialInstall.installExitCode !== 0 || initialInstall.sidecarHealthy !== true || initialInstall.servedMatchesTarget !== true) {
    throw new Error(`Initial install did not succeed: ${JSON.stringify(initialInstall)}`);
  }

  context.state.stageRoot = stageRoot;
  context.state.codexDir = codexDir;
  mark("fetch + initial install complete");
}

async function runHostedStepsOneToFour(context: Context): Promise<void> {
  const stageRoot = context.state.stageRoot;
  if (!stageRoot) throw new Error("fetch did not prepare stageRoot");

  // Step 1: uninstallMainScript
  const step1 = runVmStyleScript(context.work, "step1-uninstallMain", uninstallMainScript(), 240);
  if (step1.present !== true || step1.exitCode !== 0 || step1.confirmed !== true || step1.afterExitGone !== true) {
    throw new Error(`step1-uninstallMain unexpected result: ${JSON.stringify(step1)}`);
  }

  // Step 2: unpackAndPrepareAnswersScript
  const step2 = runVmStyleScript(context.work, "step2-unpackAndPrepareAnswers", unpackAndPrepareAnswersScript(stageRoot, BRANCH_COMMIT), 120);
  if (step2.unpacked !== true || step2.answersWritten !== true || step2.selectedAgent !== "codex") {
    throw new Error(`step2-unpackAndPrepareAnswers unexpected result: ${JSON.stringify(step2)}`);
  }

  // Step 3a: verbatim adminInstallScript (with desktop session check, to verify token probe does not throw on hosted runner)
  const step3Verbatim = runVmStyleScript(context.work, "step3-adminInstall-verbatim", adminInstallScript(stageRoot, BRANCH_COMMIT, true), 360);
  // Step 3b: if hosted runner had no desktop explorer session, run the exact script body with requireDesktopSession=false so loopback server + install.cmd + sidecar health all run!
  const step3 = step3Verbatim.installRan === true
    ? step3Verbatim
    : runVmStyleScript(context.work, "step3-adminInstall-hosted", adminInstallScript(stageRoot, BRANCH_COMMIT, false), 360);
  if (step3.installRan !== true || step3.installExitCode !== 0 || step3.sidecarHealthy !== true || step3.servedMatchesTarget !== true) {
    throw new Error(`step3-adminInstall unexpected result: ${JSON.stringify(step3)}`);
  }

  // Step 4: startPaneStandInScript + liveRightsAuditScript + stopPaneStandInScript
  const step4Start = runVmStyleScript(context.work, "step4-startPaneStandIn", startPaneStandInScript(stageRoot), 150);
  const workspaceId = typeof step4Start.workspaceId === "string" ? step4Start.workspaceId : "";
  const socketPath = typeof step4Start.socketPath === "string" ? step4Start.socketPath : "";
  const herdrExe = typeof step4Start.herdrExe === "string" ? step4Start.herdrExe : "";
  const shellPid = typeof step4Start.shellPid === "number" ? step4Start.shellPid : 0;
  const standInPid = typeof step4Start.standInPid === "number" ? step4Start.standInPid : 0;
  try {
    const step4Audit = runVmStyleScript(context.work, "step4-liveRightsAudit", liveRightsAuditScript(shellPid, standInPid), 180);
    console.log(`STEP4_AUDIT_PROCESS_COUNT=${Array.isArray(step4Audit.processes) ? step4Audit.processes.length : (step4Audit.processes ? 1 : 0)}`);
  } finally {
    runVmStyleScript(context.work, "step4-stopPaneStandIn", stopPaneStandInScript(stageRoot, workspaceId, standInPid, socketPath, herdrExe), 60);
  }
}

async function runHostedStepFive(context: Context): Promise<void> {
  const stageRoot = context.state.stageRoot;
  if (!stageRoot) throw new Error("fetch did not prepare stageRoot");
  const step5 = runVmStyleScript(context.work, "step5-normalWindowChecks", normalWindowChecksScript(stageRoot, BRANCH_COMMIT), 240);
  if (step5.versionExitCode !== 0 || step5.versionMatchesTarget !== true || step5.restartExitCode !== 0 || step5.restartConfirmed !== true || step5.uninstallExitCode !== 0 || step5.uninstallConfirmed !== true) {
    throw new Error(`step5-normalWindowChecks unexpected result: ${JSON.stringify(step5)}`);
  }
}

export const STAGE_BODIES: Record<DriverStage, (context: Context) => Promise<void>> = {
  fetch: async context => {
    if (context.state.machine.platform === "windows") {
      await prepareWindowsBranchStage(context);
      return;
    }
    context.state.bootstrap = await fetchPublished("bootstrap", context.selected, context.work, followRedirects(fetch, context.signal));
    context.state.cli = await publishedCli(context.selected, context.work, (program, args) => run(program, args, { timeout: 120_000, signal: context.signal }), followRedirects(fetch, context.signal));
  },
  "installer-refusal": async context => {
    await runHostedStepsOneToFour(context);
  },
  install: async context => {
    if (context.state.machine.platform === "windows") {
      await runHostedStepFive(context);
      return;
    }
    const bundleDir = context.state.bootstrap;
    if (!bundleDir) throw new Error("Bootstrap bundle was not fetched");
    ran("install.sh", await run("/bin/sh", ["install.sh", "--cli-only", "--ref", context.selected.build, "--downloads", context.selected.downloads], { cwd: bundleDir, signal: context.signal }));
    await launcherVersion(context.launcher, context.selected.build, context.signal);
  },
  setup,
  "health-local": context => localHealth(context.state, context.home, process.getuid?.() ?? -1, context.signal),
  "product-uninstall": productUninstall,
  checks: uninstallChecks,
};

export async function plant(platform: InstallPlatform, build: string, receipts: string, home: string, environment = process.env,
  signal = AbortSignal.timeout(STAGE_MINUTES.plant * 60_000)): Promise<State> {
  const machine = hostedMachine(environment, platform, build), checked = checkedWithin(signal);
  await writeReceiptFile(receipts, "machine.json", machine);
  if (environment.GITHUB_OUTPUT) await appendFile(environment.GITHUB_OUTPUT, `machine=${JSON.stringify(machine)}\n`);
  const state: State = { machine, nodeId: NODE_ID, installStarted: false, outcomes: {} };
  if (platform === "windows") return state;
  const unavailable: Partial<Record<CheckStage, string>> = {};
  const baseline = async (check: CheckStage, read: () => Promise<void>) => { await read().catch((error: unknown) => { unavailable[check] = oneLine(error instanceof Error ? error.message : String(error)); }); };
  await baseline("owned-files-unchanged", async () => { state.planted = await plantOwnedFiles(home, machine.run, join(home, ".zprofile")); });
  await baseline("nothing-running", async () => { state.runningBefore = await macRunning(home, checked); });
  await baseline("keys-removed", async () => {
    state.keysBefore = [...await existingPaths(cairnKeyPaths(process.env.XDG_STATE_HOME || join(home, ".local/state"), home, NODE_ID)),
      ...keychainLabels(await checked("/usr/bin/security", ["dump-keychain"]))];
  });
  state.unavailable = unavailable;
  for (const [check, reason] of Object.entries(unavailable)) console.error(`Baseline unavailable for ${check}: ${reason}`);
  return state;
}

export async function runStage(platform: InstallPlatform, stage: DriverStage, context: Omit<Context, "signal">, save: () => Promise<void>, bodies = STAGE_BODIES): Promise<void> {
  const { state, record } = context, named: readonly HostedStage[] = stage === "checks" ? CHECK_STAGES : [stage];
  const decision = stageDecision(platform, stage, state);
  if (!decision.run) { for (const name of named) await record(name, decision.failed ? "failed" : "not tested", decision.reason); return; }
  if (stage === "install") { state.installStarted = true; await save(); }
  try {
    await bodies[stage]({ ...context, signal: AbortSignal.timeout(STAGE_MINUTES[stage] * 60_000) });
    if (stage !== "checks") await record(stage, "passed");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    for (const name of named) if (state.outcomes[name] === undefined || stage !== "checks") await record(name, "failed", reason);
    throw error;
  }
}

export async function probeGui(print: () => Promise<{ code: number; output: string }>): Promise<{ guiDomain?: boolean; guiError?: string }> {
  try {
    const printed = await print();
    if (printed.code === 0) return { guiDomain: true };
    if (missingLaunchdService({ exitCode: printed.code, stderr: printed.output }, true)) return { guiDomain: false };
    return { guiError: oneLine(`launchctl print exited ${printed.code}: ${printed.output.trim()}`) };
  } catch (error) { return { guiError: oneLine(error instanceof Error ? error.message : String(error)) }; }
}

async function main(platform: InstallPlatform, stages: string[]): Promise<void> {
  const home = homedir(), work = join(process.env.RUNNER_TEMP ?? home, "install-hosted"), receipts = join(work, "receipts"), statePath = join(work, "state.json");
  await mkdir(work, { recursive: true, mode: 0o700 });
  for (const stage of stages) {
    if (stage === "plant") { await writeFile(statePath, JSON.stringify(await plant(platform, process.env.HOSTED_BUILD ?? "", receipts, home)), { mode: 0o600 }); continue; }
    const state = JSON.parse(await readFile(statePath, "utf8")) as State, save = () => writeFile(statePath, JSON.stringify(state), { mode: 0o600 });
    const record = async (name: HostedStage, outcome: HostedOutcome, reason?: string) => {
      state.outcomes[name] = outcome;
      await writeInstallJson(receipts, `${name}.json`, { ...state.machine, stage: name, outcome, ...(reason ? { reason: oneLine(reason) } : {}) });
      console.log(`${name}: ${outcome}${reason ? ` (${oneLine(reason)})` : ""}`);
    };
    try {
      if (stage === "gui-probe") {
        const probe = await probeGui(() => run("/bin/launchctl", ["print", `gui/${process.getuid?.() ?? -1}`], { signal: AbortSignal.timeout(STAGE_MINUTES["gui-probe"] * 60_000) }));
        Object.assign(state, probe);
        console.log(`gui domain: ${probe.guiError ? `probe failed (${probe.guiError})` : probe.guiDomain ? "present" : "absent"}`);
      } else if (DRIVER_STAGES.some(name => name === stage)) {
        await runStage(platform, stage as DriverStage, { state, selected: { build: state.machine.build, downloads: RELEASE_DOWNLOADS }, work, home, launcher: join(home, ".local/bin/cairn"), record }, save);
      } else throw new Error(`Unknown stage: ${stage}`);
    } finally { await save(); }
  }
}

if (isEntry(import.meta.url, "install-hosted")) {
  const [platform, ...stages] = process.argv.slice(2);
  if ((platform !== "macos" && platform !== "windows") || stages.length === 0) throw new Error("Usage: install-hosted.mts <macos|windows> <stage>...");
  await main(platform, stages);
}
