## Why

The panel runner, writer and review history MCP tools still run from aidb-standalone. The Nov 20 capacity request in CAI-4172 moves that service into Cairn and measures how many panels each fleet machine can sustain with the current roster.

## What Changes

- Move the panel runner, review store, review MCP tools and review-facing ship-runner and readiness code into Cairn.
- Keep the live review database and its history in place through a short planned pause while drydock and the approach panel switch to Cairn.
- Web V1 needs one full review panel at a time on each review machine, proven in CAI-4183. A higher number comes later, from real reviews.
- Enforce measured panel limits at the review service and publish limits and live counts for the CAI-2492 benchmark service.

## Capabilities

### New Capabilities

- `pr-review-service` governs review execution, history and caller cutover.
- `review-panel-capacity` governs calibration, admission and reporting per fleet node.

### Modified Capabilities

None.

## Impact

Cairn gains server-side review packages and installed review entry points. Existing review records, tool names and review reads keep their contracts. The research fan-out port is a separate follow-up.

The operator's Nov 20 capacity-first request in CAI-4172 permitted this work during the Web V1 freeze, which ended on Nov 25, 2026. The base V1 scope fence still applies.
