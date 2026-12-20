## ADDED Requirements

### Requirement: A v1.0.0 tag follows a verified fleet

The operator SHALL tag v1.0.0 only after every machine runs the same release, ticketed lane starts appear on Tracked Work from every machine, and the Nightly and scheduled Install runs pass.

#### Scenario: Sign-off checks pass

- **WHEN** all five machines run the release, a ticketed lane from each appears on Tracked Work, and Nightly and Install runs are green
- **THEN** the operator tags v1.0.0

#### Scenario: A check fails

- **WHEN** any machine, lane start, Nightly test or Install run fails its check
- **THEN** the tag waits and the failure gets a ticket in this project
