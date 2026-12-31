## ADDED Requirements

### Requirement: External apps share one language-agnostic HTTP+JSON v1 driver contract with BYOK parity

Harborwall SHALL publish standalone language-neutral JSON Schemas, an exhaustive HTTP error mapping table, explicitly permissive-licensed wire conformance fixtures (CI-checked against `@cairn/contract`), and `docs/app-surface-contract.md` defining the `/api/app/v1/*` protocol so MIT and Apache-2.0 apps in TypeScript and Python can implement identical `HarborwallAppDriver` and `ByokAppDriver` adapters. `GET /api/app/v1/capabilities` SHALL validate the key at zero model/worker cost and return `contractVersion`, `definitionVersion`, proven `capabilities` (`agent`, `images`, `questions`, `toolCallbacks`, `stop`, `resume`, `corpus`), and quota limits. Unsupported contract versions SHALL return `400 unsupported_contract_version`.

#### Scenario: Idempotent turn submission and incremental catch-up across phone lock

- **WHEN** an app retries `POST /api/app/v1/conversations/:id/turns` with the same `clientMessageId` and `X-Harborwall-App-User-Id` header, then reconnects to `GET /api/app/v1/conversations/:id/events?afterEventId=N` (polling or SSE with `Last-Event-ID`)
- **THEN** Harborwall returns the original `turnId` without re-running the turn (using request-hash idempotency scoped to `(appId, appUserId, operation, key)`), streams or returns every event strictly after `N` in monotonic `eventId` order (with SSE heartbeats and a defined expired-cursor error if swept), and never reuses `eventId` values after retention sweeps

#### Scenario: Terminal proposal tool ends a turn cleanly

- **WHEN** an app posts `POST /api/app/v1/conversations/:id/tool-results/:callId` with `endTurn: true`
- **THEN** Harborwall commits the tool result, cancels any queued tool calls, suppresses further assistant text for that turn, and emits `turn_done` with `reason: "tool_ended_turn"`, while identical post-turn retries return `200 { idempotent: true }`, conflicting payloads return `409 tool_result_conflict`, and submissions to unsettled expired/stopped calls return `409 tool_call_closed`
