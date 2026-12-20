## Why

Historical change. The Research and Reviews pages were removed from V1; the [archive note](../../../docs/archive/research-reviews-scorecard.md) records the restore point. The `research-review` capability constant was later deleted with no remaining callers.

Review is the operator's bottleneck, and the evidence he needs is scattered: PR review rounds, seat records and the seat scorecard live in the AIDB review database, and research fan-outs (the claims, the citation check, and now the report itself) live in the research database. He reads none of it in Cairn today. The fleet supervisor crucible (AIDB `_global/personal/cairn/2026-10-09-review-risk-automerge-build-order-research.md`, section "Decision", build order step 1) chose two visualizations first: research fan-outs and the PR review suite with its scorecard. A four-lane design bake-off settled the screens (control plane `~/work/.orchestration/2026-10-10-viz-design/`, `reports/operator-picks.md`), and a four-seat judgment panel settled how the data travels (`reviews/2026-10-11-viz-data-route-approach-SYNTHESIS.md`, approved).

## What Changes

- New Research pages: a run list and a run page that leads with the tally (claims checked, sources, verified, thrown out by reason, needs a human, contradictions "not checked" when nothing checked them, and a shown count for any other outcome), then the newest report version, with version 1 and a What changed list; each tally opens its claims, and each claim opens a receipts screen with its sources, the verifier's note and its ruling history.
- A ruling screen for claims that need a human: Supported or Unsupported with an optional note, Skip to leave a claim open. Every accepted ruling writes a new report version on the research host, and the page shows it. A claim whose verify run has no recorded report cannot be ruled: the page shows "No report recorded for this run" in place of the controls, and a ruling that reaches the research host anyway is refused with `no-report-version`, writing nothing.
- New Reviews pages: the reviewed-PR list, a PR page with its rounds, a round screen and a seat screen with what each model caught, a phone layout with a round picker showing only the chosen round, and a seat scorecard with no charts in this version.
- A data route: new typed read requests that the sidecar routes to the connector on the configured research/review host, which reads both databases with read-only handles; one write action for a ruling, executed on that host through the AIDB MCP, with the resolver identity stamped by the sidecar from the operator's Access identity. The connector protocol version does not change. Every new wire name is defined once, in the wire table in `design.md`.
- The promotion gate's research evidence lookup follows the same host configuration instead of assuming the canonical corpus machine holds the research database. When the research host is another machine, the sidecar reads the staged entry's document id from the canonical connector, fetches the evidence from the research host, and passes it with the promote action.
- The pages appear only on installs that enable them and select a research host, so Web V1 beta installs are unchanged.

## Capabilities

### New Capabilities
- `research-review-data-route`: configuration of the research/review host, the read requests and the ruling action in the contract, the hello flags, the connector's read-only readers, the scorecard parity guard, sidecar routing and identity stamping, and the promotion evidence route.
- `research-pages`: the run list, run page, drill-downs, the per-claim receipts screen, versions and the ruling screen.
- `review-pages`: the reviewed-PR list, PR page, round and seat screens, phone round picker and the seat scorecard.

### Modified Capabilities
- The promotion gate's research evidence lookup (today in `packages/connector/src/corpus/inbox-factory.ts`, which reads `~/.cache/cairn/research-runs.db` on the canonical machine). On an install with the `researchReview` keys set, the gate reads the configured research-runs.db, or evidence passed with the promote action from a remote research host. It is unchanged when no `researchReview` keys are set on any machine. Corpus reads and writes keep their requirements.

## Impact

- `packages/contract`: config schema (the `researchReview` keys and their registration in `identityBearingConfigPaths`), message table, generated validators, boundary fixtures, and the uplink wire: every row of the wire table in `design.md`.
- `packages/connector`: research and review readers, the scorecard copy and its parity test, the `review.scorecard` handler, the ruling action, the evidence action, and the canonical gate's use of passed evidence.
- `packages/sidecar`: routing gated on hello flags, the disconnected-host state, identity stamping, the promotion evidence fetch.
- `apps/web`: Research and Reviews routes, the receipts screen, the ruling screen, the scorecard.
- Depends on example-org/aidb-standalone change `research-report-versions` (report versions, `research_rule_claim` and its refusal envelopes, the scorecard fixture with its vendored source snapshot, the schema revision marker). Each dependent task names, in a sentence, the companion tasks that must merge first.
