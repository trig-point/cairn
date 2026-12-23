# Tasks

Estimates include hand-written tests. Each checkbox maps to one implementation PR.

## 1. Define the shared contract

- [x] 1.1 Define the versioned account usage schemas in `@cairn/contract`
  Build on the strict Zod schemas in `fleet/review-capacity.ts`. Define the provider update and plane snapshot, including fresh and stale windows, unknown age, idle without a reset, unavailable windows, missing labels, known-empty inventories, and provider states. Set schema, account and frame bounds. Verify a valid empty inventory round-trips, malformed values and extra identity fields fail, and a genuine 0% survives normalization. Properties: encoding and decoding preserve accepted readings, and the accepted shape cannot carry raw identity fields or numbers in unavailable windows. Estimate: 240 to 340 lines.
- [x] 1.2 Add per-provider usage source configuration
  Build on `config-schema.ts`, the existing balancer IDs and `modelRelay.gatewayNodeId`. Resolve off, managed and explicit source modes, local port, private file paths and the Codex guest password file path. Verify managed, external and split gateways, disabled balancers, a refused relay client port versus a separate native dashboard port, absent and malformed keys, and removal of all usage settings. Estimate: 180 to 280 lines.

## 2. Collect usage on the connector

- [x] 2.1 Publish provider observations over the negotiated uplink
  Build on `fleet/uplink-wire.ts` and `uplink/review-capacity.ts`. Consume optional provider grants from the plane, fence results to a current grant, and schedule independent polls with a deadline and a revisioned success or withdrawal. Bound and acknowledge updates. Use the scripted peer to verify mixed versions, no renewal from duplicate or ordinary heartbeats, a hung provider leaving the other readable, credential failure canceling a pending retransmission, and fresh polling after reconnect. Properties: a result cannot outlive its grant or extend an earlier revision. Estimate: 300 to 400 lines.
- [x] 2.2 Read and normalize TeamClaude usage
  Build on the bounded loopback request pattern in `model-gateway-dashboard.ts`, the existing gateway-key source and the TeamClaude status fields. Verify Anthropic selection, fraction conversion at 0 and 1, ISO reset and source time, idle and invalid windows, disabled accounts, safe labels, empty lists, keyed and unkeyed requests, same-file and symlink refusal, and sanitized timeout and malformed responses. Capture sanitized native and managed gateway smoke results. Estimate: 260 to 380 lines.
- [x] 2.3 Read and publish codex-lb account usage with the guest login (CAI-4532)
  Includes former task 2.4. Build on the publisher, the TeamClaude reader's label, file and bounded request checks, and `readPrivateClientKey`. Verify the exact guest login and account request allowlist, refusal of other roles and redirects, file replacement and removal, the login cooldown, the duration and percent conversions, alias-only labels, statuses without windows, malformed values, empty lists, and absence of secrets in published updates. Smoke-test two polls against the gateway machine's codex-lb. Estimate: 600 lines.
- [x] 2.5 agent-config: one script makes the read-only codex-lb guest login on the gateway machine (CAI-4530)
  Comes before 2.3. codex-lb runs on the gateway machine in WSL.
- [x] 2.6 A file reader of its own for the codex-lb credential (CAI-4531)
  Closed: `readPrivateClientKey` already does this job.

## 3. Serve the plane snapshot

- [x] 3.1 Receive usage from the designated connector
  Build on `connector-uplink/review-capacity.ts` and the admitted control connection in `server.ts`. Issue grants on the plane and put strict receive, revision and expiry policy in a dedicated module. Extend the existing real connector uplink round trip to prove a duplicate heartbeat leaves the receipt deadline unchanged. Verify rejection of wrong owners and old grants, malformed frames in isolation, delayed delivery, clock corrections, reconnect, window and provider expiry at the cutoffs, and explicit unconfigured, empty and unavailable outcomes. Properties: a qualifying receipt never exceeds its grant or renews an old observation, and expiry cannot return its numbers as current. Estimate: 290 to 400 lines.
- [x] 3.2 Expose the authenticated usage request
  Build on the contract message table, sidecar router and machine-authenticated lane socket allowlist. Verify the same versioned reply for an operator and an admitted remote machine, denial for an invalid or revoked caller, mixed versions, deadline and response bounds, and no raw identities or credentials in the actual encoded reply. Estimate: 240 to 360 lines.

## 4. Expose usage to clients

- [x] 4.1 Add the web Usage page
  Build on the static app router and the browser contract client. Show labeled rows with both windows, reset and last-read times, and the plane's loading, empty, stale and unavailable states. Refresh only against the plane. Verify the browser build, refresh and disconnect at the existing client boundary, and use a stepped clock to reject a reply arriving after the freshness cutoff on an open socket. Operator check: open Usage against the updated plane and compare percentages, time zones, idle and missing windows with the gateway dashboards. Estimate: 240 to 360 lines.
- [x] 4.2 Add the `cairn usage` command
  Build on CLI command dispatch, `setup-plane-client.ts` and the existing machine-authenticated plane connection. Verify one validated JSON snapshot on stdout with exit 0 or 2, no output and exit 64 for malformed input, and a sanitized stderr diagnostic with exit 1 for request failure. Smoke-test from a machine without either dashboard after the relevant readers are available. Estimate: 210 to 330 lines.

- [x] 4.3 Say when a gateway account needs a new sign-in, is refused or is turned off (CAI-5010, cairn #438 merged, 23fbbd991)
  Build on both readers, the usage schemas, `ProviderUsageHeartbeat` and the Usage page. Adds one state per account and moves the usage wire to version 2. Estimate: 300 to 450 lines.

Before enabling usage, compare a real remote CLI read with the authenticated plane reply and the web page. Exercise a source outage and recovery as described in the design. Use sanitized evidence.

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": null },
    { "task": "1.2", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "2.1", "ticket": null, "noPr": null, "dependsOn": ["1.1", "1.2"], "complexity": "judgment", "gate": null },
    { "task": "2.2", "ticket": null, "noPr": null, "dependsOn": ["2.1"], "complexity": "judgment", "gate": null },
    { "task": "2.3", "ticket": "CAI-4532", "noPr": null, "dependsOn": ["2.1", "2.5", "2.6"], "complexity": "judgment", "gate": null },
    { "task": "2.5", "ticket": "CAI-4530", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "2.6", "ticket": "CAI-4531", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "3.1", "ticket": null, "noPr": null, "dependsOn": ["2.1"], "complexity": "judgment", "gate": null },
    { "task": "3.2", "ticket": null, "noPr": null, "dependsOn": ["3.1"], "complexity": "judgment", "gate": null },
    { "task": "4.1", "ticket": "CAI-4347", "noPr": null, "dependsOn": ["3.2"], "complexity": "standard", "gate": null },
    { "task": "4.2", "ticket": "CAI-4348", "noPr": null, "dependsOn": ["3.2"], "complexity": "standard", "gate": null },
    { "task": "4.3", "ticket": "CAI-5010", "noPr": null, "dependsOn": ["4.1", "4.2"], "complexity": "judgment", "gate": null }
  ]
}
```
