## ADDED Requirements

### Requirement: A lane matrix cell is green only when the lane starts, takes its brief, reports and closes

For each lane kind (Claude, Codex, gemini) on each fleet machine, a cell SHALL be green only when a lane started with `cairn lane start` takes its brief, its `cairn-report` to its parent exits 0 and the report arrives in the parent's pane, and the lane closes and reads back absent. A cell that cannot apply, such as a kind not installed on a machine by design, MUST be marked not applicable with the reason.

#### Scenario: Report lost after a good start
- **WHEN** a lane takes its brief but its `cairn-report` exits non-zero or the report never reaches the parent
- **THEN** the cell is red and names the observed exit line

#### Scenario: Lane stops on a start-up screen
- **WHEN** `cairn lane start` prints `started-not-delivered` with a screen name
- **THEN** the cell is red and names that screen

#### Scenario: Kind not offered by the installed release
- **WHEN** `cairn lane start` refuses the kind before any lane starts
- **THEN** the cell is red unless the kind is not installed there by design, in which case it is marked not applicable with the reason

### Requirement: Switch harness

The first version SHALL let the operator choose **Switch harness** from an agent's right-click menu and choose another harness on the same machine.

Operator decision (Dec 31, 2026, message `142092cbd3c24cc6b3d90333b99e39cf`, decision `7288469b-d2ec-49ee-b849-dbffaaaa06a9`): “I should just have the ability to right-click. [...] "Switch harness" actually would probably be the best one. Then I've right-clicked it and said "Codex" and that's all I need right now.”

#### Scenario: The operator switches to Codex
- **WHEN** the operator chooses Codex from **Switch harness**
- **THEN** the switch starts a waiting Codex agent in the current agent's folder on the same machine before proceeding with the handover
