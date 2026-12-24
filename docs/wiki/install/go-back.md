# Go back after a Windows host update

Use this when a host update left Cairn broken and you want the release you had before.

**What was written after the backup to tracked work, operator asks and rulings is lost.** Restoring
replaces them with the copies in the backup. A backup without rulings leaves the current rulings.

The deploy watchdog only alerts. It never goes back by itself.

## Before you start

- Do not go back if the update ended `REFUSED` or `ROLLED-BACK`. The release you had before is
  already running, and restoring would only lose data.
- Sign in to the host as the user who installed Cairn, and use PowerShell.
- The update task must not be running. Its state must not be `Running`:

  ```powershell
  Get-ScheduledTask -TaskName 'Cairn-deploy-runner' | Format-Table TaskPath,TaskName,State -AutoSize
  ```

  `No MSFT_ScheduledTask objects found` means the machine has no such task, which is fine too.

- Find the update's receipt,
  `%USERPROFILE%\.local\cairn-deploy-runner\receipts\<digest>.json`. It names the backup folder in
  `storeBackup.path` and the old release's SHA in `rollback.sha`. **If there is no receipt, or it
  has no `storeBackup.path`, stop: there is nothing to restore.**
  If you updated by hand, the backup is the folder you gave to `cairn tracked-work backup`, and the
  old SHA is the one `cairn --version` showed before the update. That backup works only while the
  sidecar task is stopped; otherwise it says `A sidecar holds the stores. Stop it first.`
- Find the old release folder, `%LOCALAPPDATA%\Cairn\tools\releases\cairn-<old SHA>`.
- Find `herdr.exe` and `node.exe` in the `herdr-<version>` and `node-v<version>` folders under
  `%LOCALAPPDATA%\Cairn\tools`.
- Find the fleet state file. It is `sidecar.fleet.statePath` in
  `%USERPROFILE%\.config\cairn\config.json`, and `fleet-revocation.json` in
  `%USERPROFILE%\.local\state\cairn` if you did not set it.

## Steps

Set the paths first:

```powershell
$backup  = '<backup folder>'
$release = "$env:LOCALAPPDATA\Cairn\tools\releases\cairn-<old SHA>"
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

6. Check that it worked. `cairn --version` names the old release, the sidecar serves the same build,
   and every task is `Running`:

   ```powershell
   cairn --version
   (Invoke-WebRequest -UseBasicParsing http://127.0.0.1:8420/source-sha.txt).Content
   Get-ScheduledTask -TaskPath '\' -TaskName 'cairn*' | Format-Table TaskName,State -AutoSize
   ```

## What the watchdog says afterwards

While you work, it may alert once that Cairn does not answer. If the update had finished, or was
held, it then alerts once that Cairn serves the wrong build, because its record still names the new
release. After an update that ended `FAILED` or never finished, it accepts the old release and says
nothing.
