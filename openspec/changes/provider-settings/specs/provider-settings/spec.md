## ADDED Requirements

The requirements on key storage, key revocation, saved policy and readiness are not scheduled. See "Not scheduled" in the proposal.

### Requirement: Settings offers no mode choice

The operator-only Providers section SHALL hold provider accounts, keys and endpoints and SHALL offer no CLI or API choice. No saved mode SHALL decide a launch route. A `provider-modes.json` file left on a host SHALL NOT be read or changed.

#### Scenario: The operator opens Providers
- **WHEN** the operator opens Settings
- **THEN** Providers shows the accounts and keys with no CLI or API choice

### Requirement: Settings saves provider API keys on the gateway host

An authenticated operator SHALL be able to add, replace or remove an owner-managed API-mode key in Settings. Gemini pool writes SHALL use the CLIProxyAPI management API on the gateway machine. One action is the exception to the rules below, for a Gemini key and for a paid Anthropic or OpenAI key: an operator signed in at the host’s own localhost address or through Cloudflare Access may paste it in Settings, the host passes it, without storing it, to the gateway machine as a plain field of its own action over wss, or ws to literal loopback, and one balancer alone keeps it. TeamClaude keeps an Anthropic key, CLIProxyAPI a Gemini or OpenAI key. That action is refused with transport debugging on, is never retried by itself, and puts the key in no log, error, address, argument or browser storage. A paid Anthropic or OpenAI key SHALL serve only a request that names it. For owner-managed keys, the browser SHALL encrypt the write payload to the pinned gateway owner key, submit once over same-origin HTTPS and clear the field. Dashboard ingress SHALL validate the operator session and origin and forward the sealed write and a signed, single-use operator authorization over mutually authenticated TLS. The gateway owner SHALL accept the write only after verifying the ingress identity and authorization bound to the exact write. The gateway owner alone SHALL decrypt it and keep one encrypted active key per covered provider. The store and decryption credential SHALL be inaccessible to the sidecar, connectors and lane accounts, including lanes on the gateway host. The sidecar, Settings reads and write acknowledgements SHALL receive only safe status and opaque revision data. The sidecar SHALL have no access to plaintext, operator credentials or the gateway's write authentication material. Browser storage, deployed config, fleet messages, lane files, lane arguments, lane environments and logs SHALL contain no provider key from Settings. Disabling a provider or selecting another mode SHALL preserve both credentials and sign-ins.

#### Scenario: The operator saves a key and reopens Settings
- **WHEN** the authorized operator saves a key and reloads the page after a gateway restart
- **THEN** Settings shows whether the key is configured and the value is absent from response bodies and local browser storage
- **AND** the gateway can read the encrypted key under its service identity

#### Scenario: A lane runs on the gateway host
- **WHEN** a real lane on the gateway host attempts to read the store or access its decryption credential
- **THEN** the lane account is denied both and a gateway-account control can read the disposable key

#### Scenario: A key write cannot be authorized or confirmed
- **WHEN** a key request lacks a valid operator authorization, comes from the wrong origin or service, is altered or replayed, has a stale revision or fails to commit
- **THEN** the gateway owner refuses without returning or logging the key
- **AND** a failed write reports failure and preserves the last confirmed credential when readable

### Requirement: A paid key waits in its balancer until an agent asks for it

A paid Anthropic key SHALL be kept in TeamClaude, switched off, and a paid OpenAI key in the Gemini balancer under a model prefix of its own. Settings SHALL never list or return the key itself. A request SHALL reach a paid key only when it names that key: by the account name (Anthropic) or by the model prefix (OpenAI). The balancer's `auto`, which picks any model it serves, SHALL never reach a paid key or an endpoint; Cairn SHALL store an entry that catches it before it stores either. A paid key SHALL never count as an account.

Settings SHALL add, list and remove the paid OpenAI key by its name, only where the gateway has the Gemini balancer. Before the key is written, forced model prefixes and the entry that catches `auto` SHALL be on and read back, and the key SHALL be written only over the settings that were read. Its name SHALL be free among every prefix in the balancer, whatever the capitals. Once the key was sent, no answer SHALL say it was not added. A removal SHALL count only once a fresh list lacks the key.

#### Scenario: Every subscription is used up
- **WHEN** a request that asks for no paid key arrives while every subscription is full
- **THEN** it does not reach the paid key, even after a restart or an update of the gateway

#### Scenario: A program asks the balancer for any model
- **WHEN** a request names the model `auto` while a paid key is stored
- **THEN** it gets an error and does not reach the paid key

### Requirement: One Grok account is claimed on the Gemini balancer

The operator SHALL be able to claim an existing Grok sign-in on the gateway. Cairn SHALL store and read back forced model prefixes and the guard for `auto` before setting and confirming `paid-grok`, zero request retries and disabled cooling on the credential. It SHALL refuse a claim if any provider group already holds `paid-grok`. New paid keys and endpoint names SHALL reserve `grok`.

Each list SHALL read the balancer again. A Grok account SHALL count as usable only when exactly one xAI sign-in is active, its claim and routing guards are confirmed, and it has a stable identity. Cairn SHALL report why the account is unusable and return only a digest of its identity, stable across token refresh and gateway moves. The gateway SHALL keep credential file names, account addresses and tokens local and out of Cairn logs. Removal SHALL be confirmed by a new list. Uninstall and gateway removal SHALL name the Grok account among what the Gemini volume deletion removes.

#### Scenario: A sign-in loses its claim
- **WHEN** a sign-in renewed on the balancer page loses any claim field
- **THEN** the list reports it as unclaimed and the operator can claim it again

#### Scenario: A request omits the Grok prefix
- **WHEN** a request arrives after the claim without naming a Grok model under `paid-grok/`
- **THEN** the request does not reach the Grok account

### Requirement: An agent keeps the paid key it was started on

Only a signed-in operator SHALL start an agent on a paid key, by a visible choice on the page. Every start, resume and restore of that conversation SHALL use the same key or be refused, and SHALL never go on with a subscription or with the machine's own login while Cairn can tell that the conversation is a paid one. A conversation on a subscription SHALL never move to a paid key by itself. The agent SHALL show that it runs on a paid key.

A Claude agent's port to a paid key SHALL be open only while the conversation open in that agent is recorded as one on this key. Two cases are outside this rule: a second Claude that the agent starts in its own shell uses the key that was chosen for the agent, and a paid conversation that somebody opens with `/resume` inside a subscription agent goes on with the subscription, because Cairn does not see it.

#### Scenario: A paid conversation is resumed after the key was removed
- **WHEN** the operator resumes it
- **THEN** the agent gets an error or the resume is refused, and no subscription answers

#### Scenario: Another agent resumes a paid conversation
- **WHEN** an agent asks Cairn to resume it with a new task
- **THEN** Cairn refuses and names Cairn Web as the place to do it

#### Scenario: A subscription conversation is opened inside a paid agent
- **WHEN** somebody opens it there with `/resume` and sends a prompt or a shell command
- **THEN** nothing reaches the paid key, the conversation is not recorded as a paid one, and one line says what to do
- **AND** `/clear` opens the port again for a new conversation

A paid Codex agent SHALL reach its key through one port of the machine, which passes only a model request whose model name carries that key's prefix, and that key's models in the model list. Its conversation SHALL be on the list before its pane is made. A Codex resume follows the list and the session file, which is looked for in the Codex home of the resumed agent. A file says paid when its provider is the paid one or its last model has a `paid-<name>/` prefix. With a key named in the list, the resume uses that key. With a list that can be read and holds no entry, it is refused when the file says paid, and otherwise goes on as before; a file that is not found or cannot be read leaves one log line without content. With a list that cannot be read, it goes on only when the file says not paid.

#### Scenario: A paid Codex agent picks another key's model
- **WHEN** a request names a model of another paid key, or a model with no prefix
- **THEN** the port refuses it and nothing reaches the balancer

#### Scenario: Neither the list nor the session file can be read
- **WHEN** a Codex conversation is resumed
- **THEN** the resume is refused with a reason of its own

#### Scenario: A paid conversation moves to another machine
- **WHEN** the other machine cannot confirm the record
- **THEN** Cairn offers no resume there

### Requirement: Key changes revoke the previous generation

For keys managed through Settings, the gateway SHALL persist the encrypted binding and increasing generation in one commit. Deletion SHALL retain the advanced generation with no key. At rotation or deletion commit, grants and open connections for the previous generation SHALL lose access. The gateway SHALL cancel old requests and close their streams, including CONNECT tunnels and WebSockets, before acknowledging the mutation. The sidecar SHALL invalidate readiness and unused launch authorizations for the old generation. Gateway dispatch SHALL check the durable generation even before the sidecar receives the change.

#### Scenario: A request follows rotation or deletion
- **WHEN** an old grant is used again after the key change commits, on the same keep-alive connection or a fresh one
- **THEN** the gateway refuses without contacting the provider and returns `provider-key-revoked` for recognized stale proof
- **AND** the old grant remains unusable after restart and after a new key is saved

### Requirement: Claude and Codex account actions write through to their balancers

The Claude and Codex rows SHALL list accounts held by TeamClaude and codex-lb respectively, using safe labels and sign-in state, and SHALL link each balancer's own page, which shows usage. Add, remove and re-login SHALL use the balancer's native account API over the host connection. The balancer SHALL remain the account owner. Re-login SHALL use the targeted sign-in flow and reuse agent-browser where qualified. The owner SHALL verify the same account before replacing credentials. Settings SHALL send no account email, upstream account identifier or provider token in reads, diagnostics or logs. Gateway client and review credentials SHALL have no account administration permission.

#### Scenario: The operator adds or removes one balancer account
- **WHEN** an authorized operator completes a supported account action
- **THEN** the owning balancer confirms the intended change and Settings reads back the resulting account list

#### Scenario: Re-login returns a different account
- **WHEN** a targeted flow returns a different identity or the attempt is stale, expired or already used
- **THEN** the owner refuses and keeps the existing account and its credentials

#### Scenario: A balancer action is unavailable
- **WHEN** the installed balancer lacks the required API or safe target binding, or its admin connection is down
- **THEN** Settings names the unavailable action and reports no mutation

### Requirement: Muse has one active account

The credential authority SHALL allow at most one active opaque binding for Muse. A native sign-in on another member SHALL require a verified match to the active binding. If equivalence cannot be proved, the operator SHALL explicitly replace the binding before selecting the new account. Replacement SHALL invalidate the old generation before admitting the new one.

#### Scenario: Two members try to bind different accounts
- **WHEN** two admitted members attempt to claim the same initial binding revision with different accounts
- **THEN** at most one account takes effect and the other request is refused

### Requirement: Readiness reflects current provider evidence

Settings and Fleet Health SHALL distinguish configuration, native sign-in, provider acceptance and stale evidence. A qualified adapter SHALL report authenticated inference success or authoritative auth denial for the matching provider, mode, target connection, lane attempt and credential generation. For Gemini gateway mode, readiness SHALL refer to the member route and client key. The sidecar SHALL expire evidence and invalidate it on disconnect, credential or route change, and auth denial. Opening or refreshing the view SHALL only read existing evidence.

#### Scenario: A configured key has no acceptance evidence
- **WHEN** an operator saves a key that has never been used for that binding
- **THEN** Settings shows it as configured and acceptance as unverified

#### Scenario: A member loses its verified context
- **WHEN** a member disconnects or its key generation changes before a result comes back
- **THEN** readiness is withdrawn and a late result for the old context cannot restore it

### Requirement: Host setup protects policy through activation and rollback

Host setup SHALL initialize policy once per deployment, preserving verified incumbent routes or explicit retirement. An initialized policy that cannot be read SHALL require authorized recovery under a launch hold. Recovery SHALL invalidate earlier selections and grants. Activation SHALL require current enforcement capabilities and a verified supervisor hold, and SHALL drain legacy launch ingress before reopening. The supervisor SHALL keep incompatible services stopped during rollback and restart.

#### Scenario: An incumbent route lacks proof
- **WHEN** a previously usable route has no authenticated proof of the same binding and billing
- **THEN** activation waits for qualification or explicit retirement

#### Scenario: Policy is lost after initialization
- **WHEN** initialized state is missing, malformed or belongs to another deployment
- **THEN** Settings reports policy unavailable and managed launches refuse until compatible recovery

#### Scenario: Rollback would lose enforcement
- **WHEN** a rollback would start a build that cannot enforce saved policy
- **THEN** managed launch services remain stopped across restart until compatible recovery

### Requirement: The gateway stores OpenAI-compatible endpoints in the Gemini balancer

A command on the gateway machine SHALL add, change, turn off, turn on, list and remove endpoints while the balancer runs. An endpoint SHALL have a name, a base URL, a key and at least one model. The name SHALL be lowercase letters, digits and hyphens, unique among endpoints, and none of `gemini`, `claude`, `codex`, `models` or a Gemini model name the gateway serves. A new or renamed endpoint SHALL also not be named `auto`, `cairn-auto-guard` or start with `paid-`; an older endpoint with such a name can still be renamed or removed. The entry that catches `auto` is stored as an endpoint, with every write of an endpoint or paid key, and no list of endpoints SHALL show it. No model of an endpoint SHALL equal the endpoint's name, because the balancer serves that one without a prefix. The base URL SHALL be an HTTP or HTTPS address without user information, query or fragment. Cairn SHALL refuse an incomplete or duplicate endpoint itself, because the balancer accepts some of them.

#### Scenario: An endpoint is added while the gateway runs
- **WHEN** the operator adds an endpoint with a name, base URL, key and model
- **THEN** the balancer serves it without a restart

#### Scenario: An endpoint is incomplete or its name is taken
- **WHEN** a field is missing or the name is reserved, malformed or already used
- **THEN** the command refuses and writes nothing

### Requirement: A request reaches an endpoint only by the endpoint's name

Every endpoint SHALL have its name as its model prefix, and the balancer SHALL have `force-model-prefix` on in its `routing` settings before an endpoint is written. A caller SHALL name an endpoint's model as `name/model`. A model name without a prefix SHALL not reach an endpoint, including after a Gemini request fails. This holds for the balancer's own `auto` too, which asks it to pick any model it serves: an entry that Cairn stores catches it. Lane ingress for Gemini SHALL keep passing Gemini model paths only. A machine's client key reaches every endpoint, because the balancer cannot limit a client key. An endpoint's models SHALL never make Gemini read as ready.

#### Scenario: Endpoints exist and the Gemini pool is empty
- **WHEN** the model list holds only endpoint models
- **THEN** Gemini reads as having no upstream credential

#### Scenario: An endpoint offers a Gemini model name
- **WHEN** an endpoint lists a model that the Gemini pool also serves and a caller asks for it without a prefix
- **THEN** only the Gemini pool serves the request

### Requirement: Endpoint writes keep what they do not change

The balancer writes the endpoint list only as a whole. Every write SHALL carry `If-Match`, and a conflict SHALL leave the other writer's list in place and be reported. A change to one endpoint SHALL keep every other endpoint and its stored key as they are. Adding, failing or removing an endpoint SHALL leave the Gemini keys and their limits unchanged, and Gemini key changes SHALL leave endpoints unchanged. A write whose reply is lost SHALL be read back, and reported as unknown when it cannot be read. A write from Settings that the balancer refuses as overtaken MAY be tried once more, after the entry is read again and found unchanged.

#### Scenario: Another write came first
- **WHEN** the list changes between the read and the write
- **THEN** the balancer refuses the write and the command says to run it again

### Requirement: Endpoint keys stay on the gateway machine

An endpoint key SHALL be entered and replaced only through the command on the gateway machine, at a hidden prompt. It SHALL never appear in arguments, output, errors, logs or any list that leaves the machine. A change of base URL SHALL ask for the key again, so a stored key is never sent to a new address. A gateway that names a Docker endpoint over SSH counts that Docker host as part of the gateway machine. Refusals SHALL not repeat a rejected value. A change that carries no key SHALL keep the stored key.

#### Scenario: The endpoints are listed
- **WHEN** the endpoint list is read
- **THEN** each entry carries its name, base URL, models and whether it is on, and no key
- **AND** a list for Settings also carries an opaque revision of each entry

### Requirement: Settings lists, renames, turns off and removes endpoints

Settings SHALL show each endpoint's name, base URL, models and whether it is on, and SHALL let the operator rename it, turn it off and on, and remove it. No request SHALL carry a key; for a new endpoint or a new key, Settings SHALL show the command to run on the gateway machine. A write SHALL name the revision the operator was shown. When the stored entry, its key included, is not that one any more, nothing SHALL be written, Settings SHALL say so and show the current list. A rename SHALL change only the name and the model prefix, and SHALL be refused when another endpoint or one of the entry's models has the name. A write whose outcome cannot be read SHALL be shown as not confirmed. A gateway without the Gemini balancer SHALL show no endpoints and no error.

#### Scenario: An endpoint is renamed
- **WHEN** the operator renames an endpoint
- **THEN** callers reach its models as the new name, with the same key

#### Scenario: A change was overtaken
- **WHEN** the entry was replaced, changed or removed after Settings showed it
- **THEN** nothing is written and Settings shows the current list

#### Scenario: An endpoint is turned off or removed
- **WHEN** the operator turns an endpoint off or removes it
- **THEN** its models are no longer served, and a removed endpoint's key is deleted

### Requirement: A failing endpoint is not locked

Cairn SHALL turn the balancer's cooldown off for every endpoint. A refused key or a failing server SHALL reach the caller as that error on each request, and SHALL not stop later requests.

#### Scenario: The endpoint refuses its key
- **WHEN** an endpoint answers 401 and the operator then replaces the key
- **THEN** the next request reaches the endpoint with the new key without waiting

### Requirement: Removing Gemini names the endpoints it deletes

Only an install with `--overwrite` and a `--model-gateway-kinds` list without `gemini` deletes Gemini's volume, and every endpoint key and paid OpenAI key with it; taking Gemini out in setup, or an install that lacks either flag, SHALL leave its container, volume and record entries. The gateway step SHALL save this order in the install record before its first Docker call; while the order is saved, any later install or `cairn model-gateway login` without Gemini among the kinds finishes the removal without the flags, and an install with Gemini among the kinds ends the order: on the host before the config is saved, on a member before the first Docker call. The line printed before the removal SHALL name the endpoints and the paid keys, also when the container is stopped, and the question that offers to drop Gemini SHALL mention them. When they cannot be read, it SHALL say that any endpoints and paid OpenAI keys are deleted; a list that can be read is still named. An uninstall that removes this volume SHALL say the same in its preview and before the removal.

#### Scenario: The operator takes Gemini out
- **WHEN** a host install with `--overwrite` and a `--model-gateway-kinds` list without `gemini` runs while endpoints are stored
- **THEN** it prints their names before it removes the container and volume
