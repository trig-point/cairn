import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, posix, win32 } from "node:path";
import type { CorpusToolsReport } from "@cairn/contract";
import { parse as parseToml } from "smol-toml";

export const MCP_SERVER_SEGMENTS = ["packages", "mcp", "dist", "server.mjs"] as const;
const PINNED_MCP_FOLDERS = ["XDG_CONFIG_HOME", "XDG_STATE_HOME"] as const;

export type McpPathRules = Pick<typeof posix, "basename" | "isAbsolute" | "normalize" | "sep">;

/** The Cairn config and state folders the MCP server must share with this machine's install. */
export function pinnedMcpFolders(environment: Readonly<{ XDG_CONFIG_HOME?: string; XDG_STATE_HOME?: string }>): Record<string, string> {
  return Object.fromEntries(PINNED_MCP_FOLDERS.flatMap((name) => environment[name] === undefined ? [] : [[name, environment[name]]]));
}

/** True when command and args launch Cairn's own MCP server bundle directly with an absolute Node binary. */
export function isCairnMcpLaunch(command: unknown, args: unknown, paths: McpPathRules = process.platform === "win32" ? win32 : posix): boolean {
  if (typeof command !== "string" || !paths.isAbsolute(command) || !/^node(?:\.exe)?$/iu.test(paths.basename(command))) return false;
  if (!Array.isArray(args) || args.length !== 1 || typeof args[0] !== "string") return false;
  const normalized = paths.normalize(args[0]);
  const segments = (normalized.endsWith(paths.sep) ? normalized.slice(0, -1) : normalized).split(paths.sep);
  if (segments.length <= MCP_SERVER_SEGMENTS.length) return false;
  const caseInsensitive = paths.sep === "\\";
  const tail = segments.slice(-MCP_SERVER_SEGMENTS.length);
  const matchesTail = tail.every((segment, index) => (caseInsensitive ? segment.toLowerCase() : segment) === MCP_SERVER_SEGMENTS[index]);
  const root = segments.slice(0, -MCP_SERVER_SEGMENTS.length).join(paths.sep);
  return matchesTail && root !== "" && paths.isAbsolute(root);
}

/** The agents whose user config can hold Cairn's tool server. */
export type McpAgent = "claude" | "codex" | "gemini";

/** Where an agent keeps its user config, honouring CLAUDE_CONFIG_DIR and CODEX_HOME; agy has no such variable. */
export function configFile(cli: McpAgent, environment: Readonly<{ CLAUDE_CONFIG_DIR?: string; CODEX_HOME?: string }>, home: string,
  paths: Pick<typeof posix, "join"> = { join }): string {
  if (cli === "gemini") return paths.join(home, ".gemini", "config", "mcp_config.json");
  return cli === "claude" ? paths.join(environment.CLAUDE_CONFIG_DIR ?? home, ".claude.json")
    : paths.join(environment.CODEX_HOME || paths.join(home, ".codex"), "config.toml");
}

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("not a table");
  return Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

/** The entry, or nothing when the file or the entry is absent; throws when the file cannot be read or parsed. */
export async function registeredEntry(cli: McpAgent, file: string): Promise<unknown> {
  let text: string;
  try { text = await readFile(file, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`cannot read ${file}`, { cause: error });
  }
  try { return entryIn(cli, text); }
  catch (error) {
    // A parse error quotes the file, which holds keys, so only its name is passed on.
    throw Object.assign(new Error(`cannot read ${file}`), { name: (error as Error).name });
  }
}

/** agy starts no server that is switched off. */
export function switchedOff(cli: McpAgent, entry: unknown): boolean {
  return cli === "gemini" && field(entry, "disabled") === true;
}

function entryIn(cli: McpAgent, text: string): unknown {
  // agy takes an empty file as one without servers.
  if (cli === "gemini" && text.trim() === "") return undefined;
  const servers = field(cli === "codex" ? parseToml(text) : JSON.parse(text), cli === "codex" ? "mcp_servers" : "mcpServers");
  return servers === undefined ? undefined : field(servers, "cairn-corpus");
}

/**
 * Reads, at each call, which kinds this machine's starts give Cairn's tool server. Codex gets it from the connector's own host
 * setting; the other files can hold keys, so only the registration status leaves here, and an unreadable file says nothing.
 */
export function corpusToolsReader(environment: Readonly<{ CLAUDE_CONFIG_DIR?: string }>, home: string, codexHostConfigured: boolean,
  onDiagnostic?: (message: string) => void): () => CorpusToolsReport {
  const claude = fileReader("claude", configFile("claude", environment, home), onDiagnostic);
  const gemini = fileReader("gemini", configFile("gemini", environment, home), onDiagnostic);
  const codex = codexHostConfigured ? "registered" : "missing";
  return () => ({ ...claude(), codex, ...gemini() });
}

function fileReader(cli: "claude" | "gemini", file: string, onDiagnostic?: (message: string) => void): () => CorpusToolsReport {
  let said: string | undefined;
  return () => {
    let state: CorpusToolsReport["gemini"];
    let unread: string | undefined;
    try {
      const entry = entryIn(cli, readFileSync(file, "utf8"));
      state = entry === undefined ? "missing" : switchedOff(cli, entry) ? "disabled" : "registered";
    } catch (error) {
      // A parse error quotes the file, which holds keys, so only a code is named.
      const code = error instanceof Error && "code" in error ? String(error.code) : "not JSON";
      if (code === "ENOENT") state = "missing";
      else unread = code;
    }
    if (unread !== undefined && unread !== said) onDiagnostic?.(`${cli} tool registration unread (${unread}); not reported`);
    said = unread;
    return state === undefined ? {} : { [cli]: state };
  };
}
