# Day two

[Install overview](../onboarding.md)

## Check the fleet

On the host, run:

```text
cairn setup check
```

It starts each machine's agents and waits for their answers, then asks you to check the web app.
[Final check](final-check.md) covers what to look for. To run just the machine checks,
use `cairn setup check --machine-only`. To check one machine alone, use
`cairn setup check --machine <node ID>`. Every form starts the agents and waits for their
answers, and none of them says whether Cairn's services run.

For a quick browser check, open `https://<browser hostname>/healthz` in the browser you
signed in with. It should show `"status":"ok"` and `"accessVerification":"on"`.
Run `cairn --version` on the host to check its build. Then check that each machine is live in the fleet.
If a machine or agent is missing,
see [Fleet and service checks](troubleshooting.md#fleet-and-service-checks).

## Add a web address

On the computer where you set up Cairn for local use, run the following command.

```text
cairn setup connect
```

Follow the prompts for your [Cloudflare token and addresses](cloudflare.md).
Your local address works until setup switches the host to the web address. Once the switch
finishes, use the HTTPS address and follow the next command setup prints.
If setup stops partway, run `cairn setup connect` again.

If you set up the GitHub app that sends workflow changes, update its callback URL in
GitHub to `https://<browser hostname>/settings/github-apps/workflow-push/callback`.
To set `webhookHostname`, supply it in the Cloudflare answers with `--answers`. Use
`https://<webhook hostname>/linear` for Linear webhook deliveries. This hostname needs
its own route without a Cloudflare Access sign-in.

## Restart the connector

After herdr restarts, restart the connector on that same machine:

```text
cairn-connector restart
```

It should print `restart requested through the configured machine supervisor`.
Wait for the machine's row in the web app to come back before you start more work.
If your shell can't find `cairn-connector`, see
[Connector restart](troubleshooting.md#connector-restart).

herdr may restore panes without their agent names. If the machine looks empty, see
[Recover panes after a herdr restart](troubleshooting.md#recover-panes-after-a-herdr-restart).

## Upgrade

Download the new installer bundle and checksum, verify the bundle and unpack it as on the
[macOS](macos.md#get-the-bootstrap) or [Windows](windows.md#get-the-bootstrap) page.
Before you start, note what `cairn --version` shows, because [going back](reference.md#rollback) needs it.
Make sure no terminal or agent pane is sitting inside the old Cairn folder.
Run the bootstrap from the unpacked bundle folder:

```bash
sh install.sh
```

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

Upgrade the host first, then each member.
Setup offers your saved answers; confirm the
summary and let it finish updating the services. You don't need a separate install command.
On Windows, stay signed in as the installing user. After a herdr upgrade on macOS,
[sign herdr again](sign-herdr.md) if your agents need Screen Recording.

You can also update a macOS or Windows member from the page. Find its line at the bottom of the agent
list, or open **Settings** and choose it under **Fleet settings**. Click **Update**: the line reads
**Updating**, and **Open terminal** shows the installer. It uses the member's saved setup answers. If it
asks a question, answer it there. When the member reports the new build, the line says **Updated**.
If an agent program is missing, its name appears beside **Updated**. Click **Dismiss** to hide the notice.

To stop an update, close its terminal in the terminal list, then click **Stop update**. Do the same if
you stopped the installer with Ctrl-C.

If the update fails, the line shows why and the installer's output, and you can click **Update** again.
If the member is offline or can't open a terminal, click **Copy update command** and run the command in
a terminal on that member, on Windows in PowerShell. A Mac whose services are still the older system services shows the
command too, and it asks for the Mac password. The buttons appear only when Cairn itself is
behind. On Linux, update the member with the steps above. The same warning about the old Cairn folder applies.

When it's done, run `cairn setup check` on the host to test the agents; every form starts them
and waits for their answers, and none says whether Cairn's services run. If setup stops partway, run it again;
don't restart services by hand first. If it stops because herdr would restart, which ends its
panes, rerun with `--restart-herdr` once your agents can stop. [Upgrade recovery](troubleshooting.md#upgrade-recovery)
covers the errors you might see, and [Rollback](reference.md#rollback) covers going back a version.

If the host's upgrade ends with `No model gateway. To add one: cairn setup --add-gateway`, your
fleet uses each machine's own logins. To change that, see [Add a model gateway](#add-a-model-gateway).

## Uninstall

Preview on the machine you want to remove:

```text
cairn uninstall
```

The preview lists what Cairn would remove and leave. In a terminal it then asks
`Uninstall now? [y/N]`. Answer `y` to go ahead; anything else changes nothing.
To skip the question, run this as the user who installed Cairn:

```text
cairn uninstall --yes
```

A clean run prints `Cairn uninstall completed.` It removes Cairn's config, state and
saved rollback copies, so [back up](backup.md) what you want to keep first.
It leaves your corpus folder, Git checkouts, worktrees and agent logins.

It also keeps your review history, asks, rulings, tracked work and other agent records. The preview
lists them under `Kept:`, with the commands that delete them. Data behind a link is named without a
command, and the link stays.
Under `Deleted for good:` it lists your chat and answer images, the GitHub and Linear keys you saved
in Settings, the keys of Cairn's GitHub apps and the model gateways' sign-ins. On macOS, the keys
are also removed from the Keychain. Lines that start with `Could not check` name what is on neither list,
such as those sign-ins while Docker is stopped.

If you put your review history or fleet state file at a custom path inside one of Cairn's own folders,
uninstall leaves a small file, `kept-by-uninstall.json`, in the cache folder. It records those
paths, so a later uninstall keeps the data too.

Look for `Delete this yourself:` in the preview and after completion. These lines name what to
delete in Cloudflare. The output also names supplied credentials files, shared folders and OS
permissions. On Windows, it names the agent MCP registrations to remove.
[Uninstall details](reference.md#uninstall-details) covers shared tools, optional CLI removal and
incomplete cleanup.

On a member, uninstall asks the host to revoke it. Run the host command it prints to
check cleanup. If the host refuses or doesn't answer, uninstall still cleans up this machine
and exits 1 with the revoke command to run on the host yourself.
A reinstalled member needs a new node ID.
If it prints `Host does not recognize this credential`, uninstall finishes and exits 0; run `cairn revoke <node>` on the host if the host still lists the member.

## Revoke a member

On the host:

```text
cairn revoke <node>
```

You should see `Registry revoked`, `Live teardown confirmed` and either
`Balancer cleanup confirmed` or `Balancer cleanup not configured`.
The other members drop for a moment and reconnect. You can't revoke the host or gateway machine.

From the member, `cairn revoke` asks the host to revoke that member and prints the host
command to finish checking cleanup. Revocation doesn't uninstall the member's services.
If cleanup is unconfirmed, follow [Revoke recovery](troubleshooting.md#revoke-recovery).

## Answer Claude Code's folder trust prompt

Claude Code asks whether to trust a folder the first time an agent starts there, and
the agent waits until someone answers. Cairn tries to answer for folders inside your home
folder, unless you've changed which folders agents may use. Check the agent's pane if
it still asks, or if you started in the home folder itself or outside the allowed folders.

Open the agent in the web app. Typing in the pane takes control of the session.
**No, exit** starts selected, so Enter alone ends the agent. If you trust the folder,
press the Down arrow once, check that **Yes, I trust this folder** is selected, then press Enter.

## Start an agent on another machine

In the web app, open the spawn form, choose the target machine, agent kind and working
folder, then start the agent. Check its pane for any first-run questions.

From a terminal on a connected host or member, you can also run:

```text
cairn lane start my-lane --machine <node> --kind codex --cwd <target-directory> --model <model> --effort <effort> --brief <local-file>
```

The brief is on the machine running the command; the working folder is on the target.
Without `--model` and `--effort`, or a `--template` that sets both, the command stops and names them.
Use `--kind claude` for Claude Code; `muse` and `gemini` also work. `agy` is an alias for `gemini`. Success ends with `brief submitted`.
To start a lane for an approved ticket, see [Managed lanes](../features.md#managed-lanes). If lanes contribute to a GitHub repo, you can [protect its default branch](protect-default-branch.md).
[Lane options and recovery](reference.md#lane-options-and-recovery) covers parents,
models, bypass and delivery errors. If the command ends with `do not retry`, look at the pane it
names before you run it again.

## Add a model gateway

If you set up without a model gateway, add one from the host. If you installed with
`cairn install`, follow [these steps](#installed-with-cairn-install) instead. With `cairn setup`:

```text
cairn setup --add-gateway
```

Setup asks which model gateways you want, which machine runs them and the relay hostname. Your
other answers stay as they are. It also needs a new [Cloudflare token](cloudflare.md#the-token),
as the first setup did, to add the relay's DNS record. Confirm the summary and let setup finish:

- If the host runs the gateway, Docker must be running on it. Setup starts the gateways
  and ends with the address where you [add accounts](reference.md#gateway-sign-in). With
  Gemini, it then prints the command that adds its key. For Gemini alone, it prints only the command.
- If a member runs it, Docker must be running on that member. Setup prints the host's address
  and waits at `Finish setup on <member>.` On that member, run `cairn setup --join <address>`. It
  asks for no account and ends with the address where you [add accounts](reference.md#gateway-sign-in).
  With Gemini, it then prints the command that adds its key. For Gemini alone, it prints only the command.

The host's tunnel restarts to add the relay, so the web app and members drop for a moment. New
agents on the host can't start until the gateway has an account for their kind. After that, run
`cairn setup` on each other member. Until a member does, it refuses new Claude
and Codex agents. It refuses new Gemini agents too if the gateway serves Gemini; otherwise they use
its own sign-in. A member's setup summary still shows `Gateway machine: none`; the host decides its
route. Add the accounts before you run members: a member run earlier can stop,
or can switch to a gateway that isn't ready yet.

If setup stops partway, run `cairn setup` again. The only way back to each machine's own logins
is to uninstall and install again.

### Installed with `cairn install`

Until you finish, new agents can't start: on the host until the gateway has an account for their
kind, and on each other member until you run its install again. Agents of a kind you leave out stop
starting on every machine, except new Gemini agents, which use each machine's own sign-in. The only
way back to each machine's own logins is to uninstall and install again.

1. **On the host**, run this, naming every kind you use agents of in `<kinds>`, separated by commas,
   for example `claude,codex`. The relay hostname is a new one, not the browser's or the uplink's.

   ```text
   cairn install --role host --node-id <host node> --model-gateway-machine <gateway node> --relay-hostname <relay hostname> --model-gateway-kinds <kinds>
   ```

2. **Add the relay's DNS record** with the line the install prints as step 7a, and create no Access
   application on it:

   ```text
   cloudflared tunnel route dns <tunnel-id> <relay hostname>
   ```

3. **On the gateway's machine**, if it's a member, run
   `cairn install --role member --node-id <gateway node> --model-gateway`.
4. **Add an account** for each kind: see [Gateway sign-in](reference.md#gateway-sign-in).
5. **On every other member**, run `cairn install --role member --node-id <node ID>`.

## Include another agent kind in the gateway

Do this when your fleet has a model gateway that leaves out Claude, Codex or Gemini. Use the steps
for how you installed. If you installed with `cairn setup`, don't use the `cairn install` commands:
their gateway flags can stop your next upgrade.

1. **On the host.**
   - Installed with `cairn setup`: run `cairn setup`. Answer `n` at `Continue with host <node ID>?`
     and `y` at `Change the answers?`. At `Which model gateways (claude, codex, gemini or none)?`,
     add the new kind to the ones listed, and keep your other answers. When
     `Continue with host <node ID>?` comes again, answer `y`: just pressing Enter means no.
     Setup asks for the [Cloudflare token](cloudflare.md#the-token) again when you change the
     answers: paste the one you made before if you kept it, or make a new one.
   - Installed with `cairn install`: run this, naming every kind you want in `<kinds>`, the old ones
     too, separated by commas, for example `claude,codex`.

     ```text
     cairn install --role host --node-id <host node> --model-gateway-machine <gateway node> --relay-hostname <relay hostname> --model-gateway-kinds <kinds>
     ```

2. **On the gateway's machine.** Leave this out if the host runs the gateway.
   - Installed with `cairn setup`: the host's setup waits at `Finish setup on <member>.` On that
     member, run `cairn setup --join <host address>`, and answer `y` at
     `Continue with host <node ID>?`: just pressing Enter means no.
   - Installed with `cairn install`: the host doesn't wait and says nothing. On that member, run
     `cairn install --role member --node-id <gateway node> --model-gateway`.

3. **Add an account** for each new kind: see [Gateway sign-in](reference.md#gateway-sign-in). Agents
   of a kind can't work until it has one.

4. **On every other member**, until you do this, that member refuses agents of the new kind.
   - Installed with `cairn setup`: run `cairn setup`, and answer `y` at
     `Continue with host <node ID>?`: just pressing Enter means no.
   - Installed with `cairn install`: run `cairn install --role member --node-id <node ID>`.

## Add a member later

Run the member steps for [macOS](macos.md#member) or [Windows](windows.md#member),
using the host's uplink address. Approve its matching code in the web app, then run
`cairn setup check --machine <node ID>` on the host, with the new member's node ID.
