Each task is one pull request and one Linear ticket, named at the start of the task. SPIKE and OPS tasks have no pull request and end in a recorded result.

## 1. One owner for each name

- [x] 1.1 CAI-7489: One owner for folder names: contract and connector
- [ ] 1.2 CAI-7490: One owner for folder names: sidecar, reviews and the other packages
- [ ] 1.3 CAI-7491: One owner for folder names: installer, uninstall and the Windows service code
- [ ] 1.4 CAI-7492: One owner for service names, read from the install record
- [ ] 1.5 CAI-7493: One owner for the names of commands and launchers
- [ ] 1.6 CAI-7494: One owner for release folder names, and the host's update program checked against it
- [ ] 1.7 CAI-7495: CI refuses a folder, service, command or release name written by hand
- [ ] 1.8 CAI-7474: A command prints the folders, services and commands this computer uses
- [ ] 1.9 CAI-7475: The agent setup takes the paths from that command when it is installed
  The pull request is in agent-config.
- [x] 1.10 CAI-7477: The nightly's check for leftovers after an uninstall looks for a second name too

## 2. A renamed repository stays one repository

- [x] 2.1 CAI-7476: The repository's address has one owner
- [ ] 2.2 CAI-7517: After a repository is renamed, its reviews stay together
- [ ] 2.3 CAI-7612: The host reads a renamed repository under both of its names
- [ ] 2.4 CAI-7613: The architecture pages keep a renamed repository's map
- [ ] 2.5 CAI-7484: The new repository address is accepted and live on the host
- [ ] 2.6 CAI-7485: OPS (no PR): the repository gets its new address
  It gets its own approach check first.

## 3. What people see

- [x] 3.1 CAI-7480: The web app says Tidewaiter: title, header, sign-in page, phone app
- [x] 3.2 CAI-7481: Setup recognises the Cloudflare application under a second name
- [ ] 3.3 CAI-7478: The commands tidewaiter and tidew work on every computer, beside cairn
- [ ] 3.4 CAI-7499: Messages and notifications in the web app and from the host say Tidewaiter
- [ ] 3.5 CAI-7500: Output and help of the commands say Tidewaiter
- [ ] 3.6 CAI-7482: The agent setup's skills, rules and hooks name the commands that a computer has
  The pull request is in agent-config.
- [ ] 3.7 CAI-7483: README, documentation and download page say Tidewaiter

## 4. Builds and new installs

- [ ] 4.1 CAI-7479: A build is found under either file name
- [ ] 4.2 CAI-7486: New builds are published under the new file name only
- [ ] 4.3 CAI-7496: The installer decides once which set of names a computer uses, before it writes anything
- [ ] 4.4 CAI-7497: A new install gets the new folders, services and commands
- [ ] 4.5 CAI-7498: The nightly runs both sets of names through install, update, way back and uninstall

## 5. Fresh installs of the computers in use

- [ ] 5.1 CAI-7544: A fresh install under new names takes over reviews, asks, rulings and the GitHub and Linear sign-in
- [ ] 5.2 CAI-7545: OPS (no PR): the whole way of a fresh install, and the way back, runs once on test machines
- [ ] 5.3 CAI-7501: OPS (no PR): the computers in use get a fresh install, one at a time

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "CAI-7489", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "1.2", "ticket": "CAI-7490", "noPr": null, "dependsOn": ["1.1"], "complexity": "standard", "gate": "mutation" },
    { "task": "1.3", "ticket": "CAI-7491", "noPr": null, "dependsOn": ["1.2"], "waitsFor": "The host update and host move are finished: CAI-7329, 7332, 7338, 7339, 7340, 7341, 7346, 7385, 7386, 7393, 7422 and 7424.", "complexity": "standard", "gate": "mutation" },
    { "task": "1.4", "ticket": "CAI-7492", "noPr": null, "dependsOn": [], "waitsFor": "The host update and host move are finished: CAI-7329, 7332, 7338, 7339, 7340, 7341, 7346, 7385, 7386, 7393, 7422 and 7424.", "complexity": "standard", "gate": "mutation" },
    { "task": "1.5", "ticket": "CAI-7493", "noPr": null, "dependsOn": ["1.4"], "complexity": "standard", "gate": "mutation" },
    { "task": "1.6", "ticket": "CAI-7494", "noPr": null, "dependsOn": ["1.4"], "complexity": "judgment", "gate": "mutation" },
    { "task": "1.7", "ticket": "CAI-7495", "noPr": null, "dependsOn": ["1.3", "1.5", "1.6"], "complexity": "standard", "gate": "mutation" },
    { "task": "1.8", "ticket": "CAI-7474", "noPr": null, "dependsOn": ["1.1"], "complexity": "standard", "gate": "mutation" },
    { "task": "1.9", "ticket": "CAI-7475", "noPr": null, "dependsOn": ["1.8"], "complexity": "standard", "gate": "none" },
    { "task": "1.10", "ticket": "CAI-7477", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "2.1", "ticket": "CAI-7476", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "mutation" },
    { "task": "2.2", "ticket": "CAI-7517", "noPr": null, "dependsOn": ["2.1"], "complexity": "judgment", "gate": "mutation" },
    { "task": "2.3", "ticket": "CAI-7612", "noPr": null, "dependsOn": ["2.2"], "complexity": "judgment", "gate": "mutation" },
    { "task": "2.4", "ticket": "CAI-7613", "noPr": null, "dependsOn": ["2.3"], "complexity": "standard", "gate": "mutation" },
    { "task": "2.5", "ticket": "CAI-7484", "noPr": null, "dependsOn": ["2.2", "2.3", "2.4"], "complexity": "standard", "gate": "mutation" },
    { "task": "2.6", "ticket": "CAI-7485", "noPr": "OPS", "dependsOn": ["2.5"], "complexity": "judgment", "gate": "none" },
    { "task": "3.1", "ticket": "CAI-7480", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "3.2", "ticket": "CAI-7481", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "3.3", "ticket": "CAI-7478", "noPr": null, "dependsOn": ["1.5"], "complexity": "standard", "gate": "mutation" },
    { "task": "3.4", "ticket": "CAI-7499", "noPr": null, "dependsOn": ["3.1", "3.3"], "complexity": "standard", "gate": "mutation" },
    { "task": "3.5", "ticket": "CAI-7500", "noPr": null, "dependsOn": ["3.3"], "complexity": "standard", "gate": "mutation" },
    { "task": "3.6", "ticket": "CAI-7482", "noPr": null, "dependsOn": ["1.9", "3.3"], "complexity": "standard", "gate": "none" },
    { "task": "3.7", "ticket": "CAI-7483", "noPr": null, "dependsOn": ["3.3"], "complexity": "standard", "gate": "none" },
    { "task": "4.1", "ticket": "CAI-7479", "noPr": null, "dependsOn": ["1.6"], "complexity": "judgment", "gate": "mutation" },
    { "task": "4.2", "ticket": "CAI-7486", "noPr": null, "dependsOn": ["4.1"], "waitsFor": "Every computer of the fleet runs a release that finds a build under either file name.", "complexity": "standard", "gate": "mutation" },
    { "task": "4.3", "ticket": "CAI-7496", "noPr": null, "dependsOn": ["1.3", "1.5", "1.6"], "complexity": "judgment", "gate": "mutation" },
    { "task": "4.4", "ticket": "CAI-7497", "noPr": null, "dependsOn": ["1.7", "1.9", "1.10", "3.3", "3.4", "3.5", "3.6", "4.1", "4.3"], "complexity": "judgment", "gate": "mutation" },
    { "task": "4.5", "ticket": "CAI-7498", "noPr": null, "dependsOn": ["4.4"], "complexity": "standard", "gate": "mutation" },
    { "task": "5.1", "ticket": "CAI-7544", "noPr": null, "dependsOn": ["1.7"], "waitsFor": "CAI-7539: an uninstall keeps the review history and says first what stays.", "complexity": "judgment", "gate": "mutation" },
    { "task": "5.2", "ticket": "CAI-7545", "noPr": "OPS", "dependsOn": ["4.4", "4.5", "5.1"], "waitsFor": "CAI-2681, 7537, 7538, 7539 and 7591 are finished, and install tests cover a fleet with a Mac and a Windows machine (CAI-3637 or its smaller first step).", "complexity": "judgment", "gate": "none" },
    { "task": "5.3", "ticket": "CAI-7501", "noPr": "OPS", "dependsOn": ["4.4", "5.1", "5.2"], "waitsFor": "The operator says yes to each computer, with the rehearsal's times in hand.", "complexity": "standard", "gate": "none" }
  ]
}
```
