## 1. Store and source reads

- [x] 1.1 Tracked work items and their source observations persist on the host and read back the same after a restart (merged: #2633, #2636)
- [x] 1.2 A Linear driver reads one tracked project's issues, priorities and workflow history into stored observations, keeping the last good read (merged: #2641, #2645)
- [x] 1.3 Merge observations for a tracked project's linked PRs come from the configured GitHub connection (merged: #2712, #2718)

Run a real project read for 1.2 with a project spanning multiple pages. For 1.3, smoke the real read boundary and prove correlation for a matching and a mismatched repository and revision.

## 2. Each project's state and its Linear mirror

- [x] 2.1 Each tracked item's state, staleness, owner and next step are derived from its stored observations alone
  Merged: the reducer and evidence notes (#2657, #2659), staleness, blocked members, next step and owner rules (#2681), and the live read's neglect windows and owner evidence (#2740, #2756). Left: the host loop does not consume the evaluator's refresh requests (task 2.4, CAI-5723).
- [x] 2.2 Linear mirror, part B: the refresher writes each opted-in project's status and an update on change, recovers interrupted mirrors and repairs hand edits (CAI-5795, part B; parent CAI-5278) (merged: #2901)
- [x] 2.3 A tracked item keeps its observed progress when a member is canceled and the next read's history starts at the cancellation (CAI-5480) (merged: #2868)
- [x] 2.4 The host refresher runs the refresh requests the tracked-work evaluator emits, instead of only its fixed poll (CAI-5723) (merged: #2802)
  Last piece of 2.1: nothing outside tests reads `refreshRequests`, which the evaluator sets at packages/sidecar/src/tracked-work-state.ts:75.
- [x] 2.5 Linear mirror, part A: mirror config, the schema 3 mirrors table and a read-only Linear seam with status catalog validation (CAI-5794) (merged: #2852)
- [ ] 2.6 A tracked project is never "In review": the state leaves the reducer and the Linear mirror (CAI-5429)
  Parked. The mirror's result in 3.1 waits for this task, because a mirror set up today would write In review. Its other half, "Blocked", is 2.8.
- [x] 2.7 docs/wiki has one table mapping each tracked work row state and delivery stage to the rule that sets it, its Linear status, and what an orchestrator does (CAI-5709) (merged: #2795)
- [x] 2.8 A tracked project in which nothing can move reads "Blocked" with its reason, on the page and on the command line (CAI-6794)
  The second half of 2.6. A project whose open tickets all wait for another ticket, an outside event or the operator says so instead of "In progress". One function gives the status to the page, the summary and the command line. It never says Blocked on an old or missing read. Tests: pairs of cases that differ in one fact.
- [x] 2.9 A project's "Blocked" status and its count of blocked tickets also read the plan's dependencies, not only Linear's links (CAI-6851)
  Split from 6.48. A ticket that waits only for an earlier task, where only the plan says so, counts as able to move today, and the project reads "In progress". Tests: pairs that differ in one fact; an old read of the plan never gives Blocked.

Tasks 1.2, 1.3, and 2.1 use only completed members for PR checks. Before 1.2 ships, verify that the configured review state IDs belong to their configured Linear teams. Before 2.1 implements ownership, identify the existing assignment sources and settle precedence for conflicting current assignments.

For 2.1, compare the reducer against an independent model using the ordered table below and the confirmed-read, freshness, progress, and review-note rules under “Reference model for tracked-work state” in design.md. Exercise the spec scenarios, unchanged refreshes past a neglect window, and a red flip that accepts an open PR as Done.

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

For 2.2, use a test project to verify both writes and recovery from an interrupted mirror.

## 3. The Tracked work page and its commands

- [x] 3.2 Orchestrators read tracked work through the sidecar API, and the operator registers items (CAI-5279)
  Merged: #2689 (CAI-5279) shipped the read route and idempotent registration; registration accepts the live operator only. Lanes read over the uplink since #2860 (CAI-5803). The version-checked update half was canceled on Dec 9 (CAI-5640): only the operator edits a tracked item by hand.
- [ ] 3.1 A tracked work page shows each item's state, staleness, evidence and mirror result
  Merged: the page contract, frame, Issues view, task panel, route and live reader (#2676, #2680, #2683, #2684, #2685, #2688, #2691, #2708). The evidence notes show too. Left: the mirror's result for each project (the store keeps it, the page still sends none), and the operator check on the operator's Cairn web install.
- [x] 3.4 A tracked project's keel comes from a "Keel" link on its Linear project, read on the existing project refresh, so the Track form needs only the project URL (CAI-5729) (merged: #2804)
- [x] 3.5 A tracked ticket whose lane is asking a question, or that has an open operator ask, reads Needs you on the tracked work page (CAI-5714) (merged: #2853)
- [x] 3.6 A tracked ticket whose Linear status is In Review reads In review on the tracked work page (CAI-5715) (merged: #2862)
- [x] 3.7 Each completed ticket on the tracked work page shows its delivery stage: Completed not merged, Merged or Done without a PR (CAI-5716) (merged: #2845)
- [x] 3.3 Orchestrators read and register tracked work from the cairn CLI, with or without a director (CAI-5283) (merged: #2854)
- [x] 3.8 The tracked work page reads live data, gets its route and menu entry, and passes the operator check on his install (CAI-5415) (merged: #2896)
- [ ] 3.9 OPS (no PR): the tracked work page passes the task 3.1 operator check on his install (CAI-5468)
- [x] 3.11 A tracked ticket's history shows each class change with from, to, when, who and reason, read from Linear's label history and a tagged reclassification comment (CAI-5462) (merged: #2898)
- [x] 3.12 The tracked work page's paged reads are proven on a real-size project, in both deploy orders and after a cached-assets reload (CAI-5584) (merged: #2873)
- [x] 3.13 The tracked work "read" log line reports what the store accepted, and the page click test checks which project the form submitted (CAI-5527) (merged: #2796)
- [x] 3.14 The tracked work Map tab's Show list names each choice once and plainly: sections by name, or waves by number and title, never both mixed and repeated (CAI-5730) (merged: #2807)
- [x] 3.15 Tracking a Linear initiative URL tracks every project under it and groups them on the tracked work rail (CAI-5732) (merged: #2850)
- [x] 3.16 The tracked work footer's GitHub line ages only reads that can go stale, and says stale when a partial source's limited reads are past their limit (CAI-5733) (merged: #2806)
- [x] 3.17 A tracked project whose keel change is not on the default branch yet shows "Keel not merged yet" on its own line, instead of counting as a failed GitHub read in the footer (CAI-5735) (merged: #2810)
- [x] 3.18 The tracked work board splits a wave bigger than the lanes free right now into parts (4A, 4B), computed live, with the tasks that block the next wave in the first part (CAI-5779) (merged: #2844)
- [x] 3.19 The tracked work page's Notes list is collapsed by default behind a toggle that shows the note count (CAI-5906) (merged: #2924)
- [x] 3.20 A team with no configured review states reads its "In Review" issues as in review, and the page stops saying "Review state not set" (CAI-5907) (merged: #2926)
- [x] 3.21 Define the started-ticket PR evidence roles and read check status from GitHub (CAI-6312) (merged: #13)
- [x] 3.22 Schedule started-ticket PR reads and include their status on the page and summary (CAI-6316) (merged: #20)
  An open pull request also clears the warning "No lane or PR" on its row (from CAI-6185).
- [x] 3.23 Show In CI and CI failed on the Tracked Work board (CAI-6286) (merged: #593)
- [x] 3.24 Show a task that belongs to another project with its key, project and state, and open it there (CAI-6188) (merged: #391)
- [x] 3.25 Show a task without a ticket with its title on the map (CAI-6174) (merged: #409)
- [x] 3.26 Say on a task that it waits for an outside event (CAI-6069) (merged: #363)
  A row gets an optional `waitsFor`: the event in words, one line of at most 200 characters. An open task with it is not ready until somebody removes the field; the block version stays 1. The approved requirements are on the ticket. Until 6.25 such a task keeps a blocker in Linear.
- [x] 3.27 Show one line for a GitHub owner the host may not read, not one failed read for each pull request (CAI-6641) (merged: #339)
  Seen on Dec 22: a project listed 226 failed reads of one owner without access. Tests: many refused reads of one owner give one line and no failed read; a real failure beside them stays listed; the plan of that owner adds no line of its own.
- [x] 3.28 Show a lane that waits for its own running job as "Waiting on run", not as idle (CAI-6644) (merged: #379)
  Seen on Dec 22: two lanes at work read as idle. Builds on the Fleet rail's rule for "waiting on run"; no second rule. Tests: a lane with a live run is not idle and counts as at work; the same lane after the run is idle; a question to the operator wins over both.
- [x] 3.31 OPS (no PR): the check status reads are seen live with the saved GitHub key before a label uses them (CAI-6715)
  Three checks after the first install that carries 3.22, read from the host's own results: a pull request that goes from draft to ready on the same commit, a repository the key may not read, and the cost of a call with many pull requests. 3.23 waits for it.
- [x] 3.30 Projects whose pull request status reads are due together share one GitHub call (CAI-6694)
  Each project sends its own call every 2 minutes, so the share for status reads fits about 3 projects of one owner; the host tracks 13. After that every row reads "unknown" until the hour resets. An approach review comes before the build. Tests: one hour with 13 projects stays inside the share and no row turns unknown; stopping one project leaves the others' read alone; a pull request linked by two projects is read once.
- [x] 3.32 A tracked initiative takes in its projects that are already on the board, keeps their orchestrators, and leaves finished projects out (CAI-7358) (merged: #1134)
  A project that was added on its own before is grouped under its initiative.
- [x] 3.33 The board shows an initiative the way the fleet shows an orchestrator: one head row, its projects hanging under it (CAI-7359) (merged: #1166)
  Follows 3.32, which puts the projects under their initiative.
- [x] 3.34 The board calls a pull request failed only when the newest run of a check failed, not an old run that was replaced (CAI-7366) (merged: #1145)
  The board and the hover card of a pull request link read the newest run of each check.
- [ ] 3.35 The project page names what stops it: the ticket or project it can't judge, and no line about things nobody uses (CAI-7425)
  Split from 10.11. Today a ticket in a project that isn't on the board hides the next step without a word, every page says that the mirror is not set up, and pull requests of an archived repository stand as open work. Tests: the stopping ticket or project is named with its reason; a certain next step stays; a configured mirror that fails is still shown.
- [ ] 3.36 The board says "In CI" while checks run again, instead of "CI failed", also in private repositories (CAI-7633)
  A replaced run doesn't count already, except in repositories where single checks can't be read. Tests: a canceled run that a newer one replaced; a newer run still going; no readable run says "not read".
- [x] 3.37 A click on a project selects it at once, and its last content shows while the page reads again (CAI-7088)
  Today the old project stays on screen until the answer arrives, about three seconds. Tests: a second click before the first answer; a late answer of the first click; a failed read; a project opened before; the way back to a link's ticket.
- [x] 3.38 A box on the map says only what it waits for when that is known, without "Waiting" beside it (CAI-7089)
  The full text stays in the tooltip, and the colour that marks a waiting box stays. Tests: a known reason; no reason; the list below the map.
- [x] 3.39 The Tracked work page leaves out what Cairn never recorded (CAI-7448) (merged: #1193)
- [x] 3.40 Without a Linear key, the board says in one line what to do (CAI-7506) (merged: #1214)

Tasks 1.2, 1.3 and 2.2 can land after the tasks that read their observations. Until a reader lands, its required read stays unread, so the item shows Not read yet or In review for that step, never a later state.

For 3.1, the operator check opens the page on the operator's Cairn web install with a connected test project. Inject a controlled PR-link read failure after member completion, verify the item keeps its state and the source status shows the failure, then restore the read and verify recovery. Also verify stale and pending mirror states. For 3.2 and 3.3, verify registration retry through the API, and list and show through the CLI.

## 4. The director's report

- [ ] 4.1 The director report is built from tracked work and delivered through the store-first message channel at the operator's chosen time
- [x] 4.3 AGENTS.md names Cairn's tracked-item state and the one-way Linear mirror in the status rule (merged: agent-config #697)

Task 4.1 requires CAI-5051. Verify the recipient's real channel read and delivery confirmation. Group 4 starts after the PR review service, the CI changes, Antigravity, then Muse.

## 5. Keel map

- [x] 5.1 A shared diagram package draws a graph with React Flow and ELK in a web worker (CAI-5398) (merged: #2658)
- [x] 5.2 The keel map turns a project's keel into folded, per-section and per-wave graphs with the critical path marked (CAI-5399) (merged: #2677)
- [x] 5.3 The tracked work page's Map tab shows the keel folded by section and wave, and draws one section or one wave on request (CAI-5400) (merged: #2680, #2761)
- [x] 5.4 The map shows which tasks are left: each box names its tasks, and finished groups fold away (CAI-6793) (merged: #712)
  A box names its wave and its open tasks. Finished groups fold into one box that opens on a click. An open task says what it waits for, stands on the map also without links, and the critical path runs through open work only. Page only, no new data. Tests: the folding, and a box with open tasks. No arrow says that a finished group needed an open one when no task in it did.

The shared diagram holds no keel rules; 5.2 and 5.3 own them, and a later whiteboard imports the same module with its own preset.

## 6. Plans that are checked, logged and edited

- [x] 6.1 The tracker says when a project's keel is out of date: tickets not in it, tasks without a ticket, and keel and Linear states or dependencies that disagree (CAI-5430) (merged: #2884)
- [ ] 6.2 One command slots a ticket into its project's keel, and reports success only after the host reads the published commit (CAI-5431)
  It keeps a `waitsFor` that a row already has.
- [x] 6.10 The tracked-work-items keel lists every open Tracked work board ticket in a section and wave, and names a ticket for task 2.1's last piece (CAI-5712) (merged: #2798)
- [x] 6.13 agent-config: a keel reader parses an OpenSpec change's tasks.md Keel block and walks its waves, without Cairn's packages (CAI-5738) (merged: agent-config #470)
- [x] 6.24 agent-config: the keel reader accepts `waitsFor`, and the ready notice leaves such a task out (CAI-6655) (merged: agent-config #694)
  Same accept and reject cases as 3.26; the two may land in either order. The keel skills say: `dependsOn` for a row in the same plan, `waitsFor` for everything else.
- [x] 6.25 Cairn's plans record what a task waits for in `waitsFor` instead of stand-in rows and prose (CAI-6657) (merged: #512, #514, #533)
  First a proof on a throwaway branch: the running host and the installed project pass accept such a row, leave it out and still offer a ready neighbour. Only stand-in blockers leave Linear.
- [x] 6.27 agent-config: the keel and flotilla skills leave a task with `waitsFor` out of the ready set they hand on (CAI-6665) (merged: agent-config #696)
  Skill text in four places. It lands before 6.25.
- [x] 6.44 Tracked Work counts a finished ticket as finished in a plan, whatever project it is in (CAI-6799) (merged: #560)
  The board knows only the tickets of the projects on it, so a finished ticket of another project shows as waiting and holds back what follows it. After a pass the host asks Linear for the plan's tickets that no tracked project holds, ten in one request, and keeps the answers. Tests: a finished ticket outside the board; a refused read keeps the last answer; an old open answer makes nothing ready.
- [x] 6.45 SPIKE (no PR): an audit of every Cairn keel: what it looked like when made, what changed, what was done out of order, what stalled, and why (CAI-6797)
  Counted with a script from Git, Linear and GitHub. A reason that no record gives is "not recorded". The report has at most five proposals, each with its number.
- [x] 6.46 Every keel keeps a log beside it, and `cairn keel check` refuses a change without its reason (CAI-6798) (merged: #558)
  What happened is computed, only the reason is written. The fixed list of reasons comes from the audit. Tests: an added task or a changed dependency without a line is refused; a tick passes; an old keel without a log passes until it changes.
- [x] 6.48 The board lists only the dependencies on which the plan and Linear really disagree, so the crew that owns the project can settle them (CAI-6802)
  The plan is the one owner of its dependencies. The approach review of Dec 24, 2026 dropped the command that copies them into Linear, because the plan can be read wherever the order matters. Tests: a dependency only the plan has gives no line; a link only Linear has gives one; the reverse gives the second kind; a finished ticket at either end gives none.
- [x] 6.49 The board says when a plan's ticket could not be read or does not exist, instead of showing it as waiting (CAI-6803) (merged: #596)
  Part 2 of 6.44: the two states with their reasons, on the map, in the lists and on the command line.
- [x] 6.50 agent-config: `/keel` asks for a line estimate for each program when a judgment task names two or more (CAI-6806) (merged: agent-config #753)
  A question to the author, never a refusal. Text only, in both copies of the skill.
- [ ] 6.55 agent-config: the skills write no Linear links between two tasks of a plan on the board, and a canceled blocker no longer refuses a lane start (CAI-6852)
  Split from 6.48, and the last of the three: until 10.2 runs on every machine, Linear's links are the only check of the order. It ships in trig-point/agent-config.
- [ ] 6.57 The board keeps each project's plan itself: tasks are added, reordered and finished there, without a pull request (CAI-7125)
  Today every small change of a plan costs a pull request and a CI run, and counts only after the merge. It needs an approach check and a split before a build. Tests: named by the split.
- [x] 6.66 The tracked-work-items keel matches Linear: every dependency edge has a blocks relation, every relation has an edge, and task titles match ticket titles (CAI-5828) (merged: #2893)

Section 5 shows the keel; this section builds the rules around it.

The order between tasks is recorded only in the Keel block at the end of this file. Every link there is a real dependency.

## 7. Source connections and refresh

- [x] 7.1 Linear connections, part 1: a shared credential vault, a typed vault reader, the Linear vault and key source, and startup loading config plus vault, with nothing the operator sees changing (CAI-5820) (merged: #2872)
  7.1 and 7.9 split CAI-5502 after its approach gate; together they cover its scope.
- [x] 7.2 Settings has a Linear access section where the operator adds a workspace with its API key, sees each connection's state, replaces a key and removes a connection (CAI-5503)
- [x] 7.3 Each tracked project's rail entry shows which Linear workspace it is from once more than one is connected (CAI-5523) (merged: #402)
- [x] 7.4 Linear webhook, part 1: the receiver verifies deliveries against every stored webhook secret, and the page shows "Linear updates paused" when Linear disables one (CAI-5839) (merged: #487)
- [x] 7.5 A tracked project stores its canonical Linear project ID beside the slug at registration, and every reader compares IDs of one kind (CAI-5558)
- [x] 7.6 The tracked work refresher reads a project as soon as a stored Linear webhook hint arrives, with one trailing read and the poll as the safety net (CAI-5546) (merged: #471)
  A hint starts an early read of its one project, without the plan file and the closed pull requests. One runs at a time, and the next waits longer the more the last one cost, so that the polls keep their share of Linear's hourly limit.
- [x] 7.7 The tracked work page marks a project or its links stale from when each read was last accepted and when the next is due, including when quota or a retry delays it (CAI-5528) (merged: #2865)
- [x] 7.8 A tracked-work read lost to a busy store shows on the page as a failed attempt, instead of the older read staying current (CAI-5691) (merged: #2877)
- [x] 7.9 Linear connections, part 2: the Settings route adds, replaces and removes a verified Linear connection, and the tracker picks up each change without a restart (CAI-5821) (merged: #2888)
- [x] 7.10 Linear webhook, part 2: Settings creates a workspace's Linear webhook with a write-ahead secret, and removing the connection deletes it (CAI-5840) (merged: #501)
- [ ] 7.11 OPS (no PR): create the personal workspace's Linear webhook from Settings on the Windows host, and read its secret back from the Windows vault (CAI-5841)
- [x] 7.12 After a Linear connection's removal fails ambiguously and recovers, the tracked work page stops showing that connection as connected without a restart (CAI-5846) (merged: #3106)
- [ ] 7.13 Settings shows that GitHub rejected a saved key (CAI-6668)
  Settings already says when a key has expired. A key that is revoked still reads "Can read repositories" until it is saved again. Start it when that happens on a host, or with the next change to GitHub keys in Settings. Tests: a rejected key changes its row in Settings; a new key clears it; an owner without a key keeps its line.
- [ ] 7.14 Specify how work without a Linear ticket starts, ships and is recorded through a Markdown file (CAI-4714)
  After Web V1: until then, tracked work requires a Linear ticket. A reviewed design exists in the closed pull request #544; no build tasks are planned from it.
- [x] 7.15 The board's Linear reads stay inside their hourly budget: a refused read does not make the next one read everything, and tickets that came from another team are reused (CAI-6843)
  Tests: a refused read, then a good one that reads only what changed; a project whose content could not be read is still read in full; tickets moved from another team are reused; the page shows the newest reason.
- [x] 7.16 The board reads Linear with far fewer requests, so 20 projects fit the hourly limit and the board stops going stale (CAI-6904) (merged: #726)
  Labels and states are read once for a round of polls, and the light batches ask for 25 tickets a request. Tests: the requests of a quiet round; one missing ticket in a batch leaves the others stored; the host's log names the hour's requests.

This section holds the Linear connection settings, the webhook and when refresh runs. The page depends on all three.

## 8. Deploy status

- [ ] 8.1 Verified deploy observations for tracked work come from the host deploy record (CAI-5275)
- [ ] 8.2 Cairn's deploy path appends a verified entry to the host deploy record at its existing verify step (CAI-5364)
- [ ] 8.3 agent-config: the installer sync appends a verified entry to the host deploy record at its existing read-back (CAI-5365)
- [ ] 8.4 Each release tag records the tickets and PRs it shipped, and tracked work reads an item's deployed status from that record (CAI-5451)

Deploy status left V1 on Dec 6 (design.md, Deferred). CAI-5451 names the deploy read in CAI-5275 as the one it replaces, so 8.1 to 8.3 may be canceled once release tags exist. 8.4 waits on release tags, which no ticket delivers yet.

## 9. The board says what it would do next

- [x] 9.1 agent-config: the plan reader accepts a `next` list (CAI-6963) (merged: agent-config #771)
  It ships in trig-point/agent-config, like `waitsFor` in 6.24. 9.1 and 9.2 may land in either order; no plan uses the list before both run on every machine.
- [x] 9.2 A plan can hold a `next` list, and changing it needs a line in the plan's log (CAI-6964) (merged: #805)
  The list only overrides the order the board works out in 9.3. Tests: a task twice or a task not in the plan is refused; a changed order without a line is refused; a tick needs none.
- [x] 9.3 The board works out which ready ticket comes next (CAI-6965) (merged: #820)
  First the list, then the ticket with the longest chain of unfinished tasks waiting behind it, then the larger class, then the plan's own order. It does not wait for a whole wave to finish. The chain is counted in tasks: with measured durations, counting hours gave the same result. Tests: a ticket that waits for an earlier task is never next; an unreadable plan names no ticket.
- [x] 9.4 The check before a lane start also says when another ticket comes first (CAI-6966)
  The answer stays "ready". It uses the function from 9.3.
- [x] 9.5 agent-config: a lane start that passes over the next ticket is noted and goes on (CAI-6967)
  Nothing is refused for the order in this section.
- [x] 9.6 The host reads each pull request's last review round and keeps the answer (CAI-6968) (merged: #822)
  Round, result and the commit it judged, from the records reviews write today, for the host only and without review text. Tests: a corrected round 1 recorded after round 2 is not the last round; "could not be read" stays apart from "no review yet"; an existing store keeps its data.
- [x] 9.7 One function names the next step or the stop for each ticket on the board (CAI-6969)
  One next step or one stop of a fixed type, from stored facts only. A judgment ticket with no recorded approach check gets that check as its next step; a check that did not approve is a stop. What the list does not cover is a stop of its own type. Approved with an approach check on Dec 24, which moved two of its inputs to 9.13 and 9.14; until they land, the function reads them as "not recorded". Tests: one for each rule, and a replay of twelve tickets of Dec 24.
- [x] 9.8 The host records the board's next steps for the projects a live setting names (CAI-6970)
  The setting holds the project names, the highest number of them, and the review round from which the operator is always asked. A change counts without a restart. Tests: no project by default; one record per change, not per poll.
- [x] 9.9 The page shows the board's next steps, what happened after each, and the last two of the four numbers (CAI-6971) (merged: #1088)
  It shows what 9.28, 9.29 and 9.30 give, with the stops by type in three groups. Tests: a record that cannot be read; a project that the setting does not name; a week that was recorded only in part.
- [x] 9.10 The result of an approach check is stored with its ticket, where the board can read it (CAI-6973)
  Split from 9.6: today the result stays in a folder on the machine where the check ran. It takes the route that review rounds take and builds on the read of 9.6. Approved with an approach check on Dec 24. Tests: a missing seat is not an approval; a result that could not be stored is an error.
- [x] 9.11 The board shows each pull request's last review round (CAI-6978)
  Split from 9.6: the page and the command, and the old empty field goes. Tests: a result for an older commit says so; "not read yet", "no review yet" and "could not be read" are three texts.
- [x] 9.12 agent-config: an approach check sends its result to Cairn (CAI-6979)
  Split from 9.10: the skill that runs the checks never calls Cairn today, so the table would stay empty.
- [x] 9.13 A lane start that nobody confirmed can be found by its ticket (CAI-6986) (merged: #830)
  Split from 9.7: the host keeps the start but not its ticket, so the board could start a second lane. Tests: a start without an answer is found after a restart; a late confirmation lifts it; an old row reads "ticket not recorded".
- [x] 9.14 The host reads whether a ticket holds the requirements of its approach check (CAI-6987)
  Split from 9.7: a heading in the ticket names the check, and the host stores only whether it is there. Tests: another check's heading, an empty list and a failed read are three different answers.
- [x] 9.15 With lanes set up, a ready ticket that no tracked project holds can be the next step, and a lane on it is seen (CAI-6997)
  Found by the second review of 9.3: today such a ticket is passed over and a later one is named. Tests: it is named; a lane holds it; it could not be read.
- [x] 9.16 A review round's answer carries its worst open finding, critical included, and what the open findings touch (CAI-7002)
  A split SHIP with an open security finding must not read as clear to merge. Tests: a critical round; a finding judged false positive; one without a judgment; a round from before the change.
- [x] 9.17 agent-config: recording a review round sends whether it was critical and what each finding touches (CAI-7007)
  The recorder checks its input against the installed release, so it comes after 9.16. Tests: each value; an unknown value; a missing field.
- [x] 9.18 The page shows how long merged pull requests took from opening to merge (CAI-7003)
  The first of the four numbers the operator wants in front during stage A, and the place for all of them. 9.20 and 9.22 add the tokens, 9.9 the stops by type and the director's waiting time. Tests: too few pull requests; a merge that could not be read; a merged pull request of an open ticket.
- [x] 9.19 An approach check stores how many numbered requirements each seat gave (CAI-7006)
  So 9.14 can see that every requirement was copied, without reading prose. Tests: a gap in the numbers; none at all; a check from before the change.
- [x] 9.20 The page shows the review tokens of each merged pull request (CAI-7010)
  Split from 9.18. The counts are already in the review records on the host. Tests: a seat without a count; cached input apart from new input; a review whose record is missing.
- [x] 9.21 The host stores which session worked on which ticket, and from when to when (CAI-7011)
  Split from 9.18, and early, because older sessions cannot be added later. Tests: a session that changes its ticket; a moved session; a host restart.
- [x] 9.22 A machine answers how many tokens a Claude or Codex session used in a given time (CAI-7012)
  Split from 9.18; the host's side is 9.24. Tests, with captured session files: a message written on three lines; a sub-agent; a session with two spans; an empty file.
- [x] 9.23 The host gathers the facts that the board's rule function needs for each ticket of a project (CAI-7016)
  Split from 9.7, which keeps the function. Tests: a silent machine; an unread review row; a lane start that nobody confirmed; each stored row is read once.
- [x] 9.24 The tokens line also counts the build lanes of each merged pull request (CAI-7021)
  Split from 9.22, which keeps the machine's side. Tests: a session with two tickets; a session that goes on after the merge; a machine that is off and comes back.
- [x] 9.25 A live setting names the projects for which the board works out next steps (CAI-7039)
  Split from 9.8, which reads it. The operator, with a command on the host, and the named director change it, and each change is kept with who made it. It is never permission to act. Tests: no project by default; each refused caller; each field that cannot be read; a change without a restart; a restore after a change.
- [x] 9.26 The board's facts count a ticket or pull request read as unknown when it is older than the last work on it (CAI-7040)
  Split from 9.8: its approach check found old reads that would become wrong steps in the record. Tests: merged, and the ticket not read since; a lane that worked after the last read; two pull requests with one old read; a cancelled ticket.
- [x] 9.27 The board's next steps have a record that survives a restart (CAI-7046)
  Split from 9.8, which writes to it. The storage only: nothing calls it yet, and it starts, sends or merges nothing. Tests: a stop that ended without being cleared and comes back; a write that fails halfway; a damaged entry; a gap in the recorded time; entries older than 90 days; a guarded restore after a write.
- [x] 9.28 The command and a director tool show the board's next steps and count its stops for seven days (CAI-7053)
  Split from 9.9: the host's answer and its two readers beside the page. Nothing new is stored. Tests: a stop that came back without being cleared counts once; a damaged entry is named and hides no other; a gap in the recorded time; a setting that names no project.
- [x] 9.29 The host measures how long a question waited for the director, and what the director looked up (CAI-7054)
  Split from 9.9. Where the stored facts can't show what was looked up, the pull request says so and proposes how to measure it. Tests: a question that is still open; a message that needs no answer; a store that cannot be read.
- [x] 9.30 The board's list shows what happened on the ticket after each step, without judging it (CAI-7055) (merged: #989)
  Split from 9.9. The stored facts cannot prove that a step was followed, so a person or an agent reads both sides. Tests: a source that was not read; a thing on two tickets; a pull request that was reopened and merged; a reply that is too large.
- [x] 9.31 agent-config: a message to another agent says whether it needs an answer (CAI-7056)
  Split from 9.29, which counts only marked questions; until then every message reads as "could not be judged". Tests: a question; a text that ends with "[no answer needed]"; a message with neither; a host that does not know the field.
- [x] 9.32 The board's rules say when a stop is really cleared, for every kind of stop (CAI-7057)
  Split from 9.8, whose pass is the only caller. For each stop a table names the facts that can hide it. Tests, over the whole table: a stop hidden by each fact stays uncleared; a stop whose condition is gone is cleared; a stop without a line fails.
- [x] 9.33 The host counts how often a pull request was merged at a commit that nobody reviewed (CAI-7059)
  Split from 9.30. It compares the pull request's own last commit, never the squash commit, with the last review recorded before the merge. Tests: a review recorded after the merge; a merge stored without the commit; no review; a result that was not recorded.
- [x] 9.34 The host keeps the evidence of what happened to a ticket after the board named its next step (CAI-7060)
  Split from 9.30, whose approach check found that most sources keep only their newest value. The board's setting stays empty until this is installed. Tests: each reason why an entry ends; a restart and a gap; a ticket that got a new key; a damaged row beside a good entry.
- [x] 9.37 The review store sends when a round started, so a round counts at its start and not only when it was recorded (CAI-7083) (merged: #989)
  Split from 9.30, which accepts the field before anything sends it. Tests: a round with a start; an older round without one; a start after the end.
- [x] 9.38 The host loads a tracked project's stored facts again only when they changed (CAI-7064) (merged: #1026)
  Today one click reads the facts of every project, about 1.3 seconds on the real host, and the board's pass reads them all again for each listed project. Tests: two reads without a change; a change of a ticket, a merge and a project; a removed project; a restored store; a pass over several projects.
- [ ] 9.39 The board says "clear to merge" once a passed review's findings are repaired and the checks are green (CAI-7365)
  Follows 10.11.
- [x] 9.42 SPIKE (no PR): a design for the board doing an orchestrator's routine work, with judgment calls going to one director (CAI-6800) (done: the operator approved its first stage, section 9)
  First the written order: the plan says which ready task comes first, the board shows it as next, and a start that passes over it needs a reason. Then five questions: which step first, how many judgment calls a day, what happens when the script does not know, what it saves, and which project tries it. Nothing is built before the operator says yes.

The first stage of the design from 9.42. The board only shows what it would do: it starts no lane, sends nothing, merges nothing and changes no merge rule. A second stage, in which it acts, needs the operator's own yes and has no tasks here.

## 10. Ready tickets and the check before a lane starts

- [ ] 10.1 An open question still counts for its ticket after the ticket moves to another team (CAI-6938)
  An ask keeps the key it was posted with, so the page and the notice lose it when Linear gives the ticket a new key. The earlier keys come with the detail read that a changed ticket gets anyway.
- [x] 10.2 agent-config: a lane start is refused for a ticket that is not in its project's keel, or whose earlier keel tasks are not finished, except the fixed admit cases (CAI-5432) (merged: agent-config #749)
  It names the first open one: "CAI-n waits for CAI-m". A dependency that could not be read is said, and does not refuse. The keel skill gets the re-keel rule. The approach review of Dec 23, 2026 split it: 10.8 answers, this task refuses.
- [x] 10.3 agent-config: lane-start's admission rules and Linear ticket reader move to a shared lane-admission module the orchestrator project pass can import (CAI-5737) (merged: agent-config #467)
- [x] 10.4 The board shows a ready ticket that has no lane, and since when (CAI-6627)
  Split after the approach review of Dec 23, 2026: 10.5 reads, 10.6 remembers and judges, this task shows. The ticket says "Ready, no lane" with the time it was first seen so; the project's row says how many and the longest wait; `cairn tracked-work show` prints the same. Tickets that cannot be judged stand apart from none, and a machine that is switched off is named beside the count. Tests: the line and its time; the count; "cannot tell" is not none; the command and the page agree; a started ticket is not counted.
- [x] 10.5 The host reads the pull requests of ready tickets too, not only of started ones (CAI-6787)
  Not every Linear team moves a ticket to started when its pull request opens, so such work would count as forgotten. It uses the reader and budgets of started tickets, and asks for a ready ticket's links every half hour. Tests: a ready ticket's open pull request is read, a waiting one's is not; one hour with 13 projects stays inside the shares; a refused read is not "none".
- [x] 10.6 The host remembers since when a ready ticket has had nobody on it (CAI-6788) (merged: #609)
  The time survives a restart and goes only on a confirmed reason, never on a failed or old read. A lane or an open pull request ends the wait, and the old time never comes back. One function gives the waits, the longest first, and what cannot be judged, with the reason; a machine that is switched off does not make every ticket unclear. Tests: a restart keeps the time; blocked and ready again starts a new one; an unknown prerequisite keeps it; each reason for "cannot tell".
- [x] 10.7 The director reads the ready tickets that nobody works on with an MCP tool (CAI-6789)
  Read only, for the director only, over the answer of 10.4. Tests: another role does not see it; an unreachable host is an error, not an empty list.
- [x] 10.8 Cairn answers whether a lane may start on a ticket, read fresh from the plan and Linear (CAI-6816)
  `cairn tracked-work may-start KEY`: ready, already started, waits for a named task or event, not in the plan, or not read. It never answers from the stored copy, which is up to an hour old. The host half of 10.2.
- [x] 10.9 A ticket with an open Linear blocker, or whose description says that it waits, is never ready (CAI-7145) (merged: #1126)
  One pure readiness rule feeds `readinessOf` and the board's next step; outside tickets store their blockers and description wait, and the newest read by issue ID decides closing and reopening.
- [x] 10.10 The Tracked work page calls a planned ticket "Ready" only when no Linear blocker and no wait holds it (CAI-7389) (merged: #1150)
  Tests: an open blocker, a leading wait and unread blockers on the row and as the next step; an old read of the plan.
- [x] 10.11 A ticket without a row in the plan is judged from Linear and shown as ready, in projects with and without a plan (CAI-7292) (merged: #1172)
  Follows 10.9 and 10.10: a ticket with no row gets the same readiness rule.
- [ ] 10.12 may-start gives the same answer as the board: it reads Linear's blockers and the start of the description too (CAI-7293)
  The check before a lane start follows the board's readiness rule.

## 11. Notices to orchestrators and the director

- [x] 11.1 A ready ticket that nobody starts is reported to the project's orchestrator and a day later to the director (CAI-5281) (merged: #746)
  Split after its approach review of Dec 24, 2026: 11.2 and 11.3 tell of tickets outside the plan, this task adds the ready ones, 11.5 reports a plan that cannot be read, 11.6 is the switch from the old program, 11.4 removes that program. The same message and rules as 11.2 and 11.3, from the times of 10.6. A ticket with an open question or a merged pull request is left out. A setting writes to the log only until the switch. Tests: ready after 6 hours and not before; both kinds in one message; an open question and its answer; from the log to sending.
- [x] 11.2 A crew hears of a ticket outside the plan twice, a day apart, and only a notice that was really typed counts as told (CAI-6840) (merged: #716)
  One message for each project, at most one in an hour, and every ticket stored as told is named in it. The row names the crew, so a new orchestrator hears everything again. Tests: two projects of one crew give two messages; more tickets than one message names; a second notice after a day and none after that; refused, withdrawn and possibly typed; a normal restart sends nothing twice.
- [x] 11.3 The director hears once of a ticket a crew left outside the plan for a day, and at once when the crew's orchestrator is not running (CAI-6841) (merged: #730)
  Only for a crew the director directs. When the orchestrator is not running, only tickets it never heard of or was told about a day ago are named. Tests: one copy and no more; not running and back again; two agents with one name; a crew the director does not direct; an unknown state waits.
- [ ] 11.4 agent-config: the program on one Mac that reports ready tickets is removed once the host reports them (CAI-6842)
  After 7 good days of 11.6. What the config sync uses from it moves to a file of its own first.
- [x] 11.5 The director hears once when a project's plan could not be read for a day (CAI-6921) (merged: #759)
  A plan nobody can read stops every notice of its project. One message for each failure, also after a restart; a project without a plan is no failure, and a whole connection that is down is one message. Tests: a day and not before; once and not after a restart; good again and failed again.
- [ ] 11.6 OPS (no PR): the host sends the ready tickets, and the program on one Mac stops (CAI-6922)
  One day of the log compared with the old program, then the old program off, then the host on "send". Done when one message with a ready ticket was seen in a crew's pane.
- [x] 11.7 agent-config: every 15 minutes the orchestrator watchdog prompts each unfinished project's orchestrator only with work it can start now, capped at its lane slots, and stays silent otherwise (CAI-5710) (merged: agent-config #472)
- [x] 11.8 agent-config: the orchestrator project pass decides, from one project's issues, keel and lanes, which lines to send its orchestrator, and runs one pass (CAI-5739) (merged: agent-config #471)
- [x] 11.9 agent-config: the orchestrator project pass re-sends a line only when it changed or its wait has passed, instead of every pass (CAI-5747) (merged: agent-config #484)
- [x] 11.10 agent-config: the orchestrator project pass skips a start line while the ticket waits on an open operator ask, via a hold record (CAI-5751) (merged: agent-config #477)
- [x] 11.11 agent-config: a refused or failed sync alerts the director once per reason, and the agent-config landing check reads each machine's installed commit (CAI-5758) (merged: agent-config #481)
- [x] 11.12 agent-config: the hourly sync's macOS LaunchAgent writes its stderr to a log in its own state folder, instead of discarding every diagnostic (CAI-5764) (merged: agent-config #498)
- [x] 11.13 agent-config: the orchestrator project pass stops sending the 'split wave N' line, which asks crews to add fake dependency links (CAI-5780) (merged: agent-config #490)
- [x] 11.14 agent-config: the orchestrator skill posts an operator ask about one ticket with `cairn ask post --ticket <KEY>` (CAI-5792) (merged: agent-config #510)
- [x] 11.15 agent-config: the notice about ready tickets reaches today's orchestrators, on any machine (CAI-6620) (merged: agent-config #679, #687)
- [x] 11.16 A notice about a tracked project of a crew the director does not direct never goes to the director (CAI-6819) (merged: #576)
  The setting that names the crews whose questions are copied to the director decides these notices too. The notice waits for the project's own orchestrator, and the recipient is checked again when it is typed. Task 11.1 follows the same rule.
- [ ] 11.17 The notices about ready tickets cover tickets without a row, and a crew gets one short message for all of them (CAI-7294)
  Comes before 11.6, the switch to the host's notices.

## 12. Each ticket shows the lane that works on it

- [x] 12.1 OPS (no PR): Show each open ticket's lane and a row state built from live fleet claims, with stale or missing feeds read as unknown (CAI-5427)
  Main covers part of the scope: #2853 for the row-state behaviour. #2860's contribution against the original acceptance is unverified. The open bullets conflicted with #2853's reviewed state rules and were closed.
- [x] 12.2 OPS (no PR): after the protocol 55 deploy, one real managed lane start shows its ticket, connection and start time on the fleet feed (CAI-5436)
- [x] 12.3 A lane that goes on with a second ticket shows on that ticket, not on the finished one it was started for (CAI-6677)
  A new command changes the ticket on the lane's record. The lane's parent, the director or the operator may use it, a lane never: the rule of `cairn lane stop`. Today the ticket is written once for each launch, so the board shows the lane idle on a Done ticket and no lane on the open one. An approach review comes before the build. Tests: the new ticket shows and the old one no longer claims the lane; a ticket that is not approved, or a lane of another orchestrator, is refused with nothing changed; a restart of the host keeps the new ticket.
- [ ] 12.4 agent-config: an order to a lane names its ticket, and sending it sets that ticket on the board (CAI-7635)
  A try on the real lanes of Dec 27, 2026 showed that a lane's branch names wrong tickets, so nothing is guessed. A message to a lane on a finished ticket is refused without the next ticket or the word that it is no new work. Tests: set, then sent; set refused, nothing sent; a finished ticket without the flag; a state that can't be read.
- [ ] 12.5 The list of agents says whether a lane's ticket is finished (CAI-7664)
  12.4 needs it, so that a message asks Linear nothing. It comes from what the board already stores; too old, or outside the board, reads as not known. Tests: done, canceled, open, too old, outside the board, a changed ticket.

## 13. Who runs a project, and who may change the board

- [x] 13.1 The operator names the orchestrator that works on a tracked project (CAI-5428) (merged: #325)
  Closed on Dec 11, 2026, and reopened smaller on Dec 22, when the operator asked to say which orchestrator works on a project: no director field and no filter. The stored name wins over the guess from running lanes, and only the operator changes it. Tests: a stored name wins; without one the guess stays; a lane cannot write it; an older store opens; a named orchestrator that is not running says so.
  The approach was approved on Dec 22 with requirements: one answer for the page, the summary and the notices; the states running, ambiguous, unknown and not running; a notice for an orchestrator that is not running goes to the director and says why; the other orchestrator of a lane shows on its ticket.
- [x] 13.2 The director adds a Linear project to the board and sets its orchestrator with two MCP tools (CAI-6660) (merged: #403)
  Only the operator and the director named on the Operator asks page may do it, and the board records who did. Removing a project stays with the operator alone. The approach review approved three pull requests: 14.2, 13.3, then this one with the tools.
- [x] 13.3 The host accepts a new project and an orchestrator's name from the named director, and records who made the change (CAI-6670) (merged: #393)
  Tests: an orchestrator, a lane and an unknown pane are refused and nothing is stored; removal is refused for the director; a repeated add changes nothing.
- [x] 13.4 agent-config: the command that starts an orchestrator takes its crew from the Tracked work board instead of a fixed table (CAI-6792) (merged: agent-config #722)
  It accepts an orchestrator's or a project's name and takes all of that orchestrator's projects. Without a name it lists the projects, those without a running orchestrator first. It stops with one line when the orchestrator runs elsewhere, when the name is not on the board and when the board cannot be read. It names no orchestrator itself. Done when one real run reports the right projects, handoff and first ready ticket.

## 14. Cairn's tools know which agent calls them

- [x] 14.1 agent-config: the operator-ask stop gate resolves a director or orchestrator from its herdr pane name when CAIRN_AGENT_KIND is unset, instead of silently letting every question through (CAI-5727) (merged: agent-config #465)
- [x] 14.2 The connection a cairn command uses to reach the host moves to a shared place, for the MCP server (CAI-6669) (merged: #369)
  A move without a change of behaviour. The commands and the tools then use one implementation.
- [x] 14.3 Each agent session's Cairn MCP server lists only the tools its role needs (CAI-6703)
  Every session lists the director's two tools today and the host refuses the others. Each tool names its roles in one place, and a lane no longer lists the director's tools. It is a display rule: the host still checks every call. An approach review comes before the build. Tests: a lane lists no director tool; an unknown role keeps its tools; a tool without a role does not register; the host still refuses a call by the wrong role.
- [x] 14.4 A Codex session that Cairn starts or resumes reaches Cairn's MCP server as its own pane, and one on Codex's shared server is refused by name (CAI-6698) (merged: #459)
  Whoever starts a session supplies its pane; a session ID cannot prove it. Cairn starts its Codex sessions with a process of their own and passes the pane. It follows 14.5, because one change at a time touches the MCP server, and 14.8, because a moved Codex session would otherwise be worse off than today. Tests: each session that Cairn started reaches the host as its own pane; a session on the shared server is refused by name; an existing registration keeps the user's settings.
- [x] 14.5 Cairn's MCP server refuses a Claude background session by name (CAI-6718) (merged: #447)
  Such a session has the pane of the session that started Claude's background process, so it can count as the director. Tests: a background session is refused and nothing is sent; a normal session in the same pane is accepted.
- [x] 14.6 `cairn director` refuses a Claude background session by the same rule (CAI-6719) (merged: #473)
  It does not wait for 14.4. A Codex session on a shared process is refused by 14.8. Tests: a background session is refused and nothing is sent; a normal session is accepted as before.
- [ ] 14.7 OPS (no PR): on the operator's Windows host, the installed Cairn accepts the director and refuses a Claude background session (CAI-6720)
  The first tool that cannot be undone waits for it and for 14.8.
- [x] 14.8 A session moved to another workspace is refused once another pane has its old pane ID (CAI-6734) (merged: #480)
  Herdr gives a moved pane a new ID, and the session keeps sending the old one. After a live Herdr update that ID can belong to another pane, and the moved session would count as the agent there. It applies to Claude and Codex, in the MCP server and in `cairn director`. Before anything is sent, the shell that Herdr names for the pane must be a parent of the session; if the check gets no answer, it refuses too. A Codex session on a shared process is refused by the same check. Tests: the moved session is refused by name and nothing is sent; a session that never moved is accepted after the same update.
- [ ] 14.9 The same check on a Mac that is Cairn's host, where Claude's tools run behind a shared process (CAI-6735)
  Until then such a host keeps the pane ID as its rule, and tools that start an agent or cannot be undone refuse there by name. Tests: two sessions behind the shared process, one of them moved; the moved one is refused and the other is accepted.

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "CAI-5272", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "mutation" },
    { "task": "1.2", "ticket": "CAI-5274", "noPr": null, "dependsOn": ["1.1"], "complexity": "judgment", "gate": "mutation" },
    { "task": "1.3", "ticket": "CAI-5276", "noPr": null, "dependsOn": ["1.2"], "complexity": "judgment", "gate": "mutation" },
    { "task": "2.1", "ticket": "CAI-5277", "noPr": null, "dependsOn": ["1.1"], "complexity": "judgment", "gate": "mutation" },
    { "task": "2.2", "ticket": "CAI-5795", "noPr": null, "dependsOn": ["2.5"], "complexity": "judgment", "gate": "mutation" },
    { "task": "2.3", "ticket": "CAI-5480", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "2.4", "ticket": "CAI-5723", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "mutation" },
    { "task": "2.5", "ticket": "CAI-5794", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "mutation" },
    { "task": "2.6", "ticket": "CAI-5429", "noPr": null, "dependsOn": ["12.1", "13.1", "3.26", "3.28"], "waitsFor": "The first Linear mirror is about to be set up.", "complexity": "judgment", "gate": "mutation" },
    { "task": "2.7", "ticket": "CAI-5709", "noPr": null, "dependsOn": [], "complexity": "mechanical", "gate": "none" },
    { "task": "2.8", "ticket": "CAI-6794", "noPr": null, "dependsOn": ["10.5"], "complexity": "judgment", "gate": "none" },
    { "task": "2.9", "ticket": "CAI-6851", "noPr": null, "dependsOn": ["2.8"], "complexity": "judgment", "gate": "none" },
    { "task": "3.2", "ticket": "CAI-5279", "noPr": null, "dependsOn": ["2.1"], "complexity": "judgment", "gate": "mutation" },
    { "task": "3.1", "ticket": "CAI-5282", "noPr": null, "dependsOn": ["3.2", "2.3", "2.6"], "complexity": "judgment", "gate": "mutation" },
    { "task": "3.4", "ticket": "CAI-5729", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "3.5", "ticket": "CAI-5714", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "mutation" },
    { "task": "3.6", "ticket": "CAI-5715", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "3.7", "ticket": "CAI-5716", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "3.3", "ticket": "CAI-5283", "noPr": null, "dependsOn": ["3.2"], "complexity": "standard", "gate": "mutation" },
    { "task": "3.8", "ticket": "CAI-5415", "noPr": null, "dependsOn": ["3.2"], "complexity": "judgment", "gate": "mutation" },
    { "task": "3.9", "ticket": "CAI-5468", "noPr": "OPS", "dependsOn": ["3.8", "3.2", "3.1"], "complexity": "standard", "gate": "none" },
    { "task": "3.11", "ticket": "CAI-5462", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "mutation" },
    { "task": "3.12", "ticket": "CAI-5584", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "mutation" },
    { "task": "3.13", "ticket": "CAI-5527", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "3.14", "ticket": "CAI-5730", "noPr": null, "dependsOn": ["3.4"], "complexity": "standard", "gate": "mutation" },
    { "task": "3.15", "ticket": "CAI-5732", "noPr": null, "dependsOn": ["3.4"], "complexity": "standard", "gate": "mutation" },
    { "task": "3.16", "ticket": "CAI-5733", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "3.17", "ticket": "CAI-5735", "noPr": null, "dependsOn": ["3.16"], "complexity": "standard", "gate": "mutation" },
    { "task": "3.18", "ticket": "CAI-5779", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "mutation" },
    { "task": "3.19", "ticket": "CAI-5906", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "3.20", "ticket": "CAI-5907", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "3.21", "ticket": "CAI-6312", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "mutation" },
    { "task": "3.22", "ticket": "CAI-6316", "noPr": null, "dependsOn": ["3.21"], "complexity": "judgment", "gate": "mutation" },
    { "task": "3.23", "ticket": "CAI-6286", "noPr": null, "dependsOn": ["3.22", "3.30", "3.31"], "complexity": "judgment", "gate": "mutation" },
    { "task": "3.30", "ticket": "CAI-6694", "noPr": null, "dependsOn": ["3.22"], "complexity": "judgment", "gate": "none" },
    { "task": "3.31", "ticket": "CAI-6715", "noPr": "OPS", "dependsOn": ["3.22"], "complexity": "standard", "gate": "none" },
    { "task": "3.32", "ticket": "CAI-7358", "noPr": null, "dependsOn": ["10.9"], "complexity": "judgment", "gate": "none" },
    { "task": "3.33", "ticket": "CAI-7359", "noPr": null, "dependsOn": ["3.32"], "complexity": "standard", "gate": "none" },
    { "task": "3.34", "ticket": "CAI-7366", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.24", "ticket": "CAI-6188", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "3.25", "ticket": "CAI-6174", "noPr": null, "dependsOn": ["3.24"], "complexity": "standard", "gate": "none" },
    { "task": "3.26", "ticket": "CAI-6069", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "3.27", "ticket": "CAI-6641", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.28", "ticket": "CAI-6644", "noPr": null, "dependsOn": ["13.1"], "complexity": "standard", "gate": "none" },
    { "task": "3.35", "ticket": "CAI-7425", "noPr": null, "dependsOn": ["10.11"], "complexity": "standard", "gate": "none" },
    { "task": "3.36", "ticket": "CAI-7633", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.37", "ticket": "CAI-7088", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "3.38", "ticket": "CAI-7089", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.39", "ticket": "CAI-7448", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.40", "ticket": "CAI-7506", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.1", "ticket": "CAI-5280", "noPr": null, "dependsOn": ["2.1"], "waitsFor": "The operator picks the report up again; he set it aside on Dec 11, 2026, until the page works.", "complexity": "judgment", "gate": "mutation" },
    { "task": "4.3", "ticket": "CAI-5284", "noPr": null, "dependsOn": ["2.2"], "complexity": "mechanical", "gate": "none" },
    { "task": "5.1", "ticket": "CAI-5398", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "mutation" },
    { "task": "5.2", "ticket": "CAI-5399", "noPr": null, "dependsOn": ["5.1"], "complexity": "judgment", "gate": "mutation" },
    { "task": "5.3", "ticket": "CAI-5400", "noPr": null, "dependsOn": ["3.1", "5.1", "5.2"], "complexity": "judgment", "gate": "mutation" },
    { "task": "5.4", "ticket": "CAI-6793", "noPr": null, "dependsOn": ["6.49"], "complexity": "standard", "gate": "none" },
    { "task": "6.1", "ticket": "CAI-5430", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "mutation" },
    { "task": "6.2", "ticket": "CAI-5431", "noPr": null, "dependsOn": [], "waitsFor": "A plan row added by hand was wrong, or a lane started late because of it.", "complexity": "judgment", "gate": "mutation" },
    { "task": "6.10", "ticket": "CAI-5712", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.13", "ticket": "CAI-5738", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "6.24", "ticket": "CAI-6655", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.25", "ticket": "CAI-6657", "noPr": null, "dependsOn": ["3.26", "6.24", "6.27"], "complexity": "standard", "gate": "none" },
    { "task": "6.27", "ticket": "CAI-6665", "noPr": null, "dependsOn": [], "complexity": "mechanical", "gate": "none" },
    { "task": "6.44", "ticket": "CAI-6799", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "6.45", "ticket": "CAI-6797", "noPr": "SPIKE", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.46", "ticket": "CAI-6798", "noPr": null, "dependsOn": ["6.45"], "complexity": "standard", "gate": "none" },
    { "task": "6.48", "ticket": "CAI-6802", "noPr": null, "dependsOn": ["10.8"], "complexity": "judgment", "gate": "none" },
    { "task": "6.49", "ticket": "CAI-6803", "noPr": null, "dependsOn": ["6.44"], "complexity": "judgment", "gate": "none" },
    { "task": "6.50", "ticket": "CAI-6806", "noPr": null, "dependsOn": ["10.2"], "complexity": "standard", "gate": "none" },
    { "task": "6.55", "ticket": "CAI-6852", "noPr": null, "dependsOn": ["10.2", "6.48", "7.15", "2.9"], "waitsFor": "100 real lane starts are counted since 10.2 went live, and hardly any could not read the plan.", "complexity": "judgment", "gate": "none" },
    { "task": "6.57", "ticket": "CAI-7125", "noPr": null, "dependsOn": [], "waitsFor": "Web V1 is released.", "complexity": "judgment", "gate": "none" },
    { "task": "6.66", "ticket": "CAI-5828", "noPr": null, "dependsOn": [], "complexity": "mechanical", "gate": "none" },
    { "task": "7.13", "ticket": "CAI-6668", "noPr": null, "dependsOn": ["3.27"], "waitsFor": "A saved key is revoked on a host, or the next change to GitHub keys in Settings.", "complexity": "standard", "gate": "none" },
    { "task": "7.14", "ticket": "CAI-4714", "noPr": null, "dependsOn": [], "waitsFor": "Web V1 has shipped and work without a Linear ticket is wanted again.", "complexity": "judgment", "gate": "none" },
    { "task": "7.15", "ticket": "CAI-6843", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "7.16", "ticket": "CAI-6904", "noPr": null, "dependsOn": ["7.15"], "complexity": "standard", "gate": "none" },
    { "task": "7.1", "ticket": "CAI-5820", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "mutation" },
    { "task": "7.2", "ticket": "CAI-5503", "noPr": null, "dependsOn": ["7.9"], "complexity": "standard", "gate": "mutation" },
    { "task": "7.3", "ticket": "CAI-5523", "noPr": null, "dependsOn": ["7.2"], "complexity": "standard", "gate": "mutation" },
    { "task": "7.4", "ticket": "CAI-5839", "noPr": null, "dependsOn": ["7.9"], "complexity": "judgment", "gate": "mutation" },
    { "task": "7.5", "ticket": "CAI-5558", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "mutation" },
    { "task": "7.6", "ticket": "CAI-5546", "noPr": null, "dependsOn": ["7.5"], "complexity": "judgment", "gate": "mutation" },
    { "task": "7.7", "ticket": "CAI-5528", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "7.8", "ticket": "CAI-5691", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "mutation" },
    { "task": "7.9", "ticket": "CAI-5821", "noPr": null, "dependsOn": ["7.1"], "complexity": "judgment", "gate": "mutation" },
    { "task": "7.10", "ticket": "CAI-5840", "noPr": null, "dependsOn": ["7.4", "7.9"], "complexity": "judgment", "gate": "mutation" },
    { "task": "7.11", "ticket": "CAI-5841", "noPr": "OPS", "dependsOn": ["7.6", "7.10"], "waitsFor": "The next Cairn update on the Windows host, then setup with the webhook's hostname.", "complexity": "standard", "gate": "none" },
    { "task": "7.12", "ticket": "CAI-5846", "noPr": null, "dependsOn": ["7.9"], "complexity": "standard", "gate": "mutation" },
    { "task": "8.1", "ticket": "CAI-5275", "noPr": null, "dependsOn": ["1.1", "8.4"], "complexity": "judgment", "gate": "mutation" },
    { "task": "8.2", "ticket": "CAI-5364", "noPr": null, "dependsOn": ["8.1"], "complexity": "standard", "gate": "mutation" },
    { "task": "8.3", "ticket": "CAI-5365", "noPr": null, "dependsOn": ["8.1"], "complexity": "standard", "gate": "mutation" },
    { "task": "8.4", "ticket": "CAI-5451", "noPr": null, "dependsOn": [], "waitsFor": "Web V1 has shipped and Cairn makes release tags.", "complexity": "judgment", "gate": "mutation" },
    { "task": "9.42", "ticket": "CAI-6800", "noPr": "SPIKE", "dependsOn": ["6.45"], "complexity": "judgment", "gate": "none" },
    { "task": "9.1", "ticket": "CAI-6963", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "9.2", "ticket": "CAI-6964", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "9.3", "ticket": "CAI-6965", "noPr": null, "dependsOn": ["9.2"], "complexity": "standard", "gate": "none" },
    { "task": "9.4", "ticket": "CAI-6966", "noPr": null, "dependsOn": ["9.3"], "complexity": "standard", "gate": "none" },
    { "task": "9.5", "ticket": "CAI-6967", "noPr": null, "dependsOn": ["9.4"], "complexity": "standard", "gate": "none" },
    { "task": "9.6", "ticket": "CAI-6968", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "9.7", "ticket": "CAI-6969", "noPr": null, "dependsOn": ["9.3", "9.6", "9.10", "9.15", "9.16"], "complexity": "judgment", "gate": "none" },
    { "task": "9.8", "ticket": "CAI-6970", "noPr": null, "dependsOn": ["9.7", "9.12", "9.13", "9.14", "9.17", "9.23", "9.25", "9.26", "9.27", "9.32"], "complexity": "judgment", "gate": "none" },
    { "task": "9.9", "ticket": "CAI-6971", "noPr": null, "dependsOn": ["9.4", "9.8", "9.18", "9.28", "9.29", "9.30", "9.33"], "complexity": "standard", "gate": "none" },
    { "task": "9.10", "ticket": "CAI-6973", "noPr": null, "dependsOn": ["9.6"], "complexity": "judgment", "gate": "none" },
    { "task": "9.11", "ticket": "CAI-6978", "noPr": null, "dependsOn": ["9.6"], "complexity": "standard", "gate": "none" },
    { "task": "9.12", "ticket": "CAI-6979", "noPr": null, "dependsOn": ["9.10", "9.19"], "complexity": "standard", "gate": "none" },
    { "task": "9.13", "ticket": "CAI-6986", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "9.14", "ticket": "CAI-6987", "noPr": null, "dependsOn": ["9.10", "9.19"], "complexity": "standard", "gate": "none" },
    { "task": "9.15", "ticket": "CAI-6997", "noPr": null, "dependsOn": ["9.3"], "complexity": "standard", "gate": "none" },
    { "task": "9.16", "ticket": "CAI-7002", "noPr": null, "dependsOn": ["9.6", "9.10"], "complexity": "judgment", "gate": "none" },
    { "task": "9.17", "ticket": "CAI-7007", "noPr": null, "dependsOn": ["9.16"], "complexity": "standard", "gate": "none" },
    { "task": "9.18", "ticket": "CAI-7003", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "9.19", "ticket": "CAI-7006", "noPr": null, "dependsOn": ["9.10"], "complexity": "standard", "gate": "none" },
    { "task": "9.20", "ticket": "CAI-7010", "noPr": null, "dependsOn": ["9.18"], "complexity": "judgment", "gate": "none" },
    { "task": "9.21", "ticket": "CAI-7011", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "9.22", "ticket": "CAI-7012", "noPr": null, "dependsOn": ["9.21"], "complexity": "judgment", "gate": "none" },
    { "task": "9.23", "ticket": "CAI-7016", "noPr": null, "dependsOn": ["9.7"], "complexity": "judgment", "gate": "none" },
    { "task": "9.24", "ticket": "CAI-7021", "noPr": null, "dependsOn": ["9.20", "9.22"], "complexity": "judgment", "gate": "none" },
    { "task": "9.25", "ticket": "CAI-7039", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "9.26", "ticket": "CAI-7040", "noPr": null, "dependsOn": ["9.23"], "complexity": "judgment", "gate": "none" },
    { "task": "9.27", "ticket": "CAI-7046", "noPr": null, "dependsOn": ["9.23"], "complexity": "judgment", "gate": "none" },
    { "task": "9.28", "ticket": "CAI-7053", "noPr": null, "dependsOn": ["9.25", "9.27"], "complexity": "standard", "gate": "none" },
    { "task": "9.29", "ticket": "CAI-7054", "noPr": null, "dependsOn": ["9.18"], "complexity": "standard", "gate": "none" },
    { "task": "9.30", "ticket": "CAI-7055", "noPr": null, "dependsOn": ["9.8", "9.28", "9.34"], "complexity": "judgment", "gate": "none" },
    { "task": "9.31", "ticket": "CAI-7056", "noPr": null, "dependsOn": ["9.29"], "complexity": "standard", "gate": "none" },
    { "task": "9.32", "ticket": "CAI-7057", "noPr": null, "dependsOn": ["9.7"], "complexity": "judgment", "gate": "none" },
    { "task": "9.33", "ticket": "CAI-7059", "noPr": null, "dependsOn": ["9.18"], "complexity": "standard", "gate": "none" },
    { "task": "9.34", "ticket": "CAI-7060", "noPr": null, "dependsOn": ["9.8"], "complexity": "judgment", "gate": "none" },
    { "task": "9.37", "ticket": "CAI-7083", "noPr": null, "dependsOn": ["9.30"], "complexity": "standard", "gate": "none" },
    { "task": "9.38", "ticket": "CAI-7064", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "9.39", "ticket": "CAI-7365", "noPr": null, "dependsOn": ["10.11"], "complexity": "standard", "gate": "none" },
    { "task": "10.1", "ticket": "CAI-6938", "noPr": null, "dependsOn": ["11.1"], "waitsFor": "A ticket with an open question moves to another team, or such a move is planned.", "complexity": "standard", "gate": "none" },
    { "task": "10.2", "ticket": "CAI-5432", "noPr": null, "dependsOn": ["12.1", "6.44", "10.8"], "complexity": "judgment", "gate": "mutation" },
    { "task": "10.3", "ticket": "CAI-5737", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "10.4", "ticket": "CAI-6627", "noPr": null, "dependsOn": ["6.25", "10.6"], "complexity": "judgment", "gate": "none" },
    { "task": "10.5", "ticket": "CAI-6787", "noPr": null, "dependsOn": ["3.22", "3.30"], "complexity": "judgment", "gate": "none" },
    { "task": "10.6", "ticket": "CAI-6788", "noPr": null, "dependsOn": ["10.5"], "complexity": "judgment", "gate": "none" },
    { "task": "10.7", "ticket": "CAI-6789", "noPr": null, "dependsOn": ["10.4"], "complexity": "standard", "gate": "none" },
    { "task": "10.8", "ticket": "CAI-6816", "noPr": null, "dependsOn": ["6.44"], "complexity": "judgment", "gate": "none" },
    { "task": "10.9", "ticket": "CAI-7145", "noPr": null, "dependsOn": ["10.6", "6.44", "9.7"], "complexity": "judgment", "gate": "none" },
    { "task": "10.10", "ticket": "CAI-7389", "noPr": null, "dependsOn": ["10.9"], "complexity": "standard", "gate": "none" },
    { "task": "10.11", "ticket": "CAI-7292", "noPr": null, "dependsOn": ["10.9", "10.10"], "complexity": "judgment", "gate": "none" },
    { "task": "10.12", "ticket": "CAI-7293", "noPr": null, "dependsOn": ["10.11"], "complexity": "standard", "gate": "none" },
    { "task": "11.1", "ticket": "CAI-5281", "noPr": null, "dependsOn": ["2.1", "11.3", "13.1", "10.4"], "complexity": "judgment", "gate": "none" },
    { "task": "11.2", "ticket": "CAI-6840", "noPr": null, "dependsOn": ["13.1", "11.16"], "complexity": "judgment", "gate": "none" },
    { "task": "11.3", "ticket": "CAI-6841", "noPr": null, "dependsOn": ["11.2"], "complexity": "judgment", "gate": "none" },
    { "task": "11.4", "ticket": "CAI-6842", "noPr": null, "dependsOn": ["11.6"], "waitsFor": "The host has sent the ready tickets for 7 good days.", "complexity": "standard", "gate": "none" },
    { "task": "11.5", "ticket": "CAI-6921", "noPr": null, "dependsOn": ["11.1"], "complexity": "standard", "gate": "none" },
    { "task": "11.6", "ticket": "CAI-6922", "noPr": "OPS", "dependsOn": ["11.1", "11.5", "11.17"], "waitsFor": "The host runs a release with 11.1 and 11.5 and has written its log for a day.", "complexity": "standard", "gate": "none" },
    { "task": "11.7", "ticket": "CAI-5710", "noPr": null, "dependsOn": ["11.8", "10.3", "6.13"], "complexity": "judgment", "gate": "mutation" },
    { "task": "11.8", "ticket": "CAI-5739", "noPr": null, "dependsOn": ["10.3", "6.13"], "complexity": "judgment", "gate": "mutation" },
    { "task": "11.9", "ticket": "CAI-5747", "noPr": null, "dependsOn": ["11.7"], "complexity": "standard", "gate": "mutation" },
    { "task": "11.10", "ticket": "CAI-5751", "noPr": null, "dependsOn": ["11.8"], "complexity": "standard", "gate": "mutation" },
    { "task": "11.11", "ticket": "CAI-5758", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "11.12", "ticket": "CAI-5764", "noPr": null, "dependsOn": ["11.11"], "complexity": "standard", "gate": "mutation" },
    { "task": "11.13", "ticket": "CAI-5780", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "11.14", "ticket": "CAI-5792", "noPr": null, "dependsOn": ["3.5"], "complexity": "mechanical", "gate": "mutation" },
    { "task": "11.15", "ticket": "CAI-6620", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.16", "ticket": "CAI-6819", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "11.17", "ticket": "CAI-7294", "noPr": null, "dependsOn": ["10.11"], "complexity": "judgment", "gate": "none" },
    { "task": "12.1", "ticket": "CAI-5427", "noPr": "OPS", "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "12.2", "ticket": "CAI-5436", "noPr": "OPS", "dependsOn": ["10.2"], "complexity": "standard", "gate": "none" },
    { "task": "12.3", "ticket": "CAI-6677", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "12.4", "ticket": "CAI-7635", "noPr": null, "dependsOn": ["12.5"], "complexity": "standard", "gate": "none" },
    { "task": "12.5", "ticket": "CAI-7664", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "13.1", "ticket": "CAI-5428", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "mutation" },
    { "task": "13.2", "ticket": "CAI-6660", "noPr": null, "dependsOn": ["14.2", "13.3"], "complexity": "judgment", "gate": "none" },
    { "task": "13.3", "ticket": "CAI-6670", "noPr": null, "dependsOn": ["13.1", "14.2"], "complexity": "judgment", "gate": "none" },
    { "task": "13.4", "ticket": "CAI-6792", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "14.1", "ticket": "CAI-5727", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "14.2", "ticket": "CAI-6669", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "14.3", "ticket": "CAI-6703", "noPr": null, "dependsOn": ["13.2"], "complexity": "judgment", "gate": "none" },
    { "task": "14.4", "ticket": "CAI-6698", "noPr": null, "dependsOn": ["14.3", "14.5", "14.8"], "complexity": "judgment", "gate": "none" },
    { "task": "14.5", "ticket": "CAI-6718", "noPr": null, "dependsOn": ["14.3"], "complexity": "judgment", "gate": "none" },
    { "task": "14.6", "ticket": "CAI-6719", "noPr": null, "dependsOn": ["14.5"], "complexity": "judgment", "gate": "none" },
    { "task": "14.7", "ticket": "CAI-6720", "noPr": "OPS", "dependsOn": ["14.5", "14.8"], "waitsFor": "The director's next two restarts: its session calls a tool before and after.", "complexity": "standard", "gate": "none" },
    { "task": "14.8", "ticket": "CAI-6734", "noPr": null, "dependsOn": ["14.5", "14.6"], "complexity": "judgment", "gate": "none" },
    { "task": "14.9", "ticket": "CAI-6735", "noPr": null, "dependsOn": ["14.8"], "waitsFor": "A Mac is Cairn's host.", "complexity": "judgment", "gate": "none" }
  ]
}
```
