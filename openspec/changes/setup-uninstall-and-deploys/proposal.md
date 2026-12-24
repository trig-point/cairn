## Why

People set up, update and remove Cairn on Windows and macOS, and most of it works without help. The remaining faults were seen on real machines: an upgrade that lost all 12 agents and still said "Setup complete.", a host update whose automatic way back cannot run, and installs that stop without naming the cause.

## What Changes

- An upgrade or install that restarts Herdr brings every agent back, or ends with an error that names the ones it left out.
- A host update publishes its release and deletes old copies. A failed one is alerted at once, with the page that says what to do.
- Setup and install name the command that failed and its error.
- The install pages list what a person needs before starting and which dialogs appear.

The first four sections of `tasks.md` are build work, in that order. Section 5 is work on the fleet's own machines. The tickets in sections 6 to 8 wait: each names the event that starts it, and nobody works on it before that. Section 9 is canceled together with the AWS install route.

Out of scope: checks or protections against faults that nobody has met, support for old Cairn versions, and an uninstall that restores a machine exactly.

## Capabilities

### New Capabilities

- `setup-uninstall-and-deploys`: what an upgrade, a host update and a failed setup step owe the person who runs them.

### Modified Capabilities

None. Install testing stays in `openspec/changes/nightly-install-check`, and the parts of setup stay in `openspec/changes/host-local-corpus-and-split-setup`.

## Impact

- packages/cli: setup, install, the restore of agents, the setup check.
- packages/host-service: Herdr's Windows job and the services.
- scripts: the host update and its watchdog.
- docs/wiki/install: the Windows page, troubleshooting and going back.
