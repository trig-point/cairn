# Tasks

Rows are in the order of the work. Every ticket names the merged Gemini, Codex or Claude pull request that it copies, and what Muse forces to be different. The gateway part (CAI-7311, CAI-7320, CAI-7321) is in the change `provider-settings`.

## 1. Cairn starts a Muse lane

- [x] 1.1 CAI-2673 The contract knows the Muse agent kind
- [x] 1.2 CAI-2674 A Muse lane launches from Cairn with a session that Cairn creates and binds (depends on: 1.1)
- [x] 1.3 CAI-7420 On a Mac, Cairn never closes a pane where Muse runs, and never resumes a held conversation
- [x] 1.4 CAI-7634 The lane check lets a Muse lane build standard and mechanical tickets

## 2. Cairn knows which conversation a Muse agent is in

- [x] 2.1 CAI-2684 On a Mac, a Muse row carries the conversation its pane holds (depends on: 1.3, 1.2)
- [ ] 2.2 CAI-7419 On Windows, Cairn knows which conversation a Muse pane holds (depends on: 2.1)
  - Waits for: CAI-7058, the same reading for Gemini on Windows, is merged.
- [x] 2.4 CAI-7421 When a Mac is the host, its own Muse agents also show their conversation (depends on: 2.1)
- [ ] 2.5 CAI-7839 After a connector restart, a Muse row shows the right conversation from the first moment (depends on: 2.4)
  - Waits for its trigger: somebody was misled by a wrong or missing conversation right after a connector restart.
- [x] 2.6 CAI-7846 A Muse agent in any permission mode gets its first brief (depends on: 2.1)
- [ ] 2.7 CAI-7931 cairn lane start --kind muse fails on a Mac with "retained session not found: session <id> has no saved log" (depends on: 2.1)

## 3. A Muse agent starts, returns and switches like the others

- [x] 3.1 CAI-7418 A Muse agent on a Mac can start in bypass and shows the Bypass mark (depends on: 2.1, 2.4)
- [x] 3.2 CAI-7318 Cairn shows a Muse agent's model and effort, offers the machine's models and keeps both for a resume (depends on: 1.4, 2.1)
- [x] 3.3 CAI-7316 Cairn chooses the machine for a Muse lane (depends on: 2.1)
- [ ] 3.4 CAI-7317 Muse agents come back with their conversation after Herdr restarts (depends on: 2.1)
- [ ] 3.5 CAI-7319 The permission mode of a running Muse agent can be switched (depends on: 2.1)
- [x] 3.6 CAI-7850 A Muse agent can be started as an orchestrator too

## 4. A Muse agent's chat, questions and forms on the page

- [x] 4.1 CAI-2676 The chat shows a Muse agent's conversation (depends on: 1.1)
- [x] 4.2 CAI-2677 The spawn form, past conversations and command list offer Muse (depends on: 4.1, 1.2, 2.1)
- [x] 4.3 CAI-2678 Muse chat shows full tool output on request (depends on: 4.1)
- [x] 4.5 CAI-7810 Past Muse conversations are listed on the page and can be resumed, as for Gemini (depends on: 4.1, 2.1)

## Keel

```json keel
{
  "version": 1,
  "next": ["2.1", "3.1", "3.2", "3.3", "3.4", "2.2", "4.1", "4.2"],
  "tasks": [
    { "task": "1.1", "ticket": "CAI-2673", "noPr": null, "dependsOn": [], "complexity": null, "gate": "none" },
    { "task": "1.2", "ticket": "CAI-2674", "noPr": null, "dependsOn": ["1.1"], "complexity": null, "gate": "none" },
    { "task": "1.3", "ticket": "CAI-7420", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "1.4", "ticket": "CAI-7634", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.1", "ticket": "CAI-2684", "noPr": null, "dependsOn": ["1.3", "1.2"], "complexity": "judgment", "gate": "none" },
    { "task": "2.2", "ticket": "CAI-7419", "noPr": null, "dependsOn": ["2.1"], "waitsFor": "CAI-7058, the same reading for Gemini on Windows, is merged.", "complexity": "judgment", "gate": "none" },
    { "task": "2.4", "ticket": "CAI-7421", "noPr": null, "dependsOn": ["2.1"], "complexity": "standard", "gate": "none" },
    { "task": "2.5", "ticket": "CAI-7839", "noPr": null, "dependsOn": ["2.4"], "waitsFor": "Its trigger: somebody was misled by a wrong or missing conversation right after a connector restart.", "complexity": "standard", "gate": "none" },
    { "task": "2.6", "ticket": "CAI-7846", "noPr": null, "dependsOn": ["2.1"], "complexity": "standard", "gate": "none" },
    { "task": "2.7", "ticket": "CAI-7931", "noPr": null, "dependsOn": ["2.1"], "complexity": "standard", "gate": "none" },
    { "task": "3.1", "ticket": "CAI-7418", "noPr": null, "dependsOn": ["2.1", "2.4"], "complexity": "judgment", "gate": "none" },
    { "task": "3.2", "ticket": "CAI-7318", "noPr": null, "dependsOn": ["1.4", "2.1"], "complexity": "standard", "gate": "none" },
    { "task": "3.3", "ticket": "CAI-7316", "noPr": null, "dependsOn": ["2.1"], "complexity": "standard", "gate": "none" },
    { "task": "3.4", "ticket": "CAI-7317", "noPr": null, "dependsOn": ["2.1"], "complexity": "judgment", "gate": "none" },
    { "task": "3.5", "ticket": "CAI-7319", "noPr": null, "dependsOn": ["2.1"], "complexity": "judgment", "gate": "none" },
    { "task": "3.6", "ticket": "CAI-7850", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.1", "ticket": "CAI-2676", "noPr": null, "dependsOn": ["1.1"], "complexity": "standard", "gate": "none" },
    { "task": "4.2", "ticket": "CAI-2677", "noPr": null, "dependsOn": ["4.1", "1.2", "2.1"], "complexity": "standard", "gate": "none" },
    { "task": "4.3", "ticket": "CAI-2678", "noPr": null, "dependsOn": ["4.1"], "complexity": "standard", "gate": "none" },
    { "task": "4.5", "ticket": "CAI-7810", "noPr": null, "dependsOn": ["4.1", "2.1"], "complexity": "standard", "gate": "none" }
  ]
}
```
