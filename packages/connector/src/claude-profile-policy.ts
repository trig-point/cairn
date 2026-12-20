import { execFile } from "node:child_process";
import { lstat, readdir } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { profileDigest } from "./agent-profile.ts";
import { readSettingsSource } from "./claude-settings-launch.ts";
import { DEFAULT_CLAUDE_HOME_RELATIVE_PATH } from "@cairn/contract/config";
import { canonicalClaudeDirectory, claudeTrustStorageKey, resolvePinnedClaudeTrustKey, seedPinnedClaudeTrust, type ClaudeTrustSeedOptions } from "./trust/claude-trust.ts";

const run = promisify(execFile);
const POLICY_TIMEOUT_MS = 3000;
const UNMANAGED = /^Enrolled via DEP: No\r?\nMDM enrollment: No\s*$/u;
const policyError = () => new Error("Claude managed policy is unqualified.");
const knownEnv = new Set(["CLAUDE_CONFIG_DIR", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "DISABLE_AUTOUPDATER"]);

function claudePolicyLocation(env: NodeJS.ProcessEnv) {
  const home = env.HOME;
  if (home === undefined || !isAbsolute(home) || env.USERPROFILE !== undefined && env.USERPROFILE !== home) {
    throw new Error("Claude home is ambiguous.");
  }
  const configured = env.CLAUDE_CONFIG_DIR;
  if (configured !== undefined && !isAbsolute(configured)) throw new Error("Claude config location is ambiguous.");
  return { home, config: configured ?? join(home, DEFAULT_CLAUDE_HOME_RELATIVE_PATH), trustFile: join(configured ?? home, ".claude.json") };
}

async function claudePolicyTrustFile(location: ReturnType<typeof claudePolicyLocation>): Promise<string> {
  if (await exists(join(location.config, ".config.json"))) throw new Error("Claude trust source is unclear.");
  return location.trustFile;
}

export async function seedClaudePolicyTrust(
  environment: NodeJS.ProcessEnv, options: Omit<ClaudeTrustSeedOptions, "kind" | "homeDirectory">,
) {
  const location = claudePolicyLocation(environment);
  return await seedPinnedClaudeTrust({
    ...options, homeDirectory: location.home, configurationPath: await claudePolicyTrustFile(location), settingsDirectory: location.config,
  });
}

export async function claudeLaunchPolicy(
  cwd: string, env: NodeJS.ProcessEnv, plugin: string, rulesDirectory: string, signal: AbortSignal,
): Promise<readonly string[]> {
  const location = claudePolicyLocation(env);
  const { home, config } = location;
  if (Object.keys(env).some(name => (name.startsWith("CLAUDE") && !knownEnv.has(name)) ||
    name.startsWith("DYLD_") || name === "NODE_OPTIONS" || name === "NODE_PATH" ||
    name === "ANTHROPIC_CUSTOM_HEADERS")) throw new Error("Claude launch environment is unqualified.");
  await checkManagedPolicy(home, config, signal);
  if (!isAbsolute(cwd) || await canonicalClaudeDirectory(cwd) !== cwd) {
    throw new Error("Claude working directory is not canonical.");
  }
  const { trustKey, lexicalKey } = await resolvePinnedClaudeTrustKey(cwd);
  const storedKey = claudeTrustStorageKey(trustKey);
  const global = await settings(await claudePolicyTrustFile(location));
  const projects = record(global.value?.["projects"]);
  const project = record(projects?.[storedKey]);
  if (project?.["hasTrustDialogAccepted"] !== true) throw new Error("Claude workspace trust is unverified.");
  if (record(projects?.[rulesDirectory])?.["hasTrustDialogAccepted"] !== true) {
    throw new Error(`Trust ${rulesDirectory} in Claude.`);
  }
  const roots = new Set([...parents(cwd), trustKey, lexicalKey, rulesDirectory]);
  if ([...roots].some(root => {
    const allowed = record(projects?.[root])?.["allowedTools"];
    return allowed !== undefined && !emptyArray(allowed);
  })) {
    throw new Error("Claude workspace has foreign allow rules.");
  }
  if (await exists(join(config, "CLAUDE.md")) || await exists(join(home, "CLAUDE.md")) ||
    await exists(join(config, "rules"))) {
    throw new Error("Claude home memory may overlap the pinned rules.");
  }
  const policyReads = [join(config, "settings.json")];
  for (const root of roots) {
    policyReads.push(join(root, ".claude", "settings.json"), join(root, ".claude", "settings.local.json"));
  }
  const installed = await settings(join(config, "plugins", "installed_plugins.json"));
  const registrations = installed.value === undefined ? {} : record(installed.value["plugins"]);
  if (registrations === undefined || Object.keys(registrations).some(name => pluginName(name) === plugin)) {
    throw new Error("Claude installed plugin state overlaps the pinned plugin.");
  }
  const sources = await Promise.all(policyReads.map(settings));
  for (const source of sources) {
    if (source.value !== undefined) checkSettings(source.value, plugin);
  }
  return [trustKey, installed.digest, ...sources.map(source => source.digest)];
}

function parents(path: string): readonly string[] {
  const parent = dirname(path);
  return parent === path ? [path] : [path, ...parents(parent)];
}

async function checkManagedPolicy(home: string, config: string, signal: AbortSignal): Promise<void> {
  const system = resolve("/Library", "Application Support", "ClaudeCode");
  const names = ["managed-settings.json", "managed-settings.d", "remote-settings.json", "policy-settings.json"];
  const state = await policyEntries(join(config, "state"));
  if (state.some(name => name.startsWith("hybrid-settings"))) throw policyError();
  if ((await Promise.all([
    ...names.flatMap(name => [exists(join(system, name)), exists(join(config, name))]),
    exists(join(system, "CLAUDE.md")), exists(join(system, ".claude", "rules")),
    exists(resolve("/Library", "Managed Preferences")),
    exists(join(home, "Library", "Managed Preferences")),
  ])).some(Boolean)) throw policyError();
  try {
    const { stdout } = await run("/usr/bin/profiles", ["status", "-type", "enrollment"], {
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(POLICY_TIMEOUT_MS)]), windowsHide: true,
    });
    if (!UNMANAGED.test(stdout)) throw policyError();
  } catch (error) {
    throw new Error("Claude managed policy could not be qualified.", { cause: error });
  }
}

async function policyEntries(path: string): Promise<readonly string[]> {
  try { return await readdir(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error("Claude policy directory is unreadable.", { cause: error });
  }
}

function pluginName(registration: string): string {
  return registration.split("@", 1)[0]!;
}

function checkSettings(settingsValue: Record<string, unknown>, plugin: string): void {
  const permissions = record(settingsValue["permissions"]);
  if (settingsValue["permissions"] !== undefined && (permissions === undefined ||
    permissions["allow"] !== undefined && !emptyArray(permissions["allow"]))) {
    throw new Error("Claude settings have foreign allow rules.");
  }
  const plugins = record(settingsValue["enabledPlugins"]);
  if (settingsValue["enabledPlugins"] !== undefined && (plugins === undefined ||
    Object.entries(plugins).some(([name, enabled]) => typeof enabled !== "boolean" || pluginName(name) === plugin))) {
    throw new Error("Claude enabled plugin state overlaps the pinned plugin.");
  }
  if ([
    "disableAllHooks", "allowManagedHooksOnly", "allowManagedPermissionRulesOnly",
    "hooks", "claudeMdExcludes", "autoMemoryDirectory", "extraKnownMarketplaces",
    "env", "sandbox", "apiKeyHelper", "pluginConfigs",
  ].some(key => Object.hasOwn(settingsValue, key))) throw new Error("Claude foreign settings may mask the pinned policy.");
  if (plugins !== undefined && Object.values(plugins).includes(true)) {
    throw new Error("Claude foreign plugin hooks are unqualified.");
  }
  if (permissions?.["defaultMode"] !== undefined && permissions["defaultMode"] !== "default") {
    throw new Error("Claude settings select an unqualified permission mode.");
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new Error("Claude policy path is unreadable.", { cause: error });
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function emptyArray(value: unknown): boolean {
  return Array.isArray(value) && value.length === 0;
}

async function settings(path: string): Promise<{ value?: Record<string, unknown>; digest: string }> {
  const source = await readSettingsSource(path);
  if (source.kind === "absent" && !(await exists(path))) return { digest: "absent" };
  if (source.kind === "text") {
    try {
      const parsed = record(JSON.parse(source.text));
      if (parsed !== undefined) return { value: parsed, digest: profileDigest(source.text) };
    } catch {
      // Parse failures are reported without settings or credentials.
    }
  }
  throw new Error("Claude policy source is unreadable or malformed.");
}
