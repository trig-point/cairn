## Why

Cairn gets a new name, Harborwall. New people should meet one name everywhere: in the app, in the commands, in the downloads and in the folders on their computer. Computers that already run Cairn must not lose an agent, a setting, a document or a sign-in because of it.

## What Changes

- Every folder, service, command and release name gets one owner in the code, and CI refuses one written by hand.
- A new install gets the new names. A computer keeps the names it was installed with until it is installed fresh.
- The app, its messages, the commands' output and the documentation say Harborwall. `cairn` stays as a command where it is today, and `harborwall` and `harw` stand beside it. On GitHub the organization becomes `tidewaiter` and the repository `harborwall`.
- A release first finds a build under either file name. New builds are published under the new name only when every computer has that release.
- A repository that is renamed on GitHub keeps one history of reviews, tracked work and maps.
- The computers in use get a fresh install, one at a time, after a rehearsal on test machines that includes the way back.

Out of scope: converting an installed computer in place, moving a host between the two sets of names, and new names for what machines say to each other.

## Capabilities

### New Capabilities

- `product-names`: which names a computer uses, who decides that, and what never changes.
- `renamed-repositories`: one history for a repository that was renamed on GitHub.

### Modified Capabilities

None.

## Impact

- packages/contract holds the owners of the names; connector, sidecar, cli, host-service and the review packages read them from there.
- The installer, the updater, uninstall and the Windows service code change only after the open work on host updates and host moves is finished.
- The nightly install tests run with the new names once new installs use them, and with the old names until the last computer in use has its fresh install.
- agent-config takes its paths from a Cairn command.
