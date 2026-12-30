Each task is one pull request and one Linear ticket, named at the start of the task. SPIKE and OPS tasks have no pull request and end in a recorded result.

## 1. The website is public

- [x] 1.1 CAI-7351: SPIKE (no PR): the closest products compared, with a look into their code
- [x] 1.2 CAI-7454: OPS (no PR): a development site shows the page before it is public
- [x] 1.3 CAI-7350: SPIKE (no PR): what the website must show, and one agreed page
- [x] 1.4 CAI-7695: The website is in the repository, ready to go public with 1.0.0
- [ ] 1.5 CAI-7777: The test for publishing the website runs in CI

## 2. The documentation matches version 1.0.0

- [ ] 2.2 CAI-7355: The user documentation is complete and true for version 1.0.0, including the readiness ledger
- [x] 2.3 CAI-7696: New documentation pages: what the extras need, reviews, updates
- [x] 2.4 CAI-7697: The documentation pages that exist match what the product does today
- [ ] 2.5 CAI-7347: Cairn's README says what is true today
- [x] 2.6 CAI-7761: Release notes tell a user what changed for them
- [ ] 2.7 CAI-7939: One documentation page lists every Cairn command and MCP tool, and who may use it: you, the director, an orchestrator or a lane

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "CAI-7351", "noPr": "SPIKE", "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "1.2", "ticket": "CAI-7454", "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.3", "ticket": "CAI-7350", "noPr": "SPIKE", "dependsOn": ["1.1", "1.2"], "complexity": "standard", "gate": "none" },
    { "task": "1.4", "ticket": "CAI-7695", "noPr": null, "dependsOn": ["1.3"], "complexity": "standard", "gate": "none" },
    { "task": "1.5", "ticket": "CAI-7777", "noPr": null, "dependsOn": ["1.4"], "complexity": "mechanical", "gate": "none" },
    { "task": "2.2", "ticket": "CAI-7355", "noPr": null, "dependsOn": ["2.3", "2.4"], "waitsFor": "CAI-7526 and 7533: the readiness ledger stops a start and a merge in the product. CAI-7478: the commands carry the new name.", "complexity": "standard", "gate": "none" },
    { "task": "2.3", "ticket": "CAI-7696", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.4", "ticket": "CAI-7697", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.5", "ticket": "CAI-7347", "noPr": null, "dependsOn": ["2.2"], "complexity": "standard", "gate": "none" },
    { "task": "2.6", "ticket": "CAI-7761", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "2.7", "ticket": "CAI-7939", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" }
  ]
}
```
