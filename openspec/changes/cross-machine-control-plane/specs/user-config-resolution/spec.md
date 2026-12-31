## ADDED Requirements

### Requirement: Externalized facts resolve through the config module
Every externalized fact in V1 code (filesystem locations, hostnames, tunnel names, API keys, CLI credentials, account identifiers) SHALL resolve through the config-resolution module whose schema lives in `@cairn/contract`. A lint/CI guard MUST fail on literal home paths, hostnames, or key material outside that module, and the guard MUST be proven on a deliberately illegal fixture before it is trusted.

#### Scenario: Hard-coded path outside the module
- **WHEN** a source file outside the config module contains a literal home directory path or hostname
- **THEN** the guard fails CI naming the file and the literal

#### Scenario: Guard proven red
- **WHEN** the illegal fixture branch carrying a hard-coded credential reference is pushed
- **THEN** CI goes red on the config guard, demonstrating it is live

### Requirement: User-owned config with loud absence
Configuration SHALL live in a user-owned file at a documented location, validated against the contract schema at startup. A missing required value MUST produce a setup error naming exactly the missing keys; identity-bearing values (hosts, credentials, account identifiers) MUST never fall back to silent defaults.

#### Scenario: Missing required key
- **WHEN** the sidecar starts without a required config value
- **THEN** it exits with an error naming the missing key and the config file location, rather than starting degraded with an invented value

### Requirement: Cairn never reads, stores or logs provider credentials
Provider accounts (Claude, OpenAI) SHALL be logged in on the agent CLI or in the model gateway's balancers on the gateway machine (the `model-gateway` capability), never through Cairn. Cairn SHALL NOT read, copy, store or log a user's provider credentials anywhere: not in a sidecar-side store, not in wire messages, not in fleet settings, not in logs, and not in any artifact the web client can read. A launch route SHALL carry a gateway client key and never a provider credential; a gateway client key is not a provider credential. There are three exceptions. The first is a Gemini, Anthropic or OpenAI API key the operator pastes in Settings: one operator-only action carries it to a balancer on the gateway machine, which alone keeps it (`provider-settings`). TeamClaude keeps an Anthropic key, CLIProxyAPI a Gemini or OpenAI key. The second exception is a move of the gateways to another machine that the operator has confirmed: the gateway stores and sign-ins, with the gateway client keys they hold, MAY cross once, sealed for the new machine only, from the old gateway machine to the new one. No machine in between stores them, and nothing of them goes into a log. The third exception is the on-demand Muse limit read. A helper on the gateway machine reads `dca_token` from CLIProxyAPI's read-only auth volume and uses it only in the fixed Meta request. It discards the returned key. Only normalized percentages, window timestamps and fixed statuses may leave the gateway for this reading. Gateway client keys still never travel in fleet settings. The config schema SHALL carry no agent credential location. A Cairn process that loads a config still naming `agentRuntimeCredentials` SHALL ignore the key, whatever its value, and SHALL write a warning to stderr naming the key and the config file and never the value; a process that loads the config on every call SHALL emit the warning once per process lifetime. The warning SHALL NOT tell the operator to remove the key, because processes of the previous release and a rollback to it still require it. Host install and admission refuse an existing config that names the key, naming the key and the file. Member install preserves the entry exactly as written in the member config and its private rollback copies, ignores its value for every decision, and never removes it. The entry stays for previous-release processes and rollback, until a wipe and reinstall on a machine where no previous-release process still reads the file. No code in this or a later release may read its value; the source guard and member invariance property enforce that boundary. This replaces the sidecar-side credential store the change carried until 2026-09-27 (design decision 21).


A private rollback copy preserves bytes already held by the user, beside the config with the same privacy. It has no reader and is not a credential store. The general prohibition on reading, copying, storing or logging provider credentials is unchanged.

#### Scenario: A running release loads a config that still names the removed credential store
- **WHEN** the sidecar, the connector or an MCP server loads a config file containing `agentRuntimeCredentials`
- **THEN** it starts with the key ignored and writes one warning to stderr naming `agentRuntimeCredentials` and the config file location, carrying no part of the key's value

#### Scenario: Host install or admission finds the removed credential store
- **WHEN** host install or admission finds an existing config that names `agentRuntimeCredentials`
- **THEN** it refuses to proceed, naming the key and the config file location

#### Scenario: Member install finds the removed credential store
- **WHEN** member install finds an otherwise valid member config naming `agentRuntimeCredentials`
- **THEN** it plans normally, keeps the entry unchanged in the file, and never uses its value
- **AND** a content-changing pass first saves the private, verified rollback copy of the config

#### Scenario: Credential isolation from the wire
- **WHEN** the full wire contract is enumerated
- **THEN** no message type carries agent-runtime credential material, and no config key names a place Cairn keeps it

### Requirement: The agent route is stated before spawn
Every spawn's route SHALL follow the mode the fleet chose at install (the `model-gateway` capability, design decision 17). In a fleet installed with the gateway, the route SHALL be the model gateway route that the target machine's connector builds, and a spawn SHALL refuse when the gateway cannot be reached rather than fall back to the machine's own CLI login. In a fleet installed without the gateway, the route SHALL be the target machine's own CLI login, with any launch route that machine's config names (below), and the connector SHALL run no gateway probe. Before a spawn is sent, the web client SHALL show which route the agent will use and the billing it implies, and SHALL warn when a fresh pane of the target machine's herdr server carries `ANTHROPIC_API_KEY`, because that variable moves Claude Code to per-token billing. The route SHALL be reported by the target machine, never inferred by the browser (design decision 18). Where a machine's config names a launch route (a Claude Code settings file or a Codex model provider name, task 10.8), the connector SHALL add it to every launch of that CLI, SHALL refuse the launch when the route is unusable rather than fall back, SHALL read the settings file only to check that it is a JSON object of at most 64 KiB whose `env` block, when present, is an object of strings, SHALL NOT keep, log or send its contents, and SHALL NOT interpret what the route does with credentials; whether such a route stays beside the gateway route is decided at task 14.2's approach gate.

#### Scenario: The gateway route is shown before spawn
- **WHEN** the operator opens the spawn form for a machine whose connector reports the model gateway route for the chosen CLI
- **THEN** the form names the gateway route before anything is sent

#### Scenario: The machine's own login is shown before spawn
- **WHEN** the fleet was installed without the gateway and the operator opens the spawn form for a machine
- **THEN** the form names the machine's own CLI login as the route before anything is sent, and the spawn starts the agent on that login with no gateway probe

#### Scenario: The gateway cannot be reached
- **WHEN** the fleet was installed with the gateway and the operator spawns an agent on a machine whose path to the model gateway is down
- **THEN** the spawn refuses with a short reason and no agent process starts, and the machine's own CLI login is not used instead

#### Scenario: A launch route is configured
- **WHEN** a machine's config names a launch route for Codex and the operator spawns a Codex agent there
- **THEN** the form names the route's label before spawn, and the agent process is started with the route's arguments

#### Scenario: A stray API key in the launch environment
- **WHEN** a fresh pane of the target machine's herdr server has `ANTHROPIC_API_KEY` set and the operator selects Claude Code
- **THEN** the form warns that the agent will bill per token through that key, before the spawn is sent

### Requirement: Each agent CLI is on the PATH of every Cairn service that launches agents
Every supervised Cairn service that starts or checks agents (the connector and the headless herdr server) SHALL run with a PATH that contains the directory of each agent CLI the machine offers, resolved when the service is registered. Registering such a service MUST refuse, naming the missing CLI, when a CLI cannot be resolved, rather than writing a PATH without it. After start, the connector SHALL report each agent CLI it found, so a missing one is visible rather than a spawn form that silently loses a model.

#### Scenario: The CLI lookup fails during registration
- **WHEN** a service is registered from a shell in which `codex` or `claude` cannot be resolved, while the available agent kind is offered
- **THEN** registration fails naming the missing CLI, and no service definition is written with a PATH lacking it

#### Scenario: The connector starts without a CLI
- **WHEN** the connector starts and cannot find an agent CLI on its PATH
- **THEN** it reports that CLI as missing in its hello and its log, and the spawn form for that machine states the CLI is unavailable
