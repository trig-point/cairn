# Codex hook capture

Captured from an interactive `codex-cli 0.165.0` session on macOS (M5),
started without an initial prompt. `events.jsonl` contains all 28 hook
invocations in arrival order. `sequence` and `payload` are recorder fields;
each `payload` is Codex's stdin JSON after scrubbing.

## Launch override

Started `codex --no-daemon --no-alt-screen --sandbox read-only --ask-for-approval on-request`
from a throwaway workspace with `CODEX_HOME` set to a fresh subdirectory.
Appended the seven local gateway overrides as separate `-c` arguments, then
the following report arguments. The gateway values are omitted.

```text
-c features.hooks=true
--dangerously-bypass-hook-trust
-c hooks.<Event>=[{hooks=[{type="command",command="\"<node>\" \"<scratch>/record.mts\"",timeout=3}]}]
```

The last pair was repeated for `SessionStart`, `SessionEnd`, `UserPromptSubmit`,
`PreToolUse`, `PermissionRequest`, `PostToolUse`, `PreModelRequest`,
`PostModelRequest`, `Stop`, `Interrupt`, `PreCompact`, `PostCompact`,
`SubagentStart`, and `SubagentStop`. `<node>` and `<scratch>` replace local
absolute paths. The only configured command appended stdin to a private file
and returned `{}`. The trust override was scoped to the isolated launch;
this run did not test persisted trust. A control run with the same gateway flags
and no report arguments answered the plain prompt and exited with
no recorder output. The user's `config.toml` was unchanged in both runs.

## Observed sequence

| Sequence | Action and hook evidence |
| --- | --- |
| Before 1 | The composer was visible and accepted typing, but the recorder received nothing before the first submission. `SessionStart` (`source: startup`) arrived just before the first `UserPromptSubmit`, not when the composer first appeared. These hooks did not signal first-prompt readiness in this run. |
| 2 to 5 | Plain prompt: `UserPromptSubmit`, model request pair, `Stop`. |
| 6 to 13 | Sandboxed `printf`: `PreToolUse` and `PostToolUse` between two model requests, then `Stop`. |
| 14 to 19 | Escalation request: `PermissionRequest` after `PreToolUse`. Pressing Escape at the approval prompt produced `Interrupt`; the command was not approved. |
| 20 to 23 | The prose question appeared in `Stop.last_assistant_message`. There was no separate question event. A structured question dialog was not exercised. |
| Between 23 and 24 | `/model` switched `gpt-6.2-sol` to `gpt-6.2-astra`. No hook arrived at the switch. |
| 24 to 27 | The next `UserPromptSubmit`, model request pair, and `Stop` all reported `model: gpt-6.2-astra` under the same session ID. The hook field updates on the next turn. |
| 28 | `/exit` produced `SessionEnd` with `reason: other` and no `model`; the process exited 0. |

## Existing profile adapter and scrubbing

CAI-4199 registers a persistent `PreToolUse` hook in the user's `$CODEX_HOME/hooks.json`
when installing a profile that requires it. It reads the user's `config.toml`
without rewriting it. See `hooksPath` and `qualify` in
[`codex-profile.ts`](../../../src/codex-profile.ts). The profile adapter is
not the per-launch reporting path; the capture did not invoke it.

Replaced the working directory, transcript path, and session, turn, and tool
call IDs with synthetic values, preserving repeated IDs. Checked the remaining
text against the test prompts, replies, commands, and known field values.
No credentials, account IDs, email addresses, or real home paths are included.
Raw terminal output, transcripts, and gateway values are not part of the fixture.
