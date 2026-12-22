## ADDED Requirements

### Requirement: A term match is reported before a topic is offered
Placement and the manual command SHALL look a subject up among topics and terms, and when a term holds
the name they MUST tell the operator before offering to create or pick a topic. A topic read that also
returns the term matches satisfies this. The
glossary mark names a term, so it SHALL use the term lookup scoped to its topic.

#### Scenario: The subject is already a term
- **WHEN** the subject under discussion matches an active term
- **THEN** the operator is told the term and its topic before any topic is offered

### Requirement: An unknown subject is placed by asking, not by guessing
When a subject resolves to no known topic during an explanation the operator asked for, the system
SHALL finish the explanation under `NO_DATA`, then offer placement in one line, at most once per
subject per session. When he accepts, or runs the command, it SHALL ask him to confirm the subject,
offering the closest existing topics as candidates, and SHALL create the topic only on his answer.

The question is whether a candidate is the same subject, not whether it is related. At most three
candidates are offered, always with "none of these" and "decline". He is told that a name cannot be
removed, and when the topic list was cut short. A subject only the corpus topics name becomes a new
topic with that slug.

Nothing may register a topic without this confirmation. The operator's own examples of what he wants to learn
(refrigerator repair, mechanical engineering, going deeper on data science) are by definition subjects
nobody seeded in advance, so a store that can only act on a pre-registered list is inert exactly where
he wants it.

#### Scenario: A new subject comes up
- **WHEN** the subject under discussion resolves to no known topic and he accepts the offer or runs the
  command
- **THEN** the operator is asked to confirm the subject, with the nearest existing topics offered as candidates
- **AND** a topic is created only after he answers

#### Scenario: It was an existing topic under a new name
- **WHEN** the operator confirms that the subject is one of the offered candidates
- **THEN** the surface form is recorded as another name for that existing topic
- **AND** no new topic is created

#### Scenario: The offer waits for the explanation
- **WHEN** an explanation he asked for reaches a subject with no known topic
- **THEN** the explanation is finished first, and one line then offers placement
- **AND** the same subject is not offered again in that session

#### Scenario: Placement declined
- **WHEN** the operator declines to place the subject
- **THEN** no topic is created, no observation is appended, and the exchange proceeds under `NO_DATA`

### Requirement: A newly placed topic is measured by a short quiz, not assumed
On creating a topic, or on reaching one that has no measurement yet, the system SHALL offer a short
bounded quiz to establish a starting level, and MUST NOT assume a level from the fact that the subject
came up. The topic is created before the quiz. The quiz has at most 3 questions beside an explanation
and at most 8 when he says he is starting on the subject, and it ends when he says stop. A subject that
is already measured is reported, and adjusted only if he asks.

The bounded form matters: the operator will sit for a real assessment when entering a genuinely new subject,
and will accept a few questions mid-explanation, but not a full quiz on anything he already has a
baseline for.

#### Scenario: Entering a genuinely new subject
- **WHEN** a topic is created for a subject the operator says he is starting on
- **THEN** an assessment is offered, and its confirmed answers are written back as observations

#### Scenario: Placement beside an explanation
- **WHEN** a topic is created from the offer that follows an explanation
- **THEN** at most 3 questions are asked
- **AND** the ceiling is not exceeded even if the level remains unresolved

#### Scenario: Quiz declined
- **WHEN** the operator declines the questions
- **THEN** the topic exists at `NO_DATA` and this is not recorded as a low level
- **AND** no observation is appended

### Requirement: Placement questions are written back as observations
Placement writes through the live path, so an observation is appended only after the operator
confirms it, as the observation-recording contract requires ("Live observations require the
operator's confirmation"). Every placement answer the operator confirms MUST append one observation
with source kind `live` and a `calibration-run` context for the resolved subject, and a topic-level
answer MUST carry `placementFloor` true, during calibration or after it; the recorder refuses a
topic-level answer in a `calibration-run` context without it. A recognition
item's answer records the `answered-question` event. An elaboration on a generative item that shows at
least `encountered` records `prompted-elaboration`.
A wrong answer or an explicit "I do not know" on either item type MUST be recorded as
`answered-question` at `new`, a measured level and not absence of data. An elaboration that is partly
right takes the lower level it shows.

One confirmation MAY cover a list. It shows each question, answer, reason and level, and he can strike
any of them. Confirmed, unconfirmed and failed writes are reported apart, and a write whose delivery is
unconfirmed is never reported as not recorded.

A declined placement or quiz, and a proposed observation the operator does not confirm, MUST append
nothing. A topic with no confirmed placement answer, no other eligible measurement (such as an
attestation) and no inherited level stays `NO_DATA`.

The first confirmed placement floor on an uncalibrated topic, including `new`, is the topic's
calibration exit, a demonstrated quiz floor. The calibration control MUST transition to `calibrated`
before that observation is appended, so it and every later placement answer are stamped
post-calibration. A topic that is already calibrated makes no second exit.

#### Scenario: A recognition answer
- **WHEN** the operator answers a recognition placement item and confirms the proposed observation
- **THEN** an observation with source `live` and event `answered-question` is appended for the resolved
  subject

#### Scenario: A generative answer
- **WHEN** the operator's elaboration on a generative placement item shows at least `encountered` and he
  confirms the proposed observation
- **THEN** an observation with source `live` and event `prompted-elaboration` is appended

#### Scenario: A wrong answer or "I do not know"
- **WHEN** the answer given on either item type is wrong or an explicit "I do not know", and the operator
  confirms the proposed observation
- **THEN** an observation with source `live` and event `answered-question` records `new`
- **AND** the subject reads a measured `new`, not `NO_DATA`, when no higher eligible floor is recorded
- **AND** an earlier higher eligible floor still stands, because floors never fall

#### Scenario: An answer the operator does not confirm
- **WHEN** the operator answers a placement item but does not confirm the proposed observation
- **THEN** no observation is appended for that answer

#### Scenario: The first confirmed answer exits calibration
- **WHEN** the operator confirms the first placement answer on an uncalibrated topic
- **THEN** the topic's calibration control transitions to `calibrated` before the observation is
  appended
- **AND** the observation carries `calibrationEra: false` and the topic reads a measured level, not
  `NO_DATA`
