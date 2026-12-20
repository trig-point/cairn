## Why

When Claude Code signed out on the M1, review panels lost the Sonnet and conventions seats before anyone saw the cause. Fleet can show agents in use. The operator also needs to see which services are up and which configured seats can start work. CAI-4361

## What changes

- Add a Fleet Health page linked from Fleet and its member rows. Show each member's feed, the host, served corpus, configured inference gateway, and each member's Claude Code and Codex lane and review seats. Keep space in the status model for later services such as an MCP gateway.
- Show the credentials each seat actually uses and their last verified state. Name the account when a supported check identifies it. Offer **Sign in yourself** with guidance for the affected machine and profile.
- Add **Let Cairn sign it in** for qualified native OAuth flows. The operator chooses a trusted helper, grants local access, and requests a repair. The helper restores the account's browser session from Agent Sign-Ins when needed, then approves the native CLI sign-in. Provider credentials stay in their native stores.
- Save the operator's preferred path and helper. Monitor automatically. Start a repair on a specific operator request.
- Pilot on the M1 and member-b. Ship health and manual help independently of the helper repair and cross-member qualification. Roll out assisted sign-in one provider and platform pair at a time.

## Capabilities

- `fleet-health` exposes current infrastructure and seat evidence through an authenticated, typed web contract.
- `fleet-agent-cli-sign-in` adds manual help and scoped assisted sign-in for member CLI accounts.

## Impact

The connector and the review and lane launch paths provide the readings. The host sidecar owns authorization, preferences, and the web-facing status. A local approval broker owns browser and vault access. The static web app consumes the typed contract.

CAI-4363 is the first build task in agent-config. CAI-4364 is the existing GitHub approval follow-up. Its incident shows why a helper exit alone cannot determine the target's account state. GitHub remediation remains in CAI-4364.

The model gateway's billing and routing, provider MFA policy, and CAI-4173 profile distribution keep their existing ownership. Muse and other CLI adapters require separate qualification.
