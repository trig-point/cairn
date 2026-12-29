## Context

What stands on main, read at f5268a1f0f:

- **Reviews:** `cairn review-panel` runs the reviewers and prints a result. An orchestrator then counts the vote with a script in agent-config and writes verdicts, findings and result through `review_record`. An approach check already skips the orchestrator: its command stores the answers itself (`storeApproachCheck`).
- **Checks:** the board reads a commit's newest check runs (`headChecksOf`) and gives one state for the whole commit. It doesn't know which checks the branch requires, and it reads only pull requests that belong to a tracked ticket.
- **Next step:** `boardStep` names one next step or one stop per ticket. Nothing acts on it.
- **Starts:** the host can answer "may this ticket start?" (`createMayStart`). Only callers who ask get the answer. A start from the command line already carries its ticket; one from the web can't name one. A ticket that is In Progress gets "already started" before anything else is looked at, and Linear's blockers aren't read.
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

- Judging whether a change is good, covers its ticket or has the right tests. A model's opinion may be shown and stops nothing by itself, with one exception: work that goes against a design decision of the operator (decision 13).
- Saving review rounds, with one exception: a round for a pull request that no agent works on (decision 15). Certain facts would have stopped 1 of our 57 written postmortems; the ledger stops a wrong yes.
- Written, wired and proven levels for a ticket. They come after this change.
- Comparing a ticket with the text that was approved. That waits.

## Decisions

**1. The host counts, agents add.** The panel's command sends the reviewers' answers, and the host reads each verdict from the text again. What an orchestrator decides (a HOLD it declined, a finding it calls wrong or critical) is stored beside the count, with name and reason. Both are shown, and the result with those decisions is the one that counts, as today. The caller picks the reviewers and writes their brief, and today one chosen reviewer who says SHIP is a passed panel. So the run also stores the brief and what was read, and the host decides from its own list whether that was a quick or a full review. A brief has a size limit, so a large change is reviewed with named files left out, on the pull request's real commit, and the record lists those files. Rejected: signed records. All agents work under one login, so a signature would prove little; a record only the host can write does the job.

**2. The ledger reads required checks by name.** GitHub's combined result would contain the ledger's own check, which would then wait for itself. It also stays red after a failed check was replaced by a green one. Rejected: reading the combined result and subtracting our own. The required checks come from two places Cairn's key can read: the branch's active rules, and the summary in GitHub's plain answer about the branch. The full page of the older branch protection needs an administrator's key, which lanes don't have on purpose.

**3. The stop is a required check on GitHub, not a script.** Agents run a merge script or command themselves, and nothing makes them use it. A required check from Cairn's own app holds for every way to merge, and GitHub ties it to the exact commit, so a new push clears it. "Could not read" is sent as a failure, since GitHub counts "skipped" and "neutral" as passed. For the same reason the trial's check has a name of its own: on the day the real one becomes required, no old neutral result can count for it. The host uses the real name as soon as GitHub's rule asks for it, so that rule is the only switch for merges wherever GitHub offers it. The app and both checks carry the product's new name, Harborwall, from the start, because GitHub's rule holds on to the exact name: `Harborwall readiness`, and `Harborwall readiness (trial)` while the ledger only watches. Both names are constants in the contract, and only Cairn's own app writes them. While another required check still runs, the ledger's stays open, so nobody chases a failure that isn't one. Rejected: a commit status from the host's token. It needs no app, but GitHub can't pin a required status to that sender as it does with an app.

**4. The answer belongs to one repository, pull request, base branch, commit and rule version.** A yes can get old without a new commit: somebody objects later, or a required check runs again and fails. So the host asks again when a fact changes and takes the yes back. GitHub ties a check to the commit only. A pull request that moves to another base branch keeps its old green check until the host has asked again, so a changed base is a changed fact.

**5. The start is checked in the host's own start code.** Command line, web and MCP all end there. A check in each caller is forgotten by the next caller. It records first: one task writes down every start (3.1), the next one judges it (3.5). The starts have a file of their own on the host, which stays when Cairn goes back to an older version. The check in agent-config stays until the host really refuses; otherwise nothing would stop in between. The operator switches the refusal on in Settings. An answer that couldn't be read is recorded and refuses nothing, because a busy host or a slow Linear would otherwise hold every start.

**6. A lifted stop is for one pull request at one commit, or for the starts of one ticket.** It has a reason and covers only the reasons shown when it was given. The one for a commit ends with the next commit; the one for a ticket counts until the operator takes it back. Rejected: switching the ledger off for an hour, which would let unrelated changes through.

**7. The right to lift for one agent runs out by itself.** The host compares the stored end with its own clock at each lift, so no timer has to fire. The setting is one row that the operator's session writes. No message lets an agent ask for it or extend it. The named agent can lift any stop, including one of its own crew, and the dialog says so.

**8. How much review a change needs comes from the review service.** The ledger asks for the level of the commit and checks that this much review is there. "Could not decide" means the full panel.

**9. Cairn's merge command asks once more.** GitHub can't take back a green check while the host is down. So Cairn gets a command that merges one pull request and asks the ledger right before merging, for the exact commit it will merge, and stops if there is no answer. It reads from GitHub's rule whether the stops are on, since a host that is down can't say so. Where GitHub's plan has no such rule, the operator switches the stops on for that repository in Cairn. A host that is down can't say whether they are on, so the command doesn't merge there without an answer. Rejected: always asking for a yes there, because nothing should stop before the operator wants it to. The required check holds for every other way to merge. A script in agent-config, as first planned, would have helped only us: somebody who installs Cairn doesn't have it. It matters most in a private repository on GitHub's free plan, where GitHub can't require a check at all.

**10. One login is enough: Claude, Codex or Gemini.** Today's rule needs a verdict from Codex, and only one Codex model has a vote. So a person with one login would never get a result, whichever company it is. The new rule asks for verdicts from two different models, and from two companies where two are set up. Two models, because then at least one of them didn't write the change, whoever wrote it. An installation can name companies that must be among them; ours names OpenAI and loses nothing. Among those reviewers a majority decides, one vote each, and a tie holds. Each company brings a second model that joins only where no other company's reviewer is set up (8.1, 8.8, 8.9). What is set up is judged for the whole installation; otherwise a computer without Codex would lower the bar for everybody. Cairn says plainly that this is a reduced setup: at the end of setup, at a review's result and beside the ledger's answer, with a link to where a second company is added. The operator asked for it on Dec 27, because a small note in the answer is too weak. The line stops nothing and is gone with the second company. Its text and its state have one owner (8.6). Rejected: never calling such a review "full", because then no risky change could turn green there.

**11. One model reads a repair, and the host keeps one receipt.** Until now nothing shows that anyone other than the repairing agent has read the repair. The check is stateless and binary, as the operator asked: the findings and the difference go in, pass or fail comes out. Rejected: a record of each finding's repair, which would be a second small tracker inside the review store; the quick panel on the changes, which costs three models for what one can answer; and a whole new review, which would find new things forever. The review service's own part of the ledger stays within four pull requests: 1.1, 1.2, 1.3 and 1.5.

**12. The ledger earns the right to stop.** 200 merges in a row, at most two wrong stops, every planted mistake caught, and then the operator's yes. At today's pace the merges take about 40 hours. Two reasons to stop don't wait for this: decision 13 for work against a design decision, and decision 15 for a review that nobody would act on. Rejected: a fixed day, which says nothing about wrong stops.

**13. A design decision of the operator is an entry of its own, and work against it stops from the first day.** On Dec 26 the operator decided that Muse runs through CPAMC. A day later the opposite was ordered without asking them: two tickets were canceled, three were filed the other way, and all of it was undone the same night. Their words on Dec 27: "when a design decision is made, if you're going to pivot from it (if it doesn't work out or something), it needs to be brought to the operator".

- **The entry.** The agent that hears a decision writes it into the ledger: the words, the date, the message they come from (decision 14), what it covers, the tickets that build it, and what proves that it was built this way. The operator accepts nothing. On the card for a ruling about the Muse decision they said: "I don't understand why you need a ruling for this. It's just a design decision". Only their answer ends or changes an entry. The entries stand in the same database as the questions to the operator, because an answer and the change it makes have to be saved together or not at all. Rejected: a marked ruling in the rulings store. Any admitted agent can end a ruling there, and it has no field for the proof.
- **The stop.** Certain facts can't show that a ticket goes against a sentence, so a model has to read both. Five things keep that narrow. The model isn't the author. It has to quote the line that goes against the decision, and the host checks that the line is there. A second model has to agree. The answer it leads to is a question to the operator, never a verdict about the work. And a failed reading lets a start go on. Before a merge it waits, because a merge is harder to take back.
- **From day one.** Asked whether this stop first only watches, like the rest, the operator chose "Stop from day one" (Dec 27). Before it goes live it is tried on the Muse case: the three tickets that went the other way come out "against", the two that built the decision "follows", and twenty other tickets pass.
- **What it can't do.** An order in the chat is no record that Cairn could check. It is caught at the first ticket that starts because of it. Until GitHub requires the ledger's check, GitHub's own button goes past the stop before a merge.

**14. The operator's words need a receipt.** Agents type in what the operator is said to have decided, and until now nothing compares it with what they wrote. The operator on Dec 28: "It's becoming a chronic issue with rulings [...] You're very eager to just make rules no matter what and this has got to be a huge part of what the Readiness Ledger is going to fix. When you say, "Oh, a ruling on this day," you need [...] receipts for it" (message `65c6bfdde411bc97b1f400b5ac7af7fa`). About an agent's promise to be more careful: "you'll forget again" (`bf6e3df03ca492fcad8dc57e5ec0fc8c`). And: "If it can't require one now, the frame, the wiring, and framework need to be put in place for the readiness ledger to support" (`bd805d58b4ce95355d1d43c0c1f3c9a6`).

- **The receipt.** An entry names the message or the answered question, and holds the exact words. The host keeps the operator's words with their message, so it compares them itself and asks no other machine. The host does so before it saves a new entry. The result stands beside the entry with its time: found, words not in it, not from the operator, could not be read, or not checked yet. A new entry with words that aren't in the message, or with another sender's message, is refused; an older one that turns out wrong stays and shows it. Agents can't set it.
- **One part for all.** Design decisions, rulings and whatever later rests on the operator's words use the same check. A lifted stop is its own receipt, because only the operator's signed-in session can lift one.
- **In force before it is found.** A design decision counts at once, also when its receipt could not be read, so nothing is held up. What it can't do without a found receipt is stop anything. A ruling is stricter: agents act on it everywhere, so the host takes a new one only with its receipt.
- **What it can't do.** It proves that the operator wrote the words, not that a rule says no more than they do. So the page shows the words first, and what an agent made of them beside it. Rejected: one more instruction to be careful, which is what failed.

**15. Every open pull request has a running agent, and without one no review starts.** On Dec 28 at 1:45 AM ET 56 pull requests were open, and for 26 of them Cairn showed no lane. Reviews were paid for pull requests nobody was working on. The operator: "a PR shouldn't even be going through the PR review service if it doesn't have a lane representing it (even if that lane is just an orchestrator but it should be an actual worker lane)" (message `5b7648d6ce428bc851b2c2424701b82d`).

- **Who works on it.** The host gives one answer for a pull request: a worker lane, an orchestrator, nobody, or not known and why. A running lane counts when its ticket is linked with the pull request, or when it was named for it. Cairn's own `gh` names the lane that opens a pull request; a command and an MCP tool name an agent in every other case, because one lane can build pull requests for several tickets. Rejected: the branch of an agent's folder. One folder holds several pull requests one after the other, and an idle folder keeps its branch.
- **Where it stops.** The review command asks before any reviewer starts. With nobody there, nothing is paid, and the refusal names the command that helps.
- **Not known lets the review start.** A host or a machine that is off must not stop every review. The round keeps the reason, and the director's morning line counts these rounds.
- **On the board** an open pull request that nobody works on shows "No lane", and an agent named for it counts as its ticket's lane, so the board doesn't ask for a second one.

## Risks / Trade-offs

- **[A machine sends made-up reviewer answers]** → Accepted on one person's machines. The texts are stored and can be read.
- **[An orchestrator leaves a finding out]** → A run whose findings nobody recorded counts as unanswered, so an empty list has to be recorded by somebody. A single finding left out of the list stays possible: a reviewer's answer has only its verdict in a line a program can read. The stored text makes that gap visible.
- **[An agent switches the GitHub rule off with an admin login]** → CAI-4804 has to be done before task 5.4. Until then the ledger stops mistakes, not an agent that wants around it.
- **[A cleared commit merges while the host is down]** → The merge command stops, because it gets no answer. On GitHub's own page the button still works for a commit that had every proof when it was judged; no check can prevent that.
- **[The host is down, so its page is too]** → The line "Ledger can't be read, merges wait" shows only while the host runs. On GitHub the check stays open, which says the same.
- **[The ledger breaks and its own repair can't merge]** → The host goes back to the Cairn version before, and the repair then merges the normal way with the rule still on. Task 5.4 is done only when that was tried once. The rule itself belongs to the operator on GitHub. Cairn offers no switch for it and doesn't count it as a way back, and the page shows when it is off.
- **[Private repositories]** → GitHub refuses single checks there to the kind of key Cairn holds today. They read "not read" until Cairn's app is connected.
- **[A repository with a merge queue]** → GitHub then checks a commit of its own that no reviewer has seen. The reading says when a pull request is in a queue and which required checks only the queue brings; the ledger judges the pull request's own head and waits for the rest.
- **[GitHub skips a required check]** → GitHub lets it pass, also when the job was skipped because an earlier one failed. The ledger waits and says "skipped". The trial counts these apart, without drafts, and the operator decides with those numbers.
- **[Two models are wrong together about a design decision]** → The operator gets a question they didn't need, sees their words beside the quoted line, and lifts the stop. Each of these stops is recorded like the others.
- **[A conversation is gone, so its words can't be read]** → The entry says "could not be read", never "not said", and stops nothing. A result that was found stays, with its time.
- **[Too many wrong stops]** → Nothing stops before the trial, except work against a design decision and a review for a pull request that nobody works on. A stop that nearly always gets lifted is removed.

## Migration Plan

1. Record and read (tasks 1.1 to 1.3, 2.1 to 2.4, 3.1, 3.5). Nothing changes for anybody who merges.
2. The answer, its check on GitHub and lifting a stop, all visible and stopping nothing. Two things stop earlier: work against a design decision as soon as 9.2 and 9.4 are live, and a review for a pull request that nobody works on as soon as 11.3 is live.
3. The last 200 merges run through the part about required checks. They have no stored reviews, so for that part the count starts with the first stored one. Then it only watches, with one planted mistake every day.
4. Once the condition of decision 12 is met, the operator makes the check required, one repository at a time, a private one only once its checks can be read by name, and switches on the refusal at a start.

Way back: until step 4 only two things stop. The operator can lift each stop against a design decision, and a review starts as soon as an agent is named for its pull request. After it, the host goes back to the version before. The records stay.

A person who installs Cairn gets step 2. They switch the stops on themselves. Work against a design decision stops only once they have such a decision in the ledger.
