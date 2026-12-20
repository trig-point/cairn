## ADDED Requirements

### Requirement: An unknown subject is placed by asking, not by guessing
When a subject under discussion resolves to no known topic, the system SHALL ask the operator to confirm what
is being discussed, offering the closest existing topics as candidates, and SHALL create the topic
only on his answer.

Nothing may register a topic without this confirmation. The operator's own examples of what he wants to learn
(refrigerator repair, mechanical engineering, going deeper on data science) are by definition subjects
nobody seeded in advance, so a store that can only act on a pre-registered list is inert exactly where
he wants it.

#### Scenario: A new subject comes up
- **WHEN** the subject under discussion resolves to no known topic
- **THEN** the operator is asked to confirm the subject, with the nearest existing topics offered as candidates
- **AND** a topic is created only after he answers

#### Scenario: It was an existing topic under a new name
- **WHEN** the operator confirms that the subject is one of the offered candidates
- **THEN** the surface form is recorded as another name for that existing topic
- **AND** no new topic is created

#### Scenario: Placement declined
- **WHEN** the operator declines to place the subject
- **THEN** no topic is created and the exchange proceeds under `NO_DATA`

### Requirement: A newly placed topic is measured by a short quiz, not assumed
On creating a topic, the system SHALL ask a small number of questions to establish a starting level,
and MUST NOT assume a level from the fact that the subject came up.

The bounded form matters: the operator will sit for a real assessment when entering a genuinely new subject,
and will accept a few questions mid-explanation, but not a full quiz on anything he already has a
baseline for.

#### Scenario: Entering a genuinely new subject
- **WHEN** a topic is created for a subject the operator says he is starting on
- **THEN** an assessment is offered, and its answers are written back as observations

#### Scenario: Mid-explanation placement
- **WHEN** a topic is created while an explanation is already in progress
- **THEN** at most a small stated number of questions are asked
- **AND** the ceiling is not exceeded even if the level remains unresolved

#### Scenario: Quiz declined
- **WHEN** the operator declines the questions
- **THEN** the topic exists at `NO_DATA` and this is not recorded as a low level

### Requirement: Placement questions are written back as observations
Every answered placement question MUST append an observation carrying the answered-question source
kind. An explicit "I do not know" MUST be recorded as a measured low level, not as absence of data.

#### Scenario: Answered placement question
- **WHEN** a placement question is answered
- **THEN** an observation is appended for the resolved subject

#### Scenario: Answer of "I do not know"
- **WHEN** the answer given is an explicit "I do not know"
- **THEN** an observation records a measured low level, and the subject is not `NO_DATA`
