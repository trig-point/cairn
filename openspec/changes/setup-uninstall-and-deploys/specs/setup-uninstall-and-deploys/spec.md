## ADDED Requirements

### Requirement: An upgrade never loses an agent in silence

An install or upgrade that restarts Herdr SHALL wait until Herdr has rebuilt its own session, and SHALL then resume every agent that was attached before. When an agent is not back, the command SHALL name it and exit non-zero.

#### Scenario: Herdr needs longer than usual

- **WHEN** Herdr rebuilds a large session after its restart and does not answer yet
- **THEN** the upgrade waits for it and resumes the agents afterwards

#### Scenario: One agent does not come back

- **WHEN** an attached agent cannot be resumed
- **THEN** the command names the agent and exits non-zero

### Requirement: A failed host update is seen at once

When a host update fails or the host stops working, the deploy watchdog SHALL alert the operator at once, once per incident and once per update result, and SHALL name the way back and what it loses when going back can help. It SHALL change nothing on the host. It SHALL run on a machine that is always on and that the update does not touch at that moment.

#### Scenario: The update ends with an outcome that is not good

- **WHEN** the update tool writes a FAILED receipt or holds the update, also inside the time an update may run
- **THEN** the watchdog alerts with that outcome once, and names the way back only for an outcome that leaves the new release broken. An outcome without a way back does not stand in for the alert that Cairn is not working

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
- **THEN** the watchdog alerts that it cannot reach the host, does not say that Cairn is broken, and names no way back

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
