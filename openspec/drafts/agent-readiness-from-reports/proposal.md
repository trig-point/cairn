## Why

On a fresh Windows install an agent could sign in, but Cairn would not send the first Chat prompt when it did not recognize the ready screen. CAI-4594 stays open until both Claude Code and Codex pass the installed browser path on an unfamiliar ready layout. The additive reporting change does not fix that defect.

## Proposed scope

- Replace positive layout matching with qualified reports only where Cairn can prove that it is safe to type. Qualify the first browser Chat prompt separately from a first brief at launch.
- Confirm prompt start from an attributable report and keep uncertain writes pending without resending.
- Migrate callers to Cairn before removing direct herdr agent calls or herdr state hooks. Preserve existing-pane and non-agent operations until their replacements are proved.
- Refuse automation input to unmanaged agents only after deployed migration and verified observation coverage. Human input remains available.

This is a proposal and design draft, not an active OpenSpec change. Write the normative deltas and tasks after the fresh-sign-in receipts from task 1.4 exist. The [design](design.md) lists the unresolved gates.
