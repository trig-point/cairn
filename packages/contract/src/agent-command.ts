/** The slash commands one agent may send another; the host types `text`, never anything a caller wrote. */
export const AGENT_COMMANDS = {
  "reconnect-tools": {
    text: "/mcp reconnect cairn-corpus", name: "/mcp", args: "reconnect cairn-corpus", success: "Reconnected to cairn-corpus",
  },
} as const;

export type AgentCommandName = keyof typeof AGENT_COMMANDS;

/** Claude Code writes nothing until a reconnect ends, and it allows a server this long to start (MCP_TIMEOUT). */
export const CLAUDE_MCP_START_TIMEOUT_MILLISECONDS = 30_000;
