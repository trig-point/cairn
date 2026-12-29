import assert from "node:assert/strict";
import test from "node:test";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { constants, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { CONNECTOR_SUPERVISOR_EXECUTABLES } from "@cairn/contract/config";
import { runWindowsServiceTool, withPowerShellScript } from "@cairn/host-service";
import { runInstallRunnerWatchdog, watchInstallRunners } from "../support/install-runner-watchdog.mts";
import { driverInputChecks, harnessChecks, machinesChoice, maintenance, preflight, roles } from "../support/install-preflight.mts";
import { parseWindowsReplicaInputs } from "../support/install-windows.mts";
import { parseWindowsMemberInputs } from "../support/install-windows-member.mts";
import { parseStageReceipt, readInstallBundle, reduceInstall, writeReceiptFile, type InstallMachine } from "../support/install-stage-receipts.mts";
import { windowsHarnessDirectory } from "../support/install-windows-attempt.mts";
import { WINDOWS_MAINTENANCE_ROWS, windowsMaintenance } from "../support/windows-guest-maintenance.mts";
import { fakeWindowsMachine } from "./support/windows-machine.fixture.mts";

void test("Windows maintenance waits for Defender in pause, stops automatic maintenance and Defender tasks, and restores the settings it changed", { skip: process.platform !== "win32" }, async () => {
  const script = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$storePath = 'HKLM:\SOFTWARE\Policies\Microsoft\WindowsStore'
$maintenancePath = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Schedule\Maintenance'
$backupPath = 'HKLM:\SOFTWARE\CairnInstallHarness'
$defenderPath = '\Microsoft\Windows\Windows Defender\'
$runId = '1-1'
function Test-Path($LiteralPath) { $script:keys.ContainsKey($LiteralPath) }
function Get-Item($LiteralPath) {
  [pscustomobject]@{ Values = $script:keys[$LiteralPath] } | Add-Member -MemberType ScriptMethod -Name GetValue -Value { $this.Values[$args[0]] } -PassThru
}
function New-Item($Path, [switch]$Force) { $script:keys[$Path] = @{} }
function New-ItemProperty($LiteralPath, $Name, $Value, $PropertyType, [switch]$Force) {
  if ($PropertyType -eq 'DWord') { $Value = [uint32]$Value }
  $script:keys[$LiteralPath][$Name] = $Value
}
function Remove-ItemProperty($LiteralPath, $Name) { $script:keys[$LiteralPath].Remove($Name) }
function Get-Service($Name) { @{ StartType = 'Disabled'; Status = 'Stopped' } }
function Set-Service { throw 'Unexpected service startup change' }
function Start-Service { throw 'Unexpected service start' }
function Stop-Service { throw 'Unexpected service stop' }
function sc.exe { throw 'Unexpected service configuration change' }
$script:tasks = @{}
$script:missingTasksFolder = $false
$script:failDisable = @{}
$script:taskCalls = [Collections.Generic.List[string]]::new()
function Get-ScheduledTask($TaskPath, $TaskName) {
  if ($TaskPath -cne $defenderPath) { throw "Unexpected task path: $TaskPath" }
  if ($script:missingTasksFolder) { throw 'No MSFT_ScheduledTask objects found with property TaskPath' }
  foreach ($name in $script:tasks.Keys) {
    if ($null -eq $TaskName -or $name -eq $TaskName) {
      [pscustomobject]@{ TaskPath = $defenderPath; TaskName = $name; Settings = [pscustomobject]@{ Enabled = $script:tasks[$name] } }
    }
  }
}
function Enable-ScheduledTask($InputObject) {
  if ($InputObject.TaskPath -cne $defenderPath) { throw "Unexpected task path: $($InputObject.TaskPath)" }
  $script:taskCalls.Add("enable:$($InputObject.TaskName)")
  $script:tasks[$InputObject.TaskName] = $true
}
function Disable-ScheduledTask($InputObject) {
  if ($InputObject.TaskPath -cne $defenderPath) { throw "Unexpected task path: $($InputObject.TaskPath)" }
  $script:taskCalls.Add("disable:$($InputObject.TaskName)")
  if ($script:failDisable.ContainsKey($InputObject.TaskName)) { throw $script:failDisable[$InputObject.TaskName] }
  $script:tasks[$InputObject.TaskName] = $false
}
function Get-MpPreference { $script:preferences }
$script:defender = @()
$script:read = 0
$script:sleeps = 0
function Get-MpComputerStatus {
  $state = if ($script:read -lt $script:defender.Count) { $script:defender[$script:read] } else { 'on' }
  $script:read++
  if ($state -eq 'throws') { throw 'Defender service is restarting' }
  @{ RealTimeProtectionEnabled = $state -eq 'on' }
}
function Start-Sleep { $script:sleeps++ }
function Set-MpPreference($DisableCatchupQuickScan, $DisableCatchupFullScan) {
  $script:preferences = @{ DisableCatchupQuickScan = $DisableCatchupQuickScan; DisableCatchupFullScan = $DisableCatchupFullScan }
}
$maintenance = [ScriptBlock]::Create(@'
${windowsMaintenance}
'@)
$results = foreach ($case in 'missing-key', 'missing-value', 'zero', 'legacy') {
  $script:keys = @{}
  $script:preferences = @{ DisableCatchupQuickScan = $false; DisableCatchupFullScan = $false }
  $script:missingTasksFolder = $false
  $script:failDisable = @{}
  $script:taskCalls = [Collections.Generic.List[string]]::new()
  $script:tasks = @{
    'Windows Defender Cache Maintenance' = $true
    'Windows Defender Cleanup' = $true
    'Windows Defender Cleanup [1]' = $true
    'Windows Defender Scheduled Scan' = $true
    'Windows Defender Verification' = $false
  }
  if ($case -ne 'missing-key') { $script:keys[$storePath] = @{}; $script:keys[$maintenancePath] = @{} }
  if ($case -eq 'zero') { $script:keys[$storePath]['AutoDownload'] = 0; $script:keys[$maintenancePath]['MaintenanceDisabled'] = 0 }
  $pauseRows = & $maintenance pause $runId
  $saved = $script:keys[$backupPath][$runId]
  $pausedValue = $script:keys[$storePath]['AutoDownload']
  $pausedMaintenance = $script:keys[$maintenancePath]['MaintenanceDisabled']
  $pausedTasks = @($script:tasks.Keys | Where-Object { $script:tasks[$_] } | Sort-Object)
  if ($case -eq 'legacy') {
    $snapshot = $saved | ConvertFrom-Json
    $snapshot.store = [pscustomobject]@{}
    $script:keys[$backupPath][$runId] = $snapshot | ConvertTo-Json -Compress
  }
  $restoreRows = & $maintenance restore $runId
  $restoredTasks = @($script:tasks.Keys | Where-Object { $script:tasks[$_] } | Sort-Object)
  @{ case = $case; savedStore = ($saved | ConvertFrom-Json).store; pausedValue = $pausedValue;
     savedMaintenance = ($saved | ConvertFrom-Json).maintenance; pausedMaintenance = $pausedMaintenance; restoredMaintenance = $script:keys[$maintenancePath]['MaintenanceDisabled'];
     savedTasks = @((($saved | ConvertFrom-Json).defenderTasks)); pausedTasks = $pausedTasks; restoredTasks = $restoredTasks;
     touchedVerification = @($script:taskCalls | Where-Object { $_ -like '*Verification' }).Count;
     rows = @(@($pauseRows -split "\r?\n").Count, @($restoreRows -split "\r?\n").Count);
     restoredValue = $script:keys[$storePath]['AutoDownload']; backupRemoved = !$script:keys[$backupPath].ContainsKey($runId);
     failures = @(@($pauseRows -split "\r?\n") + @($restoreRows -split "\r?\n") | Where-Object { $_ -like 'FAIL:*' }) }
}
$taskCases = foreach ($case in 'missing-folder', 'single-task', 'second-pause', 'missing-at-restore', 'disable-fails', 'backup-without-list') {
  $script:keys = @{}
  $script:preferences = @{ DisableCatchupQuickScan = $false; DisableCatchupFullScan = $false }
  $script:missingTasksFolder = $case -eq 'missing-folder'
  $script:failDisable = if ($case -eq 'disable-fails') { @{ 'Windows Defender Cleanup' = 'Access denied' } } else { @{} }
  $script:taskCalls = [Collections.Generic.List[string]]::new()
  $script:tasks = switch ($case) {
    'missing-folder' { @{} }
    'single-task' { @{ 'Windows Defender Scheduled Scan' = $true } }
    'second-pause' { @{ 'Windows Defender Cache Maintenance' = $true; 'Windows Defender Cleanup' = $true; 'Windows Defender Verification' = $false } }
    'backup-without-list' { @{ 'Windows Defender Cache Maintenance' = $true } }
    default { @{ 'Windows Defender Cache Maintenance' = $true; 'Windows Defender Cleanup' = $true } }
  }
  if ($case -eq 'backup-without-list') {
    $script:keys[$maintenancePath] = @{ MaintenanceDisabled = 0 }
    $script:keys[$backupPath] = @{
      $runId = (@{
        UsoSvc = @{ mode = 'Disabled'; status = 'Stopped' }
        wuauserv = @{ mode = 'Disabled'; status = 'Stopped' }
        store = $null
        quick = $false
        full = $false
      } | ConvertTo-Json -Compress)
    }
  }
  $pauseRows = & $maintenance pause $runId
  if ($case -eq 'second-pause') { $pauseRows = & $maintenance pause $runId }
  $pausedEnabled = @($script:tasks.Keys | Where-Object { $script:tasks[$_] } | Sort-Object)
  if ($case -eq 'missing-at-restore') {
    $script:tasks.Remove('Windows Defender Cleanup')
    $script:tasks['Windows Defender Extra'] = $true
  }
  $restoreRows = & $maintenance restore $runId
  $restoredEnabled = @($script:tasks.Keys | Where-Object { $script:tasks[$_] } | Sort-Object)
  @{ case = $case; pausedEnabled = $pausedEnabled; restoredEnabled = $restoredEnabled;
     taskRowPause = (@($pauseRows -split "\r?\n" | Where-Object { $_ -like '*Defender scheduled tasks*' }) -join '; ');
     taskRowRestore = (@($restoreRows -split "\r?\n" | Where-Object { $_ -like '*Defender scheduled tasks*' }) -join '; ');
     rows = @(@($pauseRows -split "\r?\n").Count, @($restoreRows -split "\r?\n").Count);
     pauseFailures = @($pauseRows -split "\r?\n" | Where-Object { $_ -like 'FAIL:*' });
     restoreFailures = @($restoreRows -split "\r?\n" | Where-Object { $_ -like 'FAIL:*' });
     maintenanceValue = if ($script:keys.ContainsKey($maintenancePath)) { $script:keys[$maintenancePath]['MaintenanceDisabled'] } else { $null };
     taskCallCount = $script:taskCalls.Count;
     backupRemoved = !$script:keys[$backupPath].ContainsKey($runId) }
}
$waits = foreach ($case in @{ name = 'late'; reads = 'off', 'throws' }, @{ name = 'gap-before-last-read'; reads = 'on', 'off', 'off' }, @{ name = 'never'; reads = @('off') * 100 }) {
  $script:keys = @{}
  $script:missingTasksFolder = $false
  $script:failDisable = @{}
  $script:tasks = @{}
  $script:defender = @($case.reads)
  $script:read = 0
  $script:sleeps = 0
  try { $outcome = @((& $maintenance pause $runId) -split "\r?\n" | Where-Object { $_ -like 'FAIL:*' }) -join '; ' }
  catch { $outcome = $_.Exception.Message }
  @{ case = $case.name; outcome = $outcome; sleeps = $script:sleeps; saved = $script:keys.ContainsKey($backupPath) }
}
@{ version = $PSVersionTable.PSVersion.ToString(); cases = @($results); taskCases = @($taskCases); waits = @($waits) } | ConvertTo-Json -Compress -Depth 5
`;
  const result = await withPowerShellScript(script, args => runWindowsServiceTool(CONNECTOR_SUPERVISOR_EXECUTABLES.windowsTask, args));
  assert.equal(result.exitCode, 0, result.stderr);
  const report = JSON.parse(result.stdout) as { version: string; cases: unknown[]; taskCases: unknown[]; waits: unknown[] };
  assert.match(report.version, /^5\.1\./u);
  const expectedEnabledTasks = [
    "Windows Defender Cache Maintenance",
    "Windows Defender Cleanup",
    "Windows Defender Cleanup [1]",
    "Windows Defender Scheduled Scan",
  ];
  assert.deepEqual(report.cases, ["missing-key", "missing-value", "zero", "legacy"].map(name => ({
    case: name, savedStore: name === "zero" ? 0 : null, pausedValue: 2, restoredValue: name === "zero" ? 0 : null,
    savedMaintenance: name === "zero" ? 0 : null, pausedMaintenance: 1, restoredMaintenance: name === "zero" ? 0 : null,
    savedTasks: expectedEnabledTasks, pausedTasks: [], restoredTasks: expectedEnabledTasks, touchedVerification: 0,
    rows: [WINDOWS_MAINTENANCE_ROWS, WINDOWS_MAINTENANCE_ROWS], backupRemoved: true, failures: [],
  })));
  assert.deepEqual(report.taskCases, [
    {
      case: "missing-folder", pausedEnabled: [], restoredEnabled: [],
      taskRowPause: "OK: Defender scheduled tasks enabled (0 found) expected [], read []",
      taskRowRestore: "OK: Defender scheduled tasks enabled (0 found) expected [], read []",
      rows: [WINDOWS_MAINTENANCE_ROWS, WINDOWS_MAINTENANCE_ROWS], pauseFailures: [], restoreFailures: [],
      maintenanceValue: null, taskCallCount: 0, backupRemoved: true,
    },
    {
      case: "single-task", pausedEnabled: [], restoredEnabled: ["Windows Defender Scheduled Scan"],
      taskRowPause: "OK: Defender scheduled tasks enabled (1 found) expected [], read []",
      taskRowRestore: "OK: Defender scheduled tasks enabled (1 found) expected [Windows Defender Scheduled Scan], read [Windows Defender Scheduled Scan]",
      rows: [WINDOWS_MAINTENANCE_ROWS, WINDOWS_MAINTENANCE_ROWS], pauseFailures: [], restoreFailures: [],
      maintenanceValue: null, taskCallCount: 2, backupRemoved: true,
    },
    {
      case: "second-pause", pausedEnabled: [], restoredEnabled: ["Windows Defender Cache Maintenance", "Windows Defender Cleanup"],
      taskRowPause: "OK: Defender scheduled tasks enabled (3 found) expected [], read []",
      taskRowRestore: "OK: Defender scheduled tasks enabled (3 found) expected [Windows Defender Cache Maintenance, Windows Defender Cleanup], read [Windows Defender Cache Maintenance, Windows Defender Cleanup]",
      rows: [WINDOWS_MAINTENANCE_ROWS, WINDOWS_MAINTENANCE_ROWS], pauseFailures: [], restoreFailures: [],
      maintenanceValue: null, taskCallCount: 4, backupRemoved: true,
    },
    {
      case: "missing-at-restore", pausedEnabled: [], restoredEnabled: ["Windows Defender Cache Maintenance", "Windows Defender Extra"],
      taskRowPause: "OK: Defender scheduled tasks enabled (2 found) expected [], read []",
      taskRowRestore: "FAIL: Defender scheduled tasks enabled (2 found) expected [Windows Defender Cache Maintenance, Windows Defender Cleanup], read [Windows Defender Cache Maintenance] (missing: Windows Defender Cleanup)",
      rows: [WINDOWS_MAINTENANCE_ROWS, WINDOWS_MAINTENANCE_ROWS], pauseFailures: [],
      restoreFailures: ["FAIL: Defender scheduled tasks enabled (2 found) expected [Windows Defender Cache Maintenance, Windows Defender Cleanup], read [Windows Defender Cache Maintenance] (missing: Windows Defender Cleanup)"],
      maintenanceValue: null, taskCallCount: 3, backupRemoved: false,
    },
    {
      case: "disable-fails", pausedEnabled: ["Windows Defender Cleanup"], restoredEnabled: ["Windows Defender Cache Maintenance", "Windows Defender Cleanup"],
      taskRowPause: "FAIL: Defender scheduled tasks enabled (2 found) expected [], read [Windows Defender Cleanup] (Windows Defender Cleanup: Access denied)",
      taskRowRestore: "OK: Defender scheduled tasks enabled (2 found) expected [Windows Defender Cache Maintenance, Windows Defender Cleanup], read [Windows Defender Cache Maintenance, Windows Defender Cleanup]",
      rows: [WINDOWS_MAINTENANCE_ROWS, WINDOWS_MAINTENANCE_ROWS],
      pauseFailures: ["FAIL: Defender scheduled tasks enabled (2 found) expected [], read [Windows Defender Cleanup] (Windows Defender Cleanup: Access denied)"],
      restoreFailures: [], maintenanceValue: null, taskCallCount: 3, backupRemoved: true,
    },
    {
      case: "backup-without-list", pausedEnabled: ["Windows Defender Cache Maintenance"], restoredEnabled: ["Windows Defender Cache Maintenance"],
      taskRowPause: "FAIL: Defender scheduled tasks: the saved settings have no defenderTasks",
      taskRowRestore: "FAIL: Defender scheduled tasks: the saved settings have no defenderTasks",
      rows: [WINDOWS_MAINTENANCE_ROWS, WINDOWS_MAINTENANCE_ROWS],
      pauseFailures: [
        "FAIL: Automatic maintenance disabled: the saved settings have no maintenance",
        "FAIL: Defender scheduled tasks: the saved settings have no defenderTasks",
      ],
      restoreFailures: [
        "FAIL: Automatic maintenance disabled: the saved settings have no maintenance",
        "FAIL: Defender scheduled tasks: the saved settings have no defenderTasks",
      ],
      maintenanceValue: 0, taskCallCount: 0, backupRemoved: false,
    },
  ]);
  assert.deepEqual(report.waits, [
    { case: "late", outcome: "", sleeps: 2, saved: true },
    { case: "gap-before-last-read", outcome: "", sleeps: 2, saved: true },
    { case: "never", outcome: "Defender real-time protection must be on before install (still off after 45 s)", sleeps: 45, saved: false },
  ]);
});

void test("Windows maintenance pauses every enabled Defender folder task inside the guest and checks every readback row", async context => {
  const directory = await mkdtemp(join(tmpdir(), "windows-maintenance-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const summary = join(directory, "summary.md"), config = join(directory, "host.json");
  await writeFile(config, "{}");
  context.mock.property(process, "env", {
    ...process.env,
    GITHUB_STEP_SUMMARY: summary,
    GITHUB_RUN_ID: "42",
    GITHUB_RUN_ATTEMPT: "1",
    CAIRN_WINDOWS_GUEST_CONFIG: config,
    CAIRN_WINDOWS_GUEST_CHECKPOINT: "clean",
  });

  const okRows = Array.from({ length: WINDOWS_MAINTENANCE_ROWS }, (_, index) => `OK: row-${index + 1}`);
  let guestValue = okRows.join("\n");
  let facts = { state: "Running", checkpoints: ["clean"], disk: "C:\\vm\\guest.avhdx", baseDisk: "C:\\vm\\guest.vhdx" };
  const tool: Parameters<typeof maintenance>[0] = {
    parseGuestConfig: () => ({ vm: "guest", secrets: "secrets", store: "store", runnerDir: "runner" }),
    windowsOps: () => ({
      facts: () => Promise.resolve(facts),
      guest: (_vm, _secrets, block) => {
        assert.equal(block, windowsMaintenance);
        return Promise.resolve({ value: guestValue });
      },
    }),
  };

  await writeFile(summary, "");
  assert.equal(await maintenance(tool, "host", "pause"), 0);
  guestValue = [...okRows.slice(0, -1), "FAIL: Defender scheduled tasks enabled (2 found) expected [], read [Windows Defender Cleanup] (Windows Defender Cleanup: Access denied)"].join("\n");
  await writeFile(summary, "");
  assert.equal(await maintenance(tool, "host", "pause"), 1);
  assert.match(await readFile(summary, "utf8"), /Windows Defender Cleanup: Access denied/u);
  guestValue = okRows.slice(0, -1).join("\n");
  await assert.rejects(maintenance(tool, "host", "pause"), /Incomplete Windows maintenance readback/u);
  guestValue = "OK: no maintenance settings were saved for this run";
  assert.equal(await maintenance(tool, "host", "restore"), 0);
  facts = { ...facts, disk: facts.baseDisk };
  await assert.rejects(maintenance(tool, "host", "pause"), /checkpoint child disk/u);
  facts = { ...facts, disk: "C:\\vm\\guest.avhdx", state: "Off" };
  await assert.rejects(maintenance(tool, "host", "pause"), /checkpoint child disk/u);
  assert.equal(await maintenance(tool, "host", "restore"), 0);
});

void test("Windows preflight leaves Claude sign-in to the save stage after stand-in setup", async context => {
  const { directory, run } = await fakeWindowsMachine(context);
  const machine: InstallMachine = { platform: "windows", build: "a".repeat(40), run: "1", attempt: "1", image: "ami-123", instance: "i-456" };
  const image = { id: machine.image, defender: { realTimeProtectionEnabled: true, definitionsVersion: "1.451.1.0" } };
  const oppositeImage = JSON.stringify({ ...image, defender: { realTimeProtectionEnabled: false } });
  const receiptEnv = { CAIRN_WINDOWS_RECEIPT_MACHINE: JSON.stringify(machine), CAIRN_INSTALL_BUILD: machine.build, CAIRN_WINDOWS_IMAGE_RECORD: JSON.stringify(image) };
  const receiptFolder = join(directory, "cairn-install-stage-receipts-1-1");
  await mkdir(join(directory, ".local/bin"), { recursive: true });
  await writeFile(join(directory, ".local/bin/claude.exe"), "old");
  assert.equal(run("receipt-selection", receiptEnv).status, 0);
  for (const [desktop, errorCode, edition = "3"] of [
    ["background", "WINDOWS_DESKTOP_SESSION_ZERO"], ["other", "WINDOWS_DESKTOP_WRONG_OWNER"],
    ["missing", "WINDOWS_DESKTOP_NO_SHELL"], ["query", "WINDOWS_DESKTOP_QUERY_FAILED"],
    ["background", "WINDOWS_DESKTOP_SESSION_ZERO", "0xB"], ["background", "WINDOWS_DESKTOP_SESSION_ZERO", "011"],
  ] as const) {
    const summary = join(directory, "summary"), output = join(directory, "output");
    await writeFile(summary, "");
    await writeFile(output, "");
    assert.equal(run("preflight", { ...receiptEnv, FIXTURE_DESKTOP: desktop, FIXTURE_EDITION: edition }).status, 0);
    const bundle = await readInstallBundle(receiptFolder, machine);
    assert.deepEqual(bundle?.receipts.find(receipt => receipt?.stage === "machine-ready"),
      { ...machine, stage: "machine-ready", outcome: "blocked", check: "desktop-session", errorCode }, desktop);
    assert.deepEqual(reduceInstall(machine, bundle ? [bundle] : [], false), { platform: "windows", stage: "machine-ready", check: "desktop-session", outcome: "not tested" });
    assert.equal(await readFile(summary, "utf8"), `Windows host: not tested (desktop-session, ${errorCode})\n`, desktop);
    assert.equal(await readFile(output, "utf8"), edition === "3" ? "windows-edition=1-1:3\nnot_tested=true\n" : "not_tested=true\n", edition);
  }
  const securityReceipt = { ...machine, stage: "machine-ready", outcome: "blocked", check: "security-state" };
  for (const invalid of [{ errorCode: "WINDOWS_DESKTOP_QUERY_FAILED" }, { errorCode: "fixture-query-error" },
    { errorCode: "DEFENDER_STATE_UNREADABLE", platform: "macos" }, { errorCode: "DEFENDER_STATE_UNREADABLE", check: "desktop-session" }]) {
    assert.equal(parseStageReceipt({ ...securityReceipt, ...invalid }), undefined);
  }
  for (const [overrides, errorCode, rebuild = "image needs rebuild\n"] of [
    [{ CAIRN_WINDOWS_IMAGE_RECORD: "" }, "DEFENDER_BASELINE_MISSING", ""],
    [{ CAIRN_WINDOWS_IMAGE_RECORD: JSON.stringify({ ...image, id: "different-image" }) }, "DEFENDER_BASELINE_MISSING", ""],
    [{ FIXTURE_DEFENDER: "fixture-query-error" }, "DEFENDER_STATE_UNREADABLE"],
    [{ FIXTURE_DEFENDER: "{}" }, "DEFENDER_STATE_UNREADABLE"],
    [{ FIXTURE_DEFENDER: '{"RealTimeProtectionEnabled":true,"AntivirusSignatureVersion":"1.451.2.0 trailing text"}' }, "DEFENDER_STATE_UNREADABLE"],
    [{ FIXTURE_DEFENDER: JSON.stringify({ RealTimeProtectionEnabled: false, AntivirusSignatureVersion: "1.451.2.0" }) }, "DEFENDER_PROTECTION_DRIFT"],
    [{ CAIRN_WINDOWS_RECEIPT_MACHINE: "", CAIRN_WINDOWS_IMAGE_RECORD: oppositeImage }, "DEFENDER_BASELINE_MISSING", ""],
    [{ CAIRN_WINDOWS_RECEIPT_MACHINE: "", CAIRN_WINDOWS_READINESS_MACHINE: JSON.stringify(machine), CAIRN_WINDOWS_IMAGE_RECORD: oppositeImage }, "DEFENDER_PROTECTION_DRIFT"],
    [{ CAIRN_WINDOWS_RECEIPT_MACHINE: "", CAIRN_WINDOWS_IMAGE_RECORD: "", CAIRN_PRODUCT_PAIR: "windows-host", FIXTURE_DEFENDER: "fixture-query-error" }, "DEFENDER_STATE_UNREADABLE"],
  ] satisfies [Record<string, string>, string, string?][]) {
    await writeFile(join(directory, "summary"), "");
    await rm(join(receiptFolder, "machine-ready.json"), { force: true });
    assert.equal(run("preflight", { ...receiptEnv, ...overrides }).status, 1, errorCode);
    const note = overrides.CAIRN_PRODUCT_PAIR ? errorCode : `Windows host: not tested (security-state, ${errorCode})`;
    assert.equal(await readFile(join(directory, "summary"), "utf8"), `${rebuild}${note}\n`);
    const bundle = await readInstallBundle(receiptFolder, machine);
    const publishes = overrides.CAIRN_WINDOWS_RECEIPT_MACHINE !== "";
    assert.deepEqual(bundle?.receipts.find(receipt => receipt?.stage === "machine-ready"), publishes ? { ...securityReceipt, errorCode } : undefined);
    if (publishes) assert.deepEqual(reduceInstall(machine, bundle ? [bundle] : [], false), { platform: "windows", stage: "machine-ready", check: "security-state", outcome: "not tested" });
  }
  const homeMachine: InstallMachine = { ...machine, image: "home-hyperv:clean-fixture", instance: "host/guest" };
  const homeEnv = { CAIRN_WINDOWS_RECEIPT_MACHINE: JSON.stringify(homeMachine), CAIRN_INSTALL_BUILD: homeMachine.build, CAIRN_WINDOWS_IMAGE_RECORD: "" };
  await context.test("Home Hyper-V selects the restored guest and records readiness with no AWS image record", async () => {
    const resetEnv = { CAIRN_INSTALL_BUILD: homeMachine.build, CAIRN_WINDOWS_GUEST_CHECKPOINT: "clean-fixture",
      CAIRN_WINDOWS_GUEST_INSTANCE: "host/guest", CAIRN_WINDOWS_GUEST_RESET_ATTEMPT: "1-1" };
    const homeTemp = join(directory, "home-selection");
    const location = { RUNNER_TEMP: homeTemp };
    const selected = run("receipt-selection", { ...resetEnv, ...location });
    assert.equal(selected.status, 0, selected.stderr);
    const homeFolder = join(homeTemp, "cairn-install-stage-receipts-1-1");
    assert.deepEqual(JSON.parse(await readFile(join(homeFolder, "machine.json"), "utf8")), homeMachine);
    const output = (await readFile(join(directory, "output"), "utf8")).split("\n").findLast(line => line.startsWith("machine="));
    assert.deepEqual(JSON.parse(output!.slice("machine=".length)), homeMachine);
    const ready = run("preflight", { ...homeEnv, ...location, CAIRN_WINDOWS_RECEIPT_MACHINE: output!.slice("machine=".length) });
    assert.equal(ready.status, 0, ready.stderr);
    assert.deepEqual((await readInstallBundle(homeFolder, homeMachine))?.receipts.find(receipt => receipt?.stage === "machine-ready"),
      { ...homeMachine, stage: "machine-ready", outcome: "passed" });
    assert.match(await readFile(join(homeTemp, "cairn-evidence-staging-1-1", "defender.txt"), "utf8"), /Real-time protection: true/u);
    const stale = run("receipt-selection", { ...resetEnv, ...location, GITHUB_RUN_ATTEMPT: "2" });
    assert.equal(stale.status, 1, "a successful reset from attempt 1 cannot select the guest in attempt 2");
    assert.match(stale.stderr, /WINDOWS_RECEIPT_IDENTITY/u);
    await assert.rejects(readFile(join(homeTemp, "cairn-install-stage-receipts-1-2", "machine.json")), { code: "ENOENT" });
    const fresh = run("receipt-selection", { ...resetEnv, ...location, GITHUB_RUN_ATTEMPT: "2", CAIRN_WINDOWS_GUEST_RESET_ATTEMPT: "1-2" });
    assert.equal(fresh.status, 0, fresh.stderr);
    assert.deepEqual(JSON.parse(await readFile(join(homeTemp, "cairn-install-stage-receipts-1-2", "machine.json"), "utf8")),
      { ...homeMachine, attempt: "2" });
    const unreadable = run("preflight", { ...homeEnv, ...location, FIXTURE_DEFENDER: "{}" });
    assert.equal(unreadable.status, 1);
    assert.deepEqual((await readInstallBundle(homeFolder, homeMachine))?.receipts.find(receipt => receipt?.stage === "machine-ready"),
      { ...homeMachine, stage: "machine-ready", outcome: "blocked", check: "security-state", errorCode: "DEFENDER_STATE_UNREADABLE" });
    for (const invalid of ["{", ...[
      { platform: "macos" }, { run: "2" }, { attempt: "2" }, { build: "b".repeat(40) }, { run: "" },
      { image: "home-hyperv:" }, { instance: "" }, { instance: "guest" }, { instance: "host/guest/extra" },
      { instance: "i-456" }, { image: "ami-123" },
    ].map(change => JSON.stringify({ ...homeMachine, ...change }))]) {
      const rejected = run("receipt-selection", { ...resetEnv, ...location, CAIRN_WINDOWS_RECEIPT_MACHINE: invalid });
      assert.equal(rejected.status, 1, invalid);
      assert.match(rejected.stderr, /WINDOWS_RECEIPT_IDENTITY/u);
    }
    for (const missing of [{ CAIRN_WINDOWS_GUEST_INSTANCE: "" }, { CAIRN_WINDOWS_GUEST_CHECKPOINT: "" }, { CAIRN_WINDOWS_GUEST_RESET_ATTEMPT: "" }]) {
      const rejected = run("receipt-selection", { ...resetEnv, ...location, ...missing });
      assert.equal(rejected.status, 1);
      assert.match(rejected.stderr, /WINDOWS_RECEIPT_IDENTITY/u);
    }
  });
  const printed: string[] = [];
  for (const stage of ["preflight", "inventory", "save"]) {
    const result = run(stage, { ...receiptEnv, GH_TOKEN: "fixture", MADE_UP_SECRET: "fixture" });
    printed.push(result.stdout);
    assert.equal(result.status, 0, `${stage}: ${result.stderr}`);
  }
  const [preflight, inventory, save] = printed as [string, string, string];
  assert.match(save, /Claude status after stand-in: true/u);
  assert.doesNotMatch(preflight + inventory, /Claude status after stand-in/u);
  assert.match(inventory, /Claude Code install after stand-in: false, old copy there: false, the run's own names: 0, Windows' names: true\nClaude Code in a new shell: \S+claude\.exe, 2\.1\.340/u);
  assert.deepEqual(JSON.parse(await readFile(join(receiptFolder, "machine-ready.json"), "utf8")), { ...machine, stage: "machine-ready", outcome: "passed" });
  assert.match(await readFile(join(directory, "cairn-evidence-staging-1-1", "defender.txt"), "utf8"), /1\.451\.2\.0/u);
  const wrongAttempt = run("uninstall", { GITHUB_RUN_ATTEMPT: "2", CAIRN_WINDOWS_INSTALL_ATTEMPT: "1" });
  assert.equal(wrongAttempt.status, 1);
  assert.match(wrongAttempt.stderr, /teardown belongs to an earlier attempt/u);
  const signedOut = run("save", { FIXTURE_SIGNED_OUT: "1" });
  assert.equal(signedOut.status, 1);
  assert.match(signedOut.stderr, /harness blocked: Windows save: Claude sign-in unconfirmed; saved credentials kept/u);

  await context.test("Windows uninstall records confirmation and all three check outcomes even when cleanup fails", async () => {
    const harness = windowsHarnessDirectory(directory, "1-1");
    const statePath = join(harness, "state.json");
    const state = JSON.parse(await readFile(statePath, "utf8")) as { planted: { files: { path: string }[] }; started: boolean };
    await writeFile(statePath, JSON.stringify({ ...state, started: true }));
    const bin = join(directory, "Cairn", "bin");
    const stages = ["product-uninstall", "nothing-running", "keys-removed", "owned-files-unchanged"] as const;
    for (const [scenario, expected, checkError] of [
      ["clean-teardown", ["passed", "passed", "passed", "passed"], undefined],
      ["remaining-service", ["passed", "failed", "passed", "passed"], /^nothing-running: Cairn Windows service still present: cairn-fixture$/mu],
      ["failed-teardown", ["failed", "failed", "failed", "failed"], /nothing-running: .*; keys-removed: .*; owned-files-unchanged: /u],
    ] as const) {
      const cleanupTemp = join(directory, scenario);
      const cleanupEnv = { ...homeEnv, RUNNER_TEMP: cleanupTemp, CAIRN_WINDOWS_INSTALL_ATTEMPT: "1" };
      await mkdir(bin, { recursive: true });
      await writeFile(join(bin, "cairn.cmd"), "fixture launcher");
      const productFailed = expected[0] === "failed";
      const removed = run("uninstall", { ...cleanupEnv, FIXTURE_UNINSTALL_FAILED: productFailed ? "1" : "" });
      assert.equal(removed.status, Number(productFailed), removed.stderr);
      if (productFailed) assert.match(removed.stderr, /Uninstall did not confirm completion/u);
      await rm(bin, { recursive: true });
      if (scenario === "failed-teardown") {
        await writeFile(state.planted.files[0]!.path, "modified by fixture");
        const keyFolder = join(directory, ".config", "aidb-corpus");
        await mkdir(keyFolder, { recursive: true });
        await writeFile(join(keyFolder, "id_ed25519"), "fixture key");
      }
      const checked = run("verify", { ...cleanupEnv, FIXTURE_RUNNING: checkError ? "1" : "" });
      assert.equal(checked.status, Number(Boolean(checkError)), checked.stderr);
      if (checkError) assert.match(checked.stderr, checkError);
      const cleanupFolder = join(cleanupTemp, "cairn-install-stage-receipts-1-1");
      assert.deepEqual((await readdir(cleanupFolder)).sort(), stages.map(stage => `${stage}.json`).sort());
      for (const [index, stage] of stages.entries()) assert.deepEqual(JSON.parse(await readFile(join(cleanupFolder, `${stage}.json`), "utf8")),
        { ...homeMachine, stage, outcome: expected[index] });
      await rm(join(harness, "uninstall-1-1.log"));
    }
  });

  await context.test("Windows result CLI reads all eight receipts from a flat merged artifact directory", async () => {
    const reducer = fileURLToPath(new URL("../../../ci/install-stage-result.mts", import.meta.url));
    const installFolder = join(directory, "home-selection", "cairn-install-stage-receipts-1-1");
    await writeReceiptFile(installFolder, "machine-ready.json", { ...homeMachine, stage: "machine-ready", outcome: "passed" });
    for (const stage of ["install", "setup", "health"] as const) await writeReceiptFile(installFolder, `${stage}.json`, { ...homeMachine, stage, outcome: "passed" });
    for (const [scenario, outcome, stage] of [
      ["clean-teardown", "passed", undefined], ["missing-receipt", "not tested", "keys-removed"],
      ["remaining-service", "failed", "nothing-running"], ["failed-teardown", "failed", "product-uninstall"],
    ] as const) {
      const merged = await mkdtemp(join(directory, "merged-"));
      const cleanupFolder = join(directory, scenario === "missing-receipt" ? "clean-teardown" : scenario, "cairn-install-stage-receipts-1-1");
      for (const folder of [installFolder, cleanupFolder]) {
        for (const file of await readdir(folder)) await copyFile(join(folder, file), join(merged, file), constants.COPYFILE_EXCL);
      }
      if (scenario === "missing-receipt") await rm(join(merged, "keys-removed.json"));
      const bundle = await readInstallBundle(merged, homeMachine);
      assert.equal(bundle?.receipts.filter(Boolean).length, scenario === "missing-receipt" ? 7 : 8);
      const resultPath = join(merged, "result.json");
      const result = spawnSync(process.execPath, [reducer, merged, resultPath], { encoding: "utf8", windowsHide: true,
        env: { GITHUB_RUN_ID: "1", GITHUB_RUN_ATTEMPT: "1", INSTALL_PLATFORM: "windows", INSTALL_BUILD: homeMachine.build,
          INSTALL_MACHINE: JSON.stringify(homeMachine), INSTALL_COMPLETED: "1-1", INSTALL_JOB_RESULT: "success", INSTALL_RECEIPT_DOWNLOAD: "success",
          GITHUB_OUTPUT: join(merged, "output"), GITHUB_STEP_SUMMARY: join(merged, "summary") } });
      assert.ifError(result.error);
      assert.equal(result.status, outcome === "passed" ? 0 : 1, result.stderr);
      assert.match(result.stdout, new RegExp(`${outcome}${stage ? ` \\(${stage}\\)` : ""}\\n`, "u"));
      assert.deepEqual(JSON.parse(await readFile(resultPath, "utf8")), { run: "1", attempt: "1", build: homeMachine.build, harness: "", platform: "windows",
        outcome, ...(stage ? { stage } : {}), edition: "edition unavailable" });
    }
  });
});

void test("preflight reports every driver field together and derives member nodeId from the workflow", () => {
  const identity = { account: "GUEST\\tester", computer: "guest-member", session: 1, runnerId: 123, accountSid: "S-1-5-21-100-1001" };
  const host = { ...identity, answersFile: "C:\\input\\answers.json", cloudflareTokenFile: "C:\\input\\token", browserOrigin: "https://localhost" };
  const member = { ...identity, machineName: "guest-member", agents: ["codex"], nodeId: "stale-value" };
  assert.deepEqual(parseWindowsReplicaInputs(host), host);
  assert.equal(parseWindowsMemberInputs(member, "guest-member").nodeId, "guest-member");
  assert.equal(parseWindowsMemberInputs({ ...member, nodeId: undefined }, "guest-member").nodeId, "guest-member");
  const corrected = { ...member, computer: "cairn-w-member", machineName: "cairn-w-member" };
  assert.equal(parseWindowsMemberInputs(corrected, "cairn-w-member").nodeId, "cairn-w-member");
  const windowsInventory = { ...corrected, computer: "CAIRN-W-MEMBER" };
  assert.equal(parseWindowsMemberInputs(windowsInventory, "cairn-w-member").nodeId, "cairn-w-member");
  assert.throws(() => parseWindowsMemberInputs({ ...windowsInventory, machineName: "CAIRN-W-MEMBER" }, "CAIRN-W-MEMBER"),
    /The host will show this member as cairn-w-member, not its node ID CAIRN-W-MEMBER/u);
  assert.throws(() => parseWindowsMemberInputs({ ...corrected, machineName: "CAIRN-W-MEMBER" }, "cairn-w-member"), /machineName must match CAIRN_MEMBER_MACHINE/u);
  assert.throws(() => parseWindowsMemberInputs({ ...corrected, machineName: "CAIRN-W-MEMBER" }, "CAIRN-W-MEMBER"),
    /The host will show this member as cairn-w-member, not its node ID CAIRN-W-MEMBER/u);
  const invalidHost = { answersFile: "relative", cloudflareTokenFile: "relative", browserOrigin: "bad-url" };
  const problems: string[] = [];
  parseWindowsReplicaInputs(invalidHost, problems);
  parseWindowsMemberInputs({ agents: ["claude"] }, "", problems);
  for (const field of ["answersFile", "cloudflareTokenFile", "account", "computer", "runnerId", "session", "accountSid", "browser origin"]) {
    assert.ok(problems.some(problem => problem.includes(`Windows replica ${field}`)), field);
  }
  for (const field of ["account", "computer", "session", "runnerId", "accountSid", "machineName", "nodeId", "agents"]) {
    assert.ok(problems.some(problem => problem.includes(`Windows member ${field}`)), field);
  }
  for (const malformed of [null, [], "", undefined]) {
    assert.throws(() => parseWindowsReplicaInputs(malformed));
    assert.throws(() => parseWindowsMemberInputs(malformed, "guest-member"));
  }
});

void test("preflight aggregates failed checks, blocks install, and all-pass continues", async () => {
  const driver = new URL("../support/install-windows.mts", import.meta.url);
  const source = ts.createSourceFile(driver.pathname, readFileSync(driver, "utf8"), ts.ScriptTarget.Latest);
  const preflightFunction = source.statements.filter(ts.isFunctionDeclaration)
    .find(statement => statement.name?.text === "windowsPreflight");
  assert.ok(preflightFunction?.body, "Expected a windowsPreflight body");

  function checkForSignInCall(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      let callee: ts.Expression = node.expression;
      while (ts.isParenthesizedExpression(callee) || ts.isNonNullExpression(callee) ||
        ts.isAsExpression(callee) || ts.isTypeAssertionExpression(callee) || ts.isSatisfiesExpression(callee)) {
        callee = callee.expression;
      }
      if (ts.isIdentifier(callee)) {
        assert.notEqual(callee.text, "requireWindowsClaudeSignIn", "windowsPreflight must leave Claude sign-in to later stages");
      }
    }
    ts.forEachChild(node, checkForSignInCall);
  }
  checkForSignInCall(preflightFunction.body);

  const names = ["host inputs", "member inputs", "host checkpoint", "member checkpoint", "host memory", "Cloudflare token", "saved sign-ins"];
  for (const failed of names) {
    const failures = await harnessChecks(names.map(name => ({ name, run: () => name === failed ? Promise.reject(new Error("rejected")) : Promise.resolve() })));
    assert.deepEqual(failures, [`harness blocked: ${failed}: rejected`]);
  }
  assert.deepEqual(await harnessChecks(names.map(name => ({ name, run: () => Promise.reject(new AggregateError(["first", "second"])) }))),
    names.flatMap(name => [`harness blocked: ${name}: first`, `harness blocked: ${name}: second`]));
  assert.deepEqual(await harnessChecks(names.map(name => ({ name, run: async () => {} }))), []);
});

void test("the harness preflight needs no saved GitHub login, and still needs every other saved file", async context => {
  const directory = await mkdtemp(join(tmpdir(), "harness-login-")), summary = join(directory, "summary.md"), config = join(directory, "host.json");
  context.after(() => rm(directory, { recursive: true, force: true }));
  context.mock.property(process, "env", { ...process.env, GITHUB_STEP_SUMMARY: summary });
  await writeFile(config, "{}");
  for (const [saved, code] of [[["codex.json", "claude.json"], 0], [["codex.json"], 1]] as const) {
    const names = ["gh-hosts.yml", "codex.json", "claude.json"];
    await writeFile(summary, "");
    assert.equal(await preflight({
      CARRY_MAX_BYTES: 10, parseGuestConfig: () => ({ vm: "guest", store: "store", secrets: "secrets", runnerDir: "runner" }), windowsGate: () => [],
      fileStore: () => ({ list: () => names.map(name => ({ name, guest: name === "gh-hosts.yml" ? "C:\\input\\GitHub CLI\\hosts.yml" : `C:\\input\\${name}` })),
        read: name => (saved as readonly string[]).includes(name) ? Buffer.from("saved") : undefined }),
      windowsOps: () => ({ storeCheck: () => Promise.resolve({ ok: true }), facts: () => Promise.resolve({ memoryGib: 8, freeGib: 16 }) }),
    }, [{ name: "host", config, checkpoint: "clean" }]), code);
    const report = await readFile(summary, "utf8");
    assert.doesNotMatch(report, /gh-hosts/u);
    if (code) assert.match(report, /claude\.json: saved file missing/u);
  }
});

void test("fast host preflight checks declared saved files, checkpoints and memory without assuming input carry mappings", async context => {
  const directory = await mkdtemp(join(tmpdir(), "harness-preflight-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const summary = join(directory, "summary.md");
  context.mock.property(process, "env", { ...process.env, GITHUB_STEP_SUMMARY: summary, CAIRN_MEMBER_MACHINE: "guest-member" });
  let failed = "";
  const selected = ["host", "member"].map(name => ({ name, config: join(directory, `${name}.json`), checkpoint: `clean-${name}` }));
  for (const role of selected) await writeFile(role.config, JSON.stringify({ vm: role.name, store: role.name, secrets: "secrets", runnerDir: "runner" }));
  const tool: Parameters<typeof preflight>[0] = {
    CARRY_MAX_BYTES: 262144,
    parseGuestConfig: raw => raw as { vm: string; store: string; secrets: string; runnerDir: string },
    fileStore: () => ({ list: () => [{ name: "signin", guest: "C:\\input\\signin" }],
      read: () => failed === "saved sign-ins" ? undefined : failed === "empty sign-ins" ? Buffer.alloc(0) : failed === "large sign-ins" ? Buffer.alloc(262145) : Buffer.from("saved") }),
    windowsOps: () => ({ storeCheck: () => Promise.resolve({ ok: true }), facts: vm => Promise.resolve({ memoryGib: 8, freeGib: 16, vm }) }),
    windowsGate: (facts, _start, checkpoint) => failed === checkpoint ? ["restore checkpoint unavailable"] : failed === "host memory" ? ["memory unavailable"] : [],
  };
  const results: { check: string; code: number; reported: boolean }[] = [];
  const scenarios = ["clean-host", "clean-member", "host memory", "saved sign-ins", "empty sign-ins", "large sign-ins", ""];
  for (const check of scenarios) {
    failed = check;
    await writeFile(summary, "");
    const code = await preflight(tool, selected);
    const report = await readFile(summary, "utf8");
    results.push({ check, code, reported: check ? report.includes("harness blocked:") : report.includes("Harness preflight passed") });
  }
  assert.deepEqual(results, scenarios.map(check => ({ check, code: check ? 1 : 0, reported: true })));
  const hostInput = join(directory, "host-input.json"), memberInput = join(directory, "member-input.json"), macInput = join(directory, "mac-input.json");
  process.env.CAIRN_WINDOWS_REPLICA_INPUT = hostInput;
  process.env.CAIRN_WINDOWS_MEMBER_INPUT = memberInput;
  process.env.CAIRN_REPLICA_INPUT = macInput;
  process.env.CAIRN_MEMBER_MACHINE = "cairn-w-member";
  process.env.CAIRN_WINDOWS_GUEST_CONFIG = selected[0]!.config;
  process.env.CAIRN_WINDOWS_MEMBER_GUEST_CONFIG = selected[1]!.config;
  let missingMapping = false, missingCopy = false, writable = false;
  tool.fileStore = store => {
    const name = store === "host" ? "replica-input.json" : "member-input.json";
    const path = store === "host" ? hostInput : memberInput;
    return { list: () => missingMapping ? [] : [{ name, guest: path, writeBack: writable }], read: () => missingCopy ? undefined : readFileSync(path) };
  };
  const identity = { account: "GUEST\\tester", computer: "cairn-w-member", session: 1, runnerId: 123, accountSid: "S-1-5-21-100-1001" };
  await writeFile(hostInput, JSON.stringify({ ...identity, answersFile: "C:\\input\\answers.json", cloudflareTokenFile: "C:\\input\\token" }));
  await writeFile(memberInput, JSON.stringify({ ...identity, machineName: "cairn-w-member", agents: ["codex"] }));
  await writeFile(macInput, JSON.stringify({ answersFile: "/input/answers.json", spawnDirectory: "/input/spawn" }));
  delete process.env.NIGHTLY_M1_CLOUDFLARE_TOKEN_FILE;
  delete process.env.CAIRN_CLOUDFLARE_FILE;
  assert.deepEqual(await harnessChecks(driverInputChecks("macos", tool)), ["harness blocked: Mac inputs: missing Cloudflare token file in both the Mac input and the workflow"]);
  for (const name of ["NIGHTLY_M1_CLOUDFLARE_TOKEN_FILE", "CAIRN_CLOUDFLARE_FILE"]) {
    process.env[name] = join(directory, "token");
    assert.deepEqual(await harnessChecks(driverInputChecks("all", tool)), [], name);
    delete process.env[name];
  }
  process.env.NIGHTLY_M1_CLOUDFLARE_TOKEN_FILE = join(directory, "token");
  for (const failure of ["mapping", "host copy", "writable"]) {
    missingMapping = failure === "mapping"; missingCopy = failure === "host copy"; writable = failure === "writable";
    const blocked = await harnessChecks(driverInputChecks("windows", tool));
    assert.equal(blocked.length, 2);
    assert.ok(blocked.every(line => line.includes("harness blocked:") && line.includes(failure === "host copy" ? "host copy missing" : "carry mapping")));
  }
  missingMapping = false; missingCopy = false; writable = false;
  process.env.CAIRN_MEMBER_MACHINE = "CAIRN-W-MEMBER";
  await writeFile(memberInput, JSON.stringify({ ...identity, machineName: "CAIRN-W-MEMBER", agents: ["codex"] }));
  assert.deepEqual(await harnessChecks(driverInputChecks("all", tool)), ["harness blocked: member inputs: The host will show this member as cairn-w-member, not its node ID CAIRN-W-MEMBER"]);
  assert.deepEqual(await harnessChecks(driverInputChecks("windows-host", tool)), [], "a run without the member leg checks only the host inputs");
  Object.assign(process.env, { CAIRN_WINDOWS_GUEST_CHECKPOINT: "clean-host", CAIRN_WINDOWS_MEMBER_GUEST_CONFIG: "", CAIRN_WINDOWS_MEMBER_CHECKPOINT: "" });
  assert.deepEqual(roles().map(role => role.name), ["host"], "a run without the member leg checks only the host guest");
  process.env.CAIRN_WINDOWS_MEMBER_CHECKPOINT = "clean-member";
  assert.throws(() => roles(), /missing CAIRN_WINDOWS_MEMBER_GUEST_CONFIG/u);
  process.env.CAIRN_WINDOWS_MEMBER_GUEST_CONFIG = selected[1]!.config;
  await writeFile(hostInput, "{}");
  await writeFile(macInput, JSON.stringify({ answersFile: "relative", spawnDirectory: "relative", cloudflareTokenFile: "relative", agent: "invalid" }));
  const inputFailures = await harnessChecks(driverInputChecks("all", tool));
  assert.equal(inputFailures.length, 12);
  assert.ok(inputFailures.some(failure => failure.includes("Mac inputs: Replica spawnDirectory must be absolute")));
});

void test("the machines choice accepts home and refuses any other value", () => {
  assert.deepEqual(machinesChoice({ MACHINES: "home", REPLICA_TARGET: "all" }), ["Machines: home"]);
  assert.deepEqual(machinesChoice({ MACHINES: "Home" }), ["harness blocked: machines must be home, not Home"]);
  assert.deepEqual(machinesChoice({}), ["harness blocked: machines must be home, not empty"]);
});

const queuedWindowsJob = {
  id: 101, name: "windows / windows-install", status: "queued", runner_name: "",
  labels: ["self-hosted", "Windows", "cairn-windows-install-guest"],
};

function watchdogFixture(...responses: unknown[]) {
  let time = 0;
  const summary: string[] = [];
  const options: Parameters<typeof watchInstallRunners>[0] = {
    requiredJobs: [queuedWindowsJob.name],
    waitMinutes: 10,
    now: () => time,
    listJobs: () => {
      const response = responses.shift();
      if (response instanceof Error) return Promise.reject(response);
      assert.notEqual(response, undefined, "unexpected jobs API request");
      if (!Array.isArray(response)) return Promise.resolve(response);
      return Promise.resolve({ jobs: response, total_count: response.length });
    },
    pause: () => { time += 5 * 60_000; return Promise.resolve(); },
    report: message => { summary.push(message); return Promise.resolve(); },
    cancel: () => { summary.push("cancel requested"); return Promise.resolve(); },
  };
  return { options, summary };
}

void test("watchdog names the stalled home guest before cancelling", async () => {
  const fixture = watchdogFixture(...Array.from({ length: 4 }, () => [queuedWindowsJob]));
  await watchInstallRunners(fixture.options);
  assert.deepEqual(fixture.summary, [
    "windows / windows-install: untested after 10 minutes waiting for runner labels [self-hosted, Windows, cairn-windows-install-guest]",
    "cancel requested",
  ]);
});

void test("watchdog exits when the guest job gets a runner within the deadline", async () => {
  const fixture = watchdogFixture([], [queuedWindowsJob], [
    { ...queuedWindowsJob, status: "in_progress", runner_name: "recorded-guest-runner" },
    { ...queuedWindowsJob, id: 103, name: "windows / windows-uninstall", status: "completed" },
  ]);
  await watchInstallRunners(fixture.options);
  assert.deepEqual(fixture.summary, []);
});

void test("watchdog accepts an already finished Mac guest job", async () => {
  const mac = { id: 102, name: "Mac host guest install", status: "completed", runner_name: "m1-cairn-replica", labels: ["self-hosted", "replica", "macOS"] };
  const skipped = { ...queuedWindowsJob, status: "completed", runner_name: null };
  const fixture = watchdogFixture([mac, skipped, { ...skipped, id: 103, name: "windows / windows-uninstall" }]);
  await watchInstallRunners({ ...fixture.options, requiredJobs: [mac.name, skipped.name] });
  assert.deepEqual(fixture.summary, []);
});

void test("watchdog fails loudly on a jobs API error", async () => {
  const fixture = watchdogFixture(new Error("GitHub Actions API GET /jobs: HTTP 403"), [
    { ...queuedWindowsJob, status: "completed", runner_name: null },
  ]);
  await assert.rejects(watchInstallRunners(fixture.options), /HTTP 403/u);
  assert.deepEqual(fixture.summary, []);
});

void test("watchdog checks the same job again before cancelling", async () => {
  const queued = { ...queuedWindowsJob, runner_name: null };
  const assigned = { ...queued, status: "in_progress", runner_name: "guest" };
  const uninstall = { ...assigned, id: 103, name: "windows / windows-uninstall", status: "completed" };
  const fixture = watchdogFixture([queued], [queued], [queued], [assigned, uninstall]);
  await watchInstallRunners(fixture.options);
  assert.deepEqual(fixture.summary, []);
});

void test("watchdog cancels when Windows uninstall queues after install pickup", async () => {
  const installed = { ...queuedWindowsJob, status: "completed", runner_name: "guest" };
  const uninstall = { ...queuedWindowsJob, id: 103, name: "windows / windows-uninstall", runner_name: null };
  const fixture = watchdogFixture([installed], ...Array.from({ length: 4 }, () => [installed, uninstall]));
  await watchInstallRunners(fixture.options);
  assert.deepEqual(fixture.summary, [
    "windows / windows-uninstall: untested after 10 minutes waiting for runner labels [self-hosted, Windows, cairn-windows-install-guest]",
    "cancel requested",
  ]);
});

void test("watchdog rejects a partial jobs page", async () => {
  const fixture = watchdogFixture({ total_count: 2, jobs: [queuedWindowsJob] });
  await assert.rejects(watchInstallRunners(fixture.options), /incomplete or invalid job list/u);
});

void test("watchdog settles Windows jobs when the reusable workflow was skipped", async () => {
  const fixture = watchdogFixture([{ id: 104, name: "windows", status: "completed", runner_name: null, labels: [] }]);
  await watchInstallRunners(fixture.options);
  assert.deepEqual(fixture.summary, []);
});

void test("watchdog retries transient job reads and preserves the last failure", async context => {
  const mac = { id: 102, name: "Mac host guest install", status: "completed", runner_name: "m1-cairn-replica", labels: ["self-hosted", "replica", "macOS"] };
  const directory = await mkdtemp(join(tmpdir(), "watchdog-retry-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const environment = {
    GITHUB_API_URL: "http://127.0.0.1", GITHUB_REPOSITORY: "owner/repo", GITHUB_RUN_ID: "1",
    GITHUB_STEP_SUMMARY: join(directory, "summary"), GH_TOKEN: "fixture", REPLICA_TARGET: "macos", PAIR_CONTROL: "none",
  };
  const responses = [new TypeError("network error"), new Response(null, { status: 503 }), Response.json({ jobs: [mac], total_count: 1 })];
  const fetchJobs = () => {
    const response = responses.shift();
    assert.ok(response, "unexpected fetch");
    return response instanceof Error ? Promise.reject(response) : Promise.resolve(response);
  };
  await runInstallRunnerWatchdog(environment, fetchJobs);
  assert.equal(responses.length, 0);
  responses.push(new Response(null, { status: 500 }), new Response(null, { status: 502 }), new Response(null, { status: 504 }));
  await assert.rejects(runInstallRunnerWatchdog(environment, fetchJobs), /HTTP 504/u);
  assert.equal(responses.length, 0);
  responses.push(new Response(null, { status: 403 }));
  await assert.rejects(runInstallRunnerWatchdog(environment, fetchJobs), /HTTP 403/u);
  assert.equal(responses.length, 0);
});
