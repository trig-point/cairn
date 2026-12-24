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

Good is: `ok`, the release you expect, and every task `Running`. (8420 is the sidecar's port unless
you changed it.)

- **All three good: do not go back**, also after an alert that says `FAILED`, `REFUSED` or
  `ROLLED-BACK`. Going back would only lose data.
- The host cannot be reached: going back does not help. Look at whether the machine is on and online,
  and whether its SSH service answers.
- Only the public address fails: going back does not help. Look at the tunnel task and at
  Cloudflare.

Go back only when Cairn does not work on the new release.

## Find the update and its backup

**What was written after the backup to tracked work, operator asks and rulings is lost.** Restoring
replaces them with the copies in the backup. A backup without rulings leaves the current rulings.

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
- **No backup folder:** the update stopped before it changed the stored data. Do not restore. Start the
  stopped tasks with `Start-ScheduledTask -TaskPath '\' -TaskName <name>` and look again.
- **The steps have `store-backup` but no `install`:** the backup did not finish. Do not restore it. The
  stored data was not changed: start the stopped tasks with
  `Start-ScheduledTask -TaskPath '\' -TaskName <name>` and look again.
  `restore` refuses a backup with a missing file (`The backup folder has no operator-asks file.`), but
  it takes a file that was cut short as an empty store without saying so.

If you updated by hand, `$backup` is the folder you gave to `cairn tracked-work backup`, and the old
SHA is the one `cairn --version` showed before the update. That backup works only while the sidecar
task is stopped; otherwise it says `A sidecar holds the stores. Stop it first.`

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
   & "$env:LOCALAPPDATA\Cairn\bin\cairn.cmd" tracked-work restore $backup
   ```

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
