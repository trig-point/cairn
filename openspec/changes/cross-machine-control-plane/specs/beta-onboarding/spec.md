## ADDED Requirements

### Requirement: One install command with a host or member role
A tester SHALL set up each machine with one command, `cairn install`, that takes a role: `host` for the machine that serves the sidecar, the web front end, the tunnel and the canonical corpus, or `member` with the host's uplink address for every other machine. The install SHALL write the machine's config through the contract schema, register the host services as OS-supervised processes on macOS; support Linux host installation only after a real systemd user smoke through readiness, rerun and foreign-definition refusal, otherwise refuse before writing; defer Windows host installation to CAI-2224; register the backup job in the first host-install PR on macOS only, and print, as a numbered checklist, each step it cannot do itself (creating the tunnel and its two hostnames, the Access application on the browser hostname, the corpus deploy key on GitHub). A member install SHALL mint the machine's connector credential locally, show the comparison code and wait for approval in the host's browser. It SHALL keep redialing with the same credential for ten minutes from the first pending acknowledgment, and report `admitted` only after the sidecar confirms admission. Only an explicit `--print-admit-line` SHALL print the one `cairn admit` command for the host and use the 60-second terminal wait. The credential SHALL remain reusable; the approval window SHALL NOT imply that the credential expires or is single-use. The install SHALL refuse to run under a Node version other than the repository's pinned one.

#### Scenario: A host install
- **WHEN** a tester runs `cairn install --role host` on a clean machine
- **THEN** the machine's config is written, the host services are registered and running under the OS supervisor, the sidecar passphrase is printed once, and the checklist of manual Cloudflare and GitHub steps is printed

#### Scenario: A member joins
- **WHEN** a tester runs `cairn install --role member` with the host's uplink address and approves the matching comparison code in the host's browser
- **THEN** the member reports `admitted` and appears in the fleet

#### Scenario: Wrong Node version
- **WHEN** the install runs under a Node version other than the repository's pinned one
- **THEN** it refuses before writing anything, naming both versions

### Requirement: Guided setup asks questions and does every step a program can do
A tester SHALL set up each macOS or Windows machine by starting one bootstrap and answering questions: whether this is the host or a fleet machine, the machine's node ID (the name it goes by in the fleet), whether it runs Claude Code, Codex or both, which model gateways the fleet uses (Claude, Codex, Gemini or none) and which machine runs them, and on the host the domain, the hostnames, the email allowed into the web app and the corpus repository. Setup SHALL ask the role, agent and gateway questions before checking prerequisites. It SHALL list every missing Git, GitHub CLI, macOS Command Line Tools, selected agent CLI, local gateway Docker and Windows Visual C++ runtime prerequisite together with where to get each, exit non-zero, and install none of them. Setup SHALL show the answers for confirmation before changing anything, then perform every step a program can perform, including installing Cairn-managed Node, herdr, cloudflared and mcp-mux without administrator rights, creating the Cloudflare tunnel, DNS records and Access application through Cloudflare's API from one token the tester creates through a prefilled link, creating the corpus repository and its deploy keys, and running the host or member install. It SHALL stop only for steps a person must do (operating-system approvals, on the host the setup of a gateway on another machine, approving a member in the browser, or running the terminal admission command only with the explicit fallback, the final browser check), each with one plain instruction, and SHALL check the result before continuing. Running setup again SHALL skip every step whose result is already in place. On the machine that runs the gateway, setup SHALL ask for no account, code, password or key. It SHALL call the gateway ready only when each chosen container runs, is healthy and is Cairn's, the certificate is saved and every gateway accepts this machine's client key. When another machine runs the gateway, the host's setup SHALL also wait until every gateway accepts that machine's current key (CAI-6887). It SHALL wait for that key in a visible step with a limit; at the limit it SHALL say what to do and keep what it installed. A full setup and the connect part SHALL end with the address of Settings, where accounts are added; with Gemini among the gateways a last line SHALL name the command that adds its key, and with Gemini alone setup SHALL not name Settings (CAI-6888). The install part alone SHALL name the connect part instead (CAI-6940). The host SHALL end with one join line that a fleet machine's setup takes instead of asking for the host's values again. A bootstrap started from a downloaded ZIP SHALL install the commit the ZIP was built from, and SHALL never build in or change a checkout it did not create; when one is in its way it SHALL stop and name that folder, its commit and the fix (CAI-3191). Setup SHALL never write a secret to its saved answers; default output SHALL omit the machine credential, and printing the terminal admission command SHALL require `--print-admit-line` (operator ruling 2026-10-18: a good setup process is a requirement for Web V1). Setup SHALL record each GitHub deploy key it creates (repository, key ID, title, public key, node ID and role) in the machine's own state, and SHALL never record a key it found already in place; it SHALL refuse a key with this machine's public key that GitHub lists under a title other than this node's corpus or snapshot title (CAI-3238). After an uninstall, setup with the same node ID SHALL reuse that node's Cloudflare tunnel when Cloudflare reports it down or inactive with no connections, checked again just before setup takes it over, naming its ID and, if Cloudflare reports it, when it was last connected, and SHALL point a setup hostname's DNS record at the current tunnel when the tunnel it named no longer exists; it SHALL refuse a tunnel with a live connection and a record that names another existing tunnel.

#### Scenario: A tester sets up a host
- **WHEN** a tester starts the bootstrap on a clean macOS or Windows machine, chooses host and answers the questions
- **THEN** the tester supplies the listed prerequisites before continuing; the remaining actions are operating-system approvals, creating the Cloudflare token from the prefilled link and the final browser check; setup ends with the web app reachable through Access and prints a join line for fleet machines

#### Scenario: A host runs the gateway and has no account
- **WHEN** a tester sets up a host that runs both gateways, with no saved sign-in
- **THEN** setup asks nothing about accounts and its last line names Settings

#### Scenario: A rerun meets installed gateways
- **WHEN** a tester confirms the saved answers, or an answers file does not name an installed Gemini
- **THEN** the installed gateways, or that Gemini, stay in the fleet and setup says so when the answers differed

#### Scenario: The gateway key does not come
- **WHEN** no gateway accepts this host's client key before the limit
- **THEN** setup stops at the gateway step, says to rerun it in a few minutes, and leaves the containers running

#### Scenario: A tester adds a fleet machine
- **WHEN** a tester starts the bootstrap on another machine and gives it the host's join line
- **THEN** setup installs the member without asking for the host's values again, shows the comparison code, waits for the tester to approve the matching machine in the host's browser, and continues only once the sidecar confirms admission

#### Scenario: A downloaded bootstrap meets an older checkout
- **WHEN** a tester starts the bootstrap from an extracted ZIP of commit X and the `cairn` folder in the home folder already holds a Cairn clone the bootstrap did not create
- **THEN** the bootstrap stops before changing that clone, naming its folder and commit and saying to rename or move it; with that folder moved aside, a rerun installs X

#### Scenario: Setup is interrupted
- **WHEN** a step fails or the tester stops setup partway and later runs it again
- **THEN** setup skips every step whose result is already in place and resumes at the first one that is not

#### Scenario: A host is set up again after an uninstall
- **WHEN** a tester uninstalls a host, deletes none, some or all of the Cloudflare tunnel, DNS records and Access application that uninstall named, and runs setup with the same node ID and hostnames
- **THEN** setup passes the tunnel, DNS and Access steps without the tester changing anything in Cloudflare, and refuses instead when the tunnel has a live connection or a record names another existing tunnel

### Requirement: The install asks whether the fleet uses the model gateway
The runbook starting at `docs/wiki/onboarding.md` SHALL present the model gateway as a choice the tester makes once for the whole fleet, before the first machine is installed, and SHALL state each mode's cost: the gateway needs Docker on the gateway machine and a gateway machine that stays awake, or no fleet machine can reach a model; own logins need the tester to log in to each chosen installed agent kind on every machine that spawns agents. With the gateway, the install SHALL set up the balancers on the gateway machine and say how to add accounts (the `model-gateway` capability). Without it, the install SHALL create no balancer container and no gateway configuration on any machine, and SHALL NOT check for Docker (design decision 17, operator re-ruling 2026-10-09).

#### Scenario: A tester chooses own logins
- **WHEN** a tester installs every machine without the gateway option
- **THEN** no install checks for Docker or creates a balancer container, and each machine's agents run on that machine's own CLI login

#### Scenario: A tester chooses the gateway
- **WHEN** a tester installs the gateway machine with the gateway option on a machine with Docker
- **THEN** the install runs both balancers and says how to add accounts, and the other machines are installed to reach the gateway

### Requirement: The install covers every setup problem a tester would hit
Every entry of the running onboarding findings list that applies to a tester SHALL be handled by the install or stated in the runbook starting at `docs/wiki/onboarding.md`, with the command, the expected output and the failure it is blind to. That includes at least: that setup neither signs herdr nor asks for Screen Recording, and that an agent taking screenshots in herdr needs Screen Recording for herdr, which the optional `cairn sign-herdr` keeps across upgrades and which refuses by name with the manual steps when the login keychain is locked or unusable; `PROCESS_LAUNCHED_BY_Q=1` in herdr pane environments so Kiro, Amazon Q or Fig shell hooks cannot wrap agent shells; the Claude Code permission allowlist that lets an orchestrator start lanes, presented as an explicit opt-in with its consequence stated; the pinned Node and pnpm; renewing an expired Cloudflare Access ssh login, and telling a DNS lookup blip from an expired token; sending multi-line PowerShell over ssh with `-EncodedCommand`; keeping pane shells out of the release directory on Windows; keeping WSL alive from the Windows side; never running `herdr client` commands over ssh or in scripts; and which machine hosts the review and research MCP, chosen by the tester. Entries specific to the operator's machines (the AdGuard proxy, a Jamf-managed Mac) are out of scope.

#### Scenario: A new finding is recorded
- **WHEN** a setup problem a tester would hit is added to the onboarding findings list
- **THEN** the change that closes it either handles it in the install or adds a runbook entry naming the command, the expected output and the failure it is blind to

### Requirement: The install needs at least one agent CLI on the service PATH
The install SHALL resolve Claude Code and Codex for the account the services run as. It SHALL accept either CLI alone or both and record the installed kinds. When neither resolves, it SHALL refuse before writing anything, naming both CLIs. After the services start, the connector SHALL report only installed Claude Code and Codex kinds, defaulting to both when the installed-kinds service environment value is absent. The install SHALL require every reported installed kind to be present and fail naming any missing kind. At least one reported kind must be present. It SHALL label a CLI as present, never as logged in, unless a real authenticated check ran; Cairn never reads the CLI's credentials.

#### Scenario: One agent CLI is installed
- **WHEN** the service account can resolve only Claude Code or only Codex
- **THEN** the install succeeds and records only that kind

#### Scenario: Neither agent CLI is installed
- **WHEN** neither Claude Code nor Codex resolves for the service account
- **THEN** the install refuses before any write, naming both CLIs

#### Scenario: A recorded kind is not reported present after start
- **WHEN** the services start but the connector does not report an installed kind present
- **THEN** the install fails naming that kind, even though the services are running

### Requirement: Cairn runs cleanly with no corpus, and a new user can bootstrap one
A deployment with no corpus configured SHALL run the fleet and agents normally and SHALL show a distinct no-corpus state on the corpus screen and in corpus tool responses, never an error that reads as a broken corpus and never a fallback to another tree. A tester SHALL be able to create a corpus from a template (the layout and the conventions file, nothing else) in their own private GitHub repository with one command that also writes the canonical corpus block into the host's config.

#### Scenario: No corpus configured
- **WHEN** a tester opens the corpus screen on a deployment with no corpus configured
- **THEN** the screen says no corpus is configured and how to create one, and the fleet screen works as usual

#### Scenario: Bootstrapping a corpus
- **WHEN** a tester runs the corpus bootstrap against an empty private repository
- **THEN** the repository holds the template layout and conventions file, the host's config names it as the canonical corpus, and a document written through the MCP afterwards lands in its inbox

### Requirement: One person and one repository per deployment
A deployment SHALL serve one person and one corpus repository. The host install SHALL write exactly one corpus repository into config, and its checklist SHALL tell the tester to create the Access policy for their own identity only. A second person gets their own deployment; no V1 surface partitions one deployment between people.

#### Scenario: The host checklist
- **WHEN** a host install completes
- **THEN** the checklist names the single corpus repository configured and instructs an Access policy for the tester's own identity only

### Requirement: Uninstall removes what install added and names what it could not
`cairn uninstall` SHALL remove everything `cairn setup` and `cairn install` created on the machine, on macOS, Linux and Windows: services, config and its backups, setup answers, machine credentials, keys, tunnel credentials, gateway keys and certificates, the snapshot producer's keys and modules, admission records, connector state, lock databases, logs, herdr session data, corpus snapshots and leases, and the bootstrap tools folder. It SHALL remove only what the install record or Cairn's own folders show the install created, and SHALL never sweep a whole home folder.

It SHALL remove the recorded shell-profile and Windows user Path entries for Cairn, preserve PATH entries needed by kept agent CLIs, and restore the recorded global Git credential helpers only if their current values still match what bootstrap wrote. Protected config files and edits it cannot verify SHALL be kept and named.

It SHALL keep every git checkout and repository, including the corpus, and every agent CLI login, even when one sits inside a Cairn folder, and SHALL name each one it kept with a one-line command to remove it. Anything it cannot tell from user data it SHALL keep and name the same way.

On the host that runs the model balancers, it SHALL stop and remove their containers, images and volumes, and its output SHALL say that this signs the balancers out.

Through the signed-in GitHub CLI, uninstall SHALL delete only keys that this machine's setup created and recorded for this machine's own node ID, and only while GitHub still lists that key ID with the same title and public key and no kept checkout uses that public key; it SHALL report a key deleted only when a read-back no longer lists it, and when a read-back after a DELETE still lists the key or cannot be read, it SHALL stop before removing anything else, keeping the record so a rerun retries (CAI-3202). When the corpus record does not match the checkouts on the machine, uninstall SHALL keep the host's corpus key, delete no deploy key on GitHub, print why, and stop, because the checkout may still use that key. What it cannot remove off the machine it SHALL print with the place to delete it: each deploy key it could not delete, and the Cloudflare tunnel, DNS records and Access application.

#### Scenario: Uninstalling a member
- **WHEN** a tester runs `cairn uninstall` on a member machine
- **THEN** no Cairn service remains registered, nothing Cairn wrote remains on the machine except git checkouts and agent logins, and the output says the member's deploy key was deleted on GitHub or names it to delete

#### Scenario: Uninstalling the gateway host
- **WHEN** a tester runs `cairn uninstall` on the host that runs the balancers
- **THEN** the balancer containers, images and volumes are gone, the output says the balancers are signed out, it says each corpus and snapshot deploy key was deleted on GitHub or names it to delete, and it names the Cloudflare tunnel, DNS records and Access application to delete

#### Scenario: A checkout inside a Cairn folder
- **WHEN** a Cairn folder holds a git checkout, such as the authoring checkout
- **THEN** the checkout is unchanged after uninstall and the output names it with the command to remove it

#### Scenario: Running it again
- **WHEN** a tester runs `cairn uninstall` again after it completed
- **THEN** it prints that there is nothing to remove, and nothing Cairn wrote remains

### Requirement: A wipe-and-reinstall gates tester access
Before any tester gets access, the operator's Mac and host-a SHALL be wiped with `cairn uninstall` and reinstalled from the runbook alone, and the reinstalled fleet SHALL spawn, type into and kill an agent on each machine from the web and read the corpus, with every step's evidence recorded. The backup restore drill SHALL also have passed.

#### Scenario: The gate
- **WHEN** both machines have been reinstalled from the runbook
- **THEN** spawn, input, kill and a corpus read succeed from the web on each machine, the evidence is recorded, and only then are testers given access
