import type { AgentFeedStatusMessage, AgentStateMessage } from "./generated/types.ts";

export const MAX_SLASH_COMMANDS = 500;
export const SLASH_COMMAND_NAME_PATTERN = "^/[A-Za-z0-9_.:-]{1,128}$";
export const SLASH_COMMAND_DESCRIPTION_PATTERN = "^[^\\r\\n]{0,240}$";
// Codex owns these names in codex-rs/tui/src/slash_command.rs (rust-v0.177.3), including aliases.
export const CODEX_SLASH_COMMANDS = [
  "/model", "/presets", "/daybreak", "/ide", "/permissions", "/keymap", "/vim", "/setup-default-sandbox",
  "/experimental", "/approve", "/memories", "/skills", "/import", "/hooks", "/review", "/rename", "/new",
  "/archive", "/delete", "/resume", "/fork", "/worktree", "/app", "/init", "/compact", "/config", "/recap",
  "/plan", "/voice", "/goal", "/agents", "/dot", "/side", "/btw", "/copy", "/export", "/raw", "/tui",
  "/diff", "/mention", "/status", "/daemon", "/rc", "/remote", "/warnings", "/cd", "/pwd", "/cwd", "/usage",
  "/debug-config", "/title", "/statusline", "/theme", "/pets", "/pet", "/mcp", "/apps", "/plugins", "/logout",
  "/quit", "/exit", "/feedback", "/rollout", "/ps", "/stop", "/clean", "/clear", "/test-approval", "/subagents",
  "/debug-m-drop", "/debug-m-update", "/approvals",
] as const;
export type SlashCommand = NonNullable<AgentStateMessage["slashCommands"]>[number];
export type MachineSlashCommands = NonNullable<AgentFeedStatusMessage["slashCommands"]>;
