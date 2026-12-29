## Why

Operators need one Settings page to choose how Claude, Codex, Muse and Antigravity authenticate for managed lanes. Keep upstream API keys on the inference gateway host so qualified members can use paid inference without holding those keys. This supersedes the host-Mac keyed lane approach in Cairn PR #2511.

The operator's goal of Dec 22, 2026 gives Settings three optional places, all feeding the inference gateway: subscription accounts, API keys, and other OpenAI-compatible endpoints. The yo gateway becomes one of those endpoints and leaves agent-config.

## What Changes

This is the full design. "Not scheduled" below names the parts that nobody builds now.

- Add a Providers section for accounts and keys, with no saved CLI or API choice. A new Gemini lane uses the gateway whenever its machine's gateway serves Gemini.
- Use one agent adapter interface for all four kinds. Move the existing Claude and Codex CLI routes behind it with managed placement for Gemini and Muse. The operator chose Meta plan sign-in through CLIProxyAPI for the Muse gateway on Dec 26, 2026; CAI-7311 still has to verify the signed-in route and billing.
- For keyed routes other than Gemini and the paid keys that a balancer keeps, the gateway owner accepts encrypted key writes from Settings and authorizes each request for its lane or enrolled caller. Key replacement or removal closes connections using the previous generation.
- Add CLIProxyAPI v8.1.23 as the third balancer for Gemini and Antigravity CLI (`agy`), following codex-lb's install pattern. It authenticates members with machine keys and keeps its production pool, upstream Gemini API keys or the operator's Google account, in its own named Docker volume. Turning it on in the live gateway is a separate operator step.
- Once the Gemini balancer is finished, use the Claude and Codex rows to list, add, remove and re-login accounts in TeamClaude and codex-lb. The balancers own their accounts. Muse keeps one active account. Gemini pool keys are managed through CLIProxyAPI's gateway-local management API.
- Store other OpenAI-compatible endpoints in the Gemini balancer. A command on the gateway machine adds one with its key. Settings lists, renames, turns off and removes them.

## Capabilities

### New Capabilities

- `provider-settings`: Fleet provider controls, write-only API key entry, balancer account management and readiness.
- `managed-provider-lanes`: Shared adapter and launch authorization, gateway-backed API mode and qualified provider lifecycle.

### Modified Capabilities

- `user-config-resolution`: The in-flight Web V1 routing and credential rules gain a narrow exception for Settings API key entry and host-side inference authentication.

## Impact

The sidecar and connector use the same route, billing and launch checks. The CAI-5241 key store and CAI-5247 gateway owner account keep their existing scope outside the Gemini V1 path. CLIProxyAPI runs as a Docker container like TeamClaude and codex-lb, through WSL Docker on a Windows gateway machine. Host and member setup register verified Antigravity executable paths through the existing services. The archived Gemini CLI change stays archived. Antigravity CLI (`agy`) runs Gemini lanes, with Gemini 4 Neon as the initial model.

## Not scheduled

Paid API keys for Claude and OpenAI through a key store, request grants and a forwarder of Cairn's own (design decisions 1 and 3) are not scheduled. The operator wants such keys, and the tasks of section 15 keep them in TeamClaude and the Gemini balancer instead. Fleet-wide provider policy, the shared adapter interface and launch authorization (tasks 3.1 and 3.2) also remain unscheduled. Managed Muse placement uses machines that report a Muse gateway and have Muse installed. `tasks.md` says for what.

## Out of scope

Review-seat endpoint selection and balancer grants from #2511 groups 1 and 2 are outside this change. Subscription review seats keep their current routes. Review seats and tools using the owner-managed keyed gateway need individual enrollment. A unified encrypted secrets store, or per-request grants, needs a separate design. A Gemini key in Settings (7.34) needs no such store.
