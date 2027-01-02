# Go back after a Windows host update

Use this when the deploy watchdog alerts, or a host update left Cairn broken. The watchdog only says
what it sees. It never goes back by itself, and you decide here.

The registered update runner recovers an interrupted update on the next minute tick or at sign-in.
Find the update and its backup below. For an update without a hold, end automatic recovery before repair.

```powershell
& $node "$runner\host-deploy-runner.mts" end $digest
```

If the installed runner is damaged and `register` reports an open update, run `end` or `close-journal`
from the checkout root instead, using the same arguments. For example:

```powershell
& $node ".\scripts\host-deploy-runner.mts" end $digest
```

After an update leaves the new build serving (including `close-journal $digest stayed` while the new
build serves healthy), the runner records a switch to the new build's update program and the start
file completes it on the next start once no update is open, after a self-test. If the current
version is missing or fails its start check, the previous version starts instead. Old versions are
removed only after the current, previous, and any open-run versions are read cleanly.

If recovery is busy, let it finish. Keep a `ROLLBACK-UNSAFE` hold during repair. After verifying the release, run
`close-journal $digest stayed` to keep the candidate or `close-journal $digest went-back` after restoring the old release.
If you stayed and use notifications, run `cairn install --role host --overwrite`. Then run `--adopt-held` from the sender.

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

If a task is not `Running`, or there is no `ok`, first look for a restore that did not finish:

```powershell
Get-ChildItem "$env:USERPROFILE\.local\cairn-deploy-runner\private\*.stores\restore-plan.json" -ErrorAction SilentlyContinue
```

If this prints a file, keep the tasks stopped. Let automatic recovery finish, then follow
[the restore steps](#steps) if the plan is still there.

Even if it prints nothing, verify where the update stopped before starting tasks. Use
[Find the update and its backup](#find-the-update-and-its-backup) to identify the matching journal.
For an interrupted update, the journal must be readable, match `$digest`, and show direction
`forward` with the install step still `waiting`. There must be no `switch-intent.json` for that digest:

```powershell
Test-Path -LiteralPath "$runner\private\runs\$digest\switch-intent.json"
```

If either check fails or you cannot read the journal, keep the tasks stopped and follow the recovery
steps below. If both checks pass, end automatic recovery with `end $digest` as shown above, then
check the journal and switch intent again. If they still show the install never began, use
`Enable-ScheduledTask -TaskPath '\' -TaskName <name>` and
`Start-ScheduledTask -TaskPath '\' -TaskName <name>` for the tasks in the saved stop list.
Run the three health checks again.

- **All three good: do not go back**, even after an alert that says `FAILED`, `REFUSED` or
  `ROLLED-BACK`. Going back would only lose data. If the alert says `FAILED`, or a later update
  refused because an earlier update's journal is still open or damaged, run the block in
  [Find the update and its backup](#find-the-update-and-its-backup) and close it with
  `& $node "$runner\host-deploy-runner.mts" close-journal $digest stayed` (if `close-journal` says
  the journal is already ended, that is fine; there is nothing left to end).
- **The receipt says the update broke off before it stopped Cairn: do not go back.** The old build
  is still installed. This also applies when the receipt gives a reason preparation could not repeat,
  such as a missing or mismatched go file, a reached repeat limit, or a runner that did not pick up.
- The host cannot be reached: going back does not help. Check that the machine is on and online and
  that its SSH service answers.
- Only the public address fails: going back does not help. Look at the tunnel task and Cloudflare.
- The address answers without sign-in: going back does not help. First check the address that the
  alert names: `curl.exe -s -o NUL -w "%{http_code}" <address>/healthz`. Only `200` means open;
  `302` leads to the sign-in page. If it is open, close it now, then fix its Cloudflare Access
  application: `Stop-ScheduledTask -TaskPath '\' -TaskName cairn.tunnel`. The `curl.exe` line must no
  longer print `200`. Members disconnect until you start the task again.
- If the sign-in mode differs, check `sidecar.access` in `config.json`. In the watchdog's `stateFile`,
  set `deploy.accessVerification` to `"local"` for an intentionally local-only host or `"on"` for
  a host protected by Cloudflare Access. For a held record (`deploy: null`), set `accessVerification`
  at the top level. A missing mode defaults to `on`.
- The watchdog cannot check: going back does not help. The alert names what it could not read.

Go back only when Cairn does not work on the new release.

## Find the update and its backup

If you updated by hand after the last update by the update tool, this page does not apply: follow
[Rollback](reference.md#rollback). If a member already runs the newer release,
[move members back first](reference.md#rollback).

**Restoring puts back Cairn's settings, stores, tasks and release from before the update.** The corpus stays
as it is.

If Windows restarted, sign in and let automatic recovery finish. The runner can repeat interrupted
preparation. After stopping tasks, it can repeat a step within the same Windows boot when the
remaining steps fit. If it cannot repeat, it starts the old tasks before installation, or restores
the saved state and checks the old release after installation begins. Its receipt says what happened.

If the receipt names a canary pane, verify it belongs to the update before closing it in Herdr.

No update task may be `Running`. An update can wait up to 62 minutes for a review judge. Let the
update finish before stopping the tunnel or starting the restore:

```powershell
Get-ScheduledTask -TaskName 'Cairn-deploy-runner', 'Cairn-deploy-resume' | Format-Table TaskPath,TaskName,State -AutoSize
```

`No MSFT_ScheduledTask objects found` means the machine has no such task, which is fine too.

An update that died has no receipt. If a refusal named a 64-character digest, put it in `$digest`
first; otherwise find the newest run whose journal did not end `refused` (an unreadable journal
counts too):

```powershell
$runner  = "$env:USERPROFILE\.local\cairn-deploy-runner"
$plan    = Get-ChildItem "$runner\private\*.stores\restore-plan.json" -ErrorAction SilentlyContinue | Select-Object -First 1
$digest  = ''  # paste the 64-character digest from the refusal, if one was named
if (-not $digest) {
  $digest = (Get-ChildItem "$runner\private\runs" -Directory -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending |
    Where-Object {
      $jp = Join-Path $_.FullName 'journal.json'
      if (-not (Test-Path $jp)) { return $false }
      try { (Get-Content $jp -Encoding UTF8 -Raw | ConvertFrom-Json).end -ne 'refused' } catch { $true }
    } | Select-Object -First 1).Name
}
if ($plan) { $digest = $plan.Directory.Name -replace '\.stores$' }
$goFile  = "$runner\go-$digest.json"
if (-not (Test-Path $goFile)) { $goFile = "$runner\go.json" }
$go      = $null
if ($plan) { $go = (Get-Content "$($plan.Directory.FullName)\update.json" -Raw | ConvertFrom-Json).go } elseif ((Get-FileHash $goFile -Algorithm SHA256).Hash -eq $digest) { $go = Get-Content $goFile -Raw | ConvertFrom-Json } else { 'STOP: this go file belongs to another update' }
$go.target.sha
$go.rollback.sha
$backup  = "$runner\private\$digest.stores"
$release = "$env:LOCALAPPDATA\Cairn\tools\releases\cairn-$($go.rollback.sha)"
$new     = "$env:LOCALAPPDATA\Cairn\tools\releases\cairn-$($go.target.sha)"
$node    = "$env:LOCALAPPDATA\Cairn\tools\node-v$((Get-Content "$new\package.json" -Raw | ConvertFrom-Json).engines.node)\node.exe"
Test-Path $backup, $release, $new, $node
Get-Content "$runner\private\runs\$digest\journal.json" -Raw -ErrorAction SilentlyContinue
Get-Content "$runner\receipts\$digest.steps.jsonl" | ForEach-Object { ($_ | ConvertFrom-Json).step }
```

- At `STOP`, or an error instead of a SHA, stop here.
- `$go.target.sha` must begin with the release named in the alert. If it does not, stop. With an unfinished restore, go on:
  it comes first, and a later alert can name another update.
- `$go.rollback.sha` is the old release.
- All four paths must be `True` for a restore.
- **The third path, the new release, is `False` and a refusal named a damaged journal:** do not
  restore. The update died before it changed anything. Close its journal with the Node program that
  the update task uses, then stop here:

  ```powershell
  $node = (Get-ScheduledTask -TaskPath '\' -TaskName 'Cairn-deploy-runner').Actions[0].Arguments.Split('"')[1]
  & $node "$runner\host-deploy-runner.mts" close-journal $digest stayed
  ```
- **No backup folder:** do not restore. The update stopped before it changed the stored data.
- **The journal confirms installation had not begun and there is no switch intent:** follow the
  [task restart checks above](#do-you-need-to-go-back).

## Steps

Use the same window.

1. If this machine runs the Gemini gateway, turn its page off.

   ```powershell
   & "$env:LOCALAPPDATA\Cairn\bin\cairn.cmd" model-gateway close gemini
   ```

   It prints `Gemini page is off.` If it fails, go on: going back matters more.

2. Disable the minute recovery task, then wait for any running update or recovery to finish.
   Stop Cairn's tasks only after both are idle. Herdr and its agents keep running.

   ```powershell
   if (Get-ScheduledTask -TaskPath '\' -TaskName 'Cairn-deploy-resume' -ErrorAction SilentlyContinue) {
     Disable-ScheduledTask -TaskPath '\' -TaskName 'Cairn-deploy-resume' -ErrorAction Stop
   }
   if (Get-ScheduledTask -TaskPath '\' | Where-Object { $_.TaskName -in 'Cairn-deploy-runner','Cairn-deploy-resume' -and $_.State -eq 'Running' }) {
     throw 'Wait for the update and recovery tasks to finish, then retry this step.'
   }
   ```

   Once both tasks are idle, run the block below.

   ```powershell
   $list    = "$runner\private\$digest.stopped.json"
if (Test-Path $list) {
    $before = (Get-Content $list -Raw | ConvertFrom-Json).tasks
} else {
    if ((Get-FileHash $goFile -Algorithm SHA256 -ErrorAction Stop).Hash -ne $digest) { throw 'This go file belongs to another update' }
    $before = (Get-Content $goFile -Raw | ConvertFrom-Json).expectedTasks
}
$before  = @($before | Where-Object { $_ -and $_ -ne 'cairn.herdr' -and $_ -notlike 'cairn.backup-*' })
   $running = (Get-ScheduledTask -TaskPath '\' -TaskName 'cairn.*' | Where-Object State -eq 'Running').TaskName
   $tasks   = @($before) + @($running) | Where-Object { $_ -and $_ -ne 'cairn.herdr' } | Select-Object -Unique
   $tasks | ForEach-Object { Stop-ScheduledTask -TaskPath '\' -TaskName $_ }
   ```

   The first list is what the update stopped. If the list is missing, the original go file supplies it.
   If you had to wait for an update and know a task from the go file had already stopped by its last
   check before the update stopped services, remove that task from the fallback start list.
   The second list is what runs now, because the restore refuses beside a running task.

   If the restore names another program that still runs, stop that one too.

   Wait until this prints nothing (8420 is the sidecar's port unless you changed it):

   ```powershell
   Get-NetTCPConnection -LocalPort 8420 -State Listen -ErrorAction SilentlyContinue
   ```

3. Restore the backup with the new release's own command, because the installed `cairn` may still be the old one.
   Go on only if it succeeds.

   ```powershell
   & $node "$new\packages\cli\dist\bin.js" host-state restore $backup
   ```

   What you entered after the update stays. If the update changed the form of such a file, the restore
   prints `<name> went back. The update changed its form.` Enter that again after step 4.

   If it prints `Herdr's task went back. Restart it.`, also stop `cairn.herdr`. This ends its agents'
   panes.

   `Restore blocked by changes in <store>.` means that Cairn was used after this update.
   Nothing was changed. If the new release works, stay on it and start the stopped tasks:

   ```powershell
   $tasks | ForEach-Object { Enable-ScheduledTask -TaskPath '\' -TaskName $_; Start-ScheduledTask -TaskPath '\' -TaskName $_ }
   & $node "$runner\host-deploy-runner.mts" close-journal $digest stayed
   ```

   If `close-journal` says the journal is already ended, that is fine; there is nothing left to end.

   If it does not work, run the command that the restore printed, with `--replace-changed`. It goes back and
   keeps each changed file beside the saved one. Read first
   [what comes back with it](reference.md#rollback).

4. Start only the tasks in the first list from step 2, and start `cairn.herdr` if you stopped it in step 3.

   ```powershell
   $before | ForEach-Object { Enable-ScheduledTask -TaskPath '\' -TaskName $_; Start-ScheduledTask -TaskPath '\' -TaskName $_ }
   ```

5. Check that it worked. Run the three commands in
   [Do you need to go back?](#do-you-need-to-go-back) again. Check for `ok`, the old release, and
   the tasks you started in step 4 `Running`. Then end the update's journal so the next update can
   run (if the journal was damaged, this keeps the damaged copy beside it under another name):

   ```powershell
   & $node "$runner\host-deploy-runner.mts" close-journal $digest went-back
   ```

   If `close-journal` says the journal is already ended, that is fine; there is nothing left to end.

## If the restore fails

The lines of a restore that Cairn ran by itself are in the update's result and its steps, in the same window:

```powershell
(Get-Content "$runner\receipts\$digest.json" -Raw | ConvertFrom-Json).reason
Get-Content "$runner\receipts\$digest.steps.jsonl" | ForEach-Object { ($_ | ConvertFrom-Json).reason }
```

If the restore says `Nothing was changed.`, do what its last lines say.

If it stopped halfway, Cairn is still stopped. Do not start its tasks: its files may be half old and half new. Do what
the restore's last lines say. Usually that is the same command again, and it goes on where it stopped.

If it keeps failing, leave Cairn stopped. Nothing is lost: `$backup` and the host's own files are both there.
Keep both. Automatic rollback for an interrupted update has at most two restore attempts within its
saved time budget. Signing in can wake recovery while it still has time. If it runs out of attempts
or time before restoring the files, follow the manual restore steps. Older restores without an
update recovery record can still retry when you sign in. For help, open an issue in Cairn's GitHub
repository with the lines the restore printed. Keep files from those folders private.

While a restore is unfinished, the next update refuses with `an earlier restore is unfinished` and names a
`restore-plan.json`. If you repaired Cairn by hand and it works, delete that one file.

## What the watchdog says afterwards

While you work, it may alert once that Cairn does not answer. If the update had finished, or was
held, it then alerts once that Cairn serves the wrong build, because its record still names the new
release. After an update that ended `FAILED` or never finished, it accepts the old release and says
nothing.
