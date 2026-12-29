# Gemini keys in Settings

Settings, Providers, has a Gemini keys row. It adds a Google API key to the gateway and lists the keys the gateway holds. Open it signed in to Cairn at its localhost or public address, on a gateway set up with Gemini.

## Sign in a Google account

The Gemini accounts row signs a Google account in to the gateway. Press Add account, then Show link, and open the Google sign-in. Google's last page stays empty: copy its address, paste it and press Send address. The link works for 5 minutes.

- "Already signed in" means the account you pasted was listed before.
- Sign in again shows for an account that needs a sign-in or whose state is unknown.
- "Google blocked it" has no sign-in again. You can remove the account.
- Removing the last account stops Gemini through the gateway on every machine, unless the gateway holds a key.
- "Not confirmed, check the list" means the answer was lost. Look at the list before you try again.
- No key is offered while an account is listed.

## Add a key

Paste the key into Google API key and press Add key. The page reads "Added" once the gateway lists it.

- The list shows each key as a fingerprint, the same one `cairn model-gateway usage gemini` prints. It never shows the key.
- A Google account does not serve `gemini-3.1-flash-lite-preview`.
- "Already added" means the gateway holds this key.
- "Remove the Google account first" means a Google account is signed in on the gateway. Cairn then adds no key. With a key stored, signing an account in is refused.
- After the next `cairn install` run, an account also answers to the short names `gemini-4-neon`, `gemini-4-hydrogen`, `gemini-helium` and `gemini-3.8-flash`.
- "Not confirmed" means the list did not show the key yet. Check it before you paste again.
- "Not added, try again" means the gateway was being changed.
- "Turn off NODE_DEBUG to add keys" means Node's debug output is on, on the host.

## When there is no key field

With a Google account listed, the field is simply not there and no reason is shown. While the account list is unavailable the field stays away too. Otherwise the row says why. "Add it on the gateway machine" means this page cannot send it: run `cairn model-gateway login gemini` there. That command also works whenever no Google account is signed in. With Node's debug output on at the gateway machine, the command refuses and names `NODE_DEBUG`: turn it off first.

## Paid OpenAI key

The Codex row adds an OpenAI API key, billed per use. It needs a gateway set up with Gemini, which keeps the key; without one the row reads "Needs a gateway that includes Gemini". Set the spending limit at OpenAI: Cairn sets none.

To set up the gateway:

- **You have no gateway.** Follow [Add a model gateway](wiki/install/day-two.md#add-a-model-gateway). When you add a gateway, name every agent kind you use. Without Claude or Codex in it, agents of that kind don't start on any machine; without Gemini, new Gemini agents use each machine's own sign-in. You can include a kind later, but the gateway itself can only be undone by uninstalling and installing again.
- **Your gateway lacks Gemini.** Follow [Include another agent kind in the gateway](wiki/install/day-two.md#include-another-agent-kind-in-the-gateway).

Then open Settings, Providers, and add the key under Codex.

- Type a name (a-z, 0-9 and hyphens, up to 32), paste the key and press Add paid key.
- A request reaches the key only as `paid-<name>/<model>`: `work` on the page is `paid-work` in a request. A model name without that prefix, and `auto`, never reach it.
- Press Remove, then Confirm remove. Delete the key at OpenAI too.
- "Name already used" means another prefix in the gateway is `paid-<name>`. "Already added" means the gateway holds this key.
- "Not confirmed" means the list did not show the change. Check it before you try again.

A paid key is not a Codex account, and usage leaves it out. Taking Gemini out in setup keeps the key. [Deleting Gemini](wiki/install/reference.md#gemini-on-the-gateway), or uninstalling the gateway, deletes the key and names it first.
