## ADDED Requirements

### Requirement: The gateway is chosen at install for the whole fleet
The user SHALL choose at install, once for the whole fleet, whether the fleet uses the model gateway. With the gateway, every requirement below SHALL apply. Without a gateway, install SHALL create no balancer containers. Connectors SHALL open no gateway ports, keep no relay streams and run no gateway probes. Claude Code and Codex launches SHALL use the target machine's own login for that CLI. The install-wide routing choice SHALL continue to apply to Claude and Codex. After Migration M, a new Gemini lane SHALL use the gateway if the gateway serves Gemini for the target machine, use the target's own Google sign-in if it does not, and be refused if the route is missing or uncertain while gateway service is expected. Before the user chooses, the runbook SHALL state the cost of each mode: the gateway needs Docker on the gateway machine and a gateway machine that stays awake; own logins need a login on every machine (design decision 17, operator re-ruling 2026-10-09).

#### Scenario: A fleet installed with the gateway
- **WHEN** the user chooses the gateway at install and later spawns an agent on any fleet machine
- **THEN** a Claude or Codex agent is launched with the gateway route, and the spawn refuses when the gateway cannot be reached

#### Scenario: A fleet installed without the gateway
- **WHEN** the user installs without the gateway and spawns an agent on any fleet machine
- **THEN** no gateway probe runs, the spawn form names the machine's own CLI login as the route before anything is sent, and the agent is launched on that login

#### Scenario: The runbook states the cost before the choice
- **WHEN** a tester reaches the gateway choice in the runbook
- **THEN** the runbook names Docker and an always-awake gateway machine as the gateway's cost, and a login on every machine as the cost of own logins

### Requirement: One gateway machine runs the balancers as containers
One fleet machine, named by a setting (the gateway machine), SHALL run the model gateway: TeamClaude for Claude Code and codex-lb for Codex. After Migration M, a gateway install that explicitly selects Gemini SHALL also run CLIProxyAPI v8.1.23 for Gemini and Antigravity CLI on the same gateway machine. The existing Claude and Codex selection remains the default. The install SHALL run its selected balancers as containers with their account stores on named volumes, under a restart policy, with ports bound to loopback only, the same way on Windows (WSL), macOS and Linux; its only per-OS check SHALL be that Docker is present, and it MUST stop with a message naming Docker when it is not. This requirement and those below SHALL apply only to a fleet installed with the gateway. A gateway SHALL install, run and accept client keys before it has an account, on the host or on another machine, and a later update SHALL ask for none and keep every account it has. A pool of one logged-in account SHALL be valid, so a single-account user who chooses the gateway is served through it like everyone else. Cairn SHALL make no routing decisions: it SHALL NOT add a routing policy, an account exclusion or a per-agent account pin, and which account serves a request SHALL stay the balancer's own rule (design decision 17).

#### Scenario: Docker is missing
- **WHEN** the install runs with the gateway option on a machine without Docker
- **THEN** it stops with a message naming Docker and creates no container

#### Scenario: The balancers survive a Docker restart
- **WHEN** Docker restarts on the gateway machine
- **THEN** the configured balancer containers come back with their credential stores, and their ports are reachable only on loopback

#### Scenario: A host's gateway without an account
- **WHEN** the host installs both gateways and nobody has signed in
- **THEN** both containers run, each accepts the host's client key and refuses a wrong one, and accounts can be added later

#### Scenario: A pool of one account
- **WHEN** the user chooses the gateway at install and logs in a single account on the gateway machine
- **THEN** agents on every fleet machine are served through the gateway by that account

### Requirement: CLIProxyAPI holds the Gemini upstream pool on the gateway machine

The configured Gemini V1 gateway machine SHALL run CLIProxyAPI as a Docker container like TeamClaude and codex-lb, through WSL Docker on a Windows gateway machine. Its upstream Gemini API keys SHALL be stored in a named Docker volume dedicated to CLIProxyAPI and SHALL be managed through its gateway-local authenticated management API. Management operations and the management credential SHALL stay off the member listener and inference relay. Production upstream credentials SHALL be API keys or the operator's own Google account (operator, Dec 24, 2026), signed in by the balancer's own Antigravity sign-in; a pool SHALL NOT hold both. At most one expendable Google AI Ultra OAuth account MAY be used in a separate test harness. It SHALL NOT enter the production pool. The CAI-5241 key store and CAI-5247 owner account SHALL remain outside the Gemini V1 path. The operator accepts that a lane with Docker daemon access can read the volume, the same exposure as TeamClaude and codex-lb.

The Dec 12 image probe used the digest-pinned CLIProxyAPI v8.1.23 image. Because an empty client key list permits keyless requests, install SHALL generate a random placeholder before the listener comes up. The placeholder SHALL stay unissued and remain in the list after the last machine key is revoked. The list SHALL never be empty while the listener is up. The balancer SHALL serve its management page on the gateway machine by default. The page file SHALL ship inside Cairn's release. Cairn SHALL put it, checked by its SHA-256, into a folder of the balancer's volume that the balancer cannot write to, before it turns the page on, and SHALL turn the balancer's page updates off, so the balancer never stores a page of its own. A new balancer SHALL start with the page off, and without that file the page SHALL stay off. An installed balancer SHALL get the page at the end of its next setup or update, or from `cairn model-gateway open gemini`, without a restart and with its keys, accounts and other settings unchanged. Before it turns the page on, Cairn SHALL ask through the relay whether the running connector refuses management itself, and SHALL leave the page off when it does not. A page step that fails SHALL print one line and SHALL NOT change the result of the setup, update or login. `cairn model-gateway close gemini` SHALL turn the page off, and a deploy that goes back a release SHALL run it first.

The gateway's end of every Gemini relay stream SHALL carry one request, and SHALL pass it only for the native Gemini calls Cairn's agents make, the paid Codex paths and `/v1/chat/completions`, compared as exact methods and raw paths. It SHALL send the request on with its query, its end-to-end headers and the calling machine's own client key unchanged, and SHALL set no limit on the body. It SHALL refuse every other path before the balancer sees it, whatever the calling machine filters. The gateway's end of every Claude relay stream SHALL pass only a CONNECT to `anthropic.com` or a subdomain on port 443, because TeamClaude relays to any private address a caller names, the other balancers included.

When another managed setting differs, Cairn's management reads SHALL refuse and name that setting. The open command SHALL then still open the page, so that the operator can put the setting back.

Cairn's own management SHALL run only through a digest-pinned helper sharing the CLIProxyAPI container's network namespace. `allow-remote` SHALL be on only so that the page works through the loopback port; every management request SHALL still need the management secret. The helper SHALL receive the management secret and request bodies on stdin. The gateway SHALL keep the plaintext secret in a separate owner-only file and SHALL never send it to members. The open command SHALL hand the secret to the clipboard on stdin, SHALL report it copied only after reading it back, SHALL keep it out of Windows clipboard history and cloud sync, and SHALL never print it, log it or pass it as an argument. CLIProxyAPI SHALL keep a bcrypt hash in `config.yaml`. Client and upstream key PUTs SHALL take effect without restarting the balancer and SHALL leave open streams for still-authorized machines running. Revocation SHALL close the revoked machine's relay streams.

#### Scenario: No machine key is enrolled

- **WHEN** the listener is up with an upstream key configured, before the first enrollment or after the last machine key is revoked
- **THEN** the placeholder remains in the client key list and a keyless `GET /v1beta/models` returns HTTP 401

#### Scenario: Management needs its secret and stays on the gateway machine

- **WHEN** a management request comes through the published port with the secret, through that port with a wrong secret, and through a member's relay stream
- **THEN** the first succeeds, the second returns HTTP 401, and the gateway's end of the stream refuses the third before the balancer sees it
- **AND** `config.yaml` holds a bcrypt hash after startup and after a PUT, and the original plaintext still authenticates after restart

#### Scenario: The balancer serves the pinned page

- **WHEN** the balancer starts or restarts, or someone opens `/management.html` on the gateway machine
- **THEN** it serves the file with the pinned SHA-256 and downloads no management page

#### Scenario: Keys change while a stream is open

- **WHEN** management updates the client and upstream key lists without revoking the machine using an open stream
- **THEN** both updates take effect without a restart and the open stream survives

#### Scenario: The Gemini balancer is recreated
- **WHEN** an authorized gateway operator recreates the Gemini balancer with its named volume after Migration M
- **THEN** CLIProxyAPI retains its production API-key pool and no member receives an upstream key

#### Scenario: A machine client attempts a management operation
- **WHEN** a member uses its Gemini client key on the inference path to attempt a management operation
- **THEN** it cannot read or change the pool
- **AND** a Claude stream that names the balancer's address, by CONNECT or by plain HTTP, is refused before TeamClaude sees it

### Requirement: A new install includes Gemini, and it leaves cleanly before a rollback

A new install SHALL default to the Claude, Codex and Gemini balancers. An update or a rerun SHALL NOT add a balancer the operator did not name, and a saved config that names none SHALL mean Claude and Codex. Before switching any node to a build without the Gemini parsers, rollback SHALL remove the Gemini balancer entry from host and member configuration and verify removal, or refuse the switch.

Live Gemini Docker, config and service changes SHALL wait for Migration M. Each live Gemini probe before Migration M SHALL use an isolated harness with a separate container name, throwaway volume, ephemeral loopback port and temporary state. It SHALL leave the live install, relay config and the Claude and Codex containers untouched.

#### Scenario: Rollback targets a build with older parsers
- **WHEN** the operator requests a flip-back to a build that cannot parse Gemini
- **THEN** Cairn verifies that the Gemini balancer has been removed from host and member configurations before switching, or refuses the rollback

### Requirement: A relay on the host carries each connection to the gateway machine
A relay process on the host, separate from the sidecar, under its own supervisor entry and its own tunnel hostname, SHALL accept one WebSocket per forwarded TCP connection from a fleet machine's connector, with no multiplexer, and SHALL check that machine's credential against the host's registry without calling the sidecar. It SHALL pair each client stream with one of the streams the gateway machine's connector keeps open outbound to the relay, so no machine opens an inbound port, and SHALL forward only to the configured balancer ports. It SHALL pipe bytes full duplex with bounded buffers, passing CONNECT and the Codex WebSocket upgrade through as bytes, and SHALL send WebSocket pings well inside 125 s, outside the forwarded bytes. While the gateway machine has no stream open, it SHALL refuse a client stream at once rather than queue it. While the gateway machine has streams open but none idle, it SHALL hold a client stream for a short bound (2 s by default) for the next idle stream, oldest first, and SHALL refuse it with its reason once the bound passes.

#### Scenario: A silent request survives the tunnel
- **WHEN** a model request stays silent for longer than 125 s through the real Cloudflare tunnel
- **THEN** the stream stays open and the reply arrives

#### Scenario: A non-gateway port
- **WHEN** a client stream asks for a port other than the configured balancer ports
- **THEN** the relay refuses it and forwards nothing

#### Scenario: The sidecar is down
- **WHEN** the sidecar is stopped and a registered machine opens a client stream
- **THEN** the relay checks the credential and serves the stream

#### Scenario: The gateway machine is offline
- **WHEN** a client stream arrives while the gateway machine has no stream open to the relay
- **THEN** the relay refuses it at once

#### Scenario: A burst larger than the idle pool
- **WHEN** a fleet machine opens 8 client streams at once against a gateway pool of 4 idle streams
- **THEN** every stream is served as the gateway machine replaces the streams it used, and none is refused

#### Scenario: No idle stream arrives in time
- **WHEN** a client stream waits longer than the bound with no idle stream arriving
- **THEN** the relay refuses it as `pool-empty` and logs the refusal with that reason

#### Scenario: Bytes are carried unchanged
- **WHEN** a random payload is echoed through the relay in both directions
- **THEN** the bytes out equal the bytes in for every stream

### Requirement: Revoking a machine cuts its model traffic
Revoking a machine SHALL close that machine's live relay streams as well as refusing its new ones, and SHALL invalidate its gateway client key, within a stated bound.

#### Scenario: A live stream at revocation
- **WHEN** a machine is revoked while one of its model streams is open
- **THEN** the relay closes that stream within the stated bound, refuses the machine's next stream, and its gateway client key is no longer accepted

### Requirement: Each connector serves local gateway ports and builds the launch route
On every machine other than the gateway machine, the connector SHALL listen on a loopback port per balancer and carry each accepted connection to the relay over its own WebSocket, using the machine credential; a closed relay connection SHALL close the local socket. On the gateway machine, the connector SHALL also keep streams open outbound to the relay and deliver each paired stream it lets through to its loopback balancer ports, and SHALL NOT require that machine's own agents to go through the relay. The connector SHALL build each agent's launch route on the spawned process only, never in its own environment: for Claude Code, `HTTPS_PROXY` set to its local port and TeamClaude's CA in `NODE_EXTRA_CA_CERTS`; for Codex, a `model_providers` entry whose `base_url` is its local port, with WebSocket support. For Gemini on the gateway route, the connector SHALL set `GOOGLE_GEMINI_BASE_URL` to the Gemini inference listener and `GEMINI_API_KEY` to a placeholder; the connector's local port adds the member's Gemini client key. Gemini uses no TLS interception or CA. No upstream provider credential SHALL be read, stored or logged on the way.

#### Scenario: Requests from another machine reach the gateway
- **WHEN** an agent on a fleet machine other than the gateway machine sends one Claude Code request and one Codex request over WebSocket
- **THEN** both are served through the relay by the gateway machine's balancers, and each balancer attributes its request to that machine's client

#### Scenario: A Claude started by hand
- **WHEN** Claude is configured for the gateway and the connector's gateway has started
- **THEN** one Claude port that no lane owns is open, `<state root>/claude-ingress-port` holds its number, and the connector adds the machine's key to a model tunnel through it

#### Scenario: The route stays on the spawned process
- **WHEN** the connector spawns an agent
- **THEN** the agent's process carries the launch route, and the connector's own environment does not

### Requirement: Every client presents its own gateway client key
Every client of the gateway SHALL present a gateway client key, because Docker's port publish hides the loopback peer from the balancer. Claude and Codex requests SHALL be attributed to each machine's own key in their respective balancers, and a request without a valid key SHALL be refused. A gateway client key SHALL never travel in fleet settings. Whether a machine holds its key, delivered at enrollment, or keys stay on the host and the relay adds them, is decided at task 14.1's approach gate for those balancers. Gemini SHALL authenticate with a separate client key per machine. Gemini is an explicit exception to per-machine usage attribution. Its gateway-local usage command SHALL report only by upstream credential and SHALL redact upstream keys before output or logging.

#### Scenario: Per-machine attribution
- **WHEN** two fleet machines each send a request through the gateway
- **THEN** the Claude or Codex balancer attributes each request to that machine's own key

#### Scenario: Two Gemini clients use the same upstream credential
- **WHEN** two fleet machines authenticate with separate Gemini client keys and CLIProxyAPI serves both through the same upstream key
- **THEN** the gateway-local usage command reports both requests under that upstream credential using a safe label without breaking usage down by machine

#### Scenario: A request without a key
- **WHEN** a request reaches a balancer with no gateway client key or an unknown one
- **THEN** the balancer refuses it

### Requirement: A spawn refuses when the gateway cannot be reached
Before launching an agent on a gateway route, the connector SHALL probe each hop between its local gateway port and the gateway: the relay, the gateway machine's outbound stream and the balancer. When any hop is down, the spawn SHALL refuse with one short line ("Model gateway unreachable"), and no agent process SHALL start. The probe SHALL NOT depend on the sidecar and SHALL NOT send a model request. A machine installed without the gateway SHALL run no probe. A Gemini Own-login launch SHALL run no Gemini gateway probe.

#### Scenario: One hop is down
- **WHEN** the relay is stopped, or the gateway machine's outbound stream is down, or the balancer container is stopped, and the operator spawns an agent from the web
- **THEN** the spawn form shows "Model gateway unreachable" and no agent process starts

#### Scenario: Every hop is up
- **WHEN** the relay, the gateway machine's stream and the balancer are all up
- **THEN** the spawn starts the agent with the gateway route
