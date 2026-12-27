import { createContext } from "react";

import type { AgentRestartsClient, MachineRestarts, SwitchAct } from "../../../shared/fleet/agent-restarts.ts";

export const AgentRestartsContext = createContext<AgentRestartsClient | undefined>(undefined);

export const notBackKey = (nodeId: string) => ["fleet", "agents-not-back", nodeId];

/** A silent machine is a failed request, so the list already held is kept. */
export async function askRestarts(request: AgentRestartsClient | undefined, nodeId: string, dismiss?: string,
  act?: SwitchAct): Promise<MachineRestarts> {
  if (request === undefined) throw new Error("Not connected");
  const reply = await request(nodeId, dismiss, act);
  if (reply.state === "no-answer") throw new Error(reply.reason ?? "no answer");
  return reply;
}
