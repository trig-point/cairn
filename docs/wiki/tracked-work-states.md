# Tracked work states

The tracked work page shows each ticket's **row state**, the chip at the end of a row in the Issues view. Each ticket also has a **delivery stage** (how far a finished ticket got toward merged code), which a finished ticket's row in Completed issues shows as a word. This page lists every value of both, the rule in the code that sets it, the Linear status it goes with, and what an orchestrator does when a current-wave ticket is in it. [Reading a row](reading-a-row.md) covers the fleet rail instead.

Web files named without a folder are under `apps/web/src/features/tracked-work/` (`issues/` for `RowStateChip.tsx`, `IssuesView.tsx` and `issuesModel.ts`).

## Project post-merge settings

A project can set its own post-merge statuses or choose a repository and use its workflow file. Clear the setting to use the default repository workflow again.
On the Tracked work page, the `Post-merge:` line under the project header shows where the statuses come from, with **Edit** to set another repository or an own list (one extra status per line) and **Clear** to remove the override. **None** means the workflow file was read and is absent or empty; **Not read** means it has not been read yet or could not be read.
On the host, use `cairn tracked-work workflow-setting <item id> --value <JSON or null>`; the director can use the `tracked_work_workflow_setting` tool. For statuses, pass `'{"kind":"statuses","postMerge":{"statuses":["Ready to deploy"],"onMerge":"Ready to deploy"}}'`; for a repository, pass `'{"kind":"repository","repository":"example/project"}'`.

Only pull requests merged in the workflow's repository can move tickets. Cairn must be able to read that repository's `.cairn/workflow.json`, including when the project sets its own target. Set `onMerge` to a completed status in the ticket's own team. The project setting takes precedence. The rule applies to merges after Cairn first sees `onMerge` for the project.

Cairn reads the ticket just before updating it, so a status somebody sets at the same moment can be replaced. Failed reads and writes are retried while the rule is enabled. A waiting move holds the project's Done status in the Linear mirror for at most two refresh intervals. Settled moves are final. If Cairn cannot verify the history, the project page and `cairn tracked-work show` list tickets that are still completed in another status.

## Read this first

- Nine row states can appear today: **Needs you** (from a lane asking a question, or an open ask that names the ticket), **Working**, **Waiting on run**, **Idle** and **Unknown** (from a lane, `rowStateOf` in `packages/sidecar/src/tracked-work-owners.ts`), **Blocked** (from Linear blockers, `issuesModel.ts`), **CI failed** and **In CI** (from the checks of the ticket's ready pull requests, `ciPullRequest`, `issuesModel.ts`) and **In review** (from Linear's In Review status, `isInReview`, `issuesModel.ts`). The web alone sets CI failed and In CI; the host never sends them as a row state. In review comes only from Linear's status. Its chip links nowhere. The last review round of each open pull request shows on its own line under the row, and does not change the row state.
- Needs you beats every other row state, In review included. A lane asking a question reads Needs you even when the question is aimed at its orchestrator rather than the operator, by design: the operator can see and answer it.
- A blocked or starting lane reads **Unknown**.
- A finished ticket's row in Completed issues ends with its delivery stage (`PageMember.stage`, set by `memberDelivery` in `tracked-work-page.ts`), in the words of `STAGE_WORDS` in `issuesBottomModel.ts`. An open ticket shows no stage. A done keel task shows its mapped ticket's stage, and nothing while that ticket is not loaded. The Merge column in the pull request table is a separate word per PR (`Open`, `Merged`, `Closed`, `Superseded`, `Not found`).
- A ticket in Linear's In Review that no lane claims and that has no open blocker, ask, or failed or running checks reads In review. A ticket in In Progress in the same position shows its Linear status as plain text, with no chip. With an open ask either one shows Needs you; otherwise with an open blocker it shows Blocked, then CI failed or In CI from its checks (`issuesModel.ts`). A started ticket that no lane claims and that has a merged pull request appears under its status after tickets without a lane when the status is declared in the project setting or its `.cairn/workflow.json`.

## Row states

A row's state comes from an open ask or a lane claim first. Only a ticket with neither falls back to Linear, with one exception: an idle lane gives way to its started ticket's own state, CI failed, In CI or In review in that order, instead of Idle (`issuesModel.ts`), unless an open ask names the ticket, which reads Needs you. The opened task's panel shows the same word under "On board", with the same checks link (`RowState`, `RowStateChip.tsx`).

| Value and label | The rule that sets it | Linear status | What an orchestrator does |
|---|---|---|---|
| `needs-you`, "Needs you" (`RowStateChip.tsx`) | Set by either trigger, and it wins over every other state. (1) A live lane claims the ticket and the lane's state is question (`rowStateOf`, `packages/sidecar/src/tracked-work-owners.ts`). (2) An open ask was posted with `cairn ask post --ticket <KEY>` and the key names exactly one tracked issue (`ticketIndex`, `tracked-work-owners.ts`, the same index lane claims use). The sidecar sets it on the ticket's lane rows (`withAsks`, `packages/sidecar/src/tracked-work-page.ts`). The web sets it on unclaimed rows from the page's asks: started rows in the lane section, and Todo, Backlog or Triage rows under "Other open issues" (`askOn`, `issuesModel.ts`; `OtherOpenIssues`, `IssuesBottom.tsx`). A Done or Canceled ticket with an open ask gets no chip, but its ask is listed under "Blocked by" and counts in the project's need-you count. The chip opens the oldest ask on the ticket, or the lane in Fleet when only a question set it. | any open status | Answer the ask, or read the lane's pane and answer the question. Only the operator can answer an ask (`askRequestFailure`, `packages/sidecar/src/operator-asks.ts`). |
| `blocked`, "Blocked" (`RowStateChip.tsx`) | `issuesByLane`, `issuesModel.ts`: the ticket is in a started status, no live lane claims it, no open ask names it, and at least one blocker is still open (a blocker not in Done or Canceled; `pageMember`, `packages/sidecar/src/tracked-work-page.ts`). The chip links to the first blocker that has a link (`blockerChip`, `issuesModel.ts`). A claimed ticket with open blockers shows its lane's state instead. A Todo or Backlog ticket with open blockers gets no chip; it is listed under "Blocked by" (`blockedMembers`, `issuesBottomModel.ts`). | In Progress or In Review, plus a blocked-by link to a ticket that is not Done or Canceled. | Explain it and move it: finish the blocker, dispatch it if the ticket is approved for a lane, or report the blocker by name. |
| `unknown`, "Unknown" (`RowStateChip.tsx`) | A lane claims the ticket and the lane's state is starting, blocked or unknown (`rowStateOf`, `tracked-work-owners.ts`; lane state values at `packages/contract/src/message-table.ts`). | none; a claimed row never reads Linear's status | Open the lane from the chip: the page passes the Fleet snapshot, so the chip links to the lane when exactly one live agent matches it (`TrackedWorkPage.tsx`). Blocked: read the pane, then answer it or report it. Starting: wait a minute. A lane that has not moved in a long time: restart it. |
| `ci-failed`, "CI failed" (`RowStateChip.tsx`) | The ticket is in a started status, and one of its pull requests is open, not a draft, and has failed checks (`ciPullRequest`, `issuesModel.ts`). A lane that is not idle, an open ask, or an open blocker on an unclaimed ticket outranks it. With several such pull requests, the chip picks the one with the lowest reference, compared as text. It links to that pull request's checks page, and is plain text when the pull request has no link. | In Progress or In Review | Read the failed check and send the fix to the lane. |
| `in-ci`, "In CI" (`RowStateChip.tsx`) | As CI failed, when no such pull request has failed checks and at least one has checks still running (`ciPullRequest`, `issuesModel.ts`). Passed checks, no checks, checks that could not be read and drafts give no CI chip. | In Progress or In Review | Nothing to move. Wait for the checks to end. |
| `in-review`, "In review" (`RowStateChip.tsx`) | The ticket's Linear status is named In Review (a started status; Linear has no review status type, so the name is the evidence, `isInReview`, `issuesModel.ts`) and no open ask, open blocker, failed or running checks, or running lane outranks it. An unclaimed ticket reads In review (`issuesModel.ts`). A claimed ticket reads In review only while its lane is idle (`issuesModel.ts`): a running lane still reads Working, a lane waiting on its run reads Waiting on run, a lane asking reads Needs you, a lane blocked or starting still reads Unknown, and an open ask on the ticket reads Needs you. The chip is plain text. The last review round of each open pull request shows on its own line under the row (`ReviewLine`, `IssuesView.tsx`; the words come from `reviewRoundText`, `packages/contract/src/tracked-work-page.ts`). | In Review | Nothing to move. Read the review round and resolve its findings; the merge moves the ticket to Done. |
| `working`, "Working" (`RowStateChip.tsx`) | A live lane claims the ticket, its state is running, and no open ask names the ticket (`rowStateOf`, `tracked-work-owners.ts`). A claim needs a lane with the ticket key recorded on it (`claimsFromRoster`, `tracked-work-owners.ts`), on a machine that can record ticket keys, where the key is a present member of exactly one tracked issue, on that issue's own connection (`claimsOn`, `tracked-work-attention.ts`). Only open tickets can have an assignment (`assignmentsOf`, `tracked-work-attention.ts`). | none enforced. A Todo ticket with a running lane still reads Working. | Nothing to move. |
| `waiting-on-run`, "Waiting on run" (`RowStateChip.tsx`) | The lane's turn has ended and a run it started in the background is still going. A live lane claims the ticket, its turn has ended (its state is waiting) while a run recorded by `run-and-notify` is still going, and no open ask names the ticket. A bare background command of an agent other than Claude is not recorded, so such a lane reads Idle (`rowStateOf`, `tracked-work-owners.ts`; `waitingOnRun`, `packages/contract/src/fleet/run-wait.ts`, which the fleet rail also reads). It counts as at work, and reads Waiting on run on a ticket in In Review too. Same claim rules as Working. | none enforced | Nothing to move. The lane is at work. |
| `idle`, "Idle" (`RowStateChip.tsx`) | A live lane claims the ticket, its state is waiting with no run of its own going, and no open ask names the ticket (`rowStateOf`, `tracked-work-owners.ts`). Same claim rules as Working. | none enforced | Give the lane its next step. |
| no chip: the Linear status as text | The ticket is in a started status other than In Review, has no live lane claim, no open ask, no open blocker and no failed or running checks. A started ticket that no lane claims appears under the project's declared post-merge status when it has a merged pull request. `issuesModel.ts` sets the state to null, and the row prints the Linear status name (`IssuesView.tsx`). | In Progress | Check the lane before calling it idle: a machine that is stale or offline loses its claims even when a lane is still running there (`readFleet`, `tracked-work-owners.ts`). If no lane is on it, dispatch it if the ticket is approved for a lane. |

Tickets in Todo, Backlog or triage that no lane claims get no row in the lane section. They are listed under "Other open issues" (`outsideKeel`, `issuesBottomModel.ts`), with a Needs you chip when an open ask names them.

## Tasks that wait for an outside event

A keel task whose row has `waitsFor` waits for something that is not a ticket. While its ticket is open and not started, the task is **Waiting**, even when its prerequisites are done; a ticket with no known status makes it **Not read** or **Not found** instead (`planKeel`, `packages/contract/src/keel-plan.ts`).

- **What the page shows.** `Waits for: <event>`, on the task's row, in its panel, on its Map card, in its box under **All sections and waves** and in the list of unlinked tasks. The waiting list under "Blocked by" also shows the open prerequisites (`BlockedBy`, `IssuesBottom.tsx`). A **Waiting** task whose Map card or unlinked-list row shows why (the event, or an `After ...` line) leaves out the word **Waiting**; with no reason shown it keeps it. `cairn tracked-work show` prints one line for each task that has an event and is not in flight.
- **Next step.** With a plan, the next step is a ready ticket with nobody on it, so it never names a task that still waits. A ticket that the plan names and no tracked project holds can be next too. With none ready it reads "Nothing ready: 6.51 waits for: three green nights" or names the open earlier tasks, and "Next step: not read" when it could not check (`planNextStep`, `packages/sidecar/src/tracked-work-ready-view.ts`).
- **A ticket without a row.** A ticket that no plan on its Linear connection names is judged from its own Linear read: ready, held by a blocker or a leading wait, or not read. It needs no readable plan of its own project. Next step skips an unplanned Backlog ticket when the project has a plan. Other ready tickets without a row come after the plan's tickets, by priority and then by key. A project without a plan orders its ready tickets this way. Where lanes were never set up, it keeps the priority order of all open tickets.
- **Outside the keel.** A Backlog ticket is not counted outside the keel. Neither is an open ticket of the same project that blocks an open planned ticket of that project, directly or through other open tickets of that project.
- **Which plan names a ticket.** The last accepted read of each plan counts, also after a failed read or a broken Keel link. A plan file that GitHub says is missing, on a branch that exists and without an error, names no ticket. While any other plan was never read, no ticket it may name is called ready, and a failed read of it is listed with the project's failed reads.
- **Started or finished work wins.** A started ticket's task is in flight and still shows the event. A finished task is done and does not.
- **How to clear it.** Remove `waitsFor` from the row. The next accepted keel read makes the task ready when its prerequisites are done. Cairn never clears it by itself.

## Ready tasks

A task with a ticket reads **Ready** only when the plan's order, the ticket's Linear blockers and the start of its description all allow it (`rowVerdicts`, `packages/sidecar/src/tracked-work-page.ts`). The count "N ready" counts the same rows.

- **Held.** An open blocker, or a description that starts with "Waits for:" or "Trigger:", makes the task **Waiting**. The task and the next step say why: `Waits for: CAI-9, CAI-12` or the words of the description. An event in the plan's own row comes first.
- **Cannot be judged.** The task is **Not read**, with the reason of the ticket that could not be read, its own or an earlier task's: not read yet, read failed, Linear's hourly limit, or last answer too old. When the project's own plan or tickets cannot be used, the reason is that read's: read failed, Linear's hourly limit, not read yet, or last answer too old.
- **After a webhook or a retry.** When Cairn reads the tickets again on their own, it reads the plan too if the plan would otherwise be too far behind them to use.
- A task without a ticket follows the plan's order alone.

## The notice about ready tickets

Cairn types a message into an orchestrator's pane about ready tickets that have no lane and no open pull request. It starts with "Automated notice:". A crew gets one message for all of its projects, with or without a plan.

- **Off at first.** `sidecar.readyTicketNotices` in the host's config is unset at first, which counts as `log`. With `log`, no crew or director is told about any ticket: the host's log records what would be sent and to whom. Set it to `send` and restart the host.
- **When.** After 6 hours of the time that the page shows, and once more a day later. A crew gets at most one message an hour, and so does the director about one crew.
- **What it names.** The 3 tickets with the highest priority, and one number for the rest. Tickets with Low or no priority are only in that number. The number counts all of the crew's other tickets that wait with nobody on them, told before or not. When no other ticket is due, nothing is sent.
- **What counts as told.** Only a ticket named in a typed message. When Cairn cannot tell whether it was typed, it sends the message again a day later. A refused or expired message is tried again after the next refresh.
- **A new orchestrator.** When you name another orchestrator for the project, the new one is told of every ticket again.
- **The director.** The director hears of a ticket once, a day after the crew was told. This holds only for a project of a crew the director directs.
- **No orchestrator to reach.** The director hears after the same 6 hours. The message says that the orchestrator "could not be reached" and why: it is not running, more than one agent has its name, or it had no session in two rounds. While Cairn cannot tell, the message waits.
- **An open question.** A ticket named by an open ask (`--ticket`) is left out. After the answer, a notice that is still due waits 6 hours more. Retrying the delivery of the answer starts these 6 hours again. When the asks cannot be read, the ready tickets wait for the next round and the host's log says so.
- **A merged pull request.** A ticket with one is left out of the notice, and stays on the page.
- **Two plans.** A ticket that waits in the plans of two projects is told once, by the project that holds it, or else by the one tracked first.
- **Tickets that cannot be judged.** A ticket that Cairn cannot judge is not named, and the host's log says so once for its project. The others are still named.
- **How to end it.** Start a lane, open a pull request, block the ticket in the plan or in Linear, start its description with `Waits for:` or `Trigger:` (plain or bold), or close it. While blockers or the leading description wait have not been read yet, the ticket is never called ready: the page says it cannot tell and keeps the stored wait time. If a held ticket becomes ready again later, that is a new wait.

## A plan that cannot be read

While Cairn cannot read a project's plan, it sends no notice about the project's tickets. After a day it tells the director, with the project, the plan's repository and file when known, and the reason (`tellUnreadable`, `packages/sidecar/src/tracked-work-keel-notices.ts`).

- **When.** A read of the project, of the plan, of its link or of the tickets has failed or found nothing, a day or more after the last good one. For a plan or plan link never read well, the day counts from the newest good read of any plan of the project, else from when it was tracked; for the project or ticket read, from when it was tracked. The host must also have seen it fail for an hour, and starts that hour again after a restart. An old read alone is no failure, so a host that was asleep reads again first.
- **Once.** The director hears once for each failure, also after a restart. After a good read the next failure is new. When Cairn cannot tell whether the message was typed, it sends it again a day later.
- **One message.** Projects that are due together share one message, grouped by reason, at most one message an hour. It names up to 10 projects; the rest come later.
- **Who.** Only projects of a crew the director directs, and not while the host has just started.
- **Not a failure.** A project that a good read shows without a plan, a plan that is not merged yet, or an abandoned project.

## Ready tickets with nobody on them

A ready ticket waits when no lane and no open pull request is on it. The host stores when it first saw that, so the time is "seen", and a restart keeps it. The page and `cairn tracked-work show` print the same answer (`readyWaits`, `packages/sidecar/src/tracked-work-ready-waits.ts`), and `--json` carries it as `readyWaits` and `readyTickets`.

- **The ticket.** `Ready, no lane, seen since <time>`, with its key, on its task's row in "Other open issues" and as "Lane" in its panel.
- **The project.** Its row in the project list says how many tickets wait and the oldest time: `3 ready, no lane, oldest seen <time>`. A started ticket is never counted.
- **Cannot tell.** The project's row says `Cannot tell if waiting: 2 tickets`, apart from the count. The ticket says `Cannot tell if waiting:` with a reason from the table below. When a ticket may be missing from both numbers, because the plan, the tickets or one task could not be read, the project's row also says `Cannot tell if tickets wait:` with the reason, or `Cannot tell if other tickets wait:` beside a count. `--json` carries this as `judged` in `readyWaits`: `yes`, `no-plan` or the reason.
- **No row of its own.** A counted ticket that no other row shows is listed under "Other ready tickets", for example one that started or finished while the plan could not be read. A ticket that left the tracked projects goes by the key the plan last used.
- **Not connected.** `<machines> not connected` names the machines whose lanes nobody can see now. It shows only beside a count or a "Cannot tell". A lane on such a machine that Cairn never saw does not stop a wait.
- **Nothing at all.** No ready ticket waits, the project has no plan, or lanes were never set up.
- **When a wait ends.** A lane on the ticket or an open pull request ends it, and so does a ticket that is no longer ready. A new time starts only when Cairn has confirmed that both the lane and the pull request are gone. The old time never comes back.

| Reason | What to do |
|---|---|
| plan or tickets not up to date | Check the source indicators for Linear and GitHub, of the project that holds an earlier task too. |
| lanes not read | Fix the machines named under the page header. |
| a machine's lane list is not up to date | Wait a minute. If it stays, check that machine's connection. |
| its last lane's machine is not reporting | Start that machine or its connector, or check there that the lane has ended. |
| a lane's ticket was not read | Open the lane that last had the ticket. If it has ended, close it. If two tracked issues share the key, remove the wrong one. |
| Cairn just started | Wait for the machines to connect. |
| pull requests not read yet | Wait for the next read, usually within half an hour. |
| pull request read limit reached | Wait. Cairn reads again when the limit allows it. |
| pull request read failed | Check the source indicators for Linear and GitHub. |
| pull requests not up to date | Wait for the next read. If it stays, check the source indicators. |

A started ticket gets no time. Its task shows Stalled, with "No lane or PR", only when a machine reports its lanes and no connected machine's list is missing or old (`lanesKnown`, `packages/sidecar/src/tracked-work-page.ts`). It is not Stalled when a confirmed merged pull request belongs to a ticket in a post-merge status declared in the project setting or its `.cairn/workflow.json`. It is also not Stalled while an open ticket that blocks it has a lane or an open pull request. An OPS or SPIKE task is never Stalled.

## Whether a lane may start

`cairn tracked-work may-start <ticket key>` says whether a lane may start on a ticket. The host reads the plan from GitHub and the tickets from Linear when you ask, so the answer can be newer than the page. It changes nothing. Directors and orchestrators have the same answer as the tool `tracked_work_may_start` (`packages/sidecar/src/tracked-work-may-start.ts`).

| `kind` with `--json` | Meaning |
|---|---|
| `ready` | No earlier task, outside event, description wait or open Linear blocker holds the ticket. `first`, with `ticket` and `title`, is there when the page's next step for the project is another ticket. |
| `already-started`, `finished` | The ticket's own Linear status. The plan is not read. |
| `waits-for-task` | An earlier task in the plan is still open. The first open earlier task in plan order: `task`, `title`, and `ticket`, which is null when the task has none. |
| `waits-for-event` | The ticket waits for an outside `event`. `heldBy` is `plan` for the task's own wait, and `ticket` for a description that starts with `Waits for:` or `Trigger:`. |
| `waits-for-blocker` | Open Linear tickets block this one. `blockers` lists their keys. |
| `not-in-plan` | The ticket is in triage, and no plan on the board names it. A plan whose file is missing names none. `repository`, `ref` and `file` say where to add it; a null `ref` is the default branch. It does not prevent a start or say whether the ticket is blocked. |
| `no-project`, `project-not-on-board` | No plan on the board names the ticket, and it has no project or its project is not on the board. Its blockers and description are not judged. |
| `project-has-no-plan` | The ticket is in triage, and its project has no plan. |
| `not-read` | The host could not tell, and `reason` says why. It says nothing about the ticket. |

- **The same rule as the page.** An earlier task comes first, then the plan's outside event, then the description wait, then an open blocker. A ticket without a row in a project on the board is judged on its description and blockers. A ticket in triage is judged by the plan alone. With more than one page of blockers and none open on the first, the answer is `not-read`.
- **Ticket facts.** Whenever the host reads the ticket, `--json` and `tracked_work_may_start` also carry a `ticketFacts` object beside `kind` with `key`, `project` (`null` when the ticket has no project), `stateType`, `labels` (each with `name` and `group`, or `null` without a group), `labelsIncomplete`, `blockers` (each with `key` and `stateType`), and `blockersIncomplete`. These come from the same Linear read as the answer, with no description, comments or links. When a list is only the first page or was not read, its incomplete flag is `true`. When the host could not read the ticket, `ticketFacts` is omitted.
- **Which plan.** Every plan on the same Linear connection that names the ticket counts. A hold in any of them answers, and `ready` needs all of them. The ticket's own project's plan is asked first, and a hold there answers at once. The host asks Linear for the Keel links at that moment, so a link changed a minute ago counts. A ticket that moved to another team is also found by its earlier keys. A ticket that its own plan calls ready also costs the request for the other projects' Keel links, one for ten projects.
- **A broken plan.** An unread plan in the ticket's own project puts the ticket in doubt if it was never read or last named the ticket. An unread plan in another project does so if it last named the ticket. When no readable plan names the ticket, a plan that was never read puts it in doubt, as does an unresolved name on the board. May-start first asks Linear about unresolved names. It keeps that doubt only when a name could not be read, or Linear finds no ticket and Cairn does not know the team. A failed link uses the last accepted plan at the last known address, or the last confirmed answer that the project had no plan. A deleted project uses its last accepted plan.
- **The ticket's own hold.** For a ticket in a project on the board, outside triage, a description wait or open blocker answers even when a plan cannot be read, the host runs out of time or a later read fails.
- **Exit code.** 75 for `not-read`, which includes an older host, a host that cannot be reached and an answer this version does not know. 0 for every other kind.
- **Time.** The host gives up after 10 seconds, and the command after 15.
- **What a lane start does with it.** The lane check of agent-config asks this command for `cairn lane start` and `cairn lane set-ticket`. It refuses on `waits-for-task`, `waits-for-blocker` and `waits-for-event`, and on an open blocker that it reads in Linear itself. For `not-in-plan`, the start goes on with one line that says so. For `not-read`, an older Cairn or no answer in time, the start goes on with one line that says why the plan was not checked.

## Reading one pull request fresh

`cairn tracked-work pr-read <owner/repo#number>` (or `--json`) asks the host to read one pull request now without waiting behind queued board reads. Directors and orchestrators have the same JSON answer as the tool `tracked_work_pull_request_read` (`packages/sidecar/src/tracked-work-read-pull.ts`). Both say `A reading, not permission to merge.`.

| `kind` with `--json` | Meaning |
|---|---|
| `reading` | Prints the head commit and target branch (with initial read and verification times), each required check, the review result for that commit and the linked ticket, each with its read time or the reason it was not read. A pull request in a merge queue carries `inQueue: true` ("in the merge queue"), and a required check absent from the head commit once its runs have ended carries `from-queue` ("comes from the merge queue") when the pull request can go through a queue. A review round without a stored review run carries `targetBranch: null` and says `Review target branch not known.`. |
| `changed` | The head commit or target branch moved during the read; both report `Changed, ask again` with what moved. |
| `not-read` | The host could not read the pull request (including repositories Cairn is not connected to, connection failures and GitHub limits), and `reason` says why. |

- **Merge readiness.** A `reading` includes `mayMerge` with the answer, its reasons and the time of the oldest read. The answer is watching only. Cairn does not check whether a review is needed or how much review is needed here.
- **Exit code.** 75 for `changed` and `not-read` (no reading, ask again). 0 only for `reading`.
- **Hourly limit.** Fresh reads get their own share of GitHub's hourly points (5 percent, 250 of 5,000), separate from the board and single lookups. About ten readings an hour are always available, and more when the host's open pull request list uses less than its 200-point budget. Use it for one pull request at a decision, not for watching; when the share is used up, both say so without retrying automatically.

## Recorded agent starts

The host records every agent it starts, and every resume into a new pane: the ticket, who started it, how it ended, and the readiness answer. A relaunch in the same pane and the check that only starts an agent are not recorded. Recording never refuses or delays a start.

A start with a ticket is judged beside it, and the answer says whether the ledger would have refused it. It would when the ticket waits for an earlier task of its plan, for something named in the plan or at the start of its description, or for an open blocker in Linear. A ticket already In Progress that an agent has worked on is not refused. "not read (not-judged-yet)" is normal for the first seconds of a start. It stays only when the host stopped before it judged the start, which it does not do later.

Read the records with `cairn tracked-work starts`, or with the MCP tool `tracked_work_starts_read` (director and orchestrators). Both work without Linear.

- `--start <id>` shows one start, also by the ID of one still pending.
- `--ticket <key>` shows one ticket's starts.
- `--would-refuse` shows the starts that would have been refused.

Newest comes first. A line under the list says how many rows did not fit. "No ticket" means the start had none; "not read" means Cairn could not tell, with the reason in brackets. "Recording since" is when the host last began to record.

## Where Needs you comes from

- **Lane questions.** Every read with lanes set up maps a question lane on an open ticket to Needs you, no matter who reads the page, including signed-in automation. The operator's page also counts an open ask on a finished ticket.
- **Asks.** Only an ask posted with `--ticket` links to a ticket; the page never reads a key from an ask's title or body. Asks posted without it stay in the Asks list on the Asks page and never reach a row.
- **Who sees asks.** Only a live operator's read opens the ask store (`readAsks`, `packages/sidecar/src/tracked-work-read.ts`). Signed-in automation gets no asks, no ask-driven Needs you, and "Asks" stays in Not set up.
- **Asks not set up.** "Asks" leaves Not set up once the ask store is read, even when it has no ticketed asks (`tracked-work-page.ts`). With no ask store, or a read that fails (the failure is logged), it stays Not set up, "Blocked by" says "Asks not set up" instead of "No asks", and question lanes still read Needs you.
- **The count.** The project's "needs you" count is the number of distinct tickets that need the operator: a question lane, an ask, or both on one ticket count once (`withAsks`, `tracked-work-page.ts`). It shows on In progress, Blocked and Not started, including while asks are not set up (`statusText`, `railText.ts`). An issue tracked in two projects counts in both.
- **Answered or withdrawn.** The next read drops the ask, and the row returns to its lane's state, Blocked, or its Linear status.

## When a project reads Blocked

A project reads **Blocked**, with its reason, when none of its open tickets can move. The page and `cairn tracked-work` share one rule (`projectStatus`, `packages/sidecar/src/tracked-work-status.ts`).

- **A ticket can move** when a lane works on it or waits for its own run, or when its lane's state is unknown. Otherwise an open ask holds it, in review too. Otherwise a ticket in review, or with an open pull request, can move; on a ticket that is not started, that read may be at most 10 minutes old. Otherwise an open blocker in Linear holds it. A ticket that is not started is also held by an open earlier task in the plan, and then by the outside event its task waits for. A ticket with none of these can move, in Backlog too. A ready task that has no ticket yet can move as well.
- **The reason** is one of "Waiting on you, and on CAI-n", "Waiting on you and an outside event", "Waiting on you", "Waits for CAI-n" and "Waits for: <event>". The ticket is the one at the end of the chain, which follows Linear's blockers and the plan's earlier tasks together (`planHolds`, `tracked-work-status.ts`). In a circle it is the first one; a task without a ticket is named "task 4.12 (title)".
- **The number of blocked tickets** counts each open ticket once, for an open blocker in Linear or an open earlier task in the plan. The page, `cairn tracked-work` and the "Blocked tickets" list use the same tickets. Only a ticket that is not started counts through the plan.
- **An unknown or old plan.** An earlier task whose state is unknown holds nothing. The same goes for one whose ticket belongs to another project that has not been read recently. A failed or old read of the plan holds and counts nothing, so only Linear's blockers and asks can then make the project Blocked.
- **A lane's question** counts in "needs you" but does not hold its ticket, since its orchestrator may answer it.
- **Machines.** A machine without a connection counts as switched off and does not prevent Blocked; the status names it as not connected. A connected machine that gives no current lanes does prevent it, and so does a machine that is not connected in the first 5 minutes after the host starts.
- **Old reads.** A project never reads Blocked on a failed or old read of its tickets, while a finished ticket still has an open pull request, or before the first try to read a finished ticket's links. It waits for the first read of a linked pull request too, for one refresh interval at most.
- **Two readers.** The command line may not see asks, so it can show a different status from the operator's page.
- **Linear.** The mirror never writes Blocked. For a Blocked project it writes In progress, or In review when one of its tickets is in review.
- **Not started.** A project that has not begun stays Not started, whatever its tickets wait for. A lane at work begins it.

## When a project reads Ready to deploy

A project with a ticket in a completed waiting status can read In progress, Blocked or Idle. The board reads **Ready to deploy** when pull request reads confirm delivery and only post-merge work remains. A waiting ticket without a confirmed merge keeps the board In progress. The Linear project mirror uses In progress or In review while the ticket waits.

## Which checks a branch requires

GitHub shows a required check on a commit only once the check exists there. So the host reads, about once an hour, what the target branch of each open pull request on the board requires.

- **The list.** Each check's name, the app it must come from (the app's number) or any app, and whether a branch rule, the older branch protection or both named it.
- **Three answers.** A list, nothing required, or not read with the reason. A failed read keeps the last list and the time it was read.
- **Earlier lists.** When a branch's list changes, the one before it stays stored with its times.
- **Where to see it.** The host's sidecar log gets a line starting `Tracked work: required checks of` for each branch when its list is first read or changes, and when a read starts failing or fails for a new reason.

## Tasks whose ticket is in another project

A keel task can name a ticket that another project holds. Its row, its panel and its Map card show the ticket's key, that project and the ticket's Linear status (`OtherProjectTicket.tsx`, `mapInputOf` in `map/mapInput.ts`).

- **Opening it.** Click the key in the row or the panel to open that project with the ticket's panel. The Linear link beside it opens the ticket in Linear. A Map card opens the task's own panel.
- **When it cannot open.** The ticket is looked up once. If it is not in the project, the project is missing or too large to show, or a part of Completed issues cannot be read, nothing opens and the address drops the ticket. After a failed read, Completed issues stays open with Retry; pressing it loads the list and opens no ticket.
- **In flight.** A started task is listed under "Other open issues" in "In flight" (`inFlightElsewhere`, `issuesBottomModel.ts`). Its row has no lane text, and its panel says `See <project>` for the lane, because the lane belongs to the other project. While Cairn cannot tell whether the ticket waits, both say `Cannot tell if waiting:` with the reason instead.
- **Canceled.** A canceled ticket finishes its task, and the status still reads Canceled.
- **External.** A key that no tracked project holds reads "External". Its key opens the ticket in Linear once Linear has answered with its address. Cairn asks Linear for such a ticket's status, blockers, and leading `Waits for:` or `Trigger:` wait on a refresh, about every 30 minutes at most, so a finished or canceled one still finishes its task and a blocked one is never called ready (`#askOutsideTickets`, `packages/sidecar/src/tracked-work-refresh.ts`).

## Tasks whose ticket is not read or not found

A keel task whose ticket has no known status is **Not read** or **Not found** instead of Waiting. It is never ready or done, and it gets no wave part.

**Not found** means Linear answered that there is no such ticket, or has it only in the trash. Correct the key in the plan. **Not read** comes with one reason (`KEEL_NOT_READ_WORDS`, `packages/contract/src/tracked-work-page.ts`):

| Reason | What it means | What to do |
| --- | --- | --- |
| Not read yet | Cairn has not asked Linear for this ticket. | Wait for the next refresh. |
| Two tasks name this ticket | The plan gives the same ticket to two tasks. | Keep the ticket on one task in the plan. |
| Project not read | A project on the board should hold the ticket, and no read of that project settles it. | Refresh that project. |
| Connection doesn't read this team | The Linear connection of the plan's project does not see the ticket's team, or was removed. | Give the connection access to the team, add it again, or correct the key. |
| Linear's hourly limit reached | The read was held back or refused by the hourly limit. | Wait for a later refresh. |
| Read failed | The last read ended without an answer. | Wait for the next refresh; if it stays, check the connection in Settings. |
| Last answer too old | Linear's last answer is too old to trust. A finished or canceled ticket never gets too old. | Wait for the next refresh. |

- **Where it shows.** The two states have their own lists under "Other open issues", with the reason on the row. The task's panel, its Map card and the list of unlinked tasks show the reason too, and a folded box on the Map counts such tasks (`foldedShape`, `apps/web/src/shared/keel-map/keelMap.ts`).
- **The tasks after it.** An unfinished task that comes after such a ticket reads `After <ticket> (not read)` or `After <ticket> (not found)`, also when finished tasks stand between (`keelView`, `packages/sidecar/src/tracked-work-page.ts`).
- **Under "Blocked by".** Such a task stays in the waiting list there while a direct prerequisite is not done or an outside event holds it (`BlockedBy`, `IssuesBottom.tsx`).
- **On the command line.** `cairn tracked-work show` prints one line for each such task and for each task after one. `--json` gives them as `state`, `notRead` and `afterUnread`.

## What happened after each recorded step

For each project the board setting names, `cairn tracked-work show <item id>` lists the next steps of the last seven days. Steps still in force come first, then the newest. Under each step stands what Cairn saw on that ticket while the step was in force. The director's tool `tracked_work_ready_read` gives the same under `after` when `list` is `board`. The Tracked work page shows it in a project's Next steps tab. Cairn does not say whether the two belong together. You read both and decide.

- **What can be missing.** The list shows what Cairn has stored. Something that was there only briefly, or while a machine or the host was away, can be missing. A very short lane can be missed. A lane stands only where it was first and last seen. Of an open pull request only the last review round is stored, and of a ticket only the last approach check.
- **"Nothing new seen".** Nothing in the list falls into the time of the step. A lane that ran the whole time can still have been there.
- **Times.** "First seen", "last seen" and "Seen merged" give the time Cairn saw it, not when it began or ended.
- **Commits.** "Commit" beside a merge is the merge commit. "Head" is the pull request's own last commit.
- **Two tickets.** Something that belongs to two tickets stands on both.
- **"Not read", "not read since".** Cairn has no good reading of that source from after the step ended, so something can be missing. The time is that of the last good reading. While a step is in force, the newest reading must be good. A merged pull request needs no later reading.
- **"At the latest".** Cairn did not see when the step ended. It ended by that time.
- **"Commits that cannot be read".** That many stored commits are damaged. The others are shown.
- **Length.** At most 50 steps are shown, fewer when they are long. The answer says how many were left out.
- **"Could not read what happened".** The rest of the list is still complete.

## Blocking links the plan does not have

The plan owns the order of its tasks, and nobody copies its dependencies into Linear. A project's Notes list a Linear blocking link only when the plan disagrees with it (`compare`, `packages/sidecar/src/tracked-work-keel-notes.ts`).

| Line | What it means |
|---|---|
| `CAI-1 blocks CAI-2 only in Linear` | The plan has no order between the two tickets. It can call CAI-2 ready while the link still holds it. |
| `CAI-1 blocks CAI-2 in Linear, the plan has the reverse` | In the plan CAI-1 waits for CAI-2, directly or through other tasks. |

- **What to do.** The crew that owns the project decides which side is right: put the dependency into the plan, or remove the link in Linear. Cairn changes neither.
- **What gives no line.** A dependency that only the plan has, a link the plan already follows through other tasks (one without a ticket counts too), a link with a finished ticket at either end, and a link to a ticket that is not in the plan.
- **Other projects.** Two tickets of one plan are compared even when another tracked project holds one of them. While the last read of the blocked ticket's project failed or is old, its links give no line.
- **Whether the blocker is open.** The newest read that knows the blocker, matched by issue ID across tracked projects and outside tickets, decides both closing and reopening and shows the blocker's current key.
- **No current read.** While the plan or the project's own issue list has no current read, the Notes say "Keel check skipped" with the reason instead.

## Delivery stages

The delivery stage comes from the ticket's completed category and linked pull requests (`memberDelivery`, `packages/sidecar/src/tracked-work-page.ts`). Completed issues displays it when the ticket has left the waiting statuses.

The project's workflow setting or its repository's `.cairn/workflow.json` declares the post-merge statuses. For a ticket in Linear's completed category, every declared status except the final one is a waiting status. The final status is `onVerify` if set, otherwise `onDeploy` if set, otherwise `onMerge`. Waiting tickets appear under their status in Issues, with their plan tasks in flight. The Completed issues count, list and latest entry omit them. Tickets they block in Linear and later plan tasks can proceed.

| Value and label | The rule that sets it | Linear status | What an orchestrator does |
|---|---|---|---|
| `not-done` (no label on the page) | The ticket is not in a completed status, so it has no completion record (`tracked-work-page.ts`; the contract ties completion to the Done category, `packages/contract/src/tracked-work.ts`). Linear's Duplicate counts as Canceled (`categoryOf`, `packages/sidecar/src/tracked-work-linear.ts`). | Backlog, Todo, In Progress, In Review, Canceled, Duplicate | For open work, dispatch it if the ticket is approved for a lane, unblock it, or report the blocker. A Canceled or Duplicate ticket in the current wave is wrong for the wave: report it. |
| `completed-not-merged`, "Completed, not merged" (the Merge column shows `Open`, or only `Closed` and `Superseded`) | The ticket is done, but its linked pull requests do not show that the work was merged. Done, the links read is confirmed, there is at least one linked PR, and the delivery test fails. The test needs one PR merged and every other PR merged, closed unmerged or superseded (`tracked-work-page.ts`). So any open PR fails it, and so does a set of PRs that were all closed without a merge. If any linked PR's merge read is unconfirmed, the stage is `pending` instead (`tracked-work-page.ts`); if any is confirmed gone, it is `unknown` (`tracked-work-page.ts`). | Done | Find the PR. If it is open, take it through its review loop to merge. If every PR was closed unmerged, the code did not land: reopen the ticket or file the replacement. |
| `merged`, "Merged" (the Merge column shows `Merged`) | Done, links confirmed, and the delivery test passes: at least one linked PR is merged and none is open (`tracked-work-page.ts`). It reads `pending` instead if any linked PR's merge read is unconfirmed, and `unknown` if any is confirmed gone (`tracked-work-page.ts`). | Done | Nothing. Check the change landed by content on the fetched main branch, then clean up. |
| `done-without-pr`, "Done without a PR" (the PR table has no row for it) | The ticket is done, and Linear lists no pull request for it. Done, the links read is confirmed, and Linear lists no linked PR (`tracked-work-page.ts`). | Done | Expected for an ops or spike ticket with no PR. Otherwise the PR is not linked: check it carries the ticket key, or report it. |
| `pending`, "Coming soon" (the Merge column may show nothing yet) | Done, and a read the stage needs has not confirmed yet: the links read (`tracked-work-page.ts`) or a linked PR's merge read (`tracked-work-page.ts`). Linear's membership is stored before its PR links are read, so every cold load shows it first, and it stays while a read keeps failing with nothing confirmed. | Done | Wait for the next read. If it stays, check the source indicators for Linear and GitHub and the no-access owners list. |
| `unknown`, "Unknown" (the Merge column may show `Not found`) | Done, and a confirmed read left the stage unreadable: the links read found the ticket gone (`tracked-work-page.ts`), or a linked PR was confirmed gone (`tracked-work-page.ts`). | Done | Read the PR yourself: the page confirmed it cannot be found. |

## Who moves a ticket to Linear's In Review

Cairn doesn't move a ticket to In Review. The lane or the orchestrator that queues the first review round sets the ticket to In Review at that point. In trig-point/cairn the PR is already ready then; other repositories mark it ready after the round's findings are resolved. A fix round leaves it there, and the merge moves it to Done through Linear's GitHub automation. The page only reads that status from Linear (the membership read already stores it); it reads nothing from the review service.

Linear also has a no-code fallback. Each team has pull request automations under Settings > Teams > the team > Issues > Rules > "Pull request and commit automations". Setting "On PR open" to In Review and "On draft PR open" to In Progress would move a linked ticket on its own. See the "Workflow automation" section of Linear's GitHub integration docs.

## When lanes are not set up

Lanes count as set up when at least one machine reports a fresh roster and can record ticket keys on lanes (`fleetReporting` in `packages/sidecar/src/tracked-work-read.ts`; `tracked-work-page.ts`). Machines that give no lanes are named, each with a reason, under the page header. While no machine can record ticket keys, there are no claims, so no row reads Working, Waiting on run, Idle or Unknown, and only asks can make a row read Needs you.

An unclaimed started ticket shows In review in Linear's In Review and its Linear status as text otherwise; Needs you wins when an open ask names it, then Blocked when it has an open blocker, then CI failed or In CI from its checks (`issuesModel.ts`). With lanes not set up and no lane group on screen, the first section is titled "In progress in Linear" instead of "Issues by lane" (`IssuesView.tsx`), and the "No lane" text is hidden (`IssuesView.tsx`). If any machine's claim fills a lane group, the title stays "Issues by lane". An orchestrator who sees "In progress in Linear" has no lane data: fix the machines named under the header before reading anything else on the page.

## How staleness changes a state

The board reads Linear at the connection refresh interval. When polling is on pace to use the hourly allowance available before individual reads are refused, projects with no recent changes and no started tickets may be read every other interval. Webhook signals can request an earlier read. The host log reports polling use.

Three different things are called stale. None of them changes a delivery stage, and only the third changes a row state.

- **A project that has made no progress.** Progress is the newest start, review, completion, reopening or merge time; with none, the registration time (`staleness`, `tracked-work-attention.ts`). Moving a ticket back out of Done or Canceled counts as a reopening (`isProgress`, `tracked-work-attention.ts`). A move counts as a review when it enters one of the team's configured review states, or, for a team with none configured, a state named In Review (`isReviewState`, `tracked-work-state.ts`). The project is stale when that is older than its tier's window: 3 days for Now, 7 for Next, 14 for Later (`DEFAULT_NEGLECT_DAYS`, `packages/contract/src/config-values.ts`). The only effect is the text "no progress since <date>" beside the project's In progress, Blocked or Not started word (`railText.ts`).
- **A source read that is old.** A project, membership or keel read whose last accepted read is older than the connection's poll interval plus one sweep tick (a quarter interval) shows its source as `stale`. When a crowded poll skips that project, its limit gains one interval through the next poll; at the following tick the board decides whether to skip it again. A link read is stale after the same limit plus the hourly link sweep, even when a later read of that source failed or was delayed by a quota cooldown. The line under the source still counts the reads not read and dates the rest (`connectionPolicy`, `packages/sidecar/src/tracked-work-linear-connections.ts`; `sourceEvidence`, `tracked-work-page.ts`; `statusOf`, `packages/contract/src/tracked-work-page.ts`). A source with a failed or missing read and nothing old shows `partial`. Merge reads never go stale. The delivery stage rules are only those in the table above.
- **A machine whose roster is old.** A machine with a stale, missing or offline roster gives no lanes (`readFleet`, `tracked-work-owners.ts`). Its lanes lose their claims, and the started tickets they held fall back to Needs you when an open ask names them, else Blocked, else CI failed or In CI from their checks, else In review when Linear's status is In Review, else their Linear status as text. A ticket in Linear's In Review whose lane was idle keeps CI failed, In CI or In review, since those do not come from the lane, unless it has an open blocker, which reads Blocked, or an open ask, which reads Needs you. A question on that machine stops reading Needs you until the roster is fresh again. So a ticket can stop reading Working with nothing changed on the ticket.

## Words that look the same

The project status words (Blocked, In progress, Done) in the rail are a different set from row states. A project reads In progress even when a ticket is in review (`projectStatus`, `tracked-work-status.ts`). [When a project reads Blocked](#when-a-project-reads-blocked) is a different rule from a row's Blocked. Waiting on run takes its words and its rule from the fleet rail. Every other row state follows the table above, not the fleet rail's word for the lane (`RowStateChip.tsx`).
