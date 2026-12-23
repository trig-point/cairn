## ADDED Requirements

### Requirement: One ordered list decides what a piece of an agent's text becomes

Chat View SHALL decide what each piece of an agent's message becomes from one ordered list. Each entry SHALL say what text it matches and what that text becomes. The first match SHALL win, every kind of link SHALL come before definitions, and text no entry matches SHALL stay as the agent wrote it. Text inside a link and text in a fenced code block SHALL be left alone. Steps that change a link or tag the agent wrote, and match no text, are not entries.

#### Scenario: Text that two entries match

- **WHEN** an agent writes a commit hash that also has the shape of a word
- **THEN** it is a link and gets no definition

#### Scenario: A code block

- **WHEN** an agent writes a ticket key inside a fenced code block
- **THEN** it stays as written

### Requirement: Ticket keys, pull requests and commits are links

A ticket key SHALL link to that ticket in Linear when its team belongs to exactly one connected workspace. A pull request number and a commit hash SHALL link to GitHub. A commit hash is 7 to 40 lowercase hex characters, and one shorter than 40 SHALL contain both a digit and a letter. A reference that names its repository, such as `owner/repo#157`, SHALL use that one; a bare number or hash SHALL use the repository the agent was started in. In an operator ask or answer that is the one the host had for the posting agent when it was posted, kept with it and never changed afterwards. When the workspace or repository is not known, the text SHALL stay plain. The page SHALL NOT guess a repository from a folder name. In an earlier session shown above the divider, a bare number or hash SHALL stay plain. Any other bare `#<number>` outside code blocks and links, such as `finding #3`, SHALL be read as that repository's pull request or issue.

#### Scenario: A word made of hex letters

- **WHEN** an agent writes `defaced` or `1234567`
- **THEN** the text stays plain

#### Scenario: Two workspaces have a team with the same key

- **WHEN** an agent writes a ticket key whose team key exists in two connected workspaces
- **THEN** the text stays plain

#### Scenario: A bare pull request number

- **WHEN** an agent started in `trig-point/cairn` writes `#157`
- **THEN** it links to pull request 157 of `trig-point/cairn`

#### Scenario: Another repository is named

- **WHEN** the same agent writes `trig-point/agent-config#629`
- **THEN** it links to pull request 629 of `trig-point/agent-config`

#### Scenario: The repository is not known

- **WHEN** an agent with no verified repository writes `#157`
- **THEN** the text stays plain

### Requirement: The page knows which workspace a team key belongs to

The host SHALL read the address name (`urlKey`) and the team keys of each connected Linear workspace, and SHALL send a live operator's page the list of team keys and their workspaces. It SHALL mark any key shared by more than one workspace. A failed read SHALL keep the last list, and removing a connection SHALL remove its keys. While any connection has never been read, the list SHALL say it is incomplete and no ticket key SHALL link.

#### Scenario: A connection whose config names no workspace

- **WHEN** the only Linear connection has no workspace in the config and its teams have been read
- **THEN** the page links that workspace's ticket keys with the `urlKey` Linear returned

### Requirement: An agent's verified repository reaches the page

The connector SHALL send the repository it verified when it started an agent as part of that agent's state, and SHALL leave it out when it verified none or cannot match the agent to its start. A repository verified at an earlier start of the same conversation SHALL NOT be sent for a later one. An older sidecar or connector SHALL keep working without it.

#### Scenario: An agent started without GitHub set up

- **WHEN** the page receives the state of an agent whose repository was not verified
- **THEN** the state carries no repository

### Requirement: The host looks up one item only when the operator asks

The host SHALL answer a request for the facts of one ticket, one pull request or one commit. The page SHALL send that request only when the operator moves the pointer onto the link and rests there, rests on it with the keyboard, or taps it on a touch screen. Showing a message, a link scrolling under a still pointer and tabbing past a link SHALL send nothing, and a link, an image or a redirect SHALL NOT start a lookup. The host SHALL refuse, without calling Linear or GitHub, any ticket while a connected workspace has not been read, a ticket key whose team is not in exactly one connected workspace, a commit that is not 7 to 40 hex characters, and a repository unless a live agent was started in it, or it is the Keel source of a project tracked on a connected workspace, or the repository of a current pull request link of a completed ticket in such a project. It SHALL decide this at each request, before using a kept answer. It SHALL read a repository only with the key saved for that repository's owner. It SHALL answer only a live operator, never a lane or an automation.

#### Scenario: A message full of references

- **WHEN** a message with twenty ticket keys is shown and the operator does not point at any
- **THEN** the host receives no lookup

#### Scenario: A chat that scrolls

- **WHEN** a new message scrolls a ticket link under a mouse that is not moving
- **THEN** the host receives no lookup

#### Scenario: A connection is removed

- **WHEN** the operator removes a Linear connection and hovers a ticket whose facts were read a moment before
- **THEN** the host answers that it is not available

#### Scenario: An agent names an unknown repository

- **WHEN** the operator hovers a pull request in a repository Cairn does not know
- **THEN** the host answers that it is not available and calls nothing

### Requirement: Lookups are bounded and dated

A lookup SHALL return a fixed set of short fields and the time they were read, and SHALL NOT return a description, a comment, a diff or more than the first line of a commit's message. Identical requests in flight SHALL share one read. The host SHALL keep an answer for one stated time, which for a ticket is 60 seconds from when it was read. When Linear answers with another key than the one asked for, as for a ticket moved to another team, the reply SHALL carry that key. Lookups SHALL come out of the quota shares Tracked Work uses. The host SHALL refuse a Linear lookup that would leave less than the one follow-up read the quota keeps back, and SHALL keep a tenth of the GitHub share for lookups: no other read uses it, and lookups use no more. A failed read SHALL answer with a named reason and SHALL NOT be kept as an answer.

#### Scenario: The quota share is used up

- **WHEN** the operator hovers a ticket and that key's share holds only one follow-up read
- **THEN** the hover says the facts are not available now, the link still opens, and the follow-up read still runs

### Requirement: A hover shows live facts and never blocks the link

Hovering or focusing a ticket link SHALL show its title and status; a pull request link its title, state, checks and reviews, with checks that cannot be read shown as unknown; a commit link the first line of its message, its author and date. Each SHALL show how old the facts are. A desktop pointer or keyboard SHALL open the detailed box. On a touch screen a tap SHALL open the compact box, and the box SHALL hold the link. A slow, refused or failed lookup SHALL leave a link that opens.

#### Scenario: A tap on a phone

- **WHEN** the operator taps a ticket link on a touch screen
- **THEN** the compact box opens with the link in it, and the page stays where it is

#### Scenario: The host is offline

- **WHEN** the operator hovers a pull request link while the host does not answer
- **THEN** the hover says so and the link still opens the pull request

### Requirement: An agent's name links to the agent only when there is one match

An agent's name in a message SHALL link to that agent's page, and show its machine and what it is doing on hover, only when exactly one live agent has that name. Otherwise the text SHALL stay plain. Only a name that holds a hyphen or a digit SHALL link, so an ordinary word such as `director` stays plain.

#### Scenario: Two machines have an agent with the same name

- **WHEN** a message names an agent that is live on two machines
- **THEN** the name stays plain text

### Requirement: Message rendering and the chat panel's view live in their own package

The code that turns a message into what the operator sees, and the view of the chat panel, SHALL live in one workspace package, used by Chat View and by the Operator Asks and Answers pages. It SHALL receive everything it shows from the page, including definitions, live facts, the agent's repository, team keys, live agents and the thread, and SHALL NOT open a connection, read settings or import from `apps/web`. The transcript store, its polling and the code that connects the panel to them SHALL stay in the app. The build, lint, dependency, story, style and test selection rules that cover `apps/web` SHALL cover it.

#### Scenario: A style used only in the package

- **WHEN** a component in the package uses a style class that nothing in `apps/web` uses
- **THEN** the built page shows that style

#### Scenario: The package imports from the app

- **WHEN** a file in the package imports a module from `apps/web`
- **THEN** the dependency check fails
