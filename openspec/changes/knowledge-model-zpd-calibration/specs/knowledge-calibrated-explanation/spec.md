## ADDED Requirements

### Requirement: The contract reads the term in its topic, not the bare word
Before using a term of art, a consumer SHALL resolve the term within the topic under discussion and
read that pair's familiarity, and SHALL NOT infer term familiarity from the topic's level or from the
same word's familiarity in another topic.

#### Scenario: Held concept, unheld word
- **WHEN** the topic is held at a high level and the term's familiarity in that topic is low or
  `NO_DATA`
- **THEN** the term is glossed in plain words on first use
- **AND** the explanation of the concept stays at the register the topic level calls for

#### Scenario: The same word in another field
- **WHEN** a term is held at high familiarity in a different topic than the one under discussion
- **THEN** that familiarity is not used, and the term reads `NO_DATA` here

### Requirement: Low confidence forces a gloss, whatever the level says
When the level is high but confidence is low, the consumer MUST gloss the term rather than treat the
level as knowledge. The optimism bias applies to how much is explained, never to whether an unfamiliar
word is introduced bare.

This is the split that keeps weak evidence from producing the founding failure: a single mined or
inferred high reading is exactly the case where a gloss costs one clause and its absence costs the
whole exchange.

#### Scenario: High level, weak evidence
- **WHEN** the estimate reports a high level at low confidence
- **THEN** the term is glossed on first use

#### Scenario: High level, strong evidence
- **WHEN** the estimate reports a high level at high confidence
- **THEN** the term is used bare

### Requirement: The optimism bias governs depth, and applies only above a confidence floor
When the estimate is uncertain or conflicted above the confidence floor, the consumer SHALL lean
toward assuming knowledge in how much it explains. Below the floor it MUST NOT, because leaning
optimistic on evidence too weak to support any reading is guessing, not calibration.

#### Scenario: Conflicted but measured
- **WHEN** the estimate reports conflict on a subject with strong evidence on both sides
- **THEN** the explanation is written at the higher register
- **AND** the stored estimate still reports the conflict on the next read

#### Scenario: Below the floor
- **WHEN** confidence is below the floor
- **THEN** the consumer does not apply the optimism bias, and treats the subject as `NO_DATA`

### Requirement: Low retrievability adds a refresher, without lowering the register
When retrievability is low on a subject held at a high level, the consumer SHALL offer a brief
refresher rather than either assuming current recall or dropping to a lower register.

This is what makes retrievability a read field rather than a stored number nothing consults.

#### Scenario: Long gap on a held subject
- **WHEN** a subject is held at a high level with low retrievability
- **THEN** the explanation opens with a one-or-two-sentence refresher and continues at peer register

### Requirement: NO_DATA writes at peer register and glosses only imported terms of art
At `NO_DATA` the consumer MUST write at peer register, meaning the register used for a working
software engineer, and MUST gloss only **imported** terms of art: a word carried in from another
field's literature. Ordinary technical vocabulary is not glossed.

Without the import test, every unmeasured word gets glossed, and since most words are unmeasured for a
long time, that is the blanket plainer-language downshift this change exists to replace.

#### Scenario: An imported term
- **WHEN** a term from another field's literature is introduced on an unmeasured subject
- **THEN** it is glossed in plain words on first use

#### Scenario: Ordinary technical vocabulary
- **WHEN** an ordinary technical word is used on an unmeasured subject
- **THEN** it is not glossed, and the register does not drop

### Requirement: A stated correction governs the exchange and accumulates in the record
When the operator states his own level, the consumer MUST adopt it for the rest of the exchange regardless of
what the stored estimate says. When the statement is explicit, the agent MUST record it through the
AIDB write path; a statement that lowers his level is recorded as the new event type that the AIDB
knowledge log task defines. Otherwise, and for an agent that cannot write, the agent adopts the
correction only for the current exchange.

The exchange-scoped override is separate from the stored read. A recorded explicit statement moves the
derived level, so that correcting the same thing twice is not required.

#### Scenario: Correction mid-explanation
- **WHEN** the operator says he already knows the concept being scaffolded
- **THEN** the scaffolding stops immediately for the rest of the exchange, whatever the next read
  returns

#### Scenario: The same correction twice
- **WHEN** the operator made an explicit correction that was recorded, and a later exchange reads the subject
- **THEN** the derived level reflects his stated level and he does not need to correct it again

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
- **AND** the result is a placed, measured subject rather than a printed `NO_DATA`
