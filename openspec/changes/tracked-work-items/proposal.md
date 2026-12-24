## Why

The operator and director need to see which planned efforts are moving, which have stalled, and which are done. Today that picture depends on joining project and PR evidence by hand.

## What Changes

- Track one Linear project per item, expanding its issues and linked PRs without hand-linking each member.
- Store the operator's words, importance, a typed done check, and source observations in Cairn. Derive state, staleness, and the next step from those observations.
- Mirror Cairn's derived state to the Linear project's status and project updates. Ticket status stays in Linear.
- Add a tracked-work page, an orchestrator CLI and API, and an evidence-based director report.
- Let work without a Linear ticket start, ship and finish through a Markdown record in the corpus, on every machine.

## Capabilities

### New Capabilities

- `tracked-work-items` covers tracked projects, evidence, derived state, the Linear mirror, and operator and agent access.
- `work-records` covers the record, its key, the check before a lane starts, the commands that write it, and its place on the board.

### Modified Capabilities

None.

## Impact

The host owns the tracked-work store and source access. The static web client uses the sidecar. Orchestrators use the same server-side rules through the CLI and API. V1 requires Linear for full function and GitHub for merge evidence. Agent delivery depends on CAI-5051 and CAI-5128.

This is Group 4 work. It follows the PR review service, the CI changes, Antigravity, then Muse.
