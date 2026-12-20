## Why

On Oct 25, 2026, a PR took a median of 27.9 minutes to reach green, and up to an hour with queueing. That is for a product whose V1 does a short list of things: spawn agents, show their chat and terminal views, kill, rename and group them, run lanes across machines through a host gateway, and read, write, promote and search the corpus. The repo holds about 238,000 lines of source and 392,000 lines of tests (about 16,900 tests), and nothing stops either from growing. Peer agent harnesses reach PR green in a median of about 3 to 6 minutes.

This change records the plan approved that day: make CI fast and honest, cut the source to what Cairn actually does, then cut the tests to the ones that catch real defects, with rules that stop either from growing back. The plan is tracked in Linear as the initiative "Cairn CI and codebase diet". The ticket bodies there were reviewed by the panel before filing. Where this change and a filed ticket disagree, this change is wrong and is corrected to match the ticket, with one exception: the order in `specs/source-cut/spec.md` wins over any ticket, project description or ready view. A gated ticket that Linear shows ready while CAI-3446 is open has a missing blocker, not permission: add the blocker and do not dispatch it.

## What Changes

- **CI pipeline.** Make each push reach a trustworthy green fast: one ESLint pass, no multi-process red proofs, three Linux jobs on three runners, and one required result that fails closed. Windows and macOS move to a nightly run that shows red when it fails, and timing is measured every night. Pushes to main never cancel each other.
- **Source cut.** Remove the code Cairn does not need, one package at a time. Each cut deletes the tests that pinned the removed code in the same PR. Each major package gets its own source audit, which the review panel discusses and the operator okays before that package's cut and diet tickets are filed. The audit order: `scripts/` first, then cli, connector, host-service and sidecar, then `apps/web`, movement with the eight small packages, corpus-core and contract.
- **Test diet.** After CAI-3446 is Done, build the missing inventory journeys on the cut code. Each must merge to main and run in the nightly before the full validity procedure, steps 0 to 8, is applied across the repo. Every deletion carries step 8's evidence.
- **Guardrails.** Put the rules in writing and in checks, so CI time, test count and source size cannot quietly grow back, and lanes work only approved tickets.
- **Order.** Cut each package under its existing merged journeys, run before the first cut and once after the last cut, with local flips for kept behaviour. Each PR removes the tests that pinned only the removed code (validity step 0); tests of kept behaviour stay through the cuts. A package finishes when all its approved cuts are Done (a cut blocked by a later package's pass moves into that pass) and those existing journeys passed after the last cut, without waiting for a new journey or an install run. No install run gates the Source cut gate either; the end-of-cut install and uninstall run continues in parallel as CAI-3545 (ruling `install-run-not-a-gate`, [source-cut spec](specs/source-cut/spec.md#requirement-the-reconciled-inventory-closes-the-source-cut-gate)). At most two package passes are open in audit order. New journeys, harness and runner changes, the full validity pass, Guardrails, CI pipeline, flake and test-only work wait for CAI-3446. CAI-3449 alone repairs the existing journeys' public boundary now and lands before any cut touching `agent-config/codex/cairn-tooling/plane-client.mts`. CAI-3369 keeps its CAI-3389 blocker and does not block CAI-3446. `specs/source-cut/spec.md` defines the holds, failure handling and Linear relations.
- **The V1 freeze.** Web V1 stays frozen until Source cut and Test diet are both done. Only approved bug fixes, including defects found by real install runs, and small tweaks requested by the operator may proceed. The lane allowlist records each approved exception with reason `install-run-fix` or `operator-request`; during cuts it lists CAI-3361 and CAI-3449, both operator-request entries, with CAI-3449 limited to boundary repair.
- **Targets.** Measured from push to the last required check, queue included, as p90 over the last 30 PR runs and 20 main runs:
  - after the CI pipeline project: PR 10 minutes, main 12 minutes;
  - at the end of the initiative: PR 5 minutes, main 8 minutes.
- **Removed:** the Storybook and terminal-paint red proofs, and the ESLint red proofs that rerun a multi-process harness once per disabled rule. The story tests themselves stay off, not deleted.

## Capabilities

### New Capabilities

- `ci-pipeline`: what a push to a PR or to main runs, the one required result, the nightly run, the Windows and macOS runs, and the published timing.
- `source-cut`: how existing journeys guard each package's cuts, what each cut PR shows, the order of the later work, and the V1 freeze.
- `test-validity`: the journeys, the validity procedure and the refusal-chain rules that decide which tests stay.
- `guardrails`: the written rules, the checks that stop CI time, test lines and source lines from growing back, the ticket check at lane start, and nightly triage.

### Modified Capabilities

None. The repo has no published specs under `openspec/specs/`, and this change alters no requirement of `cross-machine-control-plane`.

## Impact

- `.github/workflows/ci.yml`, a new `.github/workflows/nightly.yml`, and branch protection on main.
- Self-hosted runners: the three self-hosted Linux runners and the live Windows runner, `mac-cairn` on the operator's live Mac (package suites only), and new runners on the macOS test machine and the Windows test machine for the install journeys.
- `scripts/`: lint, baselines, the guardrail checks under `scripts/guardrails/`, `agent-config/codex/cairn-tooling/lane-start.mts` and nightly triage. New data files under `ci/`.
- A new test-only workspace package, `packages/journeys`.
- Every package's source and tests, one package at a time, in the order the per-package source audits set.
- The repo `AGENTS.md`, a new `.github/pull_request_template.md`, and the claude-config skills that write lane briefs and review PRs.
- Linear: tickets CAI-3301 to CAI-3336 in the projects CI pipeline, Source cut, Test diet and Guardrails, the tickets split from CAI-3310 and CAI-3312, CAI-3348 for the sidecar flake that turned main red, and CAI-3337 for this change, with CAI-3447 for its Oct 27 change of order.
