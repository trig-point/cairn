# Install on macOS

[Install overview](../onboarding.md)

The installer supports Apple Silicon and Intel Macs and Windows x64 PCs. The bootstrap does not support Windows ARM64 or Linux.

On an Intel Mac host, choose Codex during setup. Claude Code MCP registration on a Mac host requires Apple Silicon. With Claude Code, setup needs version 2.1.330 or newer. Managed Codex launches require Codex 0.177.3 or newer. A phone or a second computer needs a web address. Without one, use Cairn in a browser on this Mac only.

## Get the bootstrap

In Terminal, go to an empty folder. This command downloads the installer bundle for the [latest Cairn release][downloads] and its checksum. You don't need a GitHub account.

```bash
curl -fsSL https://api.github.com/repos/trig-point/cairn/releases/latest |
  grep -oE 'https://[^"]*/cairn-bootstrap-[0-9a-f]+\.tar\.gz(\.sha256)?"' | tr -d '"' | xargs -n 1 curl -fsSLO
```

To use a browser instead, open the release page and save `cairn-bootstrap-<commit>.tar.gz` and `cairn-bootstrap-<commit>.tar.gz.sha256` from **Assets** in the same folder. Safari may [unpack the bundle](troubleshooting.md#download-and-unpack-problems), which makes the check below fail.

Verify and unpack the bundle in the same folder, then run the script in the Host or Member section.
If checking or unpacking fails, see [Download and unpack problems](troubleshooting.md#download-and-unpack-problems).

```bash
bundle=$(ls -t cairn-bootstrap-*.tar.gz | head -n 1)
sum=$(ls "$bundle.sha256" "$bundle.sha256.txt" 2>/dev/null | head -n 1)
shasum -a 256 -c "${sum:-$bundle.sha256}" &&
  tar -xzf "$bundle" &&
  cd "${bundle%.tar.gz}"
```

[downloads]: https://github.com/trig-point/cairn/releases/latest

## Sign in to your agents

On every machine, install each agent you will choose in setup and sign in to it: run `claude auth login`, `codex login`, or `agy` and sign in there. Setup does not check this, and the [final check](final-check.md) fails if an agent is not signed in.

## Host

```bash
sh install.sh
```

The script first asks `Where will you use Cairn?`. Press Enter for `Only on this computer` to use Cairn in a browser on this Mac only, with no domain and no Cloudflare account. It then asks for `Node ID (permanent)?` and about local agents. Only with a web address does it ask about gateways. It saves those choices privately, then checks all prerequisites and, if anything is missing, prints one list with installation links and stops. Install everything listed and follow any PATH step its installer prints. Then open a new Terminal window in the bundle folder, check that each tool runs there (`claude --version`), and rerun the script. If `claude` is not found, add the `.local/bin` folder of your home folder to your PATH first; its installer does not. It asks `Use these answers? [Y/n]` to reuse the saved choices. It never opens an Apple installation dialog or installs these tools.

It downloads and verifies the archive, prints the Cairn commit it installed, and starts setup. With a web address only, setup opens a file in TextEdit for your [Cloudflare token](cloudflare.md#the-token). Paste the token and save the file. Setup then asks `Your domain on Cloudflare?` and the remaining [questions](setup-questions.md), including `Machine name?`. On this computer only, setup asks none of the Cloudflare questions. After you confirm the summary, setup installs herdr and, with a web address, cloudflared. Setup then runs these steps:

1. Docker, only if this Mac runs the gateway. Setup says `Start Docker with a running server`. Docker must already be installed before setup; if it is missing, setup lists it and exits. Start Docker Desktop and leave it running. Keep the Mac awake.
2. The host install. If this Mac runs the gateway, setup starts it here and asks for no account.
3. With a web address only, the tunnel. Setup says `Wait for the host tunnel to connect.` and goes on by itself. If this Mac runs the gateway, setup then waits up to three minutes for its key. If a member runs the gateway, setup says `Finish setup on <member>.`, and [Install in order](../onboarding.md#install-in-order) covers what to do. On this computer only, there is no tunnel step and no gateway.

Setup makes the [corpus](corpus.md) by itself just before the host install, and prints `Setup complete.` when it's done. If this Mac runs the gateway, the last line says where to [add accounts](reference.md#gateway-sign-in). If the host has no [GitHub token](lane-github-tokens.md) or no Linear key yet, setup's last lines say so and link to where you add it. macOS may then show an App Background Activity notice for software from "Node.js Foundation"; those are Cairn's services, so leave them allowed in Login Items & Extensions. Once every member has joined, run the [final check](final-check.md).

Setup doesn't sign herdr or ask for Screen Recording. If an agent you run takes screenshots, see [Screen Recording for herdr](sign-herdr.md).

With a web address, at the end setup prints the join address once: `On each member, run the install script with --join <uplink hostname>`, using the uplink hostname you chose for [Cloudflare](cloudflare.md). If the model gateway is on a member, setup prints this before waiting for that member. On this computer only, setup prints no join address, because this Mac has no members.

## After `Setup complete.`

On this computer only, setup opens Cairn in your browser. If your browser stays closed, setup prints `Run cairn open.`: run it to open Cairn. Run `cairn open` to open it again later. With a web address, open the HTTPS address you chose at **Browser hostname?** on your phone or computer. Enter the email you gave at **Allowed sign-in email?**, then enter the one-time PIN Cloudflare Access sends you. Select a running agent or start one on your Mac from the agent list.

Once the installer finishes successfully, open a new Terminal window to use `cairn`. If you need terminal approval while the host is still running setup, use the staged command the host prints.

## Member

Members join a host with a web address. A Mac used only on its own has no members. On the member Mac, from the unpacked bundle folder:

```bash
sh install.sh --join <uplink>
```

The member fetches the host's join details from that address over HTTPS. They hold no secret and grant no access; the browser approval below handles that. The long join line from `cairn setup --print-join` on the host still works in place of the address.

The bootstrap asks for your permanent node ID (`Node ID (permanent)?`) and agents, saves those choices privately, then checks prerequisites. Install anything it lists and rerun; it asks `Use these answers? [Y/n]` to reuse the saved choices. Setup shows the host it is joining and asks you to confirm, then stops for these:

1. Docker, if this Mac runs the gateway, the same as on the host.
2. Browser approval: Setup prints `Approve this machine at <origin>`, then `Code: <comparison code>`. Open that address, sign in, and approve the machine whose code matches the code on this Mac's screen. Setup waits up to ten minutes for you to approve, then carries on. No secret or code is copied between machines. If setup prints `Approve this machine in the host's Cairn web app.`, open the host's web address and match the code there.

If this Mac runs the gateway, setup starts it, asks for no account, and waits up to three minutes for its key. The last line says where to [add accounts](reference.md#gateway-sign-in).

Setup then reads the [corpus](corpus.md) once through the host to check that it can. Once every member is done, run the [final check](final-check.md) on the host.

If the approval wait expires, rerun the installer with the same options, then match the code and approve the new request. Setup keeps the existing machine credential.

For a host without browser access, press Ctrl+C on the member if setup is already waiting. Rerun `sh install.sh` with the same options and add `--print-admit-line`. Run the printed `cairn admit` command in a private terminal on the host. If the host is still in setup, replace `cairn admit` with the staged command printed on the host and keep the arguments from the member. The member continues after the host prints `admitted: <node ID>`. The command contains a reusable machine credential. Keep it out of messages and shared files.

`cairn install --role member` uses the same approval lines and wait. Supply `--browser-origin <origin>` for the host's HTTPS web address, or omit it for the generic host-page instruction. Add `--print-admit-line` only for the terminal fallback.

## What the bootstrap does

`install.sh` is the bootstrap. It puts Node in Cairn's folder, downloads the built Cairn runtime archive, checks its SHA-256 checksum before unpacking it, and starts `cairn setup`. You don't need a GitHub account or GitHub CLI, and you don't download the runtime archive yourself. Keep the other bundle files next to `install.sh` and run it from the unpacked folder.
