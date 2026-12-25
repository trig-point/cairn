import { z } from "zod";

/** The slash commands one agent may send another; the host types `text`, never anything a caller wrote. */
export const AGENT_COMMANDS = {
  "reconnect-tools": {
    text: "/mcp reconnect cairn-corpus", name: "/mcp", args: "reconnect cairn-corpus", success: "Reconnected to cairn-corpus",
  },
} as const;

export type AgentCommandName = keyof typeof AGENT_COMMANDS;

/** How long a caller waits for the answer: longer than the host's proof wait, so the host's answer arrives. */
export const AGENT_COMMAND_REQUEST_MILLISECONDS = 90_000;

/** Claude Code writes nothing until a reconnect ends, and it allows a server this long to start (MCP_TIMEOUT). */
export const CLAUDE_MCP_START_TIMEOUT_MILLISECONDS = 30_000;

/** The occurrence a repeat names when the caller's agent list no longer shows the agent. */
export const AGENT_COMMAND_NOT_LISTED = "not-listed";

/** What the MCP tool takes: the agent by name, as the CLI does. */
export const agentCommandToolInputSchema = z.object({
  agent: z.string().min(1),
  command: z.enum(Object.keys(AGENT_COMMANDS) as [keyof typeof AGENT_COMMANDS]),
  machine: z.string().min(1).optional(),
  sendId: z.string().min(1).optional(),
});
