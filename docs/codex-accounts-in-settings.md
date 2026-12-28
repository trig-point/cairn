# Codex accounts in Settings

Settings, Providers, lists the accounts codex-lb holds, read directly from codex-lb. There you can add, rename and remove them, and sign one in again.

## What the installer makes

When Cairn installs a new codex-lb, it makes these logins itself. No password is shown. The files are in the `model-gateway` folder of Cairn's state folder, and the install prints the full path of the first one:

| File | What it holds |
| --- | --- |
| `codex-lb-operator.json` | The user `cairn-settings` with the Operator role, for Settings |
| `codex-lb-guest.json` | The guest password, for reading usage. Guest access is turned on. |
| `codex-lb-logins.json` | Both of these and the first user, `admin`, who may change everything |

Sign in to the codex-lb dashboard with the user name and password from `codex-lb-operator.json`. To manage users, use `admin` from `codex-lb-logins.json`.

If the install stops halfway, run it again: it finishes these logins with the same passwords. Keep `codex-lb-logins.json`, because the rerun needs it. If you change the `admin` password before the logins are finished, Cairn cannot finish them.

At each run the installer tries the Operator's password and names a file whose password still works. If it cannot check, it says to try the file. It never changes a password you have changed.

The install also writes the two settings that let Settings use these logins, `codex` in the `providerUsage` blocks of `connector` and `sidecar`, before it starts Cairn's services. If a member runs the gateway, its install writes the one in `connector`, and the host's install writes the one in `sidecar`. A new gateway needs no edits or restarts. Until the logins are finished, Settings says "no usable codex-lb login". Once the files exist, the list appears without a restart.

The install writes the settings only in the run that makes a machine the Codex gateway, and the one in `connector` only if codex-lb is new or has Cairn's logins. If you made codex-lb yourself on the host, the install writes neither. If you made it on a member, the host's install still writes the one in `sidecar`. Later runs never change them, so a setting you removed or turned off stays that way, until the gateway moves: that writes the settings again on the new machine. With `--check`, the host's install prints a line only when it would add them.

Cairn makes no logins in a codex-lb that already has a password, that Cairn did not create, or that runs an image you named. Setup counts such a gateway as ready, but Settings can't show its Codex accounts until you set the logins up by hand, as described below.

Uninstalling Cairn deletes the three files together with codex-lb's Docker volume. If the volume stays, for example because Docker is stopped, uninstall keeps `codex-lb-logins.json` and names it: without it nobody can sign in to that codex-lb again. A later install uses the same file. Once the volume is gone, the next uninstall deletes the file.

## Who can read the login files

Only your user can open the files. Every program that runs as your user on the gateway machine can read them, agents included, and so can an administrator of that machine.

Anyone who can read `codex-lb-logins.json` controls codex-lb completely. Anyone who can read the Operator's file can sign in to codex-lb as that user. With the Operator role they can:

- add, rename and remove accounts
- create a proxy API key
- change gateway settings

## Set it up

A new gateway whose install made the logins is already set up, on the host or on a member. Do these steps if:

- codex-lb was set up by hand
- the gateway was installed before the installer wrote these settings
- Settings shows no Codex accounts although the installer made `codex-lb-operator.json`

Work on the gateway machine. If the installer made `codex-lb-operator.json`, start at step 3 with that file and `codex-lb-guest.json`.

1. In the codex-lb dashboard, create a user with the Operator role. Choose a user name that no account in codex-lb uses as its name.
2. Save that user in a file only you can read. The whole file is one line of plain ASCII with no space anywhere in it, at most 1,024 characters:

   ```json
   {"username":"<name>","password":"<password>"}
   ```

   For usage, turn on guest access in the dashboard with a password, and save that password in a second file by the same rules, as `{"password":"<password>"}`.

3. In the Cairn config, set `connector.providerUsage.codex`. `port` is codex-lb's port, `guestPasswordPath` is the full path of the guest password file, and `adminLoginPath` is the full path of the user's file:

   ```json
   {"port":2455,"guestPasswordPath":"<path>","adminLoginPath":"<path>"}
   ```

4. In the Cairn config on the host, set `codex` in the `providerUsage` block of `sidecar` to `{"mode":"managed"}`.
5. Restart the Cairn connector on the gateway machine and the sidecar on the host. Restarting the connector cuts running turns.

Then open Settings, Providers, signed in through Cloudflare Access.

## What you see

The Codex row lists each account with its state and usage. When the live list cannot be read, the row says why and shows what the Usage page shows.

With no account to show, a row can also read:

- "No accounts": press Add account. The button is missing without a codex-lb login for Cairn, or unless you are signed in as the operator, and while the row says "Live list unavailable".
- "Agents use their machine's own sign-in": your fleet has no model gateway, and nothing is wrong. To share accounts, see [below](#set-up-shared-accounts).
- "Gateway doesn't include Codex": your fleet has a model gateway without Codex, so Codex agents don't start on any machine. See [Include Codex in the gateway](#include-codex-in-the-gateway).
- "No codex-lb login for Cairn": do [Set it up](#set-it-up).
- "Waiting for usage": usage has not been read yet.

<a id="codex-gateway-not-installed"></a>

## Set up shared accounts

Run these on the host unless the step names another machine. If you installed with `cairn setup`, use the `cairn setup` steps: the `cairn install` gateway flags can stop your next upgrade.

**The fleet has no model gateway.** See [Add a model gateway](wiki/install/day-two.md#add-a-model-gateway).

- Installed with `cairn setup`: run `cairn setup --add-gateway`. Name every agent kind you use: a kind you leave out stops starting on every machine.
- Installed with `cairn install`: run the command in [Include Codex in the gateway](#include-codex-in-the-gateway), naming every kind you use.

**The gateway is a member that hasn't been rerun.** On that member, run `cairn setup --join <host address>` if you installed with `cairn setup`, else `cairn install --role member --node-id <gateway node> --model-gateway`.

## Include Codex in the gateway

Until you do, Codex agents don't start on any machine. Run these on the host.

- Installed with `cairn setup`: run `cairn setup`. Answer `n` at `Continue with host <node ID>?` and `y` at `Change the answers?`. At `Which model gateways (claude, codex, gemini or none)?`, add `codex` to the ones listed and keep your other answers.
- Installed with `cairn install`: run the command below.

```text
cairn install --role host --node-id <host node> --model-gateway-machine <gateway node> --relay-hostname <relay hostname> --model-gateway-kinds <kinds>
```

List every kind you want in `<kinds>`, separated by commas, for example `claude,codex`.

If a member runs the gateway and setup waits at `Finish setup on <member>.`, run `cairn setup --join <host address>` on that member. Then add a Codex account, and after that run `cairn setup` on each other member.

## Rename or remove an account

Use Rename or Remove on the account's row. Remove asks first.

A name is not allowed when it looks like an email address or an account ID, or holds the login's user name or password.

The line above the list says what happened. "Not confirmed" means the list did not show the change: check it before you try again.

## Add an account, or sign one in again

Press Add account below the list, or Sign in again on a row. The second shows only on an account that needs a sign-in. Open the link, enter the code and sign in to ChatGPT with the account you mean. The page says when it ends.

- Adding an account that is already listed refreshes it, and the line reads "Not confirmed".
- To add an account from a terminal instead, run `cairn model-gateway login` on the gateway machine and follow [its Codex steps](wiki/install/reference.md#gateway-sign-in). They need a browser on that machine.
- Sign in again with another account says "Wrong account" and changes nothing.
- A new code replaces the older one. There is no cancel: after you close the panel, the code still works until it expires.

## Start an agent on a paid key

- On the start page, choose Codex and then "Paid key: <name>" under account. "Subscriptions" is the default, and drafts and templates don't keep the choice. A new start needs a model. Only a signed-in operator can start on a paid key.
- A resume of a listed conversation shows its saved key and can't change it.
- Codex's memories don't work on a paid agent.
- To change a paid agent to a conversation of another key, resume it in Cairn Web, not with `/resume` inside the pane.
- A conversation made with `/new` or `/fork` and closed before its first turn ended can be listed without its key, and can't be resumed from the list. Start an agent on its key in the same folder, and pick it with `/resume` inside that pane.
- After `/new`, `/clear` or `/fork`, the agent shows its paid key again from the first turn.

## Before you go back to an older release

Remove `connector.providerUsage.codex.adminLoginPath` from the Cairn config on the gateway machine, then install the older release.
