Version 1, as the operator approved it on Dec 25, 2026. Nothing here is built before Web V1's own tickets and before CAI-7063, which ends exactly the checked process. Credit Genie's lanes never leave the host Mac. A lane of version 1 runs Claude or Codex; Gemini follows after CAI-7051 and is reported as not moved until then. CAI-4139 is the parent. Mutation testing is paused until Web V1 ships.

## 1. Machine mode and plane operation

- [x] 1.1 CAI-4162 Persist bulk move progress and recovery evidence
  - Build on the sidecar's durable state and authenticated connector request/reply patterns. Record operation and attempt IDs, source inventory under its durable managed-admission hold with earlier starts and resumes settled, and step evidence from the participant that performed the action. Prove lost first replies, competing moves, restart recovery, an unreadable source and admission races.
- [ ] 1.2 CAI-4168 Cairn chooses the target machine for each moved lane (depends on: 1.1, 1.3)
  - The machine with the most room at that moment that has the repository, the sign-in and the permission mode, read again for each lane, so the lanes spread out. With no cap configured, as today, room means the fewest running lanes per processor with an acceptable load. Never the source or a machine that is off. Naming a target stays possible. No reservations: the start goes through the ordinary admission, and a refusal before the source is committed means choosing again. Cover unequal room, ties, a missing reading, a named target that is full, and a start that takes the last place first.
- [ ] 1.3 CAI-7084 Each machine has a mode, normal, light or off, with an end time, and every start obeys it
  - First, useful alone, and the blackout of the move. One share per machine in the host's lane database, one decision for reservation, placement and the last check before a start is sent. Also for `cairn lane resume`, a permission restart and the start-only canary, which skip the reservation today. CLI and director MCP tool. If routing the local resume through the host takes the pull request past 800 lines, that part goes first on its own.
- [ ] 1.4 CAI-7085 A menu on a machine in the bottom bar sets its mode (depends on: 1.3)
- [ ] 1.5 CAI-7086 Reviews, approach checks, heavy test runs and our CI runner leave a machine alone that is light or off (depends on: 1.3)
  - The number for heavy commands comes from CAI-4216. Until then light allows none.

## 2. Connector actions

Provider and connector helpers can be tested locally using disposable inputs. Task 3.1 wires their shared contract and composes them over the plane. Keep the Codex and Claude adapters in separate modules.

- [ ] 2.1 CAI-4161 Stop the source lane after a short wait and say what was cut off
  - After CAI-7063, whose stop it uses. Hold new input, account for earlier accepted input, wait up to 60 seconds, then interrupt and end the exact process. Nothing is exported while a process that can write the session or the worktree is alive. Prove that a command that ends in time runs once, that a longer one is cut and named, that a surviving child keeps the move pending, and that a retry does not stop a replacement lane.
- [ ] 2.2 CAI-4163 Bring the lane's code along: unpushed commits and uncommitted work
  - Use Git bundle, verification, ref and worktree commands with a configured repository and worktree mapping. Prove an unpushed branch tip travels without a push, detached HEAD is preserved, staged, unstaged and untracked work arrives as it was, and a conflicting or mismatched state leaves existing work intact. The conversation comes first: past 800 lines, uncommitted work is split off. Verify a real transfer between two disposable repositories.
- [ ] 2.3 CAI-4164 Transfer Codex threads in the movement package
  - Reuse movement verification, connector Codex runtime resolution and native resume. Rewrite the working directory, the workspace roots and the permission paths in the thread's records. Prove a real transferred thread resumes under its original ID, model and supported recorded settings, an unverified transfer cannot activate, and the source native resume surface stays fenced across a lost commit reply.
- [ ] 2.4 CAI-4165 Preserve orchestrator links during lane relocation
  - Reuse the connector's stable agent identities, parent links and qualified roster. Own destination identity binding and revision-checked parent updates. Verify the effective parent when names collide, when an orchestrator moves with children on several nodes, including a disconnected child node, and when a write fails or races a reassignment.
- [ ] 2.5 CAI-4167 Adapt the settled Claude mover to connector actions
  - Reuse the existing Claude movement logic with a bulk-only private prepare and recoverable publication step. Prove receipt ordering, equal paths on independent nodes, original ID and model, and interactive resume above 1 MiB of rewritten session data. Two faults of today's mover belong here: it reads the session once and commits without another look, so lines written in between stay behind (`packages/movement/src/movement.ts:1645`, `:3808`), and a session that comes back to a machine it left meets the marker and the retired files of its first departure (`:2652`, `:3788`). Prove A to B to A and one more departure.
- [ ] 2.6 CAI-4166 Relay move bundles within connector frame budgets
  - Reuse the admitted connector link and existing frame-budget and offset conventions. Prove intact transfer over several frames, interrupted delivery, bounded staging, and refusal of mismatched digest, length or operation identity.

## 3. Operator command

- [ ] 3.1 CAI-4169 Coordinate lane moves through the plane (depends on: 1.1 to 1.3 and 2.1 to 2.6)
  - Own the shared wire delta and required action table checks. Compose the local connector helpers behind the authenticated sidecar and verify the source's final inventory and configured fleet service dependencies, including when the source is empty. Prove source loss before and after commit, safe pre-commit restoration, an uncertain target start, independent lane completion, invalidation of the offline verdict when the machine is turned on again, and a director on the source that moves last.
- [ ] 3.2 CAI-4170 Move all lanes off a machine with one command, in the CLI and as the director's MCP tool (depends on: 3.1)
  - `cairn lane move-all <source> --for <duration> [--to <target>]`, with status, retry and cancel by operation ID. One row per lane, the offline verdict and what was cut off or left out. Exercise the built command and the tool across managed nodes with Claude and Codex lanes, a partial result, a protected lane and a verified empty source. The real try uses throwaway members and a throwaway repository, and each moved agent answers with a word from before its move.

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "CAI-4162", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "1.2", "ticket": "CAI-4168", "noPr": null, "dependsOn": ["1.1", "1.3"], "complexity": "judgment", "gate": "none" },
    { "task": "1.3", "ticket": "CAI-7084", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "1.4", "ticket": "CAI-7085", "noPr": null, "dependsOn": ["1.3"], "complexity": "standard", "gate": "none" },
    { "task": "1.5", "ticket": "CAI-7086", "noPr": null, "dependsOn": ["1.3"], "complexity": "judgment", "gate": "none" },
    { "task": "2.1", "ticket": "CAI-4161", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "2.2", "ticket": "CAI-4163", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "2.3", "ticket": "CAI-4164", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "2.4", "ticket": "CAI-4165", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "2.5", "ticket": "CAI-4167", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "2.6", "ticket": "CAI-4166", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "3.1", "ticket": "CAI-4169", "noPr": null, "dependsOn": ["1.1", "1.2", "1.3", "2.1", "2.2", "2.3", "2.4", "2.5", "2.6"], "complexity": "judgment", "gate": "none" },
    { "task": "3.2", "ticket": "CAI-4170", "noPr": null, "dependsOn": ["3.1"], "complexity": "standard", "gate": "none" }
  ]
}
```
