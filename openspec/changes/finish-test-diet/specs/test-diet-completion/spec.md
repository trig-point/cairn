## ADDED Requirements

### Requirement: Scheduled Nightly supplies the Linux journey evidence

The scheduled Nightly SHALL continue to run the single-runner Linux journeys and package tests on main. The Test diet closeout SHALL cite a passing `journeys` job from a scheduled Nightly on main. It SHALL record the latest scheduled result and the owning ticket for any open journey failure.

The installed-product journeys and the Windows window watcher (CAI-3826) are outside Test diet, in the Setup, uninstall and deploys project. Installed product supplies their receipts (cut-orch, director-approved freeze cleanup, Dec 2).

#### Scenario: Linux journeys pass on scheduled main

- **WHEN** the `journeys` job passes in a scheduled Nightly on main
- **THEN** that job receipt satisfies the Test diet journey condition

### Requirement: Scheduled installed journeys use the replacement machines

This requirement supersedes the replica scheduling, runner, and machine provisions in the active CI and codebase diet requirements [The real machines run the journeys nightly](../../../ci-and-codebase-diet/specs/test-validity/spec.md#requirement-the-real-machines-run-the-journeys-nightly), [The nightly run covers what PRs skip](../../../ci-and-codebase-diet/specs/ci-pipeline/spec.md#requirement-the-nightly-run-covers-what-prs-skip), and [Install tests run only on the test machines](../../../ci-and-codebase-diet/specs/ci-pipeline/spec.md#requirement-install-tests-run-only-on-the-test-machines).

This requirement applies to the Installed product journeys. Under the `nightly-install-check` change (operator, Nov 25 2026), the watcher dispatches Installed product after the nightly Install check on the same pinned main commit. Installed product reports journey outcomes separately from each platform's Install check.

Installed product SHALL use a Windows host guest with an M1 Tart macOS member, and an M1 Tart macOS host with a Windows member guest. The cloud machines are retired. Both installed pairings SHALL use the pinned build SHA, isolated test accounts and corpus, built entry points, and supported web, CLI, and wire boundaries. They SHALL use the installed tunnel and Access. The physical M1's production install SHALL stay untouched.

On each pairing the deployed driver SHALL observe journeys 1 through 7 and 13 before either endpoint uninstalls. It SHALL exercise real Claude Code and Codex CLIs with sign-ins and observe a response in each direction, terminal output, rename and group persistence, isolated kill, remote admission and spawn, bidirectional messaging, and the installed member-to-host gateway. The host SHALL retain its Access inputs on the host. The gateway test SHALL use a run-owned relay route on the installed test tunnel, a stub upstream, and checks for host pool authentication, member attribution, the client key on the stub request, and credential refusal before the stub. Restore the test tunnel and remove the run-owned relay route before reinstall or uninstall verification. The corpus document SHALL be written and promoted through one machine and read and found by search from the other. Assertions SHALL check observed effects. Job evidence SHALL name the build, pairing and outcome per journey.

Each pairing SHALL verify both clean inventories and both sets of required sign-ins before either installer starts. It SHALL hold the endpoints throughout the work, wait for the deployed checks before uninstall, and attempt cleanup after partial install or journey failure only for state the run created. The run SHALL verify reinstall on both endpoints with unchanged configuration and no duplicate services. It SHALL record the original-to-final inventory comparison and sign-in restoration. Offline or unclean infrastructure SHALL log a reason and leave the journey unproven.

#### Scenario: Both replacement pairings run on scheduled main

- **WHEN** a complete Installed product workflow attempt reaches both pairings on the same selected main build
- **THEN** its receipts identify the matching workflow and installed SHAs, each endpoint and role, each journey outcome, and each endpoint's cleanup outcome

#### Scenario: The scheduled build archive is unavailable

- **WHEN** the scheduled main SHA lacks a published runtime or bootstrap archive or either checksum after the bounded publishing wait
- **THEN** selection reports that SHA as unavailable before starting either installer

#### Scenario: A cross-machine check fails

- **WHEN** a member never observes the expected change or both lanes start on the same machine
- **THEN** the relevant journey fails and the workflow still cleans up state it owns

#### Scenario: A runner is offline or the initial inventory is unclean

- **WHEN** a pairing fails readiness before installation
- **THEN** the workflow records the unmet check, does no install or uninstall for that pairing, and produces no passing receipt for it

### Requirement: The Windows install enforces the desktop window contract

CAI-3826 tracks this Installed product check in the Setup, uninstall and deploys project.

The installed Windows host journey, on the home Windows guest, SHALL verify that its setup, browser, and reinstall steps cause zero visible Cairn-owned child windows in the logged-in desktop session. Its watcher SHALL cover installer process trees and installed services started by Task Scheduler. It SHALL fail on an observed owned window or a missing required root. The step SHALL report its observed count and attribution result.

#### Scenario: An owned child opens a visible window

- **WHEN** a red control shows one named window from a process owned by an install step
- **THEN** the enabled watcher names the window and fails the step

#### Scenario: An unrelated window is observed

- **WHEN** the install root is known and an unrelated desktop process shows a window
- **THEN** the watcher reports a resolved unrelated window as `other`, keeps it out of the owned count, and passes the step if the owned count is zero

### Requirement: PR test timings and scheduled package evidence prove the test ceiling

Closure SHALL cite successful PR timing receipts for `build-test-cli`, `build-test-sidecar`, `build-test-rest`, `web-tests`, and `checks`, plus `windows` and `macos` on affected-path PRs. Each receipt SHALL name the PR, head SHA, enabled and selected job, work executed, and elapsed test-step time. Use receipts from the relevant fix PRs or later PRs containing those fixes. Record that Storybook CI is off under the Web V1 ruling. Closure also requires one complete green scheduled Nightly on a main SHA containing the prerequisite flake fixes. Its Windows ordinary and listed test steps SHALL emit executed file timings and pass under the existing 150-second file limit. A file moved to nightly SHALL remain in `ci/nightly-only.json` with its short PR wiring check named. Diagnose flakes, preserve the behavior under test and use observable waits. Do not delete a case for flaking or add test-level retries.

Use the test steps recognized by the repository's [CI layout check](../../../../../scripts/guardrails/ci-layout.mts) for the listed jobs. Include `Root script tests` for checks, package and browser tests for web, `Test and typecheck selected packages` for the three Linux package jobs, and `Test by package` for each native job. A successful job with the applicable test step skipped cannot provide its timing receipt.

#### Scenario: A timing receipt is incomplete

- **WHEN** a job was skipped, aborted, had no applicable selected work, or has missing timing output
- **THEN** the receipt cannot satisfy that job's time ceiling

#### Scenario: A file still times out in the listed step

- **WHEN** a nightly-only file reaches the same 150-second limit in the listed step
- **THEN** the run stays red and that timing condition remains open

### Requirement: The project closes with evidence for all three Done conditions

The closeout SHALL cite the original per-package validity outcome records and reconcile later test additions with merged PR evidence. It SHALL cite a passing Linux `journeys` job from a scheduled Nightly on main and the package and PR timing receipts, including the complete green scheduled Nightly with both Windows test steps. It SHALL record the disposition of each remaining Test diet issue and any external blocker still open. CAI-3545 SHALL remain separate.

#### Scenario: One of the project conditions lacks proof

- **WHEN** a package lacks its required validity record, the scheduled Linux journeys lack a passing receipt, or a test job lacks ceiling evidence
- **THEN** Test diet stays open and the closeout names the outstanding evidence and its owning ticket
