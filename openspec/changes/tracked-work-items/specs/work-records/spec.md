## ADDED Requirements

### Requirement: A work record is one Markdown file in the corpus

Cairn SHALL keep each piece of work that has no Linear ticket as one Markdown file in the corpus folder `_work-records/`, named by its key: `_work-records/WORKITEM-12.md`. Its frontmatter SHALL hold the key, title, project, class (`mechanical`, `standard` or `judgment`), status (`open`, `done` or `canceled`) and, when a command created it, the operation ID of that call. It MAY hold blockers and pull requests. A done record SHALL also hold the time it was done.

The body SHALL be the requirements text. Cairn SHALL hand it on as untrusted text, as it does a ticket's text.

Every machine SHALL read records from the corpus host. `cairn work show <KEY>` SHALL print one record, and `cairn work list` SHALL print the key, status and title of each.

#### Scenario: A member shows a record

- **WHEN** a person runs `cairn work show WORKITEM-12` on a machine that is not the corpus host
- **THEN** it prints the fields and body that the host holds now

#### Scenario: One file in the list is malformed

- **WHEN** a person runs `cairn work list` and one file in the folder has no status
- **THEN** the other records are listed, and that file is named as unreadable with the missing field

### Requirement: A record's key has one fixed prefix

A record's key SHALL be `WORKITEM-<number>`. The prefix SHALL be one constant that no setting changes. Cairn SHALL test a key for this prefix before it asks Linear, and SHALL NOT ask Linear about a key that has it. A record's key SHALL be accepted wherever a ticket key is accepted: lane starts, plans, asks and the board.

A lane that is started with a record SHALL carry the record's full key in its name. Chat SHALL NOT link a record's key to Linear. Keys that Cairn stored earlier in lanes, plans, asks and notices SHALL keep their meaning.

#### Scenario: A lane is started with a short name

- **WHEN** a person starts a managed lane named `fix-12` with `--ticket WORKITEM-12`
- **THEN** the lane is named `fix-12-workitem-12`

#### Scenario: The lane name is too long

- **WHEN** the lane name with the key added is longer than a lane name may be
- **THEN** nothing starts and the person reads "Lane name is too long with workitem-12 added"

#### Scenario: A chat message names a record

- **WHEN** a chat message contains `WORKITEM-12` and Linear is connected
- **THEN** the key is shown as plain text

### Requirement: Cairn checks a record before a lane works on it

Cairn SHALL check the record before a lane starts with it, before a lane is resumed with `--ticket` and its key, and before `cairn lane set-ticket` moves a lane to it. A resume that names no ticket is not checked, as with a Linear ticket; the check before the merge still is. The check SHALL also cover `--managed`. It SHALL run in public Cairn, before Cairn looks for the private lane tooling, and SHALL give the same answer with and without that tooling and with and without a Linear connection.

`cairn work show <KEY> --json` SHALL print the record's fields, its body, and the check's result: `ready` or the name of the refusal.

#### Scenario: A lane starts without Linear

- **WHEN** a person with no Linear connection and no private lane tooling starts a lane with the key of an open record whose blockers are all done or canceled
- **THEN** the lane starts and shows that key

#### Scenario: A lane is resumed after its record was canceled

- **WHEN** a person resumes a lane with `--ticket WORKITEM-12` and that record is now canceled
- **THEN** nothing resumes and the person reads "WORKITEM-12 is canceled"

#### Scenario: A program asks for the check's result

- **WHEN** a program runs `cairn work show WORKITEM-12 --json` and WORKITEM-7, which blocks it, is open
- **THEN** the JSON holds the record's fields, its body and the result `blocked` with WORKITEM-7

### Requirement: Each refusal has its own name

When the check fails, Cairn SHALL start, resume and change nothing, SHALL exit non-zero, and SHALL print one line from this table with the real keys. The line SHALL be the same on a member and on the host. A refusal SHALL NOT turn into a start without a ticket, and SHALL NOT make Cairn ask Linear.

| Refusal | When | What the person reads |
| --- | --- | --- |
| `missing` | The host has no such record | WORKITEM-12 does not exist |
| `malformed` | A field is missing or not valid | WORKITEM-12 is not readable: status is missing |
| `unreachable` | The corpus host did not answer | WORKITEM-12 not checked: corpus host <node> is unreachable |
| `not-ready` | The host answers but its corpus is still starting | WORKITEM-12 not checked: the corpus on <node> is starting |
| `canceled` | Its status is canceled | WORKITEM-12 is canceled |
| `done` | Its status is done | WORKITEM-12 is done |
| `blocked` | A blocker is open, missing or not readable | WORKITEM-12 is blocked by WORKITEM-7 |
| `unsupported-blocker` | A blocker is not a record's key | WORKITEM-12 has a blocker that is not a record: KEY-7 |

A blocker that is done or canceled SHALL release the record, as a finished or canceled ticket does in a plan. A missing or malformed blocker SHALL still block it.

#### Scenario: The corpus host is off

- **WHEN** a person on a member starts a lane with WORKITEM-12 while the corpus host is off
- **THEN** no lane starts and the person reads the `unreachable` line with the host's name

#### Scenario: A blocker was canceled

- **WHEN** a person starts a lane with WORKITEM-12, and WORKITEM-7, its only blocker, is canceled
- **THEN** the lane starts, and the board shows WORKITEM-12 as not blocked too

#### Scenario: A mistyped number

- **WHEN** a person starts a lane with a WORKITEM key that no file has, and Linear is connected
- **THEN** no lane starts, the person reads the `missing` line, and Linear is not asked

### Requirement: Approval is read at the start and again before the merge

The private lane tooling SHALL read the record when a lane starts and again directly before it merges the reviewed head, through `cairn work show <KEY> --json`. It SHALL refuse the start or the merge unless the result is `ready`. It SHALL ask for the same approval list entry for a record of `trig-point/cairn` or `trig-point/agent-config` as for a ticket of those repositories.

A cancel that lands after the check before the merge SHALL NOT be promised to stop that merge, as with a Linear ticket. The user docs SHALL say that Cairn without the private lane tooling makes no check before a merge.

#### Scenario: A record is canceled during review

- **WHEN** a record is canceled after its lane started and before the check that precedes the merge
- **THEN** the private lane tooling does not merge, and says that the record is canceled

#### Scenario: A Cairn record is not on the approval list

- **WHEN** a lane is started through the private lane tooling for a `trig-point/cairn` record that has no approval list entry
- **THEN** no lane starts, and the refusal names the key and the approval list

### Requirement: The corpus host creates and changes records

Cairn SHALL create and change records in one operation on the corpus host, under the corpus write lock. Every machine SHALL reach it over the connection that corpus writes use, and it SHALL work the same when the host runs Windows. The record SHALL be live when the command succeeds, with no staged copy.

`cairn work create` SHALL give the record the highest number in the folder plus one. Canceled records SHALL stay in the folder, so no number is used twice. The caller SHALL send an operation ID, and a repeat with the same ID SHALL return the record that the first call created, also after a restart. `cairn work change <KEY>` SHALL name the fields it changes and leave the others. It SHALL set status to `open` or `canceled` only.

`create`, `change`, `done`, `show` and `list` SHALL also be MCP tools. Every role SHALL list `show` and `list`. Only the director and orchestrators SHALL list `create`, `change` and `done`. The general corpus tools SHALL read records, and SHALL refuse to create, edit or promote a file in `_work-records/` with "Use cairn work to write records".

#### Scenario: Two machines create at the same time

- **WHEN** two machines create a record at the same moment and the highest number is 11
- **THEN** one gets WORKITEM-12, the other gets WORKITEM-13, and both files exist

#### Scenario: The reply is lost

- **WHEN** the connection drops after the host created the record and before the reply arrived
- **THEN** the person reads "Not confirmed. Retry with --operation-id <id>", and that retry returns the same key

#### Scenario: Two changes to different fields

- **WHEN** one machine changes a record's title and another changes its class
- **THEN** the record holds both changes

#### Scenario: A general tool edits a record

- **WHEN** an agent calls `aidb_update` with the path of a record
- **THEN** the file is unchanged and the agent reads "Use cairn work to write records"

### Requirement: Done is written by a command

`cairn work done <KEY>` SHALL set status to `done` and store the time, with pull requests or without. A repeat SHALL keep the first time, and a repeat with the same facts SHALL change nothing. On a done record, pull requests named in a repeat SHALL replace the stored ones. A canceled record SHALL be refused as `canceled` until it is opened again.

`cairn work change <KEY> --status open` SHALL open a done or canceled record again and remove the time it was done. A merged pull request that an open record names SHALL be shown and SHALL NOT change the status.

The private lane tooling SHALL name a pull request on its record when it opens it. After a merge it SHALL run `cairn work done` only when every pull request that the record names is merged or closed and the lane has not said that more follow, and SHALL report the merge and the write of done separately.

#### Scenario: Work without a pull request ends

- **WHEN** a person runs `cairn work done WORKITEM-12` and names no pull request
- **THEN** the record is done with its time, and a record that only it blocked can start

#### Scenario: A plan's pull request names a record

- **WHEN** a pull request titled "Plan: WORKITEM-12 and what follows" merges
- **THEN** WORKITEM-12 stays open and the records it blocks stay blocked

#### Scenario: Work in two pull requests

- **WHEN** a record names two pull requests and the first one merges
- **THEN** the record stays open, the records it blocks stay blocked, and the second one can merge

#### Scenario: The merge succeeds and the write of done does not

- **WHEN** the private lane tooling merges a pull request and the corpus host is then unreachable
- **THEN** the report reads "Merged. WORKITEM-12 is not marked done: corpus host unreachable", and a later `cairn work done` marks it done

### Requirement: The board shows a project whose source is the corpus

The board SHALL accept a project whose source is the corpus, with no Linear connection and no web address. Its tickets SHALL be the records whose project field names that project. An open record SHALL count as started while a lane works on it or a pull request that it names is open, and as not started otherwise. A done record SHALL count as completed and a canceled record as canceled. The board's rules for blockers, lanes, asks, plans and pull requests SHALL then apply as they do to Linear tickets, including the rule for tickets outside a project's plan.

The plan of such a project SHALL come from the plan file that the project names, and its progress and last movement from its records' done times, their pull requests and its lanes.

When a read of the records fails, the board SHALL keep the last rows it read and mark them old. Cairn SHALL write nothing to Linear for such a project.

#### Scenario: The first project on a board without Linear

- **WHEN** a person with no Linear connection adds a project whose source is the corpus
- **THEN** the board lists that project's records, and none of them has a web link

#### Scenario: A lane starts on a record

- **WHEN** a lane starts with the key of an open record on the board
- **THEN** the record's row shows the lane and counts as started

#### Scenario: The records cannot be read

- **WHEN** the board has shown a project's records and the next read fails
- **THEN** the same rows stay, marked as old with the time of the last good read

#### Scenario: A record is outside the plan

- **WHEN** a project has a plan and one of its open records is not in it
- **THEN** the board lists that record as outside the plan, as it does a Linear ticket
