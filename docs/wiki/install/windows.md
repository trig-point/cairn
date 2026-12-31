# Install on Windows

[Install overview](../onboarding.md)

The installer supports Windows x64. Windows ARM64 is unsupported. Stay signed in as the Windows user who ran setup so Cairn's tasks can run in that session.

## Docker for a model gateway

Install [Docker Desktop](https://www.docker.com/products/docker-desktop/) and leave it running on the machine that will run the model gateway. You can also use Docker Engine in WSL.

Use these steps on a PC without Docker Desktop.

1. In your Windows desktop session, open PowerShell as administrator and run `wsl --install -d Ubuntu`.
2. Restart Windows if you just installed WSL or Windows prompts you to restart.
3. Open Ubuntu, create your Linux username and password, and make Ubuntu the default WSL distribution. If Ubuntu is not there after the restart, run the command from step 1 again. If another distribution is the default, run `wsl --set-default Ubuntu` in PowerShell.
4. In Ubuntu, [set up Docker's apt repository](https://docs.docker.com/engine/install/ubuntu/#install-using-the-apt-repository). On that page, only set up the repository, then come back here. Then install Docker Engine and enable its service:

   ```bash
   sudo apt install docker-ce docker-ce-cli
   sudo systemctl enable --now docker.service
   ```

5. In Ubuntu, run `sudo usermod -aG docker "$USER"`. Setup uses Docker as your Linux user without sudo. If this machine already runs a gateway, run `cairn model-gateway stop` in PowerShell, and go on only when it says `You can stop WSL now.` Then run `wsl --terminate Ubuntu` in PowerShell to pick up the group change.
6. In PowerShell, run `wsl.exe --exec docker run --rm hello-world`. Once it prints `Hello from Docker!`, you can run Cairn setup.

## Get the bootstrap

Once [Git](../onboarding.md#before-you-start) is installed, let it use long paths. Setup stops without this:

```powershell
git config --global core.longpaths true
```

Open the [latest Cairn release][downloads]. Under **Assets**, take these two files and save them in the same folder:

- `cairn-bootstrap-<commit>.tar.gz`
- `cairn-bootstrap-<commit>.tar.gz.sha256`

`<commit>` is a long string of letters and numbers, the same in both names. You don't need the other files.

Open a non-elevated PowerShell window in that folder, verify and unpack the bundle with the block below, then follow the Host or Member section.
If checking or unpacking fails, see [Download and unpack problems](troubleshooting.md#download-and-unpack-problems).

```powershell
& {
  $ErrorActionPreference = 'Stop'
  $bundle = (Get-ChildItem -Filter 'cairn-bootstrap-*.tar.gz' | Sort-Object LastWriteTime | Select-Object -Last 1).Name
  if (-not $bundle) { throw 'No installer bundle here. Open PowerShell in the folder that holds both files.' }
  $sum = "$bundle.sha256", "$bundle.sha256.txt" | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
  if (-not $sum) { throw "Missing checksum file $bundle.sha256" }
  $expected = (Get-Content -LiteralPath $sum -Raw).Split(' ')[0]
  if ((Get-FileHash -LiteralPath $bundle -Algorithm SHA256).Hash -ne $expected) { throw 'Installer checksum failed.' }
  tar -xzf $bundle
  if ($LASTEXITCODE -ne 0) { throw 'Installer extraction failed.' }
  Set-Location ($bundle -replace '\.tar\.gz$','')
}
```

[downloads]: https://github.com/trig-point/cairn/releases/latest

## Sign in to your agents

On every machine, install each agent you will choose in setup and sign in to it: run `claude auth login`, `codex login`, or `agy` and sign in there. Setup does not check this, and the [final check](final-check.md) fails if an agent is not signed in.

## Host

Double-click `install.cmd` in the unpacked folder. Or, in the PowerShell window open in that folder, run:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

The script first asks `Where will you use Cairn?`. Press Enter for `Only on this computer` to use Cairn in a browser on this PC only, with no domain and no Cloudflare account. It then asks for `Node ID (permanent)?` and about local agents. Only with a web address does it ask about gateways. It saves those choices privately, then checks all prerequisites and, if anything is missing, prints one list with installation links and stops. Install everything listed and follow any PATH step its installer prints. Then open a new PowerShell window in the bundle folder, check that each tool runs there (`claude --version`), and rerun the script. If `claude` is not found, add `%USERPROFILE%\.local\bin` to your user PATH first; its installer does not. It asks `Use these answers? [Y/n]` to reuse the saved choices. The winget commands in that list are suggestions.

After downloading and verifying the archive, it prints the Cairn commit it installed and starts setup. With a web address only, paste your [Cloudflare token](cloudflare.md#the-token) into the setup window and select **Continue**. Setup then asks `Your domain on Cloudflare?` and the remaining [questions](setup-questions.md), including `Machine name?`. On this computer only, setup asks none of the Cloudflare questions. After you confirm the summary, setup installs herdr and, with a web address, cloudflared. Setup then runs these steps:

1. The Windows OpenSSH Client. If it's missing, setup says `Install Windows OpenSSH Client`. Add it from Optional features in Settings, and setup goes on once it sees it.
2. Docker, only if this machine runs the gateway. Set up [Docker for a model gateway](#docker-for-a-model-gateway) before running setup. If Docker runs inside WSL, setup adds the WSL task it needs.
3. The host install. If this machine runs the gateway, setup starts it here and asks for no account.
4. With a web address only, the tunnel. Setup says `Wait for the host tunnel to connect.` and goes on by itself. If Windows Firewall asks about cloudflared, choose Cancel: the tunnel only connects out. If this machine runs the gateway, setup then waits up to three minutes for its key. If a member runs the gateway, setup says `Finish setup on <member>.`, and [Install in order](../onboarding.md#install-in-order) covers what to do. On this computer only, there is no tunnel step and no gateway.

Setup makes the [corpus](corpus.md) by itself just before the host install, and prints `Setup complete.` when it's done. If this machine runs the gateway, setup then says where to [add accounts](reference.md#gateway-sign-in). If the host has no [GitHub token](lane-github-tokens.md) or no Linear key yet, setup's last lines say so and link to where you add it. The installer can print more lines after that. Once every member has joined, run the [final check](final-check.md).

With a web address, at the end setup prints the join address once: `On each member, run the install script with --join <uplink hostname>`, using the uplink hostname you chose for [Cloudflare](cloudflare.md). If the model gateway is on a member, setup prints this before waiting for that member. On this computer only, setup prints no join address, because this PC has no members. Once the installer finishes successfully, open a new PowerShell window to use `cairn`. On this computer only, that window can also run `cairn open` to open Cairn in your browser.

## Member

Members join a host with a web address. A PC used only on its own has no members.
Without `--join`, setup asks `Where will you use Cairn?` first. Choose `2. With a web address` there, before `Host or member?`.
On the member, double-click `install.cmd` in the unpacked bundle folder, answer `member`, and give it the uplink when it asks. Or pass the uplink in a PowerShell window in that folder:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 --join <uplink>
```

The member fetches the host's join details from that address over HTTPS. They hold no secret and grant no access; the browser approval below handles that. The long join line from `cairn setup --print-join` on the host still works in place of the address.

The bootstrap asks for your permanent node ID (`Node ID (permanent)?`) and which agents run here, saves those choices privately, then checks prerequisites. Install anything it lists and rerun; it asks `Use these answers? [Y/n]` to reuse the saved choices. Setup shows the host it's joining and asks you to confirm, then stops for these:

1. The Windows OpenSSH Client, the same as on the host.
2. Docker, if this machine runs the gateway, the same as on the host.
3. Browser approval: Setup prints `Approve this machine at <origin>`, then `Code: <comparison code>`. Open that address, sign in, and approve the machine whose code matches the one on this screen. Setup waits up to ten minutes for you to approve, then carries on. No secret or code is copied between machines. If setup prints `Approve this machine in the host's Cairn web app.`, open the host's web address and match the code there.

If this machine runs the gateway, setup starts it, asks for no account, and waits up to three minutes for its key. At the end it says where to [add accounts](reference.md#gateway-sign-in).

Setup then reads the [corpus](corpus.md) once through the host to check that it can. Once every member is done, run the [final check](final-check.md) on the host.

If the approval wait expires, rerun the installer with the same options, then match the code and approve the new request. Setup keeps the existing machine credential.

For a host without browser access, press Ctrl+C on the member if setup is already waiting. Rerun the PowerShell command from the Member section with `--print-admit-line` added. Run the printed `cairn admit` command in a private terminal on the host. If the host is still in setup, replace `cairn admit` with the staged command printed on the host and keep the arguments from the member. The member continues after the host prints `admitted: <node ID>`. The command contains a reusable machine credential. Keep it out of messages and shared files.

`cairn install --role member` uses the same approval lines and wait. Supply `--browser-origin <origin>` for the host's HTTPS web address, or omit it for the generic host-page instruction. Add `--print-admit-line` only for the terminal fallback.

## Herdr commands from a new window

The install sets `HERDR_SOCKET_PATH` in your user environment variables, so a Herdr command such as `herdr agent list` reaches Cairn's Herdr from a new PowerShell window, a new SSH session or a scheduled task. It is set only for the user who ran the install. It also sets `HERDR_CONFIG_PATH` to the file Cairn's Herdr reads, `%USERPROFILE%\.config\herdr\config.toml`, so a `herdr config` command edits that file; everything below applies to both variables.

Windows that were already open keep their old environment. A new window usually has the variable. If it doesn't, restart Windows Explorer from Task Manager. Signing out also works, but it stops the Herdr running on your desktop.

If `HERDR_SOCKET_PATH` already held a value Cairn did not set, the install leaves it and prints `HERDR_SOCKET_PATH kept: Cairn did not set it`. Uninstall removes the variable only if it still holds the value Cairn set. If you go back to an older Cairn release, the variable stays; it does no harm, and you can remove it in Environment Variables.

## What the bootstrap does

`install.ps1` is the bootstrap. It puts Node in Cairn's folder, downloads the built Cairn runtime archive, checks its SHA-256 checksum before unpacking it, and starts `cairn setup`. You don't need a GitHub account or GitHub CLI, and you don't download the runtime archive yourself. Cairn's installed copy goes under `%LOCALAPPDATA%\Cairn\tools\releases`. Keep the other bundle files next to `install.ps1`. `install.ps1` refuses an elevated window and tells you to open a normal one. `install.cmd` runs `install.ps1` with the execution-policy bypass and keeps the window open after it finishes.

Cairn's search components need the Microsoft Visual C++ runtime, which a fresh Windows install may not have. If the bootstrap lists `Microsoft Visual C++ Runtime: missing`, download `vc_redist.x64.exe` from the link it prints and run it as administrator. Then run the bootstrap again.
