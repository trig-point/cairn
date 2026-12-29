## ADDED Requirements

### Requirement: A computer keeps the names it was installed with

An update SHALL NOT rename or move a folder, service or release folder. The installer SHALL choose one set of names for a computer before it writes anything, and SHALL record the choice.

#### Scenario: Update of a computer with the old names

- **WHEN** a computer with the old names is updated
- **THEN** every folder and service has the same name as before, and its agents keep running

#### Scenario: New computer

- **WHEN** nothing of Cairn is on a computer
- **THEN** the install uses the new names for folders, services and commands

#### Scenario: Unclear state

- **WHEN** the installer finds both sets, or something of Cairn that it cannot read
- **THEN** it stops before it writes and names what it found

### Requirement: Machines with different names work together

Names that machines use between each other SHALL be the same in both sets.

#### Scenario: Mixed fleet

- **WHEN** a member with the new names joins a host with the old names
- **THEN** it joins and works as a member with the old names does

### Requirement: A build is found under either file name

Every computer SHALL run a release that finds both file names before builds are published under the new name only.

#### Scenario: Old file name

- **WHEN** a release with both names looks for a build that has only the old file name
- **THEN** it finds and installs that build
