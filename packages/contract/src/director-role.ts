import { z } from "zod";

/** What the MCP tool takes: the agent by name, as the CLI does. There is no role: only Orchestrator. */
export const directorRoleToolInputSchema = z.object({
  agent: z.string().min(1),
  action: z.enum(["set", "clear"]),
  machine: z.string().min(1).optional(),
});
