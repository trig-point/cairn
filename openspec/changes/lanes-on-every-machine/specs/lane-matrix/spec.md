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
