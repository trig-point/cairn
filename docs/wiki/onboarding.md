# Install Cairn

The installer supports Apple Silicon and Intel Macs and Windows x64 PCs. The bootstrap does not support Windows ARM64 or Linux.

One computer is enough to start. Use Cairn on that computer alone, with no domain and no Cloudflare account. A phone or a second computer needs a web address. Add member machines only if you want to run agents on them.

## Before you start

- [Git](https://git-scm.com/downloads) on every machine. On Mac, install Xcode Command Line Tools with `xcode-select --install`. On Windows, also [let Git use long paths](install/windows.md#get-the-bootstrap).
- Only for a web address (a phone or a second computer): a Cloudflare account and a domain you own. If the domain isn't on Cloudflare yet, setup opens Cloudflare's page for adding it. For a new Cloudflare account, turn on Zero Trust before running setup: in the Cloudflare dashboard, open Zero Trust, select your account, choose a team name and the Free plan, and finish onboarding. You also need the email address you'll sign in to the web app with. None of this is needed to use Cairn only on this computer.
- At least one of [Claude Code](https://code.claude.com/docs/en/setup), [Codex](https://developers.openai.com/codex/cli/) and [Gemini (`agy`)](https://antigravity.google/docs/cli) on each machine. On an Intel Mac host, choose Codex during setup. Claude Code MCP registration on a Mac host requires Apple Silicon. With Claude Code, setup needs version 2.1.330 or newer. Managed Codex launches require Codex 0.177.3 or newer. With local logins, sign in to each agent you use.
- [Docker Desktop](https://www.docker.com/products/docker-desktop/) on the machine running a model gateway. On Windows, you can also use [Docker Engine in WSL](install/windows.md#docker-for-a-model-gateway).
- No `AIDB_` environment variables set. Setup refuses to go on while one is.
- Ports 8420 and 8422 free on the host, and 8424 as well with a gateway.

Agents either use each machine's own logins or reach models through a gateway on one machine. You decide once for the whole fleet, and only with a web address: setup on this computer only uses each machine's own logins and asks no gateway question. With a gateway, only that machine needs Docker and an agent account, and it has to stay awake. [Model routes](install/reference.md#member-model-routes) has the details.

## Install in order

1. Install the host. From **Assets** on the [latest Cairn release](https://github.com/trig-point/cairn/releases/latest), download `cairn-bootstrap-<commit>.tar.gz` and `cairn-bootstrap-<commit>.tar.gz.sha256`, check the checksum, unpack the bundle and run `sh install.sh` on macOS or `powershell -ExecutionPolicy Bypass -File .\install.ps1` on Windows. The exact commands are on the [macOS](install/macos.md) and [Windows](install/windows.md) pages. A phone, a second computer, or a shared model gateway needs a web address. You can [add a web address later](install/day-two.md#add-a-web-address) with `cairn setup connect`. To switch a web host back to local use, uninstall and reinstall. Setup first asks `Where will you use Cairn?`. Press Enter to use Cairn only on this computer. Choose the web address only if you need one for the reasons above; that choice includes [Cloudflare](install/cloudflare.md). Either way, the host's run makes the [corpus](install/corpus.md).
2. To run agents on another machine, add a member: [macOS](install/macos.md#member) or [Windows](install/windows.md#member). Run the same script with `--join` and the host's uplink hostname, which the host prints at the end. Start once the host's run has finished, because each member checks that it can read the corpus through the host.
3. Run the [final check](install/final-check.md) on the host.

If a member runs the gateway, the host's run waits partway through at `Finish setup on <member>.` Set that member up then. If the host gives up waiting before setup finishes, rerun the installer from the unpacked bundle on the host with the same options.

## After `Setup complete.`

On this computer only, setup opens Cairn in your browser when it finishes. If your browser stays closed, setup prints `Run cairn open.`: run it to open Cairn. Later, run `cairn open` to open it again. With a web address, open the HTTPS address you entered at **Browser hostname?** on your phone or computer. Enter the email you gave at **Allowed sign-in email?**, then enter the one-time PIN Cloudflare Access sends you. With a gateway, open Settings and [add an account](install/reference.md#gateway-sign-in) first. Select a running agent or start one from the agent list.

## More

- [Install Cairn with an agent](../install-with-an-agent.md).

- [Setup questions](install/setup-questions.md): what each question means.
- [Reference](install/reference.md): [the parts of setup](install/reference.md#the-parts-of-setup), [gateway sign-in](install/reference.md#gateway-sign-in), flags and output.
- [Day two](install/day-two.md), [Troubleshooting](install/troubleshooting.md) and [Back up and restore](install/backup.md).
- [GitHub tokens for lane machines](install/lane-github-tokens.md).
- [Features](features.md): what you can do once the fleet is up.
