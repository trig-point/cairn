# Features

The app bar's **Menu** lists **Agents**, **Spawn agent**, then items for the page you are on
(**New group** on pages with the fleet rail, **Lanes overview** on an agent page), then **Corpus**,
**Fleet Health**, **Usage**, **Tracked work**, **Operator asks**, **Operator answers** and
**Settings**. **Sign out** sits at the bottom when your sign-in supports it
(`apps/web/src/app/layout/Shell.tsx`).

Related pages: [Agent states](agent-states.md) for the rail's words,
[Fleet grouping](fleet-grouping.md) for groups, [Pane stream](pane-stream.md) and
[Terminal frame and history](terminal-view.md) for the terminal, and
[Session lease](session-lease.md) for who types.

## Chat view

The agent page has a **Terminal** and **Chat** switch. Chat shows the agent's conversation as
messages instead of a terminal picture (`apps/web/src/features/chat/`).

If the machine reconnects and the original launch is missing, the page follows the only agent
with that conversation on the machine and keeps the selected view. A recorded departure still
shows the departure page.

- Each prompt names its sender. Yours read `You`, or `You · ask answer` when it is your reply to an
  ask, on the right. Prompts from other agents sit on the left and read `Your director`,
  `Your orchestrator`, `Director`, `Orchestrator` or `Lane`, followed by the sender's name and,
  when it is on another machine, that machine. `Automation` marks a prompt from automation, and
  `Unverified` one with no recorded sender. A lane's first brief names the agent that ran
  `cairn lane start` in its own Herdr pane. A prompt you just sent shows as
  `sent, not yet received` until the agent's session records it.
- A Windows path in a message, one that starts with a drive such as `C:\` or with `\\server\share`,
  keeps its backslashes and the underscores in its names. It ends at the first space: after a space in
  `C:\Program Files\App\.config`, Markdown applies again and hides a backslash before punctuation. A path in
  code is always shown whole.
- A divider marks where the conversation was compacted
  (`Context compacted · earlier messages remain here`) or rewound
  (`Rewound here · messages above were abandoned`).
- **Tool calls** turns each tool call on or off. With it off, a run of tool calls collapses to one
  marker you can click. A clipped tool result offers **Show full output**.
- **Fixed size** keeps the agent's terminal at 120 columns by 40 rows on every device; each view shrinks
  the text to fit, then scrolls. It can't be kept while something on that machine, such as an attached
  Herdr window, sets its own size, and the page then says so.
- Scroll up for older messages. A gap reads `Messages missing here`, with **Load them**.
- Chat works for Claude Code, Codex, Gemini (`agy`) and Muse agents. The tab reads
  `Chat · unavailable` when the machine's feed isn't live, or when the machine's connector is too old
  to serve conversations. It also appears when the agent kind is missing or a non-Codex pane has
  no reported session. Use Terminal in those cases (`apps/web/src/features/chat/availability.ts`).
- The page remembers which view you picked and whether tool calls are shown.

## Typing to an agent

On a supported Codex agent's page, **Fast mode** shows its current speed. Changing it restarts
that agent in the same conversation. The machine's default stays as it is.

The message box under the chat sends a prompt to the agent. Terminal view has no box: you type
straight into the terminal, and **Stop** stands at the top.

If the machine refuses a message before typing any of it, the message comes back into the empty box
with its images and a short reason, or `Not sent`. If you have typed or attached something else, the
page shows `Not sent:` with the message's text, and the message comes back once the box is empty.
Several refused messages come back one at a time, the first sent first. A message that may have arrived
does not come back, and neither does a slash command or an answer to a question.

When you send an ordinary text message to an idle Claude Code, Codex or Gemini agent, Cairn checks its
input line if the machine supports Clear line. If Cairn finds text there, it types nothing and says
`Input line has text`. It shows the rows if they fit. For Claude Code and Gemini, press **Clear line**
if the button appears. For Codex, or when the button is unavailable, clear the line in Terminal view.
Then send the message again. A slash command held back this way returns to the box too. On the Operator
asks page, the same notice names the agent. Once the line is clear, use **Retry delivery** to try the
saved answer again.

For an ordinary text message to an idle agent, Cairn lets the message go if it cannot read the screen in
time or the machine does not support Clear line. When you choose how to deliver a message to a working
agent, Cairn checks the line even if the machine does not support Clear line. If it cannot read the
screen, it holds the message back.

The host keeps its own copy of each image you send, up to 2 GB total. When it needs room, the images of
the oldest message go first.

- Type `/` at the start of an empty composer to open a command picker headed `<kind> commands`. It
  lists the agent's built-in and custom commands that match what you type. Use the arrow keys and
  Enter to pick one, or Esc to close it.
- **Attach image** adds PNG or JPEG images to the prompt, up to 4 per prompt, 16 MB each and
  32 MB in all. The button is in the chat. You can also drop an image onto an agent's Terminal or Chat view, or paste it
  there from a clipboard containing only an image. An image added in Terminal view opens the chat,
  where it waits with the cursor in the message box; nothing is sent by itself. In Terminal view,
  pasted text goes to the
  terminal even if the clipboard also contains an image. On Windows and Linux, use the browser's
  Paste command or press Ctrl+V in the message box for images. The terminal's Ctrl+Shift+V
  shortcut reads text. The images wait beside the message box until you send. Each thumbnail
  has a **Remove** button. A machine that can't take images yet says
  `This machine can't take images yet.` On a touch screen the button asks first: **Take photo**
  opens the camera and **Choose photo** opens your existing photos. A photo goes to the
  agent you took it for, even while the connection is down or another agent is on screen. If that
  agent is gone, or a question is waiting for it while it is on screen, it is not added, and a message at the top says
  `Photo not added`. If the browser reloaded the page while the camera was open, your typed text
  comes back and the composer says `Photo not added` until you edit it.
- A Claude Code agent's page has **Lower effort** and **Raise effort** buttons, which step the
  agent's effort down or up while it is idle or working.
- On a Claude Code agent's page, press **Compact** to update the handoff before compacting.
  The page shows **Updating handoff**, then **Compacting**. Press **Cancel Compact** before
  the command is sent. If Compact ends before sending the command, the page explains why and
  offers **Compact anyway**. Compact needs an idle agent, an empty input line, and no open question.
- Beside it, **New conversation** asks first, then sends `/clear`. The chat shows a
  `Session changed` line once the agent reports the new conversation. After a reload only the new
  conversation is shown. The old one stays in the folder's resume list, and unsent text stays in
  the message box. **New conversation** is off while **Cancel Compact** is shown.
- A Claude Code or Codex agent's page has a **Model** list on a machine that takes session
  commands. A pick switches the model for this session only. It is off while the agent works or has an open question.
  An agent on a paid key has none.
  Until the next answer the page shows the model and effort as `changing`: a switch can move both.
  A Gemini agent's **Model** list shows the models of its confirmed route and restarts in the same conversation.
  While the restart runs or waits for an answer, the page shows `<old>, changing`, keeps the control off, and shows the outcome (including **Start** and **Start with `<old>`** if it did not come back).
- **Stop** ends a running Claude Code or Codex turn and keeps the agent open. If a question,
  approval or menu is open, the page tells you and leaves it open. A prompt returned to the
  agent's input line stays there for you to review. **Stop** requires a machine that can check
  the terminal before sending the key.
- On a touch screen, Terminal view adds a row of keys under the terminal: `Esc`, `Tab`, `Ctrl`
  (sticky), the arrow keys, `^C`, `^D`, `^U`, `^L`, `^R` and `Enter`, plus `⇧Tab` and a few
  shortcuts for Claude Code and Codex. Swipe the row sideways to see them all; `Enter` stays put.
  The row sits above the phone's keyboard while it is open.

## Operator asks and answers

An agent that needs a decision from you posts an **ask**. You answer it in the browser, and the
reply goes back to the agent's pane. If the agent has closed, the ask keeps your reply
and reports **Not delivered**.

- The app bar's menu shows **Operator asks (N)** and **Operator answers (N)**. A banner on the home
  page and at the top of the agent rail reads `N asks waiting` or `N new answers`.
- The **Operator asks** page (`/operator-asks`) lists asks under **Open** and **Answered**. An ask
  lets you choose an option, type a reply, or both. Select **Send reply** to submit it.
  Use **Attach image**, paste, or drop PNG or JPEG images into the reply. Include a note or choose an option.
  You can open saved images from the answered ask.
  **Retry delivery** appears when a failed delivery can be retried. For **Delivery unconfirmed**, check the receiving pane for your reply.
- **Desktop notifications** in Settings shows a notification when a new ask arrives. Select it to open the
  ask. It works while the web app is open in that browser, even minimized, and is off until you switch it on.
  In a window that stays hidden, a notification can take about a minute.
- **Operator answers** (`/operator-answers`) holds finished answers posted by agents.
- The **Director** panel on the asks page picks one live agent as the director. It reads
  `Director · <name> · <node> · <state>`, where the name is the agent's current one (the name it had
  when chosen, if its row is gone) and the state is `Live`, `Gone`,
  `Machine unavailable`, `Not set` or `Pane unavailable` (the director has no pane to reply to). The fleet rail
  groups orchestrators under it. The panel also lists the orchestrators open now on any machine, without
  the director, each with a **Directed** tick. A closed one keeps its tick and shows it again when an
  orchestrator of that name opens. **Names may be missing** means a list is loading or a machine does not
  answer; **No orchestrators open** means the list is complete and empty. Until the
  list changes, it is `sidecar.directorCopyCrews`; after that the setting is not read. The
  director gets a copy of each reply for those crews. With `sidecar.readyTicketNotices` set to `send`, it also gets the
  notice about [ready tickets that nobody started](tracked-work-states.md#the-notice-about-ready-tickets), only
  for their projects: a day after the crew was told, or when no orchestrator can take it.
  Without a named orchestrator, the one its lanes have decides. A project with neither counts when its plan is
  in the same repository as a directed orchestrator's project. With no directed crew, the director
  gets neither. See [Fleet grouping](fleet-grouping.md).

### The director gives an agent the role Orchestrator

The director can make an agent an orchestrator without you, so a new crew's orchestrator reaches the
director inbox at once. It can give only **Orchestrator**, never to itself.

- On a new lane: `cairn lane start --orchestrator`, run in the director's own pane. It does not work
  with `--resume` or `--one-shot`, and for Muse it takes a Mac today. If the host could not record
  the new agent's ID, the start still succeeds and says `started, role not set`.
- On a running agent: `cairn director role set <agent> [--machine <node>]`, or `role clear` to take
  it back. The MCP tool is `director_role_set`; behind a Mac host's shared MCP server it names the
  command to run instead. The agent's rights change at once. Its hooks and MCP tools count it as its
  old role until it restarts.

When a running agent's role differs from the one it was started with, its row says **Restart to apply**.
Nothing restarts by itself. To apply the role, end the agent and resume its conversation from the page
or with `cairn lane start --resume`. A resume takes the role set for the agent. Switching a Claude or
agy agent's permissions applies it too.
An agent whose starting role Cairn does not know shows no note.

When a running agent gets the saved role **Orchestrator** (from **Set role**, `cairn director role set`
or `director_role_set`, or by being the one running agent with no saved role named as a project's
orchestrator on Tracked work), or gets the role **Director** (from **Set role** or by being named on
the **Operator asks** page), Cairn types one line into it with its role, name, machine and how to
read its guide (`orchestrator` or `director`). If that notice does not arrive while the host stays
running, choosing the role or naming the director again sends it again; after a host restart that
retry mark is gone, so repeating the same choice sends nothing. Naming a project after an agent with
a saved **Lane** role keeps **Lane** and reports the role missing.

Your choice wins. A role you set in **Set role**, **Lane** included, cannot be changed by the director.
**Use name** removes your choice, so the director may set the role again. A role the director set says
so in **Set role**, with the time, and you change it there.

### The director adds a crew it started

- **Director may add crews from** on the asks page is your list of repositories. It starts empty.
  **Add all** takes the repositories of your tracked projects and of the crews you ticked, and you
  tick or untick each one. Changing it needs your Access sign-in.
- The director runs `cairn director crew add <name>` (MCP tool `director_crew_set`). The crew must be
  one live orchestrator that the director started, with the role **Orchestrator**, in a listed
  repository, on a machine that belongs to no other crew. You can still tick any other crew yourself.
- A crew on the list takes the director's commands, for itself and the agents under it. The director
  gets copies of your answers to it and ticket notices about its projects. If another agent takes the
  name, a crew the director added stops counting until the director adds it again or you tick it.
- The page shows each crew the director added, with who added it and when. **Take off** removes it,
  and the director cannot add it again until you tick it.
- `cairn director crew remove <name>` takes off only a crew the director added.

### The director closes an agent

`director_agent_stop` closes an agent under the named director, started by it, or in its crews. It reports
whether the agent left the roster and which processes, if any, survived. The tool checks its own
pane locally. The host authenticates the machine and checks the supplied pane against the named
director and the target's relationship to it. On a shared MCP server, use the command it shows from the director's
own pane. [Stopping an agent and ending its lease](session-lease.md)

### The director keeps an agent's terminal at one size

With the MCP tool `director_pane_size` the director can have an agent's terminal stay at 120 columns by
40 rows, whoever views it. `keep` turns it on, `release` turns it off and `read` says how it stands. It
is off until the director turns it on. If something on that machine, such as an attached Herdr client,
keeps putting its own size back, the tool says that the size cannot be kept.

### Running an ask's command

An ask can carry one command. Its page shows a card with the **Machine**, the **Folder**, the whole
**Command** and the machine it was **Posted from**. Every character outside plain English keyboard
characters is boxed with its code, such as `U+18AA`. Read the card, then select **Run**.

- The command runs in a plain terminal of its own, which closes by itself when the command ends.
  It runs in zsh, or in Windows PowerShell on Windows, whatever your own shell is.
  While it runs, the ask's page shows that terminal in the card, so you can read it and type a password
  there. **Open terminal** shows it on its own page, and **Close** stops it. **Run** is greyed out
  until the run ends.
- The exit line can take a few seconds after **Close**, or after the terminal is closed in Herdr.
- A lost connection drops what the card's terminal showed before it.
- After Ctrl+C the shell waits. Select **Close**.
- A swipe in the terminal reads older output. A swipe beside it scrolls the ask.
- In Safari, use **Open terminal** if the keyboard covers the card's terminal.
- A row you expand under **Answered** links to a running terminal and does not show it.
- After the end the card shows the exit code, such as `Exited with code 7`, or a note saying what
  happened. After an exit code, open **Output** to read what the command printed. A run you closed
  has none.
- An exit code does not answer the ask. The page offers `Ran on <machine>: exit <code>` as a reply:
  select it, then **Send reply**.
- You can select **Run** again after an end. If another tab or device already ran the command, you see that
  run and nothing new starts.
- If the ask changes while you read it, select **Review updated ask** before you can run it.
- Once you have answered the ask, the card keeps the exit code without the output or **Run**.

Before you select **Run**:

- A push with your own login needs the primary checkout as its folder, not a lane's worktree: a
  worktree still sends its Git traffic to the relay.
- A file that the command runs can change after the ask is posted.
- In PowerShell, `exit` loses the exit code.
- Programs that the command starts end with the terminal.

When you run `cairn ask post` from an agent pane and omit `--pane`, Cairn uses that pane as the
reply target if Herdr confirms that the command runs in it. The command says whether the answer
will be typed in.

At the start of a session, Cairn's MCP server tells an agent when to ask you something, to read
the plan guide when you want something new built, to read the review guide before it reviews a
change, and to read the orchestrator guide before it starts agents with Cairn. `cairn guide` lists
the guides for agents, and `cairn guide ask` prints the one about asking. `cairn guide plan` prints
the one that takes an agent from something you want built to a plan and tickets in your Linear; a
Gemini agent reads it with this command, because Gemini does not have Cairn's tools yet. The guide
files tickets without a priority. Once Cairn has read them, its notice about ready tickets doesn't
name them. `cairn guide review` prints the one about [reviews](reviews.md). `cairn guide orchestrator`
prints the one for an orchestrator that starts and guides other agents. `cairn guide director`
prints the one for the director that coordinates orchestrators for you. Each guide ends with Cairn's
version.

Agents post with the CLI (`packages/cli/src/ask-command.ts`):

```
cairn ask post --crew <crew> --title <title> --body-file <path> [--pane <name-or-id>] [--ticket <KEY>] [--option <label>...] [--id <uuid>]
    [--command-file <path> --machine <node> --folder <path>]
cairn ask post --file <path> [--pane <name-or-id>] [--ticket <KEY>]
cairn ask update <id> --body-file <path>
cairn ask withdraw <id>
cairn ask get <id> [--delivery]
cairn ask receipt --pane <pane-id> --since <time> [--json]
cairn answer post --crew <crew> --title <title> --question <text> --body-file <path> [--id <uuid>]
cairn answer get <id>
```

`--file` is a JSON file with `crew`, `title`, `options`, `body` and `id`, so no text of the question
passes through a shell. `--command-file` holds the one command line, with LF line endings. `--machine` names the machine
that runs it and `--folder` the folder it starts in; the three go together. From Git Bash, set
`MSYS_NO_PATHCONV=1` for a folder on a Mac.

When that machine is connected, the post looks up the folder there, as **Run** does. A folder that is
not found, is a file or is outside the machine's root refuses the post with `Folder is invalid: <folder>`, showing the folder as the host got
it, so a path your shell rewrote is visible. Nothing is stored and you get no alert. When the machine
is not connected, cannot look the folder up or does not answer within 3 seconds, the ask is posted and the command prints
`folder not checked on <machine>`. `cairn ask get` prints the machine, folder and command.

`--id` makes a retried post safe: the same id never posts twice. A review-round ask adds
`--review-round <owner/repo>#<pr>:<round>` and three `--review-answer` values. `cairn ask receipt`
reads this machine's record of what was posted for a pane, without asking the host.

A director reads its own inbox with `cairn director`: `read`, `ack <id>`, `escalate <id>`,
`post --kind decision|blocked|named-result --body-file <json>`, and `status` to write or `--read`
its status. Run it from the director's pane. A Claude background session is refused, because its
pane can be another session's. So is a session whose pane was moved to another workspace: resume it
through Cairn. Codex must run without its shared server (`codex --no-daemon`).

Replies go to `--pane`, or to the pane in `HERDR_PANE_ID` once Cairn confirms that the command runs
in it; if `HERDR_PANE_ID` is set (or the shell is a Claude background session) and cannot be
confirmed, the post fails instead of falling back to alert-only. Outside a Claude background
session, with neither `--pane` nor a nonblank `HERDR_PANE_ID`, the ask only alerts you.
`--ticket` puts the ask on that ticket's row in Tracked work, where it reads **Needs you**. See
[Tracked work states](tracked-work-states.md).

## Model gateway

By default every machine's agents use that machine's own Claude Code and Codex logins. With a model
gateway, one machine signs in and every other machine reaches models through it via a relay on
the host (port 8424 unless `--relay-port` changes it). Setup asks
`Which model gateways (claude, codex, gemini or none)?`, then which machine runs them. [Model routes](install/reference.md#member-model-routes)
and [gateway sign-in](install/reference.md#gateway-sign-in) have the details.

- When one Claude account is close to its limit and another still has room, agents don't see that
  account's limit warning. To show it again, run this on the gateway machine:
  `docker exec --user 1000:1000 teamclaude node -e "require('/app/src/config.js').atomicConfigUpdate(c => { c.poolQuotaHeaders = false; c.cairnSetPoolQuotaHeaders = true })"`.
  On Windows with Docker in WSL, start the command with `wsl.exe --exec docker exec`. It takes
  effect within about a minute, and Cairn leaves it off.
- `cairn setup --add-gateway` adds a gateway to a host that has none. It can't be undone.
- `cairn model-gateway login` signs the gateway in again on the gateway machine.
- `cairn model-gateway update` moves TeamClaude to the version this Cairn has. It asks first and
  puts the old one back if the new one fails. Run it again if it was stopped partway. If Docker
  can't give a new container a network that reaches Anthropic, it says so and changes nothing.
- `cairn model-gateway stop` closes all gateways cleanly, and `cairn model-gateway start` brings
  them back. Use them [before WSL stops](install/reference.md#stop-wsl-on-a-gateway-machine).
- The gateway can also serve Gemini, for Gemini (`agy`) agents and small apps.
  New Gemini agents on connected machines then go through it:
  [add or remove Gemini](install/reference.md#gemini-on-the-gateway). An
  operator adds and lists its keys [in Settings](../gemini-keys-in-settings.md).
- A paid key lane runs your hooks even if you switched them off.
- A Codex conversation on a paid key resumes on that key or is refused. Codex's memories do not
  work on one.
- An operator can add an Anthropic API key, billed per use and off until a request names it,
  [in Settings](../claude-accounts-in-settings.md#paid-keys).
- An operator can add an OpenAI API key, billed per use, to a gateway that serves Gemini. Only the
  key's own model names reach it: [in Settings](../gemini-keys-in-settings.md#paid-openai-key).

## Keel wave map

`cairn tracked-work may-start <ticket key>` says whether a lane may start on a ticket, or which
earlier task, blocker or outside event it waits for. See [Tracked work states](tracked-work-states.md#whether-a-lane-may-start).

A click on a project in the list marks it at once. A project you already opened since you came to the
page shows its last content at once, and `Read <time>` in the header says how old it is until the new
read arrives. Any other project shows `Loading tracked work`. If the read fails, the line
`Could not read tracked work` is about the marked project; click it again to try again
(`apps/web/src/features/transport/tracked-work.ts`).

A project on the Tracked work page has two views, **Issues** and **Map**. Map draws the project's
keel tasks as a dependency diagram, one column per wave, with the critical path marked
(`apps/web/src/features/tracked-work/map/MapView.tsx`). Map is disabled for a project with no keel.

- Each task shows **Done**, **In flight**, **Ready**, **Waiting**, **Not read** or **Not found**
  ([what they mean](tracked-work-states.md#tasks-whose-ticket-is-not-read-or-not-found)). In a
  section or wave view, click a task with a linked ticket to open its panel.
- **Show** picks **All sections and waves**, a single section, or a single wave. A wave can split into
  parts like `Wave 2a` when lanes are limited.
- **All sections and waves** draws a box per section and wave, headed by both. A box reads `N of M
  done`, counts tasks not read or not found, and names its open tasks by ticket key (or task number)
  and title, with what each waits for. It names four at most, then says `+N more`.
- Boxes whose tasks are all done fold into one box, `26 done`. Click it to show them, and **Fold 26
  done** to close them again. When every task is done the map says `All N tasks done`.
- An arrow joins two boxes only when an open task in the second depends on a task in the first. The
  critical path marked is the longest chain of open work. On a phone the waves run from top to bottom.
- The header says how many lanes are free (`3 lanes free`, `No lanes free`, `Free lanes unknown`).
- In a section or wave view, tasks with no dependency links sit in a **Not linked to other tasks**
  list. **All sections and waves** has no such list: those tasks are in their boxes.
- A task can wait for something that is not a ticket. Add `"waitsFor": "three green nights"` to its
  row in the keel block (one line, up to 200 characters). It stays **Waiting** and reads
  `Waits for: three green nights` until you remove the field.
- The keel block can carry an optional `next` list beside `tasks`: the task numbers that go first,
  such as `"next": ["6.2", "6.1"]`. **Next step** names a ready
  ticket with nobody on it: the listed tasks first, then the one with the most tasks waiting behind
  it, then the larger class, then plan order. It names none when that could not be checked.
- In Issues, a ready ticket that nobody works on says since when. See
  [Tracked work states](tracked-work-states.md#ready-tickets-with-nobody-on-them).
- In Issues, each open pull request shows its last review round, such as `Round 2: SHIP`, or says that
  it has none or could not be read. `cairn tracked-work show <item id>` prints the same words.

`cairn keel check <tasks.md | ->` checks a keel block before you rely on the map. It prints
`Valid: N tasks, M ready`, with a count of unknown ticket states when present. A task with
`waitsFor` is not counted as ready. It exits non-zero with the problem if the block is invalid (`packages/cli/src/keel-command.ts`).
It also refuses a section with an open task whose name is a date or a catch-all such as `Later` or
`The rest`, and names the line: put each ticket into the section of the work it is part of.

### Keel log

`keel-log.md`, in the same folder as `tasks.md`, records why the plan changed. Each entry is one
line: date, tasks, what, reason and words.

```
- 2026-12-23 | 6.47 | added | operator | The owner asked for this.
```

- Separate several tasks with `, `. The words are one line of 1 to 200 characters, without `|`.
- What: `added`, `removed`, `renumbered`, `dependency`, `out-of-order`, `stalled` (work on a task
  stopped), `order` (the open tasks in `next` changed order).
- Reason: `urgent` (it cannot wait for its turn), `shared-files` (it touches the same files as running
  work), `split`, `operator`, `bug`, `review`, `missed` (planning overlooked it), `moved` (from another
  project's keel), `other`.
- Headings and prose are fine. A list line in any other form is refused with its line number.

`cairn keel check <tasks.md> --base main` compares the keel with its version at the point your branch
left `main`. When a task was added, removed or renumbered, a dependency changed, the order of the open
tasks in `next` changed, or a task is ticked while one it depends on is not, it asks for a line added since then and prints it, ready to paste.
An `out-of-order` line also covers that task's dependency change. Ticking a task in order, editing
words and moving rows need no line; write `stalled` lines yourself. The command works in any
repository, and a repository can run it in its own CI.

## Checking a repository's map

Run `cairn architecture check` anywhere inside a repository's checkout to check its map,
`.cairn/architecture.json`, before you push. Give a file path to check another map. It reads what is
committed, so commit the map and the files it points at first.

It prints one line when the map passes. Otherwise it prints one line per problem and exits non-zero.
A symlink, a binary file, or files too large or too many also fail.

## Daily review report

From 6:00 AM Eastern, the director gets one notice about the day before: panel rounds, seats with no
review, and tokens. It says when no panel rounds were recorded, or why the report could not be made.
Days not yet reported come together in one line. The notice needs a named director and a review data
host (`reviewHistory.dataHostNodeId`).

To read a day's report yourself:

```sh
cairn review-report              # yesterday
cairn review-report 2026-12-23
```

## After a repository is renamed

Right after you rename a repository on GitHub, record the rename so its reviews stay one history:

```sh
cairn repository renamed old-owner/old-name new-owner/new-name
```

Do it before you change a name in your configuration and before the old name is used again. The host
asks GitHub for both names with its access for the new owner, and records nothing unless both give
the same repository. The director has the same as the MCP tool `repository_renamed`. It needs a
review data host (`reviewHistory.dataHostNodeId`).

Reviews are then found under every recorded name, and reports show the present one. The review store
files a new review under the name it was given. No stored review changes. Whoever takes the old name
later shares the history of reviews that are written by name.

Tracked work follows the link on a host that has it: both names show one set of pull requests and
reviews, with page links to the present name. The host files them under the first linked name. A newly
linked pull request given by a former name joins only when GitHub gives the same repository under that
name; otherwise it shows `repository-mismatch`, or waits while GitHub cannot be asked. A host without
Tracked work gets no links, and its GitHub lookups refuse a renamed repository.

The architecture pages show a renamed repository once, under its present name, with its map and layout.
Cairn's own map stays under the name Cairn shipped with.

`cairn repository forget old-owner/old-name` (tool `repository_forget`) takes out that one name. The
other names stay one history. Reviews keep the name they were written under, and a saved correction
stays. Forgetting the last former name removes the link, on the host too.

## Managed lanes

`cairn lane start` starts an agent on any fleet machine and hands it a brief. A managed lane ties
that start to a ticket:

```
cairn lane start <name> --kind codex --cwd <relative-dir> --model <model> --effort <effort> --brief <file> --parent <name> --ticket <KEY> --managed
```

- `--ticket` takes a ticket from any Linear team, such as `ABC-123`. Without `--parent` or `--standalone`, it takes
  the calling agent as its parent and refuses when none can be confirmed. `--managed` needs `--ticket`.
- With `--managed`, a team that none of your connected Linear workspaces has is refused before anything starts:
  `No connected Linear workspace has the team ABC`. Connect the workspace that has it, or check the key. If Cairn has
  not been able to read your teams, or no Linear workspace is connected, the lane starts.
- The lane's name gains the ticket key in lower case, unless it already has it.
- If you have installed your own start checks, Cairn runs them on the ticket before it starts anything.
- Leave out `--machine` and the host places the lane; give `--cwd` relative to the workspace.
  Cairn prints the launch route it chose.
- A new Claude Code or Codex lane requires a verified agent profile. Muse and Gemini lanes, and
  `--resume`, don't. If a start is unconfirmed, retry the
  same command with the same brief to check that request. Reusing a name after a start has finished
  can start another lane.
- A Muse lane runs through your gateway and needs no Muse sign-in on the machine. With no gateway,
  or one that doesn't answer, the start is refused and says why.
- The ticket key puts the lane on that ticket's row in Tracked work, where it reads Working, Idle,
  Needs you or Unknown.

`--ticket` without `--managed` runs only your own start checks, with no team check, and starts on the `--machine` you name
or on the current machine when you leave out `--machine`. Any fresh lane start without `--machine` or `--managed`
starts on the current machine; `--resume` requires `--machine`. `cairn lane start --help` lists every flag,
including `--template` for saved spawn templates.

## Design decisions

When you decide how something is built, the agent that hears it records your words with `cairn decision add`; `cairn decision list` shows them, and no agent can change or remove one. When a decision can't be built as it stands, an agent runs `cairn decision pivot` to ask you. Only your answer changes or ends it.

`cairn receipt check --words <text> --message <id>` (or `--ask <id>`) says whether you wrote those words there, and changes nothing. It ends with 0 when they are found, 1 when they are not in it, 2 on wrong use, 3 when somebody else sent the message, 4 when it could not be read, 5 when it is not checked yet, 6 when the request is refused and 7 when the host cannot be reached.

## Handing in a workflow change

An agent that can't push files under `.github/workflows/` hands their text to Cairn. Nothing is
sent to GitHub by this command.

1. Commit and push the branch without the workflow files. Push any script or action they need too.
2. Leave the workflow changes in the checkout, and run there:

```sh
cairn workflow-change send --branch <name> --title "<what it does>" [--ticket <KEY>] [--reason "<why>"]
cairn workflow-change list
cairn workflow-change withdraw <id>
```

`send` compares what git would commit from the working tree with the pushed head of the branch, and
prints what it read. Sending again for the same branch replaces your change. Sending the same content
again leaves it as it is.

Each agent has its own open change for a branch. An agent can list, replace and withdraw its own
changes only. Cairn knows the agent by its pane, as with other agent commands: the machine is proven,
the pane is not. The change stays after the agent has ended. If you no longer see your change after a
restart or `/clear`, hand it in again. The older one stays open.

Agents can do the same with the `workflow_change` tool. It isn't available on a Mac host, where the
agent uses the command.

The checkout has to contain the pushed head, with no open merge conflict in a workflow file.

A change can hold 20 files and 256 KiB of text. Symlinks, submodules, changed file modes and text
that isn't UTF-8 are refused.

**Workflow changes** in the web app's menu lists the waiting changes. Open it at your public address
or run `cairn open` to sign in on this computer. A change's page shows the commit message, each file against the branch and the
default branch, and the other differences under the workflow and action folders. Hidden characters
are drawn by name. **Discard** withdraws the shown version. **Send to GitHub** stays off until this
host can send.

To set up sending, add a GitHub token for the repository owner in **Settings**, under **GitHub access**.
In **GitHub apps**, create the app labeled **Sends changes to workflow files** and install it on the
repositories where you want to send changes. Open the change and select **Send to GitHub**. Confirm
with your device key each time you send, then approve at GitHub in the same browser. If no device
key is active, Cairn shows the same options as when you connect a GitHub app. Cairn returns you to
the change and shows whether it was sent.

On a computer without a public address, Cairn registers
`http://localhost:<port>/settings/github-apps/workflow-push/callback` when you create the app.
If the port changes, update the callback URL in the app's GitHub settings, or remove and re-add the
app in Cairn and install it on the repositories again.

## A lane's own copy

A new lane with a ticket works in its own copy of the repository: a Git worktree on a new branch,
made from the latest default branch on GitHub. This happens when the folder you name is in the main
checkout of a GitHub repository and `paths.spawnRoot` is set on that machine. A subfolder stays the
same subfolder. Resuming a conversation makes no copy.

In the browser, give the key in the **ticket (optional)** field of the start form. When a start has no copy and
the machine says why, the form shows that line with an **Open agent** button.

`.env` files and installed dependencies are not in the copy. `cairn lane start` prints the copy's
folder and branch, and the folders of other copies for the same ticket. To start in one of those,
pass it as `--cwd`.

When no copy can be made, for example because the fetch fails, nothing starts and the answer says
why. A failed start removes its copy only while the copy holds no work.

## Spawning and reopening lanes

**Spawn agent** opens the spawn form: machine, kind, folder, model and effort. A Muse agent's row
shows the model and effort Muse itself recorded. For Codex, **effort** offers the levels the chosen model
accepts on the selected machine. **Automatic** offers the levels shared by the eligible machines
that have reported model effort levels. All levels are available until effort levels arrive. Once they
arrive, the field reads `Agent decides` whenever no level is selected. When resuming without a model,
you can leave effort at the session setting or choose any level.

**role** is **Lane** unless you choose **Orchestrator**. An orchestrator has its role from the start
and no parent. The choice is off for a resumed conversation and a one-shot start, and a saved
template keeps it; for Muse it takes a Mac today. An agent whose name ends in `-orch` starts as an
orchestrator even while the form shows Lane.

- **browse** opens the folder picker. Type in its box to keep only the folders in the current one
  whose names start with that text, in capital or small letters. Use the arrow keys and Enter to
  open one. With nothing highlighted, Enter opens the folder with exactly the typed name, or the only
  folder left. Text with a slash or backslash, or starting with a drive such as `C:`, is a path:
  press Enter to go there.
- **Templates** lists saved forms. Select one, then **Confirm and start**, to start a lane from it (a
  Gemini template that names a machine starts on the click),
  or fill the form and use **Save this form as** with **Save template**. When the template name is
  in use, the lane gets the next free one, such as `misc-2`. **Rename** and
  **Delete** change the saved list; **Delete** asks first. `cairn lane templates` lists the same
  templates, and `cairn lane start --template <id>` uses one.
- Above the directory list, the folder picker lists up to five recent folders for the selected machine. Choose a recent folder to fill the working directory and check the path. Typing in the picker hides recent folders.
- **Recently closed** lists closed lanes. Select one to load it into the form and reopen
  it. `cairn lane recent` and `cairn lane reopen <name> --brief <file>` do the same from a terminal. Claude, Codex and Gemini conversations that ran while the host was running can appear after they end.
  The host keeps up to 200 ended agents per machine for 30 days.
- The **resume** list picks a past conversation in the chosen folder instead of
  `New conversation`. The form then reads `Resuming session <id>`, with **Clear**.
- A Muse resume needs the gateway. On Linux and Windows, Cairn cannot tell that a Muse conversation
  is open: Muse says `that session is already open in another window` in the new pane. `cairn lane
  reopen` does not take Muse lanes.
- On Windows, a Gemini conversation does not resume while an agy runs in its folder: the start reads
  `May be open in <agent>.` Cairn sees only its own terminals, so close an agy you started in a window
  of your own before you resume a conversation of that folder.
- When a start fails, **Retry start** tries again and **Edit request** goes back to the form.

**Settings** has a **Stuck starts** section, at `/settings#stuck-starts`, for starts that never
finished. It loads by itself and reloads every 30 seconds. Each row shows the reason when one
is known, such as `Start unconfirmed after 3 minutes`, with **Check pane**, **Release** and
**Cancel**. A row without buttons either reads `Launch slot is still held`, until the slot can be
freed, or is a start that has ended because its terminal closed. An ended start stays listed for a
day and holds nothing. From a terminal, `cairn lane starts list --machine <node>` lists them, marking
ended starts `ended`, and `cairn lane starts clear <attempt-id> --machine <node>` clears one that
has not ended.

After a reboot or a Herdr restart, Cairn starts the Claude, Codex and Gemini agents it has been following
again, in their own panes and with their sessions. On macOS, it also brings back Muse agents with
their conversations and saved permission modes. Use `cairn lane resume --kind muse` to resume into an
existing pane on macOS. On Linux and Windows, open the Muse conversation in a new pane.
On Windows a Gemini agent waits while another agy runs
that Cairn cannot tell apart, such as one you started yourself; it is listed as `another Gemini agent runs here`
and starts once that agy has ended. Cairn cannot read the command line of an agy that runs as
Administrator, so no Gemini agent starts until that one has ended. Do not open an agent's conversation with `/resume` in another agy while
agents are coming back. An install turns Herdr's own agent restore off for this, keeps the
earlier setting and puts it back on uninstall. An upgrade that restarts Herdr waits for each agent and exits
non-zero with the names of those that are not back. Agents started outside Cairn come
back as a shell.

After a Herdr restart, the home page shows, for each machine, the agents that did not come back, each
with its reason, **Dismiss**, and the command that resumes it where there is one. While a machine is
still working, it reads `Restarting agents`. `No answer` means the machine did not answer the last read.
`Not dismissed` beside an agent means its dismissal did not happen. A machine that is not set to resume
agents shows nothing.

After a Herdr restart, `cairn lane not-back` lists the agents on this machine that did not come back,
each with its reason and, where one can be given, the command that resumes it on that machine. Add
`--machine <node>` for another machine or `--all` for every machine.
`cairn lane not-back dismiss <agent id>` drops an entry, or says why it did not and exits 1. An agent
stays listed until it is seen again, its pane is closed or it is dismissed. A machine reads `Off`
until an install with this behaviour has run on it. The director session reads the same list
with the `agents_not_back_read` tool and drops an entry with `agents_not_back_dismiss`.

## Lanes' own copies of the code

A copy is a separate Git worktree that Cairn makes for one lane, on its own `agent/` branch, so the lane
never edits your main checkout. It lies under `paths.spawnRoot` on that machine, in
`cairn-copies/<owner>/<repository>/`.

Cairn checks its own copies hourly after their agents end. It removes a copy only after a merged pull
request accounts for its work and at least an hour has passed since the last agent ended. An open
terminal, a pending start or permission switch, or an agent still waiting to return keeps the copy.
If you reopen a lane whose copy was removed, Cairn tells you it was removed after the merge.

`cairn lane copies` lists the copies on every machine of the fleet, or on one with `--machine <node>`. Each
copy shows its folder, agent, ticket, branch and why it is still there:

- `Its agent runs.`
- `No agent runs there.`, then what would be lost if the copy went away, or that its folder is away.
  Changed, untracked and ignored files count. If an agent started in the copy, Cairn skips ignored
  files in rebuildable folders such as `node_modules`, `dist`, `build` and `coverage` when the commit
  contains no files there. It also skips ignored `.DS_Store` and `Thumbs.db` files in those copies.
  - `It holds another checkout or repository.`
  - `Merged, nothing would be lost.`: a pull request made after the copy was merged into its base
    branch and holds its commits.
  - `It holds commits that exist nowhere else.`: no other branch, tag, remote ref or merged pull
    request holds them.
  - `No merged pull request holds it.`
  - `Merged, but it holds commits that exist nowhere else.`
  - `Merge not read.`: the merge check could not finish, for example when GitHub had more results
    for the branch than Cairn read.
- `Half made: its start did not finish making it.`
- `The copy is gone; its empty folder is left:`, then the folder. Do not start an agent there. When a
  removal was just refused, the line reads `its empty folder is still open in a program:`: close that
  program, and the folder can be deleted.
- `Cannot tell`, when the machine could not read the terminals or a folder, or not in time.

The list may fetch a merged pull request's head into the main checkout to check its commits. Cairn
then removes the temporary ref.

An agent that left while its terminal's shell stays open can still read as running.

`Kept:` shows why Cairn is waiting or why it kept the copy during cleanup.

Where no agent runs, `Push it with:` shows the command that pushes the copy's branch. Run it on that
machine: it pushes from the main checkout, because Cairn refuses your own push inside a copy. It sends
commits only, not uncommitted files.

A machine that reads `Did not answer` was not read and may have copies; the command then exits 1.
`None` means that the machine answered and has none. `The fleet could not be read` means that the host does
not know its machines, so none is listed. The director session reads the same list with the
`lane_copies_read` tool.

## Corpus and agent documents

**Corpus** (`/corpus`) browses the documents in the host's corpus folder. Its **inbox** link opens
`/corpus/inbox`, which lists documents agents have staged, with `N staged · review then promote or
discard`. Open one and choose **Promote** to publish it or **Discard** to drop it. When
**Require my approval before agent docs are published** is on in Settings, new agent documents and
agents' changes to live documents wait here. When it is off, both are live as soon as the agent's
write answers, from any machine. A new topic goes live together with its document. An agent's change is refused if the document changed since the agent
read it, or if it would remove more than half of a longer document without saying so. An older copy
that was already waiting stays in the inbox and can no longer be promoted. The inbox is open only to
an operator signed in through Cloudflare Access.

A link to a document opens its text. One that is still waiting is marked `Waiting for approval`.
If there is nothing to show, the page reads `Not found: <name>` or `Couldn't open <name>`.

## Settings

**Settings** opens with a flat list of categories on the left (**Appearance**, **Display & Chat**,
**Models**, **Providers**, **GitHub & Linear**, **External Apps**, **Machines & Fleet**, and
**Safety & Access**), with a scope badge beside each setting or section (`This browser`,
`Fleet-wide`, `Host`, or `Machine: <name>`) and the version line at the bottom of the list. Its
sections cover:

- **Agent documents**: the switch that holds agent documents in the corpus inbox for your approval, on
  a macOS, Linux or Windows host. If you set up Cairn without a domain, sign in with a local code
  to change the switch. With it off, the section counts any documents still waiting. If Cairn
  can't confirm the setting, documents keep waiting and the section says why.
- **Starts that have to wait**: the switch that refuses new agent starts and resumes into a new pane
  when the ticket still has to wait. It shows who switched it last and when, the condition for turning
  it on, and what it covers. It does not cover `cairn lane resume` on a machine or agents returning
  after a Herdr restart.
- **Theme**: `System`, `Light` or `Dark`.
- **Interface zoom**: `80%` to `150%`, for everything except the terminal.
- **Chat refresh interval**: how often an open chat checks for new items, `500 ms` to `5 s`.
- **Text size**: **Chat text size** and **Terminal text size**, 11 to 20.
- **Providers**: whether each provider runs through its CLI or an API. The Claude and Codex rows also
  list the gateway's accounts and their sign-in state, and link to the balancer's own page, as the
  Usage page does.
- **Models**: which providers take new lanes in order, and each provider's ordered line of model and
  effort rows from cheapest to most capable. Add, remove or reorder rows, mark a row **Only by hand**,
  and pick where helper work, normal tickets, hard tickets, crew leaders and automatic escalation sit.
  Changes save at once with **Undo** for the last change; if settings changed elsewhere, the section
  shows both versions so you can choose **Use mine** or **Keep theirs**.
- **Review models**: the models for a full review, a cheap review, a fast review, an approach check
  and a crucible, plus one Claude model and effort for conventions. Turn a row off, add or remove rows,
  or type a model name. The host checks whether a machine offers it, with exceptions for saved models
  and defaults. Changes save at once with **Undo**, and
  **Reset to defaults** clears back to the models that run by default.
- **GitHub access**: **Add organization** to connect a GitHub organization.
- **Linear access**: **Add workspace** to connect a Linear workspace. On a host with a webhook hostname,
  **Set up** turns on updates from Linear for that workspace, and each workspace shows whether they are
  on. **Set up** needs a Linear admin's key. Removing a workspace deletes its webhook in Linear.
- **GitHub apps**: **Create checks app** or **Create workflow app** opens that app's form. Each app
  shows whether GitHub confirmed it, and removing it leaves the app itself on GitHub.
- **External Apps**: three tabs, **Apps & Keys**, **Corpus Sections** and **Conversations**. Forms
  open on a click (**Add app**, **Grant section**, **Purge conversations**, and a **Mint key** button
  on each app) instead of standing open. The protected prefixes notice stays above the tabs, photo
  limits and how long photos are kept show on apps that take photos, and a minted key shows once.
- **Fleet settings**: model defaults for the fleet, or for one machine under **Scope**.
- **Stuck starts**: [starts that never finished](#spawning-and-reopening-lanes), on each machine, at
  `/settings#stuck-starts`.

The footer reads `Cairn v<version> (<build>)`. Hover it for the full build commit.

## Releases and versions

Every merge to `main` adds a build to the **Builds** prerelease on GitHub
(`.github/workflows/build-archive.yml`). The newest 180 builds, the builds of the newest 30
versioned releases and the 10 newest builds that passed all their tests stay there. A host deploy
installs one of those builds. When the deploy finishes and verifies, it makes the commit's release
the latest GitHub release; if the commit has
no release yet, it first tags the commit with the next patch version and publishes that release.
Then it republishes the Pages site.

Run `cairn --version` on a machine to see its build commit. The **Settings** footer reads
`Cairn v<version> (<short SHA>)` when the host's version can be read. Hover over the label for the
full SHA. Use that SHA to find the matching versioned release, or the file `cairn-<SHA>.tar.gz` in
**Builds**, in the Cairn repository's **Releases** on GitHub.

## Usage and Fleet Health

- **Usage** (`/usage`) links to the own page of each balancer you installed: TeamClaude for Claude,
  codex-lb for Codex and CLIProxyAPI for Gemini and Muse. See accounts and their use there. Each link
  says which machine it opens on: it works only in a browser on that machine. For CLIProxyAPI's key,
  first run `cairn model-gateway open gemini` there. With no shared account set up, the page reads
  **No shared accounts in use**. When a provider's limit reset is announced, or a reset source was
  not read, the page says so and links to [SI Resets](https://si-resets.com/) and
  [WhenAIReset](https://whenaireset.com/).
- `cairn usage` prints one line for each provider and one line for each account. The provider's line
  says how many accounts can take requests out of those that share the work, the lowest and highest
  week used, and either when the first full account has room again or, with none full, when the
  first week resets. While any account is not known, it gives no time for a full one. An account
  **can take requests** when it is working and both its week and its 5 hours are under 100%; one
  with no 5-hour figure is judged by its week. A missing or old reading counts as not known, except
  that a current week at 100% is full. An account that is turned off, refused or needs a sign-in
  does not share the work. A Gemini account or key whose state is not known is counted as such, and
  an old reading says so. Each Google account shows its 5-hour and weekly windows in the same form,
  while Gemini API keys show request counts. Asking Google for a first or due reading can take up
  to 20 seconds, and each account's reading is kept for 30 minutes before it is asked again. The
  last line names the time zone. `cairn usage --json` prints every
  reading as JSON. A director or an orchestrator gets both through the `account_usage_read` tool.
- `cairn usage` and `account_usage_read` show reset news for providers with accounts.
  The director's inbox gets announcements, reset reports and instructions for claiming saved
  resets. The sources are [SI Resets](https://si-resets.com/) and
  [WhenAIReset](https://whenaireset.com/). Set `sidecar.resetPosts.keyPath` to the absolute path
  of a private SocialData key file on the host to read posts once an hour. Usage shows when the
  search is incomplete, unread, unpaid or refused. The director gets a notice when one of those posts mentions a reset. Set `sidecar.resetNews` to `false` in the host config
  to turn off reset news.
- **Fleet Health** (`/fleet/health`) lists the host, each member's feed, the corpus and the
  inference gateway as Live, Unavailable, Stale, Unknown, Unsupported or Disabled, with how old the
  evidence is. A live inference gateway reads **Reachable**, or
  **No accounts** while it lists none for that provider. Then no agent of that
  provider (Claude or Codex) is [started on it](../claude-accounts-in-settings.md#before-the-first-account). A Codex gateway stops a start only when Cairn reads Codex usage from it. A missing or old
  reading stops nothing. An unhealthy service has a **Troubleshoot**
  section with a link to the relevant settings or service page. When the
  inference gateway cannot manage a balancer's keys for some minutes, its row also says **Cannot
  manage keys**, **Key left:** with a removed machine's name, or **No key:** with a machine that has
  no working key; select the line to read why. **Keys not checked** means that the host has not
  checked them.
- The host machine stands under **Host**, any other under **Members**. Each lists its seats. A **Claude Code lane** or **Codex lane** seat
  shows the CLI version, launch policy, auth mode and local sign-in. A review seat
  (**Codex review**, **Sonnet review**, **Conventions review**, **Muse review**) shows the same for
  review runs, with a **Sign in yourself** section that gives the login steps. Old readings carry a
  `Stale` tag.
- Each machine also shows the free space of the disk that holds Cairn's data. **Lanes disk** is a
  second line, shown when lanes work on another disk. **Low** means less than 20 GB or 5 percent
  of the disk is free, whichever is larger. To change this limit, set `freeGigabytes` and `freePercent` under
  `sidecar.lowDisk` in the host's config and restart the host. **Not read** means that the machine is
  offline, sends no reading, or could not read the disk. It never counts as enough space. A virtual
  machine shows its own disk, not the disk of the computer it runs on. The director reads the same
  values with the MCP tool `machines_read`. Without a
  [deploy watchdog](../ARCHITECTURE.md) on another machine, no phone alert is sent for a low disk.
  With one, each low disk sends one alert with the machine's name and its free space. The next alert
  for that disk comes only after its free space rises to 10 percent above the limit. An unread disk
  neither sends an alert nor ends one.


### Device confirmation

Cairn shows what you are confirming before asking for your device key.
This applies to saving provider keys, changing agent document approval,
lifting or taking back stops, switching start stops on or off, connecting
or removing GitHub apps, sending workflow changes to GitHub, and changing or
ending design decisions. Returning from GitHub uses the confirmation you
already gave. Keeping a design decision takes no device check.

Local hosts use a key for their own page. On a host with a web address, its
first key works at that host name 24 hours after registration. Until it
activates, you can continue with your sign-in alone. See
[Operator access](install/operator-access.md#confirm-guarded-changes).
