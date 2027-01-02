# Tasks

Each checkbox maps to one pull request, except the ones marked OPS or SPIKE.

## 1. An agent's page

- [x] 1.1 Send a message to a working agent now or queue it, as the sender asks (CAI-7400) (merged: #1161)
  The contract, the host and the agent's machine. The page follows in 1.2. Tests: each agent program gets the key it understands; a program without a way for it is refused by name.
- [x] 1.2 The page offers "Send now" and "Queue" while an agent works (CAI-4662) (merged: #1286)
  Tests: each choice sends its own request; a queued message reads as queued until the agent reports it.
- [x] 1.3 Start a new conversation in the same agent, after a question (CAI-4664) (merged: #1194)
  Tests: nothing is sent before the answer; the page shows the new conversation only once the agent reports it.
- [x] 1.4 Switch a running Claude or Codex agent's model for this session (CAI-4653) (merged: #1342)
  It changes the same part of the page as 1.3. Tests: the switch saves no new default; the new model reads as pending until the agent reports it.
- [x] 1.4b Switch a running Gemini agent's model, with a restart in the same conversation (CAI-7663) (merged: #1461)
  Tried on Dec 27, 2026: Gemini's own switch also changes the default of the whole computer. The operator gets 1.4, 1.4b and 1.4c together.
- [ ] 1.4c The page picks another model for a running Gemini agent, and shows how the restart went (CAI-7758)
- [x] 1.4d After a Gemini agent's model switch the row says "changing" until the new model answered (CAI-7794) (merged: #1836)
- [x] 1.4e A Gemini agent that didn't come back after a model switch can be started with its old model (CAI-8281) (merged: #1851)
- [ ] 1.4f OPS (no PR): a real Gemini agent gets another model from its page, shows "changing" until it answers, and goes back to the old model after a failed start (CAI-8280)
- [x] 1.5 Turn fast mode on or off for a running Codex agent (CAI-4665) (merged: #1778)
  Tried on Dec 27, 2026: Codex's own switch changes the default of the whole computer. So the agent is restarted in the same conversation, as in 1.4b, and the default stays.
- [x] 1.6 Keep one terminal size for an agent that is viewed from several devices (CAI-3544) (merged: #1278)
  A setting per agent, off at first. Tests: with it on, a phone and a computer see the same screen and the terminal is not resized.
- [x] 1.6b The page switches the fixed size on and off, and a phone shows the whole width (CAI-7639) (merged: #1365)
- [x] 1.7 The terminal view drops the message box (CAI-2512) (merged: #1452)
  It stays in the chat view. Stop moves to the top of the terminal view.
- [x] 1.10 The agent's machine sends /compact only behind a confirmed handoff, and reports what it saw in the conversation (CAI-7769) (merged: #1427)
  The contract and the agent's machine. Tests: no confirmation, a refused one and a late one each send nothing.
- [x] 1.11 Compact has the agent bring its handoff up to date and confirm it first, and only then compacts (CAI-7751) (merged: #1774)
  The host, the page and the tool. Follows 1.10.
- [ ] 1.12 Model, Compact and New conversation on the agent page say why they are off, and Model shows the agent's present model (CAI-8303)
- [ ] 1.13 A message canceled in the chat stays out of the message box, and comes back only when the person presses Edit on it (CAI-8341)

## 2. The start form

- [x] 2.1 Offer the effort levels of the chosen model, not of the agent kind (CAI-5684) (merged: #1459)
  Today the form can offer a pair that the agent program rejects. The form shows only the levels that the chosen model accepts.
- [ ] 2.2 Bypass permissions and Resume on the start form (CAI-2434)
  The code and its tests are on main, so nothing is left to build. One check on the live page is left: a conversation that is open in another terminal is refused and no agent is created. The other checks passed; the ticket has the evidence.
- [x] 2.3 The form offers "Orchestrator" as the role, so a new orchestrator needs no restart (CAI-7778) (merged: #1424)
  Tests: the agent has the role from its first message; a refused start says why and leaves no agent behind.

## 3. The fleet's pages

- [x] 3.1 The Overview and the start page use the fleet rail's words (CAI-7168) (merged: #1466)
  One rule with one owner in the code. A lane with an open pull request reads "in PR" on every page.
- [x] 3.2 The wide Fleet page shows the groups of the fleet rail, in the same order (CAI-5557) (merged: #1419)
- [ ] 3.3 SPIKE (no PR): a proposal for a new Fleet Health page, for the operator to pick (CAI-4504)
  Two or three pictures of a calmer page, problems first. Nothing is built before the operator picks one.
- [x] 3.6 On a narrow screen the Fleet page scrolls only its list, and no empty page follows below it (CAI-7757) (merged: #1405)
- [x] 3.7 "Stuck starts" moves from the home page to Settings (CAI-7762) (merged: #1426)
- [x] 3.8 Fleet identifies lanes waiting for a merge batch (CAI-8206) (merged: #1793)

## 4. Asks and answers

- [ ] 4.1 The answer box on the Operator asks page takes images (CAI-7148)
  The code is on main.

## 5. Notifications

- [ ] 5.8 OPS (no PR): a failed and a missing install check each reach the operator's phone (CAI-4570)

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "CAI-7400", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.2", "ticket": "CAI-4662", "noPr": null, "dependsOn": ["1.1"], "complexity": "standard", "gate": "none" },
    { "task": "1.3", "ticket": "CAI-4664", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.4", "ticket": "CAI-4653", "noPr": null, "dependsOn": ["1.3"], "complexity": "standard", "gate": "none" },
    { "task": "1.4b", "ticket": "CAI-7663", "noPr": null, "dependsOn": ["1.4"], "complexity": "judgment", "gate": "none" },
    { "task": "1.4c", "ticket": "CAI-7758", "noPr": null, "dependsOn": ["1.4b", "1.4d", "1.4e", "1.12"], "complexity": "standard", "gate": "none" },
    { "task": "1.4d", "ticket": "CAI-7794", "noPr": null, "dependsOn": ["1.4b"], "complexity": "judgment", "gate": "none" },
    { "task": "1.4e", "ticket": "CAI-8281", "noPr": null, "dependsOn": ["1.4d"], "complexity": "judgment", "gate": "none" },
    { "task": "1.4f", "ticket": "CAI-8280", "noPr": "OPS", "dependsOn": ["1.4c", "1.4e"], "complexity": "standard", "gate": "none" },
    { "task": "1.5", "ticket": "CAI-4665", "noPr": null, "dependsOn": ["1.4b"], "complexity": "standard", "gate": "none" },
    { "task": "1.6", "ticket": "CAI-3544", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.6b", "ticket": "CAI-7639", "noPr": null, "dependsOn": ["1.6"], "complexity": "standard", "gate": "none" },
    { "task": "1.7", "ticket": "CAI-2512", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.10", "ticket": "CAI-7769", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "1.11", "ticket": "CAI-7751", "noPr": null, "dependsOn": ["1.10"], "complexity": "judgment", "gate": "none" },
    { "task": "1.12", "ticket": "CAI-8303", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.13", "ticket": "CAI-8341", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.1", "ticket": "CAI-5684", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.2", "ticket": "CAI-2434", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none", "waitsFor": "The coordinated host switch is done and an agent has an approved, signed-in browser for the live page." },
    { "task": "2.3", "ticket": "CAI-7778", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.1", "ticket": "CAI-7168", "noPr": null, "dependsOn": ["3.2"], "complexity": "standard", "gate": "none" },
    { "task": "3.2", "ticket": "CAI-5557", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.3", "ticket": "CAI-4504", "noPr": "SPIKE", "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "3.6", "ticket": "CAI-7757", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.7", "ticket": "CAI-7762", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.8", "ticket": "CAI-8206", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.1", "ticket": "CAI-7148", "noPr": null, "dependsOn": [], "waitsFor": "The operator answers a real ask with a picture, once on a computer and once on a phone.", "complexity": "judgment", "gate": "none" },
    { "task": "5.8", "ticket": "CAI-4570", "noPr": "OPS", "dependsOn": [], "waitsFor": "The operator says yes to two test alerts.", "complexity": "mechanical", "gate": "none" }
  ]
}
```
