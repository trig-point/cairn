# Design: External App Agent Surface & Reusable Driver Contract

Base revision: `trig-point/cairn` `origin/main` at `09c52725c00aa625dc8529e8a63da0510e61a81c`.
Approach panel record: `cai-5574-approach-r2-20261231` (unanimous 4/4 `APPROVE WITH REQUIREMENTS` across OpenAI, Anthropic, Meta, Google; 0 `DISAGREE`).
Covers: `CAI-5574`, `CAI-7357`, and the minimum-viable corpus sectioning prerequisite from `CAI-6616` (unblocking Tare `MHA-362`, Twill `WAR-2`, Home Assistant, and Grace).

## 1. Architectural Decisions (Panel-Approved)

### D1. Language-Agnostic HTTP+JSON v1 Wire Contract + Permissive Conformance Fixtures
- Consumer apps span TypeScript/Node (Tare, MIT), Python/FastAPI + Next.js (Twill, MIT), and Python (Home Assistant, Apache-2.0), while `trig-point/cairn` is AGPL-3.0 (`packages/contract/package.json` is `"private": true`) and `packages/contract/src/web-content-policy.ts:4` enforces `frame-ancestors 'none'`.
- Harborwall serves `/api/app/v1/*` strictly server-to-server (`Authorization: Bearer hwapp_v1_<keyId>_<secret>`), with zero CORS headers, `OPTIONS` rejected, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: frame-ancestors 'none'`.
- All `/api/app/` paths are intercepted before `staticWeb` (`packages/sidecar/src/sidecar.ts:304,696`) so unmatched or disabled app routes return JSON `404` instead of `200 index.html`.
- PR 1 publishes standalone language-neutral JSON Schemas, an exhaustive HTTP error mapping table, and explicitly permissive-licensed conformance fixtures (CI-checked against `@cairn/contract` types), plus `docs/app-surface-contract.md` documenting BYOK parity. Unsupported contract versions return `400 unsupported_contract_version`.
- `hwapp_v1_` key prefix permanence is confirmed with the operator before PR 3 mints keys.

### D2. Pre-Wire Live Probe Before Freezing Capabilities
- Empty-stdin CLI probing on `claude 2.1.358` verified hardened flag parsing and 608–703 ms boot, but left live `stream-json` behaviors unverified.
- Task `1.1` (`SPIKE (no PR)`) runs a live gateway-backed `claude 2.1.358` `stream-json` turn exercising `--allowedTools`, `--setting-sources ""`, `--disable-slash-commands`, `--verbose`, one allowed bridge callback, one refused unlisted tool, `ask_user`, `endTurn`/cancel, `--resume`, inline base64 PNG/JPEG images, and `maxModelCalls` enforcement before PR 1 (`2.1`) freezes the wire.
- Temp-image-file fallback is permanently dropped (incompatible with `--tools ""` and privacy). Capabilities advertise `images: false` unless the live probe proves safe inline base64 image handling; WebP is out of V1 unless a 12-byte (16-char base64) app-only sniffer is verified separately from `PROMPT_IMAGE_TYPES` (`packages/contract/src/prompt-attachments.ts:24,39`); `maxModelCalls` is advertised only if enforced before the next model request.

### D3. Minimum Viable Corpus Sectioning — Read-Only V1 (`CAI-6616` & `CAI-7282` Seam)
- Default grant is `corpusGrants: []` (zero corpus access). V1 app corpus access is **read-only** (staged `read-write` with `cairn-app:<appId>`, stripped `topics`, base-`sha256`, and promote-time recheck is deferred to a follow-up ticket).
- **Authoritative host-side `CorpusSectionPort`:** Dedicated required-scope read operations run on `canonicalNodeId` (derived strictly from operator-saved grants; any argument-supplied scope is stripped). V1 exposes only `.md` scoped `search`, `get`, and `list` — never `.html`, never `regex` (prevents ReDoS at `read.ts:156-159,348-365`), capped query length (512 chars), never `backlinks`/`graph`/`topics`/`find_duplicates`/`suggest_bridges`/`suggest_labels`/`knowledge_*`/`index_status`.
- **Zero-leak enforcement (`packages/corpus-core/src/section-scope.ts`):**
  1. Prefix matching is segment-boundary aware and case-folded on normalized POSIX segments; precedence is hard-coded reserved roots (`_inbox`, `_topics`, `_knowledge`, `_agent-profiles`) + host `corpus.protectedPrefixes` > section `excludedPrefixes` > section `allowedPrefixes` / `includedPaths` (fail-closed if `protectedPrefixes` is unset or allowlist is empty).
  2. Scope is checked pre-IO (`sanitizeReadPath(path, false)`) AND re-checked on the post-`realpath` root-relative path inside `readMarkdownDoc` (tested with a directory symlink/junction inside an allowed section pointing to a protected section -> `NOT_FOUND`).
  3. All refused, escaped, symlink, and reserved failures collapse to uniform `NOT_FOUND`. `logSearch` (`read.ts:91-106`) and `includeStatus` (`read.ts:794-797`) are omitted on the app path; coverage checks run strictly within scope with a fixed error message.
  4. Section BM25 and vector indexes are built strictly from in-scope documents and keyed by `(bodies, scopeFingerprint)` (or distinct scoped `bodies` maps) so global caches (`search.ts:20`, `hybrid.ts:49`) are neither read nor poisoned; tested in both warm-up orders for hit/order/score/count invariance.
  5. Grant versioning: narrowing or withdrawing a section grant bumps the effective grant version, fencing affected warm chats/replays and queueing affected transcripts for purge.
  6. Seam test proves `CorpusSectionPort` passes identically with both the host file adapter and an in-memory/replacement test adapter (`CAI-7282` readiness).

### D4. Scoped App API Keys, Transport Isolation, Operator Management & State Durability
- **Store & rollback safety:** Dedicated app-surface SQLite store registered in `HOST_STATE` (`packages/contract/src/host-state-list.ts:55,77`) with `after: "kept"` so host rollbacks never un-revoke keys. Per-chat `CLAUDE_CONFIG_DIR` parent directory is registered in `HOST_STATE_LEFT_ALONE`. Owner-only permissions (`0o600`/`0o700` POSIX, `@cairn/host-service/private-directory` / existing SQLite pattern on Windows).
- **Operator management:** Dedicated SQLite-locked operator route helper (`/api/settings/app-surface/*`) reusing `verifySettingsOperator`, `savesCredentialsFromPage`, and registered fixed person-check actions (`packages/sidecar/src/person-check-http.ts:8`) across both Cloudflare Access and `hostMode: "local"` sign-in. Mint responses carry the plaintext key once; every non-mint response, error, diagnostic, and SSE frame enforces a `carriesSecret` guard rejecting `/hwapp_v1_[A-Za-z0-9_-]+/`. `hwapp_v1_` is added to `packages/corpus-core/src/secret-scan.ts` and `.gitleaks.toml`.
- **Transport isolation (closing R1 & R2 security catches):**
  - When behind Cloudflare Access, `/api/app/v1/*` requires a **separate `appAccess` Cloudflare Access audience** scoped solely to `/api/app/v1/*` PLUS `Authorization: Bearer hwapp_v1_...` (tested: `appAccess` assertion refused on `/ws` and `/api/settings/*`; operator Access/local credentials alone refused on `/api/app/v1/*`). Never reuse the main Access service token.
  - For home-network/LAN apps without Cloudflare Access, an **opt-in app-only TLS listener** mounts ONLY `/api/app/v1/*` (no `/ws` upgrade handler, no Settings, no static web), leaving `sidecar.bindHost` and `serveLocalRequest` strictly loopback-only in `hostMode: "local"`.
- **Auth, ownership, rotation vs revocation, and deletion:**
  - Authenticate pre-body with constant-time SHA-256 compare (uniform `401 invalid_api_key`), named contract body limits (256 KiB default; reconciled image cap), per-IP auth-failure throttling, and per-app/global worker & SSE caps.
  - Conversations are owned by `(appId, appUserId)` where `appUserId` arrives in a validated opaque `X-Harborwall-App-User-Id` header (never query string, never raw-logged); ownership mismatches return uniform `404`. Each conversation pins `workerNodeId` and `definitionVersion`.
  - **Key rotation vs key revocation vs deletion:** Rotating a key preserves access to existing `(appId, appUserId)` conversations under the new key. Revoking `keyId` immediately rejects calls with that key, closes active SSE streams authenticated by that `keyId`, and cancels in-flight turns started under that `keyId` without purging rotated chats. Explicit `DELETE /api/app/v1/conversations/:id`, retention expiry, grant narrowing, or app deletion immediately disables access and writes a durable `purge_pending` tombstone pinned to `workerNodeId`, replayed on connector reconnect (with locked-file retry) until the node confirms worker teardown and full removal of the per-chat `CLAUDE_CONFIG_DIR` and scratch tree.
  - Monotonic `eventId` high-water persists in SQLite across 24-hour event retention sweeps. Idempotency keys are scoped to `(appId, appUserId, operation, key)` storing only request hashes, purged with the chat.

### D5. C1 Pinned Definitions, Local Stdio MCP Bridge & Sandboxed Headless Worker
- **C1 only in V1:** Operator pins `systemPrompt`, `tools[]` (names, descriptions, JSON Schemas), `kind: "claude"`, `model`, `effort`, `corpusGrants`, and ceiling `limits` in Harborwall (with person-checked JSON import). `definitionVersion` is pinned per conversation (`409 definition_mismatch` on mismatch); new definitions apply to new conversations while live conversations stay pinned to their version. `contextNote` (up to 32 KiB) is wrapped in `<app_context_data>...</app_context_data>`.
- **Local stdio MCP bridge (`packages/connector/src/app-agent/tool-bridge.ts`):**
  - Single-suspension sequential queue (`tool_call` XOR `question`); `expiresAt` starts on emit and is capped by turn deadline; question timeout is configured separately from turn timeout; queued calls are cancelled on `endTurn: true`, stop, or expiry.
  - Committed post-turn retries with identical payload return `200 { idempotent: true }`; conflicting payloads return `409 tool_result_conflict`; calls closed without a client result return `409 tool_call_closed`.
  - IPC between connector supervisor and stdio bridge runs over an owner-only Unix domain socket or `packages/connector/src/windows-private-pipe.ts`, authenticated via an owner-only per-generation token file bound to `(conversationId, workerGeneration)` (no secrets in env or argv). Bridge validates tool allowlist and JSON Schema on every call.
- **Sandboxed headless worker (`packages/connector/src/app-agent/supervisor.ts`):**
  - Launches `claude --print --input-format stream-json --output-format stream-json --verbose --restricted --tools "" --strict-mcp-config --mcp-config <bridge.json> --allowedTools <exact-csv> --permission-mode dontAsk --setting-sources "" --disable-slash-commands --system-prompt <pinned> --system-prompt-snapshot on --model <pinned> --effort <pinned> [--session-id <uuid> | --resume <uuid>]` via direct `.exe`/binary spawn (`windowsHide: true`, `child.stdin.on("error", ...)`).
  - Runs in an empty owner-only scratch `cwd` + per-chat owner-only `CLAUDE_CONFIG_DIR` (honest at-rest disclosure in docs/UI), allowlisted env from `fleetGateway.countedRoute(() => openReviewClaudeRoute(..., { held: () => modelGateway?.held() }))` (never inheriting connector env or host `ANTHROPIC_API_KEY`; refuses with `claude_route_unavailable` when gateway absent), cross-platform `reviewMachinePolicy` + `checkCheckoutStartup`, guaranteed `release()` on every exit, immediate warm-worker teardown on gateway hold or `hostMove`, idle stop + `--resume`, and Windows Job Object (`packages/host-service/src/windows-job.ts`) process-tree termination.
- **Fenced uplink streaming (`packages/contract/src/fleet/app-agent-wire.ts`):**
  - Short control actions (`app-agent.turn.start`, `.tool.result`, `.question.answer`, `.stop`, `.purge`) + unsolicited `connector.app-agent.event` frames fenced by `(nodeId, workerGeneration, turnId)`.
  - Events commit to SQLite before SSE delivery; SSE emits periodic heartbeats, re-authenticates on `Last-Event-ID`, and returns a defined expired-cursor error when `afterEventId` was swept.
  - Workers enforce a local uplink-loss lease so disconnected connectors self-terminate; sidecar settles interrupted turns once without replaying model requests and refuses stale post-reconnect events.

## 2. Re-Sliced `<600-line` PR Plan (12 PRs + 1 Pre-Wire Probe)

Every build PR is scoped to <=500 counted lines (including tests, fixtures, docs, and inline `cairn-architecture.json` updates) inside the hard 600-line ceiling.

| Task | Scope | Class | Depends On | Est. Lines |
| --- | --- | --- | --- | --- |
| 1.1 | SPIKE (no PR): Live gateway-backed `claude 2.1.358` `stream-json` probe | `judgment` | — | 0 (no PR) |
| 2.1 | `@cairn/contract` app-surface v1 schemas, JSON Schemas, HTTP error table, permissive fixtures, `docs/app-surface-contract.md` | `standard` | 1.1 | ~450 |
| 2.2 | `@cairn/corpus-core` read-only `CorpusSectionPort`, post-`realpath` scope, isolated caches, seam test | `judgment` | — | ~450 |
| 3.1 | Host-side required-scope corpus read relay on `canonicalNodeId` + architecture map | `judgment` | 2.1, 2.2 | ~420 |
| 3.2 | Sidecar app-surface SQLite store, scoped key auth, `HOST_STATE` (`kept`/`LEFT_ALONE`), secret redactors + architecture map | `judgment` | 2.1 | ~480 |
| 3.3 | Connector local stdio MCP bridge (`tool_call`, `ask_user`, scoped corpus, private-pipe IPC, queue/timeout/idempotency) | `judgment` | 2.1 | ~460 |
| 4.1 | Sidecar SQLite-locked operator routes, `/api/app/v1/capabilities`, `/api/app/v1/corpus/*`, `appAccess` audience, `/api/app/` intercept | `judgment` | 3.1, 3.2 | ~480 |
| 4.2 | Opt-in app-only TLS listener for `/api/app/v1/*` + architecture map | `judgment` | 4.1 | ~380 |
| 4.3 | Connector sandboxed headless Claude worker supervisor (gateway route, cross-platform policy, Windows job tree, real-turn test) + architecture map | `judgment` | 3.3 | ~490 |
| 5.1 | Fleet uplink control actions + fenced connector app-agent event relay + uplink-loss lease + architecture map | `judgment` | 3.2, 4.3 | ~470 |
| 6.1 | Sidecar `/api/app/v1/conversations/*` HTTP, poll, and SSE routes | `judgment` | 4.1, 5.1 | ~480 |
| 6.2 | Sidecar key revocation cascade, grant-narrowing fencing, offline `DELETE` `purge_pending` replay, retention sweep | `judgment` | 6.1 | ~440 |
| 6.3 | Harborwall Web `Settings -> External Apps` UI | `standard` | 4.1, 6.2 | ~480 |
