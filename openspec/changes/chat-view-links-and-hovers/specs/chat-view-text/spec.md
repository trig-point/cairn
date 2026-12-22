## ADDED Requirements

### Requirement: One ordered list decides what a piece of an agent's text becomes

Chat View SHALL decide what each piece of an agent's message becomes from one ordered list. Each entry SHALL say what text it matches and what that text becomes. The first match SHALL win, every kind of link SHALL come before definitions, and text no entry matches SHALL stay as the agent wrote it. Text inside a link and text in a fenced code block SHALL be left alone.

#### Scenario: Text that two entries match

- **WHEN** an agent writes a commit hash that also has the shape of a word
- **THEN** it is a link and gets no definition

#### Scenario: A code block

- **WHEN** an agent writes a ticket key inside a fenced code block
- **THEN** it stays as written

### Requirement: Ticket keys, pull requests and commits are links

A ticket key SHALL link to that ticket in Linear when the page knows which connected workspace its team belongs to. A pull request number, and a full or short commit hash, SHALL link to GitHub. A reference that names its repository, such as `owner/repo#157`, SHALL use that one; a bare number or hash SHALL use the repository the agent was started in. When the workspace or repository is not known, the text SHALL stay plain. The page SHALL NOT guess a repository from a folder name.

#### Scenario: A bare pull request number

- **WHEN** an agent started in `trig-point/cairn` writes `#157`
- **THEN** it links to pull request 157 of `trig-point/cairn`

#### Scenario: Another repository is named

- **WHEN** the same agent writes `trig-point/agent-config#629`
- **THEN** it links to pull request 629 of `trig-point/agent-config`

#### Scenario: The repository is not known

- **WHEN** an agent with no verified repository writes `#157`
- **THEN** the text stays plain

### Requirement: An agent's verified repository reaches the page

The connector SHALL send the repository it verified when it started an agent as part of that agent's state, and SHALL leave it out when it verified none. An older sidecar or connector SHALL keep working without it.

#### Scenario: An agent started without GitHub set up

- **WHEN** the page receives the state of an agent whose repository was not verified
- **THEN** the state carries no repository

### Requirement: The host looks up one item only when the operator asks

The host SHALL answer a request for the facts of one ticket, one pull request or one commit. The page SHALL send that request only when the operator hovers the link or focuses it with the keyboard, never because a message was shown and never for a tap, which follows the link. The host SHALL refuse, without calling Linear or GitHub, a ticket whose team is not in a connected workspace and a repository that no agent was started in and no tracked project links to. It SHALL answer only a live operator.

#### Scenario: A message full of references

- **WHEN** a message with twenty ticket keys is shown and the operator does not point at any
- **THEN** the host receives no lookup

#### Scenario: An agent names an unknown repository

- **WHEN** the operator hovers a pull request in a repository Cairn does not know
- **THEN** the host answers that it is not available and calls nothing

### Requirement: Lookups are bounded and dated

A lookup SHALL return a fixed set of short fields and the time they were read, and SHALL NOT return a description, comment or diff. Identical requests in flight SHALL share one read. The host SHALL keep an answer for a stated time, SHALL stay inside the quota shares Tracked Work uses, and SHALL give Tracked Work's own reads priority. A failed read SHALL answer with a named reason and SHALL NOT be kept as an answer.

#### Scenario: The quota share is used up

- **WHEN** the operator hovers a ticket and the lookup share for that key is spent
- **THEN** the hover says the facts are not available now, and the link still opens

### Requirement: A hover shows live facts and never blocks the link

Hovering or focusing a ticket link SHALL show its title and status; a pull request link its title, state, checks and reviews; a commit link its message, author and date. Each SHALL show how old the facts are. A tap SHALL follow the link. A slow, refused or failed lookup SHALL leave a link that opens.

#### Scenario: The host is offline

- **WHEN** the operator hovers a pull request link while the host does not answer
- **THEN** the hover says so and the link still opens the pull request

### Requirement: An agent's name links to the agent only when there is one match

An agent's name in a message SHALL link to that agent's page, and show its machine and what it is doing on hover, only when exactly one live agent has that name. Otherwise the text SHALL stay plain.

#### Scenario: Two machines have an agent with the same name

- **WHEN** a message names an agent that is live on two machines
- **THEN** the name stays plain text

### Requirement: Message rendering lives in its own package

The code that turns a message into what the operator sees SHALL live in one workspace package, used by Chat View and by the Operator Asks and Answers pages. It SHALL receive definitions, live facts and the agent's repository from the page, and SHALL NOT open a connection, read settings or import from `apps/web`. The build, lint, dependency, story, style and test selection rules that cover `apps/web` SHALL cover it.

#### Scenario: A style used only in the package

- **WHEN** a component in the package uses a style class that nothing in `apps/web` uses
- **THEN** the built page shows that style

#### Scenario: The package imports from the app

- **WHEN** a file in the package imports a module from `apps/web`
- **THEN** the dependency check fails
