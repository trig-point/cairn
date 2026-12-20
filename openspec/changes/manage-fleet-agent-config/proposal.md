## Why

The operator's shared rules, skills, hooks and orchestration workflows currently pass through separate checkouts, installers and harness sync steps. Moving ownership into Cairn gives the fleet one approved revision to use, starting with the workflow that launches lanes.

## What Changes

- Keep the operator's approved agent profile in host-local Cairn data covered by the corpus backup. Ship the mechanism and native adapters in Cairn releases.
- Let the operator edit and publish through Cairn CLI. Agents can submit a revision proposal with a diff for operator review. Keep revision history and support rollback. The web editor is a later surface.
- Deliver approved revisions through the authenticated fleet connection. Show which revision each enabled harness is actually using, and reconcile when a machine reconnects.
- Start with the shared rules, orchestrator skill and lane launch on Claude Code and Codex. Migrate other in-scope skills and hooks after this slice works. Qualify additional harnesses on the same contract.
- Keep credentials, trust, private state and Acme material outside the profile.

## Capabilities

### New Capabilities

- `fleet-agent-config`. Author, publish, deliver and activate an operator-managed agent profile for supported fleet harnesses.

### Modified Capabilities

None. This adds a readiness prerequisite at the existing fleet lane start boundary and reuses its admission and launch handling.

## Impact

Cairn CLI, host and member services, installed harness adapters, managed lane starts and the host's corpus backup. The operator requested this capacity work on Nov 20 in CAI-4173. This request is the basis for the spec lane's Web V1 freeze exception.
