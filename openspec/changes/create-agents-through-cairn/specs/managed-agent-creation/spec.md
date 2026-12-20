## ADDED Requirements

### Requirement: Managed lane commands share an authenticated resolver
`cairn lane prompt`, `cairn lane read` and `cairn lane close` SHALL resolve an exact agent ID, exact `<nodeId>/<laneName>`, or a bare name. Only a bare name SHALL require a complete authorized fleet view to prove uniqueness. A qualified name SHALL require a current view of the named node. The commands SHALL bind actions to the verified current managed occurrence and preserve existing launch, input and tooling routes, including existing-pane `--pane` and `check --ticket`.

Prompt SHALL preserve automation origin, the existing composer guard and lease admission without implicit takeover. It SHALL preserve the delivered, pending and accepted outcomes. Read and close SHALL be available only to an authenticated operator authorized for that target; member or lane credentials alone SHALL NOT grant access. Read SHALL reuse the bounded recent-pane reader behind the target check and SHALL NOT return a replaced target's text.

Close SHALL delegate to the existing Remote agent kill admission and settlement, including the session lease or the occurrence lease for a sessionless target. Taking another client's lease SHALL require an explicit takeover request through that path. Close SHALL report observed pane closure, agent death and surviving children separately using existing kill outcomes, and SHALL NOT modify worktrees.

#### Scenario: An authorized remote target is current (tasks 5.1 to 5.4)
- **WHEN** one of the lane commands resolves a current managed occurrence it can access
- **THEN** prompt reports the existing settlement, read returns bounded recent text and current state, or close reports the existing kill outcome for that occurrence

#### Scenario: Another client holds the kill lease (task 5.3)
- **WHEN** an authorized operator asks to close a sessionful or sessionless target under another client's lease without an explicit takeover request
- **THEN** the existing kill path refuses and leaves both the lease and the pane unchanged

#### Scenario: The kill target is replaced before the write (task 5.3)
- **WHEN** the verified occurrence is replaced after resolution or initial admission
- **THEN** the kill path refuses without closing the replacement's pane

#### Scenario: The daemon acknowledges a kill before settlement (task 5.3)
- **WHEN** the daemon accepts the close but process death is not yet confirmed
- **THEN** the command reports progress or the existing unresolved outcome and never reports successful termination from acknowledgement alone
- **AND** any observed surviving child is reported separately and the worktree is untouched

#### Scenario: A lane credential is not operator authority (tasks 5.2, 5.3)
- **WHEN** a caller has only member or lane credentials and asks to read or close a managed target
- **THEN** the command returns no pane content and issues no close

#### Scenario: Target resolution is not safe (tasks 5.1 to 5.4)
- **WHEN** a name is missing or ambiguous, a bare-name search has an incomplete fleet view, the target host is unreachable, or the occurrence is unproven or changed
- **THEN** the new command returns its target error without reading pane content, writing input or closing a pane

#### Scenario: An existing caller starts a lane in its pane (task 5.4)
- **WHEN** existing tooling uses the no-brief `--pane` form or the approval adapter
- **THEN** adding the new commands leaves its route unchanged

### Requirement: Cairn observes managed origin without enforcing it
The sidecar SHALL count existing automation input it can attribute by input family and current managed origin. The counter SHALL distinguish known unmanaged from unproven and SHALL NOT add a blocking call, reclassify existing human origin or change any input outcome.

#### Scenario: Automation writes to a known unmanaged agent (tasks 7.1, 7.4)
- **WHEN** an existing automation route targets an agent and a complete current lookup establishes that it is unmanaged
- **THEN** the sidecar counts the request without changing delivery or refusal

#### Scenario: The existing route supplies incomplete evidence (tasks 7.1, 7.4)
- **WHEN** the current launch marker is missing, an older peer cannot supply proof, or the lookup is unreadable
- **THEN** observation records unproven, not known unmanaged, and counts unanswered origin or unsupported routes separately without changing input behaviour
