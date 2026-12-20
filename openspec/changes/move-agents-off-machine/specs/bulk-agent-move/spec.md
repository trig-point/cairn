## ADDED Requirements

### Requirement: One plane command covers the source inventory

Cairn SHALL accept one authenticated command to move every Cairn-managed agent on a named source, including standalone agents and orchestrators. Cairn MUST atomically associate the initial request ID with one operation, refuse reuse with different input, and allow at most one active move for the source. Cairn MUST persist the hold at the managed admission boundary and settle earlier starts and resumes before confirming the source inventory. The hold remains until the operator releases the operation and every affected lane has a confirmed owner. The same command MUST accept an operation ID to recover interrupted work.

#### Scenario: Several lanes on one machine
- **WHEN** the operator requests a move from a connected source with Claude and Codex lanes
- **THEN** the plane records one operation covering every lane in the authoritative source inventory and proceeds without a manual export, import or commit for each lane

#### Scenario: Initial reply lost or a competing request arrives
- **WHEN** an identical request is retried after its reply is lost, or a second request targets a source with an active move
- **THEN** Cairn identifies the existing operation and starts no second move for the source

#### Scenario: Earlier admission was still starting
- **WHEN** a managed start or resume was accepted before the hold and its process has yet to appear
- **THEN** Cairn settles that action or confirms it cannot still start before trusting the inventory

#### Scenario: Operator releases an incomplete move
- **WHEN** the operator abandons a move with an unresolved handoff
- **THEN** Cairn reconciles the handoff and holds admission until every lane's owner is confirmed, reporting what needs retry when verification fails

#### Scenario: Source inventory unavailable
- **WHEN** the source disconnects before its complete inventory is confirmed
- **THEN** Cairn reports that the inventory is unavailable and withholds the offline verdict

### Requirement: Placement respects destination choice and capacity

Cairn SHALL accept operator-selected destinations or automatically assign to the eligible destination with the most remaining lane capacity after live counts and in-progress reservations. The source and any other machine under a source admission hold are ineligible. Until measured-capacity enforcement is enabled under fleet-capacity-admission, the operator's per-machine cap supplies capacity. Publishing measurements does not enable enforcement. Once enabled, placement MUST use verified measured capacity through the shared guard and an operator cap can only lower a valid measured limit. Operator caps and destination load admission MUST still apply. Ordinary managed starts and bulk moves MUST reserve capacity atomically at the same admission boundary. A missing required capacity, count or load reading MUST be treated as unknown. A lane MUST have a named reason if placement cannot proceed.

#### Scenario: Operator places a lane explicitly
- **WHEN** a lane names a destination that is at capacity
- **THEN** the lane waits or remains on the source with the capacity reason and the command does not assign it elsewhere

#### Scenario: Automatic placement with concurrent requests
- **WHEN** eligible machines have different remaining capacity and a normal managed start and a bulk move contend for the last slot
- **THEN** the plane uses confirmed capacity, counts and reservations, admits at most one lane to that slot, and recalculates eligibility and remaining capacity for the other lane

#### Scenario: Unavailable destination reading
- **WHEN** a required capacity or count is unknown, or the load check refuses admission
- **THEN** the destination admits no lane from that attempt and the operator sees the specific reason

### Requirement: Stop waits until the lane is idle

Cairn MUST refuse new input with a retry message, including attempts to take over the lease, and account for every input accepted before the hold. It MUST confirm that earlier input finished or was cancelled, the current turn and tracked commands finished, and the provider's session files settled before it stops the lane and exports the session. If safe stop cannot be proven before the wait expires, the lane MUST stay on the source with a reason and a retry action.

#### Scenario: Command in flight
- **WHEN** a tracked command is running on one source lane and another lane is ready to move
- **THEN** the ready lane can proceed and the busy lane waits until the command finishes and safe stop is verified

#### Scenario: Idle state is uncertain
- **WHEN** Cairn lacks positive evidence that it can stop the lane safely at the deadline, including when the session is waiting for approval or tool state is unreadable
- **THEN** it leaves the lane on the source, reports why, and restores ordinary lane input

### Requirement: Destination has the lane's working state

Cairn MUST verify the destination worktree at the source repository identity and exact commit, preserving its branch or detached HEAD before importing into that working directory. For a clean worktree it SHALL transfer committed branch objects that the destination cannot fetch from the permitted remote. A dirty or unsupported worktree or a conflicting destination checkout MUST remain a visible per-lane failure without discarding source work.

#### Scenario: Unpushed branch
- **WHEN** the source worktree is clean and its branch tip exists only on the source
- **THEN** the destination worktree contains the same branch and exact commit before resume and no publishing push is needed

#### Scenario: Dirty or conflicting worktree
- **WHEN** the source has staged, unstaged or untracked work, or the destination has a conflicting checkout
- **THEN** Cairn identifies the worktree issue, preserves existing work, and leaves the lane running for retry after correction if the issue was discovered before stop

### Requirement: Connector transport verifies complete bundles

The plane MUST relay move bundles over admitted connector links within the connector frame budgets. It MUST bind each chunk and receipt to the authorized operation, lane, attempt, and node pair. Cairn MUST reserve bounded staging space before transfer, enforce the announced size, and confirm the expected digest and byte count before import. Transfer bytes MUST remain private to the authorized move participants and stay out of logs.

#### Scenario: Large bundle interrupted in transit
- **WHEN** a bundle exceeds the connector's frame budget and a connector drops partway through
- **THEN** the command reports an incomplete transfer and can retry until the exact bundle is staged and verified

#### Scenario: Insufficient staging space
- **WHEN** the destination cannot reserve enough space for the bundle
- **THEN** it refuses to stage the bundle and reports a retryable reason for the lane

### Requirement: Provider resume preserves identity

Claude lanes MUST preserve the existing verified move, including its hash after path rewriting, original session ID, recorded model and source marker. Bulk transfer MUST stage and verify the Claude files privately, persist the destination receipt, and publish to the ordinary resume path only after confirming source commit. Codex lanes MUST move the verified thread records, resume with the original thread ID, recorded model, and supported recorded launch settings, and fence the source's native resume handle before activation. Both providers MUST use the destination's configured access and resume in a managed pane. The original session must satisfy the destination connector's resume contract before source stop.

#### Scenario: Codex opens the transferred thread
- **WHEN** a supported Codex lane moves across machines
- **THEN** the destination resumes the original thread in the verified worktree with the recorded model, and a stale native resume on the source cannot start that thread

#### Scenario: Identical paths on separate machines
- **WHEN** independent node-local storage on the source and target uses the same Claude home or worktree path
- **THEN** the bulk move accepts the identical path strings and verifies each path on its own node

#### Scenario: Claude session above 1 MiB
- **WHEN** rewritten Claude session files total more than 1,048,576 bytes
- **THEN** Cairn skips headless resume and observes the original session ready for input in the managed destination pane before reporting the lane moved

#### Scenario: Interactive resume needs input
- **WHEN** interactive resume presents an action the operator must take
- **THEN** the result points to the destination pane, reports the action, and withholds the offline verdict until the lane is confirmed

#### Scenario: Verification or support fails
- **WHEN** a bundle fails verification, the target cannot resume with a required launch setting, the provider is unsupported, or the source resume fence cannot be established
- **THEN** no destination session activates and the result names the failed check

### Requirement: Orchestrator identity survives relocation

Cairn SHALL bind each lane's original stable identity at the destination and preserve its existing orchestrator reference or standalone state and MUST verify the effective destination link. If the orchestrator moves, Cairn MUST establish the affected link set from authoritative records and update the links to the same identity at its new node, preserving newer operator changes. A missing node inventory leaves the result unresolved until the links can be verified.

#### Scenario: Parent on another node
- **WHEN** the lane's orchestrator stays on another machine and the destination has an orchestrator with the same name
- **THEN** the moved lane still resolves to its original orchestrator

#### Scenario: Parent moves too
- **WHEN** a moved orchestrator has lanes on the source and on other machines
- **THEN** each affected lane resolves to the same orchestrator at its new node, and an unconfirmed link prevents success

### Requirement: Retry preserves confirmed work and single ownership

Cairn SHALL persist recoverable per-lane progress and verify each uncertain step against the responsible machine before repeating it. Cairn MUST verify destination admission and resume prerequisites before committing the source. The target MUST stay inactive until source stop and source commit are confirmed. Each provider MUST expose durable source commit evidence for retry. A retry MUST preserve confirmed moves and MUST NOT create a second runnable copy. If a failure stopped the source before commit, Cairn MUST restore that lane and its input once it confirms an unchanged source resume handle and an inactive destination.

#### Scenario: Transfer fails after the source lane stops
- **WHEN** a pre-commit failure leaves the target inactive and the original source resume handle intact
- **THEN** Cairn restores the same source lane, verifies it before reporting restoration, and records why the move needs retry

#### Scenario: Source sleeps before commit
- **WHEN** the destination has staged files and the source sleeps before source commit is confirmed
- **THEN** the target stays inactive and retry reconciles the original attempt after reconnection

#### Scenario: Source sleeps after durable commit
- **WHEN** the plane already has proof of source commit and the source drops before target activation
- **THEN** retry can continue on the original destination, while the offline verdict still requires its final source check

#### Scenario: Reply lost after target activation
- **WHEN** target activation succeeds but its reply is lost
- **THEN** retry identifies the existing destination lane by stable identity and does not launch a second process

### Requirement: The result states whether the source can go offline

Cairn SHALL show one result for every inventoried lane, with its identity, source, destination when assigned, last confirmed step and the reason or next action when unresolved. The operation MUST report success only when all lanes are confirmed, a fresh complete inventory shows no agents remaining under the source admission hold, and the source hosts no service required by the remaining fleet or the resumed lanes. It MUST return a nonzero CLI result when interrupted or unresolved and expose the operation ID for retry. A confirmed empty source satisfies the inventory requirement. Reopening source admission invalidates any prior offline verdict for that source.

#### Scenario: Complete move
- **WHEN** all destination lanes and links are confirmed, the held source inventory is empty and required services remain available
- **THEN** the command exits successfully and says “Source can go offline.”

#### Scenario: Empty source hosts a required service
- **WHEN** the source has no lanes but hosts the configured host-local corpus or another required fleet service
- **THEN** the command names the dependency and withholds the offline verdict

#### Scenario: Partial result or stale inventory
- **WHEN** any lane is unresolved, a required service remains on the source, or the final inventory is unreadable
- **THEN** the command lists the remaining actions and says “Keep source online.”
