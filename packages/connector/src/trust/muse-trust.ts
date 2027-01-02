import { lstat, readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isInsideRoot } from "@cairn/herdr-client";
import { isHomeOrAbove } from "./claude-trust.ts";
import { isMissingFileError, isSameDirectory, type TrustSeedOutcome } from "./shared.ts";

/**
 * Muse and agy are trusted for one run by a launch flag, so this checks the spawn-root boundary used
 * for Claude and Codex and writes no user config (CAI-5667, CAI-7000).
 */
export type RunTrustOptions = Readonly<{
  kind: string;
  workingDirectory: string;
  spawnRoot: string | undefined;
  homeDirectory: string;
  readTrusted?: true | undefined;
  checkOnly?: true | undefined;
  museTrustFile?: string | undefined;
}>;

const TRUSTED_AGENT_KINDS: ReadonlySet<string> = new Set(["muse", "gemini"]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export async function checkRunTrust(options: RunTrustOptions): Promise<TrustSeedOutcome> {
  if (!TRUSTED_AGENT_KINDS.has(options.kind)) {
    return "not-applicable";
  }
  const spawnRoot = options.spawnRoot;
  let canonicalCwd: string;
  let canonicalHome: string;
  let canonicalSpawnRoot: string | undefined;
  try {
    [canonicalCwd, canonicalHome, canonicalSpawnRoot] = await Promise.all([
      realpath(options.workingDirectory),
      realpath(options.homeDirectory),
      spawnRoot === undefined ? undefined : realpath(spawnRoot),
    ]);
    if (!(await lstat(canonicalCwd)).isDirectory()) {
      return "failed";
    }
  } catch {
    return spawnRoot === undefined ? "outside-spawn-root" : "failed";
  }
  if (options.kind === "gemini" && options.checkOnly === true) return await readGeminiTrust(options, canonicalCwd);
  // Only an exact entry saved by agy itself passes for home or above; Muse never does.
  if (isHomeOrAbove(canonicalCwd, canonicalHome)) {
    return await homeFolderTrust(options, canonicalCwd);
  }
  if (options.kind === "muse" && options.museTrustFile !== undefined) {
    return await readMuseTrust(options.museTrustFile, canonicalCwd);
  }
  if (canonicalSpawnRoot === undefined) return await readGeminiTrust(options, resolve(options.workingDirectory));
  // An exact spawnRoot match is refused rather than widened, matching Codex trust seeding.
  if (!isInsideRoot(canonicalSpawnRoot, canonicalCwd) || isSameDirectory(canonicalSpawnRoot, canonicalCwd)) {
    return await readGeminiTrust(options, resolve(options.workingDirectory));
  }
  return "seeded";
}

async function readMuseTrust(path: string, canonicalCwd: string): Promise<TrustSeedOutcome> {
  try {
    const trust = asRecord(JSON.parse(await readFile(path, "utf8")));
    const projects = asRecord(trust?.projects);
    if (trust?.schema_version !== 1 || projects === undefined) return "failed";
    return Object.entries(projects).some(([folder, entry]) =>
      isSameDirectory(folder, canonicalCwd) && asRecord(entry)?.decision === "trusted")
      ? "already-trusted" : "outside-spawn-root";
  } catch (error: unknown) {
    if (isMissingFileError(error)) return "outside-spawn-root";
    throw error;
  }
}

async function homeFolderTrust(
  options: RunTrustOptions,
  canonicalCwd: string,
): Promise<TrustSeedOutcome> {
  if (options.kind !== "gemini") return "not-applicable";
  return await geminiHasSavedTrust(options.homeDirectory, [resolve(options.workingDirectory), canonicalCwd])
    ? "already-trusted"
    : "not-applicable";
}

/** A listed parent does not cover its children in agy 1.6.4, so only the folder itself counts. */
async function readGeminiTrust(options: RunTrustOptions, folder: string): Promise<TrustSeedOutcome> {
  if (options.kind !== "gemini" || options.readTrusted !== true) return "outside-spawn-root";
  return await geminiHasSavedTrust(options.homeDirectory, [folder])
    ? "already-trusted" : "outside-spawn-root";
}

async function geminiHasSavedTrust(homeDirectory: string, folders: readonly string[]): Promise<boolean> {
  try {
    const contents = await readFile(join(homeDirectory, ".gemini", "antigravity-cli", "settings.json"), "utf8");
    const listed: unknown = (JSON.parse(contents) as { trustedWorkspaces?: unknown }).trustedWorkspaces;
    return Array.isArray(listed) && listed.some((entry) =>
      typeof entry === "string" && folders.some((folder) => isSameDirectory(entry, folder)));
  } catch (error: unknown) {
    if (isMissingFileError(error)) return false;
    throw error;
  }
}
