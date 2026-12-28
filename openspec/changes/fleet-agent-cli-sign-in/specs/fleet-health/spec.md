## ADDED Requirements

### Requirement: Fleet Health shows current service readings

The web app SHALL offer an operator-only Fleet Health page from Fleet and from each member. It SHALL show the designated host, the served corpus, the configured inference gateway routes, and the feed of every admitted member. It SHALL show the designated host's machine under **Host**, apart from any other machine under **Members**, and SHALL show no **Members** section on a fleet of the host alone. A healthy host requires a current authenticated reply. A healthy feed requires current feed authority. A healthy corpus requires a bounded successful read through its active serving path. A reachable inference route requires a successful probe from its named machine to the configured balancer path and SHALL be distinct from provider credential acceptance. An own-login fleet SHALL show the gateway disabled and SHALL send no gateway probe. Future service types SHALL be representable without relying on new browser behavior for unknown types.

#### Scenario: A live host has an unavailable corpus

- **WHEN** the operator receives replies from the host but the corpus read fails
- **THEN** Fleet Health shows the host live and the corpus unavailable

#### Scenario: A member connects without a live feed

- **WHEN** a member's uplink is admitted but its feed is unavailable
- **THEN** Fleet Health keeps the member listed and shows its feed unavailable

#### Scenario: The inference route answers

- **WHEN** a probe reaches a configured balancer
- **THEN** Fleet Health names the probing member and route and reports reachability without claiming provider acceptance

### Requirement: Fleet Health shows each machine's free disk space

Each connector SHALL report the free space and size of the disk that holds its state, and of the disk its lanes work on when that is a separate disk. It SHALL send no folder path. Fleet Health SHALL show the space of every admitted machine and mark a disk below the limit as **Low**. The limit SHALL be the larger of a fixed size and a share of the disk, 20 GB and 5 percent unless the host's config says otherwise. A machine that is offline, a connector that reports no disk, a disk that cannot be read, and a reading that is too old SHALL show **Not read**. The director's `machines_read` tool SHALL give the same values.

#### Scenario: A disk is below the limit

- **WHEN** a machine reports less free space than the limit
- **THEN** its card shows the free space marked **Low**

#### Scenario: A disk cannot be read

- **WHEN** a machine is offline or its connector could not read the disk
- **THEN** its card shows **Not read** and no earlier value

### Requirement: Readings expire on silence and authority changes

The host and client SHALL share typed, versioned status through the static web contract and SHALL expose observation age, expiry, provenance and bounded reason codes. The host SHALL reject late readings from old connections, revoked members or changed bindings. The browser SHALL expire the host reading even when the connection appears open, mark dependent old readings stale on host loss, and wait for fresh evidence after reconnect. An older member or unavailable observation SHALL have an explicit upgrade, unknown or unavailable state. Historical values MAY be shown with their age.

#### Scenario: A cached dashboard loses contact

- **WHEN** the host stops replying and the current host reading expires
- **THEN** the page stops showing the host and any of its dependent cached readings as current

#### Scenario: A superseded member replies late

- **WHEN** a check from a previous connection or binding returns after reconnect or reconfiguration
- **THEN** its reply is discarded and does not replace the current reading

### Requirement: Fleet Health shows each configured credential context

For every configured Claude Code and Codex lane or review seat, Fleet Health SHALL show whether its CLI is installed, whether the actual launcher is qualified for the platform, version and policy, the effective auth mode, local sign-in where applicable, current provider credential acceptance and account when safely known. A generic CLI reading SHALL NOT establish review-seat readiness. A signed-in CLI with no current provider acceptance SHALL show **Signed in, unverified**. A seat unavailable on its platform SHALL show the reason independently of the CLI's sign-in state. New CLI families SHALL be shown as unsupported until qualified.

#### Scenario: A launcher uses a different credential store

- **WHEN** a generic CLI login check succeeds but the configured review launcher's required store has no qualifying login
- **THEN** that review seat does not show as ready and reports its own login reading

#### Scenario: Windows has a lane but cannot run the review seat

- **WHEN** the member-b reports a usable lane and its installed review launcher does not support Windows process containment
- **THEN** the page shows the lane's reading and the review seat's specific unsupported reason

#### Scenario: A pinned CLI updates

- **WHEN** a reported CLI version or managed policy no longer qualifies
- **THEN** Fleet Health shows the qualification issue separately from the observed login and offers no sign-in repair for that issue

### Requirement: Credential checks use current evidence without touching the store

The service SHALL prefer passive evidence from real lane and review operations or admission. A reading SHALL be scoped to the actual member, launcher, account context, auth mode, route, connection and credential generation. Routine probes SHALL be bounded, rate-limited, single-flight and read-only. They SHALL NOT take or write the credential lock. A calibration approval or generic successful process exit SHALL NOT prove provider acceptance. An explicit provider read that may refresh credentials SHALL run only as a separately authorized, bounded check with proven native serialization and no active work in that context. Where a generation cannot be tracked safely, observed acceptance SHALL apply only to the operation that saw it. Auth failures, repair start, scope changes and stale or late reports SHALL invalidate older acceptance.

#### Scenario: A seat is idle after local sign-in

- **WHEN** a positive local sign-in has no current credential acceptance
- **THEN** the seat shows signed in but unverified, and refreshing the page starts no model or credential-refresh request

#### Scenario: Authentication fails after a successful run

- **WHEN** the effective credential is explicitly rejected and an earlier accepted observation arrives late
- **THEN** the denial stands and the late acceptance is discarded

#### Scenario: The context cannot be checked read-only

- **WHEN** the status command would mutate the credential store or contend with a running seat
- **THEN** the routine probe is skipped and the reading remains unverified
