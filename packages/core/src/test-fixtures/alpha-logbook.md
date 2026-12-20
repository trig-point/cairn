<!--
EDITED EXCERPT, not the production document. Prose values were shortened and
punctuation removed so the block parses. The real logbook does NOT parse: its
rationale carries an unquoted ": " inside a plain scalar, which YAML reads as a
nested mapping. Do not "restore fidelity" here by pasting the real document in;
it belongs to an employer repo. The failure it represents is covered by the
unquoted-prose case in disposition-parser.test.ts, and the writer defect is
tracked as CAI-779.
-->

# Alpha demo readiness logbook

## 8. Dispositions

```yaml
schema_version: 1
session_id: alpha-orch-2026-08-03-v1-demo-readiness-wave1
tier: full
dispositions:
  - id: D1
    dedupe_key: alpha/brief-describes-target-instead-of-naming-it
    type: skill-update
    state: selected
    route: pr
    priority: systemic
    issue_subtype: under-specification
    target: agent-config/skills/flotilla/SKILL.md
    owner: operator
    evidence: [E10, E13, E02]
    replacement_text: |
      Name every external surface, and prove one call before briefing against it.
      State the exact endpoint, region, account, invoke command, and auth mechanism.
    rationale: Three lane cycles produced no PR on an Urgent ready-set item.
    revisit_when: null
no-disposition: null
parked:
  - id: P1
    dedupe_key: cairn/muse-spark-seat-invalid-usage-parameter
    type: setup-change
    state: parked
    route: ops-no-pr
    priority: systemic
    issue_subtype: null
    target: Muse Spark request builder
    owner: operator
    evidence: [E05, E06, E18, E19]
    replacement_text: null
    rationale: Already filed with full evidence.
    revisit_when: A fifth panel dispatches this seat without the parameter being fixed.
```
