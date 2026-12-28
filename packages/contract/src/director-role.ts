import { z } from "zod";

/** Said wherever a running agent's role changes. */
export const ROLE_TOOLS_NOTE = "Its rights change now; its hooks and MCP tools wait for a restart.";

export const directorPaneSizeToolInputSchema = z.object({
  agent: z.string().min(1),
  action: z.enum(["read", "keep", "release"]),
  machine: z.string().min(1).optional(),
});

export const directorCrewToolInputSchema = z.object({
  crew: z.string().min(1),
  action: z.enum(["add", "remove"]),
});

/** What the MCP tool takes: the agent by name, as the CLI does. There is no role: only Orchestrator. */
export const directorRoleToolInputSchema = z.object({
  agent: z.string().min(1),
  action: z.enum(["set", "clear"]),
  machine: z.string().min(1).optional(),
});
