## Scope

This change adds reporting and observation without changing launch routing, input readiness, prompt settlement or refusals. It does not fix CAI-4594. The separate [readiness draft](../../drafts/agent-readiness-from-reports/design.md) holds the cutover questions.

## Decisions

### 1. Capture the vendor evidence

Use vendor hooks and status line commands, not transcript parsing. Keep the real terminal. The following receipts describe particular builds and launch policies, not managed or Windows qualification.

| Kind | What the current evidence shows | Gaps |
|---|---|---|
| Claude Code [1] | PR #2386, version 2.1.332 on macOS: status line then `SessionStart` before input, neither asserting readiness. The capture includes `UserPromptSubmit`, tool activity, `PermissionRequest`, `Stop`, `PostModelSwitch`, model and effort fields, and normal `SessionEnd`. Delayed `idle_prompt` does not distinguish prose questions from ordinary replies. Native `AskUserQuestion` can be mapped locally to a distinct blocker class; `permission_prompt` alone cannot distinguish it from Bash. | Managed sign-in, startup gates, custom status-line composition, change in effort, interrupted and failed turns, abnormal exit and other builds. |
| Codex [2] | PR #2385, version 0.165.0 on macOS: no report before submission; then `SessionStart` and `UserPromptSubmit`. Tool and permission hooks arrived; Escape at approval emitted `Interrupt`. Model updates on the next turn. Normal `SessionEnd` did not carry model. | The isolated run used a hook-trust override and does not qualify a managed profile. No live effort, structured question, exact write attribution or other build or platform is proved. |
| Gemini (Antigravity CLI) [3] | Public example lists `conversation_id`, model and effort and an `agent_state: idle` reading. Reuse provider-settings captures, then record verified fields in 1.3. | Per-launch configuration, the timing of readings and all other event shapes are unverified until captured. |
| Muse | No report source; its behaviour is unchanged. | No new adapter in this change. |

[1] Anthropic, Claude Code Docs, "Hooks reference", Hook events (including StopFailure); "Customize your status line", Available data and When the status line updates.

[2] OpenAI, Codex Docs, "Hooks", Hook events (including Interrupt) and Common input fields.

[3] Google Antigravity Docs, Antigravity CLI, "Status line customization", Custom status line scripting.

The checked-in PR #2386 and #2385 payloads complete 1.1 and 1.2. Recorder order is not vendor dispatch order. Task 1.4 adds `fresh-sign-in-events.jsonl` and `fresh-sign-in-receipts.md` under `packages/connector/test/fixtures/fresh-sign-in/`. The matrix names each kind, test platform, exact CLI version and launch policy, including isolated versus existing managed policy. For each applicable policy, capture runs with and without a launch brief through successful and abandoned sign-in; mark each outcome pass, fail or unsupported and link it to sanitized evidence. Record events before, during and after sign-in and trust/first-run screens, actual acceptance of input, whether `SessionStart` follows that point, and whether the vendor takes the launch brief with its matching submit event. Use only the Windows and macOS test machines, never a fleet host or the orchestrator's machine. If a managed route refuses signed-out start or is unavailable, record that outcome; do not bypass it. Include interruption or failure evidence when reproducible, otherwise mark it unverified.

### 2. Per-launch receipt and trust limits

Keep launch configuration off by default. Only qualified opt-in test launches may use the vendor's per-launch hooks or status command, without editing user settings. Claude Code composes into the single verified settings file only if that existing policy permits it. The pinned Codex managed launch verifier still requires a hookless profile; an isolated receipt can test the source without changing that verifier, the separate profile installer or hook trust. Antigravity reuses the existing Gemini kind, registration, conversation binding and admission from provider-settings, not a new kind or route. A status wrapper preserves the user's existing command and output or keeps the built-in display. If the reporter goes missing, the wrapper still succeeds silently.

Task 3.2 mints the fresh opaque receipt value and injects it into the launch child's private environment only on qualified opt-in tests; 3.7 uses that producer for Antigravity. Task 2.3 defines and verifies the carrier at the access-controlled local connector socket against current launch and process evidence, separate from the stable feed ID. Keep the value out of argv, diagnostics, persisted reports and the uplink; any verifier needed for restart belongs in private connector state. For replay, match the stored occurrence, root session and source position to the current verified process on the new connection. Drop replaced launches, unrelated sessions and subagents. Where the process or root cannot be proved, accept no fact as bound. Task 7.4 reuses already proven POSIX managed process evidence only; it adds no Windows launch proof or pre-execution input grant.

Task 3.6 can map sanitized Antigravity fixtures without a launch. Task 3.8 verifies live receipts and Fleet display only after 3.7 proves opt-in status-line injection and matching current-process and root-conversation evidence on an already qualified private provider-settings route. Until then live reporting stays unsupported.

This binds cooperative reporter traffic to one occurrence and rejects mistakes and stale traffic from a previous launch. It does not authenticate against arbitrary code running as the same OS user, which may inspect or inherit the environment. A report or launch receipt is not authority to send input, change a profile or prove a human did not type.

The reporter reads at most 64 KiB per attempt and sends at most a 4 KiB normalized frame. Per the Nov 27 operator decision, the default budget is 500 ms from command entry, excluding Node startup. A shorter configured call limit counts from the same entry time. The reporter does not retry, wait for durable writes, or make permission decisions. The report budget does not apply to the user's status command. Unreadable and oversized inputs count in fixed buckets when the socket is available. Failures never block the agent.

Persist and forward only typed launch and root-session references, kind, vetted CLI version and event name or fixed bucket, source position, integrity status and vetted observed facts. A matching tool name may be used locally to map a blocker class; never store or forward raw hook input, tool names or data, prompt or reply text, paths, environment, credentials or status-line output.

### 3. Ordered facts, not a readiness feed

Store the current reading and source position independently per fact and current launch/root session. Use source or causal order where verified, not recorder append order. A model update cannot clear an activity or blocker fact. Replace the session only on valid root-session evidence; retire replaced launches, ignore replays and reconcile reconnects against the verified live occurrence. Unknown input, gaps and unreadable receipt state cannot create a current fact. For an interrupted or failed turn, record the qualified event if present and do not turn missing `Stop`, silence or recovered transport into idle. If later evidence is absent or cannot be ordered, show the gap; do not synthesize completion.

Reporting can describe interruptions, stops, permissions and submissions, but no consumer uses those observations to set readiness, clear a safety veto or settle a prompt. A heartbeat, wrapper presence or healthy socket does not prove a continuous report stream. Ship no reporting lease for write authorization.

Publish verified model and effort independently. Use a current reported value when available, a verified value from this launch marked at start when no live source exists, and the existing requested/observed/unknown fallback otherwise. A last received value is not live if its source or per-fact order cannot be verified. Keep display observations separate from the existing launch fields and restart inputs; omit unsupported additions on older peers. Fleet diagnostics distinguish generic receipt errors, unknown vendor shapes and unverified versions.

### 4. Add lane commands without moving callers

Reuse the authenticated connector/sidecar route and current fleet roster. Only bare names require a complete authorized fleet view to prove uniqueness. Exact stable IDs require a verified target; exact `<nodeId>/<laneName>` needs only the named node to be current. Resolve the node, pane and verified occurrence again before action. Resolution identifies a target, not permission.

Prompt uses the existing automation origin, composer guard, lease and dispatch, with no implicit takeover. Return the existing delivered, pending and accepted outcomes; do not copy takeover from the setup helper.

Only an authenticated operator authorized for the target may read or close a verified managed occurrence. Member or lane credentials and loopback alone do not grant access; keep the member lane allowlist unchanged. Read reuses the bounded recent-pane reader behind that check and returns no text if the target changes. It does not claim a lease.

Close delegates to the existing [Remote agent kill](../cross-machine-control-plane/specs/remote-agent-control/spec.md#remote-agent-kill) admission and settlement, not a bare pane close. It uses the session lease or the occurrence lease for a sessionless target. If another client holds it, the operator must explicitly request takeover through the existing governed path. Recheck the exact target and lease before the write. A daemon acknowledgement is progress only; report pane closure, agent death and surviving children separately using the existing kill outcomes. Do not touch worktrees.

Do not edit or remove the existing agent-config caller routes in this change. In particular, retain the separate no-brief `--pane` start path and the `check --ticket` adapter. Do not replace a visible existing pane with a new spawn.

### 5. Count without refusing

Observe current automation requests where the existing boundary can supply origin and target: prompt, raw input/keys, occurrence keys, answers, relay and restart writes. Count each request once, by input family and known managed, known unmanaged or unproven. Only a complete current lookup can establish unmanaged. A missing launch marker, unreadable store or older peer is unproven; count unanswered origin and unsupported routes separately. Do not reclassify human routes or change answer admission to fill a count. Observation must not add a blocking call, change the request result or start an enforcement window.

### 6. Existing requirements stay in force

The `cross-machine-control-plane` remote-agent-control inference table, sessionless Codex check, leased prompting and delivered/started requirements still apply unchanged. No report drives them, or overrides the parsed-question and last-write guards. Keep herdr hooks, provider launch policy and visible unparented agents unchanged. The readiness draft must amend the overlapping requirements before any behaviour changes.
