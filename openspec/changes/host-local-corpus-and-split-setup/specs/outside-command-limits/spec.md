## ADDED Requirements

### Requirement: Outside commands in setup and uninstall go through one wrapper
Every outside command that setup or uninstall runs (git, PowerShell, Task Scheduler, launchctl, cloudflared, agent CLIs and the like) SHALL go through one wrapper with a two-value time limit policy:
- a local tool gets one generous hang ceiling, the same for every local tool;
- a network call is retried under the deadline of the step that made it.

No other time limit SHALL apply to an outside command. For every call, the wrapper SHALL write the tool, its arguments, the elapsed time, the limit that applied, the exit code and the tail of stderr to a setup log, with credentials redacted, and a failure SHALL print the log's path beside the short public reason. A command stopped by its limit SHALL say so with the limit and the elapsed time.

#### Scenario: A slow local tool on a busy machine
- **WHEN** `ssh-keygen` or another local tool takes 20 seconds because the machine is busy
- **THEN** it finishes under the hang ceiling, and the setup log records its 20 second run

#### Scenario: A tool that hangs
- **WHEN** a local tool never exits
- **THEN** it is stopped at the hang ceiling, the step fails naming the tool and the limit, and the setup log holds its arguments and stderr tail

### Requirement: A lint rule stops new literal time limits and dropped causes
One lint rule SHALL reject, in setup and uninstall source, a new literal time limit and a catch block that drops the cause of the error it caught. Existing cases SHALL be counted per file in an allowance file with a reason that names the function, following the counted-allowance pattern of the `cairn/windows-hide-child-process` rule (AGENTS.md, "Child processes on Windows start hidden"): a count above the recorded one fails until the new case is removed, and a count below it fails until the entry is lowered. The rule SHALL ship with one rejected and one accepted fixture held in memory, and one real check that the repository's lint config switches it on.

#### Scenario: A new five second limit
- **WHEN** a change adds `timeout: 5_000` to a setup file
- **THEN** lint fails naming the file and line, and the change passes only after the limit goes through the wrapper's policy

#### Scenario: A catch that drops the cause
- **WHEN** a change adds `catch { return { state: "unknown" }; }` to an uninstall file
- **THEN** lint fails until the catch keeps the cause, or the file's allowance is raised in a reviewed change
