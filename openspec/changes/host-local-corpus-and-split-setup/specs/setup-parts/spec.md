## ADDED Requirements

### Requirement: Setup is four parts that each run and finish alone
Setup SHALL be four parts, each runnable on its own with `cairn setup <part>`, each able to finish and be tested without the parts after it, and each recording in the machine's state that it finished, with the time and the Cairn build that finished it:
- `install`: files, config, OS services and scheduled tasks, and on the host the corpus folder.
- `connect`: the Cloudflare tunnel, its hostnames and the Access application, still done through Cloudflare's API from one token the person creates.
- `agents`: registering the Cairn MCP in each selected agent, Claude Code and Codex.
- `check`: the plane agents probe, then the browser confirmation, run when the person chooses; `--machine-only` runs the probe alone, with no person.

`cairn setup` with no part SHALL still ask the questions once and walk a person through `install`, `connect` and `agents` in that order, then offer `check`. A part that needs another part's result SHALL refuse by naming that part and the command to run it. Running a part again SHALL skip every step whose result is already in place, as setup does today.

Plain setup on a local host SHALL omit `connect`. A local host SHALL require `install` and `agents` before `check`.

Replaces, in `openspec/changes/cross-machine-control-plane/specs/beta-onboarding/spec.md`: line 19, the single uninterrupted guided run as the only shape of setup (its questions, prerequisite check, confirmation, resumability and join line stay).

#### Scenario: Add a web address to a finished local host
- **WHEN** a person runs `cairn setup connect` on a finished local host
- **THEN** setup asks only for the web address settings, or reads them from an answers file, and keeps the host's node ID, agents, corpus and review host
- **AND** setup verifies Cloudflare live and switches the host to web mode through the host install's service cutover, without initializing the corpus again
- **AND** setup keeps the local answers and parts until the cutover commits, and marks `connect` finished only after the web address is reachable
- **AND** if interrupted after cutover, a rerun uses the installed config and Cloudflare completion to recover the answers
- **AND** plain `cairn setup` and `cairn setup install` direct a local host to `cairn setup connect` when asked to change to web mode

#### Scenario: One part on its own
- **WHEN** a person runs `cairn setup install` on a clean host and then stops
- **THEN** the services run, the corpus folder exists, the state records `install` as finished, and nothing about Cloudflare or agent registration was attempted

#### Scenario: A part out of order
- **WHEN** a person runs `cairn setup agents` on a machine where `install` has not finished
- **THEN** it refuses, naming `install` and `cairn setup install`, and changes nothing

### Requirement: Setup finishes without a person
Setup SHALL end after the last check a machine can make on its own, exit 0 and write its install receipt end marker. No step inside `cairn setup` SHALL ask a person to promote a marker, answer a browser question or wait for a scheduled push. Steps a program cannot do (creating the Cloudflare token from the prefilled link, operating-system approvals, approving a member in the host's browser) MAY still stop setup with one plain instruction, as today.

Replaces, in `openspec/changes/cross-machine-control-plane/specs/beta-onboarding/spec.md`: line 19, "the final browser check" among the steps setup stops for; line 23, "the final browser check" among a tester's remaining actions. It also retires the behaviour of `packages/cli/src/setup-publication.ts:16-63` (promote a marker in Corpus Inbox, then wait up to 16 minutes for a push) and of `packages/cli/src/setup-final-check.ts:96-124` (the browser question gates `setup-complete`).

#### Scenario: A test run with an answers file
- **WHEN** setup runs on a clean test machine from an answers file and every machine check passes
- **THEN** it exits 0, the receipt holds the setup run's end marker, and a later uninstall reports no unfinished setup run

### Requirement: The check part records the person's confirmation
`cairn setup check` SHALL first run the plane agents probe, which starts each selected agent through the plane and stops it, and SHALL stop with a nonzero exit, naming the failure, when the probe fails. It SHALL then open the web app, list what the person should confirm (the Access sign-in, the health page, the live machines, the corpus reader), and record the person's confirmation with its time. `cairn setup check --machine-only` SHALL run the probe alone, with no browser and no question, and SHALL never record a confirmation. Without a terminal and without `--machine-only`, check SHALL refuse before starting any agent. Setup's exit status SHALL NOT depend on it, and a new setup run SHALL clear an earlier confirmation. A machine that never ran `check` SHALL say so in the setup status, never report it as confirmed.

Setup itself SHALL NOT run the probe; it moves here from `setup-plane-agents`, the step task 3.1 left at the end of setup.

#### Scenario: The person runs the check later
- **WHEN** a person runs `cairn setup check` a day after setup finished and confirms each item
- **THEN** the confirmation is recorded with its time, and setup's earlier exit 0 and receipt are unchanged

#### Scenario: A test run with no person
- **WHEN** an install test run runs `cairn setup check --machine-only` after setup and a selected agent cannot start
- **THEN** it exits nonzero naming the agent and the stage, the run fails, and no confirmation is recorded

#### Scenario: The check was never run
- **WHEN** the setup status is read on a machine where `check` never ran
- **THEN** it reports the check as not run, not as passed

### Requirement: Agent sign-in is checked at lane start
Setup SHALL NOT check whether Claude Code or Codex is signed in or has finished its first run, and SHALL NOT start their sign-in. When a lane starts, the machine SHALL check the selected agent's sign-in and first-run state and, when it is not ready, refuse the start with a named error that names the agent, the machine and the command to fix it. A lane launched through the model gateway, which supplies its own authentication, SHALL skip this check, as setup does today (`packages/cli/src/setup-readiness.ts:14-15`). The install rule that labels a CLI present, never logged in, without a real authenticated check stays as written.

Replaces, in `openspec/changes/cross-machine-control-plane/specs/beta-onboarding/spec.md`: line 19, agent sign-ins among the steps setup stops for. It retires the `readiness-claude` and `readiness-codex` setup steps (`packages/cli/src/setup-readiness.ts:51-78`, used at `packages/cli/src/setup-host.ts:37-39` and `packages/cli/src/setup-member.ts:42`).

#### Scenario: A lane on a machine where Codex was never signed in
- **WHEN** a person starts a Codex lane on a machine where Codex is installed but not signed in
- **THEN** the start is refused with the named error naming Codex, the machine and the sign-in command, and no pane is left behind
