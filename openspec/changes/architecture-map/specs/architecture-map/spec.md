## ADDED Requirements

### Requirement: The architecture model is one checked-in file at three levels

The repository SHALL hold one JSON model of Cairn's architecture, with one box or connection per line. Each box SHALL have a unique kebab-case id, a kind from a closed set, a name, a technology line, a description of at most 120 characters, and at least one code pointer. Each kind SHALL have exactly one allowed parent kind: `person`, `system` and `outside-service` have no parent; `program` and `store` sit in a `system`; `part` sits in a `program`. Only a program SHALL list the libraries it uses. Each connection SHALL have a unique id, two ends, a kind from a closed set (`http`, `websocket`, `socket`, `process`, `file`, `call`), a label of at most 60 characters, and at least one code pointer; neither end SHALL be a box that has parts. A code pointer SHALL be a repository path plus a non-empty symbol: the declaration or call text as written in that file. The model SHALL contain repository paths and plain descriptions only: no machine names, personal paths or employer references.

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

### Requirement: The check runs on pull requests in memory and nightly against the code

The check's cases SHALL run on pull requests with the web package's tests, using in-memory models and an in-memory file reader: for each rule, one model it accepts and one it rejects. The nightly workflow SHALL run the check against the checked-in model and the code on main, and a failure SHALL fail that nightly step with the check's output.

#### Scenario: A pull request changes the check

- **WHEN** a pull request changes the model's validator
- **THEN** the in-memory accepted and rejected cases run in that pull request's CI

#### Scenario: A pointer breaks on main

- **WHEN** a merged change renames a file the model points at
- **THEN** the next nightly run fails the check's step and names the broken pointer

### Requirement: The architecture page starts at the system level

Cairn Web SHALL have an Architecture page, reached from the main navigation, that draws the system level first: the operator, the Cairn system, and the outside services Cairn talks to, with the connections between them.

#### Scenario: Opening the page

- **WHEN** the operator opens the Architecture page with no level in the URL
- **THEN** the page shows the system level and its connections

### Requirement: The operator can move between levels

Opening the Cairn system SHALL show the programs and stores level, and opening a program that has parts SHALL show that program's parts level. On every level, each end of a connection SHALL be drawn at its nearest ancestor visible on that level; a connection whose two ends land on the same box SHALL not be drawn; connections that land on the same pair of boxes SHALL be drawn as one line. A level SHALL draw only the connections with at least one end on one of its own boxes; a connection between two outside boxes is not drawn. A breadcrumb SHALL return to any coarser level.

#### Scenario: Opening the sidecar's parts

- **WHEN** the operator opens the sidecar on the programs level
- **THEN** the page shows the sidecar's parts, the connections between them, and the outside boxes they connect to

#### Scenario: A part-level connection on coarser levels

- **WHEN** a connection joins a sidecar part to the web app
- **THEN** the programs level shows one line between the sidecar and the web app, and the system level does not draw it, because both ends sit inside Cairn

### Requirement: Selecting a box shows its details

Opening a box that has no children SHALL select it. A details panel SHALL show the selected box, or, when nothing is selected, the box whose level is shown: its name, kind, technology, description, the libraries it uses, its connections in and out with their labels (including its parts' connections), and a link for each code pointer to that file on the repository's main branch.

#### Scenario: Selecting the connector's uplink part

- **WHEN** the operator opens a part of the connector that has no children
- **THEN** the details panel lists that part's connections with labels and links each code pointer to the file on GitHub

#### Scenario: The sidecar's own details

- **WHEN** the operator is on the sidecar's parts level with nothing selected
- **THEN** the details panel shows the sidecar, including the connections of all its parts

### Requirement: The URL keeps the level and the selection

The current level and the selected box SHALL be kept in the page URL, so a copied link, a refresh, and back and forward each restore the same view. An unknown id in the URL SHALL fall back to the system level with nothing selected.

#### Scenario: Refreshing a parts level

- **WHEN** the operator refreshes the page while viewing the sidecar's parts with a part selected
- **THEN** the page shows the sidecar's parts with the same part selected

#### Scenario: A stale link

- **WHEN** the URL names a box id the model no longer has
- **THEN** the page shows the system level with nothing selected

### Requirement: Changes to programs, stores or connections update the model

AGENTS.md SHALL tell agents that a change adding, removing or renaming a program, store or runtime connection updates the model in the same PR and runs the check, and SHALL name the command that runs it.

#### Scenario: An agent adds a new program

- **WHEN** a PR adds a new program with its own entry point
- **THEN** the same PR adds its box and connections to the model, and the check passes locally
