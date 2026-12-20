## Why

The operator's first priority (ruling crew-priority-order-v3) is lanes on every fleet machine. The Dec 9 lane matrix had 0 of 9 started cells green in its first run and 1 of 8 in its re-run (cairn-product reports, 2026-12-09-lane-matrix.md on the M5). The work sat in a catch-all project with no plan. Linear project P-CAI-121, "Lanes of every kind on every machine", now holds it, and this change is its keel.

## What Changes

- Order every open P-CAI-121 ticket into five sections; a task waits on another only through a real dependency. Wave 1 is the failing matrix cells that need no deploy first (CAI-5711 cross-machine reports dropped while the parent is mid-turn, Claude folder trust in a new folder, the WSL Claude start check) plus the in-flight lane work (CAI-4728, CAI-5596; CAI-5631 has merged). Section 2 holds the Codex hooks review on the M5, fleet releases without the gemini kind, and the follow-ups to wave 1 tasks.
- Wave 3 re-runs the matrix. Section 4 holds the rest of the project; the tasks there still linked to that run wait on it, because the run decides which of them still matter, and the director freed the others on Dec 10. Wave 5 revisits the report-delivery menu refusal once the prompt-handling tickets are done.
- Define the matrix cell as the project's done check.

## Capabilities

### New Capabilities

- `lane-matrix` defines when a cell of the lane matrix is green.

### Modified Capabilities

## Impact

Docs only. No code changes in this PR; each task ships through its own ticket and PR in trig-point/cairn or trig-point/agent-config.
