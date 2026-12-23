## Context

Install runs grew from "install and uninstall" into one chain that also starts agents from the web page, joins a second machine in both directions, reinstalls, and on Nov 25 tried gateway adoption. Each added stage was a new way to go red, and one red anywhere made the night red. Stage results have been reported separately since CAI-4312 and CAI-4514, but the stages still run as one chain on one machine.

Sources read before writing this: the Nov 11 install rethink crucible, the Nov 19 order crucible, the Nov 21 CAI-4308 approach panel, and the Nov 25 install reset crucible (four provider families; working folder `cairn-install-reset-crucible-2026-11-25`).

## Goals / Non-Goals

**Goals:**
- A nightly answer to "do install and uninstall still work on a fresh Mac and a fresh Windows machine", that cannot be green without having run.
- The operator hears about a failure, a skip or a missing run without looking.
- A fix to the installer can be tested before it merges.

**Non-Goals:**
- Gateway and adoption proofs in the required path.
- Windows 11 client coverage in the first step. The first Windows image is Windows Server with Desktop Experience, labelled as Server.
- Development versus nightly release channels (the Release channels project). Held by the operator until this change lands.
- Moving the research and review services into Cairn (`move-pr-review-service`).

## Decisions

1. **The required path is install, finished setup, health, uninstall and the three uninstall checks, plus member join, approve and remove as its own nightly result.** Operator, Nov 25. Everything else moves to the Installed product workflow. Alternative rejected: keeping the browser stage required, because it failed for three nights on a harness identity problem while install itself worked.
2. **A result needs receipts.** Each platform's result is computed from receipts written by stages that ran, naming the stage, its outcome, the run, attempt, machine image, machine instance and build. A failed receipt means "failed"; otherwise a missing, unreadable or mismatched receipt means "not tested". This replaces job-level success, which was green on Nov 24 and 25 with the install skipped.
3. **Windows is a new AWS VM every night from a clean image.** Operator, Nov 25. Compute is about $5 to $12 a month at one nightly plus manual runs, because the instance exists only while it runs. Alternative considered: restoring the root volume of one long-lived instance, as the AWS member does today; rejected for the host because a new instance is the plainer claim of "fresh". The AWS Windows member keeps its root-volume restore (CAI-4311); moving it to a new instance per run is not part of this change.
4. **The Windows result does not count until the desktop is proven.** The run must show a signed-in, non-elevated user session with the runner in it. A restored disk alone proves nothing about that.
5. **The watcher runs outside GitHub Actions.** GitHub's schedule started the 2:00 AM ET runs up to twelve hours late and cannot report a run that never starts. The watcher runs on a fleet machine that is always on and owns each night's slot. The workflow's own schedule goes away when the watcher turns on. The watcher takes the newest commit of main that has a published build; when main's head has none by 2:30 AM ET, it takes the newest older one within a fixed limit. A permanent claim allows one dispatch attempt for the slot. After claiming it, the watcher looks for the run. It sends through `packages/notify` (ntfy) and keeps its own queue because that package drops a message once its retries run out.
6. **Alerts are failures and recoveries only.** Operator, Nov 25: a phone notification he sees in the morning. No message means it passed.
7. **A failure starts a fix lane.** Operator, Nov 25. The watcher starts one lane with the platform, stage and first error. It depends on decision 8, or the lane waits on merge and publish like every fix does today.
8. **A branch run can install the pull request's build.** Today a branch run installs the published main build, so a product fix needs review, merge and publish before its first test. The spike (CAI-4555) picked the mechanism: a workflow run from main builds the named, reviewed pull-request head with no secrets, a main-only job stages it in a preview-only bucket for a day, and the existing installer is pointed at that preview host. Forks are refused, and no release or tag is written.
9. **Precedence.** Where this change disagrees with `host-local-corpus-and-split-setup` (spec `install-test-runs`) or `finish-test-diet` (spec `test-diet-completion`) about what Install runs must cover, or with `ci-and-codebase-diet` (specs `guardrails` and `ci-pipeline`) about reporting jobs turning Nightly red, this change wins. The uninstall outcomes and the setup parts defined there stand unchanged.
10. **Scope kept on purpose.** Review asked whether the admission alert, the automatic fix lane and pull-request builds belong here. They stay: the operator asked for the fix lane on Nov 25 ("if it failed, we set up some kind of automation that spun up a lane to fix it and then rerun it"), the fix lane is slow without pull-request builds, and the admission outage on Nov 25 is the same class of silent failure the alert exists for. Each is its own task, and none is in the required nightly path.
11. **If the watcher's machine is down.** A second machine reads the watcher's record at 6:00 AM Eastern time and alerts through its own route. A second watcher is not built.

## Where the runs live

The private repository `trig-point/cairn-install-ops` holds the install workflows and runs the replica installs with this repository's scripts: from public main, or for a nightly slot from the commit of the build it installs, which must be on main. This repository keeps the drivers and the free hosted check, and no workflow here uses a self-hosted runner. Where this change names an install workflow file, read it in that repository.

## Risks / Trade-offs

- [Server is not Windows 11] → label every Windows result "Server"; price a Windows 11 image as a follow-up before claiming client coverage.
- [A new instance per night may not give a signed-in desktop without interaction] → task 4.1 is a spike that proves it before anything is built on it.
- [Moving stages out can drop coverage silently] → task 2.1 moves each stage with its result intact and lists what moved; reinstall and previous-release uninstall keep running on release candidates.
- [The fix lane could loop on a harness fault] → one lane per incident, and it stops and alerts after one failed rerun.
- [The watcher is one more thing that can fail quietly] → a missed heartbeat from the watcher is itself an alert, sent by a second, simpler check.

## Migration Plan

Fix today's false green first (tasks 1.1 to 1.4). Cut the required path (2.1) while the current chain keeps running. Bring the alert up on the Mac result. Windows reports "not tested" until the AWS VM passes one cold run (4.3). Retire Cloudzy last (4.7).

## Open Questions

- Whether the Mac member join can run nightly on the M1 alone, or needs the Windows host each night.
