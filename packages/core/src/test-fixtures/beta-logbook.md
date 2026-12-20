# Wave-1 flotilla logbook

## 9. Dispositions

```yaml
schema_version: 1
session_id: 2026-08-04-wave1-shared-surface
tier: full
dispositions:
  - id: D1
    dedupe_key: flotilla/gate-split-orphaned-by-external-pr
    type: rule-update
    state: selected
    route: pr
    priority: systemic
    issue_subtype: missing-guidance
    target: skills/flotilla/SKILL.md
    owner: operator
    evidence: [E03, E13, E18]
    replacement_text: >
      Write the sequencing constraint where a merger will see it,
      not only in the verdict and ledger.
    rationale: >
      The constraint existed in three places and still failed.
    revisit_when: null
  - id: D2
    dedupe_key: verification/measured-the-wrong-object-reports-a-value
    type: rule-update
    state: selected
    route: pr
    priority: systemic
    issue_subtype: missing-guidance
    target: agent-config/AGENTS.md
    owner: operator
    evidence: [E07, E09, E19]
    replacement_text: >
      A verification must distinguish absence from an unavailable measurement.
    rationale: The check silently measured the wrong object.
    revisit_when: null
no-disposition: null
parked:
  - id: P1
    dedupe_key: drydock/panel-head-resolves-to-base-sha
    type: investigate
    state: parked
    route: spike-no-pr
    priority: systemic
    issue_subtype: null
    target: "@cairn/review head resolution"
    owner: operator
    evidence: [E09]
    replacement_text: null
    rationale: Already carries a filed fix.
    revisit_when: CAI-759 is picked up.
```
