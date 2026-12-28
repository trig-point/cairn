## ADDED Requirements

### Requirement: Cairn preserves review history
Cairn SHALL open the existing configured review database on its data host and preserve the existing history, schema compatibility and review read contracts. The data host SHALL fence mutations to the selected writer during cutover and rollback. All paths that open a writable handle SHALL participate in that boundary or be closed and lose write access before ownership transfers. The retained read path SHALL open read-only handles.

#### Scenario: Existing history survives the writer switch and rollback
- **WHEN** a populated live database is cut over, a round is recorded through Cairn, and the writer is rolled back
- **THEN** historical and new rounds, seats, findings, judgments and legacy records remain visible through their existing reads without duplication

#### Scenario: An old process attempts a write after ownership changes
- **WHEN** an old writer tries to mutate history after cutover or rollback transferred its authority
- **THEN** the write is blocked by the selected-writer check or by the process losing write access, and history remains unchanged

#### Scenario: Configured history cannot be verified
- **WHEN** the configured database is missing, unreadable or incompatible, or the old and new readers and writers resolve to different files
- **THEN** cutover is refused and the current service remains selected

### Requirement: The data host writes durable history receipts
The data host SHALL write the operation receipt in the same SQLite transaction as the affected history row. Later mutations SHALL preserve earlier receipts. A derived answer, such as the recorded risk answer for a commit, SHALL need no operation receipt.

#### Scenario: A committed write loses its acknowledgement
- **WHEN** a write commits, the data host restarts after losing the reply, and a later operation changes the same row
- **THEN** the original operation receipt is still readable and the later update remains intact

### Requirement: Callers switch during a planned pause
The installed Cairn runtime SHALL serve drydock and the approach panel with compatible command, result and MCP contracts. Each start SHALL carry a caller-chosen request ID. A retry of an accepted start SHALL return the existing run. A deliberate new start SHALL use a new ID. During cutover and rollback, the service SHALL refuse new starts with “Review service is switching, retry in a few minutes.” It SHALL drain or cancel running work and verify cleanup before transferring writer ownership. It SHALL resume starts after verifying the selected runtime and history reads.

#### Scenario: A caller retries an accepted start
- **WHEN** a caller submits a start using the same request ID as an already accepted start
- **THEN** the service returns the existing run. A deliberate new start uses a new ID.

#### Scenario: A request arrives during the pause
- **WHEN** drydock or the approach panel requests a new run while the service is switching
- **THEN** the caller receives the switching message and no run starts until the caller retries after the pause

#### Scenario: Cleanup is unverified at the end of the pause
- **WHEN** the service cannot verify that outgoing runs and writable handles have closed
- **THEN** it aborts the transfer and resumes starts once it verifies the old writer's authority

#### Scenario: A judge reads a checkout that exists only on the execution node
- **WHEN** a review judge needs evidence from that checkout
- **THEN** it verifies the checkout locally and persists its history through the configured data host

#### Scenario: Both callers use an installed Cairn release
- **WHEN** the supported Cairn release is active and the old source checkout is absent from runtime resolution
- **THEN** drydock can run a panel, record and read back its round, and the approach panel can return its decision artifact

### Requirement: Seat launches use the existing provider routes
Gateway seats SHALL use the yo gateway. Direct API seats SHALL use the existing per-provider credentials through their existing provider launchers. CLI seats SHALL use their existing logins. Provider keys SHALL stay outside Cairn. A route outage SHALL mark the affected seat unavailable. Account selection SHALL remain fixed for the run.

#### Scenario: A selected seat's route is down
- **WHEN** the yo gateway or a selected seat's direct provider route is unavailable
- **THEN** that seat reports unavailable and the other selected seats use their configured routes
