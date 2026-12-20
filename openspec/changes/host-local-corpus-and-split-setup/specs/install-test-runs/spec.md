## ADDED Requirements

### Requirement: Install test runs have their own workflow and one queue per test machine
The install, reinstall and uninstall runs on the macOS and Windows test machines SHALL run in their own workflow, outside the nightly's single concurrency group, with one queue per test machine so a Windows run never waits for a macOS run or for package test suites. A run SHALL be startable by hand from any branch before merge, and SHALL reuse the archive already built for that commit when one exists. No install run SHALL be a required check for merging. The nightly SHALL start the same workflow for main instead of running the install jobs itself.

Amends, in `openspec/changes/ci-and-codebase-diet/specs/ci-pipeline/spec.md`: line 108, "the replica install journeys" among the nightly's own jobs, and line 168, "and only from the nightly" (a hand run from a branch is now allowed; the test machines stay the only place these runs go).

#### Scenario: A fix on a branch
- **WHEN** an agent starts the install workflow by hand for a branch that is not merged
- **THEN** the run installs that branch's commit on the chosen test machine, waits only behind other runs for that machine, and its result is not required for any merge; GitHub keeps one waiting run per machine, so a newer start for that machine replaces a waiting one, and the replaced run shows as cancelled

### Requirement: Every install run uploads its evidence
Every install run SHALL upload one evidence bundle, pass or fail, for each test machine: the bootstrap and setup logs, the setup log of outside commands, per-step times and the real cause of any failure, the state of Cairn's services and scheduled tasks, the process list, and on Windows the Defender status read at job start. Files that stay inside a guest SHALL be copied out before the guest is reset. A bundle missing one of these SHALL say which one and why, never upload as if complete.

#### Scenario: A Windows run fails in setup
- **WHEN** a Windows run fails during `cairn setup`
- **THEN** the run's artifacts hold the guest's bootstrap and setup logs, the task and service state, the Defender status and the failing step's cause, with no further run or guest read needed to see them

### Requirement: The harness requires setup to finish
The install harness SHALL treat any setup exit other than 0 as a failed run on both systems. It SHALL NOT accept exit 3 or skip setup's last steps.

Replaces the harness behaviour at `packages/journeys/support/install-macos.mts:102-109`, which accepts exit 3 at `host-stage-publication-marker` and prints "Final setup check skipped".

#### Scenario: Setup stops for a person
- **WHEN** setup exits 3 in a test run for any reason
- **THEN** the run fails, naming the step and its instruction

### Requirement: The uninstall check is three named checks
After uninstall, the harness SHALL run three named checks in place of the byte-exact file inventory: nothing of Cairn's is running (services, scheduled tasks, processes); every credential Cairn made is gone or named in uninstall's output; and every planted file is unchanged. The harness plants an SSH file before install and writes a few known documents into the host's corpus folder after setup; both are compared by hash after uninstall. A shell profile present before install passes when every line present before install is still present, unchanged and in order; lines setup added pass. A Cairn file left behind SHALL NOT fail the run; the run SHALL list it in the evidence bundle. Each check SHALL report by name, so a failure says which of the three failed and what it saw.

#### Scenario: A planted file was changed
- **WHEN** uninstall changes one byte of the planted SSH file or of a known corpus document
- **THEN** the "planted files unchanged" check fails, naming the file and its expected and actual hashes

#### Scenario: Setup added a line to the shell profile
- **WHEN** uninstall leaves a line setup added to the shell profile and every earlier line is unchanged and in order
- **THEN** the "planted files unchanged" check passes

#### Scenario: A Cairn log is left behind
- **WHEN** uninstall leaves a Cairn log file and nothing of Cairn's is running
- **THEN** all three checks pass and the evidence bundle lists the leftover file

### Requirement: One run installs the previous release and uninstalls with the new one
For the release after this change, the install workflow SHALL include a run that sets up a test machine with the previous release and uninstalls it with the new build, then applies the three named checks.

#### Scenario: Old tasks are removed
- **WHEN** that run finishes
- **THEN** the corpus sync and snapshot producer tasks the old release registered are gone, and the three checks pass
