Each task is one Linear ticket in the project "Readiness ledger" and lands in one pull request. The first version is everything except 3.2, 6.2 and 6.3; those last two get their tickets after it. The crew named in a task builds it. A task's Linear blockers count too: 2.1 and 3.1 start after CAI-7292.

## 1. The review record

- [ ] 1.1 CAI-7433: when a pull request's panel ends, its own command stores each reviewer's answer on the host, for the exact commit (review-service-orch)
- [ ] 1.2 CAI-7436: the host counts the result from the stored answers, by a rule that one login can meet, Claude, Codex or Gemini, shows the orchestrator's own decisions beside it, and the board and the daily report read that count (review-service-orch)
- [ ] 1.3 CAI-7439: `review_record` refuses a typed verdict or result (review-service-orch)
- [ ] 1.5 CAI-7518: after a repair, one model that isn't the author's reads what changed since the review, and the host stores one receipt, pass or fail (review-service-orch)
- [ ] 1.6 CAI-7455: agent-config's review scripts send only what an agent decided about findings, and read the result from the host's count (review-service-orch)
- [x] 1.7 CAI-7450: a review leaves named files out of the patch and still runs on the pull request's real commit (review-service-orch)

## 2. Checks and fresh reads

- [ ] 2.1 CAI-7434: the host reads which checks a branch requires, and from which app (learning-orch)
- [ ] 2.2 CAI-7437: each required check is judged by name, on its newest run for the exact commit, without the ledger's own (learning-orch)
- [ ] 2.3 CAI-7440: the host reads one pull request fresh when asked, and says when each fact was read (learning-orch)

## 3. Starts

- [ ] 3.1 CAI-7435: the host asks "may this ticket start?" at every start and records what it would have refused (lanes-orch)
- [ ] 3.2 CAI-7438, after the first version: the web's start form can name a ticket and shows the host's answer (lanes-orch)
- [ ] 3.3 CAI-7526: the operator's switch for starts in Settings: with it on, the host refuses a start that has to wait and names what is missing (lanes-orch). It is used under the same condition as 5.4
- [ ] 3.4 CAI-7527, before that switch is used: agent-config's lane check leaves to the host what the host now decides, or it would still refuse a start the operator has let through. It keeps the rules for model and effort (lanes-orch)

## 4. May this merge?

- [ ] 4.1 CAI-7520: one function and its store answer "may this merge?" for one commit from the facts of 1.2, 1.5 and 2.3 and the lifted stops of 6.1, and ask again when a fact changes or a read failed. The command and the MCP tool of 2.3 give the answer
- [ ] 4.2 CAI-7521: the answer takes the review level from the review service (the answer of CAI-5069) and checks that this much review is stored
- [ ] 4.3 CAI-7522: the board shows the answer with its reasons, including without Linear and for pull requests without a ticket, and says for each repository whether GitHub requires the ledger's check. The list of covered repositories and their open pull requests comes from 4.1 (learning-orch)
- [ ] 4.4 CAI-7528: a Cairn command merges one pull request: it asks the ledger right before and, where the stops are on, merges only with "may merge". Where GitHub's plan can't require a check, the operator switches the stops on for that repository in Cairn
- [ ] 4.5 CAI-7529: agent-config's merge script calls that command
- [ ] 4.6 CAI-7533: the operator lifts a stop beside the pull request on the board (learning-orch)
- [ ] 4.7 CAI-7534: wherever the stops are on, the board's step to merge follows the ledger's answer (learning-orch)

## 5. GitHub

- [ ] 5.1 CAI-7503: the host creates Cairn's own GitHub app from GitHub's prepared form, and keeps its key
- [ ] 5.2 CAI-7523: the app sets the answer as one check on the exact commit, for every open pull request of a covered branch, with or without a ticket; while the ledger only watches, the check has another name and says what it would have stopped. It reads through the app's own GitHub limit and names how often
- [ ] 5.3 CAI-7530: the readers of checks use the app in private repositories
- [ ] 5.4 CAI-7531, OPS (no PR): the operator makes the ledger's check required on GitHub, one repository at a time, a private one only after 5.3 and only where GitHub's plan offers it. Done when GitHub itself refuses a planted mistake under the login the lanes use, lets a clear pull request without a ticket through, and when a host with a broken ledger was brought back once with the rule still on
- [ ] 5.5 CAI-7536: the operator creates, installs and removes that app from Settings. Done when the real form reached GitHub from a real host; GitHub making the app is 5.6
- [ ] 5.6 CAI-7578, OPS (no PR): the operator creates the real app once in Settings, and an agent proves its key on a throwaway repository right after

## 6. Lifting a stop

- [ ] 6.1 CAI-7519: the operator's signed-in session lifts one stop for one commit or one start, with a reason; the host stores it with the reasons it covers, and the page lists every lifted stop
- [ ] 6.2 The host keeps the right to lift for one named agent with its end, refuses everybody else, and gives that agent an MCP tool while it lasts
- [ ] 6.3 The switch for it stands at the very bottom of Settings, warns in a dialog, offers 1, 3, 7 or 14 days, and the page shows the name and the time left

## 7. The trial

- [ ] 7.1 CAI-7524, OPS (no PR): the last 200 merges run through the part about required checks. Done when every stop is sorted into right or wrong by hand and the numbers are on the project's ticket
- [ ] 7.2 CAI-7525: once a day a throwaway pull request in a test repository goes through the ledger without its review and is closed again, and the page counts would-be stops, wrong ones and missed mistakes over the last 200 merges against the operator's condition

## 8. One computer, one login

- [ ] 8.1 CAI-7472: Claude Opus reviews pull requests where no other company's reviewer is set up. The operator said yes on Dec 27 (review-service-orch)
- [ ] 8.2 CAI-7471: a reviewer that isn't set up is named as such and doesn't count as a missing vote (review-service-orch)
- [ ] 8.3 CAI-7459: after setup reviews are active, and setup asks for the Claude Code version that reviews need (install-ops-orch)
- [ ] 8.4 CAI-7473: Cairn brings the instructions an agent needs to start a review and record its findings (review-service-orch). The line about asking the ledger comes with 4.4
- [ ] 8.5 CAI-7502: a new host keeps its own review database from setup on, so the answers are stored (install-ops-orch)
- [ ] 8.6 CAI-7532: one plain line says that only one company reviews and what to add, at the end of setup, at a review's result and beside the ledger's answer, until a second company is set up
- [ ] 8.7 CAI-7550: setup brings short instructions for each kind of agent, and the first one says how to ask the person a question (review-service-orch). Split from 8.4, which adds its own text to them
- [ ] 8.8 CAI-7595: a second Codex model reviews pull requests where only Codex is set up (review-service-orch)
- [ ] 8.9 CAI-7596: a second Gemini model reviews pull requests where only Gemini is set up (review-service-orch). Setup with Gemini alone is CAI-7192 and CAI-7194, in the project for setup
- [ ] 8.10 CAI-7189: the Gemini reviewers run on Windows (review-service-orch)

## 9. The parent ticket

- [ ] 9.1 CAI-4138, OPS (no PR): holds the decisions and questions about the whole ledger. Done when every other task here is done

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "CAI-7433", "noPr": null, "dependsOn": ["1.7"], "complexity": "judgment", "gate": "none" },
    { "task": "1.2", "ticket": "CAI-7436", "noPr": null, "dependsOn": ["1.1"], "complexity": "judgment", "gate": "none" },
    { "task": "1.3", "ticket": "CAI-7439", "noPr": null, "dependsOn": ["1.6"], "complexity": "judgment", "gate": "none", "waitsFor": "every machine runs a Cairn version whose review panel stores the answers itself" },
    { "task": "1.5", "ticket": "CAI-7518", "noPr": null, "dependsOn": ["1.2"], "complexity": "judgment", "gate": "none" },
    { "task": "1.6", "ticket": "CAI-7455", "noPr": null, "dependsOn": ["1.2"], "complexity": "standard", "gate": "none", "waitsFor": "every machine runs a Cairn version whose review panel stores the answers itself" },
    { "task": "1.7", "ticket": "CAI-7450", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.1", "ticket": "CAI-7434", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.2", "ticket": "CAI-7437", "noPr": null, "dependsOn": ["2.1"], "complexity": "judgment", "gate": "none", "waitsFor": "the board says clear to merge once a passed review's findings are repaired and the checks are green (CAI-7365)" },
    { "task": "2.3", "ticket": "CAI-7440", "noPr": null, "dependsOn": ["1.2", "2.2"], "complexity": "judgment", "gate": "none" },
    { "task": "3.1", "ticket": "CAI-7435", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "3.2", "ticket": "CAI-7438", "noPr": null, "dependsOn": ["3.1"], "complexity": "standard", "gate": "none" },
    { "task": "3.3", "ticket": "CAI-7526", "noPr": null, "dependsOn": ["3.1", "6.1"], "complexity": "judgment", "gate": "none" },
    { "task": "3.4", "ticket": "CAI-7527", "noPr": null, "dependsOn": ["3.3"], "complexity": "standard", "gate": "none" },
    { "task": "4.1", "ticket": "CAI-7520", "noPr": null, "dependsOn": ["1.5", "2.3", "6.1"], "complexity": "judgment", "gate": "none" },
    { "task": "4.2", "ticket": "CAI-7521", "noPr": null, "dependsOn": ["4.1"], "complexity": "judgment", "gate": "none", "waitsFor": "the review service says for a change whether it needs no review, a quick one or a full one (CAI-5069)" },
    { "task": "4.3", "ticket": "CAI-7522", "noPr": null, "dependsOn": ["4.1", "8.6"], "complexity": "standard", "gate": "none" },
    { "task": "4.4", "ticket": "CAI-7528", "noPr": null, "dependsOn": ["4.2"], "complexity": "judgment", "gate": "none" },
    { "task": "4.5", "ticket": "CAI-7529", "noPr": null, "dependsOn": ["4.4"], "complexity": "standard", "gate": "none", "waitsFor": "every machine runs a Cairn version that has the merge command" },
    { "task": "4.6", "ticket": "CAI-7533", "noPr": null, "dependsOn": ["4.3", "6.1"], "complexity": "judgment", "gate": "none" },
    { "task": "4.7", "ticket": "CAI-7534", "noPr": null, "dependsOn": ["4.3"], "complexity": "judgment", "gate": "none", "waitsFor": "the board says clear to merge once a passed review's findings are repaired and the checks are green (CAI-7365)" },
    { "task": "5.1", "ticket": "CAI-7503", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "5.2", "ticket": "CAI-7523", "noPr": null, "dependsOn": ["4.1", "5.6"], "complexity": "judgment", "gate": "none" },
    { "task": "5.3", "ticket": "CAI-7530", "noPr": null, "dependsOn": ["2.2", "5.1"], "complexity": "standard", "gate": "none" },
    { "task": "5.4", "ticket": "CAI-7531", "noPr": "OPS", "dependsOn": ["4.2", "4.3", "4.5", "4.6", "4.7", "5.2", "7.1", "7.2"], "complexity": "judgment", "gate": "none", "waitsFor": "200 watched merges in a row, at most two wrong stops, every planted mistake caught, the operator's yes, no admin login on lane machines (CAI-4804), and the workflow button passed its trial (CAI-7574)" },
    { "task": "5.5", "ticket": "CAI-7536", "noPr": null, "dependsOn": ["5.1"], "complexity": "judgment", "gate": "none" },
    { "task": "5.6", "ticket": "CAI-7578", "noPr": "OPS", "dependsOn": ["5.5"], "complexity": "standard", "gate": "none" },
    { "task": "6.1", "ticket": "CAI-7519", "noPr": null, "dependsOn": ["3.1"], "complexity": "judgment", "gate": "none" },
    { "task": "6.2", "ticket": null, "noPr": null, "dependsOn": ["4.6", "6.1"], "complexity": "judgment", "gate": "none" },
    { "task": "6.3", "ticket": null, "noPr": null, "dependsOn": ["6.2"], "complexity": "standard", "gate": "none" },
    { "task": "7.1", "ticket": "CAI-7524", "noPr": "OPS", "dependsOn": ["2.2"], "complexity": "standard", "gate": "none" },
    { "task": "7.2", "ticket": "CAI-7525", "noPr": null, "dependsOn": ["4.3", "5.2"], "complexity": "standard", "gate": "none" },
    { "task": "8.1", "ticket": "CAI-7472", "noPr": null, "dependsOn": ["8.2"], "complexity": "standard", "gate": "none" },
    { "task": "8.2", "ticket": "CAI-7471", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "8.3", "ticket": "CAI-7459", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "8.4", "ticket": "CAI-7473", "noPr": null, "dependsOn": ["1.2", "8.3", "8.5", "8.7"], "complexity": "judgment", "gate": "none" },
    { "task": "8.5", "ticket": "CAI-7502", "noPr": null, "dependsOn": ["8.3"], "complexity": "standard", "gate": "none" },
    { "task": "8.6", "ticket": "CAI-7532", "noPr": null, "dependsOn": ["1.2"], "complexity": "standard", "gate": "none" },
    { "task": "8.7", "ticket": "CAI-7550", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "8.8", "ticket": "CAI-7595", "noPr": null, "dependsOn": ["8.1"], "complexity": "standard", "gate": "none" },
    { "task": "8.9", "ticket": "CAI-7596", "noPr": null, "dependsOn": ["8.1"], "complexity": "standard", "gate": "none" },
    { "task": "8.10", "ticket": "CAI-7189", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "9.1", "ticket": "CAI-4138", "noPr": "OPS", "dependsOn": ["1.3", "3.2", "3.4", "5.3", "5.4", "6.3", "8.4", "8.8", "8.9", "8.10"], "complexity": "standard", "gate": "none" }
  ]
}
```
