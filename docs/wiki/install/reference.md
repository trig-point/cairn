# Installation reference

[Install overview](../onboarding.md)

This page lists the parts of setup, gateway sign-in, bootstrap options, what `cairn install`
accepts, and what it prints. The install pages link here for details.

## The parts of setup

`cairn setup` runs setup's parts in order. If setup stops during bootstrap, rerun the same installer command from the unpacked bundle. After the installer succeeds, you can use `cairn setup` from a new terminal. You can also run one part on its own, such as `cairn setup connect`, and it tells you which part to run first if an earlier one hasn't finished.

- `install` puts Cairn on the machine. On the host it also makes the [corpus](corpus.md). It turns on reviews too, and says why if it can't. A new host also gets its own review database, `cairn/reviews.db` in the `.cache` folder under `~`. A database or review setting that is already there stays as it is.
- `connect` sets up [Cloudflare](cloudflare.md) and waits for the host's tunnel. Plain setup skips it on a local host. To add a web address later, run [`cairn setup connect`](day-two.md#add-a-web-address).
- `agents` adds Cairn's MCP server to Claude Code, Codex and Gemini if you chose them for that machine. It doesn't sign you in to them. With each machine's own logins, sign in to each agent yourself on every machine before you run the final check.
- `check` is the [final check](final-check.md). Plain `cairn setup` never runs it. You run it on the host once every member has joined. On this computer only there are no members, and `check` needs the `install` and `agents` parts only.

## Gateway sign-in

On a host that runs the gateway, setup asks for no account. It starts the gateways, waits up to three minutes for the key this machine uses for them, and ends with `Gateways ready. Add accounts in Settings: https://<browser hostname>/settings`. Add your [Claude accounts](../../claude-accounts-in-settings.md) and [Codex accounts](../../codex-accounts-in-settings.md) there, from any computer. Agents of a kind can't work until it has an account. With Gemini, the last line is `Add a Gemini key on <machine>: cairn model-gateway login gemini`; with Gemini alone, setup doesn't name Settings. `cairn setup install` on its own ends with `Gateways installed. Next: cairn setup connect`, because `connect` sets up the web address. A model gateway requires a web address.

If setup stops with `The gateways have no key yet.`, the host's service hasn't made the key. What is installed stays. Rerun setup in a few minutes.

A member that runs the gateway asks for no account either. Its setup starts the gateways, waits for the key the same way, and ends with the address of Settings on the host and, with Gemini, the same line about its key. The host's setup waits for it at `Finish setup on <member>.` and goes on once every gateway accepts the member's key.

Without a browser for Settings, run `cairn model-gateway login` in a terminal on the gateway machine, host or member. It asks as described below. Docker must be running on the gateway machine, and the machine must stay awake.

`cairn install` asks for no sign-in, on a host or a gateway member. It ends with `Gateways running. Add accounts with: cairn model-gateway login`, or `Gateways installed.` and the same command when it leaves a gateway alone. A stopped gateway is named with the command to start it. For Gemini alone, the command is `cairn model-gateway login gemini`. With Gemini beside other kinds, it also prints `Add a Gemini key with: cairn model-gateway login gemini`. Run that command in a terminal on the gateway machine. A gateway that already has accounts keeps them.

- For Claude, TeamClaude starts first and runs without an account. If you decline its sign-in, the command still goes on to Codex. A sign-in in the terminal stops TeamClaude while you sign in, then starts it again.
- At `Add a company Claude account? [y/N]`, enter your company endpoint details and paste its API key.
- At `Also sign in to Claude? [Y/n]`, choose whether to add a personal account.
- For personal Claude sign-in, press Enter at `Start TeamClaude login? [Y/n]`. Answering yes to `Also sign in to Claude? [Y/n]` starts sign-in. Open the address shown after `Sign in:`, sign in, and copy the code. On Windows, paste it into the setup window and select **Continue**. On macOS, paste it into the file that opens in TextEdit and save. If the window or editor does not open, use the hidden terminal prompt. Over SSH or on Linux, paste the code at the login prompt in the terminal. If the link expires, start sign-in again.
- For Codex, the codex-lb dashboard opens in your browser. Over SSH, or if no browser opens, open the address printed under `Open codex-lb in a browser on this machine:` on that same machine. The terminal then prints four steps:
  1. Sign in with the user name and password in the file it names. Setup made this login.
  2. Open Accounts at the top.
  3. Click Add account and sign in with your ChatGPT account.
  4. Come back and answer `y` at `Finished codex-lb sign-in? [Y/n]`.

  For a codex-lb that has a password of yours, step 1 asks for that password. For one that Cairn did not create and that has no password yet, the terminal prints a `Bootstrap token:` line, and step 1 asks you to set a password with it. See [Codex accounts in Settings](../../codex-accounts-in-settings.md#what-the-installer-makes) for the files setup makes.

  If codex-lb has no ChatGPT account, the terminal says so and asks again. To stop and come back later, type `no` or press Ctrl+C.

You'll see `Gateway sign-in complete.` when it's done.

If sign-in does not finish, you see `Try again? [Y/n]`. Press Enter to retry, or `n` to stop. After three attempts, rerun the original command.

## Bootstrap downloads

The installer bundle from the [latest Cairn release](https://github.com/trig-point/cairn/releases/latest) already knows where to download from. It downloads the runtime archive and its checksum without the GitHub CLI or a sign-in. The bundle's filename names the build it installs.

To use another public download base, pass `--downloads`. Use the HTTPS base address, not an archive URL:

```bash
sh install.sh --downloads <https-base-url>
```

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 --downloads <https-base-url>
```

On GitHub Releases the archive is `builds/cairn-<commit>.tar.gz` under that base. On any other base it is `build-<commit>/cairn-<commit>.tar.gz`. Its checksum has the same name with `.sha256` added. The bootstrap compares the archive's SHA-256 with that file before unpacking. A mismatch stops it with both the expected and actual values. A missing or malformed checksum also stops it.

On a Mac without Cairn installed, run `sh install.sh --cli-only` to install the
CLI without running setup. Put `--cli-only` first. It accepts only the download
selectors `--ref` and `--downloads`.

For an update, pass `--confirm-saved-answers` to the installer or `cairn setup` to
confirm your saved choices. Keep the terminal open for any other setup prompts. If
setup cannot use the saved file, or finds a newer unfinished choice, it asks again.
To change a saved choice, omit this flag.

## Bootstrap commit selector

To install another public build, give `--ref`; `--downloads` is optional:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 --downloads <https-base-url> --ref <full-commit-SHA>
```

On macOS:

```bash
sh install.sh --downloads <https-base-url> --ref <full-commit-SHA>
```

Replace `<full-commit-SHA>` with all 40 lowercase hexadecimal characters of the commit SHA.
Branch names, tags, and shortened SHAs are rejected. This option applies only to `install.ps1` and
`install.sh`; `cairn install` does not accept it.

If the archive is missing or has expired, download the current installer bundle and run again.
Local source edits and the source checkout's current commit do not restrict `--ref`.

On Windows, use a newer release if the installer says the selected release cannot defer host launcher updates. To join as a member on an older release, pass `--join` without `--answers` and answer the prompts. Setup uses `--join` to keep the role set to member.

Without `--ref`, a downloaded bundle uses its own commit. A source checkout uses its HEAD, but has no public download default: pass `--downloads` or it stops with `Source checkout: pass --downloads <url> or --ref <sha>.` With `--ref` alone, a bundle downloads that build from its own base, and a source checkout downloads it from the public GitHub Releases. Neither needs the GitHub CLI or a sign-in. See [Upgrade](day-two.md#upgrade).

## Install flags

`cairn --help` prints the same list in short form. A rerun reuses what the first install
saved, so you can leave out most flags you already gave. A host rerun keeps its saved node ID,
and the gateway member repeats `--model-gateway`.

| Flag | Role | What it does |
| --- | --- | --- |
| `--role host` or `--role member` | both | Required. |
| `--local` | host | Use Cairn only on this computer: no web address, no Cloudflare and no gateway. Run it as `cairn install --role host --local`. It cannot be combined with the web address flags below. A first host install needs `--local` or those flags. |
| `--node-id <id>` | both | This machine's name in the fleet. A host uses the short host name on first install and keeps its saved node ID on reruns; an explicit `--node-id` must match it. A member has to give it on its first install. |
| `--browser-origin <https origin>` | both | The browser approval address. Required on a host's first install with a web address; optional on a member. Not used with `--local`. |
| `--print-admit-line` | member | Print the terminal `cairn admit` fallback command. |
| `--uplink-hostname <host>` | host | The hostname members connect to. Required on the first install with a web address. Not used with `--local`. |
| `--review-research-host <node>` | both | The machine that serves review and research. Required on the first install with a web address. With `--local`, it defaults to this host's own node ID, so you can leave it out. |
| `--uplink-url <wss url>` | member | The host's uplink, `wss://<uplink hostname>/connector`. Required on the first install. |
| `--tunnel-name <name>` | host | The Cloudflare tunnel name. Defaults to `cairn`. |
| `--tunnel-id <uuid>` and `--tunnel-credentials-file <absolute path>` | host | The tunnel you created, given together. |
| `--access-team-domain <host>` and `--access-audience-tag <64 hex>` | host | Required together to serve the browser at its public address. |
| `--access-operator-email <email>` | host | Set the operator sign-in email. Requires both Access flags. A rerun keeps the saved address. Replacing it needs `--overwrite`. |
| `--model-gateway-machine <node>` and `--relay-hostname <host>` | host | Use a model gateway on that machine, given together. Leave both out for own logins. |
| `--model-gateway-kinds <kinds>` | both | A comma-separated list of `claude`, `codex` and `gemini`. On the host, only with `--model-gateway-machine`; without it, an install in an interactive terminal asks, and any other run uses the saved kinds, or all three on a first install and when an installed host adds its first gateway. On a member, only with `--model-gateway`, and only to delete Gemini: it must name the host's kinds. See [Gemini on the gateway](#gemini-on-the-gateway). |
| `--model-gateway` | member | The gateway machine's member install takes this, and no other member does. A host doesn't need it; naming the host in `--model-gateway-machine` does the same. |
| `--scheduled-review-repository <owner/repo>` | member | The GitHub repository the scheduled review fetch reads. Leave it out and the machine saves none. A rerun keeps the saved one; changing it needs `--overwrite`. |
| `--review-data-host <node>` | member | Use the review database on another fleet node. A member cannot name itself. |
| `--launch-daemon` | both | Start the macOS connector and herdr at boot. Run `sudo -v` first, then install as the Cairn user. Later updates need no password. If one says `Run sudo -v in this terminal, then run the update again.`, do that once. If herdr was installed by an older version, its own next restart with `--restart-herdr` needs `sudo -v` once too. |
| `--register-claude-corpus` | host | Register the corpus MCP server in Claude Code on an Apple Silicon Mac host. With this flag, use `--claude-executable <absolute path>` if Claude is outside PATH. |
| `--allow-bypass` or `--no-allow-bypass` | both | Whether agents on this machine may start in bypass. See [Bypass](#bypass). |
| `--session <name>` | both | Use a different herdr session. Windows accepts only `default`. |
| `--herdr <absolute path>` | both | Use a different herdr binary. |
| `--cloudflared <absolute path>` | host | Use a different cloudflared binary. Only needed with a web address. |
| `--restart-herdr` | both | Allow an install that would restart herdr, which ends its panes. Without the flag, an install that would restart herdr refuses with `Herdr would restart (<cause>), which ends its panes.` |
| `--take-over-herdr` | member | macOS only, also on `cairn setup`. A member whose herdr Cairn does not manage gets a herdr job that Cairn manages, and the old launch job is disabled, keeping its plist. It restarts herdr, which ends its panes, then resumes the agents. Run it from a terminal outside that herdr. With `cairn install`, add `--check` to print the plan and change nothing. |
| `--overwrite` | both | Allow a rerun to change a saved choice, such as moving the gateway or dropping one of its kinds. On the gateway machine, together with a `--model-gateway-kinds` list without `gemini`, it deletes Gemini's Google keys, Google account, Grok account, paid OpenAI keys and endpoints; alone it never does. Adding a gateway to a host that has none doesn't need it. |

A member refuses host flags with `host options cannot be given to a member; a member runs no
tunnel`. A host refuses `--uplink-url`, `--print-admit-line`,
`--scheduled-review-repository` and `--review-data-host`.

## Bypass

New installs allow bypass. That only puts bypass on the menu: an agent starts with the normal
permission prompts unless someone picks bypass for it. Install or rerun with `--no-allow-bypass`
to take it off a machine, and with `--allow-bypass` to put it back. A machine with no saved bypass choice stays protected until you rerun it with `--allow-bypass`. A rerun with
neither flag keeps what the machine has.

## Lane hidden skills

By default, every lane sees all skills installed on its machine. To hide selected skills from
connector-started coding lanes on a machine, set `connector.laneHiddenSkills` in its config
(empty by default; standalone `cairn lane direct start` runs keep the full list):

- `skills`: list of skill names to hide for Claude Code and Codex `lane` sessions.
- `keepInRepositories`: list of GitHub repositories (`owner/repo`) where those skills stay listed.

A lane that starts outside a repository gets the short list. Resuming a recorded session as a
lane keeps the list it started with, while orchestrators, directors, standalone agents and
Gemini starts keep the full list (resuming under a non-lane role shows all skills while
leaving the saved list intact for a later lane resume). Static Claude routes that supply their
own `--settings` flag, and Claude Code plugin skills (names with a colon), also keep the full
list because Claude skillOverrides only hides user and project skills on connector-composed
settings. Remove `connector.laneHiddenSkills` from the config before rolling back to an older
Cairn release, and restart the connector after editing the config.

## Admission from a macOS host

The member asks for browser approval by default. Open the host's Cairn web app and approve the
pending machine whose comparison code matches the member's screen. For a host without browser
access, press Ctrl+C on the waiting member. Rerun `sh install.sh` or `install.ps1`
on the member with the same options plus `--print-admit-line`. Run the printed
command in a private terminal on the Mac. If the host is still in setup,
replace `cairn admit` with the staged command the host printed and keep the
arguments from the member. Keep the reusable machine credential out of messages, shared files
and logs. The terminal fallback prints `admitted: <member node>` once the member joins the fleet.

## Host checklist

On a host used only on this computer, no `cloudflared` step appears, because no tunnel is needed. The install prints this on a Mac:

```text
1. Run cairn corpus init.
2. Rerun cairn install --role host after corpus init.
3. Run cairn open to open Cairn on this computer.
4. Review and research MCP host: <mcp host node>.
Recovery: config <config path>; corpus folder <corpus folder>.
```

With a web address, the host install prints this on a Mac instead:

```text
Sidecar passphrase: <printed once>
1. Run cloudflared tunnel login on your own Cloudflare account.
2. Run cloudflared tunnel create cairn; keep the printed tunnel id and credentials path.
3. Rerun cairn install --role host --tunnel-id <uuid> --tunnel-credentials-file '<absolute path>'.
4. Run cloudflared tunnel route dns <tunnel-id> <browser hostname> and cloudflared tunnel route dns <tunnel-id> <uplink hostname>.
5. Create one Access application on <browser hostname> only, with one Allow policy for only your own email address. Do not allow a domain, group or everyone. Create no Access application on <uplink hostname>. Every admitted identity can control every fleet agent. Optionally rerun with --access-team-domain and --access-audience-tag.
7. Members join using --uplink-url wss://<uplink hostname>/connector.
7a. Run cloudflared tunnel route dns <tunnel-id> <relay hostname> for the model relay. Create no Access application on it.
8. Run cairn corpus init.
8b. Rerun cairn install --role host after corpus init.
10. Review and research MCP host: <mcp host node>.
Recovery: config <config path>; corpus folder <corpus folder>.
```

For the Access flags in step 5, also pass `--access-operator-email <email>` with the address from your Access policy. See [Operator access](operator-access.md).

Step 7a appears only with a model gateway. On a rerun, the first line reads
`Sidecar passphrase was set earlier; stored in <config path> (owner only).`

## Listening ports

A host install takes three optional port flags. Leave them out to keep the ports the fleet already runs.

| Flag | Default | What it sets |
| --- | --- | --- |
| `--sidecar-port <port>` | `8420` | The sidecar's loopback port. With a web address, the browser hostname's tunnel ingress serves it. On this computer only, Cairn serves `http://localhost:<port>` there instead. |
| `--uplink-port <port>` | `8422` | The loopback port the members' uplink hostname reaches. |
| `--relay-port <port>` | `8424` | The model relay's loopback port. Gateway fleets only: an own-logins host refuses the flag. |

Ports must be from 1024 to 65535, and no two can be the same. In a gateway fleet they also can't be
a port the model gateway can hold on this machine, whichever kinds you chose: on the gateway machine,
the balancer ports 3456 (Claude), 2455 and 1455 (Codex), and, with Gemini, 8317. On a client host, the client
ports default to 13456, 12455 and 18317. To change them, see [Gateway client port in use](troubleshooting.md#gateway-client-port-in-use).
Members take none of the flags in the table.

With a web address, the install writes each port into the host config and the tunnel ingress. On this computer only, it writes no tunnel ingress. A rerun without a flag
keeps the saved port, with or without `--overwrite`, including a port you edited by hand. A flag
that changes a saved port needs `--overwrite`.

## Other gateway machines

To put the gateway on a different machine, give the host install these flags:

```bash
  --model-gateway-machine <gateway node> \
  --relay-hostname <relay hostname>
```

## Member model routes

When the host admits a member, it tells the member how the fleet reaches models, and the member
follows that. If the fleet uses its own logins, the member writes no gateway route. If the fleet
uses a gateway, the member writes routes only for the balancers the host declared, then restarts
its connector. The gateway machine's member install needs `--model-gateway`, and no other member
takes it. With that flag the install checks for Docker and runs the declared balancers. A gateway that runs
only Codex needs no Claude CA. You never type or copy a gateway client key, because each machine
gets its own from the plane after admission.

On a macOS or Windows member whose fleet shares Codex accounts, the member install also makes
the gateway the default for a `codex` you start yourself. It adds a block between
`# >>> cairn model gateway >>>` marks to `config.toml` in your Codex folder (`CODEX_HOME`, else
`.codex` in your home folder). If that file already picks a model provider or a profile, the
install leaves it alone and says so. To keep your own sign-in, add `model_provider = "openai"` to
that file before the install. Once the block is there, change its `model_provider` line to
`model_provider = "openai"` instead: Codex refuses a file that sets it twice. Start a new conversation afterwards: one you began earlier keeps its
old sign-in when you resume it. Cairn rewrites its own lines inside the marks. Uninstall removes the block.

Gateway Claude agents don't need a local Claude login. Claude Code may ask you to choose a
theme, read its security notes, set up the terminal, trust the project folder or approve its
MCP servers. Answer those in the agent's pane. If the agent inherits `ANTHROPIC_API_KEY` from
its environment, Claude Code may ask whether to use that key.

Gateway Claude agents can't use your Claude account's connectors, `/schedule` or Remote Control.
If managed settings require a login method or organization, the spawn refuses.
Claude Code's
[authentication precedence](https://code.claude.com/docs/en/authentication#authentication-precedence)
and [login restrictions](https://code.claude.com/docs/en/authentication#restrict-login-to-your-organization)
explain those limits. A `claude` started inside a gateway agent uses the same gateway.

Install the gateway machine before the other members. If the gateway runs Claude and a member
joins before the gateway machine has connected, the member stops with `<gateway node> has not reported its gateway certificate yet; rerun once it is connected.`
Once the gateway machine is connected, rerun the same member install.

Each member keeps its route in `fleet-mode.json` in its connector's state directory, and the
connector reads that file before every spawn. On a member's first install, spawns wait until
admission tells it the fleet's choice. If a member's install stops in a gateway fleet, the member
keeps refusing spawns until a rerun writes the route. After that, a member changes the file by
itself in one case: the host announces that the gateways have moved to another machine. The member
then switches to that machine without a rerun. If it can't, it keeps its old gateway, and the host's page shows an operator
ask, `<machine> didn't follow the gateways to <gateway machine>`, with the reason. A missing certificate shows up only after
10 minutes. The ask clears once the member has switched, or once the host announces what the member already uses. The old and
the new gateway machine change only with their own install, so a move raises no ask that they didn't follow. A move in progress
raises no ask for them at all. Once it is done, a gateway still running on the old one does.

To add an agent kind, rerun the host install with every kind you want in
`--model-gateway-kinds`, not just the new one, along with the same gateway machine and relay
hostname flags. If the gateway is a member, rerun its install with `--model-gateway` next. The
balancers you already have keep their containers, account volumes and logins. Members don't pick
up the new kind on their own, so rerun each member's install after that.

The steps for each way of installing are in
[Include another agent kind in the gateway](day-two.md#include-another-agent-kind-in-the-gateway).

To take a kind out, leave it out at setup's gateway question, or rerun the host install with
`--overwrite` and the kinds that stay. The installer leaves that kind's balancer container as it is
and names each one it left. A running container keeps running, and keeps its volume. For `gemini`,
the install command deletes both: see [Gemini on the gateway](#gemini-on-the-gateway).

If a member has an agent kind installed that the gateway doesn't run, agents of that kind refuse
to start before anything launches on the member. The member install prints
`Gateway lacks <kind>; rerun the gateway install with <kind>.` and finishes for the kinds the
gateway does run. To fix it, add the kind in the order above.

If a member's flags don't match the host's choice, see
[Model gateway flags](troubleshooting.md#model-gateway-flags).

A route on disk doesn't prove a model answers. A spawn refuses when the gateway can't be
reached, so spawn one agent of each kind to check.

### Gemini on the gateway

Gemini on the gateway serves your Gemini (`agy`) agents and small apps. Once
the gateway serves Gemini, a new Gemini agent on a machine connected to it goes through it, and is
refused with the reason if the gateway cannot take it. Without a Gemini gateway, each machine uses its own sign-in. A conversation
keeps the route it began on. Setup adds Gemini only when you name it.

To add it, rerun setup on the host and name it at [the gateway question](setup-questions.md#model-gateway),
or rerun the host install with `gemini` in `--model-gateway-kinds` beside the kinds you have. Then sign in with a Google account in Settings, or add a
Gemini API key on the gateway machine with `cairn model-gateway login gemini`. The gateway takes one of
the two, not both. Kinds that are already running stay as they are. Upgrades keep it.

To see quotas and settings on the balancer's own page, run this on the gateway machine:

```sh
cairn model-gateway open gemini
```

It copies the management key and prints the address, `http://127.0.0.1:8317/management.html`. Open it and
paste the key. The page opens only on the gateway machine. Five wrong keys lock it for 30 minutes.
Cairn needs request logging and quota switching left off, and usage statistics left on. To turn the page off, run
`cairn model-gateway close gemini`.

To stop using it, leave it out at setup's question. Its container, keys, Google account and Grok account stay on the
gateway machine, so naming it again brings it back.

To delete it, rerun the host install with `--overwrite` and a `--model-gateway-kinds` list
without `gemini`. If a member runs the gateway, then rerun its install with `--model-gateway`, `--overwrite` and
the same list. `--overwrite` alone never deletes it.

Deleting `gemini` removes its container, its volume, your Google keys, your Google account, your Grok account, your paid
OpenAI keys, your endpoints with their keys and Gemini access for every machine. If this stops partway, run the install again to finish it. If it stopped before the gateway step, nothing was deleted and you need both flags again. If you choose Gemini again instead, what is left of it stays. If it names
something to remove by hand, remove that first, then run the same install again.

## Review judge on a member

A member can score the findings of a recorded review round with its own judge. Set these in the
member config under `reviewHistory`, with absolute paths. The data host takes none. Set
`claudeJudge`, `codexJudge` or both; `subscriptionJudge` stands alone, and a config that sets it
with another is refused. Take `claudeJudge` when the machine reaches Claude through the model
gateway, and `subscriptionJudge` when it has its own Claude sign-in. Keep `subscriptionJudge` with
`account` where findings must be scored on one account only. Take `codexJudge` when the findings
may go to the shared Codex accounts.

With both `claudeJudge` and `codexJudge` set, each new round reads the account usage and takes the
judge whose best account has more room; a tie goes to Claude. A provider with less than 10% left
does not start a round, and the reply says what each had. No second judge takes over a round that
failed. `review_query` shows the room each provider had when the judge was picked.

- Codex usage numbers carry no age, so they can be old and still count.
- An account listed as active can still fail to serve a request.

- `subscriptionJudge`: Claude Code, signed in on that machine (`command`, `profile`, `registryPath`).
  Set `account` to the Claude email address the judge must be signed in to; `profile` must then be a folder of its own, not your everyday Claude folder. To see how that folder is signed in, run `claude auth status --json` with `CLAUDE_CONFIG_DIR` set to it. Check that its `orgId` is the approved organization before copying it into `organization` (which requires `account`); the judge refuses to score on any other sign-in. After saving these settings, run `cairn-connector restart` on that machine; until then the running connector uses the settings it read at its start. While `account` is set, paid rounds are off.
- `claudeJudge`: Claude Code through the Claude gateway route on that machine (`command`, `registryPath`).
  It needs no Claude sign-in; the gateway picks the account.
- `codexJudge`: the Codex CLI through the Codex gateway route on that machine (`command`, `registryPath`).
  It needs no Codex sign-in; the gateway picks the account.

`codexJudge.command` must name the Codex program itself. A `codex` installed with npm is a script,
which is refused. The program is inside the package, at
`lib/node_modules/@openai/codex/node_modules/@openai/codex-<system>/vendor/<target>/bin/codex`
under your Node folder. With the standalone installer, the `codex` command already points at the program.
The model registry named by `registryPath` must hold these three lines:

```
MODEL_JUDGE_CODEX=gpt-6.2-sol
EFFORT_JUDGE_CODEX=high
POOL_JUDGE_CODEX=codex-cap
```

## OpenAI-compatible endpoints

The Gemini gateway can also pass requests to other OpenAI-compatible endpoints. Run these on the
gateway machine. A command that needs a key asks for it at a hidden prompt.

```sh
cairn model-gateway endpoint add <name> --base-url <url> --model <model> [--model <model>]
cairn model-gateway endpoint change <name> [--base-url <url>] [--model <model>]
cairn model-gateway endpoint key <name>
cairn model-gateway endpoint on <name>
cairn model-gateway endpoint off <name>
cairn model-gateway endpoint remove <name>
cairn model-gateway endpoint list
```

Call an endpoint's model as `name/model` on the gateway's API. The model `auto` gets an error:
it reaches no endpoint and no paid key. A new or renamed endpoint may not be named `auto` or `grok` or start
with `paid-`. The Grok account uses `paid-grok/<model>`. Every machine's gateway key reaches every endpoint.
Other machines reach the gateway's API at `/v1/chat/completions`, `/v1/responses` and `/v1/models`. `/v1/messages` is refused. `--model` replaces the whole model list, and a new base URL
asks for the key again. Settings, Providers lists the endpoints and renames, turns off, turns on
and removes them; adding one and setting a key stay with the commands above. The base URL must work from inside the gateway's container, where
`127.0.0.1` is the container itself. Never put a key into `--base-url`, because the shell history
keeps it. Cairn's lanes don't use these endpoints.

## yo adapter

On a Mac that has `yo`, `cairn install member` can run a small local program that lets review
seats reach models through `yo`. It runs only on a macOS member whose config sets
`connector.yoAdapter.role` to `provider`.

Before the install, create `.config/cairn/review/adapter.json` in your home folder, owned by you with mode 600.
No command creates it. `listenPort` must equal `connector.yoAdapter.adapterPort`, and
`tokenSha256` is the SHA-256 of the review token, in lowercase hex:

```json
{
  "listenPort": 4152,
  "tokenSha256": "0000000000000000000000000000000000000000000000000000000000000000"
}
```

The install prints one `yo adapter:` line when it registers the program or cannot. A problem with
it never fails the install. It needs a login session, and Cairn keeps its log.

When the program starts, it reads a secret with `yo llm proxy secret`. If that gives nothing, the program
stops and is started again, and no ask is posted. An ask to sign in is posted only when a running
program is refused because the `yo` sign-in expired.

To remove it, take `connector.yoAdapter` out of the config and run `cairn install member` again.
Uninstall removes it, keeps `adapter.json`, and prints the ID of a sign-in ask that may still be open.

## Linux limitation

Host installation on Linux is unavailable. The command refuses before writing anything. Use a
macOS or Windows host.

## Windows host with own logins

For a manual Windows host install with local agent logins, run the following:

```powershell
cairn install --role host `
  --node-id <host node> `
  --browser-origin https://<browser hostname> `
  --uplink-hostname <uplink hostname> `
  --review-research-host <mcp host node>
```

For this computer only, run `cairn install --role host --local` instead. It needs no domain and no Cloudflare account.

## Windows host checklist

On Windows, both checklists add a step that a Mac does not print, to keep the installing Windows user logged on. The Task Scheduler services run as that user's Interactive, Limited token. With a web address, it is step 9, before step 10 (review and research). On this computer only, it is step 4, after step 3 (`cairn open`) and before step 5 (review and research):

```text
4. Keep the installing Windows user logged on; the Task Scheduler services run as that user's Interactive, Limited token.
```

## Review panel picked by risk

Run `cairn review-panel model-settings` to see the review model settings and where they came from. Add `--json` for compact JSON. If the host cannot answer, the command shows the last saved copy and its read time. An unreadable setting exits with an error.

`cairn review-panel --panel auto` lets the risk level of a commit pick its panel: none, the quick one
or the full one. It does so only where the review data host's config has `riskPicksPanel` set to
`true` under `reviewHistory`. Without it, `--panel auto` runs the full panel. No command and no page
changes this setting. After you edit it, run `cairn-connector restart` on that host.

No panel means that only text changed and no reviewer read it. The result then has
`"panelStatus": "not-needed"`, which is not a passed review. Code always gets at least the quick
panel. If the level can't be read within 10 seconds, the full panel runs.

## Windows WSL gateway

If Docker on Windows itself is missing or not running, Cairn runs `wsl.exe --exec docker` instead, so
Docker inside WSL works too. The default WSL distro stops unless something on the Windows side
keeps it running. Run `cairn setup` on the gateway machine: its readiness step installs the
`cairn-wsl-holder` task when Docker runs in WSL. Don't create the task by hand: setup can't read a
hand-made task and stops with `Cannot check WSL holder`. If you made one from an earlier version of
this page, delete it first with `Unregister-ScheduledTask -TaskName cairn-wsl-holder`, then run
`cairn setup` again. The holder restarts WSL on its own after a restart such as `wsl --shutdown`.
Stop the gateways first, as described in
[Stop WSL on a gateway machine](#stop-wsl-on-a-gateway-machine).

To check, run `Get-ScheduledTask -TaskName 'cairn-wsl-holder' | Select-Object TaskName, State`
and `wsl.exe --exec docker info`. The task's State should be `Running`, and Docker should show a
Server section. That shows only that WSL is staying up.

### Stop WSL on a gateway machine

When WSL stops, it ends the gateways at once, and they can lose data. Close them first:

```powershell
cairn model-gateway stop
```

It asks, closes every gateway and waits until each one has saved its data. Stop WSL only when it says
`You can stop WSL now.` It then exits 0. With any other ending it exits 1, says what went wrong and
starts the closed gateways again.
During a move of the gateways, `stop` starts nothing again, and `cairn model-gateway start` is refused.
On a machine that the record says doesn't run the gateways, `stop` also starts nothing again, and the gateways don't
come back with WSL. `start`, `login` and `update` are refused there.

To stop WSL only after a clean stop, run both in one line. This line is only for Docker Engine inside
WSL. With Docker Desktop the command says only `Gateways stopped.` and exits 0 without saving WSL's
files.

```powershell
cairn model-gateway stop --yes; if ($LASTEXITCODE -eq 0) { wsl --shutdown }
```

If the window closes during the stop, run `cairn model-gateway stop` again. It waits for a gateway
that is still closing.

When WSL is back, the gateways start with it. If one doesn't, run `cairn model-gateway start`. It
starts every gateway that is down and names any that doesn't answer.

These also end WSL or its containers, so stop the gateways before them:

- a Windows restart or sign-out
- `wsl --update`
- a Docker upgrade inside WSL

The clean stop needs a working WSL session. If `wsl.exe --exec docker info` doesn't answer, the
command stops nothing and says so.

## Host install output

Registering services and waiting for readiness and admission can take minutes. The install names
each step on stderr as `cairn: <step>`, and each wait counts the seconds, for example
`cairn: waiting for services to start (42s)`. As long as the count goes up the install is still
waiting, and the last line says whether the wait worked. The full checklist is in
[Host checklist](#host-checklist).

A finished install prints `wrote the host config for node <node> to <config path> (mode 0600,
owner only)` and exits 0. Exit 1 is a refusal, printed as `cairn: <reason>`, and exit 2 is a
mistake in the command. Exit 3 prints `Plane applied and ready. Notifications unconfirmed.` and
a `Retry record:` path. The fleet is up but the notification service didn't confirm, so rerun the
install to try again.

Exit 4 means the config was written but a corpus registration failed, and the line names Claude,
Codex or both. If notifications are
also unconfirmed, it keeps exit 3 and the retry record.

The installer can't create the tunnel, the DNS records or the Access application for you. Those
are checklist steps you do yourself.

With a model gateway, the host writes the model relay, sends its own agents through the gateway,
and prints step 7a. When the gateway is the host itself, the install also checks for Docker,
starts the declared balancers and prints only their account login steps. A rerun without the
gateway flags keeps the saved choice. Adding the gateway flags to a host installed without them
adds the gateway; moving it to another machine or relay hostname needs `--overwrite`. To add a
gateway through setup, see [Add a model gateway](day-two.md#add-a-model-gateway). If you installed
with `cairn setup`, add it that way rather than with these flags: the flags leave setup's saved
answers without a relay hostname, and the next upgrade stops. On a member, rerun `cairn setup`
rather than `cairn install` once the gateway has its accounts. With a Claude gateway, a member run
earlier refuses and stops that member's new agents until a later rerun; with a Codex-only gateway,
it switches to a gateway that isn't ready yet.

## Member install output

```text
Review host: <mcp host node>
Approve this machine at <origin>
Code: <comparison code>
```

Without a browser address, the instruction is `Approve this machine in the host's Cairn web app.`
The member keeps checking for approval for ten minutes from the first pending acknowledgment,
showing progress. Once admission is confirmed, it prints
`admitted: the sidecar acknowledged this member; feed and spawn readiness are separate checks`.
On Windows, the line after the review host line is `Keep this Windows user signed in; Cairn's tasks run only in that session.`

With `--print-admit-line`, the member prints the credential warning and one `cairn admit`
command for a private terminal on the host instead of the browser approval lines. This terminal
fallback waits up to ten minutes, like the browser path.
If the host refuses a browser join, the default path prints
`Rerun with --print-admit-line for terminal approval.`

## Corpus init output

`cairn corpus init` prints one line once the corpus is ready:

```text
Corpus ready: <corpus folder>
```

## Corpus restore output

`cairn corpus restore <folder>` makes a [backed-up corpus folder](backup.md#restore) this host's
corpus. It prints:

```text
Corpus ready: <corpus folder> (<number> files)
Next: cairn setup
```

If it can't, it says why and exits 1:

| Message | What to do |
| --- | --- |
| `<folder> is not a corpus: it has no _global folder.` | Name the corpus folder itself, not the folder around it. |
| `<folder> holds no documents.` | Name another backup. This one holds only the files Cairn makes. |
| `<folder> is a member's read-only copy, not a backup of the corpus.` | Name a backup of the host's corpus folder. |
| `<folder> can't be opened.` or `<folder> is not a folder.` | Check the path, and that the drive is connected. |
| `<corpus folder> already holds documents, such as <file>. Nothing was changed.` | Move that folder somewhere else, then run the command again. |
| `<corpus folder> is a member's read-only copy. Move it away first.` | This machine was a member. Move that folder somewhere else, then run the command again. |
| `<corpus folder> can't hold the corpus: it is a file or a link.` | Move it somewhere else, then run the command again. |
| `<folder> and <corpus folder> lie inside each other. Move the backup somewhere else first.` | Copy the backup to a folder that isn't inside the corpus folder. |
| `<corpus config> names another corpus folder: <folder>.` | The Cairn config and the corpus config disagree. Correct the wrong one. |
| `An older install left <file>. Move it away first.` or `<file> can't be read. Move it away first.` | Move the named file somewhere else, then run the command again. |
| `<file> is a link, and a corpus can't hold one.` | Copy the backup, replace the link in the copy with the file it names, then restore the copy. |
| `<file> didn't arrive whole in the copy. Nothing was changed.` | This disk may not accept the file's name. Rename the file in a copy of the backup, then restore the copy. |
| `<file> changed in <folder> during the copy. Nothing was changed.` | Stop the program that writes to the backup, then run the command again. |
| `Something has <folder> open. Close your agents and run it again.` | On Windows, also close editors and windows that show the folder. |
| `The old corpus folder is now <folder>` | The empty corpus stays there for now. Run the command again. |
| `Another Cairn setup or install is running.` | Wait for it to end, then run the command again. |
| `This machine is a member. Run this on the host.` | Run it on the host. |
| `The corpus is in <corpus folder>, but not finished.` | Run the command that the message names. |

A line that starts with `Left <folder>:` names a folder from an earlier try that Cairn didn't delete, and why. It takes up
disk space. Delete it yourself once you are sure you don't need its files.

## Knowledge read count

Agents read the knowledge log before they explain something to you. The corpus host records
each answered read in `_knowledge/reads.jsonl`. To see how many there were, run this on the
corpus host:

```bash
cairn knowledge reads --days 7
```

It prints the number of reads by status. Leave out `--days` to count every recorded read, and
add `--json` for machine-readable output. Nothing records how many explanations happened, so
the number is a floor, not a rate. A host without a knowledge log records nothing.

## Prerequisite versions

Cairn requires Node `22.23.4` in `.nvmrc` and pnpm `11.2.2` in `package.json`. Use pnpm for
this workspace. The installer refuses every other Node version, the current LTS included, and
prints `cairn install refuses to run under Node <version>; this repository pins Node <pin>
(.nvmrc). Nothing was written.` Use the Node that the bootstrap installs.

On Windows, if you switch Node installations, keep the Node path that Cairn recorded working.
Setup installs cloudflared in Cairn's tools folder if it isn't already installed, and adds it to
PATH for new shells.

## Optional CLI telemetry

CLI command telemetry is off unless both `OTEL_EXPORTER_OTLP_ENDPOINT` and
`OTEL_EXPORTER_OTLP_HEADERS` are nonempty in the command's environment. Set the endpoint to
your collector's base URL. Cairn posts OTLP HTTP/JSON logs to its `/v1/logs` path. Headers use
comma-separated `name=value` pairs with percent-encoded values, such as `%20` for a space.

Telemetry sends the command or helper name, duration, exit code, machine name, repository name
and available lane identifiers. The repository name comes from the Git origin URL, without
the `.git` suffix; a checkout with no origin sends `unset`. Cairn never prints the headers.
Delivery has a two-second limit; a failure leaves the command's output and exit code unchanged.
There is no local telemetry spool.

## Rollback

If a host update left a Windows host broken, follow [Go back after a Windows host update](go-back.md).
Each Windows host update writes a journal under `%USERPROFILE%\.local\cairn-deploy-runner\private\runs\<digest>\journal.json`.
The runner picks up an interrupted update at sign-in or on the next minute tick. It can repeat
preparation. After stopping tasks, it can repeat a step within the same Windows boot when the
remaining steps fit. A canary dispatch without confirmed cleanup sends the update back. If recovery
cannot settle the run, follow
[Go back after a Windows host update](go-back.md) before starting another update.

Downgrade the members before the host. A newer connector may not connect to an older host.

A release from before the **Checks for** line under **Failed reads in this
project** may not read a board status that the newer one stored. If Tracked Work
fails to load after you go back, update the host again.

If the machine you move back runs the Gemini gateway, first run `cairn model-gateway close gemini` on it, before you stop the sidecar or install the older release. It prints `Gemini page is off.` If it fails, go on: going back matters more.

On a member, run the installer and name the older release. It moves back the services, the `cairn` command, and the registrations of the agents in your saved answers. If you chose Gemini, the older release asks setup's questions again.

1. Take the SHA you noted from `cairn --version` before the update. If you did not note it, choose from the `cairn-<SHA>` folders in `.local/share/cairn/tools/releases` under your home folder on macOS, or `%LOCALAPPDATA%\Cairn\tools\releases` on Windows. A folder can also belong to an update that never finished, so choose a release you know worked.
2. From your installer bundle folder, run one of these. Any newer bundle works, with no download while the older release's folder is on the machine. If you have no bundle, get one from the [latest Cairn release](https://github.com/trig-point/cairn/releases/latest).

   macOS:

   ```bash
   sh install.sh --downloads "$(cat scripts/bootstrap-downloads-url.txt)" --ref <SHA>
   ```

   Windows, in a non-elevated PowerShell window:

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\install.ps1 --downloads (Get-Content scripts\bootstrap-downloads-url.txt) --ref <SHA>
   ```

3. Confirm your saved answers. If it stops because herdr would restart, which ends its panes, run the same command again with `--restart-herdr` added, once your agents can stop.
4. If it stops with `Cannot validate installed config.`, copy the backup from before the update over `config.json`, then run the same command again. Both are in the `cairn` folder in `.config` under your home folder, or `XDG_CONFIG_HOME/cairn` if you set it. The backup is named `config.json.<UTC time>.<id>.member-backup`. If the update saved several, take its earliest.
5. The installer prints `Setup complete.` In a new terminal, `cairn --version` then shows the older release's SHA.

Config backups hold the same secrets as the config. Uninstall removes them.

When you roll the host back, stop the sidecar and delete every `<statePath>.turn-completions.sqlite*` file, where `<statePath>` is `sidecar.fleet.statePath`, before you start the older release. By default that is `fleet-revocation.json.turn-completions.sqlite*` in the `cairn` state folder. Otherwise a later upgrade can repeat one finished notice per lane.

If a member config contains `agentRuntimeCredentials`, leave it in place for rollback.
Install preserves it and ignores its value; the release you roll back to may need it.

A release from before the version 2 tracked work store refuses it, so tracked work reads
stay off. Before installing a newer release, stop the sidecar and run
`cairn tracked-work backup <new absolute folder>`. It copies the tracked work store and the
operator asks database into that folder, along with `operator-rulings` if present. It prints each file's SHA-256 and the tracked work
store's version (the asks database has no version and shows `version 0`). If
`backup` prints the usage list, the installed release predates it: use the steps below instead. To roll back,
stop the sidecar, run `cairn tracked-work restore <that folder>`, then start the older release.
The backup holds no pictures, and restoring an older backup permanently removes pictures from later answers.
Both commands refuse with `The stores are held by <command> (pid <number>). Stop it first.` while the sidecar runs.

On a host, `cairn host-state save <new absolute folder>` saves everything an update can change, and
`cairn host-state restore <that folder>` undoes the update, release and tasks included. Run both while Cairn's tasks
are stopped. The folder holds keys: delete it when you no longer need it.

What you entered after the save stays: GitHub and Linear access, machine names, agent roles, lane templates and
pictures. If the update changed the form of such a file, the saved one comes back and the restore names it. The
restore refuses with `Restore blocked by changes in <store>.` if tracked work, asks, rulings, the director's inbox,
lane starts, credentials or the machine list changed after the save, or if you set up a corpus since. It names every
changed table, and each deleted file that would come back. What Cairn itself writes there does not count, and neither
does opening an answer: it shows as unread again. It also refuses a set from another machine and a damaged one.

The restore names every Cairn program that still runs and changes nothing until you stop it. Then it switches Cairn's
tasks off, puts everything back and registers the tasks as they were at the save. It starts none of them, and a task that
was off at the save stays off. Its last line names what is not started and prints the command that starts Cairn.

If it stops halfway, also through a restart of Windows, Cairn stays off: run the same restore again. It goes on where it
stopped. If it stopped after the tasks were registered, they can start Cairn when you sign in. All your data is back by
then, but the `cairn` commands may still be the newer ones, so run the restore again here too.

If somebody changed a file or installed a release after it stopped, the next run changes nothing, names what changed
and prints the way on: the same command with `--replace-changed`. That puts the saved files back and keeps each
changed file beside them as `<file>.changed-1`. A credential that was deleted in between comes back too, and the
restore names it: remove it again if that machine must not connect. If a newer release was installed after all files
were back, that release counts, and the restore only asks you to delete its plan.

If the saved folder itself was damaged after such a stop, Cairn stays off, but nothing is lost: the saved folder and the
host's own files are both there. Delete neither, and open an issue in Cairn's GitHub repository with the lines that the
restore printed. Never attach files from those folders.

A first run that says `Restore blocked by changes in <store>.` has changed nothing. Start Cairn's tasks again to stay on
the new release. If the new release does not start, run the command that the restore printed, with `--replace-changed`.
It puts the saved files back and keeps each one that it replaces or removes beside it as `<file>.changed-1`, a damaged
store and an edited `config.json` too. Only the `cairn` commands, the task launchers and what the host writes again by
itself have no copy. The pictures of answers from after the save go into the folder `<store>.changed-1.sent-images`, and
the restore names it. Cairn does not read those copies: enter again what you still need from them. Messages between agents
are never put back, so none is sent twice. The saved machine list and credentials come back as well, so a machine that
you removed after the save can connect again until you remove it again.

A store that another program still has open, an empty one, and one that cannot be compared stop the restore with
`--replace-changed` too. Stop Cairn's tasks and run it again.

Without a backup, stop the sidecar and move `fleet-revocation.json.tracked-work` out of the
`cairn` state folder (`.local/state` under `~`, or `XDG_STATE_HOME/cairn` if set; it sits beside
`sidecar.fleet.statePath` if you set that), then start the older release. It creates an empty
store, so register your tracked projects again; reads come back on their own. Nothing reads the
moved file back. Each future store migration adds its own line here.

A release that keeps a member's history after a cancellation stores it while the store stays at version 2. An older
release still opens that store, but a read of any project that kept such history then fails, and the page shows
`Could not read tracked work` until you restore the backup. Other projects still read. Take the backup above
before upgrading.

A release that lets a tracked initiative take in projects already on the board moves the store to version 17,
and an older release refuses it. Take the backup above before upgrading, and restore it to roll back. What you
tracked or changed on the board after the backup is lost.

A release that keeps the hour between two ticket notices in the store moves it to version 18, and an older release
refuses it. Take the backup above before upgrading, and restore it to roll back. What you tracked or changed on the
board after the backup is lost.

A release that reads which checks a branch requires moves the store to version 19, and an older release refuses it.
Take the backup above before upgrading, and restore it to roll back. The check lists read since the backup, earlier
ones included, are lost: GitHub cannot give old lists again.

A release that lets a tracked project choose its post-merge workflow moves the store to version 20, and an older release refuses it. Take the backup above before upgrading, and restore it to roll back. Tracked work changes made after the backup are lost.

A release that adds hourly director work checks moves the store to version 21, and an older release refuses it; take the backup above before upgrading and restore it to roll back, losing tracked work changes made after the backup.

A release that adds storage for ticket moves after merge moves the store to version 22, and an older release refuses it. Take the backup above before upgrading and restore it to roll back. Tracked work changes made after the backup are lost. After rolling back and updating again, tickets merged in between stay in Done.

A release that shows a ticket's class changes adds them to each tracked project's stored members on its first
read of that project, with no store migration. An older release then fails every project's page and summary with
`Could not read tracked work` until you restore the backup taken before the upgrade.

A release that records state names on each tracked member's moves adds them on its first read of each project,
with no store migration. Once any tracked project has recorded moves, an older release fails every project's page
and summary with `Could not read tracked work` until you restore the backup taken before the upgrade.

A release that stores each tracked project's Linear project ID moves the store to version 5. An older release
refuses a version 5 store, so tracked work reads stay off until you restore the backup above. A restored store has
no project IDs; the next poll of each project fills them again.

A release that stores the orchestrator you name for a tracked project moves the store to version 7. An older release
refuses a version 7 store, so tracked work reads stay off until you restore the backup above. A restored store has
no named orchestrators; name them again.

A release that records who added a tracked project and who set its orchestrator moves the store to version 8. An older
release refuses a version 8 store, so tracked work reads stay off until you restore the backup above. Take that backup
before upgrading. The restore also reverts the operator asks (and the rulings, if the backup has them) to the
backup, so anything added since is gone. Run `cairn tracked-work restore <that folder> --if-unchanged` to
refuse the restore when the asks, the rulings or your tracked projects changed after the backup.

A release that stores a plan's `next` list adds it on its first read of that plan, with no store migration. An older
release then fails every project's page and summary with `Could not read tracked work` until you restore the backup
taken before the upgrade. The restore also reverts the operator asks (and the rulings, if the backup has them), and
`--if-unchanged` refuses it when something was added since.

A release that shows how long pull requests took to merge stores when each one was opened and merged, on its first reads
of them, with no store migration. An older release then fails every project's page and summary with `Could not read
tracked work` until you upgrade again, which loses nothing, or restore the backup taken before the upgrade.

A release that counts merges at a commit nobody reviewed also stores each merged pull request's last commit and its
recorded reviews, on its next reads, with no store migration. An older release then fails every project's page and
summary with `Could not read tracked work` until you upgrade again, which loses nothing, or restore the backup taken
before the upgrade.

A release that keeps why each of the board's next steps ended moves the store to version 16. An older release refuses a
version 16 store, so tracked work reads stay off until you restore the backup above. What the board recorded after that
backup is then gone.

A release that reads leading "Waits for:" and "Trigger:" lines from ticket descriptions stores them on each tracked member and outside ticket on its next reads, with no store migration. An older release then fails every project's page and summary with `Could not read tracked work` until you upgrade again, which loses nothing, or restore the backup taken before the upgrade.

A release that leaves an archived repository's pull requests out of open work marks each such open pull request on its next reads, with no store migration. An older release then fails every project's page and summary with `Could not read tracked work` until you upgrade again, which loses nothing, or restore the backup taken before the upgrade.

A release that shows “No review needed” stores the base branch (`baseBranch`) and the review decision (`noPanel`) on
tracked-work rows that releases parse strictly. An older release shows `Could not read tracked work` until you upgrade
again or restore the backup taken before the upgrade. Upgrading again keeps all stored data.

A release that shows lanes waiting for a merge batch stores `queueStep` on pull request status rows. An older release
refuses those rows and shows `Could not read tracked work` until you upgrade again or restore the backup taken before
the upgrade. Upgrading again keeps all stored data.

## Uninstall details

[Uninstall](day-two.md#uninstall) previews what it will remove before making changes.
Linux uninstall refuses before changing anything. Without a terminal, the preview exits 1
with `Uninstall requires --yes; no changes made.`

Cairn removes its services, config, setup answers, rollback copies, credentials, keys, logs,
locks, caches and other state. It keeps the review history, which lies in the cache folder, asks, rulings, tracked work and other agent records. It deletes the GitHub and Linear keys saved in Settings, on macOS from the Keychain too. On Windows, it disables and stops tasks before removing their launchers.
It removes the bootstrap's Node, tools and launcher after the running uninstall exits.

It removes the PATH entries it added, keeps agent CLI folders, and restores recorded global
Git credential helpers only if they haven't changed. It names protected files or edits it
can't check and leaves them alone.

On macOS, uninstall removes the `cairn-corpus` registration setup added to Claude Code, Codex or Gemini.
The Antigravity app reads the same file as `agy`, so it has these tools too while they are registered.
If the herdr binary is still the one Cairn signed, uninstall restores the original copy.
For older GitHub-backed corpus installs, uninstall also removes recorded sync and
snapshot jobs and their state. It removes a deploy key only if setup created
it and no checkout still uses it. It removes the GitHub host line that setup
added to SSH `known_hosts` and removes empty SSH files or folders only if
setup created them.

### What to remove yourself

The output names each item it leaves and tells you how to remove it:

- Git checkouts, worktrees, the corpus folder and agent logins stay.
- herdr's own folder and GitHub CLI's sign-in stay because other tools use them.
- Windows agent MCP registrations stay, with the `mcp remove` command to run. A registration
  that doesn't match the one setup added stays on any platform.
- On macOS, the `herdr local code signing` keychain identity, Screen Recording permission and
  any `herdr.pre-sign` copy whose ownership Cairn can't establish stay.
- Supplied tunnel credentials and custom folders stay after Cairn removes its own files.
- Windows folders whose access was restricted by install stay; uninstall can't restore their prior rules.
- On a Windows host with the update tool, its tasks `Cairn-deploy-runner` and `Cairn-deploy-resume` and its folder
  `%USERPROFILE%\.local\cairn-deploy-runner` stay. Uninstall doesn't name them. Without Cairn neither task changes
  anything: the first one starts only for an update, and the second one looks at each sign-in for an unfinished restore
  and ends. The folder holds the copies saved before updates, keys included. Remove each task with
  `Unregister-ScheduledTask -TaskName <name>`, then delete the folder.
- On older GitHub-backed corpus installs, a member's snapshot key stays if it belongs to another machine.
- The GitHub tokens and Linear keys themselves stay valid until you revoke them at GitHub and Linear.
  Cairn's webhook in Linear and its GitHub apps on GitHub stay too; delete them there.
- If macOS doesn't let uninstall erase a saved key, it prints the command that removes it, stops before
  removing Cairn's files and exits 1. Run uninstall again to finish.
- If you deleted Cairn's state folder by hand before uninstalling, the keys may still be in the macOS
  Keychain. These lines remove this install's entries and no others. macOS says that an item could not
  be found for each key you never saved.

  ```sh
  account=$(printf %s "${XDG_STATE_HOME:-$HOME/.local/state}/cairn" | shasum -a 256 | cut -d' ' -f1)
  for name in cairn-github-access cairn-linear-connections cairn-linear-webhooks \
    cairn-github-apps cairn-github-apps-probe \
    cairn-github-workflow-push cairn-github-workflow-push-probe; do
    security delete-internet-password -s "$name.invalid" -a "$account"
  done
  ```
- On Windows, a folder made by `cairn host-state save` and any copy of Cairn's state folder also hold
  these keys, and restoring one brings them back. Delete the copies you no longer need.
- Delete the Cloudflare tunnel, DNS records, and Access application in the Cloudflare dashboard.
  Uninstall names them in the preview and again after it finishes. The Zero Trust organization
  and One-time PIN login stay.

### Agent CLIs

Uninstall keeps your agent CLIs and their logins. For a CLI recorded as installed by setup,
it asks whether to remove it. Without a terminal, it keeps it and says so. To remove those
recorded CLIs without a question:

```text
cairn uninstall --yes --remove-agent-clis
```

It never removes a CLI that existed before setup or a login.

### When cleanup is incomplete

If uninstall can't inspect an agent config or login keychain, or a removal doesn't read back
as done, it continues with the other removals, then prints
`Cairn uninstall finished with problems; see the lines above.` and exits 1.

A changed or foreign service definition or a missing Windows launcher task
can stop uninstall earlier. On older GitHub-backed corpus installs, an
unexpected snapshot job can also stop it. If the old corpus records and
checkouts disagree, Cairn keeps the corpus deploy key. The install record
stays for a rerun. Fix what the output names and rerun uninstall.

On a member, a confirmed revoke prints `Registry revoked: <node>` and
`On the host: cairn revoke <node> --restart-sidecar`. Run that host command to check teardown.
If the host refuses or doesn't answer, local removal proceeds, exits 1 and prints
`On the host: cairn revoke <node>`. With a gateway key, it also warns that host cleanup is
unconfirmed. Follow [Revoke recovery](troubleshooting.md#revoke-recovery).
If it prints `Host does not recognize this credential`, uninstall finishes and exits 0; run `cairn revoke <node>` on the host if the host still lists the member.

A rerun with nothing left prints `Nothing to remove.` If only manual cleanup remains, it
prints `Nothing else to remove; remove the items above by hand.`

## Lane options and recovery

The [lane command](day-two.md#start-an-agent-on-another-machine) needs `--model <model>` and
`--effort <effort>`, unless a `--template` sets both or `--resume` continues a session. Without
them it prints `cairn: lane start needs --model and --effort (pass both, or a --template that sets both)`
and exits 2. It also accepts `--bypass`, which works only if the target machine allows it.
`--parent <name>` names an agent on the machine running the command. Without it, a command
inside herdr follows your parent chain to your orchestrator; outside herdr it has no parent.

Success prints these lines, then exits 0:

```text
started <name> on <node> in <pane> under <parent>
Cairn agent ID <id>
workspace trust: <outcome>
brief submitted
```

An unparented lane prints `standalone` in place of `under <parent>` and adds a `No parent orchestrator` line. `unreported` means the
reply has no trust outcome. For a Claude lane, check for a trust question unless the outcome
is `seeded` or `already-trusted`.

`started-not-delivered` means the agent started without its brief. `delivery-unconfirmed`
means Cairn couldn't confirm delivery. Both exit non-zero and say `do not retry`.
Check the named pane and answer any first-run question before sending the brief yourself.
If the spawn relay is unavailable, upgrade the host before its members; downgrade members
before the host when rolling back.

## Claude corpus registration on macOS

Run `cairn mcp install` to save the `cairn-corpus` user registration through mcp-mux.
It finds Claude Code in your login shell and requires version 2.1.330 or newer. An existing registration is renewed on an older version too.
Use `--claude-executable <absolute path>` to select another copy. Rerunning repairs interrupted
writes. An existing registration with no Cairn ownership record needs
`--adopt-claude-registration` to replace it; adoption can't restore its unknown definition.

`cairn install` registers these tools only with `--register-claude-corpus`.
`Registration saved` confirms it was saved. Check an active session separately;
project or local registrations can override user scope.
If registration fails after config is written, install exits 4 and says so.
Run `cairn mcp install` to try again. If install also prints `Notifications unconfirmed.`,
it exits 3 instead; rerun `cairn install` to retry notifications.

The `cairn` alias can coexist with `cairn-corpus`. Remove the alias only when you choose to,
with `claude mcp remove cairn --scope user`.
