## ADDED Requirements

### Requirement: Scoped app API keys authenticate only the external app surface

Harborwall SHALL mint scoped app API keys (`hwapp_v1_<keyId>_<secret>`, 256-bit CSPRNG secret) only through a SQLite-locked operator route protected by live operator sign-in (Cloudflare Access or `hostMode: "local"`), and origin verification. Definition edits and imports and corpus section changes SHALL require the same checks. These actions SHALL run their registered person-check whenever enabled and fail closed if misconfigured. The plaintext key SHALL appear only in the single copy-once mint response; every other HTTP response, error, diagnostic, and SSE frame SHALL enforce a `carriesSecret` exit-byte guard rejecting `hwapp_v1_*`, and `hwapp_v1_` SHALL be registered in `secret-scan.ts` and `.gitleaks.toml`. Only SHA-256 digests SHALL be persisted in the app-surface SQLite store beside `statePath`, registered in `HOST_STATE` with `after: "kept"` so rollbacks cannot un-revoke keys. App API keys SHALL authenticate `/api/app/v1/*` pre-body via constant-time compare (uniform `401 invalid_api_key` for all fresh or subsequent HTTP calls with missing, unknown, or revoked keys), SHALL be refused on `/ws`, `/api/settings/*`, and all fleet/operator routes, and SHALL reject `OPTIONS` with zero CORS headers while preserving `frame-ancestors 'none'`.

#### Scenario: App key attempts to connect to WebSocket or Settings

- **WHEN** a client presents an `hwapp_v1_` key on `/ws` or `/api/settings/*`
- **THEN** the sidecar rejects the request as unauthorized and exposes no fleet, operator, or settings state

#### Scenario: Operator credentials without app key call the app surface

- **WHEN** a client presents only a Cloudflare Access assertion or local operator sign-in on `/api/app/v1/*` without a valid `hwapp_v1_` Bearer key
- **THEN** the sidecar refuses the request with `401 invalid_api_key`

### Requirement: Transport reachability isolates external apps from operator and fleet routes

The main listener SHALL enable `/api/app/v1/*` only with a configured and verified dedicated Cloudflare Access audience scoped to those routes. Task `4.1` SHALL add the strict `appAccess` config key and require its dedicated service token, separate from the operator token. Harborwall SHALL verify the audience and SHALL refuse the main Access service token on `/api/app/v1/*` while refusing `appAccess` tokens on `/ws` and `/api/settings/*`. For home-network deployments without Cloudflare Access, Harborwall SHALL offer an app-only TLS listener, disabled unless `appListener` is explicitly enabled in task `4.2`, serving ONLY `/api/app/v1/*` (no `/ws`, no Settings, no static web) while keeping `sidecar.bindHost` strictly loopback-only in `hostMode: "local"`. All unmatched or disabled `/api/app/` paths on the main listener SHALL be intercepted before `staticWeb` and return JSON `404` with `frame-ancestors 'none'`, `cache-control: no-store`, `x-content-type-options: nosniff`, and no CORS headers.

#### Scenario: No app transport is enabled

- **WHEN** neither the dedicated Access audience nor the app-only TLS listener is enabled
- **THEN** app routes stay disabled and requests return JSON `404` before `staticWeb`

#### Scenario: App authentication failures behind cloudflared

- **WHEN** requests fail app authentication behind `appAccess`
- **THEN** Harborwall throttles failures by both the `keyId` or key prefix bucket and the client IP from validated `CF-Connecting-IP`

#### Scenario: Person-check is disabled or misconfigured

- **WHEN** an operator mints a key, edits or imports a definition, or changes a corpus section
- **THEN** Harborwall always requires live operator sign-in and origin verification, runs the registered action if person-check is enabled, and refuses the change if enabled person-check is misconfigured

#### Scenario: Key rotation preserves chats while key revocation stops active streams and turns

- **WHEN** an operator mints a replacement key for an app and revokes the old key
- **THEN** fresh or subsequent HTTP calls with the revoked key return `401 invalid_api_key`, and only previously authenticated active SSE streams and in-flight turns receive a `key_revoked` error event and terminate, while existing `(appId, appUserId)` conversations remain accessible under the new key until explicit `DELETE`, expiry, or app deletion

#### Scenario: Conversation DELETE while owning connector is offline

- **WHEN** an app deletes a conversation while its pinned `workerNodeId` connector is disconnected
- **THEN** the sidecar immediately disables access and persists a durable `purge_pending` tombstone pinned to `workerNodeId`, replaying `app-agent.purge` on reconnect (with locked-file retry) until the node confirms worker teardown and removal of the per-chat `CLAUDE_CONFIG_DIR` and scratch tree
