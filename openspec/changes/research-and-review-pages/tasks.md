## 1. Configuration and contract

- [x] 1.1 Add the `researchReview` config keys and document them for the operator, who sets them by hand, with no installer change: on the fleet host, the `enabled` setting under `researchReview` on top of the existing `fleet.reviewResearchHostNodeId` selector, refusing `enabled` true without the selector, with the selector alone enabling nothing; the four research host keys, all four required once any is set and also whenever `enabled` is true and the selector equals the config's own `daemon.nodeId`, the two database paths absolute, each missing, empty or relative value refused naming its key and never replaced by `DEFAULT_RESEARCH_RUN_STORE_RELATIVE_PATH`; register the four keys in `identityBearingConfigPaths` and in its hand-written list in `packages/contract/test/config.test.mts`, and give them a dedicated branch in that file's "identity-bearing schema fields have no fallback defaults" test, because they are required only once one is set and the generic loop cannot test them: parse a config carrying all four and assert that removing any one fails naming it; ship the keys in a release that reaches every machine before any config sets them, per CAI-2048
- [x] 1.2 Add the whole of `design.md` "Wire contract" to the contract, with generated validators and boundary fixtures: every row of the table, every reply shape, the `researchEvidence` value as "The researchEvidence value" defines its parsing, the two hello flag fields, the browser request messages and `research-review.reply`, the two new `error` codes `not-configured` and `not-sent` with their optional `configKey`, `nodeId` and `cause` fields, and the `research-review` capability. In this same task, so no merge order can send an older sidecar an unknown name: filter every new name out of the connector's `advertisedActions`, add one `ACTION_AUTHORITY` row per new action (reads as `corpus.inbox` is, `research.rule` as `corpus.promote` is) and extend the hand-written list in `packages/sidecar/test/fleet-fence-authority.test.mts`, add each new name to every exhaustive table and switch over `UplinkActionName` with the executor answering `unsupported-action` until the task that serves the action, and add a test that parses this build's complete connector hello with the hello parser from before this change and asserts that its `capabilities` hold no new name; `CONNECTOR_PROTOCOL_VERSION` stays unchanged. This is one PR because every part is a contract addition its consumers cannot compile without

## 2. Connector on the store host

- [x] 2.1 Serve `research.runs.list`, `research.run.read`, `research.claim.read` and `research.needsHuman.list` as their table rows and reply shapes say, from a read-only handle on `researchReview.runDatabasePath`: read `SELECT value FROM store_meta WHERE key = 'schema_revision'` before any other query; read only settled runs; build the receipts' ruling history from `needs_human_resolution`, taking the version each ruling produced from the first `report_version` row whose ruling set contains it and never reading `rule_request`, so it works at revision 2; issue cursors that a different store or query cannot reuse. Needs aidb-standalone research-report-versions tasks 1.1 and 1.2 merged first
- [x] 2.2 Serve `review.prs.list`, `review.pr.read`, `review.round.read` and `review.seat.read` as their table rows and reply shapes say, from a read-only handle on `researchReview.reviewDatabasePath`, with the same revision check, and derive each round's PR identity with the correlation forms in the review-pages spec, copied from `prCorrelationParser` in aidb-standalone `packages/review/src/review-store.ts`; the reader's own fixture holds one round for each form and one round matching none, with each expected identity written by hand. Needs aidb-standalone research-report-versions task 1.1 merged first
- [x] 2.3 Add the scorecard copy and its parity test over Cairn's copy of AIDB's fixture directory at `packages/connector/test/fixtures/aidb-scorecard/`: compute the SHA-256 of every file in the manifest's `scorecardSources` and fail naming the path on a mismatch, import `entryPoint.export` from `entryPoint.module` in the snapshot, and for every `goldens` entry run both on `fixtureDatabasePath` with its `filters`, requiring both outputs to equal the file at `expectedOutputPath`, with the altered-denominator red control; add the scheduled, non-required default-branch comparison; serve `review.scorecard` as its table row says, merging in each seat's PRs-reviewed count from 2.2. Needs aidb-standalone research-report-versions tasks 3.1 and 3.2 merged first
- [x] 2.4 Serve `research.rule` as its table row says: check both bundle files exist before starting anything, start one AIDB MCP child from `researchReview.aidbMcp` with `CAIRN_RUN_DB` set from `researchReview.runDatabasePath` and never inherited from the connector's environment, pass `outcomeRef`, ruling and note through with the ruling id as `requestId` and the stamped identity as `resolver`, map the child's `version written` result and its refusal or unavailable result to the row's reply kinds, and answer every child that started with one of those, never an uplink refusal. Needs aidb-standalone research-report-versions tasks 1.2 and 2.2 merged first
- [x] 2.5 Serve the research `evidence` action on the research host's connector as its table row says, reading the same bundle today's gate reader builds, from `researchReview.runDatabasePath`. Needs aidb-standalone research-report-versions task 1.1 merged first
- [x] 2.6 On the canonical connector: serve `corpus.inbox.identity` as its row says; make the gate judge `researchEvidence` when present through a reader that validates the bundle and maps every value as "The researchEvidence value" says, opening no local research database then; read `researchReview.runDatabasePath` instead of the default when `researchEvidence` is absent and the connector's config sets that key; and send the `corpusPromoteEvidence` hello flag as its row says. The mapping gets an independently written totality test that lists each expected input and verdict by hand, including `passed` with no `reply`, `passed` with a `reply` of kind `future-kind`, and `passed` `evidence` with no bundle (AGENTS.md, CAI-1611). This is one PR because the flag must ship with the gate that honours it
- [x] 2.7 Send the `researchReview` hello flag as its row says, with a test for a config with all four research host keys and one with none

## 3. Sidecar routing and identity

- [x] 3.1 Keep each leg's hello flags in the sidecar's leg state and admit flagged names to the dispatcher only, as "Hello flags and the sidecar's leg state" says; give the flag to action names table a hand-written totality test (AGENTS.md, CAI-1611); test that a hello with `capabilities` `["corpus.promote"]` and both flags true yields `agent.feed.status.actionCapabilities` `["corpus.promote"]` for that node; route the browser's research and review reads by the wire contract's check order and named error replies, including the machine-authority refusals and the fence-readiness timeout; and add `research-review` to `hello.ack` as its row says. This is one PR because routing cannot be tested without the leg state it reads
- [x] 3.2 Route `research.rule` by its table row: inspect the raw frame for `resolver` before the generated validator strips it, stamp the resolver from the Access identity, keep the ruling id unchanged through retries, and answer the not-confirmed and not-sent errors where the row says
- [x] 3.3 Send `researchEvidence` as its table row and "The researchEvidence value" say: read the document id with `corpus.inbox.identity`, fetch `research.evidence` within the evidence sub-deadline, pick the unread reason by the design's table, and refuse before dispatch when the canonical leg did not declare `corpusPromoteEvidence`; leave other installs unchanged; smoke run with a disagreeing local database as the control

## 4. Web pages

- [x] 4.1 Add the Research nav entry, shown only when `hello.ack` carries `research-review`, and the run list with the settled-runs label, desktop and phone
- [x] 4.2 Add the Research run page: the tally, whose four figures add up to claims checked, with ruled claims in verified and thrown out, the Other count and the not-checked count, newest report version, version 1, What changed, and the published-document label, desktop and phone; the outcome to tally bucket table gets an independently written totality test (AGENTS.md, CAI-1611)
- [x] 4.3 Add the tally drill-downs and the per-claim receipts screen (claim text, verdict, sources with URLs, verifier note, ruling history), desktop and phone
- [x] 4.4 Add the ruling screen: needs-human claims with excerpt, source, reason and rationale, Supported, Unsupported and Skip, "No report recorded for this run" in place of the controls on a claim without `hasReport`, each `research.rule` outcome as the research-pages spec shows it, retry with the same ruling id, and the all-runs waiting count
- [x] 4.5 Add the Reviews nav entry, shown only when `hello.ack` carries `research-review`, and the reviewed-PR list
- [x] 4.6 Add the PR page with rounds and seat verdicts, and its phone layout with the round picker showing one round
- [x] 4.7 Add the round sub-screen with each seat's findings for that round
- [x] 4.8 Add the seat sub-screen with what one seat caught across the PR's rounds
- [x] 4.9 Add the seat scorecard table from `review.scorecard`, with PRs reviewed and its lower bound, rounds, the no-comparable-data and unmetered states, and no charts

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "1.2", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": null },
    { "task": "2.1", "ticket": null, "noPr": null, "dependsOn": ["1.1", "1.2"], "complexity": "standard", "gate": null },
    { "task": "2.2", "ticket": null, "noPr": null, "dependsOn": ["1.1", "1.2"], "complexity": "standard", "gate": null },
    { "task": "2.3", "ticket": null, "noPr": null, "dependsOn": ["2.2"], "complexity": "standard", "gate": null },
    { "task": "2.4", "ticket": null, "noPr": null, "dependsOn": ["1.1", "1.2"], "complexity": "judgment", "gate": null },
    { "task": "2.5", "ticket": null, "noPr": null, "dependsOn": ["1.1", "1.2"], "complexity": "standard", "gate": null },
    { "task": "2.6", "ticket": null, "noPr": null, "dependsOn": ["1.1", "1.2"], "complexity": "judgment", "gate": null },
    { "task": "2.7", "ticket": null, "noPr": null, "dependsOn": ["2.1", "2.2", "2.3", "2.4", "2.5"], "complexity": "standard", "gate": null },
    { "task": "3.1", "ticket": null, "noPr": null, "dependsOn": ["1.1", "1.2"], "complexity": "standard", "gate": null },
    { "task": "3.2", "ticket": null, "noPr": null, "dependsOn": ["2.4", "2.7", "3.1"], "complexity": "judgment", "gate": null },
    { "task": "3.3", "ticket": null, "noPr": null, "dependsOn": ["1.1", "1.2", "2.5", "2.6", "2.7", "3.1"], "complexity": "judgment", "gate": null },
    { "task": "4.1", "ticket": null, "noPr": null, "dependsOn": ["2.1", "2.7", "3.1"], "complexity": "standard", "gate": null },
    { "task": "4.2", "ticket": null, "noPr": null, "dependsOn": ["4.1"], "complexity": "standard", "gate": null },
    { "task": "4.3", "ticket": null, "noPr": null, "dependsOn": ["4.2"], "complexity": "standard", "gate": null },
    { "task": "4.4", "ticket": null, "noPr": null, "dependsOn": ["3.2", "4.2", "4.3"], "complexity": "standard", "gate": null },
    { "task": "4.5", "ticket": null, "noPr": null, "dependsOn": ["2.2", "2.7", "3.1"], "complexity": "standard", "gate": null },
    { "task": "4.6", "ticket": null, "noPr": null, "dependsOn": ["4.5"], "complexity": "standard", "gate": null },
    { "task": "4.7", "ticket": null, "noPr": null, "dependsOn": ["4.6"], "complexity": "standard", "gate": null },
    { "task": "4.8", "ticket": null, "noPr": null, "dependsOn": ["4.6"], "complexity": "standard", "gate": null },
    { "task": "4.9", "ticket": null, "noPr": null, "dependsOn": ["2.3", "2.7", "3.1"], "complexity": "standard", "gate": null }
  ]
}
```
