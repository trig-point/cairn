Each task is one Linear ticket in the project "Director tier". A PR task lands in one pull request. OPS tasks, marked in the Keel block, have no PR and end in a recorded result. A container task is an OPS row with no PR of its own: it closes when its children have landed, and its children are its prerequisites in the Keel block.

The roles and launches that wait for the trigger of CAI-5156, and what else waits for an event or for version 1.0.0, stand in the Linear project Known issues with their order as "blocked by" relations.

## 1. The registry holds each machine's role, and every launch is saved

- [x] 1.1 CAI-5152: registry rows carry role and crew, the fleet revocation document goes to v2, and the host's own node resolves to role host
- [x] 1.2 CAI-5153: the operator's join approval carries the node's role and crew, and admission commits them with the credential. Until 2.6, only members are admitted (merged: #14)
- [x] 1.3 CAI-5155: the plane saves every launch it dispatches, and a director or orchestrator node holds at most one launch at a time
- [x] 1.3a CAI-6319: the plane reconciles launches against registry changes and checks pane occupancy before release
- [x] 1.3b CAI-6333: the stuck-starts panel shows the release reply and keeps the row while the launch slot is still held

## 3. The crews reach the director through an inbox

- [x] 3.1 CAI-6099: agent-config orchestrators report to the director through the inbox, and the status-file stopgap goes away
- [x] 3.2 CAI-5205: an orchestrator on any machine, the host Mac included, reaches the director through a director inbox with ask routing
- [x] 3.3 CAI-5886: cairn ask get on a member machine finds an ask posted on the host, instead of "Ask not found"
- [x] 3.5 CAI-6790: agent-config sends only the Cairn crews' questions to cairn-director; an orchestrator of any other project asks the operator itself (merged: agent-config#720)
- [x] 3.6 CAI-6891: the operator picks on the asks page which orchestrators the director directs, and a listed name that no orchestrator has is shown as "Not found" (merged: #723)
- [x] 3.7 CAI-6952: the director's crew list on the asks page shows only orchestrators that are open now, without the director itself (merged: #776)
- [x] 3.8 CAI-7926: agent-config: the watchdog and the old inbox find the director by role, so a new name doesn't cut off its alerts (merged: agent-config#950)
- [ ] 3.9 CAI-7946: agent-config: test standalone import of installed Codex hook copies in CI

## 5. The operator's rulings live in one store on the host

- [x] 5.1a CAI-6612: cairn ruling and cairn director start without loading the whole CLI, so a rulings read fits a session hook on a slow machine
- [x] 5.1b CAI-5649: the hourly job that ends work-bound rulings reads a ticket of any Linear team, and one unreadable ticket no longer stops the rest
- [x] 5.1 CAI-5942: every agent-config override.mts command, the sweep, config-audit and every unavailable caller switch to the host rulings store together (merged: agent-config#567)
- [x] 5.2 CAI-5888 (container, no PR): operator rulings live in one store on the Cairn host, so a ruling made on any machine binds agents on every machine
- [x] 5.3 CAI-5810: a ruling can name a role (lane, orchestrator or director), so it reaches every orchestrator and no lane without a list of crew names (merged: agent-config#766)
- [x] 5.3a CAI-6955: the host rulings store changes the scope of an accepted ruling when the operator accepts a new card (merged: #782)
- [x] 5.3b CAI-6956: agent-config's override.mts changes the scope of an accepted ruling through preview, card and confirm (merged: agent-config#767)
- [x] 5.4 CAI-6649: the hourly rulings sweep says when it did not run (merged: agent-config#765)

## 6. Main changes only through checked pull requests, and agents hold no admin login

- [x] 6.1 CAI-4803 (OPS, no PR): a repo's main is locked with GitHub's own rules, required checks for everyone, and the operator's press as approval of new workflow text (text already in the repository is excepted)
- [ ] 6.2 CAI-4792 (container, no PR): main accepts changes only through PRs with green required checks, on any repo, with no merge bot
- [x] 6.3 CAI-4904 (OPS, no PR): a lane on each machine pushes to the operator's personal repo with the Settings token, not the admin login
- [ ] 6.4 CAI-4804 (OPS, no PR): every lane machine pushes with no-admin tokens, and the admin logins are revoked
- [ ] 6.5 CAI-4793 (container, no PR): lane machines push with a no-admin token, and agents cannot get a full GitHub login back
- [x] 6.6 CAI-4815 (OPS, no PR): CAI-4794's four changes go live together after the installed comparison
- [x] 6.7 CAI-4794 (container, no PR): only the operator can take a session away from its holder, and operator-only actions need the operator's verified Access identity

## 7. An agent's role and parent decide what it may start, move, group and send

- [x] 7.1 CAI-6169: agent-config director dispatch starts a new orchestrator top-level with no parent, and lane-start.mts accepts a no-parent orchestrator start
- [x] 7.2 CAI-5912: moving a lane, starting one without a named parent, and the Fleet groups read the director's stored role instead of guessing it from the name
- [x] 7.3 CAI-6653: the operator sets an agent's role (director, orchestrator or lane) from its menu in the agent list. The first real post with such a role is shown in 3.1 (merged: #366)
- [ ] 7.4 CAI-7610: a role set on a running agent says that a restart is needed, and a resume from the page starts the agent with that role
- [x] 7.5 CAI-7620: "Restart to apply" is a button: it restarts a Claude or Gemini agent with its new role, in the same permission mode (merged: #1422)
- [x] 7.6 CAI-7783: "Restart to apply" works for a Codex agent too: it ends and comes back in the same conversation with its new role (depends on: 7.5) (merged: #1463)
- [ ] 7.7 CAI-7934: the director closes a crew leader itself with cairn lane stop, so the operator never has to click "Kill" for an idle orchestrator
- [ ] 7.8 CAI-7935: the director has an MCP tool that closes an orchestrator of its own crews, the same as cairn lane stop (depends on: 7.7)

## 8. Logbook sweeps and clean macOS shell clears

- [ ] 8.1 CAI-7851: agent-config: a scheduled job starts a sweep of the shift logbooks at least every two weeks
- [x] 8.2 CAI-7932: on a Mac, clearing a switch pane's input line never sends Ctrl+C into a shell that is already starting a command (merged: #1555)

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "CAI-5152", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "mutation" },
    { "task": "1.2", "ticket": "CAI-5153", "noPr": null, "dependsOn": ["1.1"], "complexity": "judgment", "gate": "mutation" },
    { "task": "1.3", "ticket": "CAI-5155", "noPr": null, "dependsOn": ["1.1"], "complexity": "judgment", "gate": "mutation" },
    { "task": "1.3a", "ticket": "CAI-6319", "noPr": null, "dependsOn": ["1.3"], "complexity": "judgment", "gate": "mutation" },
    { "task": "1.3b", "ticket": "CAI-6333", "noPr": null, "dependsOn": ["1.3a"], "complexity": "standard", "gate": "none" },
    { "task": "3.1", "ticket": "CAI-6099", "noPr": null, "dependsOn": ["7.3"], "complexity": "standard", "gate": "none" },
    { "task": "3.2", "ticket": "CAI-5205", "noPr": null, "dependsOn": ["1.1", "3.1"], "complexity": "judgment", "gate": "mutation" },
    { "task": "3.3", "ticket": "CAI-5886", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "3.5", "ticket": "CAI-6790", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.6", "ticket": "CAI-6891", "noPr": null, "dependsOn": ["7.3"], "complexity": "standard", "gate": "none" },
    { "task": "3.7", "ticket": "CAI-6952", "noPr": null, "dependsOn": ["3.6"], "complexity": "standard", "gate": "none" },
    { "task": "3.8", "ticket": "CAI-7926", "noPr": null, "dependsOn": ["7.3"], "complexity": "standard", "gate": "none" },
    { "task": "3.9", "ticket": "CAI-7946", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.1a", "ticket": "CAI-6612", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "5.1b", "ticket": "CAI-5649", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.1", "ticket": "CAI-5942", "noPr": null, "dependsOn": ["5.1a", "5.1b"], "complexity": "judgment", "gate": "none" },
    { "task": "5.2", "ticket": "CAI-5888", "noPr": "OPS", "dependsOn": ["5.1"], "complexity": "judgment", "gate": "none" },
    { "task": "5.3", "ticket": "CAI-5810", "noPr": null, "dependsOn": ["5.1"], "complexity": "standard", "gate": "none" },
    { "task": "5.3a", "ticket": "CAI-6955", "noPr": null, "dependsOn": ["5.1"], "complexity": "standard", "gate": "none" },
    { "task": "5.3b", "ticket": "CAI-6956", "noPr": null, "dependsOn": ["5.3a"], "complexity": "standard", "gate": "none" },
    { "task": "5.4", "ticket": "CAI-6649", "noPr": null, "dependsOn": ["5.1"], "complexity": "standard", "gate": "none" },
    { "task": "6.1", "ticket": "CAI-4803", "noPr": "OPS", "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "6.2", "ticket": "CAI-4792", "noPr": "OPS", "dependsOn": ["6.1", "6.5"], "complexity": "judgment", "gate": "none" },
    { "task": "6.3", "ticket": "CAI-4904", "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.4", "ticket": "CAI-4804", "noPr": "OPS", "dependsOn": ["6.3"], "complexity": "judgment", "gate": "none" },
    { "task": "6.5", "ticket": "CAI-4793", "noPr": "OPS", "dependsOn": ["6.4"], "complexity": "judgment", "gate": "none" },
    { "task": "6.6", "ticket": "CAI-4815", "noPr": "OPS", "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "6.7", "ticket": "CAI-4794", "noPr": "OPS", "dependsOn": ["6.6"], "complexity": "judgment", "gate": "none" },
    { "task": "7.1", "ticket": "CAI-6169", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "7.2", "ticket": "CAI-5912", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "7.3", "ticket": "CAI-6653", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "7.4", "ticket": "CAI-7610", "noPr": null, "dependsOn": ["7.3"], "complexity": "standard", "gate": "none" },
    { "task": "7.5", "ticket": "CAI-7620", "noPr": null, "dependsOn": ["7.3"], "complexity": "standard", "gate": "none" },
    { "task": "7.6", "ticket": "CAI-7783", "noPr": null, "dependsOn": ["7.5"], "complexity": "standard", "gate": "none" },
    { "task": "7.7", "ticket": "CAI-7934", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "7.8", "ticket": "CAI-7935", "noPr": null, "dependsOn": ["7.7"], "complexity": "standard", "gate": "none" },
    { "task": "8.1", "ticket": "CAI-7851", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "8.2", "ticket": "CAI-7932", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" }
  ]
}
```
