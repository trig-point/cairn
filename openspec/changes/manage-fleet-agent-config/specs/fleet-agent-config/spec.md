## ADDED Requirements

### Requirement: Operator profile ownership and history
Cairn SHALL keep the operator profile and its revision history in a reserved subtree of the host's configured corpus authoring root. Generic corpus publishers, indexers and document APIs SHALL exclude the profile directory. Each revision SHALL have a parent, author and retained diff. Cairn SHALL verify an isolated copy of the profile and restore the published profile and its history together into a working host. The release SHALL supply the common mechanism and native adapters.

#### Scenario: Back up the profile without exposing it through the corpus
- **WHEN** the operator backs up a corpus containing a profile
- **THEN** the backup includes the profile and its revision history
- **AND** generic publishing, search and direct document reads cannot return those files

#### Scenario: Restore the published profile
- **WHEN** the host restores a corpus backup containing a profile with published revisions
- **THEN** Cairn recovers the complete history of those revisions, their diffs and the selected revision
- **AND** Cairn starts a new profile epoch for each recovery from backup, including when the recovered revision ID matches an earlier publication
- **AND** Cairn rejects approvals, replies and readiness receipts from the previous epoch

#### Scenario: Production cutover waits for off-host restore
- **WHEN** the operator prepares to switch production to the Cairn profile
- **THEN** cutover requires a recorded restore from an off-host corpus backup, native adapter pilot and managed launch verification
- **AND** the existing agent-config source remains available as a fallback until that restore passes

### Requirement: Approve changes through Cairn
Cairn SHALL provide CLI operations for editing a profile from a named base, submitting and reviewing a diff, publishing, viewing history, rollback, backup verification and live restore. Agents SHALL have proposal access. Publication, rollback and live restore SHALL require a separate operator confirmation bound to the action, the current profile identity and the reviewed content or verified backup digest. Rollback SHALL publish a new revision within the current epoch. After cutover, Cairn SHALL treat direct changes to managed harness files as drift. A later web editor SHALL use the same operations and authorization.

#### Scenario: Publish an agent proposal
- **WHEN** an agent submits a proposal
- **THEN** the operator can inspect its exact diff and running fleet installs keep their approved revision
- **AND** an agent presenting proposal authority is denied publication, rollback and live restore
- **AND** operator approval publishes only the reviewed content against the reviewed base

#### Scenario: Review on a stale base
- **WHEN** another publication or restore changes the current profile identity before a proposal is approved
- **THEN** the approval reports a conflict and preserves the current revision

#### Scenario: Roll back a revision
- **WHEN** the operator selects an older revision to restore
- **THEN** Cairn publishes a new revision with the selected content and records its diff and rollback origin

#### Scenario: The verified backup changes before import
- **WHEN** a live restore submits bytes other than those bound to the operator confirmation
- **THEN** Cairn rejects the restore and preserves the active profile

### Requirement: Import reviewed profile content
Cairn SHALL import from an explicit inventory with a disposition for each in-scope rules, skill, hook and workflow file and its required dependencies. Host validation SHALL exclude credentials, auth and trust stores, secret environment values, private/work skills, session data, account bindings, all Acme material and every source resolved under the operator's Acme checkout root. Validation SHALL run before the host first writes any draft, approved revision or recovered profile. Managed hooks SHALL reference built-in Cairn handlers through their native adapters.

#### Scenario: Reject content outside the profile
- **WHEN** an import includes an unclassified file, an escaping symlink, a credential fixture, or a Acme skill
- **THEN** Cairn refuses to store or publish that draft and reports the rejected entry without exposing its contents

#### Scenario: Move the orchestrator workflow first
- **WHEN** the operator imports the initial profile
- **THEN** the reviewed shared rules and orchestrator skill use supported Cairn entry points, with their dependencies resolved or explicitly excluded from the supported workflow

### Requirement: Distribute approved revisions to fleet members
Cairn SHALL deliver approved profile revisions to authenticated, non-revoked members over the fleet connection. Members SHALL compare desired and installed revisions on startup and reconnect and when the host publishes. Delivery and readiness SHALL identify the host profile epoch and revision. Each member SHALL verify content and report per-harness readiness, including the desired revision, observed active revision when known, and any mismatch reason. The member SHALL compare its staging target against the current desired identity before activation.

#### Scenario: A disconnected member misses a revision
- **WHEN** a member reconnects after missing a publication
- **THEN** it checks the host's current revision, fetches it if needed, and reports readiness only after verifying native activation

#### Scenario: Receipt is absent
- **WHEN** the fleet has no verified readiness receipt for the requested harness
- **THEN** readiness is unknown, even if the host has delivered the revision bytes

#### Scenario: Publication supersedes a staged revision
- **WHEN** the host publishes a newer revision while a member stages an older one
- **THEN** at the activation check the member discards the superseded staging and reconciles the newer revision

### Requirement: Activate through native harness discovery
Cairn SHALL stage and verify the full revision before activation. It SHALL preserve foreign settings, recover an interrupted update, and retain the previous verified revision for ordinary local sessions while a replacement is unavailable. Claude Code and Codex SHALL use native instruction, skill and hook discovery on supported fleet environments. A fresh harness process SHALL prove discovery and applicable native hook behavior before Cairn reports active readiness. A required blocking hook SHALL both execute and prevent a representative prohibited action. Readiness SHALL bind the managed file hashes, harness version and native hook trust. Later harnesses SHALL meet the same checks before being marked supported.

#### Scenario: The new revision fails validation
- **WHEN** a downloaded revision is corrupt, activation is interrupted, or a required native hook lacks trust
- **THEN** Cairn retains or restores the previous verified local revision, reports the cause and withholds readiness for the new revision

#### Scenario: The verified installation changes
- **WHEN** managed bytes, discovery entries, the harness version or required hook trust changes after activation
- **THEN** the executor withholds managed starts until readiness is verified again

#### Scenario: The required hook runs without blocking
- **WHEN** a required hook executes on a prohibited action and the harness still performs the action
- **THEN** Cairn withholds readiness for that harness

### Requirement: Start managed lanes against an approved revision
Cairn SHALL launch through its existing managed spawn boundary and preserve launch identity and observed prompt delivery. Before relaying a ticketed start, the orchestrator workflow SHALL enforce the existing ticket approval check. For operator web spawns the sidecar SHALL supply the expected profile identity from host state. Managed spawn requests SHALL carry the expected profile epoch and revision to the receiving executor. The executor SHALL validate local readiness and obtain final authorization from the host before creating a workspace or pane, including on remote targets. The host SHALL order final authorization with profile publication and restore. Cairn SHALL record the granted revision against the provider session and use it for all managed skill and hook reads. Cairn SHALL retain pinned files while any session uses them.

#### Scenario: The ticket is unapproved
- **WHEN** an orchestrator requests a managed ticketed start and the ticket is missing, invalid or unapproved
- **THEN** Cairn refuses before relaying a spawn request

#### Scenario: The target is stale
- **WHEN** the request has a missing or unsupported profile identity, the member cannot obtain host authorization, or its pinned files do not match local readiness
- **THEN** Cairn reports the launch refusal without creating a workspace or pane or delivering a prompt on that member

#### Scenario: Publication races with launch
- **WHEN** a new profile publication commits before the host authorizes a start for the old revision
- **THEN** the host refuses the old request as stale

#### Scenario: Publication follows launch authorization
- **WHEN** the host authorizes a start before the new publication commits
- **THEN** that start can complete on its granted revision

#### Scenario: The target is ready
- **WHEN** Cairn's existing admission path selects a member with the requested harness at the approved revision
- **THEN** normal launch checks run and a successful start records the verified revision and observed prompt delivery

#### Scenario: A running session reads a skill after publication
- **WHEN** a session invokes a managed skill or hook after a newer revision activates on its member
- **THEN** the session reads from its pinned launch revision

#### Scenario: Resume a pinned session after publication
- **WHEN** a resume or bulk move would continue a provider session with a recorded pin
- **THEN** the destination starts it only after verifying and receiving authorization for the pinned revision in the current epoch
- **AND** an unavailable or unverifiable pin leaves the saved session available and starts no workspace or pane
