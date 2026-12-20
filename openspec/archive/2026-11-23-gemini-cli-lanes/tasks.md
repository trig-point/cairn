## Superseded implementation checklist

CAI-4447 replaces this checklist. Use the [provider settings tasks](../../changes/provider-settings/tasks.md) and their [supersession mapping](../../changes/provider-settings/tasks.md#supersession-and-filing-notes) for all build work. This change has no dispatchable tasks.

The original checklist remains in this file's history at `d3f402cf32e9e6605695f89991a9a6dc4abfd96b`.

The proof rules below are historical as well.

## Build proof rules

The estimates include hand-written source and tests. For each proof above, extend the existing test file at the lowest boundary that observes the result. Give each new case its six-field `Tests:` line and local red flip. Each PR body also carries a `Source-growth:` line naming the Gemini lane behaviour it adds, and a `Properties:` line. Follow the [per-package test-line cap](../../changes/ci-and-codebase-diet/specs/guardrails/spec.md#requirement-line-counts-go-down-unless-the-pr-says-why). Every new child-process launch sets `windowsHide: true` last, or carries an allowance entry. Wait on observable events, never a fixed sleep. Use an operator check for visible UI. Smoke the first real crossing (the `gemini` executable, herdr, the keychain) on the M1 in a scratch HOME, never with a real credential, and keep only safe status output. Tasks 1.1 and 4.1 are the only ones that use a real key, and they record no key material. During the freeze, each build ticket needs its own approved allowlist entry.
