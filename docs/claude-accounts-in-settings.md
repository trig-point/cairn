# Claude accounts in Settings

Settings, Providers, lists the accounts TeamClaude holds on the gateway machine. You need no setup: open Settings, Providers, signed in through Cloudflare Access.

## Before the first account

While the gateway lists no Claude account, Cairn does not start or resume a Claude agent that would use the gateway, and does not switch its permissions. It says "No Claude account on the gateway. Add one in Settings." Codex is separate: with no Codex account, and only when Cairn reads Codex usage from the gateway, it does not start or resume a Codex agent, and says the same for Codex. Fleet Health reads **No accounts** on that provider's gateway rows.

A missing or old reading of the account list stops nothing.

Add an account, then start the agent again. An agent you start by hand in a terminal still gets the gateway's own 429 error.

## What you see

The Claude row lists each account with its state and usage.

With no account to show, the row can also read:

- "No accounts": press Add account. The button is missing unless you are signed in as the operator, and while the row says "Live list unavailable".
- "Agents use their machine's own sign-in": your fleet has no model gateway, and nothing is wrong. To share accounts, see [below](#set-up-shared-accounts).
- "Gateway doesn't include Claude": your fleet has a model gateway without Claude, so Claude Code agents don't start on any machine. See [Include Claude in the gateway](#include-claude-in-the-gateway).
- "Waiting for usage": usage has not been read yet.

Some names and states in the list need a word:

- An account whose name is an email address or an account ID reads "Unnamed account" with a short code.
- Two accounts with the same name read state unknown. Give them different names in TeamClaude.

<a id="claude-gateway-not-installed"></a>

## Set up shared accounts

Run these on the host unless the step names another machine. If you installed with `cairn setup`, use the `cairn setup` steps: the `cairn install` gateway flags can stop your next upgrade.

**The fleet has no model gateway.** See [Add a model gateway](wiki/install/day-two.md#add-a-model-gateway).

- Installed with `cairn setup`: run `cairn setup --add-gateway`. Name every agent kind you use: a kind you leave out stops starting on every machine.
- Installed with `cairn install`: run the command in [Include Claude in the gateway](#include-claude-in-the-gateway), naming every kind you use.

**The gateway is a member that hasn't been rerun.** On that member, run `cairn setup --join <host address>` if you installed with `cairn setup`, else `cairn install --role member --node-id <gateway node> --model-gateway`.

## Include Claude in the gateway

Until you do, Claude Code agents don't start on any machine. Run these on the host.

- Installed with `cairn setup`: run `cairn setup`. Answer `n` at `Continue with host <node ID>?` and `y` at `Change the answers?`. At `Which model gateways (claude, codex, gemini or none)?`, add `claude` to the ones listed and keep your other answers.
- Installed with `cairn install`: run the command below.

```text
cairn install --role host --node-id <host node> --model-gateway-machine <gateway node> --relay-hostname <relay hostname> --model-gateway-kinds <kinds>
```

List every kind you want in `<kinds>`, separated by commas, for example `claude,codex`.

If a member runs the gateway and setup waits at `Finish setup on <member>.`, run `cairn setup --join <host address>` on that member. Then add a Claude account, and after that run `cairn setup` on each other member.

## Add an account, or sign one in again

Press Add account below the list and then Show link, or press Sign in again on a row. The second appears only on an account that needs a sign-in. Open Anthropic's sign-in, sign in with the account you mean, copy the code it shows, paste it into Code and press Send code.

- Adding an account that is already listed refreshes it, and the line reads "Signed in".
- Sign in again with another account says "Wrong account" and changes nothing. Open the new link.
- "Not confirmed" means the list did not show the change: check it before you try again.
- A link lasts five minutes. A code sent after that reads "Code expired": start again.

## Rename or remove one

- Press Rename on a row, type the new name and press Save. "Name not allowed" means the new name would show an email address, an ID or a key.
- Press Remove, then Confirm removal. There is no undo: add the account again.
- "Refused" on a rename or a removal means one of these: another account has the same name or ID, or the name starts or ends with a space; the new name is taken, also in other capitals; TeamClaude has no account ID for this one; the running gateway does not know the account by this name yet; or TeamClaude refused Cairn's key.
- "Add another account first" means this is the only account the gateway has, and it cannot be removed.
- "Not confirmed" means the list did not show the change: check it before you try again.

## Paid keys

You can add an Anthropic API key, billed per use, below the accounts. Set the spending limit at Anthropic: Cairn sets none.

- Type a name (a-z, 0-9 and hyphens, up to 32), paste the key and press Add paid key. The page reads "Added" once the gateway shows it.
- The key is added switched off: only a request that names it reaches it, and the name there has the prefix: `work` on the page is `paid-work` in a request. Cairn never switches it on. A row that reads "May be used automatically" was switched on in TeamClaude.
- Press Remove, then Confirm remove. A paid key can always be removed.
- "Name already used" means another account or key has this name or ID. "Already added" means the gateway holds this key.
- "Not confirmed" means the list did not show the key yet. Check it before you paste again.
- "Turn off NODE_DEBUG to add keys" means Node's debug output is on, on the host. "Gateway machine can't take a key" means the link to it is not encrypted, or its debug output is on.

A paid key is not a Claude account: the row reads "No accounts" when only paid keys are left, and usage leaves them out.

### Start an agent on a paid key

- On the start page, choose Claude and then "Paid key: <name>" under account. "Subscriptions" is the default (it reads "Subscriptions or <name>" while a paid key is switched on, because such a start can bill it), and drafts and templates don't keep the choice. The confirmation shows "Paid key: <name>". Only a signed-in operator can start on a paid key.
- The list of keys needs a Cloudflare Access sign-in. Without one the field offers only "Subscriptions".
- A resume of a listed conversation shows its saved choice and can't change it. For one the list doesn't hold, choose under account: a paid conversation is refused with the name of its key until you pick that key. The agent's row reads "Paid key: <name>".
- Claude's own sub-agents and a `claude` started from the agent's shell use the paid key too, and so does a conversation opened there with `/resume`. An agent that it starts through Cairn uses the subscriptions.
- "Paid conversation, not on its key" means the agent has a paid conversation open and was not started on its key. It can't switch permissions, and Cairn doesn't restart it by itself: resume the conversation in Cairn Web.

## The list

When the live list cannot be read, the row says why and shows what the Usage page shows. "Gateway machine needs an update" means the gateway runs an earlier TeamClaude. Run `cairn model-gateway update` on that machine.
