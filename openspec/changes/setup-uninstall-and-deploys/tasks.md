# Tasks

## 1. An upgrade brings every agent back

Seen on real upgrades. 1.1 comes first, because an upgrade can lose every agent and still say that it is complete.

- [x] 1.1 CAI-6477 A member upgrade that restarts Herdr waits until Herdr has rebuilt its own session, then resumes the agents, and exits non-zero when one is left out
  - On Dec 21, 0 of 12 agents came back and setup said "Setup complete."; the wait is 15 seconds, and Herdr needed about 40.
- [x] 1.2 CAI-4914 A host install that restarts Herdr brings every agent back, as a member upgrade does (depends on: 1.1)
  - Solved by 1.1 and CAI-5273: a host without a model gateway updates again, proven on Windows on Dec 25.
  - Left to do: the restore is skipped without a model gateway, and any Codex agent on Windows is refused. First find out why the gateway condition exists.
  - Waits for CAI-5273 in the lanes project, where the connector itself brings agents back after a Herdr restart.
- [x] 1.3 CAI-5387 A Windows host install leaves Herdr's own session restore off until every agent has answered, also after a failure (depends on: 1.2)
  - Replaced by CAI-5273: every install keeps Herdr's own restore off, and the connector brings the agents back.
  - Not to be built here: CAI-5273 replaces it. The ticket is closed when that work lands.
- [x] 1.4 CAI-6480 A Windows member upgrade ends leftover hook processes in Herdr's job instead of refusing
  - Reproduce first: the check refuses only processes whose program path it cannot read.
- [x] 1.5 CAI-5025 A Windows member upgrade replaces a Herdr that still runs under the old packaged launcher (depends on: 1.4)
  - Closed without a change: no machine runs the old launcher any more.
- [x] 1.6 CAI-4997 A Windows member upgrade repairs its own setup-check folder when that folder has an extra access entry

## 2. Host updates finish and can go back

- [x] 2.1 CAI-6650 A finished host update publishes its GitHub release again
  - Every update since the repository became public ends with this failed step.
- [x] 2.2 CAI-5676 The host update drops the watchdog's broken way back and refuses to start without a live watchdog (depends on: 2.3)
  - Its way back needs files that the update tool no longer writes: `launch-host-rollback.ps1` and `go-read-task.ps1` go away with it.
- [x] 2.3 CAI-6258 The deploy watchdog lives in the repository, only alerts, and alerts at once
  - The way back by hand is `docs/wiki/install/go-back.md`.
- [x] 2.4 CAI-5963 The deploy watchdog runs on a fleet machine that is always on, not on a VM that is updated itself (depends on: 2.3)
  - Decided on Dec 22: a Mac that is always on, after it has shown that it stays awake by itself (CAI-6613).
- [ ] 2.5 CAI-5964 No new lane is started on the host during a host update, and the hold ends on every outcome (depends on: 2.4)
  - Waits for a lane that is started during an update and harmed by it.
- [x] 2.6 CAI-5999 The host update accepts a Herdr pane without a name
  - It compares panes by their ID.
- [x] 2.7 CAI-3167 A finished host update deletes old staging folders and keeps the live and the previous one
  - 16 of them were on the host on Dec 22, 212 to 864 MB each.
- [x] 2.8 CAI-3845 An upgrade on a Mac or a member deletes old release folders and keeps the live and the previous one
  - About 632 MB each. The Windows host already does this; use the same code.
- [x] 2.9 CAI-5232 The fleet page shows the command that updates a machine which is behind the host (depends on: 2.11)
- [ ] 2.10 CAI-6702 Deleting old releases reads all three launchers, and old Codex hook files no longer keep a release (depends on: 2.8)
  - Waits for a Mac that keeps more than two release folders after an upgrade, or a process that lost its release folder.
- [x] 2.11 CAI-6723 An installed release says which build is newer, so the fleet page reads behind or ahead
- [x] 2.12 CAI-6763 The deploy watchdog puts the previous release back by itself (depends on: 2.3)
  - Waits for a host that stayed broken because nobody could go back.
- [x] 2.13 CAI-6844 After a restart, the Windows sidecar starts although another program has the process ID in its old lock file
  - Seen on Dec 24 on the Windows test machine: Cairn stayed down until the lock file was deleted.
- [x] 2.14 CAI-6845 Copying the build to the host has its own time limit, instead of stopping after 2 minutes with no reason
  - Seen on Dec 24: the update stopped with 219.6 of 222.1 MB copied.
- [x] 2.15 CAI-5889 Herdr's service is not restarted by a change to a neighbouring Windows task or to an agent's CLI
  - Confirmed on three Macs on Dec 24: the same Herdr process before and after an update.
- [x] 2.16 CAI-6864 A deploy with public downloads off no longer ends with a failure line
- [x] 2.17 CAI-6948 A setup that refuses because of an older Herdr leaves no new PATH line in the login profile
- [x] 2.18 CAI-6947 An update keeps a Herdr that Cairn manages running when the release wants another Herdr version, and finishes (depends on: 2.17)
- [x] 2.19 CAI-6951 A Mac update keeps Herdr running when only a start script now comes before the same Claude or Codex
- [ ] 2.20 CAI-6959 With --restart-herdr, an update moves a Herdr that Cairn manages to the version the release wants, and its agents come back (depends on: 2.18)
- [ ] 2.21 CAI-6972 The Windows guide says how to set up Docker in WSL for a gateway, and setup names what is missing there instead of only Docker Desktop
- [ ] 2.22 CAI-6982 An out-of-date machine gets one Update button that opens a terminal on it and runs the update there (depends on: 2.23, 2.27, 2.28, 2.29)
- [x] 2.23 CAI-6993 A connected machine reports its operating system, and the host remembers it together with the machine's last Cairn build
- [x] 2.24 CAI-7065 The next Cairn release is v0.26.0, and a higher version in package.json sets the next release number
- [x] 2.25 CAI-7072 A command started on a machine shows as running when only the start's reply was lost, so the operator can type in its terminal
- [x] 2.26 CAI-7073 The host builds the update command for an out-of-date machine's own system and sends it in the machine's status
- [x] 2.27 CAI-7075 The host runs one update on a machine after the operator's click and keeps its result, also when the page reloads or the machine reconnects (depends on: 2.25, 2.26)
- [x] 2.28 CAI-7074 An update asks none of the saved questions again when it is started with the new installer option (depends on: 2.26, 10.13, 10.9)
- [x] 2.29 CAI-7092 The ask card's terminal box is its own component, so the update page can use it

## 3. Setup and install say what is wrong

- [x] 3.1 CAI-5352 When Claude's or Codex's corpus registration fails, the installer names the command, its exit code and the error
  - Covers CAI-4605.
- [x] 3.2 CAI-6639 On Windows, lane start and `cairn setup check` name a Claude that is not signed in or stands at its first-start screen
  - A new person waited 9 minutes in silence on Dec 22.
- [x] 3.3 CAI-4986 `cairn setup check` can check one machine
  - A member's last step then starts no agents on other machines.
- [x] 3.4 CAI-3494 A passing setup check records no false lease warning
- [ ] 3.5 CAI-4589 A failed Mac install, setup or health stage shows its first error line in the run summary
- [x] 3.6 CAI-6705 An install says nothing about the corpus registration of an agent that is not installed (depends on: 3.1)
- [x] 3.7 CAI-6740 `cairn setup check` runs on a host that is updated by the deploy
  - Seen on Dec 23: the check refuses there, because only a full setup writes the record it asks for.
  - Ticked after the check has run on the live host.
- [x] 3.8 CAI-6760 `cairn setup check` says no agent was started when a start was refused, and shows its progress with `--machine-only`
- [x] 3.9 CAI-6771 `cairn setup check` says what an agent waits for instead of waiting 9 minutes
- [x] 3.10 CAI-6863 `cairn setup check` passes on a machine whose connector starts agents under a folder other than the home folder
- [x] 3.11 CAI-7042 Uninstall says "Delete this yourself" for the Cloudflare entries it leaves, and no longer calls its own leftover files foreign
- [ ] 3.12 CAI-7045 On Windows, a value pasted during setup leaves no copy in Notepad
- [ ] 3.13 CAI-7539 Uninstall keeps the review history, and says before the question what stays and what is deleted for good
- [ ] 3.14 CAI-7516 `cairn uninstall` takes the saved GitHub and Linear keys away, also from a Mac's Keychain (depends on: 3.13)
  - Waits for: CAI-7503 is merged.
- [ ] 3.15 CAI-7567 Uninstall says so and ends with 1 when it can't read which GitHub keys it made, instead of leaving them and ending well (depends on: 7.22)

## 4. The install pages

- [x] 4.1 CAI-6638 The Windows install page names Git's long paths setting and the firewall dialog for cloudflared
  - Covers CAI-4083.
- [x] 4.2 CAI-4021 The download step in the install pages handles a `.txt` checksum file and a long unpack path (depends on: 4.1)
  - Both happen before Cairn's own script runs. The two notes in the troubleshooting page then go.
- [ ] 4.3 CAI-5245 Going back to an older release on a member also puts the CLI launcher and the MCP registrations back
  - Probably a docs change: run the old release's installer. Prove it once on a member.

## 5. The fleet's own machines

- [x] 5.1 CAI-5347 OPS (no PR): the steps to unlock and sign in to a fleet Mac after a restart are written and proven
  - Closed without more work: the steps are written, and nobody needs them now.
- [x] 5.2 CAI-4909 Setup can take over a Herdr that Cairn does not manage yet, and keeps its agents
- [x] 5.10 CAI-6869 OPS (no PR): the Herdr take-over runs once on the macOS test machine, with a Claude and a Codex session that come back
- [ ] 5.11 CAI-6866 A successful take-over clears the external Herdr from the record that a stopped uninstall saved
- [ ] 5.12 CAI-6873 `cairn setup --adopt-connector` started through its own launcher no longer refuses because of itself
- [x] 5.3 CAI-4907 OPS (no PR): Cairn manages Herdr on the last fleet Mac that still runs its own (depends on: 5.2, 5.10)
- [ ] 5.4 CAI-4832 The Enroll machine form stores a pasted 1Password token on that machine
- [ ] 5.5 CAI-5757 OPS (no PR): enrol one more fleet Mac in the fleet vault (depends on: 5.4)
- [ ] 5.6 CAI-5348 OPS (no PR): a fleet VM starts its connector and Herdr by itself after a restart
  - Waits for the next planned restart of the VM (CAI-5324).
- [ ] 5.7 CAI-5346 OPS (no PR): the operator can reach the login screen of a fleet Mac
- [ ] 5.8 CAI-4001 OPS (no PR): agents can use the desktop of the macOS test machine without a prompt
- [ ] 5.9 CAI-6594 OPS (no PR): Codex's sandbox accounts are removed from the remaining places in a fleet machine's user folder
  - The places that mattered were cleaned on Dec 22.
- [ ] 5.13 CAI-6900 A fleet machine whose disk is nearly full sends one phone alert and shows it on Fleet Health (depends on: 2.3)
- [ ] 5.14 CAI-6925 OPS (no PR): find out whether deploys or agent work caused two graphics crashes on one fleet machine
  - First findings are in: no deploy caused them. A small log runs until Jan 15 in case it happens again.
- [x] 5.15 CAI-7081 OPS (no PR): one Run button turns Windows search on again on one fleet machine, for the Start menu and four personal folders only

## 6. Install tests that wait

Nobody works on these. Each ticket names what has to happen first.

- [ ] 6.1 CAI-3637 Install runs test both directions at once on four disposable machines: Mac host with Windows member, Windows host with Mac member
  - The Windows member test guest is ready (CAI-6486). The same pair run also proves 2.9 and 4.3.
- [ ] 6.2 CAI-4539 The ready image of the Mac test host is cold-booted, proven and swapped in
- [ ] 6.3 CAI-4515 The installed browser journey runs on its own from a ready Mac test host, without a fresh install (depends on: 6.2)
- [ ] 6.4 CAI-4552 The Mac uninstall stage runs on its own from the ready Mac image (depends on: 6.2)
- [ ] 6.5 CAI-4562 A branch Install run can select the pull request's build, and receipts name it
- [ ] 6.6 CAI-4573 A failed Install check starts one fix lane, reruns the failed stage, and stops with an alert after one failed rerun (depends on: 6.5)
  - Until then the install crew looks at a failed night and starts the fix itself.
- [ ] 6.7 CAI-4051 The downloads page and latest links move to a build only after Install runs passes it on Windows and macOS
- [ ] 6.8 CAI-4055 OPS (no PR): an agent installs by hand on both test machines before a release that changes setup, bootstrap or the install pages
- [ ] 6.9 CAI-4099 SPIKE (no PR): verify that install runs on the Mac test host touch nothing of the Cairn that is in use there
- [ ] 6.10 CAI-4157 OPS (no PR): the Mac test host's install runner runs as its own macOS user and needs no login after a restart
- [ ] 6.11 CAI-4313 The install run's browser check signs in through Access with an email code, the way a person does
- [ ] 6.12 CAI-4541 Answers-mode setup installs a gateway with verified existing sign-ins
  - Built; waits for one run through the installed CLI.
- [ ] 6.13 CAI-4596 A cancelled Install run still uninstalls and releases its test machine
- [ ] 6.14 CAI-3730 The test machines' sign-in status notices a refused Claude refresh token
- [ ] 6.15 CAI-3826 The Windows install nightly fails when any process the install starts shows a visible window on the guest desktop
- [ ] 6.16 CAI-6552 OPS (no PR): both Windows install guests are rebuilt before their 90-day Windows evaluation ends, about Feb 5, 2027
  - First try whether `slmgr /rearm` extends the evaluation.
- [x] 6.17 CAI-6876 The Windows install run waits until Defender's protection is on
- [ ] 6.18 CAI-3169 Test runs leave no temp folders behind: everything a test makes goes with the run
- [ ] 6.19 CAI-7442 Both Mac install guests bring Codex to Cairn's version before the machine check
- [ ] 6.20 CAI-7423 The reinstall run also restores a corpus from another machine, on Windows and macOS
- [ ] 6.21 CAI-7422 `cairn setup check --machine` says whose fault a failure is, notices an agent kind that vanished, and proves one tool message
- [ ] 6.22 CAI-7597 The Windows install guests get current agents before setup: the Claude Code that a new person gets that day, and the Codex that Cairn starts agents with
- [ ] 6.23 CAI-7604 Install and nightly runs work without a saved GitHub login in the test guests (depends on: 14.3)
- [ ] 6.24 CAI-7549 The install run's pair of a Windows host and a Mac member lists both machines and starts an agent on the Mac
- [ ] 6.25 CAI-7591 The pair of a Windows host and a Mac member can stay up for a rehearsal, with an end time after which both are removed (depends on: 6.24)
- [ ] 6.26 CAI-7616 On macOS and Linux too, the test process guard gives each test run a home folder of its own, so no test can reach the person's real settings
- [ ] 6.27 CAI-7609 The tests' stand-in for Claude never writes the environment's values to disk

## 7. Rare faults that wait

Most were found by reading code, a few were seen once. Nobody works on these until the trigger on the ticket happens.

- [ ] 7.1 CAI-6481 OPS (no PR): Measure the host deploy's start-only canary on a macOS or Linux host, as the second data point for CANARY_CEILING_MS
- [x] 7.2 CAI-5983 After a failed link-mode install on the Windows host, the install record names the release that is actually running
- [x] 7.3 CAI-5908 A cairn install refused at the Herdr consent gate leaves the install record and Herdr config unchanged, even with a recovery pending
- [x] 7.4 CAI-5856 After the runner installs a host release, the go script runs every post-deploy check as one command and writes one clearance file
- [x] 7.5 CAI-5397 After a macOS member upgrade restores the old service, a timed-out first PID read reports "activation unconfirmed", instead of "not running" while the job runs
- [ ] 7.6 CAI-5292 On Windows, uninstall's detached cleanup holds the review lock until its deletes finish, so a review can't start and lose its files
- [x] 7.7 CAI-5145 A host update leaves no lane dead after its model stream was cut
- [x] 7.20 CAI-6862 A notice about a stopped lane waits until its orchestrator's machine is connected
- [x] 7.8 CAI-5052 On macOS, agent CLI lookups through an injected runner still wait for profile workers after a fatal login-shell exit
- [x] 7.9 CAI-4868 Member setup reports done without applying a new gateway port when the host can't read its install record
- [x] 7.10 CAI-4776 Windows setup refuses an elevated shell before it looks up or runs any tool
- [x] 7.11 CAI-4508 cairn uninstall on a member whose join approval never completed exits 1 and leaves Cairn's tools and bin behind
- [ ] 7.12 CAI-4496 A Mac connector update keeps the old plist until the new job is confirmed, and reports a cleanup failure without undoing the install
- [ ] 7.13 CAI-4483 cairn sign-herdr repairs an interrupted binary swap from the recorded file identities
- [ ] 7.14 CAI-3731 Configured Claude routes leave the renderer unset on fresh installs
- [x] 7.15 CAI-3723 cairn setup works from a PowerShell 7 window on Windows
- [x] 7.16 CAI-6752 Uninstall removes a gateway data volume only when it is the one Cairn made, not by its name alone
- [x] 7.17 CAI-6380 On Windows, decide which gateway key a store leaves behind when it runs out of time before the rename
- [ ] 7.18 CAI-6427 On `windows-latest`, find who holds the folder of the connector's concurrent Corepack test when its removal fails with `EBUSY`
  - The case already waits for its child processes, so they are not the holder.
- [ ] 7.19 CAI-6818 `cairn tracked-work restore` refuses a backup file that holds no Cairn data
  - Seen on Dec 23 on scratch stores: an empty file replaced a live store, and the command ended with 0.
- [ ] 7.21 CAI-6920 Flake: the Windows host install test starts PowerShell once more than it may, although every case passes
- [ ] 7.22 CAI-7022 Flake: the uninstall test for an old corpus failed once on `windows-latest`
- [ ] 7.23 CAI-7428 Flake: on Windows, the corpus lock test "keeps both edits when both writers take the lock" ended in "AB" once, and it can't tell a lost edit from a refused writer
- [ ] 7.24 CAI-7624 Flake: cli setup-questions "public CLI saves host answers, refuses an unsupported POSIX shell and prints join" finds no saved port, once in CI
  - Waits for: The test fails a second time, or somebody changes this case anyway.
- [ ] 7.25 CAI-7621 The macOS CI job's type check of the CLI gets the same memory limit as the other jobs, instead of failing with "Reached heap limit"
  - Waits for: A second pull request fails this way, or ci.yml is changed anyway.

## 8. Features that wait

Each waits for the trigger on its ticket.

- [x] 8.1 CAI-6163 When a person chose Claude or Codex in setup and later cannot sign in to it, setup lets them drop that agent and continue, instead of failing the run and leaving a manual uninstall; canceled in Linear, replaced by 10.7
- [x] 8.2 CAI-6034 The Releases page shows only real releases: builds of single commits move into one shared "Builds" pre-release (depends on: 8.9)
- [ ] 8.3 CAI-4294 Spec: a planned host restart holds fleet work and resumes it afterwards
- [ ] 8.4 CAI-4221 Move the host role to another machine in an existing fleet (depends on: 12.1, 12.2, 12.4, 12.5, 12.6, 12.7, 12.8, 12.9, 12.10, 12.11, 12.13)
- [ ] 8.5 CAI-3200 cairn uninstall on a Linux member removes its systemd user units and the state the member install wrote
- [ ] 8.6 CAI-2498 `cairn install --role host` runs on Linux, so a Linux machine can host a fleet
- [ ] 8.7 CAI-2441 A machine flagged as drifted can be brought up to date from the web
- [x] 8.8 CAI-7009 Builds are read only from the shared "Builds" pre-release, and the old "Build <sha>" entries and tags are gone (depends on: 8.2)
- [x] 8.9 CAI-7013 The bootstrap downloads a build named with `--ref` without a GitHub sign-in
- [ ] 8.10 CAI-7514 An Intel Mac can be the host with only Claude Code
  - Waits for: Somebody asks for it.

## 9. Tickets of the AWS install route

The nightly install runs moved to test machines at home. The AWS route is retired (CAI-6029), and these tickets are canceled.

- [x] 9.1 CAI-4735 The per-run AWS Windows Install controller core exists switched off: resumable host steps, write-ahead control records and owned-resource recovery; canceled in Linear
- [x] 9.2 CAI-4742 The prospective per-run AWS Windows stack, runner document and prereq checks exist as reviewed source, apart from the live bytes setup compares; canceled in Linear
- [x] 9.3 CAI-4739 An inert guard outside the Install queue bounds a lost per-run AWS Windows controller and sweeps only that attempt's owned resources (depends on: 9.1); canceled in Linear
- [x] 9.4 CAI-4738 The per-run AWS Windows guest serves an install runner then an uninstall runner, each bound to its own instance, stage and attempt, switched off (depends on: 9.1); canceled in Linear
- [x] 9.5 CAI-4786 The per-run AWS Windows Install controller recovers owned resources after a crash, switched off: takeover saved durably, pruning only on terminal command proof (depends on: 9.1); canceled in Linear
- [x] 9.6 CAI-4582 An opt-in Install run launches the per-run AWS Windows machine, exports its evidence, and terminates it (depends on: 9.2, 9.3, 9.4, 9.1); canceled in Linear
- [x] 9.7 CAI-4569 The Windows host route uses the per-run AWS instance (depends on: 9.6); canceled in Linear
- [x] 9.8 CAI-4574 The Windows uninstall stage runs on its own from an installed Windows image (depends on: 9.7); canceled in Linear
- [x] 9.9 CAI-4640 A guided script removes the AWS setup for the Windows Install route without touching a live run (depends on: 9.6); canceled in Linear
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

## 11. A smooth update of the whole fleet from the page

One click on the page updates the whole fleet, and a failed update goes back.

- [x] 11.1 CAI-4429 The host knows the newest proven build and says why a machine can't take it (depends on: 11.15, 11.16)
- [x] 11.2 CAI-7362 The director can read the fleet's machines with one tool: build, state, and whether an update is available or why not (depends on: 11.1)
- [x] 11.3 CAI-7312 Update stands at its machine, shows only where a click works, and closing its terminal can't end it
- [x] 11.4 CAI-7290 A Mac whose Cairn starts with the machine updates without a password, like a Mac that starts it at sign-in
- [x] 11.5 CAI-7193 Setup's final check also starts, prompts and ends a Gemini agent, instead of "No installed agent kinds are reported" on a machine that has only agy
- [ ] 11.6 CAI-7329 "Updated" appears only after the host has checked the updated machine (depends on: 11.5, 11.3)
- [x] 11.7 CAI-7324 OPS (no PR): one real review goes through a restart of a test host, and we see whether its result survives
- [x] 11.8 CAI-7330 Everything a host update can change stands on one list, and one command saves it as one set
- [x] 11.9 CAI-7360 One command puts a saved host state back as one set, and says what stayed and what went back (depends on: 11.8)
- [ ] 11.10 CAI-7346 A failed host update puts the saved set and the old release back, instead of installing the old release again (depends on: 11.8, 11.9)
- [ ] 11.11 CAI-7338 A host update does its checks before it stops Cairn, so the page is away for under a minute (depends on: 11.8, 11.10)
- [ ] 11.12 CAI-7339 A host update goes on by itself after a crash or a restart, and its way back always has its full time (depends on: 11.8, 11.10)
- [ ] 11.13 CAI-7341 After a host update nobody but the check reaches the new version until the check has passed (depends on: 11.11, 11.12)
- [ ] 11.14 CAI-7340 While the host updates itself, open pages say "Updating, back in about N minutes" and come back by themselves (depends on: 11.8, 11.3, 11.10)
- [x] 11.15 CAI-4418 A build that passed its tests gets a proof file beside it, and proven builds are never cleaned up
- [x] 11.16 CAI-7361 A proof file states how new its build is, and a test reads the needs out of a real archive
- [x] 11.17 CAI-4419 Each night the newest build is installed, started and updated on the Windows test machine without an agent
- [x] 11.18 CAI-7326 The nightly proof run starts by itself after a green install run, and a broken build shows that it can fail (depends on: 11.17)
- [x] 11.19 CAI-7379 The spawn test on Windows calls an agent stopped only when Herdr's saved session no longer names it
- [ ] 11.20 CAI-7159 The Windows test machine's Claude sign-in has a saved copy, and the start test restores it instead of signing in again by mail
- [ ] 11.21 CAI-7332 The host updates itself from the page: one click, no second machine, and the page finds the same run again afterwards (depends on: 11.8, 11.6, 11.1, 11.11, 11.12, 11.14, 11.13, 11.10)
- [ ] 11.22 CAI-4431 After the host's update the members follow by themselves, one after the other, from the operator's one click (depends on: 11.6, 11.21)
- [ ] 11.23 CAI-7331 Each machine has a setting on the page: Cairn starts when you sign in, or when the computer starts (depends on: 11.4)
- [ ] 11.24 CAI-5322 A Windows computer's Cairn comes back after a restart without anyone signing in
- [ ] 11.25 CAI-7374 The nightly build test fails when Cairn names a file that is not on its list of what an update can change (depends on: 11.10)
- [ ] 11.26 CAI-7451 Update from the app works on a machine whose terminal shell is not zsh or Windows PowerShell
- [ ] 11.27 CAI-7443 The nightly update try counts a night as covered only when a result was written, and the test VM never stays on after a lost runner
  - Waits for: The nightly update try is to decide something by itself, or a night has no entry.
- [ ] 11.28 CAI-7449 The release candidate run updates the newest earlier release to the candidate, on Windows and macOS
  - Waits for: CAI-4423 is merged and the first release candidate for v1.0.0 is planned.
- [ ] 11.29 CAI-7432 A failed update of a machine that is off still shows after the host restarts
  - Waits for: Somebody misses a failed update after a restart, or CAI-7329 is built.
- [ ] 11.30 CAI-7444 A first restore can go on over changed stores, and keeps each one beside, when the new release doesn't run either

## 12. The host moves to another machine

The host moves only on the operator's yes, and a broken move goes on or goes back.

- [ ] 12.1 CAI-2681 A backed-up corpus can be put in place on a new machine, with one command and by the docs
- [x] 12.2 CAI-7287 A record of the operator's yes decides which machine is host, and a machine without it doesn't start as host
- [x] 12.3 CAI-7387 The record of who is host takes one open entry per yes, and its outcomes change only in the allowed order
- [x] 12.4 CAI-7289 The operator gets a loud alert when a machine comes up as host without the operator's yes (depends on: 12.2)
- [ ] 12.5 CAI-7381 The alert about a machine that stopped as host also reaches the operator's phone (depends on: 12.4)
- [x] 12.6 CAI-7304 Members follow a recorded move of the gateways to another machine by themselves, without a reinstall (depends on: 12.2)
- [x] 12.7 CAI-7383 The host refuses a move when a member knows a newer number of the record than the host itself (depends on: 12.6)
- [x] 12.8 CAI-7305 A move runs as a program of its own with a journal, and goes on or goes back after a break at any step (depends on: 12.2, 12.3)
- [ ] 12.9 CAI-7385 The move program is started for the preparation, goes on after a restart of the machine, and removes itself at the end (depends on: 12.8)
- [ ] 12.10 CAI-7386 Each machine of a move takes the record's entry from the host and confirms it, also when the host restarts in between (depends on: 12.8)
- [ ] 12.11 CAI-7307 Two machines of a fleet hand over data sealed, through the host, and nothing of it is stored on the way (depends on: 12.8, 12.2)
- [x] 12.12 CAI-7382 The host takes the yes to a move only from the operator's own sign-in, for exactly the plan that was shown
- [x] 12.13 CAI-7306 The yes to a move is given on a screen of its own, with the plan and a lever (depends on: 12.2, 12.12)
- [ ] 12.14 CAI-7393 The move program waits for the operator's yes, checks once more, and writes the record's steps on host, old and new machine
- [ ] 12.15 CAI-7456 A move waits for the operator's yes, and its screen names what it waits for (depends on: 12.14)
- [ ] 12.16 CAI-7446 Until the switch, `cairn role-move go-back` ends a move cleanly, and the operator can end the wait for an old machine that is gone (depends on: 12.9)
- [ ] 12.17 CAI-7447 The director can read a running move with one tool, and the guide says how a move goes (depends on: 12.9)
- [ ] 12.18 CAI-7445 After the yes, the move's screen says what the program does and how the move ended, instead of "Waiting for the move program" (depends on: 12.14)
- [ ] 12.19 CAI-7404 After the yes, the move's screen shows the real steps and how it ended, also once the new machine answers (depends on: 12.18, 12.9, 12.14)
- [ ] 12.20 CAI-7405 Until the switch, the operator can stop a running move from its screen, and it goes back (depends on: 12.16, 12.9, 12.14)
- [ ] 12.21 CAI-7424 A move doesn't begin while Cairn is being installed or updated on the host, the old or the new machine (depends on: 12.14)
- [ ] 12.22 CAI-7413 While a move of the host or the gateways is open, no install or update of Cairn begins on any machine
  - Waits for: CAI-7407 is merged.

## 13. Other work

Tickets that belong to neither of the two sections above.

- [ ] 13.1 CAI-7192 Setup accepts a machine whose only agent is Gemini, instead of refusing it with "Claude Code or Codex is required"
- [ ] 13.2 CAI-7194 Setup gives Gemini agents the Cairn tools too, and uninstall takes them away again (depends on: 13.1)
- [x] 13.3 CAI-7375 `cairn uninstall` and `cairn setup` work when the folder where agents start is a Git checkout or a link
- [ ] 13.4 CAI-7380 An agent that was stopped just before the computer went down stays stopped after the next start
- [ ] 13.5 CAI-7276 OPS (no PR): Cairn on a real Fedora x86 machine as a member, from install to uninstall (depends on: 8.4, 8.5)
- [ ] 13.6 CAI-7277 One computer with two systems shows as two machines, and the one that is off on purpose raises no alarm (depends on: 13.5)
- [ ] 13.7 CAI-7286 Machines of a fleet keep talking to each other on the local network when the internet is down

## 14. One computer with one account

A person with one computer and only a Claude, a Codex or a Gemini account can do a whole first day with Cairn, and a nightly run proves it.

- [ ] 14.1 CAI-7462 The stand-in model can let Claude change a file, commit it and open a pull request
- [ ] 14.2 CAI-7463 The one-computer run's pull request goes into a test repository with nothing private in it, and is cleaned up
- [ ] 14.3 CAI-7601 One setting names the account of a one-computer run in every part of the install test, instead of "without Codex: yes or no"
- [ ] 14.4 CAI-7464 Installed product has a one-computer run, with a job for macOS and one for Windows (depends on: 14.3)
- [ ] 14.5 CAI-7465 On a Mac alone, a person with only Claude gets from the installer to an open pull request (depends on: 14.2, 14.1, 14.4)
- [ ] 14.6 CAI-7466 On Windows alone, a person with only Claude gets from the installer to an open pull request (depends on: 14.5)
- [ ] 14.7 CAI-7592 Setup's last check also tests a Gemini agent that uses the machine's own Google sign-in, without a gateway
- [ ] 14.8 CAI-7593 The one-computer run takes the account as a setting, and does the day with only Codex (depends on: 14.3, 14.5)
- [ ] 14.9 CAI-7594 The one-computer run does the day with only Gemini (depends on: 14.8, 14.7)
- [ ] 14.10 CAI-7467 The one-computer run starts a review with only Claude reviewers and reads each verdict (depends on: 14.5)
- [ ] 14.11 CAI-7468 The one-computer run shows the readiness ledger's answer as its last step (depends on: 14.5)
  - Waits for: CAI-7440 is merged.
- [ ] 14.12 CAI-7515 The one-computer run's board step shows the pull request in a throwaway Linear project (depends on: 14.5)
- [ ] 14.13 CAI-7469 The one-computer run starts by itself every night at about 6:00 AM ET (depends on: 14.6)
- [ ] 14.14 CAI-7543 The one-computer run goes from a wish to a merged change, as its last step (depends on: 14.6, 14.5)
  - Waits for: CAI-7560, CAI-7528, CAI-7473, CAI-4747, CAI-7542, CAI-7541, CAI-7540 are merged.
- [ ] 14.15 CAI-7470 OPS (no PR): one whole day on one computer with a real Claude login, once on macOS and once on Windows, before 1.0.0 (depends on: 14.6, 14.10)
- [ ] 14.16 CAI-7619 OPS (no PR): Renew the GitHub key of the one-computer install run before it ends on Mar 27, 2027
  - Waits for: Mar 17, 2027, or a one-computer run that GitHub refuses with 401 or 403.
- [ ] 14.17 CAI-7457 EPIC: One computer, one Claude login: a nightly run does a person's whole first day (depends on: 14.1, 14.2, 14.3, 14.4, 14.5, 14.6, 14.7, 14.8, 14.9, 14.10, 14.11, 14.12, 14.13, 14.14, 14.15)

## 15. Cairn without a web address

A person who has no domain uses Cairn at the computer's own address, with a sign-in of its own.

- [ ] 15.1 CAI-7551 Without a web address the host gives this browser a sign-in for a one-time code from `open`, and can end it (host and command)
- [ ] 15.2 CAI-7586 The page signs in with the code from `open`, keeps the sign-in, and shows a new one at once with "End it" (depends on: 15.1)
- [ ] 15.3 CAI-7587 Without a web address the passphrase makes a program and never the person, and the host answers only at its own name (depends on: 15.2)
- [ ] 15.4 CAI-7554 Settings can save at the computer's own address, so a person without a web address can add a GitHub token, a Linear key or an account (depends on: 15.3, 15.1)
- [ ] 15.5 CAI-7553 The corpus machine accepts the page's own sign-in for approving a document, not only Cloudflare's (depends on: 15.3, 15.1)
- [ ] 15.6 CAI-7555 Setup works without a domain: "Only on this computer" is the first choice, and one sentence says what needs a web address (depends on: 15.3, 15.1)
- [ ] 15.7 CAI-7556 A web address can be added to a finished install without a new install, and the page says "Needs a web address" where something needs one (depends on: 15.1)
- [ ] 15.8 CAI-7583 The page lists the local sign-ins with their time and browser, and the person ends one there (depends on: 15.2, 15.1)
- [ ] 15.9 CAI-7552 Lifting a stop, the switch for starts, saving a key and connecting the GitHub app ask for the fingerprint, Windows Hello or the PIN each time, and the host checks it (depends on: 15.3, 15.1)
- [ ] 15.10 CAI-7584 The guarded actions ask for the fingerprint, Windows Hello or the PIN, each time and in the page (depends on: 15.9)
- [ ] 15.11 CAI-7585 A host with a web address asks for the fingerprint at the same guarded actions (depends on: 15.10)

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "CAI-6477", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.2", "ticket": "CAI-4914", "noPr": null, "dependsOn": ["1.1"], "waitsFor": "CAI-5273 is merged; then only the restore without a model gateway is left here.", "complexity": "standard", "gate": "none" },
    { "task": "1.3", "ticket": "CAI-5387", "noPr": null, "dependsOn": ["1.2"], "complexity": null, "gate": "none" },
    { "task": "1.4", "ticket": "CAI-6480", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.5", "ticket": "CAI-5025", "noPr": null, "dependsOn": ["1.4"], "complexity": "judgment", "gate": "none" },
    { "task": "1.6", "ticket": "CAI-4997", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.1", "ticket": "CAI-6650", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.2", "ticket": "CAI-5676", "noPr": null, "dependsOn": ["2.3"], "complexity": "judgment", "gate": "none" },
    { "task": "2.3", "ticket": "CAI-6258", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.4", "ticket": "CAI-5963", "noPr": null, "dependsOn": ["2.3"], "complexity": "judgment", "gate": "none" },
    { "task": "2.5", "ticket": "CAI-5964", "noPr": null, "dependsOn": ["2.4"], "complexity": null, "gate": "none" },
    { "task": "2.6", "ticket": "CAI-5999", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.7", "ticket": "CAI-3167", "noPr": "OPS", "dependsOn": [], "waitsFor": "The next update of the live host.", "complexity": "standard", "gate": "none" },
    { "task": "2.8", "ticket": "CAI-3845", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.9", "ticket": "CAI-5232", "noPr": null, "dependsOn": ["2.11"], "waitsFor": "The real run of CAI-6982 on a Mac and on a Windows member.", "complexity": "judgment", "gate": "none" },
    { "task": "2.10", "ticket": "CAI-6702", "noPr": null, "dependsOn": ["2.8"], "waitsFor": "A Mac keeps more than two release folders after an upgrade, or a running process has lost its release folder.", "complexity": "standard", "gate": "none" },
    { "task": "2.11", "ticket": "CAI-6723", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.12", "ticket": "CAI-6763", "noPr": null, "dependsOn": ["2.3"], "complexity": "judgment", "gate": "none" },
    { "task": "2.13", "ticket": "CAI-6844", "noPr": null, "dependsOn": [], "waitsFor": "Its proof on the Windows test machine, after the install run of Dec 25.", "complexity": "judgment", "gate": "none" },
    { "task": "2.14", "ticket": "CAI-6845", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.15", "ticket": "CAI-5889", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.16", "ticket": "CAI-6864", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.17", "ticket": "CAI-6948", "noPr": null, "dependsOn": [], "waitsFor": "The cutover to the public repository is done; until then it is built and reviewed, not merged.", "complexity": "standard", "gate": "none" },
    { "task": "2.18", "ticket": "CAI-6947", "noPr": null, "dependsOn": ["2.17"], "complexity": "judgment", "gate": "none" },
    { "task": "2.19", "ticket": "CAI-6951", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.20", "ticket": "CAI-6959", "noPr": null, "dependsOn": ["2.18"], "waitsFor": "A release is to bring a Herdr version other than 0.9.5.", "complexity": "judgment", "gate": "none" },
    { "task": "2.21", "ticket": "CAI-6972", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.22", "ticket": "CAI-6982", "noPr": null, "dependsOn": ["2.23", "2.27", "2.28", "2.29"], "complexity": "judgment", "gate": "none" },
    { "task": "2.23", "ticket": "CAI-6993", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "2.24", "ticket": "CAI-7065", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.25", "ticket": "CAI-7072", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "2.26", "ticket": "CAI-7073", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "2.27", "ticket": "CAI-7075", "noPr": null, "dependsOn": ["2.25", "2.26"], "complexity": "judgment", "gate": "none" },
    { "task": "2.28", "ticket": "CAI-7074", "noPr": null, "dependsOn": ["2.26", "10.13", "10.9"], "complexity": "judgment", "gate": "none" },
    { "task": "2.29", "ticket": "CAI-7092", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.1", "ticket": "CAI-5352", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.2", "ticket": "CAI-6639", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.3", "ticket": "CAI-4986", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.4", "ticket": "CAI-3494", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.5", "ticket": "CAI-4589", "noPr": null, "dependsOn": [], "waitsFor": "A Mac install run that fails.", "complexity": "judgment", "gate": "none" },
    { "task": "3.6", "ticket": "CAI-6705", "noPr": null, "dependsOn": ["3.1"], "complexity": "standard", "gate": "none" },
    { "task": "3.7", "ticket": "CAI-6740", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.8", "ticket": "CAI-6760", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.9", "ticket": "CAI-6771", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.10", "ticket": "CAI-6863", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.11", "ticket": "CAI-7042", "noPr": null, "dependsOn": [], "complexity": "mechanical", "gate": "none" },
    { "task": "3.12", "ticket": "CAI-7045", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.13", "ticket": "CAI-7539", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.14", "ticket": "CAI-7516", "noPr": null, "dependsOn": ["3.13"], "waitsFor": "CAI-7503 is merged", "complexity": "judgment", "gate": "none" },
    { "task": "3.15", "ticket": "CAI-7567", "noPr": null, "dependsOn": ["7.22"], "complexity": "standard", "gate": "none" },
    { "task": "4.1", "ticket": "CAI-6638", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.2", "ticket": "CAI-4021", "noPr": null, "dependsOn": ["4.1"], "complexity": "standard", "gate": "none" },
    { "task": "4.3", "ticket": "CAI-5245", "noPr": null, "dependsOn": [], "waitsFor": "A good install night; then the two test machines run once as a pair.", "complexity": "standard", "gate": "none" },
    { "task": "5.1", "ticket": "CAI-5347", "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.2", "ticket": "CAI-4909", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.10", "ticket": "CAI-6869", "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.11", "ticket": "CAI-6866", "noPr": null, "dependsOn": [], "waitsFor": "A real machine shows the wrong message, or a Mac member is uninstalled after a take-over.", "complexity": "standard", "gate": "none" },
    { "task": "5.12", "ticket": "CAI-6873", "noPr": null, "dependsOn": [], "waitsFor": "The next machine that has to be adopted.", "complexity": "standard", "gate": "none" },
    { "task": "5.3", "ticket": "CAI-4907", "noPr": "OPS", "dependsOn": ["5.2", "5.10"], "complexity": "standard", "gate": "none" },
    { "task": "5.4", "ticket": "CAI-4832", "noPr": null, "dependsOn": [], "waitsFor": "A decision on how a key that several machines share is replaced on all of them.", "complexity": "judgment", "gate": "none" },
    { "task": "5.5", "ticket": "CAI-5757", "noPr": "OPS", "dependsOn": ["5.4"], "complexity": "standard", "gate": "none" },
    { "task": "5.6", "ticket": "CAI-5348", "noPr": "OPS", "dependsOn": [], "waitsFor": "The next planned restart of that VM (CAI-5324).", "complexity": "standard", "gate": "none" },
    { "task": "5.7", "ticket": "CAI-5346", "noPr": "OPS", "dependsOn": [], "waitsFor": "The operator wants to reach that login screen; it needs a DNS entry and a few clicks on the machine.", "complexity": "judgment", "gate": "none" },
    { "task": "5.8", "ticket": "CAI-4001", "noPr": "OPS", "dependsOn": [], "waitsFor": "A lane needs that desktop and is stopped at the PIN page.", "complexity": "standard", "gate": "none" },
    { "task": "5.9", "ticket": "CAI-6594", "noPr": "OPS", "dependsOn": [], "waitsFor": "A cleaned folder has a write entry for a sandbox account again, or Codex is seen changing something in one of the remaining places.", "complexity": "standard", "gate": "none" },
    { "task": "5.13", "ticket": "CAI-6900", "noPr": null, "dependsOn": ["2.3"], "waitsFor": "The setup work of section 10 is done.", "complexity": "standard", "gate": "none" },
    { "task": "5.14", "ticket": "CAI-6925", "noPr": "OPS", "dependsOn": [], "waitsFor": "Another graphics crash, or Jan 15, 2027.", "complexity": "standard", "gate": "none" },
    { "task": "5.15", "ticket": "CAI-7081", "noPr": "OPS", "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "6.1", "ticket": "CAI-3637", "noPr": null, "dependsOn": [], "waitsFor": "A good install night; then the two test machines run once as a pair.", "complexity": "judgment", "gate": "none" },
    { "task": "6.2", "ticket": "CAI-4539", "noPr": null, "dependsOn": [], "waitsFor": "A fault in the browser or uninstall stage costs a second full install run on the Mac.", "complexity": "judgment", "gate": "none" },
    { "task": "6.3", "ticket": "CAI-4515", "noPr": null, "dependsOn": ["6.2"], "complexity": "judgment", "gate": "none" },
    { "task": "6.4", "ticket": "CAI-4552", "noPr": null, "dependsOn": ["6.2"], "complexity": "standard", "gate": "none" },
    { "task": "6.5", "ticket": "CAI-4562", "noPr": null, "dependsOn": [], "waitsFor": "An installer fix cannot be proved without publishing it first.", "complexity": "judgment", "gate": "none" },
    { "task": "6.6", "ticket": "CAI-4573", "noPr": null, "dependsOn": ["6.5"], "complexity": "judgment", "gate": "none" },
    { "task": "6.7", "ticket": "CAI-4051", "noPr": null, "dependsOn": [], "waitsFor": "The public announcement of Cairn, or a broken build that reaches one of the operator's machines.", "complexity": null, "gate": "none" },
    { "task": "6.8", "ticket": "CAI-4055", "noPr": "OPS", "dependsOn": [], "waitsFor": "A setup change breaks an install by hand although the nightly passed.", "complexity": null, "gate": "none" },
    { "task": "6.9", "ticket": "CAI-4099", "noPr": "SPIKE", "dependsOn": [], "waitsFor": "An install run touches the Cairn in use on the Mac test host.", "complexity": "judgment", "gate": "none" },
    { "task": "6.10", "ticket": "CAI-4157", "noPr": "OPS", "dependsOn": [], "waitsFor": "An install run touches the Cairn in use on the Mac test host, or its runner stays offline after a restart.", "complexity": "standard", "gate": "none" },
    { "task": "6.11", "ticket": "CAI-4313", "noPr": null, "dependsOn": [], "waitsFor": "A person's sign-in with an emailed code fails while the install checks pass.", "complexity": "standard", "gate": "none" },
    { "task": "6.12", "ticket": "CAI-4541", "noPr": null, "dependsOn": [], "waitsFor": "Task 10.13, which removes this case.", "complexity": "standard", "gate": "none" },
    { "task": "6.13", "ticket": "CAI-4596", "noPr": null, "dependsOn": [], "waitsFor": "A test guest is found still installed or held after a cancelled run.", "complexity": null, "gate": "none" },
    { "task": "6.14", "ticket": "CAI-3730", "noPr": null, "dependsOn": [], "waitsFor": "The status accepts a sign-in and calls with it then fail.", "complexity": "judgment", "gate": "none" },
    { "task": "6.15", "ticket": "CAI-3826", "noPr": null, "dependsOn": [], "waitsFor": "The two windows without a known owner in the install run are explained.", "complexity": "standard", "gate": "none" },
    { "task": "6.16", "ticket": "CAI-6552", "noPr": "OPS", "dependsOn": [], "waitsFor": "Jan 11, 2027.", "complexity": "standard", "gate": "none" },
    { "task": "6.17", "ticket": "CAI-6876", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.18", "ticket": "CAI-3169", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.19", "ticket": "CAI-7442", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.20", "ticket": "CAI-7423", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.21", "ticket": "CAI-7422", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.22", "ticket": "CAI-7597", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.23", "ticket": "CAI-7604", "noPr": null, "dependsOn": ["14.3"], "complexity": "judgment", "gate": "none" },
    { "task": "6.24", "ticket": "CAI-7549", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "6.25", "ticket": "CAI-7591", "noPr": null, "dependsOn": ["6.24"], "complexity": "standard", "gate": "none" },
    { "task": "6.26", "ticket": "CAI-7616", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.27", "ticket": "CAI-7609", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "7.1", "ticket": "CAI-6481", "noPr": "OPS", "dependsOn": [], "waitsFor": "The start test of a new release reaches its 60 second limit, or a macOS or Linux host is installed.", "complexity": null, "gate": "none" },
    { "task": "7.2", "ticket": "CAI-5983", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none" },
    { "task": "7.3", "ticket": "CAI-5908", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none" },
    { "task": "7.4", "ticket": "CAI-5856", "noPr": null, "dependsOn": [], "waitsFor": "A host update reports DONE, and afterwards a store does not open or two programs do not understand each other.", "complexity": "standard", "gate": "none" },
    { "task": "7.5", "ticket": "CAI-5397", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "7.6", "ticket": "CAI-5292", "noPr": null, "dependsOn": [], "waitsFor": "A review on Windows loses files to an uninstall.", "complexity": "judgment", "gate": "none" },
    { "task": "7.7", "ticket": "CAI-5145", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "7.20", "ticket": "CAI-6862", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "7.8", "ticket": "CAI-5052", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "7.9", "ticket": "CAI-4868", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "7.10", "ticket": "CAI-4776", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "7.11", "ticket": "CAI-4508", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "7.12", "ticket": "CAI-4496", "noPr": null, "dependsOn": [], "waitsFor": "A connector update on a Mac fails and nobody can tell what was kept.", "complexity": "judgment", "gate": "none" },
    { "task": "7.13", "ticket": "CAI-4483", "noPr": null, "dependsOn": [], "waitsFor": "Signing Herdr on a Mac is refused because of an interrupted swap.", "complexity": "judgment", "gate": "none" },
    { "task": "7.14", "ticket": "CAI-3731", "noPr": null, "dependsOn": [], "waitsFor": "A lane stops at the question for a renderer.", "complexity": "judgment", "gate": "none" },
    { "task": "7.15", "ticket": "CAI-3723", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "7.16", "ticket": "CAI-6752", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "7.17", "ticket": "CAI-6380", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "7.18", "ticket": "CAI-6427", "noPr": null, "dependsOn": [], "waitsFor": "The next EBUSY failure of this test, with the name of the process that holds the folder.", "complexity": "standard", "gate": "none" },
    { "task": "7.19", "ticket": "CAI-6818", "noPr": null, "dependsOn": [], "waitsFor": "A killed backup leaves an empty or cut-short file, or CAI-6763 starts.", "complexity": "standard", "gate": "none" },
    { "task": "7.21", "ticket": "CAI-6920", "noPr": null, "dependsOn": [], "waitsFor": "The next red run, whose log now names the test case that asked for each start.", "complexity": "standard", "gate": "none" },
    { "task": "7.22", "ticket": "CAI-7022", "noPr": null, "dependsOn": [], "waitsFor": "The same case fails a second time.", "complexity": "standard", "gate": "none" },
    { "task": "7.23", "ticket": "CAI-7428", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "7.24", "ticket": "CAI-7624", "noPr": null, "dependsOn": [], "waitsFor": "The test fails a second time, or somebody changes this case anyway", "complexity": "standard", "gate": "none" },
    { "task": "7.25", "ticket": "CAI-7621", "noPr": null, "dependsOn": [], "waitsFor": "A second pull request fails this way, or ci.yml is changed anyway", "complexity": "standard", "gate": "none" },
    { "task": "8.1", "ticket": "CAI-6163", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "8.2", "ticket": "CAI-6034", "noPr": null, "dependsOn": ["8.9"], "complexity": "judgment", "gate": "none" },
    { "task": "8.3", "ticket": "CAI-4294", "noPr": null, "dependsOn": [], "waitsFor": "The operator asks for it, or a planned restart of the host loses work again.", "complexity": "judgment", "gate": "none" },
    { "task": "8.4", "ticket": "CAI-4221", "noPr": null, "dependsOn": ["12.1", "12.2", "12.4", "12.5", "12.6", "12.7", "12.8", "12.9", "12.10", "12.11", "12.13"], "complexity": "judgment", "gate": "none" },
    { "task": "8.5", "ticket": "CAI-3200", "noPr": null, "dependsOn": [], "waitsFor": "The operator adds a Linux machine to the fleet.", "complexity": null, "gate": "none" },
    { "task": "8.6", "ticket": "CAI-2498", "noPr": null, "dependsOn": [], "waitsFor": "The operator wants a Linux host.", "complexity": "standard", "gate": "none" },
    { "task": "8.7", "ticket": "CAI-2441", "noPr": null, "dependsOn": [], "waitsFor": "An old Claude Code or Codex on a fleet machine causes trouble and is updated by hand.", "complexity": "judgment", "gate": "none" },
    { "task": "8.8", "ticket": "CAI-7009", "noPr": null, "dependsOn": ["8.2"], "complexity": "standard", "gate": "none" },
    { "task": "8.9", "ticket": "CAI-7013", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "8.10", "ticket": "CAI-7514", "noPr": null, "dependsOn": [], "waitsFor": "Somebody asks for it", "complexity": "standard", "gate": "none" },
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
    { "task": "11.1", "ticket": "CAI-4429", "noPr": null, "dependsOn": ["11.15", "11.16"], "complexity": "standard", "gate": "none" },
    { "task": "11.2", "ticket": "CAI-7362", "noPr": null, "dependsOn": ["11.1"], "complexity": "standard", "gate": "none" },
    { "task": "11.3", "ticket": "CAI-7312", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.4", "ticket": "CAI-7290", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "11.5", "ticket": "CAI-7193", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.6", "ticket": "CAI-7329", "noPr": null, "dependsOn": ["11.5", "11.3"], "complexity": "standard", "gate": "none" },
    { "task": "11.7", "ticket": "CAI-7324", "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.8", "ticket": "CAI-7330", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "11.9", "ticket": "CAI-7360", "noPr": null, "dependsOn": ["11.8"], "complexity": "judgment", "gate": "none" },
    { "task": "11.10", "ticket": "CAI-7346", "noPr": null, "dependsOn": ["11.8", "11.9"], "complexity": "judgment", "gate": "none" },
    { "task": "11.11", "ticket": "CAI-7338", "noPr": null, "dependsOn": ["11.8", "11.10"], "complexity": "judgment", "gate": "none" },
    { "task": "11.12", "ticket": "CAI-7339", "noPr": null, "dependsOn": ["11.8", "11.10"], "complexity": "judgment", "gate": "none" },
    { "task": "11.13", "ticket": "CAI-7341", "noPr": null, "dependsOn": ["11.11", "11.12"], "complexity": "judgment", "gate": "none" },
    { "task": "11.14", "ticket": "CAI-7340", "noPr": null, "dependsOn": ["11.8", "11.3", "11.10"], "complexity": "standard", "gate": "none" },
    { "task": "11.15", "ticket": "CAI-4418", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "11.16", "ticket": "CAI-7361", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.17", "ticket": "CAI-4419", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "11.18", "ticket": "CAI-7326", "noPr": null, "dependsOn": ["11.17"], "complexity": "standard", "gate": "none" },
    { "task": "11.19", "ticket": "CAI-7379", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.20", "ticket": "CAI-7159", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.21", "ticket": "CAI-7332", "noPr": null, "dependsOn": ["11.8", "11.6", "11.1", "11.11", "11.12", "11.14", "11.13", "11.10"], "complexity": "judgment", "gate": "none" },
    { "task": "11.22", "ticket": "CAI-4431", "noPr": null, "dependsOn": ["11.6", "11.21"], "complexity": "judgment", "gate": "none" },
    { "task": "11.23", "ticket": "CAI-7331", "noPr": null, "dependsOn": ["11.4"], "waitsFor": "Web V1 has shipped.", "complexity": "judgment", "gate": "none" },
    { "task": "11.24", "ticket": "CAI-5322", "noPr": null, "dependsOn": [], "waitsFor": "Web V1 has shipped.", "complexity": "judgment", "gate": "none" },
    { "task": "11.25", "ticket": "CAI-7374", "noPr": null, "dependsOn": ["11.10"], "complexity": null, "gate": "none" },
    { "task": "11.26", "ticket": "CAI-7451", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.27", "ticket": "CAI-7443", "noPr": null, "dependsOn": [], "waitsFor": "The nightly update try is to decide something by itself, or a night has no entry", "complexity": "standard", "gate": "none" },
    { "task": "11.28", "ticket": "CAI-7449", "noPr": null, "dependsOn": [], "waitsFor": "CAI-4423 is merged and the first release candidate for v1.0.0 is planned", "complexity": "standard", "gate": "none" },
    { "task": "11.29", "ticket": "CAI-7432", "noPr": null, "dependsOn": [], "waitsFor": "Somebody misses a failed update after a restart, or CAI-7329 is built", "complexity": "standard", "gate": "none" },
    { "task": "11.30", "ticket": "CAI-7444", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "12.1", "ticket": "CAI-2681", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "12.2", "ticket": "CAI-7287", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "12.3", "ticket": "CAI-7387", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "12.4", "ticket": "CAI-7289", "noPr": null, "dependsOn": ["12.2"], "complexity": "judgment", "gate": "none" },
    { "task": "12.5", "ticket": "CAI-7381", "noPr": null, "dependsOn": ["12.4"], "complexity": "standard", "gate": "none" },
    { "task": "12.6", "ticket": "CAI-7304", "noPr": null, "dependsOn": ["12.2"], "complexity": "judgment", "gate": "none" },
    { "task": "12.7", "ticket": "CAI-7383", "noPr": null, "dependsOn": ["12.6"], "complexity": "judgment", "gate": "none" },
    { "task": "12.8", "ticket": "CAI-7305", "noPr": null, "dependsOn": ["12.2", "12.3"], "complexity": "judgment", "gate": "none" },
    { "task": "12.9", "ticket": "CAI-7385", "noPr": null, "dependsOn": ["12.8"], "complexity": "judgment", "gate": "none" },
    { "task": "12.10", "ticket": "CAI-7386", "noPr": null, "dependsOn": ["12.8"], "complexity": "judgment", "gate": "none" },
    { "task": "12.11", "ticket": "CAI-7307", "noPr": null, "dependsOn": ["12.8", "12.2"], "complexity": "judgment", "gate": "none" },
    { "task": "12.12", "ticket": "CAI-7382", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "12.13", "ticket": "CAI-7306", "noPr": null, "dependsOn": ["12.2", "12.12"], "complexity": "judgment", "gate": "none" },
    { "task": "12.14", "ticket": "CAI-7393", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "12.15", "ticket": "CAI-7456", "noPr": null, "dependsOn": ["12.14"], "complexity": "judgment", "gate": "none" },
    { "task": "12.16", "ticket": "CAI-7446", "noPr": null, "dependsOn": ["12.9"], "complexity": "judgment", "gate": "none" },
    { "task": "12.17", "ticket": "CAI-7447", "noPr": null, "dependsOn": ["12.9"], "complexity": "standard", "gate": "none" },
    { "task": "12.18", "ticket": "CAI-7445", "noPr": null, "dependsOn": ["12.14"], "complexity": "standard", "gate": "none" },
    { "task": "12.19", "ticket": "CAI-7404", "noPr": null, "dependsOn": ["12.18", "12.9", "12.14"], "complexity": "standard", "gate": "none" },
    { "task": "12.20", "ticket": "CAI-7405", "noPr": null, "dependsOn": ["12.16", "12.9", "12.14"], "complexity": "judgment", "gate": "none" },
    { "task": "12.21", "ticket": "CAI-7424", "noPr": null, "dependsOn": ["12.14"], "complexity": "judgment", "gate": "none" },
    { "task": "12.22", "ticket": "CAI-7413", "noPr": null, "dependsOn": [], "waitsFor": "CAI-7407 is merged", "complexity": null, "gate": "none" },
    { "task": "13.1", "ticket": "CAI-7192", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "13.2", "ticket": "CAI-7194", "noPr": null, "dependsOn": ["13.1"], "complexity": "standard", "gate": "none" },
    { "task": "13.3", "ticket": "CAI-7375", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "13.4", "ticket": "CAI-7380", "noPr": null, "dependsOn": [], "waitsFor": "Somebody sees it in daily use, or the restart sweep is changed next.", "complexity": "standard", "gate": "none" },
    { "task": "13.5", "ticket": "CAI-7276", "noPr": "OPS", "dependsOn": ["8.4", "8.5"], "waitsFor": "CAI-4221 has moved the host to another machine.", "complexity": "standard", "gate": "none" },
    { "task": "13.6", "ticket": "CAI-7277", "noPr": null, "dependsOn": ["13.5"], "waitsFor": "CAI-7276 has passed.", "complexity": "judgment", "gate": "none" },
    { "task": "13.7", "ticket": "CAI-7286", "noPr": null, "dependsOn": [], "waitsFor": "The operator wants local models.", "complexity": "judgment", "gate": "none" },
    { "task": "14.1", "ticket": "CAI-7462", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "14.2", "ticket": "CAI-7463", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "14.3", "ticket": "CAI-7601", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "14.4", "ticket": "CAI-7464", "noPr": null, "dependsOn": ["14.3"], "complexity": "standard", "gate": "none" },
    { "task": "14.5", "ticket": "CAI-7465", "noPr": null, "dependsOn": ["14.2", "14.1", "14.4"], "complexity": "judgment", "gate": "none" },
    { "task": "14.6", "ticket": "CAI-7466", "noPr": null, "dependsOn": ["14.5"], "complexity": "standard", "gate": "none" },
    { "task": "14.7", "ticket": "CAI-7592", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "14.8", "ticket": "CAI-7593", "noPr": null, "dependsOn": ["14.3", "14.5"], "complexity": "standard", "gate": "none" },
    { "task": "14.9", "ticket": "CAI-7594", "noPr": null, "dependsOn": ["14.8", "14.7"], "complexity": "standard", "gate": "none" },
    { "task": "14.10", "ticket": "CAI-7467", "noPr": null, "dependsOn": ["14.5"], "complexity": "judgment", "gate": "none" },
    { "task": "14.11", "ticket": "CAI-7468", "noPr": null, "dependsOn": ["14.5"], "waitsFor": "CAI-7440 is merged", "complexity": "standard", "gate": "none" },
    { "task": "14.12", "ticket": "CAI-7515", "noPr": null, "dependsOn": ["14.5"], "complexity": "judgment", "gate": "none" },
    { "task": "14.13", "ticket": "CAI-7469", "noPr": null, "dependsOn": ["14.6"], "complexity": "standard", "gate": "none" },
    { "task": "14.14", "ticket": "CAI-7543", "noPr": null, "dependsOn": ["14.6", "14.5"], "waitsFor": "CAI-7560, CAI-7528, CAI-7473, CAI-4747, CAI-7542, CAI-7541, CAI-7540 are merged", "complexity": "standard", "gate": "none" },
    { "task": "14.15", "ticket": "CAI-7470", "noPr": "OPS", "dependsOn": ["14.6", "14.10"], "complexity": "standard", "gate": "none" },
    { "task": "14.16", "ticket": "CAI-7619", "noPr": "OPS", "dependsOn": [], "waitsFor": "Mar 17, 2027, or a one-computer run that GitHub refuses with 401 or 403", "complexity": "standard", "gate": "none" },
    { "task": "14.17", "ticket": "CAI-7457", "noPr": "OPS", "dependsOn": ["14.1", "14.2", "14.3", "14.4", "14.5", "14.6", "14.7", "14.8", "14.9", "14.10", "14.11", "14.12", "14.13", "14.14", "14.15"], "complexity": null, "gate": "none" },
    { "task": "15.1", "ticket": "CAI-7551", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "15.2", "ticket": "CAI-7586", "noPr": null, "dependsOn": ["15.1"], "complexity": "judgment", "gate": "none" },
    { "task": "15.3", "ticket": "CAI-7587", "noPr": null, "dependsOn": ["15.2"], "complexity": "judgment", "gate": "none" },
    { "task": "15.4", "ticket": "CAI-7554", "noPr": null, "dependsOn": ["15.3", "15.1"], "complexity": "judgment", "gate": "none" },
    { "task": "15.5", "ticket": "CAI-7553", "noPr": null, "dependsOn": ["15.3", "15.1"], "complexity": "judgment", "gate": "none" },
    { "task": "15.6", "ticket": "CAI-7555", "noPr": null, "dependsOn": ["15.3", "15.1"], "complexity": "judgment", "gate": "none" },
    { "task": "15.7", "ticket": "CAI-7556", "noPr": null, "dependsOn": ["15.1"], "complexity": "judgment", "gate": "none" },
    { "task": "15.8", "ticket": "CAI-7583", "noPr": null, "dependsOn": ["15.2", "15.1"], "complexity": "standard", "gate": "none" },
    { "task": "15.9", "ticket": "CAI-7552", "noPr": null, "dependsOn": ["15.3", "15.1"], "complexity": "judgment", "gate": "none" },
    { "task": "15.10", "ticket": "CAI-7584", "noPr": null, "dependsOn": ["15.9"], "complexity": "judgment", "gate": "none" },
    { "task": "15.11", "ticket": "CAI-7585", "noPr": null, "dependsOn": ["15.10"], "complexity": "judgment", "gate": "none" }
  ]
}
```
