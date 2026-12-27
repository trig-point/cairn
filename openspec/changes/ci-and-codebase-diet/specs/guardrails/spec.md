## ADDED Requirements

### Requirement: A lane starts only on an approved ticket
`agent-config/codex/cairn-tooling/run.mts lane-ticket-check.mts --ticket <KEY>` SHALL require a ticket key and refuse a lane unless the ticket exists, is not Done or Canceled, and either belongs to a project in `scripts/lane-allowlist.json` or has its own entry under `tickets`. Project membership does not clear blockers. An individual ticket entry SHALL contain a `reason` of `install-run-fix` or `operator-request`; any other reason SHALL fail allowlist parsing. There SHALL be no package list or package completion check. A ticket outside the approved projects SHALL start only through an individual entry. The approved lists SHALL change only through the orchestrator's reviewed PRs. The cut-phase allowlist and `cutPhaseGate` SHALL follow `specs/source-cut/spec.md`. A V1 project SHALL never be listed as approved.

A ticket outside the approved projects needs an allowlist entry with reason `operator-request` or `install-run-fix`. Nightly triage filing a ticket SHALL NOT approve it for a lane. The shared ticket approval and `merge-check.mts` SHALL enforce that spec's ticket state, project, blocker and changed-path rules. Every start, resumption and fix-round prompt SHALL use a fresh approval. A missing API key or unreachable Linear SHALL refuse the lane. Each refusal SHALL be one plain line. The ticket key SHALL appear in the lane's registry entry and herdr name.

Where the checker is installed, `cairn lane start` SHALL ask it before every new start, passing the lane name as typed and the resolved kind, model and effort, plus the ticket when there is one. The answer SHALL be `<KEY> approved` with a ticket and `start approved` without one; a refusal SHALL be printed as written and nothing SHALL be sent to the relay. A missing checker SHALL refuse a start with a ticket and SHALL NOT stop one without. A resume without a ticket SHALL NOT ask.

#### Scenario: No ticket
- **WHEN** a lane is started without a ticket key
- **THEN** the installed checker decides whether it starts, and where no checker is installed it starts

#### Scenario: Linear is unreachable
- **WHEN** the ticket cannot be read from Linear
- **THEN** the lane is refused, not started

#### Scenario: An unknown approval reason
- **WHEN** an individual ticket entry has a reason other than `install-run-fix` or `operator-request`
- **THEN** parsing fails and no lane starts

#### Scenario: An approved freeze exception
- **WHEN** an active V1 ticket has an individual entry with reason `operator-request`
- **THEN** lane-start accepts it only after its blockers pass the same approval as a project ticket

#### Scenario: A triage-filed V1 ticket not yet checked
- **WHEN** nightly triage has filed a V1 ticket and the orchestrator has not added it to the single approved tickets
- **THEN** a lane for it is refused

### Requirement: The rules are written down
The repo `AGENTS.md` SHALL state each rule with its check, or "review" where review is the check: approved tickets only; cuts under existing journeys before new journeys and the full validity pass; the allowlist rules; a test-time ceiling per CI job; slow journeys move to nightly; banned test shapes; no sibling test files; source and test line baselines; each new test's purpose and red proof; delete what you replace; two in-memory fixtures per new guard; no whole-repository PR step without whole-repository context; no refusal layer without a new boundary outcome; journeys before new unit tests; operator checks for UI changes; and exceptions only by the `guardrail-exception` label that the operator or a director applies. It SHALL also carry the validity procedure, refusal-chain rules, guard rule and agent-written-test rule from `specs/test-validity/spec.md`. That spec is the approved text. `AGENTS.md` and the Test diet project description SHALL state the same rules before cut-related test deletions or the later validity pass are dispatched. A stale copy SHALL be corrected to the approved text. A PR template SHALL carry `Tests:`, `Source-growth:` and `Validity outcomes:`. The orchestrator's brief rules, `/ship`, `/drydock` and the PR body skill SHALL point to that section instead of restating it. A lane brief SHALL name one ticket and its scope, propose out-of-scope findings as tickets, and require the local red flip in the PR body. `/drydock` SHALL ask one seat question per review rule, and `/ship` SHALL read the `Tests:` and `Source-growth:` lines before merging.

#### Scenario: A rule with no check
- **WHEN** a rule in the section names neither a check nor review
- **THEN** the section is incomplete

#### Scenario: A copied text differs
- **WHEN** the validity procedure in `AGENTS.md` or the Test diet project's description differs from `specs/test-validity/spec.md`
- **THEN** the copy is corrected before the affected cut-related test deletions or validity work are dispatched

#### Scenario: A review of a PR that adds a test case
- **WHEN** `/drydock` reviews a PR that adds a test case
- **THEN** a seat asks which flip turned the case red and whether the red output was pasted

### Requirement: Properties lines are paused until Web V1
Until Web V1 ships, the testing rules, the PR body skill and the global agent rules SHALL NOT require a `Properties:` line, paused the same way mutation testing is. The `Tests:` field SHALL stay required, and a property test SHALL still be written where a change has a real law to state.

#### Scenario: A PR body with no Properties line
- **WHEN** a PR body before Web V1 ships has its `Tests:` section and no `Properties:` line
- **THEN** neither the testing rules, the PR body skill nor the global agent rules ask for one

### Requirement: Tests fit their job's time ceiling
`ci/targets.json` SHALL hold each PR job's target in minutes, starting at 10 and moving to 5 when the operator says the cut and diet are done, each job's setup allowance, and one shared runner timeout value. Each test step in `.github/workflows/ci.yml` SHALL set GitHub's `timeout-minutes` to its job's target minus its setup allowance. The existing CI layout guard SHALL reject a mismatch and SHALL have one accepted and one rejected in-memory fixture. Node package tests SHALL use `--test --test-timeout`, and Vitest SHALL use `testTimeout`, reading the single shared value from `ci/targets.json`. A Node file or Vitest test exceeding the shared limit SHALL fail with the runner's own timeout error. Build-test overflow, including the parallel jobs introduced by CAI-3667, SHALL use `ubicloud-standard-4`. The existing nightly push-to-green report SHALL track the trend; no predictive file-duration estimator, committed timing files, weekly timing-data PR or bot exemption SHALL be added. The layout check SHALL reject a PR edit to `ci/targets.json`, including `requiredPlatforms`, even when the PR carries a valid operator exception.

#### Scenario: A PR over the ceiling
- **WHEN** a CI test step runs past its job target minus setup allowance
- **THEN** GitHub's step timeout stops it and the job fails

#### Scenario: A test step disagrees with the configured ceiling
- **WHEN** a test step's timeout does not equal its job target minus setup allowance
- **THEN** the CI layout guard rejects it

#### Scenario: A single test runs too long
- **WHEN** a Node test file or Vitest test exceeds the shared timeout from `ci/targets.json`
- **THEN** Node or Vitest fails it with its built-in timeout error

### Requirement: Banned test shapes fail lint
Lint SHALL reject, in test files: a child process outside `packages/journeys` and the boundary files on the allowlist; a mock of a module inside the workspace; a loop over viewports or themes outside the one layout file on the allowlist; and a sleep used as a wait. Existing violations SHALL be listed per file in `scripts/test-shape-allowances.json` with a count and a reason naming the function, and a count that differs from the listed one in either direction SHALL fail, so the list only shrinks.

#### Scenario: A new sleep in a test
- **WHEN** a PR adds `setTimeout` as a wait in a test file with no allowance
- **THEN** lint fails

### Requirement: No new sibling test files
A PR that adds a test file whose module stem (the name without `.test` and any `-controls`, `-recovery`, `-guard` or `-proof` suffix) matches an existing test file in the package SHALL fail. The exception is a diff that deletes the old file, where each old test name appears in the new file or is listed as deleted with its validity step 8 evidence: the removed symbol and the approved cut for a test of code that is gone, or the kept test or journey and its red on the same flip for a test of behaviour that stays. Test names SHALL be read with the TypeScript parser.

#### Scenario: A sibling that drops a case
- **WHEN** a new sibling replaces an old file but one old case is neither carried over nor listed
- **THEN** the check fails

### Requirement: Line counts go down unless the PR says why
Each package's hand-written source lines and test lines SHALL be counted under a committed counting policy, with generated files, vendored code and lockfiles excluded by an explicit list. Counts SHALL NOT be stored. JSON data files under `scripts/` and `ci/` SHALL NOT count as source, and hand-written fixtures SHALL count as test code. PR growth SHALL be computed from tracked files in the CI merge tree HEAD and its current-main first parent HEAD^1 under that parent's counting policy. Missing comparison history or output SHALL fail the check. A PR that raises a package's source count SHALL carry a `Source-growth:` line naming the inventory behaviour it adds. `scripts/` SHALL grow only with the operator's exception label or for a ticket on the file's `approvedGrowth` list, which holds this initiative's CI pipeline and Guardrails tickets. That list permits growth in a PR that is otherwise allowed; it does not make a ticket ready. Test lines SHALL NOT be capped: `scripts/guardrails/line-baseline.mts` SHALL accept a PR that adds only test lines, except in `scripts/`, where added test lines need the same permission as source growth (CAI-5880). `packages/journeys` SHALL be counted apart and not held to the test-line rule, but only for the harness and the inventory journeys: a new journey file SHALL name its inventory journey in the PR body, and anything else in the package SHALL count as ordinary test code.

#### Scenario: Source grows without a reason
- **WHEN** a PR raises a package's source lines and its body has no `Source-growth:` line
- **THEN** the check fails

#### Scenario: A bug-fix test with no deletions
- **WHEN** a PR adds a bug-fix test to a package outside `scripts/` and deletes no test lines there
- **THEN** the check passes

#### Scenario: A journeys file that names no journey
- **WHEN** a PR adds a file to `packages/journeys` and its body names no inventory journey for it
- **THEN** its lines count as ordinary test code

### Requirement: New test cases state their purpose
For each test case a PR adds, in a new file or an existing one, the PR body's `Tests:` section SHALL have a line naming the case, the behaviour and defect class it protects, the closest existing test as a path that exists (or `none` with a reason), why that test falls short, and the flip that turned the new case red. A missing line or a closest-test path that does not exist SHALL fail the check. Editing the PR body SHALL rerun only this check.

#### Scenario: A new case in an existing file
- **WHEN** a PR adds a case to an existing test file and its body has no `Tests:` line for it
- **THEN** the check fails and names the case

### Requirement: Only the operator or a director grants an exception
A guardrail exception SHALL be valid only when the PR is open, its head branch is in this repository, it carries the `guardrail-exception` label, the latest label event comes from the operator or a director, and that event applies the label. A director SHALL record the waiver and its reason for the operator to review. Later pushes to the same PR SHALL keep the exception. If the events API cannot be read, there SHALL be no exception. The label SHALL skip the whole line-baseline.mts PR check: growth, Source-growth format and reasons, approvedGrowth consumption and ticket key, counting-policy edits, and journey inventory IDs. The line count coverage step SHALL still check schema, unmapped packages and unlisted binaries on PRs. ci-layout, pr-tests-lines and sibling-tests SHALL remain enforced and their failures SHALL fail the PR. The report SHALL name the full scope of the skipped line-baseline.mts PR check. The label SHALL NOT waive the CAI-3446 hold, a ticket's blockers or an operator hold. Adding or removing the label SHALL rerun the checks.

#### Scenario: A push after the label keeps the exception
- **WHEN** the operator applies `guardrail-exception` to an open PR from this repository and a later push updates that PR while the label remains
- **THEN** the exception remains valid

#### Scenario: A label applied by the bot
- **WHEN** `cairn-loop[bot]` applies `guardrail-exception`
- **THEN** no check treats the PR as excepted

#### Scenario: The label is removed
- **WHEN** the operator removes `guardrail-exception` from a PR that passed only because of it
- **THEN** the checks rerun and the PR is no longer excepted

### Requirement: Nightly triage sorts failures and reports them
Triage SHALL run as the nightly's last job, on `ubuntu-latest`, and SHALL run even when an earlier job failed or lost its runner, so a lost replica runner is still reported as infrastructure. It SHALL sort each failure:

- A job that died before any test reported is infrastructure, one entry per root cause, keyed by job and step.
- A failed test file is rerun once on the same commit and machine. Before an install journey is rerun, its uninstall and restore steps SHALL run inside the nightly's concurrency group, undoing only what that run changed and restoring only the sign-ins it saved, so the rerun starts clean.
- A test that fails again is real. Its fingerprint is the test file plus the assertion, with timestamps, ports and temp paths stripped. Its proposed ticket SHALL carry the commit, the command, expected against actual, the rerun result, the commits since the last green nightly, and which of those touched the failing package; if any of these is missing, the record is unclassified.
- A test that passes on its rerun is a flake and gets a row in the flake register, which lives on a branch only the nightly pushes to. A fingerprint that flakes on two different commits within the last seven nightlies SHALL become one proposed flake ticket, to diagnose and never to delete.
- Failures sharing a first failing step and commit range SHALL be one proposed ticket. More proposed tickets than commits in the range SHALL become one incident ticket for the run.

The proposed tickets SHALL appear in the nightly's job summary. A triage failure SHALL turn the nightly red.

#### Scenario: A test passes on rerun
- **WHEN** a failed test file passes on its rerun and its fingerprint has not flaked on another commit in the last seven nightlies
- **THEN** it gets a row in the flake register and no ticket

#### Scenario: A flake on a second commit
- **WHEN** a fingerprint flakes on a second, different commit within the last seven nightlies
- **THEN** triage proposes one flake ticket for it

#### Scenario: An install journey fails
- **WHEN** an install journey fails in the nightly
- **THEN** its uninstall and restore run before its rerun; a cleanup or restore failure is reported, and the rerun does not start until both machines are clean and their sign-ins restored

#### Scenario: A record with a missing field
- **WHEN** a real failure's record lacks the commits since the last green nightly
- **THEN** it is marked unclassified

### Requirement: Nightly triage files only once the operator turns filing on
Triage SHALL file nothing until the operator, after reading a week of its report-only nightlies, sets the repository variable `NIGHTLY_TRIAGE_FILING=on`. No agent SHALL set it. After that, it SHALL file each proposed ticket as `cairn-loop[bot]` with its fingerprint as the dedupe key, after a fresh Linear read for that key and for the team's issues from the last hour. An open match SHALL get a comment with the run link, a closed match SHALL be reopened, and otherwise a new ticket SHALL be filed. An unclassified record SHALL never be filed and SHALL stay in the job summary. A failed Linear read SHALL stop all filing for that run and turn the nightly red. Real product failures SHALL go to the Web V1 project; a lane picks one up only after the orchestrator records its individual approval under the V1 freeze. Flakes SHALL go to Test diet, blocked by CAI-3446 while it is open, and infrastructure failures to CI pipeline. After filing, an agent SHALL add a diagnosis comment to each new or updated ticket, and SHALL NOT edit code or skip, quarantine or delete a test.

#### Scenario: Filing is off
- **WHEN** triage finds a real failure and `NIGHTLY_TRIAGE_FILING` is not `on`
- **THEN** the proposed ticket appears in the job summary and nothing is filed

#### Scenario: Linear cannot be read
- **WHEN** filing is on and a Linear read fails partway through a run
- **THEN** nothing more is filed for that run and the nightly is red

#### Scenario: The same results again
- **WHEN** triage runs again on results it has already filed
- **THEN** it files nothing new
