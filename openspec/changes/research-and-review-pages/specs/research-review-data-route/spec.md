## ADDED Requirements

Every wire name, reply kind, reply shape and named error reply below (for example the pages-disabled error or `bundle-missing`) is defined in one place: this change's `design.md`, section "Wire contract". Its payload, fields, deadline, gating flag and where it appears are the ones given there; this spec names them and does not restate them.

### Requirement: The pages are enabled explicitly, on the existing host selector
The research/review host SHALL be the existing onboarding selector `fleet.reviewResearchHostNodeId`, which only the host install writes. The fleet host's config (the machine that runs the sidecar) SHALL carry the selector and `researchReview.enabled`. The pages SHALL be enabled exactly when `enabled` is true and the selector is set; this is read from the fleet host's config, so it is known at connect and does not depend on whether the research host's connector is connected. When the pages are enabled, every browser `hello.ack` SHALL carry the `research-review` capability, and the web app SHALL show the Research and Reviews entries from it. A config with `enabled` true and no selector SHALL be refused by configuration validation. The selector alone, as every beta host install already has it, SHALL NOT enable anything. The sidecar SHALL answer every research and review request by the wire contract's check order, so it serves one only through a selected connector that declared the gating flag. These keys are set by the operator by hand; no installer writes them in this change.

#### Scenario: A beta install is unchanged
- **WHEN** the configuration has `fleet.reviewResearchHostNodeId` set and no `researchReview` keys
- **THEN** the browser's `hello.ack` carries no `research-review` capability, the web header has no Research or Reviews entry, and a `research.runs.list` request gets the pages-disabled error

#### Scenario: Enabled without a host is refused
- **WHEN** `researchReview.enabled` is true and `fleet.reviewResearchHostNodeId` is unset
- **THEN** configuration validation fails and names `fleet.reviewResearchHostNodeId`

#### Scenario: The selected node does not serve the pages
- **WHEN** `researchReview.enabled` is true, the selector names `mac`, and `mac`'s connector hello carries no `researchReview` flag
- **THEN** the Research and Reviews entries still show, a `research.runs.list` request gets the host-not-serving error naming `mac`, and no request is sent to `mac`'s connector

#### Scenario: The host differs from the corpus machine
- **WHEN** the research/review host is the Mac and the canonical corpus machine is host-a
- **THEN** research and review requests go to the Mac's connector and corpus writes still go to host-a

#### Scenario: The browser learns the pages are enabled at connect
- **WHEN** `researchReview.enabled` is true, the selector names `mac`, and the browser connects before `mac`'s connector has connected
- **THEN** the `hello.ack` capabilities include `research-review`, the web app shows the Research and Reviews entries without sending any research or review request first, and a `research.runs.list` request sent before `mac` connects gets the host-disconnected error

#### Scenario: Reads need an operator
- **WHEN** the pages are enabled and a `research.runs.list` request arrives on a connection with no operator Access identity
- **THEN** the sidecar answers `operator-session-required` and sends nothing to the research host

### Requirement: The research host's config is complete or refused
The research host's own config SHALL carry `researchReview.runDatabasePath`, `researchReview.reviewDatabasePath`, `researchReview.aidbMcp.nodePath` and `researchReview.aidbMcp.serverPath`, the four research host keys. Once any of them is set, all four SHALL be present and non-empty, and both database paths SHALL be absolute. When `researchReview.enabled` is true and the selector equals the same config's `daemon.nodeId` (the fleet host is its own research host), all four SHALL be present. Configuration validation SHALL refuse a missing, empty or relative value, naming the key, and SHALL NOT fall back to the homedir default path. A connector's `researchReview` hello flag follows the four keys as its table row says. When a configured bundle file does not exist at the time of a ruling, `research.rule` SHALL answer `bundle-missing` naming that key.

#### Scenario: Enabled without a database path is refused, naming the key
- **WHEN** a config with `daemon.nodeId` `mac` sets `researchReview.enabled` true, `fleet.reviewResearchHostNodeId` `mac`, `researchReview.reviewDatabasePath` `/Users/op/.cache/cairn/reviews.db` and both `researchReview.aidbMcp` keys, and has no `researchReview.runDatabasePath`
- **THEN** configuration validation fails naming `researchReview.runDatabasePath`, and no reader opens `~/.cache/cairn/research-runs.db`

#### Scenario: The fleet host is its own research host with no research keys
- **WHEN** a config with `daemon.nodeId` `mac` sets `researchReview.enabled` true and `fleet.reviewResearchHostNodeId` `mac`, and sets none of the four research host keys
- **THEN** configuration validation fails naming `researchReview.runDatabasePath`

#### Scenario: A relative path is refused
- **WHEN** `researchReview.runDatabasePath` is `research-runs.db` and the other three keys are set
- **THEN** configuration validation fails naming `researchReview.runDatabasePath`

#### Scenario: Removing one key is refused
- **WHEN** a config that held all four research host keys has only `researchReview.runDatabasePath` removed
- **THEN** configuration validation fails naming `researchReview.runDatabasePath`, and the connector does not start on that config

#### Scenario: A missing bundle file
- **WHEN** the config is complete, `researchReview.aidbMcp.serverPath` names a file that does not exist, and a `research.rule` action arrives
- **THEN** the reply is `bundle-missing` naming `researchReview.aidbMcp.serverPath`, no child process starts, and nothing is written

### Requirement: New actions reach only connectors that declared them
`CONNECTOR_PROTOCOL_VERSION` SHALL NOT change. No new action name SHALL appear in a connector hello's `capabilities` list, because an older sidecar closes a leg whose hello names an unknown action there. A connector SHALL declare the new actions only through the two hello flags, each sent as its table row says. The sidecar SHALL dispatch a flagged action only to a leg whose hello declared that action's gating flag, and SHALL publish no flagged action name to the browser: a leg's `agent.feed.status.actionCapabilities` SHALL stay what it would be for the same hello without the flags, because an older browser validates that list against a closed set of names.

#### Scenario: An older sidecar meets a newer connector
- **WHEN** a connector built with this change, whose config has all four research host keys, connects to a sidecar built before this change
- **THEN** the sidecar accepts the hello and admits the leg

#### Scenario: Flagged names stay off the browser's list
- **WHEN** `researchReview.enabled` is true, the selector names `mac`, and `mac`'s connector hello has `capabilities` `["corpus.promote"]`, `researchReview: true` and `corpusPromoteEvidence: true`
- **THEN** after the sidecar admits it, `agent.feed.status.actionCapabilities` for `mac` is `["corpus.promote"]`, and a `research.runs.list` request is sent to `mac`'s connector

#### Scenario: A newer sidecar meets an older connector
- **WHEN** the pages are enabled and the selected research host's connector was built before this change
- **THEN** its hello has no `researchReview` flag, the sidecar sends it no research or review request, and research requests get the host-not-serving error naming that node

#### Scenario: A canonical connector with no research keys still takes passed evidence
- **WHEN** the research host is the Mac, host-a is the canonical machine, host-a's config has no `researchReview` keys, and host-a's connector is built with this change
- **THEN** host-a's hello carries `corpusPromoteEvidence: true` and no `researchReview` flag, and the sidecar sends `corpus.inbox.identity` to host-a during a promotion

### Requirement: Reads use the configured files, read-only, and check the schema revision
The connector on the research/review host SHALL open research-runs.db at `researchReview.runDatabasePath` and reviews.db at `researchReview.reviewDatabasePath`, read-only, and SHALL change neither file. Before any query it SHALL check the store's schema revision against the revisions the wire contract lists for that row, and answer `unknown-revision` with no other query when the check fails. Not configured, store missing, store unreadable, unknown revision, host disconnected and an empty result SHALL be six distinct replies, as the wire contract names them, and the pages SHALL show each distinctly.

#### Scenario: The readers use the configured paths
- **WHEN** `researchReview.runDatabasePath` is `/srv/aidb/research-runs.db`, which holds settled fan-out run `S:run-9`, and `~/.cache/cairn/research-runs.db` holds settled fan-out run `S:run-1`
- **THEN** the `research.runs.list` reply lists `S:run-9` and does not list `S:run-1`

#### Scenario: The review reader uses its configured path
- **WHEN** `researchReview.reviewDatabasePath` is `/srv/aidb/reviews.db`, which holds rounds for `trig-point/cairn` PR 845, and `~/.cache/cairn/reviews.db` holds rounds for `trig-point/cairn` PR 12
- **THEN** the `review.prs.list` reply lists PR 845 and does not list PR 12

#### Scenario: A file that predates the marker
- **WHEN** reviews.db has no `store_meta` table
- **THEN** the reply is `unknown-revision` with `found` `no store_meta table`, and no other query runs

#### Scenario: A malformed revision
- **WHEN** the `schema_revision` value is `two`
- **THEN** the reply is `unknown-revision` with `found` `two`

#### Scenario: A revision newer than the reader
- **WHEN** research-runs.db's `schema_revision` value is `4`
- **THEN** the research reads reply `unknown-revision` with `found` `4`, and no other query runs

#### Scenario: A corrupt store
- **WHEN** research-runs.db exists but SQLite cannot open it
- **THEN** the reply is `store-unreadable`, distinct from `store-missing` and from an empty page

#### Scenario: Empty is not missing
- **WHEN** the database exists with no settled runs
- **THEN** the reply is `runs` with an empty list, distinct from the `store-missing` reply for an absent file

#### Scenario: The host is offline
- **WHEN** the research/review host's connector has no open control leg
- **THEN** the sidecar answers the host-disconnected error at once and never reports an empty list

#### Scenario: The host's fence is not yet acknowledged
- **WHEN** the research host's leg is open but its fence is not yet acknowledged, and a `research.run.read` request arrives
- **THEN** the sidecar answers the read-failed error naming `stale-fence`, never an empty reply

### Requirement: History reads are bounded and cover settled runs only
The paged rows SHALL follow the wire contract's page rules. Reads SHALL cover settled runs only, and the `runs`, `run` and `needs-human` replies SHALL say so.

#### Scenario: A long history pages
- **WHEN** the store holds 60 settled runs and the page sends `research.runs.list` with no cursor, then again with the cursor it received
- **THEN** the first reply holds 50 runs and a cursor, the second holds the other 10 and no cursor, and no run appears in both

#### Scenario: A long needs-human queue pages
- **WHEN** 55 claims wait across all runs and the page sends `research.needsHuman.list` with a null `run` and no cursor, then again with the cursor it received
- **THEN** the first reply holds 50 claims, a cursor and `waitingAcrossRuns` 55, and the second holds the other 5 and no cursor

#### Scenario: A cursor the connector did not issue
- **WHEN** the page sends `review.prs.list` with cursor `not-a-cursor`
- **THEN** the reply is `bad-cursor`

#### Scenario: An in-flight run is excluded
- **WHEN** a fan-out is still running
- **THEN** it is absent from the run list and the reply states that only settled runs are listed

### Requirement: The scorecard matches AIDB's implementation
The connector's scorecard SHALL be a copy of AIDB's pure scorecard function, served by `review.scorecard` on the configured reviews.db with each seat's PRs-reviewed count added. Cairn SHALL carry the fixture directory AIDB publishes (`packages/review/fixtures/scorecard/` in aidb-standalone, with its manifest, fixture database, goldens and vendored source snapshot) at `packages/connector/test/fixtures/aidb-scorecard/`. A CI parity test SHALL fail when any vendored source file differs from the digest its manifest records, and SHALL fail unless AIDB's scorecard built from the snapshot and the copy both produce each golden's expected output for that golden's filters. A saved expected output alone SHALL NOT satisfy it. Fixtures SHALL cover unavailable seats, differing denominators, non-comparable rounds, legacy records and unmetered cost. A scheduled check, never a required one, SHALL fail when the snapshot differs from AIDB's scorecard source on its default branch, and SHALL fail, naming the missing access, when it cannot read the private repository. Unmetered cost SHALL never be reported as zero.

#### Scenario: Parity holds
- **WHEN** the parity test runs against the manifest's fixture
- **THEN** for the filters `{}`, `{"seat": "codex"}` and `{"repo": "example-org/aidb-standalone"}`, every seat's figures from both implementations equal that golden's expected output exactly

#### Scenario: The guard can fail
- **WHEN** a test alters one denominator in the copy
- **THEN** the parity comparison fails

#### Scenario: A tampered snapshot is caught
- **WHEN** one byte of `source/scorecard.ts` in Cairn's copy of the fixture directory differs from the bytes its manifest digest was taken from
- **THEN** the parity test fails naming `source/scorecard.ts` before building anything

#### Scenario: Upstream moved
- **WHEN** AIDB's scorecard source on its default branch differs from the vendored snapshot at `packageRevision`
- **THEN** the scheduled check fails naming the differing paths, and no required check on a Cairn pull request changes result

### Requirement: A ruling is one authenticated, idempotent action
A ruling SHALL be one `research.rule` action. Its ruling id is a UUID the browser generates once per ruling; the same ruling id SHALL travel unchanged through the sidecar, the connector and AIDB's request id, and every retry SHALL reuse it. The sidecar SHALL stamp the resolver from the operator's Access identity, and SHALL refuse a frame that carries its own `resolver`, even though the browser message validator would strip that field. The ruling SHALL land in the research-runs.db at `researchReview.runDatabasePath`, never in the connector user's default file.

A ruling that reaches the connector SHALL have exactly one of four results, each named in `research.rule`'s row: `version-written` and `refused` from the AIDB child process, `bundle-missing` from the connector, and the not-confirmed error from the sidecar. Every other answer, including the not-sent error, comes from the sidecar before the action executes and writes nothing. A ruling on a claim whose verify run has no recorded report SHALL be refused with the `no-report-version` refusal; nothing is written and the claim stays in the needs-human queue.

#### Scenario: A ruling writes a version
- **WHEN** verify run `S:verify-1` has a recorded report whose newest version is 1, and the operator, signed in as `op@example.com`, sends `research.rule` with `outcomeRef` `{"sessionId": "S", "runId": "verify-1", "ordinal": 1}`, ruling `supported` and ruling id `5f0c7a52-6f1e-4d6b-9a39-0d9d0f6f2b11`
- **THEN** the connector calls `research_rule_claim` with that `outcomeRef`, `requestId` `5f0c7a52-6f1e-4d6b-9a39-0d9d0f6f2b11` and `resolver` `op@example.com`, the reply is `version-written` with version 2, and a following `research.run.read` shows version 2 as newest

#### Scenario: A run with no report is refused
- **WHEN** the ruled claim's verify run has no recorded report
- **THEN** the reply is `refused` carrying the `no-report-version` refusal, no resolution or version is written, and a following `research.needsHuman.list` still lists the claim

#### Scenario: No identity
- **WHEN** a `research.rule` frame arrives without an operator Access identity
- **THEN** the sidecar answers `operator-session-required`, nothing reaches the connector, and no resolution or version is written

#### Scenario: A browser-supplied identity is refused
- **WHEN** a raw `research.rule` frame includes `"resolver": "someone-else"`
- **THEN** the sidecar answers `validation-failed` with `fieldPath` `resolver`, and nothing reaches the connector

#### Scenario: A busy research host
- **WHEN** the research host's connector already holds its maximum number of outstanding actions and refuses the `research.rule` dispatch with `busy`
- **THEN** the sidecar answers the not-sent error with cause `busy`, no child process starts, nothing is written, and a retry with the same ruling id is a new attempt

#### Scenario: A lost acknowledgement
- **WHEN** the ruling commits on the research host but the acknowledgement is lost, and the page retries with the same ruling id
- **THEN** before the retry the page showed "not confirmed" from the not-confirmed error, never "refused", and the retry returns the first result with no second version written

#### Scenario: The configured database is used
- **WHEN** `researchReview.runDatabasePath` is `/srv/aidb/research-runs.db`, `~/.cache/cairn/research-runs.db` also exists, and a ruling is written
- **THEN** the new version and resolution are in `/srv/aidb/research-runs.db`, and `~/.cache/cairn/research-runs.db` has no new `rule_request`, `needs_human_resolution` or `report_version` row

#### Scenario: A store error during a ruling
- **WHEN** the AIDB child cannot open `/srv/aidb/research-runs.db` during a ruling
- **THEN** the reply is `refused` carrying the companion's unavailable result, and nothing is written

### Requirement: The promotion gate reads research evidence from the research host
The canonical connector's gate SHALL choose its evidence source by one rule: when the promote action carries `researchEvidence`, the gate SHALL judge that, by the wire contract's mapping, and SHALL NOT open any local research database; when it does not, the gate SHALL read `researchReview.runDatabasePath` if the canonical connector's own config sets it, and otherwise its default path, exactly as today. On an install with no `researchReview` keys on any machine, the gate's evidence lookup, its handling of an absent store and its override behaviour SHALL therefore be unchanged.

The sidecar SHALL send `researchEvidence` exactly as its table row says, a rule that depends on config only. On such an install, for each promotion, it SHALL read the staged entry's document id with `corpus.inbox.identity`, fetch `research.evidence` for that id from the research host within the evidence sub-deadline, and send `corpus.promote` with the `researchEvidence` value the wire contract gives for what it received. No value of `researchEvidence` SHALL pass a document on evidence the gate could not read. Because the attachment that arms the gate lives in the research store (CAI-1576), the research host's answer is needed for every promotion on such an install; an offline research host gives the waivable `store-read-failure`, never a hard refusal.

The browser's `corpus.promote` message SHALL carry no `researchEvidence` field: the sidecar builds the action payload itself, and a field the browser sends is never forwarded. The sidecar SHALL refuse, before dispatch, a promotion that needs `researchEvidence` through a canonical connector that did not declare `corpusPromoteEvidence`.

#### Scenario: Beta install promotion is unchanged
- **WHEN** `reports/escape-rate-research.md` is promoted on an install without the `researchReview` keys
- **THEN** the promote action carries no `researchEvidence`, the gate reads `~/.cache/cairn/research-runs.db` on the canonical machine exactly as before, including the absent-store and override cases, and no `corpus.inbox.identity` or `research.evidence` request is sent

#### Scenario: Enabled on the same machine
- **WHEN** the research host is the canonical machine, `researchReview.runDatabasePath` is `/srv/aidb/research-runs.db`, that file holds a complete attachment for `reports/escape-rate-research.md`, and `~/.cache/cairn/research-runs.db` does not exist
- **THEN** the promote action carries no `researchEvidence`, and the gate judges the attachment from `/srv/aidb/research-runs.db` instead of returning the absent-store `attachment-missing`

#### Scenario: The selected node is the canonical machine without research keys
- **WHEN** the fleet host is the Mac, `researchReview.enabled` is true, the selector and `corpus.canonicalNodeId` both name host-a, and host-a's config has no research host keys
- **THEN** the sidecar sends no `researchEvidence`, the gate on host-a reads `~/.cache/cairn/research-runs.db` exactly as today, and research requests get the host-not-serving error naming `host-a`

#### Scenario: Disabling the pages keeps the configured lookup
- **WHEN** the same-machine install above sets `researchReview.enabled` to false and keeps the four research host keys
- **THEN** the Research and Reviews entries disappear and the gate still reads `/srv/aidb/research-runs.db`

#### Scenario: Removing the keys restores the default lookup
- **WHEN** the canonical machine's config then removes all four research host keys together
- **THEN** the configuration is valid and the gate reads `~/.cache/cairn/research-runs.db`

#### Scenario: Remote research host
- **WHEN** `reports/escape-rate-research.md` is promoted on host-a, the research host is the Mac, the Mac's research-runs.db holds a complete attachment for it whose content hash matches the staged file, and host-a's `~/.cache/cairn/research-runs.db` holds an attachment for the same document whose content hash does not match
- **THEN** the sidecar reads the entry's document id from host-a with `corpus.inbox.identity`, the promote action carries `researchEvidence` `passed` with an `evidence` reply from the Mac, the gate allows the promotion, and the same promotion judged on host-a's local store would have been refused by the research gate

#### Scenario: An ordinary note with no attachment
- **WHEN** a staged note `notes/standup.md` has no research name, the Mac's store holds no attachment for it, and it is promoted on host-a
- **THEN** the gate's verdict is `not-research` and the note is promoted exactly as today

#### Scenario: The research store is absent
- **WHEN** the Mac's `research.evidence` reply is `store-missing`
- **THEN** the verdict is `not-research` for `notes/standup.md` and the waivable `attachment-missing` for `reports/escape-rate-research.md`

#### Scenario: The research store cannot be read
- **WHEN** the Mac's `research.evidence` reply is `store-unreadable`, or `unknown-revision`
- **THEN** the verdict is the waivable `store-read-failure`, and an override with a reason whose expected target names that verdict, document and staged hash lets the promotion through

#### Scenario: Research host offline during promotion
- **WHEN** the research host is disconnected and `notes/standup.md` is promoted
- **THEN** the promote action carries `researchEvidence` `unread` with reason `no-control-connection`, the gate opens no local research database, the verdict is the waivable `store-read-failure`, the document is not passed without an override, and no hard refusal is shown

#### Scenario: Any other failure to read the evidence is unread
- **WHEN** the dispatch of `research.evidence` settles locally with `budget-exhausted`, or the `corpus.inbox.identity` dispatch for `notes/standup.md` is refused `stale-fence`
- **THEN** the promote action carries `researchEvidence` `unread`, with reason `budget-exhausted` or `identity-failed`, and the verdict is the waivable `store-read-failure`

#### Scenario: The staged entry is gone
- **WHEN** `corpus.inbox.identity` answers `entry-not-found` for `notes/standup.md`
- **THEN** the promote action carries `researchEvidence` `unread` with reason `entry-not-found`

#### Scenario: The evidence sub-deadline expires
- **WHEN** `corpus.writeTimeoutMilliseconds` is 30000 and the research host has not answered `research.evidence` 15000 ms after the sidecar received the browser's `corpus.promote`
- **THEN** the sidecar sends `corpus.promote` at once with `researchEvidence` `unread` and reason `evidence-deadline`, and the verdict is the waivable `store-read-failure`

#### Scenario: An unrecognised, missing or malformed evidence reply
- **WHEN** the canonical connector receives `corpus.promote` whose `researchEvidence` is `{"kind": "passed", "reply": {"kind": "future-kind"}}`, `{"kind": "passed"}` with no `reply`, or `{"kind": "passed", "reply": {"kind": "evidence"}}` with no `bundle`
- **THEN** the promote is parsed and answered, the verdict is the waivable `store-read-failure`, and nothing is promoted without an override

#### Scenario: The browser cannot supply evidence
- **WHEN** a browser `corpus.promote` frame includes `"researchEvidence": {"kind": "passed", "reply": {"kind": "evidence"}}`
- **THEN** the field is not forwarded, and the action the canonical connector receives carries only the evidence the sidecar fetched, or none on an install that sends none

#### Scenario: An older canonical connector
- **WHEN** the research host is the Mac and host-a's connector hello has no `corpusPromoteEvidence` flag
- **THEN** the sidecar answers the promotion with `not-implemented` naming the reason before dispatch, and nothing is promoted on host-a's local evidence
