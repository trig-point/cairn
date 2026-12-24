# Codex accounts in Settings

Settings, Providers, lists the accounts codex-lb holds, read directly from codex-lb. There you can add, rename and remove them, and sign one in again.

## Before you add the login file

Anyone who can read the file can sign in to codex-lb as that user. With the Operator role they can:

- add, rename and remove accounts
- create a proxy API key
- change gateway settings

Every program that runs as your user on the gateway machine can read it, agents included.

## Set it up

Do this on the gateway machine. Codex usage must already be configured there (`connector.providerUsage.codex`).

1. In the codex-lb dashboard, create a user with the Operator role. Choose a user name that no account in codex-lb uses as its name.
2. Save that user in a file only you can read. The whole file is one line of plain ASCII with no space anywhere in it, at most 1,024 characters:

   ```json
   {"username":"<name>","password":"<password>"}
   ```

3. In the Cairn config, set `connector.providerUsage.codex.adminLoginPath` to the full path of the file.
4. Restart the Cairn connector. This cuts running turns.

Then open Settings, Providers, signed in through Cloudflare Access.

## What you see

The Codex row lists each account with its state and usage. When the live list cannot be read, the row says why and shows what the Usage page shows.

With no account to show, a row can also read:

- "No accounts": press Add account. The button is missing without a codex-lb login for Cairn, or unless you are signed in as the operator, and while the row says "Live list unavailable".
- "Codex gateway not installed": see [below](#codex-gateway-not-installed).
- "No codex-lb login for Cairn": do [Set it up](#set-it-up).
- "Waiting for usage": usage has not been read yet.

## "Codex gateway not installed"

Run these on the host unless the step names another machine. If you installed with `cairn setup`, use the `cairn setup` steps: the `cairn install` gateway flags can stop your next upgrade.

**The fleet has no model gateway.** See [Add a model gateway](wiki/install/day-two.md#add-a-model-gateway).

- Installed with `cairn setup`: run `cairn setup --add-gateway`.
- Installed with `cairn install`: run the command below.

**The gateway doesn't run Codex.** See [Member model routes](wiki/install/reference.md#member-model-routes) for what to rerun afterwards.

- Installed with `cairn setup`: run `cairn setup`. Answer no to "Continue with host <node>?", yes to "Change the answers?", then yes to "Gateway for Codex?".
- Installed with `cairn install`: run the command below.

```text
cairn install --role host --node-id <host node> --model-gateway-machine <gateway node> --relay-hostname <relay hostname> --model-gateway-kinds <kinds>
```

List every kind you want in `<kinds>`, separated by commas, for example `claude,codex`.

**The gateway is a member that hasn't been rerun.** On that member, run `cairn setup --join <host address>` if you installed with `cairn setup`, else `cairn install --role member --node-id <gateway node> --model-gateway`.

## Rename or remove an account

Use Rename or Remove on the account's row. Remove asks first.

A name is not allowed when it looks like an email address or an account ID, or holds the login's user name or password.

The line above the list says what happened. "Not confirmed" means the list did not show the change: check it before you try again.

## Add an account, or sign one in again

Press Add account below the list, or Sign in again on a row. The second shows only on an account that needs a sign-in. Open the link, enter the code and sign in to ChatGPT with the account you mean. The page says when it ends.

- Adding an account that is already listed refreshes it, and the line reads "Not confirmed".
- Sign in again with another account says "Wrong account" and changes nothing.
- A new code replaces the older one. There is no cancel: after you close the panel, the code still works until it expires.

## Before you go back to an older release

Remove `connector.providerUsage.codex.adminLoginPath` from the Cairn config on the gateway machine, then install the older release.
