## ADDED Requirements

The requirements on key storage, key revocation, saved policy and readiness are not scheduled. See "Not scheduled" in the proposal.

### Requirement: Operators choose a mode for each provider

The operator-only Providers section SHALL show Claude, Codex, Muse and Antigravity. Each row SHALL show the saved enabled state and CLI or API mode, as well as the route, billing and readiness. Settings SHALL save modes in `provider-modes.json` beside the host install lock. Managed launch SHALL read the mode from that file independently of deployed config, browser state and keys. The sidecar SHALL authorize updates, check revisions and acknowledge only durable writes. The enabled switch SHALL stay read-only until the live deployment enforces provider policy.

#### Scenario: A choice follows the operator across browsers
- **WHEN** the operator saves a mode or enabled state and opens Settings in another browser
- **THEN** the second browser shows the saved choice and the other providers keep their states

#### Scenario: A stale update is refused
- **WHEN** a write uses a stale revision or cannot commit durably
- **THEN** the server reports the failure and keeps the previous confirmed policy effective when readable

#### Scenario: The selector ships before mode enforcement
- **WHEN** a version with the selector alone reads an absent mode
- **THEN** it shows CLI and leaves the fleet's current launch behavior in effect

#### Scenario: Setup seeds modes
- **WHEN** a new install initializes provider policy
- **THEN** it saves CLI for Claude, Codex and Muse and API for Antigravity
- **AND** an upgrade preserves explicit choices and verified incumbent routes

### Requirement: Settings saves provider API keys on the gateway host

An authenticated operator SHALL be able to add, replace or remove an owner-managed API-mode key in Settings. Gemini V1 pool writes SHALL use the CLIProxyAPI management API on the gateway machine outside Settings. Gemini Settings key writes SHALL wait for the unified encrypted secrets design. For owner-managed keys, the browser SHALL encrypt the write payload to the pinned gateway owner key, submit once over same-origin HTTPS and clear the field. Dashboard ingress SHALL validate the operator session and origin and forward the sealed write and a signed, single-use operator authorization over mutually authenticated TLS. The gateway owner SHALL accept the write only after verifying the ingress identity and authorization bound to the exact write. The gateway owner alone SHALL decrypt it and keep one encrypted active key per covered provider. The store and decryption credential SHALL be inaccessible to the sidecar, connectors and lane accounts, including lanes on the gateway host. The sidecar, Settings reads and write acknowledgements SHALL receive only safe status and opaque revision data. The sidecar SHALL have no access to plaintext, operator credentials or the gateway's write authentication material. Browser storage, deployed config, fleet messages, lane files, lane arguments, lane environments and logs SHALL contain no provider key from Settings. Disabling a provider or selecting another mode SHALL preserve both credentials and sign-ins.

#### Scenario: The operator saves a key and reopens Settings
- **WHEN** the authorized operator saves a key and reloads the page after a gateway restart
- **THEN** Settings shows whether the key is configured and the value is absent from response bodies and local browser storage
- **AND** the gateway can read the encrypted key under its service identity

#### Scenario: A lane runs on the gateway host
- **WHEN** a real lane on the gateway host attempts to read the store or access its decryption credential
- **THEN** the lane account is denied both and a gateway-account control can read the disposable key

#### Scenario: A key write cannot be authorized or confirmed
- **WHEN** a key request lacks a valid operator authorization, comes from the wrong origin or service, is altered or replayed, has a stale revision or fails to commit
- **THEN** the gateway owner refuses without returning or logging the key
- **AND** a failed write reports failure and preserves the last confirmed credential when readable

### Requirement: Key changes revoke the previous generation

For keys managed through Settings, the gateway SHALL persist the encrypted binding and increasing generation in one commit. Deletion SHALL retain the advanced generation with no key. At rotation or deletion commit, grants and open connections for the previous generation SHALL lose access. The gateway SHALL cancel old requests and close their streams, including CONNECT tunnels and WebSockets, before acknowledging the mutation. The sidecar SHALL invalidate readiness and unused launch authorizations for the old generation. Gateway dispatch SHALL check the durable generation even before the sidecar receives the change.

#### Scenario: A request follows rotation or deletion
- **WHEN** an old grant is used again after the key change commits, on the same keep-alive connection or a fresh one
- **THEN** the gateway refuses without contacting the provider and returns `provider-key-revoked` for recognized stale proof
- **AND** the old grant remains unusable after restart and after a new key is saved

### Requirement: Claude and Codex account actions write through to their balancers

The Claude and Codex rows SHALL list accounts held by TeamClaude and codex-lb respectively, using safe labels, sign-in state and available usage. Add, remove and re-login SHALL use the balancer's native account API over the host connection. The balancer SHALL remain the account owner. Re-login SHALL use the targeted sign-in flow and reuse agent-browser where qualified. The owner SHALL verify the same account before replacing credentials. Settings SHALL send no account email, upstream account identifier or provider token in reads, diagnostics or logs. Gateway client and review credentials SHALL have no account administration permission.

#### Scenario: The operator adds or removes one balancer account
- **WHEN** an authorized operator completes a supported account action
- **THEN** the owning balancer confirms the intended change and Settings reads back the resulting account list

#### Scenario: Re-login returns a different account
- **WHEN** a targeted flow returns a different identity or the attempt is stale, expired or already used
- **THEN** the owner refuses and keeps the existing account and its credentials

#### Scenario: A balancer action is unavailable
- **WHEN** the installed balancer lacks the required API or safe target binding, or its admin connection is down
- **THEN** Settings names the unavailable action and reports no mutation

### Requirement: Muse has one active account

The credential authority SHALL allow at most one active opaque binding for Muse. A native sign-in on another member SHALL require a verified match to the active binding. If equivalence cannot be proved, the operator SHALL explicitly replace the binding before selecting the new account. Replacement SHALL invalidate the old generation before admitting the new one.

#### Scenario: Two members try to bind different accounts
- **WHEN** two admitted members attempt to claim the same initial binding revision with different accounts
- **THEN** at most one account takes effect and the other request is refused

### Requirement: Readiness reflects current provider evidence

Settings and Fleet Health SHALL distinguish configuration, native sign-in, provider acceptance and stale evidence. A qualified adapter SHALL report authenticated inference success or authoritative auth denial for the matching provider, mode, target connection, lane attempt and credential generation. For Gemini gateway mode, readiness SHALL refer to the member route and client key. The sidecar SHALL expire evidence and invalidate it on disconnect, credential or route change, and auth denial. Opening or refreshing the view SHALL only read existing evidence.

#### Scenario: A configured key has no acceptance evidence
- **WHEN** an operator saves a key that has never been used for that binding
- **THEN** Settings shows it as configured and acceptance as unverified

#### Scenario: A member loses its verified context
- **WHEN** a member disconnects or its key generation changes before a result comes back
- **THEN** readiness is withdrawn and a late result for the old context cannot restore it

### Requirement: Host setup protects policy through activation and rollback

Host setup SHALL initialize policy once per deployment, preserving verified incumbent routes or explicit retirement. An initialized policy that cannot be read SHALL require authorized recovery under a launch hold. Recovery SHALL invalidate earlier selections and grants. Activation SHALL require current enforcement capabilities and a verified supervisor hold, and SHALL drain legacy launch ingress before reopening. The supervisor SHALL keep incompatible services stopped during rollback and restart.

#### Scenario: An incumbent route lacks proof
- **WHEN** a previously usable route has no authenticated proof of the same binding and billing
- **THEN** activation waits for qualification or explicit retirement

#### Scenario: Policy is lost after initialization
- **WHEN** initialized state is missing, malformed or belongs to another deployment
- **THEN** Settings reports policy unavailable and managed launches refuse until compatible recovery

#### Scenario: Rollback would lose enforcement
- **WHEN** a rollback would start a build that cannot enforce saved policy
- **THEN** managed launch services remain stopped across restart until compatible recovery
