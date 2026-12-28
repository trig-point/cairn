## ADDED Requirements

### Requirement: Single-owner lease with epoch fencing
The sidecar SHALL grant at most one input lease per session at a time. Acquiring the lease MUST advance the session's epoch, and every input carrying a stale epoch MUST be rejected with an explicit stale-owner error. Input marked as a takeover MAY move a lease another client holds to its sender before it is delivered, and an operator connection's rename, parent choice or permission switch MUST move it the same way before it is judged, unmarked; a browser marks only the operator's own keystrokes, sends and answers, never a terminal's reply, a mouse report, a renewal, a reconnect or a page load. A lease claim is never a takeover. A browser that holds a lease sends held input under its original epoch, including input waiting for the connector.

#### Scenario: Concurrent claim
- **WHEN** two clients attempt to claim the same session's lease concurrently
- **THEN** exactly one claim succeeds, the other receives an explicit rejection naming the current owner, and no input from the loser is applied

#### Scenario: Stale writer after reclaim
- **WHEN** a client that lost its lease sends input stamped with its old epoch
- **THEN** the sidecar rejects the input with a stale-owner error and applies nothing

#### Scenario: Input with takeover
- **WHEN** a client holds a session's lease and an authorized browser sends input marked as a takeover for that session
- **THEN** the sidecar, in that input's turn on the session's input queue, moves the lease to the second client at the next epoch, tells every connection, logs the previous and new holder, and delivers the input; it rejects the first client's later input stamped with its old epoch with a stale-owner error, while input or a claim not marked as a takeover from a client that does not hold the lease is still rejected

#### Scenario: Rename, parent choice or permission switch from a second browser
- **WHEN** one browser holds a session's lease and the operator renames the agent, chooses its parent or switches its permissions in another
- **THEN** the sidecar moves the lease to the second browser at the next epoch and runs the action once, while such a request from an agent program moves nothing, and a permission switch that meets one already running moves nothing and is answered as in progress

#### Scenario: Takeover without authority
- **WHEN** a lane tries to displace a holder, or a browser with Access enabled requests a takeover without the live configured operator identity
- **THEN** the sidecar refuses the request and preserves the holder and epoch

### Requirement: Lease release and expiry
A browser lease SHALL survive disconnect within its existing resume and expiry window. On release or expiry the sidecar MUST notify every connected browser tab, including tabs that share the owner identity, except that a connection which is not a live operator gets no lease frame for an agent in a plain terminal (see the wire contract). The sidecar SHALL accept explicit renewal and release only from a live credential with the exact lease owner and epoch. A claim MUST NOT refresh a lease on a browser's behalf. Browser renewal and release SHALL be negotiated together. A lease MUST also end when the session it names departs the feed (its pane closes, its agent is killed or leaves the roster, or a new session replaces it in the same pane), whether or not its owner is still connected: the sidecar releases it under its recorded owner and epoch, tells the holder and every other connection, refuses a later claim or renewal on any session the machine's last completed roster does not list, including between a feed loss and the next completed roster, and never moves the hold to a successor session. Feed availability alone is not a complete roster, so a hold is not released while the roster is still arriving, and a machine that has never completed a roster refuses no claim. A browser adopts a replayed grant as its own only once the feed lists that session, or that sessionless launch, and stops renewing a lease the moment its session departs.

#### Scenario: Owner vanishes
- **WHEN** the lease owner's connection drops without an explicit release and the expiry bound elapses
- **THEN** a second client's claim succeeds and the state feed records the expiry

#### Scenario: Tabs share an owner
- **WHEN** a tab presents a stale epoch or an expired credential for a live lease
- **THEN** renewal and release are refused without changing the held lease
- **AND WHEN** a live sibling releases that exact lease, both tabs observe its release

#### Scenario: Session departs while its owner stays connected
- **WHEN** a client holds a session's lease and that session departs the feed while the client stays connected, for example through `/clear` in a Claude Code pane or the pane closing
- **THEN** the sidecar releases the lease and tells the holder and every other connection, a fresh subscription's held-lease replay no longer lists it, a later renewal or claim on the departed session is refused, no hold on it exists after its former expiry, and no browser tab adopts or renews it

### Requirement: Input requires the lease
The sidecar SHALL reject any send-input or free-form prompt for a session from a client that does not hold the current lease and epoch.

#### Scenario: Input without lease
- **WHEN** a client that never claimed the lease sends input to a session
- **THEN** the input is rejected with an explicit no-lease error and nothing reaches the PTY

### Requirement: Observation is outside the lease
Attaching to a pane and reading its output SHALL NOT require the lease; the lease governs input only, so any authorized client may watch a session another client owns, and releasing or losing the lease MUST NOT interrupt that client's view of the session.

#### Scenario: Watching a session owned by someone else
- **WHEN** a client attaches to a pane whose session lease is held by a different client
- **THEN** the attach succeeds and the watcher receives the pane's output, while any input the watcher sends is still rejected with a no-lease error

### Requirement: Demonstrated-red concurrency test
The lease implementation SHALL ship with an automated concurrency test that demonstrates the failure it prevents (a concurrent second writer being rejected) and this test MUST run in CI from the first commit that introduces the lease. A lease never observed failing closed is decoration.

#### Scenario: Red test gates the lease
- **WHEN** the lease's rejection path is deliberately disabled in a test fixture
- **THEN** the concurrency test fails, proving the guard is live rather than decorative
