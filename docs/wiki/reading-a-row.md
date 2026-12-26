# Reading a row

A row in the fleet rail shows an agent's name, one word for what it's doing, and after that word
how long it's been that way. [Agent states](agent-states.md) has every word and where it comes
from.

In the fleet rail, the status sits below the agent name. The chevron column lines up names at the
same depth, including rows without a chevron. On touch screens, tap the three dots to open a
row's menu.

## What's on a row

- **The status word**: `working`, `idle`, `question`, `blocked`, `starting`, or one of the words
  that mean Cairn can't tell. Hover it for the full sentence, for example `question, read from the
  screen`. A row with a question or a block is tinted, and so is an orchestrator's group row when
  the orchestrator itself is asking.
- **What follows the word**, after a `·`:
  - How long the agent has been idle, blocked or asking, like `idle · 12m`. A working agent shows no
    age.
  - An idle agent waiting on a background run it started reads `waiting on run · <label>, <age>`
    instead.
  - For an agent without a session, `starting for 40s`, `no session yet` when it's at its prompt
    but has never run a turn, or `no session` when it has run one.
  - `as of <time>` in place of an age when the machine's feed isn't live, so you know the row is the
    last thing Cairn heard.
- **The permission mode**, when the agent reports one: `Bypass`, `Plan`, `Accept edits`, `Auto` or
  `Don't ask` for Claude Code, and `Bypass` for Codex.
- **A note on the row** sometimes: `started, not grouped: <reason>` when the agent started but
  couldn't be put under its orchestrator (see [Fleet grouping](fleet-grouping.md)),
  `same conversation as <names>` when another row shares its conversation, and, after two minutes
  of starting, `Stuck starting`. Its page keeps the live terminal, so you can answer what it
  is waiting on.

The narrow rail has no room for the word. It shows a dot in the word's colour instead, plus a
`starting` or `stale` tag where one applies. A screen reader still hears the word.

A collapsed group row shows a summary instead of one agent's word; see
[Reading a group in the rail](fleet-grouping.md#reading-a-group-in-the-rail).

How the terminal is connected isn't on the row. It shows on the agent page. See
[Pane stream](pane-stream.md).

## Three rows, read out loud

**`working`.** The agent is in the middle of a turn. There's no age, because it isn't waiting on
anything. You can watch without touching anything. If you type into it, your tab takes the input
lease.

**`question · 2m`.** Cairn read a question off the agent's screen two minutes ago, and nobody has
answered it. The row is tinted and the agent is in the Needs you strip. Open it and answer.

**`unknown · as of 15:20`.** You spawned this agent, and its machine stopped reporting at 15:20
before the agent showed up. The rest of that machine's agents are off the board. Cairn
doesn't know what this one is doing, so it doesn't guess. Look at the machine first.

## When a word is not about the agent

`as of <time>` and the narrow rail's `stale` tag are about the machine's feed, not the agent. A
transport notice above the board, `transport <state> since <time>`, means the browser's own
socket isn't live, and then nothing anywhere on the screen is current. See
[The feed and the transport](agent-states.md#the-feed-and-the-transport).
