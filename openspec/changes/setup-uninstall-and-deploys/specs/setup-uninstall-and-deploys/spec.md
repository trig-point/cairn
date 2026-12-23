## ADDED Requirements

### Requirement: An upgrade never loses an agent in silence

An install or upgrade that restarts Herdr SHALL wait until Herdr has rebuilt its own session, and SHALL then resume every agent that was attached before. When an agent is not back, the command SHALL name it and exit non-zero.

#### Scenario: Herdr needs longer than usual

- **WHEN** Herdr rebuilds a large session after its restart and does not answer yet
- **THEN** the upgrade waits for it and resumes the agents afterwards

#### Scenario: One agent does not come back

- **WHEN** an attached agent cannot be resumed
- **THEN** the command names the agent and exits non-zero

### Requirement: A host update can go back by itself

When an update leaves the host unhealthy, the deploy watchdog SHALL alert the operator at once and SHALL go back by running the previous release's own install. It SHALL run on a machine that is always on and that the update does not touch at that moment.

#### Scenario: The update ends with FAILED

- **WHEN** the update tool writes a FAILED receipt
- **THEN** the watchdog alerts the operator and starts counting failed health checks immediately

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
