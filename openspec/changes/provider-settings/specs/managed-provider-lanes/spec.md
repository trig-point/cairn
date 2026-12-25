## ADDED Requirements

The requirements on owner-managed API keys, callers outside a lane and managed Muse are not scheduled. See "Not scheduled" in the proposal.

### Requirement: One registry provides the four agent adapters

The connector SHALL use one adapter per supported kind for launch route, billing, start and continuation, identity and safe readiness. Each adapter SHALL declare CLI and API modes. CLI mode SHALL use the qualified native sign-in or current subscription route. Owner-managed API mode SHALL use the gateway host's Settings key. Gemini API mode SHALL use CLIProxyAPI and the selected member's Gemini client key. An unsupported operation or unqualified mode SHALL return an explicit refusal. The connector SHALL refuse to start if the registry does not match the supported contract kinds.

#### Scenario: Claude and Codex migrate to the adapter
- **WHEN** a current Claude or Codex lane starts or resumes in CLI mode
- **THEN** it uses its current configured gateway or own-login route with the same launch arguments and billing

#### Scenario: An adapter cannot start the selected mode
- **WHEN** the target cannot supply the selected provider and mode
- **THEN** it refuses with a named reason and selects no other mode, account or route

### Requirement: All managed entry points enforce the selected provider route

Operator web starts, Cairn CLI and agent relay starts, managed placement and delegation, and Cairn resumes and restarts SHALL use the same eligibility and authorization. Before start the caller SHALL receive the exact route and known billing, or an explicit unconfirmed status. The caller SHALL submit a current selection even when only one is offered. The selection SHALL bind caller, provider, mode, billing route, credential binding and generation, target connection, policy revision and expiry. For Gemini, the binding SHALL describe the selected member route or native sign-in. CLIProxyAPI chooses the upstream key independently for inference. The server SHALL validate it and issue authorization for one operation, lane or workspace and attempt. The connector SHALL redeem immediately before launch, after teardown or resume checks. The sidecar SHALL order redemption with durable policy writes. Staged legacy ingress SHALL be drained during activation.

#### Scenario: Off commits before a restart can redeem
- **WHEN** the durable Off commit precedes final redemption after teardown
- **THEN** no replacement process starts

#### Scenario: Off commits after redemption
- **WHEN** the exact attempt has already redeemed its authorization
- **THEN** that attempt is in flight and a retry, reconnect or coordinator restart cannot replay it

#### Scenario: A displayed selection becomes stale
- **WHEN** the mode, route, bill, member connection or binding changes before launch
- **THEN** Cairn refuses the stale selection or authorization and requires a current one

### Requirement: API requests use the provider key only on the inference gateway host

Each owner-managed API adapter SHALL give the CLI a local route through the existing gateway transport, with OS permissions limited to the intended lane. Gemini V1 uses the separate Antigravity requirement below. The connector SHALL hold the route proof. The issuer SHALL run only under the dedicated CAI-5247 gateway owner account, based on CAI-5112 and separate from the operator's OS account and the lane and connector accounts. Issuance SHALL require a single-use launch redemption from the authenticated sidecar service. An expiring lane grant SHALL bind the authenticated member connection, lane, attempt, provider and key generation. Owner-only OS permissions SHALL protect the private issuer endpoint and grant records from native and WSL lanes on the gateway host, including through mounts or interoperability. Cairn SHALL refuse the route if the installed identities cannot provide this isolation. Lane and connector processes SHALL have no automatic elevation to the gateway owner.

The gateway SHALL check current grant proof against the authenticated pairing for every HTTP request. It SHALL disregard identity claims in request headers and check the durable key generation before upstream dispatch. After CONNECT admission, the gateway SHALL terminate the inner TLS, check each request inside the tunnel, and open separate upstream TLS. For WebSockets, the gateway SHALL check admission on upgrade and again on each application message. The gateway SHALL stop forwarding in both directions, cancel in-flight work and close both sides of affected connections on grant revocation, expiry or generation change. It SHALL strip route proof and client authentication, apply the provider key only to outgoing upstream TLS requests or handshakes, and refuse unapproved destinations, methods, paths and redirects. Cairn SHALL set the route on every start and continuation. A failed route or provider request SHALL surface without a direct connection, other account or alternate route.

#### Scenario: An API-mode lane on a remote member sends a model request
- **WHEN** its authorized CLI sends an allowed request to the selected route
- **THEN** the gateway host authenticates to the provider and the member receives the response without any provider key in its inputs, transport, logs or files

#### Scenario: A relay stream has no valid lane proof
- **WHEN** a caller on an authenticated member stream supplies absent, expired, forged or wrong-lane proof, including from the gateway host
- **THEN** the gateway returns HTTP 403 `provider-route-unauthorized` and makes no upstream request

#### Scenario: A lane on the gateway host tries to issue or read a grant
- **WHEN** a native or WSL lane process tries to reach the issuer, mint a grant or read its records
- **THEN** OS permissions deny it access and the gateway issues no grant for that attempt
- **AND** the gateway owner can issue one grant for a valid sidecar redemption

#### Scenario: A previously authorized request uses a revoked generation
- **WHEN** the gateway recognizes an otherwise-valid grant pinned to a rotated or deleted key generation
- **THEN** it returns HTTP 403 `provider-key-revoked` and makes no upstream request

#### Scenario: An established CONNECT tunnel or WebSocket loses admission
- **WHEN** a grant is revoked or expires, or its key generation changes while a CONNECT tunnel or provider WebSocket is open
- **THEN** the gateway stops forwarding, cancels outstanding upstream work and closes both sides without waiting for a new request or reconnect

#### Scenario: A route goes down during API use
- **WHEN** the selected route is unavailable at start or fails during a request
- **THEN** the caller sees the refusal or request error and the CLI makes no direct provider request

### Requirement: Each caller outside a lane has its own enrollment

The gateway owner SHALL enroll and revoke each approved review seat or tool installation that uses an owner-managed keyed route. Each caller SHALL authenticate with its own mutually authenticated TLS client identity and use a short-lived grant bound to that identity, its approved provider and request allowlist, and the current key generation. The gateway SHALL check the enrollment, grant and generation at every request and after protocol upgrades. The owner SHALL protect each caller's private credential from lane accounts. Revocation SHALL cancel live work, close affected connections and prevent future grants and requests for that enrollment.

#### Scenario: The gateway owner revokes a caller outside a lane
- **WHEN** an enrolled tool or review seat is revoked while it has an open request and then retries
- **THEN** the gateway cancels the open request and closes its connection
- **AND** retry on the caller endpoint returns HTTP 403 `provider-route-unauthorized` without reaching the provider

### Requirement: Muse preserves its session and delivers the first prompt after ready

Muse placement and relay SHALL use `profile: null`. Managed Muse SHALL require CAI-2684 session binding and a qualified route. Until then ordinary managed starts SHALL return `muse-unqualified`; the operator-approved private run that qualifies the route (see "New routes qualify on their target before becoming eligible") is the only exception. The gateway route SHALL wait for the operator's authentication decision. Once qualified, it SHALL set the `/v1` base on start, serve and continuation, keep the model catalog at the origin root and apply the route again to `muse exec --session-id <id>`. First prompt delivery SHALL require ready evidence for the current pane occurrence and lease.

#### Scenario: An unqualified Muse route is started for qualification
- **WHEN** the operator approves a private qualification run for a Muse target that has no current receipt
- **THEN** that one run starts through the same managed launch path
- **AND** every ordinary managed Muse start on that target still returns `muse-unqualified`

#### Scenario: A Muse continuation uses the same session and route
- **WHEN** Cairn resumes a Muse session on the approved gateway route
- **THEN** the CLI uses the exact session ID and the same gateway route, including the root-path model catalog

#### Scenario: The Muse pane has not produced current input readiness
- **WHEN** the brief is queued and readiness is absent, unknown, duplicate or for a different occurrence
- **THEN** that signal cannot trigger a first or duplicate prompt

### Requirement: Antigravity keeps the exact conversation and workspace

Gemini lanes SHALL use the registered Antigravity CLI with `gemini-4-neon` as the initial model and `profile: null`. The connector SHALL identify the executable and build under the actual service identity and bind the observed full conversation ID and canonical workspace. Resume SHALL validate both before invoking `agy --conversation <id>`. After Migration M, the Gemini CLI/API mode in Providers SHALL be one setting for the fleet and SHALL select **Own login** or **Inference gateway** for new launches, respectively. A conversation SHALL keep the route it began on in either mode. A member without a Gemini gateway route SHALL remain eligible for Own login in CLI mode with a qualified native sign-in. An Own-login resume SHALL use the bound native sign-in on the original member, even if the new-launch mode changed, and SHALL refuse if the bound sign-in or workspace cannot be verified or the provider is Off.

For Inference gateway start and resume, the child SHALL receive `GOOGLE_GEMINI_BASE_URL` for the local inference listener and a placeholder in `GEMINI_API_KEY`. The connector's local port SHALL add the member's Gemini client key, and the request SHALL go through CLIProxyAPI using that client key. The upstream key and management credential SHALL stay on the gateway machine. The route SHALL NOT use TLS interception or a custom CA. If the gateway route is missing or fails, the launch SHALL refuse or surface a model error without attempting Own login or a direct provider request.

The adapter SHALL report safe startup, ready and unknown states. The relay SHALL send the first prompt only once after current-occurrence readiness.

The production route SHALL support all wire models `agy` sends: `gemini-4-neon`, `gemini-4-neon-low`, `gemini-4-neon-medium`, `gemini-4-neon-high`, `gemini-4-neon-xhigh` and `gemini-3.1-flash-lite`. `gemini-3.1-flash-lite-preview` SHALL stay in the list for key pools that hold it. The route SHALL also support `gemini-4-hydrogen` and `gemini-3.8-flash` for Cairn's Gemini tooling, and `gemini-helium` for the review judge and the prose checker. A totality test SHALL independently list all ten IDs and check the gateway's configured model list for missing and extra entries. Quota exhaustion SHALL leave the requested model unchanged. CAI-5234 SHALL qualify the installed route after Migration M, including the title call and `countTokens`. The pool SHALL hold Google accounts or API keys, never both, so a request never moves from an account to a paid key.

#### Scenario: Antigravity starts and resumes a Gemini lane
- **WHEN** a qualified Antigravity lane answers and Cairn later resumes its bound conversation in the same workspace
- **THEN** it keeps the lane and conversation identity and uses the same approved mode

#### Scenario: Resume asks for the wrong conversation
- **WHEN** the full ID is absent, a prefix match, or bound to another workspace
- **THEN** the connector refuses before starting the process

#### Scenario: A member has Own login and no Gemini gateway route
- **WHEN** the operator selects CLI mode and targets a member with a qualified native Google sign-in and no Gemini gateway route
- **THEN** Cairn offers Own login and launches with the native sign-in without a Gemini gateway probe

#### Scenario: An Own-login conversation predates the Gemini gateway
- **WHEN** the operator resumes an Own-login conversation after the member gains a Gemini gateway route
- **THEN** Cairn uses the original native sign-in, exact conversation ID and bound workspace

#### Scenario: Antigravity qualifies the Gemini gateway route
- **WHEN** a real API-mode turn runs through the installed route
- **THEN** the qualification records the main turn, the title call and a successful `countTokens` request through the authenticated gateway
- **AND** a revoked machine client key cannot make another request, and an outage reports a route refusal or error with zero direct provider requests

#### Scenario: The operator takes Gemini out of the gateway
- **WHEN** an install on the gateway machine runs with `--overwrite` and a `--model-gateway-kinds` list without `gemini`, and finishes provisioning the other kinds
- **THEN** the install removes the Gemini container, its volume with the Google and machine client keys, and their install record entries
- **AND** the Claude and Codex containers are unchanged
- **AND** a rerun finishes a removal that was interrupted, without a second order, unless Gemini was chosen again

#### Scenario: The operator leaves Gemini out in setup
- **WHEN** the operator answers setup's gateway question without `gemini` on a fleet that has it
- **THEN** setup says who loses Gemini before the operator confirms, and the fleet's gateways no longer include it
- **AND** its container, volume and keys stay, and choosing `gemini` again uses them

### Requirement: New routes qualify on their target before becoming eligible

An unqualified mode and member combination SHALL be available only for an operator-approved private run through the same launch path. A receipt SHALL require a real authenticated reply, observed lane binding and exact resume under the current executable and service identity, with the authorized billing and credential boundary. Only a current matching receipt SHALL enable normal picker and relay offers. A receipt for a Linux WSL member SHALL apply only to that member.

#### Scenario: A machine reports the CLI but has no managed receipt
- **WHEN** direct inference or executable presence is the only evidence for an Antigravity or Muse mode on a target
- **THEN** the picker and relay show it as unavailable for ordinary managed starts

#### Scenario: An Antigravity update or first-run prompt changes the result
- **WHEN** the CLI changes build or stalls on an unhandled color, terms or trust prompt
- **THEN** the run records the observed state and cannot qualify that build until a managed answer and resume pass
