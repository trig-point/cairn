# Agent states

Every row in the fleet rail shows one word for what its agent is doing: `working`, `idle`,
`question`, `blocked`, `starting`, or one of a few words that mean Cairn can't tell. That word is
the end of a short chain. herdr, the terminal multiplexer the agents run in, reports a status for
each pane. The sidecar turns that status, plus what it reads off the agent's screen, into one
state on the wire. The browser splits that state into two readings and picks a word from them.
This page walks the chain, so you know what a word is telling you and what it can't.
[Reading a row](reading-a-row.md) is the short version, [Fleet grouping](fleet-grouping.md) covers
group rows, and [Pane stream](pane-stream.md) covers the terminal on the agent page.

## The words on a row

| Word | What it means | What to do |
|---|---|---|
| `working` | The agent is in the middle of a turn. An orchestrator also reads `working` while a background task of its own runs. Hover for details. | Nothing. |
| `background` | A Claude Code or Gemini agent finished its turn and still has a background task running. | Nothing, unless that task should have stopped. |
| `idle` | The agent is waiting for input. Cairn saw an empty prompt, or herdr reported that a resting agent was ready for input. A fresh Codex agent can also be ready before its first turn. | Give it something to do, or leave it. |
| `in PR` | A lane is at rest and its ticket has an open pull request, drafts included. Only tickets that Tracked work reads pull requests for: started or ready ones. Hover it for the number. An orchestrator reads `idle` here. | Nothing until the review ends. |
| `waiting for batch` | A lane's pull request waits for a merge queue checks slot. Hover it for the number. The `in PR` count includes these lanes. The word needs Mergify and a key that can read the repository's checks, while GitHub's own queue stays `in PR`. | Nothing until the batch starts. |
| `paid` | The rail's mark for a paid key, or a paid conversation that isn't on its key. Hover it for which. | Check that the key is the one you meant. |
| `shared` | The rail's mark for a row that shares a conversation with another. Hover it for which. | Close one of them. |
| `waiting on run` | The agent is idle while a run it started in the background is still going. Fleet cards show the run’s age. Hover the status to see the run’s name. Where there’s room, rail rows show the name beside the status. | Nothing, unless the run should have finished. |
| `question` | Cairn read a question off the agent's screen. | Open the agent and answer it. |
| `blocked` | herdr says the agent is blocked, and Cairn hasn't read its screen yet. | Open the agent and look. |
| `starting` | The agent has no session yet and isn't ready for a prompt. A spawn you just made reads `starting` too, until its machine reports it. | Wait. |
| `running` | The agent has run a turn, but herdr never reported its session, so Cairn can't tell busy from idle. | Open it to see. |
| `checking the screen` | Cairn is reading the screen to see whether the agent is waiting. | Wait a moment. |
| `input unknown, screen not read` | Cairn didn't read this agent's screen, because its machine's feed has no screen reader for it. | Open it to see. |
| `input unknown` | The screen read failed, Cairn couldn't identify what a blocked agent wants, or neither the prompt layout nor Herdr's ready signal settled the reading. The Needs you strip shows an unfamiliar layout as `input unknown: prompt layout not recognized`. | Open it. Hover the word for the reason. |
| `activity unknown` | A Claude Code agent looks idle, but Cairn couldn't read its session file to check for background work. | Open it to see. |
| `stale` | The agent's machine isn't reporting, so Cairn has nothing current. Hover it for what was last seen, which may be a question. | See [The feed and the transport](#the-feed-and-the-transport). |

`unknown` also shows while a machine reports but Cairn can't tell whether the agent is running.

`question`, `blocked`, `input unknown` and `activity unknown` also put the agent in the Needs you
strip, as long as it has a session. You can dismiss an `input unknown` or `activity unknown` there.
The browser remembers that, and the agent shows up again when its reading changes.
`checking the screen` and `input unknown, screen not read` never do, because nothing you do would
clear them.

## How the sidecar picks a state

herdr reports one of five statuses for each pane: `working`, `idle`, `done`, `blocked` or
`unknown`. Those describe the process, not what the agent wants from you, so the sidecar reads the
screen to fill that in.

```mermaid
flowchart LR
  pane[herdr pane] --> session{Session yet?}
  session -- no --> starting[starting]
  session -- yes --> status{herdr status}
  status -- working --> running[running]
  status -- blocked --> readB[Read the screen]
  status -- "idle or done" --> readI[Read the screen]
  readB -- "not read yet" --> blocked[blocked]
  readB -- "question" --> question[question]
  readI -- "question (idle, or Codex done)" --> question
  readI -- "empty prompt" --> waiting[waiting]
  readI -- "unfamiliar layout and herdr says ready" --> waiting
  readB -- "anything else" --> unknown["unknown, with a reason"]
  readI -- "anything else" --> unknown
```

For a resting Claude Code agent, the session file check further down can also turn `waiting` into
`running` or `unknown`.

For an agent herdr reports as idle or done, an explicit ready signal can settle an unfamiliar prompt
layout as `idle`. This mainly helps on Windows. The signal is often missing on Macs. A draft can
look idle too. Before Cairn types an automated report, it reads the line again and holds the report
if it can't confirm there is room. Recognized startup screens and Gemini still use the screen
reading.

An agent with no session id is `starting` whatever herdr says, because its session can't be routed
to yet. A pane only counts as an agent when herdr gives it an agent kind. One with
no name still shows up, as `unnamed agent (<pane>)`. Once there's a session, a pane herdr reports
as `unknown` sends nothing at all.

A `working` agent is `running`, and its screen is never read.

For a `blocked` agent, a question on the screen makes it `question`. Until the first read finishes
it stays `blocked`. If the read fails it's `unknown` because the screen couldn't be read. If the
screen shows an empty prompt or something Cairn doesn't recognize, it's `unknown` too, because
herdr says it's blocked and an empty prompt doesn't prove otherwise.

When a lane with a parent has been waiting at a prompt for 3 seconds, Cairn tells the parent that it was waiting at a prompt, so someone can read its screen.

For an `idle` or `done` agent, an empty prompt makes it `waiting` and a question makes it
`question`. Before the first read it's `unknown` with the reason that Cairn is still checking.
Which agents get read depends on the kind:

- Claude Code: `idle` gets a full read. `done` means the turn finished, so the sidecar only checks
  for a prompt it knows and never reads the last thing Claude wrote as a question.
- Codex: `idle` and `done` both get a full read.
- Muse Code: `blocked` gets a full read, like any blocked agent. `idle` and `done` get the same
  check Claude Code gets on `done`: a known prompt or an unfamiliar layout with Herdr's ready signal
  can show as `idle`. A question is never read from an idle Muse Code
  screen.
- Gemini (`agy`): `idle` and `done` get the prompt check too. A Gemini prompt Cairn knows makes it
  `waiting`. A turn still in progress on screen makes it `running`. After the turn, a running
  command or subagent in the task strip makes it `running` with a background flag, even when
  there is a draft. A passive timer or cron can still show as idle, even with a draft. A clipped
  task row or footer shows `input unknown`. When the visible rows and footer are intact, a
  visibly running command or subagent still counts as background work even if other tasks are
  hidden. A `blocked` Gemini agent stays `blocked`.

For a resting Claude Code agent, the sidecar also checks its session file. If a background task is
still running, the agent is `running` with a background flag. If the file can't be read, an agent
that would have been `waiting` is `unknown` instead.

The message on the wire is `agent.state`, defined in `packages/contract/src/message-table.ts`. It
carries one of six states: `waiting`, `blocked`, `question`, `running`, `starting` or `unknown`.
A `question` carries the question's id, an `unknown` carries its reason, and the session id is
null only while the agent is `starting`.

## Two readings in the browser

The browser keeps two readings for each agent, so neither has to overwrite the other. Liveness is
about the process: `pending`, `starting`, `live`, `idle` or `unknown`. Assignment is what the agent
needs from you: `waiting`, `working`, `blocked`, `question` or `unknown`. `waiting` is the resting
value and means it's asking for nothing. The table that turns a wire state into a pair is
`FLEET_WIRE_MAPPING` in `apps/web/src/shared/fleet/liveMapper.ts`.

| Where it comes from | Liveness | Assignment |
|---|---|---|
| `running` | `live` | `working` |
| `waiting` | `idle` | `waiting` |
| `blocked` | `unknown` | `blocked` |
| `question` | `unknown` | `question` |
| `unknown` | `unknown` | `unknown` |
| `starting` | `starting` | `waiting` |
| a spawn this browser made, before any report | `pending` | `waiting` |
| a stand-in for the parent of a pending spawn | `unknown` | `waiting` |

A `blocked`, `question` or `unknown` frame says nothing about the process, so liveness is `unknown`
rather than a guess. That also means the wire can't report an agent that is working and asking at
the same time.

The row's word comes from these two readings (`apps/web/src/shared/fleet/statusWord.ts`).
Assignment decides it first. Only a `waiting` row looks at liveness, to choose between `idle`,
`starting`, `running` and `unknown`.

A `pending` row is the browser's own. It appears when the sidecar acknowledges a spawn and before
the machine has reported the agent. It's replaced when that report arrives, and removed if the agent
leaves first. If the machine goes unreachable in between, the pending row stays, along with a
stand-in row for its parent, so the spawn doesn't vanish.

## The feed and the transport

These are two different connections, and neither one is about any one agent.

The feed is per machine: whether that machine's sidecar connection is reporting its agents. The
wire carries it as `agent.feed.status`, either `feed-available` or `feed-unavailable`. An
unavailable feed says why: the machine never connected, is offline, was revoked, or speaks a
protocol version the host doesn't. When a machine is unreachable, its agents leave the board, apart
from spawns still pending and the stand-ins for their parents, and the app names the machine and
says since when. A pending row on that machine shows `as of <time>` where its age would
be, and `stale` as its word.

An open agent page says `<machine> is not connected` and keeps the last terminal picture and
your draft. Typing and agent actions are disabled. A page opened during the outage shows the
notice by itself. After the machine finishes listing its agents, the page resumes automatically
if the agent is there. Otherwise it shows `Agent not found` or the recorded departure.

The transport is the browser's own socket to the sidecar: `connecting`, `live`, `down` or
`unauthenticated`. Anything but `live` shows a notice reading `transport <state> since <time>`,
with the reason when there is one. While the transport is down, nothing on the screen is current,
whatever the rows say.

## When an agent leaves

Departure is its own message, `agent.gone`, with one of two reasons:

- `pane-closed`: the pane the agent ran in was closed. The screen says "pane closed".
- `snapshot-absent`: the agent was no longer in the machine's list of panes. The screen says "gone
  from the machine's snapshot".

A departure names one launch of an agent, not the terminal it ran in, because a terminal outlives
its launches. The row leaves the board but keeps its slot, so a new launch in the same terminal
comes back in the same place instead of at the bottom. Late reports about a launch that already left
are ignored.

When a new session replaces the old one in the same pane, for example after `/clear` in Claude Code,
`agent.gone` names the session that replaced it. An agent page you have open shows "Session
changing" and moves on to the new session.

Opening an agent that left gives you a page with its name, its machine, "This agent left the fleet:
<reason>.", its session id, any processes an earlier kill found still running, and a button back to
the board.

For a harness switch, ending the old agent closes its whole pane with everything in it. If the
close stays unconfirmed, end the old agent by hand, then check that it ended and release the restart hold.
