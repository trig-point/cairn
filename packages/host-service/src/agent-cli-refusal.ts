import type { AgentCliLookup } from "./agent-cli-lookup.ts";
import type { ServiceResult } from "./service.ts";

export function agentCliRefusal(name: string, lookups: readonly AgentCliLookup[]): Extract<ServiceResult, { reason: "agent-cli-unresolved" }> | undefined {
  const unresolved = lookups.filter((lookup) => !lookup.found);
  if (unresolved.length === 0) return undefined;
  const commands = unresolved.map((lookup) => lookup.command);
  const details = unresolved.map((lookup) => `${lookup.command} (${lookup.detail})`);
  return {
    outcome: "refused", name, reason: "agent-cli-unresolved", commands,
    message: commands.includes("docker")
      ? `Could not resolve ${commands.join(", ")}`
      : `could not resolve ${details.join(", ")}; refusing to write ${name} with a PATH that lacks it`,
  };
}
