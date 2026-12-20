## ADDED Requirements

### Requirement: The Install check is the only required nightly install result
Each night, for macOS and for Windows, Install runs SHALL produce one Install check result. Its stages are: machine ready (the fresh machine's own checks, defined with the test machines), install with the public installer, setup finished with its completion receipt, a health check, product uninstall, and the three uninstall checks (nothing of Cairn's left running, credentials it created removed or named, planted user files unchanged). No other stage may change this result.

#### Scenario: Every required stage passes
- **WHEN** every required stage has a readable receipt for the night with outcome "passed"
- **THEN** that platform's Install check reads "passed" for that night

#### Scenario: A stage outside the required path fails
- **WHEN** the browser, agent, reinstall, gateway or deployed-journey stage fails
- **THEN** the Install check result for that platform is unchanged

### Requirement: The health check has a fixed oracle per platform
The health check SHALL assert, through the launcher the installer put on the machine: the installed CLI reports the build selected for the night; every service the installer registers on that platform (launchd agents on macOS, the scheduled tasks or services on Windows) is registered and running; and the installed web app answers an authenticated request through the tunnel. It SHALL NOT fall back to running the published CLI directly.

#### Scenario: The installed launcher is missing
- **WHEN** the installed launcher is absent after setup
- **THEN** the health check fails naming the missing launcher

#### Scenario: The installed build differs
- **WHEN** the installed CLI reports a build other than the one selected for the night
- **THEN** the health check fails naming both builds

### Requirement: A result is computed from receipts of stages that ran
Each stage SHALL write a receipt naming the stage, its outcome, the run, the attempt, the machine image, the machine instance and the build it ran against. The outcome is "passed" or "failed", and for the machine-ready stage "passed" or "blocked". A platform's result SHALL be computed only from receipts whose run, attempt, image, instance and build match the night's selection, by these rules in order: a "blocked" machine-ready receipt makes the result "not tested", naming the check; otherwise any required stage with outcome "failed" makes the result "failed"; otherwise any required stage, machine ready included, whose receipt is missing, unreadable or mismatched makes the result "not tested" with that stage named; otherwise the result is "passed".

#### Scenario: A stage is skipped
- **WHEN** a required stage has no receipt for the night's run and attempt and no required stage failed
- **THEN** the platform reads "not tested", with the missing stage named, and never "passed"

#### Scenario: A receipt cannot be read
- **WHEN** a required stage's receipt exists but cannot be parsed
- **THEN** that stage counts as missing

#### Scenario: A receipt names another build, image or instance
- **WHEN** a receipt's build, image or instance differs from the night's selection
- **THEN** that stage counts as missing

#### Scenario: A failure and a later missing stage
- **WHEN** setup has a "failed" receipt and a later stage has no receipt
- **THEN** the platform reads "failed", naming setup

### Requirement: A stage stops at its first error, and removal is always checked
Within the install, setup and health stages, the run SHALL stop at the first error and report that error's own text. After an install that started writing, the run SHALL still attempt product uninstall before the machine is discarded. The three uninstall checks SHALL each run and report on their own, whatever the others found.

#### Scenario: Setup fails midway
- **WHEN** setup exits with an error after files or services were created
- **THEN** the result names the setup error first, and uninstall and each of its three checks still run and report separately

#### Scenario: One uninstall check fails
- **WHEN** the "nothing left running" check fails
- **THEN** the credentials check and the planted-files check still run and report

### Requirement: Joining a second machine reports its own nightly result
Each night, a member SHALL join a host, be approved, and be removed and revoked, and this SHALL be reported as its own result with its own receipts, separate from each platform's Install check.

#### Scenario: Member removal fails
- **WHEN** the member's removal or its revocation fails
- **THEN** the member result reads "failed" with the first error, and the platforms' Install check results are unchanged

### Requirement: The moved stages run nightly in their own workflow
The stages moved out of the required path (browser, agent start and stop, gateway or adoption, and the deployed journeys on both pairings) SHALL run in the Installed product workflow. The watcher SHALL dispatch it each night after the Install check's final outcomes are recorded, with the same commit the Install check was pinned to, and its receipts SHALL name that commit. Its results are recorded and never sent as phone alerts. It runs whatever the Install check reported, on its own machines, so a failed Install check never hides these results and these results never change the Install check.

#### Scenario: The Install check has its final outcomes
- **WHEN** every platform has a final Install check outcome for the night
- **THEN** the Installed product workflow runs on the same commit and records each stage's result

#### Scenario: The Install check failed
- **WHEN** a platform's Install check reads "failed"
- **THEN** the Installed product stages still run and record their own results

### Requirement: Uninstall can run on its own
Product uninstall and its three checks SHALL be runnable as a stage on their own, on macOS and on Windows, starting from a machine with a known installed state.

#### Scenario: Uninstall dispatched alone
- **WHEN** only the uninstall stage is dispatched
- **THEN** it starts from the installed starting state, runs uninstall and the three checks, and reports without running install first
