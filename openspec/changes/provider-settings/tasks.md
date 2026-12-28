Each unchecked build task covers one PR under about 800 hand-written lines, including focused tests. Build PRs record their red and green proof and any source growth. UI changes include an operator check on the named machine. A title that starts with "Later" is not scheduled; its text says what it waits for, and so does `waitsFor` in its row of the table when that is not a task.

## Order of work

1. **Finish the Gemini balancer:** 4.45 turns Gemini on in the live gateway, once the operator says yes. 4.43 goes in with it, because the install refuses a codex-lb that the config does not name. 4.46 fits in anywhere.
2. **Gemini agents on every machine go through the gateway** (operator, Dec 24, 2026; holds Web V1): 4.45, 6.7, then new starts that ask for the gateway (CAI-6976, project "Lanes of every kind on every machine"), 6.9 for Windows, 4.52 and then 4.3 as the proof. Nobody signs in to Google on each machine. No saved mode decides this (operator, Dec 25, 2026): a machine whose gateway serves Gemini uses it for every new start or refuses, and a machine without one keeps its own login.
3. **Subscription accounts in Settings:** 7.2, 7.24, 7.27 and 7.4, then 7.30, 7.3, 7.31 and 7.5, which start after 9.5. 7.32 follows 7.3, and 7.34 follows 7.32; 7.33 fits in anywhere. 7.36 and 7.37 come before 7.35, and 7.5 follows 7.35.
4. **The gateway's local ports and machine defaults:** 4.28, 4.29, 4.33.
5. **Other OpenAI-compatible endpoints:** 9.4, 9.5 and 9.2.

Paid API keys for Claude and OpenAI get a place in Settings (operator, Dec 24, 2026): 7.38 and 7.39, then agents that use them: 7.43 and 7.40 for Claude, 7.44 and 7.41 for Codex. TeamClaude keeps the Anthropic key and the Gemini balancer the OpenAI key. A paid key is used only when somebody asks for it and is never a silent fallback for a subscription.

**Gemini activation and rollback.** Before recording or advertising Gemini, update the host and every member. Old Cairn versions do not count. Until the operator turns Gemini on, live probes use only an isolated harness with a separate container name, throwaway volume, ephemeral loopback port and temporary state. Turning Gemini on in the live gateway is a separate operator step, task 4.45.

## 1. Existing evidence

- [x] 1.1 Qualify Antigravity Neon with the paid key on the M1

  CAI-4206's Antigravity check recorded `agy` 1.5.15, exit 0, JSON `SUCCESS`, the expected answer and `gemini-4-neon` in the CLI log. This was a direct run with a clean home and no Google sign-in. M1 reachability receipt `ad16979f-42cf-4094-b8a4-50bdeb495b9b`.

- [x] 1.2 Specify CLIProxyAPI as the Gemini balancer (CAI-5972)

  Record the operator's choice, credential boundaries, parser-first rollout, rollback and installed qualification in OpenSpec.

## 2. Provider Settings

- [x] 2.1 Save the per-provider mode in Settings (CAI-5178, Cairn PR #2578, `d59a3dad7`)

  The selector saves each mode in `provider-modes.json` beside the host install lock. Absent entries show CLI in the selector-only release. Task 3.2 reads this file for launch.

- [ ] 2.2 Later: persist provider enable policy (CAI-4759)

  Reuse the host storage qualifier in CAI-4767 and sidecar revision checks. Store and read one enabled state per provider. Waits for 2.5 and for a provider that the operator wants to switch off for the whole fleet. Policy writes authorize only policy changes. The gateway owner is the sole grant issuer.

  Tests: missing, malformed or wrong-deployment record, unauthorized or stale write, and a failed write preserves the previous record. A native or WSL lane on the gateway host cannot write enable policy or use a policy write as grant-issuance proof. Properties: only the requested provider and revision change on commit.

- [ ] 2.3 Later: store provider keys under the gateway owner account (CAI-5241)

  Not needed for paid keys, which go into TeamClaude and the Gemini balancer (7.38, 7.39). Starts when somebody other than the operator, or a program he does not trust, runs on the gateway machine. Until then a program that runs as the operator there can reach a paid key, as it can reach the subscription sign-ins. After 2.6, qualify the encrypted store under the dedicated gateway owner on the gateway host. Use the owner-only host command for interim writes. Persist the binding and generation atomically. Keep the generation on delete and use the same provider lock for writes and upstream dispatch. Reuse the confirmed-write pattern from CAI-4843. Tests: stale revision, failed commit, unreadable store, restart, rotate, delete and re-add. Smoke the installed store with a disposable key. Show a real lane on the gateway host is denied access to the store and decryption credential, with a successful gateway-account read as the control. Properties: a successful change advances the durable generation and no old generation is reused.

- [ ] 2.5 Later: qualify the folder that holds the provider policy (CAI-4767)

  Starts with 2.2, when the operator wants to switch a provider off for the whole fleet. Read-only checks of the folder's storage and owner, for 2.2.

- [ ] 2.6 Later: give jetragon a gateway owner account with a private folder (CAI-5247)

  For 2.3 only, and needed only if 2.3 is. That a lane can make itself administrator is a separate gap, in CAI-6631 (project "Security: secrets and agent access"). It comes first.

- [ ] 2.7 Later: hold shared service tokens on the host and serve them to named machines or crews (CAI-5238)

  The operator asked for the ticket on Dec 3, 2026, and not for the build. Starts when the operator asks for it.

## 3. Adapter and managed admission

- [ ] 3.1 Later: move Claude and Codex CLI launches behind the adapter interface (CAI-2695, rescoped)

  Waits for 2.2. Register the contract kinds and declare CLI and API in each adapter. Move the current Claude and Codex launch and route branches behind the interface first by calling the existing route and flag builders. Muse and Antigravity keep explicit unsupported entries in the new registry until they get an adapter. Give spawned adapters only the lane's local route and placeholder where required. Keep grant issuer credentials, grant records and owner handles out of the adapter and child process.

  Tests: unchanged native and gateway launch and resume for Claude and Codex, registry mismatch in both directions and full kind-by-mode totality. Inspect actual native and WSL lane launches on the gateway host for inherited owner handles or grant issuer credentials and fail if any cross the boundary. Properties: independently enumerated kind and mode map matches the registry.

- [ ] 3.2 Later: authorize one managed launch on the selected route (CAI-4763, rescoped)

  Waits for 2.2 and 3.1. Take the route from what the gateway serves. In the contract and sidecar, bind selection, authorization and redemption to the exact mode, bill, credential generation, attempt, placement and member connection. Order redemption with saved policy changes. Reuse the existing placement and credential context records. Send a one-use redemption proof to the gateway owner over the authenticated service channel. Keep it out of the connector and lane.

  Tests: Off before and after redemption, stale mode or bill, wrong member, disconnect, cancelled, expired or replayed attempts and a lost reply. Reject forged or replayed redemption proofs and proofs presented using lane or member credentials. Properties: only one redemption per authorization and none after its policy becomes ineligible.

## 4. Inference gateway

- [x] 4.3 Gemini agents are proven through the live gateway with the real Antigravity CLI (CAI-5234)

  Use the installed Antigravity lane from 4.12 and 6.6 through CLIProxyAPI with a machine client key and the account that is signed in there. Capture the Neon main turn, the title call for `gemini-3.1-flash-lite` and a successful `countTokens` request. Revoke the machine key and verify its live relay streams close and subsequent requests fail. Take the route down and require a named refusal or error with zero direct provider requests. It proves first-prompt delivery and exact resume on the gateway route; 6.4 and 6.5 proved them on the machine's own login. It runs on a machine whose gateway serves Gemini (4.52). The guide's text on Gemini lanes changes here. Done on Dec 26, 2026; a revoked machine key is checked when a machine leaves (CAI-7165).

- [x] 4.6 Register gemini as a model-gateway balancer id with the CLIProxyAPI image pin and port (CAI-5968)

  Defaults remain Claude and Codex.

- [x] 4.7 Add the Gemini route contract with parser-first rollout (CAI-5977)

  Extend the existing managed route and capability declarations to cover Gemini. Include health and key-receipt parsing in the fleet gate. Keep the Own-login route readable and keep Gemini gateway values off the live wire until all enrolled members declare support. Cover missing, malformed and stale capability declarations and the old-parser rollback refusal.

- [x] 4.8 Install CLIProxyAPI using the existing balancer lifecycle (CAI-5973)

  Run digest-pinned v8.1.23 on the gateway machine through its configured Docker endpoint (WSL Docker on Windows). Before starting the listener, initialize a named volume with the configuration from 4.14. Keep the plaintext management secret in a separate owner-only file on the gateway. On reinstall, validate the configuration and keep existing keys. Refuse live Gemini configuration until Migration M and the fleet parser gate pass.

  Tests from the Dec 12 image probe: with an upstream key configured and before the first enrollment, keyless `GET /v1beta/models` returns HTTP 401. Management returns HTTP 403 through the published port and succeeds through the helper. At that time the control panel stayed off; since 4.61 the container serves the page Cairn ships. It downloads no management page at startup or restart. Check that `config.yaml` holds a bcrypt hash after start and after a PUT, and that the original plaintext still authenticates after restart. Confirm that the volume persists and an upstream key PUT applies without restart while an open stream survives. Run live probes in an isolated harness before Migration M.

- [x] 4.9 Enroll one Gemini client key per machine (CAI-5974)

  Use the existing gateway key delivery and revocation path. Update CLIProxyAPI's client key list through the management helper from 4.14, in the container's network namespace. Pass the secret and request bodies on stdin. Keep the plaintext management secret in its separate owner-only file on the gateway and off members. Preserve the unissued random placeholder on every write, including after the last machine key is revoked. Widen key receipts only under the parser-first rollout.

  Tests from the Dec 12 image probe: with an upstream key configured, keyless `GET /v1beta/models` returns HTTP 401 after the last machine key is revoked. Verify an enrolled key grants inference, a revoked key fails and a client key has no management access. Verify client key PUTs apply without restart and preserve unrelated open streams. Run live probes in an isolated harness before Migration M.

- [x] 4.10 Carry Gemini inference through the existing relay and probes (CAI-5975)

  Add the Gemini inference listener, its authenticated relay path and its reachability probe. Keep the probe free of inference requests and preserve the existing Claude and Codex routes. Widen health reporting only under the parser-first rollout. Before Migration M test with a separate relay state and the isolated harness.

- [x] 4.11 Report gateway-local Gemini usage by upstream credential (CAI-5976)

  Read pinned CLIProxyAPI usage on the gateway. Replace credential-bearing response identifiers with safe labels before output or logging. Distinguish empty or unavailable data from recorded usage. Cover two machine keys sharing an upstream credential without adding per-machine usage. Run live probes in an isolated harness before Migration M.

- [x] 4.12 Admit Gemini gateway lanes through the existing managed ingress (CAI-5242)

  Reuse the managed offer and member launch path. Admit a Gemini gateway selection only with a current member route, machine client key and reachable listener. Keep Own login available in CLI mode on qualified members without a Gemini gateway route. Leave provider pool keys and administration outside lane ingress. Run live probes in an isolated harness before Migration M.

- [x] 4.13 Allow agent-config Gemini callers to use the gateway base URL (CAI-5969, agent-config PR #533)

  Use `GOOGLE_GEMINI_BASE_URL` when set and retain the direct URL when unset. The implementation landed in agent-config. Live routing waits for Migration M.

- [x] 4.14 Manage the CLIProxyAPI Gemini upstream pool (CAI-5978)

  Use a digest-pinned helper in the verified container's network namespace. Pass the management secret and request bodies on stdin. Use ETags to guard pool writes and expose only fingerprints to operators. Give each key the explicit list of Gemini models Cairn calls. Generate first-start configuration with an unissued random client key. Start with remote management and the control panel off; the page step turns them on once the pinned page is in the volume. Disable request logging and quota-exceeded model switching. Enable usage statistics.

  Tests: cover native and WSL Docker with fakes, management refusals, malformed responses, stale ETags, secret redaction, pool operations, and the exact model list.

- [x] 4.15 Manage the CLIProxyAPI client key list (CAI-5990)

  Share the existing management transport between the installer and gateway connector. Check the installed identity, preserve the placeholder and foreign entries, and verify writes by reading back the client list. In the isolated harness, prove that revoking one key leaves a stream authorized by another key running.

- [x] 4.16 Accept Gemini gateway key receipts before enrollment (CAI-5989)

  Read Gemini receipts, persisted revoke confirmations and cleanup observations. Require evidence for a Gemini cleanup verdict. Keep existing emitters compatible with older parsers.

- [x] 4.17 Serve `gemini-helium` through the Gemini gateway from one model list (CAI-6550, cairn #252 merged, fc447d545)

  Stored keys written with an older list stay readable and get the current list at the next key change.

- [x] 4.18 Check Docker and ports before adding a kind to a running gateway, and recover from a lost container-create reply (CAI-6556, cairn #261 merged, 835852851)

  A refused add leaves the configuration and the running services as they were. Claude and Codex containers keep their IDs.

- [x] 4.19 Taking Gemini out of the gateway removes its container, keys and install record (CAI-6555)

  The volume goes with the container, because it holds the Google keys and the machine keys. Waits for 4.25.

- [x] 4.20 Remove or replace a Gemini API key in the gateway with a command (CAI-6557, cairn #275 merged, ca2c86eea)

  Setup gives stored keys the current model list.

- [x] 4.21 A machine's own Antigravity login keeps working when its gateway serves Gemini (CAI-5997, cairn #321 merged, 328143d0e)

  Decision 3 offers both. Today a configured Gemini gateway takes every managed Antigravity start and then refuses it. This lands before the installer accepts Gemini.

- [x] 4.22 The installer and setup accept `gemini` as a gateway kind, and a later upgrade keeps it (CAI-6558, cairn #407 merged, 0715a7ded)

  Last of this group. The refusal stays until 4.18 to 4.21 and 4.25 are in. Turning Gemini on in the live fleet is a separate operator step.

- [x] 4.23 The paid review judge can use the gateway's Gemini balancer, chosen by a setting (CAI-6553); canceled in Linear, no PR

  The judge leaves Gemini for the Claude and Codex subscriptions (operator decision, Dec 22, 2026). The work is in `move-pr-review-service`, tasks 10.26 to 10.31.

- [x] 4.24 Later, agent-config: the prose checker and the auth check reach Gemini through the gateway (CAI-5269)

  The small callers alone. The Gemini seats stay out. Starts after 4.45, because its live run needs Gemini in the live gateway. Waits for the operator's answer on whether the few tool keys stay on the machines.

- [x] 4.25 Revoking a machine's Gemini key works while Gemini is deselected but still running, with fewer helper containers (CAI-6596, cairn #296 merged, 35060e870)

  Lands before 4.19. A machine's Gemini key revoke confirms within its time limit.

- [ ] 4.27 Later: each lane has a secret of its own for the local gateway ports (CAI-6610)

  Starts when a program that is not ours runs on a fleet machine and can reach 127.0.0.1. A Codex started by hand on a member calls the port with no secret (4.29), so it needs one too. It also closes the open tunnel of the Claude port (CAI-6609): a list of targets would break lanes. The secret has to cover the port that 4.49 keeps open too.

- [x] 4.28 agent-config: a Claude started by hand reaches the gateway without holding a key (CAI-2483)

  The start script puts the machine's gateway key into the proxy address. It uses the connector's local port instead, and reads its number from the file of 4.49. Starts after 4.22 and 4.49.

- [x] 4.29 Member install makes the gateway Codex's default on the machine (CAI-5461)

  Starts after 4.22, which changes the same installer. Covers a Codex that Cairn did not start. Its approach gate of Dec 8, 2026 assumed a key command that CAI-5609 removed since, so it needs a new gate.

- [ ] 4.30 Later: the connector retries a stream that the relay refused before any bytes went upstream (CAI-4852)

  The cause of the refusals of Nov 30, 2026 is fixed (CAI-4899). Starts when they come back.

- [ ] 4.31 Later: a stopped check of the relay's file rights ends every process it started (CAI-4912)

  CAI-4899 limits the leftovers to two per file, and each ends within 120 seconds. Starts when they cause harm again.

- [ ] 4.32 Later: the gateway no longer goes down when WSL restarts or idles (CAI-5815)

  Waits for the operator's choice of machine. Windows 11 Home has no Hyper-V, so the approved design cannot be built. WSL is kept awake until then.

- [ ] 4.33 OPS (no PR): Claude and Codex started by hand on the M5 and the host Mac go through jetragon's gateway (CAI-2414)

  Starts after 4.28 and 4.29, which change how a Claude or Codex started by hand reaches the gateway. jetragon, member-b and the M1 are shown.

- [ ] 4.34 Later: a removal says so when it reaches another Docker engine than the one that holds the gateway's objects (CAI-6633)

  Starts when a gateway machine changes its Docker engine. 4.32 may be that change.

- [x] 4.35 The Gemini gateway's helper image runs on arm64 and x86_64 machines (CAI-6696, cairn #413 merged, d602885b6)

  Comes before Gemini is turned on in the live fleet. The pinned image is for arm64 only, so Gemini setup fails on jetragon. Pin a digest that lists both.

- [x] 4.36 Setup finishes a Gemini gateway that an install left half done, and accepts a gateway with only Gemini (CAI-6713, cairn #440 merged, 7e9ea8820)

  Starts after 4.22, and comes before Gemini is turned on in the live fleet. Both cases stop setup today. Nothing is lost, and running the host install again finishes the first one.

- [x] 4.37 Remove the host's record of which members can parse Gemini (CAI-6714, cairn #458 merged, f018a0e8a)

  Starts after 4.22, which left it without a reader. Takes out the record and the members' Gemini gateway declaration from 4.7.

- [x] 4.38 The gateway accepts a codex-lb image that its owner named, so keys can be given and deleted there (CAI-6726, cairn #462 merged, f6ea6871e)

  The live codex-lb runs an image built by hand, so the key admin answers `gateway-container-mismatch`. A removed machine kept its Codex key. Adds the setting `connector.codexGatewayImage`, one image rule and the key admin. The approach gate of Dec 23 moved the installer to 4.39.

- [x] 4.39 Adding Gemini to a running gateway leaves Claude and Codex alone (CAI-6732, cairn #476 merged, 259045d7d)

  Starts after 4.36 and 4.38, and comes before Gemini is turned on in the live gateway. The installer uses the image rule of 4.38 and touches no balancer that already runs.

- [x] 4.40 OPS (no PR): the live TeamClaude runs as its own user again, not as root (CAI-6729); done on Dec 23

  Its config file belongs to root, so Cairn cannot read or delete Claude keys there. It restarts the live balancer, so the operator says yes first. Comes before Gemini is turned on, because the installer reads the same file.

- [x] 4.41 A person and the director see when the gateway cannot manage its keys (CAI-6730, cairn #466 merged, 4443eb285)

  The state was written once a minute for six days, and nothing showed it. One line per failing balancer on the gateway machine's page, and the same state in a tool.

- [ ] 4.42 Later: setup does not count a gateway container that Docker is still removing as installed (CAI-6731)

  Starts when a setup reports a gateway kind that is not there afterwards. Found in the review of 4.36.

- [x] 4.43 OPS (no PR): the gateway machine's config names the codex-lb image that runs there, so Cairn can manage the Codex keys there (CAI-6742)

  Uses the 4.38 setting. A run on a disposable codex-lb showed that Cairn deletes only a removed machine's key. The old key that this was first meant for is already gone. Without the line, a new machine gets no Codex key and a removed one keeps its key. The connector reads the line only when it starts, and its restart cuts the running turns, so the line goes in with a restart that happens anyway. Rollback: remove the line.

- [x] 4.44 After adding a gateway kind, the install says that the sign-in is complete only when that run checked every kind (CAI-6751)

  Comes before 4.45. A run that adds Gemini leaves the running balancers alone, so it names them as not checked.

- [x] 4.45 OPS (no PR): Gemini is turned on in the live gateway, and Claude and Codex keep running (CAI-6750)

  Needs the operator's yes at that time. Starts after 4.39, 4.44 and 4.47, on a build that has all three, and with 4.43: without the image line the installer refuses the running codex-lb. The kind goes in without a key; the operator then enters it with `cairn model-gateway login gemini`. The question names the balancer's two network calls of its own at every start (design decision 7). The Claude and Codex containers keep their IDs and start times. Rollback: take Gemini out of the gateway kinds.

- [x] 4.46 When Cairn cannot read a balancer, the key status says that a removed machine's key was not checked (CAI-6755)

  Today it says that the key is still there, which led to a wrong decision about 4.43.

- [x] 4.47 The Gemini balancer keeps no prompt of a failed request on disk (CAI-6764)

  Comes before 4.45. The balancer writes the whole request of a failed call to a log file, also with its request log off.

- [x] 4.48 The Usage page shows the Gemini balancer's accounts and keys, their use and their errors (CAI-6824)

  Starts after 7.50, which reads the accounts. The balancer's own page stays off: the pinned image does not include it, the program downloads it from the latest release at startup, and the page could then change keys from any fleet machine that has the balancer's key. No key is shown in full.

- [x] 4.49 The connector keeps one Claude port open for programs started by hand, and writes its number to a file (CAI-6834)

  Split from 4.28. The cairn half: 4.28 reads the number from the file. Lane ports do not change.

- [x] 4.50 Cairn reads a gateway container that has no temporary folder, instead of refusing every one (CAI-6839)

  Fault of 4.47. Docker leaves an empty field out of its answer, and the whole question then failed.

- [x] 4.51 The gateway serves the model that agy now asks for a conversation's title (CAI-6980)

  agy 1.6.4 asks for `gemini-3.1-flash-lite`. Cairn's port refuses that name, and Google has shut down the preview model it allows instead. The old name stays in the list, because a pool that is already on a machine holds it. Comes before 4.3, whose proof includes the title call.

- [x] 4.52 A new Gemini agent uses the gateway whenever its machine's gateway serves Gemini, and the CLI or API choice leaves Settings (CAI-7051)

  Decided by the operator on Dec 25, 2026: Gemini works the same as Claude and Codex. A gateway that can't take the start refuses it by name, never the own login instead. A machine without a Gemini gateway keeps its own login, and a recorded conversation keeps its route. The choice goes for all four providers, with its saved file, its route and its field in the connector's hello. The same pull request corrects the route paragraph of `design.md` and the specs that name the choice.

- [ ] 4.53 An update of a member that kept its earlier admission reads the gateway plan, or says which kind is missing (CAI-6989)

  Such a member keeps the kinds that it had, and neither the update nor setup says so. A port given for a missing kind adds that route. Its services, its credential and its Herdr stay as they are.

- [x] 4.54 Two connector tests for the gateway no longer fail by chance (CAI-6998)

  One took a port that another program had taken, one asked for the exact error of a closed server. No new cases.

- [x] 4.55 A Claude agent on the gateway keeps its connection after its pane is moved to another Herdr workspace (CAI-7020)

  Seen on Dec 25, 2026: minutes after a move the lane's local port is closed while Claude still runs, because the cleanup looks for the pane ID of the launch. File and port still go when that Claude ends.

- [x] 4.56 A Gemini agent on the gateway starts and resumes on a machine where agy has no Google sign-in, instead of being refused (CAI-7027)

  Seen on Dec 25, 2026 on Windows and macOS: `agy acp` signed out refuses to make or list a conversation, and every gateway start and resume asks it first. On the gateway route it gets a folder of Cairn's own with its settings file, which works signed out and leaves the person's files alone. Uninstall removes the folder. The machine's own sign-in route does not change.

- [x] 4.57 A person can stop all gateways cleanly before WSL ends, and start them again (CAI-5323)

  `cairn model-gateway stop` says that WSL can be stopped only after every gateway closed its data and WSL saved its files. If one did not, it starts them again and says so. `cairn model-gateway start` brings back every recorded gateway that is down. The stop times of the three gateways are one table, which the TeamClaude update uses too.

- [ ] 4.58 The clean stop also works when the WSL session no longer answers (CAI-7157)

  Until then the stop needs a working WSL session. A second way to Docker goes behind the same adapter, so the two commands do not change.

- [ ] 4.59 Cairn records the usage of all AI accounts itself, and a setting copies it to a folder of the user's choice (CAI-7122)

- [x] 4.61 The Gemini balancer's own page works on the gateway machine, on by default (CAI-7184)

  Cairn ships the pinned page and turns it on with the next setup or update, without a restart. The gateway's end of a relay stream passes only model traffic: named Gemini paths, and for Claude only a tunnel to Anthropic. `cairn model-gateway open gemini` copies the management key, and `close gemini` turns the page off before an older Cairn is installed.

- [x] 4.62 For a move, the gateways stop together, stay blocked, and can be released again (CAI-7295)

  Before anything changes, the caller saves what each container was. Every gateway container then loses its restart policy and its name, and all stop as one group. Nothing starts by itself. Release puts name and policy back and starts what ran; removal keeps the volumes.

- [x] 4.63 Before a gateway move, the new machine is checked and its images are ready (CAI-7296)

  Functions for the move program, with no new command. They read the old machine, refuse by name and change nothing where the move cannot succeed, bring the same images to the new machine while the old gateways run, and plan each new container stopped.

- [x] 4.64 Two machines swap the gateway role, and every changed file can be put back exactly (CAI-7297)

  Functions the move program calls on each machine, with no command of their own. Each machine checks its planned files before it writes, keeps the old bytes, and restarts its sidecar, relay and connector through their supervisors.

- [x] 4.65 A new setup includes the Gemini gateway with Claude and Codex (CAI-7190)

  Enter at the gateway question of a new setup or a first install takes all three. A rerun or an update adds nothing, and a saved config that names no kinds still means Claude and Codex.

- [x] 4.66 Everything a gateway needs is packed from one list and unpacked complete on the new machine (CAI-7298)

  Functions the move program calls. Packing only reads stopped gateways into one stream; unpacking makes fresh volumes and private files, checks every one, and removes what it made after any failure.

- [ ] 4.67 A gateway machine without the operator's record serves nobody, and the operator gets an alert (CAI-7299)

- [x] 4.68 While the gateways move, nothing writes to them (CAI-7300)

- [ ] 4.69 The move program carries the gateways across, and at most one machine can ever start them (CAI-7301)

- [ ] 4.70 One command moves the model gateways to another machine, with an MCP tool and a docs page (CAI-7302)

- [ ] 4.71 OPS (no PR): rehearse the gateways' move there and back on test machines, before the operator's own move (CAI-7303)

- [x] 4.72 SPIKE (no PR): the three gateways in a small Linux VM under Hyper-V on the UM870 (CAI-7275)

- [ ] 4.73 Move the model gateways to another fleet machine, on their own, without reinstalling the members (CAI-7285)

  The parent of the other tasks of the gateway move, with no work of its own.

- [ ] 4.74 While the gateways move, no new agent starts on them (CAI-7407)

- [x] 4.75 The host lists the agents that are busy before a gateway move, and those it stopped (CAI-7412)

- [ ] 4.76 While the gateways move, the gateway commands on the old and the new machine refuse before their first change (CAI-7417)

- [ ] 4.77 The Usage page and the director's tool show how much of the Gemini account's five hours and week is used (CAI-7430)

- [ ] 4.78 Settings' provider rows are right on a computer without a gateway: own sign-in, and what a paid key needs (CAI-7507)

- [ ] 4.79 Usage shows the limits of the computer's own Claude plan when no gateway is there (CAI-7508)

- [ ] 4.80 Claude agents keep working when one pooled account reaches its limit: the gateway hides that account's limit warning while others have room (CAI-7562)

- [ ] 4.81 `cairn model-gateway update` proves that Docker can give a new container a network before it stops TeamClaude (CAI-7173)

- [ ] 4.82 An uninstall can leave the model gateways standing, with every sign-in in them (CAI-7537)

- [ ] 4.83 A fresh install takes over the model gateways that an uninstall left standing, without a new sign-in (CAI-7538)

- [ ] 4.84 The operator gets an alert when a machine offers itself as gateway without the record, or when an old gateway container runs (CAI-7600)

- [ ] 4.85 A gateway machine that is only a member can be uninstalled and set up again without losing the gateways' sign-ins (CAI-7576)

- [ ] 4.86 When the gateways leave WSL, the Gemini balancer stands where the Claude gateway has no network way to it (CAI-7267)

- [ ] 4.87 Cairn itself alerts the operator when a model gateway stops answering, through the channel set in Settings, for any install (CAI-7197)

- [ ] 4.88 TeamClaude's, codex-lb's and Gemini's own dashboards open from Cairn, on the phone too (CAI-7178)

- [ ] 4.89 Settings has a button that restarts the gateway machine's Linux, for the moment when no agent answers (CAI-7177)

## 5. Muse lanes

- [x] 5.1 Carry Muse through relay and placement (CAI-4765, Cairn PR #2581)

  Relay and placement carry Muse with `profile: null`. Managed Muse returns `muse-unqualified` pending CAI-2684 and managed qualification.

- [x] 5.1.1 Recognize when a Muse pane is ready for input (CAI-2675, Cairn PR #2583)

  An empty Muse prompt in the current pane occurrence supplies the readiness signal.

- [x] 5.2 Start an unmanaged Muse lane from the CLI (CAI-5177, Cairn PR #2587)

  `cairn lane start --kind muse` supports unmanaged starts using native sign-in and existing pane readiness.

- [ ] 5.5 Later: agents sign the Muse CLI in through agent-browser (CAI-4382)

  Needed only when a machine's Muse sign-in runs out. Muse lanes start on every machine with the CLI (CAI-5667).

- [x] 5.6 SPIKE (no PR): Muse Code runs through an isolated CLIProxyAPI, first without an account, then with a Meta plan sign-in (CAI-7311)

- [ ] 5.9 SPIKE (no PR): a way for Muse agents on the M1 to use the Mac's Muse sign-in, with no weaker keychain and no key file (CAI-7630)

- [ ] 5.10 OPS (no PR): Muse is installed and signed in on the UM870, and a Muse agent answers there (CAI-7631)

- [ ] 5.11 The Usage page and the director's tool show how much of the Muse plan's five hours and week is used (CAI-7632)

## 6. Antigravity lanes

- [x] 6.1 Register Antigravity paths in the service adapters (CAI-4768, Cairn PR #2580)

  The typed path registration shipped for launchd and systemd. Windows registration remains guarded pending 6.2.

- [x] 6.2 Qualify native Windows Antigravity path lookup (CAI-4770, Cairn PR #2602)

  Use the packaged Windows Limited task and existing ownership and recovery adapters. Prove the verified path pair under the actual registration identity with harmless stand-ins. Tests: exact native lookup, stale or wrong-attempt evidence, collision, clear and owned recovery. Properties: none, native service integration.

- [ ] 6.3 Register Antigravity during Windows setup (CAI-4673)

  Starts when a Gemini lane on Windows fails because the service cannot find `agy`. The machine proofs of CAI-5720 show it; without such a failure this task is closed. Reuse `agent-cli-lookup.ts` and the Limited-task lookup for verified Windows host and member paths. Record the chosen paths in install state. Tests: repeat apply, missing optional binary, wrong path and lookup under the actual service identities. Properties: none, Windows setup integration.

- [x] 6.3.1 Register Antigravity during macOS and Linux setup (CAI-5235)

  Reuse `agent-cli-lookup.ts` and the launchd and systemd service adapters for verified host and member paths. Record the paths in install state. Tests: repeat apply, missing optional binary, wrong path and lookup under both installed service identities. Properties: none, macOS and Linux setup integration.

- [x] 6.4 Bind Antigravity start and exact resume (CAI-4676, rescoped); already delivered, no PR

  Starts after 4.21, which changes the same code. Read `agy --version` from the registered path, bind the observed full conversation ID and canonical workspace, and use `agy --conversation <id>` to resume. Capture the actual exe build after self-update and fresh-home color, terms and trust prompts. Tests: wrong executable, missing binary, malformed or changed version, observed binding, full ID and workspace, an unrecognized model stays unknown, and an Own-login resume keeps the original member, sign-in and workspace. Properties: resume can address only the observed conversation in its bound workspace.

- [x] 6.5 Send an Antigravity lane's first prompt once, when it is ready (CAI-4678, rescoped); already delivered, no PR

  Use profile-free placement and the existing relay's occurrence and lease checks. The lane runs on the machine's own login. Tests: first-prompt delivery after current readiness on a macOS member, no second delivery, and exact resume, including a conversation created before a gateway was configured. The same proof on the gateway route belongs to 4.3.

- [x] 6.6 Launch the Antigravity CLI through the connector (CAI-5233)

  Use the CAI-5242 lane ingress and CAI-5977 route contract with the existing Gemini kind and registered `agy`. For a gateway start and resume the child gets `GOOGLE_GEMINI_BASE_URL` and a placeholder in `GEMINI_API_KEY`; the connector's local port adds the machine's key. The saved mode in Providers does not choose the route yet: CAI-6976 wires it in for Gemini, and 3.2 for every provider. Keep an Own-login conversation bound to its original member, login and workspace on resume. Prove CLI-to-connector launch against a recording gateway on a macOS member. Tests: exact kind and path, missing executable or route, no direct fallback on gateway failure, and the independent totality test for all nine models in design decision 3. That test lists the six Antigravity wire models and Cairn's three tooling models (`gemini-4-hydrogen`, `gemini-3.8-flash`, and `gemini-helium`, which the prose checker uses). Confirm quota exhaustion preserves the requested model.

- [x] 6.7 Only Cairn restores an Antigravity pane that ran on the gateway, and a conversation stays on the route it began on (CAI-5996)

  Both halves are merged (#810 is the second). Coming back after a Herdr restart is CAI-6957.

- [ ] 6.8 Later: after a member upgrade, Claude and Codex agents come back before Gemini agents (CAI-6031)

  Does not hold Web V1. Its restart half went to CAI-6957. Starts when a Claude or Codex agent is seen waiting behind a slow Gemini agent, and not before CAI-5273 and CAI-6957, which move this work into the connector.

- [x] 6.9 Gemini agents start and resume through the gateway on Windows (CAI-6975)

  The host and one member run Windows, and the connector refuses every such start there. Third of three parts: resume, the check for panes without a route, `agy acp`, and the route, opened last after its probes. The proof is 6.10, the starter 6.11, the start and stop 6.12.

- [x] 6.10 Cairn can tell on Windows whether a pane holds the Gemini agent it started, and Gemini starts there stay refused (CAI-6992)

  First half of 6.9, split by its approach gate on Dec 24, 2026. One check per platform compares process ID, start time and arguments with the record; on Windows it never reads the environment of the process. macOS and Linux behave as before. CAI-6983 writes the record that this check compares with; it is merged.

- [x] 6.11 Cairn has the small Windows program that starts agy for a gateway pane and leaves the record its proof reads, with Gemini starts there still refused (CAI-7024)

  Split from 6.9 on Dec 25, 2026. The starter claims its arguments file with one hard link, which only one side can make, runs agy as its child and writes the record that 6.10 reads. All its files lie in one folder that only the user can open.

- [x] 6.12 The connector can start, watch and stop a gateway Gemini agent in a Windows pane, with such starts still refused for people (CAI-7025)

  Split from 6.9 on Dec 25, 2026. Tests reach the path with an injected route. It must never delete agy's own program folder, and it releases a terminal only when starter and agy are gone.

## 7. Balancer account management

- [x] 7.1 The Usage page says when a gateway account needs a new sign-in, is refused or is turned off (CAI-5010, cairn #438 merged, 23fbbd991)

  Starts after 4.22 and 7.22. Adds one state per account from a closed list to both readers, the plane's snapshot (wire version 2, no acceptance of 1), `cairn usage` and the page. The approach gate of Dec 23 set the list and the mapping; both are on the ticket. The account list in Settings is 7.23.

- [x] 7.2 The operator adds a codex-lb account and signs one in again from Settings (CAI-5012, rescoped)

  Starts after 7.29. Both use codex-lb's device flow. Settings shows the link and the code and the operator opens it; the agent-browser approval of row 7.2's first version waits until it is qualified against codex-lb. Adding an identity that is already listed refreshes that account, and Settings says so before the code shows. Sign in again is offered only for an account that a fresh read shows as needing sign-in. There is no cancel: the code works until it expires. Tests: disposable add and targeted re-login, mismatched identity, expired flow and a lost reply. Operator check: both actions on a disposable gateway; the PR says how it gets an account that needs sign-in. Properties: a targeted flow may change only the selected account.

- [x] 7.3 The operator adds a Claude account and signs one in again from Settings (CAI-5014, rescoped)

  Starts after 7.30. Settings shows Anthropic's link; the operator signs in, copies the code Anthropic shows and pastes it into Settings. Sign in again is offered only for an account that a fresh read shows as needing sign-in, and it changes only that account: a sign-in with another account changes nothing. Tests: disposable add, exact-target sign-in, a mismatched sign-in, an expired or reused code, a lost reply, and a client key cannot manage accounts. Never an MCP tool. Operator check: both actions on a disposable gateway. Properties: a targeted flow may change only the selected account.

- [x] 7.4 Move the gateway's TeamClaude to 1.1.37 (CAI-5015)

  Only the pin; the old one moves to the list of earlier versions from 7.26. Starts after 7.24, which can replace the container, and 7.27. The quota probe is 7.25. Moving the live balancer is a separate operator step. The operator saves its data volume by hand first, because 7.24 makes no copy.

- [ ] 7.5 OPS (no PR): on the live gateway, the operator sees every account and signs one Claude and one Codex account in again from the web app (CAI-4482)

  Closes the parent ticket of 7.1 to 7.3 and 7.28 to 7.30. The Codex sign-in waits until a live account needs one.

- [ ] 7.6 Later: Cairn signs a rejected TeamClaude account in again without the operator (CAI-4440)

  Uses the sign-in of 7.3. The ticket still describes one TeamClaude per machine and is rewritten first.

- [ ] 7.7 Later: TeamClaude weighs each account's saved resets when it picks one (CAI-4524)

  Part of it was merged into a patch that the live gateway does not run. Waits for CAI-5016, which decides which patched behaviours are kept.

- [ ] 7.8 Later: codex-lb weighs each account's reset credits when it picks one (CAI-4525)

  Follows the choice made for 7.7.

- [ ] 7.9 Later: jetragon's TeamClaude and codex-lb use yo as their last account (CAI-4465)

  Decided on Dec 24, 2026: lanes do not use yo. It serves the review service on all machines, as an OpenAI-compatible endpoint. Starts when yo has a model that the operator wants lanes on.

- [ ] 7.10 Later: local limits for assisted sign-in repairs (CAI-4373)

  Starts when signing the machines in by hand becomes a burden. Task 3.2 of `fleet-agent-cli-sign-in`, which holds the details of 7.10 to 7.16.

- [ ] 7.11 Later: a direct connection between two machines for a sign-in (CAI-4374)

  Starts together with 7.10. Task 4.1 there.

- [ ] 7.12 Later: native sign-in on the M1 (CAI-4376)

  Task 4.3 there. Starts after 7.20.

- [ ] 7.13 Later: native sign-in on member-b (CAI-4377)

  Task 4.4 there. Starts after 7.20.

- [ ] 7.14 Later: local sign-in grants and the operator's approval (CAI-4378)

  Task 4.5 there. Starts after 7.20.

- [ ] 7.15 Later: run one approved sign-in attempt (CAI-4379)

  Task 5.1 there.

- [ ] 7.16 Later: start an assisted sign-in from Fleet Health (CAI-4380)

  Task 5.2 there.

- [x] 7.17 agent-config: a read-only login for codex-lb on the gateway machine (CAI-4530)

  Task 2.5 of `provider-account-usage`. Merged as agent-config #693: codex-lb's guest login with a password, in place of a second user with the role Viewer.

- [x] 7.18 The connector reads the Codex accounts from codex-lb with the guest login, and the Usage page shows them (CAI-4532, cairn #383 merged, 619c85822)

  Tasks 2.3 and 2.4 of `provider-account-usage`, in one PR.

- [x] 7.19 OPS (no PR): The guest password file is read by the existing private-file reader (CAI-4531)

  Closed without code: `readPrivateClientKey` already refuses links, other owners and wider access.

- [ ] 7.20 Later: keep the sign-in helper's rights away from lanes and review seats (CAI-4375)

  Task 4.2 of `fleet-agent-cli-sign-in`; the ticket is in the same security project. Starts after 7.10 and 7.11.

- [ ] 7.21 Later: the Usage page keeps the other provider's accounts when one provider's reading reaches its cutoff (CAI-6673)

  Waits until somebody sees the page go blank for a moment. The earliest cutoff blanks both providers, whether it is a provider's reading or one quota window. 7.1 changes the snapshot and leaves this as it is.

- [x] 7.22 The director reads every account's usage through an MCP tool (CAI-6699, cairn #418 merged, 0a632dfb3)

  One read-only tool returns the same snapshot as `cairn usage --json`. It comes before 7.1, so that the sign-in state ships with a tool.

- [x] 7.23 Settings lists the gateway's Claude and Codex accounts on their provider rows (CAI-6700, cairn #451 merged, 499b7e524)

  Starts after 7.1. Uses the snapshot and the account row of the Usage page. View only; 7.2 and 7.3 add the actions.

- [x] 7.24 One command moves a TeamClaude container that Cairn runs to the pinned version, and a failed move puts the previous container back (CAI-6727)

  Starts after 7.26. The command `cairn model-gateway update` runs after a yes; a Cairn upgrade never runs it. Cairn makes no copy of the data volume and restores none: a copy could overwrite the only sign-ins that still work, and user-config-resolution forbids copying provider credentials. Only this command continues a stopped move. codex-lb and the Gemini balancer are not moved by it. The approach gate of Dec 23 set this.

- [x] 7.25 A new gateway install turns on TeamClaude's quota probe (CAI-6728)

  Without it, accounts that nobody uses show old or missing usage. A value that is already set stays.

- [x] 7.26 An upgrade leaves a gateway container on an earlier pinned version alone, and its install record still loads (CAI-6744)

  Comes before 7.24. Today Cairn knows only the current pin, so after a new pin it refuses the container it made. It gets a list of its earlier versions, and the upgrade prints one line with the 7.24 command.

- [x] 7.27 Cairn remembers which version a missing gateway container ran, without taking its volume for someone else's (CAI-6807)

  Comes before 7.4. Today the entry of a missing container on an earlier version looks like the entry of a container that its owner made. An uninstall then keeps Cairn's own volume, sign-ins included. A container on the current version is not remembered at all, so after a later version change the new version would start on the old volume. A test fails when a version changes and the old one is not listed.

- [x] 7.28 Settings acts on codex-lb accounts through one operator path, and lists them from it (CAI-6831)

  The operator action path that 7.3 and 9.5 reuse, the admin login read from a private file on the gateway machine with the narrowest role that a probe on a disposable codex-lb allows and that needs no write into codex-lb's database, and one owner read that gives each row its handle, label, state and usage. The approach gate of Dec 24 set this. Setting the config key needs a connector restart, which cuts running turns.

- [x] 7.29 The operator renames and removes a codex-lb account in Settings (CAI-6832)

  Starts after 7.28. Rename is here because accounts without a safe label look alike before a removal. A write is confirmed by reading the list back and is never sent again. Tests: disposable rename and removal, a retired handle and a lost reply.

- [x] 7.30 Settings lists the gateway's Claude accounts, read from TeamClaude (CAI-6874)

  Starts after 9.5. The operator action path of 7.28, with a script inside the TeamClaude container: safe name, state and usage, view only. A gateway on an earlier TeamClaude keeps the Usage rows and says it needs an update.

- [x] 7.31 The operator removes a Claude account in Settings, and renames one if TeamClaude can (CAI-6875)

  Starts after 7.3. Rename is included only if a probe shows that a reload keeps the running accounts.

- [x] 7.32 An empty provider row in Settings says what to do (CAI-6879)

  Starts after 7.3. Part of taking the Claude and Codex sign-in out of setup. Its own line for each case: no account, kind not installed, usage not read yet, codex-lb without a login for Cairn, gateway not reachable. Gemini without a key comes with the row of 7.34. "No accounts" only from a fresh empty reading. The account buttons work while usage lags. No new reading, no button that creates a container, no Gemini key field. Tests: each case shows its line; a stale or missing reading never reads "No accounts". Operator check: Settings, Providers on a host whose gateway has no account.

- [x] 7.33 A Claude or Codex agent is not started on a gateway without an account, and Fleet Health says so (CAI-6880)

  Uses the usage reading of 7.1 and 7.18. One check for the start and for Fleet Health: a fresh empty reading, from the gateway that the target machine uses, for a start that takes that route. Every other reading starts as before. It comes before a pane is made, before a restart stops the agent and before the wrap-up of a permission switch. After an account is added, a reading that began before no longer counts. An agent started by hand still gets the gateway's own 429. Tests: refused with nothing changed; stale, missing and unconfigured readings start; own login starts; the start after an added account. Operator check: Fleet Health and one start on a host whose gateway has no account.

- [x] 7.34 The operator adds a Gemini API key to the gateway in Settings, and sees which keys it holds (CAI-6889)

  Starts after 7.32 and 7.47. The key goes into the same pool of CLIProxyAPI as with `cairn model-gateway login gemini`, which stays. The row lists the keys by the fingerprint that the command prints, and without a key it says what to do. Operator only, never an MCP tool; the key is in no log, error, address, browser storage or query cache, and the host keeps no copy. The approach gate passed on Dec 24, 2026: the key travels as a plain field of one action of its own, only over an encrypted or loopback connection, and the page shows the key field only after the host has said that transport debug output is off. First a check, with a made-up key, that CLIProxyAPI does not log it. Replacing and removing stay with the command. Tests: added and listed by fingerprint, a key already there, a lost reply, a stopped container, a bearer token and a lane refused, the key in no reply or log line. Operator check: Settings, Providers on a host whose gateway has Gemini.

- [x] 7.35 OPS (no PR): the gateway machine's Cairn reads the live Codex accounts, and Settings and the reviews use them (CAI-6895)

  One config change on the gateway machine: the Codex usage reader with its guest login, the managed Codex source, reviews on the shared accounts, and the Operator login for the Codex list in Settings. It goes in with a Cairn update, because it needs a restart. The operator runs the command that makes this login. Without it the rest still goes in, and the list waits.

- [x] 7.36 agent-config: the read-only login script signs in to codex-lb by name (CAI-6897)

  codex-lb refuses a login without a name once a second user has a password, and 7.35 adds that user.

- [x] 7.37 agent-config: agent-browser fills in the user name when codex-lb's sign-in form asks for one (CAI-6902)

  With the second user of 7.35 the dashboard's form asks for a name too. Adding or renewing a Codex account by agent needs that sign-in.

- [x] 7.38 Settings adds and removes an Anthropic API key in TeamClaude, and no request uses it unless it names that key (CAI-6926)

  Starts after 7.31 and 7.34, whose way for a key it uses. The specs name this key as an exception, as they do the Gemini key. The key is saved as an account that is switched off and named `paid-<name>`, in one write: rotation skips it, and a request that names it still reaches it. Shown in a throwaway TeamClaude: with every subscription full, a request that names no key does not reach it, also after a restart and after `cairn model-gateway update`. A paid key never counts as an account, and it can always be removed. The installer is not changed. The page says that a spending limit is set at Anthropic.

- [x] 7.39 Settings adds and removes an OpenAI API key in the Gemini balancer, and a request reaches it only by that key's own model names (CAI-6927)

  Starts after 7.34 and 7.38. The key gets the prefix `paid-<name>`. First `force-model-prefix` is on and an entry that catches the model name `auto` is in, both read back; then the key is written. Shown on the pinned image: a plain model name, `auto`, an unknown prefix and an empty name do not reach it, even after a restart. New endpoint names may not start with `paid-`. The page says that a spending limit is set at OpenAI, and that a removed key is also deleted there. codex-lb was the first choice; there, a request that compacts a conversation goes to a subscription even with a tied client key.

- [x] 7.40 A Claude agent on a paid key keeps it, and never changes to it by itself (CAI-6928)

  Starts after 7.54. The merged 7.54 runs once with a real Claude Code, a made-up key and a stand-in upstream, on macOS and on Windows.

- [x] 7.55 The start page offers paid keys and shows a conversation's saved one (CAI-7070)

  Starts after 7.40. The account field, locked on the saved key of a listed resume and open on "Subscriptions" for one the list doesn't hold, the key in the confirmation, a line where the key list can't be read, and the guide.

- [x] 7.41 A Codex agent can be started on a paid key, by a visible choice, and never changes to it by itself (CAI-6929)

  Starts after 7.40 and 7.44. The contract, the connector and the host. Before a pane is made, the host asks whether the key serves the model, of the new start or saved with the conversation. An agent that Cairn brings back asks before its launch and stays closed with the key's name where the key cannot serve it. The start form and the guide are 7.57.

- [x] 7.57 The start form and the guide offer a paid key for a Codex agent (CAI-7139)

  Starts after 7.41.

- [ ] 7.58 OPS (no PR): one short real run of a Claude and a Codex agent, each on a paid key (CAI-7138)

  Starts after 7.55 and 7.57. The operator is asked for the keys only then.

- [ ] 7.59 A Gemini start on Windows tries its check again when it ran out of time (CAI-7129)

- [x] 7.60 The connector's saved-port test no longer fails when the system hands out the same free port again (CAI-7130)

- [x] 7.43 Cairn remembers which Claude conversation uses a paid key, and every start and resume follows it or is refused (CAI-6943)

  Starts after 7.38. The connector's part of 7.40. A list of its own holds session ID and key name, because an agent's record holds only its newest session. The pane's own port names the key to TeamClaude.

- [x] 7.44 A Codex conversation on a paid key runs through the Gemini balancer, and every start and resume follows that choice or is refused (CAI-6946)

  Starts after 7.39 and 7.43. The connector's part of 7.41: one paid Codex port for each machine, and a provider ID of its own, so that a resume by hand cannot go on with a subscription.

- [ ] 7.46 Later: one fleet machine uses its own Claude and Codex logins instead of the gateway (CAI-6906)

  An idea of the operator for later (Dec 24, 2026). Starts when the operator asks for it.

- [x] 7.47 The Gemini key pool moves from the CLI package to host-service, so the connector can use it (CAI-6958, cairn #792 merged, 1ac74dd21)

  Split from 7.34, whose patch is too large for one review. The usage part stays in the CLI. No behaviour changes, so no review panel.

- [ ] 7.48 Cairn alerts the operator once when a Claude or Codex account of the gateway needs a sign-in or was switched off by its provider (CAI-3183)

  Starts when an urgent Operator ask can reach the operator's phone (CAI-5134). One ask for each account until it works again, never for a used-up limit; "could not read" for a longer time is an ask of its own. Needs an account handle that stays the same across restarts, so an approach gate comes first.

- [x] 7.49 The operator signs a Google account in to the Gemini balancer in Settings, sees it there and removes it (CAI-6977)

  The page over 7.50. The Gemini row works like the Claude row of 7.3: a link, one pasted address, the list, signing in again and removing. It shows an account that Google blocked or that needs a sign-in. The key form is hidden while an account is there. No rename and no usage windows. Removing the last account says that Gemini stops on every machine. Operator check: Settings, Providers on the gateway machine.

- [x] 7.50 The gateway signs a Google account in to the Gemini balancer for the operator, lists it and removes it (CAI-6994)

  The lasting form of the sign-in of Dec 24, 2026, which ran with the balancer's own command. With a Gemini key in the pool, a sign-in is refused; the other way round is 7.52. Operator only, never an MCP tool. Tests: added and listed, another account on a targeted sign-in, an expired or refused sign-in, a lost reply, a stopped container, a key in the pool, the address in no reply or log line.

- [x] 7.51 The page, the session list and cairn-move know when a Claude conversation runs on a paid key (CAI-7008)

  Second half of 7.43, whose patch was over the review's size limit. A move carries the record and confirms it on the other machine, or refuses; the line that the move prints is no plain `claude --resume` for such a conversation. Comes before 7.40, which is the first way to choose a paid key.

- [x] 7.56 A new gateway lets one Codex account hold 16 connections at once, instead of codex-lb's own 8 (CAI-7099)

  codex-lb counts a connection for as long as it is open and keeps one per account free, so three accounts stopped the fleet at 21 Codex connections and the account preference had no effect. The live gateway has 16 since Dec 25, 2026, 10:16 PM ET, as the dashboard value `proxyAccountStreamLimit`. A value that a person set there wins, and a container from before this change stays as it is. Tests: a new gateway, a person's value, an older container.

- [x] 7.54 The host starts and restarts a Claude agent on a paid key only for the operator, and Cairn Web shows which agents and conversations are paid (CAI-7034)

  First half of 7.40, split before any code was written. The spawn relay refuses the field, and a start or a permission switch asks for the exact paid key before anything is stopped. The page shows the mark, never offers a plain `claude --resume` for a paid conversation, and shows a record that cannot be read as unreadable. A read-only tool for the director. Nothing on the page can choose a paid key yet.

- [x] 7.52 The Gemini balancer's install writes the Google model names, turns paid credits off, and refuses a key beside a Google account (CAI-7017)

  Second half of 7.50, whose patch was over the review's size limit. It writes only when something differs and keeps every other entry. Adding or rotating a key is refused while an account is there or the list cannot be read; removing one stays possible. A run on the pinned image comes before the merge, which waits for the public cutover.

- [x] 7.53 Cairn asks a machine whether a paid OpenAI key serves a model, and a paid Codex start carries that route (CAI-7029)

  Split from 7.44.

  The host asks the machine, and the answer is served, not served or unreadable. A served answer carries the route of a start on that key. A start that names a paid Codex key is refused without an expected route, and asks again before it launches. Nothing calls the question before 7.41.

## 9. Other OpenAI-compatible endpoints

- [x] 9.1 SPIKE (no PR): CLIProxyAPI serves an endpoint that the operator adds (CAI-6618)

  Answered on Dec 23, 2026: it can, and it can hold paid Claude and OpenAI keys too. Two endpoints with the same model name share the requests, and a failed Gemini request can go on to an endpoint, unless each endpoint has a prefix and the balancer insists on it. 9.4 and 9.5 build on it. The answers are on the ticket.

- [x] 9.2 The program in front of yo moves from agent-config into Cairn (CAI-6617)

  An optional service on the machine that has yo. agent-config drops its copy afterwards (CAI-6624).

- [ ] 9.3 Later: a Codex lane can use a company endpoint (CAI-4155)

  No lane reaches an endpoint of 9.4 yet: the connector's Gemini port lets only Gemini model paths through. Starts when yo has a model that the operator wants lanes on. The design then picks between a way to 9.4's endpoints and codex-lb's own list. Other kinds of lanes are not planned.

- [x] 9.4 The gateway stores OpenAI-compatible endpoints in its Gemini balancer, and a request reaches one only by that endpoint's own name (CAI-6765)

  With a command on the gateway machine, the only place where an endpoint's key is entered or replaced. The spec gets the rules first, then an approach gate. Every write carries `If-Match`, and a stored key never leaves the gateway machine. An endpoint needs at least one model in its list; without one the balancer answers 400. The rules also cover taking Gemini out of the gateway: it deletes the endpoints and their keys, and the warning before it names them.

- [x] 9.5 Settings lists these endpoints, and the operator renames, turns off and removes one there (CAI-6766)

  Uses the operator action path of 7.28, and its rename and remove controls of 7.29. The path carries no key. For a new endpoint or a new key, Settings shows the 9.4 command; typing a key there waits for the secrets design. Endpoints have the balancer's cooldown off (9.4), so there is no locked state to show.

- [x] 9.6 The director reads, renames, turns off and turns on these endpoints through an MCP tool (CAI-6867)

  Every session that sees the account usage tool can read the list; a lane is not offered it, and the host does not check the caller of the list. Only the named director writes, and the host refuses a change from anyone else. The tool has no remove for now: it comes when 6.35 and 6.37 of `tracked-work-items` are proven.

## Tasks that left the plan

Their numbers are not used again.

| Task | Why it left |
| --- | --- |
| 2.4, 4.1, 4.2, 4.4, 4.5 | Settings key writes, request grants and forwarding for paid Claude and OpenAI keys. The operator wants such keys (Dec 24, 2026). Tasks 7.38 to 7.41, 7.43 and 7.44 build them on what TeamClaude and the Gemini balancer offer. |
| 7.42 | It tied every machine's client key to an empty source in codex-lb (CAI-6941). The paid OpenAI key went into the Gemini balancer, so nothing has to be tied. |
| 4.26 | The Claude port passes on listed targets only (CAI-6609). Claude reads any website through that port, so a list breaks lanes. 4.27 covers it. |
| 3.3, 3.4 | One eligibility check and saved policy across upgrades. They need 3.2, which is not scheduled. |
| 5.3, 5.4 | Managed Muse. It waits for CAI-2684 in the project "Muse Code harness". One active Muse account stays a requirement in the spec. |
| 4.60 | It repaired the WSL of one machine (CAI-7147, canceled). |
| 5.7, 5.8 | Muse through the gateway (CAI-7320, CAI-7321, canceled). Meta bills Muse by use there, as 5.6 showed. Muse runs in its own program with the machine's own sign-in, on the plan. |
| 8.1 to 8.4 | A checklist per provider. Claude, Codex, Muse and Antigravity lanes already start on the fleet's machines (CAI-5662, CAI-5667), and the paid routes that these lists would check are not scheduled. |

## Related work elsewhere

- Assisted sign-in on fleet machines is planned in `fleet-agent-cli-sign-in`. All its open tasks are later.
- Native status-line and hook reports from Muse and Antigravity stay in their own efforts: CAI-4204, CAI-4206, CAI-4611, CAI-4626, CAI-4658, CAI-4659.
- How TeamClaude picks between accounts belongs to the project "Pooled Claude account routing".

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": null, "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "1.2", "ticket": "CAI-5972", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "2.1", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "2.2", "ticket": "CAI-4759", "noPr": null, "dependsOn": ["2.5"], "complexity": "judgment", "gate": null },
    { "task": "2.3", "ticket": "CAI-5241", "noPr": null, "dependsOn": ["2.6", "9.1"], "waitsFor": "Somebody other than the operator, or a program he does not trust, runs on the gateway machine.", "complexity": "judgment", "gate": null },
    { "task": "2.5", "ticket": "CAI-4767", "noPr": null, "dependsOn": [], "waitsFor": "The operator wants to switch a provider off for the whole fleet.", "complexity": "judgment", "gate": "none" },
    { "task": "2.6", "ticket": "CAI-5247", "noPr": null, "dependsOn": ["9.1"], "waitsFor": "Somebody other than the operator, or a program he does not trust, runs on the gateway machine.", "complexity": "judgment", "gate": "none" },
    { "task": "2.7", "ticket": "CAI-5238", "noPr": null, "dependsOn": [], "waitsFor": "The operator asks for shared service tokens to be built.", "complexity": "judgment", "gate": "none" },
    { "task": "3.1", "ticket": "CAI-2695", "noPr": null, "dependsOn": ["2.2"], "complexity": "judgment", "gate": null },
    { "task": "3.2", "ticket": "CAI-4763", "noPr": null, "dependsOn": ["2.1", "2.2", "3.1"], "complexity": "judgment", "gate": null },
    { "task": "4.3", "ticket": "CAI-5234", "noPr": null, "dependsOn": ["4.11", "4.13", "4.22", "4.45", "4.51", "4.52", "4.56", "6.5", "6.6", "6.7", "6.9"], "complexity": "judgment", "gate": null },
    { "task": "4.6", "ticket": "CAI-5968", "noPr": null, "dependsOn": ["1.2"], "complexity": "standard", "gate": null },
    { "task": "4.7", "ticket": "CAI-5977", "noPr": null, "dependsOn": ["4.6"], "complexity": "judgment", "gate": "none" },
    { "task": "4.8", "ticket": "CAI-5973", "noPr": null, "dependsOn": ["4.6", "4.14"], "complexity": "judgment", "gate": "none" },
    { "task": "4.9", "ticket": "CAI-5974", "noPr": null, "dependsOn": ["4.8", "4.15", "4.16"], "complexity": "judgment", "gate": "none" },
    { "task": "4.10", "ticket": "CAI-5975", "noPr": null, "dependsOn": ["4.6", "4.7"], "complexity": "judgment", "gate": "none" },
    { "task": "4.11", "ticket": "CAI-5976", "noPr": null, "dependsOn": ["4.8"], "complexity": "judgment", "gate": "none" },
    { "task": "4.12", "ticket": "CAI-5242", "noPr": null, "dependsOn": ["4.9", "4.10"], "complexity": "judgment", "gate": "none" },
    { "task": "4.13", "ticket": "CAI-5969", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.14", "ticket": "CAI-5978", "noPr": null, "dependsOn": ["4.6"], "complexity": "judgment", "gate": "none" },
    { "task": "4.15", "ticket": "CAI-5990", "noPr": null, "dependsOn": ["4.8"], "complexity": "judgment", "gate": "none" },
    { "task": "4.16", "ticket": "CAI-5989", "noPr": null, "dependsOn": ["4.8"], "complexity": "judgment", "gate": "none" },
    { "task": "4.17", "ticket": "CAI-6550", "noPr": null, "dependsOn": ["4.14"], "complexity": "standard", "gate": "none" },
    { "task": "4.18", "ticket": "CAI-6556", "noPr": null, "dependsOn": ["4.8"], "complexity": "standard", "gate": "none" },
    { "task": "4.19", "ticket": "CAI-6555", "noPr": null, "dependsOn": ["4.8", "4.9", "4.25"], "complexity": "judgment", "gate": "none" },
    { "task": "4.20", "ticket": "CAI-6557", "noPr": null, "dependsOn": ["4.14", "4.17"], "complexity": "judgment", "gate": "none" },
    { "task": "4.21", "ticket": "CAI-5997", "noPr": null, "dependsOn": ["4.7", "6.6"], "complexity": "judgment", "gate": "none" },
    { "task": "4.22", "ticket": "CAI-6558", "noPr": null, "dependsOn": ["4.18", "4.19", "4.20", "4.21", "4.25"], "complexity": "standard", "gate": "none" },
    { "task": "4.23", "ticket": "CAI-6553", "noPr": null, "dependsOn": ["4.17"], "complexity": "judgment", "gate": "none" },
    { "task": "4.24", "ticket": "CAI-5269", "noPr": null, "dependsOn": ["4.13", "4.17", "4.22", "4.45"], "waitsFor": "The operator decides whether the few tool keys stay on the machines.", "complexity": "judgment", "gate": "none" },
    { "task": "4.25", "ticket": "CAI-6596", "noPr": null, "dependsOn": ["4.8", "4.9"], "complexity": "judgment", "gate": "none" },
    { "task": "4.27", "ticket": "CAI-6610", "noPr": null, "dependsOn": [], "waitsFor": "A program that is not ours runs on a fleet machine and can reach 127.0.0.1.", "complexity": "judgment", "gate": "none" },
    { "task": "4.28", "ticket": "CAI-2483", "noPr": null, "dependsOn": ["4.22", "4.49"], "complexity": "judgment", "gate": "none" },
    { "task": "4.29", "ticket": "CAI-5461", "noPr": null, "dependsOn": ["4.22"], "complexity": "judgment", "gate": "none" },
    { "task": "4.30", "ticket": "CAI-4852", "noPr": null, "dependsOn": [], "waitsFor": "The relay refuses streams again, as on Nov 30, 2026.", "complexity": "judgment", "gate": "none" },
    { "task": "4.31", "ticket": "CAI-4912", "noPr": null, "dependsOn": [], "waitsFor": "Leftover processes of the file rights check cause harm again.", "complexity": "judgment", "gate": "none" },
    { "task": "4.32", "ticket": "CAI-5815", "noPr": null, "dependsOn": [], "waitsFor": "The operator chooses the machine that runs the gateway.", "complexity": "judgment", "gate": "none" },
    { "task": "4.33", "ticket": "CAI-2414", "noPr": "OPS", "dependsOn": ["4.28", "4.29"], "complexity": "judgment", "gate": "none" },
    { "task": "4.34", "ticket": "CAI-6633", "noPr": null, "dependsOn": [], "waitsFor": "A gateway machine changes its Docker engine.", "complexity": "standard", "gate": "none" },
    { "task": "4.35", "ticket": "CAI-6696", "noPr": null, "dependsOn": ["4.19"], "complexity": "standard", "gate": "none" },
    { "task": "4.36", "ticket": "CAI-6713", "noPr": null, "dependsOn": ["4.22"], "complexity": "standard", "gate": "none" },
    { "task": "4.37", "ticket": "CAI-6714", "noPr": null, "dependsOn": ["4.22"], "complexity": "standard", "gate": "none" },
    { "task": "4.38", "ticket": "CAI-6726", "noPr": null, "dependsOn": ["4.22"], "complexity": "judgment", "gate": "none" },
    { "task": "4.39", "ticket": "CAI-6732", "noPr": null, "dependsOn": ["4.36", "4.38"], "complexity": "judgment", "gate": "none" },
    { "task": "4.40", "ticket": "CAI-6729", "noPr": "OPS", "dependsOn": ["4.22"], "complexity": "standard", "gate": "none" },
    { "task": "4.41", "ticket": "CAI-6730", "noPr": null, "dependsOn": ["4.22"], "complexity": "standard", "gate": "none" },
    { "task": "4.42", "ticket": "CAI-6731", "noPr": null, "dependsOn": [], "waitsFor": "A setup reports a gateway kind that is not there afterwards.", "complexity": "standard", "gate": "none" },
    { "task": "4.43", "ticket": "CAI-6742", "noPr": "OPS", "dependsOn": ["4.38"], "waitsFor": "The operator says yes to 4.45; the line goes in with it.", "complexity": "standard", "gate": "none" },
    { "task": "4.44", "ticket": "CAI-6751", "noPr": null, "dependsOn": ["4.39"], "complexity": "standard", "gate": "none" },
    { "task": "4.45", "ticket": "CAI-6750", "noPr": "OPS", "dependsOn": ["4.39", "4.43", "4.44", "4.47", "4.50"], "waitsFor": "The operator says yes to turning Gemini on in the live gateway.", "complexity": "standard", "gate": "none" },
    { "task": "4.46", "ticket": "CAI-6755", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.47", "ticket": "CAI-6764", "noPr": null, "dependsOn": ["4.22"], "complexity": "standard", "gate": "none" },
    { "task": "4.48", "ticket": "CAI-6824", "noPr": null, "dependsOn": ["4.45", "7.34", "7.50"], "complexity": "judgment", "gate": "none" },
    { "task": "4.49", "ticket": "CAI-6834", "noPr": null, "dependsOn": ["4.22"], "complexity": "judgment", "gate": "none" },
    { "task": "4.50", "ticket": "CAI-6839", "noPr": null, "dependsOn": ["4.47"], "complexity": "standard", "gate": "none" },
    { "task": "4.51", "ticket": "CAI-6980", "noPr": null, "dependsOn": ["4.50"], "complexity": "standard", "gate": "none" },
    { "task": "4.52", "ticket": "CAI-7051", "noPr": null, "dependsOn": ["4.45", "4.56"], "complexity": "standard", "gate": "none" },
    { "task": "4.53", "ticket": "CAI-6989", "noPr": null, "dependsOn": [], "waitsFor": "The Web V1 work is done.", "complexity": "standard", "gate": "none" },
    { "task": "4.54", "ticket": "CAI-6998", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.55", "ticket": "CAI-7020", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.56", "ticket": "CAI-7027", "noPr": null, "dependsOn": ["4.45"], "complexity": "judgment", "gate": "none" },
    { "task": "4.57", "ticket": "CAI-5323", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "4.58", "ticket": "CAI-7157", "noPr": null, "dependsOn": ["4.57"], "waitsFor": "New WSL sessions fail again on the gateway machine although both connection buffers are 28672, or another Windows machine becomes the gateway.", "complexity": "judgment", "gate": "none" },
    { "task": "4.59", "ticket": "CAI-7122", "noPr": null, "dependsOn": [], "waitsFor": "Web V1 is finished.", "complexity": "judgment", "gate": "none" },
    { "task": "4.61", "ticket": "CAI-7184", "noPr": null, "dependsOn": ["4.45"], "complexity": "judgment", "gate": "none" },
    { "task": "4.62", "ticket": "CAI-7295", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "4.63", "ticket": "CAI-7296", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "4.64", "ticket": "CAI-7297", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "4.65", "ticket": "CAI-7190", "noPr": null, "dependsOn": ["4.61"], "complexity": "standard", "gate": "none" },
    { "task": "4.66", "ticket": "CAI-7298", "noPr": null, "dependsOn": ["4.62", "4.63"], "complexity": "judgment", "gate": "none" },
    { "task": "4.67", "ticket": "CAI-7299", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "4.68", "ticket": "CAI-7300", "noPr": null, "dependsOn": [], "waitsFor": "The operator's recorded yes (CAI-7287).", "complexity": "judgment", "gate": "none" },
    { "task": "4.69", "ticket": "CAI-7301", "noPr": null, "dependsOn": ["4.62", "4.63", "4.64", "4.66", "4.67", "4.68", "4.74", "4.75", "4.76"], "waitsFor": "CAI-7307 and CAI-7386.", "complexity": "judgment", "gate": "none" },
    { "task": "4.70", "ticket": "CAI-7302", "noPr": null, "dependsOn": ["4.69"], "complexity": "judgment", "gate": "none" },
    { "task": "4.71", "ticket": "CAI-7303", "noPr": "OPS", "dependsOn": ["4.70"], "complexity": "judgment", "gate": "none" },
    { "task": "4.72", "ticket": "CAI-7275", "noPr": "SPIKE", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.73", "ticket": "CAI-7285", "noPr": null, "dependsOn": ["4.62", "4.63", "4.64", "4.66", "4.67", "4.68", "4.69", "4.70", "4.71", "4.74", "4.75", "4.76"], "complexity": "judgment", "gate": "none" },
    { "task": "4.74", "ticket": "CAI-7407", "noPr": null, "dependsOn": ["4.68"], "complexity": "judgment", "gate": "none" },
    { "task": "4.75", "ticket": "CAI-7412", "noPr": null, "dependsOn": ["4.68"], "complexity": "standard", "gate": "none" },
    { "task": "4.76", "ticket": "CAI-7417", "noPr": null, "dependsOn": ["4.68"], "complexity": "standard", "gate": "none" },
    { "task": "4.77", "ticket": "CAI-7430", "noPr": null, "dependsOn": [], "waitsFor": "The Web V1 work is done.", "complexity": "judgment", "gate": "none" },
    { "task": "4.78", "ticket": "CAI-7507", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.79", "ticket": "CAI-7508", "noPr": null, "dependsOn": [], "waitsFor": "Version 1.0.0 is out.", "complexity": "judgment", "gate": "none" },
    { "task": "4.80", "ticket": "CAI-7562", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.81", "ticket": "CAI-7173", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.82", "ticket": "CAI-7537", "noPr": null, "dependsOn": [], "waitsFor": "CAI-7539.", "complexity": "judgment", "gate": "none" },
    { "task": "4.83", "ticket": "CAI-7538", "noPr": null, "dependsOn": ["4.82"], "complexity": "judgment", "gate": "none" },
    { "task": "4.84", "ticket": "CAI-7600", "noPr": null, "dependsOn": ["4.67"], "complexity": "standard", "gate": "none" },
    { "task": "4.85", "ticket": "CAI-7576", "noPr": null, "dependsOn": ["4.82", "4.83"], "complexity": "judgment", "gate": "none" },
    { "task": "4.86", "ticket": "CAI-7267", "noPr": null, "dependsOn": [], "waitsFor": "A Windows gateway machine runs its gateways outside WSL.", "complexity": "judgment", "gate": "none" },
    { "task": "4.87", "ticket": "CAI-7197", "noPr": null, "dependsOn": [], "waitsFor": "The Web V1 work is done.", "complexity": "judgment", "gate": "none" },
    { "task": "4.88", "ticket": "CAI-7178", "noPr": null, "dependsOn": [], "waitsFor": "The Web V1 work is done.", "complexity": "judgment", "gate": "none" },
    { "task": "4.89", "ticket": "CAI-7177", "noPr": null, "dependsOn": [], "waitsFor": "The Web V1 work is done.", "complexity": "judgment", "gate": "none" },
    { "task": "5.1", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "5.1.1", "ticket": null, "noPr": null, "dependsOn": ["5.1"], "complexity": "standard", "gate": null },
    { "task": "5.2", "ticket": null, "noPr": null, "dependsOn": ["5.1.1"], "complexity": "judgment", "gate": null },
    { "task": "5.5", "ticket": "CAI-4382", "noPr": null, "dependsOn": [], "waitsFor": "A machine's Muse sign-in runs out.", "complexity": "judgment", "gate": "none" },
    { "task": "5.6", "ticket": "CAI-7311", "noPr": "SPIKE", "dependsOn": [], "waitsFor": "The operator signs in to Meta.", "complexity": "standard", "gate": "none" },
    { "task": "5.9", "ticket": "CAI-7630", "noPr": "SPIKE", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.10", "ticket": "CAI-7631", "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.11", "ticket": "CAI-7632", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.1", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": null },
    { "task": "6.2", "ticket": "CAI-4770", "noPr": null, "dependsOn": ["6.1"], "complexity": "judgment", "gate": null },
    { "task": "6.3", "ticket": "CAI-4673", "noPr": null, "dependsOn": ["6.2"], "waitsFor": "A Gemini lane on Windows fails because the service cannot find agy.", "complexity": "judgment", "gate": null },
    { "task": "6.3.1", "ticket": "CAI-5235", "noPr": null, "dependsOn": ["6.1"], "complexity": "judgment", "gate": null },
    { "task": "6.4", "ticket": "CAI-4676", "noPr": null, "dependsOn": ["4.21", "6.6"], "complexity": "judgment", "gate": null },
    { "task": "6.5", "ticket": "CAI-4678", "noPr": null, "dependsOn": ["6.4"], "complexity": "standard", "gate": null },
    { "task": "6.6", "ticket": "CAI-5233", "noPr": null, "dependsOn": ["4.7", "4.12", "6.3.1"], "complexity": "judgment", "gate": null },
    { "task": "6.7", "ticket": "CAI-5996", "noPr": null, "dependsOn": ["6.6"], "complexity": "judgment", "gate": "none" },
    { "task": "6.8", "ticket": "CAI-6031", "noPr": null, "dependsOn": ["6.7"], "waitsFor": "CAI-5273 and CAI-6957 are in, and a Claude or Codex agent waits behind a slow Gemini agent.", "complexity": "judgment", "gate": "none" },
    { "task": "6.9", "ticket": "CAI-6975", "noPr": null, "dependsOn": ["6.12"], "complexity": "judgment", "gate": "none" },
    { "task": "6.10", "ticket": "CAI-6992", "noPr": null, "dependsOn": ["6.7"], "complexity": "judgment", "gate": "none" },
    { "task": "6.11", "ticket": "CAI-7024", "noPr": null, "dependsOn": ["6.10"], "complexity": "judgment", "gate": "none" },
    { "task": "6.12", "ticket": "CAI-7025", "noPr": null, "dependsOn": ["6.11"], "complexity": "judgment", "gate": "none" },
    { "task": "7.1", "ticket": "CAI-5010", "noPr": null, "dependsOn": ["2.1", "4.22", "7.18", "7.22"], "complexity": "judgment", "gate": null },
    { "task": "7.2", "ticket": "CAI-5012", "noPr": null, "dependsOn": ["7.29"], "complexity": "judgment", "gate": null },
    { "task": "7.3", "ticket": "CAI-5014", "noPr": null, "dependsOn": ["7.30"], "complexity": "judgment", "gate": null },
    { "task": "7.4", "ticket": "CAI-5015", "noPr": null, "dependsOn": ["4.22", "7.24", "7.27"], "complexity": "standard", "gate": "none" },
    { "task": "7.5", "ticket": "CAI-4482", "noPr": "OPS", "dependsOn": ["7.2", "7.3", "7.35"], "complexity": "judgment", "gate": "none" },
    { "task": "7.6", "ticket": "CAI-4440", "noPr": null, "dependsOn": ["7.3", "7.48"], "complexity": "judgment", "gate": "none" },
    { "task": "7.7", "ticket": "CAI-4524", "noPr": null, "dependsOn": [], "waitsFor": "CAI-5016 decides which patched TeamClaude behaviours are kept.", "complexity": "judgment", "gate": "none" },
    { "task": "7.8", "ticket": "CAI-4525", "noPr": null, "dependsOn": ["7.7"], "complexity": "judgment", "gate": "none" },
    { "task": "7.9", "ticket": "CAI-4465", "noPr": null, "dependsOn": ["9.2"], "waitsFor": "yo has a model that the operator wants lanes on.", "complexity": "judgment", "gate": "none" },
    { "task": "7.10", "ticket": "CAI-4373", "noPr": null, "dependsOn": [], "waitsFor": "Signing the machines in by hand becomes a burden.", "complexity": "judgment", "gate": "none" },
    { "task": "7.11", "ticket": "CAI-4374", "noPr": null, "dependsOn": [], "waitsFor": "Signing the machines in by hand becomes a burden.", "complexity": "judgment", "gate": "none" },
    { "task": "7.12", "ticket": "CAI-4376", "noPr": null, "dependsOn": ["7.20"], "complexity": "judgment", "gate": "none" },
    { "task": "7.13", "ticket": "CAI-4377", "noPr": null, "dependsOn": ["7.20"], "complexity": "judgment", "gate": "none" },
    { "task": "7.14", "ticket": "CAI-4378", "noPr": null, "dependsOn": ["7.20"], "complexity": "judgment", "gate": "none" },
    { "task": "7.15", "ticket": "CAI-4379", "noPr": null, "dependsOn": ["7.12", "7.13", "7.14"], "complexity": "judgment", "gate": "none" },
    { "task": "7.16", "ticket": "CAI-4380", "noPr": null, "dependsOn": ["7.15"], "complexity": "judgment", "gate": "none" },
    { "task": "7.17", "ticket": "CAI-4530", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "7.18", "ticket": "CAI-4532", "noPr": null, "dependsOn": ["7.17"], "complexity": "judgment", "gate": "none" },
    { "task": "7.19", "ticket": "CAI-4531", "noPr": "OPS", "dependsOn": ["7.17"], "complexity": "judgment", "gate": "none" },
    { "task": "7.20", "ticket": "CAI-4375", "noPr": null, "dependsOn": ["7.10", "7.11"], "complexity": "judgment", "gate": "none" },
    { "task": "7.21", "ticket": "CAI-6673", "noPr": null, "dependsOn": [], "waitsFor": "Somebody sees the Usage page go blank for a moment.", "complexity": "standard", "gate": "none" },
    { "task": "7.22", "ticket": "CAI-6699", "noPr": null, "dependsOn": ["7.18"], "complexity": "standard", "gate": "none" },
    { "task": "7.23", "ticket": "CAI-6700", "noPr": null, "dependsOn": ["7.1"], "complexity": "standard", "gate": "none" },
    { "task": "7.24", "ticket": "CAI-6727", "noPr": null, "dependsOn": ["7.26"], "complexity": "judgment", "gate": "none" },
    { "task": "7.25", "ticket": "CAI-6728", "noPr": null, "dependsOn": ["4.22"], "complexity": "standard", "gate": "none" },
    { "task": "7.26", "ticket": "CAI-6744", "noPr": null, "dependsOn": ["4.39"], "complexity": "judgment", "gate": "none" },
    { "task": "7.27", "ticket": "CAI-6807", "noPr": null, "dependsOn": ["7.26"], "complexity": "judgment", "gate": "none" },
    { "task": "7.28", "ticket": "CAI-6831", "noPr": null, "dependsOn": ["7.23"], "complexity": "judgment", "gate": "none" },
    { "task": "7.29", "ticket": "CAI-6832", "noPr": null, "dependsOn": ["7.28"], "complexity": "judgment", "gate": "none" },
    { "task": "7.30", "ticket": "CAI-6874", "noPr": null, "dependsOn": ["7.4", "7.23", "9.5"], "complexity": "judgment", "gate": "none" },
    { "task": "7.31", "ticket": "CAI-6875", "noPr": null, "dependsOn": ["7.3"], "complexity": "judgment", "gate": "none" },
    { "task": "7.32", "ticket": "CAI-6879", "noPr": null, "dependsOn": ["7.3"], "complexity": "standard", "gate": "none" },
    { "task": "7.33", "ticket": "CAI-6880", "noPr": null, "dependsOn": ["7.1", "7.18"], "complexity": "standard", "gate": "none" },
    { "task": "7.34", "ticket": "CAI-6889", "noPr": null, "dependsOn": ["7.32", "7.47"], "complexity": "judgment", "gate": "none" },
    { "task": "7.35", "ticket": "CAI-6895", "noPr": "OPS", "dependsOn": ["7.2", "7.18", "7.36", "7.37"], "complexity": "standard", "gate": "none" },
    { "task": "7.36", "ticket": "CAI-6897", "noPr": null, "dependsOn": ["7.17"], "complexity": "standard", "gate": "none" },
    { "task": "7.37", "ticket": "CAI-6902", "noPr": null, "dependsOn": ["7.17"], "complexity": "standard", "gate": "none" },
    { "task": "7.38", "ticket": "CAI-6926", "noPr": null, "dependsOn": ["7.31", "7.34"], "complexity": "judgment", "gate": "none" },
    { "task": "7.39", "ticket": "CAI-6927", "noPr": null, "dependsOn": ["7.34", "7.38"], "complexity": "judgment", "gate": "none" },
    { "task": "7.40", "ticket": "CAI-6928", "noPr": null, "dependsOn": ["7.54"], "complexity": "judgment", "gate": "none" },
    { "task": "7.41", "ticket": "CAI-6929", "noPr": null, "dependsOn": ["7.40", "7.44"], "complexity": "judgment", "gate": "none" },
    { "task": "7.43", "ticket": "CAI-6943", "noPr": null, "dependsOn": ["7.38"], "complexity": "judgment", "gate": "none" },
    { "task": "7.44", "ticket": "CAI-6946", "noPr": null, "dependsOn": ["7.39", "7.43"], "complexity": "judgment", "gate": "none" },
    { "task": "7.46", "ticket": "CAI-6906", "noPr": null, "dependsOn": [], "waitsFor": "The operator asks for a machine on its own logins.", "complexity": "judgment", "gate": "none" },
    { "task": "7.47", "ticket": "CAI-6958", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "7.48", "ticket": "CAI-3183", "noPr": null, "dependsOn": ["7.35"], "waitsFor": "Urgent Operator asks reach the phone (CAI-5134).", "complexity": "judgment", "gate": "none" },
    { "task": "7.49", "ticket": "CAI-6977", "noPr": null, "dependsOn": ["7.50", "7.52"], "complexity": "judgment", "gate": "none" },
    { "task": "7.50", "ticket": "CAI-6994", "noPr": null, "dependsOn": ["7.3", "7.34", "7.38", "4.45"], "complexity": "judgment", "gate": "none" },
    { "task": "7.51", "ticket": "CAI-7008", "noPr": null, "dependsOn": ["7.43"], "complexity": "judgment", "gate": "none" },
    { "task": "7.52", "ticket": "CAI-7017", "noPr": null, "dependsOn": ["7.50"], "complexity": "judgment", "gate": "none" },
    { "task": "7.53", "ticket": "CAI-7029", "noPr": null, "dependsOn": ["7.44"], "complexity": "judgment", "gate": "none" },
    { "task": "7.54", "ticket": "CAI-7034", "noPr": null, "dependsOn": ["7.51"], "complexity": "judgment", "gate": "none" },
    { "task": "7.55", "ticket": "CAI-7070", "noPr": null, "dependsOn": ["7.40"], "complexity": "judgment", "gate": "none" },
    { "task": "7.57", "ticket": "CAI-7139", "noPr": null, "dependsOn": ["7.41"], "complexity": "standard", "gate": "none" },
    { "task": "7.58", "ticket": "CAI-7138", "noPr": "OPS", "dependsOn": ["7.55", "7.57"], "waitsFor": "The operator has a paid key for the run.", "complexity": "standard", "gate": "none" },
    { "task": "7.59", "ticket": "CAI-7129", "noPr": null, "dependsOn": [], "waitsFor": "A Gemini start on Windows ends as unverified although agy runs in the pane.", "complexity": "standard", "gate": "none" },
    { "task": "7.60", "ticket": "CAI-7130", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "7.56", "ticket": "CAI-7099", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "9.1", "ticket": "CAI-6618", "noPr": "SPIKE", "dependsOn": ["4.22"], "complexity": "standard", "gate": "none" },
    { "task": "9.2", "ticket": "CAI-6617", "noPr": null, "dependsOn": ["4.22"], "complexity": "judgment", "gate": "none" },
    { "task": "9.3", "ticket": "CAI-4155", "noPr": null, "dependsOn": ["9.4"], "waitsFor": "yo has a model that the operator wants lanes on.", "complexity": "judgment", "gate": "none" },
    { "task": "9.4", "ticket": "CAI-6765", "noPr": null, "dependsOn": ["9.1"], "complexity": "judgment", "gate": "none" },
    { "task": "9.5", "ticket": "CAI-6766", "noPr": null, "dependsOn": ["7.29", "9.4"], "complexity": "judgment", "gate": "none" },
    { "task": "9.6", "ticket": "CAI-6867", "noPr": null, "dependsOn": ["9.5"], "complexity": "judgment", "gate": "none" }
  ]
}
```
