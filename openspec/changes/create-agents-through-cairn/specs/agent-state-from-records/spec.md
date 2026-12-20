## ADDED Requirements

### Requirement: Reporting binds typed facts to a current launch
The connector SHALL accept reporting only from a supported launch with local socket authorization, private occurrence proof and a verified matching process and root session. It SHALL persist and forward only the typed fields named in the design. It SHALL NOT use the reports to change readiness, permission, input admission or prompt acceptance.

#### Scenario: A report belongs to an earlier launch (tasks 2.3, 2.4, 2.6, 7.4)
- **WHEN** receipt or replay names a superseded launch, retired session, wrong process or subagent
- **THEN** no current fact changes, even when the stable ID is the same

#### Scenario: Receipt proof cannot identify the current occurrence (tasks 2.3, 7.4)
- **WHEN** the current process or root session cannot be verified
- **THEN** the connector does not publish the report as bound and does not change input policy

### Requirement: Reporting configuration is per launch and fail-open
Reporting SHALL be off by default. Only qualified opt-in test launches SHALL receive per-launch configuration and the private carrier. They SHALL NOT edit the user's settings or weaken managed launch policy. The reporter SHALL read at most 64 KiB, send at most 4 KiB per frame and finish within 500 ms or the existing lower limit, measured from the command's first executable line and excluding Node startup and the user's status command. If the lower limit has already elapsed when config loads, the reporter SHALL exit immediately. It SHALL NOT wait for durable writes or issue a permission decision.

#### Scenario: An unavailable or malformed receipt (tasks 2.2, 2.3, 2.5)
- **WHEN** the connector is unreachable or the hook input is unreadable or oversized
- **THEN** the reporter exits successfully within its limit and counts a fixed diagnostic when possible without retaining the payload

#### Scenario: A status-line wrapper invokes the original command (tasks 1.3, 3.2, 3.7, 3.8)
- **WHEN** a reporting test launch has an existing status-line command or the reporter is missing
- **THEN** the original command's output or built-in status line remains unchanged, and the user's settings files are untouched

### Requirement: Ordered report facts do not imply readiness
The connector SHALL retain independent readings and source positions per current occurrence and root session. Unknown, late or malformed input SHALL NOT replace newer facts. It SHALL record qualified interruption or failure without inferring idle from a missing event. Each closed agent kind SHALL declare the facts it can report, with independent coverage of every kind and fact.

#### Scenario: A report stream is interrupted (tasks 2.4, 2.6, 3.1, 3.3, 3.4)
- **WHEN** a turn is interrupted, fails without Stop, or the transport recovers after an uncertain interval
- **THEN** the normalized record does not infer idle or completion and the existing input path remains unchanged

#### Scenario: An event or version is not supported (tasks 2.5, 2.7, 3.5, 3.6, 3.8, 4.4)
- **WHEN** a report is unrecognized or outside its verified version range
- **THEN** the fleet counts the receipt by kind and safe event label or fixed bucket and marks the version unverified
- **AND** Muse remains explicitly without a source and no report fact is invented

### Requirement: Model and effort identify the source of each value
Cairn SHALL publish verified live model and effort independently when reported and SHALL mark verified launch values as at start. It SHALL preserve current launch fields and existing requested, observed or unknown display when no verified report adds information.

#### Scenario: A qualified model update arrives (tasks 3.3, 3.4, 3.8, 4.3, 4.4)
- **WHEN** a supported report supplies a changed model or effort, or a Codex turn supplies a model changed before that turn
- **THEN** the user sees the new reported value without a restart or a change to prompt readiness

#### Scenario: A display observation has uncertain order (tasks 2.6, 4.3)
- **WHEN** report order for model or effort cannot be verified
- **THEN** the display does not present the observation as live and the recorded launch and restart inputs stay unchanged

#### Scenario: Codex has no live effort report (tasks 4.3, 4.4)
- **WHEN** a managed Codex lane reconnects without a live effort reading
- **THEN** the verified value from its current launch is marked at start if available, without guessing a live value
