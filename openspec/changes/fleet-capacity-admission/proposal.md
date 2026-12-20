## Why

Cairn has a benchmark for push checks, but it cannot tell how many lanes each fleet machine can sustain or where a new lane should start. On Nov 20 the operator made this a priority and asked Cairn to enforce placement at launch. CAI-2492

## What Changes

- Add repeatable lane measurements for the fleet host, the M5, the M1 and the member-b. Read the review-panel measurements from the service specified by CAI-4172.
- Report measured limits, live counts and machine load through the fleet ledger. Show unknown independently for each source Cairn cannot verify.
- Select the eligible machine with the most spare lane slots for an automatic start. Check explicitly selected machines against the same limits. Share reservations with bulk moves.
- Apply the guard at the Cairn sidecar for both CLI and web starts.

## Capabilities

### New Capabilities

- `fleet-capacity-admission` provides per-machine measurements and observations and guards managed lane starts.

### Modified Capabilities

- `remote-agent-control` permits a sidecar-selected target for managed automatic spawn, while retaining explicit target selection. The amendment is in the active control-plane change.
- `wire-contract` and `fleet-connectivity` specify automatic requests and read-only retries after ambiguous dispatch.
- `bulk-agent-move` uses the same measured-capacity cutover as managed starts.

## Impact

The change affects the sidecar, connector, CLI lane start and web spawn. It builds on the existing benchmark harness, task ledger, live lane counts and load admission. CAI-2492 is allowed during the Web V1 freeze by the operator's Nov 20 request recorded on the ticket.
