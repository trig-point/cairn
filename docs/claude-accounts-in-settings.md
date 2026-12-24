# Claude accounts in Settings

Settings, Providers, lists the accounts TeamClaude holds on the gateway machine. You need no setup: open Settings, Providers, signed in through Cloudflare Access.

## Before the first account

While the gateway lists no Claude account, Cairn does not start or resume a Claude agent that would use the gateway, and does not switch its permissions. It says "No Claude account on the gateway. Add one in Settings." Codex is separate: with no Codex account, and only when Cairn reads Codex usage from the gateway, it does not start or resume a Codex agent, and says the same for Codex. Fleet Health reads **No accounts** on that provider's gateway rows.

A missing or old reading of the account list stops nothing.

Add an account, then start the agent again. An agent you start by hand in a terminal still gets the gateway's own 429 error.

## What you see

The Claude row lists each account with its state and usage.

- An account whose name is an email address or an account ID reads "Unnamed account" with a short code.
- Two accounts with the same name read state unknown. Give them different names in TeamClaude.

## Add an account, or sign one in again

Press Add account below the list and then Show link, or press Sign in again on a row. The second appears only on an account that needs a sign-in. Open Anthropic's sign-in, sign in with the account you mean, copy the code it shows, paste it into Code and press Send code.

- Adding an account that is already listed refreshes it, and the line reads "Signed in".
- Sign in again with another account says "Wrong account" and changes nothing. Open the new link.
- "Not confirmed" means the list did not show the change: check it before you try again.
- A link lasts five minutes. A code sent after that reads "Code expired": start again.

## Rename or remove one

- Press Rename on a row, type the new name and press Save. A rename that reads "Refused" means the name is taken, another account holds the old name, or TeamClaude has no account ID for this one. "Name not allowed" means the new name would show an email address, an ID or a key.
- Press Remove, then Confirm removal. There is no undo: add the account again.
- "Not confirmed" means the list did not show the change: check it before you try again.

## The list

When the live list cannot be read, the row says why and shows what the Usage page shows. "Gateway machine needs an update" means the gateway runs an earlier TeamClaude. Run `cairn model-gateway update` on that machine.
