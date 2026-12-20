## ADDED Requirements

### Requirement: Nightly's result covers only its slow tests
The Nightly workflow's result SHALL be the result of its test jobs: the native Windows and macOS suites, the files listed in `ci/nightly-only.json`, and the slow real-process journeys. Reporting jobs (guard scans, guard comparison, timing and triage) SHALL still run and SHALL show their own failure under their own name, and SHALL NOT change Nightly's result. This supersedes the parts of the `ci-and-codebase-diet` guardrails and ci-pipeline specs that make a triage failure or an empty timing output turn Nightly red.

#### Scenario: Tests pass and reporting fails
- **WHEN** every test job passes and guard comparison or triage fails
- **THEN** Nightly reads "passed", and the reporting failure shows under its own name with its cause

### Requirement: Nightly reporting does not read Install run history
Nightly triage SHALL NOT read results of Install runs.

#### Scenario: An Install run is still going
- **WHEN** Nightly triage runs while that night's Install run is unfinished
- **THEN** triage reports only Nightly's own tests

### Requirement: A failed job is named with its cause
When a Nightly test job fails, the summary SHALL name the failed test or the collection error. When a job fails before any test is collected, the summary SHALL name the failed step.

#### Scenario: A Windows test fails
- **WHEN** a native Windows test fails
- **THEN** the summary names the test file, the test and its first error

#### Scenario: Checkout fails
- **WHEN** a test job fails at checkout or runner setup
- **THEN** the summary names that step
