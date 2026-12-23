# AGENTS.md

Project instructions for agents working in **trig-point/cairn**, the official Cairn repository. Global rules (`~/.claude/AGENTS.md`) still apply; the items below are repo-specific.

## What this repo is

Read `openspec/changes/cross-machine-control-plane/proposal.md` for V1 scope and schedule; that OpenSpec change is authoritative.

## User docs

User docs say what the reader does and sees. No test history, dates, ticket keys or what has not been verified; that belongs in the PR or AIDB.

## Corpus

Where the corpus lives is set by `openspec/changes/host-local-corpus-and-split-setup/` (operator decision, Nov 11 2026): only in a folder on the host, with no GitHub repository, SSH keys or deploy keys. Other machines read and write over the Cairn connection and show a named status when the host is unreachable. Backup is the user's job. Where the two changes disagree about the corpus, `host-local-corpus-and-split-setup` wins over `cross-machine-control-plane`; the code moves task by task.

## Boundaries

Read `openspec/changes/cross-machine-control-plane/proposal.md`, `openspec/changes/cross-machine-control-plane/specs/web-client-boundary/spec.md`, `openspec/changes/cross-machine-control-plane/specs/user-config-resolution/spec.md`, and `openspec/changes/cross-machine-control-plane/design.md` decision 9 for the V1 boundaries. CI enforces the static web build, web boundary fixtures, and config guard in `.github/workflows/ci.yml`. Any boundary without a CI check is enforced in review; its absence is not license.

## A recurring bug family gets a rewrite

When a third bug with the same cause shows up in one piece of the code, stop patching it: group the bugs, tell the operator, and send a rewrite of that piece back to the lane that wrote it. The operator's words, Nov 9, 2026: "If a family of bugs starts sticking its head up, the PR service needs to send back to the lane that wrote it: 'Hey there's a chronic issue with your implementation. Rewrite it and fix it.'" Do not state a timeline in weeks. CAI-3819.

## Mutation testing cannot see inside an as-const table

Stryker generates no mutants inside a const-asserted object literal, so a file's mutation score says nothing about the tables defined in it. In the CAI-1599 run, `apps/web/src/shared/fleet/liveMapper.ts` scored on 237 mutants, but `FLEET_WIRE_MAPPING` (lines 26 to 57) produced none of them; the file's first mutant sits at line 62. A wrong row in that table survives every run while the file still reports a score.

Every const-asserted lookup table (an object literal typed with `as const` and read by key) must carry an independently written totality test in the same package. That test writes out each expected key-value pair by hand rather than deriving it from the table, then asserts that the table holds exactly those keys and nothing else.

`FLEET_WIRE_MAPPING` is covered this way in `apps/web/test/fleet-live-model.property.test.mts`: `requiredReadings` lists every expected pair independently, two properties check the mapper against that list, and the subtest "the mapping table covers every wire state and local origin, and nothing else" compares the table's own keys with it. A mutation score on the file never stands in for that test. CAI-1611.

## Child processes on Windows start hidden

On Windows, a Node child-process launch opens a visible console window unless `windowsHide: true` is the last option. The `cairn/windows-hide-child-process` ESLint rule enforces this for package source under `packages/*/src` (not its test files), every `.mts` file under `packages/cli/test` and `packages/cli/smoke`, the `.mts` files directly in `scripts/` (not `*.test.mts`, and not subfolders), and `apps/web/test/support/command-launch.mts`. It follows one shape and fails closed on every other: `child_process` is reached only by a named import of its launchers (`import { spawn, execFile } from "node:child_process"`, `import type` is fine) and a launcher is only called directly or passed to a named-import `promisify` (called, or kept in a `const`). Options are an object literal at the call, or a `const` identifier declared with one and left unchanged, with `windowsHide: true` as the last `windowsHide` and no later spread or computed key. Anything else is reported as unanalyzable: a default or namespace import, `require`, `createRequire`, `getBuiltinModule`, `import()`, a re-export, any other string that names the module, and a launcher that is aliased, passed, stored, spread, exported, assigned or reached through `.call` or `.bind`. Source built into a string (a template, `+`, a joined array) is parsed and held to the same rule, and it must be literal around every launch: an interpolated or non-literal part that reaches a callee or the options, stands for a whole statement, or leaves text that does not parse is reported. PowerShell text is checked by pattern only. The rule does not see a module name built at run time. A launch that cannot run on Windows (POSIX or macOS only), an interactive launch that must stay visible, a test that patches the module, or a wrapper that forwards options needs an entry in `scripts/windows-hide-allowances.json` with the exact launch count, a category (`posix-only`, `darwin-only`, `visible-interactive`, `forwards-options`) and a reason that names the function, not a line. A count that no longer matches fails the lint, so a new launch in an allowed file is reviewed too, and a test fails an entry for a file the rule does not lint. CAI-3059.

New PowerShell starts belong in `packages/host-service/src/windows-powershell.ts` and `packages/host-service/src/native-file.ts`; everywhere else each existing start is counted. The `cairn/powershell-choke-point` rule runs only from `scripts/check-powershell-choke-point.mts` (its own CI workflow, no repository config and no inline disables) over non-test source under `packages/*/src` and the `.mts` files directly in `scripts/`. It counts, per file, every static string naming `powershell` or `pwsh` and every use of a guarded binding, and the count must equal the file's entry in `scripts/powershell-choke-point-allowances.json`. A guarded binding is matched by import source and followed through same-file aliases, objects, spreads, `.bind`, containers, later assignments, class fields and same-file parameters, and through the barrel re-exports pinned in the same file. A same-file function declaration, or a `const` holding a function, whose parameter reaches a launch counts at each call; other wrapper shapes, such as an object method or a function returned from another, are not followed yet; a value it cannot follow is an error. Every exported binding that reaches PowerShell is listed as `guarded` (its callers count) or `internal` (it hands callers data only, which the rule must prove). A namespace or default import of such a module, an unpinned re-export, and a `require` or `import()` the rule cannot follow are errors no entry can allow. Only the two shared modules' entries are written by hand; the rest of the file is generated by running the script with `--write`. A `--write` update that only lowers existing counts (no entry added, no count raised, no hand-written entry touched) needs no operator review; any other change to the file needs the operator's review. Checked by review of the file's diff. Two gaps are known: a PowerShell program name built at run time is not seen, and a guarded value passed to a function in another file is counted once where it is passed. CAI-3146.

## A child's stdin needs an error listener

If a child exits before reading its stdin, Node fails the pending write; without an `error` listener on that stdin, the whole process crashes. The `cairn/child-stdin-error-listener` ESLint rule runs on non-test source under `packages/*/src` and the `.mts` files directly in `scripts/`. It reports a `write`, `end` or `pipe` into a child's stdin (`x.stdin`, `x.stdio[0]`, or a variable taken from one) unless the same child has an `error` listener in a block that encloses the write, or anywhere in the class for a `this` field. In the same function, the listener must come before the write. It follows `const local = this.field` and `this.field = local`, but not stdin passed as a parameter. A write whose child is reassigned, or is neither a variable nor a `this` field, is reported as unanalyzable. A reviewed exception takes an `eslint-disable-next-line` comment whose reason says where the listener is attached. CAI-4897.

## Keep caught errors

The `cairn/no-swallowed-error` ESLint rule runs on non-test source under `packages/*/src` and `apps/*/src`, and on the `.mts` files directly in `scripts/`. It rejects three things:

- a `catch` with no binding;
- a rejection handler (the only argument of `.catch`, or the second argument of `.then`) that ignores its parameters and returns nothing or only a literal, such as `() => undefined`, `() => null`, `() => false` or `() => {}`;
- a caught error that is not thrown, returned, kept in a variable or property, or passed to an approved sink.

A throw or return keeps the error only when the thrown or returned value carries it, so a refusal built without it is rejected. A throw or return inside a nested function does not count; a sink call inside one does. Using the error only in a test (an `if`, ternary or `switch` test, a comparison, `instanceof`, `in`, `!`, `typeof`, or the left side of `&&`) does not keep it. A local built from the error counts only when that value reaches one of these exits. The approved sinks are listed in `APPROVED_SINKS` in `eslint-rules/no-swallowed-error.mjs`. A prefix entry such as `log*` matches the name itself or the name followed by a capital, so `logStoreFailure` matches and `logout` does not. `on+` requires the capital (`onError` matches, not a bare `on`). An optional callback sink such as `request.onResult?.(error)` counts even when a caller omits the callback. `preserve-caught-error` runs on the same files, so a new built-in error thrown from a catch carries the caught error as its `cause`.

Known limits:

- `*.push`, `*.set` and assignments keep the error even when nothing reads the target.
- A destructured catch parameter, or a destructured local built from the error, is always reported.
- A handler passed by name, such as `.catch(noop)`, is not checked.
- Counts are per file, so swapping one site for another in the same file passes, and a hand-edited count bypasses `--raise`. `scripts/windows-hide-allowances.json` makes the same trade-off.

Existing violations are counted per file in `scripts/no-swallowed-error-allowances.json`, and any count above or below the entry fails lint. A site under an `eslint-disable-line` or `eslint-disable-next-line` directive for this rule is not counted. `node scripts/no-swallowed-error-allowances.mts --write` regenerates the file, with each reason naming the functions and shapes found. Updates that only lower counts or remove entries need no review. Raising a count or adding an entry needs review, and the generator refuses either unless run with `--raise`. CAI-6265.

## CLI progress

A CLI wait that can pass two seconds shows its step and elapsed time.

## Architecture model

What runs, what holds data and what talks to what: `apps/web/src/features/architecture/cairn-architecture.json`, a checked map. Read it for a question across programs; skip it when you know the file.

A change that adds, removes or renames a program, store or runtime connection, or changes what one does, updates `apps/web/src/features/architecture/cairn-architecture.json` in the same PR, including its description and label text. Before pushing, run `node apps/web/test/support/check-architecture-model.mts apps/web/src/features/architecture/cairn-architecture.json` from the repository root. The check imports `@cairn/contract`, so on a fresh checkout run `pnpm install` and `pnpm turbo run build --filter=@cairn/contract` first. It checks the model's shape and verifies that every code pointer still resolves, not that the text is true, so read each changed box and connection against its code.

## CI runners

Every workflow in this repository runs on GitHub-hosted runners (`ubuntu-latest`, `windows-latest`, `macos-latest`). No workflow uses a self-hosted or Ubicloud runner.

No workflow may run on a `self-hosted` runner, take its `runs-on` label from a variable, input or other expression, call a workflow outside this repository, or trigger on `pull_request_target` or `issue_comment`. `scripts/ci-runner-workflows.test.mts` enforces this security lock across every file in `.github/workflows/`.

In `.github/workflows/ci.yml`, `route` selects affected packages and platforms on `ubuntu-latest`, and `build-test-cli`, `build-test-sidecar`, `build-test-rest`, `web-tests`, `storybook`, `checks`, `coverage`, `ci-result`, and `platform-result` run on `ubuntu-latest`. Native PR suites run on `windows-latest` and `macos-latest` whenever platform paths are touched. PR Windows concurrency groups are separate per PR. The required `ci-result` job waits only for Linux checks (plus Windows when nightly-only tests are touched). The separate `platform-result` job waits for Windows and macOS and enforces the list in `ci/targets.json`. Windows test failures fail the job and appear in the job summary's per-package table.

The private repository `trig-point/cairn-install-ops` runs the replica installs on test machines. Its workflows check out this repository's public main and run its `ci/` and `packages/journeys/support/` code, so changing or removing one of those files can break them. They also use `scripts/run-package-tests.mts`, `scripts/test-process-guard.mts`, the `install-tools` and `install-drivers` actions in `.github/actions/`, and the connector restart test in `packages/connector/test/bin.test.mts`.

CI timing lives in Grafana Cloud: `.github/workflows/ci-traces.yml` exports every finished workflow run that was not skipped as a trace with one span per job and step (service namespace `trig-point/cairn`, service name the workflow's name). It sends them to the OTLP endpoint in the repository variable `OTLP_TRACES_ENDPOINT` with the `OTLP_HEADERS` secret; the dashboard is "Cairn CI durations" (uid `cairn-ci-durations`) on the Cairn Grafana Cloud stack, its source is `ci/grafana/ci-durations.json`, and traces are kept 14 days.

## Install testing

[`openspec/changes/nightly-install-check`](openspec/changes/nightly-install-check/) governs install testing.

Each platform's required nightly Install check covers machine readiness, installation with the public installer, completed setup, health, product uninstall and the three uninstall checks. Joining a second machine reports its own nightly result.

Browser, agent, reinstall, gateway and journey stages run in the Installed product workflow (in `trig-point/cairn-install-ops`) and never change the Install check. Get operator approval before adding anything to the required path. File nightly failures outside that path for later.

Before starting install-testing work, read CAI-4308's child tickets and their blockers in Linear, then take the next unblocked one.

## Keeping CI fast and the code small

These rules apply now. A named ticket that has not landed adds its automated check after CAI-3446 is Done; until then review enforces the rule, and no lane starts to build a check early. Source cut removes unneeded package code. Test diet builds the missing journeys after the cuts, then applies the full validity procedure across the repo.

Agent tooling lives in `agent-config/codex/cairn-tooling/`. Set `CAIRN_CHECKOUT` to an absolute built Cairn checkout and invoke tools through that directory's `run.mts`; `scripts/lane-allowlist.json` stays in Cairn.

**Lanes work only an approved ticket.** Findings outside its scope become proposed tickets, not work. Every start, resumption and fix-round prompt uses the shared approval through `run.mts lane-ticket-check.mts --ticket <KEY>`. Before merge, `run.mts merge-check.mts --ticket <KEY> --package <path> --path <changed-path>` verifies approval and paths. Checked by the ticket and merge checks and review.

**Existing journeys guard the cuts, package by package.** Before a package's first cut, run the existing merged journeys that reach it. Each cut PR deletes the dead or redundant code and the unit tests that pinned only that code (validity step 0). Each cut PR makes local flips for kept behaviour. Run the same journeys once after the package's last cut, not after every cut, and bisect the package's cuts if that run fails. Tests of behaviour that stays remain through the cuts, including cases a journey covers; step 2 waits for the full validity pass. A package finishes when every approved cut ticket for it, other than a cut moved to a later pass, is Done and its existing journeys passed after the last cut. A cut blocked by a ticket in a later package's pass moves into the latest such pass whose ticket is not Done: it blocks that pass ticket and lands within it, that pass's after-run also runs the journeys that reach the cut's own package, its own pass finishes without it, and it still blocks CAI-3446. No install run is required for a package pass or for the Source cut gate; the end-of-cut install and uninstall run continues in parallel as CAI-3545 (ruling `install-run-not-a-gate`, [source-cut spec](openspec/changes/ci-and-codebase-diet/specs/source-cut/spec.md#requirement-the-reconciled-inventory-closes-the-source-cut-gate)). A pass never waits for a new journey. At most two package passes are open in audit order; a third starts only when the earlier of the two is complete. Each package has a never-dispatched OPS pass ticket blocking CAI-3446; package N cut tickets wait on package N-2's pass ticket. Every deletion carries step 8's evidence below. Checked by review.

**Journeys are black-box contracts.** They drive only the web app in a browser, the `cairn` CLI, the plane's wire protocol as `@cairn/contract` defines it, and processes started from built entry points. They import no other workspace module and set machines up through the CLI or config files. Reuse existing journeys wherever they reach a package. A valid cut that breaks a journey without changing anything a person could see means the journey is rewritten to the boundary and the cut stands. CAI-3449 removes three existing boundary violations now and lands before any `scripts/` cut touching `agent-config/codex/cairn-tooling/plane-client.mts`. If a journey fails, find whether its expectation or the cut is wrong and fix that one. If the journey is right and the cut did not cause the failure, keep its assertion and fix the defect on its own approved bug-fix ticket under the V1 freeze. A journey PR changes no product code, and no journey is deleted or weakened to pass. Checked by review.

**Held work waited for CAI-3446.** CAI-3446 has been Done since Oct 31 2026, so this hold has ended; the text stays as the record. Every later condition in this section waiting on CAI-3446 (the parked PRs, flake tickets and the allowlist) has also passed; the Web V1 freeze still applies. Until it was Done, stop new journeys, changes to their harness or runner, the full validity pass, Guardrails, CI pipeline, flake and test-only work in every project, including work already running. Do not dispatch, resume, continue, push, rebase, review or merge it. Classify actual scope when filing or changing a ticket, regardless of project, branch, repo or start date: Guardrails adds or tightens a PR or lane check; CI pipeline changes what CI or nightly runs; flake work fixes intermittent tests; test-only work changes unit tests for code that stays. A ticket blocking CAI-3446 is Source cut work and is not held, even when it changes only tests or removes a guard. Existing journey runs and corrections under the failure rule, CAI-3449's boundary repair, and this spec's changes are allowed. CAI-3447 also permits this lane-start approval, check and merge-check change, the allowlist and their fixtures; it releases no other Guardrails or CI pipeline work. The missing-journey tickets CAI-3313, CAI-3319, CAI-3321, CAI-3322, CAI-3323, CAI-3324, CAI-3358, CAI-3389 and CAI-3391 gain CAI-3446 as a blocker. CAI-3369 stays Source cut work, does not block CAI-3446, and waits through its CAI-3389 blocker. After CAI-3446 is Done, build the missing inventory journeys on the cut code; each merges to main and runs in the nightly before the full validity pass starts. Checked by Linear blockers and review.

**Two items approved on Nov 11 2026.** The operator approved two items of `host-local-corpus-and-split-setup`: install runs in their own workflow (item E) and the lint rule against literal time limits and dropped causes in setup and uninstall code (item F). No CAI-3446 hold applied to them. Their allowlist entries carry reason `operator-request` under the Web V1 freeze.

The parked PRs (#1370 CAI-3331, #1372 CAI-3418, #1374 CAI-3310, #1381 CAI-3309) stay untouched drafts until CAI-3446 is Done: no work, check reruns, PR changes, closing, recreating, marking ready or retargeting; keep their branches and worktrees, and stop any open lane. An unrelated test failure on a cut or journey PR gets one rerun. If it passes, leave the test unchanged and file a flake ticket blocked by CAI-3446; do not fix, delete, quarantine or move it to `ci/nightly-only.json`. If it repeats and main shows it too, report the run link to the operator; do not merge on red, fix that test or rerun again. Otherwise the PR fixes its regression. Every hold is a Linear blocking relation or an allowlist change. lane-start reads every page of blockers and outgoing relations, refuses unreadable responses and any blocker not completed, and refuses the gate ticket itself. Until CAI-3446 is Done, the allowlist lists only Source cut plus CAI-3361 and CAI-3449, both operator-request entries; cutPhaseGate requires a Source cut ticket to block CAI-3446. CAI-3449 permits only its boundary repair. The reviewed allowlist restoration removes cutPhaseGate. Before merge, merge-check verifies fresh approval and every path against the Package line and fixed shared cut files; drydock reviews scope and held test-only content. Every later ticket gets its required edges when filed. No PR names CAI-3446 as its ticket. The full hold and gate completion rules are in `openspec/changes/ci-and-codebase-diet/specs/source-cut/spec.md`. Checked by Linear blockers, `scripts/lane-allowlist.json` and review.

**Web V1 is no longer frozen.** The operator ended the Oct 27 freeze on Nov 25, 2026, so feature work no longer waits for green CI or for Test diet to finish. The approved projects are the ones listed under "projects" in `scripts/lane-allowlist.json`; the catch-all projects Web V1 fast follows and Every crew, any ticket, every machine were closed on Dec 22, 2026. A ticket outside the approved projects needs its own allowlist entry with reason `operator-request` or `install-run-fix`; parsing rejects any other reason. There is no package completion check. The operator-request reason covers an approved bug, a requested tweak or a ticket the operator names in the allowlist change. An install-run fix cites the failing command, output and commit from a real run on the macOS or Windows test machine; a package-suite failure alone does not qualify. A guard or CI-tooling defect or flake does not qualify and waits for CAI-3446. A cut fixes its own regression, and an unrelated product defect found by a journey gets its own approved bug-fix ticket. Checked by lane-start and review.

The orchestrator files an AIDB logbook through /logbook at each package pass completion, the gate's reconciled close, allowlist restoration, missing journeys merged and green nightly, each package validity completion and Test diet completion, before dependent work starts; it records overnight parked tickets in the next logbook.

**Each CI test step has a time ceiling.** `ci/targets.json` records each job's PR target (10 minutes now, 5 when the operator says the cut and diet are done), its setup allowance, and one shared runner timeout. Every CI test step uses GitHub's `timeout-minutes` at target minus setup allowance; `scripts/guardrails/ci-layout.mts` checks the values match. Node limits each test file; Vitest limits each test. Both read the shared timeout from the same file. The existing nightly push-to-green report tracks the trend; no per-file estimator or timing-data refresh PR is used. CAI-3328.

**A journey too slow for its job moves to nightly, never deleted (CAI-3325).** Its entry in `ci/nightly-only.json` names the short PR check that still covers its wiring. CAI-3306 creates that file and checks that the PR selector skips its entries and the nightly runs them. Review checks that the named PR check covers the wiring. The list only shrinks; a new entry needs the operator's approval and an edit to the recorded list in `scripts/ci-nightly-selection.test.mts` (CAI-6471).

**Do not add banned test shapes.** In test files, CAI-3329 rejects `node:child_process` outside `packages/journeys` and allowed boundary files, and CAI-3380 rejects mocks of workspace modules (`@cairn/*` or relative paths into a workspace package's or app's `src`). CAI-3330 rejects viewport or theme loops outside the one allowed layout file; CAI-3385 rejects `setTimeout`, timer-promise `setTimeout` or sleep helpers used as waits. These tickets define `scripts/test-shape-allowances.json`: existing violations have counts and function-specific reasons; boundary and layout allowances name files. A count above the recorded count fails until the new violation is removed; a count below it fails until the entry is lowered. Checked by those tickets' lint rules and review.

Launch sites behind an existing unanalyzable child_process reach, an escape through a call argument, or a `new` result in a grandfathered file are not counted; review covers them.

The `cairn/no-internal-module-mock` rule reports direct `vi.mock`, `vi.doMock` and node:test `mock.module` calls only when their first argument is a string or template without substitutions naming `@cairn/*` or a relative path into a workspace package's or app's `src`. It reports direct `vi.spyOn` and `mock.method` calls only when their first argument is an identifier directly imported from such a module (namespace, default or named). Framework objects come from named `vi` imports from vitest, named `mock` imports from node:test, unbound `vi`, or the first context parameter of a directly imported node:test `test`, `it` or default test callback. The context's `.mock` is supported, including `test.only`, `test.skip`, `it.only` and `it.skip` callbacks. Quoted imported names resolve the same as identifier names.

The rule has no unanalyzable category. Aliases, object properties, destructured bindings, parameters, `require`, dynamic imports, computed members or specifiers, expression wrappers, forwarded test contexts and other mocking APIs are outside its scope and left to review. Ordinary framework APIs and spies on globals, external modules, locals or constructed instances are allowed. Existing violations use exact per-file counts and function-specific reasons in `scripts/test-shape-allowances.json`; both added and removed violations require an allowance update.

**Keep one test file per module.** A new sibling must take over the old file's cases in the same PR; deleted cases need step 8's evidence under `Validity outcomes:` (the removed symbol and cut, or the kept test or journey and its red flip). Checked by CAI-3331 and review.

For sibling consolidation, record each removed occurrence under `Validity outcomes:` as: - "old case" deleted; replacement: "kept case"; flip: "remove the durable write". The replacement is a kept title or a test file at the PR head, optionally followed by #case. Quote fields containing semicolons, and use JSON string quoting when the identity contains backticks or quotes. Collisions compare package and filename stem across directories; count property companions separately. Carryover checks renamed sources and deleted package/stem peers across kinds. Recognition uses the shared node:test/vitest finder, including its limited relative-support resolution; a carryover source with zero recognized cases fails closed.

**Every new test case states its purpose and proves it can fail.** Its `Tests:` line names the case, behaviour, defect class, closest existing test (or `none` with a reason), why that test falls short, and the flip that turned it red. Flip the fix locally, rerun only the touched test files, and paste red and green output in the PR body. Use the exact title identity: a string literal’s value, or a template or expression’s source text, with whitespace normalized. Keep punctuation. Prefix duplicate titles across files with `path: `. Checked by CAI-3333 and review.
A wrapper definition needs its own `Tests:` row: use its literal title or the title parameter's name (for example, `name`); new call sites need rows too.

**Delete what you replace in the same PR.** Checked by review.

**New guards ship one rejected and one accepted fixture in memory.** Add no new proof that spawns processes (CAI-3325). The copied "Repository guards" rule below also requires one real check that the config switches them on. Checked by review and CAI-3329.

**Add no whole-repository PR step unless it needs whole-repository context (CAI-3325).** Checked by review.

**Add no refusal layer without a new outcome at a real boundary.** Checked by review.

**After the cuts, journeys come before the full validity pass.** Build missing inventory journeys on the cut code, then consider journey-covered unit-test deletions. An inventory behaviour gets its journey case before a new unit test. A bug fix gets a red-first test at the lowest level that reproduces it, in the existing file. Checked by review.

**UI changes get an operator check, not a story test (CAI-3325).** The PR body's `Operator check:` field and lane report name what to open, what to look for, and which machine. Checked by review.

The following working rules are copied from `openspec/changes/ci-and-codebase-diet/specs/test-validity/spec.md`, the approved text, as is the Test diet project description. Correct a stale copy before cut-related test deletions or validity work are dispatched. Cuts use step 0 and retain tests of kept behaviour. The full procedure, including step 2, waits until CAI-3446 is Done and every missing inventory journey has merged and run nightly. Every deletion in either phase needs step 8's evidence. Review checks application; CAI-3331 checks sibling-file deletions and CAI-3333 checks new-case evidence. CAI-3326 carries the rules into lane briefs and review guidance.

**The validity procedure.** Apply the steps in order to each case in one test file. Record the outcome per file in the PR body (kept, rewritten, merged, deleted), with one behaviour line per kept case.

- **Step 0.** Does the code it tests still exist after the cut? If the approved cut removed it, delete the test and cite the removed symbol and the cut. If the behaviour it protects survives elsewhere, keep that check unless a kept test or journey replaces it under step 8.
- **Step 1.** Can you name the contract: behaviour, input, observable result, defect caught? If not, delete it. If the outcome is real but the assertion misses it, rewrite it.
- **Step 2.** Does a kept journey reach this behaviour and assert the same outcome? Then delete it, unless the case checks what the journey cannot reach: malformed input, a boundary value, a denial, a crash window or an OS-specific path.
- **Step 3.** Flip one line of the production code it protects. Does it go red with a relevant assertion? If it stays green, or only checks truthy, a default or its own setup, rewrite it with a real check or delete it.
- **Step 4.** Would a behaviour-preserving refactor break it (private calls, call order, an internal class, serialization detail)? Rewrite it around the outcome. Keep an interaction assertion only when the interaction is the contract: a required event, a durable write, a process kill or a credential presented.
- **Step 5.** Does it mock nearly everything, or mock a module inside the workspace? Rewrite it as a small real-component test.
   - Doubles stay only for the network, the clock, external processes, the upstream model and filesystems Cairn does not own.
   - A fake must behave like the real thing.
   - A mocked write failure that proves durable state survives a named gap stays.
- **Step 6.** Does another case have the same input class and the same check? Merge them into one table-driven test. Sibling files for one module (`-controls`, `-recovery`, `-guard`) merge into that module's single file.
- **Step 7.** Is it deterministic and isolated (no sleeps, no order dependence)? Fix it, or quarantine it with a ticket. A flaky concurrency test may be a real race: diagnose it, never delete it only for flaking.
- **Step 8.** Before any deletion lands, in the first pass or the second, give its evidence. A test of code the cut removed cites the removed symbol and the approved cut. A test of behaviour that stays names the kept test or journey that asserts the same outcome and shows it going red on the same flip; a journey counts only once it has merged to main and runs in the nightly. A removed symbol alone never justifies losing the check on behaviour that stays. A package-wide deletion also compares coverage before and after.

**Refusal chains:**
- Keep one case per distinct outcome: a different answer to who is allowed, what state remains, or which error comes back.
- Refusals that differ only in which precondition failed, with the same outcome, collapse into one table per guarded operation. Each row is named for what it protects.
- The same refusal reached through more internal layers is deleted.
- A precondition the cut shows cannot fail after boundary validation goes, together with its branch.
- Different operations stay separate tables even though they share the word "refusal".

**Repository guards** keep two in-memory cases, one fixture rejected and one accepted, plus one real check that the config switches them on. In-memory guard tests run on every PR. Any guard check that cannot run in memory runs only when its inputs change, and nightly.

**Agent-written tests** are proposals. One is kept only after its expected value is checked against a spec or contract line and it has gone red on a flip.
