## ADDED Requirements

### Requirement: Outbound-only per-machine connector
Each fleet machine SHALL run a connector beside its daemon that dials the sidecar outbound and holds one connection per session. The sidecar MUST NOT require an inbound path to any fleet machine, and the web client MUST NOT be given a machine's network address. The connector is new code outside the herdr fork.

#### Scenario: Machine behind outbound-only network
- **WHEN** a fleet machine can make outbound HTTPS connections but accepts no inbound connections
- **THEN** its agents are fully visible and drivable through the control plane, with every byte flowing over connections the machine itself opened

#### Scenario: One connection per session
- **WHEN** one session's pane floods output faster than the transport drains
- **THEN** backpressure applies to that session's connection alone and other sessions on the same machine continue unaffected

### Requirement: Adding a machine is configuration
The fleet SHALL be defined by a machine registry resolved through the config layer, and adding machine N+1 SHALL require only a registry entry and that machine's connector dialing in with its credential: no protocol change, no code change, no per-machine branch. A registry row SHALL name the machine's identity and the path to that machine's credential file, never a secret. Re-reading the registry SHALL NOT require a restart, and SHALL leave every machine the change does not affect connected.

#### Scenario: Third machine joins
- **WHEN** a new machine is added to the registry and its connector dials in with a valid credential
- **THEN** its agents appear in the control plane with no change to the sidecar, the contract, or the web client

#### Scenario: A machine is added while the fleet is live
- **WHEN** a row is added to the registry and the sidecar is told to re-read it
- **THEN** the new machine is admitted without a restart, the machines already connected keep their connections and their feeds, and the new machine reads as absent until its own connector dials in

#### Scenario: A registry with no uplink to dial
- **WHEN** a config names fleet machines and carries `sidecar.fleet.uplink` without a connector section
- **THEN** the sidecar composes and listens for those machines' outbound connectors without running a connector of its own; a config with neither `sidecar.fleet.uplink` nor the one-release `connector.uplink` fallback is refused and names `sidecar.fleet.uplink`

### Requirement: Machine absence is stated, not remembered
When a machine's connection is down the sidecar SHALL drop that machine's agents from the board and state the machine's absence explicitly in one line. It MUST NOT carry a remembered agent count or any other claim about the far side of a dead link.

#### Scenario: Machine goes unreachable
- **WHEN** a connected machine's connector drops and does not reconnect
- **THEN** its agents leave the board, the machine renders as absent in one line, and no stale per-agent state or count is displayed for it

### Requirement: Machine revocation
Removing a machine from the registry SHALL invalidate that machine's credential, terminate its live connections, and refuse its reconnection attempts with an explicit revoked error. A decommissioned or stolen machine MUST NOT remain an authorized node. Revocation memory SHALL be held behind a revocation store interface holding one document of the admitted and revoked credential hashes, so no secret is retained, and the store's contents SHALL be hashes only.

A revoked machine's connector SHALL stop dialing rather than retry: it terminates with a distinct outcome, and no other close or refused dial SHALL end its bounded reconnect.

#### Scenario: Machine revoked while connected
- **WHEN** the operator removes a connected machine from the registry
- **THEN** its connections are terminated, subsequent dials with its credential are refused with a typed revoked error, and the machine renders as absent

#### Scenario: A revoked machine's connector stops dialing
- **WHEN** a connector's leg is closed as revoked, or its dial is refused as revoked
- **THEN** that connector stops dialing and terminates with an outcome naming the revocation, while every other close and every refusal that names no reason keeps its bounded reconnect

### Requirement: The host has a declarative revocation command
`cairn revoke <node>` SHALL remove only the selected machine's row from current config under the install lock, retain its credential file and admission history, and return registry, sidecar teardown and balancer cleanup results separately. The host itself, the configured gateway, an unknown machine, every unresolved admission, an unqualified owned sidecar and a stopped sidecar SHALL refuse before publication. Self refusal SHALL precede platform qualification. A stopped sidecar SHALL name its exact start command.

Registry confirmation SHALL require the selected credential hash in the committed revoked set and absent from admissions by both hash and node. A rowless rerun SHALL identify that hash only from the retained credential or an admission record. Missing identity evidence SHALL report node absence separately from unconfirmed revocation and name the required evidence. Revocation SHALL save no attempts, config copies, teardown proof or writer gates. No saved config SHALL be restored. The narrow race with an out-of-band config edit after the last comparison is accepted.

After publication the command SHALL request reload. Validation or commit refusal SHALL retain desired config, report the refusal and never restart. If no commit is confirmed, restart SHALL require successful local validation of the current registry. Every new completion SHALL restart only the owned sidecar and verify that its old process is gone, a new process owns the same definition, config path and release, its health answers, and the store advances past the pre-restart generation with the selected hash revoked and absent from admissions. A receipt SHALL NOT prove teardown. Restart failure SHALL name the exact restart or start command. The restart interrupts uplinks and web sessions; the separate relay closes revoked streams within 5 s of commit.

A plain rowless, no-longer-admitted rerun SHALL read current cleanup evidence once without reloading or restarting. It SHALL report current registry evidence and may confirm balancer cleanup, but SHALL exit non-zero with teardown unconfirmed and name `cairn revoke <node> --restart-sidecar`. That flag SHALL perform and verify a restart in that run. A changed credential or restored row during a waiting command SHALL report changed membership without removing the replacement. Exceptions after publication SHALL reread config and store. Other host writers SHALL remain available after every completed or interrupted revoke.

With a configured `modelRelay`, the command SHALL wait for the restarted sidecar's key pass without a second reload. The pass SHALL prove store absence and live refusal on every configured balancer and every balancer named in the receipt. A changed gateway choice or unconfirmed cleanup SHALL preserve the registry and teardown verdicts and exit non-zero. Exit zero SHALL require registry removal, verified sidecar teardown and either cleanup confirmed by the restarted sidecar or no configured gateway.

#### Scenario: Revocation completes through a new owned process
- **WHEN** a host revokes one of two members
- **THEN** only its row is removed, its retained credential is revoked in the store, the owned sidecar restarts and passes verification, the former credential is refused, and the other member remains admitted

#### Scenario: Interrupted publication and a rowless rerun
- **WHEN** publication or reload is interrupted after the row is removed
- **THEN** a rerun reads current config and store, actively reconciles any uncommitted removal, requires `--restart-sidecar` to re-prove an already committed removal, and preserves intervening unrelated edits and later admissions

### Requirement: A member can request its own registry removal
Protocol 25 SHALL carry `connector.revoke.self` and `connector.revoke.self.reply` with a bounded request ID. The sidecar SHALL accept protocols 25 through 28; the connector SHALL offer exactly version 28. The host SHALL upgrade first, then members in any order. Members on 25 or 26 SHALL report the spawn relay unavailable. Members on 27 SHALL receive spawn replies without the trust outcome. A member upgraded before its host SHALL be refused at hello. Members SHALL roll back before the host. The host SHALL derive the target only from the authenticated control leg, ignore any node field in the frame, and reject session legs and repeated requests.

The host SHALL remove only that member's config row under the shared install lock and reload in process. The request SHALL arrive on the current control leg. Under the lock and before writing, the same node and credential generation SHALL still be admitted. A still-admitted member whose row is already absent SHALL receive the same durable removal check. Disk reads, mutation and reload SHALL serialize with other reloads, and a captured stale config SHALL NOT restore removed membership. A post-publication validation or commit refusal SHALL retain the edited config. An indeterminate commit SHALL seal admission and report unconfirmed.

A matching committed reply SHALL confirm only durable registry removal, with its store generation. The host SHALL release the install lock after the reload decision and queue the reply before revocation effects close the member's legs. Failed delivery SHALL NOT suppress those effects. The member MAY include its remaining budget in the request and its pending request ID on a redial. For a positive advertised budget, the host SHALL store a committed receipt even if the requesting leg closed or the advertised budget elapsed before commit. A refused redial SHALL include the receipt only for the matching request ID and the credential revoked by that request. The host SHALL cap the advertised budget at 30 seconds on its monotonic clock. A receipt for a commit within budget SHALL expire at the original deadline. A receipt for a later commit SHALL expire one capped budget after the commit. The receipt SHALL carry only the matching committed reply and SHALL grant no admission. The member SHALL allow a further 60 seconds after its 30-second reply budget to recover a matching committed result, with one 90-second ceiling for that request. A revoked close or redial without a matching reply or receipt SHALL remain unconfirmed. Sidecar replacement, relay teardown and balancer cleanup still require the host's rowless `cairn revoke <node> --restart-sidecar` proof.

#### Scenario: An authenticated member supplies another node's identity
- **WHEN** an admitted control leg requests self-revocation with a foreign node field
- **THEN** only the authenticated requester's row leaves the config, and a committed reply reports the durable registry generation before its legs close

### Requirement: Revocation outlives the sidecar process
Revocation memory SHALL survive a restart. The store SHALL keep one state document, holding the generation, the admitted credential hashes and the revoked credential hashes and nothing else, at a path resolved through the config layer, in a directory readable only by its owner. Each commit SHALL replace that document atomically, and SHALL be durable before admission is published or a reload is reported successful. The uplink SHALL refuse every secret until the sidecar has reconciled the document against the configured rows, so a machine removed while the sidecar was stopped is revoked before any dial is admitted. The socket may be listening in that window; what is closed is admission, and a dial arriving then is refused as unknown. A document that cannot be read, is truncated or is damaged SHALL NOT be read as an empty revoked set: the sidecar SHALL refuse connector admission, log the reason and the recovery step, and keep serving the browser. One sidecar at a time SHALL own a state directory, and a second SHALL refuse to start, naming the holder. The design SHALL name its own boundary: an actor able to delete the state directory can un-revoke, and no claim is made against that actor.

#### Scenario: A revoked machine dials after the sidecar restarts
- **WHEN** a machine is removed from the registry, the sidecar is restarted, and that machine dials with its old credential
- **THEN** the dial is refused with the typed revoked error, exactly as it was before the restart

#### Scenario: A machine is removed while the sidecar is stopped
- **WHEN** a machine's row is deleted from the registry while the sidecar is not running, and the sidecar is then started
- **THEN** that machine's credential is revoked during startup, before admission opens, and its connector terminates with the revoked outcome

#### Scenario: The state document cannot be read
- **WHEN** the state document is missing its contents, truncated, or otherwise unreadable at startup
- **THEN** no connector is admitted, the reason and the recovery step are logged, the browser continues to be served, and nothing is treated as unrevoked

### Requirement: A registry reload is validated, then committed, then applied
Re-reading the machine registry SHALL happen in one order, and reloads SHALL serialize so that a reload arriving during a reload is queued rather than interleaved. The sidecar SHALL validate the whole candidate registry with no live change: every row's credential file parses, its identity matches the row, no identity or secret appears twice, at most one row claims the sidecar's own daemon identity, and no row presents a secret already revoked. It SHALL then commit the complete next document to the revocation store, and only then apply the live effects: for a removed machine its absence is published, its feed unsubscribed, its timers and pending reads and observations cancelled, its connections terminated with the typed revoked close, and its identity freed for a later re-add; for a machine whose secret changed, only the connections of the previous credential are terminated; for an added machine, its feed source is registered, except the one row on the sidecar's own daemon identity, whose pane bytes come over its connector while its roster already comes from the sidecar's own daemon feed: that row registers no second feed source, and removing it revokes its credential and stops its pane observations while leaving that daemon feed subscribed.

#### Scenario: The sidecar's own host is watched and driven under one identity
- **WHEN** the registry holds one row whose identity is the sidecar's own daemon node id, and that machine's connector dials in
- **THEN** the row is admitted, no second feed source is registered for that identity, the browser sees one machine, its pane bytes arrive over the connector, and a control operation on it is served by the sidecar's own daemon leg

#### Scenario: A second row claims the sidecar's own daemon identity
- **WHEN** a reload names two rows whose identity is the sidecar's own daemon node id
- **THEN** the reload is refused as a duplicate identity, the previous registry stays live, and the admitted local credential is untouched

#### Scenario: A registry the sidecar cannot validate
- **WHEN** a reload names a credential file that is missing, an identity or secret that appears twice, or a secret that has been revoked
- **THEN** the previous registry stays live, no machine is revoked and no connection is terminated, the reload reports failure and the reason is logged

#### Scenario: The revocation store refuses the commit
- **WHEN** the revocation store rejects or has not yet accepted the next document
- **THEN** admission, feeds, connections and observations are unchanged, a dial arriving in that window is resolved against the document still committed, and the reload is reported successful only after the commit has landed

### Requirement: The terminal observation is pinned per session at a stated geometry
Each session's terminal leg SHALL be one observation of the machine's daemon, opened at the observer geometry the session was pinned to and independent of any human terminal watching the same pane. A geometry change SHALL be a re-observe in a strictly greater observation epoch whose first delivered frame is full, and a diff arriving before that full frame SHALL be dropped rather than forwarded.

#### Scenario: Two observers watch one pane at different sizes
- **WHEN** two observations of the same pane are opened at different geometries while a human terminal shows that pane at a third size
- **THEN** each observation receives frames sized to its own geometry and the human's terminal is unchanged

#### Scenario: A session is resized
- **WHEN** a session's observer geometry changes
- **THEN** the observation is reopened at the new geometry, the epoch advances, the first frame delivered in that epoch is full and carries the new geometry, and frames from the abandoned observation are rejected

### Requirement: The daemon protocol version is refused at runtime, not assumed
The connector SHALL carry the daemon client protocol version it was built against as configuration, and SHALL refuse an observation against a daemon whose handshake reports a different version rather than decoding frames on a guess. The fork commit whose framing the connector was tested against SHALL also be configuration, so the pin's provenance is recorded.

#### Scenario: The daemon speaks a different protocol version
- **WHEN** a connector pinned to one client protocol version handshakes with a daemon reporting another
- **THEN** the observation is refused with both versions named, and no observe request is ever sent

### Requirement: Pending output and re-observation are bounded per session
Each session SHALL bound its pending frame depth, its pending byte backlog, its re-observations per window, and its wait for a fresh full frame after a reset, all through the config layer. Crossing a bound SHALL produce a reset or a loud failure, never unbounded growth and never an indefinitely blank pane.

#### Scenario: One session floods while another stays responsive
- **WHEN** one session's pane floods output while a second session on the same machine stays quiet
- **THEN** only the flooding session's connection backpressures, the responsive session's frame latency stays under the configured ceiling, and each reset the flooding session takes is one epoch bump followed by a full frame with frames delivered after it

#### Scenario: A fresh full frame never arrives after a reset
- **WHEN** a session resets and its daemon sends no full frame within the configured wait
- **THEN** the session fails loudly and the client is told to reattach, rather than holding a blank pane open

### Requirement: Actions over the uplink settle exactly once
The sidecar SHALL execute spawn, input, keys, answer, kill, and directory listing on a fleet machine other than its own host by sending a typed request over that machine's control leg, and every such request SHALL settle exactly once: by a reply, by its deadline, by the leg's disconnect, or by the machine's revocation. A reply on a different leg MUST be rejected. A validated late terminal reply may resolve execution without changing the settled outcome. A mutation whose acknowledgement is lost SHALL settle as unknown and MUST NOT be replayed. An unknown reply is not evidence that execution stopped. A managed spawn retry with the same stable start ID SHALL read or reconcile the original outcome without resending the mutation. The sidecar remains the authorization authority and applies to each remote action the same policy it applies locally: spawn under the spawn policy before any session lease exists, directory listing as a read against the target machine's configured root, and input, keys, answer, and kill only under the current session lease and epoch. A mutation authorized under a predecessor lease or epoch SHALL be refused by the connector when its fence is stale at the pre-write check, and the sidecar MUST NOT let a successor take effect while a dispatched mutation's execution is unresolved. The connector SHALL hold a process-lifetime SQLite kernel lock at `<stateRoot>/node-<nodeId>.lock` and keep a `BEGIN IMMEDIATE` transaction open until release or process exit. The state root MUST be on a local filesystem because SQLite POSIX locks are not reliable on network mounts. Release SHALL keep the database file on disk, so older releases cannot start on a node after this release has created it until all newer connectors stop and an operator removes the file; release MUST NOT unlink it. The best-effort path identity monitor can detect an ordinary file replacement at its next check; its interval affects detection latency only, while the SQLite transaction decides ownership. `node:sqlite` exposes no file descriptor, so a replacement restored between checks can evade detection, and replacing the file can allow a second database to be locked. The connector refuses an old-release directory lock; stop every older connector, including one a supervisor manages, then remove the empty directory by hand. A nonempty directory is an error. Windows process-death release timing remains unmeasured. An execution is unresolved only while a connector that has observed the acknowledged fence may still issue it; a suspended predecessor's write does not hold an execution unresolved and MUST NOT block a successor's dispatch authority. Lease dispatch authority is scoped to the affected keys. The predecessor loses it when the lease change is recorded. Takeovers and lease changes that can race an unresolved write raise the machine fence, and the successor can send only after the connector acknowledges it. Independent grants and voluntary releases without a conflicting write can use the already acknowledged fence. Capabilities are advertised by the connector in its hello; the sidecar never infers a capability an older connector did not advertise.

#### Scenario: Remote spawn from the browser
- **WHEN** the operator spawns an agent on a machine whose connector advertises the spawn capability
- **THEN** the machine's connector creates the workspace and starts the agent under its own daemon, the sidecar reports the created identity from the feed as it does locally, and a lost create reply produces one workspace at most

#### Scenario: Machine disconnects with requests outstanding
- **WHEN** a control leg drops while requests are pending
- **THEN** unsent requests settle as refused, sent-but-unacknowledged mutations settle as unknown, and the client sees each outcome by requestId rather than a hang

#### Scenario: Older connector without the capability
- **WHEN** a request targets a machine whose connector hello did not advertise the action
- **THEN** the sidecar answers unsupported at once and the browser states that the machine cannot act yet

### Requirement: Every agent Cairn shows runs in the machine's headless herdr session
Each fleet machine SHALL name one headless herdr session in its config, and the connector (its feed and its actions), lane-start and web spawn SHALL all use that session, so every agent Cairn shows, orchestrators included, lives in it. No herdr client attaches to the headless session, so the web page alone sets a pane's size. A machine whose config names no session SHALL use herdr's default session. An agent in any other session on the same machine is not a Cairn agent and SHALL NOT appear in the fleet (design decision 22).

#### Scenario: Spawning from the web
- **WHEN** the operator spawns an agent on a machine whose config names a headless session
- **THEN** the agent's workspace is created in that session, and the connector's feed lists it

#### Scenario: A lane started from an orchestrator
- **WHEN** lane-start starts a lane on a machine whose config names a headless session
- **THEN** the lane runs in that session, with `PROCESS_LAUNCHED_BY_Q=1` in its pane environment and its parent recorded

#### Scenario: An agent in the operator's attached session
- **WHEN** an agent runs in a herdr session on the machine other than the configured headless session
- **THEN** it does not appear in the fleet, and no pane id from that session reaches the sidecar

### Requirement: Host processes run under OS supervision, and herdr hosts only agents
The sidecar, the web front end, the tunnel, the connector and the headless herdr server SHALL each run as its own OS-supervised process that restarts on failure (launchd on macOS, Task Scheduler on Windows, systemd on Linux), never inside a herdr pane. A Windows scheduled task for any of them SHALL carry no execution time limit (PT0S) through every re-registration, and a deploy preflight MUST fail when one carries any other limit. The headless herdr server SHALL check its agent environment at start (each agent CLI on PATH, the repository's Node version, `PROCESS_LAUNCHED_BY_Q=1`) and refuse to start naming what is missing (design decisions 20 and 22).

#### Scenario: herdr restarts on the plane host
- **WHEN** the herdr server on the host running the sidecar is restarted
- **THEN** the sidecar, the web front end and the tunnel keep serving without interruption, and the site stays reachable

#### Scenario: A task registered with the default time limit
- **WHEN** a deploy preflight runs on a Windows host where a Cairn scheduled task carries a time limit other than PT0S
- **THEN** the preflight fails naming the task and its limit, and the deploy does not proceed

#### Scenario: The headless server's environment is incomplete
- **WHEN** the headless herdr server starts and an agent CLI is missing from its PATH
- **THEN** it refuses to start and names the missing CLI, rather than starting a server that cannot launch that agent

### Requirement: A version mismatch between a connector and the plane is visible
The connector SHALL report its build and its protocol version in its hello, and when they do not match what the sidecar accepts, the web client SHALL show the machine as a version mismatch naming both versions, distinct from unreachable. A mismatched connector's agents SHALL NOT be shown as live.

#### Scenario: The plane is upgraded before a machine
- **WHEN** the sidecar is deployed with a protocol version a machine's still-running connector does not speak
- **THEN** that machine shows as a version mismatch with the connector's and the plane's versions, never as simply unreachable or as an empty machine

### Requirement: Every registered machine is shown, offline included
Every machine in the registry SHALL appear in the fleet whatever its state: connected, never connected, offline, revoked or version mismatch, each named. An offline machine SHALL carry no agent count or any other claim about its far side, consistent with the requirement that machine absence is stated, not remembered, and SHALL NOT be omitted from the fleet.

#### Scenario: A registered machine that never connected
- **WHEN** a machine is in the registry and its connector has never dialed in since the sidecar started
- **THEN** the machine appears in the fleet as never connected, with no agent rows and no count
