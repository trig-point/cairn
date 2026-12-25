# Gemini keys in Settings

Settings, Providers, has a Gemini keys row. It adds a Google API key to the gateway and lists the keys the gateway holds. Open it signed in through Cloudflare Access, on a gateway set up with Gemini.

## Add a key

Paste the key into Google API key and press Add key. The page reads "Added" once the gateway lists it.

- The list shows each key as a fingerprint, the same one `cairn model-gateway usage gemini` prints. It never shows the key.
- A Google account does not serve the `gemini-3.1-flash-lite` models.
- "Already added" means the gateway holds this key.
- "Remove the Google account first" means a Google account is signed in on the gateway. A key and an account are never held together.
- An account serves `gemini-4-neon`, `gemini-4-hydrogen`, `gemini-helium` and `gemini-3.8-flash`, not the `gemini-3.1-flash-lite` models.
- "Not confirmed" means the list did not show the key yet. Check it before you paste again.
- "Not added, try again" means the gateway was being changed.
- "Turn off NODE_DEBUG to add keys" means Node's debug output is on, on the host.

## When there is no key field

The row says why. "Add it on the gateway machine" means this page cannot send it: run `cairn model-gateway login gemini` there. That command also works whenever no Google account is signed in. With Node's debug output on at the gateway machine, the command refuses and names `NODE_DEBUG`: turn it off first.
