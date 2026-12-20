## 1. Foundation

- [x] 1.1 Scaffold `packages/knowledge-model` as `@cairn/knowledge-model`, following the `@cairn/loop-observability` layout (complexity: mechanical). Landed in PR #582, merge f3ffb8f. Barrel is empty by design; the one test asserts that and was mutation-verified red before being trusted, because `node --test` exits 0 on an unmatched glob.
- [x] 1.2 Identity: topics and terms in one space, familiarity keyed to a term-in-topic pair, topics joined to the corpus topic slugs the research and review surfaces already use (depends on: 1.1) (complexity: judgment). Landed in PR #593, merge verified on main by content check. Four approach-gate rounds preceded it; the last ended NO-CONSENSUS on verdict lines only and was resolved by writing the membership event grammar down (PR #590) rather than by a fifth round. Six guards were mutation-verified red before being trusted.
- [x] 1.3 Seed the initial topics and terms, joined to corpus slugs where they exist and marked unjoined where they do not (depends on: 1.2) (complexity: standard). Landed in PR #597, merge verified on main by content check. 33 topics (32 joined to corpus slugs, `derived-state` unjoined) and 4 terms, no levels and no observations. The first test asserted array length rather than distinct normalized forms and so could not fail; it was corrected and mutation-verified.

## 2. Store

- [x] 2.1 Observation record and append-only write path: the closed set of observable events, the mandatory axis, the level scale, the reliability scale, the calibration-era flag, and tombstones (depends on: 1.2) (complexity: judgment). Landed in PR #630; this revision carries the settled evidence-model corrections.
- [ ] 2.2 Estimate derivation returning level, confidence, retrievability and conflict as separate fields, with confidence reliability-weighted and recency weighting that lets the level fall (depends on: 2.1) (complexity: judgment)

## 3. Reachability

- [ ] 3.1 Expose read and write through the `cairn-aidb` MCP server, which is already installed at user scope, so the store is reachable from any repo (depends on: 2.2) (complexity: standard)

## 4. Consumption

- [ ] 4.1 Write the calibrated-explanation contract into the global agent rules, and narrow the existing plain-terms rule to the `NO_DATA` case (depends on: 3.1) (complexity: judgment)
- [ ] 4.2 Add the estimate read step to the four explain skills, gated on the artifact's audience rather than on which skill is running (depends on: 4.1) (complexity: standard)
- [ ] 4.3 Adherence logging, reporting demonstrated consultations and stating that the denominator is unknown (depends on: 4.1) (complexity: standard)
- [ ] 4.4 A manual command that opens the surface for the subject under discussion, running placement where it is unknown (depends on: 3.1) (complexity: standard)

## 5. Placement

- [ ] 5.1 Place an unknown subject by asking the operator to confirm it against the nearest existing topics, creating a topic only on his answer (depends on: 3.1) (complexity: standard)
- [ ] 5.2 A short bounded quiz on a newly placed topic, with every answer written back as an observation (depends on: 5.1) (complexity: standard)

## 6. Bootstrap

- [ ] 6.1 Importer over artifacts with a positive authorship signal: weak and calibration-era observations, a structured source-artifact field, no count threshold (depends on: 2.1) (complexity: standard)

## Tickets

1.1 CAI-1156 · 1.2 CAI-1157 · 1.3 CAI-1158 · 2.1 CAI-1159 · 2.2 CAI-1160 · 3.1 CAI-1171 ·
4.1 CAI-1164 · 4.2 CAI-1165 · 4.3 CAI-1172 · 4.4 CAI-1173 · 5.1 CAI-1166 · 5.2 CAI-1167 ·
6.1 CAI-1162

Cancelled in the re-cut: CAI-1161 (folded into 2.2), CAI-1163, CAI-1168, CAI-1169 (deferred post-V1).

## Cross-repo note

Task 4.1 writes into the global agent rules, which live in the `claude-config` repository, not this
one. It needs its own worktree there and its own PR; it cannot land in this repo's change.

## Deferred post-V1

Recorded so the omissions are deliberate: the full probe, plan and quiz-gated teaching session (5.1
and 5.2 are placement only, not a lesson); prerequisite edges between topics; extending the importer
beyond artifacts with an authorship signal; populating the `apply` axis; and the read contracts for
the PR review surface and the research service, which are gathered from those surfaces rather than
guessed here.

## Graph

- Work: 13 tasks
- Span: 7 (critical path 1.1 → 1.2 → 2.1 → 2.2 → 3.1 → 4.1 → 4.2)
- Average parallelism: 1.86
- Ready set at start: 1.1

The critical path runs through the store's read side and then the MCP surface, because nothing outside
this repo can consult the record until 3.1 lands. The graph widens after 3.1, where consumption,
placement and the importer stop contending.
