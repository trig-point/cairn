## Context

This design has been through a research pass and two adversarial panel rounds. The first version was
written with no research; round one returned no sound verdict across six models and found the shape
wrong. The reshape went back to seven seats; round two found the shape right and the specification
loose enough that the same failures re-entered through the gaps. This version answers round two.

Cairn already runs a store of this shape: `@cairn/loop-observability` keeps an append-only event log
and derives read state from it, with identity, taxonomy and validation modules beside it.

The consumers are agent sessions, and they are not all in this repository. That is why reachability is
a first-class task rather than an afterthought.

## Goals / Non-Goals

**Goals:**
- A durable, evidenced record of what the operator holds, usable by more than one surface.
- A record that grows: new subjects can enter it, because the subjects he wants to learn are by
  definition not pre-registered.
- Staleness and weakness visible in the read value rather than hidden in it.
- A data shape that does not need rewriting when the apply axis and the study surface arrive.

**Non-Goals:**
- A model of anyone but the operator.
- A curriculum or review scheduler.
- Any Tauri UI.
- Inferring knowledge from what the operator read. Only what he demonstrated counts.
- The tutoring literature's full architecture. See below.

## Decisions

**Store observations, derive the estimate.** A mutable mastery field has no evidence attached, so a
wrong entry is unfalsifiable and a stale one is indistinguishable from a fresh one.

**Familiarity is keyed to a term in a topic.** The first design measured topics, so the founding
incident survived it: "projection" resolved to *derived state*, which the operator holds, and the contract
emitted the word bare. The second design made terms first-class but kept them global, so familiarity
in linear algebra would have leaked into event sourcing and produced the same miss. Two panel seats
found that independently. The pair is the smallest key that cannot leak.

**Topics carry the corpus topic slug as their join.** The research and review surfaces already key on
those slugs. Every topic has a minted opaque id, and its corpus slug is a nullable, mutable, unique
attribute; a null slug means not yet joined. Without the join this store would be unreachable from the
very consumers that justify calling it a substrate, and binding identity to the slug instead would
make an upstream rename an identity change here.

**A live observation requires an observable event.** This is the strongest available answer to the
self-dealing problem, and the previous revision missed it: reliability weights fixed the passive and
mined paths while the dominant path, "a live demonstration in ordinary work", was still the assistant
choosing a level, writing the evidence, and assigning demonstration weight. A closed set of events the
assistant does not get to invent is a real constraint. The operator catching a model in a wrong claim is the
best of them, because it is unambiguous, self-labelling, and free to capture.

**The taxonomy grows by asking.** Refrigerator repair and mechanical engineering are the operator's own
examples, and neither is on any seed list. Asking him to confirm a subject against the nearest
existing topics, then placing it, is cheap, uses the judgment that is actually reliable here (his),
and gives the store a growth path that does not depend on guessing.

**Placement measures with a short quiz.** If the level of a new subject is unknown, the honest way to
find out is to ask, which is what the prior art does. What that prior art lacks, and what this adds,
is that the answer is kept.

**Conflicts are retained; the optimism lives in the action policy, at or above a confidence floor.** the operator's
preference for being talked over rather than condescended to is a policy about acting, so baking it
into the stored belief destroys the record's ability to report a conflict. But an unbounded optimism
bias re-creates the founding failure through weak evidence, so it governs depth and register only,
never whether a word is introduced bare, and below the confidence floor register and depth follow the
`NO_DATA` rules. Whether a word is glossed follows one precedence on that word's own familiarity in
the topic: `unknown` or conflicted is glossed, `known` at or above the floor is used bare, and
`NO_DATA` or `known` below the floor applies the import test.

**Confidence is reliability-weighted, not count-weighted.** Otherwise weak admissible evidence, such as
a read whose confidence a retained conflict lowered, reads like strong evidence, and the action policy
treats it as knowledge. The rule also guards any low-reliability source a later task adds.

**A level never falls with time; only the operator's explicit statement lowers it.** Settled by the operator on
Dec 20, 2026, replacing the August rule that recency outweighs age. Agents assume he is at the same
level until he says otherwise ("it's been a while, take it down a notch"), and that statement is
recorded as a new event type that the AIDB knowledge log task defines, so a recorded correction wins
without being repeated. Staleness shows in retrievability, never in the level.

**Early observations are flagged calibration-era.** Sparse, self-written, importer-seeded data is
anchoring debt, and a wrong prior is worse than `NO_DATA` because `NO_DATA` still admits a guess.

**Mining (cancelled; kept as history).** The operator cancelled mining with CAI-1162 on Dec 20, 2026,
because almost every corpus document is written by an AI, and the bootstrap spec was deleted. The
decision as it stood: mining requires a positive authorship signal, and usually will not find one.
The previous revision banned assistant-authored artifacts without any way to identify them, in a corpus that is co-authored,
dictated into assistant-written files, and agent-committed under the operator's name. An empty importer run is
therefore a correct run, and the design says so rather than treating zero as failure.

**Reachability goes through the existing user-scope MCP server.** A rule loaded in every session
pointing at a package inside one repository is a rule that cannot run where it is most needed, which is
precisely the cross-domain conversation. `cairn-aidb` is already installed at user scope for this exact
reason, and this repository has already paid for the alternative: a project-scoped server was missing
from most worktrees and failed at spawn.

**Adherence is reported as a floor, not as coverage.** The previous revision claimed a missing log
entry was the signal that a lookup was skipped. It is not: nothing independently records that an
explanation happened, and the lapse that skips the lookup skips the log line too. Claiming otherwise
was the house silent-success bug inside the fix for it. What the log honestly supports is a count of
demonstrated consultations with an unknown denominator, and that is what it will report until the
harness can carry a real gate.

**Adopt the literature's vocabulary, not its architecture.** Two seats warned that adopting the
five-variable synthesis with population priors and Bayesian reliability updates would be a larger
over-build than the heuristics it replaces, since that literature runs on graded responses from student
populations. What transfers is small and is taken: the vocabulary axis, retained conflicts, the
follow/apply split, and decay of accessibility rather than of competence.

## Risks / Trade-offs

- **A wrong high estimate produces confident talking-over.** → Reliability-weighted confidence, the
  `NO_DATA` rules below the confidence floor, a gloss for every `unknown` or conflicted term and for an
  imported term not known at or above the floor, retrievability reported apart from the level, and
  evidence attached to every estimate.
- **A wrong low estimate reads as condescension.** → The optimism bias on depth, `NO_DATA` at peer
  register, and the import test so ordinary vocabulary is glossed only when its familiarity reads
  `unknown` or conflicted.
- **The record is written by the agent it governs.** → Observable events only; no admissible
  self-assessment; mined evidence weak and flagged.
- **The contract silently not running.** → Honest reporting rather than a false detector, and a manual
  path so the surface can always be reached deliberately.
- **Nobody can tell whether it works.** There is no counterfactual with one user, and the panel is
  right that this is unsolved. The nearest signal is whether the operator's in-the-moment corrections fall over
  time. That is a register signal, not a substrate signal, and it stays labelled as such.
- **Speculative generality toward unwritten consumers.** → The PR review and research read contracts
  are explicitly deferred and will be gathered from those surfaces, not guessed here. What ships now is
  the part that must be right from record one: the data shape.

## Open Questions

- The decay half-life is a guess, and nothing in V1 produces the delayed-recall observations that would
  calibrate it. Ship one named constant and revisit.
- Whether tombstones earn their machinery, or whether a bad source should be superseded observation by
  observation. The spec requires them; if the answer turns out to be no, that requirement goes before
  task 2.1 is built rather than after.
- What the confidence floor's scale and value are. The floor is defined once, in the
  estimate-derivation spec ("Confidence is reliability-weighted"), and task 2.2 sets it as a named
  constant for the same reason as the half-life.
- How the higher-of rule for a term's level combines when the topic's read is a conflict and the term
  also has its own eligible floor. Task 2.2 decides.
- How the calibration transition and its exit observation commit together, for both exits (an
  attestation and the first confirmed placement floor). The spec fixes only the order, transition
  before append (observation-recording, "Per-topic calibration is stored forward-only control
  state"); task 2.4, which builds the calibration control, decides, including what happens when the append fails.
