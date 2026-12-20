## ADDED Requirements

### Requirement: The operator can repair a named seat from Fleet Health

Fleet Health SHALL offer **Sign in yourself** for a supported signed-out CLI and explain which member, launcher profile and account to use without including secret values. A live supported OAuth scope MAY offer **Let Cairn sign it in** after qualification and local access grants. The page SHALL show the intended member, CLI, account and helper before requesting the repair. An unavailable action SHALL show a short reason. Other service issues SHALL link to applicable operator help or an existing authorized repair action.

#### Scenario: Fleet Health ships before assisted sign-in

- **WHEN** the page sees a signed-out seat without a qualified assisted route
- **THEN** manual help is usable and the page identifies why assisted repair is unavailable

#### Scenario: The affected seat uses a gateway or API key

- **WHEN** the seat's effective credential is supplied by a gateway or API key
- **THEN** the page shows the applicable credential or service guidance and offers no browser approval for that seat

### Requirement: Preferences do not grant repair access

Cairn SHALL save the authenticated operator's preferred path and chosen helper as non-secret settings. It SHALL default to manual help and let the operator edit or clear either setting. A remembered choice SHALL NOT select an alternate helper or account on failure and SHALL NOT authorize an unattended repair.

#### Scenario: A chosen helper is removed

- **WHEN** the member saved as helper is removed or revoked
- **THEN** Cairn disables assisted repair for that preference and leaves manual help available

### Requirement: Approve-device restores the helper browser privately

For Claude Code or Codex, the helper SHALL restore a positively signed-out Brave session from the bound Agent Sign-Ins vault item using the account's qualified Google, scoped emailed-link, or password and OTP method. Before vault or browser access it SHALL require a local operator grant and validate the request against pinned provider rules. It SHALL resume the existing `approve-device` flow, verifying account and a complete matching consent scope before approving. A supported restoration SHALL require no further browser sign-in step from the operator. The general `signin` path and public page tools SHALL keep their existing refusals. The approval adapter SHALL use a private browser control and handoff channel and SHALL emit only allowlisted status outside it. Credentials, OTPs, device codes, authorization links and proofs SHALL be absent from argv, environment, clipboard, captures, browser artifacts, logs, transcripts, telemetry and general output.

#### Scenario: The correct profile is signed out

- **WHEN** approve-device finds the bound profile signed out and its configured vault-backed flow qualifies
- **THEN** it restores the matching account and resumes the original approval without an operator step

#### Scenario: Brave is signed into a different or unknown account

- **WHEN** the current account cannot be confirmed as the expected one
- **THEN** the helper makes no approval or account switch and reports a typed reason

#### Scenario: The workflow would expose a synthetic secret

- **WHEN** a fixture places a secret sentinel in candidate public output or diagnostics
- **THEN** the process refuses to emit that payload and records a safe typed reason

### Requirement: Only authorized isolated peers exchange sign-in material

Both endpoints SHALL verify a fresh operator authorization, local pair and scope grants, locally pinned peer identities, current membership, expiry and single use before processing a repair. The helper SHALL validate a strict bounded provider protocol with local origin, client, scope and redirect constraints before driving its browser. The endpoint peer keys, local grants and browser and vault authority SHALL be isolated from lane and review workloads. The direct mutually authenticated peer channel SHALL carry the short-lived challenge and proof only between the local native adapters. The isolated helper broker MAY use locally granted provider passwords and factors to sign in to the approved account. The helper broker and target native login adapter MAY handle the short-lived peer exchange. No Cairn process SHALL read or copy the resulting CLI credential. The host and web SHALL receive typed status metadata only. Revocation, stale authority, replay and mismatched peers SHALL stop the exchange.

#### Scenario: The host relays an unauthorized or replayed request

- **WHEN** the host supplies a request with missing, expired or reused independent operator authorization
- **THEN** both endpoints refuse before sending any challenge or proof

#### Scenario: The host names a different helper

- **WHEN** host-relayed peer metadata names a peer or account outside either endpoint's local grant
- **THEN** the adapter rejects it before sending challenge or proof

#### Scenario: An authenticated target sends an invalid provider URL

- **WHEN** the proposed input carries an unexpected origin, client, redirect or scope
- **THEN** the helper refuses before browser navigation or credential access

#### Scenario: The membership or attempt expires mid-flow

- **WHEN** an endpoint loses current membership or the request expires after consent and before activation, even with the peer channel still open
- **THEN** the target leaves the active credential unchanged and both endpoints stop further writes, drain and report a safe reason

### Requirement: Assisted repair verifies the active credential safely

The target SHALL start only for a fresh signed-out, idle and qualified native OAuth context. Each attempt SHALL hold exclusive scope and browser-profile access, enforce bounded attempts and account cooldown, suppress system browser launch, and tear down private I/O on interruption. The CLI SHALL enforce the expected account before writing the active credential, or stage and verify it before native activation. The target SHALL verify the current signed-in account from the actual context before reporting signed in. An ambiguous result or wrong account SHALL quarantine that context until reconciliation. A duplicate request SHALL read or reconcile the existing attempt. The UI SHALL retain separate provider acceptance evidence for readiness.

#### Scenario: The active seat is busy or the provider is cooling down

- **WHEN** an operator requests assistance for that context
- **THEN** the request starts no login and shows the relevant reason

#### Scenario: The helper consents but the target cannot verify sign-in

- **WHEN** the helper reports approval and the target cannot verify the expected active account
- **THEN** the page does not show the seat signed in and a possibly changed credential scope is quarantined

#### Scenario: Cancellation overlaps with activation

- **WHEN** cancellation arrives while the login may have completed
- **THEN** Cairn drains both endpoints, reconciles native state and reports the observed result rather than claiming that approval was undone

### Requirement: Each assisted route is enabled after qualification

The rollout SHALL start with the M1 and member-b. Cairn SHALL qualify transport, endpoint isolation, native CLI and safe identity verification per OS, provider and direction before enabling it. The build SHALL include synthetic boundary proofs and authorized controlled live qualification on the pilot members. Until each qualified combination passes, it SHALL remain manual. The feature SHALL support disabling assisted repair without removing health or manual help.

#### Scenario: A native flow cannot verify identity before activation

- **WHEN** the CLI can replace the active credential before verifying the expected account and has no safe staging path
- **THEN** assisted sign-in stays disabled for that flow and manual help remains available

#### Scenario: A CLI version or helper route lacks qualification

- **WHEN** the operator views that signed-out seat
- **THEN** the page offers manual help and shows why assistance is unavailable
