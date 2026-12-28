## ADDED Requirements

### Requirement: The architecture model is one checked-in file at three levels

The repository SHALL hold one JSON model of Cairn's architecture, written with one field per line, so that changes to neighboring boxes merge without a conflict. Each box SHALL have a unique kebab-case id, a kind from a closed set, a name, a technology line, a description of at most 120 characters, and at least one code pointer. Each kind SHALL have exactly one allowed parent kind: `person`, `system` and `outside-service` have no parent; `program` and `store` sit in a `system`; `part` sits in a `program`. Only a program SHALL list the libraries it uses. Each connection SHALL have a unique id, two ends, a kind from a closed set (`http`, `websocket`, `socket`, `process`, `file`, `call`), a label of at most 60 characters, and at least one code pointer; neither end SHALL be a box that has parts. A code pointer SHALL be a repository path plus a non-empty symbol: the declaration or call text as written in that file. The model SHALL contain repository paths and plain descriptions only: no machine names, personal paths or employer references.

#### Scenario: A part sits inside a program

- **WHEN** the model gives the sidecar a part named "Web server"
- **THEN** that part's parent is the sidecar program, and the part is drawn only on the sidecar's parts level

#### Scenario: A library is not a box

- **WHEN** the web app program uses `@cairn/contract`
- **THEN** `@cairn/contract` appears in the web app's library list and not as a box on any level

### Requirement: The model check rejects a malformed model or a broken pointer

A check SHALL validate the model and resolve every code pointer against the files in a checkout. It SHALL fail, naming each problem, on: a repeated or non-kebab-case id; a kind outside its closed set; a parent of a kind the parent rule does not allow; a missing parent or connection end; a connection end that is a box with parts; a connection label over 60 characters; a description over 120 characters; a library list on a box that is not a program; a box or connection with no pointer; an empty symbol; a pointer to a missing file; a pointer whose symbol does not appear in its file. It SHALL exit 0 only when no problem is found. A file's line endings SHALL NOT change the result.

#### Scenario: A renamed file breaks a pointer

- **WHEN** a pointer names `packages/sidecar/src/no-such-file.ts`
- **THEN** the check exits non-zero and names that box or connection and the missing path

#### Scenario: A removed function breaks a pointer

- **WHEN** a pointer's symbol no longer appears in its file
- **THEN** the check exits non-zero and names the box or connection, the file and the symbol

#### Scenario: An empty symbol

- **WHEN** a pointer's symbol is the empty string
- **THEN** the check exits non-zero and names the box or connection, even though every file contains the empty string

#### Scenario: A connection ends on a box that has parts

- **WHEN** a connection joins the `cairn` CLI to the sidecar program, and the sidecar has parts
- **THEN** the check exits non-zero and names the connection, because the line belongs on one of the sidecar's parts

#### Scenario: A part placed in the system

- **WHEN** a box of kind `part` has the Cairn system as its parent
- **THEN** the check exits non-zero and names the box and the parent kind it needs

#### Scenario: CRLF line endings

- **WHEN** the same pointed-at file is read once with LF line endings and once with CRLF
- **THEN** the check gives the same result both times

#### Scenario: The real model passes

- **WHEN** the check runs against the checked-in model on a checkout of main where every pointer resolves
- **THEN** it exits 0 and prints the number of boxes, connections and pointers checked

### Requirement: The check is safe on a map Cairn did not write

The check SHALL return its problems for any value parsed from JSON: it never throws, loops or runs out of memory, whatever the ids, parents or field types are. It SHALL refuse every map the page's strict map response refuses, including an unknown field and missing levels, and a level entry that appears twice. A map over the stated limits on boxes, connections and pointers SHALL be refused before the level rule runs.

#### Scenario: A map with parents in a loop

- **WHEN** boxes with ids that are not strings name each other as parents
- **THEN** the check ends and names the bad ids

#### Scenario: A map with an unknown field

- **WHEN** a map carries a field the model does not have
- **THEN** the check refuses it and names the field

### Requirement: The check runs on pull requests in memory and nightly against the code

The check's cases SHALL run on pull requests with the contract package's tests, using in-memory models and an in-memory file reader: for each rule, one model it accepts and one it rejects. The nightly workflow SHALL run the check against the checked-in model and the code on main, and a failure SHALL fail that nightly step with the check's output.

#### Scenario: A pull request changes the check

- **WHEN** a pull request changes the model's validator
- **THEN** the in-memory accepted and rejected cases run in that pull request's CI

#### Scenario: A pointer breaks on main

- **WHEN** a merged change renames a file the model points at
- **THEN** the next nightly run fails the check's step and names the broken pointer

### Requirement: The page opens on the repository list, and a map starts at its system level

Cairn Web SHALL have an Architecture page, reached from the main navigation, that opens on the list of repositories. A repository's map SHALL draw the system level first: for Cairn, the operator, the Cairn system, and the outside services Cairn talks to, with the connections between them. On a phone-width screen (narrower than 640 pixels, the app shell's phone range) the navigation SHALL not offer the page, and opening its URL SHALL show one line asking for a larger screen instead of the map.

#### Scenario: Opening the page on a phone

- **WHEN** the operator opens the Architecture page URL on a phone-width screen
- **THEN** the page shows one line asking for a larger screen, and the navigation has no Architecture entry

#### Scenario: Opening the page

- **WHEN** the operator opens the Architecture page with nothing in the URL
- **THEN** the page shows the repositories of the host's record, in the host's order, and no other

#### Scenario: Nothing on record

- **WHEN** the host's record is empty
- **THEN** the page shows one line saying how a repository gets listed, with no filters and no table

#### Scenario: The list is not read

- **WHEN** the list is still loading or cannot be read
- **THEN** the page shows one line saying so, and keeps the table, numbers and filters of rows that an earlier read returned
- **AND** the line for an empty record shows only when the newest read succeeded

#### Scenario: Opening a map

- **WHEN** the operator opens a repository's map with no level in the URL
- **THEN** the page shows that map's system level and its connections

#### Scenario: A link from before the list

- **WHEN** the URL names a level or a box and no repository
- **THEN** the page shows Cairn's map

### Requirement: The operator can move between levels

Opening the Cairn system SHALL show the programs and stores level, and opening a program that has parts SHALL show that program's parts level. A box is opened through its open action (on the box and in the details panel); choosing a box selects it. On every level, each end of a connection SHALL be drawn at its nearest ancestor visible on that level; a connection whose two ends land on the same box SHALL not be drawn; connections that land on the same pair of boxes, in either direction, SHALL be drawn as one line, and each connection's label stays listed in the details panel. A level SHALL draw only the connections with at least one end on one of its own boxes; a connection between two outside boxes is not drawn. A breadcrumb SHALL return to any coarser level.

#### Scenario: Opening the sidecar's parts

- **WHEN** the operator opens the sidecar on the programs level
- **THEN** the page shows the sidecar's parts, the connections between them, and the outside boxes they connect to

#### Scenario: A part-level connection on coarser levels

- **WHEN** a connection joins a sidecar part to the web app
- **THEN** the programs level shows one line between the sidecar and the web app, and the system level does not draw it, because both ends sit inside Cairn

### Requirement: Selecting a box shows its details

Choosing any box SHALL select it. A details panel SHALL show the selected box, or, when nothing is selected, the box whose level is shown. A summary SHALL stay at the top of the panel: the name, kind, technology and description. Under it, a Details tab SHALL show the box's Details text, the libraries it uses and a link for each of its own code pointers, and a Connections tab SHALL show its connections in and out with their labels (including its parts' connections) and a link for each code pointer to that file at the commit of the stored copy, or for Cairn's bundled map on its default branch. A box that has parts SHALL show its open action in the panel ("View <name> parts"), and after it is used the breadcrumb SHALL return to the level the action came from with that box selected. When a program is opened from a stand-in on another program's parts level, the breadcrumb SHALL name the opened program's own coarser levels, and the browser's Back SHALL return to the level it was opened from with that box selected.

#### Scenario: Selecting the connector's uplink part

- **WHEN** the operator selects a part of the connector that has no children
- **THEN** the panel's Connections tab lists that part's connections with labels and links each code pointer to the file on GitHub, and the summary stays above the tabs

#### Scenario: Opening the sidecar's parts from the panel

- **WHEN** the operator selects the sidecar on the programs level and uses "View Sidecar parts" in the panel
- **THEN** the page shows the sidecar's parts, and the breadcrumb returns to the programs level with the sidecar selected

#### Scenario: The sidecar's own details

- **WHEN** the operator is on the sidecar's parts level with nothing selected
- **THEN** the details panel shows the sidecar, including the connections of all its parts

### Requirement: The URL keeps the level and the selection

The repository, the current level and the selected box SHALL be kept in the page URL, so a copied link, a refresh, and back and forward each restore the same view. An unknown box id in the URL SHALL fall back to the system level with nothing selected, and an unknown repository SHALL show "Repository not listed." and the way back to the list, with no map. Cairn's own name is unknown to a record that does not hold it.

#### Scenario: Refreshing a parts level

- **WHEN** the operator refreshes the page while viewing the sidecar's parts with a part selected
- **THEN** the page shows the sidecar's parts with the same part selected

#### Scenario: A stale link

- **WHEN** the URL names a box id the model no longer has
- **THEN** the page shows the system level with nothing selected

### Requirement: Each level is split into named groups of at most 12 boxes

The model SHALL give each level an ordered list of named groups, each listing the ids of its boxes, and each box a Details text of three to five sentences. Every level SHALL be grouped, the system level and each program's parts level included. A group's size is its own boxes plus the distinct boxes outside the group they connect to, including boxes in other groups on the same level, which the page draws in that group as stand-ins. A level SHALL have as many groups as it needs to keep each at 12 or fewer. The model check SHALL reject a group whose size is more than 12, a box in no group or in two groups on one level, a group naming a box that is not one of that level's own boxes, and a Details text that is empty or longer than 600 characters.

#### Scenario: A group grows past 12

- **WHEN** a model's group on the programs level lists 13 boxes
- **THEN** the model check rejects it and names the group

#### Scenario: A box with no group

- **WHEN** a program on the programs level appears in no group
- **THEN** the model check rejects the model and names the box

### Requirement: No screen of a level shows more than 12 boxes

A level whose drawn boxes, its own boxes plus the outside boxes they connect to, number 12 or fewer SHALL be drawn as one screen. A level with more SHALL be drawn as one canvas that scrolls, with its groups stacked as sections in order, an index that jumps to each section, and rows spaced so that no stretch of the canvas as tall as its visible area shows more than 12 boxes. Each section SHALL draw its group's boxes and, as stand-ins, the outside boxes they connect to; a box may stand in within several sections, and every box drawn counts, stand-ins included. Lines follow the level rule above, and every box SHALL show its description.

#### Scenario: The programs level

- **WHEN** the operator opens the Cairn system, whose programs level has more than 12 boxes
- **THEN** in a 1440 by 900 window the page shows its groups as sections on one scrolling canvas with a section index, and no stretch of it as tall as the canvas's visible area shows more than 12 boxes

### Requirement: The page lists every repository the fleet uses or has used

The Architecture page SHALL list every repository the fleet is plugged into now or has been plugged into before, each marked onboarded, onboarding (with its step and pull request) or not onboarded, with the time its map was last read. A repository's map SHALL live in that repository at a fixed path, and the host SHALL keep the last copy it read, so a repository the fleet no longer uses still shows its map and how old it is. Choosing a repository SHALL show its map.

#### Scenario: A repository from last week

- **WHEN** the fleet worked in a repository last week and is not plugged into it today
- **THEN** the list still shows it with its stored map and the time that map was last read

### Requirement: The operator can onboard a repository from the page

A repository that is not onboarded SHALL offer an Onboard action. Onboard SHALL start a lane that drafts the repository's map and opens a pull request in that repository, and the list SHALL show the onboarding step and the pull request link until the pull request merges. If the pull request closes without merging, the list SHALL say so and offer Onboard again.

#### Scenario: Onboarding a repository

- **WHEN** the operator chooses Onboard on a repository that has no map
- **THEN** a lane starts, the list marks the repository onboarding with its step, and once the lane opens its pull request the list links it

### Requirement: Each repository has its own layout setting

Each repository SHALL have one layout setting, Layered or Force, defaulting to Layered, applied to each section of its programs and parts levels, or to the whole level when it is one screen. Changing it SHALL keep the same boxes, groups and connections.

#### Scenario: Switching a repository to Force

- **WHEN** the operator sets a repository's layout to Force
- **THEN** the same boxes and connections are laid out by their connections inside each section, and the setting is kept for that repository

### Requirement: Changes to programs, stores or connections update the model

AGENTS.md SHALL tell agents that a change adding, removing or renaming a program, store or runtime connection updates the model in the same PR and runs the check, and SHALL name the command that runs it.

#### Scenario: An agent adds a new program

- **WHEN** a PR adds a new program with its own entry point
- **THEN** the same PR adds its box and connections to the model, and the check passes locally
