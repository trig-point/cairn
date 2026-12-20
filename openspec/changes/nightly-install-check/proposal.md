## Why

The operator wants one thing from install testing: "I just want to make sure that as we push new features, we don't break the install process or the uninstall process. That's all I care about." "And if we do, we get alerted to it." "those nightlies are just for any other long-running tests that we don't want hammering down and running after every single PR."

Today's Install runs do not give him that. No complete scheduled run passed between Nov 15 and Nov 25, 2026. The Nov 25 Windows host job reported success after skipping the install. Runs scheduled for 2:00 AM ET started between 12:41 PM and 1:50 PM ET. Nothing tells the operator when a run fails or never starts. On Nov 25 the fleet host refused every member admission for about ten hours and the web app showed only "Admission failed".

The decisions behind the fix were already made: fresh machines every run (first asked Nov 2), stages that run on their own (approved Nov 21, CAI-4308), and stopping at the first error. About half of that was built. The rest was never written as tickets, and more stages were added to the one chain meanwhile. This change is the finish list.

## What Changes

- One required nightly result per platform, the Install check: a fresh machine, the public installer, finished setup, a health check, product uninstall and the three uninstall checks. Joining a second machine runs nightly as its own result.
- Every result is backed by receipts for the stages that really ran. A skipped or unreadable stage reads "not tested" and never green.
- Browser, agent, reinstall, gateway and deployed-journey stages leave the required path. They run in a separate Installed product workflow, each stage on its own from a known starting state, and cannot turn the Install check red.
- Uninstall becomes a stage that can run on its own, on both platforms.
- The Windows test host becomes a new AWS VM every night from a clean image. The Cloudzy VPS is retired.
- A watcher outside GitHub Actions starts the nightly run, sends a phone notification on a failed, skipped or missing run, and starts a lane to fix a failure and rerun it.
- The fleet host reports whether it can admit members, and the watcher alerts when it cannot.
- A branch Install run can install a build made from the pull request, so an installer fix is tested before it merges.
- The Nightly workflow's result covers only its slow tests. Its guard comparison and triage report separately.

## Capabilities

### New Capabilities
- `install-check`: the required nightly install and uninstall result per platform, its stage receipts, and the stages that run on their own.
- `install-test-machines`: fresh test machines for every run, on the M1 Tart host and on AWS for Windows, and the ready images that standalone stages start from.
- `install-check-alerts`: the watcher that starts the run, the operator's alert, fleet admission health, and the automatic fix lane.
- `pre-merge-install-build`: installing a pull request's build in a branch Install run.
- `nightly-slow-tests`: what the Nightly workflow's result covers.

### Modified Capabilities

None. The specs this change supersedes live in unarchived changes; design.md names them and the order of precedence.

## Impact

- `.github/workflows/install-runs.yml`, `install-windows.yml`, `install-windows-member.yml`, `nightly.yml`; `packages/journeys/support/install-*.mts`; `ci/restore-windows-member.mts`; `scripts/nightly-triage.mts`.
- `packages/sidecar` and `packages/cli` admission paths, and the web app's join approval, for the refusal reason and the readiness signal.
- AWS account `aidb-personal`: a Windows image, per-run instances, and an OIDC role for them.
- `agent-config` tooling for the watcher and the fix lane.
- Linear: children of CAI-4308; Cloudzy tickets close or move.
