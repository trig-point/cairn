## ADDED Requirements

### Requirement: A machine has a mode that every start obeys

The host SHALL keep one mode per machine, normal, light or off, with its setter, the time it was set and an optional end time, and it MUST survive a restart. At the end time the mode MUST count as normal without further action. When a machine is off the host MUST refuse every new managed start, resume and restart on that machine before anything is created there, whoever asks. A light machine MUST allow at most two lanes, or its configured limit if that is lower, and no heavy command until the machine has a measured number for them, and it MUST refuse when its count is unknown. Both MUST hold without any configured lane limit. The relaunch of an admitted permission restart MUST NOT be refused. An agent that Cairn restores after an update or a reboot keeps its place, unless a move holds that lane. The move's own restore of a lane it stopped but never committed MUST pass too.

#### Scenario: Start on a machine that is off
- **WHEN** a lane start names a machine that is off
- **THEN** it is refused with the end time and the name of an eligible machine that has room, or with the statement that none has confirmed room

#### Scenario: End time passes
- **WHEN** the end time passes while Cairn is stopped, and Cairn starts again
- **THEN** the machine admits lanes as before the mode was set

#### Scenario: Automatic choice
- **WHEN** Cairn chooses a machine for a lane
- **THEN** a machine that is off is left out, and a light one is taken only when no normal one is eligible

#### Scenario: Mode set on the machine that runs the host
- **WHEN** the operator or the director turns that machine off
- **THEN** the answer names the host, the gateway and the agents that go on running there

### Requirement: One plane command covers the source inventory

Cairn SHALL accept one authenticated command to move every Cairn-managed agent on a named source, including standalone agents and orchestrators. Cairn MUST atomically associate the initial request ID with one operation, refuse reuse with different input, and allow at most one active move for the source. A move whose lanes are all settled, each moved with its owner confirmed or left in place by rule, or whose cancel is reconciled, MUST free its source for a next move, whatever the offline verdict says, and a replay of its first request MUST still return the finished operation. The command MUST take a duration and turn the source off for that time before it settles earlier starts and resumes and confirms the source inventory. The end of that time MUST NOT release a lane whose move is under way: until its owner is confirmed, the source MUST refuse every start that names the lane's session or thread, whichever path sends it, except the move's own restore. Lanes whose repository is configured to stay, Credit Genie's among them, and lanes whose repository cannot be read MUST be reported and left where they are. The command MUST be available to the director as an MCP tool, and it MUST accept an operation ID to recover interrupted work.

#### Scenario: Resume of a lane that is being moved
- **WHEN** the source is on again and somebody resumes a lane there, from the web, the CLI or a saved record, while its move is under way
- **THEN** the source refuses that start and the move goes on

#### Scenario: Second move from the same machine
- **WHEN** every lane of a move from a source is settled and the operator asks for another one from it
- **THEN** the second move starts, and the first request sent again returns the first operation

#### Scenario: Second move after a lane was left in place
- **WHEN** a move ended with "Keep source online." because a protected lane or a required service stays on the source, and the operator asks for another one from it
- **THEN** the second move starts

#### Scenario: Several lanes on one machine
- **WHEN** the operator requests a move from a connected source with Claude and Codex lanes
- **THEN** the plane records one operation covering every lane in the authoritative source inventory and proceeds without a manual export, import or commit for each lane

#### Scenario: Initial reply lost or a competing request arrives
- **WHEN** an identical request is retried after its reply is lost, or a second request targets a source with an active move
- **THEN** Cairn identifies the existing operation and starts no second move for the source

#### Scenario: Earlier admission was still starting
- **WHEN** a managed start or resume was accepted before the hold and its process has yet to appear
- **THEN** Cairn settles that action or confirms it cannot still start before trusting the inventory

#### Scenario: Operator cancels an incomplete move
- **WHEN** the operator cancels a move with an unresolved handoff
- **THEN** Cairn moves no further lane, reconciles the handoff and holds that lane until its owner is confirmed, reporting what needs retry when verification fails

#### Scenario: Director runs on the source
- **WHEN** the director that asked for the move runs on the source
- **THEN** it moves last, keeps its role and identity, and the move goes on while it is away

#### Scenario: Source inventory unavailable
- **WHEN** the source disconnects before its complete inventory is confirmed
- **THEN** Cairn reports that the inventory is unavailable and withholds the offline verdict

### Requirement: Placement respects destination choice and capacity

Cairn SHALL assign each lane to the eligible destination with the most remaining lane capacity, read again for each lane, or to the destination the operator names. A destination is eligible when it has the repository, the provider's sign-in and the permission mode. The source and any machine that is off are ineligible. Until measured-capacity enforcement is enabled under fleet-capacity-admission, the operator's per-machine cap supplies capacity. Where no cap is configured at all, the machine with the fewest occupied start slots per processor and an acceptable fresh load reading MUST be chosen. Publishing measurements does not enable enforcement. Once enabled, placement MUST use verified measured capacity through the shared guard and an operator cap can only lower a valid measured limit. Operator caps and destination load admission MUST still apply. Cairn MUST hold an ordinary start slot on the destination before it commits the source, keep it over a restart of the host, and release it when the move stops earlier. No slots are set aside for moves. A missing required capacity, count or load reading MUST be treated as unknown. A lane MUST have a named reason if placement cannot proceed.

#### Scenario: Operator places a lane explicitly
- **WHEN** a lane names a destination that is at capacity
- **THEN** the lane waits or remains on the source with the capacity reason and the command does not assign it elsewhere

#### Scenario: Automatic placement with concurrent requests
- **WHEN** eligible machines have different remaining capacity and a normal managed start and a bulk move contend for the last slot
- **THEN** the ordinary admission lets at most one of them in, and Cairn chooses again for a moved lane that was refused before its source was committed

#### Scenario: Unavailable destination reading
- **WHEN** a required capacity or count is unknown, or the load check refuses admission
- **THEN** the destination admits no lane from that attempt and the operator sees the specific reason

### Requirement: The stop waits a short time and names what is lost

Cairn MUST refuse new input with a retry message, including attempts to take over the lease, and account for every input accepted before the hold. It MUST wait up to 60 seconds for the current turn and its commands to finish, then interrupt the turn and end the exact process. It MUST NOT export the session before that process and every child that can write the session or the worktree have ended. The result MUST name what was cut off, and the moved agent MUST be told to check its last action before repeating it. Cairn MUST NOT replay a command.

#### Scenario: Command in flight
- **WHEN** a tracked command is running on one source lane and another lane is ready to move
- **THEN** the ready lane proceeds, and the busy lane is interrupted after 60 seconds and moved with a note on what was cut off

#### Scenario: A writer survives the stop
- **WHEN** the process or a child that can still write the session or the worktree cannot be shown to have ended
- **THEN** nothing is exported, the lane stays on the source, and the result names what still runs

### Requirement: Destination has the lane's working state

Cairn MUST verify the destination worktree at the source repository identity and exact commit, preserving its branch or detached HEAD before importing into that working directory. It SHALL transfer committed branch objects that the destination cannot fetch from the permitted remote, the staged changes, the unstaged changes and the untracked files that Git does not ignore. An unsupported worktree or a conflicting destination checkout MUST remain a visible per-lane failure without discarding source work.

#### Scenario: Unpushed branch
- **WHEN** the source worktree is clean and its branch tip exists only on the source
- **THEN** the destination worktree contains the same branch and exact commit before resume and no publishing push is needed

#### Scenario: Uncommitted work
- **WHEN** a file has a staged change and a further unstaged change, and another file is untracked
- **THEN** the destination has the same index, the same file contents and the untracked file, and the source keeps its own

#### Scenario: Conflicting checkout
- **WHEN** the destination has the branch at another commit or checked out elsewhere
- **THEN** Cairn names the conflict, changes no ref on the destination and preserves the source work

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

#### Scenario: Lane comes back to a machine it left
- **WHEN** a Claude lane moved from A to B, moves back to A and later leaves A again
- **THEN** each move resumes the whole conversation under its original session ID, and the marker of an earlier move blocks none of them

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

Cairn SHALL show one result for every inventoried lane, with its identity, source, destination when assigned, last confirmed step and the reason or next action when unresolved. The operation MUST report success only when all lanes are confirmed, a fresh complete inventory shows no agents and no saved lane that Cairn would still restore there while the source is off, and the source hosts no service required by the remaining fleet or the resumed lanes. It MUST return a nonzero CLI result when interrupted or unresolved and expose the operation ID for retry. A source confirmed empty, saved lanes included, satisfies the inventory requirement. Reopening source admission invalidates any prior offline verdict for that source.

#### Scenario: Complete move
- **WHEN** all destination lanes and links are confirmed, the inventory of the source, which is off, is empty and required services remain available
- **THEN** the command exits successfully and says “Source can go offline.”

#### Scenario: Empty source hosts a required service
- **WHEN** the source has no lanes but hosts the configured host-local corpus or another required fleet service
- **THEN** the command names the dependency and withholds the offline verdict

#### Scenario: Saved lane still to be restored
- **WHEN** no agent runs on the source and Cairn still holds a saved lane that it would restore there
- **THEN** the command names that lane and withholds the offline verdict

#### Scenario: Partial result or stale inventory
- **WHEN** any lane is unresolved, a required service remains on the source, or the final inventory is unreadable
- **THEN** the command lists the remaining actions and says “Keep source online.”
