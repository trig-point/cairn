## ADDED Requirements

### Requirement: The agent page switches between the terminal and a chat view
The agent page SHALL offer a Terminal and Chat switcher in the space the live terminal occupies, showing one view at a time. The terminal SHALL keep its full width when shown, and switching SHALL NOT change the pane's size, its attach or its input lease, so the pane size rule of `pane-attach` is unchanged (design decisions 24 and 28). The switcher SHALL carry the Tool calls toggle for the chat. When the agent's machine does not advertise the transcript read capability, or the read is refused or fails, the Chat side SHALL say why and name the machine, and SHALL NOT show a spinner or an empty conversation; the terminal stays usable either way.

#### Scenario: Swapping views
- **WHEN** the operator opens an agent, switches to Chat and then back to Terminal
- **THEN** each switch is one click, the terminal comes back at full width still attached, and the pane was not resized by either switch

#### Scenario: The machine cannot serve the chat
- **WHEN** the agent's machine lacks the transcript read capability, or its connector refuses the read
- **THEN** the Chat side shows the reason and the machine's name instead of a conversation, and the Terminal side works as before

### Requirement: The chat reads the provider session herdr lists for the pane
The chat SHALL key on the session the feed lists for the agent's pane, which is herdr's `agent_session` value: the Claude Code session id or the Codex thread id. It SHALL NOT key on the Cairn agent ID, because the transcript belongs to the provider session and a new provider session starts a new transcript. The chat header SHALL show that session id and the age of the newest record read, so a view that has stopped moving is visible as stale. When the listed session changes (for example `/clear` in Claude Code), the chat SHALL move to the new session and show a divider naming the change. A Codex agent whose pane lists no thread yet SHALL show "No conversation yet".

#### Scenario: /clear in a Claude pane
- **WHEN** the operator runs `/clear` in a Claude Code pane while its chat is open
- **THEN** the chat moves to the new session id the feed lists, shows a divider naming the change, and the header shows the new session id

#### Scenario: A Codex agent before its first turn
- **WHEN** the operator opens the chat of a Codex agent whose pane lists no thread
- **THEN** the chat shows "No conversation yet", not an error and not a spinner

### Requirement: The chat shows the conversation, and a toggle shows tool calls inline
The chat SHALL show the operator's messages and the agent's replies in session order, newest at the bottom, laid out like a text thread: every user-role message, including the "sent, not yet received" echo, aligned to the right, and every agent reply aligned to the left. Agent replies and tool rows SHALL sit on the agent's side at the chat's full width, the operator's messages SHALL fit their text up to the chat's width less a left gutter, and session events (the start of the session, compaction and rewind dividers, and the hidden-calls marker) SHALL run centred across the full width. The reference design is the pair in `docs/web-v1/designs/chat-view/` (design decision 28(f)); where it shows a single left-aligned column, this alignment rule wins. Every user-role message SHALL show as "you" in V1, whatever sent it. With the Tool calls toggle on, each tool call SHALL show as its own row, collapsed to one line with the tool name and a one-line summary of its input; the operator SHALL be able to expand any row, by pointer or keyboard, to show its output clipped inline, and the expanded row SHALL state how much of the output it shows. With the toggle off, each run of hidden tool calls SHALL leave a one-line marker counting the calls hidden there, so a reply that cites a result never looks invented. Compaction and rewind dividers SHALL show with the toggle in either position. An expanded output SHALL scroll inside its own box, so a long output never pushes the conversation away.

#### Scenario: A command that printed 1 to 1000
- **WHEN** a Codex agent ran a command printing 1 to 1000 and the operator opens its chat with the toggle on
- **THEN** the chat shows the command collapsed to one line, expanding it shows all 1,000 rows of its output, and with the toggle off it shows the agent's reply and a marker counting the hidden call

#### Scenario: Reading the thread
- **WHEN** the chat shows an exchange with a tool call between the operator's prompt and the agent's reply
- **THEN** the prompt sits on the right, the tool row and the reply on the left, and a compaction divider in the same view runs centred across the full width

#### Scenario: An output longer than the inline clip
- **WHEN** a tool call's output is longer than the inline clip
- **THEN** its row shows the clipped part and states how much of the whole it shows, never presenting the clip as the whole output

### Requirement: The full output of a clipped call is read on request
The chat SHALL offer the full output of a clipped tool call, read from the agent's machine in chunks only when the operator asks for it, shown in its own scrolling box. When the machine cannot serve the full output, because it does not advertise the capability or the read fails, the row SHALL say that the full output is unavailable and why, and SHALL keep the clip labelled as partial. This is the one part of the chat view the operator allowed to slip past V1 (design decision 28); the unavailable state is what the operator sees if it does.

#### Scenario: Asking for the rest of an output
- **WHEN** the operator asks for the full output of a clipped call on a machine that serves it
- **THEN** the chat reads the rest in chunks and shows the whole output in its own scrolling box

#### Scenario: The machine cannot serve the full output
- **WHEN** the operator asks for the full output on a machine that does not advertise the capability
- **THEN** the row says the full output is unavailable and why, and the clip stays labelled as partial

### Requirement: Only conversation renders as conversation
The chat SHALL render records from an allowlist and drop everything else. For Claude Code the allowlist is: user records that are not `isMeta` whose content is a string or text, rendered as "you"; assistant `text` blocks, and the `thinking` blocks with text in a record whose `thinkingDisplay` is `updates` (where Claude Code stores the notes it prints between tool calls, and leaves the model's own thinking empty), merged by message id; `tool_use` blocks joined to their `tool_result` by `tool_use_id`, rendered as tool rows; and the compaction boundary, rendered as a divider. For Codex it is: `userMessage` items as "you", `agentMessage` items as the agent, `commandExecution`, `fileChange`, `mcpToolCall` and the other tool item kinds as tool rows, and `contextCompaction` as a divider. The following SHALL NOT render as conversation: `isMeta` records, attachments, hook output, the compaction summary, slash command and local-command-stdout records, interrupt markers, `isSidechain` records, Codex `reasoning` items, and the "Cairn agent session." developer line that task 9.13 puts into web-spawned Codex threads. A Claude Code `queued_command` attachment whose origin is human is a prompt the operator typed while the agent worked, which Claude Code records only as that attachment: it SHALL render as "you" and SHALL NOT count as a fork child for the rewind divider, and every other attachment stays dropped. A record kind outside the allowlist SHALL be dropped and counted in a connector diagnostic, never rendered. Each dropped kind SHALL be proven by a fixture taken from a real session, and the Cairn agent session line by a fixture on both vendors.

#### Scenario: Bookkeeping records in a Claude session
- **WHEN** a Claude Code session holds hook output, system reminders, attachments, a compaction summary, slash command records and an interrupt marker
- **THEN** none of them renders as a message, and the compaction shows only as a divider

#### Scenario: A note the agent writes between tool calls
- **WHEN** a Claude Code agent under the `updates` thinking display prints a note and then runs a tool in the same turn
- **THEN** the note renders as the agent's text before the tool call, with the toggle in either position, and the empty thinking blocks around it do not render

#### Scenario: A prompt typed while Claude Code is working
- **WHEN** the operator sends a prompt to a busy Claude Code agent, which records it only as a `queued_command` attachment of human origin
- **THEN** the prompt renders once as "you" in its place in the thread, it never places a rewind divider, and a `queued_command` of any other origin does not render

#### Scenario: The Cairn agent session line
- **WHEN** the chat reads a web-spawned Codex thread carrying the "Cairn agent session." developer line
- **THEN** the line does not render, and the first message shown is the operator's first prompt

#### Scenario: A record kind the reader does not know
- **WHEN** a vendor adds a record kind the allowlist does not name
- **THEN** the record is not rendered and the connector's diagnostic counts it by kind

### Requirement: Claude Code sessions are read by Cairn's own reader, back to the session start
The connector SHALL read a Claude Code session from its JSONL transcript directly, not through the Agent SDK's `getSessionMessages`, which returns only the chain after the last compaction (325 of 3,824 messages in a 52.9 MB session, measured 2026-09-29) and parses the whole file again on every call (1.1 s and 1.4 GB of memory at 309 MB). The reader SHALL locate `<claude home>/projects/*/<sessionId>.jsonl` with the Claude home resolved through the config module and the session id checked against the provider's id shape before any glob, so it cannot carry a path or glob character. It SHALL read backwards in blocks that grow until they hold a whole line (the longest measured line is 1.3 MB), follow new records by byte offset with a cursor that carries the file's identity, detect a truncated or replaced file and page again rather than mix two files, and hold an unterminated last line until it is terminated. A tool result stored under the session's `tool-results` directory SHALL be read only after its real path is confirmed to lie inside that directory. Subagent transcripts are out of V1; the parent's call and its result still show.

#### Scenario: A session across several compactions
- **WHEN** the operator scrolls to the top of a Claude Code session that compacted several times
- **THEN** the chat reaches the session's first message, with a divider at each compaction

#### Scenario: A half-written last line
- **WHEN** the reader meets a last line that Claude Code has not finished writing
- **THEN** no broken message renders, and the record appears on a later poll once its line is complete

#### Scenario: The file is replaced under the cursor
- **WHEN** the session file becomes shorter than the cursor's offset or its identity changes
- **THEN** the reader reports the change, and the chat pages the file again instead of appending records from a different file

#### Scenario: A tool result path that escapes the session directory
- **WHEN** a tool result names a stored output whose real path lies outside the session's `tool-results` directory
- **THEN** the reader refuses to read it, and the tool row says its output is unavailable

### Requirement: Claude Code rewinds show as a divider, and nothing is hidden
The reader SHALL keep file order, drop `isSidechain` records, and place a "rewound here" divider before each user-text record whose parent already has an earlier user-text child, so the abandoned branch stays visible above the divider. The messages of the abandoned branch SHALL be marked as abandoned and rendered muted. Reading a session in pages SHALL produce the same items, dividers and marks as reading it in one pass. Branch navigation is deferred past V1.

#### Scenario: A rewound session
- **WHEN** the operator rewound a Claude Code session and prompted again from an earlier point
- **THEN** the chat shows the abandoned messages muted, then a "rewound here" divider, then the new branch, and hides nothing

#### Scenario: A rewind that spans a page boundary
- **WHEN** the abandoned branch starts on an older page than the fork that abandons it
- **THEN** the divider and the abandoned marks are the same as in a one-pass read of the file

### Requirement: Codex sessions are read through the Codex app server
The connector SHALL read a Codex thread through `codex app-server` `thread/items/list` over stdio, not by parsing rollout files, whose format changed within the 0.15x releases. It SHALL NOT call `thread/read` with turns included (71 s on a 608 MB rollout). Chat reads SHALL use one app-server child per connector, which SHALL start on the first read that needs it and stop when idle. A thread create or archive SHALL run its own short-lived app-server child that has exited before the pane resumes the thread, because a Codex app server keeps a created thread's writer until it exits (measured on 0.159.0; `thread/unsubscribe` does not release it). Every app-server child SHALL take its executable path from the config module (the npm `codex.cmd` shim does not start without a shell on Windows), and run under the same `CODEX_HOME` as the machine's panes, with a version and capability probe at start, supervision with restart and backoff, a working directory outside the connector's install tree, and a recorded check of which files it touches. Following a live thread SHALL poll the newest page in descending order and update items by item id, because the forward cursor is null at the newest item (measured). The app server's "not supported yet" answer SHALL read as an empty conversation only while the feed lists no thread for the pane; while a thread is listed it SHALL be a typed unsupported-version failure shown in the chat.

#### Scenario: A thread that is still being written
- **WHEN** a Codex agent finishes a command while its chat is open
- **THEN** the next poll shows the command item, and an item already shown is updated in place rather than shown twice

#### Scenario: The app server answers "not supported yet" for a listed thread
- **WHEN** the feed lists a thread for the pane and the app server answers "not supported yet"
- **THEN** the chat shows a typed unsupported-version failure naming the machine, never an empty conversation

#### Scenario: The app server cannot start
- **WHEN** the configured Codex executable is missing or fails its version probe
- **THEN** the Codex read is refused with a typed reason the chat shows, and the connector keeps serving everything else

### Requirement: The chat updates by polling a cursor
While the Chat side is shown, the web chat SHALL ask the agent's machine for the items after its cursor at the refresh interval set on the settings page (500 ms, 1 s, 2 s or 5 s; 1 s by default, per the `web-settings` capability), and the same request SHALL serve older pages (items before a cursor) and reconnect (resuming from the last cursor). No server push is used in V1; push is a post-V1 upgrade. Every reply SHALL carry the new items or an explicit empty result. Switching to the Terminal side or leaving the agent page SHALL stop polling at that interval. An orchestrator's chat (an agent the fleet rail labels an orchestrator) SHALL be read when the app opens and SHALL keep refreshing about every 30 s while it is not shown, paused while the page is hidden; other chats SHALL stop refreshing when the operator leaves them. Returning to a chat within five minutes of leaving it SHALL show the messages already read with no loading state and ask only for the items after them; an orchestrator's chat is kept this way for as long as its machine's feed is live. A failed refresh SHALL keep the messages shown; a refusal that says the machine cannot read the conversation SHALL show the failure with Try again and Open Terminal. At the default interval a record written to the session SHALL show in the chat within about two seconds. The sidecar SHALL refuse, with a typed too-soon code and before anything is sent to the connector, a transcript read for a session from a browser connection that read the same session less than 500 ms earlier, so the floor holds whatever the page asks; a paging read the operator triggered by scrolling is not exempt, and the web waits out the floor rather than showing the refusal.

#### Scenario: A reply follows a prompt
- **WHEN** the operator sends a prompt to a Mac Claude Code pane through the web and the agent replies
- **THEN** the reply shows in the open chat within about two seconds of being written, with no refresh

#### Scenario: The operator changes the refresh interval
- **WHEN** the operator sets the chat refresh interval to 5 s on the settings page and returns to an open chat
- **THEN** the chat asks for new items every 5 s, and the setting is still 5 s after the page reloads in the same browser

#### Scenario: A browser asks faster than the floor
- **WHEN** a browser connection sends two transcript reads for the same session 200 ms apart
- **THEN** the sidecar refuses the second with the too-soon code before anything reaches the connector, and the chat shows no error

#### Scenario: Reconnecting
- **WHEN** the page loses its connection to the sidecar and reconnects while the chat is open
- **THEN** the chat resumes from its last cursor, with no item lost and none shown twice

#### Scenario: An orchestrator's chat stays current while the operator is elsewhere
- **WHEN** the app is open on another agent's page and an orchestrator's agent writes a reply
- **THEN** the orchestrator's chat reads it within about 30 s, and opening that chat shows the reply with no loading state

#### Scenario: Returning to an agent's chat
- **WHEN** the operator opens an agent's chat, opens another agent, and comes back within five minutes
- **THEN** the chat shows the messages it had already read with no loading state and asks only for the items after them

### Requirement: Scrolling keeps the reader's place
Loading older messages SHALL keep the message the reader was looking at in place. When new messages arrive while the reader is not at the bottom, the chat SHALL offer "Jump to latest" and SHALL NOT move the reader; while the reader is at the bottom, the chat follows new messages. The top of the conversation SHALL say that the session starts there. The chat SHALL load no older page once it holds 1,000 items, and its top SHALL then say that only the latest 1,000 messages are shown and older history is not loaded, because every loaded item stays on the page and paging far back froze the tab. A session of tens of megabytes SHALL open without freezing the page.

#### Scenario: Reading history while the agent works
- **WHEN** the operator has scrolled up and the agent writes new messages
- **THEN** the view does not move, and "Jump to latest" appears

#### Scenario: A large session
- **WHEN** the operator opens the chat of a Claude Code session of tens of megabytes and scrolls up
- **THEN** the newest page shows without freezing the page, older pages load on scroll with the position held, and the top says the session starts there when the session has fewer than 1,000 items; otherwise paging stops at 1,000 items and the top says older history is not loaded

### Requirement: Live status sits in a pinned footer
A footer slot below the messages, which never scrolls with them, SHALL show the agent's live status from the feed. While the feed reports the agent working and no newer item has arrived, it SHALL show "Working" with a link to the terminal, because neither vendor writes a tool's output until the tool finishes (measured on both). While the feed reports the agent blocked or asking a question, it SHALL say the agent is waiting on the terminal, with one click to switch to it. When the feed reports the input state as unknown (the `remote-agent-control` requirement on inferred states), it SHALL say so, and SHALL NOT show Working or waiting. The Working row SHALL clear when the tool call or the next reply arrives. Nothing in the footer sends input to the agent.

#### Scenario: A permission prompt
- **WHEN** the agent stops at a permission prompt while its chat is open
- **THEN** the footer says it is waiting on the terminal; one click shows the terminal and one click brings back the chat

#### Scenario: A long command
- **WHEN** the agent runs a command that takes twenty seconds
- **THEN** the footer shows Working with a link to the terminal until the command finishes, and then the tool call (toggle on) or the next reply (toggle off) takes its place

### Requirement: A sent prompt shows at once and is replaced by its record
A prompt sent from the agent page's composer SHALL show at once in the chat as "sent, not yet received", in the plain treatment rather than the caution family, because a one-second delay is not a problem. When a poll returns the recorded user message for it, the recorded message SHALL replace the echo in place and SHALL NOT be shown twice. The page SHALL give each prompt a random delivery id, which the host claims before it saves or types anything and which the agent's record keeps. The id alone SHALL decide the receipt: a send is received when the host's page for its own machine and session names its id, whether or not its chat is open, and one record can receive several sends. The text SHALL NOT be compared. A received send stays received, and a refused one stays refused. After ten minutes without a receipt the echo SHALL go and the send SHALL read "Receipt not confirmed", which a later record still settles. SEEN IN PANE on the recent-sends line SHALL NOT clear "sent, not yet received", because text seen in the pane is not the session's record of it.

#### Scenario: A prompt reaches the session
- **WHEN** the operator sends a prompt from the composer while the chat is open
- **THEN** it shows at once as "sent, not yet received", and is replaced in place by the recorded message when the session records it

#### Scenario: A repeated poll reply
- **WHEN** two poll replies both carry the recorded message
- **THEN** the message shows once, where the echo was

#### Scenario: Two prompts in one record
- **WHEN** the agent records two sent prompts as one message
- **THEN** both echoes go, because the record holds both ids

#### Scenario: The same id sent again
- **WHEN** a prompt arrives at the host with an id that an earlier delivery holds
- **THEN** nothing is typed, the first delivery and its pictures stay, and the send is reported unconfirmed, never refused

### Requirement: Transcript reads cross the connector inside a frame budget, for sessions the feed lists
A transcript read SHALL travel to the agent's machine over its connector as request and reply uplink actions: `transcript.read`, a page of items before or after a cursor, and `transcript.item.read`, a chunk of one item's full output. Neither needs a lease, because observation is outside the lease. Each transcript reply frame SHALL be at most 128 KiB, and each item's inline text SHALL be clipped at the inline limit resolved through the config module (between 16 and 64 KiB), because action replies share the connector's single control connection with every other action reply and the feed, and one Codex item measured 1,033,893 characters. A transcript reply SHALL be written only after the previous transcript reply on the same session has drained from that control connection, judged by the control socket's buffered bytes rather than by the terminal's per-observation queue, which transcript replies do not use. Each item SHALL carry a revision that grows whenever the item changes (a tool call gaining its result, assistant text gaining a block, a message gaining its abandoned mark), and the web SHALL keep, for each item id, the highest revision it has seen, so a duplicated or late page never restores older content over newer. The sidecar SHALL refuse a transcript read, before anything is sent to the connector, for a session its feed does not list on that machine, except a pane's last-known session during the configured grace period after the pane's agent departs. Cursors SHALL be opaque to the browser, and refusals SHALL carry a typed code and never a path.

#### Scenario: A session the feed does not list
- **WHEN** a browser asks to read a session id the feed does not list on the named machine
- **THEN** the sidecar refuses the read with a typed code, and nothing is sent to the connector

#### Scenario: A lane that has just ended
- **WHEN** the operator opens the chat of a lane whose agent departed within the grace period
- **THEN** the read is served for the pane's last-known session, and once the grace period has passed it is refused

#### Scenario: A late page after a newer one
- **WHEN** a poll reply showing a tool call without its result arrives after a reply showing the same call with its result
- **THEN** the chat keeps the call with its result, because the later-arriving reply carries a lower revision for that item

#### Scenario: One very large item
- **WHEN** a page contains an item whose text is larger than the inline limit
- **THEN** the item arrives clipped with its full size stated, and no reply frame exceeds 128 KiB

### Requirement: Keys in a transcript are masked before the text is cut
The connector SHALL replace every key it recognizes with `‹redacted›` in each text that `transcript.read` and `transcript.item.read` return: prompts, replies, progress notes, tool names, input summaries, and tool outputs with their chunks. What a person typed is masked too. The whole text is masked before its first cut, and a page's texts and an output's bytes have a type that only the mask and the cuts after it make, so a reader that skips the mask does not compile. Item IDs, paths, digests and cursors come from the raw record. Sender offsets, shown sizes, total sizes and chunk offsets count the masked text.

A key is recognized in one of these ways:

- It has a shape in the shared list (`packages/corpus-core/src/secret-scan.ts`), other than its last entry, the assignment to a field with a telling name. An OpenAI key needs a known segment after its prefix (project, service account or admin) or one unbroken run, so a hyphenated package name with the same prefix stays.
- It is a private key: a BEGIN marker with 40 or more base64 characters after it, on the same line or on the next lines, after at most ten metadata lines and one blank line. The key is masked up to its END marker and never past another BEGIN marker. Without an END marker, the header and the key's own lines are masked, together with the file name and line number that a search or read tool writes before each line. A block with both markers and only base64 lines between them is masked when it holds at least 40 characters in all, however short its lines are. Other markers with no key after the BEGIN marker, as in code that handles keys, are left unchanged.
- It is this machine's gateway key, by value and by the shape Cairn generates, or the connector's own credential, by value and in the base64url form it travels in. The gateway key file is read once per action, and a value read earlier stays masked.

When the gateway key file is missing, unsafe or unreadable, the chat SHALL still be served, with one log line that names the reason and no value. A new key does not rebuild a session's index. A stored output is read and masked whole for each chunk; if its masked size changes between two chunks, the chat stops and says that the output changed size.

A key directly after a terminal color code or a written line break is recognized too.

Nothing is guessed from a field's name or from how random a value looks. These stay visible: secrets with no known shape, such as passwords; terminal screens; an ask's output; the transcript files themselves; conversation titles; a key with a hard line break or a color code inside it; a key split over two text blocks of one reply; and the rest of a private key whose BEGIN line is not in the text. Codex 0.177.3 does not list an agent message that is still being written, so half a key cannot show that way.

#### Scenario: A key where a text is cut
- **WHEN** a key lies across the end of an input summary, of the inline clip or of an output chunk, in a Claude Code, Codex or Gemini session
- **THEN** no reply holds any part of the key, and the output's chunks join to the masked whole

#### Scenario: The gateway key file cannot be read
- **WHEN** the operator opens a chat while the machine's gateway key file is missing
- **THEN** the chat shows with every key of a known shape masked, and the connector's log says once that no gateway key could be masked by value

### Requirement: The chat view is accepted on both vendors on both machines
The chat view SHALL be accepted only after a live run on the deployed plane in each of four cells, Claude Code and Codex on the Mac and on host-a, of these cases: (1) a command printing 1 to 1000 shows in full with the toggle on and as the reply with it off, back to the session start; (2) a prompt sent through the web shows at once as "sent, not yet received", then as the operator's message, and the reply follows within about two seconds of being written; (3) a permission prompt shows the waiting footer, with one click to the terminal and one back; (4) a session of tens of megabytes opens without freezing and pages older messages with the position held up to the 1,000-item cap, and a half-written last line never renders broken; (5) the Cairn agent session line, hook output, Claude system text, slash command records and compaction summaries do not render as conversation; (6) `/clear` in a Claude pane moves the chat to the new session with a divider; (7) a rewound Claude session shows the divider at the fork; (8) the thread reads like a text message, the operator's messages on the right and the agent's replies and tool rows on the left; (9) changing the refresh interval on the settings page changes how often the open chat asks, and the choice survives a reload. A case that cannot apply to a cell (for example `/clear` in a Codex pane) SHALL be recorded as not applicable with the reason, never as passed.

#### Scenario: The 1 to 1000 case on host-a
- **WHEN** a headless Codex agent on host-a runs a command printing 1 to 1000 and the operator opens its chat from the deployed plane
- **THEN** with the toggle on the chat shows the command and all 1,000 rows, and with it off the reply, back to the session start

#### Scenario: A case that does not apply
- **WHEN** a case names a behaviour one vendor does not have
- **THEN** the acceptance record marks that cell not applicable with the reason, and does not count it as a pass
