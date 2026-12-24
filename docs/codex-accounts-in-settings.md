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

- "No accounts": press Add account.
- "Codex gateway not installed": rerun the host install with every kind in `--model-gateway-kinds`, as [the install reference](wiki/install/reference.md) describes.
- "No codex-lb login for Cairn": do [Set it up](#set-it-up).
- "Waiting for usage": usage has not been read yet.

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
