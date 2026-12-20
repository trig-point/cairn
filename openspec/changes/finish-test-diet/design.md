## Context

Test diet closes with original per-package validity outcomes and merged PR evidence for later test files, a passing Linux `journeys` job from scheduled Nightly on main, and PR and package timing receipts. The timing receipts include a complete green scheduled Nightly with both Windows test steps. While any proof is missing, Test diet stays open and the closeout names the owning ticket. [Completion spec](specs/test-diet-completion/spec.md#requirement-the-project-closes-with-evidence-for-all-three-done-conditions)

## Goals / Non-Goals

**Goals:** Close the remaining conditions with linked job output and named per-journey outcomes. Preserve the existing package validity records and the suites' behavioral checks.

**Non-Goals:** CAI-3545 continues as a parallel agent-run rehearsal. Release promotion and other cloud install maintenance keep their own schedules. Mutation testing remains paused until Web V1.

## Decisions

### Use Nightly for Linux evidence and Installed product for the deferred pairings

Nightly runs the single-runner Linux journeys and package tests. Under CAI-4558, the watcher dispatches Installed product after the nightly Install check on the same pinned main commit. The deployed checks use the paired jobs' machine locks and cleanup windows. PR browser and reconnect coverage runs in its existing jobs. [Nightly](../../../.github/workflows/nightly.yml) · [Install testing](../../../AGENTS.md#install-testing)

The per-run AWS Windows host pairs with an M1 Tart macOS member. The M1 Tart macOS host pairs with the AWS Windows member (CAI-4118). Both directions use a test-only fleet and corpus over the installed tunnel and Access. Keep the physical M1's production Cairn outside the test fleet. Web V1 fast follows owns the Installed product receipts for both pairings (CAI-3324 and CAI-4459) and the window watcher (CAI-3826).

Prepare the paired lifecycle separately for each direction. The current Windows host installs before the Tart member checks in. The current Mac host and AWS member have independent readiness and the AWS driver can skip uninstall after a partial install. Move the checks before installation and keep both endpoints held. Reuse CAI-4311's run-owned interrupted cleanup for AWS. Task 1.2 owns the shared Install runs queue across scheduled and manual targets. Task 1.3 owns the dependency that blocks the Tart host when the AWS member is unavailable. [Windows host workflow](../../../.github/workflows/install-windows.yml) · [Install runs](../../../.github/workflows/install-runs.yml) · [Windows member driver](../../../packages/journeys/support/install-windows-member.mts)

The deployed stage uses Claude Code on Tart and Codex on Windows, preserving the AWS member's Codex-only input. Store real and stand-in CLI state in separate run-owned locations. Backup and validated restore cover the real auth and config that today's stand-in preparation can overwrite. Preflight probes real sign-ins before the install changes any state. Stand-ins serve the ordinary installer checks and make the marked request in the Journey 7 lane. [Install inputs](../../../packages/journeys/support/install-inputs.mts) · [Stand-in model driver](../../../packages/journeys/support/stand-in-model.mts)

Journey 7 uses the existing stub with the installed release's built relay and connector entry points. The ordinary install has no relay ingress. For the deployed check, the host opens a run-owned relay hostname and ingress on its test tunnel, then restores the tunnel and removes the test hostname before reinstall or uninstall verification. The fixture checks host pool authentication, the marked request from the authenticated member path, and the member client key seen at the stub. The relay's pool frames do not identify a specific pairing, and member health probes can open empty connections on that path. Keep provider API keys out of the stub request. [Gateway journey](../../../packages/journeys/support/gateway.mts) · [Gateway test](../../../packages/journeys/test/gateway.test.mts) · [Host tunnel config](../../../packages/cli/src/host-install-config.ts)

The host setup checks an installed own-logins baseline, saves private backups, and uses config edits and the ordinary install to add the relay. Each DNS record names its run, attempt, and replica. A prior record is eligible for deletion only after the workflow confirms that exact attempt is terminal. A missing or inconclusive workflow result keeps the record. Restore removes the run's relay service and pending restart, then deletes the DNS record by ID and reads back its absence. [Host setup](../../../packages/journeys/support/gateway-installed-host.mts)

Tasks 1.7 and 1.8 keep each endpoint's existing replica job lock from the baseline read through the last restore check, including interrupted-attempt recovery. The Windows host uses `replica-windows`, the Tart endpoint uses `replica-machines`, and the AWS Windows member uses `replica-windows-member`. Keep installer and supervisor writes for each endpoint under its lock so the install generation cannot change between an ownership check and a service write.

A failed ordinary host restore writes `gateway-reset-required.json` into installed state and reports the restore error alongside any earlier journey error. The next host preflight refuses on that path. Keep the host backups, DNS receipt and Docker fixture in place, and stop host cleanup writes. Member recovery and stub shutdown still run. Observe the fleet CA while checking its published fingerprint and bind any host key to a new issuance for the paired host before restoring. Cleanup requires the observed file identity for both.

The installed driver leaves gateway flags, key issuance and real CLI traffic outside its fixture proof. The control side supplies the Windows host's public fixture CA. The Windows member writes its key under an owner-only access list, and the Tart host verifies its Docker fixture in the login shell and connector service path. The pair supplies the run-scoped exchange, member stand-in and host readiness probes. Keep scratch outside uploads and preserve relay history for diagnosis. Tasks 1.7 and 1.8 qualify native teardown and the installed crossing. The ordinary installer keeps its nightly relay route. [Installed gateway driver](../../../packages/journeys/support/gateway-installed.mts)

The lifecycle tasks implement the barrier with a readiness result of success or refusal with a reason from each endpoint. The sign-in task produces that result. Pairing integration connects it to the barrier and proves that rejected sign-ins prevent installation. At journey time the host job owns the Access browser, tunnel, relay, and stub. The admitted member job owns its local agent, connector client, and corpus checks. Use the current approval and completion exchange for coordination and pass only the outcomes and endpoint names the other job needs. Host Access inputs and credentials stay on the host. Both jobs wait for the recorded journey outcome before release.

Task 1.6 passes the workflow revision to `selectInstallBuild` via `REQUESTED_BUILD` on schedules. Use `publicKeys` and `bootstrapKeys` to require both archives and both checksums. If the publisher is still running for that SHA, wait on its outcome within the selection budget. If publication fails or its objects are still missing at the deadline, report the SHA as unavailable. A manual build can qualify a candidate. Scheduled deployed preflight requires `CAIRN_INSTALL_MACHINES=cloud` and distinct configured Cloudzy and AWS runner identities. An unavailable or invalid pairing leaves both of its installers stopped. The Installed product receipts need matching workflow and installed SHAs and actual AWS and Tart endpoint identities. [Build selector](../../../packages/journeys/support/install-build.mts) · [Archive names](../../../scripts/archive-names.mts) · [Install runs](../../../.github/workflows/install-runs.yml)

Require a clean install boundary before running the deployed checks. Reuse the installed Windows watcher for CAI-3826. Its previous red control is useful evidence for the watcher. The remaining PR proves enforcement on the per-run AWS Windows host, with a missing root failing and known unrelated windows excluded from the owned count. CAI-3826 · [Windows install driver](../../../packages/journeys/support/install-windows.mts)

### Measure Windows before changing selection

Use the checked-in CI targets, nightly-only manifest, per-file completion output and existing runner. The PR target is 10 minutes with an 8-minute test step ceiling on the active test jobs named in the spec. Storybook stays off under the Web V1 ruling. The shared file ceiling is 150 seconds. Review PR timings on changes that actually select the affected suites. After the known flake fixes land, record a complete green scheduled Nightly at a main SHA with both Windows steps and file durations present. A prior successful Nightly can make a later schedule skip the same SHA. Use a scheduled run that actually executes the suites. Route unrelated failures to their owners and leave the full nightly receipt open while the run is red. [CI targets](../../../ci/targets.json) · [Nightly-only manifest](../../../ci/nightly-only.json) · [Nightly selection](../../../scripts/ci-nightly-run.mts) · CAI-3692 · Scheduled Nightly run 45035513833

Compare fresh file timing with CAI-3931 and CAI-3938, which are Done, and the recurring lane-start timeout in CAI-4405. Split a newly confirmed independent cause by file or shared fixture before dispatching a fix. Reuse the existing selector for tests that fit the file ceiling in serial nightly. Reduce the work for a file that still exceeds the ceiling there. Each move keeps a named short PR wiring check. A missing report, cancellation, skipped platform or zero selected files cannot prove a timing condition.

### Give each distinct flake one owner

CAI-3927 and CAI-4343 have the same relay-health case, swapped close reasons and cause to diagnose. Carry both run receipts and use CAI-3927 for the one fix PR. Preserve the existing flake rules and test assertions. A job-level qualification run of the candidate fix is separate from automatic retries in a test or repeated reruns of a red job. Use the owning package and native OS to establish the relevant red and green behavior. CAI-3927 · CAI-4343 · [Validity procedure](../ci-and-codebase-diet/specs/test-validity/spec.md#requirement-the-validity-procedure-decides-which-tests-stay)

### Move install maintenance and release work to Web V1 fast follows

| Ticket | Reason |
| --- | --- |
| CAI-4134 | Cold Cloudzy release verification speed. Its installer timing is outside the PR test ceilings. |
| CAI-4088 | Provider machine documentation. Preserve the AWS Windows Server 2025 exception when updating the contract. The existing runners already supply the journey route. |
| CAI-4090 | Broader cloud install preflight and host maintenance policy. Keep its CAI-4088 dependency. Use existing readiness and clean-state checks for the journey. |
| CAI-4091 | Private capture retention. The journey needs screened per-case evidence and cleanup receipts already supported by the install drivers. Coordinate shared workflow edits with CAI-4090 in the destination project. |
| CAI-4099 | Fleet-wide audit of installation isolation from the production M1. The journey uses the existing Tart separation and verifies its own test-only inputs before it runs. |
| CAI-4157 | The M1 host runner's account and reboot reliability. The macOS Cairn endpoints are Tart guests. Preserve the runner account migration as separate Install runs work. |
| CAI-4051 | Promotion of a tested build to public downloads. Journey and timing evidence can be collected without changing public release state. |
| CAI-4055 | Agent-run manual release check on Cloudzy and a fresh M1 Tart guest. Its trigger is a setup, bootstrap or docs release. |

## Risks / Trade-offs

- Install jobs can clean up before a paired job sees the host. Keep the host and member stages inside their owning jobs through the shared journey outcome. Retain the Windows member job wait in the M1 host driver. Hold both endpoints under their machine locks from paired readiness through cleanup and use the shared Install runs queue across targets. [Windows install workflow](../../../.github/workflows/install-windows.yml) · [M1 host driver](../../../packages/journeys/support/install-macos-host-guest.mts)
- Adding a stage can consume the time reserved for cleanup. Measure each candidate journey stage, give it a ceiling, and budget the member job and host waits for the stage plus cleanup. Check the Cloudzy approval wait and M1 host retention wait against the revised member budgets. [Windows install workflow](../../../.github/workflows/install-windows.yml) · [Windows member workflow](../../../.github/workflows/install-windows-member.yml)
- An unavailable cloud instance or missing clean reset can look like green when jobs skip. Record the reason, preserve inventory and install ownership, and leave the journey condition open. Verify AWS reset readiness when qualifying the AWS pairing. CAI-4311 supplies the external clean-reset prerequisite. Verify the reset receipt at qualification. CAI-4311
- A run may appear fast because the selector omitted work. Match outputs to the expected manifest and selected PR jobs, and preserve the existing negative controls for selection and journey failures.

## Migration Plan

Land the lifecycle and driver prerequisites before each pairing's integration. Keep the existing installer checks in place while the deployed stage is assembled. The predecessor task ledger is historical where its checkboxes lag Linear, including CAI-3322, CAI-3323, CAI-3487, CAI-3704, and CAI-3708, all Done. Record the disposition of each remaining Test diet issue and any open external blocker. A rollback that removes required Nightly evidence reopens the corresponding condition.
