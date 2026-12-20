The build follows the Nov 20 ruling `freeze-exception-gate-and-move`. Each build lane requires its own `operator-request` allowlist entry during the freeze and normal lane-start approval. CAI-4139 is the parent and spec PR. Filing this checklist does not start a build. Mutation testing is paused until Web V1 ships.

## 1. Plane operation

- [ ] 1.1 Persist bulk move progress and recovery evidence
  - Build on the sidecar's durable state and authenticated connector request/reply patterns. Record operation and attempt IDs, source inventory under its durable managed-admission hold with earlier starts and resumes settled, and step evidence from the participant that performed the action. Prove lost first replies, competing moves, restart recovery, an unreadable source and admission races.
- [ ] 1.2 Reserve target capacity for bulk moves
  - Use CAI-4112 counts and CAI-3144 load admission as direct prerequisites. CAI-4168 consumes measured capacity through the shared placement guard after the explicit cutover. Own the interim sidecar config and reservation interface at the same admission boundary. Until then, use the configured cap and live counts. Cover explicit and automatic placement, unequal capacity, missing readings, ties and the race for the last slot. Release unused reservations after a bounded wait and convert confirmed starts to live occupancy.

## 2. Connector actions

Provider and connector helpers can be tested locally using disposable inputs. Task 3.1 wires their shared contract and composes them over the plane. Keep the Codex and Claude adapters in separate modules.

- [ ] 2.1 Wait for a safe stop on the source lane
  - Reuse connector agent observation and lifecycle controls. Hold new input, account for earlier accepted input, and verify the runtime, tracked commands and settled session files. Prove a running command finishes once, guessed idle or blocked state defers, and a retry does not stop a replacement lane.
- [ ] 2.2 Stage the Git worktree for a lane move
  - Use Git bundle, verification, ref and worktree commands with a configured repository and worktree mapping. Prove an unpushed branch tip travels without a push and detached HEAD is preserved, and dirty, conflicting or mismatched states leave existing work intact. Verify a real transfer between two disposable repositories.
- [ ] 2.3 Transfer Codex threads in the movement package
  - Reuse movement verification, connector Codex runtime resolution and native resume. Prove a real transferred thread resumes under its original ID, model and supported recorded settings, an unverified transfer cannot activate, and the source native resume surface stays fenced across a lost commit reply.
- [ ] 2.4 Preserve orchestrator links during lane relocation
  - Reuse the connector's stable agent identities, parent links and qualified roster. Own destination identity binding and revision-checked parent updates. Verify the effective parent when names collide, when an orchestrator moves with children on several nodes, including a disconnected child node, and when a write fails or races a reassignment.
- [ ] 2.5 Adapt the settled Claude mover to connector actions
  - Reuse the existing Claude movement logic with a bulk-only private prepare and recoverable publication step. Prove receipt ordering, equal paths on independent nodes, original ID and model, and interactive resume above 1 MiB of rewritten session data.
- [ ] 2.6 Relay move bundles within connector frame budgets
  - Reuse the admitted connector link and existing frame-budget and offset conventions. Prove intact transfer over several frames, interrupted delivery, bounded staging, and refusal of mismatched digest, length or operation identity.

## 3. Operator command

- [ ] 3.1 Coordinate lane moves through the plane
  - Own the shared wire delta and required action table checks. Compose the local connector helpers behind the authenticated sidecar and verify the source's final inventory and configured fleet service dependencies, including when the source is empty. Prove source loss before and after commit, safe pre-commit restoration, an uncertain target start, independent lane completion, and invalidation of the offline verdict when admission reopens.
- [ ] 3.2 Expose the bulk move command in the CLI
  - Reuse the authenticated local CLI relay and its progress reporting. Render one row per lane, the offline verdict, and the retry operation ID. Support release by operation ID and show pending verification. Exercise the built command across managed nodes with mixed providers, a partial result, and a verified empty source.

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "1.2", "ticket": null, "noPr": null, "dependsOn": ["1.1"], "complexity": "judgment", "gate": "none" },
    { "task": "2.1", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "2.2", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "2.3", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "2.4", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "2.5", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "2.6", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "3.1", "ticket": null, "noPr": null, "dependsOn": ["1.1", "1.2", "2.1", "2.2", "2.3", "2.4", "2.5", "2.6"], "complexity": "judgment", "gate": "none" },
    { "task": "3.2", "ticket": null, "noPr": null, "dependsOn": ["3.1"], "complexity": "standard", "gate": "none" }
  ]
}
```
