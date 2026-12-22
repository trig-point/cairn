## 1. Foundation

- [x] 1.1 Scaffold `packages/knowledge-model` as `@cairn/knowledge-model`, following the `@cairn/fleet-settings` layout. Landed in PR #582, merge f3ffb8f. Barrel is empty by design; the one test asserts that and was mutation-verified red before being trusted, because `node --test` exits 0 on an unmatched glob.
- [x] 1.2 Identity: topics and terms in one space, familiarity keyed to a term-in-topic pair, topics joined to the corpus topic slugs the research and review surfaces already use. Landed in PR #593, merge verified on main by content check. Four approach-gate rounds preceded it; the last ended NO-CONSENSUS on verdict lines only and was resolved by writing the membership event grammar down (PR #590) rather than by a fifth round. Six guards were mutation-verified red before being trusted.
- [x] 1.3 Retired. The seed (PR #597 in aidb-standalone) did not move into Cairn; host-minted identities replace it, so no topic or term is created ahead of a real observation.
- [x] 1.4 Decide whether a topic name can match a term and state the rule in the identity and recording specs, and apply it in the recorder and in `knowledge_read`. Landed in PR #163, merged as `054e7c838`.

## 2. Store

- [x] 2.0 Settle the five places where the spec text contradicts itself (which rule wins for NO_DATA and the confidence floor, whether an inherited level counts as an earlier floor, topic identity as an opaque id with a unique corpus slug, and the event a placement answer records), and keep the cancelled bootstrap spec from becoming active on archive, before the next task builds on them. Landed in PR #43, merge 5fba2963f: each contradiction has one rule, the bootstrap spec folder is deleted, and strict validation passes.
- [x] 2.1 Observation record and append-only write path: the closed set of observable events, the mandatory axis, the level scale, the reliability scale, the calibration-era flag, and tombstones. Done against the August contract only (PR #630 in aidb-standalone, four observable events). The spec moved ahead of the code in aidb-standalone #668; task 2.3 catches the code up before anything writes.
- [x] 2.2a One rule for what witnesses a calibration exit, shared by the recorder and the estimate's read gate, and placement answers carry the `calibration-run` context: the recorder refuses `placementFloor` outside that context and a topic-level answer in that context without it, writing nothing. Split from 2.2 by its approach gate (Dec 21), which chose this two-way rule over storing a placement marker. Landed in PR #111, merged as `03df4c462`.
- [x] 2.2 Estimate derivation returning level, confidence, retrievability and conflict as separate fields, with confidence reliability-weighted. A level never falls with time: agents assume the operator is at the same level until he says otherwise, and only an explicit statement from him (for example "it's been a while, take it down a notch") lowers it. It owns the read gate over the stored calibration control that task 2.4b builds. It is built now as a pure reader tested on fixtures, with its confidence and retrievability constants as named values, and those constants are re-checked against the first real observations once knowledge_record is deployed to the host (operator decision, Dec 21, Operator Ask 7e3f8a93).
- [x] 2.3 Catch the observation record up to the observation contract from PR #53, including `attested` and required `context`. Landed in PR #54, merged as `c18256bf4`. Append refuses attestations until the calibration control is in place.
- [x] 2.4a Specify the knowledge log's three files in the host corpus, `level-lowered`, the calibration control and the recorder contract. The `known` term-familiarity gap stays open for task 2.5. Landed in PR #72, merged as `5fa5e70cb`.
- [x] 2.4b Implement `CalibrationStore`, `level-lowered` and era stamping from control in knowledge-model. Landed in PR #76, merged as `92f495d68`.
- [x] 2.4b-ii Implement the ordered recorder over the identity, calibration and observation stores in knowledge-model, converging on a re-submission. Landed in PR #80, merged as `b52f17344`.
- [x] 2.4c-i Reserve `_knowledge/`: every generic corpus write path refuses it, and the doc walk, search and readers skip it. Landed in PR #83, merged as `0faccf55e`.
- [x] 2.4c-ii Expose the host recorder through `knowledge_record`, writing into `_knowledge/`. Landed in PR #96, merged as `9dc8a0ee3`; on a test machine the host smoke recorded a statement and search did not return the hidden `_knowledge/` note.
- [x] 2.4d Forward `knowledge_record` with the relay wire, typed receipt and hello flag. On a test machine, write a real statement from a member, read back the host stores, and verify recovery and search isolation. Landed in PR #104, merged as `4565469ba`; on a test machine a member recorded a statement, a re-submission after a dropped reply returned the same topic with nothing recorded twice, the host stores read back one transition and one observation, and an older connector got the upgrade message.
- [ ] 2.5 Optional, later: an "I know this" mark in the glossary popover, once the knowledge log exists and only if it adds value. The mark uses the topic-scoped term lookup. A term mark records term familiarity only: it never sets a subject level and never exits topic calibration. The glossary popover itself ships first as a definition plus a Learn more link, separate from the knowledge model

## 3. Reachability

- [x] 3.1 Agents read the knowledge log through a dedicated host read tool, `knowledge_read`. Members forward the read to the host through the corpus read path the document tools already use. It returns the subject estimate, or a term familiarity, from the task 2.2 reader, loads the three logs under the recorder's `_knowledge/` lock, writes nothing, and never creates a topic or term. Tests: a recorded statement reads back with its level and evidence; an unknown subject reads as unknown, not as a level; a member's read is answered by the host; an unreachable or older host gives a named status. Landed in PR #155, merged as `c68166c07`; on a test machine a host and a member read back a recorded statement, and an older connector got the upgrade message.

## 4. Consumption

- [ ] 4.1 Write the calibrated-explanation contract into the global agent rules, and let it replace the existing plain-terms rule for explanations addressed to the operator; the plain-terms rule keeps names, tickets, briefs and every other reader. The spec settles an unrecorded correction: it holds for the exchange, and the operator is told. The contract text stays in this change; its implementation ticket lives in trig-point/agent-config
- [ ] 4.2 Add the estimate read step to the four explain skills, gated on the artifact's audience rather than on which skill is running
- [ ] 4.3 Adherence logging, reporting demonstrated consultations and stating that the denominator is unknown
- [ ] 4.4 A manual command that opens the surface for the subject under discussion, running placement where it is unknown. It resolves with the resolver that is told no kind, and tells the operator about a term match before offering a topic

## 5. Placement (later)

- [ ] 5.1 Place an unknown subject by asking the operator to confirm it against the nearest existing topics, creating a topic only on his answer

  Note: recording a confirmed surface form as another name for an existing topic needs a sixth identity event, which the identity grammar makes a spec change (`knowledge-topic-identity`, "Adding a sixth event is a spec change"). Task 2.0 does not add it.
- [ ] 5.2 A short bounded quiz on a newly placed topic, with every answer written back as an observation. It fires the placement exit through the recorder's exit trigger (task 2.4b-ii) and the calibration control that task 2.4b builds

## 6. Bootstrap

Task 6.1 (the importer over artifacts with a positive authorship signal) is removed: the operator cancelled CAI-1162, because almost every corpus document is written by an AI.

## Tickets

The package and this change moved into trig-point/cairn in CAI-6317. Its follow-on tickets: CAI-6330 (2.0), CAI-6347 (2.3), CAI-6348 (parent of 2.4a through 2.4d) and CAI-6349 (2.5). The six PRs map to CAI-6386 (2.4a), CAI-6387 (2.4b), CAI-6391 (2.4b-ii), CAI-6394 (2.4c-i), CAI-6388 (2.4c-ii) and CAI-6389 (2.4d). Cancelled: CAI-1162 (6.1).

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
    {"task": "1.4", "ticket": "CAI-6401", "noPr": null, "dependsOn": ["3.1"], "complexity": "judgment", "gate": "none"},
    {"task": "2.0", "ticket": "CAI-6330", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "2.1", "ticket": "CAI-1159", "noPr": null, "dependsOn": ["1.2"], "complexity": "judgment", "gate": "none"},
    {"task": "2.2a", "ticket": "CAI-6425", "noPr": null, "dependsOn": ["2.4b-ii"], "complexity": "judgment", "gate": "none"},
    {"task": "2.2", "ticket": "CAI-1160", "noPr": null, "dependsOn": ["2.2a", "2.4b", "2.4c-ii"], "complexity": "judgment", "gate": "none"},
    {"task": "2.3", "ticket": "CAI-6347", "noPr": null, "dependsOn": ["2.0", "2.1"], "complexity": "judgment", "gate": "none"},
    {"task": "2.4a", "ticket": "CAI-6386", "noPr": null, "dependsOn": ["2.3"], "complexity": "standard", "gate": "none"},
    {"task": "2.4b", "ticket": "CAI-6387", "noPr": null, "dependsOn": ["2.4a"], "complexity": "judgment", "gate": "none"},
    {"task": "2.4b-ii", "ticket": "CAI-6391", "noPr": null, "dependsOn": ["2.4b"], "complexity": "judgment", "gate": "none"},
    {"task": "2.4c-i", "ticket": "CAI-6394", "noPr": null, "dependsOn": ["2.4a"], "complexity": "judgment", "gate": "none"},
    {"task": "2.4c-ii", "ticket": "CAI-6388", "noPr": null, "dependsOn": ["2.4b-ii", "2.4c-i"], "complexity": "judgment", "gate": "none"},
    {"task": "2.4d", "ticket": "CAI-6389", "noPr": null, "dependsOn": ["2.4c-ii"], "complexity": "judgment", "gate": "none"},
    {"task": "2.5", "ticket": "CAI-6349", "noPr": null, "dependsOn": ["2.4c-ii"], "complexity": "judgment", "gate": "none"},
    {"task": "3.1", "ticket": "CAI-1171", "noPr": null, "dependsOn": ["2.2", "2.4d"], "complexity": "standard", "gate": "none"},
    {"task": "4.1", "ticket": "CAI-1164", "noPr": null, "dependsOn": ["3.1"], "complexity": "judgment", "gate": "none"},
    {"task": "4.2", "ticket": "CAI-1165", "noPr": null, "dependsOn": ["4.1"], "complexity": "standard", "gate": "none"},
    {"task": "4.3", "ticket": "CAI-1172", "noPr": null, "dependsOn": ["4.2"], "complexity": "standard", "gate": "none"},
    {"task": "4.4", "ticket": "CAI-1173", "noPr": null, "dependsOn": ["3.1", "1.4", "5.1", "5.2"], "complexity": "standard", "gate": "none"},
    {"task": "5.1", "ticket": "CAI-1166", "noPr": null, "dependsOn": ["3.1", "1.4"], "complexity": "standard", "gate": "none"},
    {"task": "5.2", "ticket": "CAI-1167", "noPr": null, "dependsOn": ["5.1"], "complexity": "standard", "gate": "none"}
  ]
}
```
