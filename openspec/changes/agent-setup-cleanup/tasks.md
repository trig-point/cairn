Each task is one Linear ticket in the project "Agent setup cleanup" and lands in one pull request in agent-config.

## 1. GitHub is the gate for public repositories

- [x] 1.1 CAI-7627: the instructions ask only for the touched test files before a push to a public repository, in one place, with a test that fails when a wider order comes back
- [x] 1.2 CAI-7628: the benchmark of Cairn's old push check goes, with its test and its entries
- [ ] 1.3 CAI-7755: the rules say that Cairn's push hook checks the changed files, and that nobody runs lint by hand
  - CAI-7749 adds those checks to the hook and comes first. A "blocked by" link in Linear holds this ticket until then.

## 2. One key for a machine without a gateway

- [x] 2.1 CAI-7608: `GEMINI_API_KEY` is the one key for a machine without a gateway

## 3. Shorter skills

- [ ] 3.1 CAI-7234: the order driver's skill goes to about half its length, with the details in files that load when needed. The rules on paying stay in the skill. It is built now and merges after the driver's live test of Dec 28 and agent-config pull requests 760 and 768

## 4. The skills name the routes to Muse that exist

- [x] 4.1 CAI-7644: skills no longer say that Muse runs only through its own CLI

## 5. Whoever hands out work sees how much each AI account has left

- [ ] 5.1 CAI-7754: the director and the orchestrators see the usage of every account when they start, and check it before they say that a provider runs out (depends on: 1.3)
  - It changes the same rules file as 1.3, and that file has a word limit. CAI-7753 brings the list of accounts it shows and comes first too. A "blocked by" link in Linear holds this ticket until then.

## 6. Conversation clock and computed merge list

- [ ] 6.1 CAI-7865: agent-config: Claude, Codex and Gemini agents see the current time in their conversation, and the typed-time rule goes
- [ ] 6.2 CAI-7866: agent-config: a command lists a crew's merged pull requests, the logbook uses it, and the hand-kept merged_log goes

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "CAI-7627", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.2", "ticket": "CAI-7628", "noPr": null, "dependsOn": [], "complexity": "mechanical", "gate": "none" },
    { "task": "1.3", "ticket": "CAI-7755", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.1", "ticket": "CAI-7608", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.1", "ticket": "CAI-7234", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.1", "ticket": "CAI-7644", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.1", "ticket": "CAI-7754", "noPr": null, "dependsOn": ["1.3"], "complexity": "standard", "gate": "none" },
    { "task": "6.1", "ticket": "CAI-7865", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.2", "ticket": "CAI-7866", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" }
  ]
}
```
