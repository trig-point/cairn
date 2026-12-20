## ADDED Requirements

Historical requirements. Use [managed provider lanes](../../../../changes/provider-settings/specs/managed-provider-lanes/spec.md) for implementation. The [replacement map](../../../../changes/provider-settings/design.md#5-disposition-of-earlier-requirements) names the superseded requirements.

### Requirement: Gemini is a supported agent kind

The contract SHALL list `gemini` as a supported agent kind in every table keyed by agent kind, including the kind-typed tables in the connector and the web app. Its built-in launch models SHALL be `gemini-4-neon`, `gemini-3.5-flash`, `gemini-2.5-pro` and `gemini-3.1-flash-lite`, with `gemini-4-neon` first. Its effort levels SHALL be empty until a later change adds them. It SHALL accept no extra launch arguments, and its slash command list SHALL be empty. Its launch route SHALL be `none`. Each closed table SHALL carry an independently written totality test that names the `gemini` row by hand. The connector protocol SHALL move to 49. The minimum admitted version SHALL stay unchanged. The sidecar SHALL NOT send a Gemini start to a connector below 49; it SHALL refuse that spawn with `gemini-connector-outdated` and the copy "Update Cairn on this machine to use Gemini".

#### Scenario: A member on the previous protocol

- **WHEN** a member's connector is on protocol 48 and a Gemini spawn is placed there, by explicit machine or automatic placement
- **THEN** the member stays admitted and the sidecar refuses the spawn with `gemini-connector-outdated` without calling the connector

#### Scenario: Effort is asked for a Gemini lane

- **WHEN** a start request names kind `gemini` with any effort level
- **THEN** the connector refuses it with a reason that says Gemini takes no effort level

#### Scenario: The gateway is configured

- **WHEN** a machine has a model gateway route for Claude Code and Codex
- **THEN** its Gemini launch route is still reported as `none`

### Requirement: Gemini starts through herdr with a Cairn session id

The connector SHALL start a Gemini lane through herdr's `gemini` kind. The arguments SHALL include `--session-id` with a new lowercase v4 UUID and SHALL include `-m <model>` when a model is given. The arguments SHALL include `--skip-trust` only when the pane's resolved working folder is inside the machine's spawn root. The lane's identity SHALL be bound to that UUID through the session tuple for the pane, recorded through herdr when herdr does not list it. Binding SHALL be relied on only after a smoke run shows both the tuple and the CLI's session file for that UUID. A bypass start SHALL require the machine's bypass permission, SHALL add `--yolo` and no other approval or sandbox flag, and SHALL be refused with `bypass-unrecorded` until the Bypass mark can show on the lane's row. Until this requirement is built, every launch path SHALL refuse kind `gemini`.

#### Scenario: A lane starts with a model

- **WHEN** the operator starts a Gemini lane inside the spawn root with model `gemini-4-neon`
- **THEN** herdr receives kind `gemini` with `--skip-trust`, `--session-id <uuid>` and `-m gemini-4-neon`, and the lane's bound session id is that UUID

#### Scenario: A start whose folder is outside the spawn root

- **WHEN** a Gemini start reaches the connector with a resolved working folder outside the spawn root
- **THEN** herdr receives no `--skip-trust`, and the CLI's trust prompt is reported as needing a person for `folder-trust`

#### Scenario: Bypass is chosen

- **WHEN** a Gemini lane starts with bypass permissions on a machine that allows bypass, after session binding is proven
- **THEN** its arguments include `--yolo`, do not include `--approval-mode`, and the lane's row shows the Bypass mark

### Requirement: Gemini lanes resume by session id

A resume SHALL check that the recorded Gemini session exists for the requested folder by matching the full UUID against the session file the CLI wrote, not a prefix of it, then start the CLI with `--resume <uuid>`. The spawn relay SHALL accept a resume for kind `gemini`. Launch readback for a Gemini process SHALL report only the model, from `-m` or `--model`. Bypass and session id SHALL come from identity binding.

#### Scenario: A lane is resumed

- **WHEN** the operator resumes a Gemini lane whose recorded session exists in that folder
- **THEN** the CLI starts with `--resume` and that UUID, and the lane keeps its identity

#### Scenario: The session is gone

- **WHEN** the recorded Gemini session does not exist for the requested folder
- **THEN** the resume is refused before herdr is called

#### Scenario: A Cairn-started lane is read back

- **WHEN** the connector reads the argv of a Gemini lane it started with `-m gemini-4-neon`
- **THEN** it reports model `gemini-4-neon` and no effort

### Requirement: Managed placement accepts Gemini without a profile

A managed spawn SHALL accept kind `gemini`, confirm the member's Gemini route as `none` from the connector's managed route report, read the member's Gemini CLI version from its harness report, and place the lane like other kinds. A Gemini spawn SHALL read no approved agent profile and SHALL record no profile until profiles support Gemini.

#### Scenario: A fleet with an approved profile

- **WHEN** the fleet has an approved Claude Code profile and the operator starts a Gemini lane
- **THEN** the spawn is placed without a profile refusal and records no profile

#### Scenario: The gateway is on or off

- **WHEN** a Gemini spawn is placed on a member with the model gateway configured, and again with it off
- **THEN** both spawns are placed and neither fails the launch-time route check

### Requirement: Gemini panes are read like other lanes

A fleet row SHALL show kind `gemini` when herdr's agent list reports `gemini` for the pane. The sidecar SHALL report a Gemini start stopped at the CLI's trust prompt as `folder-trust`, at its sign-in picker as `gemini-sign-in`, and with no `gemini` command as `agent-command-not-found`. An idle Gemini pane SHALL be read for the CLI's empty prompt and reported as waiting when it shows one, and as unknown when the screen cannot be read. Process capture for kill and restart reports SHALL label the Gemini CLI process in a pane's process tree on macOS and Windows, using the process arguments measured for each platform.

#### Scenario: A managed spawn reaches the prompt

- **WHEN** a managed Gemini spawn's pane shows the CLI's empty prompt
- **THEN** the row reads as waiting, and the spawn relay claims the lease and delivers the first prompt

#### Scenario: The CLI is waiting for sign-in

- **WHEN** the Gemini pane shows the sign-in picker after start
- **THEN** the spawn is reported as needing a person for `gemini-sign-in` and the lane is not shown as ready

#### Scenario: A Gemini pane is killed

- **WHEN** the operator kills a Gemini lane
- **THEN** the kill report labels the Gemini CLI process as the agent

### Requirement: The spawn form offers Gemini where it can start

The spawn form SHALL offer Gemini on a machine whose presence reading for `gemini` is present and whose reported Gemini CLI version is 0.60.0 or later, and not otherwise. Only a connector on protocol 49 or later can report Gemini presence. When Gemini is chosen, the model field SHALL start as `gemini-4-neon`, with the other built-in models as suggestions, and SHALL stay free text; a cleared field sends no model. The form SHALL hide the effort field for a kind with no effort levels. The sidecar's default spawn kinds SHALL include `gemini`. Gemini lanes SHALL show "Gemini CLI" as the CLI name, and chat SHALL say that Gemini conversations are not shown yet.

#### Scenario: A machine without the Gemini CLI

- **WHEN** the operator picks a machine that does not report Gemini as present, or reports a version below 0.60.0
- **THEN** the kind picker does not offer Gemini

#### Scenario: Gemini is chosen

- **WHEN** the operator chooses Gemini on a machine that reports it present
- **THEN** the model field holds `gemini-4-neon` and no effort field is shown
