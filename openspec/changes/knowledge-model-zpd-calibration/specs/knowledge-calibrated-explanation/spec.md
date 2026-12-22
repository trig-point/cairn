## ADDED Requirements

### Requirement: The contract reads the term in its topic, not the bare word
Before using a term of art, a consumer SHALL resolve the term within the topic under discussion and
read that pair's familiarity, and SHALL NOT infer term familiarity from the topic's level or from the
same word's familiarity in another topic. The pair reads `NO_DATA` only when its own read returns
`NO_DATA`: the topic has no eligible familiarity observation for it, or the topic is uncalibrated.
When eligible familiarity exists in the topic under discussion, the consumer uses it.

In this contract a high level means the `follows` or `fluent` rung of the derived subject level.

A consumer MAY skip word reads after the topic's own read returns `NO_DATA`, does not resolve or fails,
and treat each word as `NO_DATA`. It MUST NOT skip them after a measured or conflicted read, including
one below the confidence floor. A read that fails, returns any other status or cannot be made because
the tool is missing is treated as `NO_DATA`.

#### Scenario: Held concept, unknown word
- **WHEN** the topic is held at a high level and the term's familiarity in that topic reads `unknown`
- **THEN** the term is glossed in plain words on first use
- **AND** the explanation of the concept stays at the register the topic level calls for

#### Scenario: Held concept, unmeasured word
- **WHEN** the topic is held at a high level and the term's familiarity read in that topic returns
  `NO_DATA`
- **THEN** whether the term is glossed follows the import test, not the topic's level
- **AND** the explanation of the concept stays at the register the topic level calls for

#### Scenario: The same word in another field
- **WHEN** a term reads `known` in a different topic, and its read in the topic under discussion
  returns `NO_DATA` because that topic has no eligible familiarity for it or is uncalibrated
- **THEN** the other topic's familiarity is not used, and the term reads `NO_DATA` here

#### Scenario: Readings in both topics
- **WHEN** a term reads `known` in a different topic and has eligible familiarity in the topic under
  discussion that reads `unknown`
- **THEN** the consumer uses the `unknown` reading from the topic under discussion
- **AND** the other topic's `known` reading changes nothing

### Requirement: Each measured level sets how much is explained
When the subject's level is measured with confidence at or above the confidence floor, the consumer
SHALL set the depth of the explanation from that level:

- `new`: start from what the thing is and what it is for, and build each step on the one before.
- `encountered`: state the main idea again briefly, then explain the part in question in full.
- `follows`: go straight to the point in the field's normal vocabulary, and explain only what is specific
  or surprising.
- `fluent`: give the answer and what is unusual about it, and skip the basics.

No level decides whether a word is glossed; that follows the gloss precedence below.

#### Scenario: A low level at or above the floor
- **WHEN** the subject reads `encountered` at or above the floor
- **THEN** the main idea is restated briefly before the part in question is explained in full

#### Scenario: A fluent subject
- **WHEN** the subject reads `fluent` at or above the floor
- **THEN** the explanation gives the answer without the basics

### Requirement: One gloss precedence decides whether a word is glossed
When a word is about to be used, the consumer SHALL decide whether to gloss it from that word's own
term-familiarity read in the topic under discussion, in this order:

1. The pair reads `unknown`, or its read is a conflict: gloss the word on first use.
2. The pair reads `known` at or above the confidence floor: use the word bare.
3. The pair reads `NO_DATA`, or reads `known` below the confidence floor: apply the import test, so an
   imported term of art is glossed and ordinary vocabulary is used bare.

Low confidence in this contract means a confidence below the confidence floor that the
estimate-derivation contract defines ("Confidence is reliability-weighted"); a confidence at or above
the floor meets it. The consumer MUST NOT read the topic's level or confidence, or a level the term
inherits from its topic, for this decision. The optimism bias applies to how much is explained, never
to whether a word is introduced bare.

This is what keeps weak evidence from producing the founding failure, a term of art said bare. A
`known` reading below the floor rests on weak admissible evidence, and the floor also guards any
low-reliability source a later task adds. Such a reading falls back to the import test instead of
licensing the bare word: an imported term is still glossed, and an ordinary word stays bare, as it
would with no data.

#### Scenario: High level, weak evidence on an imported term
- **WHEN** the topic is held at a high level and an imported term's pair reads `known` below the floor
- **THEN** the term is glossed on first use

#### Scenario: High level, weak evidence on an ordinary word
- **WHEN** the topic is held at a high level and an ordinary word's pair reads `known` below the floor
- **THEN** the word is used bare, as it would be at `NO_DATA`

#### Scenario: High level, strong evidence
- **WHEN** the topic is held at a high level and the term's pair reads `known` at or above the floor
- **THEN** the term is used bare

#### Scenario: An unknown or conflicted word
- **WHEN** the term's pair reads `unknown`, or its familiarity read is a conflict
- **THEN** the term is glossed on first use, whatever the confidence and the topic's level

#### Scenario: The topic's level does not decide
- **WHEN** the topic reads `fluent` at or above the floor and the term's pair reads `NO_DATA`
- **THEN** the import test decides whether the term is glossed
- **AND** neither the topic's level and confidence nor a level the term inherits is consulted

### Requirement: The optimism bias governs depth, and applies only at or above a confidence floor
When the subject-level estimate is conflicted and its confidence is at or above the confidence floor,
the consumer SHALL lean toward assuming knowledge in how much it explains and in the register it writes
at. It MUST NOT raise a level that is measured without a conflict. Below the floor it MUST NOT lean this way, because leaning optimistic on evidence too weak to
support any reading is guessing, not calibration: register and depth follow the `NO_DATA` rules
instead. The optimism bias applies to subject depth and register only; a conflicted term-familiarity
read is still glossed under the gloss precedence.

A conflicted subject read carries its competing readings and no level. Choosing a register from those
readings is the consumer's action, not a level the estimate selected.

Below the floor only the consumer's register and depth fall back. The read itself is unchanged: a
measured read still returns its derived level and confidence, a conflicted read still returns its
readings and confidence, and both are distinct from `NO_DATA`.

#### Scenario: Conflicted but measured
- **WHEN** the estimate reports conflict on a subject with strong evidence on both sides, at or above
  the floor
- **THEN** the explanation is written at the register of the highest competing reading
- **AND** the next read still returns every competing reading, without a level

#### Scenario: Below the floor
- **WHEN** the subject-level read's confidence is below the floor
- **THEN** the consumer does not apply the optimism bias, and writes register and depth as it would at
  `NO_DATA`
- **AND** the read still returns its confidence with its level or its competing readings, and is not
  `NO_DATA`

#### Scenario: Subject below the floor, word known above it
- **WHEN** the subject reads `fluent` below the floor and the term's pair reads `known` at or above the
  floor
- **THEN** register and depth follow the `NO_DATA` rules
- **AND** the term is used bare

### Requirement: Low retrievability adds a refresher, without lowering the register
When retrievability is low on a subject held at a high level with confidence at or above the
confidence floor, the consumer SHALL offer a brief refresher rather than either assuming current recall
or dropping to a lower register. Below the floor no refresher is keyed to the level, because register
and depth already follow the `NO_DATA` rules.

This is what makes retrievability a read field rather than a stored number nothing consults.

#### Scenario: Long gap on a held subject
- **WHEN** a subject is held at a high level at or above the floor, with low retrievability
- **THEN** the explanation opens with a one-or-two-sentence refresher and continues at peer register

#### Scenario: Long gap below the floor
- **WHEN** a subject reads a high level below the floor, with low retrievability
- **THEN** no level-keyed refresher is added
- **AND** the explanation is written at the register and depth of the `NO_DATA` rules

### Requirement: NO_DATA writes at peer register and glosses only imported terms of art
When the subject-level read returns `NO_DATA`, the consumer MUST write at peer register, meaning the
register used for a working software engineer. When a word's term-familiarity read returns `NO_DATA`,
the consumer MUST gloss that word only if it is an **imported** term of art: a word carried in from
another field's literature. Ordinary technical vocabulary is not glossed.

Each clause keys on its own read. A subject-level read returns `NO_DATA` only when it has no eligible
own observations and inherits no level from a calibrated containing topic; a subject in an
uncalibrated topic, and one whose only observations are ineligible (such as calibration-era or
tombstoned records) and that inherits nothing, both fall under this. A term-familiarity read is
own-only and never inherits: it returns `NO_DATA` when the pair has no eligible familiarity
observation, including when its topic is uncalibrated or its only records are ineligible. Each of
these cases follows this requirement. A subject-level read below the
confidence floor takes the register and depth of this requirement, and a `known` familiarity read
below the floor takes its import test, while both reads still report their measured values.

Without the import test, every unmeasured word gets glossed, and since most words are unmeasured for a
long time, that is the blanket plainer-language downshift this change exists to replace.

#### Scenario: An imported term
- **WHEN** a term from another field's literature is introduced and its familiarity read returns
  `NO_DATA`
- **THEN** it is glossed in plain words on first use

#### Scenario: Ordinary technical vocabulary
- **WHEN** an ordinary technical word is used on a subject whose level read and the word's familiarity
  read both return `NO_DATA`
- **THEN** it is not glossed, and the register does not drop

#### Scenario: An uncalibrated topic with records
- **WHEN** a topic is uncalibrated and its log already holds observations
- **THEN** its subject-level read returns `NO_DATA` and the explanation is written at peer register
- **AND** a word in it with only calibration-era familiarity follows the import test

### Requirement: A stated correction governs the exchange and accumulates in the record
When the operator states his own level, the consumer MUST adopt it for the rest of the exchange regardless of
what the derived estimate says. When the statement is explicit, the agent MUST record it through the
`knowledge_record` tool. A confirmed statement lowering his level is recorded as `level-lowered`. Otherwise, and for an agent that cannot write, the agent adopts the
correction only for the current exchange.

A correction the recorder refuses, or finds busy, also holds for the current exchange only, and the agent
tells the operator in one short line that it was not recorded. When the recorder cannot confirm the
write, the correction still holds for the exchange, and the agent says it could not confirm the
recording, because the statement may be in the log. The agent MUST NOT say "not recorded" unless the reply says
that nothing was written.

The exchange-scoped override is separate from the derived read. A recorded explicit statement moves the
derived level, so that correcting the same thing twice is not required.

#### Scenario: Correction mid-explanation
- **WHEN** the operator says he already knows the concept being scaffolded
- **THEN** the scaffolding stops immediately for the rest of the exchange, whatever the next read
  returns

#### Scenario: The same correction twice
- **WHEN** the operator made an explicit correction that was recorded, and a later exchange reads the subject
- **THEN** the derived level reflects his stated level and he does not need to correct it again

#### Scenario: The recorder refuses or is busy
- **WHEN** the operator confirms a correction and the recorder's reply says nothing was written
- **THEN** the correction governs the rest of the exchange
- **AND** the agent says in one line that it was not recorded

#### Scenario: The recorder cannot confirm the write
- **WHEN** the operator confirms a correction and the reply is `delivery-unconfirmed`
- **THEN** the correction governs the rest of the exchange
- **AND** the agent says it could not confirm the recording, not that nothing was recorded

#### Scenario: A correction that is not recorded
- **WHEN** the operator corrects the register without an explicit statement of his level, or the agent cannot write
- **THEN** the agent adopts the correction for the current exchange only
- **AND** no observation is appended

### Requirement: The contract applies to explanations addressed to the operator, decided by audience
The contract SHALL apply where the reader is the operator, including ordinary working sessions. It MUST NOT
apply where the artifact's reader is someone else: ticket bodies, PR descriptions, and review
comments. The test is the audience of the artifact, not which skill produced it.

`explain-peer` produces both kinds, so the skill's identity cannot decide this.

#### Scenario: A skill that writes for both audiences
- **WHEN** a skill that sometimes writes for the operator produces a PR description
- **THEN** the estimate is not consulted for that artifact

### Requirement: Adherence is reported honestly as best-effort
The consumer SHALL log each consultation. The system MUST NOT claim that a missing log entry proves a
skipped consultation, because nothing independently records that an explanation happened, and the
same lapse that skips the lookup skips the log.

What the log supports is a floor: it reports how often the contract demonstrably ran. Whether it ran
every time it should have is not answerable from the log alone and MUST be stated as unanswered until
an enforcement point exists in the harness.

#### Scenario: Reporting adherence
- **WHEN** the log is queried over a period
- **THEN** it reports the count of demonstrated consultations
- **AND** it reports that the denominator is unknown rather than implying full coverage

### Requirement: The manual path opens the surface, it does not print a number
There SHALL be an explicit command that pulls up the knowledge surface for the subject under
discussion: reporting the estimate, and running placement or the short quiz where the subject is
unknown or unmeasured.

#### Scenario: Invoked on an unknown subject
- **WHEN** the operator invokes the surface on a subject with no topic
- **THEN** placement runs
- **AND** when he confirms at least one placement answer, that first confirmed answer is the topic's
  calibration exit and the result is a placed, measured subject rather than a printed `NO_DATA`

#### Scenario: Placement declined from the manual path
- **WHEN** the operator invokes the surface on an unknown subject and declines placement or the quiz
- **THEN** no observation is appended
- **AND** the surface reports `NO_DATA` for the subject
