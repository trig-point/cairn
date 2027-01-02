## 1. The review service runs in Cairn

- [x] 1.1 Port the review store and prove schema and live MCP read parity against a protected snapshot of the deployed store (CAI-4174)
- [x] 1.2 Port or reuse the review-only critic harness and seat execution dependencies with existing provider routes and unavailable-seat behavior (CAI-4175)
- [x] 1.3 Package the review panel CLI in Cairn with compatible run state and result artifacts (CAI-4176)
- [x] 1.7 Define the typed review data-host config and authenticated transport contract (CAI-4208)
- [x] 1.4 Move every caller of the old cairn-aidb review tools in agent-config to Cairn's own review operations (the operator canceled forwarding the old tools, Dec 9)
- [x] 1.5 Port the review-facing readiness packet and record interface used by ship-runner, preserving the existing contract (CAI-4178)
- [x] 1.8 Remove the old review tools from aidb-standalone, removal only, once nothing calls them (CAI-5725, aidb-standalone #1037 merged, 5eab9fcd4)
- [x] 1.9 agent-config: the panel launcher and the Codex sync stop calling cairn-aidb's review_judge_readiness, so the old review tools can be removed (CAI-5849, agent-config #538 merged, c026aa4fb)
- [x] 1.10 agent-config: the panel runner stops calling the old cairn-aidb review tools, so they can be removed (CAI-6502, agent-config #633 merged, b79799e38)
- [x] 1.11 agent-config: recording a panel round no longer loads the old review schema from aidb-standalone (CAI-6590, agent-config #673 merged, 840dc59)

## 2. Every caller uses Cairn's review service

- [x] 2.3 Stage the installed review entry points for drydock and the approach panel (CAI-4209)
- [x] 2.2 Switch review writers during the planned pause (CAI-4181, Done with no PR: every caller has written to the Windows host since Dec 22)

Before task 2.2 switches callers, task 2.3 must verify that every start carries a caller-chosen request ID. A retry with the same ID returns the run already accepted for that ID. A deliberate new start uses a new ID.

## 3. Every machine runs a full review, proven with real ones

- [x] 3.1 Publish authenticated per-node calibration and live panel count for CAI-2492, including activation of verified records (CAI-4182)
- [x] 3.3 Package the cross-platform calibration harness with isolation, overlap evidence and safety cleanup (CAI-4210)
- [x] 3.2 Prove on every machine that reviews that a full review runs through `cairn review-panel`, one at a time, with real, due reviews (CAI-4183)
  - The M5 leaves the old launcher with this task, after 16.6. A number above 1 is tuning and can come after V1, with the proof in `design.md`.

Task 1.7 follows the existing mixed-version rollout rules. The CAI-2492 connector and sidecar contract that task 3.1 waited on has landed.

Done when task 3.2 has a passed run for every machine that reviews, both Windows machines included, with the numbers on the ticket. What counts as passed is in "The number of panels is proven with real reviews" in `design.md`.

Research fan-out is a separate follow-up. Each build ticket outside the approved projects in `scripts/lane-allowlist.json` needs its own entry before dispatch. Source and test growth rules still apply.

The Keel block below is the only record of the order; the planner computes the waves from it. Every dependsOn edge is a real need: the later task cannot be built or cannot work without the earlier one. No edge orders work or sizes a wave.

Mutation testing remains paused until Web V1 ships under the active operator ruling.

## 4. Each machine runs its reviews itself

- [x] 4.1 Add an installed review-share command that runs a round's share of seats at an exact PR head on any fleet machine and streams back a result bundle
- [x] 4.6 Take a remote Codex share's disable list from the installed release's own value, so the two lists cannot drift (CAI-5564, agent-config #576 merged, 0132990c6)
- [x] 4.7 Show a legacy-encoded (non UTF-8) diff to a remote Codex share losslessly, or refuse it visibly
- [x] 4.8 Approve the Codex share's view server only at the release's own node, program and the share's scratch root
- [x] 4.9 Keep a remote share's finished review when main moves during the run but the merge-base and diff are unchanged
- [x] 4.10 OPS (no PR): save the M1's scheduled review repository through its Cairn install, so its agent-config sync fetches the review runtime and succeeds
- [x] 4.11 Export the Codex share's disable list from the critic harness's seat profile, so agent-config can read it from the installed release
- [x] 4.12 The unused code for a Codex review seat on another machine is removed (CAI-6779, #589 merged, a69115f2e)
- [x] 4.13 What is still left of the Codex seat on another machine is removed from the seat launcher (CAI-6830, #683 merged, 77b25375d)
  - After 4.12, 13.13 and 13.15.

A Codex reviewer on another machine was built here (4.1 to 4.11) and then removed again (4.12, 4.13), because each machine can run a whole review.

## 5. Review history, daily report and page

- [x] 5.1 Find what on the host Mac still opens a review store that is not the live one, before the writer switch
- [x] 5.3 OPS (no PR): convert existing review rounds once into the structured repository and PR fields, listing every unsure row for the operator (CAI-5382)
  - Done on Dec 24 by a script: 1,444 rounds got their number, and the 144 without one are listed on the ticket by reason.
- [x] 5.4 Copy review history written to the old file after the switch time into Cairn's store once, with counts and every unplaced row listed (CAI-5599, Done with no PR, copied on Dec 22)
- [x] 5.5 Cairn makes the daily review report from its own store: rounds per pull request, seat votes and how many of their findings were accepted, lost rounds, time, the week before, and at most three proposals (CAI-5389, #570 merged, 0d7d86e13)
- [x] 5.7 Run the daily bot-round sweep against the live store on the M5 through Cairn, and switch off the host Mac's sweep job
- [x] 5.8 The machine that holds the review store makes the daily review report every morning, and a missing report or a day without rounds reaches the director the same morning (CAI-5265, #655 merged, 148ef0bd8)
- [x] 5.9 The director reads the daily review report through an MCP tool (CAI-6784, #591 merged, 1217c9e8a)
- [x] 5.10 The daily review report says what the reviews cost: tokens per pull request, round and seat, beside how often each seat was right (CAI-6801, #586 merged, e80d604bc)
- [x] 5.11 The M1 can record review rounds: cairn review-request there returns a result, instead of "not-configured" for a missing reviewHistory section (CAI-5887, Done with no PR: its premise was met by CAI-5893, cairn #2922 merged, aaae79c90, and CAI-5903, cairn #2945 merged, 92433921a)
- [x] 5.12 Move modelRelay.review.providerNodeId and canonical review store off work-only host Mac (mac) onto a personal fleet host (the M5 or the Windows host) (CAI-6053, Done with no PR: the store moved to the Windows host on Dec 17, and the provider stays on the host Mac by operator ruling, Dec 22)
- [x] 5.13 The daily bot-round sweep installs on a Mac that is not the review data host, so bot review rounds reach the live store again (CAI-6488)
  - cairn #173 merged (2df342cb5); done when the M5 runs the sweep and has caught up from Nov 25.
- [x] 5.14 More than four `cairn review-request` calls at once each get an answer or "busy", instead of some exiting 13 with no reason (CAI-6518, cairn #204 merged, 68101625f)
- [x] 5.15 agent-config: the review recorder accepts what `cairn review-panel` writes, instead of refusing a round with a gateway seat or a Muse seat that is out of quota (CAI-6656, agent-config #695 merged, b0d1d4b)
- [x] 5.16 The bot-round sweep reads a repository's review history in pages that fit the reply limit, and names the store's reason when a read fails (CAI-6675, #381 merged, 45e6f0526)
- [x] 5.17 The daily bot-round sweep reads many pull requests per GitHub request, so a two-day window of 435 pull requests finishes within its limits (CAI-6678, #416 merged, a32df529f)
- [x] 5.18 A review query whose answer is too large says so, instead of reporting a lost connection (CAI-6780, #594 merged, 786db8747)
- [x] 5.19 `cairn review-request` waits for its turn when another review request runs on the machine, instead of failing at once with "busy" (CAI-6850, #667 merged, 213ca47bc)
- [x] 5.20 A stored review run keeps the effort each reviewer was asked for (CAI-7842)

Tasks 5.3 to 5.5 wait on the switch (2.2). Task 5.1 also blocks the switch in Linear (CAI-4181), but the row for 2.2 does not list it.

## 6. Panel runners start and judge rounds through Cairn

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
- [x] 6.15 Decide whether a round launched from the run's own state, in the panel runner (CAI-5746, agent-config #598 merged, fb06ac322) (the restage guard half moved to CAI-6211, 17.1)
- [x] 6.16 Fetch a remote share's PR pins without --hostname, so the lane gh shim lets M1 and member-b Codex shares join rounds started from a lane
- [x] 6.18 Let a judge round called through aidb-call finish, instead of the 20 s client timeout killing the server mid-judge and stranding its claim
- [x] 6.19 Refuse only real panel dispatches in the review round gate, not a command whose quoted text or heredoc names the panel launcher and its flags (its prerequisite, the executed-words tokenizer in agent-config #483, belongs to another project: a Linear blocked-by, not an edge here)
- [x] 6.21 Count a blocking finding toward a HOLD in the weighted review vote only when it names a realistic producer
- [x] 6.22 Allow a review round to retry at the same PR head when the earlier run failed without completing a seat
- [x] 6.23 Name the failed step when a remote Codex review share cannot prepare its diff, and let the M1 share review cairn #2844 and #2853 instead of exiting 2
- [x] 6.24 Create each review round's PR checkout and run its archive read-back in Cairn's review launcher, instead of the panel runner's private template
- [x] 6.25 Have the panel runner get each round's checkout and archive read-back from Cairn's review launcher, instead of its own template (CAI-5824, agent-config #594 merged, 9d08f9faa)
- [x] 6.26 agent-config: the review launcher passes `--leave-out` on to Cairn, instead of ignoring it (CAI-7774, trig-point/agent-config#923 merged, 1a86d8d5)
- [x] 6.27 agent-config: the review launcher says when it couldn't read a checkout's remotes, instead of calling the checkout wrong (CAI-7844)

Tasks 6.2 and 6.4 follow the first runner task (6.1), and 6.4 also needs the subscription judge qualified (6.3). Blockers outside this keel: CAI-5441 and CAI-5395 block 6.3, and CAI-5531 (the launcher's admission fix) is named in the text of 6.4.

## 7. A stuck reviewer ends early and says why

- [x] 7.1 End a review seat that makes no provider call and writes no tool output for 5 minutes, and retry it once
- [x] 7.9 Record each seat's route kind and endpoint in Cairn's review run record, so seats that time out together can be diagnosed
- [x] 7.10 Give a Codex review seat up to 20 minutes once a stalled seat is ended early (depends on: 7.1) (CAI-5770, cairn #3144 merged, 7a3b3926c)
- [x] 7.14 Start the Claude review seat on the M1 through the gateway, and name which gateway setting check failed instead of one catch-all message
- [x] 7.18 Retry a Codex review seat once when its stream resets before it finishes, instead of ending the round 0 of 1 (depends on: 2.2) (CAI-5814, cairn #3156 merged, a258a918a)

Task 7.10 raises the ceiling only after 7.1's idle check ends stalled seats. Task 7.18 waits on the review switch (2.2), which blocks it in Linear (CAI-4181 blocks CAI-5814).

## 8. Lane machines are set up for work

- [x] 8.2 Check in setup on a lane machine that git user.name and user.email resolve and long paths are on, and stop with one line naming the commands when they do not
- [x] 8.3 Keep the Codex composer tests' feed open through the Answer regression, fix the 0.159 fixture notes, and classify a real modal-over-composer capture as not idle
- [x] 8.4 Gate the new Git refusal causes on host support, so a member ahead of its host gets a clean refusal at hello instead of a dropped control leg

## 11. The change itself decides how much review it needs

- [x] 11.1 The review service calculates a change's facts at its exact commit and the small score from them (CAI-2875, #1132 merged, 01ea04c258)
- [x] 11.2 A list of dangerous places and fixed rules turn the score into none, quick or full (CAI-2874)
- [x] 11.3 The host answers how much review a commit needs and records the answer with each review round (CAI-5069, #1275 merged, b8fe4aa4e)
- [x] 11.4 The daily review report shows how the risk levels would have done against the panels that really ran (CAI-5070, #1357 merged, 12e72ec8e)
- [x] 11.5 The risk level picks the panel, behind a switch that is off (CAI-5288)
- [x] 11.6 The risk rules count a picture in the documentation as text (CAI-7714, #1354 merged, 8345dc0c4)
- [x] 11.7 The board reads "no review needed" for a text-only change and goes on to the checks (CAI-7797)
- [x] 11.8 agent-config: the review launcher passes `--panel auto` on to Cairn, and shows "no panel" as its own result (CAI-7795)
- [x] 11.9 SPIKE (no PR): does a small neural net predict which pull requests need a full review better than today's risk score (CAI-7666)
- [ ] 11.10 Property tests and mutation tests of the changed lines run when a change calls for them (CAI-7976)

## 12. One rule decides whether a review passed

- [x] 12.1 agent-config: approach gates check what code does, acceptance runs keep out of live review state, and a review runner reports the votes as cast (CAI-6593, agent-config #675 merged, 286a35c)
- [x] 12.2 Review seats and the judge of `cairn review-panel` stop accepting an old Cairn version as a reason to block (CAI-6634, #319 merged, 16d0dcac2)
- [x] 12.3 agent-config: the review and approach texts stop asking for compatibility with an old Cairn version, and the exception for a missing update message is gone (CAI-6635, agent-config #688 merged, eeac6cd)
- [x] 12.4 agent-config: every recorded review round carries its pull request and its result by the weighted vote (CAI-6303, agent-config #619 merged, 56eb03be6)
  - Takes over agent-config #619, whose result was HOLD whenever a blocker survived, also after a passed vote.
- [x] 12.5 agent-config: after a passed review round no further round starts on that pull request (CAI-6770, agent-config #719 merged, d9ab05845)
  - The operator's rule: fix what the round found, then merge. The round gate reads the result from the review store. The operator can still order a round.
- [x] 12.6 agent-config: a review round passes when most seats that answered say SHIP and no finding is critical, even when the weights say HOLD (CAI-5001, trig-point/agent-config#734 merged, 6a4ac79e4)
  - The operator's rule: 2 to 1 with only P1 or P2 findings means fix them and merge. A critical finding still goes to the operator.
- [x] 12.7 agent-config: the review launcher says why it could not read the last round (CAI-6833, trig-point/agent-config#728 merged, 5b5e960b5)

## 13. A full review has nine working reviewers

- [x] 13.1 agent-config: Codex and Claude review seats find the connector behind Cairn's log writer on macOS and Linux, instead of failing "No reply" on every panel (CAI-6478, agent-config #628 merged, b1a9eab18)
  - Standard. Cairn 1d43a9b2f starts macOS and Linux services through its log writer.
- [x] 13.2 Cairn's Claude review seats return their review on Claude Code 2.1.354, instead of being refused as "CLI tool configuration is unqualified" (CAI-6487, cairn #170 merged, bc27f3246)
- [x] 13.3 `cairn review-panel` pauses Gemini 4 Neon in its default review and approach seats, and refuses an explicit request for it (CAI-6562, cairn #260 merged, 06eb17796)
- [x] 13.4 aidb-standalone: the Qwen review seat's readiness check has room to answer, so a healthy seat isn't marked "Reply token limit reached" (CAI-6584, aidb-standalone #1036 merged, 911a67bf4)
- [x] 13.5 agent-config: the review texts say which seats a full panel really starts on each machine, and which pull requests are not reviewed on Windows (CAI-6604, agent-config #681 merged, fac58d3)
- [x] 13.6 The Muse review seat keeps starting after a Muse update, instead of being missing from every Cairn review panel (CAI-6606, #318 merged, 31cc91356)
  - Judgment. Muse deletes the one build that Cairn accepts at its next update. The first panel with all nine chosen seats waits on this.
- [x] 13.7 agent-config: a Mac with the review gateway starts `cairn review-panel`, so all nine review seats can run there (CAI-3073, agent-config #701 merged, f0c6caa)
  - Judgment, approach approved. It merges after 5.15 and 14.6, and once an install with 15.3 is on the M5.
- [x] 13.8 Cairn's native review seat finishes at the stream's [DONE] instead of waiting for the connection to close (CAI-4854, #615 merged, b892888ff)
- [x] 13.9 agent-config: review and approach seats read the canonical corpus on every machine, instead of a stale or missing local copy (CAI-6010, agent-config #717 merged, 63f944954)
- [x] 13.10 Cairn's Codex review seat starts without helper agents and goals, instead of still offering them although its launcher switches them off (CAI-6632, #340 merged, bf7e868e8)
- [x] 13.11 OPS (no PR): the M1 runs a full nine-seat `cairn review-panel` (CAI-6767)
  - Split from 18.12, which waits for the Windows gateway seat.
- [x] 13.12 SPIKE (no PR): Neon reviews a pull request through the real Antigravity program, on a Google account of its own (CAI-6813)
- [x] 13.13 The review panel has a second Codex seat on Terra, on the subscription, recorded apart from Sol (CAI-6826, #622 merged, 75b2fb1b1)
  - On Dec 26, 2026 the operator ended the Terra trial: the review launcher leaves Terra out of every panel, though Cairn's `profile.ts` still lists it as a seat without a vote.
- [x] 13.14 agent-config: the review launcher starts Terra in the fast and normal panels, and the vote counts Sol and Terra as one family (CAI-6828, trig-point/agent-config#742 merged, 4a47cc409)
- [x] 13.15 The normal panel can include a Neon seat through the real Antigravity program, for trig-point repositories only (CAI-6827, #629 merged, 8e7d2dd55)
  - Its first 20 reviews are recorded without a vote. Then the operator decides about the vote.
- [x] 13.16 agent-config: the normal panel starts the Neon seat where its sign-in is set up, and the vote leaves it out (CAI-6853, trig-point/agent-config#747 merged, 23751b3fe)
  - The first real review with the seat follows the M5's switch to Cairn's own panel route in 3.2.
- [x] 13.17 The Neon review seat reviews a checkout of every repository (CAI-7328)
- [x] 13.18 agent-config: a full review runs without Muse Wonder, with nine reviewers (CAI-7629, agent-config #902 merged, b6787c555)
- [x] 13.19 The GLM reviewer runs on GLM 5.4 instead of 5.3 (CAI-7800)
- [x] 13.20 agent-config: the GLM roles and the lists of the cheap and fast panels name GLM 5.4 (CAI-7801)
- [x] 13.21 Muse reviews pull requests again, on Muse Ember 1.1 at max, as a voting reviewer in the full review (CAI-7918, #1546 merged, b4d573de0)

## 14. Reviewers use the gateways and the shared accounts

- [x] 14.1 OPS (no PR): the review route through the Mac is checked live from the M5 and native jetragon (CAI-3074, done Dec 25)
- [x] 14.2 A host deploy's verification checks the review route from a member, so a broken review gateway is caught at deploy time (CAI-4987, Done with no PR, reported by the jetragon deploy of Dec 3)
- [x] 14.3 Fleet review traffic goes through the review gateway to the Mac's yo (CAI-2718, done Dec 25)
  - Container. Approach reviews from Windows are 20.1.
- [x] 14.4 A gateway review seat says why the gateway refused it, and a model the gateway does not offer is named before the round starts (CAI-6646, #375 merged, 485f132fc)
- [x] 14.5 Cairn's Codex review seat goes through the account pool when the machine has that route, instead of only the machine's own Codex login (CAI-6654, #528 merged, 240d0a695)
  - Judgment. One approach round covers this and 14.6. The old launcher on the Macs stays until this is done.
- [x] 14.6 Cairn's Claude review seats (Sonnet and conventions) go through the account pool when the machine has that route, instead of only the machine's own Claude login (CAI-6658, #387 merged, 5e56860b9)
  - Judgment. On Dec 22 both seats failed on the M5, very likely because that login had reached its 5-hour limit.
- [x] 14.7 A Claude review seat that hits its account's limit says so, instead of "CLI seat reported a failure" (CAI-6659, #397 merged, ed82d0e46)
- [x] 14.8 On native Windows, Cairn's review seats go through the account pool when the setting is on (CAI-6775, #530 merged, 5d7d36697)
- [x] 14.9 On native Windows the Codex review seat goes through the account pool when the setting is on (CAI-6786, #536 merged, 0e509bf84)
- [x] 14.10 Two full reviews at the same time no longer lose a reviewer: Cairn's yo adapter and its relay take the requests of five machines (CAI-7047, #940 merged, 900d8613)

## 15. A review that started gives its result

- [x] 15.1 Cairn's review panel reviews a repository that has committed symlinks, instead of failing every CLI seat with "CLI review checkout or inputs could not be prepared" (CAI-6501, cairn #178 merged, 455742026)
- [x] 15.2 Cairn's review panel reviews a PR whose changed files exceed 128 KiB, by letting its CLI seats read the files with their tools instead of refusing every seat (CAI-6559, cairn #273 merged, 5a9f491bd)
  - Judgment. Seen on jetragon on Dec 22: all three seats of the first real panel were refused for a 78-line PR. 18.11 waits on this.
- [x] 15.3 `cairn review-panel` keeps its finished reviews when origin/main moves during the run, instead of throwing all of them away (CAI-6645, #342 merged, 199fb3a1f)
- [x] 15.4 A Cairn review round that stops early says what stopped it, instead of leaving every open seat at "Seat stopped" (CAI-6695, #422 merged, 446ac1e1d)
- [x] 15.5 One review seat's failed network request ends only that seat, instead of stopping the whole Cairn review round (CAI-6708, #441 merged, 503eb0410)
- [x] 15.6 A review round whose patch does not fit a seat's prompt is refused before any seat starts (CAI-6791, #643 merged, 75927ef47)
- [x] 15.7 A review on a machine without review admission says that it is not set up and names the command (CAI-6847, #656 merged, 3dc7da2fd)
- [x] 15.8 The review panel keeps answering while its reviewers search the repository, instead of standing still until their searches are done (CAI-7044, #932 merged, a208a728)

## 16. A review's place on a machine ends with the review

- [x] 16.1 On a Mac, a finished review seat proves its exit while unrelated background jobs run, instead of losing its review and blocking the machine's judge (CAI-6225, cairn #287 merged, 3a9ac60a0)
- [x] 16.2 A review refused because an ended run still holds the machine says which run holds it and that a restart clears it (CAI-4777, #628 merged, 960a31f65)
  - Waits for 16.4, which changes the same check. The proof there ends a panel by closing its pane; if that leaves the slot taken, this row comes before the M5 moves.
- [x] 16.3 A Cairn review round starts its 20 minutes when it gets its slot, instead of losing them while it waits for one (CAI-6774, #535 merged, 6376846d4)
- [x] 16.4 Up to a set number of review panels run at once on a machine, whatever seats each has, and the judge needs no panel slot (CAI-6777, #563 merged, 4706b700f)
  - Judgment; the approach round is done and its requirements are on the ticket. Mac and Windows together. The first try on the M5 (Dec 25) stopped at its swap limit with one panel and left the machine blocked; that is 16.6.
- [x] 16.5 On Windows, a broken-off review round frees the machine's review place once all its programs are gone, without a restart (CAI-6939, #781 merged, a3f177dd)
- [x] 16.6 A review's place on a machine never outlives the review: one rule on Windows, macOS and Linux, without a restart (CAI-7015, #889 merged, 261cb062)
  - Judgment, with an approach round first. It replaces the separate rules of 16.2 and 16.5, and deletes more code than it adds.

One rule for the place (16.6) replaced the first attempts, 16.2 and 16.5.

## 17. A review cleans up after itself

- [x] 17.1 The panel runner's driver writes one stage lifecycle record, and the restage guard refuses to remove a stage only while that record says the round is live (CAI-6211) (container, closed when 17.2 to 17.4 finished)
- [x] 17.2 One shared process identity check, the stage lifecycle record module, and the restage guard with its mark-ended way out (CAI-6211 PR 1) (CAI-6226, agent-config #606 merged, c43fbae5d)
- [x] 17.3 The panel runner's driver writes the stage lifecycle record at start and every exit, and the judge moves an awaiting-judge record to ended (CAI-6211 PR 2) (CAI-6227, agent-config #609 merged, 2bb20e701)
- [x] 17.4 OPS (no PR): the review Mac's review runners run the restage guard before any stage delete or move (CAI-6228, Done with no PR: OPS receipt on the ticket)
- [x] 17.5 agent-config: a full review builds its search index only when the disk has room, and the index no longer makes the checkout count as changed (CAI-6896, agent-config #755 merged, a6fb811cf)
- [x] 17.6 agent-config: the search index of a review checkout stays at a size that fits a review, and goes away with the checkout (CAI-6899, agent-config #762 merged, bc60eb49)
- [x] 17.7 agent-config: the review launcher removes run folders older than 14 days, so the round gate stops timing out on the pile (CAI-6936, agent-config #761 merged, 92ee6b8c)

Task 17.1 (CAI-6211) is a container with no PR of its own; its children 17.2 to 17.4 are each one PR or OPS item, and 17.3 waits on 17.2 and 17.4 on 17.3 as their Linear blocks relations say.

## 18. Full reviews run on native Windows

- [x] 18.1 Install the review entrypoints and keep the review runtime current in the hourly sync on native Windows members (CAI-5062, agent-config #599 merged, e7a6fc756)
- [x] 18.2 OPS (no PR): member-b runs one whole three-seat review round itself, recorded in the live review store (CAI-5066)
- [x] 18.3 Review a real PR diff with the member-b Codex seat after agent-config #336, and join codex-member-b to rounds as a remote share
- [x] 18.4 Let a Codex review share of a large PR on native Windows review from the pinned patch file, instead of being capped at the inline prompt size
- [x] 18.5 Start the Claude and Muse review seats on native Windows by resolving their .cmd shims (CAI-5786, agent-config #499 merged, 12545b7ce)
- [x] 18.6 Start the routed Claude review seat on native Windows by securing its route folder with the account SID and ACL
- [x] 18.7 Launch Windows review seat shims outside the reviewed tree, apply Claude's trust check to Muse, and test cmd.exe refusals
- [x] 18.8 Report a PowerShell timeout or start failure in the Windows route ACL check as its own error, instead of as an ACL refusal
- [x] 18.9 The Muse review seat runs on native Windows with the installed Muse from a lowest version up, after a measurement there (CAI-6199, #354 merged, 8c6e073e4; the approach seat stays refused on Windows)
- [x] 18.10 A Windows member's LOCALAPPDATA Cairn folder is left protected and user-only by install and repair, so native review jobs can stage on the Windows test machine (CAI-6221, trig-point/cairn-private-archive#3165 merged, 5565e95d1)
- [x] 18.11 agent-config: the review launcher gives native Windows its Claude and Gemini seats, instead of refusing every panel on jetragon with 1 of 5 seats (CAI-6479, agent-config #631 merged, 2ed28d028)
  - Standard. Seen on jetragon on Dec 21, when no other machine could review. Proved on Dec 22 by a complete, recorded round of cairn #330 on jetragon.
- [x] 18.12 OPS (no PR): native jetragon runs a full nine-seat `cairn review-panel` (CAI-4366, done Dec 25, all nine reviewed)
- [x] 18.13 OPS (no PR): Windows review admission passes a whole round on jetragon's installed release (CAI-4385, Done with no PR, proved by the same round as 18.11)
- [x] 18.14 The gateway and direct review seats run natively on Windows (CAI-6184)
  - Container. The direct seat is done (CAI-6219); 18.15 is the rest.
- [x] 18.15 The gateway review seat runs natively on Windows (CAI-6184 PR 2) (CAI-6220, #777 merged, b6289086)
- [x] 18.16 On native Windows, `cairn review-panel` accepts a clean checkout whose files have CRLF line endings, instead of refusing it as not clean (CAI-6759, #579 merged, 983c2b3f1)
  - Until then a clone with `core.autocrlf=false` works.
- [x] 18.17 OPS (no PR): member-b runs a full `cairn review-panel` (CAI-6778)
- [x] 18.18 agent-config: the review launcher accepts a clean Windows checkout whose files have CRLF line endings (CAI-6823, trig-point/agent-config#726 merged, 220d74f88)
- [x] 18.19 A Windows review seat whose exit could not be verified says why, in the seat's reason and on stderr (CAI-6945, #764 merged, 145800c5)
- [x] 18.20 agent-config: the review launcher starts the gateway reviewers on native Windows (CAI-6974, agent-config #772 merged, 229c65aa)
- [x] 18.21 On native Windows a full review round starts all nine reviewers, instead of losing the Codex and Claude ones to a 5-second version check (CAI-6988, #831 merged, b6915b3b)
- [x] 18.22 On native Windows, one reviewer's helper that ends without proof costs that reviewer, not the whole review, and a clean end is no longer read as a failed start (CAI-7043, #941 merged, 7b3a264a)
  - Judgment, with an approach round first. The proof on member-b: a helper killed on purpose in the middle of a full review, and the other reviewers finish.
- [x] 18.23 The test for the Cairn folder of a new Windows installation checks a folder of its own, so GitHub really proves it (CAI-7906, #1558 merged, 635453358)

The operator's rule (Dec 23, 2026): the review service runs on every fleet machine.

Task 18.2 follows the share command (4.1) and the Windows sync (18.1), and waits on 18.10 and 18.13. Task 18.11 waits on 15.2 (CAI-6559 blocks CAI-6479 in Linear). Blockers outside this keel: CAI-5058 blocks 18.2, and CAI-5057 and CAI-5061 block 18.1.

## 19. The Claude and Codex subscriptions judge a review

- [x] 19.1 After a judge's connector is killed mid-score, the next judge on that machine runs once its seat children have ended, instead of refusing until reboot on an unresolved paid row (CAI-5932, trig-point/cairn-private-archive#3162 merged, 14e3c4deb)
- [x] 19.2 The Sonnet review judge works on the Claude Code versions the fleet runs, instead of only on 2.1.336 (CAI-4682, cairn #286 merged, e38b484e7)
- [x] 19.3 agent-config: the judge helper uses the machine's subscription judge when one is set up, instead of always calling Google (CAI-6578, agent-config #674 merged, 8ad0cb4)
- [x] 19.4 OPS (no PR): the Sonnet judge scores real review rounds on the M5, after a check that it does not favour Claude seats (CAI-6579)
- [x] 19.5 The review judge can run on a Codex subscription seat, with the same prompt and rules as the Sonnet judge (CAI-6575, #689 merged, 1505f4006)
- [x] 19.6 A review round picks the Claude or the Codex judge by which subscription has more room, and says so when neither has (CAI-6576, #785 merged, 83c51d9d)
- [x] 19.7 `review_query` names the judge that ran each round, with its model and effort, also when the round had no findings (CAI-5305, cairn #281 merged, 9d579f307)
  - Proved on Dec 22: the judged round of cairn #330 names its judge's model and effort.
- [x] 19.8 The Sonnet review judge keeps working after a Claude Code update, instead of staying off until someone edits its config (CAI-6585, cairn #303 merged, e3486010d)
- [x] 19.9 SPIKE (no PR): which accounts the review judge used for the rounds of work repositories, and what each request contained (CAI-6661)
- [x] 19.10 agent-config: a machine can be set to never use the paid Google judge, so a missing or broken judge setup refuses instead of sending findings to Google (CAI-6666, agent-config #698 merged, cbdcf37)
- [x] 19.11 The subscription judge judges only on the Claude account its setting names, and the stored run says which account judged (CAI-6667, #508 merged, dc4f0672c)
  - Judgment, with an approach round.
- [x] 19.12 A subscription judge's claim names its judge, and the review store records and recovers a round under the judge that claimed it (CAI-6870, #681 merged, 1561e7232)
- [x] 19.13 agent-config: the judge helper and the model registry know the Codex review judge (CAI-6871, trig-point/agent-config#748 merged, 310bf88f0)
  - Before the Codex judge of 19.5 is turned on anywhere.
- [x] 19.14 OPS (no PR): the Codex judge scores a real review round (CAI-6890, done Dec 25; the setting stays off)
  - On the M5: restarting the M1's connector needs an administrator password.
  - After 19.5 and 19.13. The director sees the switch before it is made.
- [x] 19.15 The Claude review judge can run on the gateway's shared accounts, not only on the machine's own login (CAI-6901, #734 merged, 416765013)
- [x] 19.16 The review judge's setting also names the Claude organization, and the judge refuses another one (CAI-6909, #737 merged, ef901dc8c)
- [x] 19.17 The review judge and the Claude review seats work on a Team account, where Claude Code always loads its own guard plugin (CAI-6910, #736 merged, e229d84b)
- [x] 19.18 The Codex judge is picked when its accounts report only their weekly usage (CAI-7699, #1328 merged, d5a52900c)
  - Open: one round judged by the Codex judge on the installed release.
- [x] 19.19 The judge starts on a loaded machine: one Git call for all cited files, and the start may use the round's spare time (CAI-7718, #1348 merged, c64427ed1)

Tasks 19.2 to 19.8 move the review judge from Gemini to the Claude and Codex subscriptions (operator decision, Dec 22, 2026). 19.8 waits on 19.2, 19.4 on 19.2, 19.3, 19.7, 19.8 and 19.11, 19.5 on 19.4, and 19.6 on 19.5. 19.6 also needed the Codex usage numbers (CAI-4333).

## 20. Approach reviews run through Cairn

- [x] 20.1 Approach reviews run on native Windows through Cairn, instead of being refused, and are stored with their ticket (CAI-7026, #926 merged, 7faafdec)
  - The ticket closes with one real approach round on the Windows host and one on member-b, after the next fleet update.
- [x] 20.2 Approach reviews use the gateway's shared Claude and Codex accounts when the machine's setting is on, as pull request reviews do (CAI-7078)
- [x] 20.3 The Gemini seat of an approach round answers again, through the machine's Gemini gateway (CAI-7188)

## 21. The review tests give the same answer every time

- [x] 21.1 Flake: critic-harness "a gateway seat with a view reads a view file through the harness" fails on a PR CI run with "Seat route listener could not be confirmed" (CAI-6247, trig-point/cairn-private-archive#3214 merged, 5645acd4a)
- [x] 21.2 Flake: critic-harness seat-launcher.test.mts finishes on GitHub-hosted ubuntu-latest, instead of stalling to the 150 s file limit with no test reported (CAI-6325, cairn #7 merged, e7b21020e)
- [x] 21.3 The seat launcher's tests stay well under their time limit on the macOS job (CAI-6872, #685 merged, bf8e10251)
- [x] 21.4 The Windows test that hands a gateway seat its key passes on a slow runner, where the boot check can run out of time (CAI-6960)
- [x] 21.5 The test for a review stopped by its time budget fails in seconds with the reviewer's reason, instead of hanging until the 150-second file limit (CAI-7048, #939 merged, a1d200e9)
- [x] 21.6 The review command's tests end well under their time limit on the macOS job (CAI-7726)
- [x] 21.7 A review stops failing when a port is listed twice, and its message says what it found (CAI-7565, #1824 merged, bc756aa893)
  - Closed for one reproduced defect, a duplicate socket row. What caused the five earlier CI failures is unverified. If it comes back on a build with #1824, the failing run, its exact reason and the version go on the ticket.

## 22. The plan matches its tickets

- [x] 22.1 The move-pr-review-service keel has a row and a ticket key for every open ticket in PR review service on every fleet machine (CAI-6171, cairn #3136 merged, a742ac524)
- [x] 22.2 The move-pr-review-service keel has a row for every open ticket in PR review service on every fleet machine (Dec 19 additions) (CAI-6239, cairn #3173 merged, a18aedf8b)
- [x] 22.3 The move-pr-review-service keel ticks the finished CAI-6211 chain and has a row for CAI-6245 (CAI-6246, trig-point/cairn-private-archive#3178 merged, bb45ee7c9)

## 23. Models for reviews, approach checks and crucibles are chosen in Settings

- [x] 23.1 Models for reviews, approach checks and crucibles, 1a of 3: contract, seat identity, companyOf, defaults, host-state list and wire protocol (CAI-7919, #1708 merged, f8bdfa3556)
- [x] 23.4 Models for reviews, approach checks and crucibles, 1b of 3: sidecar store, offered-model checks, HTTP routes, socket handler and connector (CAI-8092, #1713 merged, 3dc357722b)
- [x] 23.5 Models for reviews, approach checks and crucibles, 1c of 3: MCP read/write tools and architecture model (CAI-8093, #1715 merged, a2d671adaa)
- [x] 23.2 Models for reviews, approach checks and crucibles, 2 of 3: they are chosen on the Models page in Settings, beside the lines for new lanes (CAI-7920, #1720 merged, c4140800f7)
- [x] 23.6 Models for reviews, approach checks and crucibles, 3a of 3: stored reviews and the count accept reviewers that were added in Settings (CAI-8117, #1747 merged, 49a4354e18)
- [x] 23.7 Models for reviews, approach checks and crucibles, 3b of 3: every machine can read the setting, also while the host is away (CAI-8118, #1738 merged, 2989034dfc)
- [x] 23.8 A stored reviewer ID keeps its meaning when the settings change (CAI-8153, #1762 merged, b26d9a41cd)
- [x] 23.9 Reviewers are chosen from a list that is passed in (CAI-8271, #1830 merged, d0bbb4ef01)
- [x] 23.10 A review launch works from one resolved list of reviewers (CAI-8226, #1800 merged, 29a7231f0c)
- [x] 23.11 A review reports the list of reviewers it really used, and the host counts by it (CAI-8295, #1846 merged, 905fe8a664)
- [x] 23.12 A retried review gives back the stored one, compared by what the caller asked for (CAI-8313, #1856 merged, 792a22730d)
- [ ] 23.3 Models for reviews, approach checks and crucibles, 3 of 3: a review uses what is set in Settings (CAI-7921)
- [ ] 23.13 An approach check in Cairn takes its reviewers from the setting (CAI-8119)
- [ ] 23.14 agent-config's approach check, crucible and drydock take their reviewers from the setting (CAI-8120)

## 24. Grok 5 reviews, and its silence changes no result

- [x] 24.1 Grok 5 counts as itself in reviews and design checks, never as an older Grok, and its silence changes no result (CAI-8210, #1798 merged, e8a8e50b57)
- [x] 24.2 A pull request's tickets and their closed state are read once per board pass, and review records can carry the authors' companies (CAI-8273, #1833 merged, 99a4a42071)
- [x] 24.3 A pull request's authors are recorded by the company of their model, also after a model change, and the review reads them (CAI-8211, #1809 merged, 55b32b8a91)
- [ ] 24.4 OPS (no PR): show that CPAMC really serves Grok 5, at which effort, and with complete long answers (CAI-8212)
- [ ] 24.5 Grok 5 is a reviewer in reviews, approach checks and crucibles, through CPAMC (CAI-8176)
- [ ] 24.6 Settings offers Grok 5 and says whether the account can use it (CAI-8213)
- [ ] 24.7 agent-config: the crucible asks Grok 5 at high, through Cairn's own seat (CAI-8214)
- [ ] 24.8 OPS (no PR): switch Grok 5 on, one panel at a time after a real trial, and report its usage after two days (CAI-8215)

## 25. A change runs once for real before its first review

- [ ] 25.1 Cairn stores the proof of a real run for a pull request and finds it again (CAI-8356)
- [ ] 25.2 The host checks a named GitHub run and answers whether a pull request has run for real (CAI-8357)
- [ ] 25.3 Cairn runs a command for a pull request and keeps the result as proof that it works (CAI-8358)
- [ ] 25.4 The way-back test on the Windows test machine can run an open pull request and names the commit it tested (CAI-8359)
- [ ] 25.5 The review service refuses a pull request's first review until the change has run once for real, and reads that proof itself (CAI-8326)

## 26. The host answers while it works on the board

- [x] 26.1 The host keeps answering while the board's pass runs, instead of being busy for about 10 seconds in every 70 (CAI-8260, #1825 merged, 989b749ab2)

Canceled and removed: CAI-5438 (stale), CAI-5176 (filed again as CAI-5713, task 7.9), CAI-5752 (the Cairn judge has no nit route, so its count would always be 0), CAI-5771 (Cairn already stores a seat's timeout as a field) and CAI-7512 (now part of CAI-7472 in the readiness ledger's plan).

Each section is named by what is there when it is finished, and each row stands with the work it is part of. The section numbers nine and ten are not used again, because `keel-log.md` names their old rows.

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
    {"task": "1.5", "ticket": "CAI-4178", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "1.8", "ticket": "CAI-5725", "noPr": null, "dependsOn": ["1.4", "1.9"], "complexity": "mechanical", "gate": "none"},
    {"task": "1.9", "ticket": "CAI-5849", "noPr": null, "dependsOn": ["6.4"], "complexity": "standard", "gate": "none"},
    {"task": "1.10", "ticket": "CAI-6502", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "1.11", "ticket": "CAI-6590", "noPr": null, "dependsOn": [], "complexity": "mechanical", "gate": "none"},
    {"task": "2.3", "ticket": "CAI-4209", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "2.2", "ticket": "CAI-4181", "noPr": null, "dependsOn": ["2.3", "5.7", "6.14", "6.3"], "complexity": "judgment", "gate": "none"},
    {"task": "3.1", "ticket": "CAI-4182", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "3.3", "ticket": "CAI-4210", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "3.2", "ticket": "CAI-4183", "noPr": "OPS", "dependsOn": ["2.2", "16.4", "18.17", "16.6", "14.10"], "complexity": "judgment", "gate": "none"},
    {"task": "4.1", "ticket": "CAI-5056", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "mutation"},
    {"task": "4.6", "ticket": "CAI-5564", "noPr": null, "dependsOn": ["4.11"], "complexity": "standard", "gate": "none"},
    {"task": "4.7", "ticket": "CAI-5583", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "4.8", "ticket": "CAI-5587", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "4.9", "ticket": "CAI-5754", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "4.10", "ticket": "CAI-5762", "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "4.11", "ticket": "CAI-5784", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "4.12", "ticket": "CAI-6779", "noPr": null, "dependsOn": ["14.5"], "complexity": "standard", "gate": "none"},
    {"task": "4.13", "ticket": "CAI-6830", "noPr": null, "dependsOn": ["4.12", "13.13", "13.15"], "complexity": "standard", "gate": "none"},
    {"task": "5.1", "ticket": "CAI-5391", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none"},
    {"task": "5.3", "ticket": "CAI-5382", "noPr": "OPS", "dependsOn": ["2.2", "5.8"], "complexity": null, "gate": "none"},
    {"task": "5.4", "ticket": "CAI-5599", "noPr": null, "dependsOn": ["2.2"], "complexity": null, "gate": "none"},
    {"task": "5.5", "ticket": "CAI-5389", "noPr": null, "dependsOn": ["2.2", "12.4", "12.5"], "complexity": "judgment", "gate": "none"},
    {"task": "5.7", "ticket": "CAI-5726", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "5.8", "ticket": "CAI-5265", "noPr": null, "dependsOn": ["5.5"], "complexity": "judgment", "gate": "none"},
    {"task": "5.9", "ticket": "CAI-6784", "noPr": null, "dependsOn": ["5.5"], "complexity": "standard", "gate": "none"},
    {"task": "5.10", "ticket": "CAI-6801", "noPr": null, "dependsOn": ["5.5"], "complexity": "standard", "gate": "none"},
    {"task": "5.11", "ticket": "CAI-5887", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "5.12", "ticket": "CAI-6053", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "5.13", "ticket": "CAI-6488", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "5.14", "ticket": "CAI-6518", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "5.15", "ticket": "CAI-6656", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "5.16", "ticket": "CAI-6675", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "5.17", "ticket": "CAI-6678", "noPr": null, "dependsOn": ["5.16"], "complexity": "standard", "gate": "none"},
    {"task": "5.18", "ticket": "CAI-6780", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "5.19", "ticket": "CAI-6850", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "5.20", "ticket": "CAI-7842", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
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
    {"task": "6.21", "ticket": "CAI-5781", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "6.22", "ticket": "CAI-5809", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null},
    {"task": "6.23", "ticket": "CAI-5811", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null},
    {"task": "6.24", "ticket": "CAI-5822", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null},
    {"task": "6.25", "ticket": "CAI-5824", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null},
    {"task": "6.26", "ticket": "CAI-7774", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "6.27", "ticket": "CAI-7844", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "7.1", "ticket": "CAI-5498", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none"},
    {"task": "7.9", "ticket": "CAI-5713", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "7.10", "ticket": "CAI-5770", "noPr": null, "dependsOn": ["7.1"], "complexity": "standard", "gate": "none"},
    {"task": "7.14", "ticket": "CAI-5790", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "7.18", "ticket": "CAI-5814", "noPr": null, "dependsOn": ["2.2"], "complexity": "standard", "gate": null},
    {"task": "8.2", "ticket": "CAI-5520", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none"},
    {"task": "8.3", "ticket": "CAI-5601", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none"},
    {"task": "8.4", "ticket": "CAI-5819", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null},
    {"task": "11.1", "ticket": "CAI-2875", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "11.2", "ticket": "CAI-2874", "noPr": null, "dependsOn": ["11.1"], "complexity": "judgment", "gate": "none"},
    {"task": "11.3", "ticket": "CAI-5069", "noPr": null, "dependsOn": ["11.2"], "complexity": "judgment", "gate": "none"},
    {"task": "11.4", "ticket": "CAI-5070", "noPr": null, "dependsOn": ["11.3"], "complexity": "standard", "gate": "none"},
    {"task": "11.5", "ticket": "CAI-5288", "noPr": null, "dependsOn": ["11.4"], "complexity": "judgment", "gate": "none"},
    {"task": "11.6", "ticket": "CAI-7714", "noPr": null, "dependsOn": ["11.3"], "complexity": "standard", "gate": "none"},
    {"task": "11.7", "ticket": "CAI-7797", "noPr": null, "dependsOn": ["11.5"], "complexity": "standard", "gate": "none"},
    {"task": "11.8", "ticket": "CAI-7795", "noPr": null, "dependsOn": ["11.5"], "complexity": "standard", "gate": "none"},
    {"task": "11.9", "ticket": "CAI-7666", "noPr": "SPIKE", "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "11.10", "ticket": "CAI-7976", "noPr": null, "dependsOn": [], "waitsFor": "CAI-6030 is Done.", "complexity": "judgment", "gate": "none"},
    {"task": "12.1", "ticket": "CAI-6593", "noPr": null, "dependsOn": [], "complexity": "mechanical", "gate": "none"},
    {"task": "12.2", "ticket": "CAI-6634", "noPr": null, "dependsOn": [], "complexity": "mechanical", "gate": "none"},
    {"task": "12.3", "ticket": "CAI-6635", "noPr": null, "dependsOn": [], "complexity": "mechanical", "gate": "none"},
    {"task": "12.4", "ticket": "CAI-6303", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "12.5", "ticket": "CAI-6770", "noPr": null, "dependsOn": ["12.4"], "complexity": "standard", "gate": "none"},
    {"task": "12.6", "ticket": "CAI-5001", "noPr": null, "dependsOn": ["12.5"], "complexity": "judgment", "gate": "none"},
    {"task": "12.7", "ticket": "CAI-6833", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "13.1", "ticket": "CAI-6478", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "13.2", "ticket": "CAI-6487", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "13.3", "ticket": "CAI-6562", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "13.4", "ticket": "CAI-6584", "noPr": null, "dependsOn": [], "complexity": "mechanical", "gate": "none"},
    {"task": "13.5", "ticket": "CAI-6604", "noPr": null, "dependsOn": [], "complexity": "mechanical", "gate": "none"},
    {"task": "13.6", "ticket": "CAI-6606", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "13.7", "ticket": "CAI-3073", "noPr": null, "dependsOn": ["15.3", "5.15", "14.6"], "complexity": "judgment", "gate": "none"},
    {"task": "13.8", "ticket": "CAI-4854", "noPr": null, "dependsOn": ["13.7"], "waitsFor": "A Cairn review seat with a finished answer ends only at its 20-minute silence limit.", "complexity": "standard", "gate": "none"},
    {"task": "13.9", "ticket": "CAI-6010", "noPr": null, "dependsOn": ["13.7"], "complexity": "standard", "gate": "none"},
    {"task": "13.10", "ticket": "CAI-6632", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "13.11", "ticket": "CAI-6767", "noPr": "OPS", "dependsOn": ["13.7"], "complexity": "standard", "gate": "none"},
    {"task": "13.12", "ticket": "CAI-6813", "noPr": "SPIKE", "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "13.13", "ticket": "CAI-6826", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "13.14", "ticket": "CAI-6828", "noPr": null, "dependsOn": ["13.13"], "complexity": "standard", "gate": "none"},
    {"task": "13.15", "ticket": "CAI-6827", "noPr": null, "dependsOn": ["13.12"], "complexity": "standard", "gate": "none"},
    {"task": "13.16", "ticket": "CAI-6853", "noPr": null, "dependsOn": ["13.14", "13.15"], "complexity": "standard", "gate": "none"},
    {"task": "13.17", "ticket": "CAI-7328", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "13.18", "ticket": "CAI-7629", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "13.19", "ticket": "CAI-7800", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "13.20", "ticket": "CAI-7801", "noPr": null, "dependsOn": ["13.19"], "complexity": "mechanical", "gate": "none"},
    {"task": "13.21", "ticket": "CAI-7918", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "14.1", "ticket": "CAI-3074", "noPr": "OPS", "dependsOn": ["13.7", "18.15", "18.12"], "complexity": "standard", "gate": "none"},
    {"task": "14.2", "ticket": "CAI-4987", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "14.3", "ticket": "CAI-2718", "noPr": null, "dependsOn": ["13.7", "14.1"], "complexity": "judgment", "gate": "none"},
    {"task": "14.4", "ticket": "CAI-6646", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "14.5", "ticket": "CAI-6654", "noPr": null, "dependsOn": ["13.7"], "complexity": "judgment", "gate": "none"},
    {"task": "14.6", "ticket": "CAI-6658", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "14.7", "ticket": "CAI-6659", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "14.8", "ticket": "CAI-6775", "noPr": null, "dependsOn": ["14.5"], "complexity": "standard", "gate": "none"},
    {"task": "14.9", "ticket": "CAI-6786", "noPr": null, "dependsOn": ["14.5", "14.8"], "complexity": "standard", "gate": "none"},
    {"task": "14.10", "ticket": "CAI-7047", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "15.1", "ticket": "CAI-6501", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "15.2", "ticket": "CAI-6559", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "15.3", "ticket": "CAI-6645", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "15.4", "ticket": "CAI-6695", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "15.5", "ticket": "CAI-6708", "noPr": null, "dependsOn": ["15.4"], "complexity": "standard", "gate": "none"},
    {"task": "15.6", "ticket": "CAI-6791", "noPr": null, "dependsOn": [], "waitsFor": "A second review round is lost because its patch did not fit a seat's prompt.", "complexity": "standard", "gate": "none"},
    {"task": "15.7", "ticket": "CAI-6847", "noPr": null, "dependsOn": ["16.2"], "complexity": "standard", "gate": "none"},
    {"task": "15.8", "ticket": "CAI-7044", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "16.1", "ticket": "CAI-6225", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "16.2", "ticket": "CAI-4777", "noPr": null, "dependsOn": ["16.4"], "complexity": "standard", "gate": "none"},
    {"task": "16.3", "ticket": "CAI-6774", "noPr": null, "dependsOn": ["14.5"], "complexity": "standard", "gate": "none"},
    {"task": "16.4", "ticket": "CAI-6777", "noPr": null, "dependsOn": ["16.3"], "complexity": "judgment", "gate": "none"},
    {"task": "16.5", "ticket": "CAI-6939", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "16.6", "ticket": "CAI-7015", "noPr": null, "dependsOn": ["16.4", "16.5"], "complexity": "judgment", "gate": "none"},
    {"task": "17.1", "ticket": "CAI-6211", "noPr": null, "dependsOn": ["17.2", "17.3", "17.4"], "complexity": "judgment", "gate": "none"},
    {"task": "17.2", "ticket": "CAI-6226", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "17.3", "ticket": "CAI-6227", "noPr": null, "dependsOn": ["17.2"], "complexity": "judgment", "gate": "none"},
    {"task": "17.4", "ticket": "CAI-6228", "noPr": "OPS", "dependsOn": ["17.3"], "complexity": "judgment", "gate": "none"},
    {"task": "17.5", "ticket": "CAI-6896", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "17.6", "ticket": "CAI-6899", "noPr": null, "dependsOn": ["17.5"], "complexity": "standard", "gate": "none"},
    {"task": "17.7", "ticket": "CAI-6936", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "18.1", "ticket": "CAI-5062", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "mutation"},
    {"task": "18.2", "ticket": "CAI-5066", "noPr": "OPS", "dependsOn": ["18.10", "4.1", "18.1", "18.16", "14.8", "18.18"], "complexity": "judgment", "gate": "none"},
    {"task": "18.3", "ticket": "CAI-5345", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none"},
    {"task": "18.4", "ticket": "CAI-5473", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none"},
    {"task": "18.5", "ticket": "CAI-5786", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "18.6", "ticket": "CAI-5806", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null},
    {"task": "18.7", "ticket": "CAI-5807", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null},
    {"task": "18.8", "ticket": "CAI-5813", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null},
    {"task": "18.9", "ticket": "CAI-6199", "noPr": null, "dependsOn": ["13.6"], "complexity": "judgment", "gate": "none"},
    {"task": "18.10", "ticket": "CAI-6221", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "18.11", "ticket": "CAI-6479", "noPr": null, "dependsOn": ["15.2"], "complexity": "standard", "gate": "none"},
    {"task": "18.12", "ticket": "CAI-4366", "noPr": "OPS", "dependsOn": ["18.9", "13.6", "13.7", "18.15", "18.20", "18.21"], "complexity": "standard", "gate": "none"},
    {"task": "18.13", "ticket": "CAI-4385", "noPr": "OPS", "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "18.14", "ticket": "CAI-6184", "noPr": null, "dependsOn": ["18.15"], "complexity": "judgment", "gate": "none"},
    {"task": "18.15", "ticket": "CAI-6220", "noPr": null, "dependsOn": ["13.7", "14.8"], "complexity": "judgment", "gate": "none"},
    {"task": "18.16", "ticket": "CAI-6759", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "18.17", "ticket": "CAI-6778", "noPr": "OPS", "dependsOn": ["18.2", "18.12", "18.22", "15.8"], "complexity": "standard", "gate": "none"},
    {"task": "18.18", "ticket": "CAI-6823", "noPr": null, "dependsOn": ["18.16"], "complexity": "standard", "gate": "none"},
    {"task": "18.19", "ticket": "CAI-6945", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "18.20", "ticket": "CAI-6974", "noPr": null, "dependsOn": ["18.15"], "complexity": "standard", "gate": "none"},
    {"task": "18.21", "ticket": "CAI-6988", "noPr": null, "dependsOn": ["18.15"], "complexity": "standard", "gate": "none"},
    {"task": "18.22", "ticket": "CAI-7043", "noPr": null, "dependsOn": ["18.19", "16.6"], "complexity": "judgment", "gate": "none"},
    {"task": "18.23", "ticket": "CAI-7906", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "19.1", "ticket": "CAI-5932", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "19.2", "ticket": "CAI-4682", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "19.3", "ticket": "CAI-6578", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "19.4", "ticket": "CAI-6579", "noPr": "OPS", "dependsOn": ["19.2", "19.3", "19.7", "19.8", "19.11"], "complexity": "judgment", "gate": "none"},
    {"task": "19.5", "ticket": "CAI-6575", "noPr": null, "dependsOn": ["19.12", "19.13"], "complexity": "judgment", "gate": "none"},
    {"task": "19.6", "ticket": "CAI-6576", "noPr": null, "dependsOn": ["19.5", "19.15"], "complexity": "judgment", "gate": "none"},
    {"task": "19.7", "ticket": "CAI-5305", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "19.8", "ticket": "CAI-6585", "noPr": null, "dependsOn": ["19.2"], "complexity": "judgment", "gate": "none"},
    {"task": "19.9", "ticket": "CAI-6661", "noPr": "SPIKE", "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "19.10", "ticket": "CAI-6666", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "19.11", "ticket": "CAI-6667", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "19.12", "ticket": "CAI-6870", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "19.13", "ticket": "CAI-6871", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "19.14", "ticket": "CAI-6890", "noPr": "OPS", "dependsOn": ["19.5", "19.13"], "complexity": "judgment", "gate": "none"},
    {"task": "19.15", "ticket": "CAI-6901", "noPr": null, "dependsOn": ["19.5"], "complexity": "judgment", "gate": "none"},
    {"task": "19.16", "ticket": "CAI-6909", "noPr": null, "dependsOn": ["19.11"], "complexity": "standard", "gate": "none"},
    {"task": "19.17", "ticket": "CAI-6910", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "19.18", "ticket": "CAI-7699", "noPr": null, "dependsOn": ["19.6"], "complexity": "mechanical", "gate": "none"},
    {"task": "19.19", "ticket": "CAI-7718", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "20.1", "ticket": "CAI-7026", "noPr": null, "dependsOn": ["16.6"], "complexity": "standard", "gate": "none"},
    {"task": "20.2", "ticket": "CAI-7078", "noPr": null, "dependsOn": ["20.1"], "complexity": "standard", "gate": "none"},
    {"task": "20.3", "ticket": "CAI-7188", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "21.1", "ticket": "CAI-6247", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "21.2", "ticket": "CAI-6325", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "21.3", "ticket": "CAI-6872", "noPr": null, "dependsOn": ["13.15"], "complexity": "standard", "gate": "none"},
    {"task": "21.4", "ticket": "CAI-6960", "noPr": null, "dependsOn": [], "waitsFor": "A second failure of this test in CI.", "complexity": "standard", "gate": "none"},
    {"task": "21.5", "ticket": "CAI-7048", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "21.6", "ticket": "CAI-7726", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "21.7", "ticket": "CAI-7565", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "22.1", "ticket": "CAI-6171", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "22.2", "ticket": "CAI-6239", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "22.3", "ticket": "CAI-6246", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"},
    {"task": "23.1", "ticket": "CAI-7919", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "23.4", "ticket": "CAI-8092", "noPr": null, "dependsOn": ["23.1"], "complexity": "standard", "gate": "none"},
    {"task": "23.5", "ticket": "CAI-8093", "noPr": null, "dependsOn": ["23.4"], "complexity": "standard", "gate": "none"},
    {"task": "23.2", "ticket": "CAI-7920", "noPr": null, "dependsOn": ["23.5"], "complexity": "standard", "gate": "none"},
    {"task": "23.6", "ticket": "CAI-8117", "noPr": null, "dependsOn": ["23.5"], "complexity": "standard", "gate": "none"},
    {"task": "23.7", "ticket": "CAI-8118", "noPr": null, "dependsOn": ["23.5"], "complexity": "standard", "gate": "none"},
    {"task": "23.8", "ticket": "CAI-8153", "noPr": null, "dependsOn": ["23.6"], "complexity": "judgment", "gate": "none"},
    {"task": "23.9", "ticket": "CAI-8271", "noPr": null, "dependsOn": ["23.8"], "complexity": "judgment", "gate": "none"},
    {"task": "23.10", "ticket": "CAI-8226", "noPr": null, "dependsOn": ["23.9"], "complexity": "judgment", "gate": "none"},
    {"task": "23.11", "ticket": "CAI-8295", "noPr": null, "dependsOn": ["23.10"], "complexity": "judgment", "gate": "none"},
    {"task": "23.12", "ticket": "CAI-8313", "noPr": null, "dependsOn": ["23.11"], "complexity": "judgment", "gate": "none"},
    {"task": "23.3", "ticket": "CAI-7921", "noPr": null, "dependsOn": ["23.7", "23.12"], "complexity": "judgment", "gate": "none"},
    {"task": "23.13", "ticket": "CAI-8119", "noPr": null, "dependsOn": ["23.3"], "complexity": "standard", "gate": "none"},
    {"task": "23.14", "ticket": "CAI-8120", "noPr": null, "dependsOn": ["23.13"], "complexity": "standard", "gate": "none"},
    {"task": "24.1", "ticket": "CAI-8210", "noPr": null, "dependsOn": ["23.8"], "complexity": "judgment", "gate": "none"},
    {"task": "24.2", "ticket": "CAI-8273", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "24.3", "ticket": "CAI-8211", "noPr": null, "dependsOn": ["24.2"], "complexity": "judgment", "gate": "none"},
    {"task": "24.4", "ticket": "CAI-8212", "noPr": "OPS", "dependsOn": ["23.3"], "waitsFor": "xAI lists Grok 5 for the signed-in account.", "complexity": "judgment", "gate": "none"},
    {"task": "24.5", "ticket": "CAI-8176", "noPr": null, "dependsOn": ["23.3", "24.1", "24.3", "24.4"], "complexity": "judgment", "gate": "none"},
    {"task": "24.6", "ticket": "CAI-8213", "noPr": null, "dependsOn": ["24.5"], "complexity": "standard", "gate": "none"},
    {"task": "24.7", "ticket": "CAI-8214", "noPr": null, "dependsOn": ["24.5"], "complexity": "standard", "gate": "none"},
    {"task": "24.8", "ticket": "CAI-8215", "noPr": "OPS", "dependsOn": ["24.6", "24.7"], "complexity": "judgment", "gate": "none"},
    {"task": "25.1", "ticket": "CAI-8356", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "25.2", "ticket": "CAI-8357", "noPr": null, "dependsOn": ["25.1"], "complexity": "judgment", "gate": "none"},
    {"task": "25.3", "ticket": "CAI-8358", "noPr": null, "dependsOn": ["25.1"], "complexity": "judgment", "gate": "none"},
    {"task": "25.4", "ticket": "CAI-8359", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none"},
    {"task": "25.5", "ticket": "CAI-8326", "noPr": null, "dependsOn": ["25.2", "25.3", "25.4"], "complexity": "judgment", "gate": "none"},
    {"task": "26.1", "ticket": "CAI-8260", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none"}
  ]
}
```
