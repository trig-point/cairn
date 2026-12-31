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

### Requirement: A host update runs behind an update hold until it opens

A host update SHALL publish the hold pointer before candidate tasks start, install with the sidecar held, and start phase one tasks without the notify task. The saved stop list SHALL keep the notify task for rollback, and the notify task SHALL NOT be Running while the host is held. Held health (`updateHold: true`) SHALL NOT count as full health. After a durable open decision, the runner SHALL confirm full health, start the notify task with bounded retries, end the journal, and clear the hold pointer. A notify activation failure SHALL record a durable warning and SHALL NOT roll back an opened host. Every terminal path SHALL write `decision.json` before finishing.

#### Scenario: The candidate serves held and passes its checks

- **WHEN** the candidate sidecar serves the target build held, the canary passes, and Herdr is unchanged
- **THEN** the runner records open, confirms full health, starts the notify task, ends the journal, and clears the hold pointer

#### Scenario: Herdr moved during an outside fault

- **WHEN** the canary reports an outside fault but Herdr changed since the snapshot
- **THEN** the runner does not honor the outside fault and goes back instead

#### Scenario: Notify cannot start after open

- **WHEN** the host opened but the notify task does not start within its retries
- **THEN** the new release stays, the receipt carries the warning, and nothing rolls back

### Requirement: Going back restores from the update hold

A rollback SHALL pass `--from-update-hold` only after a durable go back decision and only once candidate tasks have stopped. The hold pointer SHALL be cleared before any old release start and in every journal ending path. On `ROLLBACK-UNSAFE` the journal SHALL stay unended and the hold pointer SHALL stay in place, so nothing auto releases the hold. A manual `close-journal <digest> stayed` SHALL be the explicit manual release.

#### Scenario: The update fails its checks

- **WHEN** the candidate fails after the switch and the runner records go back
- **THEN** candidate tasks stop, the restore runs from the update hold, and the old release starts with the pointer cleared

#### Scenario: The rollback itself is unsafe

- **WHEN** going back cannot complete safely
- **THEN** the journal stays unended, the hold pointer stays in place, and only a manual close releases it

### Requirement: A crash after the decision settles the same way

A runner that stops after a durable decision SHALL settle from that decision on recovery. An open decision SHALL run the same post-open activation as the live path. A go back decision SHALL restore as above. On the herdr track, exit 5 (`RESUME-UNCONFIRMED`) after a passing canary and Herdr resume check SHALL stay the outcome: the new release remains and the receipt names the unconfirmed resumes.

#### Scenario: The runner dies after recording open

- **WHEN** the runner stops after recording open but before finishing
- **THEN** recovery confirms full health, starts the notify task, ends the journal, and clears the hold pointer

#### Scenario: Herdr resumes stay unconfirmed

- **WHEN** install exits 5, the canary passes, and a resume stays unconfirmed on the herdr track
- **THEN** the update ends `RESUME-UNCONFIRMED` with exit 5 on the new release
