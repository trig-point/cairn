## ADDED Requirements

### Requirement: The panel's own command stores each reviewer's answer

When a pull request's review panel ends, `cairn review-panel` SHALL send the run to the host itself: run ID, repository, exact commit, base commit, target branch, the chosen reviewers, whether the run was complete, and for each reviewer the model, whether it votes, and the answer's text or a fixed reason for having none. The host SHALL read each verdict from the text and SHALL NOT take a verdict that was sent. A stored run SHALL never be replaced or deleted by a later one. A run without an exact commit SHALL NOT be stored, and the command SHALL say so.

#### Scenario: A panel ends

- **WHEN** a pull request's panel ends on any fleet machine
- **THEN** its answers are on the host without a call from an agent

#### Scenario: The same run is sent with other content

- **WHEN** a run ID that is already stored arrives with a different answer
- **THEN** the host refuses it and the stored run stays

#### Scenario: The host cannot be reached

- **WHEN** a panel ends and the host does not answer
- **THEN** the panel's result stays usable, one line says that the answers are not stored, and the same run ID sends them again later

### Requirement: The host counts a review's result

The host SHALL count the result for one commit from the stored answers, by one rule with a version. The answer SHALL be one of: passed, held, no result with the missing reviewer, not recorded, or not read. An orchestrator's decision, such as a declined HOLD or a finding it calls critical, SHALL be stored beside the count with who, when and why, and the answer SHALL show both the reviewers' own count and the result with those decisions. "Passed" SHALL NOT be used for "enough reviewers answered".

#### Scenario: Every reviewer says HOLD

- **WHEN** three reviewers answered and all three say HOLD
- **THEN** the result is held, although enough reviewers answered

#### Scenario: An orchestrator declines a HOLD

- **WHEN** the orchestrator declines a reviewer's HOLD with a reason
- **THEN** the answer shows the reviewers' own count, the result with that decision, and the reason

#### Scenario: No panel was stored for the commit

- **WHEN** a commit has no stored run
- **THEN** the answer is "not recorded" and never "passed"

### Requirement: An agent cannot write a verdict or a result

Once every machine stores its panels' answers itself, `review_record` SHALL refuse a verdict or a result for a pull request's panel, with one line that says why. It SHALL still take an agent's judgment of each finding with its reason. A review by a bot SHALL be recorded as a bot's.

#### Scenario: A script sends a typed result

- **WHEN** a caller sends `review_record` a result for a pull request's panel
- **THEN** the host refuses it and stores nothing

### Requirement: The host knows which checks a branch requires

The host SHALL read which checks a repository's target branch requires, from the branch's active rules and from the older branch protection, and SHALL store each check's name, the app it must come from, its source and the time of the read. "Nothing is required" and "not read" SHALL be different answers. A failed read SHALL keep the last list with its time. When a list changes, the earlier one SHALL stay readable.

#### Scenario: The rules cannot be read

- **WHEN** GitHub refuses the read or the time runs out
- **THEN** the answer is "not read" with the reason and the last list's time, never "nothing is required"

### Requirement: Each required check is judged by name

The host SHALL judge each required check on its newest run for the exact commit and from the required app: passed, failed, running, missing or not read. It SHALL leave out the ledger's own check, by name and app together. A skipped or neutral run, a conflict with the target branch and an unread list of required checks SHALL each have their own answer, and none of them SHALL read as passed.

#### Scenario: A required check never started

- **WHEN** a required check has no run on the commit
- **THEN** the answer names that check as missing

#### Scenario: A failed run was replaced

- **WHEN** a check failed, ran again on the same commit and passed
- **THEN** it reads as passed

#### Scenario: The repository is private and Cairn's app is not connected

- **WHEN** GitHub refuses single checks to the key Cairn holds
- **THEN** each required check reads "not read" with that reason

### Requirement: One pull request can be read fresh

When asked, the host SHALL read one pull request now, without waiting behind its queued reads: the head commit, each required check, the review's result for that commit and the ticket. Each fact SHALL carry the time of its read or the reason why it is missing, and a stored older value SHALL NOT fill a gap silently. The command line and an MCP tool for the director and the orchestrators SHALL give the same answer.

#### Scenario: A push arrives during the read

- **WHEN** the head commit changes while the host reads
- **THEN** the answer is "changed, ask again"

### Requirement: The host asks whether a ticket may start

The host SHALL ask "may this ticket start?" for every agent start it accepts, whatever sent it, and SHALL record the ticket, who started it, the answer and whether it would have refused. Until the operator switches the stops on, it SHALL refuse nothing and the start SHALL NOT wait for the answer. A start without a ticket SHALL stay allowed and be recorded as "No ticket". An answer that could not be read SHALL be recorded as not read, never as allowed. The web's start form SHALL be able to name a ticket and SHALL show the answer.

#### Scenario: A held ticket is started while the ledger only watches

- **WHEN** a start names a ticket that waits for another one
- **THEN** the agent starts, and the record says that the ledger would have refused

#### Scenario: A held ticket is started with the stops on

- **WHEN** the operator has switched the stops on and a start names a ticket that waits
- **THEN** the host refuses the start and names what the ticket waits for

### Requirement: One answer says whether a commit may merge

For one repository, pull request, base branch and commit, the host SHALL answer with one of: may merge, or waits. It SHALL answer "waits" when a required check is not passed or not read, when code does not have the review it needs, or when a serious finding has no answer, and for nothing else. Each reason SHALL name what is missing and who can solve it. A model's opinion MAY be shown and SHALL NOT change the answer. The answer SHALL name its rule version and the time of its oldest read. The host SHALL ask again when one of the facts changes, also without a new commit, and SHALL take an earlier "may merge" back.

#### Scenario: A fact cannot be read

- **WHEN** any fact the answer needs cannot be read
- **THEN** the answer is "waits" and names that fact

#### Scenario: Somebody objects after the yes

- **WHEN** a commit may merge and a serious finding is recorded for it later
- **THEN** the answer becomes "waits" without a new commit

### Requirement: The review a change needs comes from the review service

The ledger SHALL take the review level of the commit (none, quick, full) from the review service and SHALL check that a review of at least that level is stored for it. Only text and plan files need none by rule. "Could not decide" and a missing level SHALL count as full. The answer SHALL show the level and its reasons.

#### Scenario: The level is unknown

- **WHEN** the review service could not decide the level
- **THEN** the change needs the full panel, and the answer says why

### Requirement: Cairn's own app sets the answer as a check

Cairn's own GitHub app SHALL set the answer as one check on the exact commit. "Waits" and "could not be read" SHALL be sent as a failure once the check is required, never as skipped or neutral. No app SHALL merge anything or lift a stop. While the ledger only watches, the check SHALL say what it would have stopped and SHALL NOT be required.

#### Scenario: A new commit is pushed

- **WHEN** a pull request with a green ledger check gets a new commit
- **THEN** the new commit has no green ledger check until the host has judged it

### Requirement: Merges wait while the ledger cannot be read

When the ledger cannot be read, a repository with the required check SHALL NOT get a green one, no time limit SHALL turn that into a yes, and no older rule SHALL take over. While the host runs, the page SHALL say so in one line.

#### Scenario: The host is down

- **WHEN** a commit is pushed while the host is down
- **THEN** its ledger check stays open on GitHub and the pull request cannot merge until the host has judged it

#### Scenario: The ledger's store cannot be read

- **WHEN** the host runs and cannot read the ledger
- **THEN** the page says "Ledger can't be read, merges wait"

### Requirement: Only the operator lifts a stop

Only the operator's own signed-in session SHALL be able to lift a stop. It lifts one pull request at one commit, or one ticket's start, and SHALL need a reason. The host SHALL record who, what, which stop and why. A new commit SHALL end it. Neither a director nor an orchestrator SHALL be able to lift one, except by the setting for one named agent.

#### Scenario: A director tries to lift a stop

- **WHEN** a director's session asks the host to lift a stop and the setting does not name it
- **THEN** the host refuses

#### Scenario: A commit follows a lifted stop

- **WHEN** a stop was lifted and the pull request gets a new commit
- **THEN** the new commit is judged from the start

### Requirement: One named agent can lift stops for a limited time

A setting at the very bottom of Settings SHALL let the operator give exactly one named agent the right to lift stops for 1, 3, 7 or 14 days. It SHALL be off by default and SHALL open a dialog that advises against it before it is switched on. It SHALL end by itself, with no unlimited choice and no renewal by itself. Only the operator's own signed-in session SHALL be able to switch it on or extend it, and no message SHALL exist with which an agent can ask for it. Each stop the agent lifts SHALL be recorded like the operator's. While it is on, the page SHALL show the agent's name and the time left.

#### Scenario: The time has run out

- **WHEN** the named agent tries to lift a stop after the end
- **THEN** the host refuses, also when nothing had switched the setting off

#### Scenario: Another agent tries

- **WHEN** the setting names one agent and another agent tries to lift a stop
- **THEN** the host refuses

### Requirement: The operator hears when GitHub's rule changes

When a branch no longer requires the ledger's check, or its list of required checks changes, the host SHALL tell the operator once, with what changed and when it was first seen.

#### Scenario: The ledger's check is taken out of the rule

- **WHEN** a read shows that the branch no longer requires the ledger's check
- **THEN** the operator is told once, with the repository and the time

### Requirement: The ledger shows before it stops

The ledger SHALL stop nothing in a repository until the operator switches the stops on there, also after a new install. Before that, the last 200 merges SHALL run through the answer, and the page SHALL count what it would have stopped, how many of those stops were wrong, and whether each planted mistake was caught.

#### Scenario: Cairn is installed for the first time

- **WHEN** a person installs Cairn and connects a repository
- **THEN** the ledger shows its answers and stops nothing until that person switches the stops on

#### Scenario: A planted mistake gets through

- **WHEN** the daily planted mistake gets the answer "may merge"
- **THEN** the page shows the miss and the operator is told
