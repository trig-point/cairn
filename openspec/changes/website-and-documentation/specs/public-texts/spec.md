## ADDED Requirements

### Requirement: Every public claim is true in the released version

The website, the README and the user documentation SHALL claim only what the released version does. Each claim that was written ahead SHALL be checked against that version before the text is public.

#### Scenario: A claim is not true yet

- **WHEN** the released version does not do what a sentence says
- **THEN** the sentence is changed or left out before the text is public

### Requirement: The documentation is enough to start

The user documentation SHALL let a new person install the product, start an agent and answer its question without help from someone who knows it, and SHALL name what each extra needs.

#### Scenario: One computer and one account

- **WHEN** a new person has one supported computer and one account that the documentation names
- **THEN** the documentation takes them from the download to an agent that they can answer
