import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isInsideRoot } from "@cairn/herdr-client";
import {
  isMissingFileError,
  isSameDirectory,
  serializeByPath,
  writeAtomically,
  type TrustRecorder,
  type TrustSeedOutcome,
} from "./shared.ts";

/**
 * Codex shows its folder trust dialog in interactive sessions, and a spawned pane is interactive by
 * design, so an unseeded directory parks the agent at the prompt with no session (CAI-1874, step2).
 */
export type CodexTrustSeedOptions = Readonly<{
  kind: string;
  workingDirectory: string;
  spawnRoot: string | undefined;
  homeDirectory: string;
  configDirectory?: string;
  record?: TrustRecorder;
  /** Read, never write, the trust of a folder outside the spawn root. Only the restart sweep asks for it. */
  readTrusted?: true | undefined;
  checkOnly?: true | undefined;
}>;

const TRUSTED_AGENT_KIND = "codex";
const TRUSTED_LEVEL = "trusted";
export const CODEX_CONFIG_MAX_BYTES = 1024 * 1024;

export async function seedCodexTrust(
  options: CodexTrustSeedOptions,
): Promise<TrustSeedOutcome> {
  if (options.kind !== TRUSTED_AGENT_KIND) {
    return "not-applicable";
  }
  const spawnRoot = options.spawnRoot;
  const trustKey = resolve(options.workingDirectory);
  const configurationPath = options.configDirectory === undefined ? codexConfigurationPath(options.homeDirectory)
    : join(options.configDirectory, "config.toml");
  // Seeding the root itself would be the broadest grant this connector can make, and a browser
  // spawn always names a directory beneath it, so an exact root match is refused rather than widened.
  try {
    if (spawnRoot === undefined || !isInsideRoot(spawnRoot, trustKey) || isSameDirectory(spawnRoot, trustKey)) {
      const level = options.readTrusted === true || options.checkOnly === true ? recordedTrustLevel(await readConfiguration(configurationPath), trustKey) : undefined;
      return level === TRUSTED_LEVEL ? "already-trusted" : "outside-spawn-root";
    }
    if (options.checkOnly === true) {
      const level = recordedTrustLevel(await readConfiguration(configurationPath), trustKey);
      return level === TRUSTED_LEVEL ? "already-trusted" : level === undefined ? "seeded" : "failed";
    }
    return await serializeByPath(
      configurationPath,
      async () => await appendTrustEntry(configurationPath, trustKey, options.record),
    );
  } catch {
    return spawnRoot === undefined ? "outside-spawn-root" : "failed";
  }
}

export function codexConfigurationPath(homeDirectory: string): string {
  return join(homeDirectory, ".codex", "config.toml");
}

/**
 * Append-only on purpose: a real config.toml carries hand-written prose and an exporter credential,
 * so rewriting it to set one key risks the rest of the file for no gain.
 */
async function appendTrustEntry(
  configurationPath: string,
  trustKey: string,
  record?: TrustRecorder,
): Promise<TrustSeedOutcome> {
  const contents = await readConfiguration(configurationPath);
  const recordedLevel = recordedTrustLevel(contents, trustKey);
  if (recordedLevel === TRUSTED_LEVEL) {
    return "already-trusted";
  }
  // An explicit untrusted entry is the operator's decision about that directory, so the seed
  // reports that it did not take rather than overruling it.
  if (recordedLevel !== undefined) {
    return "failed";
  }
  const separator = contents.length === 0 || contents.endsWith("\n") ? "" : "\n";
  const entry = `\n[projects.${tomlBasicString(trustKey)}]\ntrust_level = "${TRUSTED_LEVEL}"\n`;
  await record?.({ kind: "agent-trust", cli: "codex", path: configurationPath, key: trustKey, field: "trust_level", written: TRUSTED_LEVEL, prior: { state: "absent" } });
  await writeAtomically(configurationPath, `${contents}${separator}${entry}`);
  return "seeded";
}

async function readConfiguration(configurationPath: string): Promise<string> {
  try {
    return await readFile(configurationPath, "utf8");
  } catch (error: unknown) {
    if (isMissingFileError(error)) {
      return "";
    }
    throw error;
  }
}

const PROJECT_HEADER = /^\s*\[projects\.(?<key>"(?:[^"\\]|\\.)*"|'[^']*')\]\s*$/u;
const TRUST_LEVEL_LINE = /^\s*trust_level\s*=\s*(?<level>"[^"]*"|'[^']*')\s*$/u;
const TABLE_HEADER = /^\s*\[/u;

/** Undefined means the directory has no entry at all, which is the only case a seed may write. */
export function recordedTrustLevel(
  contents: string,
  trustKey: string,
): string | undefined {
  const lines = contents.split(/\r?\n/u);
  for (const [headerIndex, line] of lines.entries()) {
    const headerKey = PROJECT_HEADER.exec(line)?.groups?.key;
    if (headerKey === undefined || !isSameDirectory(decodeTomlString(headerKey), trustKey)) {
      continue;
    }
    for (const bodyLine of lines.slice(headerIndex + 1)) {
      if (TABLE_HEADER.test(bodyLine)) {
        break;
      }
      const level = TRUST_LEVEL_LINE.exec(bodyLine)?.groups?.level;
      if (level !== undefined) {
        return decodeTomlString(level);
      }
    }
    // A header with no trust_level still claims the directory, so it is never appended to twice.
    return "";
  }
  return undefined;
}

function decodeTomlString(token: string): string {
  const body = token.slice(1, -1);
  return token.startsWith("'")
    ? body
    : body.replaceAll(/\\(?<escaped>.)/gu, (_match, escaped: string) => escaped);
}

function tomlBasicString(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}
