# Tasks

Each checkbox maps to one pull request, except the ones marked OPS or SPIKE.

## 1. An agent's page

- [ ] 1.1 Send a message to a working agent now or queue it, as the sender asks (CAI-7400)
  The contract, the host and the agent's machine. The page follows in 1.2. Tests: each agent program gets the key it understands; a program without a way for it is refused by name.
- [ ] 1.2 The page offers "Send now" and "Queue" while an agent works (CAI-4662)
  Tests: each choice sends its own request; a queued message reads as queued until the agent reports it.
- [x] 1.3 Start a new conversation in the same agent, after a question (CAI-4664) (merged: #1194)
  Tests: nothing is sent before the answer; the page shows the new conversation only once the agent reports it.
- [ ] 1.4 Switch a running Claude or Codex agent's model for this session (CAI-4653)
  It changes the same part of the page as 1.3. Tests: the switch saves no new default; the new model reads as pending until the agent reports it.
- [ ] 1.4b Switch a running Gemini agent's model, with a restart in the same conversation (CAI-7663)
  Tried on Dec 27, 2026: Gemini's own switch also changes the default of the whole computer. The operator gets 1.4 and 1.4b together.
- [ ] 1.5 Turn fast mode on or off for a running Codex agent (CAI-4665)
  Tried on Dec 27, 2026: Codex changes the default of the whole computer with it.
- [ ] 1.6 Keep one terminal size for an agent that is viewed from several devices (CAI-3544)
  A setting per agent, off at first. Tests: with it on, a phone and a computer see the same screen and the terminal is not resized.
- [ ] 1.6b The page switches the fixed size on and off, and a phone shows the whole width (CAI-7639)
- [ ] 1.7 The terminal view drops the message box (CAI-2512)
  It stays in the chat view.
- [ ] 1.8 Attach a short screen recording to a message (CAI-7133)
  The agent gets still frames of it.
- [ ] 1.9 Open an agent's folder in the operator's editor, with its live terminal inside (CAI-7126)
  The trial of the editor comes first.

## 2. The start form

- [ ] 2.1 Offer the effort levels of the chosen model, not of the agent kind (CAI-5684)
  Today the form can offer a pair that the agent program rejects.
- [ ] 2.2 Bypass permissions and Resume on the start form (CAI-2434)
  The code and its tests are on main. Three checks on the live page are left: an ended Codex conversation resumed on Windows, a Claude conversation resumed in bypass with its history, and the refusal for a conversation that is open in another terminal.

## 3. The fleet's pages

- [ ] 3.1 The Overview and the start page use the fleet rail's words (CAI-7168)
  One rule with one owner in the code.
- [ ] 3.2 The Fleet page groups agents as the operator groups them in Herdr (CAI-5557)
- [ ] 3.3 SPIKE (no PR): a proposal for a new Fleet Health page, for the operator to pick (CAI-4504)
- [ ] 3.4 A Debug log page with live fleet commands and events, without secrets (CAI-6000)
  It needs a design first.
- [ ] 3.5 The host says whether it can admit computers, and an alert comes when it can't (CAI-4571)
  Tests: a protected file with wrong rights turns the signal; one refused request for its own reason does not.

## 4. Asks and answers

- [ ] 4.1 The answer box on the Operator asks page takes images (CAI-7148)
  The code is on main.
- [ ] 4.2 The question prompt shows the agent's question and its options (CAI-3131)
- [ ] 4.3 SPIKE (no PR): an agent's sign-in request on another computer reaches the operator in the web app (CAI-2710)
  Done when a design names how each agent program signs in and what is safe to send.
- [ ] 4.4 Serve pages that agents write from one folder, read-only, on their own address (CAI-5388)

## 5. Notifications

- [ ] 5.1 Urgent asks, first part: one sender for push messages, the channel setting and its token in the vault (CAI-5141)
- [ ] 5.2 Urgent asks, second part: an urgent ask, the worker that sends it, and its badge (CAI-5142)
  Tests: a retry, a refused token, a restart in between, and no second message for one ask.
- [ ] 5.3 OPS (no PR): an urgent ask reaches the operator's phone (CAI-5134)
  It holds 5.1 and 5.2 together and closes with a real message on a phone.
- [ ] 5.4 A push message when an agent needs a person (CAI-4475)
- [ ] 5.5 A Notifications page in Settings: where messages go, which ones, quiet hours and a test (CAI-7196)
  It needs an approach check first.
- [ ] 5.6 A guide shows how to get Cairn's notifications on a phone (CAI-7198)
- [ ] 5.7 Each "Needs you" item also reaches the operator's phone and glasses (CAI-2302)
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
    { "task": "1.4b", "ticket": "CAI-7663", "noPr": null, "dependsOn": [], "waitsFor": "CAI-7062 and CAI-7068: a Gemini agent restarts in the same conversation.", "complexity": "judgment", "gate": "none" },
    { "task": "1.5", "ticket": "CAI-4665", "noPr": null, "dependsOn": [], "waitsFor": "The operator says whether a switch for one agent may change the default of the whole computer.", "complexity": "standard", "gate": "none" },
    { "task": "1.6", "ticket": "CAI-3544", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.6b", "ticket": "CAI-7639", "noPr": null, "dependsOn": ["1.6"], "complexity": "standard", "gate": "none" },
    { "task": "1.7", "ticket": "CAI-2512", "noPr": null, "dependsOn": [], "waitsFor": "The operator says where Stop and the answer field go when the box leaves the terminal view.", "complexity": "standard", "gate": "none" },
    { "task": "1.8", "ticket": "CAI-7133", "noPr": null, "dependsOn": [], "waitsFor": "Web V1 is released.", "complexity": "standard", "gate": "none" },
    { "task": "1.9", "ticket": "CAI-7126", "noPr": null, "dependsOn": [], "waitsFor": "Web V1 is released and the operator's trial of the editor has worked.", "complexity": "standard", "gate": "none" },
    { "task": "2.1", "ticket": "CAI-5684", "noPr": null, "dependsOn": [], "waitsFor": "The operator chooses how the form offers effort levels per model.", "complexity": "standard", "gate": "none" },
    { "task": "2.2", "ticket": "CAI-2434", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.1", "ticket": "CAI-7168", "noPr": null, "dependsOn": [], "waitsFor": "The operator has seen the new rail cards and says yes.", "complexity": "standard", "gate": "none" },
    { "task": "3.2", "ticket": "CAI-5557", "noPr": null, "dependsOn": [], "waitsFor": "The operator says what a group means here.", "complexity": "standard", "gate": "none" },
    { "task": "3.3", "ticket": "CAI-4504", "noPr": "SPIKE", "dependsOn": [], "waitsFor": "The operator says that a design round for this page may start.", "complexity": "judgment", "gate": "none" },
    { "task": "3.4", "ticket": "CAI-6000", "noPr": null, "dependsOn": [], "waitsFor": "Web V1 is released and a design for the page is agreed.", "complexity": "judgment", "gate": "none" },
    { "task": "3.5", "ticket": "CAI-4571", "noPr": null, "dependsOn": [], "waitsFor": "The next failure to admit a computer, or the operator's word.", "complexity": "judgment", "gate": "none" },
    { "task": "4.1", "ticket": "CAI-7148", "noPr": null, "dependsOn": [], "waitsFor": "The operator answers a real ask with a picture, once on a computer and once on a phone.", "complexity": "judgment", "gate": "none" },
    { "task": "4.2", "ticket": "CAI-3131", "noPr": null, "dependsOn": [], "waitsFor": "A source that holds the question while it is open; a hook of the agent program is the next one to try.", "complexity": "judgment", "gate": "none" },
    { "task": "4.3", "ticket": "CAI-2710", "noPr": "SPIKE", "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "4.4", "ticket": "CAI-5388", "noPr": null, "dependsOn": [], "waitsFor": "The review service and the work tracker are finished.", "complexity": "judgment", "gate": "none" },
    { "task": "5.1", "ticket": "CAI-5141", "noPr": null, "dependsOn": [], "waitsFor": "The operator's push channel and its token.", "complexity": "judgment", "gate": "none" },
    { "task": "5.2", "ticket": "CAI-5142", "noPr": null, "dependsOn": ["5.1"], "complexity": "judgment", "gate": "none" },
    { "task": "5.3", "ticket": "CAI-5134", "noPr": "OPS", "dependsOn": ["5.2"], "complexity": "judgment", "gate": "none" },
    { "task": "5.4", "ticket": "CAI-4475", "noPr": null, "dependsOn": ["5.1"], "complexity": "judgment", "gate": "none" },
    { "task": "5.5", "ticket": "CAI-7196", "noPr": null, "dependsOn": ["5.1"], "waitsFor": "Web V1 is released.", "complexity": "judgment", "gate": "none" },
    { "task": "5.6", "ticket": "CAI-7198", "noPr": null, "dependsOn": ["5.5"], "complexity": "standard", "gate": "none" },
    { "task": "5.7", "ticket": "CAI-2302", "noPr": null, "dependsOn": ["5.1"], "waitsFor": "Web V1 is released and the operator picks it up again.", "complexity": "standard", "gate": "none" },
    { "task": "5.8", "ticket": "CAI-4570", "noPr": "OPS", "dependsOn": [], "waitsFor": "The operator says yes to two test alerts.", "complexity": "mechanical", "gate": "none" }
  ]
}
```
