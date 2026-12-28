## Why

The operator's first priority (ruling crew-priority-order-v3) is lanes on every fleet machine. The Dec 9 lane matrix had 0 of 9 started cells green in its first run and 1 of 8 in its re-run (cairn-product reports, 2026-12-09-lane-matrix.md on the M5). The work sat in a catch-all project with no plan. Linear project P-CAI-121, "Lanes of every kind on every machine", now holds it, and this change is its keel.

## What Changes

- Give every open P-CAI-121 ticket a row in `tasks.md`, in the section of the work it belongs to. A section is named for what is there when its work is finished, and a task waits on another only through a real dependency.
- The first work was the failing matrix cells that needed no deploy: CAI-5711 (cross-machine reports dropped while the parent is mid-turn), Claude folder trust in a new folder, and the WSL Claude start check.
- Define the matrix cell as the project's done check.

## Capabilities

### New Capabilities

- `lane-matrix` defines when a cell of the lane matrix is green.

### Modified Capabilities

## Impact

Docs only. No code changes in this PR; each task ships through its own ticket and PR in trig-point/cairn or trig-point/agent-config.
