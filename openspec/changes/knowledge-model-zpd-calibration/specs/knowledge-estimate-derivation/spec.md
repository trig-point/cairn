## ADDED Requirements

### Requirement: Levels come from one defined ordinal scale
The estimate SHALL use the one `SubjectLevel` scale on the `follow` axis. Its order and plain meanings
are `new` (never encountered), `encountered` (met it, has not landed), `follows` (can follow an
explanation using the field's normal vocabulary), and `fluent` (works in it; skip the basics). The scale
module, `packages/knowledge-model/src/subject-level.ts`, is the single definition source;
this derivation MUST NOT create another scale. `TermFamiliarity` is a separate closed type with
`unknown` and `known`, not another subject level.

The previous revision compared levels in five requirements without ever defining what a level was.

#### Scenario: One scale everywhere
- **WHEN** any writer records a level or any consumer reads one
- **THEN** it is a band of the named scale, not a free number

### Requirement: The estimate is derived, never stored
The estimate SHALL be computed from the observation log at read time, per subject and per axis, by a
versioned fold over confirmed observations. No mutable level may be persisted as the authority. Each
observation's `observedLevel` is a demonstrated floor except for `level-lowered`, which states a ceiling.
When the floors are compatible, the fold keeps the highest floor subject to the ordered lowering
rule below. The fold rule MUST carry a version. When a revised fold is shipped, the next read applies
the active fold version to the existing observation log; no migration or separate update step rewrites
the observations. This is load-bearing: the log is append-only and its records are otherwise permanent,
so storing a level would make every rung boundary permanent too. A versioned fold keeps every boundary
revisable without changing history.

Store what nothing computes; derive what something computes cheaply. Recomputing the level is free at
this scale: one operator, 33 topics, and a handful of observations per session. This contract already
accepts quadratic fold-at-load cost for years at single-user volume. The usual trade is read speed
against drift risk, and there is no read-speed problem here to buy, so storing the level would purchase
only a way to be wrong. Calibration exit is stored because it is a fact, an attestation or a
demonstrated quiz floor, with no rule behind it to revise.

Source tombstones and the exclusion of calibration-era observations remove evidence from
the fold while leaving the records readable. A fold revision or evidence retraction is not a new
observation claiming that the subject regressed.

#### Scenario: New observation changes the read
- **WHEN** an observation is appended for a subject
- **THEN** the next read applies the active fold version and reflects it with no separate update step

#### Scenario: A revised fold applies on the next read
- **WHEN** the fold rule is revised
- **THEN** the next read applies the new fold version to the existing observation log
- **AND** no separate migration or update step is required
- **AND** the derived boundary can change without editing or replacing any observation

#### Scenario: The level remains derived at V1 scale
- **WHEN** a caller reads one topic or subject at the stated single-user volume
- **THEN** the level is computed from the observation log rather than loaded as stored level state
- **AND** the calibration exit remains stored as control state because no fold computes that fact

#### Scenario: A measurable scale tripwire changes the storage choice
- **WHEN** measurement shows that the fold has become expensive or a caller must rank every topic at
  once rather than look up one topic
- **THEN** storing the derived level becomes the correct choice for that measured condition
- **AND** the V1 choice is not changed without that measurable condition

### Requirement: Calibration control gates reads without rescuing old evidence
The read path SHALL consult the stored forward-only calibration control for the target topic before
folding observations. An `uncalibrated` topic MUST return `NO_DATA` for an ordinary read, even when its
observation log contains records. A `calibrated` topic MAY use only eligible observations, excluding
records stamped `calibrationEra: true`. A diagnostic read that includes those records is deferred until
a consumer needs one.
A calibrated topic whose exit observation is absent from an intact log SHALL return `NO_DATA`
with reason `exit-observation-missing`. This applies to both attestation and placement-floor exits
and is distinct from the uncalibrated-topic reason.
For either exit kind, the witness is the first non-tombstoned observation in observation log
append order for the topic itself on the `follow` axis that is stamped `calibrationEra: false`
and is an `attested` self-report, or a live `answered-question` or `prompted-elaboration` in a
`calibration-run` context. An era-false observation of any other kind does not end the search.
The era stamp establishes order relative to the transition.

Calibration control is a separate fact, not a derived level and not a reinterpretation of observation
stamps. A transition that later makes a topic calibrated MUST NOT unsuppress or otherwise change the
meaning of earlier calibration-era records. The exit observation is already stamped post-calibration
because the write path performs the transition before appending it, so the fold does not need a
retroactive exception to let attestation reach `fluent`.

#### Scenario: An uncalibrated topic is gated
- **WHEN** a caller reads a topic whose stored calibration control is `uncalibrated`
- **THEN** the read returns `NO_DATA` with an uncalibrated-topic reason
- **AND** it does not derive a level from the topic's existing observations

#### Scenario: The transition exists and its observation is missing
- **WHEN** a topic has a stored calibration transition and its exit observation is absent from an intact log
- **THEN** the read returns `NO_DATA` with reason `exit-observation-missing`

#### Scenario: A calibrated read excludes calibration-era records
- **WHEN** a caller reads a calibrated topic
- **THEN** the fold excludes observations stamped `calibrationEra: true`
- **AND** it considers post-calibration observations, including the ordered exit observation

#### Scenario: A later exit does not reinterpret old stamps
- **WHEN** a topic becomes calibrated after an earlier observation was stamped calibration-era
- **THEN** the earlier observation remains excluded from the ordinary read
- **AND** the fold does not use the later control state to rescue it

### Requirement: Promotion uses evidence floors without invented calibration
The V1 fold SHALL use the event ceilings and demonstrated floors defined by the observation-recording
contract. It MUST NOT use an observation count, a numeric threshold, a half-life, a recency window, or
an accumulator to promote or demote a subject level.

The correction ceiling of `follows` is deliberately conservative, not a measured correction weight.
The available evidence does not provide a validated likelihood ratio that converts a correction into
answered-question evidence, and error detection is task-specific. `fluent` requires a different kind
of evidence, because authorship and unprompted reasoning are generative while corrections are not;
repeated corrections therefore do not become `fluent` by accumulation. One eligible
`unprompted-reasoning` observation has a ceiling of `follows`. The same subject reaches `fluent` from
unprompted reasoning only when such observations exist in at least two distinct contexts. One eligible
`attested` observation can reach `fluent` directly. A topic-level attestation exits calibration for
an uncalibrated topic and reaches the fold as post-calibration evidence. A `prompted-elaboration` observation
can demonstrate `follows`, but cannot reach `fluent`; this is what makes a generative quiz answer
representable without making quiz completion a top-rung shortcut. No universal observation count is
provided, because published sample-size guidance fits parameters across learners rather than
certifying one person's level.

The two-context rule is definitional, not a psychometric threshold. This contract bans invented
calibration in three places, and research found single-learner thresholds ungroundable. Cross-context
cannot be satisfied by one context, just as idempotency cannot be observed with one call, so two is the
minimum that follows from the meaning of `cross-context`. The fold MUST decide distinctness by comparing
durable contexts, each identified by its `kind` and `reference` together, never by having the assistant judge whether two situations felt
different. A single context cannot produce `fluent` through unprompted reasoning even when it contains
multiple turns or observations.

#### Scenario: Corrections do not accumulate into fluent
- **WHEN** confirmed correction observations exist without a qualifying authored-artifact observation
- **THEN** their demonstrated floor is no higher than `follows`
- **AND** the fold does not add their weights or count them toward `fluent`

#### Scenario: Authorship uses different evidence
- **WHEN** a non-calibration authored-artifact observation is eligible for the fold
- **THEN** its event kind may demonstrate the `fluent` floor
- **AND** the fold does not require repeated corrections to substitute for authorship

#### Scenario: One unprompted reasoning observation remains follows
- **WHEN** one eligible `unprompted-reasoning` observation applies a subject during a non-testing task
- **THEN** the derived level from that event is no higher than `follows`
- **AND** the event does not mint `fluent` by itself

#### Scenario: Two contexts define unprompted fluency
- **WHEN** the same subject has eligible `unprompted-reasoning` observations with `follows` floors in
  two distinct contexts (different `kind` and `reference` pairs)
- **AND** both observations come later in log order than any eligible lowering of that subject
- **THEN** the derived level is `fluent`
- **AND** the fold selects no winner between those observations because both are supporting evidence

#### Scenario: One context is not cross-context
- **WHEN** the same subject has multiple eligible unprompted-reasoning observations in one conversation
  session
- **THEN** those observations remain one context for the fluency rule
- **AND** they do not derive `fluent` through unprompted reasoning alone

#### Scenario: One attestation can reach fluent
- **WHEN** one eligible confirmed `attested` observation carries the `fluent` floor after its topic's
  calibration transition
- **AND** the attestation comes later in log order than any eligible lowering of that subject
- **THEN** the derived subject level is `fluent`

#### Scenario: Prompted elaboration stops at follows
- **WHEN** a confirmed generative quiz answer is recorded as `prompted-elaboration`
- **THEN** it may derive `follows`
- **AND** it cannot derive `fluent` without a separate qualifying event

#### Scenario: No universal observation count is assumed
- **WHEN** a caller asks how many observations certify a subject's level
- **THEN** the derivation supplies no universal count
- **AND** it uses the event and floor semantics instead of inventing one

### Requirement: The estimate reports level, confidence, retrievability and conflict as separate fields
A read SHALL return the derived level, a confidence reflecting how well measured the subject is, a
retrievability reflecting how long since the last evidence, and whether the evidence conflicts. A
consumer MUST be able to act on each without inferring it from the others.

A subject read is one of three results, told apart by its `status`: `measured`, `conflict` or `no-data`.
Every result carries the fold version and echoes the requested subject and axis. A measured result
returns as `evidence` exactly the observations its level rests on, in log order; an inherited result
returns the topic's.

Retrievability is computed from the newest date among those observations, and a lowering that the level
rests on counts. Age is a whole number of UTC calendar days, and a date in the future has age 0. The
score halves every 30 days, and retrievability is low from an age of one half-life, 30 days. The half-life
is a named constant to be re-checked on the first real observations.

#### Scenario: Retrievability turns low at thirty days
- **WHEN** the newest supporting observation is 29 days old on one read and 30 days old on the next
- **THEN** retrievability is not low on the first read and is low on the second
- **AND** both reads return the same level

#### Scenario: Old but well measured
- **WHEN** a subject has several agreeing observations, all long past
- **THEN** retrievability is low and confidence is high

#### Scenario: Fresh but poorly measured
- **WHEN** a subject has one weak observation from yesterday
- **THEN** retrievability is high and confidence is low

### Requirement: Confidence is reliability-weighted, so weak evidence cannot read as knowledge
Confidence MUST be a function of the reliability weights of the contributing observations, not of
their count. A subject whose only evidence is weak MUST NOT read as confidently held.

One observation supports a confidence set by its source: mined 0.25, self-report 0.50, authored artifact
0.75, live 1.00. A read's confidence is the strongest support among the observations its level rests on,
so a stronger observation of a lower level adds nothing. When the level rests on a lowering, the lowering
is one of those observations and evidence before it is not. `fluent` from unprompted reasoning takes the
weaker support of its strongest pair of distinct contexts.

Reliability weights contribute to confidence only. They MUST NOT become promotion currency, a level
threshold, or an accumulator.

The estimate SHALL define one named **confidence floor**, a threshold on a read's confidence, and this
is the only place it is defined; every consumer that refers to the floor or to low confidence refers to
this one. A confidence at or above the floor meets it; a confidence below it does not. Confidence runs
from 0 to 1 and the floor is 0.50. The floor MUST NOT change the derived level: a read below the floor still
returns its level, confidence, retrievability and conflict, and it is not `NO_DATA`. A read that rests
on an eligible `attested` observation or on `level-lowered` MUST NOT be below
the floor.

The term-familiarity lookup SHALL return its own reliability-weighted confidence and, when its
observations disagree, its own conflict variant, computed from that term-in-topic's familiarity
observations only. It MUST NOT take a confidence or a conflict from the topic's read.

Without this, weak admissible evidence, such as a read whose confidence a retained conflict lowered,
reads the same as strong evidence, and the action policy's optimism then treats it as knowledge, which
is the original failure re-entering through the derivation. The rule also guards any low-reliability
source a later task adds.

#### Scenario: One weak observation
- **WHEN** a subject's only evidence is a single mined observation
- **THEN** the estimate reports low confidence regardless of the level that observation asserted

#### Scenario: Bulk weak evidence does not become strong
- **WHEN** many weak observations agree on one subject
- **THEN** confidence stays below what a single high-reliability observation would produce

#### Scenario: Strong evidence of a lower level does not lend confidence
- **WHEN** a live observation demonstrates `encountered` and a mined one demonstrates `fluent`
- **THEN** the read is `fluent` with confidence 0.25

#### Scenario: Equality meets the floor
- **WHEN** a read's confidence equals the confidence floor
- **THEN** the read meets the floor

#### Scenario: The floor does not change the level
- **WHEN** a read's confidence is below the floor
- **THEN** the read returns the same derived level, retrievability and conflict it would return above
  the floor
- **AND** it is distinguishable from `NO_DATA`

#### Scenario: An attestation is never below the floor
- **WHEN** a subject's derived level rests on an eligible `attested` observation or
  `level-lowered`
- **THEN** its confidence is at or above the floor

#### Scenario: Familiarity carries its own confidence
- **WHEN** a caller looks up a term-in-topic's familiarity in a topic whose subject read has high
  confidence
- **THEN** the lookup returns a confidence computed from that pair's familiarity observations only
- **AND** it does not report the topic's confidence or conflict

### Requirement: Conflicting observations are retained, never resolved into a winner
When confirmed observations for the same subject and axis contain incompatible claims, the derivation
MUST report the conflict and lower confidence. It MUST expose the competing values and MUST NOT pick
the higher reading or the lower one. The conflict variant MUST group each competing reading with its
own supporting evidence. It MUST NOT contain a selected reading or a winner field, and a subject
conflict carries no level. A familiarity conflict's confidence is the strongest support on its weaker
side minus a penalty of 0.25, never below 0. No V1 event produces a subject conflict. Different
`SubjectLevel` floors are not automatically a conflict: a higher floor includes the lower floor because
each observation records a floor. A conflict remains a conflict rather than becoming a level move.
`NO_DATA` MUST remain distinguishable from both a measured level and a conflict.

Flattening competing readings into one level would hide the disagreement that a caller needs to resolve,
while a winner field would turn an unresolved conflict into an unsupported verdict. Keeping each reading
with its own evidence preserves the information needed for a later decision.

#### Scenario: Incompatible familiarity observations disagree
- **WHEN** confirmed term-familiarity observations for one term-in-topic report both `known` and
  `unknown`
- **THEN** the estimate reports conflict and exposes both readings
- **AND** it does not select either reading as the winner

#### Scenario: Each conflicting reading keeps its evidence
- **WHEN** incompatible observations for one subject and axis contribute different readings
- **THEN** the conflict result contains one reading entry for each competing value
- **AND** each reading entry carries only its own supporting evidence
- **AND** the result has no selected reading or winner field

#### Scenario: No data is not a conflict
- **WHEN** a subject has no eligible observations and inherits no level from a containing topic
- **THEN** the result is `NO_DATA`
- **AND** it is not represented as a conflict with an empty or missing winning reading

### Requirement: A term inherits its containing topic's subject level
A term-in-topic's `SubjectLevel` estimate SHALL be the higher of its containing topic's derived subject
level and the term's own eligible subject-level floor. An eligible `level-lowered` uses the level
in force for the term at its position in the log,
including a level inherited from its topic. While the resulting level is below the topic's,
the read uses the term's level and evidence. Eligible term evidence later in log order can raise
that level. Inheritance resumes under the higher-of rule when the term reaches or exceeds
the topic's level, or the topic falls to or below the term's level. A lowering at or above the level in
force changes no level and does not hold the term below a later topic rise. A lowering that leaves the
term at or above its topic, or that is recorded before the topic has a level, holds nothing back either,
so a later topic rise carries the term. A lowering supplies no floor, so when the topic falls below a
lowered term that has no own floor, the term follows its topic down. If a tombstone retracts the
lowering, recompute from the remaining events and apply the higher-of rule unless another eligible
lowering still keeps the term below its topic.

#### Scenario: A lowered term stays below its topic
- **WHEN** a term inherits `fluent` and a confirmed `level-lowered` sets its ceiling to `follows`
- **THEN** it reads the lowered level, `follows`
- **AND** eligible evidence later in log order that raises the term to `fluent` restores the usual inheritance rule

#### Scenario: The topic falls to a lowered term's level and rises again
- **WHEN** a term lowered to `follows` sees its topic fall to `follows` and later rise to `fluent`
- **THEN** it reads its own `follows` while the two are level
- **AND** it inherits `fluent` after the rise

#### Scenario: The topic falls below a lowered term with no own floor
- **WHEN** a term with no own floor is lowered from an inherited `fluent` to `follows` and its topic then
  falls to `encountered`
- **THEN** the term reads `encountered`, marked inherited

#### Scenario: A lowering that leaves the term above its topic holds nothing back
- **WHEN** a topic reads `new`, its term's own `follows` floor is lowered to `encountered`, and the topic
  later rises to `fluent`
- **THEN** the term reads `fluent`, marked inherited

#### Scenario: A tombstone retracts a term lowering
- **WHEN** the only lowering keeping a term below its topic is tombstoned
- **THEN** the fold restores the higher-of rule for the term

The calibration gate and the eligibility rules run before inheritance. An uncalibrated topic returns
`NO_DATA` for its terms as for itself. "Own" means eligible: a term's own floor comes only from its
eligible subject-level observations, and term-familiarity observations never supply a level. When
neither the topic nor the term has an eligible level, the result is `NO_DATA`.

A result supplied by the topic MUST be marked inherited and carries the topic's confidence,
retrievability and conflict. When the topic's read is a conflict, a term whose own evidence determines a
level reads its own result, and any other term inherits the conflict, marked inherited. A result
supplied by the term's own floor carries the fields of the term's own evidence. When the two levels
tie, the direct evidence supplies the fields and the result is not marked inherited.

This inheritance does not conflict with the identity contract's `NO_DATA` rule. That rule forbids a
term's binary familiarity from bleeding across topics. Inheriting a `SubjectLevel` from the containing
topic to its term-in-topic is a different edge within the same topic. The term's `TermFamiliarity`
remains its own topic-scoped result and is not imported from another topic. The subject-level inheritance
is the flow from the concept to its terms; it does not create a second subject axis.

#### Scenario: A term inherits its containing topic's level
- **WHEN** a containing topic has a derived `SubjectLevel` and the term-in-topic has no own subject-level
  observation
- **THEN** the term-in-topic uses the containing topic's level
- **AND** the result is marked inherited and carries the topic's confidence, retrievability and conflict

#### Scenario: A lower own floor does not lower an inherited level
- **WHEN** a term-in-topic inherits `fluent` from its topic and then gains its first own eligible
  observation, with a `follows` floor
- **THEN** its derived `SubjectLevel` stays `fluent`, marked inherited
- **AND** the `follows` observation remains readable

#### Scenario: An own floor above the topic raises the term
- **WHEN** a containing topic derives `encountered` and the term-in-topic has an own eligible `follows`
  floor
- **THEN** the term's derived `SubjectLevel` is `follows`
- **AND** the result carries the term's own confidence, retrievability and conflict and is not marked
  inherited

#### Scenario: A tie takes the direct evidence
- **WHEN** the term's own eligible floor equals the containing topic's derived level
- **THEN** the term's own evidence supplies the confidence, retrievability and conflict
- **AND** the result is not marked inherited

#### Scenario: Familiarity observations supply no level
- **WHEN** a term-in-topic's only own observations are term-familiarity observations
- **THEN** its derived `SubjectLevel` is the inherited topic level, or `NO_DATA` when the topic has none

#### Scenario: The calibration gate runs first
- **WHEN** a term-in-topic has own subject-level observations and its topic is uncalibrated
- **THEN** the term's read returns `NO_DATA` with the uncalibrated-topic reason

#### Scenario: Familiarity remains scoped to the topic
- **WHEN** a term has `known` familiarity in one topic and no familiarity observation in another topic
- **THEN** the second topic reports `NO_DATA` for that term's familiarity
- **AND** the containing topic's subject-level inheritance does not import the first topic's familiarity

### Requirement: Term familiarity is a subordinate lookup, not a joint estimate
The estimate contract SHALL answer one question for one target: how well the operator knows the subject
on the requested axis. `TermFamiliarity` SHALL remain a subordinate one-bit lookup on a specific surface
form, consulted only when that word is about to be used. The contract MUST NOT introduce a paired or
joint return that invites a caller to compare a subject level with term familiarity, and term familiarity
MUST NOT become a second axis. The caller uses the subject's level to choose conceptual scaffolding and
the separate word lookup to decide whether to define the label in passing. Thus a fluent subject with an
unmet label skips the basics while defining the word.

The terms flow from subject familiarity: the word and language flow from the concept. One measurement
plus one subordinate lookup represents the founding case without creating a new comparison or scale.

#### Scenario: A fluent subject has an unmet label
- **WHEN** a topic subject reads `fluent` and a lookup for the specific surface form reads `unknown`
- **THEN** the caller skips basic conceptual teaching
- **AND** it defines the word in passing using the separate term-familiarity lookup
- **AND** no paired subject-level and term-familiarity return is required

#### Scenario: Term familiarity is consulted at word use
- **WHEN** a caller is about to use a specific word for a term-in-topic
- **THEN** it may perform the topic-scoped `unknown` or `known` lookup for that surface form
- **AND** the lookup does not invite comparison against the subject level

### Requirement: Only an explicit lowering can demote a subject
The derived `SubjectLevel` MUST NOT fall because a later admissible event carries a lower floor or
because time has passed. A lower demonstrated floor remains readable
without demoting a higher demonstrated floor, and asking what a term meant never writes the subject.
The same holds for a term-in-topic: an own floor below the level it inherits from its topic does not
lower it.
Agents assume the operator is at the same level until he says otherwise. Only an explicit statement from him
lowers a level. The recorder appends `level-lowered` with the operator's stated absolute
`SubjectLevel`, at most `follows`. Fold eligible records in append order. At the lowering's
position, the level becomes the lower of the level in force and the stated ceiling. The level
in force includes a term's inherited level. A ceiling alone supplies no measured floor for a
subject with neither its own level nor an inherited level. Each later lowering acts on the level
then in force. Eligible floors later in log order can raise the level again, while earlier floors
remain in the log and cannot raise it past the lowering. If a tombstone retracts a lowering,
recompute in the same order without it.

A source tombstone may retract invalid evidence, and a revised fold version may change the derived
result when the next read applies the active fold version to the existing log. Those are evidence
retraction and rule revision, not an admissible event that evidences regression.

#### Scenario: A lower floor does not demote a subject
- **WHEN** a later observation carries a lower `SubjectLevel` than an earlier higher floor
- **THEN** the derived level remains the highest compatible demonstrated floor
- **AND** both observations remain readable

#### Scenario: A ceiling alone supplies no floor
- **WHEN** `level-lowered` is recorded for a subject with neither its own level nor an inherited level
- **THEN** the read gains no measured floor from it

#### Scenario: Retrievability changes separately
- **WHEN** an old observation causes retrievability to become low
- **THEN** the derived level remains unchanged
- **AND** retrievability changes without lowering the register

#### Scenario: A confirmed lowering uses its own event
- **WHEN** a caller needs to record that a subject is no longer known
- **THEN** none of the seven other events lowers that level
- **AND** the recorder uses `level-lowered` for the operator's confirmed lowering

#### Scenario: Only the operator's explicit statement lowers a level
- **WHEN** a subject's last evidence is old and the operator has said nothing about it since
- **THEN** the derived level is unchanged
- **AND** the level falls only after the operator explicitly says to lower it, recorded as `level-lowered`

#### Scenario: A tombstone retracts support rather than evidencing regression
- **WHEN** a source tombstone removes the only evidence for a previously derived floor
- **THEN** the fold removes that source's evidence while leaving its records readable
- **AND** the result is not described as a regression event

### Requirement: Absence is a distinct state
The estimate type MUST represent "no eligible observations for this subject, and no level inherited
from a containing topic" as a `NO_DATA` state distinguishable by type from every measured
`SubjectLevel`, including `new`. `NO_DATA` is not a rung: it means the store has not observed the
subject, which is different from a confirmed observation that demonstrates `new`. An inherited level is
neither: it is marked inherited, so a consumer can tell it apart from the term's own measured level and
from `NO_DATA`. Silence MUST NOT be read as ignorance.

`NO_DATA` carries the first reason that applies, in this order: `inactive-term-in-topic` (the term is not
an active member of the topic, including one tombstoned after it was observed), `uncalibrated-topic`,
`exit-observation-missing`, and, for a familiarity lookup only, `no-eligible-evidence`. A topic or term
id that identity does not hold, an invalid read time, and an axis other than `follow` are errors, not
`NO_DATA`.

#### Scenario: A tombstoned term-in-topic
- **WHEN** a consumer reads a term-in-topic that identity tombstoned after it was observed
- **THEN** the result is `NO_DATA` with reason `inactive-term-in-topic`
- **AND** its observations remain in the log

#### Scenario: Unmeasured subject
- **WHEN** a consumer reads a subject with no eligible observations and no inherited level
- **THEN** the result is `NO_DATA` and carries no level

#### Scenario: Measured low level
- **WHEN** a consumer reads a subject whose own eligible observations demonstrate `new` and that
  inherits no higher level
- **THEN** the result carries `new`, is not marked inherited, and is not `NO_DATA`

#### Scenario: Inherited new is not measured new
- **WHEN** a term-in-topic has no own eligible subject-level observation and its topic derives `new`
- **THEN** the result carries `new` marked inherited
- **AND** it is distinguishable both from a term whose own observations demonstrate `new` and from
  `NO_DATA`
