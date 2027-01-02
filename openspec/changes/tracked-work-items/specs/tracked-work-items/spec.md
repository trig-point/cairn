## ADDED Requirements

### Requirement: One tracked item per project

Cairn SHALL persist one stable item ID per tracked project ref, the operator's words, the configured importance tier, the typed done check, the explicit operator abandonment input, and stored observations. External refs SHALL be opaque pairs of `connectionId` and `externalId`. Cairn SHALL accept the project ref produced by keel for registration and expand membership through the configured tracker.

V1 SHALL accept only the typed done check that every PR linked to a completed member is merged or closed at step 5, with at least one merged. Cairn SHALL validate it on registration and update before writing.

Registration SHALL atomically enforce uniqueness on the project ref and return the existing item ID on conflict.

The operator SHALL be able to add and remove a project. The director named on the Operator asks page SHALL be able to add a project by its full Linear address, set its orchestrator and change the board setting, and nothing else on the board. The sender gives its pane ID. Cairn SHALL accept the write only when the machine credential is current, that machine's roster has the pane exactly once, and the agent in it is the named director, and SHALL check this in the same synchronous step as the write. The check SHALL refuse a pane that holds any other agent. It does not prove which program sent the pane ID: any program on the director's machine that can use its credential and sends the director's pane ID counts as the director, whether or not the director's session started it. Removal SHALL stay with the operator.

The director's add SHALL use the page's defaults, SHALL refuse a bare slug and a workspace that is not connected, and SHALL answer before Linear is read. An initiative address tracks the initiative, in the same tier a project gets. When the project or initiative is tracked already it SHALL write nothing. It can start a write to Linear only for a project that the mirror settings already list.

Cairn SHALL record who added each project: the operator, the director by ref and name, or the initiative it came with. The project's detail SHALL show it, and SHALL leave out a part that was never recorded.

#### Scenario: The named director adds a project

- **WHEN** the named director sends the full address of a project that is not tracked, in a connected workspace
- **THEN** Cairn stores it with the page's defaults, records the director, and answers that Linear is not read yet

#### Scenario: The named director adds a tracked project again

- **WHEN** the named director adds a project that is tracked already
- **THEN** the answer says so and its initiative, its plan and who added it stay the same

#### Scenario: The operator names another director

- **WHEN** another agent becomes the named director
- **THEN** its next write is accepted and the next write of the previous director is refused

#### Scenario: Registration is retried or concurrent

- **WHEN** the operator and the named director register the same project concurrently, or either retries
- **THEN** Cairn returns the same item ID and stores no duplicate item

#### Scenario: IDs repeat across connections

- **WHEN** two connections return the same external project ID
- **THEN** their tracked items and observations remain distinct

### Requirement: Registered sources supply stored observations

Cairn SHALL select a startup-registered tracker driver by connection without a wire enum of tracker vendors. Linear SHALL support full V1 tracker function. The driver SHALL collect project issues, their team IDs, workflow state IDs, categories, issue priority, workflow transition history, blocked-by relations with each blocking issue's identifier and workflow category, and any leading `Waits for:` or `Trigger:` wait text from the issue description (absent when not read, null when read with none), using batched, paginated reads. Outside plan tickets read by key SHALL also store their blocked-by relations and leading description wait, and pre-change outside entries lacking either field SHALL be due at once and read as not read until refreshed. PR links SHALL have their own read and stored outcome, separate from membership and issue state. GitHub merge observations SHALL be supplied by a server-side reader. Cairn SHALL preserve source change times, record fetch outcomes separately, and retain the last complete snapshot across restart and source failures.

The host SHALL refresh on registration and on a recurring, configured interval. Failed and confirmed-absent reads SHALL retry on the next interval. Each source refresh SHALL read through its server-side reader.

For each source and refresh scope, Cairn SHALL apply results only when their refresh sequence is newer than the stored sequence. It SHALL atomically commit the accepted snapshot and matching fetch outcome, retaining the last complete snapshot on failure.

#### Scenario: A project changes after registration

- **WHEN** a tracked project changes in Linear without an explicit refresh request
- **THEN** the next scheduled refresh records the change, or records a failed read and retries on the next interval

#### Scenario: A refresh is interrupted during persistence

- **WHEN** the host stops during a refresh commit
- **THEN** restart exposes either the previous snapshot and outcome or the newly committed pair

#### Scenario: A page fails during refresh

- **WHEN** a project membership refresh fails after the first page
- **THEN** the read is recorded as failed and the last complete snapshot stays available
- **AND** members missing from the partial result remain in that snapshot

#### Scenario: The source confirms a missing member

- **WHEN** an authoritative read confirms a required ref is missing
- **THEN** Cairn stores Missing evidence distinct from a failed read

#### Scenario: An older response arrives late

- **WHEN** an earlier refresh finishes after a newer snapshot was accepted
- **THEN** its result cannot replace the newer snapshot or fetch outcome, even when the older attempt failed

### Requirement: Cairn derives state from observations

Cairn SHALL derive item state from stored inputs and observations using the reference model in design.md. Linear SHALL determine member completion. The user-owned Linear connection config SHALL map team IDs to review workflow state IDs, and Cairn SHALL match open issues by team and workflow state ID.

The evaluator SHALL apply the following ordered requirements and stop at the first returned state.

| Step | Evidence | Observation | Result |
| --- | --- | --- | --- |
| 1 | Operator input | Explicit abandonment | Abandoned. |
| 1 | Operator input | Abandonment unset | Continue to step 2. |
| 2 | Linear project, then membership with each issue's team, workflow state, workflow transition history, and issue priority | A required read is confirmed absent | Missing. A member still listed but confirmed absent gives Missing. An issue removed from an authoritative complete list leaves membership. |
| 2 | Linear project and membership | A required read has no confirmed result | Not read yet. |
| 2 | Linear members | Complete read with no members | Not started. |
| 2 | Linear members | Complete read with members | Continue to step 3. |
| 3 | Linear member states | At least one open member is in mapped review | In review. |
| 3 | Linear member states | Open members exist, none is in mapped review, and a member has recorded progress | In progress. |
| 3 | Linear member states | Open members exist, none is in mapped review, and no member has recorded progress | Not started. |
| 3 | Linear member states | Every member is canceled | Abandoned. |
| 3 | Linear member states | Every member is completed or canceled, with at least one completed | Continue to step 4 using completed members only. |
| 4 | PR links for completed members | A required read is confirmed absent | Missing. |
| 4 | PR links for completed members | A required read has no confirmed result | In review. |
| 4 | PR links for completed members | Every read is confirmed | Done if no links exist. Otherwise continue to step 5. A successfully read empty collection is valid. |
| 5 | Merge state of each linked PR | A required read is confirmed absent | Missing. A dangling link shows “Linked PR missing” with its ref until a new authoritative link read removes it or the PR becomes readable. |
| 5 | Merge state of each linked PR | A required read has no confirmed result, the linking members' results disagree, or a PR is open | In review. |
| 5 | Merge state of each linked PR | Every linked PR is confirmed closed unmerged or superseded unmerged | In progress. |
| 5 | Merge state of each linked PR | Every linked PR is confirmed merged, closed unmerged, or superseded unmerged, and at least one is merged | Done. A merged PR read without a delivered revision is a failed read. |

Each required read is decided by the latest confirmed result for its current scope: a read, or a confirmed absence. A confirmed absence takes precedence over an older retained snapshot and over later failed attempts. A latest attempt that is unread, stale, or failed returns a refresh request for that read and leaves the state to the latest confirmed result. Unread means no result exists for the required scope. Stale means the stored results belong to an earlier evidence scope, or a project or membership result is past its refresh interval. Each source's status, not the item state, shows failed and stale reads. Mirrored project status and project updates are excluded from evaluation.

Use the latest accepted refresh sequence for each source scope. Project evidence must match the registered ref. Membership must match that project and its current membership scope and be complete. A project or membership result past its configured refresh interval still decides state and returns a refresh request. Evaluating time and freshness takes explicit inputs.

Record the observed completion transition with each link read and the completion transition and current link with each merge read. A link read must begin after that transition was observed. A merge read must begin after both that transition and the current link were observed. A newly discovered or re-added link starts a new link scope. A shared PR result must satisfy those conditions for each completed member that links to it. Confirmed-absent PRs remain eligible for scheduled refresh.

The evaluator returns refresh requests as data. The host loop executes them through the existing refresh and retry path.

Canceled members contribute no PRs to the done check. Pre-cancellation PR reads need no freshness rule because canceled members contribute no PRs.

For Linear progress, use the current workflow category and workflow transition history. Starting, completing, or reopening counts as progress even when a reopened member moves to an unstarted state. A recorded move out of a started or completed state counts too, so a history that begins with that move still shows progress. Canceling an unstarted issue alone adds no progress. An open member whose team has no configured review mapping counts as in review when its current workflow state is named In Review, ignoring case and surrounding spaces; a configured mapping for the team wins over the name.

#### Scenario: Work begins before review

- **WHEN** a project has only unstarted members with no recorded progress
- **THEN** the item is Not started
- **WHEN** a member starts work before any member enters review
- **THEN** the item is In progress

#### Scenario: Review and merge are distinct

- **WHEN** an open member issue enters a review state mapped for its team
- **THEN** the item is In review
- **WHEN** all members are completed or canceled, with at least one completed member, current link and merge reads are confirmed, and a PR linked to a completed member is open
- **THEN** the item is In review
- **WHEN** every linked PR is confirmed merged
- **THEN** the item is Done

#### Scenario: A merged PR does not complete an open member

- **WHEN** one member is completed with a merged PR and a second member is still open with no linked PR
- **THEN** the item is In review if the open member is in a mapped review state and In progress otherwise

#### Scenario: All required members are complete without linked PRs

- **WHEN** the project has at least one completed member, all other members are completed or canceled, and current successful link reads find no PRs for completed members
- **THEN** the item is Done

#### Scenario: The project has no members

- **WHEN** a complete Linear project read reports no members and the operator has not marked the item abandoned
- **THEN** the item is Not started

#### Scenario: A PR opens before its issue enters review

- **WHEN** a linked PR opens and its only member issue stays In progress in Linear
- **THEN** the item stays In progress

#### Scenario: Required evidence cannot be refreshed

- **WHEN** the current evaluation step needs a read whose latest attempt fails
- **THEN** the item keeps the state its latest confirmed result gives and the read is requested again
- **WHEN** a read confirms required evidence is absent
- **THEN** the item is Missing

#### Scenario: A confirmed absence outlasts a later failure

- **WHEN** a project or PR was read, then confirmed absent, and a later read of it fails
- **THEN** the item stays Missing

#### Scenario: A new item has not been read

- **WHEN** an item is registered and no project or membership read has been confirmed
- **THEN** the item is Not read yet

#### Scenario: Linear reports all members canceled

- **WHEN** a project has at least one member and Linear reports every member canceled
- **THEN** Cairn reports Abandoned without reading PR links

#### Scenario: A completed issue links only to a closed unmerged PR

- **WHEN** the only issue is completed and current link and merge reads show its only linked PR is closed unmerged
- **THEN** the item is In progress

#### Scenario: A reopened issue returns the item to Linear progress

- **WHEN** a member reopens into a started state outside its mapped review states
- **THEN** the item is In progress even if its PR merged

#### Scenario: A PR link read fails while work is open

- **WHEN** a PR link read fails and at least one member remains open
- **THEN** the item stays in its Linear progress state and the link failure remains visible in evidence

#### Scenario: A PR link read fails after member completion

- **WHEN** all members are completed or canceled, with at least one completed member, and a completed member’s first link read fails
- **THEN** the item is In review at the PR link step and the link read is requested again

#### Scenario: A merged PR replaces a superseded unmerged PR

- **WHEN** all members are completed or canceled, with at least one completed member and a completed member links to a superseded unmerged PR and its merged replacement
- **THEN** the item is Done

#### Scenario: The operator abandons work in review

- **WHEN** the item is In review and the operator marks it abandoned through the item update path
- **THEN** Cairn reports Abandoned

#### Scenario: The operator abandons an item with a missing project

- **WHEN** an authoritative Linear read confirms the project is absent and the operator marks the item abandoned
- **THEN** the item is Abandoned and the missing project remains visible in the evidence

#### Scenario: The operator abandons an item during a failed merge read

- **WHEN** all members are completed or canceled, a completed member links to a PR, the merge read fails, and the operator marks the item abandoned
- **THEN** the item is Abandoned

#### Scenario: A merge read fails while work is open

- **WHEN** an open member is In progress in Linear, no member is in a mapped review state, and a merge read fails
- **THEN** the item stays In progress

#### Scenario: A team has no review mapping

- **WHEN** the only open member is in a started workflow state not named In Review and its team has no configured review mapping
- **THEN** the item is In progress and its evidence shows no “Review state not set”

#### Scenario: Required evidence has yet to be read

- **WHEN** a required project or membership read has no confirmed result
- **THEN** the item is Not read yet and that read is scheduled
- **WHEN** a previously read item needs a link or merge read that has no confirmed result for its current scope
- **THEN** the item is In review and that read is scheduled

#### Scenario: An old empty link list predates recompletion

- **WHEN** the project has at least one completed member, all other members are completed or canceled, and a member reopens and completes again after its empty link list was read
- **THEN** the item is In review until the current links are read

#### Scenario: An old unmerged result predates recompletion

- **WHEN** the project has at least one completed member, all other members are completed or canceled, and a member recompletes and current links still point to a PR last read as unmerged before recompletion
- **THEN** the item is In review until merge evidence is refreshed

#### Scenario: A completed issue links to an open PR that later merges

- **WHEN** all members are completed or canceled, with at least one completed member and current evidence first shows only an open PR, then its merge
- **THEN** the item goes from In review to Done

#### Scenario: A dangling PR link is corrected

- **WHEN** the project has at least one completed member, all other members are completed or canceled, and a required merge read confirms a linked PR is absent
- **THEN** the item is Missing with “Linked PR missing” and its ref until the link is removed from a current authoritative read or the PR becomes readable

#### Scenario: A merge read fails alongside a dangling link

- **WHEN** the project has at least one completed member, all other members are completed or canceled, and one required merge read fails and another confirms a PR is absent
- **THEN** the item is Missing and the failed read is requested again

#### Scenario: A merged PR has no delivered revision in its read result

- **WHEN** the project has at least one completed member, all other members are completed or canceled, and a required PR read confirms a merge but cannot supply its delivered revision
- **THEN** the merge read is failed, the item is not Done, and the read is requested again

#### Scenario: A member leaves the Linear project

- **WHEN** an authoritative complete membership read omits a previously listed issue
- **THEN** the issue leaves membership, while a listed issue confirmed absent gives Missing

#### Scenario: Reopening participates in Linear progress

- **WHEN** a previously completed member reopens into mapped review, then moves to an unstarted state with its reopen transition recorded
- **THEN** the item first shows In review, then In progress if there is no other open review member

#### Scenario: An unstarted cancellation adds no progress

- **WHEN** an unstarted issue is canceled while another unstarted issue remains open
- **THEN** the item is Not started

#### Scenario: A missing review mapping falls back to the In Review name

- **WHEN** an open member's team has no configured review mapping and its current workflow state is named In Review
- **THEN** the item is In review and its evidence shows no “Review state not set”

#### Scenario: A new link is found after Done

- **WHEN** an item with at least one completed member was Done and a current link read finds a new PR for a completed member
- **THEN** the item is In review until a merge read applies to the new link

#### Scenario: A shared PR has evidence for only one member

- **WHEN** two completed members link to the same PR and its merge read is current for only one member
- **THEN** the item is In review until the read is current for both members

#### Scenario: A missing PR is read again

- **WHEN** a required PR was confirmed absent and its link remains
- **THEN** the scheduled refresh reads it again and evaluation uses the new outcome

### Requirement: Cairn derives staleness, owner, and next step

Cairn SHALL compute staleness from the source change time of the last observed progress, explicit evaluation time, and the configured neglect window for the importance tier. Before the first progress event, count the neglect window from registration. After that, use the source change time of the latest start, move into review, completion, reopening, or merge. Cancellation, description edits, and repeated reads leave the window unchanged. Retrieval time and edits unrelated to progress, such as a description change, SHALL leave the progress time unchanged. It SHALL derive ownership from current lane or orchestrator assignment evidence, except that an orchestrator the operator named leads the project whatever the assignments show, and name the next step. A ticket that no plan on its connection names SHALL be judged from its project's current ticket read alone, and SHALL follow the plan's candidates by issue priority, then by key. For a project without a plan the candidates SHALL be those ready tickets; where lanes were never set up it SHALL select the first open member by issue priority with a deterministic tie-break. For a project with a plan the candidates SHALL be the ready tickets with nobody on them, or, where lanes were never set up, the ready tasks' tickets; a task without a ticket SHALL never be next. Candidates SHALL go in this order: the tasks the plan's `next` list names, in its order; then the longest chain of unfinished tasks behind, counted in tasks; then the larger class; then plan order. The step SHALL say why, as data. It SHALL name no ticket and read "not read" when the plan or the project's tickets have no current read, the ready answer is in doubt, or a ticket it cannot judge would come before the first candidate. With no candidate and everything read, it SHALL say what the first open task that nobody works on waits for. The project status text in Linear SHALL leave the next step out for a project with a plan. It SHALL mark an open member blocked while a blocked-by relation in the current membership read names an issue that is neither completed nor canceled, and show each blocking issue. It SHALL also mark a member that has not started blocked while its task in a current keel read has an earlier task that is confirmed open, and show each such task. An earlier task in an unknown state, or a keel read that failed or is stale, SHALL mark nothing. The number of blocked members SHALL count each member once, and the page, the CLI and the list of blocked members SHALL use the same members. Blocked members do not change the item state. The same inputs SHALL produce the same outputs.

#### Scenario: Fetching unchanged work leaves it stale

- **WHEN** a refresh returns unchanged progress after the item's configured neglect window, even if a description edit advanced the source record's general update time
- **THEN** the stale indication remains even though the fetch succeeded

#### Scenario: A member is blocked by another issue

- **WHEN** an open member has a blocked-by relation to an issue that is still open
- **THEN** the item shows that member as blocked with the blocking issue's identifier
- **AND** the member stops showing as blocked once a current read shows the blocking issue completed or canceled, or the relation removed

#### Scenario: A member waits only for an earlier task of the keel

- **WHEN** a member that has not started has a task whose earlier task is open, and Linear has no blocked-by relation between them
- **THEN** the item counts that member as blocked and shows the earlier task
- **AND** it stops counting the member once the member starts, the earlier task is finished, or the keel read is no longer current

#### Scenario: Priorities and assignments change

- **WHEN** the highest-priority open member closes and the current owner assignment disappears
- **THEN** for a project without a plan the next ready ticket by priority becomes the next step and the item shows Unowned
- **AND** an item with no open members has no next step

### Requirement: A keel task can wait for an outside event

A row of the keel block MAY carry `waitsFor`, the outside event the task waits for, as one line of 1 to 200 characters after trimming. Cairn SHALL read null as no wait and SHALL reject the whole keel for any other value. An open task with `waitsFor` SHALL NOT be ready until an accepted keel read no longer has the field; Cairn SHALL NOT decide by itself that the event happened. The field SHALL leave dependencies and waves unchanged. `cairn tracked-work may-start` SHALL judge a ticket by the board's readiness rule, on the plan and Linear read when asked. A ticket without a row whose project is on the board SHALL be judged on its own blockers and description; one without a project, one whose project is off the board and one in triage SHALL NOT. More than one page of blockers SHALL be not read unless the first page holds an open one. The lane check SHALL refuse a start on a complete `waits-for-task`, `waits-for-blocker` or `waits-for-event` answer, and on an open blocker that it reads in Linear. A `not-in-plan` answer SHALL admit the start with one line that says so. Every other answer of the command, `finished` included, SHALL admit the start. The check SHALL send each answer as `plan.answer`, one word from the list in the telemetry contract. Such a task SHALL get no part when free lanes split its wave, and SHALL NOT be reported as a task without a ticket.

The page SHALL show the event on waiting and in-flight tasks and never on done ones, and `cairn tracked-work show` SHALL print it for each waiting task.

#### Scenario: A task records a wait

- **WHEN** an open task's prerequisites are finished and its row says `"waitsFor": "three green nights"`
- **THEN** the task is waiting, not ready, and the page shows "Waits for: three green nights"
- **AND** its ticket, while not started, is not the next step

#### Scenario: A task waits for an event and a prerequisite

- **WHEN** a task with `waitsFor` also has a prerequisite that is not finished
- **THEN** the page shows both the open prerequisite and the event
- **AND** the task stays waiting after the prerequisite finishes

#### Scenario: Somebody clears the wait

- **WHEN** `waitsFor` is removed from the row, the keel is read again, and the prerequisites are finished
- **THEN** the task is ready and the page no longer shows the event

#### Scenario: Work started or finished before the wait was cleared

- **WHEN** the ticket of a task with `waitsFor` is started
- **THEN** the task is in flight and still shows the event
- **AND** once the ticket is completed or canceled the task is done and shows no event

### Requirement: A keel block can name the tasks that go first

The keel block MAY carry `next` beside `tasks`, a list of task numbers that go first. Cairn SHALL read a missing field, null and an empty list as an empty list. It SHALL reject the whole keel for a list that names a task twice (`repeated-next`) or a task the plan does not have (`unknown-next`), naming the task, and as `invalid-block` for any other value; a ticked task MAY be in the list. The list SHALL NOT change the plan, its waves or its ready tasks, and the board SHALL store it with the plan and use it only to order the next step. The keel log check SHALL ask for an `order` line when the order of the open tasks in the list changed, comparing both lists without ticked and removed tasks and reading old task numbers under their new ones.

#### Scenario: The list changes

- **WHEN** a change puts the open tasks of `next` in another order, adds one to the list or takes one out, and the log gains no `order` line
- **THEN** the check asks for an `order` line naming the first task where the old and new lists differ

#### Scenario: A listed task is finished, removed or renumbered

- **WHEN** a task in `next` is ticked, leaves the plan or gets a new number, and the order of the others is the same
- **THEN** the check asks for no `order` line

#### Scenario: The list names an unknown task

- **WHEN** `next` names a task that is not in the plan
- **THEN** the whole keel is rejected as `unknown-next` with that task

### Requirement: The board names the blocking links that a plan does not have

A plan SHALL be the one owner of the dependencies between its tasks. The page SHALL list a Linear blocking link between two tickets of the plan only when both tickets are open and the plan does not have that dependency, directly or through other tasks, and SHALL say whether the plan has no order between the two or the reverse one. A task without a ticket SHALL count as a step between two tasks. A dependency that only the plan has, and a link to a ticket outside the plan, SHALL give no line. The newest read that knows the blocker, matched by issue ID across tracked projects and outside tickets, SHALL decide whether it is open (for both closing and reopening) and SHALL give the blocker's current key. Tickets SHALL be matched by the plan's rows, even when another tracked project holds one of them, and links without a current read SHALL give no line. While the plan or the project's own membership has no current read, the page SHALL say the check was skipped and SHALL NOT show an empty list. Cairn SHALL NOT change the plan or the link: the crew that owns the project puts the dependency into the plan or removes the link.

#### Scenario: Only Linear has the dependency

- **WHEN** a current read shows that CAI-1 blocks CAI-2, both are open, and the plan has no order between their tasks
- **THEN** the page shows "CAI-1 blocks CAI-2 only in Linear"
- **AND** the line goes once the plan has the dependency, the link is removed, or either ticket is finished

#### Scenario: The plan has the reverse order

- **WHEN** Linear says CAI-1 blocks CAI-2 and the task of CAI-1 depends on the task of CAI-2, directly or through other tasks
- **THEN** the page shows "CAI-1 blocks CAI-2 in Linear, the plan has the reverse"

#### Scenario: Two reads disagree about the blocker

- **WHEN** the project's own read shows CAI-1 open, and a newer read of the project that holds CAI-2 shows CAI-1 finished in the link
- **THEN** the page shows no line for the link
- **AND** when the own read is the newer one and shows CAI-1 open again, the line stands

#### Scenario: The plan reaches the blocker through a task without a ticket

- **WHEN** Linear says CAI-1 blocks CAI-2, and the task of CAI-2 depends on a task without a ticket that depends on the task of CAI-1
- **THEN** the page shows no line for the link

### Requirement: The operator names a project's orchestrator

Cairn SHALL let the operator and the director named on the Operator asks page name the orchestrator of a tracked project, or none. It SHALL store the exact agent name, never a machine, without changing the item version. It SHALL refuse the write from every other lane, a setup host, automation, and a revoked or expired connection. The answer to the director SHALL give the name's state. Agents SHALL be able to read the name and its state. Cairn SHALL record who last set or cleared the name, keep that record when the name is cleared, and show it in the project's detail.

Everything that asks which orchestrator a project has SHALL use the stored name first and the orchestrator of the running lanes only while no name is stored. Cairn SHALL look the name up among the agents of every machine, by an agent's name or, after a restart cleared it, by its restored name, whatever the agent's role, and report one state:

| State | Evidence |
| --- | --- |
| Running | One agent has the name. |
| Ambiguous | Several agents have the name. |
| Unknown | The fleet could not be read, or no agent has the name while a connected machine has no current roster. |
| Not running | No agent has the name otherwise, an offline machine's agents included. |

A notice about the project SHALL go to the named orchestrator while it runs, wait while its state is unknown, and go to the director when it cannot be reached, naming it and the reason. It cannot be reached when it is not running or ambiguous, or when two rounds that could judge it found it without a session; a round that could not judge it counts for neither side, and a refused message proves nothing. The director SHALL also get one copy of a ticket a day after the project's orchestrator was told of it, if the ticket is still outside the plan, or still ready with nobody on it. When the orchestrator cannot be reached, the notice SHALL name only tickets no orchestrator was told of and those told a day ago or more. Only a project of a crew the director directs SHALL go there; any other project's notice waits for its orchestrator. A lane that another orchestrator leads SHALL be shown with that orchestrator's name and SHALL NOT change the stored name.

The name SHALL stay until the operator or the named director clears it or the project is removed. An initiative sync that drops a project keeps a project with a name, so the name stays.

A tracked initiative SHALL group each listed project that is already tracked and has no group, without changing its orchestrator, plan, tier, record of who added it or reads. It SHALL NOT newly track a project that Linear says is completed, canceled, archived or trashed; a tracked one stays. A project is the same by its slug ID, its Linear UUID or its stored canonical ID, and SHALL NOT stand on the board twice through a take-in or a registration. A project listed by two tracked initiatives SHALL stay with the one that has it, the first added one first; when that one lets go, the other SHALL take it at its next read, unless it is finished. When an initiative drops a project or is removed, a project that was tracked on its own, or has an orchestrator, a plan source, a changed input or a place in the board setting, SHALL only lose its group and counts as tracked on its own from then on; any other SHALL be removed. Cairn SHALL record who added each initiative.

#### Scenario: A named orchestrator is not running

- **WHEN** the operator named an orchestrator, no agent has that name, every connected machine has a current roster, and another orchestrator's lane works on the project
- **THEN** the page and the CLI show the stored name as not running, and the lane shows its own orchestrator
- **AND** a notice about the project goes to the director and names the stored orchestrator

#### Scenario: A crew leaves a ticket outside the plan for a day

- **WHEN** the running orchestrator of a directed crew was told of a ticket a day ago and the ticket is still outside the plan
- **THEN** the director gets one copy that names the ticket, and no other copy while the ticket waits

#### Scenario: Nobody starts a ready ticket

- **WHEN** a ticket was ready with no lane and no open pull request for 6 hours, no open question names it, none of its pull requests is merged, and the setting is "send"
- **THEN** the project's one notice of the hour names it beside the tickets outside the plan, to the crew twice, a day apart, and to the director once
- **AND** a ticket that gets a lane or a pull request, is blocked or finishes, and later waits again, is told as new after 6 hours

#### Scenario: The ready ticket notices are only logged

- **WHEN** the setting is "log" (the default)
- **THEN** the host's log records once per notice what would be sent and to whom, and nothing about ready tickets is sent or stored as told

#### Scenario: The operator clears the name

- **WHEN** the operator sets the orchestrator to none
- **THEN** the project shows the orchestrator of its running lanes, marked as coming from them

#### Scenario: A lane tries to name the orchestrator

- **WHEN** a lane or an orchestrator that is not the named director sends the write with its own pane ID
- **THEN** Cairn refuses it and the stored name is unchanged

#### Scenario: The named director clears the orchestrator

- **WHEN** the named director sets the orchestrator to none
- **THEN** the project has no stored name and its detail says that the director set it last

#### Scenario: A machine's roster is out of date

- **WHEN** no agent has the stored name and a connected machine's roster is stale
- **THEN** the state is unknown and a notice waits

### Requirement: An unconfirmed lane start keeps its ticket

The host SHALL save a lane start's ticket before it sends the start to a machine. For a ticket, it SHALL list the starts that are still being sent and those that are not confirmed, and count the open starts whose ticket was not recorded. Only proof about the same start ends it.

#### Scenario: The host restarts before a start is confirmed

- **WHEN** a lane start for a ticket gets no answer and the host restarts
- **THEN** the ticket still has an open start, with its machine, its time and the reason once there is one, until that start is confirmed or proved ended

### Requirement: Linear receives the project mirror

Ticket status SHALL remain authoritative in Linear. Cairn SHALL own the derived tracked-item state and mirror it one way to the Linear project through its status and a project update. Incoming mirror fields SHALL NOT drive evaluation. The Linear driver MUST confirm both writes before reporting synchronization and reconcile partial or uncertain results on retry.

After a successful read of `.cairn/workflow.json` enables `onMerge` for the project, Cairn SHALL apply it once per later linked merge in that repository when a fresh Linear read confirms that the ticket still belongs to the project and its current completed status was set by the GitHub integration at or after the merge. The project override SHALL take precedence and still requires a successful file read. The target SHALL be a completed status in the ticket's team. Cairn SHALL record the intended write before sending it, read Linear back, keep the confirmed change time when its own write is read back, and show retryable failures and unconfirmed history on the project page and in the CLI. A waiting move SHALL hold the project's Done mirror for at most two refresh intervals. Every reader of ticket moves SHALL filter by trigger so rows of another trigger do not trigger merge reads, problem text, or mirror holds.

When `postMerge.deploySource` is `{"kind":"release"}` and `onDeploy` differs from `onMerge`, Cairn SHALL read up to 100 published, non-draft, non-prerelease GitHub releases with a commit in a separate query on full passes, at most once per repository and refresh interval, and store the repository's base commit, handled release IDs, contained commits from paginated commit comparisons, and each project's enabled time under the repository's first linked name without writing to Linear. A paginated list with another page SHALL NOT be treated as complete and SHALL NOT advance the base past unseen releases. The first complete read SHALL seed the base at the merge base furthest ahead on the default branch among all counted releases (or the default branch head when complete and empty) and mark those releases handled without storing commits; each later release SHALL commit oldest publication first (ID breaking ties) up to a fixed cap per pass with a base check, advancing the base only to a merge base with the default branch that is ahead of the old base or taking that merge base when the old base is no longer on the default branch, resetting the base without commits on an unknown base or over-cap range, marking an uncomparable tag handled without commits and with a note so later releases continue while retrying transient failures, leaving handled releases unchanged when tags move or vanish, keeping missing-commits notes across passes, and reporting configuration notes, read failures, truncation, incomplete comparisons, or missing-commits notes on the project setting line.

Each mirror write SHALL carry the derived result version. The driver SHALL serialize writes per project, skip queued stale versions, and confirm that the current version owns both writes before reporting synchronization.

#### Scenario: A newer result arrives during an older mirror write

- **WHEN** a newer result is queued while the older result is being written
- **THEN** the driver finishes the in-flight write before applying the newer result
- **AND** the older result cannot be reported synchronized as the current result

#### Scenario: Only the status change succeeds

- **WHEN** Linear confirms the status change but the project update response is lost
- **THEN** the mirror is pending until the update is confirmed
- **AND** a retry reconciles the existing update before writing another one

#### Scenario: The Linear project status is changed by hand

- **WHEN** the mirrored project status changes in Linear without a change in the underlying evidence
- **THEN** Cairn's derived state stays the same and the driver reconciles the project mirror

### Requirement: Operator and orchestrators share a tracked-work view

The static web client SHALL show the tracked projects, operator wording, importance, state, owner, staleness, next step, blocked members with their blocking issues, evidence, and mirror status through the sidecar. While no Linear mirror is configured, the client SHALL NOT list it as not set up. Interface messages SHALL use one short clause. The CLI SHALL list and show the same projects and SHALL NOT change them, except that `cairn tracked-work restore` puts back a whole saved store while the sidecar is stopped. Only the operator, on the page, and the named director register a project or name its orchestrator; other orchestrators only read. The operator's repeated registration keeps the project's group, marks it as tracked on its own, and MAY set its keel source; an unreadable keel source SHALL be refused before anything is written. No page, command or message changes the words, the tier, the done check or the abandonment of a tracked project yet. The store's update path SHALL accept them, with an explicit operator abandonment input, for a future caller. Updates SHALL validate the ref, tier, and done check before writing and refuse direct edits to derived fields.

The project ref SHALL be immutable after registration. Cairn SHALL refuse an update that changes the ref before writing. Tracking a different project requires registering a new item.

Item input updates SHALL compare the caller's item version with the stored version in the same write. A stale update SHALL return a conflict so the caller can reread and retry without overwriting the accepted change.

#### Scenario: Two updates start from the same item version

- **WHEN** two updates based on the same item version reach the store
- **THEN** one update is accepted and the other receives a conflict without changing the stored inputs

#### Scenario: An update tries to change the project ref

- **WHEN** an update has the current item version and a different project ref
- **THEN** Cairn refuses the update and the stored item is unchanged

#### Scenario: No director is named

- **WHEN** the operator adds a project on the page while no director is named
- **THEN** the project is tracked, and orchestrators can read it through the CLI
- **AND** an agent's request to add a project is refused

#### Scenario: A started ticket has a linked pull request

- **WHEN** a started ticket links to a ready pull request with checks pending
- **THEN** the page and summary carry the PR and its pending checks on the ticket row
- **AND** they show failure after a second ready read on the same commit at least one poll later, and show unknown checks when the latest confirmation is more than ten minutes old
- **AND** removing the link or leaving the started category removes the PR status from the row
- **AND** completion uses the existing merge evidence for delivery

#### Scenario: Many projects have started pull requests due together

- **WHEN** thirteen projects with one repository owner have pull request status due at the same poll
- **THEN** one GitHub call carries up to fifty of their pull requests, each asked once however many projects link it
- **AND** every project's checks stay current, even while a Linear read fails or hangs, or another owner's read fails
- **AND** an answer is stored only while a tracked, connected project with a started or ready ticket still links the pull request

#### Scenario: An update supplies a state override

- **WHEN** an update attempts to set Done without evidence or supplies an invalid done check
- **THEN** the update is rejected and the stored item is unchanged

### Requirement: The board shows how long merged pull requests took

The Tracked work page SHALL show, above the projects, one line for each number over the last seven days, and no line for a number that has no source. The first number SHALL be the time from opening to merge, as the median and the slowest tenth (nearest rank), over every tracked project and not only the selected one. It SHALL count the pull requests linked to a ticket, finished or not, each one once by its repository and number, and only those whose merge time is within the seven days before the page was built. It SHALL come from stored observations: opening the page SHALL send no request to GitHub. The page, `cairn tracked-work show`, its JSON and both answers of the director's board read SHALL carry the same values, in the same words where they show words. On the page the line SHALL open to its detail, on a phone too.

The line SHALL say how many of the pull requests it could measure, and why the others are left out: no opening time, times not known, in a repository without access, or not read. It SHALL say that it is incomplete when a membership, link, merge or status read that can still change the last seven days is unread, failed or past its limit, and SHALL give the time of the oldest good one of those reads. A ticket done before the window SHALL count for neither, and its pull request SHALL count only when it was read as merged inside the window. While a done ticket's pull request has no good merge read, a stored status read that saw it merged SHALL stand in for it. A done ticket's links SHALL be settled, at any age, once a good read of them began after the ticket was done. A pull request in a repository that the host may not read, and never read, SHALL be left out as "in a repository without access" and SHALL NOT make the line incomplete; one that was read before keeps that read, and its refusal is a failure.

#### Scenario: Fewer than ten pull requests have a duration

- **WHEN** nine merged pull requests in the window have both times
- **THEN** the line says that there are too few to tell and gives no median or percentile

#### Scenario: Nothing merged, or nothing read

- **WHEN** no pull request merged in the window and every read is current
- **THEN** the line says "none merged"
- **AND** when a read is missing instead, it says "not read"

#### Scenario: A pull request has no opening time

- **WHEN** a merge was stored before the opening time was read, or GitHub's opening time is unusable
- **THEN** the merge evidence stands and the pull request is counted as having no opening time
- **AND** the merge is not read again for it

#### Scenario: Reads of one pull request disagree

- **WHEN** one read says merged and another says open or closed
- **THEN** the pull request counts once, as merged
- **AND** when two reads give different merge times, its times are not known

#### Scenario: A ticket leaves the started and ready ones while its pull request is open

- **WHEN** no poll reads the pull request any more
- **THEN** the project's next pass reads it again, within the budget for status reads, until it is merged or closed
- **AND** while its last read is past the limit it counts as not read
- **AND** one whose status was never read is read by such a pass too

#### Scenario: Old history cannot change the window

- **WHEN** a ticket was done before the window and its links or pull requests are old, unread or refused
- **THEN** the line is not incomplete because of them, and they are not in its count or its oldest read

#### Scenario: The host may not read a repository

- **WHEN** a ticket done inside the window links a pull request whose repository refused every read
- **THEN** the pull request is counted as "in a repository without access" and the line is not incomplete because of it

### Requirement: The board shows what the reviews of merged pull requests took

The second line above the projects SHALL be the review tokens of the pull requests that merged in the last seven days, the same pull requests that the opening to merge number takes as merged. It SHALL give three medians and never one sum: new input, cached input and output. New input SHALL be the stored input without its cached part, and SHALL be unknown for a seat run without a stored pool. Every finished review round of the pull request SHALL count, also one from before the window, and a round that a later record replaced SHALL count once. When a median rests on a pull request with an unknown run, the line SHALL say "at least" once, before the three medians, and the JSON SHALL mark each of them. The line SHALL say on how many of the pull requests it rests, and its detail SHALL give why the others are left out, how many more have no known merge because their repository gives no access or because they are not read, how many of the seat runs were counted, how many rounds of the window in those repositories name no pull request, and what is never counted: the judge, Claude's cache writes, and seats without a meter. The page, `cairn tracked-work show`, its JSON and the director's board read SHALL carry the same values.

The host SHALL ask the review store for them in requests of their own, at most 200 pull requests each and one at a time, and SHALL store the answer apart from the last rounds of the open pull requests, whose read SHALL NOT fail, wait or lose its answer because of this one. It SHALL read the whole window again every hour, and at the next five-minute check when a merged pull request has no answer or a part of the last read failed, also when no pull request is open. Opening the page SHALL send no request to the review store or to GitHub.

`cairn tracked-work review-tokens`, with `--json` too, and the director's board read SHALL list the merged pull requests, newest merge first and at most 200, with the number left out, each with its three counts, its counted and uncounted runs and its gap. The list SHALL say when some merges could not be read, also when it is empty. The page's summary SHALL never carry this list.

#### Scenario: A count is not known

- **WHEN** the store does not know the repository, or a pull request has no round, or none of its runs has token counts
- **THEN** the pull request is left out of the medians under that reason, and none of the three reads 0

#### Scenario: One of a pull request's seats reported no tokens

- **WHEN** the other seats of its rounds have counts
- **THEN** its counts enter the medians, the line reads "at least" once, and the JSON marks all three medians

#### Scenario: A part of the read fails

- **WHEN** one request of a read fails and another is answered
- **THEN** the pull requests of the failed one keep their last good answer, and the line says that it is incomplete

#### Scenario: Few pull requests, or no answer yet

- **WHEN** fewer than ten merged pull requests have all three counts
- **THEN** the line says that there are too few to tell and gives no median
- **AND** before the review store was ever asked, the board shows no such line

### Requirement: The board shows what the build sessions of merged pull requests took

The third line above the projects SHALL be the build tokens of the same merged pull requests: the tokens that agent sessions used while they held the pull request's ticket, up to the merge. It SHALL follow the rules of the review line: three medians and never one sum, at least ten counted pull requests, and "at least" when a counted pull request has a session that is not counted in full. Review and build tokens SHALL never be added up. The page, `cairn tracked-work show`, its JSON and the director's board read SHALL carry the same values, and the list of merged pull requests SHALL give the build counts of each one beside its review counts.

A pull request SHALL count only when it is the one pull request of its ticket, leaving out those closed without a merge, and no second ticket links it. A link read that is missing or old, and a linked pull request whose state was never read, SHALL be a doubt and never mean that there is no other pull request or no second ticket. What is not counted SHALL be named with its reason and never read 0: for a pull request, several tickets, several pull requests, links not read, no known merge time, no session, no counts, or not read; for a session, a kind without a reader, a file that is missing, unreadable or without use, not reached in time, a machine that is off or needs an update, no session reported, seen only once, a part not read, or time on an unknown ticket. The detail SHALL say that Codex sub-agents and codex exec runs are not counted.

The host SHALL ask the machines on a timer of its own and never when the page opens, with one request to a machine at a time, and SHALL store the answers. The reads of the reviews and of the open pull requests SHALL go on when this one fails or gets no answer. An answer SHALL be final when it is counted in full and was asked for at least one hour after the session's last time on the ticket; when that last time moves, the session SHALL be asked about again. Every other session SHALL be asked about again while its pull request is in the window, at most once an hour, and a failed ask SHALL keep the last good answer and name the failure. After a request without an answer, the rest of that machine's sessions SHALL wait for the next five-minute check.

#### Scenario: A session worked on two tickets, or went on after the merge

- **WHEN** a session held another ticket for a time, or still held this one after its pull request merged
- **THEN** only its times on this ticket before the merge are asked for, as spans in time order that do not overlap

#### Scenario: A session was moved to another machine

- **WHEN** the session table has rows of one session on two machines
- **THEN** each machine is asked for its own times, no time is asked for twice, and the session counts once

#### Scenario: A machine is off and comes back

- **WHEN** a session's machine is not connected, and connects again while the pull request is in the window
- **THEN** the session is named as on a machine that is off, and the next five-minute check asks for it

#### Scenario: A ticket has no session

- **WHEN** no row of the session table names the ticket before the merge
- **THEN** the pull request is left out as one with no session known

### Requirement: The host measures how long a question waited for the director

The host SHALL record with each delivery between the director and another agent that agent's Cairn ID and whether the sender marked the message as needing an answer, as not needing one, or did not say. It MUST NOT read the message text for this and MUST NOT match an asker by name. A question is a message to the director that was marked as needing an answer. The director's first later message to that asker answers each of its open questions, each with its own wait. The tracked-work numbers SHALL give the count, median and longest wait of the questions answered in the last seven days, the open questions apart with the age of the oldest, and how many messages of those days could not be judged. A question and its answer SHALL leave the numbers together: nothing older than the delivery records' retention time of 30 days is read, so an open question leaves the count after 30 days. With no director named, the number SHALL say so and give no count. Only the director the board names takes a question and answers it, whoever else holds the role. The number SHALL say from when messages were marked, or that none was yet. No line for this number is shown on the page yet.

#### Scenario: Two questions before one answer

- **WHEN** an agent asks twice and the director then writes to it once
- **THEN** two questions count as answered, each with its own wait

#### Scenario: A message that needs no answer

- **WHEN** a message to the director is marked as needing no answer
- **THEN** it is neither a question nor counted as not judged

#### Scenario: The sender did not say, or has no Cairn ID

- **WHEN** a message carries no mark, or a question comes from an agent with no Cairn ID
- **THEN** it counts as not judged, and with no marked question there is no median

#### Scenario: New sessions

- **WHEN** the director or the asker starts a new session, or the asker moves to another machine, before the answer
- **THEN** the answer still closes the question

#### Scenario: An old question

- **WHEN** a question is older than the retention time, answered or not
- **THEN** neither it nor its answer is counted

#### Scenario: No director is named

- **WHEN** no director is named, also where an agent holds the director role
- **THEN** the number says so and gives no count

#### Scenario: Another agent holds the director role

- **WHEN** an agent that holds the role and is not the named director writes to an asker
- **THEN** the asker's question stays open

#### Scenario: The records cannot be read

- **WHEN** the host cannot read its delivery records
- **THEN** the number says it was not read and gives no count

### Requirement: The host counts merges at a commit that nobody reviewed

With the merge of a pull request the host SHALL store the pull request's own last commit, never the squash commit, beside the merge agreement and never as part of it. It is stored with the first read of the merge, as null when GitHub gives none. A stored merge without it SHALL NOT be read again, and its commit stays not known. A status read's head SHALL NOT stand in for it.

The board's numbers SHALL place every pull request merged in the last seven days, chosen as for the other numbers, in exactly one of five counts: merged at the reviewed commit, merged at another commit, never reviewed, commit not known, or review result not recorded. The round that counts SHALL be the last one recorded at or before the merge among those that no later record replaced. A round that started before the merge and was recorded after it SHALL NOT count. The commit is not known when the host has no head for the merge, when the round names no full commit, or when the merge time is not known and there is a round.

The numbers SHALL read "not read", with no counts, when the newest read of the review store did not succeed in full or has no answer for a merged pull request, and when no pull request is seen to have merged while a merge read is missing. Merges that could not be read SHALL be said beside the counts. The page shows no line for these numbers yet, and nothing is started, sent or merged.

#### Scenario: The approval arrives after the merge

- **WHEN** a pull request merges and the round that approves its head is recorded afterwards
- **THEN** that round does not count, and the pull request is placed by the rounds recorded before the merge, or as never reviewed

#### Scenario: A commit is pushed after the last review

- **WHEN** the last round recorded before the merge judged another commit than the pull request's own last commit
- **THEN** the pull request counts as merged at another commit

#### Scenario: A merge stored before the head was read

- **WHEN** the host holds a merge without the pull request's own last commit
- **THEN** the pull request counts as commit not known, if it has a round
- **AND** the merge is not read again

#### Scenario: The review store cannot be read

- **WHEN** the newest read of the review store failed
- **THEN** the numbers say "not read" and give no count

### Requirement: The host keeps each open pull request's last review round

While the board has an open pull request, the host SHALL ask the review store every five minutes, one request at a time, for the last finished review round of each one, also when no project is active. The answer SHALL carry the round's number, its result, the commit it judged, its time, its worst open finding and what its open findings touch, and no review text. A round belongs to a pull request by its repository and recorded number; its label counts only when no number was recorded and the label names exactly one. Rounds that the review-bot sweep wrote and rounds that a later record replaced SHALL NOT count. Only the host SHALL be able to ask for this read, and a request for more than 1,000 pull requests SHALL fail with a named reason. The host SHALL store the last good answer with its time and the pull requests it covers.

A corrected record that names no pull request SHALL take that of the nearest round it replaced in the same repository. One without a seat start of its own SHALL take the first seat start among the rounds it replaced, else the earliest record time. Its result, commit and findings SHALL be its own.

A finding SHALL be open unless it was judged a false positive or a hallucination. The worst open finding SHALL be critical when an open finding is marked critical, else "not recorded" when an open finding does not say whether it is critical, else the highest severity. What the open findings touch SHALL come from a fixed set (security, keys, money, concurrency, data migration), with "not recorded" added when an open finding does not say. "None" and an empty list SHALL be given only for a round with a recorded result, at least one seat that reviewed, the caller's own review not counted, and a stored list of findings; any other round without an open finding SHALL read "not recorded" for both, and so SHALL a row the host stored before this was read. A stored list of findings that cannot be read SHALL fail the read. Both answers describe one round at its commit and SHALL clear nothing by themselves, and a round without a recorded result SHALL never clear an earlier one.

#### Scenario: The newest round has no stored result

- **WHEN** a pull request's newest round was stored without a result
- **THEN** the answer gives that round's number and commit with "result not recorded", never an earlier round's result

#### Scenario: A round that ships has an open critical finding

- **WHEN** a pull request's last round is SHIP and one of its open findings is marked critical and touches security
- **THEN** the answer gives SHIP with critical as the worst open finding and security as what it touches, and no text of the finding

#### Scenario: A round without a result has only closed findings

- **WHEN** a pull request's last round has no recorded result and every finding was judged a false positive
- **THEN** the worst open finding and what the findings touch both read "not recorded", never "none"

#### Scenario: An earlier round is corrected late

- **WHEN** a corrected record of round 1 is stored after round 2
- **THEN** round 2 stays the last round

#### Scenario: The review store cannot be read

- **WHEN** a read fails after a good one
- **THEN** the last good answer stays with its age, and the failure is recorded
- **AND** a pull request that the last good read did not ask for reads "not read yet"

#### Scenario: A new commit arrives after the round

- **WHEN** the confirmed head commit is not the commit the last round judged
- **THEN** the round reads as judged on another commit, with no extra read of the review store
- **AND** without a confirmed head commit it reads that the current commit is unknown

### Requirement: The board shows each pull request's last review round

The page and `cairn tracked-work show` SHALL show the stored last round of each open pull request in the same words: its number and result, that it judged another commit than the current one, or that the current commit is unknown, which holds too for a commit last read too long ago. "Not read yet", "No review yet" and "Could not be read" SHALL be different texts. A merged or closed pull request SHALL show none of them. A round whose result was not recorded SHALL be left out while the current commit is unknown, also behind a failed read; with a known commit it still reads "result not recorded".

#### Scenario: A read fails after a good one

- **WHEN** the latest review read fails after a good one
- **THEN** each open pull request keeps its last round, with "(could not be read again)", unless it is left out by the rule above
- **AND** a finished ticket's pull request still reads "current commit unknown"

#### Scenario: A round without a result and without a current commit

- **WHEN** an open pull request's last round has no recorded result and its current commit is unknown
- **THEN** its row shows no review round

### Requirement: The host keeps which agent session worked on which ticket

From the agent lists it already holds, the host SHALL store one row per machine, agent kind, session and ticket reading, with the first and last time it was seen. The reading SHALL be the ticket key, "none" when the agent is proved to have no ticket, or "unknown", and SHALL NOT come from a name. A changed reading SHALL begin a new row, also when it goes back to an earlier ticket. A machine without a current list SHALL change nothing. Rows last seen more than 90 days ago SHALL be deleted. A file that cannot be used SHALL be reported once, SHALL NOT stop the host, and SHALL read "unavailable", never as an empty list.

#### Scenario: A session goes to another ticket and back

- **WHEN** a session works on one ticket, then on a second one, then on the first again
- **THEN** it has three rows, and each earlier row ends when its reading was last seen

#### Scenario: The host restarts while a session works

- **WHEN** the host restarts and the same session is listed with the same ticket
- **THEN** its row goes on, and no second row begins

### Requirement: A machine answers how many tokens a session used in given times

On the host's request, a machine SHALL count the tokens that named Claude and Codex sessions used inside given time spans, and change nothing. The answer SHALL have one entry for each session, in the order asked. An entry SHALL hold new input, cached input and output as three numbers, never as one sum, with the time the session's files were last written, or else one reason why there is no count: no reader for this kind, file missing, file unreadable, no use recorded, or not reached. A file that records no use SHALL never count as 0. A count that may lack use, because a sub-agent's file or folder could not be read or because a use line at the end of a file was cut off, SHALL be marked as partial; a file whose only use line was cut off SHALL read "file unreadable". No text of a conversation and no path SHALL leave the machine.

A Claude message SHALL count once, from the last line that carries its ID, and the session's sub-agents SHALL count by the same spans, at any depth below the session's own folder and without following a linked folder. A Codex session SHALL count as its running total at the end of a span less the total at its start. Its sub-agents and `codex exec` runs are sessions of their own, and a total that a sub-agent took over from its parent SHALL NOT count as its use.

#### Scenario: A session worked on a ticket twice

- **WHEN** the host asks for a session with two spans, and the session was also used before, between and after them
- **THEN** only the use inside the two spans counts

#### Scenario: Nothing was used inside the spans

- **WHEN** a session's file records use, but none inside the spans
- **THEN** the count is 0

#### Scenario: A sub-agent's file cannot be read

- **WHEN** a Claude session's own file can be read and the file of one of its sub-agents cannot
- **THEN** the entry has the count of the files that could be read and is marked as partial

#### Scenario: A sub-agent's file lies in a deeper folder

- **WHEN** a Claude session has one sub-agent file in its sub-agent folder and one in a folder below that
- **THEN** both count

#### Scenario: The last use line was cut off

- **WHEN** the last line of a session's file is a use line that was cut off, and nothing else was used inside the span
- **THEN** the count is 0 and is marked as partial

#### Scenario: The time runs out

- **WHEN** the request's time ends while a session's file is being read
- **THEN** the sessions counted before it keep their numbers, and it and those after it read "not reached"

### Requirement: The review store keeps each approach check with its tickets

`cairn review-panel --mode approach` SHALL print a second-round (R2) check first and store it after that, with every ticket it names, the asked seats with each one's word or a fixed reason for none, whether the run was complete, and the time it ended. The first and third rounds and isolated runs SHALL NOT be stored, and no text of a seat's reasons or requirements SHALL be. The second round SHALL ask a seat to number its requirements, and the check SHALL keep, for a seat that approved with requirements, only how many it gave when the lines that begin with `Requirement <n>:`, behind any Markdown marks, run from 1 in order once each and no other line names a requirement by number, and otherwise that it did not number them; the host's read SHALL say when a stored seat has no count. A stored second round SHALL name every seat the check asked, those of the run included, and SHALL be refused before any seat starts when it does not. All tickets of a run SHALL be stored in one write. A check SHALL be approved only when the run was complete and every asked seat answered APPROVE or APPROVE WITH REQUIREMENTS, and the run that ended last SHALL count. In the read of the review rounds, the host SHALL also ask for the last check of every open ticket whose class was read as judgment, also when no pull request is open. A ticket whose class was not read SHALL read "not read yet", never "none".

#### Scenario: The store cannot be reached after a check

- **WHEN** a check has finished and its result cannot be stored
- **THEN** the verdicts are printed, and the command exits with an error that says to repeat the same request
- **AND** the repeat starts no seat and sends the same end time

#### Scenario: One seat of three ran

- **WHEN** a run names three asked seats and only one of them ran and approved
- **THEN** the check reads "not approved", with 1 of 3 seats approving

### Requirement: The host keeps whether a ticket holds the requirements of its approach check

The host SHALL read the description of a ticket only while the ticket is open, is of class judgment, has a category before started, and its last approach check is `approved-with-requirements`. Up to ten tickets SHALL go in one request, under the hourly limits and outside the share kept for the polls. No text of a description SHALL be stored, logged or put into an error. The host SHALL keep only the verdict: the run the heading names, the outcome, the missing `<seat> <number>`, whether the list under the heading is empty, the seats without a count, the time of the read and the run of the check it was judged against.

The requirements stand under a heading of any level with the text `Approach requirements, run <run id>`, in list entries that begin with `<seat> <number>`, several separated by commas, seat names compared without case; a bare number after a comma belongs to the seat before it, and emphasis marks around an entry do not count. The run id is one the contract allows, and a colon after it is not part of it. The first such heading that names the last check's run SHALL count, up to the next heading of the same or a higher level; a heading or a list inside a code fence SHALL NOT count. The outcomes SHALL stay apart: `in-ticket`; `not-in-ticket` with what is missing; `older-run` when the headings name only other runs; `not-read` with the reason. A ticket SHALL be `in-ticket` only when every number of every seat with a count is named. For a seat whose count is `not-numbered` or `not-recorded`, one entry that names the seat is enough, and the answer SHALL say which of the two it was. A verdict older than the limit that the outside tickets use, or for another run than the last check, SHALL read as `not-read`, and so SHALL a verdict read before the ticket last changed. A `not-read` answer SHALL carry the failure of the newer read when there is one, and the earlier verdict with its time.

The host SHALL read after a membership read and after the read of review rounds and checks, with no schedule of its own, and SHALL ask again only when the ticket changed since the read, the last check has another run, the last read failed, or the verdict has aged. A ticket that leaves this set SHALL lose its stored verdict, and so SHALL every ticket of a removed connection.

#### Scenario: A requirement was not copied

- **WHEN** the last check gave `codex` three requirements and the list under its heading names `codex 1` and `codex 3`
- **THEN** the ticket is `not-in-ticket`, with `codex 2` missing

#### Scenario: The ticket holds an earlier check's requirements

- **WHEN** the only requirements heading names a run that is not the last check's
- **THEN** the ticket is `older-run`

#### Scenario: A description could not be read

- **WHEN** one ticket's description read fails
- **THEN** the other tickets keep their verdicts, and that ticket is asked again on the next pass

#### Scenario: A ticket is started

- **WHEN** a ticket with a stored verdict moves to a started state
- **THEN** its description is not read again and the verdict is dropped

### Requirement: Each ticket on the board has one next step or one stop

For each ticket, one pure function SHALL answer with exactly one next step or one stop, from stored facts only. It SHALL start nothing, write nothing and read no clock. The steps are: approach check, copy requirements, start build, start review round, send findings back, clear to merge, clean up, and nothing to do. A stop SHALL have a type from one fixed list, the facts it rests on, the one action that clears it, and one of three groups: it waits, it needs a decision, or something is broken. A fact that could not be read, or that nobody recorded, SHALL be a stop and never a pass, unless the answer names it as not judged. A ticket that no rule covers SHALL get a stop of its own type. A passed round, a SHIP with no critical finding open, SHALL also cover later commits: with passed checks on the head the answer is clear to merge and names those commits as not judged, also where its findings touch security, keys, money, concurrency or data. Every answer SHALL name what was not judged and the age of the oldest read it used. The host SHALL gather the facts from its own stored reads, the current agent lists, its table of sessions and tickets, and its record of open lane starts, and SHALL hand over a fact that is missing, old or could not be read as exactly that, also when an earlier read of it succeeded.

A read of a ticket's links, or of a pull request's status, checks or review, SHALL count as unknown when it is older than a lane's last work on the ticket, and the answer SHALL name which read is missing. The ticket's own read SHALL be compared with the merge of its pull requests instead; the reads of its approach check and requirements are compared with neither. An open ticket that was last read before one of its pull requests merged SHALL be unknown until its next good read, which decides, also when someone opened the ticket again; a merge without a recorded time SHALL count as late as the read that saw it. "No pull request" SHALL need a read of the ticket's links after a lane's last work on it, and a step on a pull request SHALL need its commit, checks and review read after that work. A lane's last work is the time its state last changed, or the end of its session when the lane is gone; a lane whose time is not known SHALL leave these reads unknown. A merge is final and needs no later read, so a finished ticket whose pull request is known to be merged SHALL keep that answer when a lane worked after the read; one whose read found no merge SHALL be unknown until a read after that work. Two open pull requests SHALL count as two only when both reads are current. When the reads of a closed pull request are in doubt and its ticket has no lane and is not started, a hold in the plan, a blocker or a missing place in the plan SHALL be named first; if no plan names the ticket, no later read will come, and the answer SHALL be the stop for a closed pull request.

A lane start that is still being sent SHALL count as work on the ticket, with its own mark in the answer, and SHALL be told apart from a start that nobody confirmed, which is a stop. A finished ticket whose pull requests are in doubt and will not be read again, because it was cancelled or is in no tracked project, SHALL be named apart from one that a later read will answer. The cause of a stop SHALL name the ticket by its issue reference and pull requests in a fixed order, so that a new ticket key or another order of the links gives the same cause.

A review result judges only its commit, except that a SHIP with no critical finding open SHALL also cover later commits as said above. When the head is another commit, a result with a critical finding, and a HOLD with a finding that touches security, keys, money, concurrency or a data migration, SHALL lead to a new round. HOLD alone SHALL never clear a merge.

When a machine that is not connected last had a lane of the ticket that was not seen to end, and no lane of the ticket is seen, the answer SHALL be a stop that names the machine, before any rule about pull requests, holds or builds; for a finished ticket, before cleaning up. Any other machine that is not connected SHALL stop nothing, and each step that starts or sends something SHALL name the silent machines as not judged.

The last accepted read of each plan SHALL decide which tickets have a row, also after a failed read or a broken link. A plan file SHALL count as missing only after a reply without an error for a ref that exists, and then names no ticket; while another plan was never read, a ticket without a row SHALL NOT be called ready. A ticket that is not started, with or without a row, SHALL be judged by one pure readiness rule in this order: open earlier plan task, plan `waitsFor` event, leading `Waits for:` or `Trigger:` wait in the ticket description (plain or with Markdown marks stripped, taking the next non-empty line when the first ends at the colon, capped at 200 characters, with fixed words when none follows), open Linear blocker (decided by the newest read by issue ID for closing and reopening and shown under its current key), unread fact, then ready. An unread description wait or unread blockers SHALL never be taken as none or ready: the page SHALL report that it cannot tell (keeping any existing wait row), no ready notice SHALL name the ticket, and the board's next step SHALL stop with `tickets-not-read`. A leading description wait SHALL give its own board stop (`waits-for-description`) whose action tells the reader to change the ticket, not the plan.

#### Scenario: A planned ticket has an open Linear blocker or a leading description wait

- **WHEN** a not-started planned ticket has an open Linear blocker (including one reopened after the ticket's own read) or a description starting with `Waits for:` or `Trigger:`
- **THEN** the ticket is not ready, any stored ready wait row is dropped, and the board's next step stops with `waits-for-blocker` or `waits-for-description`

#### Scenario: Blockers or description wait were not read yet

- **WHEN** a not-started planned member lacks a stored description wait, or an outside ticket lacks stored blockers or description wait
- **THEN** the ticket is treated as not read (never ready), any stored ready wait row keeps its time, and the board's next step stops with `tickets-not-read`

#### Scenario: Main was merged into a pull request after it shipped

- **WHEN** the last round is SHIP with no critical finding open, the head is a later commit and the checks on it passed
- **THEN** the answer is clear to merge, for that head and that round, also where a finding touches keys
- **AND** it names as not judged the commits since the review and that a round may be running
- **AND** the page and the command read "Clear to merge, later commits not reviewed"

#### Scenario: The reviewed commit is not recorded in full

- **WHEN** the last round is SHIP and its commit is a short ID or a name that is not the head
- **THEN** the answer is never clear to merge

#### Scenario: A HOLD that touches keys is followed by a later commit

- **WHEN** the last round is HOLD with a finding that touches security, keys, money, concurrency or a data migration, and the head is another commit
- **THEN** the answer is a new review round

#### Scenario: The checks on the later commit have not passed

- **WHEN** the last round is SHIP with no critical finding open, the head is a later commit and its checks are pending, failed, missing or could not be read
- **THEN** the answer is the one those checks give on the reviewed commit, never clear to merge

#### Scenario: A HOLD is followed by a later commit

- **WHEN** the last round is HOLD with only a low finding open that touches none of those areas, and the head is another commit
- **THEN** the answer is the stop "head not reviewed", with the round's result and its worst finding
- **AND** it names as not judged whether the new commits only merge main

#### Scenario: A lane works on a pull request with findings

- **WHEN** the last round is HOLD and the ticket's only lane is working
- **THEN** the answer is nothing to do

#### Scenario: The ticket's lane was on a machine that is asleep now

- **WHEN** a pull request has open findings, no lane is seen, and the ticket's lane was last seen on a machine that is not connected
- **THEN** the answer is the stop "lane not visible" with that machine's name, never a new lane

#### Scenario: Another machine is asleep

- **WHEN** a ticket is ready and the only machine that is not connected never had a lane of it
- **THEN** the answer is start build, and it names the silent machines as not judged

#### Scenario: The lanes could not be read

- **WHEN** a ticket is ready and a machine's list of lanes is missing
- **THEN** the answer is a stop that says the lanes were not read, never a step that starts a build

#### Scenario: A pull request merged and its ticket was not read since

- **WHEN** a started ticket's pull request merged after the ticket was last read
- **THEN** the answer is the stop "tickets not read", never "started without work"
- **AND** after the next good read, the ticket's state there decides

#### Scenario: A lane worked after the last read

- **WHEN** a lane went idle or ended after the last read of an open ticket's links, or of its pull request's status or review
- **THEN** the answer is a stop that names the read that is missing, until that read comes in after the lane's last work

#### Scenario: A lane worked a little after its merge

- **WHEN** a finished ticket's pull request is known to be merged, and its lane went idle after that read
- **THEN** the answer is clean up, not "merge not read"

#### Scenario: One of two open pull requests was read too early

- **WHEN** a ticket has two open pull requests, no lane works, and one of them was last read before a lane's last work
- **THEN** the answer is the stop "pull requests not read", not "two pull requests"

#### Scenario: A ticket goes back to the backlog after its pull request was closed

- **WHEN** a lane worked after the last read of a closed pull request, the lane ended, and the ticket is not started and waits for another task of the plan
- **THEN** the answer is the stop that names that task, not "pull requests not read"

#### Scenario: A lane start is on its way

- **WHEN** a start for the ticket is still being sent
- **THEN** the answer is nothing to do, marked with the start

#### Scenario: A cancelled ticket still has old pull request reads

- **WHEN** a cancelled ticket's pull requests were last read too long ago
- **THEN** it is named among the finished tickets that nobody reads again, not among those that a later read will answer

### Requirement: A stop is cleared only when its own fact was read and says so

For each type of stop the rules SHALL ask one question about the one thing its cause names, from the ticket's facts alone, and a type without its question SHALL not compile. A stop SHALL be cleared only when that fact was read and says that the stop is over. A fact that is missing, old or could not be read SHALL clear nothing, and neither SHALL another answer in the stop's place. A stop for a read that failed SHALL be cleared by a good read of the same thing. Where the facts cannot answer the question, the stop SHALL stay until its ticket ends.

A ticket that was read as finished, with its pull requests read and none open and with no lane left, SHALL clear its stops too, except those about two lanes, a lane that is not visible or has no pull request, a lane start, a question, a merge that is missing, or a read of the plan, the questions or the lanes. A stop about an approach check SHALL be cleared without a read of that check once the ticket's labels and its plan were read, name a class, and none of them is judgment. A type that the rules no longer know SHALL never be cleared.

#### Scenario: Another task holds the ticket now

- **WHEN** a ticket waits for a task of the plan, and later another task or an event holds it, or the earlier task cannot be read
- **THEN** the stop is not cleared, and it is cleared once the plan was read, nothing in it holds the ticket, and the ticket is not started
- **AND** for a started ticket it stays until the ticket ends, because nobody reads the earlier tasks for it

#### Scenario: A lane that asked is in an unknown state

- **WHEN** a ticket's lane asked a question and its state is unknown now, or the lane is no longer seen
- **THEN** the stop is not cleared, and it is cleared once the lane is seen in a known state in which it neither asks nor is blocked

#### Scenario: One of two open pull requests is replaced

- **WHEN** a ticket had the pull requests 7 and 8 open, and later has 8 and 9 open
- **THEN** the stop for two pull requests is not cleared, and it is cleared once at most one is open

#### Scenario: Main is merged while a finding is open

- **WHEN** a pull request with an open finding and no lane gets a new commit without a new round
- **THEN** the stop is not cleared, and it is cleared by a newer round or once the pull request is not open

#### Scenario: Nobody reads the blockers of a ticket

- **WHEN** a ticket waited for a blocker and its current outside entry has no stored blockers yet
- **THEN** the stop is not cleared, because its blockers were not read
- **AND** once an outside read stores an empty blocker list, the stop is cleared

### Requirement: The board's next steps have a record that survives a restart

The tracked work store SHALL keep one entry each time a ticket's next step or stop changes. An entry SHALL hold the issue, the ticket's key at that time, the tracked projects that held the ticket, the whole answer as first given, the version of the rules, the number of the board setting, and when the answer was first seen. A step SHALL be the same while its target is the same, and a stop while its type and its cause are the same. A doubt about a whole project SHALL be one entry for the project. The record SHALL start, send and merge nothing.

An entry SHALL end when it is no longer the answer. A stop SHALL be cleared only when the caller says that its condition is gone, and SHALL never be cleared because it ended. A stop that comes back without having been cleared SHALL name the first entry with its cause.

One pass SHALL be one write of the ended, cleared and new entries and the recorded time. A busy store or a bad value SHALL write nothing. The recorded time SHALL be kept for each project as intervals, so a gap is never taken for a time in which nothing happened.

After a restart the store SHALL give the entries that have not ended, the stops that ended without being cleared, and the causes that were cleared. An entry that cannot be read SHALL be named, SHALL never count as cleared and SHALL hide no other entry. Ended entries and old intervals SHALL be deleted after 90 days by the next pass, including one over no project. An entry that has not ended SHALL stay, along with every ended entry with the same cause, so a cleared cause stays known while its stop is open. Removing a project from the board SHALL delete no entry. A backup SHALL hold the record, and a restore that refuses changed stores SHALL leave the record out of that comparison.

#### Scenario: A stop goes away and comes back

- **WHEN** a stop ends, nobody says that its condition is gone, and the same stop is seen again after a restart
- **THEN** a new entry begins that names the first one, and the first one is still not cleared

#### Scenario: The host was off for an hour

- **WHEN** a pass does not go on from the project's last one
- **THEN** a new interval begins, and the hour between the two reads as not recorded

#### Scenario: One entry is damaged

- **WHEN** a stored entry cannot be read
- **THEN** the store names it beside the entries it could read, and its cause is not among the cleared ones

#### Scenario: The operator undoes an update

- **WHEN** only the record was written since the backup and the operator restores it with `--if-unchanged`
- **THEN** the restore goes ahead and puts back the record of the backup

### Requirement: The host records the next steps of the projects the live setting names

Once a minute, one pass at a time, the host SHALL read the board setting and write down the next step or stop of each ticket in the projects it names. With no project, or a setting that cannot be read, it SHALL work out no answer and load no evidence; when the setting cannot be read, no entry SHALL end. The pass SHALL start, send and merge nothing, and SHALL write nothing once the host has stopped.

A stop SHALL count after five minutes in a row; a step, and a stop that comes back in normal work, on the second pass in a row. Both SHALL keep the time they were first seen. A restart or a missed pass, which is more than two minutes between two passes, SHALL start the count and the project's recorded time again. A project that failed or was not written SHALL start its recorded time again too. A pass over a project whose facts are incomplete counts as recorded time, and the project's own entry names the doubt. A ticket SHALL get its first entry only for an answer other than nothing to do. A project SHALL be judged only after its tickets were read since the host started, and an answer that rests on a review or an approach check only after the first read of the review store since then.

A ticket of several named projects SHALL have one answer, from the first of them in a fixed order that does not follow the setting, and its entry SHALL name each of them. When that project cannot be judged, or its facts are incomplete and give no answer for the ticket, no other SHALL answer in its place. A doubt that covers a whole project SHALL be one entry for the project and none for its tickets. An error or a busy store in one project SHALL leave its entries as they are, and the other projects SHALL go on.

An answer that ends with nothing in its place SHALL end. A ticket SHALL keep its entry while any named project has it or may still have it. A ticket that left the named projects SHALL be ended only after every one of them was read whole, and a finished ticket as soon as its project read that nothing is left on it. An open lane start is something left. A project taken off the setting SHALL end its entries and clear nothing, and a stop that an older version of the rules gave SHALL not be cleared. A stop whose condition goes and comes back before another answer counts stays one entry and gives no "same stop again"; that errs on the safe side.

#### Scenario: A stop is hidden for a while

- **WHEN** a stop counts, a question for the operator becomes the ticket's answer, and the question is answered later
- **THEN** the stop's entry ends without being cleared, and the entry that follows names it as its first one

#### Scenario: The host restarts in the middle of a stop

- **WHEN** the host restarts four minutes after a stop was first seen
- **THEN** the stop counts five minutes after the first pass that sees it again

#### Scenario: One of two projects cannot be read

- **WHEN** two named projects hold a ticket, and the read of the first one's tickets fails
- **THEN** the ticket's entry stays as it is, the first project gets one entry for the failed read, and the second project's other tickets are judged

#### Scenario: The setting changes and the host restarts

- **WHEN** the setting changes to another project that also has the ticket, and the host restarts before that project is read
- **THEN** the ticket's entry stays, and the same stop from the other project goes on in it

#### Scenario: A project is taken off the setting

- **WHEN** a project with a stop is taken off the setting and put back later
- **THEN** the stop's entry ends without being cleared, and the stop that comes back names it

### Requirement: The host keeps what happened to a ticket after the board named its next step

The host SHALL keep what a later read needs to compare a recorded step with what then happened, and that would otherwise be lost. It SHALL judge none of it, and SHALL start, send and merge nothing.

An entry that ends SHALL keep one reason: another answer, no answer in its place, the ticket ended, the ticket left the named projects, the project left the setting, or damaged. An abandoned project SHALL read as one that left the setting. "The ticket ended" SHALL be known only for a finished ticket outside the project's plan on which the pass found no open pull request, lane, session or lane start; a finished ticket in the plan gets the answer nothing to do, so its entry before that reads as another answer. An entry that ended before the host kept reasons SHALL read as unknown. An entry SHALL also keep whether it ended in a gap, because nobody knows when in the gap it ended. There is a gap when a pass since the answer was last given was missed, failed, or did not read whole a named project that the entry names. For a project's own entry only a missed or failed pass is a gap, because its answer is the doubt itself. Beside the time an answer was first seen, its entry SHALL keep the time of the pass that made it count.

For each named project the host SHALL keep the whole order of the tickets that are ready to start, with the number of the board setting and the time. The tickets and their order SHALL come from the rule that gives the page's next step. A ticket in the order that could not be judged SHALL be marked. An order that could not be judged, that failed, or that has a ready task whose ticket is not known SHALL be kept as not judged and SHALL keep back no answer of the project. A project without a plan SHALL be kept as that. Neither SHALL read as an empty order. A row SHALL be added only when the order or the setting changed or when the pass does not go on from the project's last one. An order SHALL hold only within the recorded time of its project: a time in which nobody read the project is missing there, and gets no row of its own.

For each open pull request that a pass looked at, the host SHALL keep each last commit once, with the time of the read that first showed it. Commits SHALL be kept only for tickets that are not completed.

All of it SHALL be written in the same write as the project's pass, or not at all. The orders and commits SHALL be kept apart from the entries, so a damaged one makes no entry unreadable and stops no pass, and the read that meets it SHALL name it. They SHALL be deleted after 90 days with the entries, except the order in force when the 90 days begin and a commit that the passes still see. A commit SHALL go one day later, because the time a pass last saw it is stored at most once a day. A backup SHALL hold them, and a restore that refuses changed stores SHALL leave them out of that comparison.

#### Scenario: The answer changed while the host was off

- **WHEN** the host restarts and the ticket has another answer than before
- **THEN** the old entry ends with the reason another answer, and it says that it ended in a gap

#### Scenario: A read failed just before the answer changed

- **WHEN** two named projects have a ticket, one of them cannot be read whole in one pass, and the ticket has another answer in the next
- **THEN** the old entry says that it ended in a gap, and the recorded time of both projects goes on

#### Scenario: The same order in three passes

- **WHEN** three passes in a row find the same ready tickets in the same order, and a fourth finds another order
- **THEN** there are two rows, and the first ticket of each is the next step that the page showed at that time

#### Scenario: The plan cannot be read

- **WHEN** the read of a project's plan fails
- **THEN** the host keeps that the order could not be judged, not that no ticket was ready

#### Scenario: A pull request gets a second commit

- **WHEN** a pass sees a second commit, the host restarts, and a pass sees the first one again
- **THEN** there are two rows, each with the time of the read that first showed its commit

### Requirement: A live setting names the projects for which the board works out next steps

The host SHALL keep one board setting: the projects for which it works out next steps, in order, the highest number of them, and the review round from which every further round goes to the operator. The first values SHALL be no project, a limit of 1 and round 4. The host SHALL read the setting each time it uses it. The setting is never permission to start, send or merge anything: an action needs its own permission, which only the operator can give.

Each change SHALL add one row with its time and who made it, and SHALL never change an earlier row. A field that a change leaves out SHALL keep its value, and a change to the values already in force SHALL add no row. A read SHALL also give the setting before the current one. Bad input and a newly named project that is not tracked SHALL be refused, and a refused change SHALL write nothing.

Projects that cannot be read, or a setting that cannot be read at all, SHALL mean no project. A number that cannot be read SHALL take the newest older value that can be read, or else the first value. The answer SHALL name every field that could not be read. The limit SHALL cut the list as it was written; a project within the limit that is no longer tracked is then skipped and named, and no later project takes its place.

The named director SHALL read and change the setting through the check that its other writes use. A command on the host SHALL read and change it over the host's own connection only, with the check repeated inside the write, and its author SHALL be the command on the host, never the operator, because that connection proves a user account and not a person. A lane, a browser and any other machine SHALL be refused. A backup SHALL keep the setting, and a restore that must find nothing changed SHALL refuse when the setting was changed since the backup.

#### Scenario: Nobody has set anything

- **WHEN** the setting is read on a host where no change was made
- **THEN** it names no project, a limit of 1 and round 4

#### Scenario: A change names one field

- **WHEN** the director sets the projects, and a command on the host then sets only the limit
- **THEN** the projects stay, the next use of the setting has the new limit without a restart, and each row has its own author
- **AND** the read gives the director's setting as the one before

#### Scenario: A listed project left the board

- **WHEN** the list names three projects, the limit is 2 and the first is no longer tracked
- **THEN** only the second is used, the first is named as skipped, and the third stays over the limit

#### Scenario: A field is damaged

- **WHEN** the newest row's projects and limit cannot be read
- **THEN** the setting names no project, takes the newest older limit that can be read, and names both fields

#### Scenario: The command runs on another machine

- **WHEN** somebody runs the command on a machine that is not the host
- **THEN** it says to run it on the host, and nothing is written

### Requirement: The board's next steps and stops are read from the record

The host SHALL answer one read of the next-step record, which `cairn tracked-work show` prints and the director's tool gives, and which stores, starts, sends and merges nothing. For each project the board setting names, the answer SHALL hold every open entry with its ticket, or a mark that it is about the whole project, its step or stop, since when, and for a stop the one action that clears it. It SHALL count the stops of the last seven days by type, the most frequent first, with waits, decisions and broken apart, counting once a stop that came back without having been cleared. For each project it SHALL give how much of the seven days was recorded, in time and as a share, and say in fixed words that a change between two passes a minute apart can go unseen and that a stop shorter than 5 minutes is not counted. A project the setting lists over its limit SHALL be answered as over the limit, never as not named. The command's JSON and the director's tool SHALL carry the same fixed words. The answer SHALL stay inside the slice size limit and say how many entries it left out.

#### Scenario: A project is not named

- **WHEN** a tracked project that the setting does not name is asked for
- **THEN** the answer says that the setting does not name it, not that it has no stops

#### Scenario: A project is over the limit

- **WHEN** the setting lists a tracked project beyond its limit
- **THEN** the list and `show` for that project say it is over the limit

#### Scenario: A stop from before the window is still open

- **WHEN** a stop began more than seven days ago and has not ended
- **THEN** it is listed and counted

#### Scenario: Something cannot be read

- **WHEN** fields of the setting fall back to older values
- **THEN** the answer names those fields

- **WHEN** the setting or the record cannot be read at all
- **THEN** the read is an error, never an empty list, and `show` still prints the rest and says so in one line

#### Scenario: An entry is damaged or of an older type

- **WHEN** an open entry, or an ended entry that is not a step, is damaged
- **THEN** it is counted and named by its ticket or entry number, and the other entries are still given

- **WHEN** an entry holds a type this version no longer knows
- **THEN** it is shown under its own name

### Requirement: The board list shows what happened after each step

For the projects the board setting names, the answer of the board list SHALL give each step first seen in the last seven days with its ticket and the time it was first seen, and beside it what the host saw on that ticket while the step was in force: lanes first and last seen, review rounds and approach checks with their stored result, commits first seen, and merges. A step SHALL end at the earliest of its stored end, the ticket's next recorded step, damaged ones included, and the time of the answer. Each thing SHALL stand at its own time, in the order of time. One that the host only saw SHALL say so. The answer SHALL NOT say whether a step and a thing belong together, and SHALL leave nothing out because it stands elsewhere.

The answer SHALL say in one sentence that it shows what is stored, and that something can be missing. A step without a thing in its time SHALL say that nothing new was seen, never that nothing was there. For a step that ended, a source SHALL count as read only when a good reading of it that names the ticket or the pull request began after the step's end; while a step is in force, only when the source's newest attempt is good and names it. Otherwise the step SHALL say that the source was not read, with the time of its last good reading when there is one. A merge is final and SHALL need no later reading. A machine that does not report SHALL be named. Whatever is stored SHALL be shown in either case. An end that the host noticed only after a gap in its record SHALL be given as the latest possible one. A damaged commit SHALL be counted and SHALL cost no other. The pull requests of a ticket SHALL come from the newest good reading of its links. State, time and commit of a merge SHALL come from the one newest good reading of the pull request, and its head SHALL never be given as the merge commit. The answer SHALL use what the host already stores, and SHALL ask GitHub and Linear nothing.

So that this holds for finished tickets too, the host SHALL also ask the review store for the tickets with a step in this answer, under every key they go by, and for their linked pull requests that were closed without a merge. With no project in the board setting it SHALL ask for nothing more. The added ones SHALL be cut first when the question would pass a limit of the review store.

This part SHALL hold at most 50 steps and 32 KiB, with steps still in force before all others, and SHALL say how many it left out. When the whole answer is too large, steps of this part SHALL go before any open step or stop. When this part cannot be read, the answer SHALL say so and give the rest whole.

#### Scenario: A ticket is finished

- **WHEN** a step ended and the ticket has no later step
- **THEN** the step shows what was seen up to its stored end, not up to now

#### Scenario: A source was last read before the step ended

- **WHEN** a pull request was read as open, a later read failed, and the step ended
- **THEN** the step says that the pull request was not read since the good reading

#### Scenario: Two tickets link one pull request

- **WHEN** the pull request merges
- **THEN** the merge stands under the steps of both tickets

#### Scenario: A pull request was closed, reopened and merged

- **WHEN** its newest good reading says merged
- **THEN** the merge stands at that reading's time of the merge, and the closing is not shown

#### Scenario: The part cannot be read

- **WHEN** a table that it needs is damaged
- **THEN** the open steps and stops are all given, with "Could not read what happened"

### Requirement: Agent delivery uses the store-first channel

The director SHALL generate a report at the operator's chosen time from the same stored evidence and evaluator used by the board. The report SHALL include item state, evidence, ownership, staleness, next steps, and relevant outstanding asks. Agent-to-agent observations, staleness alerts, and reports MUST use the CAI-5051 and CAI-5128 store-first channel and its read path. Notices about a project's tickets, such as those outside its plan or ready with nobody on them, SHALL be typed into the recipient's pane instead.

#### Scenario: The recipient reads later

- **WHEN** the report or an alert is sent while the recipient is busy
- **THEN** the channel stores the message and the recipient can read it later with confirmable delivery

#### Scenario: Delivery is unavailable

- **WHEN** the channel cannot accept a message
- **THEN** delivery is unconfirmed and no alternate delivery path is used
