## Why

Before taking a laptop offline, the operator needs to continue its agents on the other fleet machines. A manual export, import and commit for each Claude session leaves Codex lanes and the final shutdown decision to the operator.

## What Changes

- Add one plane command to move the Cairn-managed lanes on a named source to operator-selected machines. The command can assign lanes to the machines with the most capacity left.
- Move Claude Code and Codex sessions with their lane identity, working state and orchestrator links. Reuse the existing Claude export, import and commit contract.
- Report every lane and any action still needed. Give an explicit offline verdict based on confirmed moves and a fresh source inventory. Resume interrupted work by operation ID.

## Capabilities

### New Capabilities

- `bulk-agent-move` covers fleet placement, the per-lane move, recovery and the offline verdict.

### Modified Capabilities

## Impact

The CLI submits the command over the existing authenticated plane. The sidecar coordinates, connectors act on local agents and files, and `packages/movement` supplies the session transfer. Placement consumes the lane counts from CAI-4112 and respects the load admission from CAI-3144. The existing `session-movement` requirements and Claude CLI contract continue to govern single-session transfer.

Parent request: CAI-4139.
