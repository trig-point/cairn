/** One line for each setting that a pause or a restore reads back. */
export const WINDOWS_MAINTENANCE_ROWS = 7;

// The run disk retains the original settings so release can undo a partially applied pause.
export const windowsMaintenance = String.raw`
param([string]$mode, [string]$run)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3
$backup = 'HKLM:\SOFTWARE\CairnInstallHarness'
# Automatic maintenance starts disk optimization and Defender's upkeep once nobody has used the machine for a while.
$settings = @(
  @{ key = 'store'; label = 'Store AutoDownload'; path = 'HKLM:\SOFTWARE\Policies\Microsoft\WindowsStore'; name = 'AutoDownload'; paused = 2 }
  @{ key = 'maintenance'; label = 'Automatic maintenance disabled'; path = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Schedule\Maintenance'; name = 'MaintenanceDisabled'; paused = 1 }
)
$services = 'UsoSvc', 'wuauserv'
$defenderTasksPath = '\Microsoft\Windows\Windows Defender\'
$rows = [Collections.Generic.List[string]]::new()
function Check($name, $expected, $actual) {
  if ($null -eq $actual -or $actual -cne $expected) { $rows.Add("FAIL: $name expected [$expected], read [$actual]"); return }
  $rows.Add("OK: $name expected [$expected], read [$actual]")
}
function DefenderTasks {
  try { @(Get-ScheduledTask -TaskPath $defenderTasksPath | Sort-Object -Property TaskName) }
  catch {
    if ($_.FullyQualifiedErrorId -like 'CmdletizationQuery_NotFound*' -or $_.Exception.Message -like '*No MSFT_ScheduledTask objects found*') { return @() }
    throw
  }
}
function SettingValue($setting) {
  if (!(Test-Path -LiteralPath $setting.path)) { return $null }
  return (Get-Item -LiteralPath $setting.path).GetValue($setting.name)
}
function ServiceMode($name) {
  $modeName = (Get-Service -Name $name).StartType.ToString()
  if ($modeName -eq 'Automatic' -and (Get-Item "HKLM:\SYSTEM\CurrentControlSet\Services\$name").GetValue('DelayedAutoStart') -eq 1) { return 'DelayedAutomatic' }
  return $modeName
}
function SavedSettings {
  $prefs = Get-MpPreference
  $enabledTasks = @(DefenderTasks | Where-Object { $_.Settings.Enabled } | ForEach-Object { $_.TaskName })
  $state = @{ defenderTasks = $enabledTasks;
    quick = $prefs.DisableCatchupQuickScan; full = $prefs.DisableCatchupFullScan }
  foreach ($setting in $settings) { $state[$setting.key] = SettingValue $setting }
  foreach ($name in $services) {
    $state[$name] = @{ mode = (ServiceMode $name); status = (Get-Service -Name $name).Status.ToString() }
    if ($state[$name].status -notin 'Stopped','Running') { throw "$name is changing state" }
  }
  return $state
}
$defenderLimit = 45
# A Defender platform update restarts its service shortly after boot; protection reads off, or the read throws, until it is back.
function WaitForDefender {
  for ($waited = 0; $waited -le $defenderLimit; $waited++) {
    if ($waited) { Start-Sleep -Seconds 1 }
    try { if ((Get-MpComputerStatus).RealTimeProtectionEnabled -eq $true) { return $true } } catch {}
  }
  return $false
}
if ($run -notmatch '^\d+-\d+$' -or $mode -notin 'pause','restore') { throw 'Invalid maintenance request' }
$saved = if (Test-Path -LiteralPath $backup) { (Get-Item -LiteralPath $backup).GetValue($run) }
if ($mode -eq 'pause' -and !(WaitForDefender)) { throw "Defender real-time protection must be on before install (still off after $defenderLimit s)" }
if ($null -eq $saved) {
  if ($mode -eq 'restore') { return 'OK: no maintenance settings were saved for this run' }
  $saved = (SavedSettings) | ConvertTo-Json -Compress
  if (!(Test-Path -LiteralPath $backup)) { New-Item -Path $backup | Out-Null }
  New-ItemProperty -LiteralPath $backup -Name $run -Value $saved -PropertyType String | Out-Null
  if ((Get-Item -LiteralPath $backup).GetValue($run) -cne $saved) { throw "Maintenance settings backup failed" }
}
$prior = $saved | ConvertFrom-Json
$pause = $mode -eq 'pause'
foreach ($name in $services) {
  try {
    $startup = if ($pause) { 'Disabled' } else { $prior.$name.mode }
    $status = if ($pause) { 'Stopped' } else { $prior.$name.status }
    if ((ServiceMode $name) -ne $startup) {
      if ($startup -eq 'DelayedAutomatic') {
        & sc.exe config $name start= delayed-auto | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "restore delayed start failed ($LASTEXITCODE)" }
      } else { Set-Service -Name $name -StartupType $startup }
    }
    if ((Get-Service -Name $name).Status -ne $status) {
      if ($status -eq 'Running') { Start-Service -Name $name } else { Stop-Service -Name $name }
    }
    Check $name "$startup/$status" "$(ServiceMode $name)/$((Get-Service -Name $name).Status)"
  } catch { $rows.Add("FAIL: $($name): $($_.Exception.Message)") }
}
foreach ($setting in $settings) {
  try {
    if (!$prior.PSObject.Properties[$setting.key]) {
      $rows.Add("FAIL: $($setting.label): the saved settings have no $($setting.key)")
      continue
    }
    $value = if ($pause) { $setting.paused } else { $prior.($setting.key) }
    if ($value -is [PSCustomObject] -and @($value.PSObject.Properties).Count -eq 0) { $value = $null }
    if ($null -eq $value) {
      if ($null -ne (SettingValue $setting)) { Remove-ItemProperty -LiteralPath $setting.path -Name $setting.name }
    } else {
      if (!(Test-Path -LiteralPath $setting.path)) { New-Item -Path $setting.path -Force | Out-Null }
      New-ItemProperty -LiteralPath $setting.path -Name $setting.name -PropertyType DWord -Value $value -Force | Out-Null
    }
    Check $setting.label "[$value]" "[$(SettingValue $setting)]"
  } catch { $rows.Add("FAIL: $($setting.label): $($_.Exception.Message)") }
}
try {
  if (!$prior.PSObject.Properties['defenderTasks'] -or $null -eq $prior.defenderTasks) {
    $rows.Add('FAIL: Defender scheduled tasks: the saved settings have no defenderTasks')
  } else {
    $taskErrors = [Collections.Generic.List[string]]::new()
    $savedTasks = @($prior.defenderTasks | Sort-Object)
    foreach ($task in (DefenderTasks)) {
      if ($pause) {
        if ($task.Settings.Enabled) {
          try { Disable-ScheduledTask -InputObject $task | Out-Null }
          catch { $taskErrors.Add("$($task.TaskName): $($_.Exception.Message)") }
        }
      } elseif (($savedTasks -contains $task.TaskName) -and !$task.Settings.Enabled) {
        try { Enable-ScheduledTask -InputObject $task | Out-Null }
        catch { $taskErrors.Add("$($task.TaskName): $($_.Exception.Message)") }
      }
    }
    $after = @(DefenderTasks)
    $present = @($after | ForEach-Object { $_.TaskName })
    $notes = [Collections.Generic.List[string]]::new()
    if ($pause) {
      $expected = @()
      $actual = @($after | Where-Object { $_.Settings.Enabled } | ForEach-Object { $_.TaskName })
    } else {
      $missing = @($savedTasks | Where-Object { $present -notcontains $_ })
      if ($missing.Count -gt 0) { $notes.Add("missing: $($missing -join ', ')") }
      $expected = @($savedTasks | Where-Object { $present -contains $_ })
      $actual = @($after | Where-Object { ($savedTasks -contains $_.TaskName) -and $_.Settings.Enabled } | ForEach-Object { $_.TaskName })
    }
    if ($taskErrors.Count -gt 0) { $notes.Add($taskErrors -join '; ') }
    $expectedText = $expected -join ', '
    $actualText = $actual -join ', '
    $suffix = if ($notes.Count -gt 0) { " ($($notes -join '; '))" } else { '' }
    $status = if ($actualText -cne $expectedText) { 'FAIL' } else { 'OK' }
    $rows.Add("$($status): Defender scheduled tasks enabled ($($after.Count) found) expected [$expectedText], read [$actualText]$suffix")
  }
} catch { $rows.Add("FAIL: Defender scheduled tasks: $($_.Exception.Message)") }
try {
  $quick = $pause -or $prior.quick
  $full = $pause -or $prior.full
  Set-MpPreference -DisableCatchupQuickScan $quick -DisableCatchupFullScan $full
  $prefs = Get-MpPreference
  Check 'Defender catch-up scans disabled (quick/full)' "$quick/$full" "$($prefs.DisableCatchupQuickScan)/$($prefs.DisableCatchupFullScan)"
} catch { $rows.Add("FAIL: Defender schedule: $($_.Exception.Message)") }
try { Check 'Defender real-time protection' $true $(if ($pause) { WaitForDefender } else { (Get-MpComputerStatus).RealTimeProtectionEnabled }) }
catch { $rows.Add("FAIL: Defender real-time protection: $($_.Exception.Message)") }
if (!$pause -and !($rows -like 'FAIL:*')) { Remove-ItemProperty -LiteralPath $backup -Name $run }
return ($rows -join [Environment]::NewLine)
`;
