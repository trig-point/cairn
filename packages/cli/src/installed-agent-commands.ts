import { resolveAgentCliInLoginShell, type AgentCliLookup, type AgentCliResolver, type ServiceSpec } from "@cairn/host-service";
import type { SetupAgent } from "./setup-agent-types.ts";
import type { InstallRecord } from "./install-shared-types.ts";

export const AGENT_KINDS: readonly SetupAgent[] = ["claude", "codex"];
export const NO_AGENT_CLI = "Claude Code or Codex is required for the service account; neither CLI resolves";

export function canonicalAgentKinds(kinds: readonly SetupAgent[]): SetupAgent[] {
  return AGENT_KINDS.filter((kind) => kinds.includes(kind));
}

/** One discovery result keeps both service specs aligned with the saved kinds. */
export async function recordInstalledAgentKinds(record: InstallRecord, problems: string[], resolveCli: AgentCliResolver = resolveAgentCliInLoginShell,
  checking = false): Promise<{ uncertain: boolean }> {
  const lookups = await Promise.all(AGENT_KINDS.map((kind) => resolveCli(kind)));
  if (checking) {
    const uncertain = lookups.filter((lookup): lookup is Extract<AgentCliLookup, { found: false }> =>
      !lookup.found && lookup.absent !== true && lookup.deselected !== true);
    for (const lookup of uncertain) problems.push(`Could not check ${lookup.command}: ${lookup.detail}`);
    if (uncertain.length > 0) return { uncertain: true };
  }
  record.agentKinds = AGENT_KINDS.filter((kind, index) => lookups[index]?.found);
  if (record.agentKinds.length === 0) problems.push(NO_AGENT_CLI);
  return { uncertain: false };
}

export function withInstalledAgentCommands(spec: ServiceSpec, record: Pick<InstallRecord, "agentKinds">): ServiceSpec {
  const kinds = record.agentKinds;
  if (kinds === undefined || kinds.length === 0) throw new Error("installed agent kinds are missing");
  return { ...spec, agentCommands: spec.agentCommands.filter((command) => command !== "claude" && command !== "codex" || kinds.includes(command)) };
}
