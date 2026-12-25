# Gemini keys in Settings

Settings, Providers, has a Gemini keys row. It adds a Google API key to the gateway and lists the keys the gateway holds. Open it signed in through Cloudflare Access, on a gateway set up with Gemini.

## Add a key

Paste the key into Google API key and press Add key. The page reads "Added" once the gateway lists it.

- The list shows each key as a fingerprint, the same one `cairn model-gateway usage gemini` prints. It never shows the key.
- A Google account does not serve `gemini-3.1-flash-lite-preview`.
- "Already added" means the gateway holds this key.
- "Not confirmed" means the list did not show the key yet. Check it before you paste again.
- "Not added, try again" means the gateway was being changed.
- "Turn off NODE_DEBUG to add keys" means Node's debug output is on, on the host.

## When there is no key field

The row says why. "Add it on the gateway machine" means this page cannot send it: run `cairn model-gateway login gemini` there. That command also works at any time. With Node's debug output on at the gateway machine, the command refuses and names `NODE_DEBUG`: turn it off first.

## Paid OpenAI key

The Codex row adds an OpenAI API key, billed per use. It needs a gateway set up with Gemini, which keeps the key; without one the row reads "Needs the Gemini balancer". Set the spending limit at OpenAI: Cairn sets none.

- Type a name (a-z, 0-9 and hyphens, up to 32), paste the key and press Add paid key.
- A request reaches the key only as `paid-<name>/<model>`: `work` on the page is `paid-work` in a request. A model name without that prefix, and `auto`, never reach it.
- Press Remove, then Confirm remove. Delete the key at OpenAI too.
- "Name already used" means another prefix in the gateway is `paid-<name>`. "Already added" means the gateway holds this key.
- "Not confirmed" means the list did not show the change. Check it before you try again.

A paid key is not a Codex account, and usage leaves it out. Taking Gemini out in setup keeps the key. [Deleting Gemini](wiki/install/reference.md#gemini-on-the-gateway), or uninstalling the gateway, deletes the key and names it first.
