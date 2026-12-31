# External app contract, version 1

Use `/api/app/v1/` from an app server to connect an app to Harborwall.
The standalone schemas and MIT-licensed examples are in `app-surface-v1/`.
The `@cairn/contract/app-surface` export provides the same schemas for TypeScript.
The path carries the version as `/api/app/v<N>/`. The optional
`X-Harborwall-Contract-Version` header must match the path, so use `1` for v1.
An unknown path version or mismatched header returns `400 unsupported_contract_version`.

## Connect and authenticate

Send `Authorization: Bearer hwapp_v1_<keyId>_<secret>` and
`X-Harborwall-App-User-Id: <opaque-id>` with every request. The user ID has 1 to
128 printable non-whitespace ASCII characters, from `0x21` to `0x7E`. It cannot
contain spaces, control characters or non-ASCII characters. Keep it in the header.
Keep the key on the app server. Conversations belong to the app and that user ID.
When using Cloudflare Access, provide `CF-Access-Client-Id` and
`CF-Access-Client-Secret` for the separate app-only `appAccess` audience.
For a LAN connection, enable the app-only TLS listener and use its address.
The listener serves app routes only. Do not expose an operator session to an app.
`GET /api/app/v1/capabilities` validates the key without starting a model or worker.

## Definitions and limits

An operator imports a pinned app definition containing its ID, name, positive
`definitionVersion`, Claude model and effort, system prompt, tools, read-only
corpus grants and limits. Tools include a JSON input schema and may be terminal.
The same `appDefinition` schema validates the JSON import payload.
Each conversation pins its definition version. Send `expectedDefinitionVersion`
when creating a conversation or turn to detect a mismatch.
Definitions, capabilities and conversations may carry an opaque `sourceHash`
for apps to compare with their own definition. Harborwall does not interpret it.
The hash has 1 to 128 Unicode code points. Conversation `metadata` is app JSON.
Capabilities report the definition version, available operations and limits.
`limits.maxContextNoteBytes` in a definition
and capabilities is a per-app cap of up to 32,768 UTF-8 bytes for `contextNote`.
The schema's `x-max-utf8-bytes` extension gives the exact byte limit. Consumers
must enforce it in addition to standard JSON Schema `maxLength` validation.

## Photo attachments

The v1 schemas describe photos, but uploads are gated until worker delivery
and idle purge are deployed. Until then, capabilities report `images: false`,
omit `limits.images`, and the turns endpoint rejects image submissions.

To opt in after rollout, import a new `definitionVersion` with `appDefinition.images`.
Set `maxCount` to at most four, `maxBytes` to at most 1 MiB decoded per image,
and `mediaTypes` to a nonempty list of distinct `image/jpeg` and `image/png` values.
`maxImagesPerConversation` defaults to 20 and can be set lower. When
`capabilities.images` is true, `limits.images` reports these four resolved
settings plus `maxTurnBodyBytes`. The turn body limit includes base64 and JSON
framing and is capped at 8 MiB. Non-image fields still have the app's
`maxBodyBytes` allowance, capped at 256 KiB.

Send `createTurnRequest.images` as a nonempty array of objects with `mediaType`
and `data`. Omit the field for a text-only turn. Use canonical, unwrapped
standard base64 with required padding. Runtime validation checks decoded size
and verifies that the image signature matches `mediaType`. JSON Schema alone
cannot guarantee those checks. On the enabled route, byte overruns return
`413 payload_too_large`. Invalid base64, signatures, media types, image counts,
or uploads while disabled return `400 validation_failed`.

Once enabled, conversations pinned to photo-enabled definitions expire after
about 24 hours idle, with up to about 15 minutes for the next sweep while the
host is running. An offline worker keeps its files until it reconnects and
acknowledges purge. `purge_pending` means worker cleanup is still outstanding.
Text-only apps do not auto-expire.

Deploy the contract first, idle purge second, and worker delivery and upload
support last. Upgrade the workers before enabling images. To opt out, remove
`images` in a new definition version and use operator purge for existing chats
pinned to an image-enabled version. Before rolling back to a release without
the image schemas, purge those chats and delete image-enabled app definitions.
Wait for pending worker purges to finish before rolling back.

TeamClaude 1.1.32 leaves `logDir` off by default. Enabling it can retain request
bodies with photo data. If logs are needed, cap them at 256 KiB and 72 hours.

## Requests

| Method and path | Purpose |
| --- | --- |
| `GET /api/app/v1/capabilities` | Read capabilities and limits. |
| `POST /api/app/v1/conversations` | Create a conversation with optional context and metadata. |
| `GET /api/app/v1/conversations` | List the user's conversations. |
| `GET /api/app/v1/conversations/:id` | Read a conversation. |
| `DELETE /api/app/v1/conversations/:id` | Delete a conversation. |
| `POST /api/app/v1/conversations/:id/turns` | Submit `clientMessageId`, `text`, optional context, and photos when enabled. |
| `GET /api/app/v1/conversations/:id/events?afterEventId=N` | Poll events or subscribe with SSE. |
| `POST /api/app/v1/conversations/:id/tool-results/:callId` | Return a tool result. |
| `POST /api/app/v1/conversations/:id/questions/:questionId/answer` | Answer a question. |
| `POST /api/app/v1/conversations/:id/turns/:turnId/stop` | Stop the specified turn. |
| `POST /api/app/v1/corpus/search` | Search granted sections. |
| `GET /api/app/v1/corpus/doc?path=<posix-md-path>` | Read a granted document by path. |
| `GET /api/app/v1/corpus/list?pathPrefix=<optional-prefix>` | List granted documents. |

Corpus access is read-only and limited to the app's granted sections. Search
requires a non-empty query of at most 512 Unicode code points. It accepts `pathPrefix`
and `limit`, and rejects `regex` and other extra fields.
The list request also accepts optional `limit`. Capabilities, conversation list
and conversation reads have no query parameters. Decode `afterEventId` and
`limit` from base-10 integer strings before schema validation. `afterEventId`
is optional and at least 0. `limit` is optional and at least 1.
Search returns `hits` and `searchMode`. Each hit
has `path`, `h1`, `mtimeMs`, `matchedIn` and `snippet`. Document reads return
`content`, `redactions` and optional `sha256`. Lists return `docs` with `path`,
`h1` and `mtimeMs`.

## Turns and events

Retry a turn with the same `clientMessageId` and identical request to get the
original `turnId` without starting it again. Turn idempotency is scoped to app,
user, conversation, operation and message ID. Events have increasing `eventId`
values that are never reused after retention sweeps. `GET .../events` returns
`{ "events": [...] }` by default or with `Accept: application/json`. Send
`Accept: text/event-stream` for SSE. Use `afterEventId` or `Last-Event-ID` to
resume. When both are supplied, `Last-Event-ID` takes precedence. With neither,
replay starts at event 0 from the earliest retained event. An expired cursor
returns `cursor_expired`.

Each SSE frame has `id: <eventId>` and `event: <event.type>`. Its `data:` line
holds one JSON-encoded `eventEnvelope` object, not an `events` wrapper. Heartbeats are
SSE comments `: heartbeat\n\n` with no `id:` field.
Reusing a turn's `clientMessageId` with different content returns
`idempotency_conflict`. Deletion returns the conversation ID and a purge status
of `purged` or `purge_pending`.
Conversation records expose `activeTurnId` and `lastTurn`, including its status
and finish time, so an app can recover the turn state after events expire.

The agent waits for one tool result or question answer at a time. A tool result
has `ok: true` and `result`, or `ok: false` and `error`. An identical committed
retry is idempotent. A conflicting result returns `tool_result_conflict` and a
closed call returns `tool_call_closed`. Set `endTurn: true` to commit the result,
cancel queued calls and end with `turn_done` reason `tool_ended_turn`, without
further assistant text. A question answer supplies selected IDs or free text.
Card payloads belong to the app and pass through as JSON.

## Errors

HTTP errors have the form `{ "error": { "code": "...", "message": "..." } }`.
Invalid and revoked keys both return HTTP `401 invalid_api_key`. Revocation of an
active stream or turn emits `key_revoked` as an event instead.

| HTTP status | Error codes |
| --- | --- |
| 400 | `validation_failed`, `unsupported_contract_version` |
| 401 | `invalid_api_key` |
| 403 | `corpus_not_granted` |
| 404 | `not_found` |
| 405 | `method_not_allowed` |
| 409 | `definition_mismatch`, `turn_in_progress`, `idempotency_conflict`, `tool_result_conflict`, `tool_call_closed`, `question_closed` |
| 410 | `cursor_expired` |
| 413 | `payload_too_large` |
| 429 | `rate_limited` |
| 500 | `internal_error` |
| 503 | `worker_node_offline`, `claude_route_unavailable` |

Stream errors also include `worker_node_offline`, `claude_route_unavailable`,
`grant_narrowed`, `turn_timeout` and `internal_error`.

## BYOK parity

In TypeScript or Python, expose the same app-facing driver operations and event
types for `HarborwallAppDriver` and `ByokAppDriver`. The Harborwall adapter sends
the requests above. The BYOK adapter uses the app's own model provider and
maps its output to the same text, tool, question, card, completion and error
events. Implement stop, retry and tool-result handling consistently, and report
unsupported features through capabilities. Run both adapters against the
fixtures and enforce the UTF-8 byte extension in either language.
