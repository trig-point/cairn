# Research, Reviews and Scorecard archive

CAI-3401 archives these web pages before removing them from V1. The operator authorized this cut on Oct 26, 2026, on condition that the code remains restorable.

## Restore point

- Commit: `14154ac4f51f28ee06c90a5211ac38d610415273`.
- Origin branch: `archive/research-reviews-scorecard`, SHA `14154ac4f51f28ee06c90a5211ac38d610415273`.
- Origin tag: `archive-research-reviews-scorecard`, SHA `14154ac4f51f28ee06c90a5211ac38d610415273`.

Both refs are published on origin and retained locally. The lane also retains a byte-verified tree and SHA-256 manifest in the durable lane report folder under `archive/research-reviews-scorecard/`. The `.lane/archive/` copy is scratch; restoration does not depend on it.

Restore the files below from the tag. Then reapply the integration changes selectively. Do not replace current integration files wholesale. Dependent connector and contract tickets must append their own files here before removing them. The web cut lands first. The connector and contract handlers remain available until their own cuts land.

## Removed files, tests and fixtures

- `apps/web/src/app/pages/ResearchClaimPage.stories.tsx`
- `apps/web/src/app/pages/ResearchClaimPage.tsx`
- `apps/web/src/app/pages/ResearchPage.stories.tsx`
- `apps/web/src/app/pages/ResearchPage.tsx`
- `apps/web/src/app/pages/ResearchRulingPage.stories.tsx`
- `apps/web/src/app/pages/ResearchRulingPage.tsx`
- `apps/web/src/app/pages/ResearchRunPage.stories.tsx`
- `apps/web/src/app/pages/ResearchRunPage.tsx`
- `apps/web/src/app/pages/ReviewPrPage.stories.tsx`
- `apps/web/src/app/pages/ReviewPrPage.tsx`
- `apps/web/src/app/pages/ReviewRoundPage.stories.tsx`
- `apps/web/src/app/pages/ReviewRoundPage.tsx`
- `apps/web/src/app/pages/ReviewSeatPage.stories.tsx`
- `apps/web/src/app/pages/ReviewSeatPage.tsx`
- `apps/web/src/app/pages/ReviewsPage.stories.tsx`
- `apps/web/src/app/pages/ReviewsPage.tsx`
- `apps/web/src/app/pages/ScorecardPage.stories.tsx`
- `apps/web/src/app/pages/ScorecardPage.tsx`
- `apps/web/src/shared/research-review/claim-groups.ts`
- `apps/web/src/shared/research-review/context.tsx`
- `apps/web/src/shared/research-review/ruling-decisions.ts`
- `apps/web/src/shared/research-review/ruling-machine.ts`
- `apps/web/src/shared/research-review/tally.ts`
- `apps/web/src/shared/research-review/transport.ts`
- `apps/web/test/research-claim-groups.test.mts`
- `apps/web/test/research-claim-page-browser.test.mts`
- `apps/web/test/research-claim-transport.test.mts`
- `apps/web/test/research-review-socket.test.mts`
- `apps/web/test/research-review-transport.test.mts`
- `apps/web/test/research-ruling-defects-browser.test.mts`
- `apps/web/test/research-ruling-page-browser.test.mts`
- `apps/web/test/research-ruling-transport.test.mts`
- `apps/web/test/research-run-list-browser.test.mts`
- `apps/web/test/research-run-page-browser.test.mts`
- `apps/web/test/research-run-tally.test.mts`
- `apps/web/test/review-pr-detail-browser.test.mts`
- `apps/web/test/review-pr-detail-transport.test.mts`
- `apps/web/test/review-pr-list-browser.test.mts`
- `apps/web/test/review-pr-list-socket.test.mts`
- `apps/web/test/review-pr-list-transport.test.mts`
- `apps/web/test/review-round-browser.test.mts`
- `apps/web/test/review-seat-browser.test.mts`
- `apps/web/test/review-seat-links.test.mts`
- `apps/web/test/review-seat-transport.test.mts`
- `apps/web/test/scorecard-browser.test.mts`
- `apps/web/test/scorecard-transport.test.mts`
- `apps/web/test/support/research-review-socket.mts`
- `apps/web/test/ruling-machine.property.test.mts`
- `apps/web/test/ruling-decisions.property.test.mts`
- `apps/web/test/ruling-two-tab.property.test.mts`
- `apps/web/test/ruling-cross-tab.test.mts`
- `apps/web/test/support/ruling-storage.mts`

The browser tests and stories define data fixtures inline. The shared socket fixture and ruling-storage helper are listed above. No standalone data fixture is removed by this ticket.

## Integration files to restore selectively

- `apps/web/src/app/router.tsx`
- `apps/web/src/app/layout/Shell.tsx`
- `apps/web/src/app/App.tsx`
- `apps/web/src/features/transport/useLiveFleetSource.ts`
- `apps/web/test/routes.test.mts`
- `scripts/story-test-selection.test.mts`

Restore the page imports, route definitions and authenticated children in `router.tsx`. Restore the Research and Reviews menu entries in `Shell.tsx`, the provider in `App.tsx`, and the research/review transport connection in `useLiveFleetSource.ts`. Restore the removed route cases in `routes.test.mts` and the archived story expectations in `scripts/story-test-selection.test.mts`. The archive contains each full pre-cut file.

## Routes

- `/research`
- `/research/$sessionId/$runId`
- `/research/rulings/$sessionId/$runId`
- `/research/claims/$sessionId/$runId/$ordinal`
- `/reviews`
- `/reviews/pr`
- `/reviews/round`
- `/reviews/seat`
- `/reviews/scorecard`

The scorecard page was served at `/reviews/scorecard`; no standalone `/scorecard` route existed at the restore point (`router.tsx`).

## Wire messages and capability

The web transport uses capability `research-review`. Its requests are `research.runs.list`, `research.run.read`, `research.claim.read`, `research.needsHuman.list`, `research.rule`, `review.prs.list`, `review.pr.read`, `review.round.read`, `review.seat.read` and `review.scorecard`. Replies use `research-review.reply` with a matching action and request ID; failed requests use the shared `error` envelope. The sidecar advertises the capability through `hello.ack`. Source: the archived `transport.ts`, `packages/contract/src/research-review.ts` and `packages/contract/src/message-table.ts` at the restore commit.

Contract schemas and generated definitions remain outside this ticket's cut. Restore against compatible versions of `packages/contract/src/research-review.ts`, `packages/contract/src/generated/research-review.ts`, and the connector and sidecar research/review handlers. The dependent tickets must add their exact removed paths before landing.

## Retained access

The retained cairn-aidb MCP tools are implemented in `aidb-standalone`, which this PR does not touch. They provide rulings through `research_rule_claim` and `research_needs_human`, receipts through `research_report_versions` and `research_verify_status`, and scorecards through `review_scorecard` and `review_scorecard_markdown`. No stored ruling, receipt or scorecard is deleted.

## Test configuration on restore

The pre-cut `scripts/test-shape-allowances.json` is preserved in the local folder and on the tag. Restore only the allowances still required by the restored tests. Regenerate `scripts/line-baseline.json` after restoring code, tests and fixtures. Run the focused web checks and inspect the restored routes on the Mac before publishing.


## Connector Reviews and Scorecard archive (CAI-3394)

CAI-3394 removes the connector's Reviews and Scorecard handlers under the Oct 26, 2026 archival ruling. Restore them from branch `archive/research-reviews-scorecard` or tag `archive-research-reviews-scorecard`, both at `14154ac4f51f28ee06c90a5211ac38d610415273`. The Mac archive receipt and native hash check verified all 27 files below byte for byte before deletion. Research reads, rulings, promote evidence, pane reads, fence admission and byte decoding remain in the connector.

### Connector files, tests, fixtures and workflow to restore

- `.github/workflows/scorecard-upstream.yml`
- `packages/connector/src/actions/review-reader.ts`
- `packages/connector/src/actions/scorecard/repo-key.ts`
- `packages/connector/src/actions/scorecard/review-read-sql.ts`
- `packages/connector/src/actions/scorecard/scorecard-types.ts`
- `packages/connector/src/actions/scorecard/scorecard.ts`
- `packages/connector/src/actions/scorecard/seat-id.ts`
- `packages/connector/src/actions/scorecard/seat-metadata.ts`
- `packages/connector/src/actions/scorecard/sqlite-scorecard-query.ts`
- `packages/connector/test/fixtures/aidb-scorecard/expected.repo-aidb-standalone.json`
- `packages/connector/test/fixtures/aidb-scorecard/expected.seat-codex.json`
- `packages/connector/test/fixtures/aidb-scorecard/expected.unfiltered.json`
- `packages/connector/test/fixtures/aidb-scorecard/manifest.json`
- `packages/connector/test/fixtures/aidb-scorecard/reviews.fixture.db`
- `packages/connector/test/fixtures/aidb-scorecard/source/repo-key.ts`
- `packages/connector/test/fixtures/aidb-scorecard/source/review-read-sql.ts`
- `packages/connector/test/fixtures/aidb-scorecard/source/scorecard-types.ts`
- `packages/connector/test/fixtures/aidb-scorecard/source/scorecard.ts`
- `packages/connector/test/fixtures/aidb-scorecard/source/seat-id.ts`
- `packages/connector/test/fixtures/aidb-scorecard/source/seat-metadata.ts`
- `packages/connector/test/fixtures/aidb-scorecard/source/sqlite-scorecard-query.ts`
- `packages/connector/test/fixtures/aidb-scorecard/source/tsconfig.json`
- `packages/connector/test/review-reader.test.mts`
- `packages/connector/test/review-scorecard.test.mts`
- `packages/connector/test/scorecard-parity.test.mts`
- `packages/connector/test/scorecard-upstream.test.mts`
- `packages/connector/scripts/check-scorecard-upstream.mts`

### Connector wiring to restore selectively

- `packages/connector/src/actions/executor.ts`: restore the `ReviewReader` and `ReviewReadResult` import, the result union member, the `reviewDatabasePath` option and field, reader field, constructor assignment, and the five `review.*` dispatch cases. The generic unsupported-action fallback replaces the removed handlers while current contract types still include those action names. Keep the fallback for any actions the restored executor does not implement.
- `packages/connector/src/connector.ts`: restore the `reviewDatabasePath` option, `reviewDatabaseOptions` helper and its executor construction call.
- `packages/connector/src/bin.ts`: restore the configured `researchReview.reviewDatabasePath` forwarding to `FleetConnector`.

Reapply only that wiring to the current integration files. Do not replace them wholesale with the archived files. The retained `researchReview` hello flag, Research wiring and `read-seat-controls.test.mts` are separate from the removed Reviews handlers.

### Connector wire messages

Restore `review.prs.list`, `review.pr.read`, `review.round.read`, `review.seat.read` and `review.scorecard` in the existing `connector.action.request` and `connector.action.reply` envelopes, coordinated with the web requests bearing those action names and their `research-review.reply` responses. Current contract definitions are retained by CAI-3394; no contract file is removed. The executor retains the contract's five empty daemon-error mappings and capability exclusions for compilation and hello compatibility. Restore against the current contract and sidecar routing rather than copying their archived integration files.

Restore only the test allowances still needed for these files, then regenerate the line baseline. Run the restored reader, scorecard, parity and upstream tests together with executor, fence, byte-decoding, pane-read, bin and Research/hello checks before publishing.

## Connector Research dashboard and ruling archive (CAI-3395)

CAI-3395 removes the connector's Research dashboard reads and claim ruling action under the Oct 26, 2026 archival ruling approved in CAI-3339, comment `bb0442c6-f9ad-4d96-9854-97dd028b836a`. Restore from branch `archive/research-reviews-scorecard` or tag `archive-research-reviews-scorecard`, both at `14154ac4f51f28ee06c90a5211ac38d610415273`. The Mac archive receipt and the native pre-deletion check verified each removed file's byte length and SHA256 against that archive.

### Research files, tests and fixture to restore

- `packages/connector/src/corpus/research-page-reader.ts`
- `packages/connector/src/corpus/research-ruler.ts`
- `packages/connector/test/research-page-reader.test.mts`
- `packages/connector/test/research-rule.test.mts`
- `packages/connector/test/fixtures/research-rule-replies.json`

### Research wiring to restore selectively

- `packages/connector/src/actions/executor.ts`: restore the reader and ruler imports, result union members, options, fields, constructor assignments, four dashboard read cases, `executeResearchRule`, its dispatch case, `timedLocalRead` and the ruling-specific started-child failure settlement. Keep the generic unsupported-action fallback for actions still unimplemented.
- `packages/connector/src/connector.ts`: restore the reader and ruler option types, forwarding helpers and executor construction arguments.
- `packages/connector/src/bin.ts`: restore `createResearchRuler`, the configured reader and ruler construction, and their forwarding to `FleetConnector`.
- `packages/connector/test/corpus-inbox-lazy-load.test.mts`: restore only the reader-specific SQLite warning assertion when restoring the reader. The inbox-factory positive control and bin/index negative control remain.

Apply these changes selectively to current integration files. Do not replace them wholesale from the archive. Keep shared action settlement and fence admission aligned with their current implementations.

### Research wire actions and retained behavior

Restore `research.runs.list`, `research.run.read`, `research.claim.read`, `research.needsHuman.list` and `research.rule` within `connector.action.request` and `connector.action.reply`, coordinated with the web requests and `research-review.reply` responses. The contract entries, empty daemon-error mappings and capability exclusions remain in place. No contract file is changed by CAI-3395.

The connector also keeps promote, discard and inbox listing, including the evidence step until CAI-3517.

The connector keeps `research.evidence`, its evidence reader and action, research store, store-presence check, passed-evidence handling and inbox integration. It also keeps `packages/connector/test/support/research-store-fixture.mts` and `research-review-contract.test.mts`, including hello compatibility and evidence-capability assertions. The `researchReview` hello flag and config, including the `reviewDatabasePath` condition, remain for CAI-3410.

Restore only allowances required by the restored tests and regenerate the line baseline. Run the restored dashboard and ruling tests with the retained executor, fence, byte-decoding, pane-read, bin/hello, evidence and inbox tests. The stale scorecard-fixture ESLint ignore removed under A1 belongs to the CAI-3394 fixture restoration above; restore it only if that fixture tree is restored.

## Sidecar review handler archive (CAI-3415)

CAI-3415 removes only the sidecar's Research review handler. Restore from the branch or tag above, both at `14154ac4f51f28ee06c90a5211ac38d610415273`. The native check compared the five files containing deletions against that commit byte for byte, and rejected a one-byte change in each comparison.

### Removed files and cases to restore

- `packages/sidecar/src/research-review/index.ts`: `ResearchReviewHandler`, its read and ruling request types, options, fence handling and refusal mapping.
- `packages/sidecar/test/research-rule-handler.test.mts`: the entire file, including its inline ruling fixture, `world` and `fenceWorld` helpers, and these cases:
  - `a ruling stamps the Access identity and dispatches a mutation to the selected host`
  - `retrying arbitrary rulings preserves their UUID, note and identity`
  - `a ${label} ruling is refused without dispatch`
  - `the connector's ${JSON.stringify(result)} reply is forwarded unchanged`
  - `local settlement ${cause} is not-sent`
  - `acknowledged ${code} is not-sent with the connector's code`
  - `authority refusal ${reason} keeps its named cause`
  - `a control leg lost before sending is disconnected`
  - `unknown ${cause} is not confirmed and a retry retains the ruling id`
  - `a ruling waits for the current fence before dispatch`
  - `a fence timeout is disconnected and sends nothing`
  - `a rejected fence wait is not-sent with a fixed cause code`
  - `a host ${reset} during the fence wait is checked again`
- `packages/sidecar/test/research-review-handler.test.mts`: restore the inline operator/read fixtures, `world`, and these handler cases. Keep its existing hello-flag totality case.
  - `checks Access identity before disabled pages, connection and flags`
  - `refuses ${label} without dispatch`
  - `routes an empty settled listing to the selected research host`
  - `local settlement ${reason} names its cause`
  - `acknowledged uplink ${outcome} names its refusal code ${code}`
  - `a dispatcher with no control connection answers disconnected`
  - `unknown settlement remains an error`
  - `authority refusal ${reason} keeps its named failure`
  - `an unacknowledged fence answers read-failed stale-fence without waiting`
  - `${readRequest.type} forwards its payload and store failure reply`
- `packages/sidecar/test/research-review-router.test.mts`: restore `routerRig`, `connection`, `runsListDisposition` and the four handler cases. Keep `without a research handler every read is unsupported`.
  - `the nine research and review reads and research.rule route to the handler`
  - `a read does not hold the connection while the research host answers`
  - `the router passes the connection's Access identity, and its absence is refused`
  - `a handler failure still answers the read`
- `packages/sidecar/test/research-rule-router.test.mts`: restore handler construction in `socketWorld` and the cases `real WebSocket ruling smoke stamps identity and keeps the id on retry` and `raw resolver fields are rejected before validation and identity checks`. The malformed-fields case remains, with the same assertions and a local test handler for generic router validation.
- `packages/sidecar/test/handshake.test.mts`: replace `composed hello omits the research capability even with research review enabled` with the two-case loop `composed hello research capability follows config enabled=${enabled} before host connects`.
- `packages/sidecar/test/helpers.mts`: selectively restore the handler import and `researchReviewWorld`; keep the current `recordingAuthority` and other helpers.

No standalone fixture file is removed. The removed fixtures are inline in the tests listed above. The retained `packages/sidecar/test/research-review-contract.test.mts` protects FeedConsumer capability filtering.

### Sidecar wiring to restore selectively

- `packages/sidecar/src/compose.ts`: restore the handler import, `composedResearchReviewHandler`, controller construction, `researchReviewIsEnabled` and browser hello option forwarding. Preserve the current corpus handler construction.
- `packages/sidecar/src/router/feed-lease.ts`: restore the handler option, field and assignment, `researchReviewDisposition`, `handleResearchReview` and the ten handler dispositions. The cut leaves typed unsupported entries while the contract retains the actions.
- `packages/sidecar/src/router/router.ts`: restore only the raw resolver guard for research rule messages when restoring server-stamped rulings. General router validation stays in place.
- `packages/sidecar/src/sidecar.ts`: restore the browser hello option and `RESEARCH_REVIEW_CAPABILITY` advertisement only when the handler is restored.
- `packages/sidecar/test/lane-revoke.test.mts`: restore the two `researchReviewEnabled: false` fixture options if the restored browser socket type requires them. All revocation assertions remain.

Restore these browser requests together with their connector implementations: `research.runs.list`, `research.run.read`, `research.claim.read`, `research.needsHuman.list`, `research.rule`, `review.prs.list`, `review.pr.read`, `review.round.read`, `review.seat.read` and `review.scorecard`. Their sidecar response is `research-review.reply`. The cut changes no wire contract or connector hello flags.

Evidence remains for CAI-3523 in contract pass CAI-3463, alongside CAI-3517. `packages/sidecar/src/corpus-inbox/index.ts` stays byte-identical, including the ticket-named `researchReviewEnabled` option and evidence gate. Its compose forwarding, `research-evidence.ts`, `corpus-promote-research-evidence.test.mts`, attached `researchEvidence`, evidence hello flags, `researchGate` refusal forwarding and authenticated override author all remain. Plain corpus inbox promote, discard, and listing remain available. The connector's local evidence fallback is unchanged.

After selective restoration, regenerate the line baseline and run the restored handler/ruling tests with the retained capability, inbox, evidence, Access socket and lane-revocation tests. Do not replace integration files wholesale from the archive.

## Contract page wire archive (CAI-3410)

CAI-3410 removes the ten Research, Reviews and Scorecard page actions under the Oct 26 archival ruling. Restore their definitions from `archive/research-reviews-scorecard` or `archive-research-reviews-scorecard`, both published at `14154ac4f51f28ee06c90a5211ac38d610415273`. This cut creates no archive ref. The native pre-deletion comparison matched all seven research files below to that commit by byte length and SHA256 and rejected a one-byte change in each. The comparison covers their pre-cut contents, not the current reduced files.

### Contract files and fixture sections to restore

- `packages/contract/src/research-review.ts`: restore the ten page entries in `researchReviewActions`, their field definitions and the eleven page entries in `researchReviewShapes`: `OutcomeRef`, `RunSummary`, `RunDetail`, `RunClaim`, `ReportVersion`, `ClaimReceipts`, `NeedsHumanClaim`, `ReviewFinding`, `RoundSeat`, `SeatRound` and `ScorecardSeat`.
- `packages/contract/src/message-table.ts`: restore the research action import, ten browser request entries and the action-discriminated `research-review.reply` entry.
- `packages/contract/src/fleet/uplink-wire.ts`: restore the ten entries in `UPLINK_ACTION_NAMES` and the request and reply switch cases. Keep the current evidence parsing and hello handling.
- `packages/contract/scripts/generator.mts`: restore the server-stamped `resolver` field of the research rule payload in type and schema generation.
- Regenerate `packages/contract/src/generated/research-review.ts`, `types.ts`, `validators.ts` and their exports through `pnpm --filter @cairn/contract generate`. Do not copy generated files over later contract changes. The research generated module and its existing barrel exports remain for evidence.
- `packages/contract/test/fixtures/research-review-wire.json`: restore the ten page action fixtures, their payloads and replies, and the eleven page shape fixtures listed above. The evidence bundle, evidence action, inbox identity action and shared store failures remain.

The seven byte-compared files are `src/research-review.ts`, `src/generated/research-review.ts`, `test/research-review-wire.test.mts`, `test/fixtures/research-review-wire.json`, `test/fixtures/pre-research-review-hello.mts`, `test/fixtures/pre-research-review-hello-source.json` and `test/fixtures/pre-research-review-hello-runner.mts`, all under `packages/contract`. All three hello fixtures remain unchanged. This note's other mixed files are a feature restoration inventory; their later changes were not claimed to match whole archived files.

The mixed files' immediate pre-cut snapshots are at `844dba27607071de47c4197e426e5be8a70c2f0d`. Use that base for the 20-line and 77-line sidecar test snapshots below; the older archive also contains handlers removed by earlier cuts.

### Contract wire messages to restore

Restore these actions in the browser request table and the connector request/reply envelopes:

- `research.runs.list`
- `research.run.read`
- `research.claim.read`
- `research.needsHuman.list`
- `research.rule`
- `review.prs.list`
- `review.pr.read`
- `review.round.read`
- `review.seat.read`
- `review.scorecard`

Restore `research-review.reply` with the matching action-specific reply variants. Do not change the protocol versions solely to restore these entries; coordinate compatibility with the restored connector and sidecar handlers.

### Tests and inline fixtures to restore selectively

- `packages/contract/test/research-review-wire.test.mts`: restore both loop-generated cases for each retired action, `${entry.action} boundary fixtures parse and reject missing or malformed payloads` and `${entry.action} accepts every reply and keeps failures distinct`. Restore the page portions of the totality, shared-shape and browser-reply cases, the browser request/reply branches, and the two removed cases `empty pages, missing reports and null seat verdicts remain explicit` and `values AIDB defines reach the browser unchanged, including ones this build has not seen`. Keep every evidence, hello, attribution and evidence-reply exclusion assertion.
- `packages/contract/test/contract.test.mts`: restore only the ten action names in the fleet-wide command list.
- `packages/contract/test/fleet-wire.test.mts`: restore only those ten names in the independently listed uplink vocabulary.
- `packages/contract/test/generator.test.mts`: the general artifact case now checks the retained evidence bundle schema. Add the page schema expectation back when its generation returns, retaining the evidence assertion.
- `packages/connector/test/uplink-ack.test.mts`: restore the ten page names in `FLAG_OFFERED_ACTIONS` and update its explanatory comment for the restored flag-based actions.
- `packages/sidecar/test/research-review-router.test.mts`: restore the entire 20-line pre-cut file, its `READ_NAMES` fixture and `without a research handler every read is unsupported` case when those messages exist again.
- `packages/sidecar/test/research-rule-router.test.mts`: restore the entire 77-line pre-cut file, its inline `ruling`, `socketWorld` fixture and `missing, empty and malformed ruling fields never dispatch` case. Coordinate the handler with the earlier sidecar restoration inventory above.
- `packages/sidecar/test/research-review-handler.test.mts`: restore the ten page rows in the independent hello flag table expectation, keeping the two evidence rows.
- `packages/sidecar/test/connector-uplink-version-mismatch.test.mts`: the flag admission/reset and flag isolation cases now use `research.evidence`, a document ID and a `store-missing` reply instead of the removed runs list. Keep these evidence checks when adding page coverage back.
- `packages/sidecar/test/fleet-fence-authority.test.mts`: restore the ten authority expectation rows; only `research.rule` is a mutation.
- `packages/sidecar/test/router-lane.test.mts`: restore `research.rule` to the lane refusal list.

No test of surviving evidence is deleted. `packages/connector/test/research-review-contract.test.mts` still reads the reduced independent fixture and exercises both retained actions and pre-change hello compatibility.

### Consumer wiring and shared records on restore

- `packages/connector/src/actions/executor.ts`: restore the ten empty daemon-error mappings and page names in `RESEARCH_REVIEW_ACTIONS` when the typed actions return. Keep evidence excluded from feed capabilities.
- `packages/sidecar/src/connector-uplink/machine-authority.ts`: restore the ten authority rows with their archived mutation, scope and evidence settings.
- `packages/sidecar/src/connector-uplink/hello-flags.ts`: restore the ten page names under `researchReview`; retain `research.evidence` and the separate `corpusPromoteEvidence` identity action.
- `packages/sidecar/src/router/feed-lease.ts`: restore the ten typed unsupported dispositions, or the restored handler dispositions from the sidecar inventory when that handler returns.
- Reconcile `scripts/line-baseline.json`, the config guard's reference record, `scripts/test-shape-allowances.json`, the PowerShell and child-process allowance records and the Knip baseline against the restored code. Restore only required entries and regenerate supported records with their existing tools. The Mac relay owns these shared records for this cut.

The retained contract API includes hand-written `research.evidence` and `corpus.inbox.identity`, `ResearchEvidenceBundle`, `researchEvidenceBundleSchema`, the two actions' payload/result types and schemas, and their typed maps. Promotion envelopes still preserve unknown and incomplete evidence kinds for the downstream gate. `researchReview` configuration, its defaults and validation, connector hello advertisement, evidence gating, hello compatibility and `fleet.reviewResearchHostNodeId` remain. Their later removal belongs to CAI-3531 after CAI-3517 and CAI-3523. Corpus promote, discard and inbox listing remain available.

## Corpus promotion gate archive (CAI-3409)

CAI-3409 applies the Oct 26 operator decision: promotion no longer checks research evidence. The fan-out agent verifies evidence. Research-named documents promote without an evidence reader; ordinary promotion guards still apply.

Restore from branch `archive/research-reviews-scorecard` or tag `archive-research-reviews-scorecard`, both published at `14154ac4f51f28ee06c90a5211ac38d610415273`. This cut creates no archive refs. The native pre-deletion receipt compares the full gate source (24,224 bytes, SHA256 `602baa32eb7f9d70623d63125f0c67517e941f3f9322a37cf7e986895718698b`) and test (36,570 bytes, SHA256 `eef21dbf04d80dec90eea009b3c05525b16f6aeee2973b534165e718df580551`) against that commit and rejects a one-byte change in each. The source is reduced in place; only the test is a byte-verified whole-file deletion.

### Gate implementation and reader API

Restore `evaluateResearchPromotion` and its exclusive helpers in `packages/corpus-core/src/inbox/research-promotion-gate.ts`. Removed declarations: `CITATION_FAILED_OUTCOMES`, `CLAIM_OUTCOMES`, `NEEDS_HUMAN_RESOLUTIONS`, `LEDGER_IMPORTANCE_VALUES`, `RUN_KINDS`, `CORROBORATION_GAP_STATE`, `WAIVABLE_REASONS`, `basename`, `runReference`, `attachmentFingerprint`, `unavailable`, `isOneOf`, `hasCompletePair`, `referencesMatch`, `validClaimId`, `reportStates`, `judgeStateForVerdict`, `gatedImportance`, `distinctSorted`, `sameStrings`, `ValidatedLineage`, `UnavailableVerdict`, `validateClosedValues`, `validateRunLineage`, `indexClaims`, `indexOutcomes`, `indexLedgerClaims`, `indexClusterClaims`, `validateEvidence`, `readEvidence`, `evaluateResearchPromotion`.

The reduced file retains `ResearchStoreAbsentError`, `isResearchJudgeVerdict`, the evidence interfaces and their required types. It also retains verdict/report declarations used by the connector and the compatibility gate error/override declarations in `inbox-actions.ts`. These declarations do not evaluate promotion. Do not move the surviving reader API to another module while restoring.

### Mixed files to restore selectively

- `packages/corpus-core/src/inbox/inbox-actions.ts`: restore the evaluator and core gate-helper imports, `overrideTargetsMatch`, `recordableClusters`, `applyResearchPromotionGate`, and the gate call before create/update. Restore gated text forwarding and evaluation/override stamping together. Keep current secret scanning, wipe and stale guards, trust/provenance, locking, atomic create/replace and cleanup reporting.
- `packages/corpus-core/src/inbox/index.ts`: restore the evaluator export when its implementation is restored.
- `packages/corpus-core/src/inbox/inbox-actions.test.ts`: restore gate fixtures, the attachment-driven gate group, the research gate group and the waived-cluster group. Reconcile the no-reader create case and research update case with the restored policy. Retain their live/staged-byte checks and all ordinary guards.
- `packages/corpus-core/src/inbox-publisher-secret-oracle.test.ts`: restore the evidence builder, research reader and override promotion fixture when the gate returns. Restore `origin` and `override-reason` placements only when the gate writes their fields again. Promotion strips both legacy verification records before every create, update or topic path; those metadata-only placements and their positive-control rows are retired under validity step 0. Every other placement and assertion remains byte-identical.
- `packages/connector/test/corpus-inbox.test.mts`: restore typed gate refusals, evaluation/override stamping, stale-override refusal and unreadable-store refusal expectations with the gate.
- `packages/connector/test/corpus-inbox-concurrency.test.mts`: both submissions now wait at the existing `promoteEntry` seam before either starts promotion. Preserve that overlap and the byte-identical promote-once, typed refusal and live/staged state assertions when restoring gate wiring.
- `packages/connector/test/corpus-passed-evidence.test.mts`: restore gate-based local-store controls and evidence selection/reset assertions. Current successful controls reset their own live files before restaging.
- `packages/connector/test/passed-evidence-mapping.test.mts`: restore evaluator verdict assertions around the retained reader input table. Keep direct reader checks and malformed nested schema checks.
- `packages/sidecar/smoke/corpus-inbox-smoke.mts`: restore the optional research-store section's gate refusal and authored override expectations, plus its header, only with the gate. The current two-argument smoke instead requires promotion without verification records and an entry-not-found refusal on repeat. Preserve its other smoke behavior.

No connector source, reader, research store, passed-evidence implementation, contract, web or protocol file changes in this cut. The sidecar change is limited to the smoke above. The publisher API and its live consumer declarations remain for the later cuts. These mixed files are a selective restoration inventory; they are not claimed to be byte-identical to the archive. The immediate pre-cut snapshot is `2b137b8621f700d1bb8289730def21b6176fa7f4`.

### Tests retired with the gate

Restore `packages/corpus-core/src/inbox/research-promotion-gate.test.ts` from the archive as a whole. Its 74 runtime cases test the evaluator, including citation/judge outcomes, lineage, content hashes, importance, attachment/store absence, malformed evidence and the decision table. The retired mixed-file case identities are:
- `gates and stamps a document whose name carries no research suffix`.
- `refuses an unsuffixed document whose attached evidence is adverse`.
- `records a stamped override when that adverse refusal is deliberately waived`.
- `promotes an ordinary document the store answered about and holds nothing for`.
- `promotes an ordinary document on a machine that has no research store at all`.
- `still demands evidence for a research-named document when the store is absent`.
- `refuses every promotion while the store exists and cannot be read`.
- `lets an unreadable store be waived so a corrupt store cannot wedge the inbox`.
- `gates an unsuffixed attached document on the update path too`.
- `fails closed when no research reader is supplied`.
- `writes an evaluation record and structurally removes a staged override`.
- `records content_bound false for an attachment recorded before the hash existed`.
- `records content_bound true when the attached hash covers the staged bytes`.
- `binds a staged document that still carries a stale gate block to the hash of its clean text`.
- `refuses a staged document edited after its attachment, without a live write`.
- `refuses an override for a staged document edited after its attachment`.
- `strips a staged override behind an opening fence with trailing whitespace`.
- `surfaces store read failure as a waivable typed error without a live write`.
- `reports a failed member on an okay cluster instead of skipping it`.
- `runs the research gate before both successful and stale update checks` (its update and stale-base behavior remains in the no-reader update case).
- `records a trimmed self-asserted override`.
- `rejects an override when the attachment changes with reused cluster ids`.
- `throws a typed stale-override error when fresh evidence now allows promotion`.
- `property-checks override freshness and non-blank identity fields`.
- `carries both the okay label and the judge rejection into the promoted document`.

### Shared records and verification on restoration

Reconcile `scripts/line-baseline.json`, the config guard reference record, test-shape allowances, PowerShell and child-process allowances, and the Knip baseline with the restored code. Restore only needed entries and regenerate supported records through their existing tools. The Mac relay owns those shared records, the archive-path merge-check exception and publication. Restore the gate with its connector callers, then run both package builds, typechecks, full suites, reader/schema checks, secret oracle, wipe/stale controls and real filesystem promotion tests. Coordinate evidence and override fields with CAI-3411, reader retirement with CAI-3517, sidecar collection with CAI-3523, web override UI with CAI-3534 and config/hello with CAI-3531.

## CAI-3523: sidecar promotion evidence collector

CAI-3523 removes the sidecar's promotion evidence collection after CAI-3409 removed the promotion judge gate. This cut lands in contract pass CAI-3463. Ordinary inbox listing, promotion and discard remain.

### Complete file restoration

Restore `packages/sidecar/src/corpus-inbox/research-evidence.ts` from archive commit `14154ac4f51f28ee06c90a5211ac38d610415273`, on the published `archive/research-reviews-scorecard` branch and tag. Its exact-base copy is 3,972 bytes, SHA256 `8ece329b552e1eff31dc4e17ce3259027c79d7d2a03c7a47e36269798ff12c33`. The native comparison verified those bytes and rejected a one-byte mismatch before removal.

The removed declarations are `ResearchEvidence`, `EvidenceOptions`, `unread`, `collectPromotionEvidence`, `refusalCode` and `beforeDeadline`. They collected canonical identity and remote evidence under half the request budget, and mapped failed reads to unread evidence.

### Mixed files require selective restoration

- `packages/sidecar/src/corpus-inbox/index.ts`: restore the collector and `HelloFlags` imports, collector-only options and fields, constructor wiring, pre-read and compatibility checks, evidence payload attachment and `#evidenceUnsupported`. Preserve Access authorization, canonical routing, capability checks, the full deadline, current-fence readiness, authenticated override identity, secret/refusal forwarding and typed replies.
- `packages/sidecar/src/compose.ts`: restore the three collector-only option forwards when the collector returns. The retained handler takes the existing `routing` object directly. Preserve other composition changes already present at exact base `bbd914957a5c6f2289c5070af8e46b4b267d0aa0`; this file differs from the historical archive.
- `packages/sidecar/test/corpus-promote-research-evidence.test.mts`: restore the collector-only configuration, identity, host, failure, evidence deadline and compatibility cases with the collector. Six surviving cases remain in this file: canonical promotion payload/mutation/deadline, the canonical node's session binding, Access/canonical/connectivity refusals, expired-budget no-mutation, ignored browser evidence and single-action listing/discard routing. Their evidence-only assertions retire; their surviving assertions remain. The expired-budget setup uses the existing clock and readiness callback instead of waiting for evidence.

Exact-base copies of all mixed files were preserved before editing. The inbox handler and mixed test matched the historical archive at this base; `compose.ts` did not. Do not replace a current mixed file wholesale from that older archive. Keep the CAI-3409 promotion behavior and smoke corrections when restoring this collector unless the promotion policy is separately restored.

### Shared records and verification on restoration

The Mac relay owns reconciliation of line baselines, config references, test-shape and child-process allowances, PowerShell counts and the Knip baseline. Restore only entries the restored code needs, using the existing tools. It also owns the archive-path merge-check exception, review and publication. Coordinate collector restoration with the connector reader, promotion policy and later contract/config retirement tickets.

Run the sidecar/MCP prerequisite build, sidecar typecheck and full package suite, retained local guard controls and native filesystem promotion checks. The contract pass's Nightly after-run on the final cut covers promotion end to end. The standalone inbox smoke is not a gate for this cut; the unchanged smoke script is not run here, and the operator's M5 Mac has no smoke obligation.

## Corpus inbox research override archive (CAI-3534)

CAI-3534 retires the web inbox's research override and stale-override retry after CAI-3409 removed the promotion gate. The transport keeps sending `researchOverride: null` until CAI-3411 removes the required wire field. Ordinary listing, promote, discard, wipe confirmation, secret refusals and document-detail theme checks remain.

### Web files to restore selectively

Use immediate pre-cut commit `bbd914957a5c6f2289c5070af8e46b4b267d0aa0` for all nine mixed files below. Their exact Git-object bytes were preserved before the cut, and each comparison rejected a one-byte mismatch. No complete file is removed. The historical branch `archive/research-reviews-scorecard` and tag `archive-research-reviews-scorecard` remain at `14154ac4f51f28ee06c90a5211ac38d610415273`; eight files match that historical commit, while `useLiveFleetSource.ts` has newer integration changes. The immediate base preserves the current integration and CAI-3409-era tests without relying on historical equality.

- `apps/web/src/features/corpus/inbox-state.ts`: restore `CorpusResearchOverride`, `CorpusResearchGate`, the refusal's `researchGate` field and extraction, and `CorpusPromoteOptions.researchOverride`.
- `apps/web/src/features/corpus/inbox-view.tsx`: restore the gate-derived state, research error formatting, override reason and dialog, `onConfirmResearchOverride`, stale retry, and override-aware promotion notices. Keep the current discard and wipe flows when integrating.
- `apps/web/src/features/transport/useLiveFleetSource.ts`: restore `options.researchOverride` forwarding in place of the explicit null, coordinated with the matching contract version. Preserve current request registration, routing and `allowWipe` handling.
- `apps/web/src/features/corpus/promotion-notices.ts`: restore the `overridden` argument, recorded-override warning and matching success condition, together with its caller.
- `apps/web/src/features/corpus/inbox-view.stories.tsx`: restore `ResearchGateDialog` and its captured refusal replay.
- `apps/web/src/features/corpus/inbox-captured-frames.ts`: restore `refusedResearchGate`, `refusedResearchOverrideStale` and `promotedWithOverride`. All 22 retained entries keep their captured bytes; capture any changed peer replies from a real run.
- `apps/web/test/corpus-inbox-view.test.mts`: restore the override-dialog and stale-override retry cases. The existing null-field, ordinary listing, promote, discard, wipe, secret and session checks remain unchanged.
- `apps/web/test/corpus-promotion-notices.test.mts`: restore the overridden-promotion warning case and the second argument to retained notice calls. The retained expected notice arrays are unchanged by this cut.
- `apps/web/test/corpus-reader-geometry.test.mts`: restore `DialogBackgrounds`, `readDialogBackgrounds`, their exclusive `transparentBackground` and `appBackground` constants (with the latter's docstring), and the research-dialog case for both colour schemes. Document-detail drawer portal/theme checks remain and are not replacements for a restored research dialog.

### Shared records and verification on web restoration

Integrate these hunks into current files, rather than replacing mixed files wholesale. Coordinate restored gate and override fields with CAI-3411, the connector reader with CAI-3517, and sidecar collection with CAI-3523. Reconcile the line baseline, test-shape allowances, Knip baseline, config guard reference record, and child-process/PowerShell allowances through their existing tools; restore only entries the restored code needs. The Mac relay owns shared-record changes, the archive-path merge-check exception and publication.

Build the web and MCP dependency closures, run the full web suite and typecheck, then prove the required null-field send, ordinary promote row removal, `allowWipe` forwarding and lock-release warnings with local red controls. Exercise the real browser/WebSocket inbox path and inspect the restored override, ordinary discard and wipe confirmation on the Mac before publication.

## CAI-3517: connector evidence reader

The connector evidence read and its unused promotion reader wiring leave after CAI-3409 removes the publisher's research gate. The five source files and their exclusive tests and fixture form one dependency closure.

### Complete files to restore

Restore these seven files byte for byte from `14154ac4f51f28ee06c90a5211ac38d610415273`, the `archive/research-reviews-scorecard` branch and `archive-research-reviews-scorecard` tag:

- `packages/connector/src/corpus/research-evidence-reader.ts`: `ResearchEvidenceQuery`, `readResearchEvidence` and their row mappers.
- `packages/connector/src/corpus/research-evidence-action.ts`: `ResearchEvidenceActionResult`, `researchEvidenceFromQuery`, `readResearchEvidenceAction`.
- `packages/connector/src/corpus/research-store.ts`: `NodeSqliteQuery`, `researchStoreEvidenceReader`.
- `packages/connector/src/corpus/research-store-presence.ts`: `isResearchStoreMissing`.
- `packages/connector/src/corpus/passed-evidence.ts`: `passedResearchEvidenceReader`.
- `packages/connector/test/research-evidence-action.test.mts`.
- `packages/connector/test/support/research-store-fixture.mts`: `writeResearchStore` and its fixture declarations.

Restore `packages/connector/test/passed-evidence-mapping.test.mts` and `packages/connector/test/corpus-passed-evidence.test.mts` from the immediate base, `bbd914957a5c6f2289c5070af8e46b4b267d0aa0`. CAI-3409 changed both; they are not byte-identical to the historical archive. Restore their gate expectations selectively if restoring the gate itself.

### Mixed wiring and retained checks

Restore `executeResearchEvidence`, its result type and database option in `actions/executor.ts`; `researchEvidenceOptions` and the option in `connector.ts`; and the option forwarding in `bin.ts`. Reconnect the reader option and passed-evidence adapter in `corpus/inbox.ts`, the store construction in `corpus/inbox-factory.ts`, and the database-path arguments in `corpus/canonical-inbox.ts` and `bin.ts` together. Preserve `{config, environment}` propagation and canonical-only loading. Until declaration retirement, `research.evidence` has a typed unsupported reply, while config, hello flags, inbox identity and override compatibility remain.

The three mixed filesystem promotion cases from `corpus-passed-evidence.test.mts` become two cases in `corpus-inbox.test.mts`: direct and canonical promotion, exact live bytes, staged removal, and passed, unread, unknown or omitted evidence. Local-store setup and reader-count assertions retire with the reader. Existing inbox guard assertions remain, and `corpus-inbox-concurrency.test.mts` keeps its overlapping submissions, promote-once count, typed refusal and live/staged assertions. Both mixed files have an exact pre-cut version at the immediate base; restore reader setup selectively without replacing those retained checks.

On restoration, reconcile line counts, config references, test-shape allowances, PowerShell and child-process allowances, and Knip records through their existing tools. The Mac relay owns those shared updates and the archive-path merge-check exception. Coordinate the remaining declarations with CAI-3411, config and hello with CAI-3531, sidecar collection with CAI-3523 and web override controls with CAI-3534. Rebuild, typecheck and run the connector suite and real filesystem promotion controls after restoring the closure.

## CAI-3531: research config and connector hello flag

CAI-3531 removes the optional `researchReview` config block, its enabled/host-key refinements, connector option forwarding and hello advertisement, and sidecar flag storage and dispatcher admission. The evidence reader and collector were already retired by CAI-3517 and CAI-3523. The root config schema keeps `researchReview` as a retired optional field of any shape that nothing reads, so a config that still holds the block loads on every path, including install, admission and setup. On restoration, replace that placeholder with the archived object schema and its refinements.

### Immediate-base files to restore selectively

All 13 files below are mixed files. Their exact pre-cut bytes were saved and verified against the issuing Git objects at `87282010297e949e4c87ee1d058a39b2d77d369e`; each comparison also rejected a one-byte mismatch. Use `git show 87282010297e949e4c87ee1d058a39b2d77d369e:<path>` to obtain a preimage and integrate only the listed hunks into the current file. Do not replace a mixed file wholesale.

The historical archive branch and tag still resolve to `14154ac4f51f28ee06c90a5211ac38d610415273`. Only five of these 13 files match that commit: config schema, config tests, connector bin tests, connector research contract tests and sidecar server. The immediate base preserves later integration changes in the other eight. This archive note itself did not exist at the historical commit.

| Mixed file | Pre-cut SHA-256 | Hunks to restore together |
| --- | --- | --- |
| `packages/contract/src/config-schema.ts` | `b0f70cdb4c76f2d92bff177b6cbcf7935c6b17f922c36b7aa46bde0719de8a85` | Optional strict `researchReview` object, the enabled and research host refinements and four research identity-path entries. |
| `packages/contract/src/fleet/uplink-wire.ts` | `509e0899045dc210a77f972b7b50d63f74adc199730365ea4b5bdf1b05a606ca` | `ConnectorHelloFrame.researchReview` and its hello parser spread. |
| `packages/contract/test/config.test.mts` | `563c9023b11b5fcff2f0d7841246bdd77cbe7390549e2a794382895f27f55004` | Four config cases, `validResearchHost`, `assertConfigRefusedAt`, `setConfigPath`, four independent path rows and their research-only validation branch. |
| `packages/contract/test/research-review-wire.test.mts` | `4380d50320f35649d6c0c8b2d66f4b461ae720c57d90ee07b79d25ffa8646aaa` | Current-parser research flag assertions and malformed research flag rows in the retained hello case. |
| `packages/connector/src/bin.ts` | `3a9b5bdf52e42c813c5459babbedb5ed74aabe5bec41436e6b1dad571bbf890b` | Config-to-connector research option forwarding. |
| `packages/connector/src/connector.ts` | `48bdf2239c892f0e4ea9ca6ccd21dc74cabf76e21b5190b847cc26893ca09627` | Research option type and its import, flag computation from four config fields and both hello spreads. |
| `packages/connector/test/bin.test.mts` | `827bf4b5bc6a05345583a825cdd0f2111210d2acb773127aa301bad0597ba548` | Both generated `buildConnector` research flag cases and their exclusive setup. |
| `packages/connector/test/research-review-contract.test.mts` | `cb34d16c9762599d4c57357eae860cd4900f54b2eeb38c41f1d9145fcff471fb` | Three research config table rows per role, config parsing and forwarding, flag assertion and condition around the frozen-parser checks. |
| `packages/sidecar/src/connector-uplink/hello-flags.ts` | `77ddc01df8f3bc3f03c767bea8365449b840b2ddb185da7f08dba6c973da99d6` | Research boolean and its `research.evidence` action row. |
| `packages/sidecar/src/connector-uplink/server.ts` | `51336eb166f768c77b3f4cd72370b892549de86375ac1472daf2d89a95e1e804` | Research flag initialization, hello extraction and dispatcher admission spread. |
| `packages/sidecar/test/research-review-handler.test.mts` | `4f2550184b91e68f36095efde8c3fd22f6d7244aafae5243c36252f6da42a47e` | Independent research action-table expectation; retain the corpus row. |
| `packages/sidecar/test/connector-uplink-version-mismatch.test.mts` | `68ddd48824a02259bc5a5f4ea99a6fd82d0882c8f32d8c22e22bb12ebc618329` | Research setup and expectations in both mixed flag cases; coordinate the first case's dispatcher action with restored evidence routing. |
| `packages/sidecar/test/handshake.test.mts` | `fee8c1a83094d744deec3e620c65d8d87cfd174b4e91438d9d984571e8598f90` | Research config setup and the title suffix in the retained composed-hello case. |

### Retained behavior and coordinated restoration

Keep `fleet.reviewResearchHostNodeId`, fleet defaults, socket refinements, `corpusPromoteEvidence` parsing and advertisement, corpus identity admission, protocol constants, promote, discard and inbox listing. `optionalResearchReviewFlag` still parses the corpus flag. Frozen hello fixtures, research action/result declarations and generated shapes, and generic wire attribution strings remain outside this cut.

The retained contract hello case checks the corpus flag and malformed corpus values; its frozen-parser input still injects both historical flags. The connector retains the canonical/member pair with the original `no research section` titles, actual emitted hellos, corpus capability checks, legacy flag acceptance and unknown-action rejection. The unsupported-action case remains unchanged. Sidecar retains corpus admission over a real WebSocket, flag absence/refusal, replacement clearing, feed capabilities and the independent table expectation. The composed browser hello still omits the research capability and keeps its fleet selector setup; only its obsolete research config and title suffix retire.

Restore config, advertisement and admission together with CAI-3517's connector evidence reader and CAI-3523's sidecar collector. Coordinate research action and generated declaration restoration with CAI-3410 and promotion evidence declarations with CAI-3411 if those later cuts have landed. Neither `compose.ts` nor `install-config.ts` changes in CAI-3531; restore their separately archived wiring only with the feature that needs it.

Reconcile line counts, config references, test-shape and child-process allowances, PowerShell counts and Knip records using their existing tools. The Mac relay owns those shared records, the archive-path review exception and publication. Rebuild the MCP/connector/sidecar/CLI closure, run all three full package suites and typechecks, verify generated output, and repeat the selector-registration, corpus hello parsing and corpus flag admission assertion controls. The contract pass's final-cut Nightly after-run covers promotion end to end; this cut adds no standalone smoke or install run.

## CAI-3411: promotion research wire retirement

This section supersedes earlier restoration notes that require current promote senders to emit null research fields. Current senders omit `researchOverride` and `researchEvidence`; current refusals omit `researchGate`. Older values, including malformed values, remain accepted and ignored on both wire legs. `research-gate` and `research-override-stale` remain accepted refusal strings for older peers. Promotion of a staged inbox path, discard and inbox listing remain active.

The exact pre-cut commit is `4c0d042f91c203e2c464e643f0d85c88deb34bcc`. Its Git blobs, rather than the older archive branch, are the immutable preimages for these mixed files. The native relay includes `.lane/preimages.json` and `.lane/preimages/<path>` with all 40 byte copies. Every copy was checked against the issuing Git blob before the cut. A one-byte XOR change to the message-table preimage was rejected. The table below identifies the same blobs independently of the native artifact paths.

### Exact preimages and selective restoration

Restore only the named feature hunks onto the then-current source. Do not replace mixed files wholesale or overwrite later changes. The archive document itself is append-only; its preimage establishes the unchanged prefix, not an instruction to delete later entries.

| Path | Pre-cut SHA-256 | Issuing Git blob | Selective restoration |
| --- | --- | --- | --- |
| `packages/contract/src/message-table.ts` | `ec7bd134f138c0fde172fadd277fe102505d77ecc0e960f557fb3d47d55e1b23` | `8832828ba674ea2b58364fe12f40cf430ef81d12` | Retire active override/gate schema, target-only helpers and gate refinements; retain explicit read compatibility for retired reason values. |
| `packages/contract/src/fleet/uplink-wire.ts` | `1c8847744665e5bccfee31516af8e19ce9eb2714f74f5c45b287e3234a088e6a` | `932797b7d7a1c6596ac2b6f2d6e15fee63d107c7` | Retire evidence action unions/parsers, active promote fields, target/evidence validators and gate-only result handling; ignore retired extra keys and accept field-free requests/refusals. |
| `packages/contract/src/research-review.ts` | `68507fa44c4d2dffb9b68e0218bce2f4ab538c2ce50edec89274fa4422f5758b` | `5473685aec5b89e140a68fc7f3d3a090caab0f26` | Retire the two remaining actions and generated evidence shapes. The capability constant is separable and need not be deleted to satisfy the requested evidence API cut. |
| `packages/contract/src/fleet.ts` | `05e567c080753e69bf32584fe9d88a77c0dadc9103ee9488cad637e66bf5e6bc` | `ef2e1b6addc678699ab44d6bf3937018a892a49b` | Remove CorpusResearchGate and CorpusResearchGateTarget named type exports, plus the evidence-generated public re-export. |
| `packages/contract/src/config-schema.ts` | `989aac0f840678852bc50249f79e5bcc5d873516b7b721ec2d60e50aad7f262a` | `f144aab0f2eae7ad4b927524a97a8c7297675c88` | Remove only the default run-store constant and its exclusive explanatory lines; preserve retired researchReview input placeholder and live fleet keys. |
| `packages/contract/src/config.ts` | `d950e885db929283d9dfd814106328a3771d7f1ebeebb0c8e681dda665efe98c` | `f18b70b3097918e68971bdfc06871de480f73f95` | Remove default run-store constant re-export. |
| `packages/contract/scripts/generator.mts` | `20f1edb841ac267846a09ac2e63e3cd9db3396d702c24016482da38930113fb9` | `6ae0eabe13a578d267f8a630b1cfadf0905fb286` | Remove research-review imports, generator output and generated barrel export, preserving the general wire generator. |
| `packages/connector/src/actions/executor.ts` | `d285ecf26fcf2ab62293f88c04abfd67e2cb3b2dd7514ad53909f10f11cbb6e0` | `62e9a28e0297e92bd932367eb54d13185d20a7ac` | Remove evidence/identity-only types, daemon map rows, capability exclusions, unsupported evidence branch and identity dispatch; preserve three ordinary inbox cases and fence admission. |
| `packages/connector/src/corpus/inbox.ts` | `d02294d9ede75f21dbd556eff091ea59b51a7ac39bf3a2d3b1f8682d4268f628` | `5dbdfd86727a0bc4b5a9e9bbb54f1e7449cc1e89` | Remove research target adapters, error mappings, override forwarding and new refusal researchGate:null emissions. Preserve real filesystem promotion, the leak scan, discard and listing. |
| `packages/sidecar/src/corpus-inbox/index.ts` | `2c8e2a9b3ec388400a0513d581a74fc3cd1dd1e42bc13b66b41a95d910431271` | `c70c3f8596544e1796d1dc6f060612cfeaf1db33` | Remove gate forwarding and override identity stamping; emit only stagedRelativePath and allowWipe for promote. Preserve Access identity authorization, canonical routing, fences, budgets and typed results. |
| `packages/sidecar/src/connector-uplink/machine-authority.ts` | `7f6166d6383c06c2ad454cf2c90a14afa9b5777e052938c29746dea9754a5a31` | `2892b4d13475aefd9c2ed8d8868a919469bd7d4c` | Remove the two retired action table rows while preserving promote/discard/list authority rows. |
| `packages/sidecar/src/connector-uplink/hello-flags.ts` | `36abc0ca3d8eddfa38dba8d34e7229c1d0ce339832a69765da6bfbbb71e68f72` | `a46a4987dbfe2335ae6aa8a88d258124c94503b8` | Retire the final identity-only flag table and module with its consumers; parent approved corpusPromoteEvidence retirement. |
| `packages/sidecar/smoke/corpus-inbox-smoke.mts` | `a335841842a49b39934d26d48636b870a2530ebf8ff8357289fc125f0c86547e` | `723d7dd20cae49b914e23896d22bb87d83b763e1` | Remove the public constant import and active null-field senders. Retain ordinary smoke assertions and any preserved legacy-input fixture section. |
| `apps/web/src/features/transport/useLiveFleetSource.ts` | `94743c7d4be7533fa723c79926349e1660cc226a0b3d335e981dc12ddfe37465` | `83d7d22e1da44bc2a8eb8158f156f24ff2282bc0` | Remove the live researchOverride:null send. Keep request registration, selected node/path, allowWipe and discard behavior. |
| `packages/connector/src/connector.ts` | `ed889f96b55a2dc82b35a3770636621c222f62abe647d039f230cb874d0c9646` | `6afaaa7d41ac874bf4108b39f41cfae9b4e437bb` | Retire corpusPromoteEvidence advertisement in both emitted hello forms; preserve all current capabilities and unrelated hello fields. |
| `packages/sidecar/src/connector-uplink/server.ts` | `5533f9bf8303539053b833fc69417460023a79a3383753bbeb433fc6c35d0c48` | `4c6566c516e6811597f8fd1a02ee134d08b73499` | Remove hello flag storage, accessor and identity-only dispatcher admission; preserve ordinary capabilities, control-leg replacement and feed state. |
| `packages/contract/src/generated/types.ts` | `9a3b5adc134a2a9fa3ecf57b5c8a8091d636016a8bf143b37c0c86cbf83b2ed2` | `a1c6a9c4b31c30b32347530dc8800602df56cb26` | Regenerate from source; remove active promote override/gate fields. Backward-read reason values must not accidentally become rejected. |
| `packages/contract/src/generated/validators.ts` | `24d8c886e060ea4474347ea4c4b7c2607b08bb9b4f4641a01e7527a27216d8a0` | `8f8b8dffab91c2ddef887bc15b939177565cc73e` | Regenerate from source; strip retired extra keys and remove gate validation/refinement obligations. |
| `packages/contract/src/generated/index.ts` | `4fbb9aa745291971e711fb27b211dc0947735e74ad2c8c753bd6b5abdb9b38e6` | `29836463596c19553bd45d32ceb49d81eeb18b58` | Regenerate without evidence-schema export. |
| `packages/contract/src/generated/research-review.ts` | `853331acf49c0b2ed6b1a3924da7e14161d6f410e57bb1d3e75481ac8a49f29a` | `253ecbedbfcfd2fb03f251b2e5a4ea976fde5a0c` | Remove generated evidence API output after generator and all imports are retired. |
| `packages/contract/test/corpus-inbox.test.mts` | `514877cc5c2f0855c04c57199db3d9811585b5ba51b1ee985fb54500c269f554` | `4bbe95e283068964fc42338874ad611f301b8fc0` | Rewrite removed-field assertions, preserve request/reply, listing, refusal, leak-scan, malformed and older-peer coverage; use raw legacy input to verify retirement compatibility. |
| `packages/contract/test/corpus-leg.test.mts` | `1cab2c55bce7616f7099dc4b9a629b9af0efbce83686442d257be64a50f22851` | `a81a60e0ea2d27c865362847e4f04ac5cf060907` | Stop the current promote fixture sending the retired null field, or label it a deliberate historical raw-input compatibility fixture. Preserve browser-leg separation checks. |
| `packages/contract/test/fleet-wire.test.mts` | `7070c5a02ea6973e5c1f6be95f8c677762971d2f34c7fe6175628232075478b4` | `75bb892ddad2999fbd4e5b11489a5f0d5ae92494` | Update independent active action-set expectation without removing the ordinary inbox actions. |
| `packages/contract/test/generator.test.mts` | `e76adc786fc7377ff5bf6440ed8b6f32a9edada5526adfd5f16404af95361018` | `9074c75a152315422020911a2ff21ab57730913c` | Update exact generated artifact expectation; preserve general generator and type/schema conformance checks. |
| `packages/contract/test/research-review-wire.test.mts` | `e8b78706e655620b04431790b36c6c05cafc131850a5fdd8668b20766bf62166` | `7b4f7e234ec9df744be7c2c59ecd1d77c6c89e0d` | Retire evidence action/schema-only cases, rewrite surviving promote legacy-field acceptance, preserve hello, attribution and capability compatibility checks while they remain in scope. |
| `packages/connector/test/corpus-inbox-executor.test.mts` | `68720594d51b949577ed0d2e15f451bd64ab8d32f3655c519871cc83ef399e5a` | `2391766f8e953e67be0816ed14dd5c36e9e97e62` | Remove obsolete null field from the typed request table; preserve three-action capability/fence/result coverage. |
| `packages/connector/test/corpus-inbox-identity.test.mts` | `58bf6b9fd1ca99b9949fe104da326971c0bda31117d045beebd0ca3e04b100eb` | `a06f36c86d9344668b3db39a7175a41ed13bda1a` | Archive and remove the identity-only cases with executeCorpusInbox's identity arm; these are not substitutes for ordinary listing/discard tests. |
| `packages/connector/test/corpus-inbox.property.test.mts` | `52cfad93e0b8b39b5eb8f375e950c6fa2d224e5a03a61073531142e420744a6d` | `4f958378e43cc06d13928ce1aaf1b7c64b77dfba` | Remove null field from the typed current promote input, preserving terminal-action state properties. |
| `packages/connector/test/corpus-inbox.test.mts` | `31962dac3f2a65e533171320669df35655ec688d71f336055dab8a70c1be6164` | `3cb29f8ebe03e96c409abfa595057b65474d9db7` | Remove current typed fields and active refusal shape expectations. Preserve actual filesystem behavior and legacy override/evidence acceptance by parsing raw old frames before the typed port call. |
| `packages/connector/test/uplink-ack.test.mts` | `8e513ad6551800a9165aa1936ec50b60f213554ac9324f63f9ef59d171116eb9` | `4fa32cec9d9d4727199dfb05ad6ff525573037a2` | Remove retired actions from the active flag-offered exclusions if the action set changes. |
| `packages/connector/test/research-review-contract.test.mts` | `3e780ed1a982e41268db6c90a0859ac465d32d9e667a39750fba5e730feed761` | `bc289312b4fa1892f5e76a4fe374fe4e0ab29707` | Retire old active action dispatch coverage; retain emitted canonical/member hello, frozen-parser and legacy flags checks. This file cannot continue feeding removed actions through the typed active parser unchanged. |
| `packages/sidecar/test/corpus-inbox-handler.test.mts` | `95baa6dfc9a15b0c0d68506fc7b99c84cbc1c712ec0c28ce870f1426d7101360` | `a46470ac4eafc89fe1a295a91233dff5c7a37e94` | Remove active author-stamping/gate cases and null current sender fields, while keeping Access, all three routed successes, refusals and leak-scan findings. |
| `packages/sidecar/test/corpus-promote-research-evidence.test.mts` | `439cdd1c35cf7a88d748e2be1a12039e2e682daaeb56bb7b44b26581af39fa84` | `c2eb0b06c1c085fef9522ca9507a14fd221402f0` | Remove typed researchEvidence accessor and active null sender; preserve six surviving cases, especially ignored browser evidence and exactly-one listing/discard dispatch. |
| `packages/sidecar/test/fence-window-forget-corpus.test.mts` | `eedc513cd3e0a4eabdbe68b09e5d5d8c51ac5c455998ff7fcb948a83d2d79a8e` | `81e43bf104ee45f8df7c73b63864e8d39840ecc1` | Remove researchOverride:null from the satisfies CorpusPromoteMessage literal; retain fence behavior. |
| `packages/sidecar/test/fleet-fence-authority.test.mts` | `84d50188a1d175eeda8db6d7583d34205ae271296d229014b05e8e57010c51ab` | `62b198b3597bfce426916b916b927e3fbf336859` | Update independent active authority action set for two retired actions; preserve ordinary inbox rows. |
| `packages/sidecar/test/research-review-handler.test.mts` | `5d2c3058c1aab2cd353b420fec2e2e54e0f124731fac6abb47be367764987a60` | `7aadeaf8a2e028e57f4df0b88ae307824ceca19b` | Remove the exclusive table case with the retired hello-flags module. |
| `packages/sidecar/test/connector-uplink-version-mismatch.test.mts` | `8aff2a51df61c9266a420ca16dcd4af764d4997e95b5de5dbb9dabb871555d9c` | `c09839d2955fd7bc308d8ecaecfa44e03ebaf21a` | Retire active flag admission. Preserve WebSocket acceptance of ignored legacy flags, current capabilities, replacement and neighboring protocol cases. |
| `apps/web/test/corpus-inbox-view.test.mts` | `5b87a647f5215a08e60f6216ee2f370de6c6cb6db3c57960022dce150c345513` | `97e676e3737ccf08033feeaedba76ad79ef551f3` | Change live sender equality to omission, including leak-scan refusal rows; preserve row removal, notices, wipe confirmation and discard. |
| `packages/journeys/test/corpus.test.mts` | `94e95ba9f4bb075ffb8952b5b739f8f30edbe4acdc4e54fe9369eb58eab63d2e` | `cb398c19474ac7a6eb9abf69aa89502d138b12b8` | Remove only the retired null wire field in promote(); preserve both existing journey cases and assertions. |
| `docs/archive/research-reviews-scorecard.md` | `1a6d1d5e2beded702fcde7fd4a9acc177c488e644df584512a5f5cd5bd4c36f8` | `bde894af4097c784a771cab5426f907bb8ce4c17` | Append the exact pre-cut paths, immutable preimages and selective restoration dependencies for CAI-3411. Correct statements that the current transport/senders must still emit null. Preserve prior ticket restore evidence. |

### Restoration dependencies and retained boundaries

Restore promotion evidence only with its reader and collector. Coordinate CAI-3409 and CAI-3534's earlier research changes, CAI-3517's connector reader, CAI-3523's sidecar collector, and the config and advertisement cuts recorded above. Restore `message-table.ts`, the manual uplink readers, evidence declarations, executor and corpus adapters, sidecar admission and request handling, and callers as one compatible change. Rebuild generated outputs with `pnpm --filter @cairn/contract generate`; do not hand-edit generated files or restore an old generated file over a newer table.

The compatibility entry points are part of this cut: hello parsing filters exactly `research.evidence` and `corpus.inbox.identity` from older capability lists, while other unknown names are rejected. Connector raw ingress replies to those two retired requests with the existing unsupported-action refusal and keeps the leg open. Sidecar raw ingress drops those two unsolicited replies, reports the existing diagnostic and keeps the leg open. Restoring an active action requires coordinating these entry points with its schemas, routing and implementation.

Keep the permissive `researchReview` config placeholder, `fleet.reviewResearchHostNodeId` and its identity-bearing registration. `RESEARCH_REVIEW_CAPABILITY` and its public re-export were later deleted (CAI-6203); a restoration recreates `packages/contract/src/research-review.ts` from the restore point. Keep all four frozen fixtures and protocol constants unchanged. Access authorization, canonical routing, fences, wipe confirmation, secret scanning and proposal outcomes survive. An older sidecar receives no `corpusPromoteEvidence` advertisement from the new connector and admits nothing extra.

For tests, restore only registrations tied to the restored symbols. Keep the rewritten raw-ingress refusal case, real-filesystem promotion checks and real-WebSocket leg-open and unknown-action checks until the replacement feature provides the same outcomes. Both existing corpus journey bodies remain intact; only their promote sender loses the retired field.

Before a restoration lands, rebuild the MCP, connector, sidecar, CLI, web and journeys closure; run whole contract, connector, sidecar and web suites, all five touched typechecks, generated drift, scoped lint and Knip. Re-run exact promote/discard path and inbox-listing assertion controls and compatibility controls. Journeys receive build, typecheck and static checks here; the contract package pass CAI-3463 owns the final-cut Nightly after-run. The Mac relay reconciles shared line counts and allowance records, performs archive-path review and prose review, and owns publication.

## CAI-3411: placeholders older peers still require

This section supersedes the earlier CAI-3411 statements that current refusals omit `researchGate` and that promote payloads carry only `stagedRelativePath` and `allowWipe`. Browser promote requests omit the retired fields. Connector-sidecar writers keep two null placeholders that readers at `4c0d042f91c203e2c464e643f0d85c88deb34bcc` require:

- Sidecar `corpus.promote` requests carry `researchOverride: null`. The old `parseCorpusPromotePayload` at `packages/contract/src/fleet/uplink-wire.ts:3556` treats an absent value as an object and rejects it.
- Connector `inbox-refused` results carry `researchGate: null`, including missing entries and filesystem refusals. The old parser at `packages/contract/src/fleet/uplink-wire.ts:3645` rejects an absent value. Its `guard-refused` arm at line 3631 never reads this field.

The manual contract types retain optional null writer fields. Current readers strip them without reading their values, even malformed legacy ones. Active research gates, evidence checks and the two retired actions remain removed. The old promote evidence key is optional at line 3569, and the hello evidence flag is optional at lines 4138 and 4382. Hello acknowledgements, successful action results, secret findings, feed, fence and observation frames lose no other fields in this cut.

When restoring a reader or collector from this archive, keep these placeholders and restore selectively. Do not restore an entire mixed file or reintroduce research behavior.

Two cases in the existing connector executor and sidecar inbox handler files assert the raw writer objects against the old parser contract. Removing the placeholders produces an assertion failure; restoring the source bytes returns both files to green. The existing staged-path, discard, listing, browser omission and retired-reader controls still cover their own requirements.
