## ADDED Requirements

### Requirement: An upgrade never loses an agent in silence

An install or upgrade that restarts Herdr SHALL wait until Herdr has rebuilt its own session, and SHALL then resume every agent that was attached before. When an agent is not back, the command SHALL name it and exit non-zero.

#### Scenario: Herdr needs longer than usual

- **WHEN** Herdr rebuilds a large session after its restart and does not answer yet
- **THEN** the upgrade waits for it and resumes the agents afterwards

#### Scenario: One agent does not come back

- **WHEN** an attached agent cannot be resumed
- **THEN** the command names the agent and exits non-zero

### Requirement: A host update rehearses before stopping and stays closed until checked

The update runner SHALL rehearse the target release against online backups of approved non-secret SQLite stores before it stops a host task. After switching, it SHALL hold the new host closed until it records a decision to open or go back.

#### Scenario: The rehearsal passes

- **WHEN** the target release is unpacked for a run on either update track
- **THEN** the runner uses its remaining time and free disk budget to copy the approved stores into a private scratch folder using SQLite's online backup
- **AND** the target opens the copies on loopback, runs its rehearsal migrations, and serves the page and the target's build stamp without starting host services or using live credentials
- **AND** the runner checks both replies and removes the rehearsal process and copies before stopping any host task

#### Scenario: The rehearsal cannot finish

- **WHEN** disk space is insufficient, an online backup or the target fails, time runs out, or the page or build stamp does not match the check
- **THEN** the runner clears the rehearsal and records REFUSED before it stops a task or switches the release

#### Scenario: The update is a dry run

- **WHEN** the runner checks a target in dry mode
- **THEN** it skips the online backups and rehearsal

#### Scenario: The switched host is on hold

- **WHEN** the new host starts during an update
- **THEN** only the update checks reach it and its background jobs wait
- **AND** after the checks pass, the runner records the decision to open before full service and notifications resume

#### Scenario: The update has to go back

- **WHEN** the runner records a decision to go back
- **THEN** it stops the candidate, applies the guarded host-state restore, and starts the old release
- **AND** if it cannot safely restore the host, it keeps the candidate on hold for manual recovery

#### Scenario: The runner crashes after recording its decision

- **WHEN** recovery finds a recorded decision
- **THEN** it continues that decision without deciding again
- **AND** if the decision was to open, recovery checks full health and finishes bringing up deferred services without rolling back

### Requirement: A failed host update is seen at once

When a host update fails or the host stops working, the deploy watchdog SHALL alert the operator and, when configured, the agents at once, once per incident and once per update result, with one message for everything a cycle finds. Every message about an update or the host SHALL name the page that says what to do, going back and its loss included. The watchdog SHALL NOT judge whether going back helps, and SHALL change nothing on the host. It SHALL run on a machine that is always on and that the update does not touch at that moment.

#### Scenario: The update ends with an outcome that is not good

- **WHEN** the update tool writes a FAILED receipt or holds the update, also inside the time an update may run
- **THEN** the watchdog alerts with that outcome once

#### Scenario: The update runner dies

- **WHEN** the update was claimed, the runner's task is not running and there is no receipt
- **THEN** the watchdog alerts that the runner died

#### Scenario: The host answers and Cairn does not work

- **WHEN** the host answers over ssh, and its Cairn does not answer, is unhealthy or serves the wrong build outside an update
- **THEN** the watchdog alerts that Cairn is not working, or that it serves the wrong build, each as its own incident

#### Scenario: The sign-in is missing

- **WHEN** the address answers without sign-in, or Cairn behind a sign-in reports its own check off
- **THEN** the watchdog alerts, also while a failed update is alerted

#### Scenario: The host cannot be reached

- **WHEN** the host does not answer over ssh
- **THEN** the watchdog alerts that it cannot reach the host, and does not say that Cairn is broken

### Requirement: A low disk on a fleet machine is alerted once

The deploy watchdog SHALL send one alert when the host reports a fleet machine's disk below the limit, naming the machine and its free space. The host SHALL own the limit and judge every reading; the watchdog SHALL NOT compute it. The next alert for the same disk SHALL come only after a reading at least 10 percent above the limit, or after the host stops listing that disk. A disk that was not read, a machine that is offline, and a host that cannot be read SHALL neither send an alert nor end one. An alert that names only low disks SHALL NOT name the page about going back.

#### Scenario: A disk falls below the limit

- **WHEN** the host reports a machine's disk below the limit in one cycle and again in the next
- **THEN** the watchdog alerts once, with the machine's name and its free space

#### Scenario: Free space swings around the limit

- **WHEN** a disk with an open alert rises above the limit by less than 10 percent and falls below it again
- **THEN** the watchdog sends no second alert

#### Scenario: A machine with an open alert goes offline

- **WHEN** the machine's disk is not read for some cycles and is then low again
- **THEN** the watchdog sends no second alert

### Requirement: Old copies are deleted after a good update

After a successful update, a machine SHALL keep the live release and the previous one, and SHALL delete older release folders and staging folders that Cairn made.

#### Scenario: A third update on one machine

- **WHEN** an update succeeds on a machine that holds two earlier releases
- **THEN** the older of the two is gone and the previous one is still there

### Requirement: A failed setup step names its cause

When a step of setup or install fails, the output SHALL name the command that failed and the first line of its error. A step that waits for a person SHALL say what it waits for.

#### Scenario: Claude's registration fails

- **WHEN** an install cannot register the corpus tools with Claude
- **THEN** it prints the command, its exit code and its error, and exits non-zero

#### Scenario: Claude is not signed in

- **WHEN** a lane start or the setup check on Windows meets a Claude that is not signed in
- **THEN** it says so instead of waiting in silence
