## Why

An agent's message in Chat View is full of things the operator wants to open or check: ticket keys, pull requests, commits, other agents. Today most of them are dead text, and until Dec 21 some of them got a definition hover instead. Four separate steps decide what a piece of text becomes, and the order they run in decides which one wins. The operator asked for links to win, for one extensible place that decides, and for Chat View to show more useful information. On Dec 21 he chose to plan live hovers and a Chat View package together.

## What Changes

- One ordered list decides what each piece of an agent's text becomes. Links come before definitions, and a new kind takes one entry.
- Ticket keys link to Linear, and pull request numbers and commit hashes link to GitHub. The host learns which teams each connected Linear workspace has, which nothing reads today. A bare number or hash uses the repository the agent was started in, which the connector already verifies and will now send.
- The host can look up one ticket, one pull request or one commit for a hover, within limits the operator's own connections set.
- Hovering such a link shows live facts with their age. Hovering an agent's name shows what it is doing and links to its page.
- The code that turns a message into what the operator sees moves into its own workspace package, and the hovers are built there. The chat panel's view follows once the hovers are done.

Out of scope: a separate chat service, the composer, changing how transcripts are read, editing a ticket or pull request from a hover, and links in the terminal view.

## Capabilities

### New Capabilities

- `chat-view-text`: what each piece of an agent's message becomes, where links go, what a live hover shows, what the host may look up for one, and where that code lives.

### Modified Capabilities

None.

## Impact

- apps/web: `features/chat` loses its message rendering, and later the panel's view, to the new package. It keeps the transcript store and the code that connects the panel to live data. The Operator Asks and Answers pages and the corpus reader import the rendering code they share from the package.
- packages: a new package that holds React components, the first one. Build, lint, dependency, Storybook, style and CI selection rules that name `apps/web` have to cover it.
- packages/contract, connector and sidecar: a repository on the agent's state, the team keys of each connected Linear workspace, and one request and reply for looking up an item.
- Linear and GitHub: more reads with the operator's saved keys, inside the existing quota shares.
