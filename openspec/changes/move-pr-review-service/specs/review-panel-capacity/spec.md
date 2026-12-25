## ADDED Requirements

### Requirement: The number of panels is proven per machine
Every machine that runs reviews, native Windows included, SHALL have its number of concurrent panels proven with real, due reviews that overlap, before its `connector.reviewPanelSlots` setting stays above 1. The setting MAY be raised for the run itself. The limits for free memory and swap SHALL be written down before the run. The measured numbers SHALL be recorded on the measurement ticket.

#### Scenario: A machine passes
- **WHEN** the named number of panels overlap, every reviewer answers, none runs out of time, free memory and swap stay within the limits, and no process, place or credential file is left behind
- **THEN** the setting stays at that number and the measured numbers are recorded

#### Scenario: A machine does not pass
- **WHEN** a limit is crossed, a reviewer fails or something is left behind
- **THEN** the setting goes back to its earlier value and the reason is recorded

### Requirement: A calibration step stays safe and separate
A calibration run SHALL raise a node's limit only from a valid step. It SHALL keep its load within its own reservation and its artifacts out of production review history.

#### Scenario: A step cannot establish safe capacity
- **WHEN** the safety stop trips, overlap is unproven, or missing samples or upstream failures invalidate a step
- **THEN** escalation stops, the report records the reason and evidence, and the invalid step cannot raise the node's limit

#### Scenario: An active measurement crosses a safety threshold
- **WHEN** the safety stop trips during a calibration step
- **THEN** the harness stops dispatch, cancels and drains its active calibration load, and verifies cleanup and host recovery before releasing the maintenance reservation

#### Scenario: A calibration panel reviews a production PR head
- **WHEN** a calibration run uses the same PR head as a stored production review
- **THEN** calibration artifacts use separate run identities and no calibration write changes production review history

### Requirement: The review service enforces panel admission
The service SHALL enforce the node's measured concurrency and spacing across all panel callers. It SHALL reserve a slot before launching seats. A round's or judge's reservation SHALL end with the process that runs the review, without a restart: that process holds a lock the operating system frees when it ends, and the reservation is over once the lock is free, the machine has restarted, or the reservation's end time has passed. A calibration reservation SHALL be released only after verifying that the prior launch never started or has terminated. A round's time SHALL start when it has its slot. A wait for a slot SHALL end after 60 minutes without starting a seat. The seats' credentials SHALL last through both the wait and the run. When calibration is unknown and ownership is known, it SHALL allow up to the number of panels the machine's `connector.reviewPanelSlots` setting names, 1 without the setting, whatever seats each panel has, and with at least 30 seconds between starts when that number is above 1. A judge SHALL take no panel slot; only another running judge or a calibration step refuses it. Unknown local ownership SHALL prevent starts. An approved calibration run SHALL use an exclusive, bounded maintenance reservation. A safety stop or reservation expiry SHALL stop calibration dispatch and cancel active calibration work. Regular starts SHALL remain blocked until calibration processes have exited and recovery is verified.

#### Scenario: Concurrent callers contend for the last slot
- **WHEN** drydock and the approach panel request the last slot together and the spacing interval has elapsed
- **THEN** only one request starts and the other observes a wait until capacity and spacing permit it

#### Scenario: The launcher stops after reserving a slot
- **WHEN** the process that runs a round or judge ends, however it ends
- **THEN** the next caller gets the slot, stops the reviewers it can identify, and records an accepted request without a result as ended

#### Scenario: A review runs past its end time
- **WHEN** a review is still running after the end time of its reservation
- **THEN** the slot is free for the next review, and the late one stores no result and says that it ran past its end time

#### Scenario: A calibration launcher stops after reserving a slot
- **WHEN** the service restarts with a calibration reservation whose launch outcome is unresolved
- **THEN** it recovers the live run if found, releases the slot if evidence proves no live panel can still own it, or keeps it reserved and reports unknown ownership

#### Scenario: Unrelated processes run while a launch ends
- **WHEN** a calibration launch's recorded processes, their process groups and their sessions are gone, and no process descends from them
- **THEN** the launch counts as terminated, also while other processes run whose origin cannot be traced

#### Scenario: A process of the launch is still running
- **WHEN** a process is in a recorded group or session of a calibration launch, or descends from one that is
- **THEN** the launch does not count as terminated until that process has ended

### Requirement: Fleet consumers receive panel capacity and activity
The review service SHALL publish calibration and active panel count through the authenticated connector and sidecar, keyed by stable fleet node ID. Calibration SHALL include maximum concurrent panels, minimum start spacing, measurement time, expiry, workload and roster versions, and evidence reference. Calibration SHALL be unknown when absent, invalid, expired or incompatible with the node, workload or roster. Activity SHALL carry its own sender timestamp and be unknown when absent, unreadable, stale or disconnected. The receiver SHALL evaluate calibration expiry using its own clock. Each value SHALL be evaluated independently. The uncalibrated setting SHALL publish unknown calibration. A consumer SHALL derive no headroom from an unknown value. The receiver SHALL stamp activity arrival using its own clock. If the sender timestamp is later than arrival or the sample is at least 30 seconds old, activity SHALL be unknown. Otherwise, its remaining lifetime SHALL be 30 seconds minus its age at arrival. The receiver SHALL verify node identity, workload and roster versions on reconnect and on every accepted update.

#### Scenario: A calibration no longer matches the roster
- **WHEN** a node reports a fresh count of zero and the calibration's roster version has changed
- **THEN** CAI-2492 receives an unknown limit and a known count of zero

#### Scenario: A calibration expires while activity remains fresh
- **WHEN** a calibration expires and a new activity observation reports zero
- **THEN** the receiver reports an unknown limit and a known count of zero

#### Scenario: An activity sample arrives late
- **WHEN** a sample arrives 29 seconds after its sender timestamp
- **THEN** activity becomes unknown one second after arrival, even if calibration is still valid

#### Scenario: The activity link goes away
- **WHEN** a connector disconnects after reporting a nonempty active panel count
- **THEN** activity is unknown and a still-valid cached calibration can be displayed with its evidence
