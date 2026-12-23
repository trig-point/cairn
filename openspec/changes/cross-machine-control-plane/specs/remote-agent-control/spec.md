## ADDED Requirements

### Requirement: Agent-state feed with honest absence
The sidecar SHALL consume the agent-state feed of every connected fleet machine's daemon and expose per-agent waiting, blocked, and question states to the web client, attributed to their machine. Herdr's idle and done statuses SHALL render as waiting only when a screen read recognizes the agent's empty input prompt, and otherwise as the unknown input state of the requirement "Blocked and question are shown as inferred, with an explicit unknown"; blocked SHALL render as blocked until its first screen read completes; working SHALL render as running; unknown statuses SHALL remain unmapped. When a machine's feed is unavailable the sidecar MUST report an explicit feed-unavailable state for that machine; it MUST NOT render absence of events as all-agents-idle.

#### Scenario: Feed outage
- **WHEN** one machine's agent-state feed connection is down while another machine's is live
- **THEN** the web client shows an explicit feed-unavailable indicator for the affected machine, never a page of idle-looking agents, and the live machine's agents render normally

#### Scenario: Waiting agent surfaces
- **WHEN** an agent enters a waiting-on-question state
- **THEN** the web client shows the question badge for that agent within the feed's normal latency

### Amendment A12: Agent kind identifies an agent when its display name is missing
The previous amendment text was: "A pane with no name is a plain shell, never a starting agent." That
classification is withdrawn. Herdr's non-empty `agent` field is the agent-kind signal. A snapshot
with an agent kind is an agent even when `name` is null, missing, empty, or whitespace. The sidecar
maps that snapshot to one row whose `name` is a clear unnamed label containing the pane id. It carries
Herdr's usable name separately as optional `agentName`; the browser uses that field for name-based
identity and parent lookup, never the display label. An unnamed row uses its machine and terminal id
for identity and stays unparented until a later named snapshot supplies a parent. A snapshot with no
agent kind remains a plain shell and produces no row. The sidecar and browser retain the existing
machine plus terminal identity (and the same occurrence) when a later snapshot supplies a name, so
renaming updates one row instead of creating a duplicate. Forget carries the terminal id, pane id,
occurrence id, and optional raw `agentName`; the sidecar verifies the current occurrence and pane,
then forwards that snapshot's `state_change_seq`. The connector closes the pane only when the live
terminal, pane, and sequence still match, and removes an unnamed roster entry by pane id.
This unparented state is interim; tasks 9.13 to 9.15 of this change replace it
with the Cairn agent ID.

#### Scenario: Unnamed agent remains visible
- **WHEN** an `agent.list` snapshot has `agent: "claude"` and no usable `name`
- **THEN** the sidecar publishes one agent row labelled with an unnamed marker and its pane id, and
  the web rail places it in the unparented group

#### Scenario: Plain shell remains absent
- **WHEN** an `agent.list` snapshot has no non-empty `agent` field
- **THEN** the sidecar publishes no `agent.state` row for that pane

#### Scenario: Rename updates one row
- **WHEN** a later snapshot for the same terminal or session supplies a non-empty name
- **THEN** the existing row changes its label and the fleet contains one row for that identity

### Requirement: Agent departure on the feed
The sidecar SHALL publish one `agent.gone` message through the attributed feed publish path when a tracked agent is removed by a `pane.closed` or `pane.exited` event, with reason `pane-closed`, or by an authoritative `agent.list` snapshot that omits the agent, with reason `snapshot-absent`. The message MUST carry the machine identity, agent identity, session identity, and pane identity. A change from one non-empty session identity to another on a tracked terminal MUST be treated as the departure of the previous occurrence, with reason `snapshot-absent`, before the new occurrence is applied. When a tracked agent has no retained session identity at removal, the sidecar MUST remove the record without emitting `agent.gone` and MUST emit an explicit diagnostic. A released pane is not removal evidence and MUST remain tracked until a later authoritative snapshot or pane lifecycle event. The sidecar MUST NOT emit `agent.gone` for `done`, unknown status, feed loss, or disconnect. For each agent occurrence, its `agent.gone` message MUST follow the last `agent.state` message for that occurrence; a later `agent.list` reappearance with the same agent identity is a new occurrence.

#### Scenario: Pane removal confirms departure
- **WHEN** a tracked pane emits `pane.closed` or `pane.exited`
- **THEN** the subscriber receives one `agent.gone` message with reason `pane-closed` after that occurrence's last `agent.state` message

#### Scenario: Snapshot absence confirms departure
- **WHEN** an authoritative `agent.list` snapshot omits a tracked agent
- **THEN** the subscriber receives one `agent.gone` message with reason `snapshot-absent` and the agent's session identity

#### Scenario: Pane release does not confirm departure
- **WHEN** a `pane.agent_detected` event reports `released: true` while the pane remains addressable
- **THEN** the subscriber receives no `agent.gone` message until a pane lifecycle event or an authoritative snapshot confirms removal

### Requirement: Question state derived from the pane
The daemon feed carries no question content and no interaction identity, so the sidecar SHALL derive the question state itself. It SHALL publish `agent.state` with `state: "question"` and the answer module's full `questionId` for an agent whose daemon status is `blocked` or `idle`, or `done` for a Codex agent, and whose visible pane rows yield a complete parsed interaction. Every other reading of a sessionful agent in one of those statuses SHALL follow the inference table below, with a null `questionId`. A Claude Code agent at `done` SHALL be read with the empty-prompt recognizer only: its rows are never parsed, so it never emits `question`, because Claude Code's final prose often ends in a question that the operator has already seen and is not a prompt. A Codex agent at `done` keeps its question reads, because Codex ends a turn at `done` with its question still painted.

| Daemon status | First read not completed | Read failed | Parsed question | Empty prompt recognized | No question, prompt not recognized |
| --- | --- | --- | --- | --- | --- |
| blocked | blocked | unknown, screen-unreadable | question | unknown, screen-unparsed | unknown, screen-unparsed |
| idle, Codex done | unknown, screen-pending | unknown, screen-unreadable | question | waiting | unknown, prompt-unrecognized |
| Claude done | unknown, screen-pending | unknown, screen-unreadable | never parsed | waiting | unknown, prompt-unrecognized |

A blocked status vetoes an empty-prompt match: herdr reports the agent as blocked, so prompt-looking rows cannot prove it asks for nothing. An idle or done agent of a kind with no recognizer, or with no screen reader composed, SHALL read unknown with reason `not-observed` (not pending or waiting). The recognizer SHALL match the Claude Code box or the Codex composer. The Claude Code box has a plain `─` upper rule or one label segment between runs of `─`; its label SHALL contain only printable ASCII characters. Its prompt row holds only the prompt glyph or that glyph followed only by a dim suggestion. Its lower rule is a plain run of `─` with the same terminal width and rule character as the upper rule. Before the footer, it MAY be followed by zero to three rows that contain no run of ten or more `─` characters and do not start with `❯`. Its final row is one of `⏵⏵ bypass permissions on`, `⏵⏵ accept edits on`, `⏵⏵ auto mode on`, `⏸ plan mode on`, or `⏸ manual mode on`; each footer MAY include `(shift+tab to cycle)` and an optional ` · ` trailer. The Codex composer has blank padded rows around the bold prompt glyph and the dim `Ask Codex to do anything` placeholder, a status row, and the `? for shortcuts` row. A layout it does not recognize reads `prompt-unrecognized`, and a later read clears the reason only on a positive match or a parsed question. One identity tracker instance SHALL serve the feed and the answer handler, its session epoch minted once per process at startup, so the id shown to the browser matches the id the delivery guard recomputes. Both SHALL read the same bytes: the pane's visible viewport, excluding scrollback, at one configured line count.

A sessionless Codex SHALL use recognizer-only reads in every daemon status and SHALL emit `inputReady: true` only when herdr reports `interactive_ready: true` and the current read recognizes its empty prompt. After the discovery schedule completes, a sessionless Codex reporting herdr readiness SHALL be read every five seconds. Once started, these reads SHALL continue until a session binds or the occurrence ends, including after a prompt match. A repaint SHALL clear the prior prompt reading until its new read completes.

Outside that sessionless Codex loop, the sidecar SHALL read a waiting pane on a bounded schedule: on each transition into a waiting status at most sixteen reads spread over the first minute, one read every five seconds while the status stays waiting and an interaction has parsed, one read when the daemon's `state_change_seq` for that agent changes while waiting, and one read when a delivery is refused as stale. At most one read per pane SHALL be outstanding at a time. A read result SHALL be discarded without touching the tracker when the machine's connection cycle, the agent's occurrence, the pane, or the status has changed since the read was issued, or when a newer read for that pane was issued after it. A failed read SHALL publish `screen-unreadable` at once, and SHALL invalidate the pane's continuity only when no further read is already scheduled for it; a retained identity never authorizes a write, because the answer handler refuses unless the published state is a parsed question. The published state SHALL follow the most recent completed read, so a read that parses no interaction publishes the table's reading with a null `questionId` even where an earlier read had produced one. A status change between two statuses read the same way (Codex `done` and `idle`) keeps the read outcome; a change between a question read and a recognizer-only read (Claude `done` and `idle`) starts a new waiting run. When a machine's connection cycle changes, the sidecar SHALL invalidate that machine's waiting identities and publish their null-id states before issuing any new read, and SHALL leave every other machine's identities untouched.

Named residuals, all observation-limited: a question replaced by a second question under an unbroken waiting status is seen within one five-second period rather than instantly; a question that first renders after the one-minute discovery cap is found only if some interaction parsed on that pane before the cap; a feed blip invalidates that machine's ids, so an answer in flight across it is refused and the question is re-asked; and a row whose read budget has expired keeps its last reading until a status change, a `state_change_seq` change or a new waiting run triggers a read, so a CLI update that changes a prompt layout reaches an already-settled row only at its next read.

#### Scenario: Blocked agent with a rendered question
- **WHEN** an agent's status is `blocked` and its visible pane rows carry a complete interaction
- **THEN** the subscriber receives `agent.state` with `state: "question"` and the non-null `questionId` the answer handler would recompute for that pane

#### Scenario: Question not yet rendered
- **WHEN** an agent enters `blocked` and its pane carries no parsed interaction yet
- **THEN** the subscriber receives `state: "blocked"` with a null `questionId` until the first read completes, then `state: "unknown"` with reason `screen-unparsed`, and receives the question state once a later read within the discovery schedule parses the interaction

#### Scenario: Idle agent at a recognized empty prompt
- **WHEN** an agent reports `idle` and a read of its visible rows matches its kind's empty-prompt layout
- **THEN** the subscriber receives `state: "waiting"`, after `state: "unknown"` with reason `screen-pending` while the read was in flight

#### Scenario: Claude Code at done ends its turn with a question
- **WHEN** a Claude Code agent reports `done` and its final prose ends in a question above an empty prompt box
- **THEN** the subscriber receives `state: "waiting"` and no question id, because the rows are never parsed

#### Scenario: Read result arrives after the agent resumed work
- **WHEN** a pane read issued while the agent was waiting completes after that agent's status changed to working
- **THEN** the result is discarded, no `question` state is published, and the identity tracker is not called

#### Scenario: Connection cycle change under a live question
- **WHEN** a machine's feed connection cycle changes while one of its agents is published as `question`
- **THEN** that agent's state is republished with a null `questionId` before any new read is issued, and agents on other machines keep their identities

### Requirement: Staleness-guarded prompt answering
Answering an agent's question through the sidecar SHALL carry the question's identity, and the answer MUST be refused if the question changed between read and answer, matching the relay's staleness guard. The sidecar SHALL also refuse an answer, at admission and again immediately before dispatching each text, navigation or Enter write (including after a wait for the machine's fence readiness), unless the agent's published state is a parsed `question`; an unknown, pending or waiting reading refuses it. When the text was confirmed written and the trailing Enter is then refused, the result SHALL be a partial delivery, never a staleness error. The check runs in the sidecar, not the connector: a write already dispatched before the agent turned unknown can still reach the pane within the call's deadline (`kill.daemonCallTimeoutMilliseconds`), and the sidecar never dispatches a refused key again.

#### Scenario: Question changed under the answer
- **WHEN** a client answers question Q1 but the agent has since moved to question Q2
- **THEN** the answer is refused with an explicit staleness error and nothing is delivered to the agent

#### Scenario: The input state turns unknown between the text and its Enter
- **WHEN** an answer's text has been written and the agent's published state turns unknown before the trailing Enter is dispatched
- **THEN** no Enter is sent and the result reports a partial delivery

### Requirement: Remote agent spawn
For an explicit spawn, the client SHALL name a target fleet machine and the sidecar SHALL use only that machine. When managed placement is enabled, explicit and automatic spawns SHALL use the fleet-capacity-admission guard. For an automatic spawn, the sidecar SHALL select the target. When automatic placement is disabled, the sidecar SHALL refuse a spawn without a named target before dispatch. For either mode, the sidecar SHALL spawn a named agent through the selected machine's daemon and report the created identity (machine, name, pane) on success or a specific error on failure, including when the target is disconnected. A spawn acknowledgement MUST NOT be reported as agent readiness. Readiness comes from the state feed.

#### Scenario: Successful spawn
- **WHEN** a client requests an agent spawn with a target machine, a name, and a working directory
- **THEN** the response carries the created agent's identity on that machine, and the agent subsequently appears in the state feed

#### Scenario: Managed automatic spawn
- **WHEN** fleet capacity admission is enabled and a client requests managed automatic placement
- **THEN** the sidecar uses the fleet capacity guard and returns the selected machine in the created identity, or returns a specific refusal before launch

#### Scenario: Spawn failure
- **WHEN** the daemon rejects or fails the spawn
- **THEN** the client receives the daemon's specific error, never a success-shaped response with no agent behind it

### Requirement: Remote agent kill
The sidecar SHALL terminate a named agent through its machine's daemon by closing the agent's pane, the one termination path the governed seam exposes. Kill SHALL require the session lease. An authorized browser can move a held lease with the explicit takeover flag (browser protocol 35). With Access enabled, this requires the live configured operator identity. A kill acknowledgement MUST NOT be reported as the agent being dead: the agent renders as ending until the state feed confirms the process is gone. When the feed has not confirmed death within a bounded wait, the sidecar MUST report explicitly that the kill did not take and the agent is still consuming its machine; this report MUST be suppressed while that machine's feed is unavailable, because still-running cannot be concluded from a feed that is not reporting.

#### Scenario: Kill acknowledged, not yet dead
- **WHEN** the lease holder kills an agent and the daemon acknowledges the operation
- **THEN** the agent renders as ending, its row stays visible, and it leaves the board only when the state feed confirms the process is gone

#### Scenario: Kill did not take
- **WHEN** the bounded wait elapses after an acknowledged kill and the machine's feed is live but has not confirmed death
- **THEN** the client shows an explicit kill-did-not-take report naming the still-running agent, never a silently cleared row

#### Scenario: Kill without the lease
- **WHEN** a client that does not hold the session lease requests a kill
- **THEN** the request is refused with an explicit lease error, and claiming the lease (which fences out a stale holder by advancing the epoch) is the sanctioned path to a rescue kill

#### Scenario: Explicit stop while another client holds the lease
- **WHEN** an authorized browser sends a kill with the explicit takeover flag while another connection holds the session lease
- **THEN** the sidecar moves the lease to the requester in turn with that agent's input, and writes the pane close only if the exact target, the requester's connection and the lease still hold at the write; a refusal after the move leaves the lease with the requester and is reported as a refusal, never as a stop, and a connection below browser protocol 35 is refused the flag

### Requirement: Free-form prompting under the lease
The sidecar SHALL deliver free-form prompt text to a session only from the current lease holder. Delivery MUST be confirmed by the daemon accepting the write, not by the send call returning, and a prompt's completion MUST be confirmed by observation as the started stage of "Spawn and prompt report delivered and started separately"; the prompt text observed in the pane stream is one way to reach started.
The local daemon input path MUST refuse a node identifier other than the configured local node before daemon I/O; remote-node delivery belongs to the fleet connector.

#### Scenario: Prompt delivery
- **WHEN** the lease holder sends a free-form prompt and the daemon confirms the write
- **THEN** the client shows the prompt as delivered, and it moves to started only when the agent is observed acting on it: a state change to working, or the prompt text appearing in the pane's byte stream

### Requirement: Spawn and prompt report delivered and started separately
A spawn SHALL report two stages to the web client: delivered, when the target machine's daemon accepted the request and the pane exists, and started, when the state feed shows the agent's session. A prompt SHALL likewise report delivered, when its bytes were written to the pane, and started, when the agent is observed acting on it (a state change to working or the text observed in the pane stream). Neither SHALL be reported as complete on delivery alone. If the bounded spawn wait ends before a session appears, the client SHALL show “Start unconfirmed” for a new start and MAY show a resume-specific unconfirmed notice when resuming. If the bounded prompt wait ends before the agent acts, the prompt SHALL remain pending with the time waited.

#### Scenario: Keys accepted, no session appears
- **WHEN** a spawn's key frames are all accepted by the daemon and no agent session appears on the feed within the bounded wait
- **THEN** the client shows an unconfirmed start and keeps any retry on the original start ID

#### Scenario: Prompt written, agent never acts
- **WHEN** a prompt's bytes are written to the pane and the agent's state does not change and the text is not observed
- **THEN** the prompt shows as delivered and pending, never as started

### Requirement: Kill reports what it removed and leaves worktrees alone
After a kill, the sidecar SHALL report what was removed: whether the pane closed, whether the agent process is gone, and any child processes of the agent that are still running, each named from the machine's observation rather than assumed. A kill SHALL NOT remove, reset or clean a worktree, branch or any file the agent was working on.

#### Scenario: A child process survives the kill
- **WHEN** an agent is killed and one of its child processes keeps running on the machine
- **THEN** the kill report names the surviving process, and the agent is not reported as fully removed

#### Scenario: Worktree untouched
- **WHEN** an agent working in a git worktree with uncommitted changes is killed
- **THEN** the worktree and its uncommitted changes are exactly as they were before the kill

### Requirement: Blocked and question are shown as inferred, with an explicit unknown
The blocked and question states SHALL be shown as inferred from the pane's screen, and the web client SHALL show an explicit unknown state whenever the screen cannot be read or parsed while the daemon reports the agent waiting, rather than a state that looks safe to type into. Nothing SHALL type into an agent automatically while its state is unknown.

#### Scenario: Waiting agent with an unreadable screen
- **WHEN** the daemon reports an agent blocked or idle and its visible rows cannot be read or parsed
- **THEN** the client shows the agent's input state as unknown, labelled as a screen inference, and no automatic answer or keystroke is sent to it

#### Scenario: A parsed question is labelled as inferred
- **WHEN** a question is parsed from an agent's screen
- **THEN** the client shows the question labelled as read from the screen

### Requirement: Cairn mints a stable agent ID at spawn, and orphans stay visible
Cairn SHALL mint its own agent ID when it spawns an agent, through the web or through lane-start, and SHALL carry it on the agent's feed rows beside the machine, session and pane identities. Parent links SHALL use that ID, so they survive a herdr rename, a lost name and a restart that keeps the agent's process. An agent whose recorded parent is no longer present SHALL be shown as orphaned, naming the missing parent, and never hidden or silently reparented. An agent the feed reports with no name SHALL be shown with its pane identity rather than dropped.

#### Scenario: herdr loses the agent's name
- **WHEN** herdr restarts and an agent comes back with no name while its process survives
- **THEN** the agent keeps its Cairn agent ID and its parent link, and its row stays in its orchestrator's group

#### Scenario: The parent is gone
- **WHEN** an orchestrator is killed while one of its lanes keeps running
- **THEN** the lane shows as orphaned under a label naming the missing orchestrator, and is not hidden

### Requirement: The fleet rail groups agents by orchestrator
The fleet rail SHALL group agents by orchestrator lineage, with each row naming the machine the agent runs on, and a lane with no orchestrator in its own unparented group. Machine is a row attribute, not the top-level grouping. This reverses the 2026-08-31 fleet-tree decision that rooted the tree at the machine (design decision 23).

#### Scenario: One orchestrator's lanes on two machines
- **WHEN** an orchestrator on one machine has lanes running on two machines
- **THEN** all of its lanes appear under that one orchestrator group, each row naming its own machine

### Requirement: A spawn can start the agent in bypass permissions where the machine allows it
The spawn form SHALL offer a Bypass permissions checkbox. When it is checked and confirmed once in the browser, the connector SHALL launch Claude Code with `--dangerously-skip-permissions` and Codex with `--dangerously-bypass-approvals-and-sandbox`. A machine SHALL allow this only when its config sets `connector.allowBypass` to true. The schema SHALL default a missing field to false for legacy configs. New host and member installs SHALL write true unless `--no-allow-bypass` is given; reruns without either bypass flag SHALL preserve the saved choice, including false for configs with no field. Allowing bypass SHALL only make the option available; agents SHALL start with normal prompts unless someone chooses bypass. The sidecar SHALL refuse a bypass spawn before creating a pane when the machine does not allow it or its connector does not report the setting, and the connector SHALL refuse it again before any daemon call. The launch record SHALL keep the requested mode, so the agent is marked Bypass wherever it is shown, including after a reload. The CLI's own mode indicator is the truth: Cairn passes the flag and does not read the screen back (CAI-2458).

#### Scenario: A checked spawn on a machine that allows bypass
- **WHEN** the operator checks Bypass permissions, confirms, and spawns on a machine whose config allows bypass
- **THEN** the agent launches with its CLI's bypass flag and its row is marked Bypass

#### Scenario: A machine that does not allow bypass
- **WHEN** a bypass spawn targets a machine whose config does not set `allowBypass`
- **THEN** the spawn is refused with one short line and no pane is created

#### Scenario: An unchecked spawn
- **WHEN** the operator spawns without checking the box
- **THEN** the launch carries no permission flag and no Bypass mark, exactly as before

### Requirement: A spawn can resume a past conversation of the chosen folder
The spawn form's Resume dropdown SHALL let the operator choose one of the folder's past conversations. The connector SHALL then launch Claude Code with `--resume <id>` or Codex with `resume <id>` first in its arguments, in a new pane in that folder, at the mode the Bypass permissions checkbox chose, and SHALL start no new session or thread. Before any daemon call the connector SHALL refuse the resume with `session-not-found` when the conversation is not held for that folder, and with `session-live` when a listed agent already runs it or Cairn's own earlier launch of it is still starting; the sidecar SHALL refuse it before creating a pane when its feed shows the conversation open, or when the connector's hello does not carry `resume: true`. A conversation with a launch record SHALL keep its Cairn agent ID; any other SHALL record the ID minted for the spawn. A resume whose start outcome is unknown when its budget ends SHALL be watched like a delivered start and SHALL never be reported failed while its history loads (CAI-2460). When a resume that reaches the connector's lookup names a Codex conversation recorded in another folder, the refusal SHALL name that folder and start nothing. The connector SHALL keep the folder out of its stored refusal, no log SHALL have it, and the host SHALL keep its answer with the start's record, as it keeps every refusal, so that a repeat of that start gives the same answer.

#### Scenario: Resuming an ended conversation
- **WHEN** the operator chooses a past conversation that is not running and spawns
- **THEN** the agent continues that conversation's session id, and a conversation Cairn started comes back under its Cairn agent ID

#### Scenario: A conversation already open
- **WHEN** the chosen conversation is running in a pane
- **THEN** the resume is refused with one short line and no second copy starts

#### Scenario: A Codex conversation recorded in another folder
- **WHEN** a resume reaches the connector's lookup and Codex recorded the conversation in another folder
- **THEN** nothing starts and the answer is "Conversation is recorded in <folder> on <machine>."

#### Scenario: A machine whose connector cannot resume
- **WHEN** the connector's hello does not offer resume
- **THEN** the spawn is refused with "Update Cairn on <machine> to resume." and no pane is created
