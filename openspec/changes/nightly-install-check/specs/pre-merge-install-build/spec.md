## ADDED Requirements

### Requirement: A branch Install run can install the pull request's build
A manually dispatched Install run SHALL be able to install a build made from a pull request's head, through the same public installer path a published build uses.

#### Scenario: Installer fix tested before merge
- **WHEN** an Install run is dispatched on main with the pull-request build selected
- **THEN** the machines install the build made from that head, and the receipts name that build

#### Scenario: The build cannot be made
- **WHEN** the pull request's build fails or is missing
- **THEN** the run reads "not tested", naming the build step, before any test machine starts

### Requirement: Only a reviewed head from this repository is built and installed
A pull-request build SHALL be made only for a commit that an allowed dispatcher names and that GitHub reports as the current head of an open pull request from a branch of this repository. Forks are refused. The build SHALL be made by a workflow that is defined on main and dispatched on main, taking the pull request's number and commit as inputs; no workflow file from the pull request's branch takes part in building or uploading. The job that checks out and builds the commit SHALL run on a runner created for that job and discarded after it, with a read-only token and no secrets, and SHALL hand over only the four fixed-name archive and checksum files. A separate job in the same main workflow SHALL upload them: it never checks out or executes the pull request's code, treats the four files as data, and verifies both checksums before and after upload. The Install run that then installs the build SHALL also be dispatched on main, with the pull request's commit and the preview location as inputs, so the workflow and the test harness that run with test credentials come from main and only the installed product comes from the pull request. A pull request that changes the harness itself is tested by an ordinary branch run against the published build, not this way. Test machines that install a pull-request build SHALL hold only test accounts and test credentials, and the AWS role they are launched with SHALL have no permission beyond its own run's instance.

#### Scenario: A fork's head is named
- **WHEN** the named commit belongs to a pull request from a fork
- **THEN** no build is made and the run reads "not tested", naming the refusal

#### Scenario: The head moved after approval
- **WHEN** the pull request's head no longer equals the named commit
- **THEN** no build is made

### Requirement: Pull-request builds stay out of the public release path
A pull-request build SHALL be stored only in a preview location separate from the production downloads, for at most one day. It SHALL NOT change the public download page, the latest links, or any release or release tag; the job that writes releases SHALL NOT run for a pull-request build.

#### Scenario: A branch run finishes
- **WHEN** a branch run with a pull-request build completes
- **THEN** the download page and latest links still point at the published build, and no release or tag exists for the pull request's commit
