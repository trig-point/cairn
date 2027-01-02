# Tasks

Each section is one piece of work, named by what is there when it is finished. A row that waits names the ticket, release or day it waits for; a ticket that waits for anything else stands in the project Known issues. The numbers 7, 8 and 13 are not used any more.

## 1. Every agent is back after an update or a restart

Seen on real upgrades. 1.1 comes first, because an upgrade can lose every agent and still say that it is complete.

- [x] 1.1 CAI-6477 A member upgrade that restarts Herdr waits until Herdr has rebuilt its own session, then resumes the agents, and exits non-zero when one is left out
  - On Dec 21, 0 of 12 agents came back and setup said "Setup complete."; the wait is 15 seconds, and Herdr needed about 40.
- [x] 1.2 CAI-4914 A host install that restarts Herdr brings every agent back, as a member upgrade does (depends on: 1.1)
  - Solved by 1.1 and CAI-5273: a host without a model gateway updates again, proven on Windows on Dec 25.
  - Left to do: the restore is skipped without a model gateway, and any Codex agent on Windows is refused. First find out why the gateway condition exists.
- [x] 1.3 CAI-5387 A Windows host install leaves Herdr's own session restore off until every agent has answered, also after a failure (depends on: 1.2)
  - Replaced by CAI-5273: every install keeps Herdr's own restore off, and the connector brings the agents back.
  - Not to be built here: CAI-5273 replaces it. The ticket is closed when that work lands.
- [x] 1.4 CAI-6480 A Windows member upgrade ends leftover hook processes in Herdr's job instead of refusing
  - Reproduce first: the check refuses only processes whose program path it cannot read.
- [x] 1.5 CAI-5025 A Windows member upgrade replaces a Herdr that still runs under the old packaged launcher (depends on: 1.4)
  - Closed without a change: no machine runs the old launcher any more.
- [x] 1.6 CAI-4997 A Windows member upgrade repairs its own setup-check folder when that folder has an extra access entry
- [x] 1.7 CAI-5145 A host update leaves no lane dead after its model stream was cut
- [x] 1.8 CAI-6862 A notice about a stopped lane waits until its orchestrator's machine is connected

## 2. An update finishes, and can go back

- [x] 2.2 CAI-5676 The host update drops the watchdog's broken way back and refuses to start without a live watchdog (depends on: 2.3)
  - Its way back needs files that the update tool no longer writes: `launch-host-rollback.ps1` and `go-read-task.ps1` go away with it.
- [x] 2.3 CAI-6258 The deploy watchdog lives in the repository, only alerts, and alerts at once
  - The way back by hand is `docs/wiki/install/go-back.md`.
- [x] 2.4 CAI-5963 The deploy watchdog runs on a fleet machine that is always on, not on a VM that is updated itself (depends on: 2.3)
  - Decided on Dec 22: a Mac that is always on, after it has shown that it stays awake by itself (CAI-6613).
- [x] 2.6 CAI-5999 The host update accepts a Herdr pane without a name
  - It compares panes by their ID.
- [x] 2.7 CAI-3167 A finished host update deletes old staging folders and keeps the live and the previous one
  - 16 of them were on the host on Dec 22, 212 to 864 MB each.
- [x] 2.8 CAI-3845 An upgrade on a Mac or a member deletes old release folders and keeps the live and the previous one
  - About 632 MB each. The Windows host already does this; use the same code.
- [x] 2.12 CAI-6763 The deploy watchdog puts the previous release back by itself (depends on: 2.3)
  - Waits for a host that stayed broken because nobody could go back.
- [x] 2.13 CAI-6844 After a restart, the Windows sidecar starts although another program has the process ID in its old lock file
  - Seen on Dec 24 on the Windows test machine: Cairn stayed down until the lock file was deleted.
- [x] 2.14 CAI-6845 Copying the build to the host has its own time limit, instead of stopping after 2 minutes with no reason
  - Seen on Dec 24: the update stopped with 219.6 of 222.1 MB copied.
- [x] 2.15 CAI-5889 Herdr's service is not restarted by a change to a neighbouring Windows task or to an agent's CLI
  - Confirmed on three Macs on Dec 24: the same Herdr process before and after an update.
- [x] 2.16 CAI-6864 A deploy with public downloads off no longer ends with a failure line
- [x] 2.18 CAI-6947 An update keeps a Herdr that Cairn manages running when the release wants another Herdr version, and finishes (depends on: 17.5)
- [x] 2.19 CAI-6951 A Mac update keeps Herdr running when only a start script now comes before the same Claude or Codex
- [x] 2.30 CAI-5983 After a failed link-mode install on the Windows host, the install record names the release that is actually running
- [x] 2.31 CAI-5856 After the runner installs a host release, the go script runs every post-deploy check as one command and writes one clearance file
- [x] 2.32 CAI-5397 After a macOS member upgrade restores the old service, a timed-out first PID read reports "activation unconfirmed", instead of "not running" while the job runs
- [ ] 2.33 CAI-5245 A member rollback puts the CLI launcher and MCP registrations back on the old release, not only the services
  - Probably a docs change: run the old release's installer. Prove it once on a member.

## 3. A fresh setup works, and names what is wrong

- [x] 3.1 CAI-5352 When Claude's or Codex's corpus registration fails, the installer names the command, its exit code and the error
  - Covers CAI-4605.
- [x] 3.2 CAI-6639 On Windows, lane start and `cairn setup check` name a Claude that is not signed in or stands at its first-start screen
  - A new person waited 9 minutes in silence on Dec 22.
- [x] 3.3 CAI-4986 `cairn setup check` can check one machine
  - A member's last step then starts no agents on other machines.
- [x] 3.4 CAI-3494 A passing setup check records no false lease warning
- [x] 3.6 CAI-6705 An install says nothing about the corpus registration of an agent that is not installed (depends on: 3.1)
- [x] 3.7 CAI-6740 `cairn setup check` runs on a host that is updated by the deploy
  - Seen on Dec 23: the check refuses there, because only a full setup writes the record it asks for.
  - Ticked after the check has run on the live host.
- [x] 3.8 CAI-6760 `cairn setup check` says no agent was started when a start was refused, and shows its progress with `--machine-only`
- [x] 3.9 CAI-6771 `cairn setup check` says what an agent waits for instead of waiting 9 minutes
- [x] 3.10 CAI-6863 `cairn setup check` passes on a machine whose connector starts agents under a folder other than the home folder
- [x] 3.12 CAI-7045 On Windows, a value pasted during setup leaves no copy in Notepad
- [x] 3.15 CAI-5052 On macOS, agent CLI lookups through an injected runner still wait for profile workers after a fatal login-shell exit
- [x] 3.16 CAI-4868 Member setup reports done without applying a new gateway port when the host can't read its install record
- [x] 3.17 CAI-4776 Windows setup refuses an elevated shell before it looks up or runs any tool
- [x] 3.18 CAI-3723 cairn setup works from a PowerShell 7 window on Windows
- [x] 3.19 CAI-7375 `cairn uninstall` and `cairn setup` work when the folder where agents start is a Git checkout or a link
- [x] 3.20 CAI-4541 Answers-mode setup installs a gateway with verified existing sign-ins; canceled in Linear, setup asks for no sign-in any more
- [x] 3.21 CAI-7422 `cairn setup check --machine` says whose fault a failure is, notices an agent kind that vanished, and proves one tool message
- [x] 3.23 CAI-7936 Setup, updates and health checks notice when Gemini (agy) is installed without Cairn tools registered
- [x] 3.24 CAI-8235 Harborwall recognizes Claude's question about auto mode as the default, so a new Claude agent doesn't hang at it
- [x] 3.25 CAI-8261 Setup's last check names an agent's start question only a person can answer, instead of waiting nine minutes
- [x] 3.26 CAI-8283 A setup check whose agent has already ended says so, instead of warning that it may still be running
- [ ] 3.27 CAI-8328 Every start that only tests whether an agent works uses the cheapest model of its kind, never the machine's saved one
- [x] 3.28 CAI-8332 OPS (no PR): one throwaway try shows whether an ordinary user on GitHub's Windows machine can install Cairn and its service answers from the scheduled task
- [ ] 3.29 CAI-8333 Cairn's install, setup, update and uninstall no longer refuse an administrator window on Windows
- [ ] 3.30 CAI-8371 Cairn's Windows installer also runs when it is started from a PowerShell 7 window or from an agent inside one

## 4. The install pages

- [x] 4.1 CAI-6638 The Windows install page names Git's long paths setting and the firewall dialog for cloudflared
  - Covers CAI-4083.
- [x] 4.2 CAI-4021 The download step in the install pages handles a `.txt` checksum file and a long unpack path (depends on: 4.1)
  - Both happen before Cairn's own script runs. The two notes in the troubleshooting page then go.
- [x] 4.4 CAI-6972 The Windows guide says how to set up Docker in WSL for a gateway, and setup names what is missing there instead of only Docker Desktop

## 5. The operator's own machines are set up, reachable and watched

- [x] 5.1 CAI-5347 OPS (no PR): the steps to unlock and sign in to a fleet Mac after a restart are written and proven
  - Closed without more work: the steps are written, and nobody needs them now.
- [ ] 5.13 CAI-6900 A fleet machine whose disk is nearly full sends one phone alert and shows it on Fleet Health, before work there fails (depends on: 2.3)
- [x] 5.15 CAI-7081 OPS (no PR): one Run button turns Windows search on again on one fleet machine, for the Start menu and four personal folders only
- [ ] 5.16 CAI-8337 SPIKE (no PR): one restart and watchdog service in place of the separate watchdogs and restart helpers on the five machines

## 6. The install run tests what a new person gets

It installs, uses and removes Cairn on clean machines, the way a person with a new computer does.

- [ ] 6.1 CAI-3637 Install runs test both directions at once on four disposable machines: Mac host with Windows member, Windows host with Mac member
  - The Windows member test guest is ready (CAI-6486). The same pair run also proves 11.30 and 2.33.
- [x] 6.17 CAI-6876 The Windows install run waits until Defender's protection is on
- [x] 6.19 CAI-7442 Both Mac install guests bring Codex to Cairn's version before the machine check
- [x] 6.22 CAI-7597 The Windows install guests get current agents before setup: the Claude Code that a new person gets that day, and the Codex that Cairn starts agents with
- [x] 6.23 CAI-7604 Install and nightly runs work without a saved GitHub login in the test guests (depends on: 14.3)
- [ ] 6.24 CAI-7549 The install run's pair of a Windows host and a Mac member lists both machines and starts an agent on the Mac
- [x] 6.25 CAI-7773 A slow Windows install run shows which program was busy
- [x] 6.26 CAI-7743 Windows' own maintenance no longer starts in the middle of a Windows install run in the test machine (depends on: 6.25)
- [x] 6.27 CAI-8252 The install repository's "inventory" check can't turn red after all its workflow tests passed
- [x] 6.28 CAI-8258 The paired install test waits for the right Mac job, instead of giving up because a job with the same name was skipped
- [x] 6.29 CAI-8259 The Windows member test machine's own runner task no longer counts as an earlier Cairn install

## 9. The AWS install route is retired

The nightly install runs moved to test machines at home. The AWS route is retired (CAI-6029), and these tickets are canceled.

- [x] 9.1 CAI-4735 The per-run AWS Windows Install controller core exists switched off: resumable host steps, write-ahead control records and owned-resource recovery; canceled in Linear
- [x] 9.2 CAI-4742 The prospective per-run AWS Windows stack, runner document and prereq checks exist as reviewed source, apart from the live bytes setup compares; canceled in Linear
- [x] 9.3 CAI-4739 An inert guard outside the Install queue bounds a lost per-run AWS Windows controller and sweeps only that attempt's owned resources; canceled in Linear (depends on: 9.1)
- [x] 9.4 CAI-4738 The per-run AWS Windows guest serves an install runner then an uninstall runner, each bound to its own instance, stage and attempt, switched off; canceled in Linear (depends on: 9.1)
- [x] 9.5 CAI-4786 The per-run AWS Windows Install controller recovers owned resources after a crash, switched off: takeover saved durably, pruning only on terminal command proof; canceled in Linear (depends on: 9.1)
- [x] 9.6 CAI-4582 An opt-in Install run launches the per-run AWS Windows machine, exports its evidence, and terminates it; canceled in Linear (depends on: 9.2, 9.3, 9.4, 9.1)
- [x] 9.7 CAI-4569 The Windows host route uses the per-run AWS instance; canceled in Linear (depends on: 9.6)
- [x] 9.8 CAI-4574 The Windows uninstall stage runs on its own from an installed Windows image; canceled in Linear (depends on: 9.7)
- [x] 9.9 CAI-4640 A guided script removes the AWS setup for the Windows Install route without touching a live run; canceled in Linear (depends on: 9.6)
- [x] 9.10 CAI-4597 When no Windows machine can be selected, the Windows Install result says so (WINDOWS_ROUTE_UNAVAILABLE) instead of only "not tested (machine-ready)"; canceled in Linear
- [x] 9.11 CAI-4459 Installed journeys run on the Mac test host with the AWS Windows member; canceled in Linear
- [x] 9.12 CAI-4091 Cloud install runs keep failure captures on the runner and copy raw captures to a private store, with no PowerShell Direct; canceled in Linear
- [x] 9.13 CAI-4090 The cloud preflight checks the Windows machine against the contract and stops as "harness blocked" naming the failed item; canceled in Linear

## 10. Setup without a Claude or Codex sign-in

Setup asks which model gateways to run; accounts are added in Settings afterwards.

- [x] 10.1 CAI-6877 SPIKE (no PR): plan for setup without the Claude and Codex sign-in, which moves to Settings
- [x] 10.2 CAI-6881 agent-config: the test machines' sign-in check counts only switched-on Claude accounts
- [x] 10.3 CAI-6882 `cairn model-gateway update` moves a TeamClaude that has no account
- [x] 10.4 CAI-6883 A new codex-lb gets Cairn's own logins at install, so nobody has to open its dashboard first (depends on: 10.10)
- [x] 10.5 CAI-6884 A new TeamClaude starts without an account (depends on: 10.2, 10.3)
- [x] 10.6 CAI-6885 The host install writes the settings that let Settings show and add Codex accounts (depends on: 10.4)
- [x] 10.7 CAI-6886 The gateway installer asks for a Claude or Codex sign-in only when its caller says so, and a plain host install does not (depends on: 10.5, 10.6)
- [x] 10.13 CAI-6940 Setup never asks for a Claude or Codex sign-in, checks that the gateways work, and its last line names Settings (depends on: 10.7)
- [x] 10.8 CAI-6887 A gateway on a second machine is set up without a sign-in, and `cairn model-gateway login` works there (depends on: 10.13)
- [x] 10.14 CAI-6954 Setup writes the settings that let Settings on the host show and add Codex accounts of a gateway on a second machine (depends on: 10.8)
- [x] 10.9 CAI-6888 Setup asks one question for the model gateways, Gemini included (depends on: 10.8)
- [x] 10.15 CAI-7087 `cairn model-gateway login` offers the Claude sign-in when TeamClaude holds only paid keys (depends on: 10.9)
- [x] 10.10 CAI-6898 On Windows, the text of a private file reaches the shared PowerShell session as data, not as script
- [x] 10.16 CAI-6163 When a person chose Claude or Codex in setup and later cannot sign in to it, setup lets them drop that agent and continue, instead of failing the run and leaving a manual uninstall; canceled in Linear, replaced by 10.7
- [x] 10.17 CAI-6380 On Windows, decide which gateway key a store leaves behind when it runs out of time before the rename

## 11. A smooth update of the whole fleet from the page

One click on the page updates the whole fleet, and a failed update goes back.

- [x] 11.1 CAI-4429 The host knows the newest proven build and says why a machine can't take it (depends on: 11.15, 11.16)
- [x] 11.2 CAI-7362 The director can read the fleet's machines with one tool: build, state, and whether an update is available or why not (depends on: 11.1)
- [x] 11.3 CAI-7312 Update stands at its machine, shows only where a click works, and closing its terminal can't end it
- [x] 11.4 CAI-7290 A Mac whose Cairn starts with the machine updates without a password, like a Mac that starts it at sign-in
- [x] 11.5 CAI-7193 Setup's final check also starts, prompts and ends a Gemini agent, instead of "No installed agent kinds are reported" on a machine that has only agy
- [ ] 11.6 CAI-7329 "Updated" appears when the current connection reports the wanted build and agent list (depends on: 11.5, 11.3, 3.21, 11.60, 11.65)
- [x] 11.7 CAI-7324 OPS (no PR): one real review goes through a restart of a test host, and we see whether its result survives
- [x] 11.8 CAI-7330 Everything a host update can change stands on one list, and one command saves it as one set
- [x] 11.9 CAI-7360 One command puts a saved host state back as one set, and says what stayed and what went back (depends on: 11.8)
- [x] 11.10 CAI-7346 A failed host update puts the saved set and the old release back, instead of installing the old release again (depends on: 11.8, 11.9, 11.29)
- [x] 11.11 CAI-7338 A host update waits only as long as it must: no fixed pause, a review judge may finish, the server starts faster (depends on: 11.8, 11.10)
- [x] 11.39 CAI-7829 The host move and the host update keep their journal in one shared format, with one last word: "open" or "go back"
- [x] 11.40 CAI-7830 The host update writes its journal, and its sender and watchdog read it instead of counting minutes of their own (depends on: 11.39)
- [x] 11.12 CAI-7339 A host update that broke off ends by itself in a host that serves, and its way back always has its full time (depends on: 11.8, 11.10, 11.39, 11.40)
- [x] 11.42 CAI-7910 A host update that broke off goes on forward from the same step while its time still fits, instead of always going back (depends on: 11.12)
- [ ] 11.44 CAI-8115 A host update that broke off after the stop repeats that step while its full time still fits (second half of CAI-7910) (depends on: 11.42)
- [ ] 11.55 CAI-8143 A host update that broke off during its check goes on with the check while its time still fits (rest of CAI-8115) (depends on: 11.44)
- [x] 11.43 CAI-7913 A host update on a computer without a web address passes its check instead of going back (depends on: 11.12)
- [x] 11.41 CAI-7804 A host update runs every installer check before it stops Cairn, and leaves tunnel and relay running (depends on: 11.11)
- [x] 11.13 CAI-7341 After a host update nobody but the check reaches the new version until the check has passed (depends on: 11.11, 11.12, 11.41)
- [x] 11.14 CAI-7340 While the host updates itself, open pages say "Updating, back in about N minutes" and come back by themselves (depends on: 11.8, 11.3, 11.10)
- [x] 11.15 CAI-4418 A build that passed its tests gets a proof file beside it, and proven builds are never cleaned up
- [x] 11.16 CAI-7361 A proof file states how new its build is, and a test reads the needs out of a real archive
- [x] 11.17 CAI-4419 Each night the newest build is installed, started and updated on the Windows test machine without an agent
- [x] 11.18 CAI-7326 The nightly proof run starts by itself after a green install run, and a broken build shows that it can fail (depends on: 11.17)
- [x] 11.19 CAI-7379 The spawn test on Windows calls an agent stopped only when Herdr's saved session no longer names it
- [ ] 11.45 CAI-8125 OPS (no PR): prove on the Windows test host that the host program's own user can start the update task
- [x] 11.46 CAI-8126 The rehearsal before a host update does what the real start does: it upgrades the lane store on its copy, and a failed store list says why
- [x] 11.47 CAI-8127 The host update program is part of the release archive, and it can check its own files
- [x] 11.48 CAI-8128 The host update program is switched by a pointer: old and new versions side by side, the Windows task never changes (depends on: 11.47, 11.45)
- [x] 11.49 CAI-8129 The host downloads a proven build by itself and checks it before it is unpacked
- [ ] 11.50 CAI-8130 The host update program takes a request by hand: one claim, one run ID, and no run without a trace (depends on: 11.42, 11.49, 11.48, 11.46, 11.45, 11.58)
- [ ] 11.51 CAI-8131 The watchdog reads the expected build and the running update from the host's own update files (depends on: 11.50)
- [ ] 11.52 CAI-8132 The host's own update run can be read from the page's feed and by the director (depends on: 11.50)
- [ ] 11.53 CAI-8133 The host claims and starts its own update after a live click, never beside a member's update (depends on: 11.52, 11.51)
- [ ] 11.54 CAI-8134 After an update from the page the release is published, old files go, and the old way of updating still works (depends on: 11.50)
- [ ] 11.21 CAI-7332 The host updates itself from the page: one click, no second machine, and the page finds the same run again afterwards (depends on: 11.8, 11.6, 11.1, 11.11, 11.12, 11.14, 11.13, 11.10, 11.41, 11.43, 11.53, 11.54)
- [ ] 11.22 CAI-4431 After the host's update the members follow by themselves, one after the other, from the operator's one click (depends on: 11.6, 11.21)
- [x] 11.25 CAI-7374 The nightly build test fails when Cairn names a file that is not on its list of what an update can change (depends on: 11.10)
- [x] 11.26 CAI-7451 Update from the app works on a machine whose terminal shell is not zsh or Windows PowerShell
- [x] 11.29 CAI-7444 A first restore can go on over changed stores, and keeps each one beside, when the new release doesn't run either
- [x] 11.30 CAI-5232 The fleet page shows the command that updates a machine which is behind the host (depends on: 11.31)
- [x] 11.31 CAI-6723 An installed release says which build is newer, so the fleet page reads behind or ahead
- [x] 11.32 CAI-6993 A connected machine reports its operating system, and the host remembers it together with the machine's last Cairn build
- [x] 11.33 CAI-7072 A command started on a machine shows as running when only the start's reply was lost, so the operator can type in its terminal
- [x] 11.34 CAI-7073 The host builds the update command for an out-of-date machine's own system and sends it in the machine's status
- [x] 11.35 CAI-7075 The host runs one update on a machine after the operator's click and keeps its result, also when the page reloads or the machine reconnects (depends on: 11.33, 11.34)
- [x] 11.36 CAI-7074 An update asks none of the saved questions again when it is started with the new installer option (depends on: 11.34, 10.13, 10.9)
- [x] 11.37 CAI-7092 The ask card's terminal box is its own component, so the update page can use it
- [ ] 11.38 CAI-6982 An out-of-date machine gets one Update button that opens a terminal on it and runs the update there (depends on: 11.32, 11.35, 11.36, 11.37, 11.60)
  - Waits for: The next fleet update: then one click for a Mac member and one for a Windows member.
- [x] 11.56 CAI-8156 A host update saves its go-back decision before it waits, and stays open while an old child may still work
- [x] 11.57 CAI-8227 After a machine restart a host update can still go back when Herdr was part of it
- [ ] 11.58 CAI-8217 The host update program switches itself to a new version after a successful update and falls back to the previous one
- [ ] 11.59 CAI-8228 Recovery of a host update after an outside outage counts the check time already used (depends on: 11.55)
- [ ] 11.60 CAI-8241 A machine check survives a short connection drop, instead of ending with "Operator sign-in required" and leaving its agent running
- [x] 11.61 CAI-8242 The machine check after an update gets through Gemini, or says that Gemini didn't answer and what it showed
- [x] 11.62 CAI-8288 After an update a machine shows "Updated" when its Cairn services run, without starting an agent
- [ ] 11.63 CAI-8289 The agent test names why Gemini did not answer, read from a private log of its own
- [ ] 11.64 CAI-8291 Remove the host's old agent check after an update, its button and its message (depends on: 3.27, 11.75)
- [ ] 11.65 CAI-8300 After an update, a missing agent program is shown in its own line, apart from the services state
- [x] 11.66 CAI-8251 The nightly proof copies every file of the host update program, taken from the program's own list
- [x] 11.67 CAI-8272 The release test shows that a host goes back by itself after the new build has changed the Tracked Work database
- [x] 11.68 CAI-8274 The way-back test can run on the Windows test machine that is reset before each run
- [x] 11.69 CAI-8282 A workflow starts the way-back test on the Windows test machine that is reset before each run
- [x] 11.70 CAI-8310 The way-back test accepts and removes the sign-in files that every reset of the Windows test machine carries in
- [ ] 11.71 CAI-8323 The way-back test gets past its start step on the clean Windows test machine, and a failed step names its part and reason
- [x] 11.72 CAI-8275 OPS (no PR): one real run shows that a failed update puts the old build and the old database back (depends on: 11.71)
- [ ] 11.73 CAI-8311 After the night's green proof, the way back to the build the host runs now is tested without a person, and only matching positive evidence is reused (depends on: 11.72)
- [x] 11.74 CAI-8331 SPIKE (no PR): can Gemini (agy) and Muse each answer from a fake model on a local address, without an account or usage?
- [ ] 11.75 CAI-8330 After an update Cairn tests each installed agent with a small fake model on that machine, without an account or usage (depends on: 11.82, 11.83, 11.84)
- [ ] 11.76 CAI-8360 Cairn ships a small fake model as one file that answers Claude, Codex, Gemini and Muse on the same machine
- [ ] 11.77 CAI-8361 The safe ground for an agent test: a throwaway home and only one Cairn tool
- [ ] 11.78 CAI-8372 An agent test cleans up after a crash and never closes a person's terminal
- [ ] 11.79 CAI-8375 An agent test ends its own programs by itself, and its terminal never shows up as an agent (depends on: 11.78)
- [ ] 11.80 CAI-8362 A machine can test its installed Claude with the fake model, started by hand, and keeps the result until the host has it (depends on: 11.76, 11.77, 11.78, 11.79)
- [ ] 11.81 CAI-8363 The host tests each agent after every new Cairn build or agent version on a machine, and keeps the result apart from the update (depends on: 11.80)
- [ ] 11.82 CAI-8366 The Fleet page shows the agent test, the update and the accounts as three separate things (depends on: 11.81)
- [ ] 11.83 CAI-8364 The fake-model test also covers Codex and Gemini (depends on: 11.80)
- [ ] 11.84 CAI-8365 The fake-model test also covers Muse (depends on: 11.80)

## 12. The host moves to another machine

The host moves only on the operator's yes, and a broken move goes on or goes back.

- [x] 12.2 CAI-7287 A record of the operator's yes decides which machine is host, and a machine without it doesn't start as host
- [x] 12.3 CAI-7387 The record of who is host takes one open entry per yes, and its outcomes change only in the allowed order
- [x] 12.4 CAI-7289 The operator gets a loud alert when a machine comes up as host without the operator's yes (depends on: 12.2)
- [ ] 12.5 CAI-7381 The alert about a machine that stopped as host also reaches the operator's phone (depends on: 12.4)
  - Waits for: CAI-5141 and CAI-5142 are merged.
- [x] 12.6 CAI-7304 Members follow a recorded move of the gateways to another machine by themselves, without a reinstall (depends on: 12.2)
- [x] 12.7 CAI-7383 The host refuses a move when a member knows a newer number of the record than the host itself (depends on: 12.6)
- [x] 12.8 CAI-7305 A move runs as a program of its own with a journal, and goes on or goes back after a break at any step (depends on: 12.2, 12.3)
- [x] 12.9 CAI-7385 The move program is started for the preparation, goes on after a restart of the machine, and removes itself at the end (depends on: 12.8, 12.20, 12.15)
- [x] 12.10 CAI-7386 Each machine of a move takes the record's entry from the host and confirms it, also when the host restarts in between (depends on: 12.8)
- [x] 12.11 CAI-7307 Two machines of a fleet hand over data sealed, through the host, and nothing of it is stored on the way (depends on: 12.8, 12.2, 12.10)
- [x] 12.12 CAI-7382 The host takes the yes to a move only from the operator's own sign-in, for exactly the plan that was shown
- [x] 12.13 CAI-7306 The yes to a move is given on a screen of its own, with the plan and a lever (depends on: 12.2, 12.12)
- [x] 12.14 CAI-7393 The move program waits for the operator's yes, checks once more, and writes the record's steps on host, old and new machine
- [x] 12.15 CAI-7456 A move waits for the operator's yes, and its screen names what it waits for (depends on: 12.14)
- [x] 12.16 CAI-7446 Until the switch, `cairn role-move go-back` ends a move cleanly, and the operator can end the wait for an old machine that is gone (depends on: 12.9)
- [x] 12.17 CAI-7447 The director can read a running move with one tool, and the guide says how a move goes (depends on: 12.9)
- [x] 12.18 CAI-7404 After the yes, the move's screen shows the real steps and how it ended, also once the new machine answers (depends on: 12.9, 12.14)
- [x] 12.19 CAI-7405 Until the switch, the operator can stop a running move from its screen, and it goes back (depends on: 12.16, 12.9, 12.14)
- [x] 12.20 CAI-7413 A move of the host or the gateways and an install or update of Cairn never run at the same time (depends on: 12.14, 12.15)
- [x] 12.21 CAI-7650 The other machine of a move confirms each step by itself, and a new host learns how its move ended (depends on: 12.10, 12.20)
- [x] 12.22 CAI-7651 What two machines hand over in a move is sealed end to end, and goes on after a break (depends on: 12.11)
- [x] 12.24 CAI-7889 A move that can't go on has a way out: a damaged journal, and a new machine that is lost for good (depends on: 12.9)
- [x] 12.25 CAI-7942 While a move checks locks or restarts the old side, installs, handoff recovery, and Windows restores are refused (depends on: 12.21)
- [ ] 12.23 CAI-4221 Move the host role to another machine in an existing fleet (depends on: 21.2, 12.2, 12.4, 12.5, 12.6, 12.7, 12.8, 12.9, 12.10, 12.11, 12.13, 12.16, 12.18, 12.21, 12.22, 12.24, 12.25)

## 14. One computer with one account

A person with one computer and only a Claude, a Codex or a Gemini account can do a whole first day with Cairn, and a nightly run proves it.

- [x] 14.1 CAI-7462 The stand-in model can let Claude change a file, commit it and open a pull request
- [x] 14.2 CAI-7463 The one-computer run's pull request goes into a test repository with nothing private in it, and is cleaned up
- [x] 14.3 CAI-7601 One setting names the account of a one-computer run in every part of the install test, instead of "without Codex: yes or no"
- [x] 14.4 CAI-7464 Installed product has a one-computer run, with a job for macOS and one for Windows (depends on: 14.3)
- [ ] 14.5 CAI-7465 On a Mac alone, a person with only Claude gets from the installer to an open pull request (depends on: 14.2, 14.1, 14.4)
- [ ] 14.6 CAI-7466 On Windows alone, a person with only Claude gets from the installer to an open pull request (depends on: 14.5)
- [x] 14.7 CAI-7592 Setup's last check also tests a Gemini agent that uses the machine's own Google sign-in, without a gateway
- [ ] 14.8 CAI-7593 The one-computer run takes the account as a setting, and does the day with only Codex and with only Gemini (depends on: 14.7, 14.3, 14.5)
- [ ] 14.9 CAI-7467 The one-computer run starts a review with only Claude reviewers and reads each verdict (depends on: 14.5)
- [ ] 14.10 CAI-7468 The one-computer run shows the readiness ledger's answer as its last step (depends on: 14.5)
  - Waits for: CAI-7440 is merged.
- [ ] 14.11 CAI-7543 The one-computer run goes from a wish to a merged change, as its last step (depends on: 14.6, 14.5)
  - Waits for: CAI-7560, CAI-7528, CAI-7473, CAI-4747, CAI-7542 are merged.
- [ ] 14.12 CAI-7470 OPS (no PR): one whole day on one computer with a real Claude login, once on macOS and once on Windows, before 1.0.0 (depends on: 14.6, 14.9)
- [ ] 14.14 CAI-7457 EPIC: One computer, one Claude login: a nightly run does a person's whole first day (depends on: 14.1, 14.2, 14.3, 14.4, 14.7)
- [x] 14.15 CAI-7192 Setup accepts a machine whose only agent is Gemini, instead of refusing it with "Claude Code or Codex is required"
- [x] 14.16 CAI-7194 Setup gives Gemini agents the Cairn tools too, and uninstall takes them away again (depends on: 14.15)
- [ ] 14.18 CAI-7845 The first Gemini agent on a new computer doesn't stop at agy's theme and terms screens
- [x] 14.17 CAI-7641 Setup's check proves that a Gemini agent can use Cairn's tools, as it does for Claude and Codex (depends on: 14.16, 3.21)
- [x] 14.19 CAI-8157 The one-computer run answers the agent's permission question on the page, as a person would
- [ ] 14.20 CAI-8262 The one-computer run on a Mac lets setup's check meet Claude's auto mode question once, then goes on as a person who answered it

## 15. Cairn without a web address or the internet

A person who has no domain uses Cairn at the computer's own address, with a sign-in of its own. The machines of a fleet reach each other directly.

- [x] 15.1 CAI-7551 Without a web address the host gives this browser a sign-in for a one-time code from `open`, and can end it (host and command)
- [x] 15.2 CAI-7586 The page signs in with the code from `open`, keeps the sign-in, and can sign out (depends on: 15.1)
- [x] 15.3 CAI-7587 Without a web address the passphrase makes a program and never the person, and the host answers only at its own name (depends on: 15.2)
- [x] 15.4 CAI-7554 Settings can save at the computer's own address, so a person without a web address can add a GitHub token, a Linear key or an account (depends on: 15.3, 15.1)
- [x] 15.5 CAI-7553 The corpus machine accepts the page's own sign-in for approving a document, not only Cloudflare's (depends on: 15.3, 15.1)
- [x] 15.10 CAI-7772 The page lists the local sign-ins, shows a new one at once on every open page, and each can be ended there (depends on: 15.2)
- [x] 15.6 CAI-7555 Setup works without a domain: "Only on this computer" is the first choice, and one sentence says what needs a web address (depends on: 15.3, 15.1, 15.10, 15.9)
- [x] 15.7 CAI-7556 A web address can be added to a finished install without a new install, and the page says "Needs a web address" where something needs one (depends on: 15.1)
- [x] 15.8 CAI-7552 Lifting a stop, the switch for starts, saving a key and connecting the GitHub app ask for the fingerprint, Windows Hello or the PIN each time, and the host checks it (depends on: 15.3, 15.1)
- [x] 15.9 CAI-7584 The guarded actions ask for the fingerprint, Windows Hello or the PIN, each time and in the page (depends on: 15.8)
- [x] 15.11 CAI-7821 On a computer without a web address the person can send a workflow change to GitHub from Cairn's page (depends on: 15.2)
- [x] 15.12 CAI-7770 On a Windows host, two different folders no longer count as the same one when the approval switch for agent documents is checked
- [x] 15.13 CAI-7911 With a key set up, a new browser sign-in on one computer asks for the fingerprint, Windows Hello or the PIN once too (depends on: 15.8)
- [ ] 15.14 CAI-7933 OPS: Verify GitHub checks app localhost return URL and first provider save on a real install

## 16. Uninstall takes away what is Cairn's, and says what stays

Before the question, uninstall names what stays and what is deleted for good. A second run finishes what the first one left.

- [x] 16.1 CAI-7042 Uninstall says "Delete this yourself" for the Cloudflare entries it leaves, and no longer calls its own leftover files foreign
- [x] 16.2 CAI-4508 cairn uninstall on a member whose join approval never completed exits 1 and leaves Cairn's tools and bin behind
- [x] 16.3 CAI-6752 Uninstall removes a gateway data volume only when it is the one Cairn made, not by its name alone
- [x] 16.4 CAI-7539 Uninstall keeps the review history, and says before the question what stays and what is deleted for good
- [x] 16.5 CAI-7516 `cairn uninstall` takes the saved GitHub and Linear keys away, also from a Mac's Keychain (depends on: 23.7, 16.4)
- [x] 16.6 CAI-7725 OPS (no PR): after an uninstall on Windows, a new Claude session shows neither Cairn's start text nor its guides

## 17. Setup takes over a Herdr that is already there

Its agents come back, and a take-over that stops leaves nothing changed.

- [x] 17.1 CAI-4909 Setup can take over a Herdr that Cairn does not manage yet, and keeps its agents
- [x] 17.2 CAI-6869 OPS (no PR): the Herdr take-over runs once on the macOS test machine, with a Claude and a Codex session that come back
- [x] 17.3 CAI-4907 OPS (no PR): Cairn manages Herdr on the last fleet Mac that still runs its own (depends on: 17.1, 17.2)
- [x] 17.4 CAI-5908 A cairn install refused at the Herdr consent gate leaves the install record and Herdr config unchanged, even with a recovery pending
- [x] 17.5 CAI-6948 A setup that refuses because of an older Herdr leaves no new PATH line in the login profile

## 18. A failed install run is repaired without a person

The run gives its test machine back, a fix lane starts, and the failed stage runs again.

- [ ] 18.2 CAI-4573 A failed Install check starts one fix lane, reruns the failed stage, and stops with an alert after one failed rerun
  - Waits for: CAI-4562 is merged.
  - Until then the install crew looks at a failed night and starts the fix itself.

## 19. The test machines are ready, separate and signed in

A test stage starts at once from a ready machine, and never touches a Cairn that somebody uses.

- [ ] 19.7 CAI-7159 The Windows test machine's Claude sign-in has a saved copy, and the start test restores it instead of signing in again by mail
- [ ] 19.8 CAI-8270 The nightly says whether the Mac test machine has a saved Codex sign-in: there, not there, or not readable

## 20. A build becomes a release after it has proved itself

The Releases page and the download links show only builds that were installed on Windows and macOS.

- [x] 20.1 CAI-6650 A finished host update publishes its GitHub release again
  - Every update since the repository became public ends with this failed step.
- [x] 20.2 CAI-7065 The next Cairn release is v0.26.0, and a higher version in package.json sets the next release number
- [x] 20.3 CAI-6034 The Releases page shows only real releases: builds of single commits move into one shared "Builds" pre-release (depends on: 20.5)
- [x] 20.4 CAI-7009 Builds are read only from the shared "Builds" pre-release, and the old "Build <sha>" entries and tags are gone (depends on: 20.3)
- [x] 20.5 CAI-7013 The bootstrap downloads a build named with `--ref` without a GitHub sign-in
- [ ] 20.8 CAI-7449 The release candidate run updates the newest earlier release to the candidate, on Windows and macOS
  - Waits for: The first release candidate for v1.0.0 is planned.

## 21. A backup can be put in place again

The corpus and the tracked work come back from a backup, also on another machine.

- [x] 21.1 CAI-7423 The reinstall run also restores a corpus from another machine, on Windows and macOS
- [x] 21.2 CAI-2681 A backed-up corpus can be put in place on a new machine, with one command and by the docs (depends on: 21.1)

## 22. Linux machines as member and as host

Linux gets what macOS and Windows have, from install to uninstall.

- [ ] 22.1 CAI-3200 cairn uninstall on a Linux member removes its systemd user units and the state the member install wrote
- [ ] 22.3 CAI-7276 OPS (no PR): Cairn on a real Fedora x86 machine as a member, from install to uninstall (depends on: 12.23, 22.1)
- [ ] 22.4 CAI-7277 One computer with two systems shows as two machines, and the one that is off on purpose raises no alarm (depends on: 22.3)

## 23. Cairn's tests give the same answer each time and leave nothing behind

A red test means a fault in Cairn, and no test touches the settings of the person at the computer.

- [x] 23.1 CAI-3169 Test runs leave no temp folders behind: everything a test makes goes with the run
- [x] 23.2 CAI-7609 The tests' stand-in for Claude never writes the environment's values to disk
- [x] 23.3 CAI-7636 Flake: connector test "POSIX pane CLI probe in sh" sees the same Windows folder in two spellings (/tmp and /d/a/_temp)
- [x] 23.4 CAI-7616 On macOS and Linux too, the test process guard gives each test run a home folder of its own, so no test can reach the person's real settings
- [x] 23.7 CAI-7022 Flake: the uninstall test for an old corpus failed once on `windows-latest`
- [x] 23.9 CAI-7621 The macOS CI job's type check of the CLI gets the same memory limit as the other jobs, instead of failing with "Reached heap limit"
  - Waits for: A second pull request fails this way, or ci.yml is changed anyway.
- [x] 23.11 CAI-7764 Unstable test: "a feed lost after a block stops the count" fails now and then with "Agent cannot accept a marker after its brief (blocked)"

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "CAI-6477", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.2", "ticket": "CAI-4914", "noPr": null, "dependsOn": ["1.1"], "complexity": "standard", "gate": "none" },
    { "task": "1.3", "ticket": "CAI-5387", "noPr": null, "dependsOn": ["1.2"], "complexity": null, "gate": "none" },
    { "task": "1.4", "ticket": "CAI-6480", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.5", "ticket": "CAI-5025", "noPr": null, "dependsOn": ["1.4"], "complexity": "judgment", "gate": "none" },
    { "task": "1.6", "ticket": "CAI-4997", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.7", "ticket": "CAI-5145", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "1.8", "ticket": "CAI-6862", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.2", "ticket": "CAI-5676", "noPr": null, "dependsOn": ["2.3"], "complexity": "judgment", "gate": "none" },
    { "task": "2.3", "ticket": "CAI-6258", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.4", "ticket": "CAI-5963", "noPr": null, "dependsOn": ["2.3"], "complexity": "judgment", "gate": "none" },
    { "task": "2.6", "ticket": "CAI-5999", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.7", "ticket": "CAI-3167", "noPr": "OPS", "dependsOn": [], "waitsFor": "The next update of the live host.", "complexity": "standard", "gate": "none" },
    { "task": "2.8", "ticket": "CAI-3845", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.12", "ticket": "CAI-6763", "noPr": null, "dependsOn": ["2.3"], "complexity": "judgment", "gate": "none" },
    { "task": "2.13", "ticket": "CAI-6844", "noPr": null, "dependsOn": [], "waitsFor": "Its proof on the Windows test machine, after the install run of Dec 25.", "complexity": "judgment", "gate": "none" },
    { "task": "2.14", "ticket": "CAI-6845", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.15", "ticket": "CAI-5889", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.16", "ticket": "CAI-6864", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.18", "ticket": "CAI-6947", "noPr": null, "dependsOn": ["17.5"], "complexity": "judgment", "gate": "none" },
    { "task": "2.19", "ticket": "CAI-6951", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.30", "ticket": "CAI-5983", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none" },
    { "task": "2.31", "ticket": "CAI-5856", "noPr": null, "dependsOn": [], "waitsFor": "A host update reports DONE, and afterwards a store does not open or two programs do not understand each other.", "complexity": "standard", "gate": "none" },
    { "task": "2.32", "ticket": "CAI-5397", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.33", "ticket": "CAI-5245", "noPr": null, "dependsOn": [], "waitsFor": "A good install night; then the two test machines run once as a pair.", "complexity": "standard", "gate": "none" },
    { "task": "3.1", "ticket": "CAI-5352", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.2", "ticket": "CAI-6639", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.3", "ticket": "CAI-4986", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.4", "ticket": "CAI-3494", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.6", "ticket": "CAI-6705", "noPr": null, "dependsOn": ["3.1"], "complexity": "standard", "gate": "none" },
    { "task": "3.7", "ticket": "CAI-6740", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.8", "ticket": "CAI-6760", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.9", "ticket": "CAI-6771", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.10", "ticket": "CAI-6863", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.12", "ticket": "CAI-7045", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.15", "ticket": "CAI-5052", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.16", "ticket": "CAI-4868", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.17", "ticket": "CAI-4776", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.18", "ticket": "CAI-3723", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "3.19", "ticket": "CAI-7375", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.20", "ticket": "CAI-4541", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.21", "ticket": "CAI-7422", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.23", "ticket": "CAI-7936", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.24", "ticket": "CAI-8235", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.25", "ticket": "CAI-8261", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.26", "ticket": "CAI-8283", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.27", "ticket": "CAI-8328", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.28", "ticket": "CAI-8332", "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.29", "ticket": "CAI-8333", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.30", "ticket": "CAI-8371", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.1", "ticket": "CAI-6638", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.2", "ticket": "CAI-4021", "noPr": null, "dependsOn": ["4.1"], "complexity": "standard", "gate": "none" },
    { "task": "4.4", "ticket": "CAI-6972", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.1", "ticket": "CAI-5347", "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.13", "ticket": "CAI-6900", "noPr": null, "dependsOn": ["2.3"], "complexity": "standard", "gate": "none" },
    { "task": "5.15", "ticket": "CAI-7081", "noPr": "OPS", "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "5.16", "ticket": "CAI-8337", "noPr": "SPIKE", "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "6.1", "ticket": "CAI-3637", "noPr": null, "dependsOn": [], "waitsFor": "A good install night; then the two test machines run once as a pair.", "complexity": "judgment", "gate": "none" },
    { "task": "6.17", "ticket": "CAI-6876", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.19", "ticket": "CAI-7442", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.22", "ticket": "CAI-7597", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.23", "ticket": "CAI-7604", "noPr": null, "dependsOn": ["14.3"], "complexity": "judgment", "gate": "none" },
    { "task": "6.24", "ticket": "CAI-7549", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "6.25", "ticket": "CAI-7773", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.26", "ticket": "CAI-7743", "noPr": null, "dependsOn": ["6.25"], "complexity": "standard", "gate": "none" },
    { "task": "6.27", "ticket": "CAI-8252", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.28", "ticket": "CAI-8258", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.29", "ticket": "CAI-8259", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "9.1", "ticket": "CAI-4735", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "9.2", "ticket": "CAI-4742", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "9.3", "ticket": "CAI-4739", "noPr": null, "dependsOn": ["9.1"], "complexity": "judgment", "gate": "none" },
    { "task": "9.4", "ticket": "CAI-4738", "noPr": null, "dependsOn": ["9.1"], "complexity": "judgment", "gate": "none" },
    { "task": "9.5", "ticket": "CAI-4786", "noPr": null, "dependsOn": ["9.1"], "complexity": "judgment", "gate": "none" },
    { "task": "9.6", "ticket": "CAI-4582", "noPr": null, "dependsOn": ["9.2", "9.3", "9.4", "9.1"], "complexity": "judgment", "gate": "none" },
    { "task": "9.7", "ticket": "CAI-4569", "noPr": null, "dependsOn": ["9.6"], "complexity": "standard", "gate": "none" },
    { "task": "9.8", "ticket": "CAI-4574", "noPr": null, "dependsOn": ["9.7"], "complexity": "judgment", "gate": "none" },
    { "task": "9.9", "ticket": "CAI-4640", "noPr": null, "dependsOn": ["9.6"], "complexity": "judgment", "gate": "none" },
    { "task": "9.10", "ticket": "CAI-4597", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none" },
    { "task": "9.11", "ticket": "CAI-4459", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "9.12", "ticket": "CAI-4091", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "9.13", "ticket": "CAI-4090", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "10.1", "ticket": "CAI-6877", "noPr": "SPIKE", "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "10.2", "ticket": "CAI-6881", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "10.3", "ticket": "CAI-6882", "noPr": null, "dependsOn": [], "waitsFor": "The cutover to the public repository is done; until then it is built and reviewed, not merged.", "complexity": "standard", "gate": "none" },
    { "task": "10.4", "ticket": "CAI-6883", "noPr": null, "dependsOn": ["10.10"], "waitsFor": "The cutover to the public repository is done; until then it is built and reviewed, not merged.", "complexity": "judgment", "gate": "none" },
    { "task": "10.5", "ticket": "CAI-6884", "noPr": null, "dependsOn": ["10.2", "10.3"], "complexity": "judgment", "gate": "none" },
    { "task": "10.6", "ticket": "CAI-6885", "noPr": null, "dependsOn": ["10.4"], "complexity": "standard", "gate": "none" },
    { "task": "10.7", "ticket": "CAI-6886", "noPr": null, "dependsOn": ["10.5", "10.6"], "waitsFor": "The cutover to the public repository is done; until then it is built and reviewed, not merged.", "complexity": "judgment", "gate": "none" },
    { "task": "10.13", "ticket": "CAI-6940", "noPr": null, "dependsOn": ["10.7"], "complexity": "judgment", "gate": "none" },
    { "task": "10.8", "ticket": "CAI-6887", "noPr": null, "dependsOn": ["10.13"], "complexity": "standard", "gate": "none" },
    { "task": "10.14", "ticket": "CAI-6954", "noPr": null, "dependsOn": ["10.8"], "complexity": "standard", "gate": "none" },
    { "task": "10.9", "ticket": "CAI-6888", "noPr": null, "dependsOn": ["10.8"], "complexity": "standard", "gate": "none" },
    { "task": "10.15", "ticket": "CAI-7087", "noPr": null, "dependsOn": ["10.9"], "complexity": "standard", "gate": "none" },
    { "task": "10.10", "ticket": "CAI-6898", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "10.16", "ticket": "CAI-6163", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "10.17", "ticket": "CAI-6380", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "11.1", "ticket": "CAI-4429", "noPr": null, "dependsOn": ["11.15", "11.16"], "complexity": "standard", "gate": "none" },
    { "task": "11.2", "ticket": "CAI-7362", "noPr": null, "dependsOn": ["11.1"], "complexity": "standard", "gate": "none" },
    { "task": "11.3", "ticket": "CAI-7312", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.4", "ticket": "CAI-7290", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "11.5", "ticket": "CAI-7193", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.6", "ticket": "CAI-7329", "noPr": null, "dependsOn": ["11.5", "11.3", "3.21", "11.60", "11.65"], "complexity": "standard", "gate": "none" },
    { "task": "11.7", "ticket": "CAI-7324", "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.8", "ticket": "CAI-7330", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "11.9", "ticket": "CAI-7360", "noPr": null, "dependsOn": ["11.8"], "complexity": "judgment", "gate": "none" },
    { "task": "11.10", "ticket": "CAI-7346", "noPr": null, "dependsOn": ["11.8", "11.9", "11.29"], "complexity": "judgment", "gate": "none" },
    { "task": "11.11", "ticket": "CAI-7338", "noPr": null, "dependsOn": ["11.8", "11.10"], "complexity": "judgment", "gate": "none" },
    { "task": "11.39", "ticket": "CAI-7829", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "11.40", "ticket": "CAI-7830", "noPr": null, "dependsOn": ["11.39"], "complexity": "standard", "gate": "none" },
    { "task": "11.12", "ticket": "CAI-7339", "noPr": null, "dependsOn": ["11.8", "11.10", "11.39", "11.40"], "complexity": "judgment", "gate": "none" },
    { "task": "11.42", "ticket": "CAI-7910", "noPr": null, "dependsOn": ["11.12"], "complexity": "judgment", "gate": "none" },
    { "task": "11.44", "ticket": "CAI-8115", "noPr": null, "dependsOn": ["11.42"], "complexity": "judgment", "gate": "none" },
    { "task": "11.55", "ticket": "CAI-8143", "noPr": null, "dependsOn": ["11.44"], "complexity": "judgment", "gate": "none" },
    { "task": "11.43", "ticket": "CAI-7913", "noPr": null, "dependsOn": ["11.12"], "complexity": "standard", "gate": "none" },
    { "task": "11.41", "ticket": "CAI-7804", "noPr": null, "dependsOn": ["11.11"], "complexity": "judgment", "gate": "none" },
    { "task": "11.13", "ticket": "CAI-7341", "noPr": null, "dependsOn": ["11.11", "11.12", "11.41"], "complexity": "judgment", "gate": "none" },
    { "task": "11.14", "ticket": "CAI-7340", "noPr": null, "dependsOn": ["11.8", "11.3", "11.10"], "complexity": "standard", "gate": "none" },
    { "task": "11.15", "ticket": "CAI-4418", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "11.16", "ticket": "CAI-7361", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.17", "ticket": "CAI-4419", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "11.18", "ticket": "CAI-7326", "noPr": null, "dependsOn": ["11.17"], "complexity": "standard", "gate": "none" },
    { "task": "11.19", "ticket": "CAI-7379", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.45", "ticket": "CAI-8125", "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.46", "ticket": "CAI-8126", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.47", "ticket": "CAI-8127", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.48", "ticket": "CAI-8128", "noPr": null, "dependsOn": ["11.47", "11.45"], "complexity": "judgment", "gate": "none" },
    { "task": "11.49", "ticket": "CAI-8129", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.50", "ticket": "CAI-8130", "noPr": null, "dependsOn": ["11.42", "11.49", "11.48", "11.46", "11.45", "11.58"], "complexity": "judgment", "gate": "none" },
    { "task": "11.51", "ticket": "CAI-8131", "noPr": null, "dependsOn": ["11.50"], "complexity": "standard", "gate": "none" },
    { "task": "11.52", "ticket": "CAI-8132", "noPr": null, "dependsOn": ["11.50"], "complexity": "standard", "gate": "none" },
    { "task": "11.53", "ticket": "CAI-8133", "noPr": null, "dependsOn": ["11.52", "11.51"], "complexity": "judgment", "gate": "none" },
    { "task": "11.54", "ticket": "CAI-8134", "noPr": null, "dependsOn": ["11.50"], "complexity": "judgment", "gate": "none" },
    { "task": "11.21", "ticket": "CAI-7332", "noPr": null, "dependsOn": ["11.8", "11.6", "11.1", "11.11", "11.12", "11.14", "11.13", "11.10", "11.41", "11.43", "11.53", "11.54"], "complexity": "judgment", "gate": "none" },
    { "task": "11.22", "ticket": "CAI-4431", "noPr": null, "dependsOn": ["11.6", "11.21"], "complexity": "judgment", "gate": "none" },
    { "task": "11.25", "ticket": "CAI-7374", "noPr": null, "dependsOn": ["11.10"], "complexity": null, "gate": "none" },
    { "task": "11.26", "ticket": "CAI-7451", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.29", "ticket": "CAI-7444", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "11.30", "ticket": "CAI-5232", "noPr": null, "dependsOn": ["11.31"], "waitsFor": "The real run of CAI-6982 on a Mac and on a Windows member.", "complexity": "judgment", "gate": "none" },
    { "task": "11.31", "ticket": "CAI-6723", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.32", "ticket": "CAI-6993", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "11.33", "ticket": "CAI-7072", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "11.34", "ticket": "CAI-7073", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "11.35", "ticket": "CAI-7075", "noPr": null, "dependsOn": ["11.33", "11.34"], "complexity": "judgment", "gate": "none" },
    { "task": "11.36", "ticket": "CAI-7074", "noPr": null, "dependsOn": ["11.34", "10.13", "10.9"], "complexity": "judgment", "gate": "none" },
    { "task": "11.37", "ticket": "CAI-7092", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.38", "ticket": "CAI-6982", "noPr": null, "dependsOn": ["11.32", "11.35", "11.36", "11.37", "11.60"], "waitsFor": "The next fleet update: then one click for a Mac member and one for a Windows member.", "complexity": "judgment", "gate": "none" },
    { "task": "11.56", "ticket": "CAI-8156", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "11.57", "ticket": "CAI-8227", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.58", "ticket": "CAI-8217", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "11.59", "ticket": "CAI-8228", "noPr": null, "dependsOn": ["11.55"], "complexity": "standard", "gate": "none" },
    { "task": "11.60", "ticket": "CAI-8241", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.61", "ticket": "CAI-8242", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.62", "ticket": "CAI-8288", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.63", "ticket": "CAI-8289", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.64", "ticket": "CAI-8291", "noPr": null, "dependsOn": ["3.27", "11.75"], "complexity": "standard", "gate": "none" },
    { "task": "11.65", "ticket": "CAI-8300", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.66", "ticket": "CAI-8251", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.67", "ticket": "CAI-8272", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.68", "ticket": "CAI-8274", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.69", "ticket": "CAI-8282", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.70", "ticket": "CAI-8310", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.71", "ticket": "CAI-8323", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.72", "ticket": "CAI-8275", "noPr": "OPS", "dependsOn": ["11.71"], "complexity": "standard", "gate": "none" },
    { "task": "11.73", "ticket": "CAI-8311", "noPr": null, "dependsOn": ["11.72"], "complexity": "standard", "gate": "none" },
    { "task": "11.74", "ticket": "CAI-8331", "noPr": "SPIKE", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.75", "ticket": "CAI-8330", "noPr": null, "dependsOn": ["11.82", "11.83", "11.84"], "complexity": "judgment", "gate": "none" },
    { "task": "11.76", "ticket": "CAI-8360", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.77", "ticket": "CAI-8361", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "11.78", "ticket": "CAI-8372", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "11.79", "ticket": "CAI-8375", "noPr": null, "dependsOn": ["11.78"], "complexity": "judgment", "gate": "none" },
    { "task": "11.80", "ticket": "CAI-8362", "noPr": null, "dependsOn": ["11.76", "11.77", "11.78", "11.79"], "complexity": "judgment", "gate": "none" },
    { "task": "11.81", "ticket": "CAI-8363", "noPr": null, "dependsOn": ["11.80"], "complexity": "judgment", "gate": "none" },
    { "task": "11.82", "ticket": "CAI-8366", "noPr": null, "dependsOn": ["11.81"], "complexity": "standard", "gate": "none" },
    { "task": "11.83", "ticket": "CAI-8364", "noPr": null, "dependsOn": ["11.80"], "complexity": "judgment", "gate": "none" },
    { "task": "11.84", "ticket": "CAI-8365", "noPr": null, "dependsOn": ["11.80"], "complexity": "standard", "gate": "none" },
    { "task": "12.2", "ticket": "CAI-7287", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "12.3", "ticket": "CAI-7387", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "12.4", "ticket": "CAI-7289", "noPr": null, "dependsOn": ["12.2"], "complexity": "judgment", "gate": "none" },
    { "task": "12.5", "ticket": "CAI-7381", "noPr": null, "dependsOn": ["12.4"], "waitsFor": "CAI-5141 and CAI-5142 are merged.", "complexity": "standard", "gate": "none" },
    { "task": "12.6", "ticket": "CAI-7304", "noPr": null, "dependsOn": ["12.2"], "complexity": "judgment", "gate": "none" },
    { "task": "12.7", "ticket": "CAI-7383", "noPr": null, "dependsOn": ["12.6"], "complexity": "judgment", "gate": "none" },
    { "task": "12.8", "ticket": "CAI-7305", "noPr": null, "dependsOn": ["12.2", "12.3"], "complexity": "judgment", "gate": "none" },
    { "task": "12.9", "ticket": "CAI-7385", "noPr": null, "dependsOn": ["12.8", "12.20", "12.15"], "complexity": "judgment", "gate": "none" },
    { "task": "12.10", "ticket": "CAI-7386", "noPr": null, "dependsOn": ["12.8"], "complexity": "judgment", "gate": "none" },
    { "task": "12.11", "ticket": "CAI-7307", "noPr": null, "dependsOn": ["12.8", "12.2", "12.10"], "complexity": "judgment", "gate": "none" },
    { "task": "12.12", "ticket": "CAI-7382", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "12.13", "ticket": "CAI-7306", "noPr": null, "dependsOn": ["12.2", "12.12"], "complexity": "judgment", "gate": "none" },
    { "task": "12.14", "ticket": "CAI-7393", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "12.15", "ticket": "CAI-7456", "noPr": null, "dependsOn": ["12.14"], "complexity": "judgment", "gate": "none" },
    { "task": "12.16", "ticket": "CAI-7446", "noPr": null, "dependsOn": ["12.9"], "complexity": "judgment", "gate": "none" },
    { "task": "12.17", "ticket": "CAI-7447", "noPr": null, "dependsOn": ["12.9"], "complexity": "standard", "gate": "none" },
    { "task": "12.18", "ticket": "CAI-7404", "noPr": null, "dependsOn": ["12.9", "12.14"], "complexity": "standard", "gate": "none" },
    { "task": "12.19", "ticket": "CAI-7405", "noPr": null, "dependsOn": ["12.16", "12.9", "12.14"], "complexity": "judgment", "gate": "none" },
    { "task": "12.20", "ticket": "CAI-7413", "noPr": null, "dependsOn": ["12.14", "12.15"], "complexity": null, "gate": "none" },
    { "task": "12.21", "ticket": "CAI-7650", "noPr": null, "dependsOn": ["12.10", "12.20"], "complexity": "judgment", "gate": "none" },
    { "task": "12.22", "ticket": "CAI-7651", "noPr": null, "dependsOn": ["12.11"], "complexity": "judgment", "gate": "none" },
    { "task": "12.24", "ticket": "CAI-7889", "noPr": null, "dependsOn": ["12.9"], "complexity": "judgment", "gate": "none" },
    { "task": "12.25", "ticket": "CAI-7942", "noPr": null, "dependsOn": ["12.21"], "complexity": "judgment", "gate": "none" },
    { "task": "12.23", "ticket": "CAI-4221", "noPr": null, "dependsOn": ["21.2", "12.2", "12.4", "12.5", "12.6", "12.7", "12.8", "12.9", "12.10", "12.11", "12.13", "12.16", "12.18", "12.21", "12.22", "12.24", "12.25"], "complexity": "judgment", "gate": "none" },
    { "task": "14.1", "ticket": "CAI-7462", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "14.2", "ticket": "CAI-7463", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "14.3", "ticket": "CAI-7601", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "14.4", "ticket": "CAI-7464", "noPr": null, "dependsOn": ["14.3"], "complexity": "standard", "gate": "none" },
    { "task": "14.5", "ticket": "CAI-7465", "noPr": null, "dependsOn": ["14.2", "14.1", "14.4"], "complexity": "judgment", "gate": "none" },
    { "task": "14.6", "ticket": "CAI-7466", "noPr": null, "dependsOn": ["14.5"], "complexity": "standard", "gate": "none" },
    { "task": "14.7", "ticket": "CAI-7592", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "14.8", "ticket": "CAI-7593", "noPr": null, "dependsOn": ["14.7", "14.3", "14.5"], "complexity": "standard", "gate": "none" },
    { "task": "14.9", "ticket": "CAI-7467", "noPr": null, "dependsOn": ["14.5"], "complexity": "judgment", "gate": "none" },
    { "task": "14.10", "ticket": "CAI-7468", "noPr": null, "dependsOn": ["14.5"], "waitsFor": "CAI-7440 is merged", "complexity": "standard", "gate": "none" },
    { "task": "14.11", "ticket": "CAI-7543", "noPr": null, "dependsOn": ["14.6", "14.5"], "waitsFor": "CAI-7560, CAI-7528, CAI-7473, CAI-4747, CAI-7542 are merged", "complexity": "standard", "gate": "none" },
    { "task": "14.12", "ticket": "CAI-7470", "noPr": "OPS", "dependsOn": ["14.6", "14.9"], "complexity": "standard", "gate": "none" },
    { "task": "14.14", "ticket": "CAI-7457", "noPr": "OPS", "dependsOn": ["14.1", "14.2", "14.3", "14.4", "14.7"], "complexity": null, "gate": "none" },
    { "task": "14.15", "ticket": "CAI-7192", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "14.16", "ticket": "CAI-7194", "noPr": null, "dependsOn": ["14.15"], "complexity": "standard", "gate": "none" },
    { "task": "14.18", "ticket": "CAI-7845", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "14.17", "ticket": "CAI-7641", "noPr": null, "dependsOn": ["14.16", "3.21"], "complexity": "standard", "gate": "none" },
    { "task": "14.19", "ticket": "CAI-8157", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "14.20", "ticket": "CAI-8262", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "15.1", "ticket": "CAI-7551", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "15.2", "ticket": "CAI-7586", "noPr": null, "dependsOn": ["15.1"], "complexity": "judgment", "gate": "none" },
    { "task": "15.3", "ticket": "CAI-7587", "noPr": null, "dependsOn": ["15.2"], "complexity": "judgment", "gate": "none" },
    { "task": "15.4", "ticket": "CAI-7554", "noPr": null, "dependsOn": ["15.3", "15.1"], "complexity": "judgment", "gate": "none" },
    { "task": "15.5", "ticket": "CAI-7553", "noPr": null, "dependsOn": ["15.3", "15.1"], "complexity": "judgment", "gate": "none" },
    { "task": "15.10", "ticket": "CAI-7772", "noPr": null, "dependsOn": ["15.2"], "complexity": "judgment", "gate": "none" },
    { "task": "15.6", "ticket": "CAI-7555", "noPr": null, "dependsOn": ["15.3", "15.1", "15.10", "15.9"], "complexity": "judgment", "gate": "none" },
    { "task": "15.7", "ticket": "CAI-7556", "noPr": null, "dependsOn": ["15.1"], "complexity": "judgment", "gate": "none" },
    { "task": "15.8", "ticket": "CAI-7552", "noPr": null, "dependsOn": ["15.3", "15.1"], "complexity": "judgment", "gate": "none" },
    { "task": "15.9", "ticket": "CAI-7584", "noPr": null, "dependsOn": ["15.8"], "complexity": "judgment", "gate": "none" },
    { "task": "15.11", "ticket": "CAI-7821", "noPr": null, "dependsOn": ["15.2"], "complexity": "judgment", "gate": "none" },
    { "task": "15.12", "ticket": "CAI-7770", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "15.13", "ticket": "CAI-7911", "noPr": null, "dependsOn": ["15.8"], "complexity": "judgment", "gate": "none" },
    { "task": "15.14", "ticket": "CAI-7933", "noPr": "OPS", "dependsOn": [], "complexity": null, "gate": "none" },
    { "task": "16.1", "ticket": "CAI-7042", "noPr": null, "dependsOn": [], "complexity": "mechanical", "gate": "none" },
    { "task": "16.2", "ticket": "CAI-4508", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "16.3", "ticket": "CAI-6752", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "16.4", "ticket": "CAI-7539", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "16.5", "ticket": "CAI-7516", "noPr": null, "dependsOn": ["23.7", "16.4"], "complexity": "judgment", "gate": "none" },
    { "task": "16.6", "ticket": "CAI-7725", "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "17.1", "ticket": "CAI-4909", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "17.2", "ticket": "CAI-6869", "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "17.3", "ticket": "CAI-4907", "noPr": "OPS", "dependsOn": ["17.1", "17.2"], "complexity": "standard", "gate": "none" },
    { "task": "17.4", "ticket": "CAI-5908", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none" },
    { "task": "17.5", "ticket": "CAI-6948", "noPr": null, "dependsOn": [], "waitsFor": "The cutover to the public repository is done; until then it is built and reviewed, not merged.", "complexity": "standard", "gate": "none" },
    { "task": "18.2", "ticket": "CAI-4573", "noPr": null, "dependsOn": [], "waitsFor": "CAI-4562 is merged", "complexity": "judgment", "gate": "none" },
    { "task": "19.7", "ticket": "CAI-7159", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "19.8", "ticket": "CAI-8270", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "20.1", "ticket": "CAI-6650", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "20.2", "ticket": "CAI-7065", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "20.3", "ticket": "CAI-6034", "noPr": null, "dependsOn": ["20.5"], "complexity": "judgment", "gate": "none" },
    { "task": "20.4", "ticket": "CAI-7009", "noPr": null, "dependsOn": ["20.3"], "complexity": "standard", "gate": "none" },
    { "task": "20.5", "ticket": "CAI-7013", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "20.8", "ticket": "CAI-7449", "noPr": null, "dependsOn": [], "waitsFor": "The first release candidate for v1.0.0 is planned", "complexity": "standard", "gate": "none" },
    { "task": "21.1", "ticket": "CAI-7423", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "21.2", "ticket": "CAI-2681", "noPr": null, "dependsOn": ["21.1"], "complexity": "judgment", "gate": "none" },
    { "task": "22.1", "ticket": "CAI-3200", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none" },
    { "task": "22.3", "ticket": "CAI-7276", "noPr": "OPS", "dependsOn": ["12.23", "22.1"], "complexity": "standard", "gate": "none" },
    { "task": "22.4", "ticket": "CAI-7277", "noPr": null, "dependsOn": ["22.3"], "complexity": "judgment", "gate": "none" },
    { "task": "23.1", "ticket": "CAI-3169", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "23.2", "ticket": "CAI-7609", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "23.3", "ticket": "CAI-7636", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "23.4", "ticket": "CAI-7616", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "23.7", "ticket": "CAI-7022", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "23.9", "ticket": "CAI-7621", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "23.11", "ticket": "CAI-7764", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" }
  ]
}
```
