import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { DEFAULT_CLAUDE_HOME_RELATIVE_PATH } from "@cairn/contract/config";
import { isInsideRoot } from "@cairn/herdr-client";
import { CLAUDE_BYPASS_ACCEPTANCE_FIELD, type AgentTrustItem } from "@cairn/contract/install-receipt";
import {
  isMissingFileError,
  serializeByPath,
  writeAtomically,
  type TrustRecorder,
  type TrustSeedOutcome,
} from "./shared.ts";

export type { TrustRecorder, TrustSeedOutcome } from "./shared.ts";

export type ClaudeTrustSeedOptions = Readonly<{
  kind: string;
  workingDirectory: string;
  spawnRoot: string | undefined;
  homeDirectory: string;
  /** Claude reads `.claude.json` here instead of the home folder when CLAUDE_CONFIG_DIR is set. */
  configDirectory?: string;
  completeOnboarding?: boolean;
  acceptBypass?: boolean;
  record?: TrustRecorder;
  /** Read, never write, the trust of a folder outside the spawn root. Only the restart sweep asks for it. */
  readTrusted?: true | undefined;
  checkOnly?: true | undefined;
}>;
type TrustWriteOptions = Pick<ClaudeTrustSeedOptions, "completeOnboarding" | "acceptBypass" | "record">;

const TRUSTED_AGENT_KIND = "claude";
const claudeStatePath = (configDirectory: string | undefined, homeDirectory: string) => join(configDirectory || homeDirectory, ".claude.json");
const TRUST_FIELD = "hasTrustDialogAccepted";

/**
 * Claude Code shows its workspace trust dialog in interactive sessions only, and a spawned pane is
 * interactive by design, so a never-seen directory leaves the agent parked with no session. The
 * documented remedy is to set the key by hand; see the PR body for the docs quotes and threat model.
 */
export async function seedClaudeTrust(
  options: ClaudeTrustSeedOptions,
): Promise<TrustSeedOutcome> {
  if (options.kind !== TRUSTED_AGENT_KIND) {
    return "not-applicable";
  }
  const spawnRoot = options.spawnRoot;
  if (spawnRoot === undefined && options.readTrusted !== true && options.checkOnly !== true) return "outside-spawn-root";
  try {
    const trustKey = await resolveTrustKey(options.workingDirectory);
    if (isHomeOrAbove(trustKey, options.homeDirectory)) return spawnRoot === undefined ? "outside-spawn-root" : "not-applicable";
    if (spawnRoot === undefined || !isInsideRoot(spawnRoot, trustKey)) return options.readTrusted === true || options.checkOnly === true ? await readClaudeTrust(trustKey, options) : "outside-spawn-root";
    const settingsDirectory = options.configDirectory ?? join(options.homeDirectory, DEFAULT_CLAUDE_HOME_RELATIVE_PATH);
    const path = claudeStatePath(options.configDirectory, options.homeDirectory);
    if (options.checkOnly === true) {
      if (await readClaudeTrust(trustKey, options) === "already-trusted") return "already-trusted";
      // Read what seeding would need to preserve before promising it can proceed without a question.
      const { projects } = await readConfiguration(path);
      if (projects !== undefined && asRecord(projects) === undefined) return "failed";
      if (options.acceptBypass === true) await readConfiguration(join(settingsDirectory, "settings.json"));
      return "seeded";
    }
    return await seedTrustEntry(path, trustKey, settingsDirectory, options);
  } catch {
    return spawnRoot === undefined ? "outside-spawn-root" : "failed";
  }
}

/** Where Cairn may not write trust, it still reads it: trusted only if a start would have nothing to write or ask. */
async function readClaudeTrust(trustKey: string, options: ClaudeTrustSeedOptions): Promise<TrustSeedOutcome> {
  const state = await readConfiguration(claudeStatePath(options.configDirectory, options.homeDirectory));
  const entry = asRecord(asRecord(state.projects)?.[claudeTrustStorageKey(trustKey)]);
  if (entry?.[TRUST_FIELD] !== true || (options.completeOnboarding === true && state.hasCompletedOnboarding !== true)) return "outside-spawn-root";
  if (options.acceptBypass !== true) return "already-trusted";
  const settings = await readConfiguration(join(options.configDirectory ?? join(options.homeDirectory, DEFAULT_CLAUDE_HOME_RELATIVE_PATH), "settings.json"));
  return Object.hasOwn(settings, CLAUDE_BYPASS_ACCEPTANCE_FIELD) ? "already-trusted" : "outside-spawn-root";
}

export function isHomeOrAbove(trustKey: string, homeDirectory: string): boolean {
  return isInsideRoot(trustKey, homeDirectory);
}

/** Whether seeding would find this folder to be home or above, which refuses a Claude start. */
export async function claudeRefusesHomeFolder(
  workingDirectory: string, spawnRoot: string | undefined, homeDirectory: string,
): Promise<boolean> {
  return spawnRoot !== undefined && isHomeOrAbove(await resolveTrustKey(workingDirectory), homeDirectory);
}

/** Claude shows its first-start screens until it records this; a file that cannot be read proves nothing. */
export async function claudeNeverOpened(
  configDirectory: string | undefined, homeDirectory: string, onDiagnostic?: (message: string) => void,
): Promise<boolean> {
  try {
    // Claude reads an older `.config.json` in its config folder instead of `.claude.json` when one exists.
    const older = join(configDirectory || join(homeDirectory, DEFAULT_CLAUDE_HOME_RELATIVE_PATH), ".config.json");
    const path = await entryKindAt(older) === "absent" ? claudeStatePath(configDirectory, homeDirectory) : older;
    return (await readConfiguration(path)).hasCompletedOnboarding !== true;
  } catch (error: unknown) {
    // Only the code is named: a parse error quotes the file, which holds account details.
    onDiagnostic?.(`agent.start: claude first-start state unread (${error instanceof Error && "code" in error ? String(error.code) : "not JSON"}); starting anyway`);
    return false;
  }
}

export async function seedPinnedClaudeTrust(
  options: Omit<ClaudeTrustSeedOptions, "kind"> & { configurationPath: string; settingsDirectory: string },
): Promise<TrustSeedOutcome> {
  if (options.spawnRoot === undefined) return "outside-spawn-root";
  try {
    const [cwd, spawnRoot, home] = await Promise.all([
      canonicalClaudeDirectory(options.workingDirectory), canonicalClaudeDirectory(options.spawnRoot),
      canonicalClaudeDirectory(options.homeDirectory),
    ]);
    if (!isInsideRoot(spawnRoot, cwd)) return "outside-spawn-root";
    const { trustKey } = await resolvePinnedClaudeTrustKey(cwd);
    if (isHomeOrAbove(trustKey, home)) return "not-applicable";
    if (!isInsideRoot(spawnRoot, trustKey)) return "outside-spawn-root";
    return await seedTrustEntry(options.configurationPath, trustKey, options.settingsDirectory, options);
  } catch {
    return "failed";
  }
}

export async function canonicalClaudeDirectory(directory: string): Promise<string> {
  const canonical = await realpath(directory);
  if (!(await lstat(canonical)).isDirectory()) throw new Error("Claude working directory is not canonical.");
  return canonical;
}

export async function resolvePinnedClaudeTrustKey(cwd: string) {
  const lexicalKey = await resolveTrustKey(cwd);
  return { lexicalKey, trustKey: await canonicalClaudeDirectory(lexicalKey) };
}

async function seedTrustEntry(configurationPath: string, trustKey: string, settingsDirectory: string, options: TrustWriteOptions): Promise<TrustSeedOutcome> {
  try {
    const trust = await serializeByPath(
      configurationPath,
      async () => await writeTrustEntry(configurationPath, trustKey, process.platform, options.completeOnboarding, options.record),
    );
    if (options.acceptBypass !== true) return trust;
    const path = join(settingsDirectory, "settings.json");
    const seeded = await serializeByPath(path, () => seedBypassSetting(path, options.record));
    return seeded ? "seeded" : trust;
  } catch {
    return "failed";
  }
}

/**
 * The docs key trust on the git repository root, on the MAIN checkout's root inside a worktree, and
 * on the directory itself outside a repository. A nested repository such as a submodule keys on
 * itself, which is why only a worktree gitdir walks further up.
 */
export async function resolveTrustKey(workingDirectory: string): Promise<string> {
  let currentDirectory = resolve(workingDirectory);
  for (;;) {
    const gitEntry = join(currentDirectory, ".git");
    const entryKind = await entryKindAt(gitEntry);
    if (entryKind === "directory") {
      return currentDirectory;
    }
    if (entryKind === "file") {
      return await mainCheckoutRoot(gitEntry, currentDirectory);
    }
    const parentDirectory = dirname(currentDirectory);
    if (parentDirectory === currentDirectory) {
      return resolve(workingDirectory);
    }
    currentDirectory = parentDirectory;
  }
}

async function mainCheckoutRoot(gitFile: string, repositoryDirectory: string): Promise<string> {
  const declaration = await readFile(gitFile, "utf8");
  const gitDirectory = declaration.replace(/^\s*gitdir:\s*/u, "").trim();
  if (gitDirectory.length === 0) {
    return repositoryDirectory;
  }
  const worktreesDirectory = dirname(resolve(dirname(gitFile), gitDirectory));
  // Only `<main>/.git/worktrees/<name>` is a worktree; a submodule gitdir may also sit in a
  // directory named `worktrees`, and keying two levels up would trust an unrelated root.
  return basename(worktreesDirectory) === "worktrees"
    && basename(dirname(worktreesDirectory)) === ".git"
    ? dirname(dirname(worktreesDirectory))
    : repositoryDirectory;
}

async function entryKindAt(path: string): Promise<"file" | "directory" | "absent"> {
  try {
    const entry = await stat(path);
    return entry.isDirectory() ? "directory" : "file";
  } catch {
    return "absent";
  }
}

export function claudeTrustStorageKey(trustKey: string, platform: NodeJS.Platform = process.platform): string {
  // Claude Code on Windows looks up trust by forward-slash path with exact case.
  return platform === "win32" ? trustKey.replaceAll("\\", "/") : trustKey;
}

export async function writeTrustEntry(
  configurationPath: string,
  trustKey: string,
  platform: NodeJS.Platform = process.platform,
  completeOnboarding = false,
  record?: TrustRecorder,
): Promise<TrustSeedOutcome> {
  const existing = await readConfiguration(configurationPath);
  const projects = existing.projects === undefined ? {} : asRecord(existing.projects);
  if (projects === undefined) {
    throw new TypeError(`${configurationPath} holds a projects value that is not an object`);
  }
  const storedKey = claudeTrustStorageKey(trustKey, platform);
  const entry = asRecord(projects[storedKey]) ?? {};
  if (entry[TRUST_FIELD] === true && (!completeOnboarding || existing.hasCompletedOnboarding === true)) {
    return "already-trusted";
  }
  const updated = {
    ...existing,
    ...(completeOnboarding ? { hasCompletedOnboarding: true } : {}),
    projects: { ...projects, [storedKey]: { ...entry, [TRUST_FIELD]: true } },
  };
  if (entry[TRUST_FIELD] !== true) {
    await record?.({ kind: "agent-trust", cli: "claude", path: configurationPath, key: storedKey, field: TRUST_FIELD, written: true,
      prior: priorOf(entry, TRUST_FIELD), ...Object.hasOwn(projects, storedKey) ? {} : { entryAdded: true } });
  }
  if (completeOnboarding && existing.hasCompletedOnboarding !== true) {
    await record?.({ kind: "agent-trust", cli: "claude", path: configurationPath, key: "", field: "hasCompletedOnboarding", written: true,
      prior: priorOf(existing, "hasCompletedOnboarding") });
  }
  await writeAtomically(configurationPath, `${JSON.stringify(updated, null, 2)}\n`);
  return "seeded";
}

async function seedBypassSetting(path: string, record?: TrustRecorder): Promise<boolean> {
  const status = await lstat(path).catch((error: unknown) => {
    if (!isMissingFileError(error)) throw error;
    return undefined;
  });
  if (status !== undefined && !status.isFile()) throw new TypeError("Claude settings are not a regular file");
  const existing = status === undefined ? {} : await readConfiguration(path);
  if (Object.hasOwn(existing, CLAUDE_BYPASS_ACCEPTANCE_FIELD)) return false;
  await record?.({ kind: "agent-trust", cli: "claude", path, key: "", field: CLAUDE_BYPASS_ACCEPTANCE_FIELD, written: true,
    prior: { state: "absent" }, ...(status === undefined ? { fileAdded: true } : {}) });
  await writeAtomically(path, JSON.stringify({ ...existing, [CLAUDE_BYPASS_ACCEPTANCE_FIELD]: true }, null, 2) + "\n");
  return true;
}

async function readConfiguration(
  configurationPath: string,
): Promise<Record<string, unknown>> {
  let contents: string;
  try {
    contents = await readFile(configurationPath, "utf8");
  } catch (error: unknown) {
    if (!isMissingFileError(error)) {
      throw error;
    }
    return {};
  }
  const parsed: unknown = JSON.parse(contents);
  const record = asRecord(parsed);
  if (record === undefined) {
    throw new TypeError(`${configurationPath} does not hold a JSON object`);
  }
  return record;
}

function priorOf(holder: Record<string, unknown>, field: string): AgentTrustItem["prior"] {
  return Object.hasOwn(holder, field) ? { state: "value", value: holder[field] } : { state: "absent" };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}
