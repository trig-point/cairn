Each unchecked build task covers one PR under about 800 hand-written lines, including focused tests. Group 8 has one rollout checklist per provider. Build PRs record their red and green proof, properties and any source growth. UI changes include an operator check on the named machine.

## Rollout order

1. **Gemini balancer.** Land the amendment (1.2) before the remaining Gemini build. Register the balancer ID (4.6), then deliver the parser contract (4.7) and install and management (4.8). Relay and probes (4.10) follow the parser contract. Install work precedes client list management (4.15) and usage (4.11). Client list management and the key-receipt parsers (4.16) precede machine key enrollment (4.9). Keys and relay precede lane ingress (4.12). Parser support and lane ingress precede Antigravity launch (6.6), alongside the existing path-registration prerequisite (6.3.1). The agent-config base URL change (4.13) has landed. CAI-5234 (4.3) qualifies the installed route after the build and Migration M.
2. **Gemini activation and rollback.** Before recording or advertising Gemini, require the host and every enrolled member to declare parser support for the balancer ID, route and capability data, health and key receipts. Install refuses and names lagging nodes. A flip-back to a build without these parsers removes Gemini from host and member configuration first or refuses. Until Migration M, live probes use only an isolated harness with a separate container name, throwaway volume, ephemeral loopback port and temporary state. Leave the live install, relay config and Claude and Codex containers untouched.
3. **Owner-managed routes.** After the Gemini pilot qualifies, deliver 2.2 (CAI-4759), 3.1 (CAI-2695), 3.2 (CAI-4763), then request grants (4.1), shared forwarding (4.2) and Settings key writes (2.4). CAI-5241 (2.3) and CAI-5247 keep their existing scope outside Gemini V1. The Gemini parts of 2.4, 4.1 and 4.2 wait for the unified encrypted secrets design.

## 1. Existing evidence

- [x] 1.1 Qualify Antigravity Neon with the paid key on the M1

  CAI-4206's Antigravity check recorded `agy` 1.5.15, exit 0, JSON `SUCCESS`, the expected answer and `gemini-4-neon` in the CLI log. This was a direct run with a clean home and no Google sign-in. M1 reachability receipt `ad16979f-42cf-4094-b8a4-50bdeb495b9b`.

- [x] 1.2 Specify CLIProxyAPI as the Gemini balancer (CAI-5972)

  Record the operator's choice, credential boundaries, parser-first rollout, rollback and installed qualification in OpenSpec.

## 2. Provider Settings

- [x] 2.1 Save the per-provider mode in Settings (CAI-5178, Cairn PR #2578, `d59a3dad7`)

  The selector saves each mode in `provider-modes.json` beside the host install lock. Absent entries show CLI in the selector-only release. Task 3.2 reads this file for launch and 3.4 seeds the enforcement defaults.

- [ ] 2.2 Persist provider enable policy (CAI-4759)

  Reuse the host storage qualifier in CAI-4767 and sidecar revision checks. Store and read one enabled state per provider. Keep setup and recovery in 3.4. Policy writes authorize only policy changes. The gateway owner is the sole grant issuer.

  Tests: missing, malformed or wrong-deployment record, unauthorized or stale write, and a failed write preserves the previous record. A native or WSL lane on the gateway host cannot write enable policy or use a policy write as grant-issuance proof. Properties: only the requested provider and revision change on commit.

- [ ] 2.3 Store provider keys under the gateway owner account (CAI-5241)

  This task stays outside Gemini V1. After CAI-5247, qualify the encrypted store under the dedicated gateway owner on the gateway host. Use the owner-only host command for interim writes. Persist the binding and generation atomically. Keep the generation on delete and use the same provider lock for writes and upstream dispatch. Reuse the confirmed-write pattern from CAI-4843. Tests: stale revision, failed commit, unreadable store, restart, rotate, delete and re-add. Smoke the installed store with a disposable key. Show a real lane on the gateway host is denied access to the store and decryption credential, with a successful gateway-account read as the control. Properties: a successful change advances the durable generation and no old generation is reused.

- [ ] 2.4 Send Settings key writes to the gateway

  Gemini Settings key writes wait for the unified encrypted secrets design. For the other providers, reuse CAI-4843's write-only field and confirmed-write pattern. Encrypt the payload in the browser to the pinned gateway owner key and send it over same-origin HTTPS. Dashboard ingress checks the operator session and origin, then sends a signed, one-use authorization bound to the write over mutually authenticated TLS. The gateway owner verifies the service and authorization before accepting the write and decrypts it there. The sidecar receives safe provider status and opaque revision only. Acknowledge after commit and stream closure.

  Tests: apply and read back save, replace and remove on an installed gateway. Refuse wrong origin, non-operator session, wrong service certificate or gateway key, altered or replayed authorization, stale revision and unavailable store or gateway. Resolve a lost reply by readback. Follow a canary through the path and verify that ingress receives ciphertext and the sidecar, response, browser storage and logs have no plaintext. Operator check: change a disposable key from Settings. Properties: only the gateway owner decrypts the write and a successful reply identifies a confirmed generation.

## 3. Adapter and managed admission

- [ ] 3.1 Move Claude and Codex CLI launches behind the adapter interface (CAI-2695, rescoped)

  Register the contract kinds and declare CLI and API in each adapter. Move the current Claude and Codex launch and route branches behind the interface first by calling the existing route and flag builders. Muse and Antigravity keep explicit unsupported entries in the new registry until their adapter tasks. Give spawned adapters only the lane's local route and placeholder where required. Keep grant issuer credentials, grant records and owner handles out of the adapter and child process.

  Tests: unchanged native and gateway launch and resume for Claude and Codex, registry mismatch in both directions and full kind-by-mode totality. Inspect actual native and WSL lane launches on the gateway host for inherited owner handles or grant issuer credentials and fail if any cross the boundary. Properties: independently enumerated kind and mode map matches the registry.

- [ ] 3.2 Authorize one managed launch on the selected route (CAI-4763, rescoped)

  Read the mode from `provider-modes.json` beside the host install lock. In the contract and sidecar, bind selection, authorization and redemption to the exact mode, bill, credential generation, attempt, placement and member connection. Order redemption with saved policy changes. Reuse the existing placement and credential context records. Send a one-use redemption proof to the gateway owner over the authenticated service channel. Keep it out of the connector and lane.

  Tests: mode file wins over deployed config, Off before and after redemption, stale mode or bill, wrong member, disconnect, cancelled, expired or replayed attempts and a lost reply. Reject forged or replayed redemption proofs and proofs presented using lane or member credentials. Properties: only one redemption per authorization and none after its policy becomes ineligible.

- [ ] 3.3 Use the same provider eligibility at managed entry points

  Connect the server eligibility read and final connector redemption to the picker, Cairn CLI, agent relay, restart and resume. Reuse CAI-4369 native readings, CAI-4347 usage, and the existing placement and spawn relay. Put enabled and readiness states in Settings and Fleet Health. Scope private runs and store their safe acceptance evidence by attempt and binding. Tests: both callers select the same route, missing or changed receipt and key generation, old member refusal, acceptance versus stale or auth denial, and refresh sends no inference. Operator check: compare a qualified and unavailable target in Settings and the picker on the M1. Properties: stale evidence cannot admit another target or binding.

- [ ] 3.4 Activate saved provider policy across upgrades

  Use the existing host setup receipt and supervisor registration. Initialize once per deployment and recover under a verified hold. Seed CLI for Claude, Codex and Muse and API for Antigravity on new installs. Preserve explicit modes and verified incumbent routes on upgrade. Qualify or explicitly retire incumbent routes before draining legacy launch ingress. Keep incompatible managed launch services held through rollback and restart. Tests: fresh defaults, upgraded fleets, interrupted initialization and same-intent retry, lost initialized state, stale authorization after recovery, and an incompatible rollback remains held. Properties: active enforcement requires compatible services and an accounted-for incumbent set.

## 4. Inference gateway

- [ ] 4.1 Require request grants for owner-managed routes

  Gemini grants wait for the unified encrypted secrets design. Reuse the local gateway listener and authenticated `@cairn/model-relay` pairing. The CAI-5247 gateway owner alone issues grants from one-use redemption proofs for the exact member connection, lane, attempt, provider and key generation. Restrict the issuer and its records at the OS boundary for native and WSL lanes on the gateway host. Keep proof in the connector and isolate the local route to the launched lane. The gateway owner enrolls and revokes each approved outside caller using a separate caller credential for mutual TLS. Require a current grant on each request and bind it to the paired stream or the enrolled caller. Return HTTP 403 `provider-route-unauthorized` for absent, invalid, expired or out-of-scope proof, including revoked caller identities. Refuse CONNECT and WebSocket upgrades on the grant route until 4.2 can enforce admission and revocation inside them.

  Tests: smoke the installed transport with a recording upstream. Cover forged headers, member-only access without a lane grant, wrong member or provider, sibling lane, expired or ended attempt, reconnect, denied CONNECT and upgrades pending 4.2, and enrolled, unenrolled and revoked callers including live requests. On the gateway host, require refusal when real native and WSL lane processes try to issue a grant or read the grant records. Prove the issuer works with a redeemed launch. In a disposable setup, let a lane identity reach the private issuer endpoint and show that the isolation assertion goes red. Properties: a member connection alone cannot authorize any request.

- [ ] 4.2 Forward admitted requests with the current gateway key

  Gemini forwarding through the owner store waits for the unified encrypted secrets design. For owner-managed routes, use one forwarding path with a fixed HTTPS destination and request allowlist supplied by each adapter. Check the grant at CONNECT and terminate inner TLS at the gateway to check every tunneled request. Check the grant on WebSocket upgrade and each application message after upgrade. Match the durable key generation before every upstream dispatch and gate both directions of live traffic on current admission. Strip route proof and client auth and apply the current key only upstream. On grant revocation, expiry or generation change, stop forwarding, cancel old upstream work and close both sides of affected connections. Apply the generation change and cancel and close old streams before acknowledging a key write.

  Tests: with a recording upstream, send a request through an open CONNECT tunnel and a message on an upgraded WebSocket, then revoke the grant mid-stream in each case. Repeat with a generation change. Check that both sides close, in-flight work is cancelled and nothing further is forwarded. Disable the live checks and closure in the test setup and show the mid-stream assertions go red. Also cover keep-alive and fresh attempts with recognized stale grants (`provider-key-revoked`), refusal after restart and re-add, denied destinations and redirects, `Connection: close`, and a canary absent from logs and member responses. Properties: forwarding requires a current grant and matching generation for the life of the connection.

- [ ] 4.3 Qualify installed Gemini after Migration M (CAI-5234)

  Use the installed Antigravity lane from 4.12 and 6.6 through CLIProxyAPI with a machine client key and a production upstream API key. Capture the Neon main turn, the title call for `gemini-3.1-flash-lite-preview` and a successful `countTokens` request. Revoke the machine key and verify its live relay streams close and subsequent requests fail. Take the route down and require a named refusal or error with zero direct provider requests. Tasks 6.4 and 6.5 cover first-prompt delivery and exact resume, including Own login.

- [ ] 4.4 Qualify the Claude API adapter

  Reuse the Claude gateway flag builder for `HTTPS_PROXY`. Add the fixed Anthropic origin, allowed native requests and upstream key header. Use 4.1 caller enrollment for any approved review seat or tool using this keyed API route. Review seats using existing subscription listeners stay on those routes.

  Tests: prove an installed Claude API call and exact continuation with approved billing, a route outage without direct fallback, and no provider key on the member. Use the installed proxy to check a second request inside CONNECT and revoke the grant with the tunnel open. Verify an enrolled caller can use its approved API route, then revoke it and require HTTP 403 `provider-route-unauthorized` on retry with no upstream call. Properties: the adapter forwards only Claude requests on the admitted Claude route.

- [ ] 4.5 Qualify the Codex API adapter

  Reuse the Codex gateway flag builder. Add the fixed OpenAI origin, allowed native requests and upstream key header. Use 4.2 checks after WebSocket upgrade as well as on plain HTTP.

  Tests: prove an installed Codex API call and exact continuation with approved billing, a route outage without direct fallback, and no provider key on the member. Revoke the grant during an upgraded Codex session and repeat with a key generation change. Verify closure and no further messages reach the upstream. Properties: the adapter forwards only Codex requests while the grant and key generation are current.

- [x] 4.6 Register gemini as a model-gateway balancer id with the CLIProxyAPI image pin and port (CAI-5968)

  Defaults remain Claude and Codex.

- [x] 4.7 Add the Gemini route contract with parser-first rollout (CAI-5977)

  Extend the existing managed route and capability declarations to cover Gemini. Include health and key-receipt parsing in the fleet gate. Keep the Own-login route readable and keep Gemini gateway values off the live wire until all enrolled members declare support. Cover missing, malformed and stale capability declarations and the old-parser rollback refusal.

- [x] 4.8 Install CLIProxyAPI using the existing balancer lifecycle (CAI-5973)

  Run digest-pinned v8.1.23 on the gateway machine through its configured Docker endpoint (WSL Docker on Windows). Before starting the listener, initialize a named volume with the configuration from 4.14. Keep the plaintext management secret in a separate owner-only file on the gateway. On reinstall, validate the configuration and keep existing keys. Refuse live Gemini configuration until Migration M and the fleet parser gate pass.

  Tests from the Dec 12 image probe: with an upstream key configured and before the first enrollment, keyless `GET /v1beta/models` returns HTTP 401. Management returns HTTP 403 through the published port and succeeds through the helper. Verify the control panel stays off and the container downloads no management page at startup or restart. Check that `config.yaml` holds a bcrypt hash after start and after a PUT, and that the original plaintext still authenticates after restart. Confirm that the volume persists and an upstream key PUT applies without restart while an open stream survives. Run live probes in an isolated harness before Migration M.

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

  Use a digest-pinned helper in the verified container's network namespace. Pass the management secret and request bodies on stdin. Use ETags to guard pool writes and expose only fingerprints to operators. Give each key the explicit list of Gemini models Cairn calls. Generate first-start configuration with an unissued random client key. Disable remote management, the control panel, request logging, and quota-exceeded model switching. Enable usage statistics.

  Tests: cover native and WSL Docker with fakes, management refusals, malformed responses, stale ETags, secret redaction, pool operations, and the exact model list.

- [x] 4.15 Manage the CLIProxyAPI client key list (CAI-5990)

  Share the existing management transport between the installer and gateway connector. Check the installed identity, preserve the placeholder and foreign entries, and verify writes by reading back the client list. In the isolated harness, prove that revoking one key leaves a stream authorized by another key running.

- [x] 4.16 Accept Gemini gateway key receipts before enrollment (CAI-5989)

  Read Gemini receipts, persisted revoke confirmations and cleanup observations. Require evidence for a Gemini cleanup verdict. Keep existing emitters compatible with older parsers.

- [x] 4.17 Serve `gemini-helium` through the Gemini gateway from one model list (CAI-6550, cairn #252 merged, fc447d545)

  Stored keys written with an older list stay readable and get the current list at the next key change.

- [x] 4.18 Check Docker and ports before adding a kind to a running gateway, and recover from a lost container-create reply (CAI-6556, cairn #261 merged, 835852851)

  A refused add leaves the configuration and the running services as they were. Claude and Codex containers keep their IDs.

- [ ] 4.19 Taking Gemini out of the gateway removes its container, keys and install record (CAI-6555)

  The volume goes with the container, because it holds the Google keys and the machine keys. Waits for 4.25.

- [x] 4.20 Remove or replace a Gemini API key in the gateway with a command (CAI-6557, cairn #275 merged, ca2c86eea)

  Setup gives stored keys the current model list.

- [ ] 4.21 A machine's own Antigravity login keeps working when its gateway serves Gemini (CAI-5997)

  Decision 3 offers both. Today a configured Gemini gateway takes every managed Antigravity start and then refuses it. This lands before the installer accepts Gemini.

- [ ] 4.22 The installer and setup accept `gemini` as a gateway kind, and a later upgrade keeps it (CAI-6558)

  Last of this group. The refusal stays until 4.18 to 4.21 and 4.25 are in. Turning Gemini on in the live fleet is a separate operator step.

- [x] 4.23 The paid review judge can use the gateway's Gemini balancer, chosen by a setting (CAI-6553); canceled in Linear, no PR

  The judge leaves Gemini for the Claude and Codex subscriptions (operator decision, Dec 22, 2026). The work is in `move-pr-review-service`, tasks 10.26 to 10.31.

- [ ] 4.24 agent-config: the prose checker and the auth check reach Gemini through the gateway (CAI-5269)

  The small callers alone. The Gemini seats stay out.

- [x] 4.25 Revoking a machine's Gemini key works while Gemini is deselected but still running, with fewer helper containers (CAI-6596, cairn #296 merged, 35060e870)

  Lands before 4.19. A machine's Gemini key revoke confirms within its time limit.

## 5. Muse lanes

- [x] 5.1 Carry Muse through relay and placement (CAI-4765, Cairn PR #2581)

  Relay and placement carry Muse with `profile: null`. Managed Muse returns `muse-unqualified` pending CAI-2684 and managed qualification.

- [x] 5.1.1 Recognize when a Muse pane is ready for input (CAI-2675, Cairn PR #2583)

  An empty Muse prompt in the current pane occurrence supplies the readiness signal.

- [x] 5.2 Start an unmanaged Muse lane from the CLI (CAI-5177, Cairn PR #2587)

  `cairn lane start --kind muse` supports unmanaged starts using native sign-in and existing pane readiness.

- [ ] 5.3 Qualify managed Muse CLI mode

  Requires CAI-2684 session binding. Reuse native sign-in, session creation and input readiness. Keep one active Muse account for the fleet: a start under a different account is refused until the operator replaces it (design decision 2). Keep `muse-unqualified` until an installed managed start, first prompt and exact native resume prove the binding and approved billing. Properties: exact continuation preserves the bound session and account.

- [ ] 5.4 Qualify the Muse gateway adapter

  Wait for CAI-2684 and the operator's plan sign-in or gateway-held API key decision. Use the chosen route for `/v1/responses` and the root `/muse-code/models` catalog. Qualify installed exec continuation, serve and interactive resume with explicit route configuration. Verify the chosen billing, the credential boundary and a route outage without direct fallback. Properties: exact continuation preserves the bound session and approved gateway route.

## 6. Antigravity lanes

- [x] 6.1 Register Antigravity paths in the service adapters (CAI-4768, Cairn PR #2580)

  The typed path registration shipped for launchd and systemd. Windows registration remains guarded pending 6.2.

- [x] 6.2 Qualify native Windows Antigravity path lookup (CAI-4770, Cairn PR #2602)

  Use the packaged Windows Limited task and existing ownership and recovery adapters. Prove the verified path pair under the actual registration identity with harmless stand-ins. Tests: exact native lookup, stale or wrong-attempt evidence, collision, clear and owned recovery. Properties: none, native service integration.

- [ ] 6.3 Register Antigravity during Windows setup (CAI-4673)

  Reuse `agent-cli-lookup.ts` and the Limited-task lookup for verified Windows host and member paths. Record the chosen paths in install state. Tests: repeat apply, missing optional binary, wrong path and lookup under the actual service identities. Properties: none, Windows setup integration.

- [x] 6.3.1 Register Antigravity during macOS and Linux setup (CAI-5235)

  Reuse `agent-cli-lookup.ts` and the launchd and systemd service adapters for verified host and member paths. Record the paths in install state. Tests: repeat apply, missing optional binary, wrong path and lookup under both installed service identities. Properties: none, macOS and Linux setup integration.

- [ ] 6.4 Bind Antigravity start and exact resume (CAI-4676, rescoped)

  Register the adapter against the existing Gemini kind and Antigravity process reports. Read `agy --version` from the registered path, bind the observed full conversation ID and canonical workspace, and use `agy --conversation <id>` to resume. Capture the actual exe build after self-update and fresh-home color, terms and trust prompts. Tests: wrong executable, missing binary, malformed or changed version, observed binding, full ID and workspace, an unrecognized model stays unknown, and an Own-login resume keeps the original member, sign-in and workspace. Properties: resume can address only the observed conversation in its bound workspace.

- [ ] 6.5 Admit Antigravity's managed CLI and API routes (CAI-4678, rescoped)

  Use profile-free placement and the existing relay's occurrence and lease checks. CLI selects the target member's qualified Own login. API reuses the launch path from 6.6 and the installed CLIProxyAPI route qualified in 4.3. Tests: both modes in a private managed run on a macOS member after Migration M, first-prompt delivery after current readiness, exact resume on the bound route and reuse of the API route on continuation. Include an Own-login conversation created before gateway activation. Properties: first prompt can be sent once to the matching ready occurrence.

- [x] 6.6 Launch the Antigravity CLI through the connector (CAI-5233)

  Use the CAI-5242 lane ingress and CAI-5977 route contract with the existing Gemini kind and registered `agy`. Apply `GOOGLE_GEMINI_BASE_URL` and the machine client key in the child's `GEMINI_API_KEY` only for gateway start and resume. Use the Gemini CLI/API mode in Providers for new launches. Keep an Own-login conversation bound to its original member, login and workspace on resume. Prove CLI-to-connector launch against a recording gateway on a macOS member. Tests: exact kind and path, missing executable or route, no direct fallback on gateway failure, and the independent totality test for all nine models in design decision 3. That test lists the six Antigravity wire models and Cairn's three tooling models (`gemini-4-hydrogen`, `gemini-3.8-flash`, and `gemini-helium`, which the review judge and the prose checker use). Confirm quota exhaustion preserves the requested model.

## 7. Balancer account management

- [ ] 7.1 List the balancers' accounts in Providers (CAI-5010, rescoped)

  Reuse CAI-4482's safe usage projection, the TeamClaude status read and codex-lb's account API. Show aliased accounts, plan, sign-in state and available usage on the existing Claude and Codex rows. Preserve the versioned usage read. Tests: signed out without quota, masked or email-shaped alias, unknown response and authorized host-only read. Operator check: compare account rows with both balancers on the gateway host. Properties: only safe display data crosses the gateway account read.

- [ ] 7.2 Manage codex-lb accounts from Settings (CAI-5012, rescoped)

  Reuse CAI-5011's verified account and OAuth APIs and the existing agent-browser sign-in flow. Add through the native account flow and delete by current opaque handle. Re-login is the targeted device flow. Use fixed admin calls and read back the list after writes. Tests: disposable add, delete and targeted re-login, mismatched identity, stale handle, expired flow and an ambiguous reply resolved by readback. Operator check: exercise each action on a disposable gateway. Properties: a targeted flow may change only the selected account.

- [ ] 7.3 Manage TeamClaude accounts from Settings (CAI-5014, rescoped)

  Reuse the operator action path from 7.2 and the native TeamClaude admin API. Add via dashboard sign-in with agent-browser where qualified. Enable remove and re-login after the owner API can target and verify the exact account. Depends on CAI-5013 owner-side support and CAI-5015's deployed image proof. Tests: disposable add, exact-target remove and re-login, mismatched login leaves the account intact and a client key cannot manage accounts. Operator check: exercise the qualified actions on a disposable gateway. Properties: a targeted flow may change only the selected account.

## 8. Rollout checklists

- [ ] 8.1 Qualify Claude on the fleet

  Done when each offered machine has a current receipt for its CLI and API route with approved billing, an answer, exact resume and no API key exposure. Record unavailable modes by machine.
  - Gateway host: check the current TeamClaude route and the local gateway API route.
  - M1: exercise both offered modes from the enrolled macOS member.
  - M5: exercise both offered modes from the enrolled macOS member.
  - member-b: check both offered modes under the native Windows service.
  - Enrolled Linux member in WSL: check its own connection and installed service.

- [ ] 8.2 Qualify Codex on the fleet

  Done when each offered machine has a current receipt for its CLI and API route with approved billing, an answer, exact resume and no API key exposure. Record unavailable modes by machine.
  - Gateway host: check the current codex-lb route and the local gateway API route.
  - M1: exercise both offered modes from the enrolled macOS member.
  - M5: exercise both offered modes from the enrolled macOS member.
  - member-b: check both offered modes under the native Windows service.
  - Enrolled Linux member in WSL: check its own connection and installed service.

- [ ] 8.3 Qualify Muse on the fleet

  Done when every offered mode has a managed start, first reply and exact resume from the correct account, approved billing and a current receipt. Verify the billing of the gateway route during the run. Record unsupported modes without admitting them.
  - Gateway host: verify host-side authentication and a local lane where offered.
  - M1: run the first remote managed CLI and API checks, including exec and serve.
  - M5: verify start, occurrence readiness and continuation under the macOS service.
  - member-b: qualify each offered mode under the native Windows service.
  - Enrolled Linux member in WSL: qualify the Linux identity and route independently.

- [ ] 8.4 Qualify Antigravity on the fleet

  After Migration M, use the installed qualification in 4.3. Done when every offered mode has a current receipt for its build and target with approved billing, first Neon answer and exact resume. Check the title call, `countTokens` and a route outage on the API-key pool. Record unsupported modes without admitting them.
  - M1: run the first private managed pilot. Reuse the direct paid-key receipt as prior evidence.
  - Gateway host: verify host-side key use and local lane behavior where offered.
  - M5: verify the registered path, startup prompts and continuation under the macOS service.
  - member-b: prove the native Windows Limited task and current member connection.
  - Enrolled Linux member in WSL: prove its Linux registration and connection independently.

## Filing notes

Reuse the existing tickets below and update their task references when filing. Keep native reporting and profile tickets in their current efforts. CAI-4402's Gemini CLI change is archived. The shipped Muse kind and session lifecycle (CAI-2673, CAI-2674), inert Gemini kind (CAI-4672) and Antigravity process reports (CAI-4675) are inputs to the build.

| Ticket | Disposition | Reason |
| --- | --- | --- |
| CAI-4620 | Retire | Kind and process reporting shipped in CAI-4672 and CAI-4675. Tasks 6.4 and 6.5 cover the remaining launch and lifecycle evidence. |
| CAI-4611 | Keep separate | The create-agents effort captures native status-line and hook fixtures beyond the readiness evidence used for lane launch. Reuse 6.4 and 6.5 receipts. |
| CAI-4626 | Keep separate | The native report-to-state mapper belongs to the create-agents effort and uses CAI-4611 fixtures. |
| CAI-4658 | Keep separate | Private verification of native status-line injection and passthrough uses the qualifying route from 8.4. |
| CAI-4659 | Keep separate | Live native report delivery and diagnostics follow CAI-4658. |
| CAI-4673 | Reuse in 6.3 | Windows host and member setup after CAI-4770. |
| CAI-5235 | Reuse in 6.3.1 | macOS and Linux host and member setup after CAI-4768. |
| CAI-5247 | Prerequisite for 2.3 | Gateway owner account based on CAI-5112's service identity. |
| CAI-5241 | Reuse in 2.3 | Gateway key store and owner-only host writes. |
| CAI-5242 | Reuse in 4.12 | Gemini lane ingress on the qualified machine-client route. |
| CAI-5233 | Reuse in 6.6 | Antigravity launch on the member's CLIProxyAPI route with a machine client key. |
| CAI-5234 | Reuse in 4.3 | Installed Gemini qualification after Migration M, including the title call and countTokens. |
| CAI-4674 | Retire | Task 6.4 reads the executable identity and version as part of lifecycle admission. |
| CAI-4676 | Reuse in 6.4 | Expand the conversation binding to cover verified presence and exact resume in the same adapter. |
| CAI-4677 | Retire | Task 6.4 owns exact conversation and workspace resume and verified model reporting. |
| CAI-4678 | Reuse in 6.5 | Keep first-prompt readiness in the PR that runs the approved modes through managed placement. |
| CAI-4768 | Done in 6.1 | Service adapters for macOS and Linux. |
| CAI-4770 | In review in 6.2 | Native Windows Limited-task lookup in #2602. |
| CAI-4765 | Done in 5.1 | Muse relay and profile-free placement. Managed Muse returns `muse-unqualified`. |
| CAI-2675 | Done in 5.1.1 | Muse input readiness for the current occurrence. |
| CAI-5177 | Done in 5.2 | Unmanaged Muse CLI start. |
| CAI-5178 | Done in 2.1 | Provider mode Settings and host-local mode file. |
| CAI-2684 | Prerequisite for 5.3 and 5.4 | Muse session binding for any managed route. |
| CAI-4204 | Keep separate | Muse profile discovery and hook qualification remain under CAI-4173. |
| CAI-4206 | Keep separate | Retarget profile discovery and hooks to `agy` and preserve its CAI-4202 blocker. |
| CAI-4382 | Keep separate | This owns Muse assisted consent and the existing review-seat sign-in. Reuse qualified native help when available. |
| CAI-2695 | Reuse in 3.1 | Rescope the adapter ticket to move Claude and Codex first and declare both modes for every kind. |

Use the existing CAI-5233, CAI-5234, CAI-5235 and CAI-4770 tickets. CAI-2677 stays parked.

Reuse CAI-4759 and CAI-4763 for the policy store and redemption. Preserve CAI-4767 as the storage qualifier. CAI-4482 is the account-management parent. Rescope its read, Codex action and Claude action children (CAI-5010, CAI-5012 and CAI-5014) to tasks 7.1 through 7.3. Use CAI-5011's completed proof for codex-lb. Keep CAI-5013 as the owner-side API prerequisite, including targeted removal if the installed TeamClaude API lacks it, and CAI-5015 as the deployed image prerequisite. Keep their existing approvals and dependencies.

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": null, "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "1.2", "ticket": "CAI-5972", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "2.1", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "2.2", "ticket": "CAI-4759", "noPr": null, "dependsOn": ["4.3"], "complexity": "judgment", "gate": null },
    { "task": "2.3", "ticket": "CAI-5241", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": null },
    { "task": "2.4", "ticket": null, "noPr": null, "dependsOn": ["2.1", "2.3", "4.2"], "complexity": "judgment", "gate": null },
    { "task": "3.1", "ticket": "CAI-2695", "noPr": null, "dependsOn": ["2.2"], "complexity": "judgment", "gate": null },
    { "task": "3.2", "ticket": "CAI-4763", "noPr": null, "dependsOn": ["2.1", "2.2", "3.1"], "complexity": "judgment", "gate": null },
    { "task": "3.3", "ticket": null, "noPr": null, "dependsOn": ["2.1", "3.2"], "complexity": "judgment", "gate": null },
    { "task": "3.4", "ticket": null, "noPr": null, "dependsOn": ["3.3"], "complexity": "judgment", "gate": null },
    { "task": "4.1", "ticket": null, "noPr": null, "dependsOn": ["3.2"], "complexity": "judgment", "gate": null },
    { "task": "4.2", "ticket": null, "noPr": null, "dependsOn": ["2.3", "4.1"], "complexity": "judgment", "gate": null },
    { "task": "4.3", "ticket": "CAI-5234", "noPr": null, "dependsOn": ["4.11", "4.13", "4.22", "6.6"], "complexity": "judgment", "gate": null },
    { "task": "4.4", "ticket": null, "noPr": null, "dependsOn": ["2.4", "3.1", "4.2"], "complexity": "judgment", "gate": null },
    { "task": "4.5", "ticket": null, "noPr": null, "dependsOn": ["2.4", "3.1", "4.2"], "complexity": "judgment", "gate": null },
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
    { "task": "4.24", "ticket": "CAI-5269", "noPr": null, "dependsOn": ["4.13", "4.17", "4.22"], "complexity": "judgment", "gate": "none" },
    { "task": "4.25", "ticket": "CAI-6596", "noPr": null, "dependsOn": ["4.8", "4.9"], "complexity": "judgment", "gate": "none" },
    { "task": "5.1", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "5.1.1", "ticket": null, "noPr": null, "dependsOn": ["5.1"], "complexity": "standard", "gate": null },
    { "task": "5.2", "ticket": null, "noPr": null, "dependsOn": ["5.1.1"], "complexity": "judgment", "gate": null },
    { "task": "5.3", "ticket": null, "noPr": null, "dependsOn": ["3.1", "3.3", "5.2", "6.5"], "complexity": "judgment", "gate": null },
    { "task": "5.4", "ticket": null, "noPr": null, "dependsOn": ["4.2", "5.3"], "complexity": "judgment", "gate": null },
    { "task": "6.1", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": null },
    { "task": "6.2", "ticket": "CAI-4770", "noPr": null, "dependsOn": ["6.1"], "complexity": "judgment", "gate": null },
    { "task": "6.3", "ticket": "CAI-4673", "noPr": null, "dependsOn": ["6.2"], "complexity": "judgment", "gate": null },
    { "task": "6.3.1", "ticket": "CAI-5235", "noPr": null, "dependsOn": ["6.1"], "complexity": "judgment", "gate": null },
    { "task": "6.4", "ticket": "CAI-4676", "noPr": null, "dependsOn": ["3.1", "6.6"], "complexity": "judgment", "gate": null },
    { "task": "6.5", "ticket": "CAI-4678", "noPr": null, "dependsOn": ["3.3", "4.3", "6.4"], "complexity": "judgment", "gate": null },
    { "task": "6.6", "ticket": "CAI-5233", "noPr": null, "dependsOn": ["4.7", "4.12", "6.3.1"], "complexity": "judgment", "gate": null },
    { "task": "7.1", "ticket": "CAI-5010", "noPr": null, "dependsOn": ["2.1", "5.2", "5.3", "6.5"], "complexity": "judgment", "gate": null },
    { "task": "7.2", "ticket": "CAI-5012", "noPr": null, "dependsOn": ["7.1"], "complexity": "judgment", "gate": null },
    { "task": "7.3", "ticket": "CAI-5014", "noPr": null, "dependsOn": ["7.1", "7.2"], "complexity": "judgment", "gate": null },
    { "task": "8.1", "ticket": null, "noPr": "OPS", "dependsOn": ["3.4", "4.4"], "complexity": "standard", "gate": null },
    { "task": "8.2", "ticket": null, "noPr": "OPS", "dependsOn": ["3.4", "4.5"], "complexity": "standard", "gate": null },
    { "task": "8.3", "ticket": null, "noPr": "OPS", "dependsOn": ["3.4", "5.3", "5.4"], "complexity": "judgment", "gate": null },
    { "task": "8.4", "ticket": null, "noPr": "OPS", "dependsOn": ["3.4", "6.3", "6.5"], "complexity": "judgment", "gate": null }
  ]
}
```
