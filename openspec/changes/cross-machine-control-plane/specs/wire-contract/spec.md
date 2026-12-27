## ADDED Requirements

### Requirement: Single-source wire contract
Every daemon/web wire message SHALL be defined once in the `@cairn/contract` source-of-truth table, from which Zod validators and TypeScript wire types are generated. Hand-written duplicates of a wire shape are forbidden, and CI MUST fail when generated artifacts are stale relative to the table.

#### Scenario: Contract drift
- **WHEN** the source table changes but generated validators or types are not regenerated
- **THEN** the drift check fails CI

### Requirement: Browser-safe public contract root
The public `@cairn/contract` root SHALL expose only browser-safe values and types. Node-only configuration exports, including `configSchema`, `SecretValue`, and `CairnConfig`, MUST be available through `@cairn/contract/config` and MUST NOT be reachable from the root source graph. The freshly built root MUST load in Chromium through normal package exports without an alias, TypeScript path remapping, or ambient Node shim.

The dependency-cruiser rule is the source-graph fence: it rejects every destination reachable from `packages/contract/src/index.ts` that retains a `node:` specifier or whose bare name is in the runtime Node builtin catalog, with `(/|$)` covering subpaths, including a lazy `Buffer` import from `node:buffer` inside an exported function. The Chromium smoke of the freshly built public root is the browser-runtime proof: it evaluates the module namespace and catches evaluated browser-incompatible global use such as `Buffer`.

#### Scenario: Source graph reaches a Node builtin
- **WHEN** dependency-cruiser analyzes a source module reachable from `packages/contract/src/index.ts` and that module imports a Node builtin from the complete catalog
- **THEN** the `no-contract-root-node-imports` rule fails; this is a source-graph proof because the base cruise excludes `dist` and does not follow `node_modules`

#### Scenario: Chromium evaluates the built public root
- **WHEN** the Chromium smoke imports the freshly built `@cairn/contract` root through normal package exports and evaluates its complete module namespace
- **THEN** `wireMessageTable`, `isLoopbackBind`, `PROTOCOL_VERSION_MIN`, `PROTOCOL_VERSION_MAX`, and a generated parser are defined and behave correctly, `configSchema` is absent, and evaluated browser-incompatible global use such as `Buffer` fails the smoke

A global `Buffer` reference with no import, used only inside a function the smoke never calls, is outside both checks; this is an evidence limitation, not permission for a public-root export to be unsafe.

### Requirement: Runtime validation at both boundaries
The sidecar SHALL validate every inbound message against the generated Zod schema before acting, and the web client SHALL validate every inbound message before rendering; a malformed message MUST produce a typed rejection, never silent coercion or a default.

#### Scenario: Malformed inbound message
- **WHEN** the sidecar receives a message that fails schema validation
- **THEN** it rejects with a typed validation error naming the failing field, and no partial action is taken

### Requirement: Property and mutation obligations from the first commit
The lease, the replay fences, and the movement importer SHALL carry fast-check property tests and be included in the Stryker mutation configuration in the same PR that introduces each of them, not as later hardening.

#### Scenario: Guard introduced without its properties
- **WHEN** a PR adds the lease, a fence, or the importer without fast-check properties and Stryker coverage
- **THEN** review blocks the PR against this requirement

### Requirement: Fleet-unique identity on the wire
A managed automatic spawn is the exception to the browser target requirement below. It SHALL carry placement mode and a stable start ID. The sidecar SHALL select, authorize and attach the target node identity before dispatch.

Browser-originated commands SHALL carry a `node_id` naming the target machine for routing and authorization; on the daemon leg, node identity is implicit in the authenticated connection and MUST NOT be trusted from message content. Pane dispatch SHALL key on identity that is unique fleet-wide: `paneId` alone MUST NOT be treated as fleet-unique, because workspace ids are per-daemon allocations and two hosts can mint identical pane ids. Every message that names a pane SHALL carry the same session scope as its counterpart in the exchange; `pane.detach` and `pane.detached` SHALL carry the `sessionId` that `pane.attach` carries.

#### Scenario: Colliding pane ids across machines
- **WHEN** panes on two fleet machines carry identical `paneId` values and a client is attached to one of them
- **THEN** attach, output, snapshot, and input are delivered against fleet-unique identity, and no frame or keystroke reaches the same-named pane on the other machine

#### Scenario: Node identity spoofed on the daemon leg
- **WHEN** a message arriving over a machine's established connection claims a different `node_id` in its payload
- **THEN** the sidecar attributes the message to the connection's authenticated machine, not the claimed one

### Requirement: Protocol version and capability negotiation
The daemon leg and the browser leg SHALL each open with a hello exchange negotiating a protocol version range and a set of capability tokens, so peers upgraded on different days meet at the highest mutually supported version. A receiver MUST ignore unknown fields within known message types and MUST reject unknown message types loudly. A connection with no overlapping version range MUST be refused with an explicit version-mismatch error naming both ranges.

`display_agent` and `state_labels` on known `pane.agent_status_changed` events SHALL be ignored as extra fields, including malformed values. Validation of the required `pane_id`, `workspace_id`, and `agent_status` fields SHALL continue to reject malformed events. Other optional fields retain their validation.

#### Scenario: Old node, new server
- **WHEN** a fleet machine speaking protocol versions 1..2 connects to a sidecar speaking 2..4
- **THEN** the connection proceeds at version 2 and neither peer emits messages the other cannot parse

#### Scenario: No version overlap
- **WHEN** a peer's offered range shares no version with the sidecar's
- **THEN** the connection is refused with a typed version-mismatch error naming both ranges, never silently dropped or half-working

### Requirement: Typed control-leg action and fence frames
The control leg SHALL use the `@cairn/contract/fleet` frame types below for remote actions and
authority transitions. Every action request carries the target node, a non-negative `budgetMs`, the
authorizing non-negative `fence`, and the non-negative `daemonGeneration` whose feed evidence was
used. The parser SHALL reject missing or invalid required fields and SHALL ignore unknown fields in
known frames, except that refusal reasons are closed redacted objects containing only `code`, with one
named exception to paths never crossing in a refusal: a refused `agent.start` with `session-not-found`
MAY carry `lastFolder`, the folder the conversation is recorded in, of 1 to 1,024 characters and no
control characters.

#### Scenario: Malformed action frame is refused with a field-only diagnostic
- **WHEN** a control-leg frame of a known type is missing a required field, carries a wrong-typed field, or names an action outside the closed set
- **THEN** the parser rejects it with a typed error naming only the failing field, never echoing the untrusted value, and a known frame carrying an unknown extra field still parses

| Direction | Frame type | Required fields | Payload or result |
| --- | --- | --- | --- |
| Connector to sidecar | `connector.hello` | `protocolVersion`, `forkCommit`, `daemonProtocolVersion` | Optional `capabilities`, a list from the closed action set; optional `build`, the release the connector runs; optional `os`, `darwin`, `linux` or `win32` |
| Sidecar to connector | `connector.hello.ack` | `protocolVersion`, `nodeId`, `fence` | The non-executing stub value is `0`; a new leg is initialised with the machine's current fence, which may be nonzero after an authority transition |
| Sidecar to connector | `connector.action.request` | `requestId`, `nodeId`, `budgetMs`, `fence`, `daemonGeneration`, `action`, `payload` | `workspace.create` uses `workingDirectory` and `label`; `agent.start` uses `paneId`, `name`, `kind`, and `args`; `pane.occupancy`, `pane.readiness`, and `pane.close` use `paneId`; `pane.input` uses `paneId` and `text`; `pane.keys` uses `paneId` and `keys`; `directory.list` uses `relativePath`; `cancel` uses `targetRequestId`; `pane.read` uses `paneId`, an explicit `source` of `visible` or `recent`, and a positive `lines` count capped at 200 and returns `text`. The remote answer port uses it to read pane text. |
| Connector to sidecar | `connector.action.reply` | `requestId`, `action`, `outcome` | `ok` carries the action result; `refused` and `unsupported` carry a redacted `reason.code`, and the one path a refusal may carry is `reason.lastFolder` on a refused `agent.start` with `session-not-found`; `unknown` carries neither |
| Sidecar to connector | `connector.fence` | `nodeId`, `fence` | Raises the machine authority fence |
| Connector to sidecar | `connector.fence.ack` | `fence`, `legId`, `daemonGeneration` | Acknowledges the highest drained fence on the named leg |

The closed action set is `workspace.create`, `agent.start`, `pane.occupancy`, `pane.readiness`,
`pane.input`, `pane.keys`, `pane.close`, `directory.list`, `cancel`, and `pane.read`. A missing or empty hello
capability list means that the connector supports no remote action. Refusal reasons use only the
typed codes `invalid-payload`, `budget-expired`, `budget-too-large`, `stale-fence`,
`stale-daemon-generation`, `stale-leg`, `not-authorized`, `not-connected`, `not-found`, `busy`,
`cancelled`, `daemon-refused`, `transport-failed`, `path-outside-root`, `no-root-configured`,
`unsupported-action`, and `internal`; paths, messages, stacks, and other sensitive details never
cross in a refusal. The one exception is `reason.lastFolder` on a refused `agent.start` with
`session-not-found`, as the table above says.

Each `agent.feed.status` server message may carry an optional `actionCapabilities` array from this
same closed action set. The sidecar emits it for the machine identified by `nodeId` after accepting
the connector hello; absence or an empty array means that no remote action is supported. Consumer
wiring remains in the connector and web action tasks. The status carries `terminals: true` for a
machine whose terminals can be listed. When the operator's sign-in ends, a subscribed terminal list
gets one `unauthorized` error and no more lists.

The status MAY carry `updateCommand`: the text that brings the machine named by `nodeId` to the host's
own Cairn build, written for that machine's shell. The host alone builds it, and only for the
operator's connections; a lane's status never has it. It is present only when the machine is behind the
host, or has the host's build in its report while its last update failed and no hello has named that build,
the machine is not the host, its reported system is `darwin` or
`win32`, and the host's release names its own build and download address. The rule is the same for a live, a
refused and an offline machine. A refused machine is behind when its connector's protocol version is
lower than the host's. A machine whose order is unknown is never behind: an offline machine that has not
connected since the host started gets no command, after a failed update either. A newer machine never gets one.
When a run changes whether the last update failed, the host sends the status again. Absence means there is nothing to run, and no reason is sent.

A connector on a Mac that runs as a system service, whose service file still holds the whole job and names no start program
with its folder, sends `updateNeedsPassword: true` in its hello. It reads that file once at start, and says true if it cannot
read it. The host keeps the value with the machine's build. The command for such a Mac starts with `sudo -v &&`, because the installer only runs `sudo -n`. Beside
`updateCommand` the status MAY carry `updateBlocked`, why the machine has no Update now: `updating` (its run is going, or waits
for a report), `no-terminal` (it cannot run a command in a terminal now) or `mac-password`. The host makes the same checks at the
click, and it sends the status again when the answer changes. The status also carries `updateBuild`, the build the command
installs. `machine.update.run` names it as `build`; if the host offers another build by then, nothing starts. Like `updateCommand`, only the operator's connections get it.

Sensitive keys `message`, `path`, `stack`, `absolutePath`, `workingDirectory`, and `cwd` are a
deliberate exception to the known-frame unknown-field rule: a refusal reply is rejected when any of
them appears at the reply root or inside `reason`, so sensitive details never cross the refusal
redaction boundary.

`CONNECTOR_PROTOCOL_VERSION` started at `2`. Version 2 adds the required hello-ack fence and the action and
fence frames, so a version 1 peer cannot receive them. Until a peer has negotiated version 2, the
connection MUST be refused with an explicit version mismatch rather than sending a mixed set of
frames. A future range negotiation may select version 1 only when neither peer sends version 2
frames.

Version 8 adds the kill report's two read actions, `pane.processes` and `process.status` (task
9.19). A mixed pair is refused in both directions, with a different close reason in each: a version
8 sidecar parses a version 7 hello and closes the leg with "connector protocol version 7 is not 8",
while a version 7 sidecar cannot parse a version 8 hello that advertises the new action names and
closes the leg with "malformed connector frame". The browser protocol that carries
`agent.kill.report` and the ack's `reportDueMs` is 17, assigned in merge order after 16.

The chat view adds two read actions to the closed set, `transcript.read` and `transcript.item.read`
(design decision 28, task 13.1). `transcript.read` uses `sessionId`, `vendor` (`claude` or `codex`),
an optional opaque `cursor`, a `direction` of `before` or `after`, and a positive `limit`, and returns
`items` and a `cursor`; `transcript.item.read` uses `sessionId`, `vendor`, `itemId` and a chunk
`offset`, and returns one chunk of that item's full output and whether it is the last. Neither carries
a lease, and neither reply frame exceeds 128 KiB. Version 11 adds them (design decision 28(e),
orchestrator ruling 2026-09-29). As with version 8, a mixed pair is refused in both directions: a
version 11 sidecar closes a version 10 connector's leg with "connector protocol version 10 is not
11", and a version 10 sidecar cannot parse a version 11 hello that advertises the transcript names
and closes the leg with "malformed connector frame".

A plain terminal is a Herdr pane with no agent in it. `terminal.open` uses `id` and
`workingDirectory`, creates a workspace labelled `cairn-terminal-<id>` and returns `workspaceId`,
`paneId` and `terminalId`. The GitHub relay check and the bulk-move hold do not apply to it, and it
sets no Cairn environment; on Windows it sets `GH_CONFIG_DIR` when the pane would otherwise miss the
user's `gh` login. `terminal.list` is read-only: it takes `panes`, a list of recorded `paneId` and
`terminalId` pairs, and returns the panes of marked workspaces and each recorded pane as `live`,
`replaced` or `gone`.

`terminal.close` takes the terminal's `id`, `paneId` and `expectedTerminalId`, and ends the whole
workspace that holds the pane. The connector reads that workspace from the pane, never from the
message. It refuses with `not-found` and closes nothing when the pane holds another terminal, the
terminal moved to another pane, the pane's workspace is not marked `cairn-terminal-<id>`, or the pane
is gone while that marked workspace still has panes. When neither the terminal nor its marked
workspace is left, it succeeds with `alreadyGone: true`. Closing drops the typing check of every pane
it ended. A connector offers it with `terminalClose: true` in its hello, which `terminals` does not imply.

Cairn never opens or relays a plain
shell for a lane.
`terminal.run` types one approved command into a plain terminal. It takes `paneId`, `expectedTerminalId`, `folder`, `command` and `nonce` (8 to 64
letters or digits). `command` is at most 4000 characters, and neither it nor `folder` may hold a
control character or line separator: typed, one acts as a key press. The connector waits, inside the
action's deadline, until the shell is alone in the foreground (on Windows it also has no child
process), and refuses with `busy` if it never is. It checks the pane's terminal right before the
write. It sends again only when Herdr answers that the terminal is in canonical mode, which typed
nothing. A refusal means the line was not sent; `unknown` means it may have been. A shell with no
line answers `{ sent: false, shell }` and nothing is typed. Only zsh and Windows PowerShell have one.

zsh, with `<folder>` and `<command>` single-quoted:

```
builtin printf '\n%s:start:\n' '<nonce>'; ( builtin setopt noerrexit noerrreturn; ( builtin cd -- <folder> || builtin exit 1; eval -- <command> ); builtin printf '\n%s:done:%s:\n' '<nonce>' "$?" )
```

Windows PowerShell 5.1:

```
$global:LASTEXITCODE=0; $cairnOk=$null; "`n<nonce>"+":start:"; try { Microsoft.PowerShell.Management\Set-Location -LiteralPath <folder> -ErrorAction Stop; . ([scriptblock]::Create(<command> + "`n`n" + '$cairnOk=$?')); $cairnCode=if($LASTEXITCODE){$LASTEXITCODE}elseif($cairnOk){0}else{1} } catch { "$_"; $cairnCode=1 }; "`n<nonce>"+":done:"+$cairnCode+":"
```

The start marker comes before the folder step, so a folder that cannot be entered is the output, with
code 1, and the command never ran. Each marker is built from two parts, so the echoed line holds
neither.

`terminal.run.read` takes `paneId`, `expectedTerminalId` and `nonce`, changes nothing and passes the
machine fence like the other reads. It reads up to 1000 rows of Herdr's unwrapped text, fewer when
the reply is too large, and answers `{ ended: false }`, `{ ended: false, startSeen: true }` or
`{ ended: true, exitCode, output }`. `startSeen` says that this read shows the start marker. Without it
the command may still have started, because the marker can scroll out of the read. A done
marker counts only as a whole line; `exitCode` is a signed 32-bit integer; `output` is what stands
between the markers, at most the last 4 KB, cut on a character. Neither command nor output is logged.
A connector offers both actions with `terminalRun: true` in its hello.

The caller SHALL use a terminal that it has just opened for this run, that nobody has typed into, and
that it closes afterwards. A shell that holds half-typed text, or waits in `read` or `Read-Host`, looks
idle, and the line would join that text. The PowerShell line also leaves the folder, and any
preference the command set, changed in that shell.

Limits: `exit` ends PowerShell and Ctrl+C stops the line, and neither leaves an exit code. With
errexit on in the operator's own zsh, Ctrl+C ends that shell, with any line. A PowerShell command that
leaves by `return` answers the last native exit code if it is not 0, and 1 otherwise, even after a
success. A PowerShell profile that leaves a child process running makes every run answer `busy`.
Errexit that is on in the operator's own shell does not stop the command; `set -e` inside the command
does. A shell that asks something as it starts (zsh `compinit` on insecure folders, a profile with
`Read-Host`) can take the first characters, or the whole line, as its answer; the start marker is then
missing or the run never ends. The typed line stays in the shell's own history. In PowerShell a
`break` or `continue` outside a loop can leave no exit code, and a native program's code other than 0
wins over a later success.

A live operator runs an ask's command with `operator.ask.run` (`askId`, `runId`, `updatedAt`, optional
`endedRunId`),
answered with the run. No lane, automation or setup host may send it. One transaction checks that the
ask is open, unchanged and holds a command, and creates the run. A command runs again only when the
operator saw how the last run ended and clicked after that: `endedRunId` is the run whose end the page
showed, absent when it showed none. The same `runId`, a click that does not name the latest run, and
a click while a run has not ended all answer that run and start nothing. The sidecar opens a new terminal under an ID it makes,
records `sending` with the nonce, then sends `terminal.run` once. The states are `opening`,
`sending`, `running`, and the final `exited`, `ended` and `not-started`. Only a line proven unsent
ends `not-started`; `unknown` is watched, and the first read with `startSeen` makes that run
`running`. A later read without it changes nothing. After a restart `opening` is `not-started`, and nothing is
typed again. Until the line is out, every write to that terminal but the run's own and a close is
refused. The sidecar reads one result at a time, every second, every 5 seconds after the first minute.
A machine that is away does not end a run; a terminal that is gone does. No time limit ends one: a run
whose marker never comes stays `sending` or `running` until its terminal is closed. An ask's detail
carries the latest run's state and exit code, and for the operator a note and the ID of the run's
terminal record (`terminalId`). A run changes neither the ask's `updatedAt` nor its status. A line
refused `not-found` ends the run `not-started` at once, noted "Still open: close this terminal in
Herdr". A close that succeeds changes the note to "Terminal closed".

Opening and typing need the operator who clicked. After that the run is the permission, and only for
`terminal.run.read` on its own terminal and, once the exit code is stored or the run is
`not-started`, `terminal.close`. It does not end with the page or the sign-in. A terminal that opens
after its run was given up is closed. A close answered `not-found` is not repeated, and the run says
"Still open: close this terminal in Herdr".

A run's output, at most 4 KB, is kept in a database file of its own (`<state>.operator-ask-output`,
0600) that no backup copies. Only a live operator reads it, with `operator.ask.output` (`askId`); no
ask detail and no lane reply carries it. It is removed when the ask is answered or withdrawn, and
output that arrives after that is not stored. A start removes what a crash left behind.

A live operator updates a machine with `machine.update.run` (`nodeId`, `runId`, `build`, optional `endedRunId`).
The page sends no command: the host makes it, for the build it runs itself. The host refuses the click
unless the machine is admitted, has an update and can run a command in a terminal now. The run is that
of an ask, by the same rules, with its own tables: one transaction makes it, two clicks start one, and
another starts only for a click that names the run it saw end. The terminal opens in the machine's root
folder, and the line names that folder resolved. Only the latest run of a machine is kept.

A run carries `wantedBuild`, saved at the click, and `reportedBuild`, the build in the newest hello
after it, from a refused connector too. The two and the exit code may come in any order. The update is
done once the machine reports the wanted build, however the run ended, and no later build changes that.
Exit code 0 without a report waits, with no time limit. Everything else that ended has failed. `machine.update.subscribe` gets `machine.update.list`, the latest run of each machine,
at once and at every change. `machine.update.output` reads the latest run's output from the file that
no backup copies; it goes when the update is done, at the next click, or with the machine. A start also
removes the runs and output of a machine that is no longer admitted, unless the fleet state cannot be read. No lane,
automation or setup host may send or receive any of these.

The page offers an update only for a machine whose status has `updateCommand`, and none while that
machine's run is going or `updateBlocked` is `updating`. A connected machine that can run a command in a terminal and has no
`updateBlocked` gets the click, and any other the same command to copy; `mac-password` also shows that reason. How a run
stands is shown on the machine's own lines, not in a page-wide row: `Updating` with a link to its terminal, `Updated` in a
browser that saw it going, or why it failed. A run whose machine reports the wanted build counts as updated. When the list
cannot be read, its error stands where `Updating` did. A failed run is shown no more once the machine has no `updateCommand`. The home page shows the same lines at every width.

The update's terminal is an ordinary listed terminal named `Cairn update`. While its run is going the host refuses
`terminal.close` for it with `Update is running. Stop it?`, and the page then offers `Stop update`, which sends the close with
`stopUpdate: true`. That close ends the run at once, also when the machine cannot be reached; the host keeps trying to close
the terminal. A close without the field stays refused. A run that ended without an exit code says so and offers the update again.

`pane.input`, `pane.keys`, `pane.read`, `pane.resize`, `pane.close` and `connector.observe.open`
MAY carry `expectedTerminalId`. The connector SHALL NOT use a pane that holds another terminal and
refuses with `not-found`. Close, resize, read and observe check with Herdr each time; input and keys
check once per daemon generation until the pane ends. A resize that carries it names no `occupant`
and keeps no applied-geometry record.

A connector offers this with `terminals: true` in its hello, never with names in `capabilities`,
which an older sidecar would refuse with the whole hello. The sidecar SHALL NOT send a terminal
action or an `expectedTerminalId` to a connector without the flag.

The sidecar SHALL record each terminal in SQLite before it asks for it, and SHALL refuse everyone
but a live operator every message that resolves to a recorded pane, by pane, session, occurrence,
agent, sender or parent name (a relayed parent name too), and again as a write is sent, an ask answer
included. A non-operator attaches by `sessionId` only to the pane the feed lists for it. An
unreadable record refuses every non-operator request that names a pane, by any of those names. Only a
successful `terminal.list` changes rows: a row goes when the marker is absent and the pane is `gone`,
never when it is `replaced`, because a restarted Herdr keeps the pane ID under a new `terminalId`. A row also stays while the feed still holds an agent in its pane or one with its terminal ID. A
pending row goes only after a list that began once its open could no longer be running. Removing a
machine keeps its rows: its shells keep running, so the protection SHALL hold when it is added again.

A browser asks with `terminal.open` (`id`, `nodeId`, `workingDirectory`, optional `label`), `terminal.close` (`id`) and
`terminal.list.subscribe`; the answers are `terminal.opened`, `terminal.closed` and `terminal.list`. Each
needs a live operator, checked before dispatch and on every frame, and none is a lane's to send. The
folder resolves as for `agent.spawn`. A second open of an ID joins the running one or returns its row.
An open that was never sent leaves no row; one with no usable reply is settled by `terminal.list`, and a
refusal reply ends it, so the next list without its marker removes the row. The
sidecar sends an open or close only under a per-request operator grant, with no lease authority (the one
exception is the close an ask's run makes, above). A close
names the recorded pane and terminal, and a connector's `not-found` reaches the operator as "Close this
terminal in Herdr". A list covers every machine and is sent again when the record changes.

A pane belongs to a terminal when a row names it, or when the feed's agent in it has the terminal ID of
a row on that machine (a feed row's `agentId` is that ID). Every rule above and below that speaks of a
recorded pane means such a pane. A pane moved to another workspace keeps its terminal ID under a new
pane ID: `terminal.list` reports the recorded pane with `movedTo` (`paneId`, `workspaceId`) beside its
state, and the sidecar moves the row there, never by the workspace mark. No event reports a move; the
feed showing a row's terminal in another pane asks for a list. After a Herdr restart a moved terminal
has a new terminal ID and no mark, so a second move of it cannot be followed. A machine with a pending
row is asked again every list deadline until none is pending, except while it is not connected.

A browser types with `terminal.keys` (`id`, `data`), answered `terminal.keys.accepted`. It needs a live
operator, is not a lane's to send, and is capped at the size of one `session.keys` frame. `data` is what
the browser's terminal produced and goes as one `pane.input` text write: no part of it is read as a key
name. A bracketed paste loses its markers, so a paste of several lines reaches the shell as typed lines
and a shell runs them one by one. Writes from one connection go out in order. The write takes no lease:
it waits for the machine fence and goes out under an operator grant that holds only while the record
names the same pane and terminal, so the last page to type wins and an agent's lease is not affected. A
write the connector answers `not-found` reaches the operator as "Terminal is gone". An unconfirmed write
may have been typed, so a page does not send it again. On a stalled link a later key can overtake an
unconfirmed one, as with agent input. A write has the deadline of agent input, its wait for the fence
included. A write or close of a terminal that is still opening is answered `not-sent`.

A browser watches a terminal with `pane.attach` and stops with `pane.detach`, naming only
`operatorTerminalId`, with no size. `pane.attached`, `pane.snapshot`, `pane.output`, `pane.resync-required`
and `pane.detached` then carry that ID in place of the pane. A stream takes no lease and never enters the
roster. An attach to a machine that is away is answered `machine-not-connected`. When the machine ends a
stream, the attach's `requestId` gets an error carrying the machine's reason,
such as "The terminal's pane is gone". `terminal.recent.read` (`id`) answers `terminal.recent` with the
pane's recent rows. Each needs a live operator, checked before dispatch and on every pushed frame. A
stream whose access ended is released at its next frame, and nothing is sent after the access ended.

A terminal is resized with `pane.resize` naming `operatorTerminalId` and the geometry, answered
`pane.resized` with the geometry the pane now holds, which after a `reverted` outcome is not the one
asked for. The resize takes no lease and goes out under an operator grant that holds only while the
record names the same pane and terminal, so the last page to resize wins. It waits for the machine
fence under the deadline of agent input, clears a size an agent page stored for the pane, and the
stream follows the answered geometry. A stream opened again after a lost connection keeps it. Two pages
that resize within one round trip can end at the older size until the next resize. After an unconfirmed
resize the stream keeps its size, and the page sends its size again.

Non-operators get no feed row and no lease frame for an agent in a recorded pane; a lease frame whose
pane cannot be found is withheld on a machine with a recorded terminal. A row already sent that
becomes hidden is followed by `agent.gone`, and one visible again is sent. After an operator's sign-in
expires, a row sent while its pane was hidden, or recorded while the operator was signed in, gets no
update and is not taken back; a real departure is still sent. While the record is
unreadable their feed reports each machine `feed-unavailable` and sends no removals; when it can be
read, each machine's current visible rows are sent and then its status. A transcript
of a session that departed a recorded pane stays closed to them for the grace period, and
`agent.sessions.list` is the operator's only. Lane counts and occupancy are unchanged.

#### Scenario: A lane never sees a terminal's agent
- **WHEN** a lane subscribes while an agent runs in a recorded pane
- **THEN** it gets no row and no lease frame for that agent

#### Scenario: A renamed terminal survives a Herdr restart
- **WHEN** a list omits a recorded terminal's marker and reports its pane `replaced`
- **THEN** the row and its protection stay

#### Scenario: A removed machine is added again
- **WHEN** a machine with a recorded terminal is removed and later added
- **THEN** the row and its protection are still there

#### Scenario: A terminal opens while the GitHub relay is down
- **WHEN** the relay is unavailable and a terminal is asked for
- **THEN** the connector opens the terminal, and still refuses to create a workspace for an agent

#### Scenario: A replaced pane is never written to
- **WHEN** an action names an `expectedTerminalId` that the pane no longer holds
- **THEN** the connector writes nothing to the pane and refuses with `not-found`

#### Scenario: A split terminal is closed
- **WHEN** `terminal.close` names one pane of a marked workspace that holds two
- **THEN** both panes end and every other workspace stays

#### Scenario: A terminal is closed twice
- **WHEN** `terminal.close` names a terminal that is already gone
- **THEN** it succeeds and reports `alreadyGone`

#### Scenario: An older connector
- **WHEN** the target connector's hello has no `terminals` flag
- **THEN** the sidecar sends it nothing and reports "Update Cairn on" that machine
