# Cairn wiki

These pages explain what Cairn does and what the web UI shows you. You're looking at the fleet
rail, an agent page or the Tracked work page, a label says `blocked` or `Reconnecting` or
`Needs you`, and you want to know what that means and what to do about it.

For who owns what in the code and which capabilities are live in the current release, read
[the architecture map](../ARCHITECTURE.md). It is the canonical source; when a wiki page disagrees
with it, the architecture map wins.

## Questions the UI raises

| On-screen text | Answer |
|---|---|
| `working`, `idle`, `question`, `blocked`, `starting`, `input unknown` | [Agent states](agent-states.md#the-words-on-a-row) (`apps/web/src/shared/fleet/statusWord.ts`) |
| `no orchestrator`, `orphaned: <name>`, `started, not grouped: <reason>` | [Fleet grouping](fleet-grouping.md) (`apps/web/src/features/fleet/rowReadings.ts`) |
| `Connecting`, `Reconnecting`, `Disconnected`, terminal failure messages, `Screen reset` | [Pane stream](pane-stream.md#the-five-connection-states) (`apps/web/src/features/agent/surfaceState.ts`) |
| `Older rows not shown`, `Back to live` | [Terminal frame and history](terminal-view.md#what-history-you-have) (`apps/web/src/features/terminal/scrollback.ts`) |
| `Chat · unavailable` | [Features: Chat view](features.md#chat-view) (`apps/web/src/features/chat/availability.ts`) |
| `waiting on run`, `in PR`, `waiting for batch`, `paid`, `shared` | [Agent states](agent-states.md#the-words-on-a-row), [Fleet grouping](fleet-grouping.md#reading-a-group-in-the-rail) |
| `N staged · review then promote or discard` | [Features: Corpus and agent documents](features.md#corpus-and-agent-documents) |
| `Stuck starts` | [Features: Settings](features.md#settings) |
| `Recently closed`, `Templates` | [Features: Spawning and reopening lanes](features.md#spawning-and-reopening-lanes) |
| `N asks waiting`, `N new answers` | [Features: Operator asks and answers](features.md#operator-asks-and-answers) |
| `Needs you`, `Working`, `In review`, `Completed, not merged` | [Tracked work states](tracked-work-states.md) |
| `Done`, `In flight`, `Ready`, `Waiting` on the Map tab | [Features: Keel wave map](features.md#keel-wave-map) |
| `Software out of date`, `behind master`, `agent config sync failed` | [Troubleshooting](install/troubleshooting.md#known-issues-and-workarounds) |

## Pages

- [Commands](commands.md): Cairn commands and who can use each one.
- [Features](features.md): the app bar menu, chat view, typing to an agent from a phone or
  desktop, operator asks and answers, the model gateway, the keel wave map, managed lanes, spawning
  and reopening lanes, the corpus and its inbox, settings, releases and versions, Usage and Fleet
  Health.
- [Messages between agents](agent-messages.md): `cairn agent send`, its five answers and who can
  write to whom.
- [Agent states](agent-states.md): how a pane on some machine becomes a `working` or `blocked`
  word in the rail, from herdr through the sidecar to the browser, the feed and transport
  labels, and what happens when an agent leaves.
- [Reading a row](reading-a-row.md): the short one. A rail row shows a name, one status word and
  how long it's been that way, and this is how to read it.
- [Fleet grouping](fleet-grouping.md): what puts a lane under an orchestrator or a director, your
  own named groups, the row menu, what `no orchestrator` means, and why that label can flash after
  a spawn.
- [Plain terminals](terminals.md): open your own shell on a machine, type, paste, scroll back and
  close it.
- [Session lease](session-lease.md): which browser tab types into a session, how typing takes
  over, and when automation borrows it.
- [Terminal frame and history](terminal-view.md): how the browser sizes a terminal frame, who gets
  to resize the pane, and what history the viewer has.
- [Pane stream](pane-stream.md): the live terminal, the five connection states behind it, and
  what a resync, a gap in the frames or an oversized frame means for what you're reading.
- [Tracked work states](tracked-work-states.md): every row state and delivery stage behind the
  tracked work page, the rule that sets it, its Linear status, and what an orchestrator does.
- [Architecture](architecture.md): the packages, the three protocols, and diagrams of spawn
  (from the browser or `cairn lane start`), typing, prompts and corpus reads and writes across
  machines.
- [What the extras need](what-you-need.md): the accounts and programs behind each extra, and
  which computers can run agents.
- [Reviews](reviews.md): start a review of your branch, watch it and read the result.
- [Updates](updates.md): get a new version onto each computer, what stops meanwhile, and how to go
  back.
- [Move the host or gateways](moving-roles.md): prepare a move, read the plan and follow its progress.
- [Install Cairn](onboarding.md): start here to install, then follow the page for your
  operating system and the pages for Cloudflare, the corpus, signing and the final check. Day two,
  troubleshooting and backup have their own pages.
- [Protect your default branch](install/protect-default-branch.md): GitHub rules that require a
  pull request and passing CI before a merge, and code-owner sign-off on workflow files.
- [Operator access](install/operator-access.md): which email can type, take control and approve
  machines when Cloudflare Access is on. An agent that sets the email follows
  [these steps](../configure-operator-access-with-an-agent.md).
- [How Cairn tests itself](../TESTING.md): which checks a pull request starts, what only runs at
  night, and what each package tests.
