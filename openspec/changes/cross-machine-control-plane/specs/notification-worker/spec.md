## ADDED Requirements

### Requirement: Notifications run in a supervised non-authority worker
The notification router SHALL run as a separate supervised process in one of two placements: plane-installed, in the tunnel's class on its configured fleet host, or standalone, as a system service in a dedicated container that holds only notification credentials and its own state. The sidecar remains the browser's sole server authority. The worker accepts source events and publishes only to the configured ntfy destination. It SHALL NOT admit fleet members, drive agents, acquire session leases, write the corpus or change fleet config. The browser has no route to the worker. The feed and uplink wire gain no notification fields.

The worker MAY own notification queue, acceptance receipts and duplicate records in the configured notification state directory, plus its service-account lock at `~/.local/state/cairn/notification-lock.db` under the service account's home. That lock prevents concurrent workers only within its service account. Plane-installed mode SHALL run only on the explicitly configured host node. A malformed notification block SHALL fail the worker with a named reason while the sidecar and connector continue to load their configuration.

Standalone mode SHALL run only in its designated deployment. It reads a notifications-only file holding the plane block's settings without `hostNodeId`, and holds no plane credential. Its bind address SHALL belong to its container, and its state directory SHALL resolve inside the service's state root. A missing, unreadable, empty, malformed or invalid standalone file SHALL fail the worker with a named reason and never fall back to the plane config. Exactly one deployment SHALL be active: while the standalone router is installed, no Cairn host carries a notifications block, and the installer refuses to activate when one does or cannot be checked. Neither placement recovers a webhook that a source sent while the listener was down.

#### Scenario: Notification service is unavailable
- **WHEN** the notification worker is stopped, misconfigured, or unable to reach ntfy
- **THEN** plane readiness and browser WebSocket control continue independently

#### Scenario: Notification configuration changes
- **WHEN** only notification configuration changes
- **THEN** only the notification service is replaced, without restarting the sidecar or connector

#### Scenario: Standalone configuration is unusable
- **WHEN** the standalone file is missing, unreadable, empty, malformed or invalid, or carries `hostNodeId`
- **THEN** the worker exits nonzero with a named reason, posts nothing and does not read the plane config

#### Scenario: Standalone placement is wrong
- **WHEN** the bind address does not belong to the container, the port is occupied, or the state directory resolves outside the state root
- **THEN** the worker fails with a named reason before it accepts any event

#### Scenario: A second worker starts under the same account
- **WHEN** a second worker starts under the service account while one is running
- **THEN** it fails as already running and the first keeps serving

#### Scenario: The standalone worker crashes
- **WHEN** the standalone worker process exits
- **THEN** its supervisor restarts it after a delay with no start limit, and events queued before the exit are delivered after the restart

#### Scenario: The standalone container reboots
- **WHEN** the standalone container restarts
- **THEN** the container and the service start at boot and the listener answers again without a hand step

### Requirement: Source events enter only through the private LAN listener
The worker SHALL bind a distinct port to a private LAN IPv4 address, never directly to a browser tunnel or public hostname. Because Inbox Zero requires HTTPS, its email webhook MAY reach the LAN listener through a path-limited HTTPS tunnel hostname. The tunnel ingress SHALL forward only `/webhooks/email` to the listener and return 404 for every other path on that hostname. The email source's `X-Webhook-Secret` SHALL be the only authorization gate on that path; the listener SHALL compare it in constant time before reading the body, parsing JSON, or writing queue or duplicate records. Each enabled source SHALL use a distinct secret in the header it supports: `Authorization` by default, or `X-Webhook-Secret` for Inbox Zero. Request duration, connection count, body size, queue bytes, retries, concurrency, logs, and duplicate retention SHALL be bounded.

#### Scenario: Invalid authorization
- **WHEN** a webhook omits its configured secret header or uses the wrong secret
- **THEN** it receives 401 and creates no queue write or ntfy publish

#### Scenario: Inbox Zero email source through the HTTPS tunnel
- **WHEN** Inbox Zero sends its distinct secret in `X-Webhook-Secret` to the path-limited HTTPS hostname
- **THEN** ingress forwards only `/webhooks/email`, returns 404 for other paths, and the listener authenticates with that secret before reading the body

#### Scenario: Authenticated malformed event
- **WHEN** an authenticated webhook carries invalid JSON, an oversized body or an invalid event
- **THEN** it receives a client error and the worker continues serving other requests

### Requirement: Acceptance and display remain distinct
A 2xx webhook response SHALL mean the event is durably queued. Only a 2xx ntfy publish SHALL count as ntfy acceptance. Neither response proves the notification displayed on the phone or glasses. Retries after an ambiguous network failure MAY publish the same alert again when ntfy offers no receiver-side duplicate suppression. A failed acceptance-receipt write after an ntfy 2xx MAY leave the event queued and cause another publish after a worker restart, so delivery is at-least-once.

An event with a repeated source ID in the same source and account SHALL be suppressed for 24 hours. A distinct event naming the same source, account and thread ID within ten minutes SHALL fold into the first notification. Retention SHALL use the worker's acceptance clock. Sources without a stable thread ID receive source-ID suppression only. Rule drops and duplicate suppression SHALL return explicit non-2xx responses.

#### Scenario: ntfy refuses a publish
- **WHEN** ntfy returns a non-2xx status
- **THEN** the worker records a failed attempt and retries with bounded backoff, never reporting ntfy acceptance
