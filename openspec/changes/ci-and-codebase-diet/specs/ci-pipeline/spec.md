## ADDED Requirements

### Requirement: One required result fails closed
Every full CI run on a PR or on main SHALL produce one `ci-result` check. It SHALL need `route`, `build-test-cli`, `build-test-sidecar`, `build-test-rest`, `web-tests` and `checks`, and SHALL pass only when each of them passed or skipped for one of two reasons: `docs-only`, when every changed path is under `docs/` or `openspec/` or ends in `.md`, or `not-affected`, when the tested selector chose no package for that job. `ci-result` SHALL NOT accept a skipped `checks` job, including on docs-only PRs. For every other needed job, any other skip, a failure, a cancellation or a missing result SHALL fail it. `ci-result` SHALL replace `story-web-results`, and SHALL NOT need the `storybook` job while Storybook CI is off.

When merge queue routing is enabled, quick PR CI SHALL report as `ci-result-quick`. It SHALL require the route and repository checks, affected package typechecks and touched package tests. When `quickImportedTests` in `ci/merge-queue.json` is `true` (committed `false`, off by default when missing; a non-boolean value falls back to full CI), quick PR CI SHALL also select same-package tests outside `ci/nightly-only.json` that value-import a changed source file directly or transitively, scanning only packages with a changed source. Touched tests SHALL run first and SHALL NOT be left out; added tests SHALL start only while the step time budget from `ci/targets.json` (which includes build and typecheck) remains, with added web tests split into groups. Any started test that fails or hangs SHALL fail quick PR CI, and unstarted added tests SHALL be listed after the run and in the job summary as left for the bundle. A deferred job SHALL skip with `left-for-queue` when selected, or with `docs-only` or `not-affected` when routing confirms it was unselected. The quick result SHALL NOT satisfy the required `ci-result` check on its own.

On a Mergify queue push, `queue-result` SHALL require the Linux result, eligible Windows and macOS jobs, and Guardrails. It SHALL then publish `ci-result` only on the tested PR commits identified by the bundle's merge history.

Every changed path in a PR SHALL match a `mergeTogether` pattern in `ci/merge-queue.json` before that PR can share a bundle. A rename SHALL count both paths. All other PRs SHALL receive full PR CI and merge directly. Workflow routing, result evaluation and check publication inputs SHALL merge alone. Package and app test configuration MAY share a bundle. Full CI tests the combined tree that main will have after the bundle's last commit lands. Intermediate commits are outside that test run.

#### Scenario: A needed job is cancelled
- **WHEN** a needed job other than an unlisted platform's job is cancelled
- **THEN** `ci-result` fails

#### Scenario: A needed job reports no result
- **WHEN** a needed job other than an unlisted platform's job is missing from the run
- **THEN** `ci-result` fails

#### Scenario: An unlisted platform's job is cancelled
- **WHEN** `macos` is not in `requiredPlatforms` and the `macos` job is cancelled or reports nothing
- **THEN** `ci-result` does not fail on it

#### Scenario: A docs-only PR
- **WHEN** a PR changes only Markdown files and files under `docs/` or `openspec/`
- **THEN** CI still runs, the package and web test jobs skip as `docs-only`, `route` runs the config guard, `checks` runs both config red proofs and the install-guide command test once, and `ci-result` passes and states the reason

#### Scenario: A skip with an unlisted reason
- **WHEN** a needed job skips for a reason not allowed for that job
- **THEN** `ci-result` fails

#### Scenario: Storybook CI is off
- **WHEN** Storybook CI is off, the `storybook` job skips, and every job `ci-result` needs passed
- **THEN** `ci-result` passes without waiting on `storybook`

### Requirement: Main requires the result before a merge
Main SHALL require the `ci-result` check before a PR merges, without requiring the branch to be up to date. No agent identity, including `cairn-loop[bot]`, SHALL bypass the rule.

#### Scenario: A PR with a red result
- **WHEN** a PR's `ci-result` is red or missing
- **THEN** its merge is blocked

### Requirement: Pushes to main run to completion
A push to main SHALL never cancel the CI run of an earlier push to main. A new push to a PR SHALL cancel that PR's superseded run.

#### Scenario: Two pushes to main in a row
- **WHEN** two commits land on main a minute apart
- **THEN** both CI runs finish

### Requirement: Three Linux jobs run a push
While Storybook CI is off, a push SHALL run at most five heavy Linux jobs (`build-test-cli`, `build-test-sidecar`, `build-test-rest`, `web-tests` and `checks`) besides `route` and `ci-result`. The root script tests and the guardrail checks SHALL run in `checks`. `web-tests` SHALL run when the web app package (`@cairn/web`) is affected in full or queue CI, and on every push to main. Real-process journeys SHALL NOT run in PR CI; they run in the nightly, and locally when a lane checks approved cut or journey work.

#### Scenario: A change to a package the journeys drive
- **WHEN** a PR changes only `packages/connector`
- **THEN** `web-tests` is skipped, and no real-process journey runs on the PR

### Requirement: The selector chooses every affected package
The test selector SHALL select every package a change affects, including dependents. A change to config, fixtures, the toolchain, `pnpm-lock.yaml` or `ci.yml`, an unresolved base, or a path it cannot classify SHALL select everything. A test file listed in `ci/nightly-only.json` SHALL NOT run on a PR, and SHALL run in the nightly. An entry MAY name one platform (`win32`); its file then SHALL NOT run on that platform's PRs, SHALL still run on every other platform's PRs, and SHALL run in that platform's nightly at a file concurrency that keeps it under the per-file limit (operator decision, Nov 9, CAI-3802). A PR that changes such a file, or a source file it imports directly from its own package's `src/`, SHALL run it on its listed platform in full CI. A quick PR SHALL defer that test to the bundle. When the regular PR route cannot read its Git diff, it SHALL fail rather than guess which nightly-only tests to run; an ordinary push and a readable empty PR diff select none, and Fast CI skips that selection by name. Queue routing SHALL require a readable, nonempty diff against the merge base on main and SHALL scan that diff for touched nightly-only tests. Each entry SHALL name the short PR check that still covers the file's wiring, and an entry for a failing test SHALL also name the ticket that tracks it. Until CAI-3446 is Done, no flake SHALL be moved there (see `specs/source-cut/spec.md`).

#### Scenario: A shared package changes
- **WHEN** a PR changes a package other packages depend on
- **THEN** every dependent package's tests run

#### Scenario: The base cannot be resolved
- **WHEN** the selector cannot resolve the PR's base
- **THEN** every package's tests run

#### Scenario: A file moved to the nightly
- **WHEN** a PR changes a package holding a file listed in `ci/nightly-only.json`
- **THEN** that file does not run on the PR, and the nightly runs it

#### Scenario: A file moved to one platform's nightly
- **WHEN** a PR changes `packages/cli` and `ci/nightly-only.json` lists one of its files with platform `win32`
- **THEN** the Windows PR job skips that file, the Linux and macOS PR jobs run it, and the Windows nightly runs it in its own step

#### Scenario: A PR touches a nightly-only test
- **WHEN** a PR changes a `win32` nightly-only test, or a source file it imports directly
- **THEN** the Windows PR job runs that test

#### Scenario: The PR diff cannot be read
- **WHEN** the regular PR route cannot read its Git diff
- **THEN** the route fails and names the unreadable diff

### Requirement: ESLint runs once per lint pass
Each lint pass in the `checks` job SHALL run ESLint once: the full pass, or on an ordinary PR each of its two scoped passes. An error-level message from a pass SHALL fail the job, and the warning baseline check SHALL use the full pass's results rather than run ESLint again.

#### Scenario: An error-level violation
- **WHEN** a linted file has an error-level violation
- **THEN** the job fails

#### Scenario: A warning above the baseline
- **WHEN** a run that includes the full type-aware pass (a push to main, the nightly, or a PR that touches the lint config) sees a warning count above `scripts/eslint-baseline.json`
- **THEN** the job fails, and its log shows one ESLint process for the full pass

### Requirement: Ordinary PRs lint what they affect
On an ordinary PR, syntactic rules SHALL run on the changed files, and error-level type-aware rules SHALL run on every affected package and its dependents. The full type-aware pass and the baseline check SHALL run on pushes to main, on the nightly, and on PRs that touch `eslint.config.mjs`, `eslint-rules/**`, a custom rule under `scripts/` or `pnpm-lock.yaml`. A new warning that only the full pass sees SHALL fail the next main run, naming the file and rule. A type-aware rule that only repeats what `tsc` with `tsconfig.strict.json` reports SHALL be deleted.

#### Scenario: A floating promise in an unchanged file
- **WHEN** a dependency change creates a floating promise in an unchanged file of an affected package
- **THEN** the PR's lint fails

#### Scenario: A PR touches the ESLint config
- **WHEN** a PR changes `eslint.config.mjs`
- **THEN** its run includes the full type-aware pass

#### Scenario: A warning only the full pass sees
- **WHEN** an ordinary PR merges with a new warning that only the full type-aware pass reports
- **THEN** the next main run fails and names the file and rule

### Requirement: Lint rule checks run in one process
The check that each lint rule reports on its fixtures SHALL run in one process and assert the exact rule id and severity per fixture. The web-node-import-closure rule SHALL have a rule test with one rejected and one accepted case. The fixture check and the rule tests SHALL run on every PR. The root test run SHALL start no ESLint child process. No red proof SHALL rerun the fixture check once per disabled rule, and none SHALL exist only to show that the web-node-import-closure, Storybook or terminal-paint checks can fail.

#### Scenario: A rule is disabled
- **WHEN** any one checked rule is disabled in a scratch copy of the config
- **THEN** the fixture check fails and names that rule

#### Scenario: The import-closure rule stops reporting
- **WHEN** the web-node-import-closure rule stops reporting its rejected case
- **THEN** its rule test fails

### Requirement: The nightly run covers what PRs skip
A nightly workflow SHALL run once a night against main and on demand. It SHALL skip, with the reason and the identifier of that run, only when the current main commit has already completed a full nightly successfully. A failed, canceled, incomplete or infrastructure-skipped attempt, or a runner probe, SHALL NOT stop a later full attempt on the same commit, and a retry asked for by hand SHALL always run. Otherwise it SHALL run the Windows and macOS package suites, the full type-aware ESLint pass and baseline, the full set of repository guard checks, every test file listed in `ci/nightly-only.json`, the real-process journeys in a Linux journeys job, and the replica install journeys. A failing suite SHALL turn the nightly red. The Windows suite's cache SHALL save on its runner. A hand run SHALL accept a runner label and run one job on that runner that reports its user, HOME and session type.

#### Scenario: Main has not moved
- **WHEN** the nightly starts, main's commit has already completed a full nightly successfully, and the run is not a retry asked for by hand
- **THEN** it skips, states why and names that successful run

#### Scenario: A retry after a failed nightly
- **WHEN** the last nightly on main's current commit failed, was canceled or was an infrastructure skip
- **THEN** the next scheduled or hand-run nightly runs in full

#### Scenario: A Windows test fails
- **WHEN** a Windows package test fails in the nightly
- **THEN** the nightly is red

#### Scenario: A runner probe
- **WHEN** the nightly is run by hand with a runner label
- **THEN** one job runs on that runner and reports its user, HOME and session type

### Requirement: Platform runs follow their paths
A full PR run that touches a platform's paths SHALL run that platform's suite. Its required result SHALL NOT wait on the ordinary Windows or macOS package suites. A quick PR SHALL defer both suites to the bundle, where each selected suite SHALL pass. A macOS pull request run SHALL test the packages the PR changed, those holding a trigger path first, and a change only under `packages/journeys/` SHALL NOT start it. A touched Windows nightly-only test SHALL run in full PR CI or in the bundle for a quick PR. The corresponding `ci-result` SHALL wait on the Windows shard that runs it. The Windows paths SHALL include `packages/host-service/**`, `packages/sidecar/**`, `packages/review-store/**`, `packages/connector/{src,test}/**`, `packages/herdr-client/{src,test}/**`, `packages/cli/src/setup/**`, and files with `windows` in their name under `packages/*/{src,test}`. They SHALL also include `.github/workflows/ci.yml`, `scripts/ci-runner.mts`, `scripts/windows-hide-allowances.json`, `ci/nightly-only.json`, `packages/cli/test/member-legacy-snapshots.test.mts`, and `packages/corpus-core/eval/judge-seats.test.ts`. The macOS paths SHALL include launchd service files and macOS-named files under `packages/*/src`. Both lists SHALL be confirmed from the code when the trigger is built.

#### Scenario: A Windows-path PR
- **WHEN** a PR in full CI touches `packages/host-service/**`
- **THEN** the Windows suite runs on that PR

#### Scenario: Quick CI touches a platform or nightly-only test
- **WHEN** quick PR CI selects a platform suite or touched nightly-only test
- **THEN** the platform jobs wait for the bundle, and the bundle result requires them to pass

#### Scenario: An ordinary PR
- **WHEN** a PR touches no Windows or macOS path
- **THEN** neither platform suite runs on it

### Requirement: Each platform becomes required on its own
`ci/targets.json` SHALL hold `requiredPlatforms`, a list that starts empty. The required `ci-result` SHALL need only `route`, `build-test-cli`, `build-test-sidecar`, `build-test-rest`, `web-tests` and `checks`. When full PR or queue routing lists touched nightly-only tests, `ci-result` SHALL also wait for the `windows (1)` job's Install, build and "Test touched nightly-only files" steps and pass only if each succeeded; a skipped, cancelled or failed step, a missing step, or a missing job then fails it, and the other Windows shards do not affect it. A separate `platform-result` SHALL need `route`, `windows` and `macos` and enforce the platform list. For a platform in the list, a PR touching its paths SHALL pass that platform's job, and a PR not touching them SHALL skip it as `platform-not-touched`. For a platform not in the list, its job SHALL show red when its suite fails and SHALL never block the result. CAI-3346 and CAI-3347 SHALL add each platform to the list and make `platform-result` required in separate PRs citing seven green nightlies in a row for that platform, from the CI timing comments; like every edit to `ci/targets.json`, that PR SHALL carry the operator's exception label. A test moved to `ci/nightly-only.json` still runs in the nightly, and its failure still turns that platform's nightly red, so moving a test never adds a green night to a streak. How a skipped nightly counts toward the streak is open (see the design's open questions).

#### Scenario: A Windows-path PR before Windows is required
- **WHEN** a PR touches a Windows path but no nightly-only test, `windows` is not in `requiredPlatforms`, and the Windows suite is queued, running or failed
- **THEN** `ci-result` can finish after Linux checks, and a failed Windows suite still shows red

#### Scenario: A PR touching a nightly-only test
- **WHEN** a full PR run changes a nightly-only test or a source file it imports directly, and one of those three `windows (1)` steps is skipped, fails or succeeds, while another Windows shard may fail
- **THEN** `ci-result` waits for those steps and passes only when all three succeed, whatever the other shards did

#### Scenario: A Windows-path PR after Windows is required
- **WHEN** a PR touches a Windows path, `windows` is in `requiredPlatforms`, and the Windows suite fails
- **THEN** `platform-result` fails and its required check blocks the PR

#### Scenario: A PR outside the platform's paths
- **WHEN** a PR touches no Windows path
- **THEN** the Windows job skips as `platform-not-touched` and `platform-result` accepts that skip

#### Scenario: Only one platform is required
- **WHEN** `windows` is in `requiredPlatforms` and `macos` is not
- **THEN** a failing macOS suite on a macOS-path PR does not fail `platform-result` or delay `ci-result`

### Requirement: Every failing platform test gets an outcome
Each test that fails in the first Windows and macOS nightlies SHALL get one recorded outcome. A product defect SHALL be named by a ticket in the Web V1 project, and the test SHALL move to `ci/nightly-only.json` with that ticket until the fix lands; the product fix needs its own approval under the V1 freeze in `specs/source-cut/spec.md` and is not part of this work. A test defect SHALL be fixed in place when the fix is a few lines, and otherwise moved to `ci/nightly-only.json` with a ticket. A test invalid under the validity procedure SHALL be deleted, naming the step that decides it and giving step 8's evidence. A failing test SHALL be presumed correct, and calling one a test defect SHALL name the mistaken requirement. This CI pipeline work waits for CAI-3446; validity-based deletions also wait for the missing journeys to merge and run nightly.

#### Scenario: A failure caused by a product defect
- **WHEN** a Windows test fails in the first nightly because of a product defect
- **THEN** a Web V1 ticket names the defect, the test moves to `ci/nightly-only.json` with that ticket, and the product code is not changed in this work

#### Scenario: Every failure is accounted for
- **WHEN** the outcomes are recorded
- **THEN** their count matches the cited nightlies' failure count

### Requirement: Install tests run only on the test machines
No install, uninstall or feature test of the product SHALL run on `mac-cairn` or the live Windows runner, which sit on live machines. Install journeys SHALL run only on the runners of the macOS test machine and the Windows test machine, and only from the nightly.

#### Scenario: The macOS package suite
- **WHEN** the nightly runs on `mac-cairn`
- **THEN** it runs package suites and no install

### Requirement: Timing is published after each nightly run
Each nightly that runs SHALL publish push-to-green p50 and p90 for the last 30 PR runs and 20 main runs, queue included, in the run's summary. The headline numbers SHALL come from successful runs, with failed and cancelled runs reported beside them as counts and medians. The summary SHALL give each platform's streak of green nightlies; whether a skipped night publishes timing or changes a streak is open (see the design's open questions). A run that produces no rows SHALL fail the nightly. This existing report SHALL supply the timing trend for the built-in test timeouts. No weekly timing-data PR, committed file-duration inputs or bot exemption SHALL be required.

#### Scenario: The timing source is empty
- **WHEN** the Actions API returns no runs
- **THEN** the timing step exits non-zero and the nightly is red

#### Scenario: A fast failure
- **WHEN** a run fails in two minutes
- **THEN** it is counted beside the headline p90, not in it

### Requirement: Build outputs are shared across the Linux runners
`build` and `typecheck` outputs SHALL be shared across the three self-hosted Linux runners, so an unchanged package is not rebuilt per job. Test results SHALL NOT be cached. A run on Ubicloud overflow SHALL work without the shared cache.

#### Scenario: The same commit runs twice
- **WHEN** a second run of the same commit starts
- **THEN** its log shows cache hits for build and typecheck

#### Scenario: One package changes
- **WHEN** a commit changes one file in one package
- **THEN** build and typecheck miss the cache for that package and its dependents, and hit for the rest

### Requirement: Config and install guide checks share the main workflow
The separate Config guard and Install guide workflows SHALL be removed. On every eligible non-draft PR and main push, `route` SHALL run `pnpm config:guard` exactly once, before any other job starts, and `checks` SHALL run the config fixture red proof and `node scripts/check-retired-key-guard.mts --prove-red`. The install-guide command test SHALL run through the root script tests on ordinary runs and directly on docs-only PRs. A failure in any of these checks SHALL fail `ci-result`. The PowerShell choke point workflow SHALL remain separate.

#### Scenario: A docs-only PR contains a broken install command
- **WHEN** a docs-only PR adds an invalid install-guide command
- **THEN** the command test fails in `checks` and `ci-result` fails
