# Claude Code reporting capture

Claude Code `2.1.332`, macOS, one interactive session in an empty temporary directory. [The capture](claude-2.1.332-macos.jsonl) contains all 38 JSON payloads delivered to the configured commands, plus 11 driver markers. `seq` numbers records in the order the recorder appended them, not the order Claude Code dispatched concurrent hooks. `source` distinguishes hook stdin, status line stdin, and driver actions.

## What arrived

| Sequence | Action and receipts |
| --- | --- |
| 1-3 | Started without a prompt. The status line sent `model.id` and `effort.level`, then the `SessionStart` hook sent `source: "startup"` and `model`. Neither payload explicitly says the input is ready. More than 70 seconds without input produced no `Notification`. The first prompt submitted successfully at 5. |
| 4-10 | Sent a plain prompt. `UserPromptSubmit` echoed it, `MessageDisplay` carried the reply, and `Stop` marked the turn end. After about a minute without input, `Notification` reported `idle_prompt`. |
| 11-22 | Requested a harmless Bash call. `PreToolUse` and `PermissionRequest` preceded the delayed `permission_prompt` notification. Approved the call once and captured stdout in `PostToolUse`. |
| 23-28 | Asked for the prose reply `Can I use blue?`. No question-specific notification arrived: `Stop` and `MessageDisplay` carried the question, and the only notification was the same delayed `idle_prompt` as for the ordinary reply. |
| 29-40 | Asked for the native `AskUserQuestion` form. `PermissionRequest` named `AskUserQuestion`, followed by the same `permission_prompt` matcher as Bash. `PostToolUse` recorded the selected answer. |
| 41-45 | Sent `/model haiku` and confirmed the switch. `PreModelSwitch` and `PostModelSwitch` reported `from_model` and `to_model`; the next status line carried the new `model.id` and the unchanged low effort. |
| 46-49 | Sent `/exit`. A final status line arrived before `SessionEnd` with `reason: "prompt_input_exit"`. The PTY process then exited with status 0. |

All requested interactions were raised. This run does not establish readiness during sign-in or trust prompts, and it does not cover abnormal exits or managed launches.

## Launch arguments

`--settings` accepted an inline JSON object as one argument and applied both the hook commands and the status line command. The terminal wrapper was `/usr/bin/script -q /dev/null`. The Claude Code arguments were:

```sh
claude --setting-sources project --settings "$SETTINGS_JSON" \
  --strict-mcp-config --mcp-config '{"mcpServers":{}}' \
  --permission-mode default --model sonnet --effort low --tools Bash,AskUserQuestion
```

`SETTINGS_JSON` was the compact JSON serialization of this object. The Node executable and temporary recorder paths are shown as placeholders.

```js
const events = (
  "SessionStart Setup UserPromptSubmit UserPromptExpansion PreSkillShellCommand " +
  "PreToolUse PermissionRequest PermissionDenied PostToolUse PostToolUseFailure " +
  "PostToolBatch Notification MessageDisplay SubagentStart SubagentStop TaskCreated " +
  "TaskCompleted Stop StopFailure TeammateIdle InstructionsLoaded ConfigChange CwdChanged " +
  "DirectoryAdded FileChanged WorktreeCreate WorktreeRemove PreCompact PostCompact " +
  "PreModelSwitch PostModelSwitch Elicitation ElicitationResult SessionEnd"
).split(" ");
const command = (source) => ({
  type: "command",
  command: `"${NODE_EXECUTABLE}" "${CAPTURE_SCRIPT}" ${source}`,
});
const settings = {
  hooks: Object.fromEntries(events.map(event => [event, [{ hooks: [command("hook")] }]])),
  statusLine: command("statusLine"),
  permissions: { ask: ["Bash"], allow: [] },
};
```

The recorder read each command's JSON from stdin. Hook commands returned no output; the status line command returned `probe status`. The launch set `TERM=xterm-256color` and `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` and cleared nested-session markers and cloud-provider mode flags. No user settings file was edited. User settings were excluded, so this does not verify how an injected status line combines with a user's own command.

## Scrubbing

The fixture keeps the payload keys, types, and ordering. Local paths were replaced with synthetic paths, and session, prompt, turn, message, and tool-use IDs with stable synthetic IDs. Generated session names, tool descriptions, question headers and option descriptions, and unrequested reply and tool summary text were replaced with `<redacted>`. The only free text kept is the test prompts, their requested text, and Claude Code's fixed notification text. The fixture includes no credentials, account identifiers, email addresses, or user-named home paths.
