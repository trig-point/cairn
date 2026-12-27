import { z } from "zod";

/** Said wherever a running agent's role changes. */
export const ROLE_TOOLS_NOTE = "Its rights change now; its MCP tools only after a new start.";

/** What the MCP tool takes: the agent by name, as the CLI does. There is no role: only Orchestrator. */
export const directorRoleToolInputSchema = z.object({
  agent: z.string().min(1),
  action: z.enum(["set", "clear"]),
  machine: z.string().min(1).optional(),
});
