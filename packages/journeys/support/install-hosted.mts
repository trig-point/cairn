#!/usr/bin/env node
// The hosted install check: one stage per workflow step on a fresh GitHub-hosted runner, with no secrets and no tunnel.
import { spawn, spawnSync } from "node:child_process";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { SIDECAR_HEALTHZ_PATH, missingLaunchdService } from "@cairn/contract";
import { resolveSetupLockPath } from "@cairn/contract/install-config";
import { readReceipt, receiptPath, type ReceiptRun } from "@cairn/contract/install-receipt";
import { RELEASE_DOWNLOADS } from "../../../scripts/archive-names.mts";
import { fetchDownload } from "../../../scripts/bootstrap-checkout.mts";
import { isEntry } from "./driver-entry.mts";
import { FIXTURE_EMAIL } from "./install-fixture-identity.mts";
import { captureCommandOutput, fetchPublished, publishedCli, type PublishedBuild } from "./install-download.mts";
import { oneLine, type HostedOutcome, type HostedStage } from "./install-hosted-result.mts";
import { CHECK_STAGES, cairnKeyPaths, changedOwnedFiles, existingPaths, keychainLabels, macRunning, plantOwnedFiles, runUninstallChecks, unnamedKeys, type CheckStage, type Planted } from "./install-inventory.mts";
import { managedCodexInstall } from "./managed-codex.mts";
import { isInstallMachine, writeInstallJson, writeReceiptFile, type InstallMachine, type InstallPlatform } from "./install-stage-receipts.mts";

export const ELEVATED_REFUSAL = "Open a normal PowerShell window and rerun.";
export const DRIVER_STAGES = ["fetch", "installer-refusal", "install", "setup", "health-local", "product-uninstall", "checks"] as const;
export type DriverStage = typeof DRIVER_STAGES[number];
/** Each stage's own limit; its workflow step allows two minutes more, so the driver records the failure before the runner kills the step. */
export const STAGE_MINUTES = { plant: 2, "gui-probe": 1, fetch: 8, "installer-refusal": 5, install: 12, setup: 12, "health-local": 4, "product-uninstall": 8, checks: 4 } as const;
export type PlanState = { installStarted: boolean; guiDomain?: boolean; guiError?: string; outcomes: Partial<Record<HostedStage, HostedOutcome>> };
type State = PlanState & { machine: InstallMachine; nodeId: string; bootstrap?: string; cli?: string; planted?: Planted;
  runningBefore?: string[]; keysBefore?: string[]; unavailable?: Partial<Record<CheckStage, string>>; uninstallOutput?: string };
type Run = (program: string, args: string[], options: { cwd?: string; timeout?: number; signal: AbortSignal }) => Promise<{ code: number; stdout: string; output: string }>;

const NODE_ID = "hosted";
const notTested = (reason: string) => ({ run: false as const, reason });
type Decision = { run: true } | { run: false; reason: string; failed?: true };

const noGui = ({ guiDomain, guiError }: PlanState): Decision => guiDomain === false ? notTested("no gui domain")
  : { run: false, failed: true, reason: guiError ? `gui probe failed: ${guiError}` : "gui domain not probed" };

/** Whether a stage runs on this platform given what earlier stages left; uninstall and its checks run whenever install began writing. */
export function stageDecision(platform: InstallPlatform, stage: DriverStage, state: PlanState): Decision {
  const passed = (prior: HostedStage) => state.outcomes[prior] === "passed";
  if (stage === "fetch") return { run: true };
  if (platform === "windows") return stage !== "installer-refusal" ? notTested("elevated runner") : passed("fetch") ? { run: true } : notTested("fetch did not pass");
  if (stage === "installer-refusal") return notTested("Windows only");
  if (stage === "install") return passed("fetch") ? { run: true } : notTested("fetch did not pass");
  if (stage === "product-uninstall" || stage === "checks") return state.installStarted ? { run: true } : notTested("install never started");
  if (!passed("install")) return notTested("install did not pass");
  if (state.guiDomain !== true) return noGui(state);
  return stage === "health-local" && !passed("setup") ? notTested("setup did not pass") : { run: true };
}

/** A hosted runner's identity in the receipt format; RUNNER_NAME holds spaces, so the run, attempt and platform name the instance. */
export function hostedMachine(environment: NodeJS.ProcessEnv, platform: InstallPlatform, build: string): InstallMachine {
  const { GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt, ImageOS: image, ImageVersion: version } = environment;
  const machine = { platform, run: run ?? "", attempt: attempt ?? "", image: `github-hosted:${image ?? ""}-${version ?? ""}`, instance: `github-hosted:run-${run ?? ""}-${attempt ?? ""}-${platform}`, build };
  if (!image || !version || !isInstallMachine(machine)) throw new Error("Hosted runner identity is incomplete");
  return machine;
}

/** The red control passes only when the installer stops with the elevated-session refusal. */
export const refusedElevated = (result: { code: number; output: string }) => result.code !== 0 && result.output.includes(ELEVATED_REFUSAL);

/** GitHub Releases answer with an https redirect; the shared journey downloads refuse redirects, so hosted fetches follow them here. */
export const followRedirects = (read: Parameters<typeof fetchDownload>[2] = fetch, stage?: AbortSignal): typeof fetch => (input, init) =>
  fetchDownload(input instanceof Request ? input.url : String(input), AbortSignal.any([init?.signal ?? AbortSignal.timeout(600_000), ...stage ? [stage] : []]), read);

/** The document `cairn setup --answers` reads: the answers plus the confirmation, the shape the member journey writes. */
export function hostAnswers(nodeId: string) {
  const domain = FIXTURE_EMAIL.slice(FIXTURE_EMAIL.indexOf("@") + 1);
  return { confirmed: true, answers: { version: 1, role: "host", nodeId, agents: ["codex"], gatewayKinds: [],
    destination: { hostNodeId: nodeId, uplinkUrl: `wss://uplink.${domain}/connector`, reviewResearchHost: nodeId, modelGatewayMachine: null },
    cloudflare: { domain, browserHostname: `browser.${domain}`, uplinkHostname: `uplink.${domain}`, allowedEmail: FIXTURE_EMAIL } } };
}

/** Every process still linked under `pid`; a failed listing is logged and finds none. */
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

/** Ends the command's group, then descendants leading their own groups. */
function stopTree(pid: number): void {
  // Listed before the kill: once a parent dies, its children no longer link to it.
  const found = descendants(pid);
  for (const target of [-pid, ...found]) {
    try { process.kill(target, "SIGKILL"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") console.error(`Could not stop process ${target}: ${String(error)}`); }
  }
}

export const run: Run = (program, args, { cwd, timeout, signal }) => new Promise((resolveRun, reject) => {
  const limit = timeout === undefined ? signal : AbortSignal.any([AbortSignal.timeout(timeout), signal]), group = process.platform !== "win32";
  const stopped = () => new Error(`${program} stopped at its time limit`);
  if (limit.aborted) { reject(stopped()); return; }
  const child = spawn(program, args, { cwd, stdio: ["ignore", "pipe", "pipe"], detached: group, windowsHide: true });
  const captured = captureCommandOutput(child.stdout, child.stderr);
  const stop = () => {
    if (group && child.pid) stopTree(child.pid); else child.kill("SIGKILL");
    // An orphan the tree walk cannot reach may still hold the pipes, which would keep "close" from firing.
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

/** The sidecar reports ready a little after launchd starts it; poll its own answer until the stage's limit. */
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
const bundle = ({ state }: Context) => { if (!state.bootstrap) throw new Error("Bootstrap bundle was not fetched"); return state.bootstrap; };
const ran = (name: string, result: { code: number; output: string }) => {
  console.log(result.output);
  if (result.code !== 0) throw new Error(`${name} exited ${result.code}: ${lastLine(result.output)}`);
};

async function setup({ state, selected, work, home, launcher, signal }: Context): Promise<void> {
  // One agent CLI at the managed version passes the prerequisite check; a failed npm install fails setup with its reason.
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
  // Without setup there are no services or keys, so finding none would prove nothing.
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

/** A check whose pre-install baseline could not be captured has nothing to compare against: it reads not tested, never passed or failed. */
export const checkResult = (unavailable: string | undefined, passed: boolean, reason: string | undefined): { outcome: HostedOutcome; reason?: string } =>
  unavailable !== undefined ? { outcome: "not tested", reason: `baseline unavailable: ${unavailable}` } : { outcome: passed ? "passed" : "failed", ...reason ? { reason } : {} };

async function hostedUserProbe(context: Context): Promise<void> {
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const script = String.raw`
$ErrorActionPreference = 'Stop'
$env:PSModulePath = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\Modules;$env:PSModulePath"
$ProgressPreference = 'SilentlyContinue'
$root = __WORK__
$task = 'CairnHostedRunnerProbe'
$probePath = Join-Path $root 'runner-identity.ps1'
$resultPath = Join-Path $root 'runner-task-result.txt'
$donePath = Join-Path $root 'runner-task-done.txt'
Write-Output 'RUNNER WHOAMI AND GROUPS'
& whoami.exe
& whoami.exe /groups
$ErrorActionPreference = 'Continue'
Write-Output 'RUNNER QUSER'
& quser.exe 2>&1 | ForEach-Object { Write-Output $_ }
Write-Output "quser exit=$LASTEXITCODE"
Write-Output 'RUNNER QUERY SESSION'
& query.exe session 2>&1 | ForEach-Object { Write-Output $_ }
Write-Output "query session exit=$LASTEXITCODE"
$ErrorActionPreference = 'Stop'
$probe = @'
$ErrorActionPreference = 'Stop'
$env:PSModulePath = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\Modules;$env:PSModulePath"
$root = __WORK__
$groups = @(whoami.exe /groups /fo csv | ConvertFrom-Csv)
$lines = [Collections.Generic.List[string]]::new()
$lines.Add("Task identity: $(whoami.exe)")
foreach ($group in $groups) { $lines.Add("Task group: $($group.'Group Name') | $($group.Attributes)") }
$medium = @($groups | Where-Object { $_.'Group Name' -eq 'Mandatory Label\Medium Mandatory Level' }).Count -gt 0
$administrators = @($groups | Where-Object { $_.'Group Name' -eq 'BUILTIN\Administrators' })
$adminStatus = if ($administrators.Count -eq 0) { 'absent' }
  elseif (@($administrators | Where-Object { $_.Attributes -match 'Group used for deny only' }).Count -eq $administrators.Count) { 'deny only' }
  elseif (@($administrators | Where-Object { $_.Attributes -match 'Enabled group' }).Count -gt 0) { 'enabled' }
  else { 'unconfirmed' }
$lines.Add("Task medium integrity: $medium")
$lines.Add("Task administrators group: $adminStatus")
[IO.File]::WriteAllLines((Join-Path $root 'runner-task-result.txt'), $lines)
[IO.File]::WriteAllText((Join-Path $root 'runner-task-done.txt'), 'done')
'@
[IO.File]::WriteAllText($probePath, $probe)
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}"' -f $probePath
$escapedArguments = [Security.SecurityElement]::Escape($arguments)
$xml = @"
<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
<RegistrationInfo><URI>\$task</URI></RegistrationInfo>
<Principals><Principal id="Author"><UserId>$sid</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
<Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><AllowHardTerminate>true</AllowHardTerminate><StartWhenAvailable>true</StartWhenAvailable><RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable><AllowStartOnDemand>true</AllowStartOnDemand><Enabled>true</Enabled><Hidden>false</Hidden><RunOnlyIfIdle>false</RunOnlyIfIdle><WakeToRun>false</WakeToRun><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><Priority>4</Priority><UseUnifiedSchedulingEngine>true</UseUnifiedSchedulingEngine><IdleSettings><Duration>PT10M</Duration><WaitTimeout>PT1H</WaitTimeout><StopOnIdleEnd>true</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings><RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure></Settings>
<Triggers><LogonTrigger><Enabled>true</Enabled><UserId>$sid</UserId></LogonTrigger></Triggers>
<Actions Context="Author"><Exec><Command>powershell.exe</Command><Arguments>$escapedArguments</Arguments></Exec></Actions>
</Task>
"@
$registered = $false
try {
  Register-ScheduledTask -TaskName $task -Xml $xml | Out-Null
  $registered = $true
  $current = Get-ScheduledTask -TaskName $task
  Write-Output "TASK principal logon=$($current.Principal.LogonType) runlevel=$($current.Principal.RunLevel)"
  Start-ScheduledTask -TaskName $task
  $clock = [Diagnostics.Stopwatch]::StartNew()
  while (!(Test-Path -LiteralPath $donePath) -and $clock.Elapsed.TotalSeconds -lt 60) { Start-Sleep -Seconds 1 }
  if (Test-Path -LiteralPath $donePath) {
    while ((Get-ScheduledTask -TaskName $task).State -eq 'Running' -and $clock.Elapsed.TotalSeconds -lt 80) { Start-Sleep -Seconds 1 }
    Write-Output 'TASK ran: yes'
    Get-Content -LiteralPath $resultPath
  } else { Write-Output 'TASK ran: not shown' }
  $current = Get-ScheduledTask -TaskName $task
  $info = Get-ScheduledTaskInfo -TaskName $task
  Write-Output "TASK state=$($current.State) last result=$($info.LastTaskResult)"
  if (!(Test-Path -LiteralPath $donePath)) { throw 'Task produced no identity file' }
} finally {
  if ($registered) { Unregister-ScheduledTask -TaskName $task -Confirm:$false }
}
`.replaceAll("__WORK__", quote(context.work));
  const probeScript = join(context.work, "runner-probe.ps1");
  await writeFile(probeScript, script);
  const result = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", probeScript], { signal: context.signal });
  console.log(result.output);
  if (result.code !== 0) throw new Error(`Runner probe exited ${result.code}`);
}

export const STAGE_BODIES: Record<DriverStage, (context: Context) => Promise<void>> = {
  fetch: async context => {
    if (context.state.machine.platform === "windows") { console.log("Windows runner task probe needs no published files"); return; }
    context.state.bootstrap = await fetchPublished("bootstrap", context.selected, context.work, followRedirects(fetch, context.signal));
    context.state.cli = await publishedCli(context.selected, context.work, (program, args) => run(program, args, { timeout: 120_000, signal: context.signal }), followRedirects(fetch, context.signal));
  },
  "installer-refusal": async context => {
    await hostedUserProbe(context);
  },
  install: async context => {
    ran("install.sh", await run("/bin/sh", ["install.sh", "--cli-only", "--ref", context.selected.build, "--downloads", context.selected.downloads], { cwd: bundle(context), signal: context.signal }));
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
  // Saved before the installer runs, so a step killed mid-install still leads to uninstall and its checks.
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

/** Only launchctl saying the domain is missing means there is none; any other failure is the probe's own. */
export async function probeGui(print: () => Promise<{ code: number; output: string }>): Promise<{ guiDomain?: boolean; guiError?: string }> {
  try {
    const printed = await print();
    if (printed.code === 0) return { guiDomain: true };
    if (missingLaunchdService({ exitCode: printed.code, stderr: printed.output }, true)) return { guiDomain: false };
    return { guiError: oneLine(`launchctl print exited ${printed.code}: ${printed.output.trim()}`) };
  } catch (error) { return { guiError: oneLine(error instanceof Error ? error.message : String(error)) }; }
}

async function main(platform: InstallPlatform, stages: string[]): Promise<void> {
  if (platform === "macos") { console.log(`macos ${stages.join(" ")}: skipped for Windows probe`); return; }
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
