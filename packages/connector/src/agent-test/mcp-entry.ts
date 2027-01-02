import { posix, win32 } from "node:path";
import { isCairnMcpLaunch, registeredEntry, switchedOff, type McpAgent } from "../mcp-registration.ts";

export const ONLY_TOOL_ARG = "--only-tool=index_status";
export type AgentTestMcpKind = McpAgent | "muse";
export type CorpusMcpEntry = Readonly<{
  command: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
  mode: "direct" | "mux";
}>;
export type RealCorpusMcpRead =
  | Readonly<{ status: "ok"; file: string; entry: CorpusMcpEntry }>
  | Readonly<{ status: "missing" | "disabled"; file: string }>
  | Readonly<{ status: "foreign" | "unreadable"; file: string; reason: string }>;

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;

export function realCorpusConfigFile(
  kind: AgentTestMcpKind,
  environment: Readonly<{ CLAUDE_CONFIG_DIR?: string; CODEX_HOME?: string; XDG_CONFIG_HOME?: string }>,
  home: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const paths = platform === "win32" ? win32 : posix;
  if (kind === "gemini") return paths.join(home, ".gemini", "config", "mcp_config.json");
  if (kind === "muse") return paths.join(environment.XDG_CONFIG_HOME || paths.join(home, ".config"), "muse", "settings.json");
  if (kind === "claude") return paths.join(environment.CLAUDE_CONFIG_DIR || home, ".claude.json");
  return paths.join(environment.CODEX_HOME || paths.join(home, ".codex"), "config.toml");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function stringEnv(value: unknown): Readonly<Record<string, string>> | undefined {
  if (value === undefined) return {};
  const table = asRecord(value);
  if (table === undefined) return undefined;
  const entries = Object.entries(table);
  return entries.every(([, item]) => typeof item === "string") ? Object.fromEntries(entries as [string, string][]) : undefined;
}

function isCairnMuxArgs(args: unknown): args is readonly string[] {
  if (!Array.isArray(args) || args.length < 5 || !args.every((word): word is string => typeof word === "string")) return false;
  if (args[0] !== "-i" || args.at(-3) !== "--isolated") return false;
  const muxPath = args.at(-4);
  if (muxPath === undefined || !posix.isAbsolute(muxPath) || posix.basename(muxPath) !== "mcp-mux") return false;
  if (!posix.normalize(muxPath).includes("/.local/share/cairn/tools/mcp-mux/")) return false;
  return args.slice(1, -4).every((word) => ENV_ASSIGNMENT.test(word)) && isCairnMcpLaunch(args.at(-2), [args.at(-1)], posix);
}

/** Reads the person's own cairn-corpus entry without writing and accepts only Cairn's own command. */
export async function readRealCorpusMcpEntry(
  kind: AgentTestMcpKind,
  environment: Readonly<{ CLAUDE_CONFIG_DIR?: string; CODEX_HOME?: string; XDG_CONFIG_HOME?: string }>,
  home: string,
  platform: NodeJS.Platform = process.platform,
): Promise<RealCorpusMcpRead> {
  const file = realCorpusConfigFile(kind, environment, home, platform);
  let raw: unknown;
  try {
    raw = await registeredEntry(kind === "muse" ? "claude" : kind, file);
  } catch (error) {
    return { status: "unreadable", file, reason: error instanceof Error ? error.name : "unreadable" };
  }
  if (raw === undefined) return { status: "missing", file };
  const entry = asRecord(raw);
  if (entry === undefined) return { status: "foreign", file, reason: "entry is not an object" };
  if (switchedOff(kind === "muse" ? "gemini" : kind, entry) || entry.disabled === true || entry.enabled === false) {
    return { status: "disabled", file };
  }
  const plainStdio = (entry.type === undefined || entry.type === "stdio")
    && (entry.cwd === undefined || entry.cwd === null)
    && (entry.env_vars === undefined || (Array.isArray(entry.env_vars) && entry.env_vars.length === 0));
  const env = stringEnv(entry.env);
  if (!plainStdio || env === undefined) return { status: "foreign", file, reason: "unsupported transport or env" };
  const paths = platform === "win32" ? win32 : posix;
  if (isCairnMcpLaunch(entry.command, entry.args, paths)) {
    return { status: "ok", file, entry: { command: entry.command as string, args: [...(entry.args as string[])], env, mode: "direct" } };
  }
  if (platform === "darwin" && kind === "claude" && entry.command === "/usr/bin/env" && Object.keys(env).length === 0 && isCairnMuxArgs(entry.args)) {
    return { status: "ok", file, entry: { command: "/usr/bin/env", args: [...entry.args], env: {}, mode: "mux" } };
  }
  return { status: "foreign", file, reason: "command is not Cairn's MCP server" };
}

/** Locks a validated entry to index_status and pins real Cairn home/config vars on direct launches. */
export function restrictCorpusMcpEntry(
  entry: CorpusMcpEntry,
  realMcpEnv: Readonly<Record<string, string>>,
): Readonly<{ command: string; args: readonly string[]; env: Readonly<Record<string, string>> }> {
  return {
    command: entry.command,
    args: [...entry.args, ONLY_TOOL_ARG],
    env: entry.mode === "mux" ? {} : { ...realMcpEnv, ...entry.env },
  };
}
