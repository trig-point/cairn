import { posix } from "node:path";
import { resolveServiceAgentCli, type AgentCliLookup, type AgentCliResolution } from "./agent-cli-lookup.ts";
import { programPastLaunchShim } from "./agent-launch-shim.ts";
import { readLaunchdPlist } from "./launchd-plist.ts";
import { AGY_LAUNCHER_PATH_KEY, AGY_PATH_KEY } from "./antigravity-service.ts";
import type { AgentWinner, ConnectorAgentKind, ServiceSpec } from "./service.ts";

// agy is left out: antigravity-service.ts records and checks its exact path.
const AGENT_KINDS: readonly string[] = ["claude", "codex"];

/** The PATH and agent kinds a launchd definition rendered by this package gave its job. */
export type PriorAgents = Readonly<{ path: string; kinds: readonly string[] }>;

export type KeptAgentWinners =
  | Readonly<{ status: "kept"; path: string; winners: readonly AgentWinner[] }>
  | Readonly<{ status: "refused"; command: string; from?: string; to?: string; message: string }>;

/**
 * Reads PATH and installed agent kinds from a launchd definition by its plist structure, so a
 * reformatted copy reads the same. Undefined when the structure or PATH cannot be read for certain.
 */
export function launchdPriorAgents(text: string): PriorAgents | undefined {
  const variables = readLaunchdPlist(text)?.get("EnvironmentVariables");
  if (variables?.kind !== "dict") return undefined;
  const environment = new Map<string, string>();
  for (const [key, value] of variables.entries) {
    if (value.kind !== "string") return undefined;
    environment.set(key, value.value);
  }
  const path = environment.get("PATH");
  if (path === undefined || path === "") return undefined;
  const listed = environment.get("CAIRN_INSTALLED_AGENT_KINDS")?.split(",");
  // A definition from before kinds were recorded let the connector probe both.
  return { path, kinds: AGENT_KINDS.filter(kind => listed === undefined || listed.includes(kind)) };
}

/** Each selected kind the prior definition lists, looked up on the PATH that definition gave its job. */
export function priorPathLookups(prior: PriorAgents, login: readonly AgentCliLookup[]): AgentCliResolution[] {
  return login.filter(lookup => prior.kinds.includes(lookup.command) && !(!lookup.found && lookup.deselected === true))
    .map(lookup => resolveServiceAgentCli(lookup.command, { PATH: prior.path }, { searchPath: prior.path.split(posix.delimiter), collectAlternates: true }));
}

/** What a launchd definition gave its job: the PATH and any Antigravity paths. */
export function launchdRecordedEnvironment(text: string): NonNullable<ServiceSpec["recordedEnvironment"]> | undefined {
  const path = launchdPriorAgents(text)?.path;
  const variables = readLaunchdPlist(text)?.get("EnvironmentVariables");
  if (path === undefined || variables?.kind !== "dict") return undefined;
  const read = (key: string) => { const value = variables.entries.get(key); return value?.kind === "string" ? value.value : undefined; };
  const binary = read(AGY_PATH_KEY);
  const launcher = read(AGY_LAUNCHER_PATH_KEY);
  if (binary === undefined) return launcher === undefined ? { path } : undefined;
  return { path, antigravityPaths: launcher === undefined ? { binary } : { binary, launcher } };
}

/**
 * Whether a job left on its recorded PATH loses nothing it had: it keeps the lead and system folders, lists no folder
 * today's PATH dropped, and runs today's claude and codex. `earlier` is what the last install gave the connector: an agent
 * it listed that neither PATH finds any more has moved, which is not an addition.
 */
export function launchdPathStillServes(recorded: string, today: string, required: readonly string[], earlier: PriorAgents | undefined): boolean {
  const [kept, current] = [recorded.split(posix.delimiter), today.split(posix.delimiter)];
  if (!required.every(directory => kept.includes(directory))) return false;
  if (!kept.every(directory => required.includes(directory) || current.includes(directory))) return false;
  return AGENT_KINDS.every(command => {
    const now = resolveOn(command, current);
    const had = resolveOn(command, kept);
    // One of agent-config's start scripts in front still ends in the program behind it.
    const behind = now.found ? programPastLaunchShim(command as "claude" | "codex", now.executable, today) : undefined;
    const runs = (executable: string) => now.found && (executable === now.executable || behind !== undefined && posix.normalize(executable) === behind);
    if (had.found) return runs(had.executable);
    if (!now.found) return true;
    if (earlier === undefined) return false;
    if (!earlier.kinds.includes(command)) return true;
    const connector = resolveOn(command, earlier.path.split(posix.delimiter));
    return connector.found && runs(connector.executable);
  });
}

/**
 * Combines one login lookup per kind with the prior PATH lookups into the kinds an upgrade plans from.
 * A kind the prior definition lists is unknown when either read could not answer.
 */
export function connectorAgentKinds(login: readonly AgentCliLookup[], prior: PriorAgents | undefined, priorLookups: readonly AgentCliResolution[]): ConnectorAgentKind[] {
  return login.map(lookup => agentKind(lookup, prior?.kinds.includes(lookup.command) === true, priorLookups.find(read => read.command === lookup.command)));
}

function agentKind(login: AgentCliLookup, listed: boolean, prior: AgentCliResolution | undefined): ConnectorAgentKind {
  const command = login.command;
  if (!login.found && login.deselected === true) return { status: "absent", command };
  if (!listed) return login.found ? { status: "found", via: "login", lookup: loginFields(login) } : { status: "absent", command };
  if (!login.found && login.absent !== true) return { status: "unknown", command, detail: login.detail };
  if (prior === undefined) return { status: "unknown", command, detail: "the prior PATH was not read" };
  if (!prior.found && prior.absent !== true) return { status: "unknown", command, detail: prior.detail };
  const kept = prior.found ? { executable: prior.executable, alternateDirectories: (prior.alternates ?? []).map(executable => posix.dirname(executable)) } : undefined;
  if (login.found) return { status: "found", via: "login", lookup: loginFields(login), ...(kept === undefined ? {} : { prior: kept }) };
  if (!prior.found || kept === undefined) return { status: "absent", command };
  return { status: "found", via: "prior", lookup: { found: true, command, directory: prior.directory, executable: prior.executable }, prior: kept };
}

function loginFields(lookup: Extract<AgentCliLookup, { found: true }>): Extract<ConnectorAgentKind, { status: "found" }>["lookup"] {
  return { found: true, command: lookup.command, directory: lookup.directory, ...(lookup.executable === undefined ? {} : { executable: lookup.executable }),
    ...(lookup.searchPath === undefined ? {} : { searchPath: lookup.searchPath }) };
}

type KeptExecutable = NonNullable<Extract<ConnectorAgentKind, { status: "found" }>["prior"]>;

/**
 * Moves each prior winner's directory just ahead of the directory that would now win, so an
 * upgrade keeps the claude or codex the connector already ran. The competing directory stays
 * on PATH, and the executable a wrapper runs next keeps its place behind it.
 */
export function keepAgentWinners(name: string, commands: readonly string[], kinds: readonly ConnectorAgentKind[], proposedPath: string): KeptAgentWinners {
  const agents = commands.filter(command => AGENT_KINDS.includes(command));
  const before = new Map<string, KeptExecutable>();
  for (const kind of kinds) {
    if (kind.status === "found" && kind.prior !== undefined && agents.includes(kind.lookup.command)) before.set(kind.lookup.command, kind.prior);
  }
  let directories = proposedPath.split(posix.delimiter);
  const moved = new Set<string>();
  const moveBefore = (directory: string, anchor: string | undefined) => {
    directories = directories.filter(entry => entry !== directory);
    directories.splice(anchor === undefined ? 0 : directories.indexOf(anchor), 0, directory);
  };
  for (const [command, kept] of before) {
    const current = resolveOn(command, directories);
    if (!current.found || current.executable !== kept.executable) {
      moveBefore(posix.dirname(kept.executable), current.found ? current.directory : undefined);
      moved.add(command);
    }
    const next = kept.alternateDirectories[0];
    const nextNow = nextExecutable(command, directories);
    if (next !== undefined && directories.includes(next) && nextNow !== undefined && posix.dirname(nextNow) !== next) {
      moveBefore(next, posix.dirname(nextNow));
      moved.add(command);
    }
  }
  const path = directories.join(posix.delimiter);
  const winners: AgentWinner[] = [];
  for (const command of agents) {
    const kept = before.get(command);
    const refusal = kept === undefined ? undefined : keptWinnerRefusal(name, command, kept, directories);
    if (refusal !== undefined) return refusal;
    const current = resolveOn(command, directories);
    if (current.found) winners.push({ command, executable: current.executable, outcome: winnerOutcome(kept?.executable, moved.has(command)) });
  }
  return { status: "kept", path, winners };
}

function keptWinnerRefusal(name: string, command: string, kept: KeptExecutable, directories: readonly string[]): Extract<KeptAgentWinners, { status: "refused" }> | undefined {
  const from = kept.executable;
  const current = resolveOn(command, directories);
  const to = current.found ? current.executable : undefined;
  if (to !== from) return { status: "refused", command, from, ...(to === undefined ? {} : { to }), message: `${name}: ${command} would change from ${from} to ${to ?? "nothing"}` };
  // A kept wrapper may run the next executable of its name, so each one it could reach stays on PATH.
  const missing = kept.alternateDirectories.find(directory => !directories.includes(directory));
  if (missing !== undefined) return { status: "refused", command, from, message: `${name}: keeping ${from} needs ${missing} on PATH` };
  const next = nextExecutable(command, directories);
  return kept.alternateDirectories[0] === undefined || next === undefined || posix.dirname(next) === kept.alternateDirectories[0] ? undefined
    : { status: "refused", command, from, message: `${name}: keeping ${from} would change the ${command} it runs next to ${next}` };
}

function resolveOn(command: string, directories: readonly string[]) {
  return resolveServiceAgentCli(command, { PATH: directories.join(posix.delimiter) });
}

function nextExecutable(command: string, directories: readonly string[]): string | undefined {
  const found = resolveServiceAgentCli(command, { PATH: directories.join(posix.delimiter) }, { searchPath: directories, collectAlternates: true });
  return found.found ? found.alternates?.[0] : undefined;
}

function winnerOutcome(from: string | undefined, moved: boolean): AgentWinner["outcome"] {
  if (from === undefined) return "new";
  return moved ? "kept" : "unchanged";
}
