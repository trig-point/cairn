## ADDED Requirements

### Requirement: Per-machine limits come from measurements
Cairn SHALL measure a versioned managed-lane workload on each production fleet node and publish the highest verified lane limit with its evidence and validity window. The fleet capacity view SHALL read the review-panel limit and spacing from CAI-4172. After measured enforcement is enabled, a configured lane ceiling SHALL only reduce a valid measured limit.

#### Scenario: Each production node has its own result
- **WHEN** repeatable lane calibration succeeds on the fleet host, the M5, the M1 and the member-b
- **THEN** each node has its own lane record with the measured limit and evidence

#### Scenario: The lane and panel measurements arrive independently
- **WHEN** the review service publishes valid panel calibration for a node with a known lane limit
- **THEN** the panel record reflects that review-service measurement
- **AND** absent panel calibration remains unknown even when lane calibration succeeds

### Requirement: Calibration isolates managed work
An operator-authorized maintenance window SHALL permit bounded trials on at most one node at a time even with a low or unknown ordinary cap. The authority SHALL exclude that node from ordinary starts and bulk-move reservations. It SHALL reconcile any existing dispatches and drain work outside the trial profile before the first trial dispatch. Expiry SHALL stop new trial dispatch while the hold remains through verified cleanup.

#### Scenario: Ordinary dispatch is already in flight
- **WHEN** a maintenance window opens with an ordinary launch awaiting confirmation
- **THEN** the trial waits for reconciliation and automatic ordinary placement can use other eligible nodes
- **AND** explicit starts and moves to the maintenance node refuse before dispatch

#### Scenario: A maintenance window expires with a trial agent still live
- **WHEN** the authorized window expires before cleanup is confirmed
- **THEN** no new trial dispatch is allowed and the node stays closed to ordinary starts and moves until cleanup is verified

#### Scenario: A controlled trial reaches an unsafe next level
- **WHEN** a maintenance trial runs above the ordinary cap, observes an unsafe next level and verifies cleanup
- **THEN** Cairn can publish its highest consecutively verified lower level
- **AND** regular managed starts remain held until trial agents and reservations are reconciled

#### Scenario: Calibration is interrupted or differs from the deployed profile
- **WHEN** a run is interrupted, a record is malformed or expired, or its workload or machine fingerprint differs from the applicable version
- **THEN** Cairn does not promote that result
- **AND** if no compatible valid measurement exists, the associated limit is unknown

### Requirement: Fleet observations retain their source and freshness
The sidecar SHALL report each node's live lanes, live agents, active agents, idle lanes, CPU and RAM, running review panels, research fan-outs, Actions runners and jobs, GitHub CI and push checks using the sources in the design. Each source SHALL independently distinguish verified zero from unknown. Within the current publisher session for a node and source, an older or duplicate observation MUST NOT replace a newer accepted observation. A newly admitted publisher session starts a new ordering sequence and superseded publishers cannot send observations. GitHub jobs outside the Cairn fleet SHALL appear only as fleet-level CI activity.

#### Scenario: A local source fails while the fleet feed is current
- **WHEN** the live lane inventory answers completely and the push-check ledger cannot be read
- **THEN** the lane count remains known and the push-check count is unknown with a reason

#### Scenario: A connector reconnects before its first full inventory
- **WHEN** the previous connector session ends and the new session has yet to deliver a complete inventory
- **THEN** Cairn treats its live counts as unknown until the new session supplies a complete snapshot
- **AND** a verified empty snapshot produces zero

#### Scenario: A still-fresh older sample arrives late
- **WHEN** an older reading from the same node and source arrives after a newer reading
- **THEN** the newer accepted reading continues to drive the view and admission

#### Scenario: Live inventory includes unclassified activity
- **WHEN** the inventory is complete and a live lane's activity is unknown
- **THEN** the lane remains in the known live count and the affected activity totals are unknown

### Requirement: Managed starts use the same capacity guard
Cairn SHALL guard CLI lane start, web spawn and bulk-move destination reservations at the shared managed admission boundary. Automatic placement SHALL choose the eligible node with the most spare lane slots, with an ascending stable node-ID tie break. Explicit placement SHALL either admit the requested node or refuse it. An ineligible node includes any node with an unknown applicable lane limit, live occupancy or load decision, a refused load check, no spare slot, a maintenance or evacuation hold, or unmet launch prerequisites. A machine that is switched off counts as held. A light machine SHALL be chosen only when no normal one is eligible. While measured enforcement is disabled and no lane limit is configured on any node, a bulk move places by the load rule of bulk-agent-move instead. Panel, research, Actions and push-check readings alone SHALL NOT determine lane admission.

#### Scenario: Reservations change the selected node
- **WHEN** one node has a limit of six, three live lanes and two reservations, and another eligible node has a limit of four and two live lanes
- **THEN** automatic placement selects the second node, which has two spare slots to the first node's one

#### Scenario: Equal spare slots
- **WHEN** eligible nodes have equal spare slots
- **THEN** automatic placement selects the node whose stable ID sorts first

#### Scenario: The operator lowers a cap below current occupancy
- **WHEN** an operator ceiling lowers the effective limit below current occupancy
- **THEN** existing agents remain available for control and Cairn refuses additional managed starts on that node

#### Scenario: The explicit target has no verified capacity
- **WHEN** the operator selects a node with missing, stale or unreadable lane capacity, live count or load decision
- **THEN** both CLI and web refuse before dispatch with the reason
- **AND** neither substitutes another node

#### Scenario: A managed orchestrator becomes visible
- **WHEN** a managed launch classified as an orchestrator appears in the live inventory
- **THEN** it replaces its reservation and continues to occupy one slot, separately from the reported lane count

#### Scenario: The automatic preview route changes
- **WHEN** the node available at start would use a different billing route from the web preview
- **THEN** the web client shows the current route for confirmation before any agent launches

### Requirement: A dispatched request occupies one managed slot until reconciled
The shared authority SHALL serialize selection and reservation across starts and bulk moves. A move SHALL use its held reservation for destination launch and SHALL release it on cancellation proved to be before dispatch. A reconciled managed launch SHALL continue to count against capacity until it exits, regardless of its displayed role. It SHALL retain the reservation across timeouts and restarts until it confirms the matching live lane or proves no launch can still occur. CLI and web SHALL retain one stable start ID per logical start and propagate it through retries and relays. The shared authority SHALL bind that ID to the authenticated caller. Retrying an earlier pre-dispatch refusal SHALL permit a new admission decision. Retrying a dispatched start SHALL read or reconcile the recorded outcome without retransmitting the mutation. Following a confirmed non-launch, a new start SHALL use a new logical start ID. The destination SHALL durably accept each dispatch attempt at most once before creating a pane and SHALL refuse consumed, revoked, unrecordable or superseded-session dispatches. The attempt identity SHALL match a live pane before a provider session appears and SHALL preserve an existing agent identity on resume.

#### Scenario: A move and a start race for the last slot
- **WHEN** a move and a CLI or web start ask for the final spare slot concurrently
- **THEN** at most one reserves it
- **AND** the other request does not dispatch to that node

#### Scenario: A move uses its own last-slot reservation
- **WHEN** a move has reserved the last slot on an eligible destination and is ready to launch
- **THEN** the destination launch uses that reservation without charging a second slot
- **AND** an abort before dispatch releases the reservation

#### Scenario: Start reply is lost before the live feed catches up
- **WHEN** the sidecar restarts after dispatch and the caller retries before the connector can prove the outcome
- **THEN** the existing reservation still counts and the retry cannot dispatch another agent
- **AND** the matching live occurrence later replaces the reservation exactly once

#### Scenario: The current connector session receives a duplicate attempt
- **WHEN** an already consumed or revoked attempt arrives under a new transport request ID on the current session
- **THEN** the destination refuses it before creating a second pane

#### Scenario: A resumed conversation appears before its session is reported
- **WHEN** the destination reports the pane for a resumed attempt while the provider session is still unknown
- **THEN** the attempt replaces its reservation once and the resumed conversation keeps its existing Cairn agent identity

#### Scenario: A superseded connector session replays a released dispatch
- **WHEN** the authority reconciles a dispatch and a superseded connector session replays it after the reservation is released
- **THEN** the target refuses the replay before creating a pane or starting an agent

### Requirement: Production cutover preserves charged slots
Cairn SHALL enable measured-capacity enforcement after verifying all four nodes' lane and panel records and the shared reservation path for CLI, browser and bulk moves. Cutover SHALL carry outstanding reservations into the measured-capacity calculation. After cutover a configured cap SHALL only lower a valid measurement.

#### Scenario: A verified measurement arrives before cutover
- **WHEN** a measurement is published before the operator enables measured enforcement
- **THEN** managed starts and bulk moves continue using the configured-cap policy with the same shared reservations

#### Scenario: A launch is pending at cutover
- **WHEN** the operator enables measured capacity as a managed dispatch is awaiting confirmation
- **THEN** the same reservation remains charged against the selected node until the dispatch is reconciled
- **AND** an invalid measured limit makes the node ineligible for a new managed start
