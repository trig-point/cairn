Archived for Web V1 under CAI-3401. `docs/archive/research-reviews-scorecard.md` names the restore point and the removed features.

## ADDED Requirements

### Requirement: The PR page shows rounds, with detail on sub-screens
The Reviews section SHALL list reviewed PRs and open a PR page showing its rounds and each seat's verdict per round. Selecting a round or a seat SHALL open a sub-screen with what that seat caught (findings with severity, assessment and corroborating seats). A seat that was unavailable or produced no output SHALL never show as a pass.

#### Scenario: An unavailable seat
- **WHEN** a seat was unavailable in a round
- **THEN** the PR page and the round screen label it unavailable, not passed

### Requirement: The phone layout shows one round at a time
On a phone viewport the PR page SHALL show a round picker and only the chosen round, with each seat's duration, timeout, caught and missed findings and false positives.

#### Scenario: Picking a round
- **WHEN** the operator picks round 2 on a phone
- **THEN** only round 2's seats show

### Requirement: The seat scorecard has no charts in this version
The scorecard SHALL show, per seat, PRs reviewed, rounds, hallucinations, missed findings, unique findings, hits, false positives, corroboration, reliability and cost, as a table with no charts or bars. PRs reviewed SHALL be the count of distinct repository and PR pairs among the seat's reviewed rounds that carry a PR identity, labelled apart from the round counts the AIDB scorecard provides. A round's PR identity SHALL be its repository plus the PR number found by AIDB's correlation forms: a correlation id equal to `pr:<N>`; a correlation id containing `#<N>`, `pr-<N>` or `pr<N>` as a bounded token, or `refs/pull/<N>`; or a round key element in one of those forms. A round matching none of them has no PR identity. When some of the seat's reviewed rounds have no PR identity (legacy records), the count SHALL read as a lower bound ("at least N") together with the number of rounds without one. A seat with no comparable data SHALL show no rates or zero counts for comparable measures, while reliability still shows. Unknown cost SHALL read "unmetered".

#### Scenario: Several rounds on one PR
- **WHEN** a seat reviewed three rounds of one PR
- **THEN** PRs reviewed reads 1 and rounds reads 3

#### Scenario: Legacy rounds without a PR identity
- **WHEN** a seat has four reviewed rounds on two known PRs and two legacy rounds with no PR identity
- **THEN** PRs reviewed reads "at least 2" with "2 rounds without a PR", and rounds reads 6

#### Scenario: PR identity comes from AIDB's correlation forms
- **WHEN** a seat's four reviewed rounds in `trig-point/cairn` have correlation ids `pr:845`, `review #845 round 2`, `refs/pull/845/head` and `nightly-sweep`
- **THEN** the first three rounds carry the identity `trig-point/cairn` PR 845, PRs reviewed reads "at least 1" with "1 round without a PR", and rounds reads 4

#### Scenario: No comparable data
- **WHEN** a seat has no comparable rounds
- **THEN** its comparable measures read as having no comparable data, never zero

#### Scenario: Unmetered cost
- **WHEN** a seat's cost is unknown
- **THEN** the cost reads "unmetered", never "$0"
