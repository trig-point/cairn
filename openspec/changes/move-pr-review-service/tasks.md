## 1. Port the service

- [x] 1.1 Port the review store and prove schema and live MCP read parity against a protected snapshot of the deployed store (CAI-4174)
- [x] 1.2 Port or reuse the review-only critic harness and seat execution dependencies with existing provider routes and unavailable-seat behavior (CAI-4175)
- [x] 1.3 Package the review panel CLI in Cairn with compatible run state and result artifacts (CAI-4176)
- [x] 1.7 Define the typed review data-host config and authenticated transport contract (CAI-4208)
- [x] 1.4 Move every caller of the old cairn-aidb review tools in agent-config to Cairn's own review operations (the operator canceled forwarding the old tools, Dec 9)
- [x] 1.5 Port the review-facing readiness packet and record interface used by ship-runner, preserving the existing contract (CAI-4178)
- [x] 1.6 Port the review-facing ship-runner entry points against the Cairn runtime and readiness interfaces
- [x] 1.8 Remove the old review tools from aidb-standalone, removal only, once nothing calls them (CAI-5725, aidb-standalone #1037 merged, 5eab9fcd4)
- [x] 1.9 agent-config: the panel launcher and the Codex sync stop calling cairn-aidb's review_judge_readiness, so the old review tools can be removed (CAI-5849, agent-config #538 merged, c026aa4fb)

## 2. Switch the callers

- [ ] 2.1 Enforce machine-wide panel admission with restart reconciliation and bounded calibration reservations
- [x] 2.3 Stage the installed review entry points for drydock and the approach panel (CAI-4209)
- [x] 2.2 Switch review writers during the planned pause (CAI-4181, Done with no PR: every caller has written to the Windows host since Dec 22)

Before task 2.2 switches callers, task 2.3 must verify that every start carries a caller-chosen request ID. A retry with the same ID returns the run already accepted for that ID. A deliberate new start uses a new ID.

## 3. Measure and publish

- [x] 3.1 Publish authenticated per-node calibration and live panel count for CAI-2492, including activation of verified records (CAI-4182)
- [x] 3.3 Package the cross-platform calibration harness with isolation, overlap evidence and safety cleanup (CAI-4210)
- [x] 3.2 Prove on every machine that reviews that a full review runs through `cairn review-panel`, one at a time, with real, due reviews (CAI-4183)
  - The M5 leaves the old launcher with this task, after 10.111. A number above 1 is tuning and can come after V1, with the proof in `design.md`.

Task 1.7 follows the existing mixed-version rollout rules. The CAI-2492 connector and sidecar contract that task 3.1 waited on has landed.

Done when task 3.2 has a passed run for every machine that reviews, both Windows machines included, with the numbers on the ticket. What counts as passed is in "The number of panels is proven with real reviews" in `design.md`.

Research fan-out is a separate follow-up. Each build ticket outside the approved projects in `scripts/lane-allowlist.json` needs its own entry before dispatch. Source and test growth rules still apply.

The Keel block below is the only record of the order; the planner computes the waves from it. Sequence the initial package additions where they share workspace or release files.

Mutation testing remains paused until Web V1 ships under the active operator ruling.

## 4. Review shares on every fleet machine

- [x] 4.1 Add an installed review-share command that runs a round's share of seats at an exact PR head on any fleet machine and streams back a result bundle
- [x] 4.2 OPS (no PR): run review shares on the M1, recorded in the M5 store with their seat artifacts (CAI-5063); canceled in Linear, no PR
- [x] 4.3 OPS (no PR): run review shares in the Windows host's WSL through the installed command, so split rounds stop using the hand-built WSL panel script (CAI-5064); canceled in Linear, no PR
- [x] 4.4 Run a remote Codex seat on a fleet machine (the M1 first) in Cairn's review panel, so rounds after the review switch use more than the M5 (CAI-5598); canceled in Linear, no PR: every machine runs whole rounds itself
- [x] 4.6 Take a remote Codex share's disable list from the installed release's own value, so the two lists cannot drift (CAI-5564, agent-config #576 merged, 0132990c6)
- [x] 4.7 Show a legacy-encoded (non UTF-8) diff to a remote Codex share losslessly, or refuse it visibly
- [x] 4.8 Approve the Codex share's view server only at the release's own node, program and the share's scratch root
- [x] 4.9 Keep a remote share's finished review when main moves during the run but the merge-base and diff are unchanged
- [x] 4.10 OPS (no PR): save the M1's scheduled review repository through its Cairn install, so its agent-config sync fetches the review runtime and succeeds
- [x] 4.11 Export the Codex share's disable list from the critic harness's seat profile, so agent-config can read it from the installed release

Tasks 4.2 and 4.3 follow the share command (4.1). Blockers outside this keel: CAI-5058 (the store records a share's result bundle) blocks 4.2 and 4.3, CAI-5061 (the WSL sync) blocks 4.3, and CAI-4171 (the M1 and member-b join the production fleet) blocks 4.4.

## 5. The review switch and its history

- [x] 5.1 Find what on the host Mac still opens a review store that is not the live one, before the writer switch
- [x] 5.2 Keep each round's repository and PR number as their own review store fields, with the repository from one closed list (CAI-5381); canceled in Linear, no PR: a round has its own pull request field, and 10.74 fills it
- [x] 5.3 OPS (no PR): convert existing review rounds once into the structured repository and PR fields, listing every unsure row for the operator (CAI-5382)
  - Done on Dec 24 by a script: 1,444 rounds got their number, and the 144 without one are listed on the ticket by reason.
- [x] 5.4 Copy review history written to the old file after the switch time into Cairn's store once, with counts and every unplaced row listed (CAI-5599, Done with no PR, copied on Dec 22)
- [x] 5.5 Cairn makes the daily review report from its own store: rounds per pull request, seat votes and how many of their findings were accepted, lost rounds, time, the week before, and at most three proposals (CAI-5389, #570 merged, 0d7d86e13)
- [x] 5.6 Make the daily review report read each round's stored repository and PR fields when present (CAI-5384); merged into 5.5, no PR
- [x] 5.7 Run the daily bot-round sweep against the live store on the M5 through Cairn, and switch off the host Mac's sweep job
- [x] 5.8 The machine that holds the review store makes the daily review report every morning, and a missing report or a day without rounds reaches the director the same morning (CAI-5265, #655 merged, 148ef0bd8)
- [x] 5.9 The director reads the daily review report through an MCP tool (CAI-6784, #591 merged, 1217c9e8a)
- [x] 5.10 The daily review report says what the reviews cost: tokens per pull request, round and seat, beside how often each seat was right (CAI-6801, #586 merged, e80d604bc)

Tasks 5.2 to 5.6 wait on the switch (2.2). Task 5.2 comes first for 5.3 and 5.6, and 5.5 comes first for 5.6. Task 5.1 also blocks the switch in Linear (CAI-4181), but the row for 2.2 does not list it.

## 6. Panel runners on Cairn's result

- [x] 6.1 Put the panel runners' launch scripts in agent-config and launch one real round through Cairn's panel command on the M5 with its verdict read back
- [x] 6.2 Make the runners' delivery, weighted vote and reconcile read Cairn's panel result envelope for rounds launched through Cairn (CAI-5616, agent-config #592 merged, 88b718146)
- [x] 6.3 Run a supervised Sonnet subscription judge round through the installed connector, off by default until qualified
- [x] 6.4 Make the runners judge a Cairn-launched round through cairn review-request, so its verdict uses Cairn's judge and is recorded in Cairn's review store (CAI-5617, agent-config #536 merged, 6f4b46bbc)
- [x] 6.5 Carry gemini-4-neon in place of the retired gemini-4-carbon, and the Ergo observer, in Cairn's review roster
- [x] 6.6 Review a PR from a detached checkout at the exact head in the M5 review launcher, instead of exiting 2
- [x] 6.7 Match a PR's repository against the checkout's real GitHub remote in the standard review launcher, so a rewritten loopback origin still gets a round
- [x] 6.8 Remove a review round's own PR checkout once its verdict is archived, so the M5 stops growing by up to 1.4 GB a round (depends on: 6.24, 6.25) (CAI-5561, agent-config #603 merged, 6b03d13e0)
- [x] 6.9 Narrow the review run manifest writer type back to completed or failed, and trim the cutover fixture to the receipts that prove something new
- [x] 6.10 Starting a review round on a PR sets its Linear ticket to In Review and records the move in the round
- [x] 6.11 Give a review seat on the M5 read-only Linear access, so a keel round checks its tickets against live Linear
- [x] 6.12 Retry a judge request that failed in transport once after a short wait, then fail with its named reason, so one dropped connection does not cost a round or burn a head
- [x] 6.13 Count a one-seat fix read as a round in the review round gate, so the operator's round cap sees every round
- [x] 6.14 Record a Cairn-launched round's PR in the run store before the panel starts, so a round killed before its stamp still counts after the scratch sweep (blocks the switch, 2.2) (CAI-5744, agent-config #583 merged, 48fd68228)
- [x] 6.15 Decide whether a round launched from the run's own state, in the panel runner (CAI-5746, agent-config #598 merged, fb06ac322) (the restage guard half moved to CAI-6211, 10.4)
- [x] 6.16 Fetch a remote share's PR pins without --hostname, so the lane gh shim lets M1 and member-b Codex shares join rounds started from a lane
- [x] 6.18 Let a judge round called through aidb-call finish, instead of the 20 s client timeout killing the server mid-judge and stranding its claim
- [x] 6.19 Refuse only real panel dispatches in the review round gate, not a command whose quoted text or heredoc names the panel launcher and its flags (its prerequisite, the executed-words tokenizer in agent-config #483, belongs to another project: a Linear blocked-by, not an edge here)
- [x] 6.20 Count a remote-less checkout's review rounds by its local repository path instead of refusing it (CAI-5778); canceled in Linear, no PR: reopened when a crew needs it
- [x] 6.21 Count a blocking finding toward a HOLD in the weighted review vote only when it names a realistic producer
- [x] 6.22 Allow a review round to retry at the same PR head when the earlier run failed without completing a seat
- [x] 6.23 Name the failed step when a remote Codex review share cannot prepare its diff, and let the M1 share review cairn #2844 and #2853 instead of exiting 2
- [x] 6.24 Create each review round's PR checkout and run its archive read-back in Cairn's review launcher, instead of the panel runner's private template
- [x] 6.25 Have the panel runner get each round's checkout and archive read-back from Cairn's review launcher, instead of its own template (CAI-5824, agent-config #594 merged, 9d08f9faa)

Tasks 6.2 and 6.4 follow the first runner task (6.1), and 6.4 also needs the subscription judge qualified (6.3). Blockers outside this keel: CAI-5441 and CAI-5395 block 6.3, and CAI-5531 (the launcher's admission fix) is named in the text of 6.4. CAI-5777 (the shared stored-origin resolver, in the lanes keel) blocks 6.20.

## 7. Seat health and Windows seats

- [x] 7.1 End a review seat that makes no provider call and writes no tool output for 5 minutes, and retry it once
- [x] 7.3 Install the review entrypoints and keep the review runtime current in the hourly sync on native Windows members (CAI-5062, agent-config #599 merged, e7a6fc756)
- [x] 7.4 OPS (no PR): run review shares natively on the Windows host, recorded in the M5 store with their seat artifacts (CAI-5065); canceled in Linear, no PR: the Windows host runs whole rounds itself
- [x] 7.5 OPS (no PR): member-b runs one whole three-seat review round itself, recorded in the live review store (CAI-5066)
- [x] 7.6 Review a real PR diff with the member-b Codex seat after agent-config #336, and join codex-member-b to rounds as a remote share
- [x] 7.7 Run a member-b Codex review share again once the Windows system config layer is qualified, instead of refusing it on Windows (CAI-5552); canceled in Linear, no PR
- [x] 7.8 Let a Codex review share of a large PR on native Windows review from the pinned patch file, instead of being capped at the inline prompt size
- [x] 7.9 Record each seat's route kind and endpoint in Cairn's review run record, so seats that time out together can be diagnosed
- [x] 7.10 Give a Codex review seat up to 20 minutes once a stalled seat is ended early (depends on: 7.1) (CAI-5770, cairn #3144 merged, 7a3b3926c)
- [x] 7.12 Record a gateway seat's upstream row in Cairn's review run record, once the review gateway reports which upstream row served the request (CAI-5785); canceled in Linear, no PR: reopened when a failure needs it
- [x] 7.13 Start the Claude and Muse review seats on native Windows by resolving their .cmd shims (CAI-5786, agent-config #499 merged, 12545b7ce)
- [x] 7.14 Start the Claude review seat on the M1 through the gateway, and name which gateway setting check failed instead of one catch-all message
- [x] 7.15 Start the routed Claude review seat on native Windows by securing its route folder with the account SID and ACL
- [x] 7.16 Launch Windows review seat shims outside the reviewed tree, apply Claude's trust check to Muse, and test cmd.exe refusals
- [x] 7.17 Report a PowerShell timeout or start failure in the Windows route ACL check as its own error, instead of as an ACL refusal
- [x] 7.18 Retry a Codex review seat once when its stream resets before it finishes, instead of ending the round 0 of 1 (depends on: 2.2) (CAI-5814, cairn #3156 merged, a258a918a)

Tasks 7.4 and 7.5 follow the share command (4.1) and the Windows sync (7.3), and 7.5 also waits on 10.3 (CAI-6221 blocks CAI-5066). Task 7.10 raises the ceiling only after 7.1's idle check ends stalled seats. Task 7.18 waits on the review switch (2.2), which blocks it in Linear (CAI-4181 blocks CAI-5814). CAI-4385, now 10.44, blocks both too. Blockers outside this keel: CAI-5058 blocks 7.4 and 7.5, CAI-5057 and CAI-5061 block 7.3, and CAI-5543 blocks 7.7.

## 8. Fleet machine upkeep

- [x] 8.1 Write a small sync status file from the host Mac each run, and copy it with scp in the M5 freshness check (CAI-5313); canceled in Linear, no PR: superseded by CAI-5457
- [x] 8.2 Check in setup on a lane machine that git user.name and user.email resolve and long paths are on, and stop with one line naming the commands when they do not
- [x] 8.3 Keep the Codex composer tests' feed open through the Answer regression, fix the 0.159 fixture notes, and classify a real modal-over-composer capture as not idle
- [x] 8.4 Gate the new Git refusal causes on host support, so a member ahead of its host gets a clean refusal at hello instead of a dropped control leg

CAI-5304 (the M5 freshness check) blocks 8.1 and sits outside this keel.

Status (Dec 10, 2026): the tracked-work page shows which tasks are open in each wave; this paragraph keeps only the rules. Every dependsOn edge is a real need: the later task cannot be built or cannot work without the earlier one. No edge orders work or sizes a wave; the board splits a wave bigger than the free lanes when it shows it. The ordering edges that chained 4.4 to 4.8, 6.5, 6.6, 6.11, 7.1, 7.3, 7.7 to 7.9, 8.1 to 8.3, 6.8 (on 6.10) and 6.13 (on 6.1) were removed. 7.4 and 7.5 wait on 7.3 because they need it, and 7.5 also waits on 10.3 (CAI-6221 blocks CAI-5066). Build lanes run on the M1 and the Windows host's WSL (the M5 keeps orchestrators, review runners and light read-only lanes). Task 5.1 (CAI-5391) found the host Mac's daily bot-round sweep writing a second store, which 5.7 (CAI-5726) fixed. CAI-5438 (stale) and CAI-5176 (re-filed as CAI-5713, task 7.9) were canceled and removed. CAI-5752 (a nit count on the judge receipt) was canceled: the Cairn judge has no nit route, so the count would always be 0. CAI-5771 (task 7.11, naming a timed-out seat in prose) was canceled and removed: Cairn already stores the timeout as a field.

## 9. Open tickets added to the keel on Dec 18

- [x] 9.1 The M1 can record review rounds: cairn review-request there returns a result, instead of "not-configured" for a missing reviewHistory section (CAI-5887, Done with no PR: its premise was met by CAI-5893, cairn #2922 merged, aaae79c90, and CAI-5903, cairn #2945 merged, 92433921a)
- [x] 9.2 After a judge's connector is killed mid-score, the next judge on that machine runs once its seat children have ended, instead of refusing until reboot on an unresolved paid row (CAI-5932, trig-point/cairn-private-archive#3162 merged, 14e3c4deb)
- [x] 9.3 A judge claim held by another machine expires shortly after its round cap, instead of blocking every other machine's judge on that round for an hour (CAI-5933); canceled in Linear, no PR
- [x] 9.4 Move modelRelay.review.providerNodeId and canonical review store off work-only host Mac (mac) onto a personal fleet host (the M5 or the Windows host) (CAI-6053, Done with no PR: the store moved to the Windows host on Dec 17, and the provider stays on the host Mac by operator ruling, Dec 22)
- [x] 9.5 OPS (no PR): enroll subscriptionJudge on the review members so review_judge_round runs and panel rounds are filtered (CAI-6108); canceled in Linear, no PR: the paid judge does this job
- [x] 9.6 The move-pr-review-service keel has a row and a ticket key for every open ticket in PR review service on every fleet machine (CAI-6171, cairn #3136 merged, a742ac524)

## 10. Open tickets added to the keel on Dec 19

- [x] 10.1 Cairn's review panel adds an opt-in Codex seat on the M1 test Mac and records its verdict, route and pins like a local seat (CAI-5598 PR 2b) (CAI-6191); canceled in Linear, no PR: every machine runs whole rounds itself
- [x] 10.2 The Muse review seat runs on native Windows with the installed Muse from a lowest version up, after a measurement there (CAI-6199, #354 merged, 8c6e073e4; the approach seat stays refused on Windows)
- [x] 10.3 A Windows member's LOCALAPPDATA Cairn folder is left protected and user-only by install and repair, so native review jobs can stage on the Windows test machine (CAI-6221, trig-point/cairn-private-archive#3165 merged, 5565e95d1)
- [x] 10.4 The panel runner's driver writes one stage lifecycle record, and the restage guard refuses to remove a stage only while that record says the round is live (CAI-6211) (container, closed when 10.5 to 10.7 finished)
- [x] 10.5 One shared process identity check, the stage lifecycle record module, and the restage guard with its mark-ended way out (CAI-6211 PR 1) (CAI-6226, agent-config #606 merged, c43fbae5d)
- [x] 10.6 The panel runner's driver writes the stage lifecycle record at start and every exit, and the judge moves an awaiting-judge record to ended (CAI-6211 PR 2) (CAI-6227, agent-config #609 merged, 2bb20e701)
- [x] 10.7 OPS (no PR): the review Mac's review runners run the restage guard before any stage delete or move (CAI-6228, Done with no PR: OPS receipt on the ticket)
- [x] 10.8 On Linux, the next judge after a killed connector runs once its seat children end (CAI-6223); canceled in Linear, no PR: no Linux machine runs paid judges
  - 10.10 brings the rule for this: a run is over when its recorded processes, groups and sessions are gone and nothing descends from them. No reaper chain is needed. What remains is the native Linux run.
- [x] 10.9 The M1 test Mac's review seat worker's startup sweep drains a dead leader's group only after verifying its recorded members, so it never signals a recycled group (CAI-6224); canceled in Linear, no PR: nothing starts that worker
- [x] 10.10 On a Mac, a finished review seat proves its exit while unrelated background jobs run, instead of losing its review and blocking the machine's judge (CAI-6225, cairn #287 merged, 3a9ac60a0)
- [x] 10.11 The move-pr-review-service keel has a row for every open ticket in PR review service on every fleet machine (Dec 19 additions) (CAI-6239, cairn #3173 merged, a18aedf8b)
- [x] 10.12 A stage stays protected while Cairn's judge round outlives the runner's judge wrapper, until Cairn reports the round settled (CAI-6245); canceled in Linear, no PR
- [x] 10.13 The move-pr-review-service keel ticks the finished CAI-6211 chain and has a row for CAI-6245 (CAI-6246, trig-point/cairn-private-archive#3178 merged, bb45ee7c9)
- [x] 10.14 Flake: critic-harness "a gateway seat with a view reads a view file through the harness" fails on a PR CI run with "Seat route listener could not be confirmed" (CAI-6247, trig-point/cairn-private-archive#3214 merged, 5645acd4a)
- [x] 10.15 Flake: critic-harness seat-launcher.test.mts finishes on GitHub-hosted ubuntu-latest, instead of stalling to the 150 s file limit with no test reported (CAI-6325, cairn #7 merged, e7b21020e)
- [x] 10.16 After a connector dies during a paid judge round, the next review panel on that machine runs once the round's processes are gone, without a reboot (CAI-6442)
- [x] 10.17 agent-config: Codex and Claude review seats find the connector behind Cairn's log writer on macOS and Linux, instead of failing "No reply" on every panel (CAI-6478, agent-config #628 merged, b1a9eab18)
  - Standard. Cairn 1d43a9b2f starts macOS and Linux services through its log writer.
- [x] 10.18 agent-config: the review launcher gives native Windows its Claude and Gemini seats, instead of refusing every panel on jetragon with 1 of 5 seats (CAI-6479, agent-config #631 merged, 2ed28d028)
  - Standard. Seen on jetragon on Dec 21, when no other machine could review. Proved on Dec 22 by a complete, recorded round of cairn #330 on jetragon.
- [x] 10.19 Cairn's Claude review seats return their review on Claude Code 2.1.354, instead of being refused as "CLI tool configuration is unqualified" (CAI-6487, cairn #170 merged, bc27f3246)
- [x] 10.20 The daily bot-round sweep installs on a Mac that is not the review data host, so bot review rounds reach the live store again (CAI-6488)
  - cairn #173 merged (2df342cb5); done when the M5 runs the sweep and has caught up from Nov 25.
- [x] 10.21 Cairn's review panel reviews a repository that has committed symlinks, instead of failing every CLI seat with "CLI review checkout or inputs could not be prepared" (CAI-6501, cairn #178 merged, 455742026)
- [x] 10.22 agent-config: the panel runner stops calling the old cairn-aidb review tools, so they can be removed (CAI-6502, agent-config #633 merged, b79799e38)
- [x] 10.23 More than four `cairn review-request` calls at once each get an answer or "busy", instead of some exiting 13 with no reason (CAI-6518, cairn #204 merged, 68101625f)
- [x] 10.24 Cairn's review panel reviews a PR whose changed files exceed 128 KiB, by letting its CLI seats read the files with their tools instead of refusing every seat (CAI-6559, cairn #273 merged, 5a9f491bd)
  - Judgment. Seen on jetragon on Dec 22: all three seats of the first real panel were refused for a 78-line PR. 10.18 waits on this.
- [x] 10.25 `cairn review-panel` pauses Gemini 4 Neon in its default review and approach seats, and refuses an explicit request for it (CAI-6562, cairn #260 merged, 06eb17796)
- [x] 10.26 The Sonnet review judge works on the Claude Code versions the fleet runs, instead of only on 2.1.336 (CAI-4682, cairn #286 merged, e38b484e7)
- [x] 10.27 agent-config: the judge helper uses the machine's subscription judge when one is set up, instead of always calling Google (CAI-6578, agent-config #674 merged, 8ad0cb4)
- [x] 10.28 OPS (no PR): the Sonnet judge scores real review rounds on the M5, after a check that it does not favour Claude seats (CAI-6579)
- [x] 10.29 The review judge can run on a Codex subscription seat, with the same prompt and rules as the Sonnet judge (CAI-6575, #689 merged, 1505f4006)
- [x] 10.30 A review round picks the Claude or the Codex judge by which subscription has more room, and says so when neither has (CAI-6576, #785 merged, 83c51d9d)
- [x] 10.31 `review_query` names the judge that ran each round, with its model and effort, also when the round had no findings (CAI-5305, cairn #281 merged, 9d579f307)
  - Proved on Dec 22: the judged round of cairn #330 names its judge's model and effort.
- [x] 10.32 The Sonnet review judge keeps working after a Claude Code update, instead of staying off until someone edits its config (CAI-6585, cairn #303 merged, e3486010d)
- [x] 10.33 aidb-standalone: the Qwen review seat's readiness check has room to answer, so a healthy seat isn't marked "Reply token limit reached" (CAI-6584, aidb-standalone #1036 merged, 911a67bf4)
- [x] 10.34 agent-config: recording a panel round no longer loads the old review schema from aidb-standalone (CAI-6590, agent-config #673 merged, 840dc59)
- [x] 10.35 A live calibration of the review slots is not blocked by unrelated background jobs (CAI-6589); canceled in Linear, no PR: it never happened
- [x] 10.36 agent-config: approach gates check what code does, acceptance runs keep out of live review state, and a review runner reports the votes as cast (CAI-6593, agent-config #675 merged, 286a35c)
- [x] 10.37 agent-config: the review texts say which seats a full panel really starts on each machine, and which pull requests are not reviewed on Windows (CAI-6604, agent-config #681 merged, fac58d3)
- [x] 10.38 The Muse review seat keeps starting after a Muse update, instead of being missing from every Cairn review panel (CAI-6606, #318 merged, 31cc91356)
  - Judgment. Muse deletes the one build that Cairn accepts at its next update. The first panel with all nine chosen seats waits on this.
- [ ] 10.39 agent-config: a review seat on a Mac cannot read Cairn's machine credential or the sign-in files, instead of being denied only the Linear keys (CAI-6615)
  - The approach is approved.
  - Judgment. Native Windows is CAI-6605, in Public open-source cutover.
- [ ] 10.40 agent-config: the review launcher refuses a pull request on a public repository that our own accounts did not open (CAI-6621)
  - agent-config #680 has a finished version, closed unmerged with its branch kept.
  - Standard. 10.39 decides whether the refusal stays.
- [x] 10.41 agent-config: a Mac with the review gateway starts `cairn review-panel`, so all nine review seats can run there (CAI-3073, agent-config #701 merged, f0c6caa)
  - Judgment, approach approved. It merges after 10.59 and 10.61, and once an install with 10.56 is on the M5.
- [x] 10.42 OPS (no PR): the review route through the Mac is checked live from the M5 and native jetragon (CAI-3074, done Dec 25)
- [x] 10.43 OPS (no PR): native jetragon runs a full nine-seat `cairn review-panel` (CAI-4366, done Dec 25, all nine reviewed)
- [x] 10.44 OPS (no PR): Windows review admission passes a whole round on jetragon's installed release (CAI-4385, Done with no PR, proved by the same round as 10.18)
- [ ] 10.45 The review calibration harness runs natively on Windows (CAI-4386)
  - Moved out of V1 on Dec 25, 2026, together with 2.1. The reason is in `design.md`, "The number of panels is proven with real reviews".
  - Waits for 10.43: it measures how many whole panels a Windows machine carries, and no whole panel runs there yet.
- [x] 10.46 A review refused because an ended run still holds the machine says which run holds it and that a restart clears it (CAI-4777, #628 merged, 960a31f65)
  - Waits for 10.77, which changes the same check. The proof there ends a panel by closing its pane; if that leaves the slot taken, this row comes before the M5 moves.
- [x] 10.47 Cairn's native review seat finishes at the stream's [DONE] instead of waiting for the connection to close (CAI-4854, #615 merged, b892888ff)
- [x] 10.48 A host deploy's verification checks the review route from a member, so a broken review gateway is caught at deploy time (CAI-4987, Done with no PR, reported by the jetragon deploy of Dec 3)
- [x] 10.49 The gateway and direct review seats run natively on Windows (CAI-6184)
  - Container. The direct seat is done (CAI-6219); 10.50 is the rest.
- [x] 10.50 The gateway review seat runs natively on Windows (CAI-6184 PR 2) (CAI-6220, #777 merged, b6289086)
- [x] 10.51 Fleet review traffic goes through the review gateway to the Mac's yo (CAI-2718, done Dec 25)
  - Container. Approach reviews from Windows are 10.113.
- [x] 10.52 agent-config: review and approach seats read the canonical corpus on every machine, instead of a stale or missing local copy (CAI-6010, agent-config #717 merged, 63f944954)
- [x] 10.53 Cairn's Codex review seat starts without helper agents and goals, instead of still offering them although its launcher switches them off (CAI-6632, #340 merged, bf7e868e8)
- [x] 10.54 Review seats and the judge of `cairn review-panel` stop accepting an old Cairn version as a reason to block (CAI-6634, #319 merged, 16d0dcac2)
- [x] 10.55 agent-config: the review and approach texts stop asking for compatibility with an old Cairn version, and the exception for a missing update message is gone (CAI-6635, agent-config #688 merged, eeac6cd)
- [x] 10.56 `cairn review-panel` keeps its finished reviews when origin/main moves during the run, instead of throwing all of them away (CAI-6645, #342 merged, 199fb3a1f)
- [x] 10.57 A gateway review seat says why the gateway refused it, and a model the gateway does not offer is named before the round starts (CAI-6646, #375 merged, 485f132fc)
- [x] 10.58 The old review launcher and `cairn review-panel` read the review gateway token from one file on a Mac, instead of two copies (CAI-6647); canceled in Linear, no PR: it caused no failure
- [x] 10.59 agent-config: the review recorder accepts what `cairn review-panel` writes, instead of refusing a round with a gateway seat or a Muse seat that is out of quota (CAI-6656, agent-config #695 merged, b0d1d4b)
- [x] 10.60 Cairn's Codex review seat goes through the account pool when the machine has that route, instead of only the machine's own Codex login (CAI-6654, #528 merged, 240d0a695)
  - Judgment. One approach round covers this and 10.61. The old launcher on the Macs stays until this is done.
- [x] 10.61 Cairn's Claude review seats (Sonnet and conventions) go through the account pool when the machine has that route, instead of only the machine's own Claude login (CAI-6658, #387 merged, 5e56860b9)
  - Judgment. On Dec 22 both seats failed on the M5, very likely because that login had reached its 5-hour limit.
- [x] 10.62 A Claude review seat that hits its account's limit says so, instead of "CLI seat reported a failure" (CAI-6659, #397 merged, ed82d0e46)
- [x] 10.63 SPIKE (no PR): which accounts the review judge used for the rounds of work repositories, and what each request contained (CAI-6661)
- [x] 10.64 OPS (no PR): the host Mac judges the review rounds of work repositories itself, on the Claude login approved for that work (CAI-6662); canceled in Linear, no PR: reviews move from that machine to the shared service
  - Judge rounds of work repositories stay stopped until one judged round of a public repository shows which login is used, and until 10.65 and 10.66 are installed there.
- [x] 10.65 agent-config: a machine can be set to never use the paid Google judge, so a missing or broken judge setup refuses instead of sending findings to Google (CAI-6666, agent-config #698 merged, cbdcf37)
- [x] 10.66 The subscription judge judges only on the Claude account its setting names, and the stored run says which account judged (CAI-6667, #508 merged, dc4f0672c)
  - Judgment, with an approach round.
- [ ] 10.67 A paid judge round survives a short drop of the machine's connection to the data host, instead of being lost and blocking that round's judge for up to an hour (CAI-6671)
- [x] 10.68 The bot-round sweep reads a repository's review history in pages that fit the reply limit, and names the store's reason when a read fails (CAI-6675, #381 merged, 45e6f0526)
- [x] 10.69 The daily bot-round sweep reads many pull requests per GitHub request, so a two-day window of 435 pull requests finishes within its limits (CAI-6678, #416 merged, a32df529f)
- [x] 10.70 A Cairn review round that stops early says what stopped it, instead of leaving every open seat at "Seat stopped" (CAI-6695, #422 merged, 446ac1e1d)
- [x] 10.71 One review seat's failed network request ends only that seat, instead of stopping the whole Cairn review round (CAI-6708, #441 merged, 503eb0410)
- [x] 10.72 On native Windows, `cairn review-panel` accepts a clean checkout whose files have CRLF line endings, instead of refusing it as not clean (CAI-6759, #579 merged, 983c2b3f1)
  - Until then a clone with `core.autocrlf=false` works.
- [x] 10.73 OPS (no PR): the M1 runs a full nine-seat `cairn review-panel` (CAI-6767)
  - Split from 10.43, which waits for the Windows gateway seat.
- [x] 10.74 agent-config: every recorded review round carries its pull request and its result by the weighted vote (CAI-6303, agent-config #619 merged, 56eb03be6)
  - Takes over agent-config #619, whose result was HOLD whenever a blocker survived, also after a passed vote.
- [x] 10.75 agent-config: after a passed review round no further round starts on that pull request (CAI-6770, agent-config #719 merged, d9ab05845)
  - The operator's rule: fix what the round found, then merge. The round gate reads the result from the review store. The operator can still order a round.
- [x] 10.76 A Cairn review round starts its 20 minutes when it gets its slot, instead of losing them while it waits for one (CAI-6774, #535 merged, 6376846d4)
- [x] 10.77 Up to a set number of review panels run at once on a machine, whatever seats each has, and the judge needs no panel slot (CAI-6777, #563 merged, 4706b700f)
  - Judgment; the approach round is done and its requirements are on the ticket. Mac and Windows together. The first try on the M5 (Dec 25) stopped at its swap limit with one panel and left the machine blocked; that is 10.111.
- [x] 10.78 On native Windows, Cairn's review seats go through the account pool when the setting is on (CAI-6775, #530 merged, 5d7d36697)
- [x] 10.79 OPS (no PR): member-b runs a full `cairn review-panel` (CAI-6778)
- [x] 10.80 The unused code for a Codex review seat on another machine is removed (CAI-6779, #589 merged, a69115f2e)
- [x] 10.81 A review query whose answer is too large says so, instead of reporting a lost connection (CAI-6780, #594 merged, 786db8747)
- [x] 10.82 On native Windows the Codex review seat goes through the account pool when the setting is on (CAI-6786, #536 merged, 0e509bf84)
- [x] 10.83 A review round whose patch does not fit a seat's prompt is refused before any seat starts (CAI-6791, #643 merged, 75927ef47)
- [x] 10.84 SPIKE (no PR): Neon reviews a pull request through the real Antigravity program, on a Google account of its own (CAI-6813)
- [x] 10.85 agent-config: a review round passes when most seats that answered say SHIP and no finding is critical, even when the weights say HOLD (CAI-5001, trig-point/agent-config#734 merged, 6a4ac79e4)
  - The operator's rule: 2 to 1 with only P1 or P2 findings means fix them and merge. A critical finding still goes to the operator.
- [x] 10.86 agent-config: the review launcher accepts a clean Windows checkout whose files have CRLF line endings (CAI-6823, trig-point/agent-config#726 merged, 220d74f88)
- [x] 10.87 The review panel has a second Codex seat on Terra, on the subscription, recorded apart from Sol (CAI-6826, #622 merged, 75b2fb1b1)
  - On Dec 26, 2026 the operator ended the Terra trial: the review launcher leaves Terra out of every panel, though Cairn's `profile.ts` still lists it as a seat without a vote.
- [x] 10.88 agent-config: the review launcher starts Terra in the fast and normal panels, and the vote counts Sol and Terra as one family (CAI-6828, trig-point/agent-config#742 merged, 4a47cc409)
- [x] 10.89 The normal panel can include a Neon seat through the real Antigravity program, for trig-point repositories only (CAI-6827, #629 merged, 8e7d2dd55)
  - Its first 20 reviews are recorded without a vote. Then the operator decides about the vote.
- [x] 10.90 What is still left of the Codex seat on another machine is removed from the seat launcher (CAI-6830, #683 merged, 77b25375d)
  - After 10.80, 10.87 and 10.89.
- [x] 10.91 agent-config: the review launcher says why it could not read the last round (CAI-6833, trig-point/agent-config#728 merged, 5b5e960b5)
- [x] 10.92 A review on a machine without review admission says that it is not set up and names the command (CAI-6847, #656 merged, 3dc7da2fd)
- [x] 10.93 `cairn review-request` waits for its turn when another review request runs on the machine, instead of failing at once with "busy" (CAI-6850, #667 merged, 213ca47bc)
- [x] 10.94 agent-config: the normal panel starts the Neon seat where its sign-in is set up, and the vote leaves it out (CAI-6853, trig-point/agent-config#747 merged, 23751b3fe)
  - The first real review with the seat follows the M5's switch to Cairn's own panel route in 3.2.
- [ ] 10.95 The test "a round that waited longer than its seats' limit still gives them their full time" does not fail now and then (CAI-6865)
- [x] 10.96 A subscription judge's claim names its judge, and the review store records and recovers a round under the judge that claimed it (CAI-6870, #681 merged, 1561e7232)
- [x] 10.97 agent-config: the judge helper and the model registry know the Codex review judge (CAI-6871, trig-point/agent-config#748 merged, 310bf88f0)
  - Before the Codex judge of 10.29 is turned on anywhere.
- [x] 10.98 The seat launcher's tests stay well under their time limit on the macOS job (CAI-6872, #685 merged, bf8e10251)
- [x] 10.99 OPS (no PR): the Codex judge scores a real review round (CAI-6890, done Dec 25; the setting stays off)
  - On the M5: restarting the M1's connector needs an administrator password.
  - After 10.29 and 10.97. The director sees the switch before it is made.
- [x] 10.100 agent-config: a full review builds its search index only when the disk has room, and the index no longer makes the checkout count as changed (CAI-6896, agent-config #755 merged, a6fb811cf)
- [x] 10.101 agent-config: the search index of a review checkout stays at a size that fits a review, and goes away with the checkout (CAI-6899, agent-config #762 merged, bc60eb49)
- [x] 10.102 The Claude review judge can run on the gateway's shared accounts, not only on the machine's own login (CAI-6901, #734 merged, 416765013)
- [x] 10.103 The review judge's setting also names the Claude organization, and the judge refuses another one (CAI-6909, #737 merged, ef901dc8c)
- [x] 10.104 The review judge and the Claude review seats work on a Team account, where Claude Code always loads its own guard plugin (CAI-6910, #736 merged, e229d84b)
- [x] 10.105 agent-config: the review launcher removes run folders older than 14 days, so the round gate stops timing out on the pile (CAI-6936, agent-config #761 merged, 92ee6b8c)
- [ ] 10.106 A review round that was judged on a named account is never judged again on another one (CAI-6937)
- [x] 10.107 On Windows, a broken-off review round frees the machine's review place once all its programs are gone, without a restart (CAI-6939, #781 merged, a3f177dd)
- [x] 10.108 A Windows review seat whose exit could not be verified says why, in the seat's reason and on stderr (CAI-6945, #764 merged, 145800c5)
- [x] 10.109 agent-config: the review launcher starts the gateway reviewers on native Windows (CAI-6974, agent-config #772 merged, 229c65aa)
- [x] 10.110 On native Windows a full review round starts all nine reviewers, instead of losing the Codex and Claude ones to a 5-second version check (CAI-6988, #831 merged, b6915b3b)
- [x] 10.111 A review's place on a machine never outlives the review: one rule on Windows, macOS and Linux, without a restart (CAI-7015, #889 merged, 261cb062)
  - Judgment, with an approach round first. It replaces the separate rules of 10.16, 10.46 and 10.107, and deletes more code than it adds.
- [ ] 10.112 The Windows test that hands a gateway seat its key passes on a slow runner, where the boot check can run out of time (CAI-6960)
- [x] 10.113 Approach reviews run on native Windows through Cairn, instead of being refused, and are stored with their ticket (CAI-7026, #926 merged, 7faafdec)
  - The ticket closes with one real approach round on the Windows host and one on member-b, after the next fleet update.
- [x] 10.114 On native Windows, one reviewer's helper that ends without proof costs that reviewer, not the whole review, and a clean end is no longer read as a failed start (CAI-7043, #941 merged, 7b3a264a)
  - Judgment, with an approach round first. The proof on member-b: a helper killed on purpose in the middle of a full review, and the other reviewers finish.
- [x] 10.115 The review panel keeps answering while its reviewers search the repository, instead of standing still until their searches are done (CAI-7044, #932 merged, a208a728)
- [x] 10.116 Two full reviews at the same time no longer lose a reviewer: Cairn's yo adapter and its relay take the requests of five machines (CAI-7047, #940 merged, 900d8613)
- [x] 10.117 The test for a review stopped by its time budget fails in seconds with the reviewer's reason, instead of hanging until the 150-second file limit (CAI-7048, #939 merged, a1d200e9)
- [ ] 10.118 Approach reviews use the gateway's shared Claude and Codex accounts when the machine's setting is on, as pull request reviews do (CAI-7078)
- [ ] 10.119 The Neon review seat reviews a checkout of every repository (CAI-7328)
- [ ] 10.120 The Gemini seat of an approach round answers again, through the machine's Gemini gateway (CAI-7188)
- [x] 10.121 The review service calculates a change's facts at its exact commit and the small score from them (CAI-2875, #1132 merged, 01ea04c258)
- [x] 10.122 A list of dangerous places and fixed rules turn the score into none, quick or full (CAI-2874)
- [ ] 10.123 The host answers how much review a commit needs and records the answer with each review round (CAI-5069)
- [ ] 10.124 The daily review report shows how the risk levels would have done against the panels that really ran (CAI-5070)
- [ ] 10.125 The risk level picks the panel, behind a switch that is off (CAI-5288)

The operator's rule (Dec 23, 2026): the review service runs on every fleet machine. The order is 10.76, 10.77, 10.78, 7.5 with 10.72 and 10.86, 10.50, 10.43, 10.111, 10.113 to 10.116, 10.79, 3.2 and 10.118. The daily report (5.5, then 5.8 to 5.10, then 5.3) starts after 10.74 and 10.75 and runs beside this order, and so do 10.85, 10.87 to 10.89 and 10.94.

Task 10.1 waits on the review switch (2.2), which blocks it in Linear (CAI-4181 blocks CAI-6191). Blockers outside this keel: CAI-4171 blocks 10.1, and so do CAI-6190 and CAI-6182, both Done (CAI-6182 is in Web V1 fast follows). Task 10.4 (CAI-6211) is a container with no PR of its own; its children 10.5 to 10.7 are each one PR or OPS item, and 10.6 waits on 10.5 and 10.7 on 10.6 as their Linear blocks relations say. Task 10.3 (CAI-6221) blocks CAI-5066 in Linear, so 7.5 now waits on 10.3. Task 10.12 waits on 10.6 (CAI-6227 blocks CAI-6245 in Linear). Task 10.18 waits on 10.24 (CAI-6559 blocks CAI-6479 in Linear). Tasks 10.26 to 10.32 move the review judge from Gemini to the Claude and Codex subscriptions (operator decision, Dec 22, 2026). 10.32 waits on 10.26, 10.28 waits on 10.26, 10.27, 10.31, 10.32 and 10.66, 10.29 on 10.28, and 10.30 on 10.29. 10.30 also needs the Codex usage numbers (CAI-4333, in Web V1 fast follows).

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    {"task": "1.1", "ticket": "CAI-4174", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "1.2", "ticket": "CAI-4175", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "1.3", "ticket": "CAI-4176", "noPr": null, "dependsOn": ["1.2"], "complexity": "standard", "gate": "none"},
    {"task": "1.7", "ticket": "CAI-4208", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "1.4", "ticket": "CAI-5724", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "1.8", "ticket": "CAI-5725", "noPr": null, "dependsOn": ["1.4", "1.9"], "complexity": "mechanical", "gate": "none"},
    {"task": "1.9", "ticket": "CAI-5849", "noPr": null, "dependsOn": ["6.4"], "complexity": "standard", "gate": "none"},
    {"task": "1.5", "ticket": "CAI-4178", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "1.6", "ticket": "CAI-4179", "noPr": null, "dependsOn": ["1.3", "1.5"], "complexity": "standard", "gate": "none"},
    {"task": "2.1", "ticket": "CAI-4295", "noPr": null, "dependsOn": ["1.3", "10.44", "10.45"], "waitsFor": "The number of panels that was proven with real reviews turns out wrong on a machine.", "complexity": "judgment", "gate": "none"},
    {"task": "2.3", "ticket": "CAI-4209", "noPr": null, "dependsOn": ["2.1"], "complexity": "judgment", "gate": "none"},
    {"task": "2.2", "ticket": "CAI-4181", "noPr": null, "dependsOn": ["1.6", "2.3", "5.7", "6.14", "6.3"], "complexity": "judgment", "gate": "none"},
    {"task": "3.1", "ticket": "CAI-4182", "noPr": null, "dependsOn": ["2.1"], "complexity": "judgment", "gate": "none"},
    {"task": "3.3", "ticket": "CAI-4210", "noPr": null, "dependsOn": ["2.1"], "complexity": "judgment", "gate": "none"},
    {"task": "3.2", "ticket": "CAI-4183", "noPr": "OPS", "dependsOn": ["2.2", "10.77", "10.79", "10.111", "10.116"], "complexity": "judgment", "gate": "none"},
    {"task": "4.1", "ticket": "CAI-5056", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "mutation"},
    {"task": "4.2", "ticket": "CAI-5063", "noPr": "OPS", "dependsOn": ["4.1"], "complexity": "judgment", "gate": "none"},
    {"task": "4.3", "ticket": "CAI-5064", "noPr": "OPS", "dependsOn": ["4.1"], "complexity": "standard", "gate": "none"},
    {"task": "4.4", "ticket": "CAI-5598", "noPr": null, "dependsOn": ["10.1"], "complexity": null, "gate": "none"},
    {"task": "4.6", "ticket": "CAI-5564", "noPr": null, "dependsOn": ["4.11"], "complexity": "standard", "gate": "none"},
    {"task": "4.7", "ticket": "CAI-5583", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "4.8", "ticket": "CAI-5587", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "4.9", "ticket": "CAI-5754", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "4.10", "ticket": "CAI-5762", "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "4.11", "ticket": "CAI-5784", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "5.1", "ticket": "CAI-5391", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none"},
    {"task": "5.7", "ticket": "CAI-5726", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "5.2", "ticket": "CAI-5381", "noPr": null, "dependsOn": ["2.2"], "complexity": null, "gate": "none"},
    {"task": "5.3", "ticket": "CAI-5382", "noPr": "OPS", "dependsOn": ["2.2", "5.8"], "complexity": null, "gate": "none"},
    {"task": "5.4", "ticket": "CAI-5599", "noPr": null, "dependsOn": ["2.2"], "complexity": null, "gate": "none"},
    {"task": "5.5", "ticket": "CAI-5389", "noPr": null, "dependsOn": ["2.2", "10.74", "10.75"], "complexity": "judgment", "gate": "none"},
    {"task": "5.8", "ticket": "CAI-5265", "noPr": null, "dependsOn": ["5.5"], "complexity": "judgment", "gate": "none"},
    {"task": "5.9", "ticket": "CAI-6784", "noPr": null, "dependsOn": ["5.5"], "complexity": "standard", "gate": "none"},
    {"task": "5.10", "ticket": "CAI-6801", "noPr": null, "dependsOn": ["5.5"], "complexity": "standard", "gate": "none"},
    {"task": "5.6", "ticket": "CAI-5384", "noPr": null, "dependsOn": ["2.2", "5.2"], "complexity": null, "gate": "none"},
    {"task": "6.1", "ticket": "CAI-5615", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none"},
    {"task": "6.2", "ticket": "CAI-5616", "noPr": null, "dependsOn": ["6.1"], "complexity": null, "gate": "none"},
    {"task": "6.3", "ticket": "CAI-4785", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "6.4", "ticket": "CAI-5617", "noPr": null, "dependsOn": ["6.1", "6.3"], "complexity": null, "gate": "none"},
    {"task": "6.5", "ticket": "CAI-5618", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none"},
    {"task": "6.6", "ticket": "CAI-5548", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none"},
    {"task": "6.7", "ticket": "CAI-5532", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none"},
    {"task": "6.8", "ticket": "CAI-5561", "noPr": null, "dependsOn": ["6.24", "6.25"], "complexity": null, "gate": "none"},
    {"task": "6.9", "ticket": "CAI-5602", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none"},
    {"task": "6.10", "ticket": "CAI-5721", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "6.11", "ticket": "CAI-5728", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "6.12", "ticket": "CAI-5742", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "6.13", "ticket": "CAI-5743", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "6.14", "ticket": "CAI-5744", "noPr": null, "dependsOn": ["6.1"], "complexity": "standard", "gate": "none"},
    {"task": "6.15", "ticket": "CAI-5746", "noPr": null, "dependsOn": ["6.1"], "complexity": "standard", "gate": "none"},
    {"task": "6.16", "ticket": "CAI-5661", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "6.18", "ticket": "CAI-5760", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "6.19", "ticket": "CAI-5772", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "6.20", "ticket": "CAI-5778", "noPr": null, "dependsOn": [], "waitsFor": "A crew next reviews a checkout that has no remote.", "complexity": "standard", "gate": "none"},
    {"task": "6.21", "ticket": "CAI-5781", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "6.22", "ticket": "CAI-5809", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null},
    {"task": "6.23", "ticket": "CAI-5811", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null},
    {"task": "6.24", "ticket": "CAI-5822", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null},
    {"task": "6.25", "ticket": "CAI-5824", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null},
    {"task": "7.1", "ticket": "CAI-5498", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none"},
    {"task": "7.3", "ticket": "CAI-5062", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "mutation"},
    {"task": "7.4", "ticket": "CAI-5065", "noPr": "OPS", "dependsOn": ["4.1", "7.3"], "complexity": "judgment", "gate": "none"},
    {"task": "7.5", "ticket": "CAI-5066", "noPr": "OPS", "dependsOn": ["10.3", "4.1", "7.3", "10.72", "10.78", "10.86"], "complexity": "judgment", "gate": "none"},
    {"task": "7.6", "ticket": "CAI-5345", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none"},
    {"task": "7.7", "ticket": "CAI-5552", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none"},
    {"task": "7.8", "ticket": "CAI-5473", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none"},
    {"task": "7.9", "ticket": "CAI-5713", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "7.10", "ticket": "CAI-5770", "noPr": null, "dependsOn": ["7.1"], "complexity": "standard", "gate": "none"},
    {"task": "7.12", "ticket": "CAI-5785", "noPr": null, "dependsOn": ["7.9"], "complexity": "standard", "gate": "none"},
    {"task": "7.13", "ticket": "CAI-5786", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "7.14", "ticket": "CAI-5790", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "7.15", "ticket": "CAI-5806", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null},
    {"task": "7.16", "ticket": "CAI-5807", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null},
    {"task": "7.17", "ticket": "CAI-5813", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null},
    {"task": "7.18", "ticket": "CAI-5814", "noPr": null, "dependsOn": ["2.2"], "complexity": "standard", "gate": null},
    {"task": "8.1", "ticket": "CAI-5313", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "8.2", "ticket": "CAI-5520", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none"},
    {"task": "8.3", "ticket": "CAI-5601", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none"},
    {"task": "8.4", "ticket": "CAI-5819", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null},
    {"task": "9.1", "ticket": "CAI-5887", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "9.2", "ticket": "CAI-5932", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "9.3", "ticket": "CAI-5933", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "9.4", "ticket": "CAI-6053", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "9.5", "ticket": "CAI-6108", "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "9.6", "ticket": "CAI-6171", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.1", "ticket": "CAI-6191", "noPr": null, "dependsOn": ["2.2"], "complexity": "judgment", "gate": "none"},
    {"task": "10.2", "ticket": "CAI-6199", "noPr": null, "dependsOn": ["10.38"], "complexity": "judgment", "gate": "none"},
    {"task": "10.3", "ticket": "CAI-6221", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.4", "ticket": "CAI-6211", "noPr": null, "dependsOn": ["10.5", "10.6", "10.7"], "complexity": "judgment", "gate": "none"},
    {"task": "10.5", "ticket": "CAI-6226", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "10.6", "ticket": "CAI-6227", "noPr": null, "dependsOn": ["10.5"], "complexity": "judgment", "gate": "none"},
    {"task": "10.7", "ticket": "CAI-6228", "noPr": "OPS", "dependsOn": ["10.6"], "complexity": "judgment", "gate": "none"},
    {"task": "10.8", "ticket": "CAI-6223", "noPr": null, "dependsOn": [], "waitsFor": "A Linux machine runs paid judges.", "complexity": "judgment", "gate": "none"},
    {"task": "10.9", "ticket": "CAI-6224", "noPr": null, "dependsOn": ["2.2"], "complexity": "judgment", "gate": "none"},
    {"task": "10.10", "ticket": "CAI-6225", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "10.11", "ticket": "CAI-6239", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.12", "ticket": "CAI-6245", "noPr": null, "dependsOn": ["10.6"], "complexity": "judgment", "gate": "none"},
    {"task": "10.13", "ticket": "CAI-6246", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.14", "ticket": "CAI-6247", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.15", "ticket": "CAI-6325", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.16", "ticket": "CAI-6442", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "10.17", "ticket": "CAI-6478", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.18", "ticket": "CAI-6479", "noPr": null, "dependsOn": ["10.24"], "complexity": "standard", "gate": "none"},
    {"task": "10.19", "ticket": "CAI-6487", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.20", "ticket": "CAI-6488", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.21", "ticket": "CAI-6501", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.22", "ticket": "CAI-6502", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.23", "ticket": "CAI-6518", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.24", "ticket": "CAI-6559", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "10.25", "ticket": "CAI-6562", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.26", "ticket": "CAI-4682", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "10.27", "ticket": "CAI-6578", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.28", "ticket": "CAI-6579", "noPr": "OPS", "dependsOn": ["10.26", "10.27", "10.31", "10.32", "10.66"], "complexity": "judgment", "gate": "none"},
    {"task": "10.29", "ticket": "CAI-6575", "noPr": null, "dependsOn": ["10.96", "10.97"], "complexity": "judgment", "gate": "none"},
    {"task": "10.30", "ticket": "CAI-6576", "noPr": null, "dependsOn": ["10.29", "10.102"], "complexity": "judgment", "gate": "none"},
    {"task": "10.31", "ticket": "CAI-5305", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "10.32", "ticket": "CAI-6585", "noPr": null, "dependsOn": ["10.26"], "complexity": "judgment", "gate": "none"},
    {"task": "10.33", "ticket": "CAI-6584", "noPr": null, "dependsOn": [], "complexity": "mechanical", "gate": "none"},
    {"task": "10.34", "ticket": "CAI-6590", "noPr": null, "dependsOn": [], "complexity": "mechanical", "gate": "none"},
    {"task": "10.35", "ticket": "CAI-6589", "noPr": null, "dependsOn": ["10.10"], "waitsFor": "A calibration step stays stopped because of an unrelated process.", "complexity": "standard", "gate": "none"},
    {"task": "10.36", "ticket": "CAI-6593", "noPr": null, "dependsOn": [], "complexity": "mechanical", "gate": "none"},
    {"task": "10.37", "ticket": "CAI-6604", "noPr": null, "dependsOn": [], "complexity": "mechanical", "gate": "none"},
    {"task": "10.38", "ticket": "CAI-6606", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "10.39", "ticket": "CAI-6615", "noPr": null, "dependsOn": [], "waitsFor": "An agent reviews a pull request that the operator did not tell it to review.", "complexity": "judgment", "gate": "none"},
    {"task": "10.40", "ticket": "CAI-6621", "noPr": null, "dependsOn": [], "waitsFor": "An agent reviews a pull request that the operator did not tell it to review.", "complexity": "standard", "gate": "none"},
    {"task": "10.41", "ticket": "CAI-3073", "noPr": null, "dependsOn": ["10.56", "10.59", "10.61"], "complexity": "judgment", "gate": "none"},
    {"task": "10.42", "ticket": "CAI-3074", "noPr": "OPS", "dependsOn": ["10.41", "10.50", "10.43"], "complexity": "standard", "gate": "none"},
    {"task": "10.43", "ticket": "CAI-4366", "noPr": "OPS", "dependsOn": ["10.2", "10.38", "10.41", "10.50", "10.109", "10.110"], "complexity": "standard", "gate": "none"},
    {"task": "10.44", "ticket": "CAI-4385", "noPr": "OPS", "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "10.45", "ticket": "CAI-4386", "noPr": null, "dependsOn": ["10.44", "10.43", "10.77"], "waitsFor": "The number of panels that was proven with real reviews turns out wrong on a machine.", "complexity": "judgment", "gate": "none"},
    {"task": "10.46", "ticket": "CAI-4777", "noPr": null, "dependsOn": ["10.77"], "complexity": "standard", "gate": "none"},
    {"task": "10.47", "ticket": "CAI-4854", "noPr": null, "dependsOn": ["10.41"], "waitsFor": "A Cairn review seat with a finished answer ends only at its 20-minute silence limit.", "complexity": "standard", "gate": "none"},
    {"task": "10.48", "ticket": "CAI-4987", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.49", "ticket": "CAI-6184", "noPr": null, "dependsOn": ["10.50"], "complexity": "judgment", "gate": "none"},
    {"task": "10.50", "ticket": "CAI-6220", "noPr": null, "dependsOn": ["10.41", "10.78"], "complexity": "judgment", "gate": "none"},
    {"task": "10.51", "ticket": "CAI-2718", "noPr": null, "dependsOn": ["10.41", "10.42"], "complexity": "judgment", "gate": "none"},
    {"task": "10.52", "ticket": "CAI-6010", "noPr": null, "dependsOn": ["10.41"], "complexity": "standard", "gate": "none"},
    {"task": "10.53", "ticket": "CAI-6632", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.54", "ticket": "CAI-6634", "noPr": null, "dependsOn": [], "complexity": "mechanical", "gate": "none"},
    {"task": "10.55", "ticket": "CAI-6635", "noPr": null, "dependsOn": [], "complexity": "mechanical", "gate": "none"},
    {"task": "10.56", "ticket": "CAI-6645", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.57", "ticket": "CAI-6646", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.58", "ticket": "CAI-6647", "noPr": null, "dependsOn": ["10.41"], "complexity": "standard", "gate": "none"},
    {"task": "10.59", "ticket": "CAI-6656", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.60", "ticket": "CAI-6654", "noPr": null, "dependsOn": ["10.41"], "complexity": "judgment", "gate": "none"},
    {"task": "10.61", "ticket": "CAI-6658", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "10.62", "ticket": "CAI-6659", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.63", "ticket": "CAI-6661", "noPr": "SPIKE", "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.64", "ticket": "CAI-6662", "noPr": "OPS", "dependsOn": ["10.65", "10.66", "10.104"], "complexity": "standard", "gate": "none"},
    {"task": "10.65", "ticket": "CAI-6666", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.66", "ticket": "CAI-6667", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "10.67", "ticket": "CAI-6671", "noPr": null, "dependsOn": [], "waitsFor": "Judge rounds are lost to a short connection drop on three days of one week, or a merge waits for one.", "complexity": "judgment", "gate": "none"},
    {"task": "10.68", "ticket": "CAI-6675", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.69", "ticket": "CAI-6678", "noPr": null, "dependsOn": ["10.68"], "complexity": "standard", "gate": "none"},
    {"task": "10.70", "ticket": "CAI-6695", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.71", "ticket": "CAI-6708", "noPr": null, "dependsOn": ["10.70"], "complexity": "standard", "gate": "none"},
    {"task": "10.72", "ticket": "CAI-6759", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.73", "ticket": "CAI-6767", "noPr": "OPS", "dependsOn": ["10.41"], "complexity": "standard", "gate": "none"},
    {"task": "10.74", "ticket": "CAI-6303", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.75", "ticket": "CAI-6770", "noPr": null, "dependsOn": ["10.74"], "complexity": "standard", "gate": "none"},
    {"task": "10.76", "ticket": "CAI-6774", "noPr": null, "dependsOn": ["10.60"], "complexity": "standard", "gate": "none"},
    {"task": "10.77", "ticket": "CAI-6777", "noPr": null, "dependsOn": ["10.76"], "complexity": "judgment", "gate": "none"},
    {"task": "10.78", "ticket": "CAI-6775", "noPr": null, "dependsOn": ["10.60"], "complexity": "standard", "gate": "none"},
    {"task": "10.79", "ticket": "CAI-6778", "noPr": "OPS", "dependsOn": ["7.5", "10.43", "10.114", "10.115"], "complexity": "standard", "gate": "none"},
    {"task": "10.80", "ticket": "CAI-6779", "noPr": null, "dependsOn": ["10.60"], "complexity": "standard", "gate": "none"},
    {"task": "10.81", "ticket": "CAI-6780", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.82", "ticket": "CAI-6786", "noPr": null, "dependsOn": ["10.60", "10.78"], "complexity": "standard", "gate": "none"},
    {"task": "10.83", "ticket": "CAI-6791", "noPr": null, "dependsOn": [], "waitsFor": "A second review round is lost because its patch did not fit a seat's prompt.", "complexity": "standard", "gate": "none"},
    {"task": "10.84", "ticket": "CAI-6813", "noPr": "SPIKE", "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.85", "ticket": "CAI-5001", "noPr": null, "dependsOn": ["10.75"], "complexity": "judgment", "gate": "none"},
    {"task": "10.86", "ticket": "CAI-6823", "noPr": null, "dependsOn": ["10.72"], "complexity": "standard", "gate": "none"},
    {"task": "10.87", "ticket": "CAI-6826", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.88", "ticket": "CAI-6828", "noPr": null, "dependsOn": ["10.87"], "complexity": "standard", "gate": "none"},
    {"task": "10.89", "ticket": "CAI-6827", "noPr": null, "dependsOn": ["10.84"], "complexity": "standard", "gate": "none"},
    {"task": "10.90", "ticket": "CAI-6830", "noPr": null, "dependsOn": ["10.80", "10.87", "10.89"], "complexity": "standard", "gate": "none"},
    {"task": "10.91", "ticket": "CAI-6833", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.92", "ticket": "CAI-6847", "noPr": null, "dependsOn": ["10.46"], "complexity": "standard", "gate": "none"},
    {"task": "10.93", "ticket": "CAI-6850", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.94", "ticket": "CAI-6853", "noPr": null, "dependsOn": ["10.88", "10.89"], "complexity": "standard", "gate": "none"},
    {"task": "10.95", "ticket": "CAI-6865", "noPr": null, "dependsOn": [], "waitsFor": "A second failure of this test in CI.", "complexity": "standard", "gate": "none"},
    {"task": "10.96", "ticket": "CAI-6870", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "10.97", "ticket": "CAI-6871", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.98", "ticket": "CAI-6872", "noPr": null, "dependsOn": ["10.89"], "complexity": "standard", "gate": "none"},
    {"task": "10.99", "ticket": "CAI-6890", "noPr": "OPS", "dependsOn": ["10.29", "10.97"], "complexity": "judgment", "gate": "none"},
    {"task": "10.100", "ticket": "CAI-6896", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.101", "ticket": "CAI-6899", "noPr": null, "dependsOn": ["10.100"], "complexity": "standard", "gate": "none"},
    {"task": "10.102", "ticket": "CAI-6901", "noPr": null, "dependsOn": ["10.29"], "complexity": "judgment", "gate": "none"},
    {"task": "10.103", "ticket": "CAI-6909", "noPr": null, "dependsOn": ["10.66"], "complexity": "standard", "gate": "none"},
    {"task": "10.104", "ticket": "CAI-6910", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.105", "ticket": "CAI-6936", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.106", "ticket": "CAI-6937", "noPr": null, "dependsOn": [], "waitsFor": "A second machine with a judge setting holds a checkout of a repository whose findings may go to one account only.", "complexity": "standard", "gate": "none"},
    {"task": "10.107", "ticket": "CAI-6939", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "10.108", "ticket": "CAI-6945", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.109", "ticket": "CAI-6974", "noPr": null, "dependsOn": ["10.50"], "complexity": "standard", "gate": "none"},
    {"task": "10.110", "ticket": "CAI-6988", "noPr": null, "dependsOn": ["10.50"], "complexity": "standard", "gate": "none"},
    {"task": "10.111", "ticket": "CAI-7015", "noPr": null, "dependsOn": ["10.77", "10.107"], "complexity": "judgment", "gate": "none"},
    {"task": "10.112", "ticket": "CAI-6960", "noPr": null, "dependsOn": [], "waitsFor": "A second failure of this test in CI.", "complexity": "standard", "gate": "none"},
    {"task": "10.113", "ticket": "CAI-7026", "noPr": null, "dependsOn": ["10.111"], "complexity": "standard", "gate": "none"},
    {"task": "10.114", "ticket": "CAI-7043", "noPr": null, "dependsOn": ["10.108", "10.111"], "complexity": "judgment", "gate": "none"},
    {"task": "10.115", "ticket": "CAI-7044", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.116", "ticket": "CAI-7047", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.117", "ticket": "CAI-7048", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.118", "ticket": "CAI-7078", "noPr": null, "dependsOn": ["10.113"], "complexity": "standard", "gate": "none"},
    {"task": "10.119", "ticket": "CAI-7328", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.120", "ticket": "CAI-7188", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "10.121", "ticket": "CAI-2875", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "10.122", "ticket": "CAI-2874", "noPr": null, "dependsOn": ["10.121"], "complexity": "judgment", "gate": "none"},
    {"task": "10.123", "ticket": "CAI-5069", "noPr": null, "dependsOn": ["10.122"], "complexity": "judgment", "gate": "none"},
    {"task": "10.124", "ticket": "CAI-5070", "noPr": null, "dependsOn": ["10.123"], "complexity": "standard", "gate": "none"},
    {"task": "10.125", "ticket": "CAI-5288", "noPr": null, "dependsOn": ["10.124"], "complexity": "judgment", "gate": "none"}
  ]
}
```
