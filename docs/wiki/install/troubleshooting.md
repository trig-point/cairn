# Installation troubleshooting

[Install overview](../onboarding.md)

## Download and unpack problems

These apply to the first step on the [macOS](macos.md#get-the-bootstrap) and [Windows](windows.md#get-the-bootstrap) pages.

- **The checksum doesn't match.** Download both files again.
- **On a Mac, the check says `no matches found: cairn-bootstrap-*.tar.gz`.** Safari unpacked the bundle to `.tar`, so its checksum no longer matches. Use the `curl` command on the [macOS page](macos.md#get-the-bootstrap).
- **Edge shows the bundle's name ending in `.tar`, with the type Compressed Archive Folder.** Leave it as is; the saved file keeps its full `.tar.gz` name.

## Windows file ownership

If you cloned, built or installed herdr in an elevated window, Administrators own those files. If a
later step fails because of file ownership, clone again from a normal window. If a Cairn config file was
written from an elevated window, Cairn can refuse to read it. Change the owner of just that
file. Use one `icacls` call per file, because `icacls` rejects several files in one call with `Invalid parameter`:

```powershell
icacls "$env:USERPROFILE\.config\cairn\config.json" /setowner "$env:COMPUTERNAME\$env:USERNAME"
```

## Missing cloudflared

If the install can't find cloudflared, it stops with:

```text
cairn: cannot resolve cloudflared; CLI status is present only, never logged in; nothing was written
```

## Windows SSH tool paths

Fresh setup checks for the Windows OpenSSH Client at `$env:SystemRoot\System32\OpenSSH\ssh.exe`. If setup asks for it, install **OpenSSH Client** from **Optional features** in Windows Settings.

If you are repairing SSH tools for an older GitHub-backed corpus install, `ssh`, `ssh-keyscan` and `ssh-keygen` should all resolve. If one is missing, add Git's SSH folder to your PATH. Git for Windows includes them; the [bootstrap](windows.md#get-the-bootstrap) checks for Git but doesn't install it.
For the standard system-wide Git install, add its SSH folder to this shell and to your user PATH:

```powershell
$gitSsh = "$env:ProgramFiles\Git\usr\bin"
if (-not (Test-Path "$gitSsh\ssh-keyscan.exe")) { throw 'Locate the Git installation before continuing.' }
$env:Path = "$gitSsh;$env:Path"
[Environment]::SetEnvironmentVariable('Path', "$gitSsh;" + [Environment]::GetEnvironmentVariable('Path', 'User'), 'User')
Get-Command ssh, ssh-keyscan, ssh-keygen | Select-Object Name, Source
```

If Git was installed for your user only, set `$gitSsh` to `$env:LOCALAPPDATA\Programs\Git\usr\bin` instead.
The command should print all three tool paths and exit 0. If you can't find Git's SSH tools, stop.

## Service PATH

Check where each tool resolves. On Windows, run `Get-Command herdr, claude, codex, agy | Select-Object Name, Source`, and on a host also `Get-Command cloudflared | Select-Object Name, Source`. Each tool that setup installed should print a path. On macOS, ask your login shell, since that's where the install looks:

```bash
"$SHELL" -l -i -c 'command -v herdr cloudflared claude codex agy'
```

It should print an absolute path for each tool you installed. Run the Cairn install from
a shell where the agents you use resolve, because macOS launchd doesn't read your shell profile. If the
connector's service environment doesn't say which CLIs are installed, it reports Claude Code and Codex. Once the services
start, the installer checks that the connector reports installed Claude Code and Codex as present, or Gemini if it's the only one. If the service's PATH
is missing one of them, readiness fails even though the service is running:

```text
connector did not report recorded agent CLI present: <kind>
```

## Gateway client port in use

`gateway-client-port-in-use` names the agent and local port. If the system can identify the process holding the port, setup names it too. Setup leaves the existing connector running.

Choose a free local port from 1024 to 65535. With `cairn` already on PATH, rerun setup with `--claude-gateway-port <port>`, `--codex-gateway-port <port>` or `--gemini-gateway-port <port>`. Give each agent its own port. If you are installing with an answers file, set the port in `gatewayClientPorts` and rerun the installer with that file. Setup saves your choices for new agent launches. The defaults are 13456 for Claude Code, 12455 for Codex and 18317 for Gemini. Pass a default explicitly to switch back to it.

Use these flags when the model gateway runs on another machine. Keep any `--join`, `--answers`, or adoption flags from the original command.

## Codex keeps reconnecting on a member

`Cairn gateway down on 127.0.0.1:<port>` means the connector or the gateway isn't answering. Codex keeps retrying. Start the connector, or bring the gateway back, and Codex continues.

## Model gateway flags

If a member's gateway flag doesn't match what the host chose, the member stops with one of these lines:

| The member says | Because |
| --- | --- |
| `This fleet uses each machine's own logins; rerun without --model-gateway.` | The host chose own logins. |
| `The fleet's gateway machine is <gateway node>; rerun without --model-gateway.` | Another machine runs the balancers. |
| `This machine is the fleet's gateway machine; rerun with --model-gateway.` | The host named this machine. |
| `The host has not recorded a model gateway choice; rerun without --model-gateway.` | The host has no saved gateway choice. Rerun the host install first. |

## Member can't read the corpus

Members read the [corpus](corpus.md) through the host, so they have none while the host is down
or can't be reached. A member's agents then get an error such as `host-unreachable` or
`host-corpus-restarting`, and member setup stops at `member-install` or `member-corpus-read`. Get the host running and connected, check that its row is live
in the web app, then run `cairn setup` on the member again.

## herdr signing

If the login keychain is locked, signing exits 1 and prints the keychain's path and how to recover it by hand:

```text
login-keychain-locked <login keychain path>
Open Keychain Access and manually unlock the named keychain only if its password is known. Otherwise recover access using macOS keychain recovery guidance. Resetting can lose stored secrets and is outside this command. Never replace an unseen identity.
Installed binary and keychains unchanged.
```

Follow those steps, then check in Keychain Access that the exact certificate and private key are there.
If signing created the identity and then refused to sign, the output names the identity it left in
place, with its SHA-1 and keychain. To remove it, find that SHA-1 in Keychain Access, then delete
that certificate and its matching private key. Look at it before you create another identity.

If signing reports `signing-pending`, run `cairn sign-herdr --discard-pending` from the same macOS account.
Cairn checks the certificate and private key against the saved fingerprint. If Cairn announces a trust
removal dialog, approve it only for the named signing certificate. If the command refuses, keep the
marker and files and follow the printed reason.

If discard reports `identity-trust-remains`, a user trust setting still names the pending certificate.
If that certificate is still in Keychain Access, open it, expand Trust and choose Use System Defaults.
If the certificate is gone, export your user trust settings, remove that SHA-1 and import the result.
macOS asks for your password before it changes trust settings.

```bash
security trust-settings-export /tmp/user-trust.plist
plutil -remove trustList.<SHA-1> /tmp/user-trust.plist
security trust-settings-import /tmp/user-trust.plist
```

If discard reports `identity-key-uncomparable`, Cairn found an RSA-PSS certificate it cannot compare
with the pending private key. In Keychain Access, delete the certificate with the pending SHA-1 and its
private key, then rerun `cairn sign-herdr --discard-pending`.

If signing reports `swap-pending`, keep the marker and the files it names. The refusal reports
which recorded identity matches the installed target. Do not rerun signing or remove those files
while swap repair is pending.

If signing installed the signed binary and only the cleanup afterwards failed, the refusal says
so. If that same run also created the identity, it ends by naming the identity to keep:

```text
signed-cleanup-failed signed file installed; target=<herdr path>; rollback=<rollback path>; lock=<lock path>
Inspect the printed installed, rollback and pending paths before repair. Remove only recorded leftovers when no signer/updater is active; do not blindly restore or rerun creation.
Identity now signs herdr: SHA-1=<SHA-1> keychain=<keychain path>
Keep this certificate and its matching private key.
```

Don't delete that identity. The installed herdr is signed with it, and the next re-sign after an
upgrade reuses it. A new identity may need a fresh Screen Recording grant. Remove only the
leftover files the refusal names, and only while nothing is signing or updating herdr.

### Known issues and workarounds

- At the root of the folder browser, **use this folder** can leave the working directory empty.
  Type the full path into the spawn form instead, such as `C:\Users\yourname\project`.
- **Behind master** means the agent config installed on a machine is not the newest one. The hourly sync
  installs it; check that the sync runs on that machine.
- **Agent config sync failed** means the last sync on a machine failed. The **Agent config** row shows the
  reason.
- **Software out of date** means a machine's Cairn build, Claude Code or Codex differs from the
  host's. Compare `cairn --version`, `claude --version` and `codex --version` on both machines, then update the
  older one. Lane starts accept any Codex at or above the required version; a lower one is refused with
  `Codex <version> or newer required`.
- After its first prompt, a Windows Claude
  agent page can show **Waiting for the spawned occurrence to appear in the live roster.**. Open that agent again from the rail.
- F2 can type `OQ` instead of opening the
  agent's view. Delete that text before you send a prompt, and avoid F2 until this is fixed.

## Windows install refusals

Use a normal PowerShell window on the machine itself. An administrator's OpenSSH session can be elevated, and any window opened from an elevated one is elevated too. Files you create there may be owned by Administrators; see [ownership repair](#windows-file-ownership).

The installer refuses to run with an elevated administrator token, with a HOME, release checkout or Node path that isn't on a
local drive, or in any herdr session other than the default. Every one of these refusals happens before anything is written.

## Member admission

Open the host's Cairn web app and approve the machine whose comparison code matches the member's
screen. Leave setup running; browser approval can take up to ten minutes from the first pending
acknowledgment. If the wait expires, rerun the same installer command, then approve the new request in the web app.
The services stay installed, and setup keeps the same machine credential.

A pending approval reports `not admitted: approval pending` followed by the rerun command.
A refused browser join reports `not admitted: the host refused the join request` and prints
`Rerun with --print-admit-line for terminal approval.` For a host without browser access, press Ctrl+C on the waiting member. Rerun
`sh install.sh` or `install.ps1` with the same options plus `--print-admit-line`.
Run the printed command on the host. If the host is still in setup, replace
`cairn admit` with the staged command the host prints and keep the arguments
from the member. Keep the reusable credential out of messages and shared files. A credential file alone does not prove admission.

## Cloudflare checks

Seeing your tunnel in `cloudflared tunnel list` doesn't prove the public hostnames work. On `/healthz`, `"accessVerification":"local"` means this host signs browsers in itself, with `cairn open`; on a Cloudflare install it means the Access settings are missing. `"off"` means the sidecar isn't checking the browser's Access sign-in. A redirect or an authentication response means you need to sign in through the browser. If verification stays off or local, check the team domain and audience tag again, and check the exact-email policy in the dashboard.

## Signing in without Cloudflare

| The page says | What to do |
| --- | --- |
| Code used or expired. Run cairn open. | A code works once and for 60 seconds. Run `cairn open` again. |
| No answer. Run cairn open. | The host didn't answer. Check that the Cairn host service runs, then run `cairn open` again. |
| No answer from the host. Check that Cairn is running. | Start the Cairn host service if it has stopped. The page keeps trying. |
| This browser can't keep the sign-in | Allow the page to store data, or leave the private window. |
| Host unavailable. Sign-out finishes when it’s back. | This browser has signed out. Leave the page open or reopen it after the host recovers so it can finish signing out. |
| Restore access to local-sign-ins.json, then run cairn open. | Restore the host account's read and write access to `local-sign-ins.json` in the host state folder, then run `cairn open`. If a directory took the file's place, move it aside first. |

## Fleet and service checks

On macOS, inspect the services on the machine with the problem. Members have no sidecar
or tunnel service:

```bash
launchctl print gui/$(id -u)/cairn.sidecar
launchctl print gui/$(id -u)/cairn.tunnel
launchctl print gui/$(id -u)/cairn.herdr
launchctl print gui/$(id -u)/cairn.connector
```

If you installed with `--launch-daemon`, use `launchctl print system/cairn.herdr` and `launchctl print system/cairn.connector` for those two services.

On Windows:

```powershell
Get-ScheduledTask -TaskName 'cairn.*' | Get-ScheduledTaskInfo
```

Check that the expected services are loaded. Browser health alone doesn't confirm member
admission or agent replies; run the [final check](final-check.md) for those.
A command-line HTTP request doesn't share your browser's Access sign-in, so check
`https://<browser hostname>/healthz` in the signed-in browser.

If an agent is missing, run `herdr agent list` on the machine where you expect it.
Cairn can show only agents registered with that machine's herdr. A lane started through SSH
may have registered on a different machine; check its herdr list too.

## Connector restart

If your shell can't find `cairn-connector`, run the installed connector with the bootstrap's
Node on that machine. These commands read the installed release folder from
`checkout.json`; you don't need to find the folder yourself.

On macOS, in Terminal:

```bash
release=$("$HOME/.local/share/cairn/tools/node-v22.23.4/bin/node" -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).checkout' "$HOME/.local/share/cairn/tools/checkout.json")
"$HOME/.local/share/cairn/tools/node-v22.23.4/bin/node" "$release/packages/connector/dist/bin.js" restart
```

On Windows, in a normal PowerShell window:

```powershell
$release = (Get-Content -LiteralPath "$env:LOCALAPPDATA\Cairn\tools\checkout.json" -Raw | ConvertFrom-Json).checkout
& "$env:LOCALAPPDATA\Cairn\tools\node-v22.23.4\node.exe" (Join-Path $release 'packages\connector\dist\bin.js') restart
```

Wait for the machine's row in the web app to come back before starting more work.

## Recover panes after a herdr restart

Restart the connector as in [Day two](day-two.md#restart-the-connector), then list and rename
any restored agents that have lost their names:

```text
herdr agent list
herdr agent rename <pane> <name>
```

The fleet hides unnamed agents. A pane that ran a plain program comes back as a shell;
rerun that program with `herdr pane run <pane> "<the program that pane ran>"`.
Check the machine's row in the web app after recovery.

## Upgrade recovery

If the launcher says `cairn: Installed binary changed; rerun the bootstrap.`, run the
bootstrap from the downloaded bundle again. Source edits don't update the installed release.
Let setup finish before restarting services: it fills in required config fields.

When an install moves saved web-build or corpus-bundle paths, it prints a `Moved` line.
If it stops and names those paths instead, run `cairn install --role host --overwrite` on
the host, or `cairn install --role member --overwrite` on the member. The install also repairs a
Cairn-owned Claude corpus registration that still points to the previous folder.

If setup or install stops with `Herdr would restart (<cause>), which ends its panes.`, finish or save
the work in your agent panes, then rerun the same command with `--restart-herdr`.

A `cairn install` rerun reads saved flags; leave out flags you don't need to change.
The host keeps its saved node ID, and an explicit `--node-id` must match it.
The gateway member still needs `--model-gateway`. See [Install flags](reference.md#install-flags).
On Windows, stay logged on and keep the [WSL holder](reference.md#windows-wsl-gateway) running
if Docker uses WSL.

## This machine stopped as host

Each machine records the host you chose in `host-record.json` in Cairn's state folder
(the `cairn` folder in `.local/state` under `~`, or `XDG_STATE_HOME/cairn` if set). The newest entry decides. A machine starts as host
only if that entry names it.

If the sidecar log says `Stopped: <machine> answers as host (number 4)`, your public address reached another machine
whose record is at least as new as this one's. This machine no longer runs as host or writes to the corpus, and
a restart doesn't clear that.

The stopped machine tells the host, and the host's page shows an operator ask, `<machine> stopped as host`. The ask clears
when you remove the machine or join it again. If you close it, it stays closed. After you move the host, a machine that is
still stopped is shown again. `cairn setup check` on the stopped machine says whether the host was told. If the host
doesn't know the machine's credential, for example one restored from an old backup, it refuses the report and shows no
ask; the stopped machine's connector log gives the reason.

First find out which machine should be host. Look at both machines' records, and check in Cloudflare which
machine's tunnel your connector address uses. This is your decision, so make the change yourself.

- **The other machine is right.** Leave this one stopped. To keep using it, [uninstall](day-two.md#uninstall)
  Cairn and add it again as a member.
- **This machine is right.**
  1. Stop Cairn on the other machine and point the address back at this machine's tunnel.
  2. On this machine, open `host-record.json`. If the last `host` entry has the `outcome` `open` or `started`, change it
     to `went-back` and remove `receiverKey` from that entry.
  3. Add an entry at the end of `entries`. For its `number`, take the highest number for this role, from the message or
     from the file, and add one. `at` is the current UTC time. `machine` and `previousMachine` are node IDs: each
     machine's is `daemon.nodeId` in its Cairn config.

     ```json
     { "role": "host", "number": 5, "machine": "this-machine", "previousMachine": "other-machine",
       "at": "2027-01-15T18:30:00Z", "by": "you", "how": "terminal", "outcome": "done" }
     ```

  4. Run `cairn role-move end`, which removes what is left of an unfinished move. `No move is running.` is fine too. If
     it says `Can't end it` and names the other role, settle that role first with its own section:
     [host](#this-machine-stopped-as-host) or [gateways](#no-move-can-start).
     If it says that the move still goes back, waits or finishes, and the machine it waits for won't come back, give the
     move up with the command it prints. It then says what you have to start yourself.

  The sidecar starts at its next retry: within about 10 seconds on macOS and a minute on Windows. If a Windows
  machine has been stopped for more than 16 hours, sign out and back in. The old `host-fault.json` no longer
  counts, so you can leave it.

`Can't read <file>` means that file is damaged or other accounts can open it. Fix the file; don't delete it.

## This machine doesn't run the gateways

A gateway machine stops serving when your record names another machine for the gateways. Agents
and review seats on it then refuse to start with `<machine> runs the gateways.`,
`Gateways are moving.`, `Can't read <path>.` or `The gateway ports did not open.` The connector log has a line that starts `model gateway: closed`. You get an
ask that names it, another if a gateway container still runs there, and machines that only use the gateways aren't affected.

The record is `host-record.json` in Cairn's state folder. The connector also stops when the host
names another gateway machine at a contact, and keeps that in `gateway-fault.json` beside the record,
so it stays stopped after a restart. It serves again once the record has that move or a newer one.

An old disk that was put back and can't reach the host is noticed only at its next contact with the
host.

If the record can't be read when the connector starts, nothing of the gateways opens until it can.
After you repair the file, the gateways open within five minutes, without a restart.

## An install says something is moving

`Gateways are moving to <machine>.` or `Host is moving to <machine>.` means this machine's record has that move open.
Until it is over, nothing is installed, updated or set up here.

- **The move is running.** Wait for it. `cairn role-move status` on the host names the step it is at.
- **The move is over, but this machine was off when it ended.** Connect the machine to the host. It then takes the
  outcome from the host by itself.
- **The host is gone.** Open `host-record.json` in Cairn's state folder and find the entry with the `outcome` `open` or
  `started`. Change it to `done` if the new machine took over, or to `went-back` if it didn't. Remove `receiverKey` from that entry.

If the Update line on the page says `Can't tell whether a move is running`, the host can't read its record. The sidecar log
names the file.

## No move can start

Run `cairn role-move status` on the machine running the move to see its current step and any pending request.

- Before the host records `started`, run `cairn role-move go-back`. The move program confirms the rollback on the new machine, the host, and the old machine before it restarts the old side.
- If the move journal cannot be read, `status` shows when the file last changed. When the record still says `open`, run `cairn role-move end` on the old host for a host move, or on the host for a gateway move. Confirm the named move once. Without a terminal, copy the `cairn role-move end --recover-open <id@recordAt>` command from `status`. Check that the old side is running and look for an incomplete copy on the new machine. The command refuses while the move program is active or the record says `started`.
- When `end` can clear a damaged journal, it prints where it kept the original file. Keep that copy if you need to investigate the failure.
- If the move has switched and is waiting for the old machine to answer, copy the `cairn role-move end-wait <id@startedAt@recordAt>` command from `status`. The reference includes the journal and host record times so a command copied before a restore cannot finish a different move. The unreachable old machine's record stays `open` or `started` and blocks it from starting.
- If the record says `started` and the new machine is lost for good, run `cairn role-move end --new-lost` on the machine that holds the record. Confirm the destination and move number. Without a terminal, copy `cairn role-move end --new-lost <id@recordAt>` from `status`. The record timestamp ties the confirmation to this move even if a restored record reuses the number. The command closes the move and gives the old machine the role at the next number. Any newer data left on the lost machine is unavailable.
- Check that the old service is running and that the fleet reaches it. For a host move, the shared uplink address must answer from the old host. For a gateway move, the host must point at the old gateway and restart its sidecar so its next announcement carries the new number. If the old gateway is a separate machine and its record is stale, stop its gateways, back up its record, and copy the two gateway entries from the host for this recovery into its record. Replace the matching move entry and add the new one. Preserve entries for other moves and roles. Start the old gateway and verify it serves.
- The newer announcement blocks the returning machine when it starts or restarts and hears from the fleet. A machine can still start from its old record while offline. If the lost machine kept running during a network partition, stop its host or gateway service or block its access to the role's clients before reconnecting it. Keep a recovered machine away from those clients until it has taken the newer announcement or been reinstalled as a member.
- If a pending request cannot finish and `status` offers `cairn role-move end --give-up <move-id>`, use that exact command to clear the unfinished move. Follow the cleanup instructions it prints before starting either side. If the move has no registered or loaded service, `cairn role-move end` can clear a pending request where the host record allows cleanup.
- Run `cairn role-move end --cleanup-gateways` on each machine it names. If the machine still shows the move as open, reconnect it to the host and wait for the ended record. If it has its own unfinished journal, run `cairn role-move end` there first. To keep the current files and clear an ended move's saved plan, run `cairn role-move end --discard-gateway-role-plan`.
- If cleanup says the saved plan cannot be read, deleting the plan file named in the error clears the plan and leaves the role files as they are.

The sidecar log has a line such as:

```text
model gateway: no move can start: laptop knows mini for gateways (number 5); this host's record has studio (number 3).
```

`laptop` followed a newer move than this host has in `host-record.json`. This usually means the host was
restored from an old copy. The host refuses to move the gateways until you tell it which machine runs them.

A move that has already begun can stop for the same reason. Then `cairn role-move status` names the machine that runs the
gateways and points here, and `cairn role-move end` refuses. Take the number from its `Reason` line in step 4; step 5 then
clears the stopped move away.

1. Find out which machine runs the gateways now. In this example it is `mini`.
2. If this host has gateways of its own and step 1 names another machine, run `cairn model-gateway stop` on the host.
   Otherwise two machines use the same accounts.
3. On the host, open `host-record.json` in Cairn's state folder (the `cairn` folder in `.local/state` under `~`, or
   `XDG_STATE_HOME/cairn` if set). If the last `gateways` entry has the `outcome` `open` or `started`, change it to
   `went-back` and remove `receiverKey` from that entry.
4. Add an entry at the end of `entries`. For its `number`, take the highest number for this role, from the message or
   from the file, and add one. `at` is the current UTC time. `machine` is the node ID of the machine from step 1.
   `previousMachine` is the machine that the message names for this host's record, or `null` if it says `has no entry`.

   ```json
   { "role": "gateways", "number": 6, "machine": "mini", "previousMachine": "studio",
     "at": "2027-01-15T18:30:00Z", "by": "you", "how": "terminal", "outcome": "done" }
   ```

5. Run `cairn role-move end`, which removes what is left of an unfinished move. `No move is running.` is fine too. If
   it says `Can't end it` and names the other role, settle that role first with its own section:
   [host](#this-machine-stopped-as-host) or [gateways](#no-move-can-start).
   If it says that the move still goes back, waits or finishes, and the machine it waits for won't come back, give the
   move up with the command it prints. It then says what you have to start yourself.
6. If you stopped gateways in step 2, run `cairn model-gateway stop` again. It starts nothing, and because the record
   now names another machine, the gateways stay stopped after a restart of the computer. Do this before step 8, which
   drops a saved Docker address.
7. On a machine that uses the gateways now, not on the host, open Cairn's `config.json` (in the `cairn` folder in
   `.config` under `~`, or `XDG_CONFIG_HOME/cairn` if set). Note the address in `connector.modelGateway.relayUrl`
   without `wss://`: that is the relay hostname. The host's own copy can be too old.
8. On the host, run this with the machine from step 1. The host node is `daemon.nodeId` in the host's `config.json`. The
   install keeps the other settings. If it asks for agent kinds, choose the ones the fleet has.

   ```text
   cairn install --role host --node-id <host node> --model-gateway-machine <machine from step 1> --relay-hostname <relay hostname> --overwrite
   ```

9. Restart the computer.
10. Wait until the machine from step 1 is connected. Then run this in the `logs` folder of the host's state folder. On
    Windows, look for the same lines in the two files.

    ```text
    grep "model gateway:" sidecar.log connector.log
    ```

    The last line with `now using` contains `now using mini (number 6)`. Old `no move can start` lines stay in
    `sidecar.log`. If moves were still refused, a new one would contain `this host's record has mini (number 6)`.

If the machine that knows the newer number has left the fleet for good, [revoke it](day-two.md#revoke-a-member)
instead. `cairn revoke` refuses the host and the machine that the host's settings name for the gateways.

If the message says `Can't read` and names a `machine-reports.json` file, other accounts can open the file or its
content is damaged:

- **Other accounts can open it.** Repair its permissions.
- **Its content is damaged.** Move the file away and restart Cairn on the host. Then wait until every machine has
  connected once before you move anything, because each machine reports its number when it connects.

## Revoke recovery

A revoke from the member only counts once it prints `Registry revoked`. If it doesn't,
it prints a command to run on the host. Either way, finish on the host; the member can't
check the host's cleanup.
A revoked connector may keep relaunching until uninstall removes its service.

After the host verifies the sidecar restart, it waits for a key pass. With an offline
gateway, the wait can take up to 2 minutes 40 seconds plus 50 seconds per remaining
admitted machine. The host holds the install lock during this wait.

If registry revocation and teardown are confirmed and the gateway stayed the same,
fix the named cleanup issue, wait a minute, then run plain `cairn revoke <node>` on
the host. In that case, `Balancer cleanup confirmed` means cleanup is done, even
if the plain retry exits 1. If a plain retry reports cleanup unconfirmed, it
shows both commands. The plain command checks cleanup, and
`cairn revoke <node> --restart-sidecar` verifies teardown. If a plain retry
confirms cleanup, use the restart command to verify teardown. In every other
case, run `cairn revoke <node> --restart-sidecar`. Restore the gateway first if
it was removed.

If cleanup reports no observed gateway key, check the gateway machine:

```text
docker ps --filter name=teamclaude --filter name=codex-lb --filter name=cliproxyapi
```

Expect a running container for each gateway kind: `teamclaude` for Claude, `codex-lb`
for Codex and `cliproxyapi` for Gemini. Start Docker Desktop if needed and rerun that machine's install. For a host gateway:

```text
cairn install --role host --node-id <host node> --model-gateway-machine <host node> --relay-hostname <relay hostname>
```

For a member gateway:

```text
cairn install --role member --node-id <gateway node> --model-gateway
```

Restart its connector, wait a minute, then follow the retry command shown on the host.
Don't open balancer account stores or run `teamclaude accounts`; these can expose keys.
The registry revocation stays committed even if cleanup can't be confirmed.
