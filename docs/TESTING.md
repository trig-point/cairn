# How Cairn tests itself

Read this to see which checks a pull request starts, what a failing check ran, or why a test only fails at night. Everything here comes from the workflow files and scripts on main; when this page and the code disagree, the code wins and this page needs a fix in the same PR.

## The short version

- A pull request gets no CI until it is marked ready for review. A draft shows a failing `ci-result` that says so.
- On a ready PR, a `route` job reads the changed paths and decides which of the Linux jobs run. Docs-only changes skip almost everything. The same job then runs the quick checks (config guard, dependency rules, unused code); if one fails, no other job starts.
- Quick PR checks leave the full Linux, web, Storybook and platform suites for the bundle. This includes touched nightly-only tests on Windows.
- The `Guardrails` workflow runs beside CI and checks the PR itself: workflow layout, the `Tests:` lines in the PR body, and sibling test files.
- Slow and real-process tests run in `.github/workflows/nightly.yml`. Install checks on clean machines run in separate scheduled workflows.
- Every workflow runs on GitHub-hosted runners. `scripts/ci-runner-workflows.test.mts` fails if any workflow uses a self-hosted runner or a `runs-on` expression, or triggers on `pull_request_target` or `issue_comment`.

CI uses Node 22.23.4 and pnpm 11.2.2.

## The layers

| Layer | Where it runs | When it starts | What it covers |
|---|---|---|---|
| `ci.yml`, Linux jobs | GitHub-hosted `ubuntu-latest` | Every ready PR and Mergify bundle; main at most every two hours, when it has moved, and by hand (all packages) | Package tests and typecheck, web tests, story tests, lint and repository checks; changed-line coverage runs on PRs only |
| `ci.yml`, `windows` and `macos` | GitHub-hosted `windows-latest` and `macos-latest` | Ready PRs in full CI and queue bundles that touch platform paths (see the trigger map) | Package tests on the native OS; typecheck on macOS only |
| `ci-result` and `platform-result` | `ubuntu-latest` | Ready PRs, main and queue runs. Draft PRs get a failing `ci-result` | Linux and platform results. Quick PR CI reports as `ci-result-quick` |
| `queue-result` | `ubuntu-latest` | Bundle pushes only | The full bundle verdict and publication to the tested PR heads |
| `main-ci-schedule.yml` | `ubuntu-latest` | Every push to main, and a timer once an hour | Starts `ci.yml` on main when its newest commit has no run yet and none started on main in the last two hours; canceled runs don't count |
| `guardrails.yml` | `ubuntu-latest` | Every ready PR and push to main or a queue branch; also when the PR body or labels change | Rules about the PR and about CI itself |
| `install-route-guard.yml`, `openspec.yml`, `powershell-choke-point.yml` | `ubuntu-latest` | Install route guard: lints the hosted install, build and guard workflows on PRs that touch them or `ci/install-route-jobs.*`, and daily. OpenSpec: PRs that touch `openspec/`. PowerShell choke point: every PR and push to main | Narrow checks on their own files |
| `nightly.yml` | Linux, Windows, macOS | Daily, or by hand | The slow suites below |
| `install-hosted.yml` | Hosted runners | Daily, or by hand | Installing a published build on clean machines |

Repository settings also control which jobs run. `STORYBOOK_CI=off` skips the `storybook` job. `CI_PILOT=on` runs `fast-ci.yml` beside CI and drops the `checks` job from PRs; `ci-result` then waits up to 40 minutes for the Fast CI run on the same head commit to pass.

### Time ceilings

`ci/targets.json` holds each job's PR target in minutes and a setup allowance. Each test step gets `timeout-minutes` equal to target minus setup, and `scripts/guardrails/ci-layout.mts` fails the PR if a step does not match.

| Job | PR target | Setup allowance | Test step limit |
|---|---|---|---|
| `build-test-cli`, `build-test-sidecar`, `build-test-rest` | 10 | 2 | 8 |
| `web-tests`, `storybook`, `checks` | 10 | 2 | 8 |
| `macos` | 10 | 2 | 8 |
| `quick-tests` | 15 | 5 | 10 |
| `queue-result` | 5 | 0 | job limit 5 |
| `windows` | 14 | 2 | 12 |
| `coverage` | 5 | 1 | job limit 5 |
| `test-results` | 5 | 2 | job limit 5 |
| `route`, `ci-result`, `platform-result` | 10 | 0 | none (not test steps) |

Two more limits come from the same file. Node's test runner and Vitest both take their test timeout, `testTimeoutMs` (150 seconds), from that file. A web test or a PR journey never waits on anything longer than `hangCeilingMs` (120 seconds); web tests read it from `ci/targets.json`, and the journeys hardcode 120 seconds. The nightly Playwright journeys set no test timeout. The test step in the Windows job also gives each package its own ceiling (11 minutes) so one hung package costs one row in the results table, not the whole job. macOS uses 7 minutes per package.

### What the result jobs wait for

The `ci-result` job needs `route`, the three `build-test-*` jobs, `web-tests`, `checks` and `quick-tests`. Full CI skips `quick-tests` and accepts affected-suite skips for `docs-only` or `not-affected`. With the Fast CI pilot on, `checks` can skip after Fast CI passes. If a full run touches a nightly-only file, `ci-result` waits up to 155 minutes for the first Windows shard's install, build and touched-test steps.

`platform-result` needs `route`, `windows` and `macos`. It fails when `route` failed, and when a platform listed in `requiredPlatforms` in `ci/targets.json` did not pass or skip for `platform-not-touched`. That list is empty today, so `platform-result` currently checks only `route`. A failed `windows` or `macos` job still shows as its own red check.

When a run is canceled, both result jobs end with it. A canceled `ci-result` still blocks the merge.

`queue-result` requires `ci-result` and both platform suites. A platform can skip when its paths were untouched. The job waits for Guardrails on the bundle before publishing the `ci-result` commit status on its tested PR heads.

`coverage` runs on full PR checks after the three `build-test-*` jobs, reads their LCOV reports and writes changed-line coverage to the job summary. It fails when a package's coverage report is missing, ambiguous or unreadable, or a changed source file has no owning package; low coverage does not fail it. When the tests passed but a cut-off V8 coverage file kept Node from reporting, the job stays green, and both this job and the `build-test-*` summary say the package's coverage was not measured. `ci/coverage.json` names a 70 percent floor that nothing enforces yet.

### Merge queue

A ready pull request gets the quick checks when the repository variable `MERGE_QUEUE` is exactly `on` and `quickPullRequests` in `ci/merge-queue.json` is `true`. Full CI runs when either setting is off, missing or unreadable, when the optional `quickImportedTests` setting is not a boolean, or when any changed path falls outside the `mergeTogether` patterns in `ci/merge-queue.json`.

Quick CI runs the repository checks, typechecks affected packages and runs changed or new package tests it can launch on Linux. When `quickImportedTests` in `ci/merge-queue.json` is `true` (currently off, `false`; missing also means off), `route` scans only packages with a changed source file and adds same-package tests outside `ci/nightly-only.json` that value-import a changed source file directly or transitively (`import type` does not count). Touched tests always run first and are never deferred; added tests start only while time remains in the `quick-tests` step limit from `ci/targets.json` (which includes build and typecheck), with added web tests split into groups so the time check runs between them. Any started test that fails or hangs fails quick CI; only tests that never started are left for the bundle and listed with their reason after the run and in the job summary. The bundle runs the affected Linux and web suites, Storybook when enabled, and the eligible Windows and macOS suites. Quick CI lists deferred tests, including touched nightly-only files. Keep `CI_PILOT` off when quick checks are enabled.

Queue a PR with Mergify's queue command after `guardrails` and either `ci-result` or `ci-result-quick` pass. A PR can share a bundle only when every changed path matches a `mergeTogether` pattern. Renames count both paths. Merge eligible PRs through the queue. A direct merge cancels the running bundle tests and starts them again. Every other PR needs full CI and a direct merge. Mergify groups up to three PRs, waits up to five minutes for a bundle, and checks one bundle at a time. CI compares the whole bundle with its merge base on `main`, including the changes from its first PR. A replacement bundle cancels the previous CI run. Mergify requires `queue-result`, `ci-result` and `guardrails` on the bundle. The queue publishes the `ci-result` commit status on each tested PR head. Mergify merges queued pull requests as `mhaslinsky`, and GitHub requires `ci-result` on the PR head.

When a PR predates a guard or workflow change, merge `main` into it before queueing. Otherwise `guardrails` can fail the next time a label is applied, including a label set by the queue.

Run a bundle with quick PR checks still off before activating them. Set `MERGE_QUEUE` to `off` to restore full CI for new PR runs. Run full CI before directly merging a head with only `ci-result-quick`. If a bundle is canceled while publishing, some PR heads can keep a green or pending `ci-result` commit status. Full CI writes an Actions check run, so the commit status remains. A later queue publication replaces it on the same commit. A new commit starts with its own status.

### Guardrails

`guardrails.yml` runs `scripts/run-guardrails.mts`, which runs every script in `scripts/guardrails/`. It checks out the default branch's copy of those scripts, so a PR cannot edit the rules it is judged by. The CI and PR checks include these guards.

- `ci-layout.mts` checks the shape of the workflows: the job list in `ci.yml`, main and queue triggers, result job dependencies and cancellation groups, that the quick checks run once, in `route`, and every other job stays off when `route` is red, that test steps match `ci/targets.json`, that the Windows shards are exactly 1 to N, that label events never rerun heavy CI, and that each nightly Windows leg keeps its time limit (checked on a PR only when it changes `nightly.yml`, and on every push to main).
- `mergify-config.mts` checks the queue command restriction, the single active bundle and the checks required on PRs and bundles.
- `keel-log.mts` checks that a PR records changes to the work plan.
- `pr-metadata.mts` checks the PR title format and a matching Linear issue link in the body.
- `pr-tests-lines.mts` requires a `Tests:` list in the PR body. Each test case the PR adds needs one line with six fields separated by semicolons: the case title; the behaviour; the defect class; the closest existing test (or `none` with a reason); why that test falls short; and the change that turned it red.
- `sibling-tests.mts` stops a module from growing more test files than it had (`name.test.mts` next to `name-controls.test.mts`). When a PR merges or removes sibling files, each case they held must appear in the kept file or be listed under `Validity outcomes:` in the PR body.

### Journeys

`packages/journeys` holds black-box tests. A journey starts real Cairn processes (sidecar, connector, a stand-in agent program) and drives them the way a person would, usually through Chromium with Playwright. There are two sets:

- In full CI on a PR or bundle, `web-tests` shard 3 runs `pnpm --filter @cairn/journeys test:pr`. It runs the install driver, hosted-install and macOS-adopt unit tests, the gateway supervisor tests, and the browser journeys in `test/pr.test.mts`, which use mocked networking and fail if they start a forbidden process.
- At night, the `journeys` job runs the real-process set: the harness unit tests, every journey tagged `@smoke`, every journey tagged `@regression`, and the gateway journey. A manual run can pick one tag.

## What a change triggers

### How `route` chooses packages

`scripts/ci-package-selection.mts` reads the PR's changed paths (`git diff HEAD^1 HEAD` on the merge commit) and applies these rules in order.

1. A run on main or a PR with an empty diff selects every package (the `full` mode). An unreadable PR diff or a bundle without a readable, nonempty diff fails `route`.
2. Markdown files outside `packages/` and `apps/`, whose path has no segment containing `fixtures`, do not count as code. If nothing else changed, the PR is docs-only and selects no package.
3. `scripts/lane-allowlist.json` is skipped as if it had not changed (`IGNORED_ROOT_DATA_FILES`).
4. Any one of these selects every package:
   - a path outside `packages/*` and `apps/*` (`scripts/`, `ci/`, `.github/`, `openspec/`, `site/`, `eslint-rules/`, `test-support/` or a root file);
   - a path containing `fixture`;
   - a path segment containing `config`, `tsconfig` or `toolchain`;
   - any `package.json`.
5. Otherwise each changed path selects its owning package (`packages/<name>` or `apps/web`), then every package that depends on a selected one, directly or through others (dependencies, dev, optional and peer).

### Quick checks in `route`

After the selection, `route` installs the packages and runs five checks. Together they take about a minute, and each runs even if an earlier one fails, so one run shows every finding.

| Step | Command | On a docs-only PR |
| --- | --- | --- |
| Config guard | `pnpm config:guard` | Runs |
| Dependency-cruiser shrink-only baseline | `pnpm depcruise:baseline` | Skipped |
| Knip shrink-only baseline | `pnpm knip:baseline` | Skipped |
| Cross-package source-import fence | `pnpm depcruise:cross-package` | Skipped |
| Source list tests | `pnpm check:source-lists` | Skipped |

`pnpm check:source-lists` runs the source-only list tests from `scripts/source-list-tests.mts` once on Linux, and PR package and platform jobs leave them out (local and nightly runs keep them). If a test fails, `route` fails and no test job starts.

Nothing is built in `route`. `tsconfig.depcruise.json` maps every package name to its source file, so a package that exports a new name adds it there; `scripts/depcruise-report.test.mts` fails when one is missing.

A red quick check is named in `ci-result`, with the note that no test job started. A quick check that did not run also fails `ci-result`, unless the PR is docs-only and the step is allowed to skip. `ci-result` reads the source list tests outcome separately and accepts a skipped outcome only on docs-only changes.

### Which paths start which jobs

| Job | Starts when | Skipped when |
|---|---|---|
| `route` | A PR is ready, main runs CI, or a bundle is pushed | The PR is a draft |
| `quick-tests` | A ready PR uses quick CI | Full PR CI or a bundle |
| `build-test-cli` | `@cairn/cli` is selected. It runs as two legs on separate runners: the `test` leg, in two shards on two runners, runs the CLI tests and checks their coverage reports, and the `typecheck` leg typechecks `@cairn/cli` | It is not selected |
| `build-test-sidecar` | `@cairn/sidecar` is selected. Its tests run in two shards on separate runners, and a separate leg typechecks `@cairn/sidecar` | It is not selected |
| `build-test-rest` | Any package is selected. It runs as two legs on separate runners, each of which builds the whole workspace. The `test` leg, in two shards on two runners, runs package tests for selected packages other than `cli`, `sidecar`, `web` and `journeys`, and checks their coverage reports. The `typecheck` leg typechecks every package in this job's selection (`cli` and `sidecar` are typechecked by their own jobs), checks that generated contract files have not drifted, checks the static web build, and runs the web boundary red proofs | Nothing is selected (docs-only, or only `scripts/lane-allowlist.json` changed) |
| `web-tests` | `@cairn/web` is selected (so any change to `apps/web`, or to a package it depends on, such as `contract`), or any path starts with `packages/journeys/`. It runs in four shards on four runners | Neither is true |
| `storybook` | Every ready PR; it builds Storybook's module graph and runs only the story tests that the changed files reach. Stylesheets, assets, config and package files run every story test | `STORYBOOK_CI` is `off` |
| `checks` | Every ready PR | `CI_PILOT` is `on` (Fast CI runs these instead). On a docs-only PR it runs only the red proofs of the config guards, the install guide command test and the secret scan |
| `coverage` | A ready PR in full CI whose `route` passed | The PR is a draft or uses quick CI |
| `test-results` | Route passes on a ready same-repository PR or a run on main, started by hand or by the schedule | Drafts, forks, queue bundles, manual runs off main, or a route that did not pass |
| `windows` | Full CI touches a Windows path or a listed nightly-only test | Quick CI or no Windows path is touched |
| `macos` | Full CI touches a macOS path. It runs in six shards even with quick CI off | Quick CI or no macOS path is touched |

The `checks` job runs the red proofs of the config guards, ESLint, a committed-secret scan, strict TypeScript and the root script tests (`pnpm test:scripts`, which runs `scripts/**/*.test.mts`). ESLint covers only the changed files and their package, except when a change touches `eslint.config.mjs`, `eslint-rules/`, the lockfile, a `tsconfig`, a `package.json`, anything under `scripts/`, `ci/` or `.github/workflows/` (other than `scripts/lane-allowlist.json`), or any change that makes `route` select every package, in which case it lints the whole repository.

### Paths that start the Windows job

Any one of these paths starts it:

- anything under `packages/host-service/`, `packages/sidecar/` or `packages/review-store/`;
- anything under `src/` or `test/` in `packages/cli/`, `packages/connector/`, `packages/herdr-client/`, `packages/knowledge-model/`, `packages/mcp/` or `packages/movement/`;
- a file whose name contains `windows`, at any depth under `src/` or `test/` of a package in `packages/`;
- `.github/workflows/ci.yml`, `scripts/ci-runner.mts`, `scripts/run-package-tests.mts`, `scripts/test-process-guard.mts`, `test-support/home-variables.mts`, `scripts/windows-hide-allowances.json`, `ci/nightly-only.json`, `packages/cli/test/member-legacy-snapshots.test.mts` or `packages/corpus-core/eval/judge-seats.test.ts`;
- a listed nightly-only test, or a source file it imports (see below).

The job runs seven shards. Each plans its packages with `turbo --affected`, unless the change includes `ci.yml` or `ci/nightly-only.json`, or has no comparison base. Those runs test the full workspace. Each node:test and Vitest file runs in one shard; a shard with none of a suite's files passes and prints `CAIRN_TEST_SHARD_EMPTY`. Shard 1 also runs any touched nightly-only tests. The Windows PR job runs no typecheck.

### Paths that start the macOS job

Any one of these paths starts it:

- `.github/workflows/ci.yml`;
- a file whose name contains `macos`, `darwin` or `launchd`, at any depth under `src/` or `test/` of a package in `packages/` other than `journeys`;
- any file under `packages/host-service/src/` or `packages/host-service/test/`;
- `packages/cli/src/install-host.ts`, `host-install-*.ts`, `host-state-snapshot.ts`, `host-gateway-add-check.ts` or `install-release-link.ts` in the same directory;
- `packages/cli/test/install-host.test.mts`, `install-host-*.mts`, `host-install-*.mts`, `host-state-snapshot.test.mts`, `host-release-application.test.mts` or `host-admission-completion.test.mts` in the same directory, except `install-host-windows.test.mts` and `install-host-admission-windows.test.mts`;
- any `.plist` file under `packages/`, except under `packages/journeys/`;
- `packages/critic-harness/test/seat-launcher.test.mts`;
- `packages/critic-harness/test/judge-subscription-seat.test.mts`;
- `packages/cli/test/corpus-launch-mux.test.mts`.

The macOS job divides each package's test files across six shards. Only the first shard typechecks every package. The job tests only the packages the PR changed (`web` and `journeys` never), starting with those holding a path from the list above, and does not add their dependents. It fetches the comparison base to read the changed files. A bundle without a comparison base fails routing. When no changed package has a test task, the test step passes with a warning that no tests ran.

### Docs-only and ignored paths

| Change | Result |
|---|---|
| Only markdown outside `packages/` and `apps/` | `build-test-*` and `web-tests` skip with `docs-only`; `windows` and `macos` skip with `platform-not-touched`. `route` runs the config guard; `checks` runs the guards' red proofs, the install guide command test and the secret scan. Guardrails and the PowerShell choke point still run. Coverage runs in full PR CI. Storybook runs in full CI when enabled |
| Only `scripts/lane-allowlist.json` | Every `build-test-*` job and `web-tests` skip with `not-affected`. `checks` still runs |
| Markdown under `packages/` or `apps/` | Counts as code: it selects the owning package and its dependents |

## Pull request versus nightly

| | Full PR or bundle CI | Nightly only |
|---|---|---|
| Linux package tests | Affected packages and their dependents; all packages on main's run | Nothing extra |
| Windows package tests | Affected packages in seven shards, only when a Windows path is touched, 12 minute step | Every package except `web` and `journeys`, listed nightly-only files included, in twelve parallel legs with a 15 minute job limit and a 12 minute test step each; one leg also runs the gateway supervisor tests |
| macOS package tests | Changed packages only, when a macOS path is touched, 7 minutes per package in an 8 minute step | Every package, 10 minutes per package; `@cairn/cli` runs in two parts, one after the other, with 10 minutes each, and is red when a test file finished in no part or in both |
| Journeys | Mocked-networking browser journeys and the install driver, supervisor, hosted-install and macOS-adopt unit tests | Real-process `@smoke`, `@regression` and gateway journeys |
| Repository checks | Config guard, dependency and unused-code baselines (in `route`), ESLint on changed files, strict TypeScript, secret scan, root script tests | Full type-aware ESLint, config guard, dependency and unused-code baselines, strict TypeScript, test reference scan, repository guardrails (the `guard-checks` job, which does not fail the run) |
| Architecture model | Not run | `node apps/web/test/support/check-architecture-model.mts apps/web/src/features/architecture/cairn-architecture.json`, in the `checks` job |
| Installs | Not run | The hosted install check, and the replica installs in `trig-point/cairn-install-ops` |

Nightly starts with a `select` job. A scheduled or manual run is skipped when the last completed Nightly run on that branch passed on the same commit, so an idle main is not retested. `nightly-result` fails if `windows`, `macos`, `checks` or `journeys` did not pass. Run it by hand with `windows-only` to run only the Windows legs, or with `journey-tag` set to `smoke` or `regression`.

The nightly Windows tests run in the `windows-legs` matrix, listed as `windows (<leg>)`: six shards of `@cairn/cli` (two test files at a time), two each of `@cairn/sidecar` and `@cairn/connector`, one for `@cairn/corpus-core` with `@cairn/review-store`, and `rest`. `rest` is defined by exclusion, so a new package runs there. `@cairn/web` and `@cairn/journeys` run in no leg, and nightly Windows runs no typecheck. The `windows` job runs no tests: it fails unless every leg passed, and it is the job the release deploy gate and the timing report read.

The `timing-comment` job summarizes the slowest leg and the 10 slowest files. It does not run on a `windows-only` dispatch, the 150 second limit is per test for Vitest files, and Linux times cover node:test files only.

### `ci/nightly-only.json`

This is the list of test files that the Windows PR job skips because they are slow there. Each entry has a `file`, a `prCheck` (the Linux job that still runs it on a PR), a `ticket` and `platform: "win32"`. All entries are `packages/*/test/*.test.mts` files.

The list only shrinks. `scripts/ci-nightly-selection.test.mts` records the files on it and fails on any difference, so an added or swapped entry is refused. To remove an entry, delete it from `ci/nightly-only.json` and from that recorded list in the same PR. A file taken off the list runs in the Windows job like any other. When it fails there, the `windows` check goes red, but `ci-result` does not: it waits only for touched files still on the list. `platform-result` does not fail either while `requiredPlatforms` is empty.

What the list changes depends on the platform:

- Full Linux and macOS suites run these files like ordinary tests. Quick CI leaves them for the bundle.
- On the Windows PR job, `CAIRN_TEST_SELECTION=pr` removes them from each package's run.
- In the nightly Windows legs, each file runs with the rest of its package, at the concurrency of its leg.

Full CI on a pull request or bundle pulls them into Windows when it changes a listed file, or a source file in the same package's `src/` that the test imports by a relative path. Imports through a package name or a support file do not count. The `route` job finds these with TypeScript's import scanner and publishes them as `nightly_touched`. The Windows job then runs them in shard 1 under a 44 minute budget, and `ci-result` waits for that shard's Install, build and touched-test steps.

### Install checks

`install-hosted.yml` runs daily and by hand. It picks the newest published build and installs it on a fresh GitHub-hosted macOS machine and a fresh GitHub-hosted Windows machine, with no secrets. The macOS run fetches the published bootstrap and runtime, installs with the public installer, sets up, checks local health, uninstalls and checks that nothing is left. The Windows runner is elevated, so it runs only the fetch and a check that the installer refuses an elevated session; the other stages are reported as not tested. A last job writes one line per stage.

The private repository `trig-point/cairn-install-ops` runs the replica installs: a Windows machine with a Hyper-V guest and a Mac with a guest virtual machine. Each installs the published build into a clean guest, sets up, checks the result and uninstalls.

## What each package tests

Package tests run through `scripts/run-package-tests.mts` (node:test with a per-test timeout and a process guard) unless noted. `build-test-cli`, `build-test-sidecar` and `build-test-rest` run typechecks in their own legs; the macOS jobs run it as their own step first. The Windows PR job and the Windows nightly have no typecheck.

On Windows the process guard counts the `powershell.exe` processes each test file starts. A file may start one. In `scripts/`, `apps/web` and `packages/journeys`, which no Windows CI job runs as a suite, only files with an entry are judged. Cases outside `withSharedPowerShell` already share one PowerShell session for the whole process, and each `withSharedPowerShell` call starts another. Put every case of a file inside one call, or use no call at all. A file that needs more has an entry with its exact count and a reason in `scripts/powershell-start-allowances.json`. More starts than allowed fails the file and lists each start with its time, test case and callers, and fewer prints a line asking you to lower or remove the entry. It does not see starts made by a child Node process or any other child, by a shell command string that names PowerShell, or by an eval-string worker, it does not count a synchronous start that ran out of its own time limit, and it does not run in Vitest or Playwright.

| Package | Where the tests are | What they cover |
|---|---|---|
| `apps/web` | `apps/web/test`, plus stories under `apps/web/src` | The browser app: chat, the fleet rail and agent states, the session lease, answers, the architecture page and its model check. Many tests drive a real Chromium against a Vite server. Story tests visit Storybook stories. The `web-tests` job runs everything except story tests; `storybook` runs those |
| `packages/contract` | `test/` | Wire messages and the config schema: encode and decode, refusals, and the generated files that `pnpm contract:drift` compares |
| `packages/sidecar` | `test/` | The host server: connector uplink, spawn and kill, prompts and input, the session lease, the feed, tracked work, corpus writes, the model gateway |
| `packages/connector` | `test/` | The per-machine process: agent identity and launch (Claude and Codex trust, profiles, sessions), the action executor, corpus inbox and publication |
| `packages/cli` | `test/` | The `cairn` command: `setup`, `install`, `uninstall`, `admit`, member handling, `backup`, `corpus`, `lane`, the gateways, and Windows paths |
| `packages/host-service` | `test/` | Operating system services: Windows tasks and helpers (the most files), launchd, systemd, secure files, the service plane |
| `packages/corpus-core` | `src/`, `eval/` | The corpus engine: writes, inbox, search, embeddings, redaction. Runs Vitest on `src/`, Vitest on `eval/` (search quality), then node:test on `src/**/*.test.mts` |
| `packages/core` | `src/` | Vitest tests for corpus document helpers: topics, slugs, wikilinks, frontmatter, BM25 ranking |
| `packages/mcp` | `test/`, `src/`, `build/` | The MCP server: forwarding reads and writes to the host, read roots, relay recovery, bundle identity. Runs a tools-list smoke script, Vitest, then node:test |
| `packages/model-relay` | `test/` | The model gateway relay: pairing, credentials, health, byte handling, redaction |
| `packages/herdr-client` | `test/` | The Herdr daemon client: socket client, reconnect backoff, pane geometry, directory listing |
| `packages/notify` | `test/` | The optional webhook router: delivery, rules, store, worker, startup |
| `packages/movement` | `test/` | `cairn-move`: the cross-process claim lock, path rewriting |
| `packages/critic-harness` | `test/` | The review panel harness: seat launch and admission, judge rounds and evidence, calibration, Windows job launchers |
| `packages/review-store` | `test/` | Review history, judge rounds, the scorecard and its writer |
| `packages/readiness` | `test/` | Review record packets: encode, decode, and that a record binds the exact reviewed head |
| `packages/fleet-settings` | `test/` | Settings templates: merge, parse, and the pinned-value record |
| `packages/knowledge-model` | `test/` | Topic and term identity, observations and their store |
| `packages/agent-environment` | `test/` | Reporting missing agent programs, their resolved paths, and pinned Node versions |
| `packages/chat-view` | `test/` | The Chat View package: what the code block's copy button copies |
| `packages/journeys` | `test/` | The black-box journeys described above, plus unit tests for the harness and the install drivers |
| `scripts/` | `scripts/**/*.test.mts` | The CI scripts and workflows themselves: package selection, nightly selection, `ci-result`, runner rules, guardrails, config guards. Run by `pnpm test:scripts` in `checks` |

## Run it yourself

| To run | Command |
|---|---|
| Every package's tests | `pnpm test` (`turbo run test`, two at a time) |
| One package | `pnpm --filter @cairn/sidecar test` |
| Typecheck | `pnpm typecheck`, or `pnpm typecheck:strict` |
| Script tests | `pnpm test:scripts` |
| The PR journeys | `pnpm --filter @cairn/journeys test:pr` |
| Lint | `pnpm lint` |

Set `CAIRN_TEST_SELECTION=pr` to skip the files listed in `ci/nightly-only.json` on your platform and the four source-list tests, the way the PR job does. `CAIRN_TEST_SELECTION=nightly` runs them. The real-process journeys refuse to start unless one of the two is set.

Mergify Test Engine is a service outside GitHub. It receives JUnit reports containing test names, file paths, timings, failure text, and output captured from tests. The `test-results` job downloads the available reports from same-repository pull requests and CI runs on main, started by hand or by the schedule, then submits them by platform. Fork pull requests show the job as skipped.

The job reports delivery by platform for the reports it received. A failed **Save test reports** step can leave a shard missing even when the platform upload succeeds. After a rerun, an earlier attempt's report can be sent if the shard did not save a new report. Check the shard's save step for that failure. If the upload job detects a delivery failure, it warns on pull requests or fails its own job on main. Test and merge-queue results are independent of delivery.
