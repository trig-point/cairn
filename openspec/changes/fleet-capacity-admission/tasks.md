## 1. Measure lane capacity

- [ ] 1.1 Add the managed-lane workload to Cairn's benchmark harness
  Reuse the agent-config harness in the Cairn connector package. Ship the versioned workload and calibration evidence rules, with a controlled smoke using the managed launch path.
- [ ] 1.2 Publish lane calibration through the sidecar
  Validate each connector's record and its node identity, version, fingerprint and expiry. Flag invalidated records for recalibration.
- [ ] 1.3 Report live lane occupancy and load through the sidecar
  Build on CAI-4112's source-owned inventory. Report managed slot occupancy and agent activity, and read load average, CPU and free and total RAM from each machine's OS. Verify source order, connector reconnect, known empty, unknown activity and a tracked non-lane launch. CAI-3144 can use the OS readings later.
- [ ] 1.5 Bound managed benchmark admission
  Add the node-scoped maintenance window using the managed launch path. Prove starts and move reservations refuse on the held node, earlier dispatches reconcile before trials begin, expiry stops trial dispatch, and verified cleanup releases the hold. A trial can exceed an old cap or run with an unknown one.
- [ ] 1.4 Calibrate lane limits on all four fleet machines
  Wait for CAI-4171. Done when the fleet host, M5, M1 and member-b have verified lane records, controlled trial evidence and cleanup receipts.

## 2. Report other workloads

- [ ] 2.1 Struck: report running push checks from the task ledger
  Struck (CAI-7626): the build before a push is removed (CAI-7625), so there is no push check to count.
- [ ] 2.6 Define the per-node review capacity contract
  Own the authenticated wire format, separate freshness bounds for calibration and activity, and sidecar receiver fixture. CAI-4182 waits for this contract.
- [ ] 2.2 Report review capacity from the review service
  Consume CAI-4182 and prove independent valid, expired and unknown observations. Task 3.6 verifies all four panel records.
- [ ] 2.5 Publish live fan-out activity from the research service
  In the existing research runner, publish active runs with authoritative execution-node attribution. Prove a live run is present while it runs and leaves the inventory on reconciliation.
- [ ] 2.3 Report active research fan-outs by machine
  Consume the existing research service's live activity feed. Report unknown when attribution or coverage cannot be verified.
- [ ] 2.4 Report GitHub Actions runner and job activity
  Reuse the GitHub Actions runner and job APIs, configured runner-to-node map and bounded poll. Keep cloud jobs at fleet level.

## 3. Guard managed starts

- [ ] 3.1 Reserve lane capacity at the sidecar admission boundary
  Own configured ceilings, durable per-attempt identity and authorization, reservation handoff and its pre-dispatch release, and the measured-capacity switch. Cover overlapping starts and moves, delayed live counts, duplicate attempts on a current session, stale sessions and configured-to-measured cutover with outstanding reservations.
- [ ] 3.4 Define the shared managed-placement wire contract
  Own shared contract and connector changes for target selection, stable start IDs, route-offer confirmation and protocol capability checks. Test both request paths before client integration.
- [ ] 3.5 Resolve per-node launch eligibility
  Resolve versioned runtime, workspace, parent, route and evacuation-hold prerequisites through existing per-node APIs before ranking candidates. Prove automatic placement refuses unresolvable workspace and machine-bound resume requests.
- [ ] 3.2 Use guarded placement from cairn lane start
  Submit automatic or explicit placement with a stable retry ID. Exercise the real CLI and relay, including an unconfirmed reply followed by retry.
- [ ] 3.3 Use guarded placement from web spawn
  Preserve route preview and confirmation. Exercise the browser path, including retry with the same start ID and a changed route that needs confirmation.
- [ ] 3.6 Enable measured lane placement in production
  Wait for CAI-4168's last-slot proof and CAI-4183's panel calibration. Done when both clients and bulk moves use one reservation pool, all four lane and panel records verify, and a controlled cutover preserves existing reservations. Repeat real CLI and browser starts after enabling enforcement.

## Delivery

Work is 17 tasks: 14 PRs, two OPS tasks and one struck task (2.1). The build span is 8, through 1.1, 1.2, 3.1, 3.4, 3.5, 1.5, 1.4 and 3.6. Average parallelism is approximately 2.1. The starting tasks are 1.1, 1.3, 2.5 and 2.6, subject to external blockers and lane approval.

Mutation testing is paused until Web V1 ships under the CI and codebase diet change. Each build ticket outside the approved projects in `scripts/lane-allowlist.json` needs its own entry. Build PRs follow the repository's test rules; the line-count guard was retired on Dec 15, 2026.

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "1.2", "ticket": null, "noPr": null, "dependsOn": ["1.1"], "complexity": "judgment", "gate": "none" },
    { "task": "1.3", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "1.5", "ticket": null, "noPr": null, "dependsOn": ["1.1", "3.5"], "complexity": "judgment", "gate": "none" },
    { "task": "1.4", "ticket": null, "noPr": "OPS", "dependsOn": ["1.2", "1.5"], "complexity": "judgment", "gate": "none" },
    { "task": "2.1", "ticket": null, "noPr": null, "dependsOn": ["1.3"], "complexity": "standard", "gate": "none" },
    { "task": "2.6", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "2.2", "ticket": null, "noPr": null, "dependsOn": ["1.3", "2.6"], "complexity": "standard", "gate": "none" },
    { "task": "2.5", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "2.3", "ticket": null, "noPr": null, "dependsOn": ["1.3", "2.5"], "complexity": "standard", "gate": "none" },
    { "task": "2.4", "ticket": null, "noPr": null, "dependsOn": ["1.3"], "complexity": "standard", "gate": "none" },
    { "task": "3.1", "ticket": null, "noPr": null, "dependsOn": ["1.2", "1.3"], "complexity": "judgment", "gate": "none" },
    { "task": "3.4", "ticket": null, "noPr": null, "dependsOn": ["3.1"], "complexity": "judgment", "gate": "none" },
    { "task": "3.5", "ticket": null, "noPr": null, "dependsOn": ["3.4"], "complexity": "judgment", "gate": "none" },
    { "task": "3.2", "ticket": null, "noPr": null, "dependsOn": ["3.5"], "complexity": "standard", "gate": "none" },
    { "task": "3.3", "ticket": null, "noPr": null, "dependsOn": ["3.5"], "complexity": "standard", "gate": "none" },
    { "task": "3.6", "ticket": null, "noPr": "OPS", "dependsOn": ["1.4", "2.2", "3.2", "3.3"], "complexity": "judgment", "gate": "none" }
  ]
}
```
