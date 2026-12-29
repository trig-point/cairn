## ADDED Requirements

### Requirement: A renamed repository keeps one history

After a rename is recorded, reviews, tracked work and the architecture map SHALL be found under every recorded name. A rename SHALL be recorded only when GitHub gives the same repository number for both names. Stored reviews SHALL NOT be rewritten.

#### Scenario: Reviews under both names

- **WHEN** a repository was reviewed, renamed on GitHub and the rename was recorded
- **THEN** a search by the old or the new name finds the same reviews

#### Scenario: Two different repositories

- **WHEN** GitHub gives different numbers for the two names
- **THEN** nothing is recorded, and the answer says that they are different repositories
