# Changes to this keel

- 2026-12-23 | 12.44 | added | operator | He saw every permission prompt of his lanes and asked for it.
- 2026-12-23 | 12.45 | added | review | Found in the review of 12.44; the hooks read only the dispatch roster.
- 2026-12-24 | 12.46 | added | split | The hooks live in agent-config, so 12.45 became two pull requests.
- 2026-12-24 | 9.8 | dependency | other | It waited for the next change to the relaunch, and 9.9 was that change.
- 2026-12-24 | 12.47 | added | other | Lane starts on a busy Mac were refused after two seconds, and the start then worked.
- 2026-12-24 | 12.48 | added | split | 12.39 was too large for one review, so the connector part became its own pull request.
- 2026-12-24 | 12.39 | dependency | split | It needs the connector part, which is now 12.48.
- 2026-12-24 | 12.49 | added | bug | Each new agent on the host took over 1 GB for a search index that it mostly never uses.
- 2026-12-24 | 12.50 | added | bug | On Windows the program behind `cairn lane parent` starts too slowly for the lane hooks that ask it.
- 2026-12-24 | 12.9 | stalled | operator | Stopped by the operator on Dec 12. The board called it ready; the reason is now in waitsFor.
- 2026-12-24 | 12.14 | stalled | other | The change is merged; what is left is a count after two real lanes on the Windows host.
- 2026-12-24 | 12.22 | stalled | other | It starts only if the design check of 12.21 picks the macOS way.
- 2026-12-24 | 12.11, 12.12 | stalled | operator | Checked on the M1 today: both need something only the operator can give, so they are not ready.
- 2026-12-24 | 12.51 | added | split | 12.39 was too large for one review seat, so its wire contract became its own pull request.
- 2026-12-24 | 12.39 | dependency | split | It needs the wire contract, which is now 12.51.
- 2026-12-24 | 12.52 | added | split | 12.6 came to about 1,300 lines in its design, so the connector's part became its own pull request.
- 2026-12-24 | 12.32 | dependency | other | It comes before 12.6, so the upgrade needs no separate list of Codex and Gemini agents.
- 2026-12-24 | 12.6 | dependency | split | It waits for 12.52 and 12.32 and switches everything on in one pull request.
- 2026-12-24 | 12.53 | added | bug | A setup check failed at a Codex start on a Mac although the agent had started.
- 2026-12-24 | 12.54 | added | bug | The test hung at exit in 10 of 40 runs of main on a Mac.
- 2026-12-24 | 12.55 | added | bug | No attached agent came back after the Herdr restart on the host Mac.
- 2026-12-24 | 12.6 | dependency | bug | It resumes agents the same way, so it waits for 12.55.
- 2026-12-24 | 12.56 | added | operator | Four crews needed one reconnect line, and typed by an agent it looks like the operator's.
- 2026-12-24 | 12.57 | added | bug | A permission switch closed an agent on jetragon and did not start it again.
- 2026-12-24 | 12.58 | added | split | The connector's part of 12.56, which came to about 700 lines.
- 2026-12-24 | 12.56 | dependency | split | It builds on 12.58.
- 2026-12-24 | 12.59 | added | split | The MCP tool and the visible sender of 12.56.
- 2026-12-24 | 12.60 | added | split | The second rule of CAI-6911.
- 2026-12-24 | 12.61 | added | split | The fourth rule of CAI-6911.
- 2026-12-24 | 12.62 | added | split | The third rule of CAI-6911.
- 2026-12-24 | 12.63 | added | split | What 12.57 leaves open, for the day it is seen.
- 2026-12-24 | 12.64 | added | split | The older ways to send a slash command, once 12.56 is in use.
- 2026-12-24 | 12.65 | added | operator | A machine had to be emptied by hand before its update.
- 2026-12-24 | 12.66 | added | split | The Gemini half of 12.32, which can't be tried before a sign-in.
- 2026-12-24 | 12.6 | dependency | split | It also waits for 12.66, the Gemini half of 12.32.
- 2026-12-24 | 12.67 | added | split | The setting edit and the read of 12.6, which came to well over 800 lines.
- 2026-12-24 | 12.68 | added | operator | A lane kept open for its review looks idle, as if someone forgot it.
- 2026-12-24 | 12.6 | dependency | split | It waits for 12.67, and no longer for Gemini agents on a machine's own sign-in.
- 2026-12-24 | 12.33 | dependency | other | The list it shows is built, so it can be made beside 12.6.
- 2026-12-24 | 12.69 | added | operator | Gemini agents go through the gateway on every machine, and no start asked for it.
- 2026-12-24 | 2.2, 12.66 | dependency | operator | Both need lanes that start through the gateway.
- 2026-12-24 | 12.21 | dependency | operator | Only one-shot lanes are closed by Cairn, so it starts from the close that exists.
- 2026-12-24 | 12.70 | added | split | The whole of 12.6 was too large for a reviewer to read in one piece.
- 2026-12-24 | 12.6 | dependency | split | It waits for its first part.
- 2026-12-24 | 12.71, 12.72 | added | split | The approach gate of 12.69 asks for the record and the refusals before the switch.
- 2026-12-24 | 12.69 | dependency | split | The switch comes after its two parts, which wait for CAI-5996 themselves.
- 2026-12-24 | 2.2 | dependency | other | The saved mode in Providers decides new starts, so it waits for that step (CAI-6985).
- 2026-12-24 | 12.66 | dependency | split | It needs the record of a gateway lane, not the switch.
- 2026-12-24 | 12.73 | added | bug | On Dec 24 a permission switch did not find the conversation of an agent in a worktree.
- 2026-12-25 | 12.74 | added | split | 12.6 had grown past what a reviewer can read in one piece.
- 2026-12-25 | 12.6 | dependency | split | It waits for its second part.
- 2026-12-25 | 12.75 | added | split | The command and the web of a one-shot lane are too much for one pull request.
- 2026-12-25 | 12.76 | added | missed | A real run on jetragon showed agy waiting at its folder trust question.
- 2026-12-25 | 12.77 | added | split | Deciding the route and showing it are too much for one pull request.
- 2026-12-25 | 2.2 | dependency | missed | The proof on real machines needs both.
- 2026-12-25 | 12.78 | added | split | The switch and the permission change are too large for one review.
- 2026-12-25 | 12.69 | dependency | split | It waits for 12.78.
- 2026-12-25 | 12.66 | dependency | split | It waits for 12.79, its own first half, split off for its size
- 2026-12-25 | 12.79 | added | split | The first half of 12.66: Cairn follows a Gemini agent's conversation
- 2026-12-25 | 12.80 | added | bug | The reboot proof of 12.6 found a wrong "is back" line in the install
- 2026-12-25 | 12.81 | added | missed | With 12.6 nothing reopens Codex agents on Windows, and 12.32 had left them out
- 2026-12-25 | 12.21 | dependency | other | It waits for a trigger, because few new empty panes appear now
- 2026-12-25 | 12.82 | added | missed | The cleanup tool would close the pane of an agent that has not come back
- 2026-12-25 | 12.83 | added | missed | Lane starts on the host Mac are refused as busy for minutes
- 2026-12-25 | 12.84 | added | missed | The sync skips the fixed cleanup tool, so no machine gets it
- 2026-12-25 | 12.85 | added | bug | Lane starts on the M1 fail at random: Cairn looks once, before the shell has run the launch line
- 2026-12-25 | 12.86 | added | bug | The Windows proof of 12.81 left one agent out, because two old records claimed its pane ID
- 2026-12-25 | 12.87 | added | bug | Found in the real proof of CAI-6990
- 2026-12-25 | 12.88 | added | missed | The macOS and Linux half left Windows out
- 2026-12-25 | 12.89 | added | bug | Windows half of 12.87, tried on Dec 25
- 2026-12-25 | 12.90 | added | bug | Rewrite of the permission switch after its sixth failure
- 2026-12-25 | 12.91 | added | bug | Rewrite of the permission switch after its sixth failure
- 2026-12-25 | 12.92 | added | bug | Rewrite of the permission switch after its sixth failure
- 2026-12-25 | 12.87 | dependency | bug | It now waits for 12.89 and 12.91, parts of the rewrite of the switch
- 2026-12-25 | 12.89 | dependency | bug | It now waits for 12.90, which saves the switch first, instead of 12.87
- 2026-12-25 | 12.93 | added | bug | Split from 12.90 at the line limit
- 2026-12-25 | 12.91 | dependency | other | Director's decision: built beside 12.90, so it waits for 12.73 only
- 2026-12-25 | 12.87 | dependency | bug | It now waits for 12.93 too, the start split from 12.90
- 2026-12-25 | 12.91 | dependency | bug | It needs the types 12.90 adds, so it waits for it
- 2026-12-26 | 12.91 | dependency | bug | Its Start button needs the start of 12.93
- 2026-12-26 | 12.21 | dependency | operator | He named the leftover workspaces himself on Dec 25, so the wait for 20 new panes is over. It uses the saved switch of 12.90.
- 2026-12-26 | 12.94 | added | operator | the director ordered it on Dec 26
- 2026-12-26 | 12.87 | dependency | bug | it needs the start in PowerShell
- 2026-12-26 | 12.95 | added | operator | split from CAI-7062: what the connector must hold before anything saves a switch
- 2026-12-27 | 12.96 | added | bug | the list showed no mark between a switch and the next turn
- 2026-12-27 | 12.87 | dependency | bug | a switch into bypass has to show its mark in the list
- 2026-12-27 | 12.97 | added | bug | an audit counted one machine of five, because no brief said there were more
- 2026-12-27 | 12.98 | added | split | The host's part of the saved permission switch, without the lane's place, is its own pull request, ahead of 12.87.
- 2026-12-27 | 12.87 | dependency | split | It switches on the host's part, which is now 12.98.
- 2026-12-27 | 12.99 | added | split | An agent away for its switch must keep its lane, which 12.98 left out, ahead of 12.87.
- 2026-12-27 | 12.87 | dependency | split | It switches on only once the lane survives the switch, which is 12.99.
- 2026-12-27 | 12.100 | added | bug | a new user was told to add a token in Settings, with no address
- 2026-12-27 | 13.1, 13.2, 13.3, 13.4, 13.5 | added | operator | Every open ticket of the project gets a row, with what it waits for.
- 2026-12-27 | 14.1, 14.2, 14.3, 14.4 | added | operator | Every open ticket of the project gets a row, with what it waits for.
- 2026-12-27 | 15.1, 15.2, 15.3, 15.4, 15.5, 15.6, 15.7 | added | operator | Every open ticket of the project gets a row, with what it waits for.
- 2026-12-27 | 16.1, 16.2, 16.3 | added | operator | Every open ticket of the project gets a row, with what it waits for.
- 2026-12-27 | 12.86, 12.88 | stalled | other | The board called them ready, but nobody starts them now; the reason is in waitsFor.
- 2026-12-27 | 15.7 | removed | operator | CAI-7637 is a duplicate in Linear.
- 2026-12-27 | 14.1 | removed | split | CAI-4634 is now only the parent of the five tickets that build it.
- 2026-12-27 | 12.22 | removed | operator | CAI-4790 is canceled in Linear.
- 2026-12-28 | 12.15, 12.23, 12.34, 12.35, 12.63, 12.86 | removed | operator | CAI-6180, CAI-6676, CAI-6701, CAI-6706, CAI-6933 and CAI-7050, in this order, stand in Known issues, which has triggers instead of a plan.
- 2026-12-28 | 12.11, 12.12, 12.88, 12.92 | removed | operator | CAI-5875, CAI-5872, CAI-7058 and CAI-7068, in this order, are in the project Agent status, connections and moving lanes; their rows belong in that plan.
- 2026-12-28 | 12.64 | removed | operator | CAI-6935 is in the project Director tier; its row belongs in that plan.
- 2026-12-28 | 15.5, 16.1, 16.2 | removed | operator | CAI-7558, CAI-7264 and CAI-7253, in this order, wait for 1.0.0, so they stand only in the project Known issues.
- 2026-12-28 | 15.6, 16.3 | removed | operator | CAI-5311 and CAI-7356, in this order, wait for a trigger, so they stand only in the project Known issues.

The lines above use the numbers from before the plan was sorted by the work on Dec 27, 2026. The lines below use the new ones. Each row, as new number = old number:

| Section | Rows |
| --- | --- |
| 1 | 1.1 = 8.1, 1.2 = 8.2, 1.3 = 8.3, 1.4 = 8.11, 1.5 = 8.12, 1.6 = 8.13, 1.7 = 8.4, 1.8 = 8.10, 1.9 = 8.7, 1.10 = 8.5, 1.11 = 8.6, 1.12 = 8.8, 1.13 = 8.9, 1.14 = 8.14, 1.15 = 8.15, 1.16 = 8.16, 1.17 = 1.55, 1.18 = 1.61, 1.19 = 4.26, 1.20 = 4.27, 1.21 = 4.33, 1.22 = 4.37, 1.23 = 12.7, 1.24 = 12.19 |
| 2 | 2.1 = 1.3, 2.2 = 1.4, 2.3 = 1.21, 2.4 = 1.59, 2.5 = 2.1, 2.6 = 2.5, 2.7 = 4.9, 2.8 = 4.5, 2.9 = 4.7, 2.10 = 4.8, 2.11 = 4.10, 2.12 = 4.11, 2.13 = 4.12, 2.14 = 12.24, 2.15 = 4.13, 2.16 = 4.15, 2.17 = 4.16, 2.18 = 4.17, 2.19 = 4.18, 2.20 = 4.28, 2.21 = 4.29, 2.22 = 4.34, 2.23 = 4.36, 2.24 = 4.38, 2.25 = 12.8, 2.26 = 12.17, 2.27 = 12.18, 2.28 = 12.27, 2.29 = 12.25, 2.30 = 12.26, 2.31 = 12.42, 2.32 = 12.47, 2.33 = 12.53, 2.34 = 12.57, 2.35 = 12.83, 2.36 = 12.85 |
| 3 | 3.1 = 1.9, 3.2 = 1.14, 3.3 = 1.17, 3.4 = 1.20, 3.5 = 1.29, 3.6 = 1.34, 3.7 = 1.35, 3.8 = 1.36, 3.9 = 1.42, 3.10 = 1.44, 3.11 = 1.45, 3.12 = 1.46, 3.13 = 1.49, 3.14 = 1.53, 3.15 = 1.54, 3.16 = 1.56, 3.17 = 2.4, 3.18 = 2.6, 3.19 = 2.7, 3.20 = 2.8, 3.21 = 2.13, 3.22 = 2.14, 3.23 = 3.1, 3.24 = 4.19, 3.25 = 4.23, 3.26 = 4.25, 3.27 = 4.39, 3.28 = 6.1, 3.29 = 6.2, 3.30 = 6.3, 3.31 = 6.4, 3.32 = 6.5, 3.33 = 12.49, 3.34 = 12.54 |
| 4 | 4.1 = 1.47, 4.2 = 1.48, 4.3 = 1.51, 4.4 = 1.52, 4.5 = 1.60, 4.6 = 12.1, 4.7 = 12.71, 4.8 = 12.72, 4.9 = 12.69, 4.10 = 12.76, 4.11 = 12.77, 4.12 = 2.2, 4.13 = 4.41, 4.14 = 9.5, 4.15 = 12.41, 4.16 = 12.79 |
| 5 | 5.1 = 9.1, 5.2 = 9.2, 5.3 = 9.3, 5.4 = 9.4, 5.5 = 9.6, 5.6 = 9.9, 5.7 = 9.7, 5.8 = 9.8, 5.9 = 12.60, 5.10 = 12.61, 5.11 = 12.62, 5.12 = 12.73, 5.13 = 12.78, 5.14 = 12.90, 5.15 = 12.89, 5.16 = 12.93, 5.17 = 12.91, 5.18 = 12.94, 5.19 = 12.95, 5.20 = 12.96, 5.21 = 12.98, 5.22 = 12.99, 5.23 = 12.87, 5.25 = new |
| 6 | 6.1 = 1.38, 6.2 = 4.22, 6.3 = 12.3, 6.4 = 12.5, 6.5 = 12.4, 6.6 = 12.29, 6.7 = 12.30, 6.8 = 12.37, 6.9 = 12.38, 6.10 = 12.31, 6.11 = 12.52, 6.12 = 12.32, 6.13 = 12.48, 6.14 = 12.51, 6.15 = 12.39, 6.16 = 12.55, 6.17 = 12.67, 6.18 = 12.70, 6.19 = 12.74, 6.20 = 12.6, 6.21 = 12.16, 6.22 = 12.33, 6.23 = 12.36, 6.24 = 12.40, 6.25 = 12.43, 6.26 = 12.65, 6.27 = 12.66, 6.28 = 12.80, 6.29 = 12.81, 6.30 = 12.82, 6.31 = 12.84, 6.33 = 15.4 |
| 7 | 7.1 = 1.1, 7.2 = 1.2, 7.3 = 1.5, 7.4 = 1.6, 7.5 = 1.7, 7.6 = 1.11, 7.7 = 1.18, 7.8 = 1.22, 7.9 = 1.23, 7.10 = 1.31, 7.11 = 2.16, 7.12 = 4.3, 7.13 = 4.4, 7.14 = 12.2, 7.15 = 5.1, 7.16 = 12.28, 7.17 = 12.68 |
| 8 | 8.1 = 1.57, 8.2 = 4.2, 8.3 = 4.43, 8.4 = 12.20, 8.5 = 12.58, 8.6 = 12.56, 8.7 = 12.59, 8.9 = new, 8.10 = new, 8.11 = new, 8.12 = new, 8.13 = new, 8.14 = 14.2 |
| 9 | 9.1 = 13.1, 9.2 = 13.2, 9.3 = 13.3, 9.4 = 13.4, 9.5 = 13.5 |
| 10 | 10.1 = 1.68, 10.2 = 2.3, 10.3 = 2.9, 10.4 = 4.24, 10.5 = 4.30, 10.6 = 4.31, 10.7 = 12.10, 10.8 = 12.100, 10.9 = 15.1, 10.10 = 15.2 |
| 11 | 11.1 = 1.63, 11.2 = 1.64, 11.3 = 1.65, 11.4 = 1.66, 11.5 = 1.69, 11.6 = 1.70, 11.7 = 1.71, 11.8 = 1.72, 11.9 = 1.73, 11.10 = 1.74, 11.11 = 1.75, 11.12 = 1.76, 11.13 = 1.77, 11.14 = 1.78, 11.15 = 1.79, 11.16 = 1.80, 11.17 = 1.81, 11.18 = 4.32, 11.19 = 4.35, 11.20 = 4.40, 11.21 = 12.9, 11.22 = 12.13, 11.23 = 12.14, 11.24 = 12.21, 11.25 = 12.75 |
| 12 | 12.1 = 1.8, 12.2 = 1.12, 12.3 = 1.13, 12.4 = 1.15, 12.5 = 1.16, 12.6 = 1.30, 12.7 = 1.32, 12.8 = 1.39, 12.9 = 2.15, 12.10 = 2.17, 12.11 = 4.14, 12.12 = 12.44, 12.13 = 12.45, 12.14 = 12.46, 12.15 = 12.50 |
| 13 | 13.1 = 4.20, 13.2 = 4.42, 13.3 = 10.1, 13.4 = 10.2, 13.5 = 12.97, 13.6 = 14.3, 13.7 = 14.4, 13.8 = 15.3 |
| 14 | 14.1 = 1.25, 14.2 = 1.40, 14.3 = 7.1, 14.4 = 7.2, 14.5 = 7.3, 14.6 = 11.1, 14.7 = 11.2, 14.8 = 11.3 |

- 2026-12-27 | 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9, 1.10, 1.11, 1.12, 1.13, 1.14, 1.15, 1.16, 1.17, 1.18, 1.19, 1.20, 1.21, 1.22, 1.23, 1.24 | renumbered | operator | He asked for sections named for the work, not for when a ticket came.
- 2026-12-27 | 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.7, 2.8, 2.9, 2.10, 2.11, 2.12, 2.13, 2.14, 2.15, 2.16, 2.17, 2.18, 2.19, 2.20, 2.21, 2.22, 2.23, 2.24, 2.25, 2.26, 2.27, 2.28, 2.29, 2.30, 2.31, 2.32, 2.33, 2.34, 2.35, 2.36 | renumbered | operator | He asked for sections named for the work, not for when a ticket came.
- 2026-12-27 | 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7, 3.8, 3.9, 3.10, 3.11, 3.12, 3.13, 3.14, 3.15, 3.16, 3.17, 3.18, 3.19, 3.20, 3.21, 3.22, 3.23, 3.24, 3.25, 3.26, 3.27, 3.28, 3.29, 3.30, 3.31, 3.32, 3.33, 3.34 | renumbered | operator | He asked for sections named for the work, not for when a ticket came.
- 2026-12-27 | 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 4.7, 4.8, 4.9, 4.10, 4.11, 4.12, 4.13, 4.14, 4.15, 4.16 | renumbered | operator | He asked for sections named for the work, not for when a ticket came.
- 2026-12-27 | 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 5.7, 5.8, 5.9, 5.10, 5.11, 5.12, 5.13, 5.14, 5.15, 5.16, 5.17, 5.18, 5.19, 5.20, 5.21, 5.22, 5.23 | renumbered | operator | He asked for sections named for the work, not for when a ticket came.
- 2026-12-27 | 6.1, 6.2, 6.3, 6.4, 6.5, 6.6, 6.7, 6.8, 6.9, 6.10, 6.11, 6.12, 6.13, 6.14, 6.15, 6.16, 6.17, 6.18, 6.19, 6.20, 6.21, 6.22, 6.23, 6.24, 6.25, 6.26, 6.27, 6.28, 6.29, 6.30, 6.31, 6.33 | renumbered | operator | He asked for sections named for the work, not for when a ticket came.
- 2026-12-27 | 7.1, 7.2, 7.3, 7.4, 7.5, 7.6, 7.7, 7.8, 7.9, 7.10, 7.11, 7.12, 7.13, 7.14, 7.15, 7.16, 7.17 | renumbered | operator | He asked for sections named for the work, not for when a ticket came.
- 2026-12-27 | 8.1, 8.2, 8.3, 8.4, 8.5, 8.6, 8.7, 8.14 | renumbered | operator | He asked for sections named for the work, not for when a ticket came.
- 2026-12-27 | 9.1, 9.2, 9.3, 9.4, 9.5 | renumbered | operator | He asked for sections named for the work, not for when a ticket came.
- 2026-12-27 | 10.1, 10.2, 10.3, 10.4, 10.5, 10.6, 10.7, 10.8, 10.9, 10.10 | renumbered | operator | He asked for sections named for the work, not for when a ticket came.
- 2026-12-27 | 11.1, 11.2, 11.3, 11.4, 11.5, 11.6, 11.7, 11.8, 11.9, 11.10, 11.11, 11.12, 11.13, 11.14, 11.15, 11.16, 11.17, 11.18, 11.19, 11.20, 11.21, 11.22, 11.23, 11.24, 11.25 | renumbered | operator | He asked for sections named for the work, not for when a ticket came.
- 2026-12-27 | 12.1, 12.2, 12.3, 12.4, 12.5, 12.6, 12.7, 12.8, 12.9, 12.10, 12.11, 12.12, 12.13, 12.14, 12.15 | renumbered | operator | He asked for sections named for the work, not for when a ticket came.
- 2026-12-27 | 13.1, 13.2, 13.3, 13.4, 13.5, 13.6, 13.7, 13.8 | renumbered | operator | He asked for sections named for the work, not for when a ticket came.
- 2026-12-27 | 14.1, 14.2, 14.3, 14.4, 14.5, 14.6, 14.7, 14.8 | renumbered | operator | He asked for sections named for the work, not for when a ticket came.
- 2026-12-27 | 8.9, 8.10, 8.11, 8.12, 8.13 | added | split | CAI-4634 was too large for one pull request.
- 2026-12-27 | 8.14 | dependency | split | It needs the command, which is now 8.13.
- 2026-12-27 | 5.25 | added | bug | On Windows, Start did not bring back a Claude that was ended from outside.
- 2026-12-28 | 2.28 | dependency | review | The row said in words that it also waited for CAI-6529; it now says so as a dependency on 1.23.
- 2026-12-28 | 13.7 | dependency | split | CAI-7550 and CAI-7292 are merged, and the director's guide is now 13.9
- 2026-12-28 | 13.9 | added | split | The first guide does not have to wait for CAI-4747, the director's guide does
- 2026-12-28 | 13.6 | dependency | review | CAI-7550 is merged, so only CAI-7473 is left
- 2026-12-28 | 4.17 | added | split | It is the Windows part of 4.16 and is measured first
- 2026-12-28 | 4.18 | added | bug | Found while a Gemini agent's model was switched
- 2026-12-28 | 1.25 | added | review | It waits for its trigger
- 2026-12-28 | 8.15 | added | operator | Dec 28, message 1390689a81464095ec80cb7cc5af26ce: an orchestrator has one inbox for its lanes and one for other orchestrators (paraphrased)
- 2026-12-28 | 9.6 | added | split | The first part of 9.4: it only reads, 9.4 removes
- 2026-12-28 | 4.19 | added | bug | Lanes ran on another model than their row showed
- 2026-12-28 | 4.20 | added | review | Found in the review of the model switch
- 2026-12-28 | 13.10 | added | operator | Dec 28, message a00a3a3e3ff57097023f2060bdf075f5: the models for lanes belong in Cairn's settings (paraphrased)
- 2026-12-28 | 13.11 | added | operator | The page of 13.10, same message
- 2026-12-28 | 13.12 | added | operator | The reader of 13.10, same message
- 2026-12-28 | 9.4 | dependency | split | It removes only after 9.6 can say what would be lost
- 2026-12-28 | 13.6 | dependency | review | The guide names the message command and the lane's own copy, so it waits for 8.13 and 9.3
- 2026-12-29 | 13.13 | added | split | First half of 13.6: the orchestrator guide, start brief line, version line and lane commands
- 2026-12-29 | 13.13 | out-of-order | split | 8.13's cairn agent send is on main and not ticked yet
- 2026-12-29 | 13.6 | dependency | split | CAI-7473's review guide is on main; 13.6 now waits for 13.13 too
- 2026-12-29 | 13.14 | added | split | Live acceptance for the orchestrator and director guides after install
- 2026-12-29 | 1.25, 4.20 | removed | operator | Trigger-only tickets belong in Known issues (CAI-7691), not active project plans.
- 2026-12-29 | 13.14 | dependency | operator | Waits for an installed build carrying #1526 and #1530.
- 2027-01-01 | 5.26 | added | split | Carry the old agent's lanes, asks and inbox to its successor.
- 2027-01-01 | 5.27 | added | split | Read the predecessor's saved conversation after handover.
- 2027-01-01 | 5.28 | added | split | Prove the waiting start in the same folder before changing the old agent.
- 2027-01-01 | 5.29 | added | split | Retire and close the old agent with proof in its own pull request.
- 2027-01-01 | 5.30 | added | split | Join the start, handover and close in a recoverable switch.
- 2027-01-01 | 5.31 | added | operator | Offer Switch harness in the agent's right-click menu.
- 2027-01-01 | 2.37 | added | bug | Keep web page starts from failing as profile-unverified when a profile read times out on a busy host.
- 2027-01-01 | 5.32 | added | bug | Show the Bypass mark at once after resuming a Codex conversation into bypass.
- 2027-01-01 | 5.33 | added | split | Keep one exact agent out of automatic restarts during a harness switch.
- 2027-01-01 | 5.34 | added | split | End one exact agent mid-turn and prove it is gone for a harness switch.
- 2027-01-01 | 5.35 | added | split | Start a waiting agent of another kind in the same folder with host recovery.
- 2027-01-01 | 5.36 | added | split | Point lanes at the new parent after one agent takes over from another.
- 2027-01-01 | 5.37 | added | split | Move waiting messages and inbox to the new agent after takeover.
- 2027-01-01 | 5.38 | added | bug | Keep an unconfirmed waiting start in place until it is proven gone.
- 2027-01-01 | 5.38 | out-of-order | other | Added as done while 5.28 (CAI-8219) is still unticked in this plan.
- 2027-01-01 | 5.39 | added | bug | Give the real reason when a permission switch is disabled in the agent list.
- 2027-01-01 | 5.40 | added | operator | Switch a running Codex agent to bypass permissions and back in the same conversation.
- 2027-01-01 | 5.41 | added | bug | Show the Bypass mark at once after resuming Codex into bypass on the host too.
- 2027-01-01 | 5.42 | added | bug | Show why a disabled agent list menu entry is off on touch screens.
- 2027-01-01 | 5.43 | added | operator | Automatically switch an agent to another harness on provider usage exhaustion within operator limits.
- 2027-01-01 | 12.16 | added | bug | Refuse herdr server stop from an agent pane unless it names its own test server.
- 2027-01-01 | 13.14 | stalled | other | Run 1 of 3 passed on Jan 1, 2027 for Claude and one of two Codex conversations; runs 2 and 3 wait for two sign-ins on a clean Windows computer.
- 2027-01-01 | 14.9 | added | other | Spike what one description per agent program would take.
