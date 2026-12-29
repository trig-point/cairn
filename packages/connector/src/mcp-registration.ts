import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CorpusToolsReport } from "@cairn/contract";
import { parse as parseToml } from "smol-toml";

/** The agents whose user config can hold Cairn's tool server. */
export type McpAgent = "claude" | "codex" | "gemini";

/** Where an agent keeps its user config, honouring CLAUDE_CONFIG_DIR and CODEX_HOME; agy has no such variable. */
export function configFile(cli: McpAgent, environment: Readonly<{ CLAUDE_CONFIG_DIR?: string; CODEX_HOME?: string }>, home: string): string {
  if (cli === "gemini") return join(home, ".gemini", "config", "mcp_config.json");
  return cli === "claude" ? join(environment.CLAUDE_CONFIG_DIR ?? home, ".claude.json") : join(environment.CODEX_HOME || join(home, ".codex"), "config.toml");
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
