Each task is one Linear ticket in the project "Agent setup cleanup" and lands in one pull request in agent-config.

## 1. GitHub is the gate for public repositories

- [ ] 1.1 CAI-7627: the instructions ask only for the touched test files before a push to a public repository, in one place, with a test that fails when a wider order comes back
- [ ] 1.2 CAI-7628: the benchmark of Cairn's old push check goes, with its test and its entries

## 2. Keys and the installer

- [ ] 2.1 CAI-7608: `GEMINI_API_KEY` is the one key for a machine without a gateway
- [ ] 2.2 CAI-7377: on macOS and Linux the installer leaves a person's own plain file alone, as it does on Windows

## 3. Shorter skills

- [ ] 3.1 CAI-7234: the order driver's skill goes to about half its length, with the details in files that load when needed. The rules on paying stay in the skill

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "CAI-7627", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.2", "ticket": "CAI-7628", "noPr": null, "dependsOn": ["1.1"], "complexity": "mechanical", "gate": "none", "waitsFor": "the pull request that takes the build out of trig-point/cairn's push hook is merged" },
    { "task": "2.1", "ticket": "CAI-7608", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.2", "ticket": "CAI-7377", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none", "waitsFor": "somebody other than the operator installs agent-config, or one of the machines loses a file of its own this way" },
    { "task": "3.1", "ticket": "CAI-7234", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none", "waitsFor": "the order driver's next live test has run, and agent-config pull requests 760 and 768 are merged or closed" }
  ]
}
```
