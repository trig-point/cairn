## Why

Web V1's last gate is the operator installing Cairn from the public docs on a machine he does not own, and for four to five weeks install and uninstall have not been stable on clean test machines: about 85 bug tickets in the Web V1 project in the 12 days to Nov 11 2026, the largest group (about 17) in the GitHub corpus steps. No test run has ever finished `cairn setup`: the harness accepts exit 3 at `host-stage-publication-marker` (`packages/journeys/support/install-macos.mts:102-109`), so every green run was a truncated setup. On Nov 11 2026 (about 3:50 PM ET) the operator decided to move the corpus onto the host, break setup into parts, and stop the recurring bug families at their source. This change records those decisions; the spec, its tickets and AGENTS.md are the record (he declined separate ruling-store entries).

## What Changes

- **BREAKING** The corpus lives only on the host, in a folder. No GitHub repository, SSH keys, deploy keys or known_hosts handling; the commit-and-push job and the publication wait are removed. The repository question leaves setup.
- **BREAKING** Other machines read and write the corpus over the existing Cairn connection (the one lanes and corpus writes already use). When the host is unreachable they have no corpus and say so with a named status. The member snapshot producer, its scheduled task and its store are removed, and old snapshot folders are cleaned up.
- The web reader reads the host's authoring folder directly instead of a pinned git snapshot (recommended in design.md, decision 4).
- Backup is the user's job: setup and host install stop registering anything for `cairn backup`, and the restore-drill gate is removed. Deleting the backup code waits until after Web V1.
- `cairn setup` becomes four parts that each run, finish and are tested alone, each recording that it finished: install, connect, agents, check. `cairn setup` still walks a person through them in order.
- Setup ends at the last check a machine can make, exits 0 and writes its receipt end marker. No step inside setup asks a person to promote a marker or answer a browser question; the browser confirmation is the check part, run when the person chooses.
- Checks of Claude Code's and Codex's sign-in state move from setup to lane start, with a named error.
- Uninstall keeps removing the old sync task, snapshot task and keys recorded by earlier builds for one release; one test run installs the previous release and uninstalls with the new one.
- Install test runs get their own workflow, one queue per test machine, never a required check, runnable from a branch before merge, with a full evidence bundle uploaded on every run. The harness requires setup exit 0.
- The harness's uninstall check becomes three named checks (nothing of Cairn's running; credentials Cairn made gone or named; planted files unchanged, with the shell profile checked line by line) in place of a byte-exact inventory.
- Every outside command in setup and uninstall goes through one wrapper with a two-value time limit policy and a setup log; one lint rule with counted allowances rejects new literal time limits and catch blocks that drop the cause in that code.
- **BREAKING** Cairn is fetched from a publicly hosted release archive by URL with a checksum; the source stays private and the GitHub CLI stops being a prerequisite.
- Member reads go through one long-lived helper process on the host, with the timed corpus cache replaced by invalidation on change; a measurement on the operator's host machine (done Nov 11 2026) set this and the 1 MiB reply cap.
- AGENTS.md records the two approved items, marks the CAI-3446 hold as ended, and points to this change for where the corpus lives.

## Capabilities

### New Capabilities

- `host-local-corpus`: where the corpus lives, how other machines read and write it, the host-unreachable status, the web reader's source, backup as the user's job, and cleanup of what earlier builds left.
- `setup-parts`: the four setup parts, their completion records, how setup ends without a person, and agent sign-in checks at lane start.
- `uninstall-outcomes`: what uninstall removes and names after the corpus change, including legacy removal for one release.
- `install-test-runs`: the install test workflow, its queues, the evidence bundle, the exit 0 requirement and the three named uninstall checks.
- `outside-command-limits`: the wrapper, its two-value limit policy, the setup log and the lint rule.
- `public-release-download`: fetching Cairn from a public archive with a checksum, without the GitHub CLI.

### Modified Capabilities

None as OpenSpec deltas. The requirements this change replaces live in `beta-onboarding` and `corpus-git-canonical`, which exist only inside the unarchived `cross-machine-control-plane` change, and OpenSpec 1.6.0 refuses MODIFIED and REMOVED deltas against a spec that is not in `openspec/specs/`. Each new requirement names the earlier requirement it replaces by file and line; design.md, "How this change amends an unarchived change", has the evidence and the archive order.

## Impact

- `packages/cli`: setup steps, corpus init, the commit-and-push job (`src/corpus-sync/`), member snapshot install, uninstall, prerequisites; a new outside-command wrapper and setup log.
- `packages/corpus-snapshot`: deleted once neither the host nor members use it.
- `packages/contract`, `packages/connector`, `packages/sidecar`, `packages/mcp`, `packages/host-service`: sync status removed from the wire; new read relay messages, a long-lived host read helper, corpus cache invalidation in `packages/corpus-core`, member forwarding of the 12 read tools, a named host-unreachable status; the sidecar's corpus reader reads the authoring folder.
- `apps/web`: the machine sync label and the corpus reader's freshness display.
- `packages/journeys/support/install-*.mts`, `.github/workflows/nightly.yml`, a new install-runs workflow, `.github/workflows/build-archive.yml`, `scripts/bootstrap-*.mts`, `install.sh`, `install.ps1`.
- `eslint` rules and a counted allowance file under `scripts/`.
- `docs/wiki/install/` (corpus, backup, final check, macOS and Windows pages).
- The operator's own two machines stay on the current build until after the release gate; test guests rehearse the migration first.
