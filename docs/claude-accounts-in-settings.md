# Claude accounts in Settings

Settings, Providers, lists the accounts TeamClaude holds on the gateway machine. You need no setup: open Settings, Providers, signed in through Cloudflare Access.

## What you see

The Claude row lists each account with its state and usage. The list is view only.

- An account whose name is an email address or an account ID reads "Unnamed account" with a short code.
- Two accounts with the same name read state unknown. Give them different names in TeamClaude.

When the live list cannot be read, the row says why and shows what the Usage page shows. "Gateway machine needs an update" means the gateway runs an earlier TeamClaude. Run `cairn model-gateway update` on that machine.
