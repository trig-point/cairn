## Context

The Dec 3 decision in CAI-5237 assigns Linear the issue workflow and Cairn the operator's tracked-work board. Keel already creates a project per effort. The board uses that project to find evidence and runs in a single-user Cairn deployment on any configured repository or organization.

## Goals / Non-Goals

**Goals.** A thin slice from one project through stored evidence, derived state, Linear mirror, and the operator's page. The operator can track a project while no director is named. The director reads the same evidence to report at the operator's chosen time.

**Deferred.** Standing obligations such as green nightlies need their own kind. Re-ask the operator in plain language before designing it. The operator approved linked PR check status for started tickets as an exception to the deferral of PR signals beyond the merge read. Other PR signals, deploy status (CAI-5451 brings it back from release tags), the readiness-ledger link, and a general plugin interface are deferred. Rerun the web prior-art research before generalizing the interface. The board needs no multi-user features, leases, or permission model.

## Decisions

### Keep item inputs and evidence on the host

Cairn owns a stable, opaque item ID. The record contains one project ref, the operator's words, an importance tier, a typed done check, and the explicit operator abandonment input. Keel's project output supplies the ref for creation, so replaying the same project registration resolves to the same item. Every external ref has the shape `{connectionId, externalId}`. Resolve the connection through user-owned config and leave the external ID opaque. A connection ID identifies the configured account or source even when two sources return identical external IDs.

Store observations by subject and evidence role with provenance and the source's own change time where supplied. Keep retrieval time and fetch outcomes separately. The Linear driver reads project issues and issue priority using batched, paginated reads. It reads PR links separately and stores an independent outcome for each member’s link collection. Store a complete, last-good membership snapshot with its observations. A failed page or batch records the affected read failure and leaves the last-good evidence available. A successful authoritative read that confirms a missing subject records that separately. Use a refresh sequence per source and refresh scope. Commit each accepted snapshot and fetch outcome together, and skip older outcomes as well as older snapshots. Refresh on registration and at a configured interval, retrying failed reads on the next interval.

### Register the Linear driver at startup

Reuse the pattern in [TranscriptReaderRegistry](../../../packages/connector/src/transcript/registry.ts), [startup wiring](../../../packages/connector/src/bin.ts), and [executor dispatch](../../../packages/connector/src/actions/executor.ts). Define one internal tracker interface for project reads and mirroring. Register Linear at startup and look up its driver through the configured connection. Keep kind registration local. Requests carry neutral refs and evidence fields, avoiding the coordinated vendor enum lists in the transcript message table and uplink.

Linear supplies membership, issue team IDs, and workflow state IDs and categories. The user-owned Linear connection config maps team IDs to workflow state IDs that count as review, using the same config boundary as the project status mapping. Match the configured IDs without reading GitHub open-PR status. A team without a mapping falls back to a current workflow state named In Review; its other started issues count toward In progress. A server-side GitHub reader supplies merge evidence. Normalize these at the source boundary. Core derives state from the same stored evidence regardless of connection. Vendor access and credentials stay server-side.

### Reference model for tracked-work state

For a member that is a Linear ticket, Linear alone determines completion; for a member that is a work record, the record's own status does. V1 supports one typed done check: every PR linked to a completed member is merged or closed at step 5, with at least one merged. Validate it on registration and update. Follow this table in order and stop at the first returned state.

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

Keep source failures visible in each source's status even when the state does not depend on them. Mirrored project status and project updates never drive evaluation. Waiting on the operator is report or next-step context when supported by an open ask.

The reducer takes the stored item inputs and observations, an explicit evaluation time, and the configured ordered tiers with their neglect windows. Before the first progress event, count the neglect window from registration. After that, use the source change time of the latest start, move into review, completion, reopening, or merge. Cancellation, description edits, and repeated reads leave the window unchanged. The next step is the first open member by issue priority, with a stable tie-break. An open member is blocked while a current blocked-by relation names an issue that is neither completed nor canceled; blocked members are shown with their blockers and do not change the item state. Owner comes from current lane or orchestrator assignment evidence. A missing assignment is visible as unowned. The same inputs produce the same result across the page, CLI, mirror, and report.

### Mirror from Cairn to Linear

Use this wording in AGENTS.md: “Ticket status lives in Linear. The operator-level tracked item and its derived state live in Cairn. Cairn mirrors that state to the Linear project through its status and a project update.”

The driver translates the derived state to the configured project's status mapping and publishes the derived state in a project update. The source read excludes those computed fields as state inputs. The mirror serializes writes per project, skips stale versions before writing, records which writes were confirmed, and resumes or reconciles partial writes before claiming synchronization. Retries must account for a response lost after a write. The board keeps showing Cairn's current result and surfaces a pending or failed mirror. Outages and confirmed missing sources stay distinct.

### Read and update through the existing boundaries

Use the sidecar to serve the new static web page and the CLI reads. Both read from the same evaluator and store. The CLI lists and shows projects and changes none, except that `cairn tracked-work restore` puts back a whole saved store while the sidecar is stopped. The operator registers projects on the page, and the named director through the message below; other orchestrators only read. The store can update the words, the tier, the done check and explicit operator abandonment, but no page, command or message offers that yet. Refuse changes to the registered project ref before writing. Register a new item to track a different project. Check the item version in the update write and return a conflict for stale input. State, owner, staleness, and next step have no direct setters. Render short, single-clause interface messages and use ET for human-facing times.

The director report reads the board data, with evidence, owner, state, stale items, next steps, and any outstanding asks relevant to those items. The operator chooses when the report runs.

The director named on the Operator asks page may add a project and set its orchestrator through the sidecar, and nothing else. Both go in one lane message with the sender's pane. The sidecar checks the machine's credential, matches the pane ID with that machine's roster and the named director, then writes in the same synchronous step. That check is enough for a visible, recorded change that the operator can undo in one step, and for nothing stronger. The sender states its own pane ID and nothing proves it, so any program on the director's machine that can use its credential and sends the director's pane ID counts as the director, whether or not the director's session started it. A director's add can start a write to Linear only for a project that the mirror settings already list.

### Use the existing message channel

Agent-to-agent observations, staleness alerts, next-step notices, and director reports use the CAI-5051 and CAI-5128 store-first channel and its read path. The receiver reads the stored message when ready and delivery is confirmable through that channel. The tracked-work store holds domain evidence. It adds no message store, pane prompts, or other delivery path. Local source collection, evaluation, and board reads can land before the channel is ready.

## Work without Linear

Some work has no Linear ticket, and some users have no Linear. The `work-records` spec gives such work a record in the corpus that every machine can read and that lanes, plans, asks and the board accept as they do a ticket.

### Decisions

**A record is one file, named by its key.** One folder, `_work-records/`, holds all of them, and the project is a field. A record is found from its key alone, and moving it to another project renames nothing. Dropped: a file at any path with no key. Lanes, plans, asks and board joins all store a key, so each would need a second kind of reference.

**The key is `WORKITEM-<number>`.** It matches the shape that existing contracts accept, so no contract needs a new field saying where a ticket comes from. Linear's own tools take a team key of at most 7 characters and this prefix has 8, so no Linear team can have it. That is why there is no clash to warn about. Dropped: 16 hex digits as a key, which need no counter, but no existing key pattern accepts them and nobody can remember or say one.

**Done is written, never derived.** One command writes it, a repeat is harmless, and it works for one pull request, several or none. Dropped: deriving done from a merged pull request whose title names the key. "Plan: KEY-12 and what follows" names KEY-12 and delivers nothing, yet its merge would mark KEY-12 done and release everything it blocks. The rule also fails for reverts, for work in several pull requests, and for work with none.

**The check of a record is public code.** It runs in `checkLane` before the lookup of the private lane tooling, because today that lookup refuses every start with a ticket where the tooling is missing. The private lane tooling reads the same answer as JSON, so there is one set of rules. Dropped: a second reader in the private lane tooling.

**One host operation writes records.** It holds one lock for the whole folder while it reads the highest number and creates the file, and it scans the text for secrets as a handoff does. The general corpus tools refuse the folder, so a file cannot appear with a used number.

**A record is Markdown in the corpus.** Dropped: GitHub issues, which need a repository, an account and a network, and would replace one outside tracker with another. Also dropped: a database table with a Markdown export, which gives two copies that can disagree, while the corpus already has a lock, a connection from every machine and a reader.

### How the first spec's three gaps are closed

The first spec for this work was closed because it promised things across two systems without naming the part that could keep the promise.

1. **Approval and merge.** It promised that a withdrawn approval stops a merge. This one promises what a Linear ticket gives: a read at the start and a read directly before the merge. Cairn has one user, so the seconds after the second read are accepted. That second read is a step of the private lane tooling. A person without that tooling has no check before a merge.
2. **Recovery.** It needed facts that only the interrupted run held. Here a merge without done leaves an open record, and `cairn work done` can be run by anyone, later, from any machine. It needs only the key, and pull requests if there are any.
3. **Windows.** It completed a record through direct publication, which is off on Windows. Records use the live write that handoffs use, which has no such condition.

### What the live write of a handoff already gives

Checked in the code. `create_handoff` creates its file with an atomic create that fails when the name is taken (`packages/corpus-core/src/handoff.ts:506`, `packages/corpus-core/src/stage-live.ts:196`). Windows is refused only by the admission for direct publication (`packages/corpus-core/src/publish-policy.ts:137`), which `aidb_write` passes (`packages/corpus-core/src/write.ts:246`) and handoffs do not. A member's handoff goes to the host over the relay (`packages/mcp/src/forward/forward-write.ts:31`).

New work:

- The number, and one lock for the folder. A handoff locks its index file (`packages/corpus-core/src/handoff.ts:343`). The knowledge log already locks a whole folder (`packages/corpus-core/src/knowledge-record.ts:118`).
- A wire kind with its fields (`packages/contract/src/fleet/uplink-wire.ts:295` and `:4175`) and its tool on the host (`packages/connector/src/corpus/publisher-reply.ts:15`).
- The operation ID in the record. The stored results of relayed writes are dropped, oldest first, at a limit (`packages/connector/src/corpus/sqlite-operation-records.ts:69`), and a write made on the host itself never enters that store (`packages/mcp/src/forward/forward-write.ts:216`).
- The refusal in the general tools, in the three places that refuse the knowledge folder today (`packages/corpus-core/src/sanitize.ts:55`, `packages/corpus-core/src/update.ts:294`, `packages/corpus-core/src/inbox/inbox-actions.ts:310`).

### Where a ticket key is read today

What each place does with `WORKITEM-12`, and the pull request below that changes it.

| Place | Today | Change |
| --- | --- | --- |
| Lane ticket pattern, `packages/contract/src/fleet/lane-ticket.ts:2` | Accepts it, up to 32 characters | None |
| Plan ticket pattern, `packages/contract/src/tracked-work.ts:49` | Accepts it | None |
| Lane name limit, `packages/contract/src/agent-name.ts:2` | 32 characters; `-workitem-12` takes 12 of them | 1: name the limit in the refusal |
| Name match, `packages/cli/src/managed-lane-start.ts:47` | Takes a bare `12` in the name as the ticket | 1: records need the full key |
| `--managed`, `packages/cli/src/lane-start.ts:266` | Refuses every key that is not CAI | 1: accept records |
| Lane check, `packages/cli/src/managed-lane-start.ts:73` | Refuses a ticket when the private lane tooling is missing | 1: check the record first; where the tooling exists, run it without the ticket until 3 |
| `lane start --resume`, `packages/cli/src/managed-lane-start.ts:63` | Returns unchecked when no ticket is given | None: with `--ticket` it is checked; without one no saved key is at hand to check |
| `lane resume`, `packages/cli/src/lane-start.ts:729` | Never calls the check | None, as with a Linear ticket: the check before the merge still stops a canceled record |
| `set-ticket`, `packages/cli/src/lane-set-ticket.ts:45` | Uses the lane check | 1: covered by the lane check; where the private lane tooling exists it refuses a record until 3 |
| Managed relay, `packages/contract/src/fleet/spawn-relay.ts:101` | Keeps it, but drops a key it cannot use and starts anyway | 1: the command refuses before it sends |
| `cairn ask --ticket`, `packages/cli/src/ask-command.ts:60` | Accepts it; the error text names Linear only | 1: the text names both |
| Chat links, `packages/chat-view/src/references.ts:69` | Plain text, because no team has the prefix | None |
| Linear ticket lookup, `packages/sidecar/src/linear-ticket-lookup.ts:28` | Answers "not connected" without a call | None |
| Keys in corpus documents, `packages/core/src/aidb-parser.ts:29` | Lists it as a Jira key | None: it is only a label |
| Lane to ticket join, `packages/sidecar/src/tracked-work-owners.ts:100` | Finds it once a project has it as a member | 5: records become members |
| Plan to ticket join, `packages/sidecar/src/tracked-work-page.ts:431` | The same | 5: the same |
| Adding a project, `packages/sidecar/src/tracked-work-read.ts:168` | Refuses without a Linear connection | 4: accept the corpus as a source |
| Web address, `packages/contract/src/tracked-work.ts:196` and `:283` | Required for a ticket and a project | 4: optional |
| Odd and even split of the model choice, the private lane tooling | Reads the number after any prefix | None |
| Approval list and class, the private lane tooling | Reads them for a Linear ticket | 3: read the record |
| Review of an approach, `packages/cli/src/review-panel/approach.ts:41` | Accepts it: any key of up to 80 letters, digits, dots and dashes | None |
| Requirements for a pull request's reviewers, the private review instructions | Come from the linked Linear ticket | 3: come from `cairn work show` |
| Moving a ticket after a merge, the private lane tooling | Looks for CAI keys only and reports that there is none | None: `cairn work done` writes a record's status |
| Ledger of a pull request | Retired; nothing reads a key for it | None |

### Pull requests

Sizes are estimates of hand-written lines. The order is the order of work.

1. **Read and check, about 700.** The format, the reader, the prefix, `work show` and `work list`, the check of a record, and reads from a member. Alone it gives: a file written by hand on the host starts a lane on any machine without Linear. Until pull request 3, the approval list does not cover records, so `AGENTS.md` says that they are not for work on `trig-point/cairn` or `trig-point/agent-config`.
2. **Write, about 800.** `work create`, `change` and `done`, the numbers, the MCP tools, the refusal in the general tools, and writes from a member. If it grows past 800, the writes from a member become their own pull request. Alone it gives: nobody edits a record by hand, and work can be finished from every machine.
3. **The private lane tooling reads records, about 500.** The approval list, the class, the requirements for the reviewers, the check before the merge, and done after the merge. Alone it gives: a record goes through the same start, review and merge as a ticket.
4. **A source without Linear, about 700.** The board accepts a project with no connection and no web address. Alone it gives: a person without Linear can open the board and add a project.
5. **Records on the board, about 600.** The board reads a project's records as its tickets. Alone it gives: lanes, blockers, asks and pull requests of records are visible beside those of Linear tickets.

### Left out on purpose

- Sync between records and Linear.
- A web editor for records.
- Permissions between people.
- Finding a pull request by a key in its title.
- A Linear ticket as a blocker of a record.
- Moving a record between the numbers of projects: all projects share one sequence.
- More than one prefix.

## Risks / Trade-offs

- Partial reads can hide work. Publish membership only from complete reads and retain source failures alongside last-good evidence.
- Linear can accept one mirror write and refuse the other. Confirm both operations and recover the incomplete write without duplicating an update.
- Wrong project identity can affect another organization. Scope reads and writes to configured connections and verify the project identity before mirroring.

## Migration Plan

Add the host store before connecting a project. Use one configured project to verify membership, linked PRs, derived state, and mirror readback before expanding use. Rollback stops refresh and mirror writes and retains the recorded evidence. Previously published Linear updates remain in project history.

## Open Questions

- How should the configured Linear status mapping represent Missing and Not read yet when the workspace has no corresponding project status, or the project itself cannot be written? The one-way mirror rule still applies. Surface the unsynchronized result.
- Task 2.1 must identify the authoritative assignment sources and settle precedence for conflicting current assignments before implementing ownership.
