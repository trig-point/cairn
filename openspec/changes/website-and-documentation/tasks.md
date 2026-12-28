Each task is one pull request and one Linear ticket, named at the start of the task. SPIKE and OPS tasks have no pull request and end in a recorded result.

## 1. The website is public

- [x] 1.1 CAI-7351: SPIKE (no PR): the closest products compared, with a look into their code
- [x] 1.2 CAI-7454: OPS (no PR): a development site shows the page before it is public
- [ ] 1.3 CAI-7350: SPIKE (no PR): what the website must show, and one agreed page
  The pull request that publishes the page gets its ticket when the page is agreed.

## 2. README and documentation match version 1.0.0

- [ ] 2.1 CAI-7347: The README says what is true, checked claim by claim
  Written and approved; its pull request stays a draft until then.
- [ ] 2.2 CAI-7355: The user documentation is complete and true for version 1.0.0, including the readiness ledger

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "CAI-7351", "noPr": "SPIKE", "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "1.2", "ticket": "CAI-7454", "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.3", "ticket": "CAI-7350", "noPr": "SPIKE", "dependsOn": ["1.1", "1.2"], "waitsFor": "The operator's word on the version that is on the development site.", "complexity": "standard", "gate": "none" },
    { "task": "2.1", "ticket": "CAI-7347", "noPr": null, "dependsOn": [], "waitsFor": "Version 1.0.0 does everything that the README says; the list of open claims is on the ticket.", "complexity": "standard", "gate": "none" },
    { "task": "2.2", "ticket": "CAI-7355", "noPr": null, "dependsOn": [], "waitsFor": "CAI-7526 and 7533: the readiness ledger stops a start and a merge in the product. CAI-7478: the commands carry the new name.", "complexity": "standard", "gate": "none" }
  ]
}
```
