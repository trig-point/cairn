# Markdown file reads archived

CAI-3396 archives the connector's chat Markdown reader under the operator's Oct 26 fast-follow decision, approved in the CAI-3339 connector audit (approval comment `bb0442c6-f9ad-4d96-9854-97dd028b836a`). Directory selection and transcript rendering remain available.

Archive branch: `archive/markdown-file-read`. Lightweight tag: `archive-markdown-file-read`. Both published refs resolve to `e530c0f3fac97230660013c337856aaafd89fe5c`, the main commit containing CAI-3395 (#1418).

## Connector inventory

Each whole file below matched that archive byte for byte on native Windows before deletion. The seven files total 89,894 bytes. A one-byte change was rejected by the identity check. The lane receipts are `.lane/archive-preflight.json` and `.lane/native-read-receipt.json` in the CAI-3396 delivery evidence.

| Archived file | Bytes | SHA-256 |
| --- | ---: | --- |
| `packages/connector/src/file-read/index.ts` | 14,237 | `e62ae570c241674fd72f7033cd24397a17347b7549698c1d17be2217881d04bc` |
| `packages/connector/test/file-read.test.mts` | 17,639 | `92baeb5e95507294b5f46957d7b61d4063b3fe3e04f2c4e6ff11f2f6899b3f42` |
| `packages/connector/test/file-read-os-agreement.property.test.mts` | 8,039 | `628933e1a9c5616c52748d1402877468248bf7eb6410cfcb0688fefe1c5797c3` |
| `packages/connector/test/file-read-scope.property.test.mts` | 17,117 | `86cf8f49c67f26c2f8ef7d54104536f883159b73b43bc54a75547daaa22da1b8` |
| `packages/connector/test/file-read-outside-invariance.property.test.mts` | 7,563 | `b4487f069255fc5c6c097a69b4cf08c33ecf31c2c3ac9b1973db090c75d20e05` |
| `packages/connector/smoke/file-read.mts` | 10,188 | `c0b1f88482ff3aaecb82ae7b7d8d582aa0558775f0a1f93b345129d2d000f010` |
| `packages/connector/smoke/file-read-route.mts` | 15,111 | `f65fccceebef0c010448e9b3c1081b53dc18ae8108a745ad86eb96baffa89612` |

The unit suite owns the real filesystem fixtures for root confinement, links, case, file size and kind, FIFO refusal, hello reports, chunking, digests and Win32 link targets. The property suites own the OS-agreement trees, POSIX and Win32 scope models and adversarial controls, and outside-root invariance trees. Both smoke files own their temporary roots, Markdown contents, credentials and wire peers. No standalone fixture file is removed. Restore those embedded fixtures with their owning files; shared symlink and socket helpers remain in place.

## Restore wiring selectively

Restore the seven files from the archive, then reapply only their integration to the current code:

- `packages/connector/src/actions/executor.ts`: restore `FileReader` and `FileReadRefusal` imports, file-read result and hello types, `ActionExecutorOptions.files`, reader state, constructor wiring, `executeFileRead`, its dispatch case, the conditional supported-action and paced-link advertisement, `fileReadHello`, and the file-read fence exemption. Keep the current shared dispatch and all other actions. The contract-indexed daemon error table still contains its empty `file.read` row.
- `packages/connector/src/connector.ts`: restore `FleetConnectorOptions.fileRead`, its type imports, `fileReadOptions`, executor wiring and the conditional hello report.
- `packages/connector/src/bin.ts`: restore reader construction from `connector.fileRead.roots`, `helloReport()` and the `FleetConnector` option.
- Shared records: re-evaluate the `packages/connector` and root `.` line-baseline counts, and the `no-test-child-process.files["packages/connector/test/file-read.test.mts"]` allowance (count 1, FIFO test's `execFileSync`). Also restore the `packages/connector/src/connector.ts` entry in `scripts/powershell-choke-point-allowances.json` (regenerate with `node scripts/check-powershell-choke-point.mts --write`): the cut dropped it from 16 to 15 with one `ActionExecutor` use in `helloFrame`. Re-export `FileReadActionResult` and `FileReadPath` from `packages/contract/src/fleet/uplink-wire.ts` and the `packages/contract/src/fleet.ts` barrel: the cut made them file-local because the connector was their only consumer and the knip shrink-only baseline rejects unused exports. At the cut base, neither connector smoke has a windows-hide allowance; no deleted path appears in config-guard records or package scripts. Recheck current policy on restoration.

Do not restore the three shared integration files wholesale. They contain surviving directory actions, transcript protocols, researchReview configuration and evidence/inbox behavior maintained independently.

Wire behavior to restore together: `connector.action.request` with action `file.read` and payload `{ path, offset, digest? }`; its successful chunk/digest result in `connector.action.reply`; the reader's scope, file-kind, size and changed-file refusals; and `connector.hello.capabilities` containing `file.read` together with the `fileRead` platform, root and home report. The browser request `file.read`, response `file.chunk`, `error` with `file-refused`/`fileRefusal`, and feed `fileRead` fields remain declared outside the connector in this cut.

## Landing order and retained files

Connector-first landing is approved by amendment A1; CAI-3412's contract cut is deferred. Removing serving and advertisement together closes the feature: `apps/web/src/features/chat/fileOpen.ts:25` returns no offer unless both `file.read` is in `actionCapabilities` and a `fileRead` report is present. At the connector cut, the sidecar handler also checked the connector capability before dispatch; the sidecar cut below removes that handler. Directory listing, directory resolution and transcript reading are separate features.

The following files remain in place at this cut. Later contract, sidecar and web cuts append their archived files and restoration details here.

| Area | Retained files containing file-read declarations or integration |
| --- | --- |
| Contract source | `packages/contract/src/config-schema.ts`, `packages/contract/src/fleet.ts`, `packages/contract/src/fleet/uplink-wire.ts`, `packages/contract/src/message-table.ts`, `packages/contract/src/protocol.ts` |
| Contract generated | `packages/contract/src/generated/types.ts`, `packages/contract/src/generated/validators.ts` |
| Contract tests and fixtures | `packages/contract/test/config.test.mts`, `packages/contract/test/contract.test.mts`, `packages/contract/test/file-read-wire.test.mts`, `packages/contract/test/fleet-wire.test.mts`, `packages/contract/test/fixtures/pre-research-review-hello.mts`, `packages/contract/test/fixtures/pre-research-review-hello-source.json` |
| Sidecar reader and wiring | `packages/sidecar/src/file-read/index.ts`, `packages/sidecar/src/compose.ts`, `packages/sidecar/src/connector-uplink/machine-authority.ts`, `packages/sidecar/src/connector-uplink/server.ts`, `packages/sidecar/src/corpus-sync/store.ts`, `packages/sidecar/src/feed/consumer.ts`, `packages/sidecar/src/router/feed-lease.ts`, `packages/sidecar/src/router/launch-status-version.ts` |
| Sidecar tests | `packages/sidecar/test/file-read-composition.test.mts`, `packages/sidecar/test/file-read-route.test.mts`, `packages/sidecar/test/fleet-fence-authority.test.mts`, `packages/sidecar/test/registry-reload-windows.test.mts`, `packages/sidecar/test/research-review-contract.test.mts`, `packages/sidecar/test/router-lane.test.mts` |
| Web chat | `apps/web/src/features/chat/AgentMarkdown.tsx`, `apps/web/src/features/chat/ChatView.tsx`, `apps/web/src/features/chat/fileOpen.ts`, `apps/web/src/features/chat/fileRead.ts`, `apps/web/src/features/chat/index.ts` |
| Web integration | `apps/web/src/app/App.tsx`, `apps/web/src/app/pages/AgentPage.tsx`, `apps/web/src/features/transport/useLiveFleetSource.ts`, `apps/web/src/shared/fleet/liveMapper.ts`, `apps/web/src/shared/fleet/model.ts` |
| Web tests | `apps/web/test/agent-file-open-route.test.mts`, `apps/web/test/chat-file-open.test.mts`, `apps/web/test/chat-file-read-transport.test.mts`, `apps/web/test/chat-view.test.mts` |

`packages/connector/src/directory/index.ts`, its tests, `packages/connector/src/transcript/claude/file-reader.ts` and `packages/connector/test/transcript-claude-file-reader.test.mts` remain unchanged. Transcript file reading is not the archived `file.read` action.

## Sidecar route archive (CAI-3414)

CAI-3414 removes the sidecar's `FileReadRoute` after the connector stopped serving and advertising `file.read`. The operator's Oct 26 decision and CAI-3341 audit item 7 defer Markdown previews. Transcript reading and display remain. The dispatch base is `2b91e8c86a30709e648d9598163830b58ae8c77a`, after CAI-3415. The sidecar rows above describe the earlier connector cut; this section records the subsequent sidecar cut. The deferred contract and web inventory above still applies.

Native Windows compared these files with the archive commit immediately before the cut. All three matched byte for byte; the same comparator rejected a one-byte-mutated copy. `.lane/CAI-3414-archive.json` in the lane delivery evidence records the comparison. Only the first two files are deleted wholesale.

| Archived file | Bytes | SHA-256 | Disposition |
| --- | ---: | --- | --- |
| `packages/sidecar/src/file-read/index.ts` | 7,933 | `eb94e3065bd87d9a67ae966d65345c412c6246fb6ecc8185d180d4b88d0db721` | Delete the whole `FileReadRoute` module |
| `packages/sidecar/test/file-read-route.test.mts` | 7,962 | `6f9150f136fc2f67203c8c6b54ef5072dd16ea48debfdde589376a80e477293f` | Delete its five route-only cases |
| `packages/sidecar/test/file-read-composition.test.mts` | 16,496 | `4a5d901f45acc9b425344599ed7898bf6d4d012d8c029f318dac1634d8fa0eb0` | Keep the file and its two feed/cwd cases; remove four route-only cases |

Deleted cases from `packages/sidecar/test/file-read-route.test.mts`, each testing the removed `FileReadRoute` under CAI-3414:

- a read through a listed session is dispatched as file.read with the path, offset and digest, and its chunk reaches the browser
- the checks run in order: connected, then the capability, then the session, and none dispatches
- one read per session per connection is in flight; another connection, or the next read after it settles, is served
- each connector refusal reaches the browser as its own file refusal, and other outcomes keep their codes
- a path the uplink would refuse is refused as validation-failed before dispatch, and the next valid read on the connection is served

Deleted cases from `packages/sidecar/test/file-read-composition.test.mts`, each testing the removed route's composition under CAI-3414:

- a read through the listed session reaches the agent's connector as file.read with no session, and its chunk reaches the browser
- a missing file is file-refused with the connector's not-found, and an unlisted session is not-found with no file refusal
- a machine without file.read answers not-implemented, a protocol 32 page's file.read is unknown, and neither reaches the connector
- a path the uplink would refuse never reaches the connector, and a valid read right after it does

The retained cases are “at protocol 33 the machine's status carries file.read and its roots and the agent its cwd; at 32 none of them” and “a change to the agent's working directory alone reaches the browser as a new agent.state”. Their cwd assertions and the older page's `pane.read` compatibility assertion stay in this file. The cwd-update fixture now advertises `pane.read`. The protocol case still supplies `fileRead` metadata to exercise the retained adapters.

No standalone fixture file is removed. The deleted route test owns `Settlement`, `Dispatch`, `Conditions`, its fake authority and pending settlements, `REPORT_PATH`, `DIGEST`, `CHUNK` and `CHUNK_TYPE`, and the `world`, `fileRead`, `answered` and `errorOf` helpers. The mixed composition file loses only its `UNLISTED_SESSION`, `REPORT_PATH`, `DIGEST`, `CHUNK`, `CHUNK_TYPE`, `ConnectorActionRequestFrame` import, exposed connector/log fields, and `sendFileRead`, `replyTo`, `fileReadRequests` and `fileReadReaching` helpers. Its real WebSocket/feed setup, credentials, `AGENT_CWD`, `MOVED_CWD` and `FILE_READ_REPORT` fixtures stay.

### Restore sidecar integration selectively

Restore `packages/sidecar/src/file-read/index.ts` and `packages/sidecar/test/file-read-route.test.mts` from the archive. Restore only the four removed composition cases and their helpers/fixtures into the current mixed test file. Never replace that test file wholesale.

- `packages/sidecar/src/compose.ts`: restore the `FileReadRoute` import, construction after `composedTranscriptReader`, machine authority/capability/connectivity callbacks, the shared transcript reader's `readsSession` callback, the recent-read deadline and controller option.
- `packages/sidecar/src/transcript/index.ts`: restore `SessionTranscriptReader.readsSession`, whose only caller was that callback, and its case in `packages/sidecar/test/transcript-item-reader.test.mts`: `readsSession, which file reads share, accepts a listed session and a departed one within the grace, and not after it`.
- `packages/sidecar/src/router/feed-lease.ts`: restore the route import, `FileReadMessage` and protocol constant imports, `FeedLeaseRouterControllerOptions.fileReadRoute`, instance state and constructor assignment, `fileReadDisposition` and `readFile`, including its protocol 33 gate and live-connection reply check. Replace only the existing unsupported `file.read` row with the route disposition. Do not replace either shared integration file wholesale.
- Shared records: re-evaluate `scripts/line-baseline.json` entries `packages/sidecar` and `.`. This cut removes no child-process or PowerShell launch, and no route-only path has a test-shape or windows-hide allowance. Recheck current records when restoring.
- `packages/contract/src/fleet.ts`: restore the `type FileReadPayloadField` re-export beside `refusedFileReadPayloadField`. The relay removed it because the route was its only consumer outside the contract, and the knip shrink-only baseline rejects an unused export.

Restore together the browser `file.read { requestId, nodeId, sessionId, path, offset, digest? }` request, `file.chunk` reply, connector `file.read { path, offset, digest? }` request and settlement mapping. The route maps `outside-roots`, `not-markdown`, `not-found`, `file-unreadable`, `too-large` and `file-changed` to `error` with `file-refused` and `fileRefusal`; it also owns validation, unavailable-machine/session, unsupported, in-flight, uncertain-settlement and reply-budget responses. Coordinate serving and advertisement with the connector before enabling the browser offer.

The contract still declares these messages, so the typed sidecar table keeps its existing unsupported disposition for `file.read`. No new refusal layer is added. Existing feed/hello `fileRead` metadata, capability filtering, `launch-status-version.ts` and `agent-state-version.ts` remain. `FILE_READ_PROTOCOL_VERSION_MIN` still gates agent cwd in `agent-state-version.ts`. `research-review-contract.test.mts` remains a FeedConsumer capability-filtering test. Transcript page/item readers, session authorization, directory listing/resolution and all their wiring stay in place. Contract, connector and web files are unchanged by this sidecar cut.

## Chat file-open UI archive (CAI-3535)

CAI-3535 is the first approved leaf of CAI-3412, based on `2b137b8621f700d1bb8289730def21b6176fa7f4`. It removes chat file-open targets and their machine offer. Markdown paths remain selectable plain text with path tooltips; ordinary Markdown, web links, transcripts, terminal history and corpus viewing remain available. The earlier inventories above describe their respective cuts.

Before deletion, native Windows compared both complete files with archive commit `e530c0f3fac97230660013c337856aaafd89fe5c` and the supplied `.lane/web-ui-archive.json`. SHA-256 identities matched, and the comparator rejected a one-byte mutation of each file. Actual hashes and rejected-copy hashes are recorded in `.lane/archive-proof.json`. The relay verified both published refs with read-only `git ls-remote origin` on Oct 30 at about 11:40 PM ET and retains the remote identity receipt. The native clone has the commit but lacks those refs. This leaf changes no archive ref.

| Archived file | Bytes | SHA-256 |
| --- | ---: | --- |
| `apps/web/src/features/chat/fileOpen.ts` | 7,924 | `bafaad975025869901d197089256b77337514cd4d9774209c9bd2f6885a786e4` |
| `apps/web/test/chat-file-open.test.mts` | 8,037 | `de23651a965f315589a6d1953f13244f68515c590dc5d28a772ad0db82b538e6` |

Deleted cases from `apps/web/test/chat-file-open.test.mts` under validity step 0, each citing CAI-3535 and the removed symbol in parentheses:

- nothing opens before the machine offers file reads, or while the agent has no current session (`fileOpenTarget`)
- an absolute path opens inside a root, in its configured or its real form, and nowhere else (`fileOpenTarget`)
- dot segments are checked against the roots but sent as written, and climbing out of a root or above / opens nothing (`fileOpenTarget`)
- a path reaches the machine with its components as written, so a link before .. is resolved by the machine, not the page (`fileOpenTarget`)
- a path in an older session's message opens nothing, absolute or relative (`fileOpenTarget`)
- a relative path resolves against the current session's working directory, and only in its messages (`fileOpenTarget`)
- a home path expands with the machine's home in either form; another user's home opens nothing (`fileOpenTarget`)
- only Markdown opens, in either case, and never a path with a NUL or one longer than the wire carries (`fileOpenTarget`)
- on Windows, either slash separates, case folds, and only a drive root is absolute (`fileOpenTarget`)
- a machine offers file reads only with both the capability and its roots (`fileReadOfferFor`)
- a chunk keeps the machine and the session the file was opened with (`fileChunkRequest`)

The sole deleted case from `apps/web/test/chat-view.test.mts` is `a local path is plain before the machine offers file reads, gains its target when a matching root arrives, and a working directory change alone flips a relative path`. It tests the removed `useFileOpenTarget`, `ChatPathText` and `FileOpenScopeProvider` integration under CAI-3535. Test contract corrected because: CAI-3535 archives file-open targets while local paths remain plain text. The adjacent local-link/plain-text/browser-link case and nested-autolink case remain unchanged.

No standalone fixture is deleted. Restore the unit test's embedded `posix`, `homeRelative`, `windows` and `scope` helpers; `HOME`, `REPORTS`, `WORK`, `SESSION`, `OLDER_SESSION` and `POSIX_OFFER`; linked-home and Win32 offers; dot-segment, link/parent, other-user-home, NUL, extension, 4,096-byte-limit, alternate-stream, UNC and drive-relative paths; and opened-file, offset and digest fixtures with that file. Restore the mixed case's `OPERATOR_HOME`, `reports`, `offer`, `targets`, reply/items, read-count and changed-cwd fixtures with that case. Its `MountOptions.fileRead`/`cwd` fields and corresponding `AgentChat` props are removed. Other local-link fixtures remain.

### Restore chat integration selectively

1. Restore the two whole files from the archive commit. Compare mixed-file hunks with this leaf's base and commit; no whole-file identity is claimed for mixed files.
2. Restore only the removed integration in `apps/web/src/features/chat/AgentMarkdown.tsx`: `MessageSessionProvider`/`useFileOpenTarget`, `ExtraProps`, `SpanProps`, `ChatPathText`, `ChatSpan`, the custom span renderer, `sessionId` prop and provider wrapper. Keep the current Markdown pipeline, especially `rehypeLocalLinksAsText`, image policy, sanitizer, external-link handling and render boundary.
3. Restore only `apps/web/src/features/chat/ChatView.tsx`'s file-open import, `AgentChatProps.fileRead`/`cwd`, argument defaults, content-keyed offer and `fileOpenScope`, scope provider, and the message renderer's `sessionId` callsite. Restore `fileReadOfferFor` in `apps/web/src/features/chat/index.ts` and its import and `fileRead`/`cwd` props in `apps/web/src/app/pages/AgentPage.tsx`. Preserve current session, cwd and route behavior elsewhere.
4. Restore only the one mixed browser case and its harness fields. Keep `apps/web/test/agent-file-open-route.test.mts` and `apps/web/src/shared/fleet/selection.ts` intact. Re-evaluate the shared `apps/web` and root line-baseline records and Knip records through the relay.
5. Coordinate serving and advertisement before enabling the UI: connector `file.read` capability plus platform/roots/home report, sidecar authorization and dispatch, feed metadata, web `FileReadTransport`, and browser `file.read { requestId, nodeId, sessionId, path, offset, digest? }`/`file.chunk` and `error` with `file-refused`/`fileRefusal`. `MAX_FILE_READ_PATH_BYTES` supplies the UI limit. Restore backend serving and transport before the UI offer.

The approved cut order is this UI leaf, web transport, sidecar metadata, then the contract leaf last. This leaf retains `fileRead.ts` and its exports, `App.tsx` providers, `useLiveFleetSource.ts`, fleet model/mapper, contract declarations, connector and sidecar code. Later leaves append their own inventories. The relay retains the actual merge-check refusal for this root archive path alongside the parent's accepted exception before publication.

## Web file-read transport archive (CAI-3536)

CAI-3536 follows the CAI-3535 chat UI retirement under the approved CAI-3412 split. Its exact base is `8734b378ef4f73fc3d4f0e0c9e92e06fe05766e9`; the receiving pass is CAI-3463. It removes the unused browser transport and browser fleet file-read metadata. Chat transcripts, terminal history, directory listing and resolution, fleet state, corpus viewing, cwd and route search remain.

Native Windows compared the following whole-file bytes with Git objects at archive commit `e530c0f3fac97230660013c337856aaafd89fe5c` before deletion. All three matched; the same comparator rejected a one-byte mutation of each. Only the first two files are deleted wholesale. The mixed test loses one case. The local receipt is `.lane/archive-proof.json`; `.lane/exact-base/` holds byte-identical immediate-base copies and hashes for all nine scoped files. The relay supplied the published archive branch/tag identity; this lane changes no archive refs.

| Archived file | Bytes | SHA-256 |
| --- | ---: | --- |
| `apps/web/src/features/chat/fileRead.ts` | 7217 | `b287af5b398cd0213dffab4c845ab42d57a4bb4c00868b2f1384f2a105d6cd69` |
| `apps/web/test/chat-file-read-transport.test.mts` | 13652 | `22a06606c465f04af267d7574effe6a49437425e34a56dcd5133d507910fe3d6` |
| `apps/web/test/agent-file-open-route.test.mts` | 3391 | `d8cecdff49516a96007d43339ea809394f356c7d736060273634bb45cc485aae` |

The whole source module removes `FileReadRequest`, `FileReadOutcome`, `FileReadListener`, `FileReadSendResult`, `FileReadHandle`, `Waiting`, `InFlight`, `sessionKey`, `chunkOutcome`, `FileReadTransport` and its constructor, `read`, `inFlightCount`, `receive`, `markConnectionLost`, `#pump`, `#sendOne` and `#settle`, plus `fileReadProtocolGap`, `offlineFileReads`, `FileReadContext`, `FileReadProvider` and `useFileReadTransport`.

Deleted transport cases under validity step 0, each citing its removed symbols and CAI-3536:

- closing the reader and reopening the file while its read is held sends the reopen only after the first settles (CAI-3536, removed `FileReadTransport`).
- opening A then B while A is held renders only B after the release, and an open abandoned between them is never sent (CAI-3536, removed `FileReadTransport`).
- a queued open that a later one replaces is told so, and nothing is asked of the machine for it (CAI-3536, removed `FileReadTransport`).
- leaving the agent page while a read is held and returning to open another shows only the new file, never too-soon (CAI-3536, removed `FileReadTransport`).
- reads of different sessions do not wait for each other (CAI-3536, removed `FileReadTransport`).
- a lost connection settles the held read and the one waiting behind it as unanswered (CAI-3536, removed `FileReadTransport`).
- a chunk naming another file is refused, and a refusal keeps the connector's code (CAI-3536, removed `FileReadTransport`).
- below browser protocol 33 the page sends no file read, and the read settles unsupported with the reason (CAI-3536, removed `FileReadTransport` and `fileReadProtocolGap`).
- at browser protocol 33 a read goes out as file.read, its chunk settles it, and a closed socket settles the next (CAI-3536, removed `FileReadTransport`).
- a page under the App's provider reads through its transport, and one outside it gets reads that settle as not sent (CAI-3536, removed `FileReadTransport`, `FileReadProvider` and `useFileReadTransport`).
- a listener that opens another file while its read settles waits its turn, and every valid reply reaches its read (CAI-3536, removed `FileReadTransport`).
- a disposed connection settles its reads, and after a new hello the next read of that session is sent (CAI-3536, removed `FileReadTransport`).
- a new socket settles any read left from the one before it (CAI-3536, removed `FileReadTransport`).

The mixed deleted case is `the machine record carries its file-read roots and home while the status reports them` (CAI-3536, removed `MachineFeed.fileRead` and `fileReadField`). Its exclusive `AgentFeedStatusMessage` import, `HOME` and `FILE_READ` fixtures leave with it. The three retained cases and every assertion within them remain unchanged:

- the agent row carries its session's working directory, and a state without one carries none
- a reloaded chat route keeps its open file and heading, and a heading with no file is dropped
- a link to an agent that names no file opens it without one

No standalone fixture is removed. Restore the transport test's embedded `REPORTS`, `SESSION`, `OTHER_SESSION`, `DIGEST`, `CHUNK_TYPE`, `request`, `heldSidecar`, `shown` and `bridgeFixture`, held/waiting outcomes and fake wire peers with that file. Keep the mixed test's `REPORTS`, `SESSION`, `OCCURRENCE`, `OBSERVED_AT`, `EMPTY` and `agentState` fixtures.

### Restore the browser transport selectively

1. Restore `apps/web/src/features/chat/fileRead.ts` and `apps/web/test/chat-file-read-transport.test.mts` from the archive. Compare mixed-file hunks with this leaf's exact base and cut commit; never replace mixed files wholesale.
2. Restore the file-read exports in `features/chat/index.ts`, then `App.tsx`'s `FileReadProvider` import, hook-result destructuring and wrapper. Preserve `ChatTranscriptProvider` and current `AppContent` props.
3. Restore `useLiveFleetSource.ts`'s `FileReadMessage` and transport imports, result and bridge properties, `sendFileRead`, instance construction, reply-chain receive, socket replacement/close/disposal settlement, sign-out settlement and return fields. Restore `bridge` in the close callback's dependencies when its file-read consumer returns. Preserve transcript settlement, terminal history, directory list/resolve and corpus transport. Preserve the CAI-3534 `researchOverride: null` sender and retained contract union.
4. Restore only `MachineFeed.fileRead`, `fileReadField` and its feed-status spread in the fleet model/mapper, then the one metadata case and its exclusive import/fixtures in the mixed test. Preserve `AgentRow.cwd`, `cwdField`, capability copying and all retained route assertions. Keep `selection.ts`, including `file`/`fileFragment` and validation, and successor-route query preservation in `AgentPage.tsx`.
5. Reconcile `apps/web` and root line baselines and any shrink-only lint/Knip records through the relay. No package script, standalone launch fixture, PowerShell start or new allowance belongs to this leaf.
6. Restore serving, authorization, advertisement and platform/roots/home metadata before enabling the browser offer. Coordinate connector `file.read { path, offset, digest? }`, browser `file.read { requestId, nodeId, sessionId, path, offset, digest? }`, `file.chunk`, and `error` with `file-refused`/`fileRefusal` with the earlier connector, sidecar route and UI leaves.

The approved order remains UI, web transport, sidecar metadata and contract last. This leaf leaves all contract action unions, indexed `file.read` rows, protocol versions and `FILE_READ_PROTOCOL_VERSION_MIN` unchanged; the constant also gates cwd in sidecar `agent-state-version.ts`. Connector and sidecar sources, transcript readers and directory wiring are outside this leaf.

## Sidecar metadata archive (CAI-3537)

CAI-3537 follows the merged CAI-3536 web transport leaf in receiving contract pass CAI-3463. It removes sidecar storage and forwarding of the connector's file-read report and stops advertising `file.read` to browsers. The immediate base is `7e56879d6134026e85ce33d63f3854bdeff133f1`. Chat transcripts, pane reads, terminal history, corpus viewing and working-directory updates remain available.

All six paths below are mixed files. None is deleted wholesale. Before editing, the native lane saved each complete immediate-base file under `.lane/exact-base/`, compared it with its issuing Git object at that base, and rejected a one-byte mutation with the same comparator. `.lane/archive-proof.json` records those controls. Four files also match historical archive commit `e530c0f3fac97230660013c337856aaafd89fe5c`; `compose.ts` and the composition test have later changes and must be restored selectively from the immediate base.

| Selective restore path | Immediate-base bytes | Immediate-base SHA-256 | Matches historical archive |
| --- | ---: | --- | --- |
| `packages/sidecar/src/connector-uplink/server.ts` | 85130 | `51336eb166f768c77b3f4cd72370b892549de86375ac1472daf2d89a95e1e804` | Yes |
| `packages/sidecar/src/feed/consumer.ts` | 83261 | `162aa038f9d433a275efd61c13a82af84262643e2d032d449dc52b300d6fb71c` | Yes |
| `packages/sidecar/src/compose.ts` | 64075 | `893164a50989d89f72f79f0546cb44fa7945d8fc0f9aa3b35095e7ea5d1095f8` | No |
| `packages/sidecar/src/router/launch-status-version.ts` | 1963 | `bb14d4a915a3f694574da55d2c28f5cfa158f11c4e56d400746ec4031604a2da` | Yes |
| `packages/sidecar/test/file-read-composition.test.mts` | 11296 | `6d8d3202683f97dac3d61f70446fddb5de485080ef5a32df474813bda742c94b` | No |
| `packages/sidecar/test/research-review-contract.test.mts` | 1583 | `7ecfb717b493db4e83823fa20e1b9c023d61b8334263c94380d7a14a107692c5` | Yes |

Removed declarations and their consumers:

- `server.ts`: the `FileReadHello` type import, `AdmittedLeg.fileRead: FileReadHello | undefined`, `ConnectorUplinkServer.fileReadFor(nodeId: string): FileReadHello | undefined`, the field's undefined initializer and its assignment from `frame.fileRead`. Other hello fields and the uplink action list remain.
- `consumer.ts`: the `FileReadHello` type import, `FeedConsumerOptions.fileReadFor?: (nodeId: string) => FileReadHello | undefined`, the report read and spread in `FeedConsumer.offerFields`, its `"fileRead"` return-pick member, and `copiedFileRead(fileRead: FileReadHello): NonNullable<ContractAgentFeedStatusMessage["fileRead"]>`. The browser capability filter still validates each action against the schema and now excludes only `file.read` from otherwise valid actions.
- `compose.ts`: the `fileReadFor: (nodeId: string) => uplink?.fileReadFor(nodeId)` option forwarding line.
- `launch-status-version.ts`: its `FILE_READ_PROTOCOL_VERSION_MIN` import, `withoutFileRead(message: AgentFeedStatusMessage): AgentFeedStatusMessage`, and the protocol-33 branch and `withoutFileReads` intermediate in `feedStatusForVersion`. The protocol-30 session-list, protocol-28 corpus-sync and protocol-22 launch-status filters remain.

Test contract corrected because: CAI-3537 retires sidecar file-read metadata and browser advertisement while preserving cwd and pane reads.

No whole case or standalone fixture is deleted. Validity step 0 replaces only assertions of the retired report and advertisement. The first composition case changes from `at protocol 33 the machine's status carries file.read and its roots and the agent its cwd; at 32 none of them` to `cwd reaches protocol 33, stays absent at 32, and pane.read remains available without file-read metadata`. It asserts report and capability absence for both browsers while retaining the protocol-33 cwd equality, protocol-32 cwd absence and older browser's `pane.read` assertion. `FILE_READ_REPORT`, the incoming legacy hello report and the offered `file.read` capability remain as inputs, so forgotten metadata forwarding or capability filtering is observable.

The callback for `a change to the agent's working directory alone reaches the browser as a new agent.state` is unchanged, SHA-256 `2297d987fcc4c4914a5aabe7f619471ecd82a0652ef11e8cc948ca0a70b19068`. Keep its shared `AGENT_CWD`, `MOVED_CWD`, `LISTED_SESSION`, real WebSocket/feed fixture and cleanup. The independent expected list in `research and review action names never enter the browser's capability list` loses only `file.read`; its `UPLINK_ACTION_NAMES` input and every other expected action remain.

### Restore the sidecar report selectively

1. Compare each of the six mixed paths with its Git object at the immediate base above. Restore only the removed hunks. Never replace `compose.ts` or either test wholesale: their later composition, retained cwd checks and earlier route retirement must survive.
2. Restore the server's report field, initialization, hello assignment and accessor together with the feed option, report copy helper, return-pick member and outgoing spread. Restore the one composition callback only when both ends exist. Remove the file.read exclusion in `offerFields` only when the restored connector actually serves the action and provides its report.
3. Restore the launch-status adapter's file-read stripping helper and protocol-33 branch alongside the restored feed metadata. Preserve the current session-list, corpus-sync and launch-status filtering. `agent-state-version.ts` and its cwd compatibility use of `FILE_READ_PROTOCOL_VERSION_MIN` are separate and remain intact throughout this cut and restoration.
4. Restore the first composition case's metadata and capability expectations and the independent browser list's one action when the feature is enabled. Keep both composition cases, their real socket lifetime and all cwd and pane-read assertions. Re-run the cwd version control and the surviving session-list and corpus-sync compatibility cases.
5. Coordinate with the archived connector reader, sidecar route, web transport and chat UI, and with CAI-3412's eventual contract declarations and generated files. Restore serving, authorization, report forwarding and transport before enabling the browser offer. Keep historical pre-research-review hello fixtures unchanged and never decrease a current protocol version.
6. Reconcile sidecar and root line counts and any lint or Knip baseline changes through the relay. This cut adds no process launch, changes no allowance and introduces no harness or package script.

The contract still accepts the action at this leaf. `machine-authority.ts` retains its indexed `file.read` row, `fleet-fence-authority.test.mts` retains its independent matching row, and `router-lane.test.mts` retains its refusal-list entry until CAI-3412 retires the union. All contract and generated declarations, frozen hello fixtures, browser protocol range 19 through 35, connector protocol range 25 through 29 and cwd threshold 33 remain unchanged.

### Contract type exports (CAI-3537 amendment A2)

Removing the sidecar's last consumers leaves two unused public type exports. A2 makes `FileReadHello` internal in `packages/contract/src/fleet/uplink-wire.ts` and removes only its re-export from `packages/contract/src/fleet.ts`. Its type body, the hello's optional `fileRead` field and `optionalFileReadOf` parser remain byte-identical. CAI-3412 retires those wire declarations later. Tracked generated declarations, protocol versions and historical pre-research-review hello fixtures remain unchanged.

Both paths were preserved and compared with their immediate-base Git objects before editing, with a one-byte mismatch rejected for each (`.lane/archive-proof-a2.json`). The immediate-base `uplink-wire.ts` has 173851 bytes and SHA-256 `509e0899045dc210a77f972b7b50d63f74adc199730365ea4b5bdf1b05a606ca`; `fleet.ts` has 7007 bytes and SHA-256 `05e567c080753e69bf32584fe9d88a77c0dadc9103ee9488cad637e66bf5e6bc`. When restoring the sidecar consumers, restore only `export` on `FileReadHello` and `type FileReadHello,` in the barrel's export list. Preserve every other declaration in these mixed files. No Knip baseline growth or exception is needed.

## Contract declarations archived (CAI-3412)

CAI-3412 completes the contract part of the operator's Oct 26 fast-follow decision. It archives the active browser `file.read` and `file.chunk` messages, connector action payloads and results, hello metadata, configured roots, public limits and preflight helpers, and their indexed consumer rows. Chat, transcript reading, terminal history and corpus viewing remain available.

The immediate preimage is `54fa35992dfea52a1a1bfe0bc571a5631eeca55b`. Every path below matched its issuing Git blob before edits, and the verifier rejected a one-byte change to each copy. The native receipt is `.lane/preimage-receipt.json`, with complete bytes under `.lane/preimage-54fa3599/`. The older archive branch and tag still belong to the earlier connector cut; their commit is not the preimage for these mixed files.

| Preimage path | Bytes | SHA-256 | Git blob |
| --- | ---: | --- | --- |
| `packages/contract/src/message-table.ts` | 100636 | `ec7bd134f138c0fde172fadd277fe102505d77ecc0e960f557fb3d47d55e1b23` | `8832828ba674ea2b58364fe12f40cf430ef81d12` |
| `packages/contract/src/fleet/uplink-wire.ts` | 173701 | `cb6137b9b07d4d62097a49b2441e37c24ddf692dacc59ab157e19a7fe8a8d6b1` | `1768495fa4f58c61caaea23e475c507b8b990263` |
| `packages/contract/src/fleet.ts` | 6985 | `34258b761cfac29e217d9360bb8666d10f49ee4279fd347ac9aaa776a98efbf2` | `96ae06d81a6fe3aa8771597388721cc4bd1aeaf0` |
| `packages/contract/src/config-schema.ts` | 38381 | `989aac0f840678852bc50249f79e5bcc5d873516b7b721ec2d60e50aad7f262a` | `f144aab0f2eae7ad4b927524a97a8c7297675c88` |
| `packages/contract/src/generated/types.ts` | 50514 | `9a3b5adc134a2a9fa3ecf57b5c8a8091d636016a8bf143b37c0c86cbf83b2ed2` | `a1c6a9c4b31c30b32347530dc8800602df56cb26` |
| `packages/contract/src/generated/validators.ts` | 126430 | `24d8c886e060ea4474347ea4c4b7c2607b08bb9b4f4641a01e7527a27216d8a0` | `8f8b8dffab91c2ddef887bc15b939177565cc73e` |
| `packages/contract/test/file-read-wire.test.mts` | 9890 | `73faf9e6f1192f9c41258ff6e1350892fd87e3bace166cbe8788352e5f9f2b23` | `7a3a41340c2db6be4893aedc74317b123994ba8d` |
| `packages/contract/test/contract.test.mts` | 54251 | `5946410dbabc1338630df67392ad221a09991a44b8dabb2759a6ced8c9aeaf93` | `dc19b3f15aec2bbc5ef69cac244736465c18ff97` |
| `packages/contract/test/config.test.mts` | 79737 | `8645f683c81aa2d47ac9ddda16240310ab95c185c753c887a2152c8d4d2b5d7a` | `2028971c5515c7eabd80cf21bab54a81ed20383d` |
| `packages/contract/test/fleet-wire.test.mts` | 96291 | `7070c5a02ea6973e5c1f6be95f8c677762971d2f34c7fe6175628232075478b4` | `75bb892ddad2999fbd4e5b11489a5f0d5ae92494` |
| `packages/connector/src/actions/executor.ts` | 140689 | `d285ecf26fcf2ab62293f88c04abfd67e2cb3b2dd7514ad53909f10f11cbb6e0` | `62e9a28e0297e92bd932367eb54d13185d20a7ac` |
| `packages/sidecar/src/connector-uplink/machine-authority.ts` | 34256 | `7f6166d6383c06c2ad454cf2c90a14afa9b5777e052938c29746dea9754a5a31` | `2892b4d13475aefd9c2ed8d8868a919469bd7d4c` |
| `packages/sidecar/src/router/feed-lease.ts` | 63406 | `3bc977351fdc43b541276152b4758b2597bddc3b91d89b902107fa2ba7d5fe7f` | `9d61a32f62d93a16453db5c7e971b777ed131f57` |
| `packages/sidecar/src/feed/consumer.ts` | 82644 | `ae8f4520e089e48127538ccb66c491f7cb38c22962a534f5ef19f48b52165dd8` | `0630915976865f5e0ebe6a1b0176a5f2d2201403` |
| `packages/sidecar/test/fleet-fence-authority.test.mts` | 56078 | `84d50188a1d175eeda8db6d7583d34205ae271296d229014b05e8e57010c51ab` | `62b198b3597bfce426916b916b927e3fbf336859` |
| `packages/sidecar/test/file-read-composition.test.mts` | 11289 | `9fd7755db0ad91a2fdc36c16125f41d5883a156a0a895e6a2e3caad87f977569` | `28eccef05f8a21b49a7b15b954264f9a6391ce31` |
| `packages/sidecar/test/router-lane.test.mts` | 8909 | `8753790a7a021b05bff7dc1963708b202c8f42c14249a204c29b6a88a747eaf3` | `ae62d2fe73998f97e5a501fb5e82522d7646f311` |
| `docs/archive/markdown-file-read.md` | 36756 | `b77cbab671ec6aed8bb5fcc7478cfca0155df85f4ce5f6d9e381f61d7d4d11c7` | `9903c7602c29ab7a776d7a6f24bf5451617d2824` |
| `packages/connector/src/connector.ts` | 66299 | `ed889f96b55a2dc82b35a3770636621c222f62abe647d039f230cb874d0c9646` | `6afaaa7d41ac874bf4108b39f41cfae9b4e437bb` |
| `packages/sidecar/src/connector-uplink/server.ts` | 84467 | `a99aecd8924b26039a3e148226c7d4a273aab834bb09b3d2fd225b932dd055df` | `f4461a47ea9af05305b5314f14d93e8e6961c104` |
| `packages/connector/test/uplink-ack.test.mts` | 16204 | `8e513ad6551800a9165aa1936ec50b60f213554ac9324f63f9ef59d171116eb9` | `4fa32cec9d9d4727199dfb05ad6ff525573037a2` |
| `packages/sidecar/test/connector-uplink-version-mismatch.test.mts` | 20174 | `8aff2a51df61c9266a420ca16dcd4af764d4997e95b5de5dbb9dabb871555d9c` | `c09839d2955fd7bc308d8ecaecfa44e03ebaf21a` |

Restore the retired declarations and wiring selectively from this immediate base, coordinated with the connector, sidecar and web restores described above. Keep newer unrelated code in every mixed file. Restore the message table first, then run `node scripts/generate.mts` from `packages/contract`; do not merge generated files by hand, since they only record the old shape. Coordinate the connector and sidecar ingress rules with the serving restore.

The three cwd assertions from the deleted `file-read-wire.test.mts` are already in the existing `contract.test.mts` case; keep them there when selecting old file-read test cases. Both composition cases carry over, including protocol 33 cwd and protocol 32 omission, with the second callback unchanged. `FILE_READ_PROTOCOL_VERSION_MIN` stays 33, current protocol versions do not decrease, and the frozen historical hello fixtures stay intact. Legacy config and hello fields remain readable, retired refusal values are still accepted, and current readers strip retired metadata.
