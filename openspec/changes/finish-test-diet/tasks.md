Each task is one PR. The Keel block at the end of this file lists edges within this change. File NEW tasks in Test diet at conversion. Task 1.3 also needs CAI-4311 in Linear.

## 1. Deployed journeys

CAI-3826 is tracked in the Setup, uninstall and deploys project for Installed product; CAI-3324 and CAI-4459 are canceled. Test diet uses a passing Linux `journeys` job from a scheduled Nightly on main (cut-orch, director-approved freeze cleanup, Dec 2).

- [ ] 1.1 Enforce child-window detection in the Cloudzy Windows install
  - The Cloudzy install is gone (CAI-6029). CAI-3826 now watches the Windows install on the UM870 guest.
  - CAI-3826. Enable the existing watcher in the reusable Windows install workflow. Include the installed Cairn service roots started by Task Scheduler. Verify zero owned windows passes with identified roots, a missing root fails, and both an installer child and an installed connector child showing a window fail. Keep proof for setup, browser, and reinstall.
- [ ] 1.2 Hold the Cloudzy and M1 Tart endpoints through their paired lifecycle
  - Retired: CAI-6029 removed the cloud Windows install code. The home Windows guest follows `nightly-install-check`.
  - NEW. Own the Windows-host reusable workflow and macOS member driver barrier. Put all Install runs targets in one queue. Exercise the paired barrier with readiness success and refusal. Either failed check stops both installers. Hold host and member through the joint outcome and verify the member reinstall and run-owned cleanup. Task 1.7 wires the actual sign-in and journey checks. Task 1.1 owns the watcher steps.
- [ ] 1.3 Hold the M1 Tart and AWS endpoints through their paired lifecycle
  - Retired: the AWS Windows machine was deleted on Dec 25, 2026 (CAI-4118) and the cloud path is gone (CAI-6029).
  - NEW. Add CAI-4311 as a Linear blocker for the verified clean reset and interrupted-attempt cleanup on CAI-4118. Own the Mac-host and Windows-member lifecycle barrier. An invalid or unavailable AWS member blocks a standalone Tart host install in this paired run. Control either readiness refusal before install, member reinstall with unchanged config and no duplicate service, and run-owned cleanup after a partial install or journey failure. Keep the Windows member job as the teardown barrier. Task 1.8 wires and qualifies real sign-ins.
- [ ] 1.4 Provision real CLI sign-ins for the deployed journey stage
  - NEW. Provide the shared test-only probe, isolation, and restore helper for Claude Code on Tart and Codex on Windows. Reuse private sign-in storage. Prove real auth and config survive the stand-in stage, rejected or absent sign-ins report a refusal, and sign-in data stays out of artifacts. The integration tasks call it through their lifecycle barriers.
- [x] 1.5 Build the installed gateway journey driver
  - NEW. Own the journey 7 driver in host and member halves. Reuse the stub and built relay and connector entry points. At the fixture boundary verify host pool authentication, member stream attribution, the client key seen at the stub, and credential refusal before the stub. Define the run-owned relay route setup and restore around the host half. The two integration tasks qualify route teardown and the actual installed crossing.
- [x] 1.6 Require the published workflow build for scheduled deployed checks
  - NEW. Own the shared scheduled preflight and build selection. Require the cloud route and distinct configured runners. Pin `REQUESTED_BUILD` to the workflow revision and require both published archive pairs. Use a bounded wait for publication in progress. Control missing bootstrap evidence or invalid routing before either installer starts. Record the selected SHA and route.
- [ ] 1.7 Run installed journeys on the Cloudzy host and M1 Tart member
  - Retired: CAI-6029 removed the cloud Windows install code. The home Windows guest follows `nightly-install-check`. CAI-3324 is canceled.
  - CAI-3324, narrowed to the first pairing. Assemble the existing public-boundary assertions for journeys 1 through 6 and 13 into the reusable installed driver. Keep Access and the host half of journey 7 on Cloudzy and hold the Tart member for its local checks. Wire the real sign-ins and control refusal before installation. Prove the candidate journey outcomes and relay route restore within the member job and host wait budgets.
- [ ] 1.8 Run installed journeys on the M1 Tart host and AWS Windows member
  - Retired: CAI-4459 is canceled, and the AWS Windows machine was deleted on Dec 25, 2026 (CAI-4118).
  - CAI-4459, split from CAI-3324. Wire the real sign-in checks into this pairing's barrier and control a refused sign-in before installation. Run the host checks inside the held Tart host job and member-local checks inside the held AWS job. Prove the candidate outcomes, actual AWS and Tart endpoint identities, and relay route restore within the job and host wait budgets. CAI-4459 owns this pairing's scheduled Installed product receipt.

## 2. PR and nightly timing

- [x] 2.1 Fix the Windows lane-start test file timeout
  - CAI-4405. Measure the full existing file and attribute the excess to a case or fixture before editing. Keep its assertions and the 150-second ceiling. Record the affected candidate's Windows nightly proof and the Linux result.

## 3. Flaky tests of agent starts, connections and moves

- [x] 3.1 Fix the Linux journey harness sidecar port collision
  - CAI-3861. Reuse CAI-3379's bind or ownership pattern. The existing real-sidecar harness case must keep both admitted members and a readable reply under contention. Prove it is independent of a released port, with no retry.
- [x] 3.2 Fix the concurrent Windows resume refusal
  - CAI-3864. Identify the losing path before changing it. The current native case must still start exactly one agent and return the documented refusal for the other, with no new wait or retry.
- [x] 3.3 Fix swapped relay heartbeat close reasons
  - CAI-3927 is canonical. Attach CAI-4343's second observed failure to it and resolve CAI-4343 as a duplicate at conversion. Use the controlled clock and observable events. The local red control and concurrent Linux CI runs must preserve the paused-leg exemption and distinguish the closing roles.
- [x] 3.4 Fix the Windows atomic relay backpressure pipe failure
  - CAI-3958. Use the native atomic-session harness to identify the unexpectedly closed pipe. The existing native case must still prove that cancellation passes blocked stdin and paused stdout and cannot become normal completion. CAI-3446 is Done.
- [x] 3.5 Fix the macOS locked-swap extra owner generation
  - CAI-3984. Use the real-daemon restart fixture. Diagnose where the extra owner originates. Retain the locked-publication assertion and an observable control that catches an unexpected owner under the same native conditions.
- [ ] 3.6 Fix the flaky sidecar test of a composed local connector
  - CAI-8141. `packages/sidecar/test/compose-local-connector.test.mts` failed in three ways: one PowerShell start more than allowed, a start attempt missing from the recorded frames, and a timeout at the last free slot. Name the cause of each before changing it. The file must pass on a slow runner with every case and the start count kept.
- [ ] 3.7 Fix the flaky cleanup after the connector finishes a move
  - CAI-8112. On Windows the connector bin test deletes its folder while the move lock's database is still open (EBUSY). Name what holds the file. The fix releases it before the cleanup and adds no retry.
- [ ] 3.8 Fix the refused pane check when Windows answers slowly
  - CAI-7864. The look-up of a pane's parent processes runs out of its 5 seconds (`parents-timed-out`), seen in two tests. Say first whether a real `cairn director post` can be refused the same way. If so, repair the product, not only the test.
- [ ] 3.9 Flake: windows (1) connector-uplink-round-trip.test.mts:412 'replacing the approved file during open yields retryable unavailability' received outcome desired
  - CAI-7969. Approved in ask 85c874ae-4ed9-4330-a46e-caafc720b835.
- [ ] 3.10 Keep the terminal page's web test file well inside CI's file limit
  - CAI-8142. `apps/web/test/terminal-page.test.mts` was stopped at 150 seconds twice and passed on the next run. Read the times of recent runs first and say whether the file is slow or one case hangs. Repair that cause. Raise no limit and add no sleep. Approved under the operator's words in ask 85c874ae-4ed9-4330-a46e-caafc720b835, which let the crew approve valid tickets for flaky tests.

## 4. Test diet closeout

- [ ] 4.1 Record the native Windows test timing proof
  - CAI-3692 becomes the timing evidence PR. Record executed counts and durations for both Windows package steps in a complete green scheduled Nightly on main containing the prerequisite fixes. Use the relevant fix PRs or later affected-path PRs for the required test-step receipts. Record each head SHA, enabled and selected step, executed work and elapsed time. Reconcile prior timeout files against the manifest and evidence, including CAI-3931 and CAI-3938. Give any newly confirmed independent failure its own approved fix and record the dependency before closing the timing PR.
- [ ] 4.2 Record the Test diet Done evidence
  - CAI-4460. Link a passing Linux `journeys` job from a scheduled Nightly on main, the timing PR, and the complete green scheduled Nightly with both Windows test steps. Link the original per-package outcome records and the evidence for test files added since that pass. Record the disposition of the open tickets and any missing proof. Use the existing validity records for tests already covered. Close Test diet only when all three project conditions have evidence.

### 4.2 Closeout evidence

CAI-4460 records the evidence and gaps. The test-file inventory is pinned to main revision `e619876dc0b3c31e7ddff297533ba28370085f42`. Task 4.2 stays open while CAI-5158 owns the failing Linux journeys and task 4.1 lacks a complete green scheduled Nightly with both Windows test steps. CAI-5118, CAI-4928, and CAI-4837 own open Windows fixes. PR #2554 links directly to the run receipts and original outcome issues cited below.

#### Every test file has a recorded outcome

The [original validity pass ledger](../ci-and-codebase-diet/tasks.md#full-validity-pass-validity-tickets-diet-steps-and-outcome-records), pinned at `583be6641f64a4aefed8a248719cc632484a60d6`, lists the review PRs and six package outcome issues. The issues' closing comments record which files were kept and give the original report paths. The underlying reports are missing from the audited Git revision. The issue comments are the available outcome records.

| Package | Outcome record | Original report path |
| --- | --- | --- |
| Corpus core | CAI-3653 | `reports/diet-cai3653/` |
| CLI | CAI-3654 | `reports/diet-cai3654/` |
| Connector | CAI-3655 | `reports/diet-cai3655/`, with one additional keep in `reports/diet-six-20261103/verification-summary.md` |
| Sidecar | CAI-3656 | `reports/diet-cai3656/` |
| Web | CAI-3657 | `reports/diet-cai3657/` |
| Smaller packages and scripts | CAI-3658 | `reports/diet-cai3658/` |

Git history from the records' snapshot, `5f313bbc0e686b3d57742421d7dae8572fcd7e31`, identifies 112 added test files still present at the audited revision. The table names each file's introducing PR. The repository's test-case reader matched the new cases to `Tests:` rows for 110 files. The two rule test files use ESLint's RuleTester, and their PRs record the fixture controls and results directly. #2256 · #2486

The standalone Codex profile smoke check also has a native smoke receipt in #2198.

<details>
<summary>112 added test files and their 99 merged PRs</summary>

| Merged PR | Test files |
| --- | --- |
| #1501 | `packages/journeys/test/install-inventory.test.mts`, `packages/journeys/test/install-macos.test.mts`, `packages/journeys/test/installed-spawn.test.mts` |
| #1604 | `scripts/nightly-triage.test.mts` |
| #1681 | `scripts/test-file-telemetry.test.mts` |
| #1690 | `packages/journeys/test/sign-in.test.mts` |
| #1691 | `packages/journeys/test/slash-command.test.mts` |
| #1692 | `packages/journeys/test/corpus-screen.test.mts` |
| #1695 | `packages/journeys/test/early-send.test.mts` |
| #1696 | `packages/journeys/test/reload-terminal.test.mts` |
| #1700 | `packages/journeys/test/lease-wait.test.mts` |
| #1702 | `packages/journeys/test/ownership.test.mts` |
| #1706 | `packages/journeys/test/spa-fallback.test.mts` |
| #1707 | `packages/journeys/test/question.test.mts` |
| #1708 | `packages/cli/test/uninstall-trust.test.mts` |
| #1710 | `packages/journeys/test/spawn-menu.test.mts` |
| #1725 | `packages/journeys/test/install-macos-member.test.mts`, `packages/journeys/test/install-member.test.mts` |
| #1726 | `packages/journeys/test/install-windows-member.test.mts` |
| #1751 | `packages/cli/test/setup-prerequisites.test.mts`, `packages/cli/test/setup-selection.test.mts` |
| #1752 | `scripts/build-archive.test.mts` |
| #1773 | `packages/journeys/test/install-macos-host-guest.test.mts` |
| #1792 | `packages/journeys/test/stand-in-model.test.mts` |
| #1832 | `packages/cli/test/setup-parts.test.mts` |
| #1836 | `packages/connector/test/corpus-reader.test.mts` |
| #1876 | `packages/connector/test/publication-job.test.mts` |
| #1877 | `packages/cli/test/outside-command.test.mts` |
| #1884 | `packages/cli/test/member-legacy-snapshots.test.mts` |
| #1905 | `scripts/archive-bootstrap.test.mts` |
| #1910 | `scripts/setup-command-limits-rule.test.mts` |
| #1956 | `packages/contract/test/join-details.test.mts` |
| #1988 | `site/page-deploy/render-guide.test.mts` |
| #2002 | `packages/journeys/test/install-download.test.mts` |
| #2004 | `packages/journeys/test/install-preflight.test.mts` |
| #2071 | `packages/cli/test/support/shared-test-powershell.mts` |
| #2089 | `packages/corpus-core/src/agent-profile.test.ts` |
| #2091 | `packages/connector/test/lane-benchmark.test.mts` |
| #2092 | `packages/connector/test/agent-profile.test.mts` |
| #2093 | `packages/cli/test/profile-command.test.mts` |
| #2101 | `packages/critic-harness/test/agentic-critic.test.mts` |
| #2103 | `packages/connector/test/codex-profile.test.mts` |
| #2107 | `packages/review-store/test/history.test.mts` |
| #2109 | `packages/readiness/test/review-record.test.mts` |
| #2112 | `packages/critic-harness/test/seat-launcher.test.mts` |
| #2114 | `packages/sidecar/test/github-actions.test.mts` |
| #2115 | `packages/connector/test/push-checks.test.mts` |
| #2119 | `packages/review-store/test/round.test.mts` |
| #2123 | `packages/review-store/test/writer.test.mts` |
| #2126 | `packages/sidecar/test/reservations.test.mts` |
| #2137 | `packages/cli/test/panel-envelope.test.mts`, `packages/cli/test/review-run-state.test.mts` |
| #2141 | `packages/sidecar/test/review-history.test.mts` |
| #2143 | `packages/sidecar/test/bulk-moves.test.mts` |
| #2147 | `packages/cli/test/review-panel-command.test.mts` |
| #2162 | `packages/review-store/test/judge-round.test.mts` |
| #2171 | `packages/cli/test/calibration-evidence.test.mts`, `packages/cli/test/calibration.test.mts`, `packages/critic-harness/test/calibration-processes.test.mts` |
| #2176 | `packages/connector/test/review-history-host.test.mts` |
| #2179 | `packages/review-store/test/scorecard-markdown.test.mts` |
| #2194 | `packages/contract/test/provider-account-usage.test.mts` |
| #2197 | `packages/cli/test/review-adapter.test.mts` |
| #2199 | `packages/critic-harness/test/admission.test.mts` |
| #2204 | `packages/connector/test/local-review-frame.test.mts`, `packages/connector/test/local-review-history.test.mts` |
| #2205 | `packages/connector/test/teamclaude-usage.test.mts` |
| #2207 | `packages/sidecar/test/provider-usage.test.mts` |
| #2216 | `packages/critic-harness/test/judge-evidence.test.mts` |
| #2217 | `packages/cli/test/ship-review.test.mts` |
| #2218 | `packages/cli/test/usage-command.test.mts` |
| #2219 | `packages/cli/test/review-request.test.mts` |
| #2221 | `packages/critic-harness/test/validity-judge.test.mts` |
| #2236 | `packages/connector/test/lane-credentials.test.mts` |
| #2238 | `packages/connector/test/corpus-publish-approval.test.mts` |
| #2243 | `apps/web/test/fleet-health-model.test.mts` |
| #2247 | `packages/connector/test/sign-in-pair.test.mts` |
| #2253 | `packages/critic-harness/test/seat-listener-owner.test.mts` |
| #2255 | `packages/host-service/test/windows-job-tool.test.mts`, `packages/host-service/test/windows-worker-channel.test.mts` |
| #2256 | `scripts/no-assertion-free-test-rule.test.mts` |
| #2258 | `scripts/coverage-reports.test.mts` |
| #2267 | `scripts/changed-line-coverage.test.mts` |
| #2281 | `packages/movement/test/pre-push-windows.test.mts` |
| #2290 | `packages/cli/test/member-handoff-transaction.test.mts` |
| #2291 | `packages/journeys/test/gateway-supervisor.test.mts` |
| #2297 | `packages/sidecar/test/operator-asks.test.mts` |
| #2300 | `packages/journeys/test/gateway-platform.test.mts` |
| #2305 | `scripts/restore-windows-member.test.mts` |
| #2306 | `packages/cli/test/ask-command.test.mts` |
| #2314 | `apps/web/test/operator-ask-indicator-browser.test.mts` |
| #2316 | `packages/cli/test/member-handoff.test.mts` |
| #2317 | `apps/web/test/agents-view-target.test.mts` |
| #2326 | `packages/journeys/test/install-sidecar-swap.test.mts` |
| #2329 | `packages/journeys/test/install-fixture-identity.test.mts` |
| #2334 | `packages/cli/test/setup-adopt.test.mts` |
| #2356 | `scripts/aws-windows-install-lifecycle.test.mts` |
| #2368 | `scripts/install-watcher.test.mts` |
| #2377 | `scripts/aws-windows-install-prereqs.test.mts` |
| #2384 | `scripts/aws-windows-install-setup.test.mts` |
| #2388 | `scripts/install-watcher-silence.test.mts` |
| #2401 | `packages/cli/test/agent-report.test.mts` |
| #2403 | `packages/connector/test/agent-report-sources.test.mts` |
| #2456 | `packages/sidecar/test/github-access.test.mts` |
| #2462 | `packages/connector/test/github-git-relay.test.mts`, `packages/connector/test/github-lane-command.test.mts`, `packages/connector/test/github-lane-output.test.mts` |
| #2463 | `packages/connector/test/socket-qualification.test.mts` |
| #2484 | `scripts/hide-windows-ci-runner.test.mts` |
| #2486 | `packages/cli/test/windows-host-install-smoke.test.mts`, `packages/host-service/test/child-input.test.mts`, `scripts/child-stdin-error-listener-rule.test.mts` |

</details>

#### Scheduled Linux journey receipt

- **Historical pass.** The Nov 30 scheduled Nightly on main (run 46498999724, job 142131801119) passed the Linux journey harness, smoke, regression and gateway. The overall workflow failed in Windows.
- **Latest scheduled result.** The Dec 2 scheduled Nightly (run 46804655182, job 143199854328, started Dec 1 at 10:43 PM ET) failed. Its Linux journeys failed smoke and regression and passed gateway. The native CLI fixture fix for CAI-5117 merged in #2550. A later diagnostic Nightly (run 47014018620, job 143939123757) still failed with `agent.start` refusals. A current passing scheduled Linux receipt is pending CAI-5158 (#2571).

#### Installed product follow-ups

- Both installed pairings still need a passing scheduled-main Installed product receipt for the pinned build, with each journey and cleanup outcome. The recorded Installed product attempts failed (run 45831594346 and run 45828414813). Both scheduled Install runs on the corresponding Nightly revisions were canceled (46499192681 and 46804914653). CAI-4558 (#2370) moved the browser, agent, reinstall, gateway and deployed journey stages out of the required Install check. The separate member lifecycle landed under CAI-4564 (#2381).
- CAI-4455 records the paired readiness and reinstall work, including CAI-4311's clean-reset prerequisite and the approval-timeout cleanup gap found during the work. The sign-in helper has fixture results, and the published-build preflight PR records its refusal controls. For task 1.5, the gateway setup and paired driver PRs record fixture checks for host pool authentication, the member's request and client key at the stub, credential refusal, and route restoration. Live sign-in and gateway qualification are still owed under CAI-3324 and CAI-4459. #2324 · #2305 · #2283 · #2279 · #2288 · #2289

#### PR test ceilings and Windows Nightly

The PR jobs finished their selected work under the 8-minute test-step ceiling defined by `ci/targets.json`. File counts come from completed-file markers in the job logs. Storybook CI is off, as recorded in run 46351111746 (job 141697680686).

| Job | Workflow run | PR head | Work executed and step duration |
| --- | --- | --- | --- |
| `build-test-cli` | run 46351111746 (job 141697612687) | #2449 `8b89ec43780f6d67525b7cfad6d3142902fb6135` | Test and typecheck selected packages, 193 completed test files, 199 s |
| `build-test-sidecar` | run 46351111746 (job 141697661215) | #2449 `8b89ec43780f6d67525b7cfad6d3142902fb6135` | Test and typecheck selected packages, 175 completed test files, 135 s |
| `build-test-rest` | run 46351111746 (job 141697613853) | #2449 `8b89ec43780f6d67525b7cfad6d3142902fb6135` | Test and typecheck selected packages, 342 completed test files, 222 s. Web boundary red proofs, 16 s |
| `web-tests` | run 46351111746 (job 141697676901) | #2449 `8b89ec43780f6d67525b7cfad6d3142902fb6135` | Web package tests, 264 s. PR browser checks with mocked networking, 7 passed, 10 s |
| `checks` | run 46351111746 (job 141697613334) | #2449 `8b89ec43780f6d67525b7cfad6d3142902fb6135` | Root script tests, 81 completed test files, 41 s. Config guard and red proof, 44 s |
| `windows` | run 46789603405 (job 143148573519) | #2512 `696adeff4fe2708eb4590e2af916869564b6b43f` | Test by package, 680 completed test files, 314 s |
| `macos` | run 46789603405 (job 143148573373) | #2512 `696adeff4fe2708eb4590e2af916869564b6b43f` | Test by package, 717 completed test files, 342 s |

CAI-3692 is Done in Linear. #2449 moved `lane-start.test.mts` and `member-revoke.test.mts` to the Windows Nightly list in `ci/nightly-only.json` and kept `build-test-cli` as the PR wiring check. Its Windows test step in run 46351111746 (job 141697611545) failed after 490 s. The later #2512 head includes #2449 and passed both native jobs. The 150-second per-file limit still applies to both Windows Nightly steps.

| Windows Nightly job | Main SHA | Test by package | Run listed package test files |
| --- | --- | --- | --- |
| run 46498999724 (job 142131801802) | `912e2d8d980d5c0c63afc8da71736494c0a1af7c` | 678 completed files, passed, 387 s | 38 completed files, 4 failed, 2,488 s. Lane start and member revoke hit 150 s |
| run 46804655182 (job 143199854371) | `6ce85e67f04859ff101b7f0d5f0eec2c03760bd9` | 680 completed files, passed, 323 s | 39 completed files, 3 failed, 2,681 s. Fleet model gateway and host install hit 150 s, and uninstall receipt failed |

The later run's listed step passed lane start in 79.930 s, member revoke in 79.894 s, setup questions in 126.972 s, and uninstall in 118.783 s. Its ordinary step passed Windows backup in 80.812 s and the listed step passed backup init in 66.767 s. CAI-3931 (#2078) and CAI-3938 (#2071) remain Done. The earlier passing Windows job in run 45242317589 (job 137930116433) ran both steps, but the workflow failed and preceded #2449. The green Nightly run 46162101520 skipped Windows. Task 4.1 still needs a complete green scheduled Nightly with both Windows test steps. The open Windows fixes are CAI-5118 (#2553), CAI-4928 (#2556), and CAI-4837 (#2557).

Task 2.1 (#2280) ran the full lane-start file in 87.189 s on Windows Nightly, run 45257339082 (job 137982708529), and in 40.055 s in Linux PR CI, run 45257412968 (job 137982938971). Both passed. The regression PRs record the harness port (#2277), Windows resume (#2282), relay heartbeat (#2278), relay cancellation (#2285) and macOS locked-swap (#2286) controls for tasks 3.1 through 3.5. CAI-4343 was closed as a duplicate of CAI-3927.

#### Remaining issues and deferrals

| Issue | Disposition |
| --- | --- |
| CAI-4460 | This record covers the evidence and gaps for task 4.2 |
| CAI-4928 | Open in Test diet. Windows connector restart flake (#2556) |
| CAI-4837 | Open in Test diet. Windows atomic-session owner pipe flake (#2557) |
| CAI-3324, CAI-4459, CAI-3826 | Deferred to Web V1 fast follows. Both installed pairings and the Windows window watcher sit outside the required Install check |
| CAI-4454 | Canceled. The first paired-install work landed in #2284. Its remaining member lifecycle scope went to CAI-4564, which is Done |
| CAI-3692 | Done. The complete scheduled Windows timing receipt is still owed under task 4.1 |
| CAI-5117, CAI-5119 | Nightly journey fixture and guard fixes merged in #2550 and #2552. |
| CAI-5118 | Open. Windows host and launcher test layout fix (#2553). |
| CAI-5158 | Open. Smoke journeys still hit `agent.start` refusals after CAI-5117. A current green scheduled Linux journey receipt is pending (#2571). |

CAI-3545 remains a separate install rehearsal.

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "CAI-3826", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.2", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "1.3", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "1.4", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "1.5", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "1.6", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.7", "ticket": "CAI-3324", "noPr": null, "dependsOn": ["1.1", "1.2", "1.4", "1.5", "1.6"], "complexity": "judgment", "gate": "none" },
    { "task": "1.8", "ticket": "CAI-4459", "noPr": null, "dependsOn": ["1.3", "1.7"], "complexity": "judgment", "gate": "none" },
    { "task": "2.1", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.1", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.2", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "3.3", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.4", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "3.5", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "3.6", "ticket": "CAI-8141", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.7", "ticket": "CAI-8112", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.8", "ticket": "CAI-7864", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.9", "ticket": "CAI-7969", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.10", "ticket": "CAI-8142", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.1", "ticket": null, "noPr": null, "dependsOn": ["2.1", "3.1", "3.2", "3.3", "3.4", "3.5"], "complexity": "judgment", "gate": "none" },
    { "task": "4.2", "ticket": "CAI-4460", "noPr": null, "dependsOn": ["4.1"], "complexity": "standard", "gate": "none" }
  ]
}
```
