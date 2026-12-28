## Why

Cairn can start a Muse lane, but it does not know which conversation the lane holds, and the page offers little for it. Claude, Codex and Gemini do.

## What Changes

- Cairn knows which conversation a Muse pane holds, and uses that for bypass, machine choice, the return after a Herdr restart and the permission switch.
- The page starts Muse lanes and shows their chat.
- A Muse lane that Cairn starts runs on the machine's own plan, never on an API key.

Muse runs beside Web V1. It runs only through Muse's own program with the machine's own sign-in, never through the gateway.

## Capabilities

### New Capabilities

- `muse-code-harness`: how Cairn runs a Muse lane and what it shows for it.

### Modified Capabilities

None.

## Impact

- packages/connector: the launch, the conversation reader and the binder.
- packages/sidecar: placement, the permission switch and the chat.
- apps/web: the spawn form, past conversations, commands and chat.
