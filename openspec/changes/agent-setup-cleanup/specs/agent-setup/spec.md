## ADDED Requirements

### Requirement: GitHub checks a public repository, not the agent's computer

In a public repository whose checks run on GitHub's own machines, agent-config's instructions SHALL ask an agent to run only the test files it touched, with the proof that a new test can fail, before a push. They SHALL NOT ask for a package's whole suite, a full build, or a lint or type check of the repository. The scan for secrets before the first push and the repository's own push hook stay.

#### Scenario: An instruction asks for more

- **WHEN** a change to agent-config adds an order for a wide local run to one of the checked texts
- **THEN** its test fails and names the sentence

### Requirement: One name for a Gemini key

On a machine without a model gateway, agent-config SHALL read a Gemini key only from `GEMINI_API_KEY`. On a machine with a gateway it SHALL use the gateway and never a key.

#### Scenario: Only the old name is set

- **WHEN** a machine without a gateway has a key under the old name only
- **THEN** the writing check stops and names `GEMINI_API_KEY`

### Requirement: The installer leaves a person's own file alone

On every system the installer SHALL compare each plain file at a path it installs with agent-config's own history, and SHALL leave a file that isn't from there as it is, with a line that says so.

#### Scenario: A person's own command on a Mac

- **WHEN** a person has a command file of their own at a path the installer uses
- **THEN** the file stays, and the installer names it

### Requirement: A shorter skill keeps every rule in force

When a skill is shortened, its pull request SHALL list each old rule with its new place, or say why it was dropped. Rules about paying SHALL stay in the skill itself.

#### Scenario: A rule moves

- **WHEN** a rule moves from the skill to a file that loads later
- **THEN** the pull request's list names that file
