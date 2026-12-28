import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CorpusToolsReport } from "@cairn/contract";
import { parse as parseToml } from "smol-toml";

/** Where Claude or Codex keeps its user config, honouring CLAUDE_CONFIG_DIR and CODEX_HOME. */
export function configFile(cli: "claude" | "codex", environment: Readonly<{ CLAUDE_CONFIG_DIR?: string; CODEX_HOME?: string }>, home: string): string {
  return cli === "claude" ? join(environment.CLAUDE_CONFIG_DIR ?? home, ".claude.json") : join(environment.CODEX_HOME || join(home, ".codex"), "config.toml");
}

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("not a table");
  return Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

/** The entry, or nothing when the file or the entry is absent; throws when the file cannot be read or parsed. */
export async function registeredEntry(cli: "claude" | "codex", file: string): Promise<unknown> {
  let text: string;
  try { text = await readFile(file, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`cannot read ${file}`, { cause: error });
  }
  const servers = field(cli === "claude" ? JSON.parse(text) : parseToml(text), cli === "claude" ? "mcpServers" : "mcp_servers");
  return servers === undefined ? undefined : field(servers, "cairn-corpus");
}

/**
 * Which kinds this machine's starts give Cairn's tool server. Codex gets it from the connector's own host
 * setting; Claude's file can hold keys, so only yes or no leaves here, and an unreadable file says nothing.
 */
export async function reportCorpusTools(environment: Readonly<{ CLAUDE_CONFIG_DIR?: string }>, home: string, codexHostConfigured: boolean,
  onDiagnostic?: (message: string) => void): Promise<CorpusToolsReport> {
  const codex = codexHostConfigured ? "registered" : "missing";
  // A parse error quotes the file, which holds keys, so only its code is named.
  const entry = await registeredEntry("claude", configFile("claude", environment, home)).catch((error: unknown) => error);
  if (entry instanceof Error) {
    const cause = entry.cause instanceof Error ? entry.cause : entry;
    onDiagnostic?.(`claude tool registration unread (${"code" in cause ? String(cause.code) : "not JSON"}); not reported`);
    return { codex };
  }
  return { claude: entry === undefined ? "missing" : "registered", codex };
}
