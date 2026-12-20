## Why

Cairn needs to see what agent CLIs report before it can use those reports to replace a screen check. It also needs supported CLI commands to prompt, read and close a managed lane without changing how existing callers start agents.

## What Changes

- Capture Claude Code, Codex and Antigravity CLI events, including a fresh-sign-in receipt matrix for Claude Code and Codex.
- Add a bounded reporter and record typed facts for the current launch. Show live model, effort and reporting diagnostics when supported. Keep the existing launch values available.
- Add `cairn lane prompt`, `cairn lane read` and `cairn lane close` with one authenticated resolver. Keep existing caller routes and the separate `--pane` start form.
- Count observed automation input to known unmanaged agents, and report incomplete evidence separately. Counts do not change any input result.

This change does **not** fix CAI-4594. It changes no existing launch, readiness, prompt acceptance or refusal behaviour. It does not replace herdr hooks, turn reporting on for normal launches or change agent-config callers. The [readiness and enforcement draft](../../drafts/agent-readiness-from-reports/proposal.md) covers those changes.

## Capabilities

### New Capabilities

- `agent-state-from-records`: launch-bound receipt, typed facts, model and effort display, and reporting diagnostics.
- `managed-agent-creation`: additive lane commands and observation of managed origin. Existing managed start and non-Cairn callers remain as they are.

### Modified Capabilities

None. The existing screen inference, sessionless Codex readiness, lease, delivery and acceptance requirements in `cross-machine-control-plane` still apply. Provider selection and admission stay with `provider-settings`.

## Impact

- Contract, CLI, connector and sidecar: reporting, observation and additive lane commands.
- Web: reported model, effort and diagnostics, not input readiness.
- Test machines: sanitized receipts only. No new launch or sign-in path is qualified by this change.
