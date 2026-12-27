## ADDED Requirements

### Requirement: Real-process journeys run nightly against the real product
The nightly SHALL run these journeys on one Linux runner (CAI-3390). They SHALL NOT run in PR CI; PR browser checks drive the built web app against mocked network replies (CAI-3391). A lane MAY also run existing journeys locally to check an approved cut, or run approved journey work once its blockers clear; local runs and red controls do not justify a new PR CI job. `specs/source-cut/spec.md` defines the public boundary, the existing journeys' role during cuts, the hold on new journeys, harness and runner changes, and CAI-3449's boundary-repair exception. The runner starts one sidecar, two connectors (each with its own config directory, machine credential, state and ports, admitted through the real admission path and talking to the sidecar over its real WebSocket), a stand-in agent that replies with known text, and a stub model upstream that records every request:

1. Spawn and chat: start a lane from the web app; it shows running; a prompt's reply streams into the chat view.
2. Terminal: the terminal view shows that lane's output.
3. Rename and group: rename a lane and move it into a group; both survive a reload.
4. Kill: kill one lane; its process tree is gone; the other lane keeps running.
5. Lane on another member: member B is admitted with its credential, and a revoked credential is refused with no change. A lane started from the web app on B runs on B and streams its output back.
6. Messaging across members: lanes on A and B message each other both ways.
7. Host gateway: B's lane makes a model call through the host gateway with B's credential; the stub receives it with the host key, the call is credited to B, and a call with no credential is refused before it reaches the stub.
8. Corpus write, read and search: write a document through the MCP server, read it back from a fresh client, and find it by a phrase it contains; searching for a phrase no document contains returns an explicit empty result, not an error and not nothing.
9. Inbox and promote: an inbox item is promoted to its path and leaves the inbox; a conflicting promote is reported and nothing is lost.

Waits SHALL be on observable events, never fixed sleeps, and one shared hang ceiling SHALL bound the package. Teardown SHALL fail the run if any process survives.

#### Scenario: Routing starts a lane on the wrong member
- **WHEN** routing starts B's lane on A
- **THEN** journey 5 fails

#### Scenario: A process survives teardown
- **WHEN** a harness process is still alive after teardown
- **THEN** the run fails

### Requirement: Members survive a dropped connection
An integration test with no browser SHALL cut member B's WebSocket while lanes run on members A and B, and send B one message during the gap and one after the reconnect, in two cases. When only the connection drops, B SHALL reconnect, the lane list SHALL be the same as before, and each message SHALL arrive exactly once; the gap message names the lane's run from before the drop and SHALL reach the same terminal and same session. When the sidecar also restarts while B is down, both members SHALL reconnect, the lane list SHALL be intact, and each message SHALL arrive exactly once; here the gap message names only the session, because a restarted sidecar does not know the old run. Waits SHALL be on observable events, never fixed sleeps. The gap message SHALL be sent and received by the sidecar while B is still down.

#### Scenario: The connection drops without a restart
- **WHEN** only B's connection drops, one message that names the lane's old run is sent to B during the gap, and one is sent after the reconnect
- **THEN** B reconnects, the lane list is the same as before, and each message arrives once in the same terminal and same session

#### Scenario: Messages sent around a restart reconnect
- **WHEN** B's connection drops, the sidecar restarts, one message that names only the session is sent to B during the gap, and one is sent after the reconnect
- **THEN** after reconnect each message arrives once in the same terminal and same session, not zero times and not twice

### Requirement: The real machines run the journeys nightly
The Installed product workflow SHALL, on the macOS test machine and the Windows test machine:

- take an inventory of Cairn's files and services (launchd jobs and keychain entries on macOS, scheduled tasks on Windows), leaving out where sign-ins are saved, and require it to show no Cairn install; then save the machine's sign-ins;
- install the commit it was started for: on macOS from the public macOS guide, and on Windows from the public Windows guide, non-admin, in the desktop session, with no HOME and with no visible child window. If the guide cannot point at a commit, stop and report rather than install a different release. Run journey 1, then install again with the config kept and no second launchd job or scheduled task;
- run journeys 1 to 7 between the two machines over the real network path, through the installed tunnel and Access, with a real Claude Code lane one way and a real Codex lane the other, the Windows test machine as host and the macOS test machine as member. Journey 7's model call SHALL cross the real member-to-host gateway path while the upstream stays the stub, and these journeys SHALL check effects (a reply arrived, a process tree ended), not exact text;
- run journey 13: a document written and promoted on one machine is read and found by search on the other;
- uninstall, check that nothing of Cairn's is running, that every credential Cairn made is gone or named in uninstall's output and that every planted file is unchanged, and restore the sign-ins. These steps SHALL run even when an earlier step failed, and SHALL undo only what this run changed: if the first inventory found an install or a sign-in save failed, the run stops before installing, uninstalls nothing and restores only the sign-ins it saved.

No install run is required for a package pass. No install run gates the Source cut gate either; the end-of-cut install and uninstall run continues in parallel as CAI-3545 (ruling `install-run-not-a-gate`, [source-cut spec](../source-cut/spec.md#requirement-the-reconciled-inventory-closes-the-source-cut-gate)).

Replica installs and install-journey retries SHALL run in the Installed product workflow in `trig-point/cairn-install-ops`. Each test machine SHALL have its own queue. Both machines' inventories and both sign-in saves SHALL be checked before either installation changes; if either machine cannot be held or either save fails, the run installs nothing and uninstalls nothing. Neither machine SHALL uninstall while the cross-machine journeys run. If either test machine's runner is offline, the run SHALL report an infrastructure skip with the reason and run none of the replica journeys. A Cairn install already present before the run SHALL be reported as an infrastructure skip with the inventory diff. Neither SHALL count as a pass.

The runners on the test machines SHALL run as the test user: on the macOS test machine in that user's login session, and on the Windows test machine in the logged-in desktop session, not as a Windows service, so the Windows journeys run with no HOME as a real Windows desktop does. Only workflows in `trig-point/cairn-install-ops` SHALL run on those runners.

#### Scenario: The macOS test machine is offline
- **WHEN** the macOS test machine's runner is offline at run time
- **THEN** the run reports an infrastructure skip with the reason, runs no replica journey, and uninstalls nothing it never installed

#### Scenario: An uninstall leaves a launchd job
- **WHEN** the macOS uninstall leaves one launchd job behind
- **THEN** the check that nothing of Cairn's is running fails and names the job

#### Scenario: An install step fails
- **WHEN** the install fails on the Windows test machine
- **THEN** the uninstall, its three checks and the sign-in restore still run, undoing only what this run changed and restoring only the sign-ins it saved; a cleanup or restore failure is reported, and no retry starts until both machines are clean and their sign-ins restored

#### Scenario: A sign-in save fails
- **WHEN** saving the sign-ins fails on either test machine
- **THEN** the run installs nothing, uninstalls nothing, and reports the failure

#### Scenario: The Windows runner's session
- **WHEN** the runner probe runs on the Windows test machine
- **THEN** it reports the test user and no HOME

#### Scenario: A second install run starts during a run
- **WHEN** a hand-run install starts while the scheduled one holds a test machine
- **THEN** its job for that machine waits in the machine's queue

### Requirement: Registry reload tests wait on the reload
The sidecar's registry reload tests SHALL carry no per-call deadline. A reload that never settles SHALL fail at the package's shared hang ceiling, and the test that checks reloads run one at a time SHALL hold the first reload open on an event, not a sleep.

#### Scenario: A reload that never settles
- **WHEN** a registry reload in the test never settles
- **THEN** the test fails at the shared hang ceiling, and no shorter deadline fails it first

### Requirement: A slow journey moves to nightly
A journey check that runs on PRs and pushes its CI job over the job's test-time ceiling SHALL move to the nightly and SHALL NOT be deleted. Its entry in `ci/nightly-only.json` SHALL name the short PR check that still covers its wiring. Each journey SHALL record its measured time.

#### Scenario: A journey over the ceiling
- **WHEN** a journey's time puts `web-tests` over its ceiling
- **THEN** it moves to `ci/nightly-only.json` with its covering PR check named

### Requirement: The validity procedure decides which tests stay
During the cuts, each cut PR SHALL apply step 0 to tests that pinned the removed code. Tests of behaviour that stays SHALL remain, including those a journey covers. After CAI-3446 is Done, the missing inventory journeys SHALL be built on the cut code; each SHALL merge to main and run in the nightly before the full validity pass starts across the repo. Each validity ticket SHALL keep the missing-journey blockers it needs. That pass SHALL apply steps 0 to 8 in order to each case in each test file, including step 2's journey-covered deletions. Every deletion, during the cuts or in the later pass, SHALL carry step 8's evidence. The PR body SHALL record the outcome per file (kept, rewritten, merged, deleted), with one behaviour line per kept case:

- **Step 0.** Does the code it tests still exist after the cut? If the approved cut removed it, delete the test and cite the removed symbol and the cut. If the behaviour it protects survives elsewhere, keep that check unless a kept test or journey replaces it under step 8.
- **Step 1.** Can you name the contract: behaviour, input, observable result, defect caught? If not, delete it. If the outcome is real but the assertion misses it, rewrite it.
- **Step 2.** Does a kept journey reach this behaviour and assert the same outcome? Then delete it, unless the case checks what the journey cannot reach: malformed input, a boundary value, a denial, a crash window or an OS-specific path.
- **Step 3.** Flip one line of the production code it protects. Does it go red with a relevant assertion? If it stays green, or only checks truthy, a default or its own setup, rewrite it with a real check or delete it.
- **Step 4.** Would a behaviour-preserving refactor break it (private calls, call order, an internal class, serialization detail)? Rewrite it around the outcome. Keep an interaction assertion only when the interaction is the contract: a required event, a durable write, a process kill or a credential presented.
- **Step 5.** Does it mock nearly everything, or mock a module inside the workspace? Rewrite it as a small real-component test. Doubles stay only for the network, the clock, external processes, the upstream model and filesystems Cairn does not own. A fake must behave like the real thing. A mocked write failure that proves durable state survives a named gap stays.
- **Step 6.** Does another case have the same input class and the same check? Merge them into one table-driven test. Sibling files for one module (`-controls`, `-recovery`, `-guard`) merge into that module's single file.
- **Step 7.** Is it deterministic and isolated (no sleeps, no order dependence)? Fix it, or quarantine it with a ticket. A flaky concurrency test may be a real race: diagnose it, never delete it only for flaking.
- **Step 8.** Before any deletion lands, in the first pass or the second, give its evidence. A test of code the cut removed cites the removed symbol and the approved cut. A test of behaviour that stays names the kept test or journey that asserts the same outcome and shows it going red on the same flip; a journey counts only once it has merged to main and runs in the nightly. A removed symbol alone never justifies losing the check on behaviour that stays. A package-wide deletion also compares coverage before and after.

#### Scenario: A test that cannot fail
- **WHEN** flipping the line a test protects leaves it green
- **THEN** the test is rewritten with a real check or deleted

#### Scenario: A deletion with no replacement
- **WHEN** a diet PR deletes a test of behaviour that stays without naming a kept test or journey that asserts the same outcome and goes red on the same flip
- **THEN** the deletion does not land

### Requirement: Refusal chains keep one case per outcome
Refusal tests SHALL keep one case per distinct outcome: a different answer to who is allowed, what state remains, or which error comes back. Refusals that differ only in which precondition failed, with the same outcome, SHALL collapse into one table per guarded operation, each row named for what it protects. The same refusal reached through more internal layers SHALL be deleted. A precondition the cut shows cannot fail after boundary validation SHALL go, together with its branch. Different operations SHALL stay separate tables even though they share the word "refusal".

#### Scenario: Two preconditions with the same outcome
- **WHEN** two refusal tests for one operation differ only in which precondition failed and both leave the same state and error
- **THEN** they become two rows of one table

### Requirement: Repository guards keep two fixtures each
Each repository guard SHALL keep two in-memory cases, one fixture rejected and one accepted, plus one real check that the config switches the guard on. In-memory guard tests SHALL run on every PR. A guard check that cannot run in memory SHALL run only when its inputs change, and nightly.

#### Scenario: A guard with a process-spawning proof
- **WHEN** a guard's only test starts child processes to show it can fail
- **THEN** the proof is replaced by the two in-memory fixtures and the config check

### Requirement: Agent-written tests are proposals until checked
A test an agent wrote SHALL be kept only after its expected value is checked against a spec or contract line and it has gone red on a flip. No test count, test-to-source ratio or file-size quota SHALL decide whether a test stays.

#### Scenario: An expected value copied from the code
- **WHEN** an agent-written test's expected value was taken from the code's current output rather than from a spec line
- **THEN** it is not kept until the value is checked against the spec or contract
