Each task is one Linear ticket in the project "Readiness ledger" and lands in one pull request. The crew named in a task builds it. Tasks without a ticket get one when their waits are over. A task's Linear blockers count too: 2.1 and 3.1 start after CAI-7292.

## 1. The review record

- [ ] 1.1 CAI-7433: when a pull request's panel ends, its own command stores each reviewer's answer on the host, for the exact commit (review-service-orch)
- [ ] 1.2 CAI-7436: the host counts the result from the stored answers and shows the orchestrator's own decisions beside it (review-service-orch)
- [ ] 1.3 CAI-7439: `review_record` refuses a typed verdict or result (review-service-orch)
- [ ] 1.4 The review store records for each finding that it was repaired or answered: by whom, at which commit, and the host can read it for one pull request (review-service-orch)
- [ ] 1.5 After a repair, the host picks who reads what changed since the review, never the agent that did the repair, and stores the answer (review-service-orch)

## 2. Checks and fresh reads

- [ ] 2.1 CAI-7434: the host reads which checks a branch requires, and from which app (learning-orch)
- [ ] 2.2 CAI-7437: each required check is judged by name, on its newest run for the exact commit, without the ledger's own (learning-orch)
- [ ] 2.3 CAI-7440: the host reads one pull request fresh when asked, and says when each fact was read (learning-orch)

## 3. Starts

- [ ] 3.1 CAI-7435: the host asks "may this ticket start?" at every start and records what it would have refused (lanes-orch)
- [ ] 3.2 CAI-7438: the web's start form can name a ticket and shows the host's answer (lanes-orch)
- [ ] 3.3 With the stops switched on, the host refuses a start that has to wait and names what is missing (lanes-orch)
- [ ] 3.4 agent-config's lane check leaves to the host what the host now decides, and keeps the rules for model and effort (lanes-orch)

## 4. May this merge?

- [ ] 4.1 One function and its store answer "may this merge?" for one commit from the facts of 1.2, 1.4, 1.5 and 2.3, ask again when a fact changes, and show it with a command, an MCP tool and on the board
- [ ] 4.2 The answer takes the review level from the review service (the answer of CAI-5069) and checks that this much review is stored

## 5. GitHub

- [ ] 5.1 The operator connects Cairn's own GitHub app from Settings, the host keeps its key, and the readers of checks use it in private repositories
- [ ] 5.2 The app sets the answer as one check on the exact commit; while the ledger only watches, the check says what it would have stopped
- [ ] 5.3 The operator hears once when a branch's required checks change or no longer hold the ledger's
- [ ] 5.4 OPS (no PR): the operator makes the ledger's check required on GitHub, one repository at a time. Done when a planted mistake is refused by GitHub itself

## 6. Lifting a stop

- [ ] 6.1 The operator's signed-in session lifts one stop for one commit or one start, with a reason, and the page lists every lifted stop
- [ ] 6.2 The host keeps the right to lift for one named agent with its end, refuses everybody else, and gives that agent an MCP tool while it lasts
- [ ] 6.3 The switch for it stands at the very bottom of Settings, warns in a dialog, offers 1, 3, 7 or 14 days, and the page shows the name and the time left

## 7. The trial

- [ ] 7.1 OPS (no PR): the last 200 merges run through the answer. Done when every stop is sorted into right or wrong by hand and the numbers are on the project's ticket
- [ ] 7.2 One planted mistake a day goes through the ledger, and the page counts would-be stops, wrong ones and missed mistakes

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "CAI-7433", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "1.2", "ticket": "CAI-7436", "noPr": null, "dependsOn": ["1.1"], "complexity": "judgment", "gate": "none" },
    { "task": "1.3", "ticket": "CAI-7439", "noPr": null, "dependsOn": ["1.2"], "complexity": "judgment", "gate": "none", "waitsFor": "every machine runs a Cairn version whose review panel stores the answers itself" },
    { "task": "1.4", "ticket": null, "noPr": null, "dependsOn": ["1.2"], "complexity": "judgment", "gate": "none", "waitsFor": "the operator has said what a merge needs after a repaired review" },
    { "task": "1.5", "ticket": null, "noPr": null, "dependsOn": ["1.4"], "complexity": "judgment", "gate": "none", "waitsFor": "the operator has said what a merge needs after a repaired review" },
    { "task": "2.1", "ticket": "CAI-7434", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.2", "ticket": "CAI-7437", "noPr": null, "dependsOn": ["2.1"], "complexity": "judgment", "gate": "none" },
    { "task": "2.3", "ticket": "CAI-7440", "noPr": null, "dependsOn": ["2.2"], "complexity": "judgment", "gate": "none" },
    { "task": "3.1", "ticket": "CAI-7435", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "3.2", "ticket": "CAI-7438", "noPr": null, "dependsOn": ["3.1"], "complexity": "standard", "gate": "none" },
    { "task": "3.3", "ticket": null, "noPr": null, "dependsOn": ["3.1", "6.1"], "complexity": "judgment", "gate": "none", "waitsFor": "the operator has said when the ledger starts to stop work" },
    { "task": "3.4", "ticket": null, "noPr": null, "dependsOn": ["3.3"], "complexity": "standard", "gate": "none" },
    { "task": "4.1", "ticket": null, "noPr": null, "dependsOn": ["1.4", "1.5", "2.3"], "complexity": "judgment", "gate": "none", "waitsFor": "the operator has said what a merge needs after a repaired review" },
    { "task": "4.2", "ticket": null, "noPr": null, "dependsOn": ["4.1"], "complexity": "judgment", "gate": "none" },
    { "task": "5.1", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "5.2", "ticket": null, "noPr": null, "dependsOn": ["4.2", "5.1"], "complexity": "judgment", "gate": "none" },
    { "task": "5.3", "ticket": null, "noPr": null, "dependsOn": ["2.1"], "complexity": "standard", "gate": "none" },
    { "task": "5.4", "ticket": null, "noPr": "OPS", "dependsOn": ["5.2", "5.3", "6.1", "7.1", "7.2"], "complexity": "judgment", "gate": "none", "waitsFor": "the operator has said when the ledger starts to stop work, and no lane machine holds an admin login (CAI-4804)" },
    { "task": "6.1", "ticket": null, "noPr": null, "dependsOn": ["4.1"], "complexity": "judgment", "gate": "none" },
    { "task": "6.2", "ticket": null, "noPr": null, "dependsOn": ["6.1"], "complexity": "judgment", "gate": "none" },
    { "task": "6.3", "ticket": null, "noPr": null, "dependsOn": ["6.2"], "complexity": "standard", "gate": "none" },
    { "task": "7.1", "ticket": null, "noPr": "OPS", "dependsOn": ["4.2"], "complexity": "standard", "gate": "none" },
    { "task": "7.2", "ticket": null, "noPr": null, "dependsOn": ["5.2"], "complexity": "standard", "gate": "none" }
  ]
}
```
