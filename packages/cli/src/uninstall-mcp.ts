import { join, posix, win32 } from "node:path";
import { parse as parseToml } from "smol-toml";
import { readOptionalText } from "./optional-text.ts";
import { cairnShaped, type ConfigScope } from "./setup-mcp.ts";
import { contains } from "./uninstall-files.ts";
import type { RetainedOwnership, StatePlan } from "./uninstall-state.ts";
import { reportUninstallCommandFailure, runUninstallTool, uninstallCommandContext } from "./uninstall-command.ts";
import { createSetupCliResolver } from "./setup-command-runner.ts";

export type AgentCli = "claude" | "codex";
export type AgentMcpRemove = (cli: AgentCli, args: readonly string[]) => Promise<number | undefined>;
/** What one agent CLI's own config file holds under cairn-corpus; `owned` is the shape setup registers. */
type McpReading = Readonly<{ cli: AgentCli; file: string; state: "absent" | "owned" | "foreign" | "unchecked" }>;
/** `remove` is set only on macOS with the real or a fake CLI runner; `unconfirmed` gains each CLI a removal could not confirm. */
export type McpPlan = Readonly<{ readings: readonly McpReading[]; remove: AgentMcpRemove | undefined; unconfirmed: AgentCli[] }>;

const NAME = "cairn-corpus";
const SERVER = `the ${NAME} MCP server`;
const REMOVE: Readonly<Record<AgentCli, readonly string[]>> = { claude: ["mcp", "remove", "--scope", "user", NAME], codex: ["mcp", "remove", NAME] };
/** The MCP registration record and the mux namespaces under the home `.cm` folder go once no Claude entry may still use them. */
export const MCP_REGISTRATION_FILE = "mcp-registration.json";
export const MCP_NAMESPACE = /^[0-9a-f]{8}$/u;

/** Where Claude or Codex keeps its user config, honouring CLAUDE_CONFIG_DIR and CODEX_HOME. */
export function configFile(cli: AgentCli, environment: Readonly<{ CLAUDE_CONFIG_DIR?: string; CODEX_HOME?: string }>, home: string): string {
  return cli === "claude" ? join(environment.CLAUDE_CONFIG_DIR ?? home, ".claude.json") : join(environment.CODEX_HOME ?? join(home, ".codex"), "config.toml");
}

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("not a table");
  return Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

/** The entry, or nothing when the file or the entry is absent; throws when the file cannot be read or parsed. */
export async function registeredEntry(cli: AgentCli, file: string): Promise<unknown> {
  const text = await readOptionalText(file);
  if (text === undefined) return undefined;
  const servers = field(cli === "claude" ? JSON.parse(text) : parseToml(text), cli === "claude" ? "mcpServers" : "mcp_servers");
  return servers === undefined ? undefined : field(servers, NAME);
}

function setupShaped(entry: unknown, scope: ConfigScope): boolean {
  const { environment, platform } = scope;
  try {
    if (cairnShaped(entry, environment.XDG_CONFIG_HOME === undefined ? {} : { XDG_CONFIG_HOME: environment.XDG_CONFIG_HOME }, platform === "win32" ? win32 : posix, scope)) return true;
    const { command, args } = entry as Record<string, unknown>;
    if (platform !== "darwin" || command !== "/usr/bin/env" || !Array.isArray(args)) return false;
    // The macOS Claude entry runs the same node and bundle through the mux: `/usr/bin/env -i ... --isolated <node> <server>`.
    const words: readonly unknown[] = args;
    return words[0] === "-i" && words.at(-3) === "--isolated" && cairnShaped({ ...entry as object, command: words.at(-2), args: words.slice(-1) }, {}, posix);
  } catch { return false; }
}

export async function readMcp(environment: Readonly<{ CLAUDE_CONFIG_DIR?: string; CODEX_HOME?: string; XDG_CONFIG_HOME?: string }>, platform: NodeJS.Platform,
  home: string, remove: AgentMcpRemove | undefined, retained?: RetainedOwnership): Promise<McpPlan> {
  const readings: McpReading[] = [];
  for (const cli of ["claude", "codex"] as const) {
    const file = configFile(cli, environment, home);
    if (await retained?.protects(file)) continue;
    let state: McpReading["state"];
    try {
      const entry = await registeredEntry(cli, file);
      state = entry === undefined ? "absent" : setupShaped(entry, { environment: { ...environment, HOME: home }, platform }) ? "owned" : "foreign";
    } catch { state = "unchecked"; }
    readings.push({ cli, file, state });
  }
  return { readings, remove: platform === "darwin" ? remove : undefined, unconfirmed: readings.filter(({ state }) => state === "unchecked").map(({ cli }) => cli) };
}

const removal = (cli: AgentCli) => `${cli} ${REMOVE[cli].join(" ")}`;

/** What uninstall leaves in the agent CLIs: an entry it does not remove, and a CLI it could not check. */
export function mcpNotices(plan: McpPlan): string[] {
  return plan.readings.flatMap(({ cli, file, state }) => {
    if (state === "foreign") return [`Left ${SERVER} in ${cli}: it is not the one setup registers. Remove it with: ${removal(cli)}`];
    if (state === "unchecked") return [`Could not check ${cli} for ${SERVER}: ${file} could not be read.`];
    return state === "owned" && plan.remove === undefined ? [`Kept ${SERVER} in ${cli}. Remove it with: ${removal(cli)}`] : [];
  });
}

const removable = (plan: McpPlan) => plan.remove === undefined ? [] : plan.readings.filter(({ state }) => state === "owned");
export const removesMcp = (plan: McpPlan) => removable(plan).length > 0;
export const previewMcp = (plan: McpPlan) => removable(plan).map(({ cli }) => `Would remove ${SERVER} from ${cli}.`);

/** Removes each entry setup registered, then reads its file again; a CLI the read-back does not confirm joins `unconfirmed`. */
export async function removeMcp(plan: McpPlan, print: (line: string) => void, retained?: RetainedOwnership): Promise<void> {
  for (const { cli, file } of removable(plan)) {
    if (await retained?.protects(file)) continue;
    const exit = await plan.remove!(cli, REMOVE[cli]).catch(() => undefined);
    const after = await registeredEntry(cli, file).catch(() => "unreadable");
    if (exit === 0 && after === undefined) { print(`Removed ${SERVER} from ${cli}.`); continue; }
    print(`Could not remove ${SERVER} from ${cli}. Remove it with: ${removal(cli)}`);
    plan.unconfirmed.push(cli);
  }
}

/** The state to remove, less the registration record and namespaces while a macOS Claude entry may still use them. */
export function mcpSafeState(state: StatePlan, plan: McpPlan, platform: NodeJS.Platform, cairnState: string, home: string): StatePlan {
  const claude = plan.readings.find(({ cli }) => cli === "claude");
  const inUse = platform === "darwin" && (plan.unconfirmed.includes("claude") || (claude?.state === "owned" && plan.remove === undefined));
  if (!inUse) return state;
  const held = (path: string) => path === join(cairnState, MCP_REGISTRATION_FILE) || contains(join(home, ".cm"), path);
  return { remove: state.remove.filter((path) => !held(path)), kept: state.kept, folders: state.folders.filter((path) => !held(path)) };
}

/** Prints the incomplete summary when a CLI is unconfirmed; true when every CLI is accounted for. */
export function reportMcp(plan: McpPlan, print: (line: string) => void): boolean {
  if (plan.unconfirmed.length > 0) print(`Cairn uninstall incomplete: ${SERVER} is unconfirmed in ${[...new Set(plan.unconfirmed)].join(" and ")}.`);
  return plan.unconfirmed.length === 0;
}

/** Runs `<cli> mcp remove` as the user would; nothing when the login shell cannot find the CLI. Only macOS runs it. */
export async function runAgentMcp(cli: AgentCli, args: readonly string[]): Promise<number | undefined> {
  try {
    const lookup = await createSetupCliResolver(uninstallCommandContext())(cli);
    if (!lookup.found) return undefined;
    return (await runUninstallTool(lookup.executable, args, lookup.environment)).exitCode;
  } catch (error) { reportUninstallCommandFailure(error); return undefined; }
}
