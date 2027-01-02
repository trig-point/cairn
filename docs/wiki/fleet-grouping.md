# Fleet grouping

The fleet rail puts a lane under its orchestrator when the lane's row names a parent. A parent is
named by its machine and its name together, so an orchestrator on one machine can have lanes on
another. A row with no parent goes in the `no orchestrator` group.

The agent header uses the same machine names as the fleet rail. A parent on another machine shows
that machine in parentheses. Names update when renamed. The page shows the node ID when a name
is missing or in brackets when two machines share a name.

## What counts as an orchestrator

An agent is an orchestrator when its name has `orch` as a whole word, split off by `-` or `_`, like
`claude-cairn-orch` or `orch-web` (`roleForAgentName` in `packages/contract/src/agent-role.ts`).
Every other agent is a lane. A row with no parent that has lanes under it heads a group too.

A director sits one level above orchestrators. The operator picks one live agent as the director on
the Operator asks page, and orchestrators started under it group beneath it. A crown before its
name marks it, on the agent's page too.

## Where the parent comes from

Each machine's connector keeps a dispatch roster, a file that records which orchestrator each lane
was started under. The connector watches that file, and the next time it lists the machine's agents
it adds the parent to each one the roster names. The lane never sets its own parent.

`cairn lane start` is the usual way to start a lane on any machine in the fleet:

```
cairn lane start <name> [--template <id>] [--machine <node>] [--kind claude|codex|muse|gemini|agy] [--cwd <dir>] --brief <file> [--parent <name> [--parent-machine <node>] | --standalone] --model <model> --effort <effort> [--bypass] [--one-shot] [--resume <session ID>] [--managed] [--ticket <KEY>]
```

`agy` is another name for `gemini`. `--template` fills the machine, kind, folder, model and effort
from a saved template, and flags you pass override it. `--bypass` starts the agent with
permissions bypassed (Muse only on a Mac). A lane stays open after its report. `--one-shot` marks a lane
started for one job: Cairn closes it once its turn has ended and its DONE report has reached its
parent, and tells the parent the command that reopens it. Later input only cancels the pending close: a later DONE closes it. A
question or a missing report keeps it open. It needs a parent, and Muse lanes, managed lanes and orchestrators (by name) cannot be one-shot. In the web app, check **Close after its report** in the start form and choose a parent; the lane's row then shows `1×`. `--resume` continues a Claude Code, Codex or Gemini session, and `--parent-machine`
limits the `--parent` search to one machine while resuming. `--resume` can leave out `--model` and `--effort`, and a Gemini model ID that ends in an effort needs no `--effort`. With `--ticket`, an installed lane checker can still ask for `--model` and `--effort`. `--ticket` and `--managed` tie the lane
to a ticket; see [Managed lanes](features.md#managed-lanes). Use `--standalone` to start a top-level lane, such
as an orchestrator, with no parent; it works with `--ticket` too and cannot be combined with `--parent`.

Run it from an orchestrator's pane and that orchestrator is the parent (with or without `--ticket`). Run it from a lane and Cairn
walks up the roster to the lane's orchestrator. `--parent <name>` names one directly: an orchestrator, a director, or one of their lanes. Cairn
looks for it on the machine where you run the command, then on the `--machine` target. Run it
outside herdr, or from a pane that isn't on the roster, and a start without `--ticket` starts with no parent while a start with `--ticket` (and without `--parent` or `--standalone`) refuses with `parent-unconfirmed`.

The request goes through this machine's connector to the host, and the target machine's connector
writes the roster entry once the agent has started. When the agent reaches its prompt, the host
sends the brief as its first prompt. The command then prints
`started <name> on <node> in <pane> under <parent>`, `Cairn agent ID <id>`,
`workspace trust: <outcome>`, `route: <gateway or own sign-in>` when there is a route, `model <model>, effort <effort>`,
and `brief submitted`, in that order. With `--orchestrator`, `Role set: Orchestrator` comes before `brief submitted`.
An unparented lane prints `standalone` instead of `under <parent>`, and adds `No parent orchestrator`.
In a fleet of more than one machine, the host also adds two lines to the brief. The first names the
agent's machine and the others, marking one that isn't connected as offline, and cuts a long list to
`and N more`. The second says that a count, audit, search or change about agents, settings, skills,
rules, memories, hooks, logs or installed programs covers every machine, or the report names those
left out. Work ordered for one named machine stays there. A machine, the host included, reads as
offline when its connector isn't connected.
If the member list can't be read, the brief says that the other machines aren't known.
`unreported` means the reply has no trust outcome, as with a protocol 27 connector.
For a Claude lane, check the pane for a trust dialog if the outcome is neither `seeded` nor
`already-trusted`.

```mermaid
sequenceDiagram
  participant O as Orchestrator pane
  participant C as Its connector
  participant S as Host sidecar
  participant T as Target connector
  participant H as Target herdr
  O->>C: cairn lane start
  C->>S: spawn request, with the parent's name
  S->>S: find the parent on the calling machine
  S->>T: start the agent
  T->>H: start the pane
  T->>T: write the roster entry
  T-->>S: next agent list carries the parent
  S->>T: send the brief as the first prompt
  S-->>C: started
  C-->>O: started <name> on <node> in <pane> under <parent>
```

Spawning from the web app under an orchestrator takes the same path from the host onward.

When Cairn can't find the parent, it refuses before starting anything. `parent-unconfirmed` means
`cairn lane start` couldn't confirm which orchestrator the calling pane sits under, and
`parent-not-found` means the host found no agent by that name. If the parent
reaches no orchestrator, the host says the parent "is not an orchestrator and sits under none, so
nothing can group beneath it". If the agent started but its roster entry couldn't be written, the
row says `started, not grouped: <reason>`.

## Start or register an agent during an outage

Run these commands on the member with a running Herdr daemon. A direct agent is standalone and gets
no brief or parent. Use `cairn lane start` for regular work and answer any trust prompts in Terminal.

```sh
cairn lane direct start recovery --kind codex --cwd <absolute-folder>
cairn lane direct register --kind agy --pane <pane-id>
```

`start` creates a workspace unless you pass `--pane`. An existing pane must use the printed executable
and agent home. On a gateway member, Claude and Codex use the machine's own login in direct mode.
Run one turn in an existing Codex pane if Herdr has no session to register.

The command confirms the pane, agent listing and Cairn ID before succeeding. After the connector
recovers, open the agent in Cairn for Chat and Terminal. A readback mismatch leaves the agent running.
Cairn keeps direct Claude settings in the connector state directory. The operator owns those files
until the next connector startup, when the connector takes over cleanup.

## Reading a group in the rail

Select the arrow beside an orchestrator to open or close its lanes. The card's first line is the
orchestrator: its name and, on a wide rail, its own word and permission. A narrower rail shows a dot
in the word's colour in place of the word, and no permission. The word is about the orchestrator
alone: `working` while a turn or a background task of its own runs, `idle` when at rest, and otherwise the word a lane would show, such as `question` or `blocked`. When a long word would cut the name, the permission leaves
first, then the word becomes its dot.

The second line counts its lanes, open or closed: `4 lanes: 2 live · 1 idle · 1 in PR · 1 waiting for batch`.
The `waiting for batch` count is included in `in PR`. A lane that is `waiting on run` counts as `live`. `question`,
`blocked`, `stale` and the unknown states (`input unknown`, `checking the screen`) never leave the line. When the line is too long, `4 lanes:` goes first, then words from the end. If what must
stay still doesn't fit, the line continues in a second row. Only a name ever ends in `...`; a lane's
time that has no room is left out whole. A director's line counts every lane below it, and on a closed
director a count ahead of `lanes:` is about orchestrators below that ask, are blocked or stale, or
need you to read an unknown state. A card without
lanes shows its own word and age there. The Fleet page and the hover of an agent link elsewhere in
the app give an orchestrator the same word, and put `N lanes working` beside it while it is at rest.

`Stuck starting` stands there when the orchestrator itself is stuck. `paid` (a paid key, or a paid
conversation that isn't on its key) and `shared` (the same conversation as another row) lead the
line; hover for the whole note. A crown before the name marks a director and a shield marks an
orchestrator; a lane has neither. The same symbols stand on the Fleet page's cards, on the agent's
page and, beside their words, in the **Set role** menu. Hover a symbol for its word.

Right-click a row (long-press on a touch screen) for **Rename**, **Assign to orchestrator**, the group items
below, and **Permissions**, which restarts the agent with **Switch to bypass permissions** or
**Switch to default permissions**. For Codex, switching back to default permissions uses Codex's
"Default" choice (`on-request` approvals with `workspace-write`), which can differ from your own
settings; on Windows it stays read-only until Codex's own sandbox is set up.

## Named groups

Besides the orchestrator groups, you can make your own. **New group** in the app bar's menu asks for
a name and adds an empty group to the rail. Open a group header's menu to **Rename** or **Delete**
it. A collapsed named group shows `N agents`, with `N need you` when any of them is asking.

To fill a group, right-click a top-level row and choose **Move to <group>**. **Remove from group** takes it
out again. **Move to group** is greyed out until a group exists. The host stores the groups, so
every browser sees the same ones. When the host can't save groups, **New group** is greyed out and
its tooltip says why.

The Fleet page shows the same groups, in the rail's order of groups and members, with the agents in
no group after them. On the wide Fleet page, a group with no agents says `No agents`. The Fleet page
shows a group's agents even when the group is closed in the rail. Make, rename and move groups in the rail.

An orchestrator that starts again under the same name on the same machine keeps its place in the group.

To put a named group's rows in your own order, drag a top-level row up or down inside the group. A
line shows where it will land, an orchestrator takes its lanes along, and Escape cancels the drag.
To move a top-level row to another group, drop it anywhere on that group, including a folded header.
The row's menu has **Move up** and **Move down** for a touch screen or the keyboard. The order is
stored with the group, so it survives a reload and every browser shows it. Lanes under an
orchestrator, and rows outside a named group, can't be reordered.

## What `no orchestrator` means

A lane lands in `no orchestrator` when its row has no parent. That covers a lane started on its
own, and one whose roster entry is missing. The narrow rail shortens the group name to `no orc`, and
the agent page's identity line says `no orchestrator` too. A lane whose parent chain can't be
followed to an orchestrator, or loops back on itself, lands there as well.

A parent that has left the fleet, or that the board can't see, shows as a stand-in header instead,
so its lanes stay together. When the lanes name that parent by its Cairn agent ID, the header reads
`orphaned: <name> (<machine>)`.

However a lane was started, it can sit under `no orchestrator` for a moment. The agent starts
before its roster entry is written, so a listing can arrive with no parent, and the one after the
write carries it.
