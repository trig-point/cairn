## ADDED Requirements

### Requirement: Snapshot-then-live attach ordering
The sidecar SHALL serve a pane attach by subscribing to the live frame stream first, buffering frames that arrive while the fresh full frame is obtained, emitting the snapshot, then draining the buffer in sequence order, so the client receives every frame of its epoch exactly once and in order.

#### Scenario: Attach during active output
- **WHEN** a client attaches to a pane while the PTY is actively producing output
- **THEN** the client receives the snapshot followed by the buffered frames with no gap, duplication, or reordering, verified by comparing the client's reconstruction against the server's pane content

#### Scenario: Frames buffered during the snapshot read
- **WHEN** frames of the observation the snapshot opened arrive before the snapshot is emitted
- **THEN** the sidecar delivers those whose sequence follows the snapshot's, in order, and drops the frames of any abandoned observation

### Requirement: Bounded frame ring that re-baselines on overflow
The sidecar SHALL retain, per observation and inside a configured byte bound, at most one baseline chain: the most recent full frame followed by its diffs in sequence order. The ring MUST never hold diffs without the full frame that heads them, and a subscriber's snapshot is exactly that chain. Whenever the complete chain no longer fits the bound, the sidecar MUST invalidate the baseline, stop delivering diffs to every subscriber of that observation, discard the chain, obtain a fresh full frame from the source, and deliver it as a full frame in a new epoch with the reason `overflow`. That wait MUST be bounded by configuration and MUST surface as the loud reconnect path when it expires, never as an indefinite blank pane. The byte-history truncation marker is retired for this stream: a snapshot is a renderable baseline or it is not served.

#### Scenario: Chain exceeds the bound with a full frame retained
- **WHEN** a full frame is followed by diffs whose total no longer fits the byte bound and no later full frame has arrived
- **THEN** the sidecar discards the chain, delivers no further diff, and delivers a fresh full frame in a new epoch with the reason `overflow`, never a chain that exceeds its bound and never a dropped diff inside a live baseline

#### Scenario: Retained history never begins mid-diff
- **WHEN** a subscriber's snapshot is served after the bound has evicted earlier frames
- **THEN** the snapshot begins with a full frame, never with a diff or with the partial bytes of one

#### Scenario: The fresh full frame does not arrive
- **WHEN** the bounded wait for a fresh full frame expires after an overflow
- **THEN** every subscriber of that observation receives an explicit resync-required signal at a later epoch carrying `epochReason: resubscribe`, never continued silence

#### Scenario: Output emitted while a frame is being delivered
- **WHEN** a subscriber emits into the pane while the sidecar is delivering a frame to it
- **THEN** the emitted frame is queued and delivered in one order every subscriber observes, and an overflow it causes obtains exactly one fresh full frame

### Requirement: A full frame larger than the bound is a hard failure
The sidecar SHALL treat a full frame that alone exceeds the ring's byte bound as a hard failure for that observation: it MUST report `frame-too-large` on the epoch bump, deliver no bytes, and serve no partial screen. The bound is configuration, sized above the largest full frame the observer geometry can produce.

Every resync signal carries `epochReason` beside `reason`: `reason` says why the client must resync, and `epochReason` says why the epoch it arrives on began. The expired baseline wait reports `epochReason: resubscribe` with `reason: history-overflow`, and the oversized full frame reports `frame-too-large` in both.

#### Scenario: Oversized full frame
- **WHEN** the source returns a full frame whose bytes exceed the configured ring bound
- **THEN** the subscriber receives the typed `frame-too-large` signal at the new epoch and no frame bytes at all

### Requirement: Replay fence on reconnect
The client SHALL track a per-pane epoch and sequence, ignore frames at or behind its current position, and advance the epoch on every fresh snapshot and every epoch bump, so delayed or replayed frames from a previous connection can never resurrect stale output. The sidecar SHALL reject a frame carrying an abandoned observation's epoch rather than admitting it into the current chain, and SHALL treat a diff with no full frame ahead of it in its epoch as a protocol error rather than rendering it.

#### Scenario: Delayed frames after reconnect
- **WHEN** a client reconnects and receives a fresh snapshot while frames from its previous connection are still in flight
- **THEN** the late frames are discarded by the fence and the rendered terminal matches the server's pane content

#### Scenario: Late frame from an abandoned observation
- **WHEN** a frame carrying the epoch of an observation the sidecar has already abandoned arrives after the re-baseline
- **THEN** the sidecar rejects it, delivers nothing for it, and leaves the current chain unchanged

### Requirement: Slow consumers cannot stall the PTY
The sidecar SHALL never block PTY processing on a slow attach client; when a client's send queue exceeds its bound the sidecar MUST either disconnect that client or drop its stream with an explicit resync-required signal.

#### Scenario: Slow client under high output volume
- **WHEN** an attached client consumes bytes slower than the pane produces them past the queue bound
- **THEN** the PTY and all other clients continue unaffected, and the slow client receives a resync-required signal or a disconnect, never silent frame loss

Production configurations set `maxQueueBytes` to 262,144 bytes. This represents eight full terminal screens at an assumed geometry of 120 columns by 40 rows with up to four UTF-8 bytes per character, or 153,600 bytes, with the remaining 108,544 bytes reserved for frame encoding and scheduling headroom. `stalledSendTimeoutMilliseconds` is configured equal to the feed heartbeat silence interval so a stalled client's connection is destroyed within the existing liveness budget; the termination reason is recorded server-side in diagnostics. Production configurations set `maxFrameRingBytes` to 524,288 bytes, above three full frames at that same assumed geometry (460,800 bytes), so an ordinary burst of diffs re-baselines on a periodic full frame rather than on the overflow path. `rebaselineTimeoutMilliseconds` bounds the wait for the fresh full frame after an overflow; production sets it to 5,000 milliseconds, one re-observe round trip to the daemon with headroom, and on expiry every subscriber of the observation takes the loud reconnect path. The pane-source provider retains one `PaneFrameSource` and one `PaneFrameRing` per target for the target's lifetime and returns that same pair from every open, constructing the ring at the configured `maxFrameRingBytes` bound the router hands it. Release is provider-owned and happens on the daemon side (task 2.10). A re-attach after full release reuses the ring, so its epoch rises and never resets.

### Requirement: Pane attach dispatch
The sidecar SHALL route pane.attach and pane.detach through the attach engine behind a pane-source provider, scope attachment ownership to one connection and the full pane target, and construct the attached and detached acknowledgements at the wire boundary.

#### Scenario: Attach round trip
- **WHEN** a client attaches to an available pane source
- **THEN** the sidecar sends pane.attached immediately before the first pane.snapshot, both identify the attach request, and the snapshot carries the source ring's epoch and sequence

#### Scenario: Detach without attachment
- **WHEN** a client detaches a target with no matching attachment on that connection
- **THEN** the sidecar answers with the typed not-found error and releases nothing

#### Scenario: Connection close releases
- **WHEN** a connection closes while its pane snapshot is pending or its pane stream is active
- **THEN** the sidecar removes the source listener, sends no later pane snapshot or output frame for that attachment, and leaves another connection's attachment unchanged

#### Scenario: No byte source configured
- **WHEN** a client attaches to a target whose configured provider cannot open a byte source
- **THEN** the sidecar answers with the typed not-found error and does not retain an attachment

### Requirement: A read-only recent-history view beside the live terminal
The live pane stream carries rendered full-screen frames, so output that has scrolled off the visible pane is not in it. The web client SHALL offer a separate, read-only recent-history view of a pane that shows up to the last 1,000 rows the machine's daemon returns for its recent source, labelled as the most recent rows rather than the full history, and marked with the connector's coverage verdict rather than the daemon's own truncation flag, which says only whether a read reached scrollback. The verdict SHALL be `complete` only when proven: the reply is shorter than the request, taller than the pane's screen measured before and after the read, and no pane resize the connector made ran in between; `limit-reached` when the reply filled the request, which says older rows may exist and never that they do, because a pane holding exactly the requested count returns the same reply; `screen-only` when the reply was no taller than the screen, which says Cairn cannot tell whether older rows exist; and `unconfirmed` when the reply was taller than the screen but short of the request while a resize the connector made ran or a screen height was missing, which says Cairn could not confirm whether older rows exist. Every verdict except `complete` SHALL be marked truncated, and no verdict's words SHALL claim more than that verdict proves. This follows the CAI-2134 measurement (herdr 0.9.1 on the Mac, 2026-09-28): herdr returns only the visible screen, at random, for a recent read of a Claude Code or Codex pane at any size above the screen, including reads at or below the held row count, so a short reply alone never proves the whole history. The request SHALL travel to the pane's own machine over its connector as a read that needs no lease. The live terminal is unchanged by this view. Whether each agent CLI's output reaches the daemon's recent buffer SHALL be established by a live check on a real Codex lane and a real Claude Code lane, not assumed from a lane that prints plain numbered lines.

#### Scenario: Viewing rows that scrolled away
- **WHEN** a pane has printed more rows than it shows and the operator opens its recent-history view
- **THEN** the view shows the rows the daemon returned for the recent source, up to 1,000, labelled as recent rows, and the live terminal keeps streaming unchanged

#### Scenario: The reply reached the row limit
- **WHEN** the connector's verdict is `limit-reached`, because the reply filled the request
- **THEN** the view says that the read reached the 1,000-row limit and that older rows may exist, and it never claims that older rows exist or that the rows are the complete history

#### Scenario: Only the visible screen came back
- **WHEN** the connector's verdict is `screen-only`, because the reply was no taller than the pane's screen
- **THEN** the view says that only the visible screen came back and that Cairn cannot tell whether older rows exist, and it never claims that older rows were skipped or that the rows are the complete history

#### Scenario: Cairn could not confirm the history
- **WHEN** the connector's verdict is `unconfirmed`, because the reply was taller than the pane's screen but short of the request while a pane resize the connector made ran during the read or a screen height was missing
- **THEN** the view says that Cairn could not confirm whether the pane holds older rows, and it never claims that the rows are the complete history or that older rows were skipped

#### Scenario: The machine cannot read the pane
- **WHEN** the connector refuses or fails the recent read
- **THEN** the view shows the refusal with its reason, never an empty history

### Requirement: Pane size follows the input holder, else the last web viewer
The pane's size SHALL be set by the web page of the input lease holder while a holder exists. With no holder, the pane SHALL take the size of the last web page that viewed it. No minimum size is enforced and no arbitration runs between several viewers. This replaces the rule that only the lease holder may resize (design decision 24).

#### Scenario: A viewer with no lease holder present
- **WHEN** no one holds the pane's input lease and the operator opens the pane in a web page
- **THEN** the pane is resized to that page's fitted rows and columns

#### Scenario: The lease holder and another viewer disagree
- **WHEN** the input lease holder's page and a second page show the same pane at different sizes
- **THEN** the pane takes the lease holder's size, and the second page's resize is refused as not the holder

#### Scenario: The last viewer wins with no holder
- **WHEN** no one holds the lease and two pages open the pane one after the other
- **THEN** the pane takes the size of the page that viewed it last

### Requirement: A resize is confirmed on the dimensions the daemon reports, and a revert is reported
A resize SHALL be reported as applied only when the pane geometry the machine's daemon holds after the resize matches the request on every dimension the daemon reports, through a stable window, not when the first frame of the resizing control connection arrives. A dimension the daemon does not report SHALL be marked unconfirmed on the settlement and SHALL NOT be presented to the viewer as confirmed (herdr 0.9.0 and 0.9.1 report rows only, so columns are carried from the request and marked unconfirmed). When the daemon's geometry differs from the request, the settlement SHALL be `reverted`, carrying both geometries, and the web page SHALL tell the viewer that another herdr client set the pane back, naming both sizes. Each settlement SHALL be logged by the connector with the pane, the requested and settled geometry, the outcome and the elapsed time.

#### Scenario: A herdr client reverts the resize
- **WHEN** a web resize lands and a herdr client attached to the machine sets the pane back to its own size within the confirmation window
- **THEN** the settlement is `reverted` with both geometries, and the page shows the revert notice rather than an applied size

#### Scenario: The resize holds
- **WHEN** the daemon's geometry after the confirmation window equals the request on every dimension the daemon reports
- **THEN** the settlement is `applied`, and any dimension the daemon does not report is marked unconfirmed

#### Scenario: The daemon reports rows only
- **WHEN** the daemon exposes the pane's rows but no column count, and the rows match the request
- **THEN** the settlement is `applied` with the columns marked unconfirmed, and the page does not show the columns as confirmed
