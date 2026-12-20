## ADDED Requirements

### Requirement: Uninstall stops Cairn, removes or names its credentials, and keeps the person's files
`cairn uninstall` SHALL leave no Cairn service, scheduled task or process running or registered; SHALL remove each credential Cairn made, or name it with the place to remove it; and SHALL leave every file that existed before install unchanged, except that lines setup added to a shell profile may stay as long as every earlier line is unchanged and in order. It SHALL leave the corpus folder and its documents unchanged. It SHALL still remove only what the install record or Cairn's own folders show the install created, and SHALL keep and name every git checkout and agent login as today. Cairn files it leaves behind are not a failure: it SHALL name a leftover when it can tell it is Cairn's, and SHALL NOT claim that nothing Cairn wrote remains. A second run SHALL report nothing to remove when no service, task, process or credential of Cairn's is left.

Replaces, in `openspec/changes/cross-machine-control-plane/specs/beta-onboarding/spec.md`: line 93's opening "SHALL remove everything `cairn setup` and `cairn install` created" (the list of what it removes stays as the target); line 105, "nothing Cairn wrote remains on the machine except git checkouts and agent logins" and "the member's deploy key was deleted on GitHub or names it to delete"; line 109, the deploy key clause; line 117, "and nothing Cairn wrote remains". Builds after this change create no deploy key, so for them uninstall names only the Cloudflare tunnel, DNS records and Access application off the machine.

#### Scenario: Uninstalling a host made by this build
- **WHEN** a person uninstalls a host set up by a build with this change
- **THEN** no Cairn service, task or process remains, the corpus folder is unchanged, and the output names the Cloudflare objects to delete and no GitHub key

#### Scenario: A leftover Cairn file
- **WHEN** uninstall finishes and a log file Cairn wrote outside its recorded folders remains
- **THEN** uninstall still reports success for services, tasks, processes and credentials, and names the file if it can tell it is Cairn's

### Requirement: Uninstall removes what earlier builds recorded, for one release
For one release after this change, uninstall SHALL keep removing the corpus sync task, the snapshot producer task, the corpus and snapshot SSH keys, the known_hosts lines and the GitHub deploy keys that an earlier build recorded, under the deploy-key rules of `openspec/changes/cross-machine-control-plane/specs/beta-onboarding/spec.md:101`. When the GitHub CLI is missing or signed out, it SHALL name each recorded deploy key and where to delete it, and continue. The code for this removal SHALL import nothing that the corpus change deletes, so the deletions cannot take it with them. After that release the removal code MAY be deleted.

Replaces, in `openspec/changes/cross-machine-control-plane/specs/beta-onboarding/spec.md`: line 101 as an always-on rule (it now applies only to installs that recorded keys).

#### Scenario: An old install, a new uninstall
- **WHEN** a test machine is set up with the release before this change and uninstalled with the new build
- **THEN** no Cairn task remains (the corpus sync and snapshot producer tasks included), each recorded key is removed or named, and the corpus folder is unchanged
