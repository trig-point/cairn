## 1. Pre-Wire Live Probe

- [x] 1.1 SPIKE (no PR): Live gateway-backed Claude 2.1.358 stream-json probe (verify `--allowedTools`, `--setting-sources ""`, `--disable-slash-commands`, `--verbose`, allowed + refused tool call, `ask_user`, `endTurn`/cancel, `--resume`, inline base64 PNG/JPEG images, and `maxModelCalls` enforcement before freezing the wire)

## 2. Wire Contract & Corpus Sectioning

- [x] 2.1 Publish `@cairn/contract` app-surface v1 schemas (including contract version and `unsupported_contract_version`), standalone JSON Schemas, HTTP error table, permissive conformance fixtures, and `docs/app-surface-contract.md` (with BYOK parity guide) (est. ~450 lines incl. tests/fixtures/docs) (merged: #1637)
- [x] 2.2 Implement read-only V1 `CorpusSectionPort` in `@cairn/corpus-core` (`section-scope.ts`, `.md`-only, no `regex`, post-`realpath` scope check, `(bodies, scopeFingerprint)` BM25/vector cache isolation, case-folded segment-boundary precedence, uniform `NOT_FOUND`, seam test). Require explicit `protectedPrefixes` input on `CorpusSectionScope` without a config schema dependency (est. ~450 lines incl. tests) (merged: #1632)

## 3. Host Corpus Relay, Sidecar Store & MCP Bridge

- [x] 3.1 Add host-side required-scope corpus read relay on `canonicalNodeId` and update `cairn-architecture.json`. Add optional `protectedPrefixes: string[]` under `corpus` in `packages/contract/src/config-schema.ts`, default unset, with app corpus reads denied until configured (est. ~420 lines incl. tests) (merged: #1652)
- [x] 3.2 Add sidecar `${statePath}.app-surface.sqlite` store, scoped key auth, `HOST_STATE` (`kept` and `HOST_STATE_LEFT_ALONE`), `hwapp_v1_` secret redactors/gitleaks, and update `cairn-architecture.json` (est. ~480 lines incl. tests) (merged: #1648)
- [x] 3.3 Implement connector local stdio MCP tool bridge (`tool_call`, `ask_user`, scoped corpus tools through an injected `CorpusToolPort`, single-suspension queue/timeout/idempotency, private Unix socket / `windows-private-pipe.ts` IPC) and update `cairn-architecture.json` (est. ~460 lines incl. tests) (merged: #1649)

## 4. Operator Routes, App-Only Listener & Worker Supervisor

- [x] 4.1 Add SQLite-locked sidecar operator routes (`/api/settings/app-surface/*` with registered person-check actions and scoped mint `carriesSecret`), `/api/app/v1/capabilities`, `/api/app/v1/corpus/*`, strict `appAccess` config and dedicated audience verification, `400 unsupported_contract_version` for unsupported versions, and `/api/app/` intercept before `staticWeb`, and update `cairn-architecture.json` (est. ~480 lines incl. tests) (merged: #1664)
- [x] 4.2 Add opt-in `appListener` app-only TLS listener serving ONLY `/api/app/v1/*` (keeping `sidecar.bindHost` loopback-only in `hostMode: "local"`) and update `cairn-architecture.json` (est. ~380 lines incl. tests) (merged: #1680)
- [x] 4.3 Implement connector sandboxed headless Claude worker supervisor (`fleetGateway.countedRoute`, cross-platform `reviewMachinePolicy` + `checkCheckoutStartup`, per-chat `CLAUDE_CONFIG_DIR`, idle stop/`--resume`, Windows Job Object tree kill, real-turn isolation test) and update `cairn-architecture.json` (est. ~490 lines incl. tests) (merged: #1660)

## 5. Fleet Uplink Streaming Relay

- [x] 5.1 Add short fenced `app-agent` uplink actions (turn start, tool result, question answer, stop, and purge), unsolicited connector app-agent event relay, uplink-loss lease self-termination, wire the `CorpusToolPort` over uplink to task `3.1`, add `workerNodeId` pinning, and update `cairn-architecture.json` (est. ~470 lines incl. tests) (merged: #1667)

## 6. Conversations, Revocation/Purge Cascade & Settings UI

- [x] 6.1 Add sidecar `/api/app/v1/conversations/*` HTTP, incremental poll, and SSE routes behind a hard-coded production gate returning JSON `404` until task `6.2`. No config key or environment variable can mount the routes. Only test harnesses can inject the mount flag. Include idempotent turns, `definitionVersion` pinning, `endTurn`, heartbeats, and an expired-cursor response (est. ~480 lines incl. tests) (merged: #1684)
- [x] 6.2 Add key revocation cascade (separate from key rotation), grant-narrowing turn/replay fencing, offline `DELETE` `purge_pending` tombstone replay on `workerNodeId` reconnect, operator purge, and retention sweep. Open the production gate for conversation routes after the cascade, fencing, and offline purge replay are in place (est. ~440 lines incl. tests) (merged: #1698)
- [x] 6.3 Add Harborwall Web `Settings -> External Apps` UI (corpus sections, C1 app definitions & JSON import, copy-once key mint with a warning to paste the key only into trusted server-side app settings, never into browser or client code, and that the plaintext cannot be shown again, key revoke, active conversation inspection/stop/purge) (est. ~480 lines incl. tests) (merged: #1703)

## 7. Photo Attachments & 24h Idle Session Purge

- [x] 7.1 Publish additive v1 photo schemas, limits, worker wire and conformance fixtures. Keep photo uploads disabled. (merged: #1726)
- [x] 7.2 Track image budgets per conversation and purge idle conversations pinned to photo-enabled definitions after 24 hours. Replay pending purges when the worker reconnects. (merged: #1732)
- [x] 7.3 Deliver validated photo blocks to the worker and open uploads and capability reporting once idle purge and upgraded workers are in place. (merged: #1749)

## 8. Tare and Twill go live

- [ ] 8.1 OPS (no PR): Tare and Twill reach the app API through Cloudflare Access on its own path (CAI-8191)

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "CAI-8011", "noPr": "SPIKE", "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "2.1", "ticket": "CAI-8012", "noPr": null, "dependsOn": ["1.1"], "complexity": "standard", "gate": "none" },
    { "task": "2.2", "ticket": "CAI-8013", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "3.1", "ticket": "CAI-8014", "noPr": null, "dependsOn": ["2.1", "2.2"], "complexity": "judgment", "gate": "none" },
    { "task": "3.2", "ticket": "CAI-8015", "noPr": null, "dependsOn": ["2.1"], "complexity": "judgment", "gate": "none" },
    { "task": "3.3", "ticket": "CAI-8016", "noPr": null, "dependsOn": ["2.1"], "complexity": "judgment", "gate": "none" },
    { "task": "4.1", "ticket": "CAI-8017", "noPr": null, "dependsOn": ["3.1", "3.2"], "complexity": "judgment", "gate": "none" },
    { "task": "4.2", "ticket": "CAI-8018", "noPr": null, "dependsOn": ["4.1"], "complexity": "judgment", "gate": "none" },
    { "task": "4.3", "ticket": "CAI-8019", "noPr": null, "dependsOn": ["3.3"], "complexity": "judgment", "gate": "none" },
    { "task": "5.1", "ticket": "CAI-8020", "noPr": null, "dependsOn": ["3.1", "3.2", "4.3"], "complexity": "judgment", "gate": "none" },
    { "task": "6.1", "ticket": "CAI-8021", "noPr": null, "dependsOn": ["4.1", "5.1"], "complexity": "judgment", "gate": "none" },
    { "task": "6.2", "ticket": "CAI-8022", "noPr": null, "dependsOn": ["6.1"], "complexity": "judgment", "gate": "none" },
    { "task": "6.3", "ticket": "CAI-8023", "noPr": null, "dependsOn": ["4.1", "6.2"], "complexity": "standard", "gate": "none" },
    { "task": "7.1", "ticket": "CAI-8103", "noPr": null, "dependsOn": ["2.1", "6.2"], "complexity": "judgment", "gate": "mutation" },
    { "task": "7.2", "ticket": "CAI-8104", "noPr": null, "dependsOn": ["7.1"], "complexity": "judgment", "gate": "mutation" },
    { "task": "7.3", "ticket": "CAI-8105", "noPr": null, "dependsOn": ["7.1", "7.2"], "complexity": "judgment", "gate": "mutation" },
    { "task": "8.1", "ticket": "CAI-8191", "noPr": "OPS", "dependsOn": ["6.3"], "waitsFor": "The operator imports both apps, creates their keys, and has one real chat in each.", "complexity": "standard", "gate": "none" }
  ]
}
```
