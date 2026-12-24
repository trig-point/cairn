# Codex accounts in Settings

Settings, Providers, lists the accounts codex-lb holds, read directly from codex-lb.

## Before you add the login file

Anyone who can read the file can sign in to codex-lb as that user. With the Operator role they can:

- add, rename and remove accounts
- create a proxy API key
- change gateway settings

Every program that runs as your user on the gateway machine can read it, agents included.

## Set it up

Do this on the gateway machine. Codex usage must already be configured there (`connector.providerUsage.codex`).

1. In the codex-lb dashboard, create a user with the Operator role.
2. Save that user in a file only you can read. It is one line, and neither value may contain spaces:

   ```json
   {"username":"<name>","password":"<password>"}
   ```

3. In the Cairn config, set `connector.providerUsage.codex.adminLoginPath` to the full path of the file.
4. Restart the Cairn connector. This cuts running turns.

Then open Settings, Providers, signed in through Cloudflare Access.

## What you see

The Codex row lists each account with its state and usage. When the live list cannot be read, the row says why and shows what the Usage page shows.
