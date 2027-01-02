# Operator access

[Install overview](../onboarding.md)

With Cloudflare Access on, use the operator's email to sign in before you type,
take control of a session, or approve a machine. Other signed-in users can
watch sessions. Fresh host setup saves your answer to **Allowed sign-in email?**
as the operator email.

For a manual host install, pass `--access-operator-email <email>` together with
`--access-team-domain` and `--access-audience-tag`. A rerun keeps the saved
email. Use `--overwrite` to replace it with a different address.

## Without Cloudflare

A host without Cloudflare Access signs your browser in itself.

1. On the host computer, run `cairn open`.
2. If no browser opens, open the printed address on the host computer and enter the printed code
   within 60 seconds. A code works once.

On a single-computer install without a web address, a new browser asks you to
verify with your fingerprint, Windows Hello, or PIN if you set up a key.
You only answer once per sign-in. A browser already signed in keeps its session
when Cairn updates.

If you lose the key, run `cairn open --recover-key` on the host, then choose
**Replace key**. You can sign in with the new key after 24 hours. Run
`cairn open` again then. A browser that is already signed in shows the
pending replacement and can cancel it.
Use the original key to confirm cancellation.

Programs running under your computer account can request a sign-in code too.
Open pages show new local sign-ins. Choose **End it** to stop one.

**Settings → Safety & Access → Local sign-ins** shows the browser, start time, and last use.
Choose **End sign-in** to close that sign-in on every tab using it.
Ended sign-ins stay visible for 30 days.

A damaged sign-in file is replaced when you sign in again. If Cairn cannot open
`local-sign-ins.json` in the host's state folder, restore the host account's
read and write access to the file, then run `cairn open`. If a directory took
the file's place, move the directory aside first.

The browser keeps the sign-in, and every tab uses it. It ends when you choose **Sign out**, or after
30 days without a click or a key press in Cairn. Then the page says "Signed out. Run cairn open."

You can read and discard a workflow change there. Sending it to GitHub doesn't work yet.

## Plain terminals

Plain terminals require the operator's Cloudflare or local sign-in.

## Change the config by hand

Edit the config by hand only on an older host with Access enabled or after a
manual install that left out the email flag.

1. Open the host's `config.json`. Setup prints its path when it writes the config.
2. Under `sidecar.access`, set `operatorEmail` to the email you gave Cloudflare
   Access when you set up the browser hostname.
3. Restart the Cairn host service and open Cairn through its browser hostname.

```mermaid
flowchart TD
    A[Open a session someone else holds] --> B{Cloudflare Access enabled?}
    B -- Yes --> C{Signed in with the configured email?}
    C -- Yes --> D[You can take over]
    C -- No --> E[The holder keeps control]
    B -- No --> F[Run cairn open to sign in]
```

If your sign-in expires while the tab stays open, sign in again before sending
commands. With Access on, the host passphrase opens a connection, and control
requires the configured Access sign-in.

If you roll back to a release that predates this setting, remove
`operatorEmail` from the host config before starting that release.

## Confirm guarded changes

Read what Cairn asks you to confirm, choose **Verify**, and use Touch ID,
Windows Hello, or your device PIN. Cairn asks when you save a provider API
key, change approval for agent documents, lift or take back a stop, switch
start stops, connect or remove a GitHub app, send a workflow change to GitHub,
or change or end a design decision. Returning from GitHub reuses your initial
confirmation. **Keep it**
saves your answer without a device prompt. Stop lifts and the start stops
switch need a web address.

On a host with a web address, choose **Set up device key** when Cairn says
there is no active device key. The key works only at that host name and
activates 24 hours after registration. Until then, choose **Continue** to
use your sign-in alone. Cairn shows when a pending key starts working.
Canceling a pending web key and recovering a lost web key are tracked
separately.

### Local host setup

Run `cairn open --recover-key` on the host, choose **Set up device key**, and
follow the prompt. Run `cairn open` again after the key is saved. If you already
have a setup permit, you can enter it in Settings within five minutes. Settings
asks for verification each time you save.

For a local host without a device authenticator, set
`sidecar.localPersonCheckWithoutAuthenticator` to `true` in the host
configuration and restart the sidecar. When this host has never had an active
device key, Settings tells you that it will use your sign-in alone.
