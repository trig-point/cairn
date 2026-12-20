import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { appendFile, copyFile, lstat, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { isEntry } from "./driver-entry.mts";
import { failureReceipt } from "./install-failure-evidence.mts";
import { windowsHarnessDirectory } from "./install-windows-attempt.mts";
import { deployedSignInEnabled, signInHistoryDirectory } from "./journey-sign-in-evidence.mts";
import { readSignInEvidenceHistory } from "./journey-sign-in.mts";

type Role = "host" | "member";
type Config = { vm: string; secrets: string; store: string };
type Run = (program: string, args: readonly string[], input?: string) => Promise<{ code: number; stdout: string; stderr: string }>;
type GuestTool = {
  parseGuestConfig(raw: unknown): Config;
  windowsOps(run: Run): {
    facts(vm: string, checkpoint: string): Promise<{ state: string; checkpoints: string[]; disk: string; baseDisk: string }>;
    storeCheck(path: string): Promise<{ ok: boolean }>;
  };
  psQuote(value: string): string;
  powershellScript(vm: string, script: string, secrets: string): string;
  powershell<Result>(run: Run, script: string, input?: string): Promise<Result>;
};

const driver = "install-windows-evidence-export";
const targets = "desktop.png, page.png, panes.txt, trust.json, cpu.txt";

const SAFE_OS_ERROR = String.raw`
function SafeError($record, [string]$operation) {
  $exception = $record.Exception
  while ($exception.InnerException) { $exception = $exception.InnerException }
  @{ operation=$operation; category=[string]$record.CategoryInfo.Category; type=$exception.GetType().Name; hresult=$exception.HResult }
}
`;

const STAGE_CAPTURES = String.raw`param($relative,$receipt,$expectedSid,$stage = $PSScriptRoot)
$ErrorActionPreference = 'Stop'
` + SAFE_OS_ERROR + String.raw`
$saved = @(); $missing = @(); $errors = @(); $bytes = 0
$operation = 'runner identity'
try {
  if ($expectedSid -and [Security.Principal.WindowsIdentity]::GetCurrent().User.Value -ne $expectedSid) { throw 'Capture staging requires the runner identity' }
  $operation = 'locate capture folder'
  $folder = [Environment]::GetFolderPath('UserProfile')
  foreach ($part in $relative.Split('\')) {
    $folder = Join-Path $folder $part
    $item = Get-Item -LiteralPath $folder -Force
    if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Evidence folder is not a plain directory' }
  }
  $operation = 'enumerate captures'
  $files = Get-ChildItem -LiteralPath $folder -File -Force | Where-Object {
    $_.Name -ceq $receipt -or $_.Name -cmatch '^[a-z0-9-]+-(desktop\.png|page\.png|panes\.txt|trust\.json|cpu\.txt)$'
  }
  if (-not @($files | Where-Object Name -CEQ $receipt).Count) { $missing += $receipt }
  foreach ($file in @($files | Where-Object { $_ } | Sort-Object @{Expression={ if ($_.Name -ceq $receipt) { 0 } else { 1 } }},@{Expression={$_.LastWriteTimeUtc};Descending=$true})) {
    if (($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $file.Length -le 0 -or
        $file.Length -gt 8MB -or $bytes + $file.Length -gt 128MB -or $saved.Count -ge 512) {
      $missing += $file.Name
      continue
    }
    $outputFile = Join-Path $stage $file.Name
    try {
      $inputStream = [IO.File]::Open($file.FullName,'Open','Read','Read')
      try {
        $length = $inputStream.Length
        if ($length -ne $file.Length) { throw 'Capture length changed' }
        $buffer = New-Object byte[] $length
        $offset = 0
        while ($offset -lt $length) {
          $count = $inputStream.Read($buffer,$offset,$length - $offset)
          if (-not $count) { throw 'Capture ended before its recorded length' }
          $offset += $count
        }
        [IO.File]::WriteAllBytes($outputFile,$buffer)
      } finally { $inputStream.Dispose() }
      $bytes += $length
      $saved += @{name=$file.Name; length=$length; hash=(Get-FileHash -LiteralPath $outputFile).Hash}
    } catch {
      $missing += $file.Name
      $errors += SafeError $_ 'stage capture'
      if ([IO.File]::Exists($outputFile)) { [IO.File]::Delete($outputFile) }
    }
  }
} catch {
  if ($_.CategoryInfo.Category -eq 'ObjectNotFound') { $missing += $receipt }
  else { $errors += SafeError $_ $operation }
}
$resultPath = Join-Path $stage 'staged.json'
[IO.File]::WriteAllText($resultPath + '.partial',(@{saved=$saved;missing=$missing;errors=$errors} | ConvertTo-Json -Compress -Depth 5))
[IO.File]::Move($resultPath + '.partial',$resultPath)
`;

const PUBLISH_CAPTURE = String.raw`
function PublishCapture($file,$destination,[scriptblock]$copy) {
  $outputFile = Join-Path $destination $file.name
  if (Test-Path -LiteralPath $outputFile) {
    $existing = Get-Item -LiteralPath $outputFile -Force
    if ($existing.PSIsContainer -or ($existing.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        $existing.Length -ne $file.length -or (Get-FileHash -LiteralPath $outputFile).Hash -ne $file.hash) { throw 'Existing capture differs' }
    return
  }
  $temporary = Join-Path $destination ([guid]::NewGuid().ToString() + '.partial')
  try {
    & $copy $temporary
    if ((Get-Item -LiteralPath $temporary).Length -ne $file.length -or
        (Get-FileHash -LiteralPath $temporary).Hash -ne $file.hash) { throw 'Capture differs' }
    [IO.File]::Move($temporary,$outputFile)
  } finally { Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue }
}
`;

// Copy-Item keeps bytes off stdout. Only fixed capture filenames cross the PowerShell Direct session.
const PRIVATE_DESTINATION = String.raw`
$acl = New-Object Security.AccessControl.DirectorySecurity
$acl.SetAccessRuleProtection($true,$false)
foreach ($sid in @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value,'S-1-5-18','S-1-5-32-544')) {
  $identity = New-Object Security.Principal.SecurityIdentifier($sid)
  $rule = New-Object Security.AccessControl.FileSystemAccessRule($identity,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
  $acl.AddAccessRule($rule)
}
if (-not (Test-Path -LiteralPath $destination)) { [IO.Directory]::CreateDirectory($destination,$acl) | Out-Null }
`;

export const TRANSFER_EVIDENCE = SAFE_OS_ERROR + PUBLISH_CAPTURE + String.raw`
$exportReceipt = Join-Path $destination 'export-receipt.json'
[IO.File]::WriteAllText($exportReceipt,(@{status='incomplete';missing=@('desktop.png','panes.txt','trust.json','cpu.txt')} | ConvertTo-Json -Compress))
$session = $null
$stageName = 'cairn-evidence-' + [guid]::NewGuid().ToString('N')
try {
  $session = New-PSSession -VMName $vm -Credential $cred
  $result = Invoke-Command -Session $session -ScriptBlock {
    param($relative,$receipt,$stageName,$stageScript)
    $ErrorActionPreference = 'Stop'
    $sid = (Get-LocalUser -Name person).SID.Value
    $stage = Join-Path $env:ProgramData $stageName
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true,$false)
    foreach ($allowed in @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value,'S-1-5-18')) {
      $identity = New-Object Security.Principal.SecurityIdentifier($allowed)
      $rule = New-Object Security.AccessControl.FileSystemAccessRule($identity,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
      $acl.AddAccessRule($rule)
    }
    [IO.Directory]::CreateDirectory($stage,$acl) | Out-Null
    $runner = New-Object Security.Principal.SecurityIdentifier($sid)
    $runnerRule = New-Object Security.AccessControl.FileSystemAccessRule($runner,'ReadAndExecute','ContainerInherit,ObjectInherit','None','Allow')
    $acl.AddAccessRule($runnerRule)
    [IO.Directory]::SetAccessControl($stage,$acl)
    $output = Join-Path $stage 'captures'
    $writeRule = New-Object Security.AccessControl.FileSystemAccessRule($runner,'Modify','ContainerInherit,ObjectInherit','None','Allow')
    $acl.AddAccessRule($writeRule)
    [IO.Directory]::CreateDirectory($output,$acl) | Out-Null
    $script = Join-Path $stage 'stage.ps1'
    $resultPath = Join-Path $output 'staged.json'
    [IO.File]::WriteAllText($script,$stageScript)
    $arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" "{1}" "{2}" "{3}" "{4}"' -f $script,$relative,$receipt,$sid,$output
    $action = New-ScheduledTaskAction -Execute (Join-Path $PSHOME 'powershell.exe') -Argument $arguments
    # The capture ACL grants access to the interactive runner.
    $principal = New-ScheduledTaskPrincipal -UserId $sid -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Seconds 30)
    Register-ScheduledTask -TaskName $stageName -Action $action -Principal $principal -Settings $settings | Out-Null
    Start-ScheduledTask -TaskName $stageName
    $until = [DateTime]::UtcNow.AddSeconds(35)
    while (-not (Test-Path -LiteralPath $resultPath) -and [DateTime]::UtcNow -lt $until) {
      Start-Sleep -Milliseconds 250
    }
    if (-not (Test-Path -LiteralPath $resultPath)) {
      $lastResult = (Get-ScheduledTaskInfo -TaskName $stageName).LastTaskResult
      return @{saved=@();missing=@();errors=@(@{operation='runner staging';category='OperationTimeout';type='TaskResult';hresult=$lastResult})}
    }
    $item = Get-Item -LiteralPath $resultPath -Force
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.Length -gt 1MB) { throw 'Invalid capture stage result' }
    $staged = [IO.File]::ReadAllText($resultPath) | ConvertFrom-Json
    @{stage=$output; saved=$staged.saved; missing=$staged.missing; errors=$staged.errors}
  } -ArgumentList $relative,$receipt,$stageName,$stageScript
  $saved = @(); $missing = @($result.missing); $errors = @($result.errors); $bytes = 0
  foreach ($file in @($result.saved)) {
    if ($file.name -cne $receipt -and $file.name -cnotmatch '^[a-z0-9-]+-(desktop\.png|page\.png|panes\.txt|trust\.json|cpu\.txt)$') { throw 'Invalid staged capture name' }
    if ($file.length -le 0 -or $file.length -gt 8MB -or $bytes + $file.length -gt 128MB -or $saved.Count -ge 512) {
      $missing += $file.name
      continue
    }
    try {
      PublishCapture $file $destination {
        param($temporary)
        $sourceFile = Join-Path $result.stage $file.name
        Invoke-Command -Session $session -ScriptBlock {
          param($sourceFile,$length)
          $item = Get-Item -LiteralPath $sourceFile -Force -ErrorAction Stop
          if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.Length -ne $length) { throw 'Staged capture changed' }
        } -ArgumentList $sourceFile,$file.length
        Copy-Item -LiteralPath $sourceFile -Destination $temporary -FromSession $session
      }
      $bytes += $file.length
      $saved += $file.name
    } catch {
      $missing += $file.name
      $errors += SafeError $_ 'transfer capture'
    }
  }
  $transfer = @{ saved=$saved; missing=$missing; errors=$errors }
} catch {
  $transfer = @{saved=@();missing=@();errors=@((SafeError $_ 'capture export'))}
} finally {
  if ($session) {
    try {
      Invoke-Command -Session $session -ScriptBlock {
        param($stageName)
        $task = Get-ScheduledTask -TaskName $stageName -ErrorAction SilentlyContinue
        if ($task) {
          if ($task.State -eq 'Running') { Stop-ScheduledTask -InputObject $task }
          Unregister-ScheduledTask -InputObject $task -Confirm:$false
        }
        $folder = Join-Path $env:ProgramData $stageName
        if (Test-Path -LiteralPath $folder) { Remove-Item -LiteralPath $folder -Recurse -Force }
      } -ArgumentList $stageName
    } catch { $transfer.errors += SafeError $_ 'remove capture stage' }
    finally {
      try { Remove-PSSession $session -ErrorAction Stop }
      catch { $transfer.errors += SafeError $_ 'close export session' }
    }
  }
}
$transfer.status = if ($transfer.missing.Count -or $transfer.errors.Count) {'incomplete'} else {'saved'}
[IO.File]::WriteAllText($exportReceipt,($transfer | ConvertTo-Json -Compress))
Emit $transfer
`;

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

const captureTargets = targets.split(", ");
type TransferError = { operation: string; category: string; type: string; hresult: number };

export function transferErrorSummary(errors: TransferError[]): string {
  const safeToken = /^[a-z][a-z0-9 ]{0,39}$/iu;
  return [...new Set(errors.map(({ operation, category, type, hresult }) =>
    safeToken.test(operation) && safeToken.test(category) && safeToken.test(type) && Number.isSafeInteger(hresult)
      ? `${operation}: ${category}/${type} (${hresult})`
      : "invalid transfer diagnostic"))].join("; ");
}

export function readCaptureOutcome(text: string): { status: "saved" | "incomplete"; missingTargets: string[] } {
  const missing = new Set<string>();
  const rows = text.trim().split(/\r?\n/u);
  for (const line of rows) {
    const row: unknown = JSON.parse(line);
    if (!row || typeof row !== "object" || !("results" in row) || !Array.isArray(row.results) || !row.results.length) {
      throw new Error("Invalid capture receipt");
    }
    for (const result of row.results as unknown[]) {
      if (!result || typeof result !== "object" || !("target" in result) || typeof result.target !== "string"
        || !captureTargets.includes(result.target) || !("status" in result) || (result.status !== "saved" && result.status !== "missing")) {
        throw new Error("Invalid capture result");
      }
      if (result.status === "missing") missing.add(result.target);
    }
  }
  return { status: missing.size ? "incomplete" : "saved", missingTargets: [...missing] };
}

function runIdentity(): string {
  const runAttempt = `${required("GITHUB_RUN_ID")}-${required("GITHUB_RUN_ATTEMPT")}`;
  if (!/^\d+-\d+$/u.test(runAttempt)) throw new Error("Invalid run identity");
  return runAttempt;
}

export async function exportCloudMemberEvidence(): Promise<string> {
  const run = runIdentity(), temp = required("RUNNER_TEMP");
  const directory = join(homedir(), ".local", "state", "cairn-nightly-windows-member", run);
  const captures = join(directory, "failure-captures");
  const stage = await mkdtemp(join(temp, "cairn-windows-member-staging-"));
  try {
    const files = async (folder: string, keep: (name: string) => boolean) => {
      const info = await lstat(folder).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (!info) return [];
      if (!info.isDirectory()) throw new Error("Evidence folder is not a plain directory");
      return (await readdir(folder, { withFileTypes: true })).filter(entry => entry.isFile() && keep(entry.name)).map(entry => join(folder, entry.name));
    };
    const logs = await files(directory, name => name === "install.log" || name === "uninstall.log");
    const textCaptures = await files(captures, name => name === failureReceipt || /^[a-z0-9-]+-(?:panes\.txt|trust\.json|cpu\.txt)$/u.test(name));
    if (!logs.length && !textCaptures.length) throw new Error("No Windows member evidence was created");
    const skipped: string[] = [];
    for (const file of [...logs, ...textCaptures]) {
      const name = basename(file), destination = join(stage, name);
      try { await copyFile(file, destination); }
      catch {
        await rm(destination, { force: true });
        skipped.push(name);
      }
    }
    const { publish } = await import("./install-macos-host-guest.mts");
    const { windowsAccountEvidenceSecrets } = await import("./install-windows.mts");
    const upload = join(temp, `cairn-windows-member-evidence-${run}`);
    const history = deployedSignInEnabled() ? () => readSignInEvidenceHistory(signInHistoryDirectory(directory)) : undefined;
    const withheld = await publish(stage, upload, [required("GH_TOKEN"), ...await windowsAccountEvidenceSecrets()], { requireReadableStaging: true, history });
    if (withheld === undefined) throw new Error("Evidence secret check unavailable");
    const exported = (await readdir(upload)).length;
    if (!exported) throw new Error("No Windows member evidence passed the secret check");
    const skippedMessage = skipped.length ? ` Skipped: ${skipped.join(", ")}.` : "";
    return `Windows member evidence exported: ${exported} files, ${withheld.length} withheld by the secret check.${skippedMessage}`;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function exportEvidence(role: Role): Promise<string> {
  const runAttempt = runIdentity();
  const settings = role === "host" ? "CAIRN_WINDOWS_GUEST" : "CAIRN_WINDOWS_MEMBER_GUEST";
  const tool = await import(pathToFileURL(required("CAIRN_WINDOWS_GUEST_TOOL")).href) as GuestTool;
  const config = tool.parseGuestConfig(JSON.parse((await readFile(required(`${settings}_CONFIG`), "utf8")).replace(/^\uFEFF/u, "")));
  const checkpoint = required(role === "host" ? "CAIRN_WINDOWS_GUEST_CHECKPOINT" : "CAIRN_WINDOWS_MEMBER_CHECKPOINT");
  const signal = AbortSignal.timeout(90_000);
  const run: Run = (program, args, input) => new Promise((settle, fail) => {
    const child = execFile(program, args, { signal, windowsHide: true }, (error, stdout, stderr) => {
      if (error) fail(Object.assign(new Error("PowerShell process failed"), { code: error.code }));
      else settle({ code: 0, stdout, stderr });
    });
    child.stdin?.on("error", fail);
    child.stdin?.end(input);
  });
  const operations = tool.windowsOps(run);
  if (!(await operations.storeCheck(config.store)).ok) throw new Error("Private store check failed");
  const facts = await operations.facts(config.vm, checkpoint);
  if (facts.state !== "Running" || !facts.checkpoints.includes(checkpoint) || !/\.avhdx$/iu.test(facts.disk) || facts.disk.toLowerCase() === facts.baseDisk.toLowerCase()) {
    throw new Error("The guest run disk is unavailable");
  }
  const destination = win32.join(config.store, `install-evidence-${runAttempt}-${role}`);
  const existing = await lstat(destination).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (existing && (!existing.isDirectory() || !(await operations.storeCheck(destination)).ok)) throw new Error("Evidence destination is not private");
  const relative = role === "host"
    ? win32.join(windowsHarnessDirectory("", runAttempt, (...parts) => win32.join(...parts)), "failure-captures")
    : `.local\\state\\cairn-nightly-windows-member\\${runAttempt}\\failure-captures`;
  const prelude = Object.entries({ destination, relative, receipt: failureReceipt }).map(([key, value]) => `$${key}=${tool.psQuote(value)}`).join("\n");
  const script = tool.powershellScript(config.vm, prelude + "\n$stageScript=[Console]::In.ReadToEnd()\n" + PRIVATE_DESTINATION + TRANSFER_EVIDENCE, config.secrets);
  const result = await tool.powershell<{ saved: string[]; missing: string[]; errors: TransferError[] }>(run, script, STAGE_CAPTURES)
    .catch((error: NodeJS.ErrnoException) => {
      const code = error.code;
      const reason = Number.isInteger(code) || (typeof code === "string" && /^E[A-Z0-9]{2,15}$/u.test(code))
        ? `PowerShell process error ${code}` : "PowerShell did not return a transfer receipt";
      throw new Error(reason);
    });
  const capture = await (result.saved.includes(failureReceipt)
    ? readFile(win32.join(destination, failureReceipt), "utf8").then(readCaptureOutcome)
    : Promise.reject(new Error("Missing capture receipt")))
    .catch(() => ({ status: "unavailable" as const, missingTargets: captureTargets }));
  const transfer = { ...result, status: result.errors.length || result.missing.length || !result.saved.includes(failureReceipt) ? "incomplete" : "saved" };
  const receiptPath = win32.join(destination, "export-receipt.json");
  const temporary = `${receiptPath}.${randomUUID()}.partial`;
  await writeFile(temporary, JSON.stringify({ capture, transfer }), { flag: "wx", mode: 0o600 });
  await rename(temporary, receiptPath);
  const missing = result.missing.length ? `Missing transfers: ${result.missing.length}. ` : "";
  const error = result.errors.length ? `Transfer errors: ${transferErrorSummary(result.errors)}. ` : "";
  const captureSummary = capture.missingTargets.length ? `Missing capture targets: ${capture.missingTargets.join(", ")}. ` : "";
  return `${error}${missing}${captureSummary}${result.saved.length} private Windows ${role} files retained at ${destination}.`;
}

if (isEntry(import.meta.url, driver)) {
  const began = performance.now();
  let exitCode = 1;
  try {
    const role = process.argv[2];
    if (role !== "host" && role !== "member" && role !== "cloud-member") throw new Error("Expected host, member or cloud-member");
    const message = role === "cloud-member" ? await exportCloudMemberEvidence().catch(() => {
      process.exitCode = 1;
      return "Windows member evidence export failed.";
    }) : await exportEvidence(role).catch((error: unknown) => {
      const reason = error instanceof Error && /^(?:PowerShell process error (?:-?\d+|E[A-Z0-9]{2,15})|PowerShell did not return a transfer receipt)$/u.test(error.message)
        ? ` ${error.message}.` : "";
      return `Missing Windows ${role} capture export: ${targets}.${reason}`;
    });
    await appendFile(required("GITHUB_STEP_SUMMARY"), message + "\n");
    console.log(message);
    exitCode = process.exitCode ? 1 : 0;
  } finally {
    const emitter = process.env.CAIRN_TELEMETRY_HELPER;
    if (emitter) {
      try {
        await promisify(execFile)(process.execPath, [emitter, "component-run", "--component-kind", "helper", "--component-name", `${driver}.mts`,
          "--duration-ms", String(Math.round(performance.now() - began)), "--exit-code", String(exitCode)], { timeout: 2_000, windowsHide: true });
      } catch { console.error("Windows evidence telemetry emission failed"); }
    }
  }
}
