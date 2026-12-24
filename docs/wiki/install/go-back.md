# Go back after a Windows host update

Use this when the deploy watchdog alerts, or a host update left Cairn broken. The watchdog only says
what it sees. It never goes back by itself, and you decide here.

## Do you need to go back?

Look at Cairn first, whatever the alert says. Sign in to the host as the user who installed Cairn,
and run these in PowerShell:

```powershell
(Invoke-RestMethod "http://127.0.0.1:8420/healthz").status
[Text.Encoding]::ASCII.GetString([byte[]](Invoke-WebRequest -UseBasicParsing http://127.0.0.1:8420/source-sha.txt).Content).Trim()
Get-ScheduledTask -TaskPath '\' -TaskName 'cairn.*' | Format-Table TaskName,State -AutoSize
```

Good is: `ok`, the release you updated to (the alert names it), and every task `Running`. After an
alert that says `FAILED`, `REFUSED` or `ROLLED-BACK`, the release you had before is good too. (8420 is
the sidecar's port unless you changed it.)

If a task is not `Running`, or there is no `ok`, first start each stopped task with
`Start-ScheduledTask -TaskPath '\' -TaskName <name>`, wait a minute, and run the three commands
again. If Cairn works now, stop here.

If every task is `Running` but there is no `ok`, and the machine was restarted, look at the sidecar's
lock file. It can be left over from before the restart. (If you set `sidecar.fleet.statePath`, it is that
file's path with `.lock` at the end.)

```powershell
$lock = "$env:USERPROFILE\.local\state\cairn\fleet-revocation.json.lock"
Get-Content $lock
$holder = [int](Get-Content $lock).Split(' ')[1]
Get-CimInstance Win32_Process -Filter "ProcessId=$holder" | Format-List ProcessId,CommandLine
```

The last line shows the program that holds the lock. If its command line contains `sidecar` or
`tracked-work`, leave the file alone. If it is another program, or nothing is shown, the lock file is
left over: delete it with `Remove-Item -LiteralPath $lock`, wait a minute, and run the three commands
again.

- **All three good: do not go back**, even after an alert that says `FAILED`, `REFUSED` or
  `ROLLED-BACK`. Going back would only lose data.
- The host cannot be reached: going back does not help. Check that the machine is on and online and
  that its SSH service answers.
- Only the public address fails: going back does not help. Look at the tunnel task and Cloudflare.
- The address answers without sign-in: going back does not help. First check the address that the
  alert names: `curl.exe -s -o NUL -w "%{http_code}" <address>/healthz`. Only `200` means open;
  `302` leads to the sign-in page. If it is open, close it now, then fix its Cloudflare Access
  application: `Stop-ScheduledTask -TaskPath '\' -TaskName cairn.tunnel`. The `curl.exe` line must no
  longer print `200`. Members disconnect until you start the task again.
- The sign-in check is off: going back does not help. Look at `sidecar.access` in `config.json`.
- The watchdog cannot check: going back does not help. The alert names what it could not read.

Go back only when Cairn does not work on the new release.

## Find the update and its backup

If you updated by hand after the last update by the update tool, this page does not apply: follow
[Rollback](reference.md#rollback). If a member already runs the newer release,
[move members back first](reference.md#rollback).

**Restoring replaces tracked work, operator asks and rulings with the copies in the backup.** A backup
without rulings leaves the current rulings.

The update task must not be running. Its state must not be `Running`:

```powershell
Get-ScheduledTask -TaskName 'Cairn-deploy-runner' | Format-Table TaskPath,TaskName,State -AutoSize
```

`No MSFT_ScheduledTask objects found` means the machine has no such task, which is fine too.

An update that died has no receipt, so start from its claim:

```powershell
$runner  = "$env:USERPROFILE\.local\cairn-deploy-runner"
$digest  = (Get-ChildItem "$runner\claims" | Sort-Object LastWriteTime -Descending | Select-Object -First 1).Name
$goFile  = "$runner\go-$digest.json"
if (-not (Test-Path $goFile)) { $goFile = "$runner\go.json" }
$go      = $null
if ((Get-FileHash $goFile -Algorithm SHA256).Hash -eq $digest) { $go = Get-Content $goFile -Raw | ConvertFrom-Json } else { 'STOP: this go file belongs to another update' }
$go.target.sha
$go.rollback.sha
$backup  = "$runner\private\$digest.stores"
$release = "$env:LOCALAPPDATA\Cairn\tools\releases\cairn-$($go.rollback.sha)"
Test-Path $backup, $release
Get-Content "$runner\receipts\$digest.steps.jsonl" | ForEach-Object { ($_ | ConvertFrom-Json).step }
```

- At `STOP`, or an error instead of a SHA, stop here.
- `$go.target.sha` must begin with the release named in the alert. If it does not, stop.
- `$go.rollback.sha` is the old release.
- Both paths must be `True`.
- **No backup folder:** do not restore. The update stopped before it changed the stored data.
- **The steps have `store-backup` but no `install`:** do not restore. The backup did not finish.

Find `herdr.exe` and `node.exe` in the `herdr-<version>` and `node-v<version>` folders under
`%LOCALAPPDATA%\Cairn\tools`.

## Steps

Set the other paths, in the same window:

```powershell
$herdr   = "$env:LOCALAPPDATA\Cairn\tools\herdr-<version>\herdr.exe"
$node    = "$env:LOCALAPPDATA\Cairn\tools\node-v<version>\node.exe"
$state   = "$env:USERPROFILE\.local\state\cairn"
```

1. Check the old release's install. This changes nothing.

   ```powershell
   Set-Location $release
   & $node packages\cli\dist\bin.js install --role host --herdr $herdr --overwrite --check
   ```

   Go on only if it ends with `Host install check passed` and does not say `Herdr would restart`.
   Up to here nothing has changed.

2. Stop the sidecar task.

   ```powershell
   Stop-ScheduledTask -TaskPath '\' -TaskName cairn.sidecar
   ```

   Wait until this prints nothing (8420 is the sidecar's port unless you changed it):

   ```powershell
   Get-NetTCPConnection -LocalPort 8420 -State Listen -ErrorAction SilentlyContinue
   ```

3. Restore the backup. Go on only if it succeeds.

   ```powershell
   & "$env:LOCALAPPDATA\Cairn\bin\cairn.cmd" tracked-work restore $backup --if-unchanged
   ```

   `Restore blocked by changes in <store>.<table>.` means that Cairn was used after this update.
   Nothing was changed. Start the stopped tasks, stay on the new release, and get help:

   ```powershell
   Start-ScheduledTask -TaskPath '\' -TaskName cairn.sidecar
   ```

   If Cairn still does not answer, leave it that way. Your data stays intact, both live and in
   `$backup`; do not delete either. For help, open an issue in Cairn's GitHub repository with the line
   that the restore printed, and never attach files from those folders.

   This page only ever restores with `--if-unchanged`.

4. Delete the turn-completions files.

   ```powershell
   Get-ChildItem $state -File -Filter 'fleet-revocation.json.turn-completions.sqlite*' |
     ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force }
   ```

   If you set `sidecar.fleet.statePath`, use that file's folder for `$state` and its name in place of
   `fleet-revocation.json`.

5. Install the old release. The window must still be in `$release`, as step 1 left it.

   ```powershell
   & $node packages\cli\dist\bin.js install --role host --herdr $herdr --overwrite
   ```

   It prints the numbered Cloudflare setup list again. There is nothing to do there: the tunnel is
   already set up.

6. Check that it worked. Run the three commands in
   [Do you need to go back?](#do-you-need-to-go-back) again: `ok`, the old release, and every task
   `Running`.

## If the restore or the install fails

The sidecar is still stopped, so Cairn does not answer. Start it again:

```powershell
Start-ScheduledTask -TaskPath '\' -TaskName cairn.sidecar
```

Run the three commands in [Do you need to go back?](#do-you-need-to-go-back) to see which release
serves now. If the restore had succeeded, the stored data is the backup's; if it had not, the data is
as it was.

## What the watchdog says afterwards

While you work, it may alert once that Cairn does not answer. If the update had finished, or was
held, it then alerts once that Cairn serves the wrong build, because its record still names the new
release. After an update that ended `FAILED` or never finished, it accepts the old release and says
nothing.
