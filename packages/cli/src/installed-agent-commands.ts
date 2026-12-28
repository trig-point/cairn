import { agentCliExecutableFor, SETUP_AGENT_KINDS } from "@cairn/contract";
import { resolveAgentCliInLoginShell, type AgentCliLookup, type AgentCliResolver, type ServiceSpec } from "@cairn/host-service";
import { requiredAgentKinds, type SetupAgent } from "./setup-agent-types.ts";
import type { InstallRecord } from "./install-shared-types.ts";

export const AGENT_COMMANDS: readonly string[] = SETUP_AGENT_KINDS.map(agentCliExecutableFor);
export const NO_AGENT_CLI = "Claude Code, Codex or Gemini is required for the service account; no CLI resolves";

export function canonicalAgentKinds(kinds: readonly SetupAgent[]): SetupAgent[] {
  return SETUP_AGENT_KINDS.filter((kind) => kinds.includes(kind));
}

/** A recorded Gemini stays while another agent is found, so that a lookup without agy never changes the installed connector. */
export function keepRecordedGemini(found: readonly SetupAgent[], recorded: readonly SetupAgent[] | undefined): SetupAgent[] {
  const kept = found.length > 0 && recorded?.includes("gemini") === true;
  return SETUP_AGENT_KINDS.filter((kind) => found.includes(kind) || kept && kind === "gemini");
}

/** One discovery result keeps both service specs aligned with the saved kinds. */
export async function recordInstalledAgentKinds(record: InstallRecord, problems: string[], resolveCli: AgentCliResolver = resolveAgentCliInLoginShell,
  checking = false): Promise<{ uncertain: boolean }> {
  const lookups = await Promise.all(SETUP_AGENT_KINDS.map((kind) => resolveCli(agentCliExecutableFor(kind))));
  const found = SETUP_AGENT_KINDS.filter((kind, index) => lookups[index]?.found);
  if (checking) {
    const uncertain = lookups.filter((lookup): lookup is Extract<AgentCliLookup, { found: false }> =>
      !lookup.found && lookup.absent !== true && lookup.deselected !== true
      && (lookup.command !== agentCliExecutableFor("gemini") || found.length === 0));
    for (const lookup of uncertain) problems.push(`Could not check ${lookup.command}: ${lookup.detail}`);
    if (uncertain.length > 0) return { uncertain: true };
  }
  record.agentKinds = keepRecordedGemini(found, record.agentKinds);
  if (found.length === 0) problems.push(NO_AGENT_CLI);
  return { uncertain: false };
}

export function withInstalledAgentCommands(spec: ServiceSpec, record: Pick<InstallRecord, "agentKinds">): ServiceSpec {
  const kinds = record.agentKinds;
  if (kinds === undefined || kinds.length === 0) throw new Error("installed agent kinds are missing");
  const commands = spec.agentCommands.filter((command) => command !== "claude" && command !== "codex" || kinds.includes(command));
  // antigravityPaths already put agy's folder on PATH. Windows has none, so there a sole agy is looked up like the others.
  const lookUpAgy = requiredAgentKinds(kinds).includes("gemini") && spec.antigravityPaths === undefined;
  return { ...spec, agentCommands: lookUpAgy ? [...commands, agentCliExecutableFor("gemini")] : commands };
}
