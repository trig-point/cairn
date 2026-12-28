# Install Cairn with an agent

This page is for the agent doing the install. The [install guide](wiki/onboarding.md) says what each stop looks like. This page covers what only an agent needs to know, including where you hand off to the person.

## Before you start

Agree with the person on the host's node ID, the domain and hostnames, the sign-in email, and whether the fleet uses each machine's own logins or a gateway. For a gateway, also agree on which machine runs it and which agent kinds it runs. Use a separate agent on each machine, and don't assume you can reach another machine.

Follow [Install in order](wiki/onboarding.md#install-in-order). Use only the guide and this repository as your source. Never ask for a token.

## The host

You have no terminal for setup's questions, so give it an answers file. Write the file first. Then have the person start the bootstrap from the guide's page for their machine ([macOS](wiki/install/macos.md#get-the-bootstrap) or [Windows](wiki/install/windows.md#get-the-bootstrap)) with the file added, because the bootstrap ends in interactive setup unless it gets one:

```text
sh install.sh --answers <file>
powershell -ExecutionPolicy Bypass -File .\install.ps1 --answers <file>
```

Use the installer bundle from the [latest Cairn release](https://github.com/trig-point/cairn/releases/latest): under **Assets**, the files `cairn-bootstrap-<commit>.tar.gz` and `cairn-bootstrap-<commit>.tar.gz.sha256`. Check its checksum, as the OS page shows. It needs no GitHub sign-in. Rerun the same installer command for each handoff until setup finishes. The bootstrap adds `cairn` to PATH for new terminals after a successful run.

The file is a private, regular file under 16 KB, readable only by the person's user. It holds JSON with `answers` and `confirmed`:

```text
{ "answers": { "version": 1, "role": "host", "nodeId": "...", "agents": ["claude", "codex"],
    "gatewayKinds": [], "destination": { "hostNodeId": "...", "uplinkUrl": "wss://<uplink hostname>/connector",
    "reviewResearchHost": "...", "modelGatewayMachine": null },
    "cloudflare": { "domain": "...", "browserHostname": "...", "uplinkHostname": "...",
    "allowedEmail": "..." } },
  "confirmed": false }
```

`agents` lists the agents to use on this machine: `"claude"`, `"codex"`, `"gemini"`, at least one. `reviewResearchHost` is the host's node ID unless the person says otherwise. This example is for own logins: `modelGatewayMachine` is null and `gatewayKinds` is empty. For a gateway, set `modelGatewayMachine` to the gateway machine's node ID, list the agent kinds the person wants in `gatewayKinds` (`"claude"`, `"codex"`, `"gemini"`), and add `"relayHostname"` to `cloudflare`. Setup refuses a relay hostname without a gateway. Nothing in the file is secret.

If setup reports `gateway-client-port-in-use`, use the process and port it prints to explain the conflict to the person. Pick a free local port for the affected agent. Add `"gatewayClientPorts": { "claude": 23456 }` inside `answers` and rerun the installer. Use `"codex"` or `"gemini"` for those agents. Setup saves the new port on this machine and uses it for new agent launches.

Run it once with `confirmed` false. Setup prints its summary and exits 3. Show the summary to the person, and set `confirmed` to true only after they say yes. Then rerun the installer with the same `--answers` file.

Setup checks each step before and after it acts, so you can run the same command again at any point. It exits:

- 0 when everything it was asked to do is done.
- 3 when a person has to do something. The last line names the step and what to do.
- 1 when a step failed. The last line names the step and why.
- 130 when it was cancelled.
- 5 when setup finished but some agents need a manual resume or another run. The output says which.

## The members

Start the members when [Install in order](wiki/onboarding.md#install-in-order) says to. The person runs each member's setup themselves, in their own terminal on that machine. Setup asks the person to approve the member in the host's browser by matching its comparison code. If the host has no browser access, have the person press Ctrl+C on the waiting member. Have the person rerun the same bootstrap command on the member with `--print-admit-line` added. Run the printed command on the host. If the host is still in setup, replace `cairn admit` with the staged command the host prints and keep the arguments from the member. Never capture or request the reusable credential. Ask only for the exit code and redacted output afterwards.

## Stop and hand off

On exit 3, ask the person to do the step in their own terminal or browser. Pick up again once they tell you it's done, then run the same command again.

- Accounts and access: the Cloudflare token and its pages, the Zero Trust plan, and the gateway's accounts. Setup doesn't stop for those: give the person its last line, which says where to add them in Settings. If a member runs the gateway, the host's setup exits 3 with `Finish setup on <member>.`; finish that member, then run the host's command again. Agent sign-ins are the person's too, though setup doesn't stop for them. Never type a password, passphrase, OAuth code or MFA response for them.
- The Cloudflare token: the person creates it and saves it in a private file, and you pass `--cloudflare-token-file <file>`. Never open that file.
- Operating system setup: dialogs, installer approvals, Docker Desktop and the OpenSSH client on Windows. An unexpected password, account or approval prompt is a handoff too.

Setup prints the join address once: at the end, or before waiting for a gateway member. Members pass it to `--join`; `cairn setup --print-join` prints the long join line, which works too. Neither holds a secret. Keep every other secret out of chat, shared files and reports. Don't open private keys, account stores or the Cairn config, which holds credentials. Don't move credentials between machines.

## Run and check

Use the macOS shell on a Mac and a local, normal PowerShell on Windows. In PowerShell, check `$LASTEXITCODE` after each native command.

For any failure or unexpected output, stop. Report the step, the exit code and the redacted error, and wait for the person to say it's fixed before you run the command again. Don't skip checks, make up commands, loosen permissions, or turn off TLS, SSH host key checks or Cloudflare Access. Don't uninstall, revoke, back up or upgrade during the install.

For each step, report the step, the command or the person's action, the exit code, and the non-secret result. Mark any check you didn't run as not run.

Once every member has joined, run `cairn setup check --machine-only` on the host yourself. With own logins, have the person sign in to their agents on every machine first. Then hand `cairn setup check` to the person, in their own terminal on the host, because its question is theirs to answer ([final check](wiki/install/final-check.md)). You're done only when it prints `check: confirmed`. To check one member added or reinstalled later, run `cairn setup check --machine <node ID>` on the host. List any checks that still need another machine, and don't call the install complete while any remain.

## Start a lane on another machine

After installation, use `cairn lane start` from the connected host or a member.
The brief stays on your machine; the working directory is on the target.
[Start an agent on another machine](wiki/install/day-two.md#start-an-agent-on-another-machine)
has the command, and [Lane options and recovery](wiki/install/reference.md#lane-options-and-recovery)
covers parents and delivery failures. If delivery is unconfirmed, check the named pane before
retrying. No credentials need to be copied between machines.
