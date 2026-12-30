import { z } from "zod";
import { isValidAgentName } from "./agent-name.ts";
import { isGatewayKeyNodeId } from "./fleet/gateway-keys.ts";

export const directorAgentStopToolInputSchema = z.strictObject({
  agent: z.string().refine(isValidAgentName, "Give a valid agent name."),
  machine: z.string().refine(value => isGatewayKeyNodeId(value) && value.trim() === value, "Give a machine ID.").optional(),
  withLanesLeft: z.boolean().optional(),
});

export type DirectorAgentStopToolInput = z.infer<typeof directorAgentStopToolInputSchema>;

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
