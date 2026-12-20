## Status

Planning draft only. Write the OpenSpec deltas and implementation tasks after [capture 1.4](../../changes/create-agents-through-cairn/tasks.md) lands its versioned receipt matrix. Do not dispatch cutover work from this draft. None of the open questions is resolved by the two isolated macOS captures.

## Direction

Keep vendor hooks, the status line and per-launch configuration. Keep the real terminal and human access; no ACP, stream-json or editing user settings. Build on [the additive reporting change](../../changes/create-agents-through-cairn/design.md), without assuming its reporting or observation records authorize input.

Use controlled test mode before public cutover. CAI-4594 closes only after Claude Code and Codex each pass the affected Windows installed browser journey. A qualified first brief at launch may solve a separate relay case; it does not fix browser Chat. Keep unsupported launches on the legacy path. Start any enforcement observation window only after deployment and a direct-call audit prove coverage; the additive counters alone cannot establish it.

## Open questions from the second review

### 1. Which Windows managed launches can produce trusted evidence?

What is the supported sign-in flow, including whether it must happen outside managed start? Who produces verified Windows occurrence proof, and how does Codex keep a trusted profile when reporting is enabled? The [connector executor](../../../packages/connector/src/actions/executor.ts#L2696) refuses confirmed signed-out Claude Code and [Codex](../../../packages/connector/src/actions/executor.ts#L2725). It [limits pinned Codex to macOS](../../../packages/connector/src/actions/executor.ts#L2645) and [excludes Windows from marked process proof](../../../packages/connector/src/actions/executor.ts#L3058); the [unmarked sample](../../../packages/connector/src/actions/executor.ts#L2396) is not proof. The [Codex verifier](../../../packages/connector/src/codex-profile-launch.ts#L204) requires a hookless profile. Keep those gates until there is a separately specified and tested path. A stock CLI timing receipt is not managed qualification.

### 2. What proves the installed browser defect is fixed before release?

How will the installed test use the original failing viewport or a demonstrated equivalent and prove the old guard fails and the new path succeeds on the same ready canvas? The [browser journey](../../../packages/journeys/test/installed-spawn.test.mts#L287) starts with no brief and sends its first Chat prompt, waiting for a reply. It runs a [separate CLI leg](../../../packages/journeys/test/installed-spawn.test.mts#L298), and the [Windows CLI support](../../../packages/journeys/support/install-windows.mts#L655) uses a stand-in. The browser start, first Chat submission and reply on an unfamiliar ready layout must pass for both agents on a fresh Windows install; a launch argument or a later prompt cannot count. How do per-kind evidence and controlled testing gate public enablement without a test depending on the release it gates? Record signed-out startup, relay one-submission and abandoned sign-in separately. Do not mark either kind fixed without its browser receipt or declare the release gate passed without both.

### 3. What proves the human draft is empty at the last write?

What evidence independent of the layout being replaced establishes that a person has not typed a draft or opened an answer gate? [Sessionless Codex](../../../packages/sidecar/src/feed/mapping.ts#L219) requires an empty-composer read. [Claude Code's baseline](../../../packages/connector/src/actions/claude-prompt-input.ts#L41) also needs one, and an unconfirmed composer [refuses the write](../../../packages/connector/src/actions/executor.ts#L2095). A report that the model is idle does not answer this. Require a safe proof or keep the guarded path; prove zero automated bytes with a human draft or a menu on the same layout used in the positive case.

### 4. Who proves no invalidating report was missed?

What records an attempted submission or blocker report before the send, and what denies authorization when a gap cannot be ruled out? A live socket and wrapper cannot prove the reducer saw all invalidations. Today the [last-write guard](../../../packages/connector/src/actions/executor.ts#L2090) checks the actual pane. Test a lost invalidation, recovered transport and no subsequent report; the old ready fact cannot authorize a write. Keep legacy guards where the vendor cannot support sufficient proof.

### 5. What authorizes a first brief passed at launch before vendor execution?

What is the pre-execution admission decision and actual release boundary for a one-shot brief, and where do both observation and refusal see it? A receipt after exec cannot authorize an earlier handoff. The [relay](../../../packages/sidecar/src/spawn-relay.ts#L138) currently waits and claims a lease before delivery. The [Codex profile code](../../../packages/connector/src/codex-profile-launch.ts#L277) retains invocation flags for resume, so one-shot brief data must not enter persistent flags or recovery. If a qualified path cannot prove authorization, one submission and no delayed submission after abandonment, keep it disabled. This candidate is distinct from waiting for a report that arrives only after sign-in and before first submission.

### 6. Which prompt settlement path runs at cutover?

How will test mode select reporting-specific settlement before public activation, with delivered and pending when exact attribution is unavailable? The [current input handler](../../../packages/sidecar/src/input/index.ts#L1758) emits delivery and can settle through the legacy watch. A current, single-use event must identify the exact write before it can settle a reporting-path prompt. The old watch stays on compatibility launches; report failure or ambiguity cannot become a legacy acceptance or trigger a resend.

### 7. How do existing-pane callers migrate without losing worktree placement?

What Cairn command preserves an existing worktree pane and the no-brief path? The orchestrator uses an existing pane (`agent-config/claude/skills/orchestrator/SKILL.md:154`), and the wrapper keeps `--pane` (`agent-config/codex/cairn-tooling/lane-start.mts:264`). The [managed CLI start parser](../../../packages/cli/src/lane-start.ts#L234) requires a brief and has no pane option; [approval](../../../packages/cli/src/managed-lane-start.ts#L45) invokes `check --ticket`. Preserve these callers until the replacement is deployed and audited. Account separately for non-agent notification and workspace cleanup before removing direct herdr calls and any hooks still used for start evidence or visibility.

### 8. Which existing OpenSpec requirements must change?

How will the normative delta distinguish qualified reporting launches from compatibility launches without weakening parsed questions or leases? The [remote-agent-control inference table](../../changes/cross-machine-control-plane/specs/remote-agent-control/spec.md#L59) and [sessionless Codex rule](../../changes/cross-machine-control-plane/specs/remote-agent-control/spec.md#L70) require positive screen evidence. Its [leased prompting](../../changes/cross-machine-control-plane/specs/remote-agent-control/spec.md#L145) and [delivered/started rule](../../changes/cross-machine-control-plane/specs/remote-agent-control/spec.md#L153) allow legacy screen or working evidence for acceptance. This change must amend those existing requirements with a normative delta, not add a parallel rule that contradicts them. Reconcile creation, managed-only input and provider admission requirements against the final paths before dispatch.
