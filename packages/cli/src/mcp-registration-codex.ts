import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse as parseToml } from "smol-toml";
import { readOptionalText } from "./optional-text.ts";
import { replaceText } from "./uninstall-trust.ts";

/** The environment names Cairn's Codex registration passes on; Codex withholds every other name from the server. */
export const CODEX_ENV_VARS: readonly string[] = ["HERDR_PANE_ID"];
const HEADER = /^\[mcp_servers\.cairn-corpus\][ \t]*(\r?\n)/gmu;

/** Where Claude or Codex keeps its user config, honouring CLAUDE_CONFIG_DIR and CODEX_HOME. */
export function configFile(cli: "claude" | "codex", environment: Readonly<{ CLAUDE_CONFIG_DIR?: string; CODEX_HOME?: string }>, home: string): string {
  return cli === "claude" ? join(environment.CLAUDE_CONFIG_DIR ?? home, ".claude.json") : join(environment.CODEX_HOME ?? join(home, ".codex"), "config.toml");
}

function withEnvVars(text: string): string | undefined {
  const [header, ...others] = text.matchAll(HEADER);
  if (header === undefined || others.length > 0) return undefined;
  const at = header.index + header[0].length;
  const edited = `${text.slice(0, at)}env_vars = ${JSON.stringify(CODEX_ENV_VARS)}${header[1]!}${text.slice(at)}`;
  const expected = parseToml(text) as { mcp_servers: { "cairn-corpus": Record<string, unknown> } };
  expected.mcp_servers["cairn-corpus"].env_vars = [...CODEX_ENV_VARS];
  return isDeepStrictEqual(parseToml(edited), expected) ? edited : undefined;
}

/**
 * Adds `env_vars` to the table `codex mcp add` just wrote, because that command has no option for it.
 * Every other byte stays, and a linked file is edited where it lives. Answers why it could not be
 * done, without a parser's message: the file can hold keys, and that message quotes it.
 */
export async function passPaneToCodexServer(file: string): Promise<string | undefined> {
  try {
    const target = await realpath(file);
    const text = await readOptionalText(target);
    const edited = text === undefined ? undefined : withEnvVars(text);
    return edited === undefined ? "its table was not found" : await replaceText(target, text!, edited, false);
  } catch (error) { return error instanceof Error ? error.name : typeof error; }
}
