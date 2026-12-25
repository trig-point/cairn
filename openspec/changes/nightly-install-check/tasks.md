Each task is one pull request and one Linear ticket, named at the start of the task. SPIKE and OPS tasks, marked in the Keel block at the end of this file, have no PR and end in a recorded result, not a merge. Every ticket is a child of CAI-4308.

## 1. Stop false green and fix today's red

- [x] 1.1 CAI-4534: a scheduled cloud run fails, and never skips, when the paired install does not run
- [x] 1.2 CAI-4526: the AWS Windows member's Codex check waits for a cold start before it gives up
- [x] 1.3 CAI-4550: define the receipt schema, build the reducer and the result job, and write the Mac stage receipts
- [x] 1.4 CAI-4551: the Windows health check calls the installed launcher and no longer falls back to the published CLI
- [x] 1.5 CAI-4577: the Windows install job writes receipts for install, setup and health
- [x] 1.6 CAI-4578: the Windows uninstall job writes receipts, and Windows receipts name the per-run AWS instance and image

## 2. The required path

- [x] 2.1 CAI-4558: the Install check's required stages are one list (install, finished setup, health, uninstall, three uninstall checks), and browser, agent, reinstall, gateway and deployed-journey stages move to an Installed product workflow with their results intact
- [x] 2.2 CAI-4564: member join, approve, remove and revoke runs nightly and reports its own result
- [x] 2.3 CAI-4559: after an install that started writing fails, uninstall and its three checks still run and report separately, keeping the first error first
- [x] 2.4 CAI-4565: reinstall, and previous-release setup followed by current uninstall, run on release candidates and no longer nightly

## 3. Mac stages from a ready image

- [x] 3.1 CAI-4544: the Mac image capture removes saved credentials and refuses an image that still holds one
- [ ] 3.2 CAI-4539: the ready Mac image is cold-booted, proven and swapped in on the M1, keeping the previous image recoverable
- [ ] 3.3 CAI-4515: the installed browser stage runs on its own from the ready Mac image
- [ ] 3.4 CAI-4552: the Mac uninstall stage runs on its own from the ready Mac image

## 4. A new Windows VM every night

- [x] 4.1 CAI-4553: a new AWS Windows instance from a clean image gives a signed-in, non-elevated desktop with the runner in it, with measured boot time and cost
- [x] 4.2 CAI-4560: Install runs launch a new AWS Windows instance from the clean image for each run, terminate it afterwards, and sweep leftovers
- [x] 4.3 CAI-4566: the Windows run proves the signed-in desktop session before install and labels its result with the Windows edition
- [x] 4.4 CAI-4569: the Windows host route uses the per-run AWS instance, and the Cloudzy route is removed
  - Canceled: the Windows check runs on the home guest, and the cloud route is removed (CAI-6029).
- [x] 4.5 CAI-4567: the Windows security-state step fails when it cannot read the state and marks the image for rebuild on drift
- [ ] 4.6 CAI-4574: the Windows uninstall stage runs on its own from an installed Windows image
- [x] 4.7 CAI-4575: the Cloudzy VPS is cancelled and its runner, secrets and variables are removed

## 5. Alerts and the automatic fix

- [x] 5.1 CAI-4561: a watcher on the fleet host dispatches the Install check at 2:00 AM Eastern time and records each night's slot per platform, including a run that never started
- [x] 5.2 CAI-4568: the watcher sends a phone notification for a failed, not-tested or missing result, with platform, stage, first error and run link, retries undelivered messages, and sends one message on recovery
- [ ] 5.3 CAI-4570: a forced failure and a forced missing run each reach the operator's phone
- [ ] 5.4 CAI-4571: the fleet host exposes whether it can admit members, using admission's own file and identity checks, and the watcher alerts when it cannot or when the signal is stale
- [x] 5.5 CAI-4554: the web app's join approval shows the host's short refusal reason
- [x] 5.6 CAI-4572: a check on a second machine reads the watcher's record at 6:00 AM Eastern time and alerts the operator when it is absent
- [ ] 5.7 CAI-4573: on a failed Install check, the watcher starts one fix lane with the platform, stage and first error, reruns the failed stage once the fix can be tested, and stops with an alert after one failed rerun

## 6. Test a fix before it merges

- [x] 6.1 CAI-4555: how a branch Install run installs a build made from the pull request's head through the public installer path, without touching the download page
- [ ] 6.2 CAI-4562: a branch Install run can select the pull request's build, and receipts name it

## 7. Nightly holds only slow tests

- [x] 7.1 CAI-4556: Nightly's result is its test jobs only; guard comparison and triage report under their own names
- [x] 7.2 CAI-4563: Nightly triage stops reading Install run history and names the failed test or collection error
- [x] 7.3 CAI-4522: the Windows movement journal rename no longer fails with EPERM

## 8. Records

- [x] 8.1 CAI-4557: AGENTS.md names this change as the authority for install testing, lists what is outside the required path, and says nothing is added to the required path without the operator

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "CAI-4534", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "1.2", "ticket": "CAI-4526", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "1.3", "ticket": "CAI-4550", "noPr": null, "dependsOn": ["1.1"], "complexity": "judgment", "gate": null },
    { "task": "1.4", "ticket": "CAI-4551", "noPr": null, "dependsOn": [], "complexity": "mechanical", "gate": null },
    { "task": "1.5", "ticket": "CAI-4577", "noPr": null, "dependsOn": ["1.3", "1.4"], "complexity": "judgment", "gate": null },
    { "task": "1.6", "ticket": "CAI-4578", "noPr": null, "dependsOn": ["1.3", "4.2"], "complexity": "judgment", "gate": null },
    { "task": "2.1", "ticket": "CAI-4558", "noPr": null, "dependsOn": ["1.3"], "complexity": "judgment", "gate": null },
    { "task": "2.2", "ticket": "CAI-4564", "noPr": null, "dependsOn": ["2.1"], "complexity": "standard", "gate": null },
    { "task": "2.3", "ticket": "CAI-4559", "noPr": null, "dependsOn": ["1.3"], "complexity": "standard", "gate": null },
    { "task": "2.4", "ticket": "CAI-4565", "noPr": null, "dependsOn": ["2.1"], "complexity": "standard", "gate": null },
    { "task": "3.1", "ticket": "CAI-4544", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": null },
    { "task": "3.2", "ticket": "CAI-4539", "noPr": null, "dependsOn": ["3.1"], "complexity": "judgment", "gate": null },
    { "task": "3.3", "ticket": "CAI-4515", "noPr": null, "dependsOn": ["3.2"], "complexity": "standard", "gate": null },
    { "task": "3.4", "ticket": "CAI-4552", "noPr": null, "dependsOn": ["3.2"], "complexity": "standard", "gate": null },
    { "task": "4.1", "ticket": "CAI-4553", "noPr": "SPIKE", "dependsOn": [], "complexity": "judgment", "gate": null },
    { "task": "4.2", "ticket": "CAI-4560", "noPr": null, "dependsOn": ["4.1"], "complexity": "judgment", "gate": null },
    { "task": "4.3", "ticket": "CAI-4566", "noPr": null, "dependsOn": ["4.2"], "complexity": "standard", "gate": null },
    { "task": "4.4", "ticket": "CAI-4569", "noPr": null, "dependsOn": ["4.3"], "complexity": "standard", "gate": null },
    { "task": "4.5", "ticket": "CAI-4567", "noPr": null, "dependsOn": ["4.2"], "complexity": "standard", "gate": null },
    { "task": "4.6", "ticket": "CAI-4574", "noPr": null, "dependsOn": ["4.4"], "complexity": "judgment", "gate": null },
    { "task": "4.7", "ticket": "CAI-4575", "noPr": "OPS", "dependsOn": ["4.4"], "complexity": "mechanical", "gate": null },
    { "task": "5.1", "ticket": "CAI-4561", "noPr": null, "dependsOn": ["1.3"], "complexity": "judgment", "gate": null },
    { "task": "5.2", "ticket": "CAI-4568", "noPr": null, "dependsOn": ["5.1"], "complexity": "standard", "gate": null },
    { "task": "5.3", "ticket": "CAI-4570", "noPr": "OPS", "dependsOn": ["5.2"], "complexity": "mechanical", "gate": null },
    { "task": "5.4", "ticket": "CAI-4571", "noPr": null, "dependsOn": ["5.2"], "complexity": "judgment", "gate": null },
    { "task": "5.5", "ticket": "CAI-4554", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "5.6", "ticket": "CAI-4572", "noPr": null, "dependsOn": ["5.2"], "complexity": "mechanical", "gate": null },
    { "task": "5.7", "ticket": "CAI-4573", "noPr": null, "dependsOn": ["5.2", "6.2"], "complexity": "judgment", "gate": null },
    { "task": "6.1", "ticket": "CAI-4555", "noPr": "SPIKE", "dependsOn": [], "complexity": "judgment", "gate": null },
    { "task": "6.2", "ticket": "CAI-4562", "noPr": null, "dependsOn": ["6.1", "1.3"], "complexity": "judgment", "gate": null },
    { "task": "7.1", "ticket": "CAI-4556", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "7.2", "ticket": "CAI-4563", "noPr": null, "dependsOn": ["7.1"], "complexity": "standard", "gate": null },
    { "task": "7.3", "ticket": "CAI-4522", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": null },
    { "task": "8.1", "ticket": "CAI-4557", "noPr": null, "dependsOn": [], "complexity": "mechanical", "gate": null }
  ]
}
```
