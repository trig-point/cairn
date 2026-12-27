## Why

The operator is using AI to learn faster than he otherwise would, which means constant exposure to unfamiliar
concepts in domains he has no background in. Nothing records what he has actually picked up, so every
explanation is pitched at a level nobody measured, every study session starts from zero, and the
surfaces that would benefit most (a study surface, the PR review surface, the research service) each
guess separately with no shared memory.

The near-term symptom is small and its fix is trivial. On 2026-08-23 an explanation used the
event-sourcing term "projection" for derived state and the session stopped twice while the operator asked what
it meant. Saying "derived state" prevents that, needs no state, and is not what this change is for.

What this change is for is the **record**: a durable, evidenced account of what the operator holds, reachable
from any session, that those surfaces can share instead of each re-deriving it.

Two adversarial panel rounds and a research pass shaped what follows. Round one found the design was
the wrong shape. Round two found the reshape was the right shape but under-specified in ways that let
the same failures back in. Both are cited in `design.md`.

## What Changes

- A new `@cairn/knowledge-model` package holding an **append-only observation log**.
- **Familiarity keyed to a term in a topic**, never to a bare word. "Projection" names derived state,
  a linear-algebra operation, and a relational one; familiarity in one does not transfer, and a design
  that lets it transfer reproduces the founding incident.
- **Topics joined to the corpus topic slugs** the research and review surfaces already key on. Each
  topic has a minted opaque id and carries its corpus slug as a nullable, unique attribute, so the
  record can actually be shared rather than being an explanation-shaped side table.
- **Observable events, not judgments.** Every observation must name one of a closed set of eight: the
  operator answered a question, corrected a model, asked what a term meant, authored the artifact,
  attested his own level, applied the subject in unprompted reasoning, elaborated after a prompt, or explicitly lowered
  his level (`level-lowered`).
  The assistant's own opinion that competence was displayed is inadmissible, because the assistant
  both writes and consumes the record.
- **Placement by asking.** An unknown subject is placed by asking the operator to confirm it against the
  nearest existing topics, then measured by a short bounded quiz. Without this the store can only act
  on subjects someone registered in advance, which excludes everything he actually wants to learn.
- **One level scale and one reliability scale**, each defined in a single place.
- A **derived estimate** returning level, confidence, retrievability and conflict as separate fields.
  Confidence is reliability-weighted, so weak evidence cannot read as knowledge. A level never falls
  with time; only the operator's explicit statement, recorded as `level-lowered`, lowers it.
- **Conflicts retained, not resolved.** The optimism bias moves to the action policy, governs depth
  and register only, and switches off below a confidence floor, where register and depth follow the
  `NO_DATA` rules. The floor is defined once, in the estimate-derivation spec.
- **One gloss rule, on the word's own familiarity in the topic.** An `unknown` or conflicted term is
  glossed, a `known` term at or above the confidence floor is used bare, and otherwise imported terms
  of art are glossed. A single weak reading therefore never lets an imported term of art go bare,
  which was the original failure.
- **`NO_DATA` writes at peer register** and glosses only *imported* terms of art, so an unmeasured
  vocabulary does not collapse back into a blanket downshift.
- **A calibration-era flag** on early observations, so later consumers can exclude anchoring debt. A
  wrong prior is worse than `NO_DATA`.
- **Reachable from any repo.** Where the `cairn-corpus` MCP server is registered, `knowledge_read`,
  `knowledge_record` and `knowledge_name_topic` go through it.
- **Adherence reported honestly.** The log gives a floor on demonstrated consultations and states that
  the denominator is unknown. It does not claim a missing entry proves a skipped lookup, because the
  same lapse skips both.

## Deferred to post-V1 (deliberately, not overlooked)

- The full probe, plan and quiz-gated **teaching session**. Placement is in V1 because the store cannot
  grow without it; the lesson is not.
- **Prerequisite edges** between topics. Nothing in V1 reads them.
- The **apply axis** as a populated value. The field ships; the value waits.
- **Read contracts for the PR review surface and the research service**, which will be gathered from
  those surfaces rather than guessed at here.

## Capabilities

### New Capabilities
- `knowledge-observation-recording`: the log, observable events, the axis field, the reliability scale,
  the calibration-era flag, and tombstones.
- `knowledge-topic-identity`: topics and terms in one space, sense-keyed familiarity, and the join to
  corpus topics.
- `knowledge-topic-placement`: placing an unknown subject by asking, and measuring it with a short quiz.
- `knowledge-estimate-derivation`: the level scale, the four read fields, reliability-weighted
  confidence, retrievability, retained conflicts, and `NO_DATA`.
- `knowledge-calibrated-explanation`: the consumption contract, the gloss rule, where the optimism
  lives, the audience test, honest adherence reporting, and the manual path.

Cancelled: `knowledge-corpus-bootstrap`, mining artifacts that carry a positive authorship signal. The
operator cancelled it with CAI-1162 on Dec 20, 2026, because almost every corpus document is written
by an AI. Its spec is deleted so it cannot become active on archive; the text is recoverable at commit
2aa7392.

### Modified Capabilities

## Impact

- New package `packages/knowledge-model`, following the `@cairn/fleet-settings` shape.
- New tools on the Cairn MCP server, registered as `cairn-corpus`. The registration is user-scope by
  deliberate convention; do not add a project-scoped entry.
- The explain skill family gains a read step, gated on the artifact's audience.
- The global agent rules gain the contract. **That file lives in the `trig-point/agent-config` repository**, so
  that task needs its own worktree and PR there.
- No Tauri surface.
- Hard enforcement is out of reach until the ship-runner spike lands and the harness can carry a gate.
  V1 is best-effort, says so, and reports a floor rather than implying coverage.
