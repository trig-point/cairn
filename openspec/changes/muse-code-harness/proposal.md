## Why

Cairn can start a Muse lane, but it does not know which conversation the lane holds, and the page offers little for it. Claude, Codex and Gemini do.

## What Changes

- Cairn knows which conversation a Muse pane holds, and uses that for bypass, machine choice, the return after a Herdr restart and the permission switch.
- The page starts Muse lanes and shows their chat.
- Muse reuses the code that Gemini, Codex and Claude use. A new part is built only where Muse forces a difference, and the ticket proves that difference.

Muse runs beside Web V1 and goes through the gateway like Gemini. The gateway part (CAI-7311, CAI-7320, CAI-7321) is in the change `provider-settings`.

## Capabilities

### New Capabilities

- `muse-code-harness`: how Cairn runs a Muse lane and what it shows for it.

### Modified Capabilities

None.

## Impact

- packages/connector: the launch, the conversation reader and the binder.
- packages/sidecar: placement, the permission switch and the chat.
- apps/web: the spawn form, past conversations, commands and chat.
