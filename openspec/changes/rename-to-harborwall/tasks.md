Each task is one pull request and one Linear ticket, named at the start of the task. SPIKE and OPS tasks have no pull request and end in a recorded result.

## 1. Each name has one owner

- [x] 1.1 CAI-7489: One owner for folder names: contract and connector
- [x] 1.2 CAI-7490: One owner for folder names: sidecar, reviews and the other packages
- [ ] 1.3 CAI-7491: One owner for folder names: installer, uninstall and the Windows service code
- [ ] 1.4 CAI-7492: One owner for the names of services, commands and launchers
- [ ] 1.5 CAI-7494: One owner for release folder names, and the host's update program checked against it
- [ ] 1.6 CAI-7495: CI refuses a folder, service, command or release name written by hand
- [x] 1.7 CAI-7474: A command prints the folders, services and commands this computer uses
- [ ] 1.8 CAI-7475: The agent setup takes paths and commands from Cairn when it is installed
  The pull request is in agent-config.
- [x] 1.9 CAI-7765: The name that people see has one owner

## 2. A renamed repository stays one repository

- [x] 2.1 CAI-7476: The repository's address has one owner
- [x] 2.2 CAI-7517: After a repository is renamed, its reviews stay together
- [x] 2.3 CAI-7612: The host and the architecture pages read a renamed repository under both of its names
- [x] 2.4 CAI-7484: The new repository address is accepted and live on the host
- [ ] 2.5 CAI-7485: OPS (no PR): the organization and the repository get their new addresses
  It gets its own approach check first.
- [x] 2.6 CAI-7613: The architecture pages keep a renamed repository's map
- [x] 2.7 CAI-7744: The answer which agent works on a pull request follows a renamed repository
- [x] 2.8 CAI-7745: agent-config accepts the new GitHub addresses

## 3. The product says Harborwall

- [x] 3.1 CAI-7480: The web app shows a new name: title, header, sign-in page, phone app
- [ ] 3.2 CAI-7478: The commands harborwall and harw work on every computer, beside cairn
- [ ] 3.3 CAI-7499: Messages and notifications in the web app and from the host that name a command say Harborwall
- [ ] 3.4 CAI-7500: Output and help of the commands say Harborwall
- [x] 3.5 CAI-7766: OPS (no PR): the final name, Harborwall, may be used in public
- [x] 3.6 CAI-7803: The web app, the website and new GitHub apps say Harborwall
- [x] 3.7 CAI-8239: The web app's texts that name no command say Harborwall
- [ ] 3.8 CAI-8240: Messages and notifications from the host that name no command say Harborwall
- [ ] 3.9 CAI-8248: The shared contract's texts that pages and notices show say Harborwall

## 4. Builds and new installs carry the new name

- [ ] 4.1 CAI-7479: A build is found under either file name
- [ ] 4.2 CAI-7486: New builds and the download page use the new name only
- [ ] 4.3 CAI-7496: The installer decides once which set of names a computer uses, before it writes anything
- [ ] 4.4 CAI-7497: A new install gets the new folders, services and commands
- [x] 4.5 CAI-7477: The nightly's check for leftovers after an uninstall looks for a second name too
- [x] 4.6 CAI-7481: Setup recognises the Cloudflare application under a second name

## 5. The computers in use run under the new name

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
    { "task": "1.3", "ticket": "CAI-7491", "noPr": null, "dependsOn": ["1.2"], "waitsFor": "The host update and host move are finished: CAI-7329, 7332, 7338, 7339, 7340, 7341, 7346, 7385, 7386, 7413 and 7422.", "complexity": "standard", "gate": "mutation" },
    { "task": "1.4", "ticket": "CAI-7492", "noPr": null, "dependsOn": [], "waitsFor": "The host update and host move are finished: CAI-7329, 7332, 7338, 7339, 7340, 7341, 7346, 7385, 7386, 7413 and 7422.", "complexity": "standard", "gate": "mutation" },
    { "task": "1.5", "ticket": "CAI-7494", "noPr": null, "dependsOn": ["1.4"], "complexity": "judgment", "gate": "mutation" },
    { "task": "1.6", "ticket": "CAI-7495", "noPr": null, "dependsOn": ["1.3", "1.4", "1.5"], "complexity": "standard", "gate": "mutation" },
    { "task": "1.7", "ticket": "CAI-7474", "noPr": null, "dependsOn": ["1.1"], "complexity": "standard", "gate": "mutation" },
    { "task": "1.8", "ticket": "CAI-7475", "noPr": null, "dependsOn": ["1.7", "3.2"], "complexity": "standard", "gate": "none" },
    { "task": "1.9", "ticket": "CAI-7765", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "2.1", "ticket": "CAI-7476", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "mutation" },
    { "task": "2.2", "ticket": "CAI-7517", "noPr": null, "dependsOn": ["2.1"], "complexity": "judgment", "gate": "mutation" },
    { "task": "2.3", "ticket": "CAI-7612", "noPr": null, "dependsOn": ["2.2"], "complexity": "judgment", "gate": "mutation" },
    { "task": "2.4", "ticket": "CAI-7484", "noPr": null, "dependsOn": ["2.2", "2.3"], "complexity": "standard", "gate": "mutation" },
    { "task": "2.5", "ticket": "CAI-7485", "noPr": "OPS", "dependsOn": ["2.4", "2.8"], "complexity": "judgment", "gate": "none" },
    { "task": "2.6", "ticket": "CAI-7613", "noPr": null, "dependsOn": ["2.3"], "complexity": "standard", "gate": "mutation" },
    { "task": "2.7", "ticket": "CAI-7744", "noPr": null, "dependsOn": ["2.2"], "complexity": "standard", "gate": "mutation" },
    { "task": "2.8", "ticket": "CAI-7745", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.1", "ticket": "CAI-7480", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "3.2", "ticket": "CAI-7478", "noPr": null, "dependsOn": ["1.4"], "complexity": "standard", "gate": "mutation" },
    { "task": "3.3", "ticket": "CAI-7499", "noPr": null, "dependsOn": ["3.1", "3.2"], "complexity": "standard", "gate": "mutation" },
    { "task": "3.4", "ticket": "CAI-7500", "noPr": null, "dependsOn": ["3.2"], "complexity": "standard", "gate": "mutation" },
    { "task": "3.5", "ticket": "CAI-7766", "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.6", "ticket": "CAI-7803", "noPr": null, "dependsOn": ["1.9", "3.1", "3.5"], "complexity": "standard", "gate": "mutation" },
    { "task": "3.7", "ticket": "CAI-8239", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "3.8", "ticket": "CAI-8240", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "3.9", "ticket": "CAI-8248", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "4.1", "ticket": "CAI-7479", "noPr": null, "dependsOn": ["1.5"], "complexity": "judgment", "gate": "mutation" },
    { "task": "4.2", "ticket": "CAI-7486", "noPr": null, "dependsOn": ["4.1"], "waitsFor": "Every computer of the fleet runs a release that finds a build under either file name.", "complexity": "standard", "gate": "mutation" },
    { "task": "4.3", "ticket": "CAI-7496", "noPr": null, "dependsOn": ["1.3", "1.4", "1.5"], "complexity": "judgment", "gate": "mutation" },
    { "task": "4.4", "ticket": "CAI-7497", "noPr": null, "dependsOn": ["1.6", "1.8", "3.2", "3.3", "3.4", "4.1", "4.3", "4.5"], "complexity": "judgment", "gate": "mutation" },
    { "task": "4.5", "ticket": "CAI-7477", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "4.6", "ticket": "CAI-7481", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "5.1", "ticket": "CAI-7544", "noPr": null, "dependsOn": ["1.6"], "waitsFor": "CAI-7539: an uninstall keeps the review history and says first what stays.", "complexity": "judgment", "gate": "mutation" },
    { "task": "5.2", "ticket": "CAI-7545", "noPr": "OPS", "dependsOn": ["4.4", "5.1"], "waitsFor": "CAI-2681, 7537, 7538 and 7539 are finished. CAI-7549: a throwaway fleet of a Windows host and a Mac member lists both machines and starts an agent on the Mac.", "complexity": "judgment", "gate": "none" },
    { "task": "5.3", "ticket": "CAI-7501", "noPr": "OPS", "dependsOn": ["4.4", "5.1", "5.2"], "waitsFor": "The operator says yes to each computer, with the rehearsal's times in hand.", "complexity": "standard", "gate": "none" }
  ]
}
```
