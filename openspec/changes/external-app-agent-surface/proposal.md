## Why

Personal and third-party applications (starting with Tare (`MHA-362`), Twill/Wardrowbe (`WAR-2`), Home Assistant, and eventually Grace) need a secure, fast way to embed an in-app agent chat backed by Harborwall and optionally query cordoned-off sections of the operator's AIDB corpus (`CAI-5574`, `CAI-7357`, `CAI-6616`).

Today Harborwall lacks every piece of this boundary:
- Authentication (`packages/sidecar/src/auth.ts`) accepts operator sessions, local sign-in, or full-fleet Cloudflare Access service tokens; no credential is scoped to one external app or one app user.
- Interactive Herdr pane launches (`packages/connector/src/actions/launch-flags.ts`, `packages/sidecar/src/spawn/index.ts`) lack fixed app lockdown (prompt, strict MCP config, zero built-in tools, empty workspace, idle stop), incur multi-second TUI startup, and drop structured question choices (`apps/web/src/features/agent/components/QuestionBox.tsx:107`).
- `packages/contract/src/web-content-policy.ts:4` enforces `frame-ancestors 'none'`, blocking iframes, while `trig-point/cairn` is AGPL-3.0 and consumer apps (Tare, Twill, Home Assistant) are MIT/Apache-2.0 across TypeScript and Python.
- `packages/corpus-core/src/read.ts` exposes the entire ~6,500-document corpus with global BM25/vector caches and cross-corpus graph/topic tools; granting corpus access today would expose Credit Genie work documents and private health/personal notes.

Operator design decisions (Dec 27 & Dec 30, 2026, `c00141fea10f8fb4025b9af8815a3da4`, `2ceb549d-5bef-43a3-b58c-b85be13c9b61`) mandate:
1. One reusable, language-agnostic driver contract shared across apps, filled by either a Harborwall agent (via a scoped App API Key) or BYOK (bring your own model key) in app settings.
2. Scoped App API Keys minted in Harborwall (shown once, hashed at rest, revocable) used strictly server-to-server.
3. Minimum viable AIDB/corpus sectioning before external sharing so Credit Genie and private/health notes can never leak.

## What Changes

- **Pre-Wire Live Probe (`1.1`, SPIKE):** Run a live gateway-backed `claude 2.1.358` `stream-json` probe verifying `--allowedTools`, `--setting-sources ""`, `--disable-slash-commands`, `--verbose`, allowed + refused tool calls, `ask_user`, `endTurn`/cancel, `--resume`, inline base64 PNG/JPEG images, and `maxModelCalls` before freezing the wire contract.
- **Language-Agnostic HTTP+JSON v1 Wire Contract & Permissive Fixtures (`2.1`):** Publish `@cairn/contract` schemas, standalone JSON Schemas, exhaustive HTTP error table, explicitly permissive-licensed conformance fixtures (CI-checked against contract types), and `docs/app-surface-contract.md` (with BYOK parity guide) for TypeScript and Python apps.
- **Minimum Viable Corpus Sectioning, Read-Only V1 (`2.2`, `3.1`):**
  - Fail-closed `CorpusSectionPort` (stepping-stone seam for `CAI-6616` and `CAI-7282`) serving `.md`-only scoped search/get/list (no `regex`, capped query length, no `logSearch`/`includeStatus`, no graph/backlinks/topics/knowledge, fixed scoped coverage errors, uniform `NOT_FOUND` for all refused/escaped/symlink paths).
  - Post-`realpath` scope re-check inside `readMarkdownDoc`, section-isolated BM25/vector caches keyed by `(bodies, scopeFingerprint)`, case-folded segment-boundary matching (`protectedPrefixes` + built-ins > `excludedPrefixes` > `allowedPrefixes`, fail-closed when unset), grant versioning that fences warm chats/replay on narrowing, and dedicated required-scope host read operations on `canonicalNodeId`.
- **Scoped App Definitions, Hashed API Keys, Transport Isolation & Operator Management (`3.2`, `4.1`, `4.2`, `6.3`):**
  - `${statePath}.app-surface.sqlite` registered `after: "kept"` in `HOST_STATE` (rollback cannot un-revoke keys), per-chat `CLAUDE_CONFIG_DIR` root registered in `HOST_STATE_LEFT_ALONE`, `hwapp_v1_` added to `secret-scan.ts` & `.gitleaks.toml`, Windows owner-only ACLs.
  - Copy-once `hwapp_v1_<keyId>_<secret>` keys (SHA-256 + constant-time compare, uniform `401`, scoped mint `carriesSecret`), C1 operator-pinned app definitions (`definitionVersion`, person-checked JSON import, `409 definition_mismatch`), `(appId, appUserId)` chat ownership via validated `X-Harborwall-App-User-Id` header (uniform `404`), pre-body auth + named body/worker/SSE caps + failure throttling.
  - Separate `appAccess` Cloudflare Access audience scoped solely to `/api/app/v1/*` (tested refused on `/ws` and Settings) or an explicitly enabled `appListener` TLS listener serving only `/api/app/v1/*` (keeping `sidecar.bindHost` loopback-only in `hostMode: "local"`), `/api/app/` intercept before `staticWeb`, and `Settings -> External Apps` UI.
- **Sandboxed Headless Claude Worker, Local Stdio MCP Bridge, Uplink Streaming & Revocation/Purge Cascade (`3.3`, `4.3`, `5.1`, `6.1`, `6.2`):**
  - Local stdio MCP bridge over owner-only Unix socket / `windows-private-pipe.ts` with per-generation owner-only token file, single-suspension sequential queue (`tool_call` XOR `question`), emit-time `expiresAt`, `endTurn: true`, post-turn idempotency vs conflict/closed codes, and bridge-enforced tool allowlist/schema checks.
  - Managed headless `claude --print --input-format stream-json --output-format stream-json` worker in empty owner-only scratch `cwd` + per-chat `CLAUDE_CONFIG_DIR`, allowlisted env via `fleetGateway.countedRoute(() => openReviewClaudeRoute(..., { held }))`, cross-platform `reviewMachinePolicy` + `checkCheckoutStartup`, guaranteed `release()`, warm teardown on gateway hold/move, idle stop + `--resume`, and Windows Job Object process-tree kill.
  - Short fenced uplink control actions + unsolicited `connector.app-agent.event` frames fenced by `(nodeId, workerGeneration, turnId)`, uplink-loss lease self-termination, durable SQLite turn settlement without replay, SSE heartbeats, `workerNodeId` pinning on chats and `purge_pending` tombstones, separate key rotation vs key revocation vs explicit/app deletion, and persisted monotonic `eventId` across sweeps.

Out of scope:
- Consumer app implementations in Tare (`MHA-362`), Twill (`WAR-2`), Home Assistant, or Grace.
- App corpus writes (`read-write` staged writes with `cairn-app:<appId>`, stripped `topics`, base-`sha256`, promote recheck, deferred after V1 read-only).
- Full plugin marketplace (`CAI-6616` broader scope), multi-Cairn federation (`CAI-7352`), enterprise mode (`CAI-7353`), non-Claude app-agent kinds (`codex`/`muse`/`gemini`), and re-licensing `@cairn/chat-view`.

## Capabilities

### New Capabilities

- `corpus-section-isolation`: operator-defined allowlist-only AIDB sections, fail-closed host-side `CorpusSectionPort`, post-`realpath` checks, cache isolation, uniform `NOT_FOUND`, and grant-narrowing fencing.
- `app-surface-auth-and-keys`: operator-managed C1 app definitions, copy-once hashed scoped API keys, separate Access audience & opt-in app-only TLS listener, `(appId, appUserId)` ownership, and rotation-safe cascading revocation/purge.
- `app-agent-sandbox-runtime`: headless streaming Claude worker with hard tool/MCP/prompt/workspace lockdown, private-pipe local stdio MCP bridge for callbacks & structured `ask_user`, gateway-route accounting, warm reuse, idle stop, `--resume`, and Windows job-tree kill.
- `external-app-driver-contract`: language-agnostic HTTP+JSON v1 wire contract, permissive conformance fixtures, and BYOK parity specification shared by TypeScript and Python apps.

### Modified Capabilities

None. Existing `/ws` operator/lane protocol, `frame-ancestors 'none'` CSP, interactive Herdr lanes, `hostMode: "local"` loopback guarantees, and coding-agent `cairn-corpus` MCP behavior remain unchanged.

## Impact

- `packages/contract`: `app-surface` wire/config schemas, JSON Schemas, permissive conformance fixtures, `HOST_STATE` (`kept`) & `HOST_STATE_LEFT_ALONE` entries, `app-agent.*` uplink frames.
- `packages/corpus-core`: `section-scope.ts`, `CorpusSectionPort`, isolated BM25/vector caches, `hwapp_v1_` in `secret-scan.ts`, `.gitleaks.toml`.
- `packages/sidecar`: `src/app-surface/` (SQLite store, auth, operator routes, corpus routes, conversation HTTP/poll/SSE routes, revocation/purge cascade, opt-in app-only TLS listener), `/api/app/` intercept in `sidecar.ts`, person-check action registration.
- `packages/connector`: `src/app-agent/` (`tool-bridge.ts`, `supervisor.ts`), host-side required-scope corpus read op, `app-agent.*` uplink actions & connector app-agent event emission.
- `apps/web`: `src/features/settings/app-surface/` wired into `SettingsPage.tsx`, plus inline `apps/web/src/features/architecture/cairn-architecture.json` updates in every PR adding a store/listener/connection.
- `docs/app-surface-contract.md`: language-agnostic wire reference and BYOK parity guide.
