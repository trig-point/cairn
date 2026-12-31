## ADDED Requirements

### Requirement: App agents run in a sandboxed headless Claude worker with pinned C1 definitions

V1 app agents SHALL run only the qualified `claude` kind behind an `AppAgentLauncher` seam using headless `--print --input-format stream-json --output-format stream-json --verbose --restricted --tools "" --strict-mcp-config --mcp-config <bridge.json> --allowedTools <exact-csv> --permission-mode dontAsk --setting-sources "" --disable-slash-commands --system-prompt <pinned> --system-prompt-snapshot on --model <pinned> --effort <pinned>`. Every launch SHALL run in an empty owner-only scratch `cwd` and a per-conversation owner-only `CLAUDE_CONFIG_DIR` (registered in `HOST_STATE_LEFT_ALONE`), with an allowlisted environment obtained via `fleetGateway.countedRoute(() => openReviewClaudeRoute(..., { held }))`, cross-platform `reviewMachinePolicy` and `checkCheckoutStartup` checks, `windowsHide: true`, and `child.stdin.on("error", ...)`. On gateway absence the worker SHALL refuse with `claude_route_unavailable`; on gateway hold or `hostMove`, idle and warm workers SHALL tear down immediately and call `release()`. On Windows, worker termination SHALL kill the full process tree via a Windows Job Object.

#### Scenario: Warm worker reuse, idle stop, and definition version pinning

- **WHEN** an operator updates an app definition (incrementing `definitionVersion`)
- **THEN** new conversations use the new version, existing pinned conversations reject mismatched callers with `409 definition_mismatch`, idle workers terminate cleanly after `idleStopMs`, and follow-up turns resume on the pinned `workerNodeId` via `--resume` (failing closed with `503 worker_node_offline` if that node is offline)

### Requirement: Local stdio MCP bridge mediates callback tools, structured questions, and scoped corpus tools

The connector SHALL expose only pinned app callback tools, optional `ask_user`, and granted read-only corpus tools through a local stdio MCP bridge authenticated over an owner-only Unix socket or `windows-private-pipe.ts` with a per-generation owner-only token file bound to `(conversationId, workerGeneration)`. The bridge SHALL enforce tool allowlist and JSON Schema validation on every call, allow at most one open suspension (`tool_call` XOR `question`), queue parallel model tool calls sequentially with emit-time `expiresAt` capped by turn deadline, and cancel queued calls on `endTurn: true`, stop, or expiry.

#### Scenario: Uplink loss during an active turn

- **WHEN** the connector loses its uplink while a worker is executing a turn
- **THEN** the worker self-terminates when its local uplink-loss lease expires, the sidecar settles the interrupted turn once without replaying model requests, and stale post-reconnect frames from the old `workerGeneration` are rejected

#### Scenario: Worker calls a scoped corpus tool

- **WHEN** an authorized worker calls a scoped corpus tool through the bridge
- **THEN** the bridge invokes the injected `CorpusToolPort`. Task `5.1` connects that port over uplink to task `3.1`’s relay without adding a build dependency to task `3.3`.

#### Scenario: App key appears in a worker event

- **WHEN** a worker emits a token matching `hwapp_v1_[A-Za-z0-9_-]+`, including the short-suffix fixture `hwapp_v1_abc` or the same fixture split as `hwapp_v1_` and `abc` across consecutive streamed text deltas
- **THEN** the sidecar buffers and scans across delta boundaries and redacts the entire match before persisting events or delivering bytes. Poll and SSE replay return the redacted content successfully. Non-mint HTTP and SSE responses still pass through the exit-byte `carriesSecret` guard using the same pattern.
