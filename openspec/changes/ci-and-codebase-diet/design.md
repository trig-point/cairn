## Context

The Oct 25, 2026 audit measured CI and the suite:

- A green PR took a median of 27.9 minutes, and up to an hour with queueing.
- Lint runs ESLint twice per push. Each type-aware pass takes about 5.6 minutes at the median, and the whole lint job's median runtime is 12.6 minutes.
- The root-scripts job's median runtime is 10.87 minutes per push, about 80 percent of it red proofs. One proof alone starts 84 ESLint processes and sums 874 to 1,012 seconds.
- The Windows job takes about 24 minutes per run and always shows green, because every test step has `continue-on-error: true`.
- Four heavy Linux jobs share three self-hosted Linux runners, so one always waits.
- Nothing gives a single pass or fail for a push, and a newer push to main cancels the run testing main.
- Main has no branch protection.

The repo holds about 238,000 lines of source and 392,000 lines of tests (about 16,900 tests). In a sample sorted by each file's main purpose, 23.3 percent of Cairn's sampled test files (7 of 30) are refusal tests, against 3.1 percent (10 of 320) of the sampled files pooled across 13 peer agent harnesses.

The plan went through two panel rounds (Fable 5.1, GPT-6 Astra, Gemini 4 Argon, Muse Wonder) and the operator's reading, then became 36 tickets that the same panel reviewed twice before filing. Two have since been split: the source audit into one spike per major package, and the platform switch into one ticket for the switch and one per platform. One flake ticket, CAI-3348, was filed after main turned red. This design records the decisions behind those tickets. The tickets carry the detail.

## Goals / Non-Goals

**Goals:**

- PR p90 of 10 minutes and main p90 of 12 minutes after the CI pipeline project, then 5 and 8 at the end of the initiative, queue included. These are the Done conditions of the CI pipeline project and of the initiative, read from the nightly timing. They are outcomes the work is judged by, not behaviour a spec requirement states.
- A required result that is never green unless the work actually passed.
- Source that holds only what Cairn's V1 behaviour needs, cut one package at a time.
- Tests that each catch a real defect, decided by a written procedure rather than a count.
- Checks that make regrowth fail a PR rather than rely on review alone.

**Non-Goals:**

- A line-count target for any package. Line estimates come out of the source audit and are estimates, not targets.
- A test count, a test-to-source ratio or a file-size quota.
- New product behaviour. Nothing here adds a V1 feature.
- Deleting the Storybook story tests. They stay off, not deleted, until the operator decides otherwise.
- Mutation testing and `Properties:` lines, both paused until Web V1 ships.

## Decisions

**Cut the source under the existing tests before building more tests or guards.** The operator's Oct 27 order keeps each package's pass to its approved cuts. The existing merged journeys that reach it run before the first cut and once after the last cut, with local flips for kept behaviour; a red run is bisected across the package's cuts. A cut deletes the tests that pinned only removed code (validity step 0). Unit tests of kept behaviour remain the safety net, including cases a journey already covers; step 2 waits for the full validity pass. A package finishes when all its approved cut tickets, other than a cut moved to a later pass, are Done and the existing journeys passed after its last cut. A cut blocked by a later package's pass moves into that pass, and its own pass finishes without it. No install run is required for a package pass; no install run gates the Source cut gate either; the end-of-cut install and uninstall run continues in parallel as CAI-3545 (ruling `install-run-not-a-gate`, [source-cut spec](specs/source-cut/spec.md#requirement-the-reconciled-inventory-closes-the-source-cut-gate)). Missing journeys do not delay it. At most two package passes are open in audit order, with a third waiting for the earlier of the two to finish.

**Journeys stay at the public boundaries.** A journey drives the web app, CLI, plane wire protocol or built processes, sets machines up through the CLI or config files, and imports no workspace module except `@cairn/contract`. That makes the existing journeys useful through the cuts. If a valid cut changes nothing a person sees but breaks a journey's internal dependency, the journey is rewritten and the cut stands. CAI-3449 removes three such dependencies now, before a `agent-config/codex/cairn-tooling/plane-client.mts` cut. The journey-failure rule in `specs/source-cut/spec.md` preserves assertions when the product is wrong and keeps an unrelated product fix on its own approved ticket.

**Build missing journeys on the cut code, then apply the full validity procedure.** New journeys and harness or runner changes wait for CAI-3446. After it closes, each missing inventory journey must merge to main and run in the nightly before the full validity pass starts across the repo. Every deletion in either phase needs step 8's evidence. Guardrails, CI pipeline, flake and test-only work also wait for CAI-3446. CAI-3369 stays Source cut work with its CAI-3389 blocker, so it waits without blocking the gate. The source-cut spec owns the holds and the gate's completion procedure.

**Freeze Web V1 until Source cut and Test diet are done.** The operator's `v1-frozen-during-diet` ruling at 3:09 PM ET on Oct 27 keeps feature work out while the code and tests change. Only approved bug fixes and small tweaks the operator requests proceed. Lane-start uses individual allowlist entries with reason `install-run-fix` or `operator-request`; there is no package completion check. The initial entries are CAI-3361, approved at 3:14 PM ET, and CAI-3449 for its boundary repair. Completing the cuts does not by itself lift the freeze.

**Each major package gets its own source audit.** At the operator's request, the one source audit spike (CAI-3312) is split into one spike per major package, so each audit is reviewed on its own. The order: `scripts/` first, because it ships nothing; then cli, connector, host-service and sidecar, which hold the remaining install and cross-machine work; then `apps/web`, movement together with the eight small packages, corpus-core and contract. Within the second group and among the rest, the order follows how many open V1 tickets name each package, counted on Oct 25 (cli 2 by path and 4 by filename, connector 1 and 3, host-service 0 and 1, sidecar 0). The review panel (Fable, Astra, Argon and Muse, plus Grok once its gateway fault is fixed) discusses each package's audit, not just signs it off, and the operator okays it. Only then are that package's cut and diet tickets filed.

**A machine is a connector process for the Linux journeys, and the real machines prove the rest nightly.** To Cairn, a machine is a connector with its own config directory, machine credential and ports, talking to the sidecar over a WebSocket. One Linux runner in the nightly starts one sidecar and two connectors, so admission, routing, messaging and gateway crediting run as the real product every night. These real-process journeys run in the nightly (CAI-3390) and in a lane's local checks of approved cut or journey work, never in PR CI; PR browser checks drive the built web app against mocked network replies (CAI-3391). One runner cannot prove two operating systems, the real network path, Cloudflare tunnels and Access, launchd and Task Scheduler, a Windows desktop session without HOME, or real agent sign-ins. The nightly run between the macOS test machine and the Windows test machine proves those. The journeys are written once against a plane handle, so the same code runs both places. The alternative, cross-machine journeys only on real machines, would leave V1's central behaviour unchecked whenever a test machine is offline.

**A written procedure decides validity.** The operator: "it's not about a number. It's about validity." A test stays when it names a contract, fails on a one-line flip of the code it protects, survives a refactor that preserves behaviour, and is not already covered by a kept journey. Deleting a test of behaviour that stays needs a named kept test or journey that asserts the same outcome and goes red on the same flip, and a journey counts only once it has merged to main and runs in the nightly; a test whose code the cut removed cites the removed symbol and the approved cut. This evidence applies to every deletion, in each package's first pass and in the second pass.

**Three Linux jobs and one fail-closed result.** The root script tests move into the lint job, renamed `checks`, rather than into build-test: `typecheck:strict` measures 0.1 to 0.2 minutes, so `checks` stays shorter than build-test's test and typecheck step, which takes 8.3 minutes at the p90. `ci-result` passes only when every needed Linux job passed or skipped as `docs-only` or `not-affected`. The separate `platform-result` enforces listed platform jobs and accepts their `platform-not-touched` skips; an unlisted platform's result does not fail it. `paths-ignore` is replaced by a docs-only route, so a docs-only PR still gets a result once branch protection requires one.

**Windows and macOS run nightly, and become required on install-path PRs after a week of green.** Today's Windows suite fails, so requiring it at once would block every install PR, including the V1 install fixes. CI-11 (CAI-3311) owns greening both suites. CI-10 (CAI-3310) builds the switch through a committed `requiredPlatforms` list that starts empty: `ci-result` needs only Linux jobs, and `platform-result` needs the platform jobs and enforces the list, accepting an untouched platform's `platform-not-touched` skip. CAI-3346 and CAI-3347 each add their platform to the list and make `platform-result` required in a PR citing seven green nightlies in a row. Astra rejected any wait; Fable and Muse accepted it with the owner and the committed switch.

**Install tests run only on the two test machines.** `mac-cairn` is on the operator's live Mac and the live Windows runner is on the live CI host. Both run package suites only.

**Built-in timeouts enforce the ceilings.** `ci/targets.json` holds PR targets, setup allowances and a single shared runner timeout. GitHub stops a test step at target minus setup allowance; Node stops each test file and Vitest stops each test at the shared configured limit. The CI layout guard checks the step values. The operator approved this replacement on Nov 3 at about 6:54 PM ET. Summing file durations overcounted parallel tests, so the estimator, committed timing files and weekly refresh PR were dropped. Existing nightly push-to-green timing supplies the trend. CAI-3667's split build-test jobs each receive a ceiling and use four-core Ubicloud overflow.

**Exceptions are the operator's own label on the PR.** Text in a PR body is not an exception, and neither is a label an agent applied. The latest label event must apply the label and come from the operator. Later pushes to the same PR keep the exception. The label never waives the CAI-3446 hold or a ticket's blockers.

**Red proof is local.** A new test's red run happens on the lane's machine, with red and green pasted in the PR body. No PR or CI run exists only to show a red.

**The Storybook and terminal-paint red proofs are deleted.** The operator gives the UI feedback himself (5:52 PM ET, Oct 25).

**Reconnect is an integration test, not a browser journey** (the operator, about 5:35 PM ET, Oct 25).

**Turbo shares build and typecheck outputs only.** Test results stay uncached. CI-8 (CAI-3308) measures what test caching would save and proposes a follow-on only if it is over a minute per run.

**Journey files are counted apart from the test-line baseline,** limited to the harness and the inventory journeys, so building the journeys does not fight the diet.

**Nightly triage reports for a week before it may file.** The operator turns filing on with a repository variable that no agent sets.

**Web V1 ships before the nightly cross-machine journey runs green.** The operator, Nov 3: "Yes the V1 can ship before the cross-machine nightly journey goes green". Task 3.11 (CAI-3324) stays open after the ship.

**Each CI test step stops at its job's time ceiling with off-the-shelf timeouts.** The operator, Nov 3: "Absolutely yes, off-the-shelf timeouts". CAI-3328 uses GitHub's step timeout and the runner's file or test timeout instead of a custom test-budget check. CAI-3436 and CAI-3666, which kept committed test durations current for that custom check, are canceled. The requirement in specs/guardrails/spec.md uses GitHub step ceilings and the shared Node file/Vitest test timeout.

## Risks / Trade-offs

- [A connector's identity may be bound to the host, not to its config directory] → CAI-3314 checks this first and stops to report what each member needs (a flag or its own container).
- [Deleting a test removes protection nobody noticed] → Validity step 8: a test of behaviour that stays names the kept test or journey that replaces it and shows it red on the same flip, or the removed symbol and approved cut for a test of code that is gone; package-wide deletions also compare coverage.
- [The macOS test machine travels and its runner goes offline] → The nightly reports an infrastructure skip with the reason. An offline machine never counts as a pass.
- [A journey grows too slow for its PR job] → It moves to nightly, never deleted, and names the short PR check that still covers its wiring.
- [A measured window misses a target] → The longest required step is cut or moved. The target is never raised to fit it.
- [Lanes start work no ticket asked for] → `lane-start` refuses a lane without an approved ticket (CAI-3327). Its shared approval reads state, project and every relation page before each start, resumption and fix round; merge-check repeats approval and checks paths. Holds are blocking relations or allowlist changes.
- [Triage floods Linear] → Report-only first; fingerprint dedupe; failures sharing a cause become one ticket; more tickets than commits becomes one incident ticket.

## Migration Plan

- Run the audits and cuts in the fixed order under the existing journeys. CAI-3449's boundary repair is the only journey ticket that runs now. Keep at most two package passes open.
- Hold new journey, harness and runner work and all other work listed in the source-cut spec until CAI-3446 is Done. Keep #1370, #1372, #1374 and #1381 as untouched drafts with their branches and worktrees. Enforce the holds against actual scope, not a ready view or project name.
- After the gate closes, remove cutPhaseGate and restore Test diet, CI pipeline and Guardrails to the lane allowlist, build the missing journeys on the cut code and have each merge and run nightly, then start the full validity pass. Other tickets still need their own blockers and holds cleared. The shared lane-start approval enforces those before starts, resumptions and fix rounds; merge-check also checks changed paths. Keep the V1 freeze until both Source cut and Test diet are done.
- Each ticket is one PR, so rollback is a revert of that PR.
- Branch protection (CAI-3305) is switched on only after the fail-closed result (CAI-3304) has merged.

## Open Questions

The operator answered the three open items at filing (about 6:22 PM ET, Oct 25): `Properties:` is paused until Web V1, journey 13 is kept, and install-run fixes may proceed. The Oct 27 V1 freeze retains approved bug fixes and operator-requested small tweaks.

Two questions are open. The first, which the tickets do not answer: the nightly skips when main's commit has already completed a full nightly successfully, but timing is published every night and a platform becomes required after seven green nightlies in a row. Does a skipped night post a timing comment, and does it count toward a platform's streak, break it, or leave it unchanged?

A second question is open, and no ticket covers it: with `CI_RUNNER=ubicloud`, CI skips the `windows` job because Ubicloud has no Windows runner. Once `windows` is in `requiredPlatforms`, that skip is not one of the reasons `platform-result` accepts, so a Windows-path PR during Ubicloud overflow would fail. Should the skip count as passed, should the PR wait for the self-hosted Windows runner, or should overflow be refused for those PRs?

Until the operator answers both and the answers are recorded here and in the tickets, a skipped or unobserved nightly never counts as green, CAI-3346 and CAI-3347 are not dispatched even after CAI-3446 is Done, and no new skip reason is added to `platform-result`. The parts of CAI-3309 that decide what a skipped night publishes or how it counts toward a streak also stay held until those answers are recorded; neither a spec implementer nor the timing publisher decides them by default.
