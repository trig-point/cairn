## Context

Historical design. [Provider settings](../../changes/provider-settings/design.md) owns the replacement Antigravity requirements and implementation checklist. This change was archived without applying its Gemini CLI deltas.

Muse became a lane kind in steps. #902 (CAI-2673) added `muse` to every closed table in the contract, bumped the connector protocol, and refused Muse on every launch path. #907 (CAI-2674) then opened launch and resume. Muse is still hidden from the spawn form, refused in bypass, and absent from managed placement. Gemini follows the same first steps and then goes further: the spawn form offers it, so it also needs managed placement. The places Gemini touches:

- Contract: `SUPPORTED_AGENT_KINDS` and `AgentCliPresence` (`packages/contract/src/agent-kinds.ts:1`, `:6`), `BUILT_IN_LAUNCH_MODELS` (`agent-kinds.ts:22`), `AGENT_EFFORT_LEVELS_BY_KIND` (`agent-effort.ts:19`), `ALLOWED_LAUNCH_ARG_PAIRS` (`fleet/launch-route.ts:69`), the start refusal codes (`fleet/uplink-wire.ts:406`), and the session list, process capture and transcript vendor lists in `uplink-wire.ts`. The message table enums are in `message-table.ts`, and `generated/` is regenerated from them.
- Protocol: `CONNECTOR_PROTOCOL_VERSION` is 48 and `CONNECTOR_PROTOCOL_VERSION_MIN` is 25 (`uplink-wire.ts:148`). The sidecar admits any hello in that window (`packages/sidecar/src/connector-uplink/server.ts:1572`). The sign-in refusal runs only on legs at or above `SIGN_IN_REFUSAL_PROTOCOL_VERSION` (32). Older legs skip the probe (`packages/connector/src/actions/executor.ts:2671`), and there is no generic sign-in refusal. The sidecar already refuses a spawn by the leg's protocol before calling the connector, for example a Codex resume below 38 (`packages/sidecar/src/spawn/remote-port.ts:189`).
- Connector: the presence probe `probeAgentCliKindPresence` (`packages/connector/src/launch-models.ts:309`) and its cache `AgentCliPresenceProbe` (`:362`), where Muse is reported only when present through hard-coded branches (`:380`, `:384`, `:391`); without a Gemini branch the probe reports Gemini missing. `FLAG_SPELLINGS` and `BYPASS_FLAGS` (`actions/launch-flags.ts:34`, `:84`) are both `Partial` tables. Muse is special-cased in launch routes (`launch-routes.ts:36`, `:111`, `model-gateway/index.ts:179`), readback (`launch-readback.ts:158`, `:299`), harness versions (`harness-versions.ts:305`) and session listing. Muse bypass is refused until session binding exists (`launch-identity.ts:82`).
- Closed tables outside the contract: `CLI_NAMES` (`apps/web/src/features/spawn/launchRoute.ts:27`), `KIND_NAMES` (`apps/web/src/shared/fleet/inputUnknownCopy.ts:5`), `REQUIRED_KEYS` (`packages/connector/src/launch-routes.ts:33`) and the route sources in `harness-versions.ts:305` are typed by kind, and `LaunchRouteTable` builds routes for three kinds only (`launch-routes.ts:161`). `KNOWN_NON_CLAUDE_KINDS` already names `gemini` (`packages/connector/src/actions/claude-prompt-input.ts:92`). Existing tests use `gemini` as their example of an unknown kind (contract `launch-route`, `launch-models` and transcript message tests, sidecar `compose-remote-input`, host-service `launchd` and `systemd-user`), so they change when the kind lands.
- Services: the connector service and the herdr service each list the agent commands their PATH must find (`packages/host-service/src/connector-service.ts:27`, `headless-herdr.ts:7`), both only `codex` and `claude`. Registration refuses the whole service write when any listed command is missing (`agent-cli-refusal.ts:4`), and install filters only `claude` and `codex` by what resolved (`packages/cli/src/installed-agent-commands.ts:15`). herdr is the process that starts the CLI, so its PATH must find `gemini` too.
- Harness report and managed routes: the connector reports managed routes (`packages/connector/src/model-gateway/index.ts:183`) and CLI versions (`packages/contract/src/fleet/harness.ts:31`) for Claude Code and Codex only, and checks the route again at launch (`executor.ts:2725`). The sidecar reads the version only for those two (`connector-uplink/server.ts:1057`), and placement returns "Runtime unavailable" without one (`compose.ts:1734`).
- Spawn relay: before it claims the lease and sends the first prompt, the relay waits for the row to read `waiting`, or for a sessionless row with input ready (`packages/sidecar/src/spawn-relay.ts:138`). A pane that is not observed when idle reads as unknown (`input-inference.ts:91`), so it never passes that wait.
- Folder admission: a managed spawn resolves its folder before any pane exists, and `directory.resolve` refuses a folder outside the root (`packages/herdr-client/src/directory-listing.ts:336`).
- Launch readback carries only a model and an effort (`launch-readback.ts:23`). Session identity and the Bypass mark come from `launch-identity.ts` and `agent-identity-binder.ts`, which match the session tuple herdr lists for the pane. When herdr does not find a session id itself, the connector records one through herdr's `pane.report_agent_session` method, as it does for a Claude Code resume (`executor.ts:3276`). Before a resume, the connector checks the session exists for the folder (`executor.ts:3399`).
- Fleet rows take their agent kind from herdr's `agent.list` snapshot (`packages/sidecar/src/feed/mapping.ts:117`). `packages/connector/src/process-capture.ts` only labels the processes in a pane before a kill or restart report, and its callers pass the kind in.
- Managed placement, which the spawn form always uses (`apps/web/src/features/spawn/state.ts:422`), accepts only `claude` and `codex`. The browser's managed spawn message takes the kind as a free string (`message-table.ts:191`); the closed lists are the relay kind enum and managed routes schema (`packages/contract/src/fleet/spawn-relay.ts:33`, `:55`), the managed route and CLI version checks in `packages/sidecar/src/compose.ts` (`:1695`, `:1725`, `:1734`, `:1775`), and the profile harness enum in `agent-profile-wire.ts:21`. A spawn reads the approved profile (`packages/sidecar/src/router/feed-lease.ts:1123`) unless its profile exception is `setup` or `resume` (`packages/sidecar/src/spawn/index.ts:129`).
- Idle watching: `screenReadMode` treats Muse as not observed (`packages/sidecar/src/feed/input-inference.ts:43`), and the empty-prompt recognizer knows only Claude Code and Codex.
- Sign-in: `readAgentSignIn` and `agentSignedOut` (`launch-models.ts:321`, `:332`) cover Claude Code and Codex. The pane key baseline is Claude-only (`packages/connector/src/bin.ts:366`, `LaunchEnvironment.anthropicApiKey`). Fleet Health lane credentials loop over `["claude", "codex"]` (`packages/sidecar/src/fleet-health.ts:162`).
- Effort: no kind has an empty effort list today. With one, the spawn form's effort field would show "choose a type first" (`apps/web/src/features/spawn/components/SpawnForm.tsx:652`), and the connector's effort refusal text would end with nothing after "it takes".
- Trust: Claude Code trust seeding trusts the folder's repository root, and only when that root is inside the spawn root (`packages/connector/src/trust/claude-trust.ts:49` returns `outside-spawn-root`). An unseeded folder never fails the spawn (`executor.ts:3541`); the CLI's trust prompt is reported as the `folder-trust` person gate (`SPAWN_PERSON_GATE_REASONS`, `packages/contract/src/fleet/spawn-relay.ts:31`). The sidecar's startup classifiers, including the `agent-command-not-found` pattern, name only Claude Code and Codex (`packages/sidecar/src/spawn-relay.ts:66`).
- Start refusals: the sidecar's table is `packages/sidecar/src/spawn/start-refusal-codes.ts`, and its display copy is a `switch` whose default returns the Codex message (`spawn/index.ts:2064`), so each new code needs its own case. The existing protocol gate throws `profile-unsupported` (`remote-port.ts:190`).
- Version window: the sidecar refuses a hello older than its minimum or newer than its own version (`server.ts:1572`), so a member's connector can never be newer than the host's sidecar.
- Fleet rows today: any herdr row with an `agent` field shows in the fleet; an unknown kind shows with no kind (`packages/sidecar/src/feed/mapping.ts:117`, `:318`).
- herdr 0.9.1 lists `gemini` (and `agy`) among `herdr agent start --kind` values (`herdr agent start --help`). The connector passes the kind to herdr unchanged. A herdr 0.9.1 capture from Sep 23, 2026 (`packages/connector/test/fixtures/agent-forget-daemon-frames.json`) shows a herdr-started Gemini pane, started without `--session-id`, with no `agent_session` after 60 seconds. Its folder was untrusted, its title read "Ready", and herdr reported `interactive_ready: true`. The capture has no screen, so whether a trust prompt was up is unknown.

### What was measured on the M1

Every command ran against a scratch HOME and a scratch npm prefix, never the real ones. `$G` stands for `env -i PATH=<scratch prefix>/bin:/usr/bin:/bin:<node dir> HOME=<scratch home> TERM=dumb gemini`. No key or token was used or written. `<home>` below means the user's home folder.

| Fact | Command | Result |
| --- | --- | --- |
| Not installed on the M1 | `which gemini` | not found |
| Package and version | `npm view @google/gemini-cli version`; `npm install -g --prefix <scratch> @google/gemini-cli@0.70.0` | 0.70.0, published Nov 19, 2026. Binary name `gemini` |
| Version output | `$G --version` | `0.70.0`, exit 0 |
| Model flag | `$G --help` | `-m, --model` (string) |
| Effort or thinking flag | `$G --help` | none. Thinking is set per model in settings (`modelConfigs`), not on the command line |
| Interactive and headless | `$G --help` | interactive by default; `-p/--prompt` is headless; `-i/--prompt-interactive` runs a prompt and stays interactive; `-o text\|json\|stream-json` |
| Permission modes | `$G --help` | `-y/--yolo`, `--approval-mode default\|auto_edit\|yolo\|plan`; `-s/--sandbox` is off unless set; `--yolo` with `--approval-mode` is refused |
| Folder trust | `$G --help` | `--skip-trust` trusts the current folder for the session |
| Session id | `$G --help` | `--session-id <uuid>` starts a session with a chosen UUID; `-r/--resume` takes `latest`, an index, or a UUID (bundle error text: "use --resume {number}, --resume {uuid}, or --resume latest") |
| Default model catalog | `$G --list-models` (signed out) | `auto`, `gemini-2.5-pro`, `gemini-3.5-flash`, `gemini-3.1-flash-lite`; no Gemini 4 model |
| Gemini 4 Neon in the CLI | `grep -rhoE 'gemini-4[a-z0-9.-]*'` over the installed bundle | no match. `-m` is not checked against the known list: `loadCliConfig` takes `argv.model` as given, and an unknown `gemini-` model gets the `chat-base` config with no thinking budget, so the API's own default applies |
| Signed-out behavior | `$G -p "say hi"` | exit 41, stderr "Please set an Auth method in your <home>/.gemini/settings.json or specify one of the following environment variables before running: GEMINI_API_KEY, GOOGLE_GENAI_USE_VERTEXAI, GOOGLE_GENAI_USE_GCA". The same with `-m gemini-4-neon -o json` gives a JSON error with code 41 |
| Sign-in status command | `$G --help` | none; the subcommands are `mcp`, `extensions`, `skills`, `hooks`, `gemma`, `models` |
| Auth types | bundle, auth dialog ids | `oauth-personal` (Google account), `gemini-api-key`, `vertex-ai`, `compute-default-credentials`, `gateway`. The chosen type is stored in `<home>/.gemini/settings.json` under `security.auth.selectedType`. `oauth-personal` still appears, though Google no longer serves personal accounts on it (next section) |
| Where credentials live | bundle: `HybridTokenStorage`, `FileKeychain`, `migrateFromFileStorage`; rechecked in the M5's installed 0.60.0 bundle as static text | Both the API key (keychain service `gemini-cli-api-key`) and the Google sign-in (service `gemini-cli-oauth`) go through `HybridTokenStorage`: the OS keychain, or an encrypted `<home>/.gemini/gemini-credentials.json` when the keychain is unavailable or `GEMINI_FORCE_FILE_STORAGE=true`. `<home>/.gemini/oauth_creds.json` is the older Google sign-in file, which the CLI migrates into that storage. `GEMINI_API_KEY` can also come from the environment or a `.env` file: the CLI searches from the working folder upward, then `<home>/.gemini/.env` and `<home>/.env` (`findEnvFile`) |
| Google sign-in without a browser | bundle `authWithUserCode` | prints "Please visit the following URL to authorize the application", then asks "Enter the authorization code:" with a 5 minute limit. The redirect is Google's Code Assist user-code page with PKCE, so the code is useless without the waiting CLI |
| State written on first run | `find <scratch home> -maxdepth 3` | `<home>/.gemini/projects.json`, `history/<folder>`, `tmp/<folder>`; sessions go to `tmp/<folder>/chats/session-<time>-<id8>.jsonl` |

The 0.60.0 bundle also contains `--session-id` and `--skip-trust`, so 0.60.0 is the oldest version known to have both. Older versions were not checked.

Not measured: the process argv of a running Gemini lane on macOS or Windows, whether herdr 0.9.1 lists a session id Cairn passes with `--session-id`, which file that flag makes the CLI write, what the screen shows at the trust prompt, the sign-in picker and an idle prompt, and the Windows Credential Manager target name. Tasks 2.1, 2.2 and 2.3 measure the first four before relying on them. The Windows and Linux sign-in readings stay `unknown` until someone measures the fifth.

### What Google says, outside the CLI

Each fact below names the Google page it comes from; the links are in the description of PR #2252.

- **Who Gemini CLI serves.** Since June 18, 2026, Gemini CLI no longer serves free, Google AI Pro or Google AI Ultra accounts, and "Login with Google" no longer reaches it for them (Google's "Gemini Code Assist consumer accounts" page, updated Oct 9, 2026, and the Google Developers Blog post "An important update: Transitioning Gemini CLI to Antigravity CLI", May 19, 2026). It still serves paid Gemini API keys, Gemini Enterprise Agent Platform keys, and Code Assist Standard or Enterprise licences. Those licences cannot be bought since Oct 9, 2026, and their model support is "limited to the Gemini 3.x model family only" (Google Cloud's "Gemini Code Assist Standard and Enterprise subscriptions" page).
- **Neon.** The model id is `gemini-4-neon`, generally available since Nov 18, 2026. Its thinking levels are `low`, `medium`, `high` (default) and `xhigh`, and a request that sets `thinking_budget` fails with HTTP 400 (Google Cloud's "Developer's guide to Gemini 4 Neon"). On the Gemini API it is paid tier only, at $3 per 1M input tokens and $15 per 1M output tokens (the Gemini API pages "What's new in Gemini 4 Neon" and "Choosing a model").
- **Neon in Gemini CLI.** Issue google-gemini/gemini-cli#30385 (open, Nov 20, 2026) asks to register Neon for Code Assist and API key users and says enterprise users cannot select it today. The measured 0.70.0 bundle has no Neon entry. With a paid key, `-m gemini-4-neon` passes through unchecked and the `chat-base` config sends no thinking budget, so it may be served, but no request has been made. Task 1.1 makes one.
- **Antigravity CLI.** Google names Antigravity CLI (`agy`) as Gemini CLI's successor. It lists Neon at each thinking level, takes `--model`, `--effort`, `--conversation <id>` and `--dangerously-skip-permissions`, and signs in with a personal Google account, a Google Cloud project, or a Gemini API key (the Antigravity docs pages "CLI commands" and "Authenticate"). It is closed source, and its FAQ says wrapping it in third-party coding agents is not supported under consumer plans. herdr 0.9.1 lists `agy` as a `--kind` value. None of this was measured here.

The M5's own Gemini CLI (0.60.0) already signs in with `gemini-api-key`, read from `security.auth.selectedType` only.

## Goals / Non-Goals

**Goals:**

- Start, resume, place and watch Gemini CLI lanes from Cairn on any machine that reports the CLI.
- Start the spawn form's model field at Gemini 4 Neon and keep it free text.
- Show Gemini's installed version and sign-in state on Fleet Health, with manual sign-in help for both sign-in methods.
- Refuse a Gemini start cleanly when the CLI is missing or cleanly signed out.

**Non-Goals:**

- CAI-4206 (agent-config profile qualification). Gemini spawns carry no approved profile until it lands.
- Gemini as a review panel seat (CAI-4235).
- Gemini chat in the web app and past-conversation listing.
- Routing Gemini through the model gateway. The launch route is `none`.
- Installing the Gemini CLI on fleet machines from Cairn.
- Antigravity CLI lanes. If operator decision 1 picks it, this change is rewritten for herdr's `agy` kind rather than extended.

## Decisions

### 1. Land the kind inert first, then open each path

One PR adds Gemini to every closed table, including the kind-typed tables in the connector and web app, and adds the inert production rows that keep it off every path: route `none`, no readback, no session list, not observed when idle, hidden from the picker and the default spawn kinds, and refused at `agent.start`. This mirrors #902, which also touched the web app's per-kind tables. Alternative: one PR that adds the kind and the launch path. That would pass 800 lines and mix a protocol change with launch behavior.

The connector protocol moves to 49, and `GEMINI_KIND_PROTOCOL_VERSION` is 49. `CONNECTOR_PROTOCOL_VERSION_MIN` stays 25, so members on 48 stay admitted and keep running Claude Code, Codex and Muse lanes. A sidecar refuses a hello newer than its own, so the host deploys first and members follow, and a rollback goes the other way: members first, then the host. That is the order every protocol bump already needs.

Only a connector on 49 or later can report Gemini presence, so the spawn form, which offers Gemini only where presence is reported, never offers it on an older member. The sidecar still refuses a Gemini spawn to a leg below 49 before calling the connector, at the protocol gate that refuses a Codex resume below 38 (`remote-port.ts:189`), for both an explicit machine and automatic placement. It uses a new start refusal code, `gemini-connector-outdated`, with the copy "Update Cairn on this machine to use Gemini". The existing `profile-unsupported` code would show profile copy for a problem that has nothing to do with profiles. Raising the minimum instead would force every member to upgrade with the host.

### 2. Presence is optional, like Muse

The connector runs `gemini --version` through the existing probe. A run that exits counts as present, ENOENT counts as missing, and anything else is unreported. Like Muse, Gemini is reported only when present, so a machine without it never shows "missing" for a CLI it was never meant to have. That takes a Gemini branch beside Muse's in the probe cache. The probe keeps the version `gemini --version` prints, and the harness report gains an optional Gemini version beside `claudeCode` and `codex`. Managed placement and Fleet Health read it there, and the spawn form offers Gemini only at 0.60.0 or later, the oldest version known to have `--session-id` and `--skip-trust`.

Both services that need the CLI on their PATH (the connector and herdr) list `gemini` only when install found it, the way install already records which of Claude Code and Codex resolved. Listing it on every machine would make registration refuse the service on every machine without Gemini.

### 3. Model flag `-m`, no effort at first

`FLAG_SPELLINGS.gemini` spells the model as `-m <model>`. `AGENT_EFFORT_LEVELS_BY_KIND.gemini` is empty, so any effort is refused with the existing "does not accept effort" reason. No current kind has an empty list. Task 1.2 makes the refusal text read correctly for one (today it would end at "it takes"), and task 2.6 hides the spawn form's effort field instead of showing "choose a type first". The CLI has no effort flag. The only way to set a thinking level is a `modelConfigs.customAliases` entry in a settings file, chosen with `-m <alias>`. Cairn would have to own such a file and point the CLI at it, for example through `GEMINI_CLI_SYSTEM_DEFAULTS_PATH`. herdr's `agent start` takes no environment, but the connector's marked launcher already exports variables before it starts Claude Code and Codex (`executor.ts:3010`), so task 5.1 would extend that launcher to Gemini. That launcher runs only on macOS and Linux (`executor.ts:3027`), so Windows needs its own path in that task. Neon's default is `HIGH`, which suits lanes. Adding `low`, `medium`, `high` and `xhigh` is task 5.1, after operator decision 5.

`BUILT_IN_LAUNCH_MODELS.gemini` is `gemini-4-neon`, `gemini-3.5-flash`, `gemini-2.5-pro`, `gemini-3.1-flash-lite`, in that order. When Gemini is chosen, the spawn form fills the model field with `gemini-4-neon`. The operator can change it or clear it; a cleared field sends no model, and the CLI uses its own default. Like Muse, the connector does not report a machine model list for Gemini. `gemini models` refreshes sign-in as a side effect and falls back to a built-in catalog without saying so, so its list cannot tell "this account has Neon" from "this CLI has never heard of Neon".

### 4. Trust only inside the spawn root; bypass needs the Bypass mark

A managed spawn's folder is always inside the root, because the connector's directory resolver refuses anything outside it before a pane exists. So every Gemini start from the spawn form passes `--skip-trust`. The connector still decides the flag from the pane's resolved working folder, not from the request: the flag is passed only when that folder is inside the spawn root. A start that reaches the connector any other way with a folder outside the root runs without it, and the CLI's trust prompt is reported as the `folder-trust` person gate (task 2.5). `--skip-trust` trusts the working folder itself, while Claude Code's seeding trusts the folder's repository root. The boundary check is the same; the trusted folder is narrower. Trust lets the folder's `.gemini` settings (including hooks and MCP servers) and `.env` apply. Operator decision 6 rules on this.

`BYPASS_FLAGS.gemini` is `["--yolo"]`, which turns off approvals. The CLI's sandbox is off unless `-s` is given. Bypass keeps the machine's `allowBypass` check, and it is allowed only once the Bypass mark can show on the lane's row, which needs session binding (decision 5). Until task 2.1 proves binding, a Gemini bypass start is refused with `bypass-unrecorded`, as Muse's is today (`launch-identity.ts:82`). `ALLOWED_LAUNCH_ARG_PAIRS.gemini` is empty.

### 5. Cairn chooses the session id; herdr must list it

The connector starts every Gemini lane with `--session-id <uuid>`, using a v4 UUID it generates. Identity binding and the managed spawn wait for a matching session tuple (`agent: gemini`, source `herdr:gemini`, the UUID) in herdr's `agent.list`. The Sep 23 capture shows herdr does not find a Gemini session id by itself; whether it reads one Cairn passes is not measured. So the plan is for the connector to record the UUID through herdr's `pane.report_agent_session` method, which it already calls for a Claude Code resume, unless task 2.1's smoke shows herdr listing the tuple on its own. A tuple herdr stores proves only that herdr has the id, so the smoke must also show the CLI opened that session: the CLI's session file for that UUID exists. Binding is relied on, and bypass opened, only after both.

The same capture shows herdr calling an untrusted Gemini pane `interactive_ready`, so readiness alone does not mean the CLI is past its trust prompt or sign-in picker. And the spawn relay will not claim the lease or send the first prompt until the row reads `waiting`, which a bound pane that is never read cannot do. So Gemini panes are read like Claude Code and Codex panes (task 2.5): the startup classifiers recognize the trust prompt (`folder-trust`), the sign-in picker (a new `gemini-sign-in`) and a missing `gemini` command, and an empty-prompt recognizer makes an idle Gemini pane read as `waiting`. Task 2.1's smoke records the three screens those recognizers match.

A resume passes `--resume <uuid>`. Before building it, the connector checks that the session exists for the requested folder, as it does for Claude Code and Codex. The measured file names carry only the first 8 characters of the id (`session-<time>-<id8>.jsonl`), so task 2.2 first records the file `--session-id <uuid>` makes the CLI write, then matches the full UUID against that file; a prefix match alone is not enough. The spawn relay's resume rule, which accepts only Codex today (`packages/contract/src/fleet/spawn-relay.ts:47`), gains Gemini in task 2.4, which therefore lands after connector resume (2.2).

Launch readback for Gemini parses only the model (`-m` or `--model`). Bypass and session id come from identity binding, as they do for the other kinds.

### 6. Managed placement learns Gemini, without a profile

The spawn form always sends a managed spawn, so the managed path needs Gemini on both sides. In the contract: the spawn relay kind enum and managed routes schema. On the connector: the managed route report and the launch-time route check (`model-gateway/index.ts:183`, `executor.ts:2725`), where route `none` means the machine's own login. On the sidecar: the managed route lookup and the CLI version source in `compose.ts`, which reads the harness report's Gemini version (task 1.3), and the feed consumer. Task 2.4 proves a placed spawn with the gateway configured and with it off. Profiles accept only Claude Code and Codex, and CAI-4206 is out of scope. A Gemini spawn therefore gets a third profile exception beside `setup` and `resume`: it reads no approved profile, and the start records `profile: null`. When CAI-4206 adds Gemini profiles, that exception is removed.

### 7. Fleet rows come from herdr; process capture is for kill reports

A Gemini lane started by hand already shows in the fleet, but with no kind. Once `gemini` is a supported kind, its row is labelled Gemini if herdr's `agent.list` reports `agent: gemini` for its pane. Task 2.3 records a real herdr feed for a hand-started Gemini pane on macOS and Windows. If herdr does not classify it, the spec says so and the hand-start case waits on herdr. Separately, `process-capture.ts` learns to label the Gemini Node process (and the Windows `gemini.cmd` launcher) in a pane's process tree for kill and restart reports, and the sidecar's capture kind unions (`kill/report-flow.ts`, `feed/types.ts`) gain `gemini`. Matching uses the argv measured in that task, not a guess.

### 8. The sign-in reading never reads a credential

There is no status command, and a headless prompt spends quota when signed in. The CLI keeps both kinds of credential in `HybridTokenStorage`: the keychain, or an encrypted `gemini-credentials.json` when the keychain is unavailable. So no single missing file or keychain item proves a sign-out. The reading is built from facts that are not secrets, in this order, and it says `signed-out` only when every place the CLI could find a credential is checked and empty:

1. If `GEMINI_API_KEY` is set in a fresh pane, the auth mode is `pane-key` (the same mode Claude Code uses for a pane key) and the start is never refused. This needs a new field on the wire's launch environment, beside `anthropicApiKey`. If `GOOGLE_GENAI_USE_VERTEXAI` or `GOOGLE_GENAI_USE_GCA` is set, a sign-in method is chosen but its credential is elsewhere, so the reading is `unknown`. If the fresh-pane probe cannot check, the reading is `unknown`.
2. Otherwise the auth mode is own login. The connector reads `<home>/.gemini/settings.json` with a size limit, as the existing readers do, and parses only `security.auth.selectedType`. A parse error makes the reading `unknown`, and its text is never put in a diagnostic, because the file can hold MCP tokens.
3. `oauth-personal`: on macOS, `security find-generic-password -s gemini-cli-oauth`; `gemini-api-key`: the same with `-s gemini-cli-api-key`. Each call discards stdout and stderr and never passes `-w` or `-g`, which return the secret; a test checks the argv. Exit 0, or for `oauth-personal` the older `<home>/.gemini/oauth_creds.json`, is `signed-in`. Exit 44 with no `<home>/.gemini/gemini-credentials.json` and no older file is `signed-out`. The encrypted file alone is `unknown`, because it can hold either credential. Any other exit, a locked keychain, and any Windows or Linux machine are `unknown`. No file is opened.
4. No type chosen: `signed-out` if neither `<home>/.gemini/.env` nor `<home>/.env` exists, and `unknown` if either exists. Neither is opened.
5. Any other type, or any lookup failure: `unknown`.

Before the refusal (task 3.2) is built on these readings, task 3.1 stores a dummy key through the CLI's own key prompt on the M1 (a made-up string, never a real key, deleted afterwards) and proves the lookup finds it on 0.60.0 and 0.70.0, with no access prompt and with the keychain locked.

These are the existing `signed-in | signed-out | unknown` states. Fleet Health already shows a local sign-in without provider proof as unverified (the `fleet-agent-cli-sign-in` change), so a `signed-in` Gemini reading never claims that Google accepted the credential. Fleet Health shows a Gemini row only for a member whose Gemini presence is present.

### 9. Signed-out refusal checks the lane folder too

`agentSignedOut` gains a Gemini branch. A Gemini start is refused with `gemini-signed-out` only when the machine reading is `signed-out` and no `.env` or `.gemini/.env` exists in the lane's working folder or any folder above it, up to the filesystem root, and neither `<home>/.gemini/.env` nor `<home>/.env` exists. All are checked by existence only. This matches where the CLI looks, including a lane folder outside home. A folder `.env` could hold the key, and a refusal must never block a lane the CLI would start. The code exists from protocol 49, the same version that brings the kind, so no sidecar that can request a Gemini start lacks it. The sidecar's start refusal table (`start-refusal-codes.ts`) and its copy `switch` gain `gemini-connector-outdated` (task 1.2), `gemini-cli-missing` (task 1.3) and `gemini-signed-out` (task 3.2), each with its own case, so each reaches the existing pane cleanup path with the right text.

### 10. Sign-in is manual first; agent-assisted Google sign-in needs a ruling

**Sign in yourself** on Fleet Health covers both methods for the selected machine, API key first:

- Paid Gemini API key: run `gemini` in a terminal on that machine, choose "Use Gemini API key", and paste a paid-tier key. The CLI stores it in the keychain. A free-tier key does not reach Neon.
- Google account, only with a Code Assist Standard or Enterprise licence: run `gemini` and choose "Sign in with Google". On a machine with no browser, `NO_BROWSER=true gemini` prints a URL and waits for the code. These licences offer Gemini 3 models, not Neon.

Can an agent do this through agent-browser? For the API key, yes, but it needs no browser: an agent could copy the key from the 1Password Agent Sign-Ins vault into the keychain with `op-agent`. That still puts a long-lived provider key on each machine, so the operator decides it (decision 2). For a Google account, it is technically possible. The user-code flow fits the existing `claude-account` pattern in agent-browser: the CLI waits with the PKCE verifier, the browser approves, and the code is read from Google's user-code page and typed into the waiting CLI. But agent-browser never loads Google's account sign-in pages today, except the scoped CookUnity exception from Nov 9, 2026, and Google blocks many automated browsers with "this browser may not be secure". It would also serve only a Code Assist licence, which has no Neon. So it waits on the operator's ruling (decision 3) and on CAI-4361's assisted sign-in phases, and is task 5.2. It is not built here.

### 11. Ticket order

Task 1.1 comes before any code: one headless `gemini -m gemini-4-neon` prompt on the M1 with a paid key, in a scratch HOME. Neon is the reason for this work, and on Gemini CLI it rests on an unchecked model name. If the prompt fails, operator decision 1 can move the change to Antigravity CLI before any Gemini CLI code is written. The contract and inert rows land next (1.2). Presence and version (1.3), the sign-in reading (3.1) and kill-report labels (2.3) build on the contract. Launch (2.1) needs presence. Resume (2.2) and screen reading (2.5) need launch. Managed placement (2.4) needs launch, the version from 1.3, and resume, because it opens the relay's resume rule. The refusal (3.2) needs the reading and launch. Fleet Health (3.3) needs presence and the reading. The spawn form (2.6) opens last, after placement, screen reading and the refusal, so the picker never offers a Gemini start that cannot be placed, reach its prompt, or be refused. Each code task is one PR.

## Operator decisions

Answer these in one pass. The recommended answer is first.

1. **Which CLI do Gemini lanes run?** (a) Gemini CLI, as this change specifies, if task 1.1 gets a Neon answer, and Antigravity CLI if it does not. (b) Antigravity CLI now: Neon is in its model list with an effort flag, and herdr 0.9.1 has an `agy` kind, but it is closed source, its consumer plans do not support wrapping it in third-party agents, and this change would be rewritten for it. (c) Gemini CLI whatever task 1.1 shows. Recommended: (a). With (a), task 1.1's result picks the CLI and nothing is asked again.
2. **A paid Gemini API key, and who puts it on a machine?** Neon is paid tier only ($3 per 1M input tokens, $15 per 1M output tokens), and a Google account reaches Gemini CLI only through a Code Assist licence, which has no Neon. The M5's own Gemini CLI already signs in with an API key. Placement: (a) the operator, through the CLI's own key prompt (stored in the keychain). (b) An agent, copying it from the Agent Sign-Ins vault into the keychain with `op-agent`. (c) A `.env` file in the Gemini settings folder, which is plain text and which Cairn reports as `unknown`. Recommended: a paid key, placed by (a) for task 1.1 and the pilot, and by (b) once a vault item exists.
3. **May agent-browser load Google's account sign-in pages for a new Gemini sign-in kind?** (a) No; Google sign-in stays manual. (b) Yes, scoped to the Gemini user-code flow, like the CookUnity exception. Recommended: (a). It would serve only a Code Assist licence, which has no Neon.
4. **Which machines get Gemini first?** Recommended: the M1, then the M5. The member-b (Windows) follows after task 2.3 records its herdr feed and process tree.
5. **Effort levels:** (a) ship with no effort control (Neon runs at its default, high) and add `low`/`medium`/`high`/`xhigh` later. (b) Hold the launch until effort works. Recommended: (a).
6. **Folder trust and bypass:** may Gemini lanes pass `--skip-trust` for folders inside the spawn root, which lets that folder's `.gemini` settings, hooks, MCP servers and `.env` apply, and may they run `--yolo` once the Bypass mark works? Recommended: yes to both. Spawn form starts are always inside the spawn root; any other start outside it runs without `--skip-trust` and waits at the CLI's trust prompt for the operator.

## Risks / Trade-offs

- [Gemini CLI does not serve Neon on a paid key] → Task 1.1 checks this before any code, and decision 1 then moves the change to Antigravity CLI. The model field stays free text, and a start that fails later shows the CLI's own error in the pane.
- [Gemini CLI now serves only paid keys and licence holders, and Google's new work goes to Antigravity CLI] → Google says it keeps Gemini CLI updated with the latest model releases for those users (google-gemini/gemini-cli discussion #27274). If that stops, decision 1 is reopened.
- [A future CLI release adds Neon with different thinking defaults, or validates `-m`] → Tasks 1.1 and 4.1 record the CLI version that served Neon, and the harness report carries the installed version (task 1.3), so a changed version is visible before a lane fails.
- [A machine runs a Gemini CLI older than 0.60.0, without `--session-id` or `--skip-trust`] → The spawn form does not offer Gemini there, and Fleet Health shows the version.
- [herdr does not list a Gemini session id, or calls the trust prompt or sign-in picker ready] → Task 2.1 measures both before launch opens; the connector records the id through `pane.report_agent_session`, and task 2.5 reads the screen.
- [The empty-prompt recognizer misreads a Gemini screen] → It is built from the screens task 2.1 records, and a pane it cannot read stays unknown, as Claude Code and Codex panes do.
- [`--skip-trust` loads a repository's `.gemini` hooks, MCP servers and `.env`] → Only inside the spawn root, and operator decision 6 rules on it.
- [A `signed-in` reading with a revoked key or expired Google token] → The reading never claims provider acceptance. Fleet Health shows it as unverified, and the lane's own error shows in the pane.
- [The keychain lookup prompts for access on macOS, or misses a key the CLI stored] → Lookup without `-w` reads only item attributes. Task 3.1 proves on the M1, with a dummy key stored through the CLI itself, that the lookup finds it and no prompt appears, before task 3.2 lets a reading refuse a start.
- [A Gemini spawn skips the approved profile] → Stated as a non-goal until CAI-4206. Gemini lanes run with the machine's own CLI settings.

## Migration Plan

Each task ships behind the previous one. Until 2.1 merges, Gemini is in the contract but every launch path refuses it. Until 2.6 merges, the spawn form does not offer it. Task 1.2 deploys the host before members, since a sidecar refuses a newer hello; members on protocol 48 stay admitted and never receive a Gemini start. A rollback goes members first, then the host. Rolling back a task leaves Gemini refused again, and no stored data depends on it. A machine without the Gemini CLI sees no change.

## Open Questions

- Does a paid Gemini API key serve `-m gemini-4-neon` from CLI 0.70.0 today? Checked in task 1.1 after operator decision 2.
- Does herdr 0.9.1 list a session id Cairn passes, and classify a hand-started Gemini pane? Checked in tasks 2.1 and 2.3.
- Which file does `--session-id` make the CLI write? Checked in task 2.2.
