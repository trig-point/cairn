# Go back after a Windows host update

Use this when a host update left Cairn broken and you want the release you had before.

**Everything written after the backup is lost.** Restoring replaces tracked work, operator asks and,
if the backup has them, rulings with the copies in the backup.

The deploy watchdog only alerts. It never goes back by itself.

## Before you start

- Sign in to the host as the user who installed Cairn, and use PowerShell.
- Find the backup folder of the update. An update run with the deploy tool
  (`scripts/host-deploy-go.mts`) writes it to
  `%USERPROFILE%\.local\cairn-deploy-runner\private\<digest>.stores`. The update's receipt,
  `%USERPROFILE%\.local\cairn-deploy-runner\receipts\<digest>.json`, names it in `storeBackup.path`.
  If you updated by hand, it is the folder you gave to `cairn tracked-work backup`.
- Find the old release folder, `%LOCALAPPDATA%\Cairn\tools\releases\cairn-<old SHA>`.
- Find `herdr.exe` and `node.exe` in the `herdr-<version>` and `node-v<version>` folders under
  `%LOCALAPPDATA%\Cairn\tools`.

## Steps

Set the paths first:

```powershell
$backup  = '<backup folder>'
$release = "$env:LOCALAPPDATA\Cairn\tools\releases\cairn-<old SHA>"
$herdr   = "$env:LOCALAPPDATA\Cairn\tools\herdr-<version>\herdr.exe"
$node    = "$env:LOCALAPPDATA\Cairn\tools\node-v<version>\node.exe"
$state   = "$env:USERPROFILE\.local\state\cairn"
```

1. Stop the sidecar task.

   ```powershell
   Stop-ScheduledTask -TaskPath '\' -TaskName cairn.sidecar
   ```

   Wait until nothing listens on the sidecar's port (8420 unless you changed it):

   ```powershell
   Get-NetTCPConnection -LocalPort 8420 -State Listen -ErrorAction SilentlyContinue
   ```

2. Restore the backup. Go on only if it succeeds.

   ```powershell
   & "$env:LOCALAPPDATA\Cairn\bin\cairn.cmd" tracked-work restore $backup
   ```

3. Delete the turn-completions files.

   ```powershell
   Get-ChildItem $state -File -Filter 'fleet-revocation.json.turn-completions.sqlite*' |
     ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force }
   ```

4. Check the old release's install. This changes nothing.

   ```powershell
   Set-Location $release
   & $node packages\cli\dist\bin.js install --role host --herdr $herdr --overwrite --check
   ```

   Go on only if it ends with `Host install check passed` and does not say `Herdr would restart`.

5. Install the old release.

   ```powershell
   & $node packages\cli\dist\bin.js install --role host --herdr $herdr --overwrite
   ```
