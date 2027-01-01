# AGENTS.md

Project instructions for agents working in **trig-point/cairn**, the official Cairn repository. Global rules (`~/.claude/AGENTS.md`) still apply; the items below are repo-specific.

A short rule here has its full text in [docs/agent-rules.md](docs/agent-rules.md), under the same heading: open that section before you work on what the rule covers. Both bind; change both together.

## What this repo is

Read `openspec/changes/cross-machine-control-plane/proposal.md` for V1 scope and schedule; that OpenSpec change is authoritative.

## User docs

PRs need one `Release note:` line (`.github/pull_request_template.md`; `none` if unnoticed). It and user docs say what readers do and see. No test history, dates, ticket keys, unverified claims.

## PR metadata

Use `type(scope): summary (CAI-NNNN)` for the title, with an optional lowercase scope and optional `!` before the colon. Allowed types are `feat`, `fix`, `refactor`, `perf`, `test`, `docs`, `chore`, `ci`, `build`, `style`, and `revert`. Link the matching ticket in the body as `https://linear.app/<workspace>/issue/CAI-NNNN`. The PR metadata guardrail checks both.

## Corpus

Where the corpus lives is set by `openspec/changes/host-local-corpus-and-split-setup/` (operator decision, Nov 11 2026): only in a folder on the host, with no GitHub repository, SSH keys or deploy keys. Other machines read and write over the Cairn connection and show a named status when the host is unreachable. Backup is the user's job. Where the two changes disagree about the corpus, `host-local-corpus-and-split-setup` wins over `cross-machine-control-plane`; the code moves task by task.

## Boundaries

Read `openspec/changes/cross-machine-control-plane/proposal.md`, `openspec/changes/cross-machine-control-plane/specs/web-client-boundary/spec.md`, `openspec/changes/cross-machine-control-plane/specs/user-config-resolution/spec.md`, and `openspec/changes/cross-machine-control-plane/design.md` decision 9 for the V1 boundaries. CI enforces the static web build, web boundary fixtures, and config guard in `.github/workflows/ci.yml`. Any boundary without a CI check is enforced in review; its absence is not license.

## A recurring bug family gets a rewrite

When a third bug with the same cause shows up in one piece of the code, stop patching it: group the bugs, tell the operator, and send a rewrite of that piece back to the lane that wrote it. The operator's words, Nov 9, 2026: "If a family of bugs starts sticking its head up, the PR service needs to send back to the lane that wrote it: 'Hey there's a chronic issue with your implementation. Rewrite it and fix it.'" Do not state a timeline in weeks. CAI-3819.

## Mutation testing cannot see inside an as-const table

Stryker makes no mutants inside a const-asserted object literal. Every `as const` lookup table read by key carries a totality test in the same package that writes out each expected pair by hand and asserts that the table holds exactly those keys. A mutation score never stands in for it. CAI-1611.

## Child processes on Windows start hidden

Import launchers by name (`import { spawn } from "node:child_process"`), call them directly or through a named-import `promisify`, and pass `windowsHide: true` in an object literal (or an unchanged `const` that holds one) with no spread or computed key after it. The `cairn/windows-hide-child-process` lint rule reports other shapes. A launch that must differ needs an entry in `scripts/windows-hide-allowances.json` with its count, category and reason. CAI-3059.

New PowerShell starts belong in `packages/host-service/src/windows-powershell.ts` and `packages/host-service/src/native-file.ts`. `scripts/check-powershell-choke-point.mts` counts every other one against `scripts/powershell-choke-point-allowances.json`; `--write` generates that file, except the entries of those two modules, which are written by hand. When the proof says `internal`, a guarded entry stays until a person deletes it to accept `internal`. Any change to the file needs the operator's review, unless `--write` only lowers existing counts and touches no hand-written entry. CAI-3146.

## A child's stdin needs an error listener

Attach an `error` listener to a child's stdin before the first `write`, `end` or `pipe`, in a block that encloses the write (for a `this` field, anywhere in the class); without it a child that exits early crashes the process. The `cairn/child-stdin-error-listener` lint rule checks it, and a reviewed exception's `eslint-disable-next-line` comment says where the listener is. CAI-4897.

## Keep caught errors

A caught error is thrown, returned, kept in a variable or property, or passed to a sink from `APPROVED_SINKS` in `eslint-rules/no-swallowed-error.mjs`; a new built-in error thrown from a catch carries it as `cause`. No `catch` without a binding, and no rejection handler (in `.catch` or as the second argument of `.then`) that ignores the error and returns nothing or a literal. The `cairn/no-swallowed-error` lint rule checks it against the counts in `scripts/no-swallowed-error-allowances.json`; raising a count or adding an entry needs review. CAI-6265.

## CLI progress

A CLI wait that can pass two seconds shows its step and elapsed time.

## Architecture model

What runs, what holds data and what talks to what: `apps/web/src/features/architecture/cairn-architecture.json`. Read it for a question across programs. A change that adds, removes or renames a program, store or runtime connection, or changes what one does, updates it in the same PR, texts included. Read each changed box and connection against code. Keep one field per line; GitHub checks nightly. Lanes run `node apps/web/test/support/check-architecture-model.mts --write apps/web/src/features/architecture/cairn-architecture.json` only to restore it.

## CI runners

Every workflow runs on GitHub-hosted runners. None may use a `self-hosted` runner, take its `runs-on` label from an expression, call a workflow outside this repository, or trigger on `pull_request_target` or `issue_comment`; `scripts/ci-runner-workflows.test.mts` enforces it. The private repository `trig-point/cairn-install-ops` runs this repository's `ci/`, `packages/journeys/support/`, `scripts/run-package-tests.mts`, `scripts/test-process-guard.mts`, the `install-tools` and `install-drivers` actions and `packages/connector/test/bin.test.mts`: changing or removing one can break it. What each job runs is in [docs/TESTING.md](docs/TESTING.md).

## Install testing

[`openspec/changes/nightly-install-check`](openspec/changes/nightly-install-check/) governs install testing. Get operator approval before adding anything to the required Install check. The browser, agent, reinstall, gateway and journey stages never change it; file nightly failures outside it for later. Before starting install-testing work, read CAI-4308's child tickets and their blockers in Linear, then take the next unblocked one.

## Keeping CI fast and the code small

Each rule names its check; "review" means that a reviewer checks it. A named ticket that has not landed adds its check later, and until then review does it.

- **A push runs only light checks on the machine.** `pnpm install` switches on `.githooks/pre-push`, which runs the config guard and ESLint without type rules on the changed files; its findings stop the push, and `NOT CHECKED` lets it through. Run locally the test files you touched, what must be built for them, and the red proof on those files. Everything else is GitHub's, and a merge needs green `ci-result` on the exact head. Private install runs, and Windows or Mac behaviour that GitHub cannot show, stay. Check: review.
- **Lanes work only an approved ticket.** Findings outside its scope become proposed tickets. Every start, resumption and fix round runs `run.mts lane-ticket-check.mts --ticket <KEY>` from `agent-config/codex/cairn-tooling/`, with `CAIRN_CHECKOUT` set to an absolute built checkout. Before the merge, `run.mts merge-check.mts --ticket <KEY> --opened <pull request created_at> --path <changed-path>` (one `--path` per file, a renamed file's old path included) checks approval and that every path is on the ticket's `Package:` line, under a folder on it, or a fixed shared file. Check: both programs and review.
- **Approved projects** are listed in `scripts/lane-allowlist.json`. Any other ticket needs its own entry with reason `operator-request` (an approved bug, a requested tweak or a ticket the operator names there), or `install-run-fix` with the failing command, output and commit of a real run on the macOS or Windows test machine. A failing package suite alone, a guard or CI defect, or a flake is no `install-run-fix`. Holds are Linear blocking relations or allowlist changes, and every later ticket gets its edges when it is filed. Check: lane-start and review.
- **Existing journeys guard the cuts, package by package.** Run the journeys that reach a package before its first cut and after its last one, not after each. Tests of behaviour that stays remain. No install run is needed for a pass. Cuts come first, then the missing journeys, merged and run nightly, then the full validity pass. Read the full text before any cut. Check: review.
- **Journeys are black-box contracts.** They drive only the web app in a browser, the `cairn` CLI, the wire protocol in `@cairn/contract`, and built entry points. They import no other workspace module and set machines up through the CLI or config files. A journey PR changes no product code, and no journey is deleted or weakened to pass. Check: review.
- **An unrelated red test on a cut or journey PR gets one rerun.** Green: leave the test alone and file a flake ticket. Red again and red on main too: report the run link to the operator; do not merge, fix that test or rerun again. Otherwise the PR fixes its regression. Check: review.
- **Each CI test step has a time ceiling** from `ci/targets.json`. Check: `scripts/guardrails/ci-layout.mts`. CAI-3328.
- **A journey too slow for its job moves to nightly, never deleted.** Its entry in `ci/nightly-only.json` names the short PR check that covers its wiring; a new entry needs the operator's approval. Check: `scripts/ci-nightly-selection.test.mts` and review. CAI-3325.
- **Do not add banned test shapes:** `node:child_process` outside `packages/journeys` and allowed boundary files (CAI-3329), mocks of workspace modules (CAI-3380), viewport or theme loops outside the one allowed layout file (CAI-3330), sleeps used as waits (CAI-3385). `scripts/test-shape-allowances.json` holds the exact counts of what exists. Check: those lint rules and review.
- **Keep one test file per module.** A new sibling takes over the old file's cases in the same PR. Check: CAI-3331 and review.
- **Every new test case states its purpose and proves it can fail.** Its `Tests:` line names the case, behaviour, defect class, closest existing test (or `none` with a reason), why that falls short, and the flip that turned it red; red and green output go into the PR body. The title matches exactly, with `path: ` before a title that two files share, and a wrapper definition and each new call site get their own rows. Check: CAI-3333 and review.
- **Delete what you replace in the same PR.** Check: review.
- **Every deleted test has its evidence** under `Validity outcomes:`: the removed symbol and the approved cut, or the kept test or journey that goes red on the same flip. Read "The validity procedure" in the full text before you delete, merge or rewrite a test. Check: review, and CAI-3331 for sibling files.
- **New guards ship one rejected and one accepted fixture in memory,** plus one real check that the config switches them on, and no proof that spawns processes. In-memory guard tests run on every PR; a guard check that cannot run in memory runs only when its inputs change, and nightly. Check: CAI-3329 and review.
- **Add no whole-repository PR step unless it needs whole-repository context.** Check: review. CAI-3325.
- **Add no refusal layer without a new outcome at a real boundary.** One case per distinct outcome, one table per guarded operation. Check: review.
- **Journeys come before new unit tests.** An inventory behaviour gets its journey case first. A bug fix gets a red-first test at the lowest level that reproduces it, in the existing file. Check: review.
- **UI changes get an operator check, not a story test.** The `Operator check:` field and the lane report name what to open, what to look for, and which machine. Check: review. CAI-3325.
- **Agent-written tests are proposals.** One is kept only after its expected value is checked against a spec or contract line and it has gone red on a flip. Check: review.

The orchestrator files an AIDB logbook through /logbook at each package pass, the gate's reconciled close, allowlist restoration, missing journeys merged and green nightly, each package validity completion and Test diet completion, before dependent work starts, and records overnight parked tickets in the next one. Check: review.
