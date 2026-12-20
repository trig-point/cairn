import { isValidAgentName, SUPPORTED_AGENT_KINDS } from "@cairn/contract";
import { isGatewayKeyNodeId } from "@cairn/contract/fleet";

export function spawnLogTarget(nodeId: unknown, kind: unknown, name: unknown) {
  return {
    nodeId: typeof nodeId === "string" && isGatewayKeyNodeId(nodeId) ? nodeId : null,
    kind: SUPPORTED_AGENT_KINDS.find(supported => supported === kind) ?? null,
    name: typeof name === "string" && isValidAgentName(name) ? name : null,
  };
}

export function isWebSpawnConnection(context: { laneNodeId?: string; setupHostCurrent?: () => boolean }): boolean {
  return context.laneNodeId === undefined && context.setupHostCurrent === undefined;
}

export function spawnLogRequestId(value: unknown): string {
  return typeof value === "string" && /^web-spawn-[1-9][0-9]{0,15}$/u.test(value) ? value : "unrecognized";
}

export function logWebSpawn(diagnostics: (message: string) => void, event: "request" | "outcome", fields: object): void {
  try {
    diagnostics(`${new Date().toISOString()} web spawn ${event} ${JSON.stringify(fields)}`);
  } catch {
    // A log sink failure must leave the spawn and its reply intact.
  }
}
