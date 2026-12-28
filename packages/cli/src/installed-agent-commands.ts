import { agentCliExecutableFor, SETUP_AGENT_KINDS } from "@cairn/contract";
import { resolveAgentCliInLoginShell, type AgentCliLookup, type AgentCliResolver, type ServiceSpec } from "@cairn/host-service";
import { requiredAgentKinds, type SetupAgent } from "./setup-agent-types.ts";
import type { InstallRecord } from "./install-shared-types.ts";

export const AGENT_COMMANDS: readonly string[] = SETUP_AGENT_KINDS.map(agentCliExecutableFor);
export const NO_AGENT_CLI = "Claude Code, Codex or Gemini is required for the service account; no CLI resolves";

export function canonicalAgentKinds(kinds: readonly SetupAgent[]): SetupAgent[] {
  return SETUP_AGENT_KINDS.filter((kind) => kinds.includes(kind));
}

/** The failed lookups that leave open which agents are here. agy's counts only when no agent was found. */
export function openAgentLookups(lookups: readonly AgentCliLookup[], found: readonly SetupAgent[]): Extract<AgentCliLookup, { found: false }>[] {
  return lookups.filter((lookup): lookup is Extract<AgentCliLookup, { found: false }> =>
    !lookup.found && lookup.absent !== true && lookup.deselected !== true
    && (lookup.command !== agentCliExecutableFor("gemini") || found.length === 0));
}

// One discovery result keeps both service specs aligned with the saved kinds. Gemini is recorded only when it is alone:
// the release before refuses a record that names it, and a machine with Claude Code or Codex must be able to go back.
export async function recordInstalledAgentKinds(record: InstallRecord, problems: string[], resolveCli: AgentCliResolver = resolveAgentCliInLoginShell,
  checking = false): Promise<{ uncertain: boolean }> {
  const lookups = await Promise.all(SETUP_AGENT_KINDS.map((kind) => resolveCli(agentCliExecutableFor(kind))));
  const found = SETUP_AGENT_KINDS.filter((kind, index) => lookups[index]?.found);
  const kinds = requiredAgentKinds(found);
  // A failed lookup of Claude Code or Codex must not leave Gemini as the only agent.
  if (checking || kinds.includes("gemini")) {
    const open = openAgentLookups(lookups, found);
    for (const lookup of open) problems.push(`Could not check ${lookup.command}: ${lookup.detail}`);
    if (open.length > 0) return { uncertain: true };
  }
  record.agentKinds = kinds;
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
