## 1. Foundation

- [x] 1.1 Scaffold `packages/knowledge-model` as `@cairn/knowledge-model`, following the `@cairn/fleet-settings` layout. Landed in PR #582, merge f3ffb8f. Barrel is empty by design; the one test asserts that and was mutation-verified red before being trusted, because `node --test` exits 0 on an unmatched glob.
- [x] 1.2 Identity: topics and terms in one space, familiarity keyed to a term-in-topic pair, topics joined to the corpus topic slugs the research and review surfaces already use. Landed in PR #593, merge verified on main by content check. Four approach-gate rounds preceded it; the last ended NO-CONSENSUS on verdict lines only and was resolved by writing the membership event grammar down (PR #590) rather than by a fifth round. Six guards were mutation-verified red before being trusted.
- [x] 1.3 Retired. The seed (PR #597 in aidb-standalone) did not move into Cairn; host-minted identities replace it, so no topic or term is created ahead of a real observation.

## 2. Store

- [x] 2.0 Settle the five places where the spec text contradicts itself (which rule wins for NO_DATA and the confidence floor, whether an inherited level counts as an earlier floor, topic identity as an opaque id with a unique corpus slug, and the event a placement answer records), and keep the cancelled bootstrap spec from becoming active on archive, before the next task builds on them. Landed in PR #43, merge 5fba2963f: each contradiction has one rule, the bootstrap spec folder is deleted, and strict validation passes.
- [x] 2.1 Observation record and append-only write path: the closed set of observable events, the mandatory axis, the level scale, the reliability scale, the calibration-era flag, and tombstones. Done against the August contract only (PR #630 in aidb-standalone, four observable events). The spec moved ahead of the code in aidb-standalone #668; task 2.3 catches the code up before anything writes.
- [ ] 2.2 Estimate derivation returning level, confidence, retrievability and conflict as separate fields, with confidence reliability-weighted. A level never falls with time: agents assume the operator is at the same level until he says otherwise, and only an explicit statement from him (for example "it's been a while, take it down a notch") lowers it. It owns the read gate over the stored calibration control that task 2.4 builds. Waits for real observations in the AIDB log
- [ ] 2.3 Catch the observation record up to the #668 contract (the seven observable events, including `attested`, and the required `context`) before any first write. Until task 2.4 builds the calibration control, `append` refuses `attested`
- [ ] 2.4 The knowledge log lives in AIDB. This task's own approach gate picks the document format and the write path. Its first producer is the operator's own explicit statements: one that he knows a subject is recorded as an attested observation, and one that lowers a level is recorded as a new event type whose name and shape this task's gate defines. It names identities persisted before the first observation, one writer path, uninstall and backup treatment, and a loud failure for an out-of-date member. Until it settles one, no producer exists for `known` term familiarity, and the spec keeps that gap open. It also builds the stored per-topic calibration control: its read surface, both forward-only exits (an attestation, and the first confirmed placement floor including `new`), and the transition-before-append contract, including what happens when the append fails. From this task on, every writer guarantees the context writer precondition: a reference with an identity of its own
- [ ] 2.5 Optional, later: an "I know this" mark in the glossary popover, once the AIDB store exists and only if it adds value. A term mark records term familiarity only: it never sets a subject level and never exits topic calibration. The glossary popover itself ships first as a definition plus a Learn more link, separate from the knowledge model

## 3. Reachability

- [ ] 3.1 Agents read the knowledge log through AIDB; task 2.4 decides whether that needs a tool beyond the existing AIDB reads

## 4. Consumption

- [ ] 4.1 Write the calibrated-explanation contract into the global agent rules, and narrow the existing plain-terms rule to the `NO_DATA` case. The contract text stays in this change; its implementation ticket lives in trig-point/agent-config
- [ ] 4.2 Add the estimate read step to the four explain skills, gated on the artifact's audience rather than on which skill is running
- [ ] 4.3 Adherence logging, reporting demonstrated consultations and stating that the denominator is unknown
- [ ] 4.4 A manual command that opens the surface for the subject under discussion, running placement where it is unknown

## 5. Placement (later)

- [ ] 5.1 Place an unknown subject by asking the operator to confirm it against the nearest existing topics, creating a topic only on his answer

  Note: recording a confirmed surface form as another name for an existing topic needs a sixth identity event, which the identity grammar makes a spec change (`knowledge-topic-identity`, "Adding a sixth event is a spec change"). Task 2.0 does not add it.
- [ ] 5.2 A short bounded quiz on a newly placed topic, with every answer written back as an observation. It fires the placement exit through the calibration control that task 2.4 builds

## 6. Bootstrap

Task 6.1 (the importer over artifacts with a positive authorship signal) is removed: the operator cancelled CAI-1162, because almost every corpus document is written by an AI.

## Tickets

The package and this change moved into trig-point/cairn in CAI-6317. Its follow-on tickets: CAI-6330 (2.0), CAI-6347 (2.3), CAI-6348 (2.4) and CAI-6349 (2.5). Cancelled: CAI-1162 (6.1).

Cancelled in the re-cut: CAI-1161 (folded into 2.2), CAI-1163, CAI-1168, CAI-1169 (deferred post-V1).

## Cross-repo note

Task 4.1 writes into the global agent rules, which live in the trig-point/agent-config repository, not
this one. It needs its own worktree there and its own PR; it cannot land in this repo's change.

## Task gates

Mutation testing is paused until Web V1 ships, so no open task carries a mutation gate.

## Deferred post-V1

Recorded so the omissions are deliberate: the full probe, plan and quiz-gated teaching session (5.1
and 5.2 are placement only, not a lesson); prerequisite edges between topics; populating the `apply` axis; and the read contracts for
the PR review surface and the research service, which are gathered from those surfaces rather than
guessed here.

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    {"task": "1.1", "ticket": "CAI-1156", "noPr": null, "dependsOn": [], "complexity": "mechanical", "gate": "none"},
    {"task": "1.2", "ticket": "CAI-1157", "noPr": null, "dependsOn": ["1.1"], "complexity": "judgment", "gate": "none"},
    {"task": "1.3", "ticket": "CAI-1158", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none"},
    {"task": "2.0", "ticket": "CAI-6330", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "2.1", "ticket": "CAI-1159", "noPr": null, "dependsOn": ["1.2"], "complexity": "judgment", "gate": "none"},
    {"task": "2.2", "ticket": "CAI-1160", "noPr": null, "dependsOn": ["2.4"], "complexity": "judgment", "gate": "none"},
    {"task": "2.3", "ticket": "CAI-6347", "noPr": null, "dependsOn": ["2.0", "2.1"], "complexity": "judgment", "gate": "none"},
    {"task": "2.4", "ticket": "CAI-6348", "noPr": null, "dependsOn": ["2.3"], "complexity": "judgment", "gate": "none"},
    {"task": "2.5", "ticket": "CAI-6349", "noPr": null, "dependsOn": ["2.4"], "complexity": "judgment", "gate": "none"},
    {"task": "3.1", "ticket": "CAI-1171", "noPr": null, "dependsOn": ["2.2", "2.4"], "complexity": "standard", "gate": "none"},
    {"task": "4.1", "ticket": "CAI-1164", "noPr": null, "dependsOn": ["3.1"], "complexity": "judgment", "gate": "none"},
    {"task": "4.2", "ticket": "CAI-1165", "noPr": null, "dependsOn": ["4.1"], "complexity": "standard", "gate": "none"},
    {"task": "4.3", "ticket": "CAI-1172", "noPr": null, "dependsOn": ["4.2"], "complexity": "standard", "gate": "none"},
    {"task": "4.4", "ticket": "CAI-1173", "noPr": null, "dependsOn": ["3.1"], "complexity": "standard", "gate": "none"},
    {"task": "5.1", "ticket": "CAI-1166", "noPr": null, "dependsOn": ["3.1"], "complexity": "standard", "gate": "none"},
    {"task": "5.2", "ticket": "CAI-1167", "noPr": null, "dependsOn": ["5.1"], "complexity": "standard", "gate": "none"}
  ]
}
```
