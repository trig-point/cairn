## ADDED Requirements

### Requirement: One watcher owns each night's slot
A watcher on a fleet machine, outside GitHub Actions, SHALL be the only thing that starts the nightly Install check; the workflow's own schedule trigger SHALL be removed in the same change that turns the watcher on. Each night has one slot identifier, the night's date in Eastern time. At 2:00 AM Eastern time the watcher SHALL select the newest commit of main whose build is published completely and whose CI on main has passed or still runs, and dispatch the Install check with that commit and the slot identifier as inputs. It SHALL look through main's newest commits, the head first, up to one named limit (`newestBuildsLimit`). Before 2:30 AM it SHALL NOT pass over a commit whose build may still come or whose state could not be read: it asks again on its next tick. From 2:30 AM it SHALL take the newest one read as published. When it takes an older commit and read that the head had no build, it SHALL record that in the slot. A commit whose CI ended without passing, has a job that did, or never started is passed over at once. When no commit within the limit qualifies, or from 2:30 AM the CI list cannot be read, the watcher SHALL take the newest published build and name it in its log. The workflow SHALL show the slot identifier in its run name, SHALL hold one concurrency group per slot identifier, and SHALL end as a duplicate, before any machine starts, when an earlier run for the same slot identifier exists.

#### Scenario: A dispatch has been attempted
- **WHEN** the watcher has claimed the slot's one dispatch attempt
- **THEN** the claim stays in place for the life of the slot. The watcher lists runs by slot identifier and adopts one if it appears. A definite refusal is recorded as `DISPATCH_REFUSED`. No dispatch starts after 2:40 AM ET or once the slot has a final outcome.

#### Scenario: Two runs are created for one slot
- **WHEN** a second run starts for a slot identifier that already has a run
- **THEN** the second run ends as a duplicate before any machine starts, and the watcher keeps the first

### Requirement: The watcher starts the proof of a night that passed
GitHub starts the hourly build proof hours late. When both platforms' final outcomes are "passed" and the night's start and update run passed for the same build, the watcher SHALL start the build proof with that build's commit once its CI on main has passed. It SHALL start none after 8:00 AM Eastern time. A proof that ended without its proof file SHALL be started again on the next tick, at most three times, while CI still reads as passed. The night is settled when the proof file is public and no proof runs any more, or when 8:00 AM has passed. A list that cannot be read is never taken for a missing or a passed run. The build proof still reads every run itself; the watcher only decides when it starts.

#### Scenario: The build's CI has not passed yet
- **WHEN** the build's CI still runs after its install, start and update runs passed
- **THEN** each tick reads it again, and the proof starts on the first tick that reads it as passed

#### Scenario: The build's CI ended without passing
- **WHEN** the CI run was canceled or failed, or one of its jobs was while the run still shows as queued
- **THEN** no proof starts, and the watcher's log names the run and how it ended

#### Scenario: The proof does not start
- **WHEN** GitHub refuses the start
- **THEN** the tick fails with `PROOF_NOT_STARTED`, the start does not count, and the next tick tries again

#### Scenario: GitHub's answer to the start is lost
- **WHEN** the watcher cannot tell whether GitHub made the start
- **THEN** the tick fails with `PROOF_NOT_STARTED` and the start counts while GitHub may still list its run. When GitHub lists none five minutes later, the start does not count and the proof is started again

### Requirement: Each platform gets exactly one final outcome per night
For each night and platform the watcher SHALL record exactly one final outcome, decided in this order: "not tested" when no commit within that limit has a published build by 2:30 AM Eastern time; "missing" when a build was selected and no run exists for the slot at 2:45 AM; "missing" when the run has no final result for the platform at 5:00 AM, naming the last stage that wrote a receipt, or "before the first stage" when none did; otherwise the result the run computed. The watcher SHALL write a final outcome and its queued alert in one durable write, so an outcome that needs an alert is never recorded without one. The three times are stored in one place and tuned from measured runs. A record without a final outcome for every platform is not a complete record.

#### Scenario: The build is not published in time
- **WHEN** neither main's head nor an older commit within the limit has a published build by 2:30 AM Eastern time
- **THEN** each platform's final outcome is "not tested", and the 2:45 AM rule does not apply

#### Scenario: The newest commit has no build
- **WHEN** main's head has no published build and an older commit within the limit has one
- **THEN** the run installs that older build, and every phone message about the night says that the newest main has no build

#### Scenario: The run never starts
- **WHEN** a build was selected and a complete listing confirms no run for the slot at 2:45 AM ET
- **THEN** each platform's final outcome is "missing" with `RUN_MISSING` and any recorded `DISPATCH_REFUSED` code

#### Scenario: The run starts and never finishes
- **WHEN** a platform has no final result at 5:00 AM Eastern time
- **THEN** that platform's final outcome is "missing", naming its furthest verified stage. `RESULT_MISSING` requires a complete artifact listing with no match for the run, attempt and platform. A listed artifact that yields no verified final leaves the result `EVIDENCE_UNAVAILABLE`.

### Requirement: The operator is alerted on a failed, skipped or missing check
For each platform whose final outcome is "failed", "not tested" or "missing", the watcher SHALL send the operator one phone notification naming the platform, the stage, the cause, and a link: the run when one exists, otherwise the Install runs workflow page. It SHALL send one message when that result recovers. A passing night sends nothing. The cause SHALL always be a fixed phrase chosen from a list kept with the watcher: one per outcome for "not tested" and "missing", and for "failed" the phrase mapped to the stage's reported error code, or "see the run" when the code is not on the list. No text from a log reaches the notification.

#### Scenario: Install fails on Windows with a known error code
- **WHEN** the Windows Install check fails at setup with an error code on the list
- **THEN** the operator receives one notification with "Windows", "setup", that code's fixed phrase and the run link

#### Scenario: The failure has no listed code
- **WHEN** the failed stage reports no code, or one not on the list
- **THEN** the cause reads "see the run"

#### Scenario: The same failure repeats
- **WHEN** the same platform and stage fail on consecutive nights
- **THEN** the operator is notified once per night, not once per job

### Requirement: Undelivered alerts are kept and retried
The watcher SHALL keep every alert in a durable queue on its machine until the notification service accepts it, and SHALL retry on a backoff without limit. "Delivered" means the service accepted the publish. An alert older than one hour and still undelivered SHALL also be written to the Operator asks page.

#### Scenario: Delivery is down
- **WHEN** the notification service refuses or cannot be reached
- **THEN** the alert stays queued across watcher restarts and is retried until accepted

### Requirement: The fleet host reports whether it can admit members
The fleet host SHALL expose a readiness signal computed with the same identity and file checks that admission uses. The watcher SHALL alert the operator within ten minutes when the signal reports the host cannot admit, or when the signal is older than ten minutes.

#### Scenario: A protected file has the wrong owner
- **WHEN** the host's protected config would be refused by admission's own check
- **THEN** readiness reports "cannot admit" with a short fixed reason, and the operator is alerted

#### Scenario: One request is denied
- **WHEN** a single join request is denied for its own reason
- **THEN** readiness is unchanged and no alert is sent

### Requirement: A refused admission shows its reason
When the host refuses an admission, the web app's approval SHALL show a short fixed reason from the host, not only "Admission failed".

#### Scenario: Approval refused
- **WHEN** the operator approves a join and the host refuses it
- **THEN** the web app shows the host's short reason

### Requirement: A failed check starts one fix lane, through the normal lane gate
On a "failed" Install check, the watcher SHALL find or file one bug ticket for that night, platform and stage, keyed so a repeated event finds the same ticket, citing the failing command, its output location and the commit, with the allowlist reason for an install-run fix. It SHALL then start one lane on that ticket through the same lane-start approval every lane uses. When the ticket cannot be found or filed, or lane-start refuses, no lane starts and the operator's alert says so. After the lane's fix is available to test, the failed stage SHALL be rerun. The lane stops and alerts after one failed rerun. "Not tested" and "missing" start no lane.

#### Scenario: A fix lane's rerun fails
- **WHEN** the rerun after the first fix fails again
- **THEN** no second lane starts, and the operator is alerted that the automatic fix did not work

#### Scenario: The failure event arrives twice
- **WHEN** the watcher sees the same failed result again for the same night
- **THEN** it finds the same ticket and starts no second lane

#### Scenario: Lane-start refuses
- **WHEN** lane-start refuses the ticket
- **THEN** no lane starts, and the alert names the refusal

### Requirement: A second machine checks the watcher each morning
A check on a different machine from the watcher SHALL, at 6:00 AM Eastern time, read the watcher's record for the night and alert the operator through its own route unless the record is readable, holds a final outcome for every platform, and shows a queued or delivered alert for every outcome other than "passed".

#### Scenario: The watcher's machine is down
- **WHEN** the second check cannot read a record for the night at 6:00 AM Eastern time
- **THEN** the operator is alerted that the watcher did not finish the night

#### Scenario: The watcher stopped after dispatching
- **WHEN** the record exists but lacks a final outcome for a platform
- **THEN** the operator is alerted that the watcher did not finish the night
