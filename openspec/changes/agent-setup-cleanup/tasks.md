Each task is one Linear ticket in the project "Agent setup cleanup" and lands in one pull request in agent-config.

## 1. GitHub is the gate for public repositories

- [x] 1.1 CAI-7627: the instructions ask only for the touched test files before a push to a public repository, in one place, with a test that fails when a wider order comes back
- [ ] 1.2 CAI-7628: the benchmark of Cairn's old push check goes, with its test and its entries

## 2. Keys

- [x] 2.1 CAI-7608: `GEMINI_API_KEY` is the one key for a machine without a gateway

## 3. Shorter skills

- [ ] 3.1 CAI-7234: the order driver's skill goes to about half its length, with the details in files that load when needed. The rules on paying stay in the skill. It is built now and merges after the driver's live test of Dec 28 and agent-config pull requests 760 and 768

## 4. Muse

- [x] 4.1 CAI-7644: skills no longer say that Muse runs only through its own CLI

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "CAI-7627", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.2", "ticket": "CAI-7628", "noPr": null, "dependsOn": [], "complexity": "mechanical", "gate": "none" },
    { "task": "2.1", "ticket": "CAI-7608", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.1", "ticket": "CAI-7234", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.1", "ticket": "CAI-7644", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" }
  ]
}
```
