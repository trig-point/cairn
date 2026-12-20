## ADDED Requirements

### Requirement: The architecture model is one checked-in file at three levels

The repository SHALL hold one JSON model of Cairn's architecture. Each box SHALL have a unique kebab-case id, a kind from a closed set (`person`, `system`, `outside-service`, `program`, `store`, `part`), a name, a parent where its level needs one, a technology line, a description, and at least one code pointer. A program SHALL list the libraries it uses. Each connection SHALL have a unique id, two ends, a kind from a closed set (`http`, `websocket`, `socket`, `process`, `file`, `call`), a label of at most 60 characters, and at least one code pointer. A code pointer SHALL be a repository path plus a symbol, which is text that must appear in that file. The model SHALL contain repository paths and plain descriptions only: no machine names, personal paths or employer references.

#### Scenario: A part sits inside a program

- **WHEN** the model gives the sidecar a part named "Web server"
- **THEN** that part's parent is the sidecar program, and the part is drawn only in the sidecar's parts view

#### Scenario: A library is not a box

- **WHEN** the web app program uses `@cairn/contract`
- **THEN** `@cairn/contract` appears in the web app's library list and not as a box on any level

### Requirement: The model check rejects a malformed model or a broken pointer

A check SHALL validate the model and resolve every code pointer against the files in a checkout. It SHALL fail, naming each problem, on a repeated or non-kebab-case id, a kind outside its closed set, a missing parent or connection end, a parent of the wrong kind, a connection whose end is a box that has parts (the connection belongs on one of those parts), a connection label over 60 characters, a description over 120 characters, a library list on a box that is not a program, a box or connection with no pointer, a pointer to a missing file, or a pointer whose symbol does not appear in its file. It SHALL exit 0 only when no problem is found, and SHALL give the same result on Windows and Linux checkouts of the same commit.

#### Scenario: A renamed file breaks a pointer

- **WHEN** a pointer names `packages/sidecar/src/no-such-file.ts`
- **THEN** the check exits non-zero and names that box or connection and the missing path

#### Scenario: A removed function breaks a pointer

- **WHEN** a pointer's symbol no longer appears in its file
- **THEN** the check exits non-zero and names the box or connection, the file and the symbol

#### Scenario: A connection ends on a box that has parts

- **WHEN** a connection joins the `cairn` CLI to the sidecar program, and the sidecar has parts
- **THEN** the check exits non-zero and names the connection, because the line belongs on one of the sidecar's parts

#### Scenario: The real model passes

- **WHEN** the check runs against the checked-in model on a checkout of main where every pointer resolves
- **THEN** it exits 0 and prints the number of boxes, connections and pointers checked

### Requirement: The check runs on pull requests in memory and nightly against the code

The check's cases SHALL run on pull requests with the other tests, using in-memory models: for each rule, one model it accepts and one it rejects. The nightly workflow SHALL run the check against the checked-in model and the code on main, and a failure SHALL appear in the nightly results like any other failed step.

#### Scenario: A pointer breaks on main

- **WHEN** a merged change renames a file the model points at
- **THEN** the next nightly run reports the check as failed and names the broken pointer

### Requirement: The architecture page starts at the system level

Cairn Web SHALL have an Architecture page, reached from the main navigation, that draws the system level first: the operator, Cairn, and the outside services Cairn talks to, with the connections between them.

#### Scenario: Opening the page

- **WHEN** the operator opens the Architecture page with no view in the URL
- **THEN** the page shows the system level and its connections

### Requirement: The operator can move between levels

From the system level the operator SHALL be able to open the programs and stores level, and from a program that has parts SHALL be able to open that program's parts. A connection stored between parts SHALL appear on a coarser level as a connection from the box that contains that part, and SHALL not appear when both ends sit inside the same box. A breadcrumb SHALL return to any coarser level.

#### Scenario: Opening the sidecar's parts

- **WHEN** the operator selects the sidecar on the programs level and chooses Show parts
- **THEN** the page shows the sidecar's parts, the connections between them, and the outside boxes they connect to

#### Scenario: A part-level connection on the programs level

- **WHEN** a connection joins a sidecar part to the web app
- **THEN** the programs level shows one connection between the sidecar and the web app

### Requirement: Selecting a box shows its details

Selecting a box SHALL open a side panel showing its name, kind, technology, description, the libraries it uses, its connections in and out with their labels, and a link for each code pointer to that file on the repository's main branch.

#### Scenario: Selecting the connector

- **WHEN** the operator selects the connector
- **THEN** the side panel lists its connections with labels, such as its link to the sidecar, and links each code pointer to the file on GitHub

### Requirement: The URL keeps the view and the selection

The current level, the program whose parts are shown, and the selected box SHALL be kept in the page URL, so a copied link, a refresh, and back and forward each restore the same view. An unknown id in the URL SHALL fall back to the system level with nothing selected.

#### Scenario: Refreshing a parts view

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
