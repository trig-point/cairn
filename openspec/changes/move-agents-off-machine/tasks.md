Version 1, as the operator approved it on Dec 25, 2026. Credit Genie's lanes never leave the host Mac. A lane of version 1 runs Claude or Codex; Gemini follows after CAI-7051 and is reported as not moved until then. This is the one plan of the project "Agent status, connections and moving lanes". Mutation testing is paused until Web V1 ships.

Moving agents between machines, and agents that report their own state, wait for version 1.0.0. Their tickets stand in the Linear project Known issues under CAI-7698, with their order as "blocked by" relations.

## 1. Each machine has a mode, and the host remembers every step of a move

- [x] 1.1 CAI-4162 Persist bulk move progress and recovery evidence
  - Build on the sidecar's durable state and authenticated connector request/reply patterns. Record operation and attempt IDs, source inventory under its durable managed-admission hold with earlier starts and resumes settled, and step evidence from the participant that performed the action. Prove lost first replies, competing moves, restart recovery, an unreadable source and admission races.

## 4. The page shows each agent's model and effort as they are now

- [x] 4.13 CAI-4628 The page shows the model and effort of an agent's last answer, and "at start" only before the first one (merged: #1244)

## 6. The page stays connected, and every lost connection says why

- [x] 6.1 CAI-5138 Cairn Web and the host record every transport drop with its cause, the hop that failed and its duration.
- [ ] 6.2 CAI-5140 A transport drop shorter than 5 seconds that reconnects cleanly never shows in Cairn Web (depends on: 6.1).
  The home page and the notice. The agent page follows in 6.5.
- [x] 6.3 CAI-7642 The host writes one line when a page's connection ends: code, reason, who closed it, age and browser (merged: #1283)
- [x] 6.4 CAI-8278 While a machine's short connection loss is being bridged, the chat and Fleet Health say the same as the agent list (merged: #1849)
- [ ] 6.5 CAI-8342 The agent page draws from one display picture during a short drop, so its row, header and keys don't move (depends on: 6.2)
- [ ] 6.6 CAI-8312 Whoever is in Chat stays in Chat during a short drop, whether the browser loses the host or the host loses the machine (depends on: 6.5)
- [ ] 6.7 CAI-8316 Named groups, the Terminals list, the operator asks row and the update check stay quiet during a short drop between browser and host (depends on: 6.2)

## 7. An agent that stands still goes on by itself, or its orchestrator knows why

- [x] 7.4 CAI-7680 On a Mac an agent that stopped on an API error goes on after one minute, prompted by the watchdog
- [x] 7.5 CAI-7681 The watchdog also runs on jetragon and the UM870, as a Windows task (depends on: 7.4)
- [x] 7.6 CAI-7700 Cairn knows how each agent's last turn ended, an API error included (merged: #1338)
- [x] 7.7 CAI-7701 A prompt can be sent on condition: it is typed only if the agent still stands at the same failed turn with an empty input line (depends on: 7.6) (merged: #1367)
- [x] 7.8 CAI-7702 The agent's page says that it continued after an API error, or why it stands still (depends on: 7.13) (merged: #1600)
- [x] 7.9 CAI-7703 The watchdog in agent-config loses its part for API errors (depends on: 7.13) (merged: agent-config#970)
- [ ] 7.10 CAI-7678 OPS (no PR): an agent that stopped on an API error goes on by itself, shown on the host and one other machine (depends on: 7.8, 7.9, 7.13)
- [ ] 7.11 CAI-7679 Cairn looks at every agent for the usual reasons to stand still, fixes what has a fixed cure, and names the rest (depends on: 7.14, 7.15, 7.16, 7.17)
  Cover ticket; built in 7.14 to 7.17.
- [x] 7.12 CAI-7733 The host lets an agent that stopped on an API error go on, with saved tries, when the setting is on (depends on: 7.7) (merged: #1395)
- [x] 7.13 CAI-7734 One notice says that an agent stands still after an API error, to its orchestrator, its director or the operator (depends on: 7.12) (merged: #1561)
- [ ] 7.14 CAI-8351 Cairn knows when a pull request's checks are finished, and notes for one day which agent it would wake (depends on: 7.13)
- [ ] 7.15 CAI-8352 Cairn wakes an agent once when its pull request's checks are finished, so no agent keeps asking GitHub (depends on: 7.14)
- [ ] 7.16 CAI-8353 Cairn keeps a list of every agent that stood still for more than 15 minutes, with the reason, and the director can read it (depends on: 7.14)
- [ ] 7.17 CAI-8354 Fleet Health shows which agents stood still today, why, and what Cairn did (depends on: 7.16)

## 9. A Gemini agent comes back in its own pane and conversation

- [x] 9.2 CAI-7068 A Gemini agent's permission switch is saved first too, so it comes back when it ends late. (merged: #1355)

## 10. Agents on the M1 reach Linear and the other machines

- [ ] 10.1 CAI-5875 OPS (no PR): Claude and Codex lanes on the M1 can read Linear. Waits: The operator signs in to Linear once for Claude and once for Codex on the M1.
- [ ] 10.2 CAI-5872 OPS (no PR): the M1 has an SSH config, so the machine check reaches the Windows host by name. Waits: The operator allows a key and an Access token entry for the M1.

## 11. Every agent that has ended can be started again from the page

- [x] 11.1 CAI-7809 An agent started by command without a ticket, an orchestrator for example, shows in "Recently closed" and can be started again from there (merged: #1462)

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "CAI-4162", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "4.13", "ticket": "CAI-4628", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.1", "ticket": "CAI-5138", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.2", "ticket": "CAI-5140", "noPr": null, "dependsOn": ["6.1"], "complexity": "standard", "gate": "none" },
    { "task": "6.3", "ticket": "CAI-7642", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.4", "ticket": "CAI-8278", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.5", "ticket": "CAI-8342", "noPr": null, "dependsOn": ["6.2"], "complexity": "standard", "gate": "none" },
    { "task": "6.6", "ticket": "CAI-8312", "noPr": null, "dependsOn": ["6.5"], "complexity": "standard", "gate": "none" },
    { "task": "6.7", "ticket": "CAI-8316", "noPr": null, "dependsOn": ["6.2"], "complexity": "standard", "gate": "none" },
    { "task": "7.4", "ticket": "CAI-7680", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "7.5", "ticket": "CAI-7681", "noPr": null, "dependsOn": ["7.4"], "complexity": "standard", "gate": "none" },
    { "task": "7.6", "ticket": "CAI-7700", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "7.7", "ticket": "CAI-7701", "noPr": null, "dependsOn": ["7.6"], "complexity": "judgment", "gate": "none" },
    { "task": "7.8", "ticket": "CAI-7702", "noPr": null, "dependsOn": ["7.13"], "complexity": "standard", "gate": "none" },
    { "task": "7.9", "ticket": "CAI-7703", "noPr": null, "dependsOn": ["7.13"], "complexity": "standard", "gate": "none" },
    { "task": "7.10", "ticket": "CAI-7678", "noPr": "OPS", "dependsOn": ["7.8", "7.9", "7.13"], "complexity": "judgment", "gate": "none" },
    { "task": "7.11", "ticket": "CAI-7679", "noPr": "OPS", "dependsOn": ["7.14", "7.15", "7.16", "7.17"], "complexity": "judgment", "gate": "none" },
    { "task": "7.12", "ticket": "CAI-7733", "noPr": null, "dependsOn": ["7.7"], "complexity": "judgment", "gate": "none" },
    { "task": "7.13", "ticket": "CAI-7734", "noPr": null, "dependsOn": ["7.12"], "complexity": "judgment", "gate": "none" },
    { "task": "7.14", "ticket": "CAI-8351", "noPr": null, "dependsOn": ["7.13"], "complexity": "judgment", "gate": "none" },
    { "task": "7.15", "ticket": "CAI-8352", "noPr": null, "dependsOn": ["7.14"], "complexity": "judgment", "gate": "none" },
    { "task": "7.16", "ticket": "CAI-8353", "noPr": null, "dependsOn": ["7.14"], "complexity": "judgment", "gate": "none" },
    { "task": "7.17", "ticket": "CAI-8354", "noPr": null, "dependsOn": ["7.16"], "complexity": "standard", "gate": "none" },
    { "task": "9.2", "ticket": "CAI-7068", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "10.1", "ticket": "CAI-5875", "noPr": "OPS", "dependsOn": [], "waitsFor": "The operator signs in to Linear once for Claude and once for Codex on the M1.", "complexity": "standard", "gate": "none" },
    { "task": "10.2", "ticket": "CAI-5872", "noPr": "OPS", "dependsOn": [], "waitsFor": "The operator allows a key and an Access token entry for the M1.", "complexity": "standard", "gate": "none" },
    { "task": "11.1", "ticket": "CAI-7809", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" }
  ]
}
```
