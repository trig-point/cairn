## Context

What stands on main, read at f5268a1f0f:

- **Reviews:** `cairn review-panel` runs the reviewers and prints a result. An orchestrator then counts the vote with a script in agent-config and writes verdicts, findings and result through `review_record`. An approach check already skips the orchestrator: its command stores the answers itself (`storeApproachCheck`).
- **Checks:** the board reads a commit's newest check runs (`headChecksOf`) and gives one state for the whole commit. It doesn't know which checks the branch requires.
- **Next step:** `boardStep` names one next step or one stop per ticket. Nothing acts on it.
- **Starts:** the host can answer "may this ticket start?" (`createMayStart`). Only callers who ask get the answer. A start message has no ticket field.
- **GitHub:** main of trig-point/cairn requires `ci-result` and `guardrails`, with no bypass for anyone since Dec 23, 2026. Neither reads a review.

Counted over the 200 merges before Dec 27, 2026: 88 changed after a passed review, and 21 code changes had no panel result at all. On 58 of them GitHub's combined result was red although every newest run was green.

Decided by the operator on Dec 27, 2026:

1. Only the operator lifts a stop. A setting may give one named agent that right for a limited time.
2. While the ledger is down, merges wait. There is no other emergency switch.

## Goals / Non-Goals

**Goals:**

- A yes that rests only on facts the host read or counted itself.
- A no that says what is missing and who can solve it.
- As few stops as possible, so people keep believing them.

**Non-Goals:**

- Judging whether a change is good, covers its ticket or has the right tests. A model's opinion may be shown and stops nothing by itself.
- Saving review rounds. Certain facts would have stopped 1 of our 57 written postmortems; the ledger stops a wrong yes.
- Written, wired and proven levels for a ticket. They come after this change.
- Comparing a ticket with the text that was approved, and one shared merge script. Both wait.

## Decisions

**1. The host counts, agents add.** The panel's command sends the reviewers' answers, and the host reads each verdict from the text again. What an orchestrator decides (a HOLD it declined, a finding it calls wrong or critical) is stored beside the count, with name and reason, and both are shown. Rejected: signed records. All agents work under one login, so a signature would prove little; a record only the host can write does the job.

**2. The ledger reads required checks by name.** GitHub's combined result would contain the ledger's own check, which would then wait for itself. It also stays red after a failed check was replaced by a green one. Rejected: reading the combined result and subtracting our own.

**3. The stop is a required check on GitHub, not a script.** Agents run the merge script themselves, and nothing makes them use it. A required check from Cairn's own app holds for every way to merge, and GitHub ties it to the exact commit, so a new push clears it. "Could not read" is sent as a failure, since GitHub counts "skipped" and "neutral" as passed. Rejected: a commit status from the host's token. It needs no app, but GitHub can't pin a required status to that sender as it does with an app.

**4. The answer belongs to one repository, pull request, base branch, commit and rule version.** A yes can get old without a new commit: somebody objects later, or a ticket loses its approval. So the host asks again when a fact changes and takes the yes back.

**5. The start is checked in the host's own start code.** Command line, web and MCP all end there. A check in each caller is forgotten by the next caller. It records first. The check in agent-config stays until the host really refuses; otherwise nothing would stop in between.

**6. A lifted stop is for one pull request at one commit, or for one ticket's start.** It has a reason and ends with the next commit. Rejected: switching the ledger off for an hour, which would let unrelated changes through.

**7. The right to lift for one agent runs out by itself.** The host compares the stored end with its own clock at each lift, so no timer has to fire. The setting is one row that the operator's session writes. No message lets an agent ask for it or extend it. The named agent can lift any stop, including one of its own crew, and the dialog says so.

**8. How much review a change needs comes from the review service.** The ledger asks for the level of the commit and checks that this much review is there. "Could not decide" means the full panel.

## Risks / Trade-offs

- **[A machine sends made-up reviewer answers]** → Accepted on one person's machines. The texts are stored and can be read.
- **[An orchestrator leaves a finding out]** → A reviewer's answer has only its verdict in a line a program can read. The stored text makes the gap visible; task 1.1's approach check decides whether the host should notice it by itself.
- **[An agent switches the GitHub rule off with an admin login]** → CAI-4804 has to be done before task 5.4. Until then the ledger stops mistakes, not an agent that wants around it.
- **[A cleared commit merges while the host is down]** → GitHub keeps the green check, and nothing can take it back while the host is down. The window is one commit that had every proof when it was judged.
- **[The host is down, so its page is too]** → The line "Ledger can't be read, merges wait" shows only while the host runs. On GitHub the check stays open, which says the same.
- **[The ledger breaks and its own repair can't merge]** → The operator takes the rule off on GitHub by hand, with their own login, and puts it back. Task 5.3 then shows that the rule was changed.
- **[Private repositories]** → GitHub refuses single checks there to the kind of key Cairn holds today. They read "not read" until Cairn's app is connected.
- **[Too many wrong stops]** → Nothing stops before the trial. A stop that nearly always gets lifted is removed.

## Migration Plan

1. Record and read (tasks 1.1 to 1.3, 2.1 to 2.3, 3.1, 3.2). Nothing changes for anybody who merges.
2. The answer, its check on GitHub and lifting a stop, all visible and stopping nothing.
3. The last 200 merges run through the answer. Then it only watches, with one planted mistake every day.
4. The operator makes the check required, one repository at a time, and switches on the refusal at a start.

Way back at every point: take the check out of GitHub's rule. The records stay.

A person who installs Cairn gets step 2. They switch the stops on themselves.

## Open Questions

- **What does a merge need after a review passed and its findings were repaired?** One independent model that reads everything that changed, the quick panel on the changes, or a whole new review. Tasks 1.4, 1.5 and 4.1 wait for it.
- **When does the ledger start to stop?** After it has earned it with numbers, on a fixed day, or when it feels right. Tasks 3.3 and 5.4 wait for it.
