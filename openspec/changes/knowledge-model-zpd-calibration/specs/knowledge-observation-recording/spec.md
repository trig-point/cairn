## ADDED Requirements

### Requirement: Observations use a separate append-only log
The observation log SHALL be separate from the identity store's log. It SHALL expose load and append
behind its store interface, with its own closed event grammar and fold. The grammar SHALL contain
`observation-appended` and `source-tombstoned` events only. Identity parsing and identity reads MUST
NOT parse or skip observation events.

A recorded observation MUST NOT be edited or deleted. A belief that has changed is expressed by
appending a later observation.

Keeping the logs separate means observation corruption cannot block identity reads, and the closed
identity parser does not have to understand observation events.

#### Scenario: Observation data cannot block identity reads
- **WHEN** the observation log contains malformed or unknown observation data
- **THEN** an identity load reads only the identity log and is not blocked by that observation data

#### Scenario: Correcting an earlier reading
- **WHEN** a later demonstration contradicts an earlier observation on the same subject
- **THEN** a new observation is appended carrying the later date
- **AND** the earlier observation remains in the log unchanged and readable

#### Scenario: Attempted mutation
- **WHEN** a caller attempts to modify or remove an existing observation record
- **THEN** the operation is rejected with an error naming the append-only constraint

### Requirement: Observable event labels are closed claims
Every observation MUST name one value from the closed `ObservableEvent` set: the operator answered a question,
the operator corrected the assistant or another model, the operator asked what a term meant, the operator authored the artifact
under discussion, the operator attested his own level, the operator applied the subject in unprompted reasoning, the operator
elaborated after a prompt, or the operator explicitly lowered his level. The assistant's own assessment that the operator displayed competence is NOT an
admissible event.

The event identifiers SHALL remain claims about observable acts, not stored judgments. The attestation
event is `attested`; it records the operator stating his own level in a confirmed conversation, uses the
`self-report` source kind, and exits calibration only when it attests the topic itself and that topic is still uncalibrated. Whichever
comes first, a topic-level attestation or the first confirmed placement floor, is the topic's one calibration
exit. The unprompted reasoning event is
`unprompted-reasoning`; it records the operator applying a concept to produce a design, inference, explanation,
or tradeoff during a task whose primary purpose is not testing his knowledge of that concept. Agreement,
paraphrase, a requested definition, a quiz answer, and a bare claim to know the concept do not qualify.
A correction qualifies as unprompted reasoning only when it carries that generative application, not
merely because it contradicts the assistant. The prompted elaboration event is
`prompted-elaboration`; it records a generative answer after a prompt and is written by the quiz writer
or the live observer. The `level-lowered` event records the operator's confirmed request to lower an
existing topic or term-in-topic. Its source MUST be `self-report` and it never exits calibration.

The event label records what the writer claims occurred. It does not verify that the named event
occurred, so consumers MUST read it as a claim rather than as proof of provenance. The
`observedLevel` field records the demonstrated floor, the term familiarity, or the stated ceiling for `level-lowered`.
Neither field is proof of provenance or of current knowledge.

The observation parser and `append` path MUST reject an unknown event value and the named
`assistant-judgment` kind at runtime, not only through the TypeScript union. The log is data and the
union is erased at runtime.

#### Scenario: The operator catches a model being wrong
- **WHEN** the operator corrects an incorrect claim about a subject and confirms the proposed observation
- **THEN** an observation is appended for that subject with the correction event and its demonstrated
  floor

#### Scenario: The operator asks what a term means
- **WHEN** the operator asks the meaning of a term while a topic is under discussion and confirms the proposed
  observation
- **THEN** an observation is appended for that term in that topic with `unknown` term familiarity
- **AND** no observation is appended against the topic itself

#### Scenario: The operator attests his own level
- **WHEN** the operator states his level for a topic in a conversation and confirms the proposed observation
- **THEN** an observation is appended with the `attested` event and `self-report` source kind
- **AND** a topic-level attestation exits calibration when its topic is still uncalibrated

#### Scenario: The operator applies a concept without being tested
- **WHEN** the operator applies a concept to produce a design, inference, explanation, or tradeoff during a task
  whose primary purpose is not testing his knowledge of that concept
- **THEN** the live observer may propose an `unprompted-reasoning` observation
- **AND** agreement, paraphrase, a requested definition, a quiz answer, and a bare claim to know the
  concept are not recorded as that event

#### Scenario: A generative quiz answer is recorded distinctly
- **WHEN** a quiz asks the operator to produce an explanation, design, inference, or tradeoff and he gives a
  generative answer
- **THEN** the quiz writer or live observer records `prompted-elaboration`
- **AND** a recognition item continues to use the ordinary answered-question event

#### Scenario: An event outside the closed vocabulary
- **WHEN** an observation is parsed or appended with an event outside the closed event set
- **THEN** the write is rejected at runtime

#### Scenario: Assistant judgment is not an event
- **WHEN** an observation is parsed or appended with the `assistant-judgment` event
- **THEN** the write is rejected by name

#### Scenario: An event label is read as a claim
- **WHEN** a consumer reads an observation carrying a closed event label
- **THEN** it reads that label as the writer's claim and its configured reliability, not as independently
  verified provenance

### Requirement: Live observations require the operator's confirmation
A live observation has the operator's confirmation as a documented precondition of the live write path. The
live surface SHALL show the proposed observation to the operator in a distinct confirmation interaction and
call the observation store only after the operator accepts it. An unconfirmed live observation MUST NOT be
written by that enforcing caller.

The observation store receives no fact from which it can know that the operator saw and accepted a proposal,
so confirmation is not a store invariant. The store documents the precondition; the live surface
enforces it.

The assistant proposes and the operator confirms. Neither party is individually authoritative about what the operator
knows, and requiring both to agree is sufficient for this single-user learning tool. This requirement
binds the live path only; importer and authored-artifact sources are outside its scope.

#### Scenario: The operator confirms a live observation
- **WHEN** the live path shows the operator a proposed observation and he accepts it
- **THEN** the live surface calls the observation store and the observation is appended

#### Scenario: The operator does not confirm a live observation
- **WHEN** the operator declines or does not accept the proposed observation
- **THEN** the live surface does not call the observation store and no live observation is appended

### Requirement: Every observation declares its axis
An observation MUST declare which axis it measures: `follow` or `apply`. The field is mandatory from
the first record written, even though V1 populates only `follow`.

Making the axis explicit prevents an observation written before `apply` exists from being silently
treated as `follow`, and lets a later axis be added without rewriting earlier records.

#### Scenario: Axis omitted
- **WHEN** a record is submitted with no axis
- **THEN** the write is rejected, and the axis is not defaulted

### Requirement: Every observation carries its claimable and stamped fields
A record MUST carry the subject (a topic id, or a term-in-topic pair), the axis, an `observedLevel`
field using the closed type appropriate to the observation, the observable event, a free-text evidence
statement, a source kind from the closed set, the date, a minted `SourceId`, a reliability weight, and
a `calibrationEra` flag. It MUST also carry a required `context` with a `kind` and a `reference`. A
record missing any of these MUST be rejected at write time. The level field remains present on every
observation. For a subject-level observation it records a `SubjectLevel` floor or, for `level-lowered`, a ceiling; for a term-familiarity
observation it records a `TermFamiliarity` value.

The context reference MUST name something with an identity of its own, independent of the observation:
a conversation session, pull request, tracker issue, meeting, document, or calibration run. The `kind`
MUST be one of the closed set `conversation-session`, `pull-request`, `tracker-issue`, `meeting`,
`document` and `calibration-run`, and the `reference` MUST be a non-empty string with no leading or trailing whitespace. A context is
identified by the pair of `kind` and `reference`, and a reference is scoped to its issuer: a session
id within its tool, a pull request within its repository, an issue within its tracker, so a reference carries its issuer, such as a repository with a pull
request number. An opaque
value minted by the writer at will is not an acceptable reference, because that lets the writer decide
what counts as a distinct context and moves the self-assessment problem down one level. A conversation
is a valid context without a ticket or pull request: its session identifies the context, two turns in
one session share one context, and two separate sessions are two contexts. This is required now because
the merged claim shape has exactly seven claim fields and no field identifies where an observation
happened. The CAI-1171 surface is not built and the log is empty, so adding this required field costs
this spec revision and nothing else. Requiring an external anchor would make much of the operator's
most valuable generative conversation evidence unrecordable.

The store validates the context's shape. It cannot see where a reference came from, so a reference's
independent identity is a precondition every writer MUST guarantee before it appends. A stored record
without `context` is corrupt: loading it MUST fail loudly, and no compatibility layer reads the
earlier shape.

#### Scenario: Missing field
- **WHEN** a record is submitted with any required field absent
- **THEN** the write is rejected and no record is appended

#### Scenario: Context is required
- **WHEN** a record is submitted without its `context`, `kind`, or `reference`
- **THEN** the write is rejected and no record is appended

#### Scenario: A blank or padded reference
- **WHEN** a record's context reference is empty, only whitespace, or has leading or trailing
  whitespace
- **THEN** the write is rejected and no record is appended

#### Scenario: A context reference has independent identity
- **WHEN** a writer has no independent context to cite and could only mint a reference for the
  observation itself
- **THEN** the writer does not append the observation
- **AND** the store, which checks only the shape of `context`, is not relied on to catch it

#### Scenario: A stored record from before context
- **WHEN** the store loads a record that has no `context`
- **THEN** the load fails with a corruption error, and the record is not read under the earlier shape

#### Scenario: Conversation turns share a context
- **WHEN** two observations are made in one conversation session and two more are made in separate
  conversation sessions
- **THEN** the first two observations carry the same conversation context reference
- **AND** the observations from the separate sessions carry distinct context references

### Requirement: Observed levels and term familiarity use closed types
`SubjectLevel` SHALL be a closed four-rung union on the `follow` axis, defined in one scale module:

| value | meaning |
|---|---|
| `new` | never encountered |
| `encountered` | met it, has not landed |
| `follows` | can follow an explanation using the field's normal vocabulary |
| `fluent` | works in it; skip the basics |

`TermFamiliarity` SHALL be a separate closed type with exactly `unknown` and `known`. It MUST NOT be
represented as a `SubjectLevel`, and a subject level MUST NOT be used as term familiarity. Every
writer and every reader MUST use these closed types rather than a bare string or number that creates a
second scale at a call site. An observation's value is a demonstrated floor, a term-familiarity claim, or a stated level ceiling;
it is not the subject's current estimate.

#### Scenario: A writer uses an undefined level
- **WHEN** a writer submits an `observedLevel` outside the closed type defined for that observation
- **THEN** the write is rejected rather than creating a second scale

#### Scenario: Writers and readers use one level scale
- **WHEN** a writer records an `observedLevel` and a reader consumes it
- **THEN** both use the closed type from the one scale module

#### Scenario: Term familiarity is not a subject level
- **WHEN** a term-familiarity observation is recorded or read
- **THEN** its `observedLevel` uses `TermFamiliarity` with `unknown` or `known`
- **AND** it is not coerced to `new`, `encountered`, `follows`, or `fluent`

#### Scenario: Evidence states a floor
- **WHEN** a confirmed subject-level event other than `level-lowered` is recorded with an `observedLevel`
- **THEN** that field records the floor the event demonstrates
- **AND** it is not read as the subject's current state

### Requirement: Event kind caps the observation value
On the `follow` axis, the observable event limits what its observation may claim. A lowering states an absolute
`SubjectLevel` through `follows` and acts as a ceiling at its position in the log.

| event | maximum observation value |
|---|---|
| The operator asked what a term meant | `unknown` term familiarity for that term only; no subject floor |
| The operator answered a question | `encountered` |
| The operator corrected the assistant or another model | `follows` |
| The operator authored the artifact under discussion | `fluent` when the observation is not calibration-era |
| The operator attested his own level | `fluent`; a topic-level attestation exits calibration when the topic is still uncalibrated |
| The operator explicitly lowered his level | Absolute stated ceiling through `follows` |
| The operator applied the subject in unprompted reasoning | `follows` for one observation |
| The operator elaborated after a prompt | `follows` |

The cap is applied to each observation. Repeated events do not raise an observation's cap, and a
reliability weight does not turn into a level threshold or accumulator. A calibration-era observation
MUST NOT carry `fluent`, even when its event is authorship or attestation. A pair of eligible
`unprompted-reasoning` observations may derive `fluent` only under the cross-context rule in the
knowledge-estimate derivation contract; that derived result does not change either observation's
individual ceiling.

The prompted elaboration event is necessary to represent the operator's settled quiz decision. A quiz
answer recorded only as the answered-question event is capped at `encountered` forever. Recognition
items therefore use the ordinary answer event, while generative items use prompted elaboration and may
demonstrate `follows`.

#### Scenario: An answer has an encountered ceiling
- **WHEN** the operator answers a question and confirms the proposed observation
- **THEN** the subject observation is no higher than `encountered`

#### Scenario: A correction has a follows ceiling
- **WHEN** the operator corrects the assistant or another model and confirms the proposed observation
- **THEN** the subject observation is no higher than `follows`
- **AND** the correction does not claim `fluent`

#### Scenario: Authorship can demonstrate the fluent floor
- **WHEN** the operator authors the artifact under discussion and the observation is not calibration-era
- **THEN** the subject observation may carry the `fluent` floor

#### Scenario: Calibration-era authorship cannot mint fluent
- **WHEN** an authored-artifact observation carries `calibrationEra: true`
- **THEN** it is rejected if it claims `fluent`

#### Scenario: One unprompted reasoning event stops at follows
- **WHEN** one eligible `unprompted-reasoning` observation applies a subject during a non-testing task
- **THEN** that observation is no higher than `follows`
- **AND** one observation cannot claim `fluent` by itself

#### Scenario: Prompted elaboration demonstrates follows
- **WHEN** a generative quiz item or live prompt produces a confirmed elaboration
- **THEN** the observation may carry `follows`
- **AND** it cannot carry `fluent`

#### Scenario: Attestation can demonstrate fluent
- **WHEN** the operator confirms an attestation that states the `fluent` floor and its topic is calibrated before
  the observation is appended
- **THEN** the attestation may carry `fluent`

### Requirement: Subjects are validated against loaded identity state
The write path SHALL validate every serialized subject against loaded identity state before appending
an observation. A topic subject MUST exist, and a term subject MUST name an existing active
term-in-topic pair. Branded types do not replace this check because they are erased at runtime and do
not prove that the subject exists.

#### Scenario: An observation names an absent subject
- **WHEN** a record names a topic or term-in-topic pair absent from loaded identity state
- **THEN** the write is rejected and no observation is appended

#### Scenario: An observation names a loaded subject
- **WHEN** a record names a subject present and active in loaded identity state
- **THEN** subject validation succeeds and the remaining write validation runs

### Requirement: Append accepts claimable fields and stamps derived fields
`append` SHALL accept a set of observation claims with claimable fields only: subject, axis,
`observedLevel`, observable event, evidence, source kind, date, and context. A source instance is the
set of claims passed to one append call. The write path SHALL mint exactly one `SourceId` for that call
and stamp it on every observation in the set. A single-observation append is the one-element case of
the same operation. The write path SHALL also stamp the reliability rank from the defined table and
the `calibrationEra` value determined from the topic's calibration control. It MUST NOT accept a
complete `Observation` record or caller-supplied values for the `SourceId`, reliability weight, or
`calibrationEra` fields.

The store SHALL expose a distinct tombstone operation that names an existing `SourceId` and why it is
retracted. Observation append input accepts observation claim fields only and cannot express a
tombstone. The ban on a caller-supplied `SourceId` applies to an observation's stamped source, not to
the existing `SourceId` named by a tombstone operation.

This boundary makes the reliability and calibration policies properties of the write path rather than
conventions that each caller may follow differently.

#### Scenario: A caller submits claimable fields
- **WHEN** a caller appends a set of claims with only the claimable fields
- **THEN** the write path mints exactly one `SourceId` for that call
- **AND** every observation in the set carries that `SourceId`, the table-derived reliability rank, and
  the calibration-era value determined by topic control

#### Scenario: A single observation uses the batch append
- **WHEN** a caller appends one observation claim
- **THEN** the write path handles it as the one-element case of the same append operation
- **AND** it mints exactly one `SourceId` for that call

#### Scenario: A caller submits derived fields
- **WHEN** a caller tries to supply a complete record or choose its `SourceId`, reliability weight, or
  calibration-era value
- **THEN** the append API rejects the supplied field with a distinct error naming that field

#### Scenario: A caller tombstones an existing source
- **WHEN** a caller retracts an existing source by its `SourceId`
- **THEN** it uses the distinct tombstone operation
- **AND** the observation append input remains limited to observation claim fields

### Requirement: Reliability is stamped from one total table
`SourceKind` SHALL be a closed union naming where a record came from: `live`, `authored-artifact`,
`self-report`, and `mined`. `ObservableEvent` SHALL be a separate closed union naming what happened:
the operator answered a question, the operator corrected the assistant or another model, the operator asked what a term meant,
the operator authored the artifact under discussion, the operator attested his own level, the operator applied the subject in
unprompted reasoning, the operator elaborated after a prompt, or the operator explicitly lowered his level.

The write path SHALL derive and stamp `reliabilityWeight` from one exhaustiveness-checked table keyed
by the full cross product of `(SourceKind, ObservableEvent)`. The table SHALL be total over that cross
product of 32 cells and SHALL contain exactly nine supported pairs and 23 `unsupported` pairs.
A hand-written totality test SHALL enumerate and verify all 32 entries independently of the table. The support
matrix SHALL keep three questions separate: whether the source/event pair is grammatical, whether a
named producer can write it today, and what ceiling the event has. A pair can be grammatical while
unsupported because it has no producer today; a ceiling does not imply either grammar or a producer.

| SourceKind | ObservableEvent | Grammatical pair | Producer today | Ceiling | Table entry | Reason when unsupported |
| --- | --- | --- | --- | --- | --- | --- |
| `live` | `answered-question` | yes | live observer or quiz writer | `encountered` | `live` position | |
| `live` | `corrected-model` | yes | live observer | `follows` | `live` position | |
| `live` | `asked-term-meaning` | yes | live observer | `unknown` term familiarity only; no subject floor | `live` position | |
| `live` | `authored-artifact` | yes | live observer | `fluent` when not calibration-era | `live` position | |
| `live` | `attested` | yes | none for this pair; attestation uses `self-report` | `fluent`; topic-level attestation exits calibration if the topic is still uncalibrated | `unsupported` | No live-source producer is defined for an attestation. |
| `live` | `unprompted-reasoning` | yes | live observer | `follows` for one observation | `live` position | |
| `live` | `prompted-elaboration` | yes | quiz writer or live observer | `follows` | `live` position | |
| `live` | `level-lowered` | no | none | stated ceiling through `follows` | `unsupported` | Only a confirmed self-report can lower a level. |
| `authored-artifact` | `answered-question` | no | none | `encountered` | `unsupported` | An artifact cannot answer a question. |
| `authored-artifact` | `corrected-model` | no | none | `follows` | `unsupported` | An artifact cannot correct a model. |
| `authored-artifact` | `asked-term-meaning` | no | none | `unknown` term familiarity only; no subject floor | `unsupported` | An artifact cannot ask what a term means. |
| `authored-artifact` | `authored-artifact` | yes | none until a later task names one; the importer (CAI-1162) was cancelled on Dec 20 | `fluent` when not calibration-era | `authored-artifact` position | |
| `authored-artifact` | `attested` | no | none | `fluent`; topic-level attestation exits calibration if the topic is still uncalibrated | `unsupported` | An artifact cannot attest a level. |
| `authored-artifact` | `unprompted-reasoning` | no | none | `follows` for one observation | `unsupported` | An artifact cannot perform the operator's reasoning act. |
| `authored-artifact` | `prompted-elaboration` | no | none | `follows` | `unsupported` | An artifact cannot provide the operator's prompted elaboration. |
| `authored-artifact` | `level-lowered` | no | none | stated ceiling through `follows` | `unsupported` | An artifact cannot state the operator's request to lower a level. |
| `self-report` | `answered-question` | yes | none for this event | `encountered` | `unsupported` | No V1 writer or event path is defined for this self-report pair. |
| `self-report` | `corrected-model` | yes | none for this event | `follows` | `unsupported` | No V1 writer or event path is defined for this self-report pair. |
| `self-report` | `asked-term-meaning` | yes | none for this event | `unknown` term familiarity only; no subject floor | `unsupported` | No V1 writer or event path is defined for this self-report pair. |
| `self-report` | `authored-artifact` | yes | none for this event | `fluent` when not calibration-era | `unsupported` | No V1 writer or event path is defined for this self-report pair. |
| `self-report` | `attested` | yes | operator attestation in a confirmed conversation | `fluent`; topic-level attestation exits calibration if the topic is still uncalibrated | `self-report` position | |
| `self-report` | `unprompted-reasoning` | yes | none for this event | `follows` for one observation | `unsupported` | No V1 writer or event path is defined for this self-report pair. |
| `self-report` | `prompted-elaboration` | yes | none for this event | `follows` | `unsupported` | No V1 writer or event path is defined for this self-report pair. |
| `self-report` | `level-lowered` | yes | confirmed statement through the recorder | stated ceiling through `follows` | `self-report` position |  |
| `mined` | `answered-question` | yes | none in V1 | `encountered` | `unsupported` | `mined` has no V1 writer or event path. |
| `mined` | `corrected-model` | yes | none in V1 | `follows` | `unsupported` | `mined` has no V1 writer or event path. |
| `mined` | `asked-term-meaning` | yes | none in V1 | `unknown` term familiarity only; no subject floor | `unsupported` | `mined` has no V1 writer or event path. |
| `mined` | `authored-artifact` | yes | none in V1 | `fluent` when not calibration-era | `unsupported` | `mined` has no V1 writer or event path. |
| `mined` | `attested` | yes | none in V1 | `fluent`; topic-level attestation exits calibration if the topic is still uncalibrated | `unsupported` | `mined` has no V1 writer or event path. |
| `mined` | `unprompted-reasoning` | yes | none in V1 | `follows` for one observation | `unsupported` | `mined` has no V1 writer or event path. |
| `mined` | `prompted-elaboration` | yes | none in V1 | `follows` | `unsupported` | `mined` has no V1 writer or event path. |
| `mined` | `level-lowered` | no | none | stated ceiling through `follows` | `unsupported` | Mined evidence cannot lower a level. |

The `authored-artifact`/`authored-artifact` pair remains grammatical and retains its `fluent` ceiling
and source rank. It has no writer: the importer (CAI-1162) was cancelled on Dec 20 by operator
decision, and the pair stays defined until a later task names a writer. The recorder writes the two
supported `self-report` pairs, `attested` and `level-lowered`. The `mined` source has no writer.
This distinction prevents a reliability rank
from implying that a pair is live or supported.

For every supported pair, `reliabilityWeight` is the source kind's position in one closed source
ordering: `live` > `authored-artifact` > `self-report` > `mined`. This is a source-reliability
ordering, not a calibrated likelihood ratio for level promotion. Grammar and producer status decide
whether a pair is supported, never its rank. `self-report` and `mined` retain their positions while
`mined` has no supported pair and `self-report` supports `attested` and `level-lowered` in V1. That is deliberate
and forward-compatible; adding a supported pair later belongs in this table. The only operation
defined on the rank is comparison with another rank in the same ordering. It MUST NOT be accumulated
or compared with a threshold to promote a level. A caller MUST NOT provide a reliability weight to
`append`.

The append operation MUST reject an empty claim set with a distinct empty-batch error. It MUST NOT
accept an empty batch as a no-op or mint an unused `SourceId`, because an unused minted id is a source
that no observation belongs to and a tombstone could name it.

The contract does not provide a validated conversion from a correction to equivalent answered-question
evidence, because error detection is task-specific.

#### Scenario: A live pair receives its source rank
- **WHEN** a caller appends a claim with `SourceKind: live` and the event the operator answered a question
- **THEN** the write stamps the `live` source-kind position as `reliabilityWeight`

#### Scenario: An authored-artifact pair receives its source rank
- **WHEN** a caller appends a claim with `SourceKind: authored-artifact` and the event the operator authored
  the artifact under discussion
- **THEN** the write stamps the `authored-artifact` source-kind position as `reliabilityWeight`

#### Scenario: An unsupported pair is submitted
- **WHEN** a caller submits a source kind and event pair whose table entry is `unsupported`
- **THEN** the write fails with an unsupported-combination error

#### Scenario: An event makes a pair unsupported
- **WHEN** a caller submits `SourceKind: authored-artifact` with the event the operator answered a question
- **THEN** the write fails with an unsupported-combination error

#### Scenario: Ranks compare across source kinds
- **WHEN** a consumer compares observations from supported `live` and `authored-artifact` pairs
- **THEN** the `live` rank outranks the `authored-artifact` rank according to the source ordering

#### Scenario: An empty append batch is rejected
- **WHEN** a caller appends an empty claim set
- **THEN** the write fails with a distinct empty-batch error
- **AND** no `SourceId` is minted

#### Scenario: A caller supplies a weight
- **WHEN** a caller supplies `reliabilityWeight`
- **THEN** the append rejects it with a distinct error naming `reliabilityWeight`

### Requirement: Per-topic calibration is stored forward-only control state
Each topic SHALL have stored calibration control with one forward transition from `uncalibrated` to
`calibrated`. This control state is not derived from the observation log and lives outside both the
identity event grammar and the observation event grammar. The identity grammar MUST NOT gain an
identity event for calibration.

The write path MUST read this control to stamp the calibration era and to perform the exit. The read
path MUST read the same control to gate an uncalibrated topic. The stored calibration exit is a fact
established by a topic-level attestation or a demonstrated quiz floor, with no rule behind it to revise. Quiz
completion alone is not an exit, and an ordinary answered question outside placement does not exit
calibration. No producer SHALL write an `attested` observation or a placement answer before the
calibration control exists, because without it the exit cannot fire before the append.

The transition MUST fire before the exit observation is appended. Therefore the exit observation is
stamped post-calibration and can carry the `fluent` floor when its event ceiling and demonstrated floor
allow it. Once the topic is calibrated, control MUST NOT move back to `uncalibrated` or perform a second
exit.

Because the transition is forward-only, records stamped calibration-era keep that stamp and their cap
forever. A later calibration MUST NOT unsuppress earlier evidence or reinterpret its stamp.

`CalibrationStore` SHALL load and append the records in `calibration.jsonl`. Each line is a
`topic-calibrated` event with `topicId`, `exit` (`attested` or `placement-floor`), and `at`, a UTC
timestamp in `YYYY-MM-DDTHH:mm:ss.sssZ` format. Load returns a map from topic id to `{exit, at}`.
An absent topic entry means uncalibrated. Both load and append MUST reject a second transition for
the same topic and a transition for a topic absent from identity state. The store MUST enforce the
encoded byte limit per line and report a malformed or torn line as `knowledge-log-corrupt`.
A transition without an exit observation is valid. Loading control requires no observation read.

Observation append MUST derive each record's era from loaded control for its topic, after any exit
transition. Claim parsing checks the shape and event ceilings independent of era. Append also
enforces the calibration-era cap once it has derived the era. If control still shows the topic as
uncalibrated, append refuses `attested` with `attestation-topic-uncalibrated` and `level-lowered`
with `lowering-topic-uncalibrated`. The recorder refuses a term-in-topic attestation on an
uncalibrated topic with `attestation-topic-uncalibrated`, since only an attestation of the topic
itself can cause the exit.

#### Scenario: A topic starts with uncalibrated control
- **WHEN** the calibration control for a topic has not made its one forward transition
- **THEN** the topic is `uncalibrated` for both observation writes and estimate reads

#### Scenario: The exit transition precedes its observation
- **WHEN** a confirmed topic-level attestation establishes the calibration exit for an uncalibrated topic
- **THEN** the control transitions to `calibrated` before the attestation is appended
- **AND** the attestation carries `calibrationEra: false` and may carry `fluent`

#### Scenario: Calibration does not rescue old evidence
- **WHEN** an observation was written with `calibrationEra: true` and the topic later becomes calibrated
- **THEN** the observation keeps its calibration-era stamp and event cap
- **AND** the later state does not make that observation eligible to mint `fluent`

### Requirement: V1 observations are marked relative to calibration
The write path SHALL mark each V1 observation according to the topic's calibration control. An
observation written before the one-way exit carries `calibrationEra: true`; the exit observation and
observations written afterward carry `calibrationEra: false`. The flag records when a record was written
relative to calibration, which is a property of the write path and not of the call site. Later
consumers MUST be able to exclude calibration-era observations. Calibration-era evidence MUST NOT mint
the `fluent` floor, so early sparse data cannot assert the strongest register while the fold rule is
still being calibrated.

Sparse, self-written, importer-seeded early data is anchoring debt. A wrong prior is worse than
`NO_DATA`, because `NO_DATA` still admits a guess while a wrong prior looks like knowledge.

#### Scenario: V1 stamps the calibration flag
- **WHEN** V1 appends an ordinary observation with only claimable fields while its topic is uncalibrated
- **THEN** the stored record carries `calibrationEra: true`
- **AND** a calibration-era record cannot carry `fluent`

#### Scenario: V1 stamps post-calibration evidence
- **WHEN** V1 appends an observation after its topic has made the calibration transition
- **THEN** the stored record carries `calibrationEra: false`
- **AND** its eligibility is not suppressed merely because it was written by V1

#### Scenario: A caller supplies the calibration flag
- **WHEN** a caller supplies `calibrationEra`
- **THEN** the append rejects it with a distinct error naming `calibrationEra`

#### Scenario: A later consumer excludes early data
- **WHEN** a consumer requests estimates excluding calibration-era observations
- **THEN** subjects whose only evidence is calibration-era, and that inherit no level from a containing
  topic, read as `NO_DATA`
- **AND** a term-in-topic that inherits a level reads it marked inherited, distinct from both a
  measured `new` and `NO_DATA`

### Requirement: Retraction is expressed as a source tombstone
Every observation MUST carry a minted `SourceId`. The write path SHALL stamp the `SourceId` for the
source instance on each observation from that source. A `source-tombstoned` event MUST name the
`SourceId` and why it is retracted. The derivation MUST honour the tombstone by retracting every
observation with that `SourceId` while leaving those observations readable.

A tombstone MUST NOT name a level, subject, or selected observation ids. It retracts a whole source,
never a chosen subset. CAI-1160 owns the derivation of the resulting estimate.

Loaded observation state SHALL retain `observations` and `tombstones` separately. Loading and folding
MUST NOT discard, destructively filter, or rewrite observations when applying a source tombstone.
Consumers exclude tombstoned sources from estimates by consulting `tombstones` while observations
remain readable.

#### Scenario: Retracting a mining pass
- **WHEN** every observation derived from one source must be disregarded
- **THEN** a `source-tombstoned` event naming that source's `SourceId` is appended
- **AND** the derivation stops counting those observations while they remain readable

#### Scenario: Retracting one imported source
- **WHEN** an import produces several observations from one source
- **THEN** one append call stamps one source id on those observations
- **AND** one tombstone can retract the import as a unit

#### Scenario: Loading retains tombstoned observations
- **WHEN** loaded observation state contains observations and a source tombstone
- **THEN** it retains the `observations` and `tombstones` separately
- **AND** derivation excludes observations whose `SourceId` is tombstoned while reads can still return
  those observations

#### Scenario: Selective retraction refused
- **WHEN** a tombstone names a level, subject, or selected observation ids from one source
- **THEN** it is rejected

### Requirement: Observations persist against later-tombstoned subjects
An observation that passed subject validation MUST remain in the observation log if identity later
tombstones its term-in-topic subject. The observation remains immutable and readable; CAI-1160's
derivation owns and documents how such records are treated.

Keeping a validated historical record readable preserves the evidence trail even when identity no
longer presents that subject as active.

#### Scenario: Identity tombstones an observed term-in-topic
- **WHEN** a term-in-topic with existing observations is later tombstoned in identity
- **THEN** the historical observations remain readable with that subject reference
- **AND** CAI-1160's derivation applies its documented treatment

### Requirement: V1 accepts quadratic fold-at-load cost
V1 SHALL fold the observation log at load and accept that appending record N re-reads and re-folds the
previous N-1 records. The observation log is the high-volume log, but this cost is acceptable for
years at single-user volume. This is a stated V1 tradeoff, not a reason to add a cache.

#### Scenario: Appending a later observation
- **WHEN** the Nth observation is appended
- **THEN** the V1 path may re-read and re-fold the previous N-1 records as part of its load and append
  work

### Requirement: The knowledge log lives in the host's corpus folder
The host SHALL keep the knowledge log in three JSON-lines files relative to its corpus folder:
`_knowledge/identity.jsonl`, `_knowledge/calibration.jsonl`, and `_knowledge/observations.jsonl`.
A fourth file beside them, `_knowledge/reads.jsonl`, counts reads and is not part of the log.
These files are store data outside the AIDB document collection. The folder is host-only and
MUST be excluded from member snapshots. Corpus backup covers the folder and uninstall leaves it
in place. The host SHALL reserve the folder case-insensitively, exclude it from document
listing, reads, indexing and search, and refuse generic corpus writes there. Only the host recorder
may write the three log files, and only the host's knowledge read may append to the count file,
one line per read and none while no log exists. The recorder creates the folder on demand after host and destination authorization,
and refuses symlink paths.

Agents SHALL read the log through a dedicated host read tool, forwarded by members over the Cairn
connection. Task 3.1 registers that tool in `CORPUS_MCP_TOOL_NAMES` and `CORPUS_READ_TOOL_NAMES`.
Existing document tools have no access to the log.

#### Scenario: Search excludes the knowledge log
- **WHEN** the host has recorded a statement and a member uses `aidb_search`
- **THEN** search returns ordinary matching documents and excludes entries under `_knowledge/`

### Requirement: The host recorder writes one confirmed statement
The host SHALL use one recorder over the identity, calibration and observation stores, an injected
id generator and a clock. The corpus publisher exposes it through `knowledge_record` as a live
write that bypasses Inbox staging. Members forward calls to the host and have no local write fallback.

For a statement, the tool accepts a subject, `attested` or `level-lowered`, the stated level, the operator's words
as `evidence`, and a `conversation-session` context with an independently issued reference of
the form `<harness>:<session id>` using a closed set of harness identifiers. Topic creation can
include optional nullable `corpus_slug` and `surface_forms`. The host stamps the `follow` axis,
`self-report` source and UTC date. Quiz answers have a requirement of their own below. The tool accepts only operator-confirmed statements and
describes the confirmation and reference preconditions. The internal placement exit uses the same
recorder with `placementFloor: true` and a `calibration-run` context. It records the confirmed quiz
answer with source `live`. The recorder MUST refuse a placement floor outside that context or a
topic-level `answered-question` or `prompted-elaboration` in that context without
`placementFloor: true`, leaving all three logs unchanged. A recognition answer that demonstrates
`new` records `answered-question` with a measured `new` floor and exits calibration. Ordinary
answers outside placement do not exit calibration. The producer for `known` term familiarity
remains open until task 2.5.

The recorder SHALL acquire the corpus write lock once under the fixed resource name `_knowledge/`
before loading any of the three logs and hold it through validation and all appends. The stores
rely on the recorder for exclusion. If lock acquisition returns `BUSY`, return
`knowledge-recorder-busy` with “Nothing was written” and allow re-submission under a new
`operation_id`. If acquisition returns `UNAVAILABLE`, return `knowledge-recorder-unavailable`
with “Nothing was written”. Record lock release failures in the audit log.

Under the lock, the recorder SHALL resolve identity from the logs using `resolveSurfaceForm`, keeping
only candidates of the kind it is looking for, by topic id, verified corpus slug or normalized name
unique among topics (display names and aliases). It reuses the single match. A name more than one
topic holds is refused as `ambiguous-topic`, even when the id or slug picks one of them, and a topic
id, slug and name that name different topics are refused as `conflicting-topic-identity`. A term
never blocks a topic. A name only a term holds is an unmatched name: beside a known topic id or slug
the statement records against that topic, and with no such match, including an unknown slug, creating
the topic needs confirmation, which is allowed. When such a name is refused as an unconfirmed new
topic or an unknown topic, the message says that it is a term and in which topics, counting active
term-in-topic pairs only. The operator's one confirmation of the statement also covers whether the
subject is a topic or a term, and for a term which topic; no wire field carries it.
Terms resolve by written form within the topic. The recorder may mint ids for an unknown subject
when the statement requires it and the operator explicitly confirms any new topic. A lowering may
only use existing identity. Before the first append, validate the exact planned records against
the identity and control state those appends would create. Check each line's encoded byte
limit and validate the observation using the era it will carry. Scan caller strings for secrets
before writing and return a redacted refusal if the scan rejects or cannot complete.

Before appending, compare the resolved subject, event, level, evidence and context with every
non-tombstoned observation for that subject. Exclude the date from the comparison. A match
returns the existing `SourceId` after confirming the matching line is synced, syncing it first
if durability is uncertain. It appends nothing, even if a later observation lowered the subject.
For an exit statement, the matching observation must also witness the calibration exit.

For a new observation, the recorder SHALL persist these steps in order:

1. Append the required identity events and sync them before writing any dependent record.
2. If the statement triggers calibration, append and sync the transition before appending the
   observation.
3. Append the observation with its era from the resulting control state and sync it before
   acknowledging success.

Sync newly created directory entries through the platform helper before depending on them. An
append uses `appendFile` and may leave a torn tail on failure. A load that finds one SHALL
report `knowledge-log-corrupt` and stop. The recorder performs no repair. A failed later step leaves
any successful earlier step in place.

If a transition is durable and readback of an intact observation log confirms that its exit
observation is absent, return `exit-observation-not-recorded` with the topic id. If the write
outcome cannot be confirmed, return `delivery-unconfirmed`. For a confirmed non-exit append
failure, return `knowledge-append-failed`. Return a `SourceId` only after its observation line is
synced, including when re-submission finds a matching complete line from an earlier attempt.
Re-submit under a new `operation_id`, using the returned topic id when provided. A request with
the same id can only retrieve a retained relay result.

#### Scenario: A new topic shares its name with a term
- **WHEN** only terms hold the name and the operator has confirmed a new topic
- **THEN** the recorder creates the topic

#### Scenario: The transition is durable and the append fails
- **WHEN** an intact observation log confirms that the exit observation is absent after the transition
- **THEN** the recorder returns `exit-observation-not-recorded` with the topic id
- **AND** a re-submission under a new operation id writes the observation without a second transition

#### Scenario: The reply is lost after the observation is durable
- **WHEN** the same confirmed statement is submitted again under a new operation id
- **THEN** the recorder returns the existing source id and appends nothing

### Requirement: A read can list the topics
`knowledge_read` SHALL accept `list_topics`. With it set, the reply carries up to 200 topics sorted by
name, each with its id, name, corpus slug and other names, within a fixed byte limit, and the number
left out. The host does not rank them. A host with no knowledge log answers with an empty list.

The same reply SHALL carry every term the subject matches, with the topics each is active in, whatever
the topic outcome is, and the names of matched, ambiguous and conflicting topics beside their ids.
Every listed name and note is redacted. A read without `list_topics` is unchanged.

#### Scenario: An unknown subject
- **WHEN** an agent reads a subject no topic answers to and asks for the list
- **THEN** the reply says the subject is unknown and carries the topics by name

#### Scenario: A subject that is a topic and a term
- **WHEN** the subject matches one topic and also a term
- **THEN** the reply carries the topic's estimate and the term with its topics

### Requirement: A name is recorded without a level
The host SHALL expose `knowledge_name_topic`, which writes identity events only and never an
observation. It takes a name and exactly one of two actions: add the name to a topic given by id, or
create a topic, with an optional corpus slug and other names. Both actions accept only what the
operator confirmed. This is what leaves a topic at `NO_DATA` when he declines the quiz.

Creating checks its own identity: a retry succeeds without writing only when one topic already holds
the same name, slug and every other name. Any other match is refused. A `knowledge_record` statement
that matches a topic but brings names the topic does not hold is refused too, so a success receipt
never hides a lost name.

The receipt carries the topic id and whether it was already recorded. It is separate from the
statement receipt. The unsafe-text scan covers every input string.

#### Scenario: The operator picks an existing topic
- **WHEN** he confirms that the subject is an existing topic
- **THEN** the name is added to that topic and no observation is appended

#### Scenario: Creating the same topic twice
- **WHEN** a confirmed creation is sent again with the same name, slug and other names
- **THEN** the receipt names the first topic and nothing is appended

#### Scenario: Creating a topic that partly exists
- **WHEN** a creation's slug belongs to a topic that does not hold its name
- **THEN** it is refused and nothing is appended

### Requirement: Quiz answers are recorded with their question
`knowledge_record` SHALL accept `answered-question` and `prompted-elaboration` for a topic, in a
`calibration-run` context only. `attested` and `level-lowered` stay in a `conversation-session`
context only. The context reference keeps the form `<harness>:<session id>`; the question inside the
evidence keeps one session's answers apart.

A quiz answer's evidence SHALL be the question, the operator's answer and the reason for the level.
The host joins them into the stored evidence with one fixed template. `answered-question` records
`new` or `encountered`; `prompted-elaboration` records `encountered` or `follows`. The host stamps
`placementFloor` and the caller cannot send it. The audit log names the source as `live`.

#### Scenario: A quiz answer in the wrong context
- **WHEN** a quiz answer arrives in a `conversation-session` context, or an attestation in a
  `calibration-run` context
- **THEN** it is refused and nothing is appended

#### Scenario: A quiz answer without its question
- **WHEN** a quiz answer leaves out the question, the answer or the reason
- **THEN** it is refused, naming the missing field

### Requirement: Forwarding checks knowledge recorder capability on both relay legs
Listing topics, naming a topic and recording a quiz answer each have their own hello flag, checked on
both legs when a request uses them. A plain read and a plain statement keep working with an older
component. A refusal is `knowledge-read-upgrade-required` for the list and
`knowledge-record-upgrade-required` for the other two, including when an older connector rejects the
new request as malformed.

Before sending a member's `knowledge_record` request, the relay SHALL check a hello capability
flag on both the sidecar and canonical-host connector legs. Each check MUST establish support
on the other end of that leg. If either lacks support, refuse with `knowledge-record-upgrade-required`
and identify which component to upgrade. Use the existing protocol version and require an upgrade
on unsupported routes. A successful relay returns a typed receipt with topic id, source id and
calibration outcome. The relay retains each settled result, including `knowledge-recorder-busy`,
under its `operation_id`. A repeated id retrieves that result without invoking the recorder.
Every re-submission that asks the recorder to run uses a new id.

#### Scenario: An older host lacks recorder capability
- **WHEN** the sidecar supports the recorder and the canonical-host connector does not
- **THEN** the request is refused as `knowledge-record-upgrade-required` before it is sent
