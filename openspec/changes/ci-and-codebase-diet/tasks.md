# Tasks

Each task is one PR, or an OPS or SPIKE item with no PR whose Done condition is in its ticket. Group headings are containers, never tickets. Each task names its Linear ticket; its blockers, complexity class and gate are in the Keel block at the end of this file; the orchestrator may raise a class to judgment before dispatch. Every gate is `none` until Web V1 ships, because mutation testing is paused until then by operator ruling. Each group's Linear project description is its primer.

Linear is the authoritative work list: where this file and a ticket disagree, the ticket wins. Edges below are Linear's blocking relations. A blocker in the other change or outside these projects is named in prose on the task, because a Keel edge can only name a task in this file.

State on Nov 3, 2026 (CAI-3671 reconcile): the Source cut is done except 2.73 (CAI-3369), which waits for missing journeys. Every package pass closed between Oct 29 and Oct 31, and the gate 2.10 (CAI-3446) closed on Oct 31, which released Test diet, CI pipeline and Guardrails work (the allowlist change is 3.17, CAI-3550). The missing journeys merged and run in the nightly (3.1 to 3.8, 3.13 to 3.16), and the full validity pass ran as the diet steps and validity outcome tickets of Nov 2 and 3. What remains is the slow-case work, the nightly install runs on the two test machines, platform-required runs, the CI speed tickets of Nov 3 and a few guardrails. Web V1 stays frozen until Test diet is done, except approved bug fixes and small tweaks the operator asks for (ruling `v1-frozen-during-diet`); the end-of-cut install and uninstall run continues in parallel as CAI-3545 (ruling `install-run-not-a-gate`).

The operator's Nov 3 decisions are in design.md: Web V1 ships before 3.11 (CAI-3324) runs green, 4.4 (CAI-3328) uses off-the-shelf timeouts, and CAI-3436 and CAI-3666 are canceled.

## 1. CI pipeline

- [x] 1.1 Lint runs ESLint once and the baseline check reads that run's results (CAI-3301); merged as #1325, Done Oct 26
- [x] 1.2 The Storybook and terminal-paint red proofs are deleted (CAI-3302); merged as #1320, Done Oct 26
- [x] 1.3 The ESLint fixture check runs in one process, and the disabled-rule red proofs are deleted (CAI-3303); merged as #1323, Done Oct 26
- [x] 1.4 CI runs three Linux jobs and one required result that fails closed (CAI-3304); merged as #1329, Done Oct 26
- [ ] 1.5 main requires the ci-result check before a merge (CAI-3305); a branch protection setting on main
- [x] 1.6 A nightly workflow runs on main, and the Windows and macOS package suites leave ordinary PRs (CAI-3306); merged as #1336
- [x] 1.7 Full type-aware ESLint runs on main, nightly and lint-config PRs, and ordinary PRs lint only what they affect (CAI-3307); merged as #1344 and #1359
- [x] 1.8 Build and typecheck outputs are shared across the three self-hosted Linux runners (CAI-3308); merged as #1337
- [x] 1.9 The nightly publishes push-to-green timing, and a weekly bot PR commits the test durations and step medians (CAI-3309); merged as #1381, Done Nov 1; the weekly durations PR follow-up (CAI-3436) was canceled on Nov 3
- [x] 1.10 `ci-result` stays Linux-only, and `platform-result` enforces Windows and macOS runs listed as required (CAI-3310); merged as #1374
- [x] 1.11 Every test failing in the Windows and macOS nightly is fixed, deleted under the validity procedure, or moved out with a ticket (CAI-3311); merged as #1584, Done Nov 4
- [ ] 1.12 The Windows run becomes required on Windows install-path PRs after seven green nightlies in a row (CAI-3346)
- [ ] 1.13 The macOS run becomes required on macOS install-path PRs after seven green nightlies in a row (CAI-3347)
- [x] 1.14 The root script test launcher starts on native Windows: it passes its process guard to --import as a file URL (CAI-3424); merged as #1368, Done Oct 27
- [x] 1.15 Guardrails install keeps timing out downloading onnxruntime-node on Ubicloud runners (CAI-3613); merged as #1518, Done Nov 2
- [x] 1.16 An install process checks each corpus snapshot producer file once, so the cli suite stops spending most of its time on repeated node --check starts (CAI-3630); merged as #1534, Done Nov 2
- [x] 1.17 A PR that changes only a data file under scripts/ runs the full ESLint pass and every package's tests (CAI-3665); merged as #1559, Done Nov 3
- [x] 1.18 No CI job runs on a draft PR (CAI-3670); merged as #1562, Done Nov 3
- [x] 1.19 Root script tests report per-file completion so the nightly can measure the checks job (CAI-3440); merged as #1589, Done Nov 4
- [x] 1.20 Guardrails CI fails when the onnxruntime-node download times out during its dependency install (CAI-3542); 1.15 (CAI-3613, Done Nov 2, #1518) did not fix the download: the timeout persisted on Ubicloud, so it moved the Guardrails job to the self-hosted Linux runners; merged as #1588, Done Nov 4
- [x] 1.21 build-test runs as three parallel jobs: cli, sidecar, and the other packages (CAI-3667) (PR #1568, merge f84b2e6245dbbf965249e54de424222546917b3e)
- [x] 1.22 The Config guard and Install guide workflows fold into ci.yml, and config:guard stops running twice per PR (CAI-3669)
- [x] 1.23 The nightly's Linux jobs follow CI_RUNNER, so ubicloud keeps the whole nightly off the Linux build server (CAI-3702); merged as #1615, Done Nov 5
- [x] 1.24 Windows cli nightly group 4: every failure in the setup and uninstall tests has an outcome (CAI-3683); merged as #1592, Done Nov 4
- [x] 1.25 The nightly duration capture is enforced once main's runs carry root script markers (CAI-3693); merged as #1599, Done Nov 4
- [x] 1.26 Uninstall fixtures preserve their path and link contracts on native Windows (CAI-3691); merged as #1598, Done Nov 4
- [x] 1.27 Member setup fixtures reach GitHub and snapshot assertions on native Windows (CAI-3689); merged as #1595, Done Nov 4
- [x] 1.28 Windows cli nightly group 3: every failure in the host and member install tests has an outcome (CAI-3682); merged as #1590, Done Nov 4
- [x] 1.29 Windows cli nightly group 2: every failure in the corpus sync, corpus restart and admission tests has an outcome (CAI-3681); merged as #1591, Done Nov 4
- [x] 1.30 Every test failing in the Windows cli package nightly is fixed, deleted under the validity procedure, or moved out with a ticket (CAI-3678); merged as #1586, Done Nov 4
- [x] 1.31 The Windows CI and nightly "Test by package" step runs no tests and reports success (CAI-3674); merged as #1577, Done Nov 4
- [x] 1.32 CI gives the Linux build server runners only to the build-test jobs that will run, so rest-only PRs stop spilling to Ubicloud (CAI-3672); merged as #1572, Done Nov 4
- [ ] 1.33 The nightly keeps its duration report when an Actions jobs request returns HTTP 502 (CAI-3710); follow-up to 1.25 from nightly 42050434536
- [x] 1.34 The macOS PR job tests only the packages the PR changed, not every package (CAI-6630)
- [x] 1.35 A command reports how long pull requests wait in the merge queue and why, cancelled runs included (CAI-8207)
- [ ] 1.36 The merge queue's settings for cairn are chosen from measured evidence, or kept as they are (CAI-8209); related to 1.37
- [ ] 1.37 OPS (no PR): the merge queue is switched on for cairn, measured before and after, and kept or ended by a date (CAI-7827)
- [x] 1.38 Flake: the sidecar case for a resumed start after a restart never sees its recovery request, and its whole test file runs into the 150-second limit (CAI-8279)
- [x] 1.39 agent-config: the merge queue report repeats a GitHub read that timed out, instead of losing the whole report (CAI-8309)

## 2. Source cut

- [x] 2.1 the `scripts/` audit lists its PR-sized cuts and a diet ticket (CAI-3312); Done Oct 26, no PR by design
- [x] 2.2 the cli audit lists its PR-sized cuts and a diet ticket (CAI-3338); Done, no PR by design
- [x] 2.3 the connector audit lists its PR-sized cuts and a diet ticket (CAI-3339); Done, no PR by design
- [x] 2.4 the host-service audit lists its PR-sized cuts and a diet ticket (CAI-3340); Done, no PR by design
- [x] 2.5 the sidecar audit lists its PR-sized cuts and a diet ticket (CAI-3341); Done, no PR by design
- [x] 2.6 the apps/web audit lists its PR-sized cuts and a diet ticket (CAI-3342); Done, no PR by design
- [x] 2.7 the movement and small-package audit lists its PR-sized cuts and diet tickets (CAI-3343); Done, no PR by design
- [x] 2.8 the corpus-core audit lists its PR-sized cuts and a diet ticket (CAI-3344); Done, no PR by design
- [x] 2.9 the contract audit lists its PR-sized cuts and a diet ticket (CAI-3345); Done, no PR by design
- [x] 2.10 the Source cut project is done, so Test diet, Guardrails and CI pipeline work can start (CAI-3446); Done Oct 31, no PR by design; its blockers are every Source cut ticket except 2.73 (CAI-3369)

The cut tickets the audits produced, with each package's pass-complete OPS ticket after them:

- [x] 2.11 Claude loads its skills, hooks and helpers from agent-config the way Codex does, so one change reaches both (CAI-3362); landed in agent-config#58 and agent-config#49 and agent-config#50 and agent-config#47, Done Oct 28
- [x] 2.12 agent-config carries Cairn's agent tooling (lanes, reports, plane, task ledger, gates, capacity benchmark, keystroke probe), and lanes run it from there (CAI-3365); landed in agent-config#58, Done Oct 29
- [x] 2.13 scripts/ in trig-point/cairn drops the agent tooling that now runs from agent-config (CAI-3366); merged as #1414, Done Oct 30
- [x] 2.14 claude-config names agent-config as its source and stops telling agents to edit its copies (CAI-3373); landed in claude-config#729, Done Oct 27
- [x] 2.15 Claude and Codex on this Mac load from agent-config, and a skill change made only there reaches both (CAI-3374); landed in agent-config#57 and agent-config#55 and agent-config#54 and agent-config#53, Done Oct 28
- [x] 2.16 Corpus object reads go only through the batch reader (CAI-3392); merged as #1389, Done Oct 28
- [x] 2.17 The connector executor leaves pane.read syntax checks to the contract parser (CAI-3393); merged as #1416, Done Oct 30
- [x] 2.18 Reviews and Scorecard actions are archived and removed from the connector (CAI-3394); merged as #1417, Done Oct 30
- [x] 2.19 The Research dashboard and ruling action are archived and removed from the connector (CAI-3395); merged as #1418, Done Oct 30
- [x] 2.20 Clicking a Markdown file in chat is archived for fast follow and removed from the connector (CAI-3396); merged as #1419, Done Oct 30
- [x] 2.21 macOS and Linux share one CLI lookup refusal in host install (CAI-3397); merged as #1394, Done Oct 29
- [x] 2.22 The sidecar corpus reader lists documents only through the traversal registry (CAI-3398); merged as #1375, Done Oct 27
- [x] 2.23 Remote kill is built directly, without a test-only factory (CAI-3399); merged as #1421, Done Oct 30
- [x] 2.24 Queued router input is parsed once (CAI-3400); merged as #1424, Done Oct 30
- [x] 2.25 The research, reviews and scorecard pages are archived and removed from the web app (CAI-3401); merged as #1379, Done Oct 27
- [x] 2.26 Dead corpus adapter exports are removed and the knip parity exemption is lifted (CAI-3402); merged as #1376, Done Oct 27
- [x] 2.27 The corpus-snapshot package has no test that launches a second TypeScript compiler (CAI-3403); merged as #1425, Done Oct 30
- [x] 2.28 The mutation harness runs from agent-config, and packages/movement no longer carries it (CAI-3404); landed through its split children, #1426 (CAI-3528) and #1427 (CAI-3530) with agent-config#67 (CAI-3529), Done Oct 30
- [x] 2.29 The MCP package no longer carries the historical tools-list comparison and its fixture (CAI-3405); merged as #1371, Done Oct 27
- [x] 2.30 The snapshot config exposes only the path fields something reads (CAI-3406); merged as #1410, Done Oct 29
- [x] 2.31 The logbook lint and suggestion CLIs run from agent-config (CAI-3407); merged as #1412, with agent-config#62, Done Oct 29
- [x] 2.32 All four write-error catch bodies in register-tools use one formatter (CAI-3408); merged as #1411, Done Oct 29
- [x] 2.33 Corpus promotion no longer runs the research judge gate (CAI-3409); merged as #1429, Done Oct 31
- [x] 2.34 The research and review wire is archived and removed from the contract (CAI-3410); merged as #1428, Done Oct 30
- [x] 2.35 Corpus promote no longer carries research evidence fields (CAI-3411); merged as #1439, Done Oct 31
- [x] 2.36 Opening a Markdown file from chat is archived for fast follow and removed from the contract (CAI-3412); merged as #1440, Done Oct 31
- [x] 2.37 Unused directory-path, harness-drift and feed-metadata exports are gone from the contract (CAI-3413); merged as #1443, Done Oct 31
- [x] 2.38 Clicking a Markdown file in chat is archived for fast follow and removed from the sidecar (CAI-3414); merged as #1423, Done Oct 30
- [x] 2.39 The research review handler is archived and removed from the sidecar (CAI-3415); merged as #1422, Done Oct 30
- [x] 2.40 The corpus Knip parity exemption is lifted after its 113 hidden unused exports are un-exported or removed (CAI-3432); merged as #1409, Done Oct 29
- [x] 2.41 Write the per-package diet order into the spec, AGENTS.md and the lane allowlist (CAI-3447); merged as #1385, Done Oct 27
- [x] 2.42 agent-config's Claude installer takes over the seven relative symlinks it ships instead of refusing them as foreign (CAI-3448); landed in agent-config#52, Done Oct 27
- [x] 2.43 Scripts linked into the Claude bin folder exit 0 without running, because their main guard compares the symlink path to the real path (CAI-3450); Done Oct 28; no merged PR names this ticket
- [x] 2.44 Scripts launched through a symlink run their main code instead of exiting silently (CAI-3451); landed in claude-config#739, Done Oct 27
- [x] 2.45 Seven legacy installed Codex skills get tracked, validator-clean sources in agent-config, so the Codex sync marker can move (CAI-3469); landed in agent-config#56, Done Oct 28
- [x] 2.46 list every tool built to drive the replicas over ssh or hidden tasks, so it can be removed (CAI-3482); Done Oct 28, no PR by design
- [x] 2.47 The diet spec and AGENTS.md replace the per-package install run with one end-of-cut install run the operator watches (CAI-3483); merged as #1393, Done Oct 28
- [x] 2.48 the orchestration folder's replica ssh and hidden-task drivers go to the Trash, with a manifest (CAI-3484); Done Oct 28, no PR by design
- [x] 2.49 The replica sign-in save and restore runs on the replica itself with no ssh and keeps its saved copy, and the orchestrator skill names the remote-desktop path (CAI-3485); landed in agent-config#59, Done Oct 28
- [x] 2.50 One command tells an agent whether each of the operator's machines is reachable, by the route that works for it, with a stamped receipt; handoffs stamp it instead of copying it (CAI-3505); landed in agent-config#60, Done Oct 29
- [x] 2.51 Orchestrators start and report lanes through agent-config's tooling, not the copies in Cairn's scripts/ (CAI-3515); landed in agent-config#63, Done Oct 30
- [x] 2.52 The connector's promote evidence path is archived and removed once promote no longer calls it (CAI-3517); merged as #1433, Done Oct 31
- [x] 2.53 The diet spec and AGENTS.md move a cut blocked by a later pass into that pass and run journeys once per package (CAI-3522); merged as #1420, Done Oct 30
- [x] 2.54 The sidecar's promote evidence collection is archived and removed once promote no longer reads evidence (CAI-3523); merged as #1432, Done Oct 31
- [x] 2.55 Movement's shared launch and workload helpers live in packages/movement/src, with re-exports at the old stryker paths (CAI-3528); merged as #1426, Done Oct 30
- [x] 2.56 agent-config carries the mutation harness and imports movement's shared helpers from src (CAI-3529); landed in agent-config#67, Done Oct 30
- [x] 2.57 packages/movement no longer carries the mutation harness or its re-exports (CAI-3530); merged as #1427, Done Oct 30
- [x] 2.58 The researchReview config keys and hello flag leave the contract once promote evidence is gone (CAI-3531); merged as #1437, Done Oct 31
- [x] 2.59 The corpus inbox no longer offers a research override or retry, and stops sending the override field (CAI-3534); merged as #1434, Done Oct 31
- [x] 2.60 Markdown paths in chat stay plain text after the file-open UI is archived (CAI-3535); merged as #1430, Done Oct 31
- [x] 2.61 The web file-read transport and metadata are archived after the chat UI retires (CAI-3536); merged as #1436, Done Oct 31
- [x] 2.62 The sidecar stops advertising the archived file-read capability (CAI-3537); merged as #1438, Done Oct 31
- [x] 2.63 The diet spec and AGENTS.md drop the end-of-cut install run from the Source cut gate (CAI-3546); merged as #1441, Done Oct 31
- [x] 2.64 scripts/ pass complete (CAI-3455); Done Oct 30, no PR by design
- [x] 2.65 cli pass complete (CAI-3456); Done Oct 28, no PR by design
- [x] 2.66 connector pass complete (CAI-3457); Done Oct 30, no PR by design
- [x] 2.67 host-service pass complete (CAI-3458); Done Oct 29, no PR by design
- [x] 2.68 sidecar pass complete (CAI-3459); Done Oct 30, no PR by design
- [x] 2.69 apps/web pass complete (CAI-3460); Done Oct 29, no PR by design
- [x] 2.70 movement and small packages pass complete (CAI-3461); Done Oct 30, no PR by design
- [x] 2.71 corpus-core pass complete (CAI-3462); Done Oct 30, no PR by design
- [x] 2.72 contract pass complete (CAI-3463); Done Oct 31, no PR by design
- [x] 2.73 The walkthrough retires once a journey covers each of its scenarios (CAI-3369). Every walkthrough step now has a merged journey (the map is in the CAI-3794 PR), and the walkthrough and everything that named it are deleted

## 3. Test diet

- [x] 3.0 the macOS and Windows test machines each run a GitHub Actions runner for the nightly install journeys (CAI-3313); Done Nov 5, no PR by design; the macOS half is 3.23 (CAI-3582) and the Windows half is 3.24 (CAI-3583)
- [x] 3.1 A journey harness runs a sidecar, two connectors, a stand-in agent and a stub model on one Linux runner (CAI-3314); merged as #1324
- [x] 3.2 The spawn and chat journey runs on every PR: start a lane from the web app and see its reply stream into the chat view (CAI-3315); merged as #1331, and since CAI-3390 [#1361] it runs in the nightly, not on PRs
- [x] 3.3 Terminal, rename and group, and kill journeys run on every PR (CAI-3316); merged as #1357, nightly since CAI-3390
- [x] 3.4 A lane started from the web app on another member runs there, and admission refuses a revoked credential (CAI-3317); merged as #1355
- [x] 3.5 Lanes on two members message each other both ways (CAI-3318); merged as #1378
- [x] 3.6 A member lane's model call goes through the host gateway with the host key and is credited to the member (CAI-3319); merged as #1446
- [x] 3.7 Corpus journeys run on every PR: write, read and search, and inbox promote (CAI-3320); merged as #1328, nightly since CAI-3390
- [x] 3.8 An integration test proves members reconnect after a dropped connection and a sidecar restart without losing lanes or doubling messages (CAI-3321); merged as #1452
- [ ] 3.9 The nightly installs and reinstalls Cairn on the macOS test machine, checks an installed CLI lane's lifecycle, and proves the uninstall leaves nothing (CAI-3322); in progress as #1501; browser journey 1 moved to 3.108 (CAI-3708); its blockers CAI-3643 [control-plane 17.1, Done, #1565], CAI-3703 [Done, #1617] and CAI-3606 [Done] are cleared
- [ ] 3.10 The nightly installs and reinstalls Cairn on the Windows test machine in a desktop session, runs the spawn journey, and proves the uninstall leaves nothing (CAI-3323)
- [ ] 3.11 The nightly runs the cross-machine and corpus journeys between the macOS and Windows test machines with real agents (CAI-3324); Web V1 ships before this runs green (operator, Nov 3)
- [x] 3.12 Flake: sidecar machine-registry-reload's absent-credential test hits its own 1 s deadline on a loaded runner (machine-registry-reload.test.mts:785) (CAI-3348); merged as #1321
- [x] 3.13 The journey harness proves process ownership on macOS before it kills or claims a process (CAI-3358); merged as #1445
- [x] 3.14 Journeys run on the Playwright test runner, tagged @smoke and @regression like project-b, in the nightly only (CAI-3389); merged as #1465, after CAI-3390 [#1361]
- [x] 3.15 PR CI drives the built web app in Chromium against mocked network replies, with no real processes (CAI-3391); merged as #1467
- [x] 3.16 Journeys reach Cairn only through the web app, the CLI, the wire protocol and built processes (CAI-3449); merged as #1386, Done Oct 28, before any `scripts/` cut touched the plane client

### Journeys, harness and nightly runners

- [x] 3.17 The lane allowlist admits Test diet, CI pipeline and Guardrails work and drops the cut-phase gate (CAI-3550); merged as #1444, Done Oct 31
- [x] 3.18 The six journeys and the two-member message journey run on the Playwright test runner, with fixtures and nightly tags (CAI-3551); merged as #1456, Done Nov 1
- [x] 3.19 Journey browser steps go through page objects under packages/journeys/pages (CAI-3552); merged as #1464, Done Nov 1
- [x] 3.20 The cross-member journey once counted two agent panes across the members instead of one (CAI-3554); merged as #1473, Done Nov 1
- [x] 3.21 Journey teardown rechecks an unproven survivor before failing, and its two new kill and report branches each have a test (CAI-3555); merged as #1470, Done Nov 1
- [x] 3.22 On macOS the journey harness fails starting the sidecar with "connect EINVAL" when its probe lands on the target port (CAI-3560); merged as #1462, Done Nov 1
- [x] 3.23 the macOS test machine runs the nightly's GitHub Actions runner (CAI-3582); Done Nov 1, no PR by design
- [x] 3.24 the Windows test machine runs the nightly's GitHub Actions runner in its desktop session (CAI-3583); Done Nov 5, no PR by design; runner probe 41999517339 passed on the Windows test machine's runner

### Flake fixes

- [x] 3.25 Flake: two web browser tests fail on self-hosted Linux CI runners under concurrent load (terminal-view-redraws:665, ui-zoom:212) (CAI-3419); merged as #1373, Done Oct 27
- [x] 3.26 Flake: sidecar compose-remote-input's "marks each machine whose connector takes them" times out at 242 s on a loaded CI runner (CAI-3435); merged as #1474, Done Nov 1
- [x] 3.27 Flake: notify startup log-rotation test hits its 20-second ceiling under load (CAI-3438); merged as #1490, Done Nov 1
- [x] 3.28 Flake: connector model-gateway-transport.test.mts hangs until build-test's 30-minute step timeout (CAI-3441); merged as #1472, Done Nov 1
- [x] 3.29 Flake: model-relay "a leg paused for a stalled peer is excused its heartbeat" hits its 30 s timeout on CI (CAI-3442); merged as #1476, Done Nov 1
- [x] 3.30 Flake: status-panel diagnostic test expects child stderr within 500 ms (CAI-3452); landed in claude-config#743, Done Nov 3
- [x] 3.31 Flake: sidecar fleet-spawn "the real connector boundary creates, samples readiness, starts from feed identity, and closes without a lease" fails once on a loaded CI runner (CAI-3453); merged as #1475, Done Nov 1
- [x] 3.32 Flake: CLI corpus-sync-posix-launcher "A9: the public launcher forwards SIGTERM and returns the supervisor status" fails once on a loaded CI runner (CAI-3454); merged as #1480, Done Nov 1
- [x] 3.33 Flake: the @cairn/movement test job is killed (exit 137) on self-hosted Linux CI runners, aborting every other package's tests (CAI-3477); Done Nov 1; no merged PR names this ticket
- [x] 3.34 FLAKE: connector "a successor cannot overwrite retained keys while the old reconcile drains" took 11 s and failed on a busy self-hosted Linux runners (CAI-3486); merged as #1482, Done Nov 3
- [x] 3.35 FLAKE: the fleet dashboard browser test "the home page is the dashboard at 412x915, 984x1092 and 1092x984 ..." timed out at 240 s on a busy runner (CAI-3489); merged as #1484, Done Nov 1
- [x] 3.36 Flake: connector bin.test.mts "buildConnector sends daemon actions to stateFeedUrl" hangs on "lock release timed out" under load (CAI-3521); merged as #1485, Done Nov 3
- [x] 3.37 Flake: connector transcript.read at configured clip and frame limits returns budget-expired under the full suite (transcript-codex-mapping-bin.test.mts:248) (CAI-3533); merged as #1486, Done Nov 3
- [x] 3.38 Flake: sidecar fence-window "a held pane.keys answer dispatches only after the fence acknowledgement" fails with Hello timed out in CI (CAI-3541); merged as #1487, Done Nov 1
- [x] 3.39 FLAKE: a web browser test failed to load its harness module from the shared Vite server again (CAI-2145 recurrence) (CAI-3543); merged as #1488, Done Nov 1
- [x] 3.40 Flake: on native Windows, the backup-windows-run and corpus-restart-control CLI tests hang until stopped (CAI-3549); merged as #1552, Done Nov 3
- [x] 3.41 Host install test fixture drops the drive letter from Node's path on Windows (CAI-3558); merged as #1550, Done Nov 3
- [x] 3.42 Flake: a web browser test's module request to the shared Vite server is reset (ECONNRESET), still happening after CAI-3543 (CAI-3607); merged as #1512, Done Nov 2
- [x] 3.43 Flake: sidecar's "a local connector start retries the captured busy refusal and then succeeds" fails on macOS CI in 2 of 3 runs (CAI-3632); merged as #1536, Done Nov 2
- [x] 3.44 Native Windows service-release-digest host rerun fails before upgrade assertions (CAI-3648); merged as #1553, Done Nov 3
- [x] 3.45 Flake: Node crashed loading sidecar corpus-cancel.test.mts on a self-hosted Linux runners ("memory access out of bounds" in its TypeScript stripper) (CAI-3651); Done Nov 3; no merged PR names this ticket

### Full validity pass: validity tickets, diet steps and outcome records

The package Test diet work ran as these per-file validity passes, three diet steps (step 1 deletes test-only code, step 2 deletes tests the nightly journeys cover, step 3 cuts the tests the approach panel approved) and one outcome record per package.

- [x] 3.46 Validity pass: packages/sidecar/test/router.test.mts (CAI-3584); merged as #1503, Done Nov 2
- [x] 3.47 Validity pass: packages/sidecar/test/answer.test.mts (CAI-3585); merged as #1506, Done Nov 1
- [x] 3.48 Validity pass: packages/movement/test/movement.test.mts (CAI-3587); merged as #1492, Done Nov 1
- [x] 3.49 Validity pass: packages/contract/test/fleet-wire.test.mts (CAI-3588); merged as #1505, Done Nov 1
- [x] 3.50 Validity pass: packages/cli/test/model-gateway-install.test.mts (CAI-3589); merged as #1493, Done Nov 1
- [x] 3.51 Validity pass: packages/sidecar/test/compose-local-connector.test.mts (CAI-3590); merged as #1502, Done Nov 2
- [x] 3.52 Validity pass: packages/sidecar/test/spawn.test.mts (CAI-3591); merged as #1504, Done Nov 1
- [x] 3.53 Validity pass: packages/cli/test/uninstall.test.mts (CAI-3593); merged as #1500, Done Nov 2
- [x] 3.54 Validity pass: packages/sidecar/test/feed.test.mts (CAI-3594); Done Nov 3; no merged PR names this ticket
- [x] 3.55 Validity pass: packages/sidecar/test/fleet-spawn.test.mts (CAI-3596); merged as #1498, Done Nov 1
- [x] 3.56 Validity pass: packages/contract/test/config.test.mts (CAI-3597); merged as #1495, Done Nov 1
- [x] 3.57 Validity pass: packages/sidecar/test/attach.test.mts (CAI-3598); Done Nov 3; no merged PR names this ticket
- [x] 3.58 Validity pass: packages/sidecar/test/answer.test.mts, cases after the first seam (CAI-3599); merged as #1511, Done Nov 2
- [x] 3.59 The two router registry property cases never go red, and fixing their clock exposes a model epoch failure (CAI-3600); merged as #1555, Done Nov 3
- [x] 3.60 Validity pass: packages/herdr-client/test/daemon-socket-client.test.mts (CAI-3601); merged as #1509, Done Nov 2
- [x] 3.61 Validity pass: apps/web/test/terminal-state-machine.test.mts (CAI-3602); merged as #1510, Done Nov 2
- [x] 3.62 Validity pass: packages/sidecar/test/durable-revocation-store.test.mts (CAI-3603); Done Nov 3; no merged PR names this ticket
- [x] 3.63 Validity pass: packages/sidecar/test/connector-uplink-action-dispatcher.test.mts (CAI-3604); Done Nov 3; no merged PR names this ticket
- [x] 3.64 Test diet sweep: cut the sidecar router, compose-local-connector and spawn tests by reading them (CAI-3608); merged as #1513, Done Nov 2
- [x] 3.65 Test diet sweep: cut the largest apps/web test files by reading them (CAI-3609); merged as #1517, Done Nov 2
- [x] 3.66 Test diet sweep: cut the cli uninstall, model gateway install and corpus init tests by reading them (CAI-3610); merged as #1516, Done Nov 2
- [x] 3.67 Test diet sweep: cut the connector actions-executor, bin and corpus-sync-reporter tests by reading them (CAI-3611); merged as #1514, Done Nov 2
- [x] 3.68 Test diet sweep: cut the guard, CI tooling and journey harness tests in scripts and packages/journeys (CAI-3612); merged as #1515, Done Nov 2
- [x] 3.69 Diet step 1: delete apps/web code that only tests use, with its tests (CAI-3614); merged as #1519, Done Nov 2
- [x] 3.70 Diet step 1: delete cli and host-service code that only tests use, with its tests (CAI-3615); merged as #1520, Done Nov 2
- [x] 3.71 Diet step 1: delete core, corpus-core, model-relay, sidecar, contract and scripts code that only tests use, with its tests (CAI-3616); merged as #1521, Done Nov 2
- [x] 3.72 Diet step 2: delete sidecar unit tests that the nightly journeys already cover (CAI-3617); merged as #1522, Done Nov 2
- [x] 3.73 Diet step 2: delete apps/web tests that the nightly journeys already cover (CAI-3618); merged as #1525, Done Nov 2
- [x] 3.74 Diet step 2: delete connector and host-service tests that the nightly journeys already cover (CAI-3619); merged as #1524, Done Nov 2
- [x] 3.75 Diet step 2: delete corpus-core and mcp tests that the corpus journeys already cover (CAI-3620); merged as #1523, Done Nov 2
- [x] 3.76 Diet step 3: cut the cli tests the approach panel approves (CAI-3621); merged as #1531, Done Nov 2
- [x] 3.77 Diet step 3: cut the contract tests the approach panel approves (CAI-3622); merged as #1527, Done Nov 2
- [x] 3.78 Diet step 3: cut the corpus-core tests the approach panel approves (CAI-3623); merged as #1529, Done Nov 2
- [x] 3.79 Diet step 3: cut the host-service tests the approach panel approves (CAI-3624); merged as #1526, Done Nov 2
- [x] 3.80 Diet step 3: cut the scripts and small-package tests the approach panel approves (CAI-3625); merged as #1528, Done Nov 2
- [x] 3.81 Diet step 3: cut the connector tests the approach panel approves (CAI-3626); merged as #1532, Done Nov 2
- [x] 3.82 Diet step 3: cut the sidecar tests the approach panel approves (CAI-3627); merged as #1530, Done Nov 2
- [x] 3.83 Diet step 3: cut the apps/web tests the approach panel approves (CAI-3628); merged as #1533, Done Nov 2
- [x] 3.84 Sidecar second pass: cut sidecar tests to at most 1.5 test lines per source line (CAI-3633); merged as #1537, Done Nov 2
- [x] 3.85 Validity outcomes for the 64 corpus-core test files with none recorded (CAI-3653); Done Nov 3; no merged PR names this ticket
- [x] 3.86 Validity outcomes for the 34 cli test files with none recorded (CAI-3654); Done Nov 3; no merged PR names this ticket
- [x] 3.87 Validity outcomes for the 31 connector test files with none recorded (CAI-3655); Done Nov 3; no merged PR names this ticket
- [x] 3.88 Validity outcomes for the 17 sidecar test files with none recorded (CAI-3656); Done Nov 3; no merged PR names this ticket
- [x] 3.89 Validity outcomes for the 24 web test files with none recorded (CAI-3657); Done Nov 3; no merged PR names this ticket
- [x] 3.90 Validity outcomes for the 26 test files with none recorded in the smaller packages and scripts (CAI-3658); Done Nov 3; no merged PR names this ticket

### Slow test cases and remaining diet work

- [x] 3.91 Test diet: cut or speed up the 55 cli test cases that take 3 s or more in CI (CAI-3660); merged as #1561, Done Nov 3
- [x] 3.92 Test diet: cut or speed up the 16 host-service test cases that take 3 s or more in CI (CAI-3663); Done Nov 3; no merged PR names this ticket
- [x] 3.93 Test diet: cut or speed up the 35 slow test cases in movement, mcp, corpus-snapshot, notify, contract and herdr-client (CAI-3664); merged as #1564, Done Nov 3
- [x] 3.94 Test diet: cut or speed up the 19 connector test cases that take 3 s or more in CI (CAI-3661) (PR #1563, merge 2c5bc101e8426928ad7ca5c99ee43adcf77e9323)
- [x] 3.95 Test diet: cut or speed up the 13 sidecar test cases that take 3 s or more in CI (CAI-3662) (PR #1566, merge 247e01f7ec99ed9739314f369286441fe076f3df)
- [ ] 3.96 The plane-services and headless herdr install wrappers go together with the smoke files that call them, once the install journeys run green (CAI-3487)
- [x] 3.97 The diet and control-plane task lists match the tracker, and the remaining Web V1 work is one ready set (CAI-3671); reconciled the task lists with the tracker and grouped remaining Web V1 work into one ready set (PR #1569, merge d9d2c85df989e6799b410819b698ff05b6ae8586)
- [x] 3.98 Flake, recurring after CAI-3441: connector model-gateway-transport.test.mts hangs to the step timeout again, and its key-model case times out at 120 s on native Windows (CAI-3673); merged as #1583, Done Nov 4
- [x] 3.99 Flake: host-service A1 absent-task test still hits the 120 s ceiling on a loaded Linux build server runner after the CAI-3285 fixture fix (CAI-3444); merged as #1587, Done Nov 4
- [x] 3.100 Corpus rebind tests release fixture ownership after the first Windows timeout (CAI-3687); merged as #1594, Done Nov 4
- [x] 3.101 Member snapshot fixtures use consistent platform paths and tools on native Windows (CAI-3685); merged as #1593, Done Nov 4
- [x] 3.102 Corpus restart fixtures reach the lock and publication assertions on native Windows (CAI-3686); merged as #1596, Done Nov 4
- [x] 3.103 Simulated Darwin install fixtures reach their assertions on native Windows (CAI-3684); merged as #1597, Done Nov 4
- [x] 3.104 Delete the cli test cases that skip on native Windows for a missing seam or privilege (CAI-3695); merged as #1601, Done Nov 4
- [x] 3.105 Flake: connector "a stalled balancer makes both connectors stop reading" hits the 120 s test timeout in CI (CAI-3701); merged as #1614, Done Nov 4
- [ ] 3.106 Flake: corpus-restart-mux's real-daemon case reports "Corpus recovery is unverified" on the loaded Mac runner (CAI-3704); the restart acknowledgement bug it exposed is 3.107; the original reconcile failure is still unexplained
- [x] 3.107 cairn mcp restart-corpus reports restart-refused when the pinned mux acknowledges with its isolated replacement id (CAI-3705); merged as #1620, Done Nov 5
- [ ] 3.108 The M1 nightly starts a Claude and a Codex lane from the installed web app and sees each reply stream into chat (CAI-3708); split from 3.9's browser journey 1 requirement; the supported Access sign-in route is still open

## 4. Guardrails

- [x] 4.1 The repo AGENTS.md and a PR template state the lane, test and source rules (CAI-3325); merged as #1319
- [x] 4.2 Lane briefs, /ship, /drydock and the PR body skill carry the same rules (CAI-3326); a change in agent-config, not this repo; merged as claude-config #745 and agent-config #80, Done Nov 4
- [x] 4.3 lane-start refuses a lane unless its project is approved or its ticket has a permitted freeze exception (CAI-3327); merged as #1322
- [x] 4.4 Each CI test step stops at its job's time ceiling, using GitHub's step timeout and the runner's shared per-file ceiling (CAI-3328); each split build-test job has its own ceiling after CAI-3667 Completed in #1560 (`96a13ebb5571adc0f08fd6abe92840ed20a2afea`).
- [x] 4.5 Lint rejects child processes and workspace-module mocks in unit tests (CAI-3329); merged as #1349
- [x] 4.6 Lint rejects layout matrices and sleeps used as waits in tests (CAI-3330); landed through its split children, #1362 (CAI-3385) and #1364 (CAI-3386), Done Oct 27
- [x] 4.7 A new sibling test file for a module that already has a test fails the checks job, unless it takes over the old file's cases (CAI-3331); merged as #1370
- [x] 4.8 Each package's source and test line counts can only go down without a stated reason (CAI-3332); merged as #1366
- [x] 4.9 The checks job fails a PR whose new test cases do not name their behaviour, closest existing test and red flip (CAI-3333); merged as #1367
- [x] 4.10 A guardrail exception is valid only as the operator's own label on the PR's current head (CAI-3334); merged as #1342
- [x] 4.11 Nightly triage reruns each failure once and sorts it as real, flake or infrastructure, and reports the tickets it would file (CAI-3335); merged as #1604, Done Nov 4
- [ ] 4.12 Nightly triage files deduplicated tickets once the operator turns filing on, and an agent adds a diagnosis (CAI-3336)
- [x] 4.13 Guards record every unexpected input, and the nightly reports new ones (CAI-3418); merged as #1372, Done Nov 1
- [x] 4.14 The Tests-row finder recognizes Playwright test cases, so journey rows are checked like node:test and vitest rows (CAI-3433); merged as #1447, Done Oct 31
- [x] 4.15 Every merge to main leaves other open PRs conflicted on scripts/line-baseline.json (CAI-3439) (PR #1570, merge 7f0ed0ea0a1dfda45071caae8cee4f4162d303a2)
- [x] 4.16 An operator guardrail-exception label covers its PR across later pushes (CAI-3445)
- [x] 4.17 Affected-mode lint lets a new ESLint warning reach main, and the next full-mode PR fails on it (CAI-3676); merged as #1581, Done Nov 4
- [x] 4.18 Two open PRs that change the same package's line counts still conflict on scripts/line-baseline.json after either merges (CAI-3679); merged as #1585, Done Nov 4
- [x] 4.19 lane-start refuses a ticket that has a Duplicate-state related issue, and says Linear could not be read (CAI-3697); merged as agent-config #79, Done Nov 4
- [x] 4.20 The guardrail-exception label waives only the line-baseline growth check; the other guardrails still run (CAI-3699); merged as #1606, Done Nov 5
- [ ] 4.21 The nightly reports seven unproven test wrappers in nightly-triage.test.mts (CAI-3709); classify the catches from nightly 42050434536
- [ ] 4.22 Nightly triage exits 1 without a cause in its job log (CAI-3711); diagnose nightly 42050434536 and retain a concrete failure reason

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.2", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "mechanical", "gate": "none" },
    { "task": "1.3", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.4", "ticket": null, "noPr": null, "dependsOn": ["1.1", "1.2", "1.3"], "complexity": "standard", "gate": "none" },
    { "task": "1.5", "ticket": "CAI-3305", "noPr": "OPS", "dependsOn": ["1.4", "2.10"], "complexity": "standard", "gate": "none" },
    { "task": "1.6", "ticket": null, "noPr": null, "dependsOn": ["1.4"], "complexity": "standard", "gate": "none" },
    { "task": "1.7", "ticket": null, "noPr": null, "dependsOn": ["1.1", "1.4"], "complexity": "standard", "gate": "none" },
    { "task": "1.8", "ticket": null, "noPr": null, "dependsOn": ["1.4"], "complexity": "standard", "gate": "none" },
    { "task": "1.9", "ticket": null, "noPr": null, "dependsOn": ["1.6", "2.10"], "complexity": "standard", "gate": "none" },
    { "task": "1.10", "ticket": null, "noPr": null, "dependsOn": ["1.6", "2.10"], "complexity": "standard", "gate": "none" },
    { "task": "1.11", "ticket": null, "noPr": null, "dependsOn": ["1.6", "2.10"], "complexity": "standard", "gate": "none" },
    { "task": "1.12", "ticket": "CAI-3346", "noPr": null, "dependsOn": ["1.9", "1.10", "1.11", "2.10"], "complexity": "standard", "gate": "none" },
    { "task": "1.13", "ticket": "CAI-3347", "noPr": null, "dependsOn": ["1.9", "1.10", "1.11", "2.10"], "complexity": "standard", "gate": "none" },
    { "task": "1.14", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.15", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.16", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.17", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.18", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.19", "ticket": null, "noPr": null, "dependsOn": ["2.10"], "complexity": "standard", "gate": "none" },
    { "task": "1.20", "ticket": null, "noPr": null, "dependsOn": ["2.10"], "complexity": "standard", "gate": "none" },
    { "task": "1.21", "ticket": null, "noPr": null, "dependsOn": ["1.17"], "complexity": "standard", "gate": "none" },
    { "task": "1.22", "ticket": null, "noPr": null, "dependsOn": ["1.21"], "complexity": "standard", "gate": "none" },
    { "task": "1.23", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.24", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.25", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "mechanical", "gate": "none" },
    { "task": "1.26", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.27", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.28", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.29", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.30", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.31", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.32", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.33", "ticket": "CAI-3710", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.34", "ticket": "CAI-6630", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.35", "ticket": "CAI-8207", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.36", "ticket": "CAI-8209", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "1.37", "ticket": "CAI-7827", "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.38", "ticket": "CAI-8279", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.39", "ticket": "CAI-8309", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.1", "ticket": null, "noPr": "SPIKE", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.2", "ticket": null, "noPr": "SPIKE", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.3", "ticket": null, "noPr": "SPIKE", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.4", "ticket": null, "noPr": "SPIKE", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.5", "ticket": null, "noPr": "SPIKE", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.6", "ticket": null, "noPr": "SPIKE", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.7", "ticket": null, "noPr": "SPIKE", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.8", "ticket": null, "noPr": "SPIKE", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.9", "ticket": null, "noPr": "SPIKE", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.10", "ticket": null, "noPr": "OPS", "dependsOn": ["2.12", "2.13", "2.14", "2.15", "2.16", "2.18", "2.19", "2.20", "2.21", "2.23", "2.24", "2.27", "2.42", "2.43", "2.44", "2.45", "2.46", "2.47", "2.48", "2.49", "2.50", "2.51", "2.52", "2.53", "2.54", "2.55", "2.56", "2.57", "2.58", "2.59", "2.60", "2.61", "2.62", "2.63", "2.64", "2.65", "2.66", "2.67", "2.68", "2.69", "2.70", "2.71", "2.72"], "complexity": "standard", "gate": "none" },
    { "task": "2.11", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.12", "ticket": null, "noPr": null, "dependsOn": ["2.11", "3.16"], "complexity": "standard", "gate": "none" },
    { "task": "2.13", "ticket": null, "noPr": null, "dependsOn": ["2.12"], "complexity": "standard", "gate": "none" },
    { "task": "2.14", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.15", "ticket": null, "noPr": "OPS", "dependsOn": ["2.14", "2.42", "2.44"], "complexity": "standard", "gate": "none" },
    { "task": "2.16", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.17", "ticket": null, "noPr": null, "dependsOn": ["2.64"], "complexity": "standard", "gate": "none" },
    { "task": "2.18", "ticket": null, "noPr": null, "dependsOn": ["2.64"], "complexity": "standard", "gate": "none" },
    { "task": "2.19", "ticket": null, "noPr": null, "dependsOn": ["2.64"], "complexity": "standard", "gate": "none" },
    { "task": "2.20", "ticket": null, "noPr": null, "dependsOn": ["2.64"], "complexity": "standard", "gate": "none" },
    { "task": "2.21", "ticket": null, "noPr": null, "dependsOn": ["2.65"], "complexity": "standard", "gate": "none" },
    { "task": "2.22", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.23", "ticket": null, "noPr": null, "dependsOn": ["2.66"], "complexity": "standard", "gate": "none" },
    { "task": "2.24", "ticket": null, "noPr": null, "dependsOn": ["2.66"], "complexity": "standard", "gate": "none" },
    { "task": "2.25", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.26", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.27", "ticket": null, "noPr": null, "dependsOn": ["2.68"], "complexity": "standard", "gate": "none" },
    { "task": "2.28", "ticket": null, "noPr": null, "dependsOn": ["2.68"], "complexity": "standard", "gate": "none" },
    { "task": "2.29", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.30", "ticket": null, "noPr": null, "dependsOn": ["2.69"], "complexity": "standard", "gate": "none" },
    { "task": "2.31", "ticket": null, "noPr": null, "dependsOn": ["2.69"], "complexity": "standard", "gate": "none" },
    { "task": "2.32", "ticket": null, "noPr": null, "dependsOn": ["2.69"], "complexity": "standard", "gate": "none" },
    { "task": "2.33", "ticket": null, "noPr": null, "dependsOn": ["2.19", "2.69"], "complexity": "standard", "gate": "none" },
    { "task": "2.34", "ticket": null, "noPr": null, "dependsOn": ["2.70"], "complexity": "standard", "gate": "none" },
    { "task": "2.35", "ticket": null, "noPr": null, "dependsOn": ["2.33", "2.34", "2.52", "2.54", "2.59", "2.70"], "complexity": "standard", "gate": "none" },
    { "task": "2.36", "ticket": null, "noPr": null, "dependsOn": ["2.60", "2.61", "2.62", "2.70"], "complexity": "standard", "gate": "none" },
    { "task": "2.37", "ticket": null, "noPr": null, "dependsOn": ["2.70"], "complexity": "standard", "gate": "none" },
    { "task": "2.38", "ticket": null, "noPr": null, "dependsOn": ["2.66"], "complexity": "standard", "gate": "none" },
    { "task": "2.39", "ticket": null, "noPr": null, "dependsOn": ["2.66"], "complexity": "standard", "gate": "none" },
    { "task": "2.40", "ticket": null, "noPr": null, "dependsOn": ["2.26", "2.67"], "complexity": "standard", "gate": "none" },
    { "task": "2.41", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.42", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.43", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.44", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.45", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.46", "ticket": null, "noPr": "SPIKE", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.47", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.48", "ticket": null, "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.49", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.50", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.51", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.52", "ticket": null, "noPr": null, "dependsOn": ["2.19", "2.33"], "complexity": "standard", "gate": "none" },
    { "task": "2.53", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.54", "ticket": null, "noPr": null, "dependsOn": ["2.33", "2.66"], "complexity": "standard", "gate": "none" },
    { "task": "2.55", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.56", "ticket": null, "noPr": null, "dependsOn": ["2.55"], "complexity": "standard", "gate": "none" },
    { "task": "2.57", "ticket": null, "noPr": null, "dependsOn": ["2.56"], "complexity": "standard", "gate": "none" },
    { "task": "2.58", "ticket": null, "noPr": null, "dependsOn": ["2.52", "2.54"], "complexity": "standard", "gate": "none" },
    { "task": "2.59", "ticket": null, "noPr": null, "dependsOn": ["2.33"], "complexity": "standard", "gate": "none" },
    { "task": "2.60", "ticket": null, "noPr": null, "dependsOn": ["2.70"], "complexity": "standard", "gate": "none" },
    { "task": "2.61", "ticket": null, "noPr": null, "dependsOn": ["2.60"], "complexity": "standard", "gate": "none" },
    { "task": "2.62", "ticket": null, "noPr": null, "dependsOn": ["2.61"], "complexity": "standard", "gate": "none" },
    { "task": "2.63", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.64", "ticket": null, "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.65", "ticket": null, "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.66", "ticket": null, "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.67", "ticket": null, "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.68", "ticket": null, "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.69", "ticket": null, "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.70", "ticket": null, "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.71", "ticket": null, "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.72", "ticket": null, "noPr": "OPS", "dependsOn": ["2.33", "2.36", "2.37", "2.52", "2.54", "2.58", "2.59", "2.60", "2.61", "2.62"], "complexity": "standard", "gate": "none" },
    { "task": "2.73", "ticket": null, "noPr": null, "dependsOn": ["3.2", "3.3", "3.7", "3.18"], "complexity": "standard", "gate": "none" },
    { "task": "3.0", "ticket": null, "noPr": "OPS", "dependsOn": ["1.6", "2.10", "3.23", "3.24"], "complexity": "standard", "gate": "none" },
    { "task": "3.1", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.2", "ticket": null, "noPr": null, "dependsOn": ["1.4", "3.1"], "complexity": "standard", "gate": "none" },
    { "task": "3.3", "ticket": null, "noPr": null, "dependsOn": ["3.2"], "complexity": "standard", "gate": "none" },
    { "task": "3.4", "ticket": null, "noPr": null, "dependsOn": ["3.2"], "complexity": "standard", "gate": "none" },
    { "task": "3.5", "ticket": null, "noPr": null, "dependsOn": ["3.4"], "complexity": "standard", "gate": "none" },
    { "task": "3.6", "ticket": null, "noPr": null, "dependsOn": ["2.10", "3.4"], "complexity": "standard", "gate": "none" },
    { "task": "3.7", "ticket": null, "noPr": null, "dependsOn": ["1.4", "3.1"], "complexity": "standard", "gate": "none" },
    { "task": "3.8", "ticket": null, "noPr": null, "dependsOn": ["2.10", "3.5"], "complexity": "standard", "gate": "none" },
    { "task": "3.9", "ticket": "CAI-3322", "noPr": null, "dependsOn": ["1.6", "2.10", "3.2", "3.23"], "complexity": "standard", "gate": "none" },
    { "task": "3.10", "ticket": "CAI-3323", "noPr": null, "dependsOn": ["1.6", "2.10", "3.2", "3.24"], "complexity": "standard", "gate": "none" },
    { "task": "3.11", "ticket": "CAI-3324", "noPr": null, "dependsOn": ["2.10", "3.3", "3.5", "3.6", "3.7", "3.9", "3.10"], "complexity": "standard", "gate": "none" },
    { "task": "3.12", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.13", "ticket": null, "noPr": null, "dependsOn": ["2.10"], "complexity": "standard", "gate": "none" },
    { "task": "3.14", "ticket": null, "noPr": null, "dependsOn": ["2.10", "3.16"], "complexity": "standard", "gate": "none" },
    { "task": "3.15", "ticket": null, "noPr": null, "dependsOn": ["2.10", "3.19"], "complexity": "standard", "gate": "none" },
    { "task": "3.16", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.17", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.18", "ticket": null, "noPr": null, "dependsOn": ["4.14"], "complexity": "standard", "gate": "none" },
    { "task": "3.19", "ticket": null, "noPr": null, "dependsOn": ["3.18"], "complexity": "standard", "gate": "none" },
    { "task": "3.20", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.21", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.22", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.23", "ticket": null, "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.24", "ticket": null, "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.25", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.26", "ticket": null, "noPr": null, "dependsOn": ["2.10"], "complexity": "standard", "gate": "none" },
    { "task": "3.27", "ticket": null, "noPr": null, "dependsOn": ["2.10"], "complexity": "standard", "gate": "none" },
    { "task": "3.28", "ticket": null, "noPr": null, "dependsOn": ["2.10"], "complexity": "standard", "gate": "none" },
    { "task": "3.29", "ticket": null, "noPr": null, "dependsOn": ["2.10"], "complexity": "standard", "gate": "none" },
    { "task": "3.30", "ticket": null, "noPr": null, "dependsOn": ["2.10"], "complexity": "standard", "gate": "none" },
    { "task": "3.31", "ticket": null, "noPr": null, "dependsOn": ["2.10"], "complexity": "standard", "gate": "none" },
    { "task": "3.32", "ticket": null, "noPr": null, "dependsOn": ["2.10"], "complexity": "standard", "gate": "none" },
    { "task": "3.33", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.34", "ticket": null, "noPr": null, "dependsOn": ["2.10"], "complexity": "standard", "gate": "none" },
    { "task": "3.35", "ticket": null, "noPr": null, "dependsOn": ["2.10"], "complexity": "standard", "gate": "none" },
    { "task": "3.36", "ticket": null, "noPr": null, "dependsOn": ["2.10"], "complexity": "standard", "gate": "none" },
    { "task": "3.37", "ticket": null, "noPr": null, "dependsOn": ["2.10"], "complexity": "standard", "gate": "none" },
    { "task": "3.38", "ticket": null, "noPr": null, "dependsOn": ["2.10"], "complexity": "standard", "gate": "none" },
    { "task": "3.39", "ticket": null, "noPr": null, "dependsOn": ["2.10"], "complexity": "standard", "gate": "none" },
    { "task": "3.40", "ticket": null, "noPr": null, "dependsOn": ["2.10"], "complexity": "standard", "gate": "none" },
    { "task": "3.41", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.42", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.43", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.44", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.45", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.46", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.47", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.48", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.49", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.50", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.51", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.52", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.53", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.54", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.55", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.56", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.57", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.58", "ticket": null, "noPr": null, "dependsOn": ["3.47"], "complexity": "standard", "gate": "none" },
    { "task": "3.59", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.60", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.61", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.62", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.63", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.64", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.65", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.66", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.67", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.68", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.69", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.70", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.71", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.72", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.73", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.74", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.75", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.76", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.77", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.78", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.79", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.80", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.81", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.82", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.83", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.84", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.85", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.86", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.87", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.88", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.89", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.90", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.91", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.92", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.93", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.94", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.95", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.96", "ticket": "CAI-3487", "noPr": null, "dependsOn": ["2.10", "3.9", "3.10"], "complexity": "standard", "gate": "none" },
    { "task": "3.97", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.98", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.99", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.100", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "mechanical", "gate": "none" },
    { "task": "3.101", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.102", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.103", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.104", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.105", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.106", "ticket": "CAI-3704", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.107", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.108", "ticket": "CAI-3708", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.1", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.2", "ticket": null, "noPr": null, "dependsOn": ["1.4", "2.10", "4.1"], "complexity": "standard", "gate": "none" },
    { "task": "4.3", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.4", "ticket": null, "noPr": null, "dependsOn": ["1.4", "1.9", "1.21", "2.10", "4.10"], "complexity": "standard", "gate": "none" },
    { "task": "4.5", "ticket": null, "noPr": null, "dependsOn": ["1.3", "3.1"], "complexity": "standard", "gate": "none" },
    { "task": "4.6", "ticket": null, "noPr": null, "dependsOn": ["4.5"], "complexity": "standard", "gate": "none" },
    { "task": "4.7", "ticket": null, "noPr": null, "dependsOn": ["1.4", "2.10"], "complexity": "standard", "gate": "none" },
    { "task": "4.8", "ticket": null, "noPr": null, "dependsOn": ["4.1", "4.10"], "complexity": "standard", "gate": "none" },
    { "task": "4.9", "ticket": null, "noPr": null, "dependsOn": ["1.4", "4.1"], "complexity": "standard", "gate": "none" },
    { "task": "4.10", "ticket": null, "noPr": null, "dependsOn": ["1.4"], "complexity": "judgment", "gate": "none" },
    { "task": "4.11", "ticket": null, "noPr": null, "dependsOn": ["1.6", "1.9", "2.10"], "complexity": "standard", "gate": "none" },
    { "task": "4.12", "ticket": "CAI-3336", "noPr": null, "dependsOn": ["2.10", "4.11"], "complexity": "standard", "gate": "none" },
    { "task": "4.13", "ticket": null, "noPr": null, "dependsOn": ["2.10"], "complexity": "standard", "gate": "none" },
    { "task": "4.14", "ticket": null, "noPr": null, "dependsOn": ["2.10"], "complexity": "standard", "gate": "none" },
    { "task": "4.15", "ticket": null, "noPr": null, "dependsOn": ["2.10"], "complexity": "standard", "gate": "none" },
    { "task": "4.16", "ticket": null, "noPr": null, "dependsOn": ["2.10"], "complexity": "standard", "gate": "none" },
    { "task": "4.17", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.18", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.19", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "mechanical", "gate": "none" },
    { "task": "4.20", "ticket": null, "noPr": null, "dependsOn": ["4.16"], "complexity": "standard", "gate": "none" },
    { "task": "4.21", "ticket": "CAI-3709", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "4.22", "ticket": "CAI-3711", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" }
  ]
}
```
