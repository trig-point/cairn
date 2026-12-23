# Operator access

[Install overview](../onboarding.md)

With Cloudflare Access on, use the operator's email to sign in before you type,
take control of a session, or approve a machine. Other signed-in users can
watch sessions. Fresh host setup saves your answer to **Allowed sign-in email?**
as the operator email.

For a manual host install, pass `--access-operator-email <email>` together with
`--access-team-domain` and `--access-audience-tag`. A rerun keeps the saved
email. Use `--overwrite` to replace it with a different address.

Plain terminals need Cloudflare Access or the host passphrase. On a host with neither, opening one shows
"Operator sign-in required".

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
    B -- No --> F[The host passphrase grants operator access]
```

If your sign-in expires while the tab stays open, sign in again before sending
commands. With Access on, the host passphrase opens a connection, and control
requires the configured Access sign-in.

If you roll back to a release that predates this setting, remove
`operatorEmail` from the host config before starting that release.
