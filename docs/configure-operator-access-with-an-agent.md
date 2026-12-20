# Set the Cairn operator email

Fresh host setup saves the email from **Allowed sign-in email?**. For a
manual `cairn install --role host`, use `--access-operator-email <email>` with
`--access-team-domain` and `--access-audience-tag`. A rerun keeps the saved
address. Use `--overwrite` to replace it.

Follow the steps below for an older host or a manual install that left out
the email flag.

Work on the Cairn host. Find the running host service's `config.json` from its
setup output or service settings. Check that the installed release accepts
`sidecar.access.operatorEmail` before changing the file. If `sidecar.access` is
absent, stop and leave the config as it is.

Ask the person for the email address they use to sign in to the Cairn
browser hostname. Save a private backup, add `operatorEmail` inside the existing
`sidecar.access` object, and keep the file's permissions. Preserve the rest of
the config. Parse the edited file with the installed Cairn config reader without
printing its contents. Restart the host service and check its local health
endpoint.

```mermaid
flowchart LR
    A[Check the host release and config] --> B[Set the supplied email]
    B --> C[Validate and restart]
    C --> D[Give the browser check to the person]
```

Hand back the browser hostname. The person signs in there and checks a session
they can safely take over. If Cairn asks them to sign in again, have them check
the address against the email they gave you.
