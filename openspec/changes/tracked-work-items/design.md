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

Linear alone determines member completion. V1 supports one typed done check: every PR linked to a completed member is merged or closed at step 5, with at least one merged. Validate it on registration and update. Follow this table in order and stop at the first returned state.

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

The reducer takes the stored item inputs and observations, an explicit evaluation time, and the configured ordered tiers with their neglect windows. Before the first progress event, count the neglect window from registration. After that, use the source change time of the latest start, move into review, completion, reopening, or merge. Cancellation, description edits, and repeated reads leave the window unchanged. The next step is the first open member by issue priority, with a stable tie-break, for a project without a plan; a project with a plan takes it from its ready tasks, as the requirement "Cairn derives staleness, owner, and next step" in `specs/tracked-work-items/spec.md` says. An open member is blocked while a current blocked-by relation names an issue that is neither completed nor canceled, or, before it starts, while a current keel read has a confirmed open earlier task for it. Each blocked member counts once, is shown with its blockers and earlier tasks, and does not change the item state. Owner comes from current lane or orchestrator assignment evidence. A missing assignment is visible as unowned. The same inputs produce the same result across the page, CLI, mirror, and report.

### Mirror from Cairn to Linear

Use this wording in AGENTS.md: “Ticket status lives in Linear. The operator-level tracked item and its derived state live in Cairn. Cairn mirrors that state to the Linear project through its status and a project update.”

The driver translates the derived state to the configured project's status mapping and publishes the derived state in a project update. The source read excludes those computed fields as state inputs. The mirror serializes writes per project, skips stale versions before writing, records which writes were confirmed, and resumes or reconciles partial writes before claiming synchronization. Retries must account for a response lost after a write. The board keeps showing Cairn's current result and surfaces a pending or failed mirror. Outages and confirmed missing sources stay distinct.

### Read and update through the existing boundaries

Use the sidecar to serve the new static web page and the CLI reads. Both read from the same evaluator and store. The CLI lists and shows projects and changes none, except that `cairn tracked-work restore` puts back a whole saved store while the sidecar is stopped. The operator registers projects on the page, and the named director through the message below; other orchestrators only read. The store can update the words, the tier, the done check and explicit operator abandonment, but no page, command or message offers that yet. Refuse changes to the registered project ref before writing. Register a new item to track a different project. Check the item version in the update write and return a conflict for stale input. State, owner, staleness, and next step have no direct setters. Render short, single-clause interface messages and use ET for human-facing times.

The director report reads the board data, with evidence, owner, state, stale items, next steps, and any outstanding asks relevant to those items. The operator chooses when the report runs.

The director named on the Operator asks page may add a project and set its orchestrator through the sidecar, and nothing else. Both go in one lane message with the sender's pane. The sidecar checks the machine's credential, matches the pane ID with that machine's roster and the named director, then writes in the same synchronous step. That check is enough for a visible, recorded change that the operator can undo in one step, and for nothing stronger. The sender states its own pane ID and nothing proves it, so any program on the director's machine that can use its credential and sends the director's pane ID counts as the director, whether or not the director's session started it. A director's add can start a write to Linear only for a project that the mirror settings already list.

### Use the existing message channel

Agent-to-agent observations, staleness alerts, and director reports use the CAI-5051 and CAI-5128 store-first channel and its read path. Notices about a project's tickets or its plan, such as tickets outside the plan or ready with nobody on them, or a plan that cannot be read, are typed into the recipient's pane instead. The receiver reads the stored message when ready and delivery is confirmable through that channel. The tracked-work store holds domain evidence. It adds no message store and no delivery path besides these two. Local source collection, evaluation, and board reads can land before the channel is ready.

## Risks / Trade-offs

- Partial reads can hide work. Publish membership only from complete reads and retain source failures alongside last-good evidence.
- Linear can accept one mirror write and refuse the other. Confirm both operations and recover the incomplete write without duplicating an update.
- Wrong project identity can affect another organization. Scope reads and writes to configured connections and verify the project identity before mirroring.

## Migration Plan

Add the host store before connecting a project. Use one configured project to verify membership, linked PRs, derived state, and mirror readback before expanding use. Rollback stops refresh and mirror writes and retains the recorded evidence. Previously published Linear updates remain in project history.

## Open Questions

- How should the configured Linear status mapping represent Missing and Not read yet when the workspace has no corresponding project status, or the project itself cannot be written? The one-way mirror rule still applies. Surface the unsynchronized result.
- Task 2.1 must identify the authoritative assignment sources and settle precedence for conflicting current assignments before implementing ownership.
