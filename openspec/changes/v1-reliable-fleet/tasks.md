Each task is one pull request and one Linear ticket in the project "Cairn 1.0: Reliable Fleet & Green Nightlies". OPS tasks, marked in the Keel block, have no PR and end in a recorded result.

## 1. Tracked Work live on all machines

- [x] 1.1 CAI-6024: cairn lane start accepts --ticket without profile-missing, and the lane allowlist includes the v1.0 fleet project
- [x] 1.2 CAI-6028: one-time cutover of m1, m5, mac and member-b onto v0.24.0
- [x] 1.3 CAI-6032: Windows unmarked starts appear under their ticket on Tracked Work
- [x] 1.4 CAI-6043: a digest-pinned TeamClaude image identity allows the m1 gateway key assignment
- [x] 1.5 CAI-6044: the connector accepts Codex at or above the supported version floor, with an optional known-bad list

## 2. Green Nightlies and home install checks

- [x] 2.1 CAI-6025: fix the four failing Nightly tests and run touched nightly-only tests before merge
- [x] 2.2 CAI-6026: route scheduled Install runs to home Tart and Hyper-V guests with a fast runner-online check
- [x] 2.3 CAI-6029: retire the dead AWS install workflows and recover-run44-windows-state.yml
- [x] 2.4 CAI-6045: repair the remaining Nightly failures
- [x] 2.5 CAI-6432: the backup-init cases pass on an elevated windows-latest runner (#114, dc49eeca8)
- [x] 2.6 CAI-6437: the sidecar compose-local-connector file finishes inside the 150 s limit in the Windows nightly
- [x] 2.7 CAI-7033: the private install workflows run on the home machines only, without the cloud choice

## 3. Clean upgrades and restarts

- [x] 3.1 CAI-6019: a member upgrade accepts a plutil-reformatted shim-first connector plist, and a service-modified refusal names the service
- [x] 3.2 CAI-5998: cairn install --restart-herdr refuses instead of stopping a Herdr under the packaged task host
- [x] 3.3 CAI-5692: Claude, Codex and Gemini lanes keep --bypass across requested Herdr restarts on the host and members
- [x] 3.4 CAI-6033: dead macOS Herdr sockets cannot block reinstall

## 4. Release and sign-off

- [x] 4.1 CAI-6002: a finished live host deploy tags its commit and publishes a GitHub Release with grouped notes
- [x] 4.2 CAI-6027: a concise docs/ARCHITECTURE.md system map, live capability table and post-1.0 obsolete-code ledger
- [ ] 4.3 CAI-6030: verify the live fleet lane matrix and fresh Mac and Windows reinstalls, then tag v1.0.0

## 5. Safe host deploys

- [x] 5.1 CAI-6256: a host deploy whose install is refused before it changes anything restarts the stopped Cairn tasks on the rollback release, and a FAILED deploy keeps its candidate release
- [x] 5.2 CAI-6260: a refused/internal agent.start logs a redacted cause, and the wire reply stays internal
- [x] 5.3 CAI-6261: cairn install --role host --check plans a host install with zero writes, and the deploy runner runs it on the target and rollback before stopping anything
- [x] 5.4 CAI-6269: on a host install that replaces Herdr, a read-only restore preflight runs before anything stops, and unconfirmed lane resumes exit 5
- [x] 5.5a CAI-6402: a --track herdr host deploy runner never stops or starts Herdr itself, and refuses a legacy start-guard launcher before crossing
- [x] 5.5 CAI-6262: a --track herdr host deploy leaves Herdr's stop and restore to install-host --restart-herdr. A preserving rollback keeps Herdr's PID, creation time and every pane's terminal ID equal to the rollback-entry snapshot.
- [x] 5.6 CAI-6268: before a host install reports ready, the connector checks it can start an agent
- [x] 5.7 CAI-6270: the nightly workflow gets a windows-only dispatch mode
- [x] 5.8 CAI-6264: the host deploy go script requires green native Windows CI and Windows spawn evidence before staging a Windows host deploy
- [x] 5.9 CAI-6271: a native Windows spawn smoke on a test machine writes the spawn receipt the deploy gate reads
- [x] 5.10 CAI-6272: a PR that changes packages/connector or packages/herdr-client runs the Windows CI job
- [x] 5.11 CAI-6280: cairn lane canary starts and stops one disposable agent with no prompt and no records
- [x] 5.12 CAI-6281: cairn tracked-work restore --if-unchanged refuses when the live stores took a durable write since the backup
- [x] 5.13a CAI-6412: a host deploy that cannot roll back safely ends ROLLBACK-UNSAFE, an outside outage ends EXTERNAL-OUTAGE, and the M5 holds both as alert-only without publishing
- [x] 5.13 CAI-6263: before a host deploy reports DONE, a start-only spawn canary passes, and an outside outage gets its own non-DONE outcome
- [x] 5.14 CAI-6266: when the connector or control plane is degraded, a supported command starts or attaches to an agent directly in Herdr and registers its session
- [x] 5.15 CAI-6426: OPS (no PR): a dedicated Windows VM on the UM870 runs the host deploy spawn smoke and stateful install tests

## 6. Connector reliability

- [x] 6.1 CAI-6299: the connector drops cached process readings when its Herdr feed unsubscribes, so a register during a control-link outage is not refilled with a dead process
- [ ] 6.2 CAI-7388: agents on the host read and search through the host's own process, so that each agent's tool server stays under 200 MB
- [ ] 6.3 CAI-7414: after a write, the topic suggestions come from that process too, so that an agent's tool server never loads the search model
- [x] 6.4 CAI-7640: the machines' reads and searches share one reading process on the host
- [x] 6.5 CAI-7710: a read waits while that process starts, and one that grew too large is replaced
- [x] 6.6 CAI-7711: a long search no longer stops other reads, and an agent reads its own write at once
- [ ] 6.7 CAI-7712: checks and status say what is really wrong when that process or the connector is down
- [ ] 6.8 CAI-7796: a bridge search over the whole corpus finishes, and its result is there when an agent asks again

## 7. Tests safe on a live machine

- [x] 7.1 CAI-6311: sidecar compose tests that set a model gateway secure a temp state folder, not the live Cairn state folder

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "CAI-6024", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "1.2", "ticket": "CAI-6028", "noPr": "OPS", "dependsOn": ["1.1"], "complexity": null, "gate": null },
    { "task": "1.3", "ticket": "CAI-6032", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "1.4", "ticket": "CAI-6043", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "1.5", "ticket": "CAI-6044", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "2.1", "ticket": "CAI-6025", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "2.2", "ticket": "CAI-6026", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "2.3", "ticket": "CAI-6029", "noPr": null, "dependsOn": ["2.2", "2.7"], "complexity": "standard", "gate": null },
    { "task": "2.4", "ticket": "CAI-6045", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "2.5", "ticket": "CAI-6432", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "2.6", "ticket": "CAI-6437", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "2.7", "ticket": "CAI-7033", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "3.1", "ticket": "CAI-6019", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "3.2", "ticket": "CAI-5998", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "3.3", "ticket": "CAI-5692", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": null },
    { "task": "3.4", "ticket": "CAI-6033", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "4.1", "ticket": "CAI-6002", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "4.2", "ticket": "CAI-6027", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "4.3", "ticket": "CAI-6030", "noPr": "OPS", "dependsOn": ["1.2", "1.3", "1.4", "1.5", "2.1", "2.2", "2.4", "2.5", "2.6", "3.1", "3.2", "3.3", "3.4", "4.1", "4.2", "6.3"], "complexity": null, "gate": null },
    { "task": "5.1", "ticket": "CAI-6256", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": null },
    { "task": "5.2", "ticket": "CAI-6260", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "5.3", "ticket": "CAI-6261", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": null },
    { "task": "5.4", "ticket": "CAI-6269", "noPr": null, "dependsOn": ["5.3"], "complexity": "judgment", "gate": null },
    { "task": "5.5a", "ticket": "CAI-6402", "noPr": null, "dependsOn": ["5.4"], "complexity": "judgment", "gate": null },
    { "task": "5.5", "ticket": "CAI-6262", "noPr": null, "dependsOn": ["5.3", "5.4", "5.5a"], "complexity": "judgment", "gate": null },
    { "task": "5.6", "ticket": "CAI-6268", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": null },
    { "task": "5.7", "ticket": "CAI-6270", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "5.8", "ticket": "CAI-6264", "noPr": null, "dependsOn": ["5.7"], "complexity": "judgment", "gate": null },
    { "task": "5.9", "ticket": "CAI-6271", "noPr": null, "dependsOn": ["5.8"], "complexity": "standard", "gate": null },
    { "task": "5.10", "ticket": "CAI-6272", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "5.11", "ticket": "CAI-6280", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": null },
    { "task": "5.12", "ticket": "CAI-6281", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": null },
    { "task": "5.13a", "ticket": "CAI-6412", "noPr": null, "dependsOn": ["5.5"], "complexity": "judgment", "gate": null },
    { "task": "5.13", "ticket": "CAI-6263", "noPr": null, "dependsOn": ["5.3", "5.8", "5.11", "5.12", "5.13a"], "complexity": "judgment", "gate": null },
    { "task": "5.14", "ticket": "CAI-6266", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": null },
    { "task": "5.15", "ticket": "CAI-6426", "noPr": "OPS", "dependsOn": [], "complexity": null, "gate": null },
    { "task": "6.1", "ticket": "CAI-6299", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "6.2", "ticket": "CAI-7388", "noPr": null, "dependsOn": ["6.6", "6.7"], "complexity": "judgment", "gate": null },
    { "task": "6.3", "ticket": "CAI-7414", "noPr": null, "dependsOn": ["6.2"], "complexity": "judgment", "gate": null },
    { "task": "6.4", "ticket": "CAI-7640", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "6.5", "ticket": "CAI-7710", "noPr": null, "dependsOn": ["6.4"], "complexity": "judgment", "gate": null },
    { "task": "6.6", "ticket": "CAI-7711", "noPr": null, "dependsOn": ["6.5"], "complexity": "judgment", "gate": null },
    { "task": "6.7", "ticket": "CAI-7712", "noPr": null, "dependsOn": ["6.6"], "complexity": "judgment", "gate": null },
    { "task": "6.8", "ticket": "CAI-7796", "noPr": null, "dependsOn": ["6.7"], "complexity": "judgment", "gate": null },
    { "task": "7.1", "ticket": "CAI-6311", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null }
  ]
}
```
