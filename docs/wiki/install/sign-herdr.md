# Screen Recording for herdr on macOS

[Install overview](../onboarding.md)

Setup doesn't sign herdr or ask for Screen Recording, because Cairn never captures the screen. You need this page only if an agent you run in herdr takes screenshots, for example to check a UI.

That agent needs Screen Recording for herdr. In System Settings, under Privacy & Security, open Screen & System Audio Recording (Screen Recording on older macOS), click **+**, press Command+Shift+G, enter the path that `command -v herdr` prints and turn it on. The permission applies once herdr restarts, and restarting herdr ends every pane.

Each herdr upgrade loses the permission unless herdr is signed with a stable identity. To keep it across upgrades, run this after the upgrade has finished:

```bash
cairn sign-herdr --herdr <herdr path>
```

The first run creates an identity in your login keychain and asks for your keychain password at a hidden prompt. Enter it in Terminal. Cairn announces when macOS may show a dialog. Approve trust for the `herdr local code signing` certificate when Cairn announces the trust step. If macOS asks whether `codesign` can use that same key, allow that request. Cancel dialogs for any other certificate or key.

If Cairn reports a pending identity, run `cairn sign-herdr --discard-pending`.
Cairn prints each item it removes. After it succeeds, rerun your original signing command.
If Cairn reports a pending binary swap or refuses the discard, see [Troubleshooting](troubleshooting.md#herdr-signing).
