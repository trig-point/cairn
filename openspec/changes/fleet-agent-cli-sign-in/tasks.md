Groups 1 and 2 and task 3.1 have shipped. Everything after them is later: lanes draw their Claude and Codex accounts from the gateway, so a machine's own sign-in matters only for its review seats and for starts outside Cairn. The later work starts when signing those in by hand becomes a burden.

## 1. Restore the helper browser

- [x] 1.1 Use CAI-4363 as the first build PR in agent-config. Extend CAI-4303's `approve-device` with capture-free, vault-backed browser restoration and keep general account page and sign-in refusals. Preserve the existing issue's acceptance. Check a local caller grant and pinned provider rules before vault or browser access. CAI-4364 independently owns the GitHub approval exit-code fix. Estimate 500 to 700 hand-written lines.

## 2. Ship read-only Fleet Health and manual help

- [x] 2.1 Report host, member feed, served corpus and inference reachability through an operator-only health contract. Reuse feed authority, the host reader, and the route probe. Prove a live host with a failed corpus read, a connected member with an unavailable feed, and a disabled gateway with zero probes. Estimate 500 to 650 lines.
- [x] 2.2 Report per-member lane CLI and credential context readiness. Reuse connector launch routing and login parsing. Prove a newer binding rejects an older positive result, an idle login stays unverified, and a health refresh does not take the credential lock. Estimate 500 to 650 lines.
- [x] 2.3 Report configured review-seat readiness. Share read-only qualification with the actual review launcher, keeping version, policy, platform and credential acceptance distinct. Prove default-store success cannot turn a different required store green, calibration proves no acceptance, and the member-b shows its launcher limitation. Estimate 500 to 650 lines.
- [x] 2.4 Add Fleet Health, member links and **Sign in yourself** help. Check on the M1 that stale host readings expire, an unavailable corpus has its own row, and the member-b shows its review limitation alongside lane evidence. The operator can open machine- and profile-specific help with assistance disabled. Estimate 550 to 700 lines.

## 3. Guard assisted repairs while disabled

- [x] 3.1 Validate target approval payloads inside the isolated helper boundary. Reuse 1.1's local provider checks and private browser contract at the peer input. Prove unknown or oversized payloads and unpinned origin, scope, client and redirect are refused before vault or browser access. Estimate 400 to 550 lines.
- [ ] 3.2 Enforce member-local repair policy and attempt limits for both endpoint roles. Prove exact local grants, idle and signed-out checks, exclusive profile and store use, dedupe, backoff, and quarantine that blocks use after uncertain or mismatched activation. Estimate 550 to 700 lines.

## 4. Qualify the assisted boundaries

- [ ] 4.1 Build and qualify the direct peer channel on the enrolled M1 and member-b for each intended direction. Use standard mutual TLS with out-of-band authority and current fleet membership. Prove substitution, replay, and revocation or expiry with the peer socket still open. Keep it independent of native login. Estimate 500 to 650 lines.
- [ ] 4.2 Qualify local isolation of peer and helper authority on the pilot pair. Prove normal lane and review processes cannot access authority or private browser and vault surfaces. Prove restart and rotation leave grants closed until reverified. Estimate 500 to 650 lines.
- [ ] 4.3 Build and qualify macOS native CLI login on the M1. Prove correct local user, browser suppression, bounded private I/O, identity verification and safe activation or refusal. Use synthetic fixtures before later authorized live qualification. Estimate 500 to 650 lines.
- [ ] 4.4 Build and qualify Windows native CLI login on the member-b. Use the actual Windows user session and store and prove suppression, drain, reconciliation and identity checks. Run the remote member half from the M1 for the pilot. Estimate 500 to 650 lines.

- [ ] 4.5 Provision, rotate and revoke local pair grants and operator trust pins. Build a trusted confirmation surface that displays the attempt independently of host metadata and authorizes exactly that attempt. Prove a host-only, stale or replayed request cannot trigger sign-in. Estimate 500 to 650 lines.

## 5. Enable qualified assisted sign-in

- [ ] 5.1 Route operator-authorized attempts and save sign-in preferences. Verify an independently authenticated, single-use approval scoped to the displayed pair and credential context. Prove reconnect does not retry; persisted preferences and typed status carry no secrets. Estimate 550 to 700 lines.
- [ ] 5.2 Add **Let Cairn sign it in** to Fleet Health and run the M1 and member-b pilot. Confirm happy path, unsupported fallback, interruption and rollback. Enable a provider and direction only after an authorized live run on the pilot pair proves the qualified method and target account. Estimate 500 to 650 lines.

## Build proof rules

The estimates include hand-written source and tests. For each proof above, extend the existing test file at the lowest boundary that observes the result. Give each new case its six-field `Tests:` line and local red flip. Add at most one test line per two added source lines, within the applicable package budget. Wait on observable events or drive a test clock. Use an operator check for visible UI behavior. Smoke the first real crossing with synthetic data from an M1 scratch worktree, with the member-b as the remote peer where required. Keep real sign-ins for separately authorized rollout qualification. Keep only safe status evidence. Apply the build repository's test and line gates to agent-config PRs. During the freeze, each separate Cairn build ticket needs its own approved allowlist entry.

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "CAI-4363", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.1", "ticket": "CAI-4367", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.2", "ticket": "CAI-4369", "noPr": null, "dependsOn": ["2.1"], "complexity": "standard", "gate": "none" },
    { "task": "2.3", "ticket": "CAI-4370", "noPr": null, "dependsOn": ["2.2"], "complexity": "standard", "gate": "none" },
    { "task": "2.4", "ticket": "CAI-4371", "noPr": null, "dependsOn": ["2.1", "2.2", "2.3"], "complexity": "standard", "gate": "none" },
    { "task": "3.1", "ticket": "CAI-4372", "noPr": null, "dependsOn": ["1.1"], "complexity": "judgment", "gate": "none" },
    { "task": "3.2", "ticket": "CAI-4373", "noPr": null, "dependsOn": ["2.2", "3.1"], "waitsFor": "Signing the machines in by hand becomes a burden.", "complexity": "judgment", "gate": "none" },
    { "task": "4.1", "ticket": "CAI-4374", "noPr": null, "dependsOn": [], "waitsFor": "Signing the machines in by hand becomes a burden.", "complexity": "judgment", "gate": "none" },
    { "task": "4.2", "ticket": "CAI-4375", "noPr": null, "dependsOn": ["3.2", "4.1"], "complexity": "judgment", "gate": "none" },
    { "task": "4.3", "ticket": "CAI-4376", "noPr": null, "dependsOn": ["3.2", "4.2"], "complexity": "judgment", "gate": "none" },
    { "task": "4.4", "ticket": "CAI-4377", "noPr": null, "dependsOn": ["3.2", "4.2"], "complexity": "judgment", "gate": "none" },
    { "task": "4.5", "ticket": "CAI-4378", "noPr": null, "dependsOn": ["3.2", "4.2"], "complexity": "judgment", "gate": "none" },
    { "task": "5.1", "ticket": "CAI-4379", "noPr": null, "dependsOn": ["4.1", "4.2", "4.3", "4.4", "4.5"], "complexity": "judgment", "gate": "none" },
    { "task": "5.2", "ticket": "CAI-4380", "noPr": null, "dependsOn": ["1.1", "2.4", "5.1"], "complexity": "judgment", "gate": "none" }
  ]
}
```
