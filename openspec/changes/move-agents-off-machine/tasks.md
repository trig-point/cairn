Version 1, as the operator approved it on Dec 25, 2026. Nothing here is built before Web V1's own tickets. The stop (2.1) also waits for CAI-7063, which ends exactly the checked process; the machine mode does not need it. Credit Genie's lanes never leave the host Mac. A lane of version 1 runs Claude or Codex; Gemini follows after CAI-7051 and is reported as not moved until then. CAI-4139 is the parent of sections 1 to 3. Sections 4 to 6 hold the other open work of the project "Agent status, connections and moving lanes", so that the project has one plan. Mutation testing is paused until Web V1 ships.

## 1. Machine mode and plane operation

- [x] 1.1 CAI-4162 Persist bulk move progress and recovery evidence
  - Build on the sidecar's durable state and authenticated connector request/reply patterns. Record operation and attempt IDs, source inventory under its durable managed-admission hold with earlier starts and resumes settled, and step evidence from the participant that performed the action. Prove lost first replies, competing moves, restart recovery, an unreadable source and admission races.
- [ ] 1.2 CAI-4168 Cairn chooses the target machine for each moved lane (depends on: 1.1, 1.3, 2.2)
  - The machine with the most room at that moment that has the repository, the sign-in and the permission mode, read again for each lane, so the lanes spread out. With no cap configured, as today, room means the fewest occupied start slots per processor with an acceptable load. Which machine has the repository comes from the mapping of 2.2. Never the source or a machine that is off. Naming a target stays possible. No pool of slots is set aside for a move: each lane takes the ordinary start's own slot right before its source is committed. Cover unequal room, ties, a missing reading, a named target that is full, and a start that takes the last place first.
  - Right before the source is committed, take the ordinary start's own held slot on the target and save it with the move attempt. The target's start uses that slot. It is released when the move stops earlier. No pool of slots is set aside for moves.
  - `LaneReservations` deletes held rows when the host starts (`packages/sidecar/src/spawn/reservations.ts:300`). The host takes a move's slot again from the move record before it admits other starts. A move's slot must not make starts without `--managed` fail with "Previous starts are unresolved" (`:404`).
  - Rank by occupied start slots plus slots held but not yet visible. The running-lane count leaves orchestrators out: they count 0 there and 1 as a slot (`packages/sidecar/test/feed.test.mts:303`).
  - Check a fresh load reading and a positive processor count at the choice and again before the start. Windows has processor use instead of a load average.
  - A light machine is chosen only when no normal one is eligible. A target named by the operator passes the same checks.
- [ ] 1.3 CAI-7084 Each machine has a mode, normal, light or off, with an end time, and every start obeys it
  - First, useful alone, and the blackout of the move. One setting per machine in the host's lane database, one decision for reservation, placement and the last check before a start is sent. Also for a permission restart and the start-only canary, which skip the reservation today; the local resume is 1.3a. CLI and director MCP tool.
  - Off and light work without any lane limit in the configuration. Today `checkCapacity` returns early then. Light allows two lanes or the configured limit, whichever is lower, and no heavy command.
  - Count each running, starting or held lane once. If the count is unknown, light refuses.
  - Accept only normal, light and off for now, saved so that a share in percent can come later. There is no limit yet that a share could scale.
  - A permission switch is checked before the old process is stopped. The relaunch of an admitted switch is never refused, also not on a light machine that is full, because it replaces its own lane.
  - The start-only canary asks too. `cairn lane direct start` goes to Herdr without the host: the documentation and the answer of "off" name it as not covered.
  - Until automatic choice can name a machine with room, the refusal says that none has confirmed room.
- [ ] 1.3a CAI-7104 Resuming a lane on its own machine and the restore after an update ask the host about the mode (depends on: 1.3)
  - `cairn lane resume` asks the host before it sends the start to Herdr (`packages/connector/src/actions/executor.ts`, `resumeInPane`).
  - The restore after an update or a reboot passes, but only for the exact lane in the connector's saved launch record. 2.1 adds the check of a move's hold there. `unasked` alone is not proof: it marks every restart sweep (`packages/connector/src/restart-sweep.ts:567`).
  - When the host does not answer, a person's resume is refused with that reason; the restore after an update still runs.
- [ ] 1.4 CAI-7085 A menu on a machine in the bottom bar sets its mode (depends on: 1.3)
  - Show the mode the host confirmed. Read it again after a reconnect and when the end time passes. A failed save stays visible.
  - Tracked work reads the same mode for its count of free lanes.
- [ ] 1.5 CAI-7086 Reviews and approach checks leave a machine alone that is light or off (depends on: 1.3)
  - The number for heavy commands comes from CAI-4216. Until then light allows none.
  - Reviews and approach checks only: ask the mode when queued work is about to start, also for rounds started on the machine itself (`packages/cli/src/review-panel/command.ts:467`).
  - Light refuses them without waiting for CAI-4216. What runs is finished and shown, so that the operator sees when the machine is free.
- [ ] 1.5a CAI-7105 Heavy test runs leave a machine alone that is light or off (depends on: 1.3)
  - First name the program that really starts a heavy test run on a member machine. The push-check reader only lists entries (`packages/connector/src/push-checks.ts:58`).
  - That program asks for the mode before it gives out the slot, and says the reason and the end time.
- [ ] 1.5b CAI-7106 Our CI runner takes no new job while its machine is light or off (depends on: 1.3)
  - Our CI runner takes no new job while its machine is light or off. The job in progress is finished; a waiting job is not reported as failed.
  - The public CI runs on GitHub's machines and is not affected. `scripts/ci-runner.mts` only chooses where a job goes. First name the runner program on the machine and the repository that owns it, then pause it there, and prove that it takes jobs again at the end time.

## 2. Connector actions

Provider and connector helpers can be tested locally using disposable inputs. Task 3.1 wires their shared contract and composes them over the plane. Keep the Codex and Claude adapters in separate modules.

- [ ] 2.1 CAI-4161 Stop the source lane after a short wait and say what was cut off
  - After CAI-7063, whose stop it uses. Hold new input, account for earlier accepted input, wait up to 60 seconds, then interrupt and end the exact process. Nothing is exported while a process that can write the session or the worktree is alive. Prove that a command that ends in time runs once, that a longer one is cut and named, that a surviving child keeps the move pending, and that a retry does not stop a replacement lane.
  - Before the end, save a hold for this one lane on the source connector. It refuses every start that names the lane's session or thread ID: a start the host sends (resume in the web, `cairn lane start --resume`, `cairn lane reopen`), a resume on the machine, the restart sweep and a saved permission switch, also after a restart of the connector and without the host. Prove each path, with the source on again while the lane is still moving.
  - The saved permission switch comes with CAI-7069. Whichever of the two merges second brings the shared check and a test of a switch followed by a move.
  - Settle or cancel an open permission switch first.
  - The move's own claim blocks the permission switch whose stop it uses (`packages/sidecar/src/bulk-moves.ts:173`). The move gets its own admission by operation, lane and attempt; ordinary switches stay refused.
  - Record the process's children before the end and end them after it. Export only when every writer is gone. A lane waits when a running lane that is not part of the move uses its worktree; lanes of one move that share a worktree are stopped together (3.1b).
  - Try the cut in the middle of a turn on a throwaway conversation before building on it. CAI-7063 covers Claude at rest only.
  - A lane that was stopped and cannot move is restored by exactly this move, checked, and only then its hold is lifted.
- [ ] 2.1a CAI-7107 Stop a Codex lane for a move and prove nothing writes any more (depends on: 2.1)
  - Codex has no stop to reuse: end the exact process, with its children recorded first, and prove that nothing writes the thread or the worktree any more.
  - Try the cut in the middle of a turn on a throwaway thread first. Name what was cut.
- [ ] 2.2 CAI-4163 Bring the lane's code along: unpushed commits and uncommitted work
  - Use Git bundle, verification, ref and worktree commands with a configured repository and worktree mapping. Prove an unpushed branch tip travels without a push, detached HEAD is preserved, and a conflicting or mismatched state leaves existing work intact. The conversation comes first: uncommitted work is 2.2a. Verify a real transfer between two disposable repositories.
  - Committed work only: bundle, branch or detached HEAD, and the lane's subfolder in the worktree.
  - Uncommitted work is looked for before the stop and again after the lane settled. Until 2.2a is in, such a lane stays on the source with that reason.
  - A matching branch tip is not enough to use a checkout on the target: check its index and files, and keep existing work.
  - Name the ignored files that stay behind, for example `.env`.
- [ ] 2.2a CAI-7108 Uncommitted work travels with a moved lane: staged, unstaged and untracked (depends on: 2.2)
  - Carry staged, unstaged and untracked work as three parts, so that a file with a staged and a further unstaged change arrives as it was.
  - Prove it with two throwaway repositories, and with a conflict on the target that leaves both sides untouched.
- [ ] 2.3 CAI-4164 Transfer Codex threads in the movement package
  - Reuse movement verification, connector Codex runtime resolution and native resume. Rewrite the working directory, the workspace roots and the permission paths in the thread's records. Prove a real transferred thread resumes under its original ID, model and supported recorded settings, an unverified transfer cannot activate, and the source native resume surface stays fenced across a lost commit reply.
  - Prove that the source thread cannot be opened again by the connector's resume, by `codex resume` with its ID and in the picker, also after a lost reply and a restart.
  - Before the stop, check that the target can honor model, permissions and profile. Resume with a pinned profile is refused outside macOS (`packages/connector/src/actions/executor.ts:3976`).
- [ ] 2.4 CAI-4165 Preserve orchestrator links during lane relocation
  - Reuse the connector's stable agent identities, parent links and qualified roster. Own destination identity binding and the moved lane's own parent link. Verify the effective parent when names collide and when a write fails or races a reassignment. The lanes below a moved orchestrator are 2.4a.
  - The spawn handler always makes a new agent ID (`packages/sidecar/src/spawn/index.ts:1667`): add a way to bind the original one, only for a verified move.
  - Role, inbox and the director's designation are keyed by machine (`packages/sidecar/src/sender-identity.ts:289`). Carry them along; change the designation only if its saved value is still the one the move read, and check the director's tools at the new place.
- [ ] 2.4a CAI-7109 The lanes of a moved orchestrator follow it, on every machine (depends on: 2.4)
  - Children of a moved orchestrator on every machine get the new link, compared with the effective parent and revision at the time of writing. A newer reassignment by the operator stays. Cover children on several nodes, a disconnected one among them.
  - A child on a machine that is away is open work of the move, not a success.
- [ ] 2.5a CAI-7110 The Claude mover keeps late lines, lets a session come back and accepts paths of the other platform
  - Late lines: read the session again before the commit (`packages/movement/src/movement.ts:1645`, `:3808`).
  - A to B to A and one more departure: archive marker, retired files and the commit journal, which is keyed by session, with the earlier move (`:2652`, `:2709`, `:3788`).
  - Accept paths of the other platform in manifest, receipt and marker (`:1287`, `:1431`, `:2612`), and the same home path on two machines (`:173`).
  - Find the transcript by session ID, because an agent can have moved into another folder. A missing file-history or session folder is recorded as absent (`:1642`).
  - Prove Mac to Windows and back with a throwaway conversation.
- [ ] 2.5 CAI-4167 Adapt the settled Claude mover to connector actions (depends on: 2.5a)
  - Reuse the existing Claude movement logic with a bulk-only private prepare and recoverable publication step. Prove receipt ordering, equal paths on independent nodes, original ID and model, and interactive resume above 1 MiB of rewritten session data. The faults of today's mover come first, in 2.5a.
  - Before the stop, compare the agent-teams setting, model, permission mode and pinned profile with the target. A pinned Claude profile starts on macOS only (`packages/connector/src/claude-profile-launch.ts:195`).
  - Always resume in a managed pane; no separate headless probe at any size.
- [ ] 2.6 CAI-4166 Relay move bundles within connector frame budgets
  - Reuse the admitted connector link and existing frame-budget and offset conventions. Prove intact transfer over several frames, interrupted delivery, bounded staging, and refusal of mismatched digest, length or operation identity.
  - An interrupted transfer starts again under the same attempt. Resuming at an offset is not part of version 1.
  - Bound the staging space over all attempts together.

## 3. Operator command

- [ ] 3.1a CAI-7111 A move turns its source off, claims it once and lists every agent on it (depends on: 1.1, 1.3, 1.3a)
  - Turning the source off and claiming it is one step. `BulkMoves.begin` has no caller today, and its digest leaves the duration out (`packages/sidecar/src/bulk-moves.ts:61`): put the requested duration in, not the computed end.
  - The claim and the connector's machine-wide hold have no release today and refuse every start, also after the end time (`bulk-moves.ts:133`). From now on only the mode refuses starts on the machine, and the holds per lane protect the lanes. The active claim ends once every lane is settled, moved with its owner confirmed or left in place by rule, or once a cancel is reconciled (3.1b calls that release). It does not wait for the offline verdict; the operation record stays as history. Prove a second move from the same source, also after a protected lane stayed there, and a replay of the first request.
  - The inventory can only say "unknown" today (`packages/contract/src/fleet/uplink-wire.ts:1363`): build one that is complete, fresh and tied to the present "off". A saved lane that the restart sweep would still restore counts, also when Herdr lists no agent.
  - Lanes whose repository is on a configured list stay where they are, and so does a lane whose repository cannot be read. Credit Genie's repositories are on that list.
- [ ] 3.1 CAI-4169 Move one lane from the stop to the verified agent on the target, with retry (depends on: 1.2, 2.1, 2.1a, 2.2, 2.3, 2.4, 2.5, 2.6, 3.1a)
  - Own the shared wire delta and required action table checks. Compose the local connector helpers behind the authenticated sidecar. Prove source loss before and after commit, safe pre-commit restoration and an uncertain target start.
  - One lane from the stop to the verified agent on the target, with retry. Prove which side owns the lane before a retry, also when the reply of the target's start was lost: drop the reply after the dispatch and before the lane is in the feed, restart the host, and show one slot, the same attempt and no second start.
  - Pass along: session ID, worktree, launch route, name, agent ID, role, parent, ticket, permission mode, model, effort, the one-shot flag and the record of a paid key.
  - If the move stops before the source was committed, only its own restore passes the mode and the holds.
- [ ] 3.1b CAI-7112 Move every lane of a machine, cancel cleanly and say when the machine can go offline (depends on: 2.2a, 2.4a, 3.1)
  - All lanes one after the other, the director last. Cancel reconciles first and restores what was not committed. When every lane is settled, or the cancel is reconciled, the source's active claim is released, also when the answer is "Keep source online." Lanes of the move that share a worktree are stopped together.
  - "Source can go offline" needs a fresh complete inventory with zero agents and zero pending restores while the source is off, and no service on it that the fleet needs, also when there were no lanes at all. Turning the machine on again ends the verdict.
- [ ] 3.2 CAI-4170 Move all lanes off a machine with one command, in the CLI and as the director's MCP tool (depends on: 3.1b)
  - `cairn lane move-all <source> --for <duration> [--to <target>]`, with status, retry and cancel by operation ID. One row per lane, the offline verdict and what was cut off or left out. Exercise the built command and the tool across managed nodes with Claude and Codex lanes, a partial result, a protected lane and a verified empty source. The real try uses throwaway members and a throwaway repository, and each moved agent answers with a word from before its move.
  - Save the request ID, source, targets and duration before the first call, in the CLI and in the MCP tool, so that a lost first reply finds the same move.
  - The real try covers Mac to Windows, a reboot of the source in the middle, the original ID and the history.

## 4. Agents report their own state

- [ ] 4.1 CAI-4654 Capture fresh sign-in receipts for Claude Code and Codex. Waits: Web V1 is out.
- [ ] 4.2 CAI-4618 The connector receives agent reports, ties each to its start record and keeps the latest per agent. Waits: Web V1 is out.
- [ ] 4.3 CAI-4656 Persist ordered current readings from agent reports (depends on: 4.2)
- [ ] 4.4 CAI-4621 The connector forwards each agent's latest report to the sidecar, which holds it per agent (depends on: 4.3)
- [ ] 4.5 CAI-4622 Reports with an unknown event or shape are counted and shown by name, and an unchecked CLI version reads unverified (depends on: 4.2)
- [ ] 4.6 CAI-4623 A Claude Code agent started by Cairn reports through its hooks and status line, with the user's settings untouched (depends on: 4.2)
- [ ] 4.7 CAI-4624 Claude Code's reports become its state, session, model and effort (depends on: 4.3, 4.6)
- [ ] 4.8 CAI-4625 A Codex agent started by Cairn reports through its hooks, and its reports become its state (depends on: 4.3)
- [ ] 4.9 CAI-4657 Publish adapter validation counts and unverified versions (depends on: 4.5, 4.7, 4.8)
- [ ] 4.10 CAI-4627 An agent Cairn started is waiting or working because its own report says so, never because its screen matched (depends on: 4.7)
- [ ] 4.11 CAI-4629 An agent Cairn started is blocked because its report says so, and a live agent with an old report reads record-stale (depends on: 4.10)
- [ ] 4.12 CAI-4630 A prompt sent through Cairn is confirmed by the agent's own prompt-submitted report, with no screen read (depends on: 4.10)
- [ ] 4.13 CAI-4628 The page shows the model and effort of an agent's last answer, and "at start" only before the first one
- [ ] 4.14 CAI-4633 The web app shows an agent's live model and effort and words the record reasons (depends on: 4.9, 4.13)
- [ ] 4.15 CAI-4632 The nightly proves an agent started through Cairn is ready after sign-in and takes a prompt with no screen match (depends on: 4.8, 4.10)
- [ ] 4.16 CAI-4631 agent-config: remove the hooks that report agent state to herdr once Cairn's reports are live on every fleet machine (depends on: 4.8, 4.10)
- [ ] 4.17 CAI-4611 Capture what Antigravity CLI really sends through its status line and hooks. Waits: Web V1 is out.
- [ ] 4.18 CAI-4626 An Antigravity agent started by Cairn reports through its status line, and its reports become its state (depends on: 4.3, 4.17)
- [ ] 4.19 CAI-4658 Verify Antigravity reporting injection on a private launch (depends on: 4.6)
- [ ] 4.20 CAI-4659 Verify live Antigravity reports in Fleet (depends on: 4.9, 4.14, 4.18, 4.19)

## 5. Lane commands

- [ ] 5.1 CAI-4660 Resolve the verified managed lane for CLI commands. Waits: Web V1 is out.
- [ ] 5.2 CAI-4613 `cairn lane read` prints a lane's recent screen text and current state (depends on: 5.1)
- [ ] 5.3 CAI-4635 agent-config: lane-start, lane-amend and run-and-notify use the cairn lane commands instead of calling herdr (depends on: 5.2). Waits: CAI-4634 is merged.
- [ ] 5.4 CAI-4637 agent-config: skill documents tell agents to use the cairn lane commands, not herdr (depends on: 5.3)

## 6. Status on the page and connections

- [ ] 6.1 CAI-5138 Cairn Web and the host record every transport drop with its cause, the hop that failed and its duration. Waits: One real report has been read on the host; the code is merged.
- [ ] 6.2 CAI-5140 A transport drop shorter than the measured threshold that reconnects cleanly never shows in Cairn Web (depends on: 6.1). Waits: One day of reports from 6.1 sets the threshold.
- [ ] 6.3 CAI-2263 A Claude Code agent that asks a question in plain prose shows question, not waiting. Waits: Web V1 is out.
- [ ] 6.4 CAI-3563 Every "screen unreadable" reading is logged with why. Waits: Web V1 is out.
- [ ] 6.5 CAI-6042 The Fleet rail and pane header show when a lane stays working with no output. Waits: Web V1 is out and the operator picked the stall time.
- [ ] 6.6 CAI-7191 The start form lists a folder's past Gemini conversations too. Waits: Web V1 is out.
- [ ] 6.7 CAI-6950 When a fleet machine dies without warning, its agents can be recovered on another machine. Waits: Web V1 is out and the operator asks for it.
- [ ] 6.8 CAI-2468 Agents started outside Cairn get a Cairn agent ID and keep it across a session change, so they can join fleet groups. Waits: Web V1 is out.
- [ ] 6.9 CAI-3283 Orchestrators on the Mac and jetragon move into headless herdr sessions. Waits: Web V1 is out and the operator asks for it.

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "CAI-4162", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "1.2", "ticket": "CAI-4168", "noPr": null, "dependsOn": ["1.1", "1.3", "2.2"], "complexity": "judgment", "gate": "none" },
    { "task": "1.3", "ticket": "CAI-7084", "noPr": null, "dependsOn": [], "waitsFor": "Web V1 is out.", "complexity": "judgment", "gate": "none" },
    { "task": "1.3a", "ticket": "CAI-7104", "noPr": null, "dependsOn": ["1.3"], "complexity": "judgment", "gate": "none" },
    { "task": "1.4", "ticket": "CAI-7085", "noPr": null, "dependsOn": ["1.3"], "complexity": "standard", "gate": "none" },
    { "task": "1.5", "ticket": "CAI-7086", "noPr": null, "dependsOn": ["1.3"], "complexity": "judgment", "gate": "none" },
    { "task": "1.5a", "ticket": "CAI-7105", "noPr": null, "dependsOn": ["1.3"], "complexity": "judgment", "gate": "none" },
    { "task": "1.5b", "ticket": "CAI-7106", "noPr": null, "dependsOn": ["1.3"], "complexity": "judgment", "gate": "none" },
    { "task": "2.1", "ticket": "CAI-4161", "noPr": null, "dependsOn": [], "waitsFor": "Web V1 is out.", "complexity": "judgment", "gate": "none" },
    { "task": "2.1a", "ticket": "CAI-7107", "noPr": null, "dependsOn": ["2.1"], "complexity": "judgment", "gate": "none" },
    { "task": "2.2", "ticket": "CAI-4163", "noPr": null, "dependsOn": [], "waitsFor": "Web V1 is out.", "complexity": "judgment", "gate": "none" },
    { "task": "2.2a", "ticket": "CAI-7108", "noPr": null, "dependsOn": ["2.2"], "complexity": "judgment", "gate": "none" },
    { "task": "2.3", "ticket": "CAI-4164", "noPr": null, "dependsOn": [], "waitsFor": "Web V1 is out.", "complexity": "judgment", "gate": "none" },
    { "task": "2.4", "ticket": "CAI-4165", "noPr": null, "dependsOn": [], "waitsFor": "Web V1 is out.", "complexity": "judgment", "gate": "none" },
    { "task": "2.4a", "ticket": "CAI-7109", "noPr": null, "dependsOn": ["2.4"], "complexity": "judgment", "gate": "none" },
    { "task": "2.5a", "ticket": "CAI-7110", "noPr": null, "dependsOn": [], "waitsFor": "Web V1 is out.", "complexity": "judgment", "gate": "none" },
    { "task": "2.5", "ticket": "CAI-4167", "noPr": null, "dependsOn": ["2.5a"], "complexity": "judgment", "gate": "none" },
    { "task": "2.6", "ticket": "CAI-4166", "noPr": null, "dependsOn": [], "waitsFor": "Web V1 is out.", "complexity": "judgment", "gate": "none" },
    { "task": "3.1a", "ticket": "CAI-7111", "noPr": null, "dependsOn": ["1.1", "1.3", "1.3a"], "complexity": "judgment", "gate": "none" },
    { "task": "3.1", "ticket": "CAI-4169", "noPr": null, "dependsOn": ["1.2", "2.1", "2.1a", "2.2", "2.3", "2.4", "2.5", "2.6", "3.1a"], "complexity": "judgment", "gate": "none" },
    { "task": "3.1b", "ticket": "CAI-7112", "noPr": null, "dependsOn": ["2.2a", "2.4a", "3.1"], "complexity": "judgment", "gate": "none" },
    { "task": "3.2", "ticket": "CAI-4170", "noPr": null, "dependsOn": ["3.1b"], "complexity": "judgment", "gate": "none" },
    { "task": "4.1", "ticket": "CAI-4654", "noPr": null, "dependsOn": [], "waitsFor": "Web V1 is out.", "complexity": "judgment", "gate": "none" },
    { "task": "4.2", "ticket": "CAI-4618", "noPr": null, "dependsOn": [], "waitsFor": "Web V1 is out.", "complexity": "judgment", "gate": "none" },
    { "task": "4.3", "ticket": "CAI-4656", "noPr": null, "dependsOn": ["4.2"], "complexity": "judgment", "gate": "none" },
    { "task": "4.4", "ticket": "CAI-4621", "noPr": null, "dependsOn": ["4.3"], "complexity": "judgment", "gate": "none" },
    { "task": "4.5", "ticket": "CAI-4622", "noPr": null, "dependsOn": ["4.2"], "complexity": "standard", "gate": "none" },
    { "task": "4.6", "ticket": "CAI-4623", "noPr": null, "dependsOn": ["4.2"], "complexity": "judgment", "gate": "none" },
    { "task": "4.7", "ticket": "CAI-4624", "noPr": null, "dependsOn": ["4.3", "4.6"], "complexity": "standard", "gate": "none" },
    { "task": "4.8", "ticket": "CAI-4625", "noPr": null, "dependsOn": ["4.3"], "complexity": "judgment", "gate": "none" },
    { "task": "4.9", "ticket": "CAI-4657", "noPr": null, "dependsOn": ["4.5", "4.7", "4.8"], "complexity": "standard", "gate": "none" },
    { "task": "4.10", "ticket": "CAI-4627", "noPr": null, "dependsOn": ["4.7"], "complexity": "judgment", "gate": "none" },
    { "task": "4.11", "ticket": "CAI-4629", "noPr": null, "dependsOn": ["4.10"], "complexity": "judgment", "gate": "none" },
    { "task": "4.12", "ticket": "CAI-4630", "noPr": null, "dependsOn": ["4.10"], "complexity": "judgment", "gate": "none" },
    { "task": "4.13", "ticket": "CAI-4628", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.14", "ticket": "CAI-4633", "noPr": null, "dependsOn": ["4.9", "4.13"], "complexity": "standard", "gate": "none" },
    { "task": "4.15", "ticket": "CAI-4632", "noPr": null, "dependsOn": ["4.8", "4.10"], "complexity": "standard", "gate": "none" },
    { "task": "4.16", "ticket": "CAI-4631", "noPr": null, "dependsOn": ["4.8", "4.10"], "complexity": "mechanical", "gate": "none" },
    { "task": "4.17", "ticket": "CAI-4611", "noPr": null, "dependsOn": [], "waitsFor": "Web V1 is out.", "complexity": "judgment", "gate": "none" },
    { "task": "4.18", "ticket": "CAI-4626", "noPr": null, "dependsOn": ["4.3", "4.17"], "complexity": "standard", "gate": "none" },
    { "task": "4.19", "ticket": "CAI-4658", "noPr": null, "dependsOn": ["4.6"], "complexity": "judgment", "gate": "none" },
    { "task": "4.20", "ticket": "CAI-4659", "noPr": null, "dependsOn": ["4.9", "4.14", "4.18", "4.19"], "complexity": "judgment", "gate": "none" },
    { "task": "5.1", "ticket": "CAI-4660", "noPr": null, "dependsOn": [], "waitsFor": "Web V1 is out.", "complexity": "judgment", "gate": "none" },
    { "task": "5.2", "ticket": "CAI-4613", "noPr": null, "dependsOn": ["5.1"], "complexity": "judgment", "gate": "none" },
    { "task": "5.3", "ticket": "CAI-4635", "noPr": null, "dependsOn": ["5.2"], "waitsFor": "CAI-4634 is merged.", "complexity": "standard", "gate": "none" },
    { "task": "5.4", "ticket": "CAI-4637", "noPr": null, "dependsOn": ["5.3"], "complexity": "standard", "gate": "none" },
    { "task": "6.1", "ticket": "CAI-5138", "noPr": null, "dependsOn": [], "waitsFor": "One real report has been read on the host; the code is merged.", "complexity": "standard", "gate": "none" },
    { "task": "6.2", "ticket": "CAI-5140", "noPr": null, "dependsOn": ["6.1"], "waitsFor": "One day of reports from 6.1 sets the threshold.", "complexity": "standard", "gate": "none" },
    { "task": "6.3", "ticket": "CAI-2263", "noPr": null, "dependsOn": [], "waitsFor": "Web V1 is out.", "complexity": "standard", "gate": "none" },
    { "task": "6.4", "ticket": "CAI-3563", "noPr": null, "dependsOn": [], "waitsFor": "Web V1 is out.", "complexity": "standard", "gate": "none" },
    { "task": "6.5", "ticket": "CAI-6042", "noPr": null, "dependsOn": [], "waitsFor": "Web V1 is out and the operator picked the stall time.", "complexity": "standard", "gate": "none" },
    { "task": "6.6", "ticket": "CAI-7191", "noPr": null, "dependsOn": [], "waitsFor": "Web V1 is out.", "complexity": "standard", "gate": "none" },
    { "task": "6.7", "ticket": "CAI-6950", "noPr": null, "dependsOn": [], "waitsFor": "Web V1 is out and the operator asks for it.", "complexity": "judgment", "gate": "none" },
    { "task": "6.8", "ticket": "CAI-2468", "noPr": null, "dependsOn": [], "waitsFor": "Web V1 is out.", "complexity": "judgment", "gate": "none" },
    { "task": "6.9", "ticket": "CAI-3283", "noPr": "OPS", "dependsOn": [], "waitsFor": "Web V1 is out and the operator asks for it.", "complexity": "standard", "gate": "none" }
  ]
}
```
