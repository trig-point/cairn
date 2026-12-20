## Why

Historical change. [Provider settings](../../changes/provider-settings/proposal.md) supersedes its Gemini CLI requirements and task plan. Use its Antigravity requirements for implementation.

Cairn starts Claude Code, Codex and Muse lanes, but not Gemini CLI lanes. Operators want Gemini lanes for Gemini 4 Neon. Today a Gemini lane can only be started by hand outside Cairn, so it shows in the fleet without a kind, is never placed on a machine, and is not watched. CAI-4402

Since June 18, 2026, Gemini CLI serves only paid Gemini API keys and Code Assist Standard or Enterprise licences, and the licences offer Gemini 3.x models only. So on Gemini CLI, Neon needs a paid API key, and the CLI's model list does not include it yet. Google's successor, Antigravity CLI (`agy`), lists Neon. The design records the sources and leaves the choice of CLI to the operator after a one-prompt check.

## What Changes

- Check first that Gemini CLI answers on `gemini-4-neon` with a paid API key. That result picks Gemini CLI or moves this change to Antigravity CLI.
- Add `gemini` as a supported agent kind in the contract, with its built-in models (Gemini 4 Neon first), no effort levels at first, its launch arguments, start refusals and slash commands. This follows the path Muse took: the kind first lands in the contract and stays refused on every launch path, and then each path is opened in its own change.
- The connector reports whether the Gemini CLI is installed and which version, starts and resumes Gemini lanes through herdr's existing `gemini` kind with a session id Cairn chooses, binds the lane to that id, and labels Gemini processes in kill reports. Machines without Gemini install and run exactly as before.
- Gemini panes are read like Claude Code and Codex panes, so a stuck start is reported and an idle lane reads as waiting.
- Managed placement accepts Gemini without an agent profile, and the spawn form offers it on machines that report the CLI, with the model field starting at Gemini 4 Neon and no effort field.
- The connector reports a Gemini sign-in reading without reading any credential. Fleet Health shows it beside Claude Code and Codex, with **Sign in yourself** help for a paid Gemini API key first and a Google account with a Code Assist licence second.
- Cairn refuses to start a Gemini lane on a machine whose reading is cleanly signed out, the same way it refuses Claude Code and Codex.
- Effort levels for Gemini, and agent-assisted Google sign-in through agent-browser, wait on operator decisions listed in the design. Each one is its own later task.

## Capabilities

### New Capabilities

- `gemini-agent-kind`: Gemini as a lane kind across the contract, the connector launch path, session identity, managed placement, kill-report labels and the spawn form.
- `gemini-fleet-sign-in`: the Gemini CLI presence and sign-in reading, the signed-out start refusal, and how Fleet Health shows them and helps the operator sign in.

### Modified Capabilities

None. The fleet health and sign-in requirements live in the unarchived `fleet-agent-cli-sign-in` change, so this change adds Gemini requirements beside them instead of editing them. That change says new CLI families show as unsupported until qualified; `gemini-fleet-sign-in` is the qualification for Gemini lane sign-in.

## Impact

- `packages/contract`: the agent-kind tables, effort, launch arguments, message table enums, start refusal codes, lane credential agent enum, the harness report, the spawn relay, and a connector protocol bump to 49. The minimum admitted protocol does not move, so members on 48 stay admitted and are never sent a Gemini start. The host deploys before members, as with every protocol bump.
- `packages/connector`: the presence probe and version, launch routes, launch flags and bypass flags, launch identity and resume, launch readback, process capture, sign-in reading.
- `packages/host-service` and `packages/cli`: the connector and herdr services list `gemini` only on machines where install found it.
- `packages/sidecar`: the default spawn kinds, managed placement, startup and idle screen reading, start refusal text, and Fleet Health lane credentials.
- `apps/web`: the spawn form, CLI names, per-kind copy, chat availability copy, slash commands, and the Fleet Health page.
- `agent-config` (later, only if the operator approves): an agent-browser site kind for Gemini Google sign-in.

CAI-4206 (agent-config profile qualification) is out of scope. Gemini as a review panel seat is CAI-4235, not this change. Showing a Gemini lane's conversation in chat, and listing its past conversations, are left for a follow-up change, as they were for Muse at first.
