# Provider account usage

## Why

The operator walks to the Mac to check TeamClaude and codex-lb. Cairn should show the same 5-hour and weekly limits to the operator and to orchestrators anywhere in the fleet. The operator requested both views on Nov 22 at about 1:20 AM ET.

## What Changes

- Add a Usage page that links each installed balancer's own page and names the machine it opens on. Accounts and readings are read there (operator decision, Dec 28; it replaces the page's account rows).
- Serve the same current snapshot from the authenticated plane API and `cairn usage --json`, including explicit states for incomplete or unavailable readings.
- Read the upstream dashboards from their own gateway machines and send only the account usage snapshot to the plane.

## Capabilities

### New Capabilities

- `provider-account-usage` covers collection and fleet-wide access to current 5-hour and weekly usage.

### Modified Capabilities

None.

## Impact

This touches the fleet contract, connector, sidecar, static web app and CLI. It builds on the model gateway configuration and the review-capacity uplink. Codex collection requires a local dashboard credential on the gateway host.
