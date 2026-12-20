# Build tickets for CAI-4361

Use team CAI and Web V1 fast follows. Each numbered entry maps to one item in [tasks.md](tasks.md) and one PR. The filing owner adds fresh dedupe searches and real blocker links when filing. The proof and line budget for each task are in tasks.md.

## 1.1 Restore the helper browser before approve-device

Use CAI-4363, already filed in agent-config. It is the first build task. Its companion CAI-4364 is already filed and owns GitHub approval exit codes. Neither needs a new issue.

## 2.1 Report live infrastructure readings on Fleet Health

Filing slug `fleet-health-infrastructure-readings`

Class: standard. Package: `packages/contract`, `packages/sidecar`, `packages/connector`. Depends on the CAI-4361 spec.

Reuse feed authority in `feed/consumer.ts`, the host folder reader, and `probeRelayStream` / `probeBalancerPort`. Publish a versioned operator-only snapshot. Require a bounded successful served corpus read. Name the route and probe member for inference. Keep missing, expired, unsupported and disabled readings distinct. A silent feed and a failed corpus read remain visible beside independently live host status.

## 2.2 Report lane credential readiness by member

Filing slug `fleet-health-member-lane-credential-readings`

Class: standard. Package: `packages/contract`, `packages/connector`, `packages/sidecar`. Depends on 2.1.

Use `readAgentSignIn`, `agentSignedOut`, and real launch-route information to report configured Claude and Codex lane contexts. Accept passive evidence only for the current context and generation. Stop old replies from turning a new binding green. Keep routine checks read-only and rate-limited. Show a local login without provider proof as unverified.

## 2.3 Report credential evidence from the review launcher

Filing slug `fleet-health-review-seat-credential-readings`

Class: standard. Package: `packages/critic-harness`, `packages/connector`, `packages/contract`. Depends on 2.2.

Use the call chain in `seat-signed-in.ts`, the predicates in `seat-cli-profile.ts` and the actual roster to share the read-only credential and qualification predicates across health and review admission. Preserve each required store, pinned version and qualifying mode. Keep checkout-specific policy in review admission. Show the member-b containment limitation. A review calibration or another credential store's success cannot settle a provider acceptance reading.

## 2.4 Open Fleet Health with manual sign-in help

Filing slug `fleet-health-page-manual-sign-in`

Class: standard. Package: `apps/web`. Depends on 2.1 through 2.3.

Use Fleet navigation, the member row and the typed sidecar client. Open a page with host, corpus, inference routes, member feeds and configured seats, each with its own age. Expire values when the host goes silent. Link existing infrastructure help and offer **Sign in yourself** for eligible CLI contexts. Verify the display and help on the M1 with assistance disabled. CAI-4363 does not gate this PR.

## 3.1 Reject approval requests outside provider rules

Filing slug `fleet-approve-device-pinned-provider-payloads`

Class: judgment. Package: agent-config `claude/bin`. Depends on CAI-4363.

Reuse the CAI-4303 and CAI-4363 validators and private adapter. Require typed, bounded payloads and the broker's pinned provider origins, scopes, client and redirect rules. The helper refuses malformed or unapproved payloads before opening a browser or reading the vault. Exercise invalid and valid fixtures at the broker input.

## 3.2 Enforce local repair admission and attempt limits

Filing slug `fleet-cli-repair-local-admission-and-quarantine`

Class: judgment. Package: `packages/connector`. Depends on 2.2 and 3.1.

Build on connector membership and launch admission. Require local pair, account and scope grants. Admit only an idle signed-out native OAuth context. Lock the credential scope and helper profile, dedupe attempt IDs, cap repeated attempts, and respect provider cooldown. Quarantine any possibly changed context after mismatch or uncertain activation and block new use until verified reconciliation. Keep the action disabled.

## 4.1 Build and qualify direct authenticated sign-in transport

Filing slug `fleet-cli-sign-in-direct-peer-qualification`

Class: judgment. Package: `packages/connector`, `packages/contract`. Depends on the CAI-4361 spec.

Reuse host enrollment solely for membership and metadata. Establish standard mutual TLS with peer identity pinned locally out of band. Prove M1 and member-b private reachability in both intended directions using synthetic payloads and prove substitution, expiry, replay and revocation refusal. If either direction does not qualify, record the disabled route. Do not substitute the host's bearer transport.

## 4.2 Isolate helper and peer authority from agent workloads

Filing slug `fleet-cli-sign-in-isolate-helper-authority`

Class: judgment. Package: `packages/connector`, `packages/host-service`. Depends on 3.2 and 4.1.

Reuse the supervised service model and the local broker's private interface. Protect the local grants, pins, private keys, browser profile, vault access and target staging from lane and review processes on both pilot members. Show the normal workload principal cannot read or change them. Unavailable isolation leaves assistance disabled.

## 4.3 Build and qualify the M1 native sign-in adapter

Filing slug `fleet-cli-sign-in-qualify-macos-native`

Class: judgment. Package: `packages/connector`. Depends on 3.2 and 4.2.

Reuse local CLI resolution and the CAI-4303 provider flow. Qualify the real macOS user, native credential context, browser-launch suppression, private pipe or PTY and safe identity proof before activation. Prove interruption drains the attempt and identity mismatch prevents unsafe activation. Record the supported CLI versions and contexts; leave every unqualified context manual.

## 4.4 Build and qualify the member-b native sign-in adapter

Filing slug `fleet-cli-sign-in-qualify-windows-native`

Class: judgment. Package: `packages/connector`, `packages/host-service`. Depends on 3.2 and 4.2.

Reuse the installed Windows user launcher and supervised process containment. Qualify the real account store, browser suppression, private I/O, safe native activation and recovery on the member-b. Verify teardown on the real remote-member boundary from the M1 using synthetic material. Keep unqualified review and lane contexts manual.

## 4.5 Provision local sign-in grants and trusted operator approval

Filing slug `fleet-cli-sign-in-enroll-local-authority`

Class: judgment. Package: `packages/connector`, `packages/host-service`. Depends on 3.2 and 4.2.

Reuse the isolated local endpoint setup and its peer pins. Enroll, rotate and revoke local pair grants and operator trust pins. Show the pair, account, scope and expiry on a trusted confirmation surface. Refuse absent, stale or replayed operator approval before sign-in starts. Leave assistance disabled if the confirmation surface cannot be qualified.

## 5.1 Route an authorized assisted attempt

Filing slug `fleet-cli-sign-in-route-authorized-attempt`

Class: judgment. Package: `packages/contract`, `packages/sidecar`, `packages/connector`. Depends on 4.1 through 4.5.

Reuse the operator-only request boundary and current member authority. Persist default path and helper as preferences. Wire the independent operator authorization to an expiring one-use attempt and route typed status only. Require both endpoints to check the same intended pair and scope. Prove retries and late replies reconcile one attempt without repeating login; host and web payloads never carry provider material.

## 5.2 Open assisted sign-in from Fleet Health

Filing slug `fleet-health-assisted-cli-sign-in-pilot`

Class: judgment. Package: `apps/web`, `packages/sidecar`. Depends on 2.4, 5.1, CAI-4363 and per-context qualification.

Reuse Fleet Health, existing settings surfaces and typed attempt results. Let the operator review the chosen pair and scope, authorize, follow progress, and request cancellation. Leave manual help accessible on failure or when a peer cannot be verified. Enable only the provider and direction whose authorized live M1 and member-b pilot verifies the expected target account. Roll back by disabling assistance and revoking local grants.
