## Purpose

Let operators and orchestrators read the current 5-hour and weekly usage for each Claude and Codex account from anywhere in the fleet.

## ADDED Requirements

### Requirement: Read account usage where the provider runs

For each configured provider, Cairn SHALL collect usage on the connector on the provider's gateway machine. Only the designated node's current authenticated control connection SHALL be accepted as a source. Plane clients SHALL read the resulting fleet snapshot without contacting either dashboard.

#### Scenario: A provider runs on another fleet machine

- **WHEN** the plane and gateway run on different machines and the designated gateway connector sends current usage
- **THEN** the plane returns those readings to authorized clients without requiring dashboard network access or credentials on the plane host

#### Scenario: Only the designated current connection supplies usage

- **WHEN** an unassigned node, a replaced connection, a revoked machine or an older revision sends a usage snapshot
- **THEN** it cannot replace current usage
- **AND** a provider whose designated connection is absent or incompatible is unavailable

#### Scenario: A provider has no configured source

- **WHEN** the fleet has no usage source assigned for a provider
- **THEN** the plane identifies that provider as unconfigured

### Requirement: Dashboard access stays local and read-only

To read usage, Cairn SHALL contact only the TeamClaude status and codex-lb account reads and the read-only codex-lb guest login, over configured gateway-machine loopback, with the following on-demand exceptions. An authenticated machine request with `limits: true` MAY ask Google through the Gemini balancer. With explicit Muse opt-in and connector support, it MAY also ask Meta through a helper on the gateway machine. The helper reads `dca_token` from the read-only CLIProxyAPI auth volume, uses it only for the fixed Meta request, and discards the returned key. Only normalized percentages, window timestamps and fixed statuses may enter the Muse reading. Muse requests stop on refusal or uncertain delivery until container restart or state-file deletion and run at most once every 30 minutes. The operator's account actions are a separate client with its own login, under the provider-settings change. The connector SHALL read the guest password only from an owner-only regular file and hold any session cookie in memory. Vendor secrets, raw replies and vendor account identities SHALL stay out of plane messages, user config values, command arguments, environment variables and diagnostics.

#### Scenario: A usage endpoint points to a local relay client port

- **WHEN** an assigned source points at a loopback port that this connector uses to forward model traffic
- **THEN** the reader refuses the endpoint before opening a connection
- **AND** a separate eligible native dashboard port can still be read on the same machine

#### Scenario: TeamClaude requires a proxy key

- **WHEN** a configured local TeamClaude deployment requires proxy authentication
- **THEN** Cairn uses the configured gateway client key only on the status read and never publishes it

#### Scenario: Codex needs a dashboard session

- **WHEN** the account read requires authentication and a valid private guest password file is present
- **THEN** the connector confirms an authenticated guest session and attaches its cookie only to the account read
- **AND** it follows no redirects and sends no request to any reset or management route

#### Scenario: The credential file is missing, unsafe or replaced

- **WHEN** the connector cannot establish on a poll that the configured file is a private regular file owned by its service identity
- **THEN** the reader sends no dashboard request or usage update and clears the cached session and pending retransmission
- **AND** the plane expires the previous reading on its receipt deadline

### Requirement: Report independently measured windows with safe labels

A successful inventory SHALL contain one row per account. Each row SHALL carry its provider, a safe dashboard label or an explicit missing-label state, and its last successful observation time. Each window SHALL carry percent used on the 0 to 100 scale, UTC reset time and upstream measurement time when supplied, or an explicit unavailable state without numeric values.

Each row SHALL also carry one account state from a closed list. A row without it, or with a balancer's own status word, SHALL be refused.

- `active`: signed in and not refused, as far as the balancer reported last. An account with used-up quota is active.
- `sign-in-required`: the operator has to sign in again.
- `refused`: the provider refused the account, its key or its billing, also for a temporary hold.
- `off`: the operator took the account out of use. A cordoned account may finish its conversations.
- `unknown`: the balancer reported something Cairn does not know.

The state is what the balancer last saw. After a balancer restart, new tokens or the end of a hold, an account reads `active` until its next refused request. Cairn SHALL NOT guess past that.

#### Scenario: An account needs a new sign-in

- **WHEN** a balancer reports that an account's sign-in was rejected
- **THEN** the row carries `sign-in-required` and Settings shows `Needs sign-in` under its label
- **AND** the row carries the quota windows that the balancer still gives; a signed-out Codex account has none

#### Scenario: An account is refused, turned off or unrecognized

- **WHEN** a row's state is `refused`, `off` or `unknown`
- **THEN** Settings shows `Access refused`, `Turned off` or `State unknown` under its label
- **AND** an `active` row shows no such line

#### Scenario: One balancer value is unrecognized

- **WHEN** one account carries a status, error code or field value the connector does not know
- **THEN** only that row is `unknown`
- **AND** the connector logs the provider and the number of unknown rows when that number changes, never the value

#### Scenario: A connector of another usage version

- **WHEN** the connector and the plane speak different usage versions
- **THEN** that connector's providers are unavailable with reason `incompatible`

#### Scenario: Claude reports fractional consumption

- **WHEN** TeamClaude returns an Anthropic account with valid 5-hour and weekly fractions used and epoch-millisecond reset times
- **THEN** the snapshot multiplies each fraction by 100 and expresses its reset as ISO UTC

#### Scenario: Codex reports remaining capacity

- **WHEN** codex-lb returns valid remaining percentages for its 300-minute and 10,080-minute windows
- **THEN** the snapshot subtracts each from 100 and uses the corresponding reset time
- **AND** it labels the row with the account's alias only when the alias is safe to publish and omits the raw ID, email and display name fields

#### Scenario: A label cannot be published safely

- **WHEN** the source label is missing, matches a vendor identity, looks like an email address, or is a Codex account without an alias
- **THEN** the row uses `Label unavailable` and preserves any valid window data
- **AND** separate accounts with the same safe label or marker keep separate rows

#### Scenario: A valid idle window has no reset

- **WHEN** a window has a valid percentage and its source reports no reset because the window has not started
- **THEN** Cairn preserves the percentage and reports no reset time
- **AND** the idle window is not an error

#### Scenario: Only one window can be verified

- **WHEN** a window has missing or malformed fields, a percentage outside its allowed range, an unsupported duration or a malformed measurement time
- **THEN** only that window is unavailable
- **AND** a measured zero in the other window remains zero

### Requirement: Distinguish stale readings, unavailable sources and empty inventories

The plane SHALL expire a provider when its last qualifying receipt is older than three polling intervals on the plane clock. The source read time SHALL remain visible. An upstream reading past its freshness deadline SHALL be visibly stale. A failed read, expired provider snapshot or missing designated connection SHALL make the provider unavailable. Provider unavailability SHALL carry the last successful read time when known, without usage values.

#### Scenario: A successful poll returns old usage

- **WHEN** the connector can read the provider but a verified window measurement is too old or its reset time has passed
- **THEN** the plane marks that window stale and returns the last measured values with their timestamps

#### Scenario: The dashboard omits the quota measurement time

- **WHEN** a valid window has a percent and reset time but the source omits when it measured the quota
- **THEN** the plane reports the window values with measurement age unknown and keeps the successful read time

#### Scenario: A new provider read fails

- **WHEN** a configured provider times out, returns an invalid inventory or fails authentication
- **THEN** the plane returns unavailable for that provider without percentages and preserves the independent result for the other provider

#### Scenario: An old sample is replayed after reconnect

- **WHEN** a designated connector reconnects after its previous observation expires
- **THEN** the plane reports unavailable until it accepts a new observation

#### Scenario: A heartbeat cannot make an old observation current

- **WHEN** a live connector repeats an old revision or sends a heartbeat without a new successful source observation
- **THEN** the provider receipt deadline does not move
- **AND** expiry makes the provider unavailable without returning the old usage values

#### Scenario: A successful poll returns no accounts

- **WHEN** the provider successfully returns an empty inventory
- **THEN** the plane reports zero accounts and the latest successful read time

#### Scenario: A provider recovers with a changed inventory

- **WHEN** a successful read follows a failure and an account is absent from the new complete inventory
- **THEN** the plane returns the new inventory without that account

### Requirement: Expose one authenticated usage snapshot

The plane SHALL offer a read-only usage request to authenticated operators and authorized orchestrators. `cairn usage` and the `account_usage_read` tool of a director or an orchestrator SHALL consume that snapshot contract and report both providers' states. `cairn usage` SHALL print one summary line per provider, saying how many of the accounts that share the work can take requests, followed by one indented line per account; `cairn usage --json` SHALL print the snapshot alone. The tool SHALL return the same summary beside the JSON, and a lane SHALL NOT be given the tool. JSON SHALL use ISO UTC. The reply SHALL also say, beside the snapshot, which balancers are installed and the name of the machine each runs on; after a move of the gateways that is the machine the host record names. The web Usage page SHALL show no accounts and no readings: it SHALL link each installed balancer's own page and name the machine it opens on. When none is installed it SHALL show only the line `No shared accounts in use`, and while it cannot tell it SHALL NOT say that.

#### Scenario: A host without a gateway

- **WHEN** no balancer is installed
- **THEN** the Usage page shows one line, `No shared accounts in use`, with no line per provider and no fault

#### Scenario: The page links the installed balancers

- **WHEN** an operator opens the Usage page on a host with installed balancers
- **THEN** each has one link to its own page, with the name of the machine it opens on
- **AND** a balancer that is not installed has none

#### Scenario: An orchestrator reads a pool with one account full

- **WHEN** an orchestrator reads usage while one of a provider's three working accounts is full
- **THEN** the summary line says that 2 of 3 accounts can take requests and when the full one has room again

#### Scenario: A caller lacks fleet read access

- **WHEN** an unauthenticated, unauthorized or revoked caller requests usage
- **THEN** the plane refuses it without disclosing labels or readings

#### Scenario: The CLI receives a degraded snapshot

- **WHEN** the plane returns a valid snapshot with an unavailable configured provider, including a provider expired with reason `stale`
- **THEN** `cairn usage --json` emits that snapshot as JSON and exits 2
- **AND** when the plane request fails, it exits 1 with a diagnostic on stderr and no snapshot on stdout

#### Scenario: One account window is unavailable

- **WHEN** all configured providers were read fresh and an account has an unavailable, stale or unknown-age window
- **THEN** `cairn usage --json` prints the snapshot with the window state and exits 0

#### Scenario: An account is signed out

- **WHEN** all configured providers were read fresh and an account's state is not `active`
- **THEN** `cairn usage --json` prints the snapshot with that state and exits 0

#### Scenario: CLI inputs are malformed

- **WHEN** command input or arguments are malformed
- **THEN** the CLI exits 64 without emitting a snapshot
