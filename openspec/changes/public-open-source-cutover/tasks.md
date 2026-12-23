# Tasks

Each checkbox tracks one ticket in the Public open-source cutover program.

## 1. Public builds and hosted install checks

- [x] 1.1 Publish `build-<sha>` tarballs to GitHub Releases without requiring Cloudflare R2
- [x] 1.2 Add free nightly ephemeral install and uninstall check on GitHub-hosted `macos-latest` and `windows-latest`
- [x] 1.3 Fix setup `cloudflared` download 403 when GitHub's anonymous API limit is exhausted on a shared IP
- [x] 1.4 Distinguish a gui-probe error from a missing gui domain and enforce per-stage time limits in the hosted install check
- [x] 1.5 Fix macOS `cairn uninstall` leaving setup services running after a `--cli-only` install followed by `cairn setup`

## 2. Hosted CI speed and green `windows-latest`

- [x] 2.1 Open public PRs ready so free CI and the round-1 review panel run in tandem
- [x] 2.2 Cap Linux PR test concurrency to runner CPUs
- [x] 2.3 Add test-runner sharding (`CAIRN_TEST_SHARD`) and per-step budget reporting
- [x] 2.4 Shard the `windows-latest` CI job into parallel shards and drop the no-op Defender step
- [x] 2.5 Give sidecar compose tests an explicit state home when `HOME` is unset on Windows
- [x] 2.6 Give ten more sidecar composition test files an explicit state home with `HOME` unset
- [x] 2.7 Fix two connector test files when `TEMP` uses an 8.3 short path
- [x] 2.8 Diagnose and fix the remaining `windows-latest` test failures until a full-workspace Windows run passes
- [x] 2.9 Preserve the machine's inherited `PSModuleAnalysisCachePath` under the test process guard
- [x] 2.10 On Windows, create the corpus staging folder owned by the user when run elevated
- [x] 2.11 On Windows, accept `BUILTIN\Administrators` owner as this account when the process token is elevated
- [x] 2.12 On Windows, handle 8.3 short paths and long paths consistently in private-folder checks
- [x] 2.13 On Windows, release the sidecar fleet-state lock and lane store when startup fails
- [x] 2.14 On Windows, refuse a corpus file owned by Administrators when non-elevated
- [x] 2.15 On Windows, launch System32 PowerShell explicitly instead of bare `powershell.exe`
- [x] 2.16 On Windows with `HOME` unset, fix the gateway key folder test case
- [x] 2.17 On windows-latest, the corpus-core "sees an external edit" case passes whatever the clock tick
- [x] 2.18 On a slow `windows-latest` runner, the critic-harness review admission test stays within its PowerShell start allowance
  Landed in #255, merged as `71d28275b`.
- [x] 2.19 Do not count a PowerShell start that ran out of its time limit
  Landed in #264, merged as `a0351f399`.
  A slow boot probe on a Windows runner is retried, and the test guard counts the retry as an unexpected start. Five more test files can turn a fleet update's check red that way. One fix in the guard covers them all; no allowance is raised. Tests: a boot probe that runs out of time once does not fail its file; a second start for any other reason does.
- [x] 2.20 Scan docs-only pull requests for secrets too
  Landed in #265, merged as `f0d1d31ba`.
  The secret scan in `ci.yml` and `fast-ci.yml` skips docs-only pull requests, and nothing scans them later. The two steps run on every pull request. Done when a docs-only pull request shows the scan with "commits scanned" in its log.
- [x] 2.21 Read what merge commits add in the secret scan, and fail when it read nothing
  Landed in #271, merged as `8ce3e6947`.
  The scan skips text that only a merge commit adds, and passes when no commit was in its range. `pnpm secrets` runs a small script that reads merges too and fails on an empty range; no workflow file changes. Tests: a token added only in a merge fails; an empty range fails; a clean range passes with its count.
- [ ] 2.22 On Windows, decide which gateway key a store leaves behind when it runs out of time before the rename
  Waits. The trigger is on the ticket: a Windows member really loses its gateway key.
- [x] 2.23 On `windows-latest`, the connector's concurrent Corepack test waits for its child processes before it removes their folder
  Closed, not built. The case already waits for its child processes, and a process that still runs would give another error than the one seen (`EBUSY`). Who held the file on that runner is not known.
- [x] 2.24 On `windows-latest`, find why the corpus-core `judge-seats` test loses its Vitest worker, and end only the processes the test started

## 3. Private replica install-ops migration

- [x] 3.1 Re-home real-reboot and Cloudflare Tunnel replica install runs into private `trig-point/cairn-install-ops`
- [x] 3.2 Parameterize install-run tooling with repository and workflow path inputs
- [x] 3.3 Initialize private `trig-point/cairn-install-ops` with README and the three called install workflows
- [x] 3.4 Update replica install tooling to read builds from public GitHub Releases and run from a private repository
- [x] 3.5 Add the `installed-product` workflow to private `trig-point/cairn-install-ops`
- [x] 3.6 Add the `install-runs` workflow to private `trig-point/cairn-install-ops`
- [x] 3.7 Add nightly replica jobs, route checks, and watcher silence check to private `trig-point/cairn-install-ops`
- [x] 3.8 Update the AWS Windows install stack and checker to use GitHub's immutable OIDC subject
- [x] 3.9 Point the install watcher, AWS setup scripts, and deploy restart dispatch at `trig-point/cairn-install-ops`
- [x] 3.10 Remove self-hosted runner jobs from public `trig-point/cairn` and reject `self-hosted` in every public workflow
- [x] 3.11 Update an existing Windows install AWS stack to the reviewed template from setup instead of stopping on a template mismatch
- [x] 3.12 Give the private nightly replica's Windows restart check a build input and name the build in the run title
- [x] 3.13 Turn on the private install-ops schedules for install runs, the nightly replica jobs and the silence check after cutover
- [x] 3.14 Let the install watcher and AWS install adapters accept a build from GitHub Releases when its release job succeeded
- [x] 3.15 Keep every build from the last 24 hours in build cleanup, on top of the newest 20, so an install run does not lose the build it is testing
- [x] 3.16 Let the macOS install health check read the sidecar service file when its logs go through the log writer
- [x] 3.17 Leave the operator email that setup wrote in place during install runs, and give the test email only to the browser checks' temporary sidecar copy
- [ ] 3.18 Rebuild both Windows install guests before their 90-day Windows evaluation ends, about Feb 5, 2027
  Waits until Jan 11, 2027. First try whether `slmgr /rearm` extends the evaluation.
- [ ] 3.19 Remove Codex's sandbox accounts from the remaining places in the UM870's user folder
  Waits. The 18 places that mattered were cleaned on Dec 22; the trigger for the rest is on the ticket.
- [ ] 3.20 Run the moved install workflow test cases in private `trig-point/cairn-install-ops`
- [x] 3.21 Let the watcher silence check report a nightly install run that failed or did not finish, and end red whenever it sends a message
- [x] 3.22 Check that only admin accounts can reach the UM870's runner folder after a sandboxed Codex session
  Passed on Dec 22: after a sandboxed Codex session the runner folder was unchanged, and no sandbox account had write access again.
- [ ] 3.23 Repair the Windows member test guest's sign-in and register its runner to the private repository
  The guest and its sign-in work. Left: the workflow change in the private repository, which goes with the next workflow push.
- [ ] 3.24 Run the install watcher on the M1, turn the silence check on, and take the fixed schedule out of the private install runs

## 4. Contributor testing documentation

- [x] 4.1 Document testing infrastructure, PR vs nightly split, CI trigger rules, and per-package test coverage in `docs/TESTING.md`

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "CAI-6326", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.2", "ticket": "CAI-6327", "noPr": null, "dependsOn": ["1.1"], "complexity": "standard", "gate": "none" },
    { "task": "1.3", "ticket": "CAI-6359", "noPr": null, "dependsOn": ["1.2"], "complexity": "standard", "gate": "none" },
    { "task": "1.4", "ticket": "CAI-6353", "noPr": null, "dependsOn": ["1.2"], "complexity": "standard", "gate": "none" },
    { "task": "1.5", "ticket": "CAI-6375", "noPr": null, "dependsOn": ["1.3"], "complexity": "standard", "gate": "none" },
    { "task": "2.1", "ticket": "CAI-6329", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.2", "ticket": "CAI-6334", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.3", "ticket": "CAI-6335", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.4", "ticket": "CAI-6336", "noPr": null, "dependsOn": ["2.3"], "complexity": "standard", "gate": "none" },
    { "task": "2.5", "ticket": "CAI-6337", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.6", "ticket": "CAI-6355", "noPr": null, "dependsOn": ["2.5"], "complexity": "standard", "gate": "none" },
    { "task": "2.7", "ticket": "CAI-6356", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.8", "ticket": "CAI-6255", "noPr": null, "dependsOn": ["2.4", "2.9", "2.11", "2.12", "2.13"], "complexity": "standard", "gate": "none" },
    { "task": "2.9", "ticket": "CAI-6365", "noPr": null, "dependsOn": ["2.4"], "complexity": "standard", "gate": "none" },
    { "task": "2.10", "ticket": "CAI-6254", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.11", "ticket": "CAI-6340", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "2.12", "ticket": "CAI-6345", "noPr": null, "dependsOn": ["2.11"], "complexity": "standard", "gate": "none" },
    { "task": "2.13", "ticket": "CAI-6354", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.14", "ticket": "CAI-6351", "noPr": null, "dependsOn": ["2.11"], "complexity": "judgment", "gate": "none" },
    { "task": "2.15", "ticket": "CAI-6352", "noPr": null, "dependsOn": ["2.11"], "complexity": "judgment", "gate": "none" },
    { "task": "2.16", "ticket": "CAI-6378", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.17", "ticket": "CAI-6440", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.18", "ticket": "CAI-6551", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.19", "ticket": "CAI-6567", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.20", "ticket": "CAI-6566", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.21", "ticket": "CAI-6574", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.22", "ticket": "CAI-6380", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "2.23", "ticket": "CAI-6427", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.24", "ticket": "CAI-6510", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.1", "ticket": "CAI-6328", "noPr": "OPS", "dependsOn": ["3.9", "3.10"], "complexity": "standard", "gate": "none" },
    { "task": "3.2", "ticket": "CAI-6341", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.3", "ticket": "CAI-6342", "noPr": null, "dependsOn": ["3.2"], "complexity": "standard", "gate": "none" },
    { "task": "3.4", "ticket": "CAI-6367", "noPr": null, "dependsOn": ["3.2"], "complexity": "standard", "gate": "none" },
    { "task": "3.5", "ticket": "CAI-6368", "noPr": null, "dependsOn": ["3.3", "3.4"], "complexity": "standard", "gate": "none" },
    { "task": "3.6", "ticket": "CAI-6369", "noPr": null, "dependsOn": ["3.3", "3.4"], "complexity": "standard", "gate": "none" },
    { "task": "3.7", "ticket": "CAI-6370", "noPr": null, "dependsOn": ["3.5", "3.6"], "complexity": "standard", "gate": "none" },
    { "task": "3.8", "ticket": "CAI-6371", "noPr": null, "dependsOn": ["3.4"], "complexity": "standard", "gate": "none" },
    { "task": "3.9", "ticket": "CAI-6343", "noPr": null, "dependsOn": ["3.7", "3.8", "3.11", "3.12"], "complexity": "standard", "gate": "none" },
    { "task": "3.10", "ticket": "CAI-6344", "noPr": null, "dependsOn": ["3.9"], "complexity": "standard", "gate": "none" },
    { "task": "3.11", "ticket": "CAI-6390", "noPr": null, "dependsOn": ["3.8"], "complexity": "standard", "gate": "none" },
    { "task": "3.12", "ticket": "CAI-6393", "noPr": null, "dependsOn": ["3.7"], "complexity": "standard", "gate": "none" },
    { "task": "3.13", "ticket": "CAI-6403", "noPr": null, "dependsOn": ["3.9", "3.15", "3.16", "3.17"], "complexity": "standard", "gate": "none" },
    { "task": "3.14", "ticket": "CAI-6409", "noPr": null, "dependsOn": ["3.9"], "complexity": "standard", "gate": "none" },
    { "task": "3.15", "ticket": "CAI-6462", "noPr": null, "dependsOn": ["3.9"], "complexity": "standard", "gate": "none" },
    { "task": "3.16", "ticket": "CAI-6463", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.17", "ticket": "CAI-6472", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.18", "ticket": "CAI-6552", "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.19", "ticket": "CAI-6594", "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.20", "ticket": "CAI-6595", "noPr": null, "dependsOn": ["3.10"], "complexity": "standard", "gate": "none" },
    { "task": "3.21", "ticket": "CAI-6602", "noPr": null, "dependsOn": ["3.10"], "complexity": "standard", "gate": "none" },
    { "task": "3.22", "ticket": "CAI-6475", "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.23", "ticket": "CAI-6486", "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.24", "ticket": "CAI-6613", "noPr": "OPS", "dependsOn": ["3.21"], "complexity": "standard", "gate": "none" },
    { "task": "4.1", "ticket": "CAI-6376", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" }
  ]
}
```