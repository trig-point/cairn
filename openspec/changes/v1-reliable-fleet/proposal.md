## Why

Cairn 1.0 needs a fleet that upgrades cleanly, lanes that show up on Tracked Work from every machine, and Nightly and Install runs that are green and stay green. This change maps the sixteen tickets of the Linear project "Cairn 1.0: Reliable Fleet & Green Nightlies" so Tracked Work can draw the wave map.

## What Changes

- Ordinary `cairn lane start` accepts `--ticket` and the fleet moves to v0.24.0, so Tracked Work is live on all five machines.
- Nightly turns green, and a PR that touches a nightly-only test runs it before merge.
- Scheduled Install runs use the home Tart and Hyper-V guests and fail in minutes when a runner is offline; the dead cloud workflows are retired after three green nights.
- Member upgrades and Herdr restarts stop refusing or dropping state they should keep.
- Releases get SemVer tags with notes, the repository gets a short architecture map, and the operator signs off and tags v1.0.0.

## Impact

Code: `packages/cli`, `packages/contract`, `packages/sidecar`, `packages/connector`, `packages/journeys`, CI selection scripts and workflows. Order follows the replace-then-retire rule: new paths are proven and the fleet cut over before obsolete code is deleted.
