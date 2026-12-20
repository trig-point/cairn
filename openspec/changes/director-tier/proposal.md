## Why

The Linear project "Director tier" has 25 open tickets and no keel, so Tracked Work shows the project as "No keel" with every ticket outside a wave map. This change maps those tickets and their blocking edges so Tracked Work can draw the waves and orchestrators can dispatch from one ready set. It files no new tickets.

## What Changes

- Directors and orchestrators run on their own management node. The plane fixes each node's role and crew at admission, saves every launch it dispatches, checks every management-node action by role and crew, and only lets management nodes stage corpus items. A host-side GitHub broker runs typed operations with merge off, and merges only where GitHub enforces the reviewed verdict at the write. `cairn setup --add-management` builds the management image and opens management joins.
- An orchestrator on any machine reaches the director through the director inbox with ask routing, and the status-file stopgap goes away. `cairn ask get` on a member finds an ask posted on the host.
- Operator rulings live in one store on the Cairn host, and every agent-config caller switches to it together.
- GitHub writes are locked down: main accepts changes only through PRs with green required checks, lane machines push with no-admin tokens, and only the operator can take a session away from its holder.
- The director starts a new orchestrator with no parent, so it is top-level in the Fleet rail.

## Capabilities

### New Capabilities

- `director-tier`: management nodes with a fixed role and crew, the director inbox, the host rulings store, and the GitHub write lockdown that keeps agents off main and off admin logins.

### Modified Capabilities

_none_

## Impact

Code: `packages/sidecar` (plane, admission, launch records, GitHub broker), `packages/contract`, `packages/cli` (setup, ask), `packages/connector`, and the agent-config repository (override.mts, reporting). Operations: GitHub rulesets and token changes on every fleet machine. The keel records the existing Linear tickets; their scope is unchanged. Linear gains 17 "child blocks parent" relations so its edges match the keel.
