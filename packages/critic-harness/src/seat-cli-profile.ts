import { MINIMUM_CLAUDE_VERSION, REVIEW_CODEX_FLOOR, harnessVersionIn, type ReviewCredentials } from "@cairn/contract/fleet";
import { spawnSync } from "node:child_process";
import { runReviewPreparation, runSeatCli, type CliSeatCapture, type SeatProcessGate } from "./seat-cli-process.ts";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CliSeatCommand } from "./seat-cli-process.ts";
import { cliCheckLimitMs } from "./review-time-limits.ts";
import { readRegularFile, within } from "./seat-repo-tools.ts";
import type { ToolSchema } from "./core/tool-schema.ts";
import { externalToolPath, repositoryTools, seatToolList, type SeatToolDiscovery } from "./seat-tools.ts";
import { openWindowsCredentialFile } from "./credential-windows.ts";
import { fileStamp, readBounded, verifyCredentialAncestors } from "./seat-credential.ts";

export const committedServerName = "committed_view";
export const committedToolPrefix = `mcp__${committedServerName}__`;
const toolNames = (tools: readonly ToolSchema[]) => tools.map(tool => tool.function.name);
const committedToolNames = (tools: readonly ToolSchema[]) => toolNames(tools).map(tool => `${committedToolPrefix}${tool}`);
const offeredSeatTools = (discovery: SeatToolDiscovery | undefined) => discovery ? seatToolList(discovery, false) : repositoryTools;
export const committedToolSurface = (discovery: SeatToolDiscovery | undefined) => committedToolNames(offeredSeatTools(discovery));
export const viewProgram = fileURLToPath(import.meta.url.endsWith(".ts")
  ? new URL("./seat-tools-server.ts", import.meta.url) : new URL("./seat-tools-server.js", import.meta.url));

type Binary = "codex" | "claude" | "muse";
type Json = Record<string, unknown>;

export type CodexGatewayRoute = Readonly<{ flags: readonly string[] }>;

/** What a Claude seat adds to its environment to reach the model through the account pool. */
export type ClaudeGatewayRoute = Readonly<{ env: Readonly<Record<string, string>> }>;

/** The variables that send agy to the round's loopback listener; the key among them is a placeholder. */
export type GeminiGatewayRoute = Readonly<{ env: Readonly<Record<string, string>> }>;

export class SeatUnavailable extends Error {
  public readonly axis: "policy" | "login" | undefined;
  public constructor(message: string, axis?: "policy" | "login") {
    super(message);
    this.axis = axis;
  }
}

export type ReviewPreflight = Pick<ReviewCredentials[number], "policy" | "version" | "cliVersion" | "login">;
type Qualification = Pick<ReviewPreflight, "version" | "cliVersion" | "login">;

function meetsVersionFloor(version: string, floor: string): boolean {
  const components = version.split("-")[0]!.split(".").map(Number);
  const minimum = floor.split(".").map(Number);
  for (const [index, component] of components.entries()) {
    if (component !== minimum[index]) return component > minimum[index]!;
  }
  return version === floor;
}

export function reviewCliQualification(binary: Exclude<Binary, "muse">, version: string, login = ""): Qualification {
  const cliVersion = harnessVersionIn(version);
  const qualified = cliVersion !== undefined && (binary === "codex"
    ? version === `codex-cli ${cliVersion}` && meetsVersionFloor(cliVersion, REVIEW_CODEX_FLOOR)
    : version === `${cliVersion} (Claude Code)` && meetsVersionFloor(cliVersion, MINIMUM_CLAUDE_VERSION));
  return {
    version: qualified ? "qualified" : "unsupported",
    ...(cliVersion === undefined ? {} : { cliVersion }),
    login: qualified && login !== "" ? qualifyingLogin(binary, login) : "unknown",
  };
}

// The pool's placeholder token and the machine's own login report different methods; neither passes for the other.
export function qualifyingLogin(binary: Binary, output: string, pooled = false): Qualification["login"] {
  if (binary === "codex") return output.split(/\r?\n/u).includes("Logged in using ChatGPT") ? "signed-in" : "unqualified";
  if (binary !== "claude") return "unknown";
  try {
    const login = JSON.parse(output) as Json;
    return login.loggedIn === true && login.authMethod === (pooled ? "oauth_token" : ["claude", "ai"].join(".")) && login.apiProvider === "firstParty"
      ? "signed-in" : "unqualified";
  } catch { return "unknown"; }
}
export class SeatVersionUnavailable extends SeatUnavailable {}

export class SeatQualificationError extends Error {}

interface CliProfile {
  binary: Binary;
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  scratch: string;
  /** Full MCP names of the reading tools this launch offers; empty when none. */
  toolSurface: readonly string[];
  gateway?: CodexGatewayRoute;
  codexStore?: ReviewCodexStore;
  claudeRoute?: ClaudeGatewayRoute;
  review(model: string, effort: string, prompt: string): CliSeatCommand;
}

export const codexFeaturesOff = [
  "hooks", "plugins", "remote_plugin", "plugin_sharing", "apps", "tool_suggest", "tool_search",
  "shell_tool", "unified_exec", "view_image", "image_generation", "in_app_browser", "multi_agent", "multi_agent_v2",
  "skill_search", "skill_mcp_dependency_install", "sleep_tool", "realtime_conversation", "code_mode", "code_mode_only", "goals",
];
export const claudeSettings = JSON.stringify({ disableAllHooks: true, enableAllProjectMcpServers: false, enabledPlugins: {
  "cc-plugin-agents-md@builtin": false,
  "cc-plugin-privacy@builtin": false,
  "cc-plugin-plugin-authoring@builtin": false,
  "cc-plugin-verbs@builtin": false,
  "cc-plugin-flag-gate@builtin": false,
  "cc-plugin-flag@builtin": false,
} });

const accountGuardPlugin = "cc-plugin-sec-default@builtin";
export const isAccountGuard = (plugin: unknown): boolean => (plugin as { source?: unknown } | null)?.source === accountGuardPlugin;
// Team and Enterprise accounts always load Claude Code's own policy guard, and no setting switches it off.
export const permittedClaudePlugins = (plugins: unknown): boolean =>
  Array.isArray(plugins) && plugins.length <= 1 && plugins.every(isAccountGuard);

function absent(path: string): boolean {
  try { return lstatSync(path, { throwIfNoEntry: false }) === undefined; }
  catch { return false; }
}

function emptyClaudePolicy(config: string): boolean {
  const blocked = ["managed-settings.json", "managed-settings.d", "policy-settings.json"];
  if (blocked.some((name) => !absent(join(config, name)))) return false;
  for (const [name, check] of [
    ["remote-settings.json", (path: string) => {
      const stat = lstatSync(path);
      return stat.isFile() && stat.size <= 1024 && /^\s*\{\s*\}\s*$/u.test(readFileSync(path, "utf8"));
    }],
    ["state", (path: string) => lstatSync(path).isDirectory() && !readdirSync(path).some((entry) => entry.startsWith("hybrid-settings"))],
  ] as const) {
    const path = join(config, name);
    try { if (!absent(path) && !check(path)) return false; }
    catch { return false; }
  }
  return true;
}

function checkMachineStartup(binary: Binary, home: string, judged?: () => void, claudeFolder = join(home, ".claude")): void {
  const candidatePaths = process.platform === "win32" ? windowsStartupPaths(binary) : binary === "codex" ? ["/etc/codex"]
    : binary === "claude" ? ["/etc/claude-code", "/Library/Application Support/ClaudeCode"]
    : ["/etc/muse", "/Library/Application Support/Muse"];
  if (process.platform === "darwin" && binary !== "muse") {
    const domain = binary === "codex" ? ["com", "openai", "codex"] : ["com", "anthropic", "claudecode"];
    const preferencesFile = [...domain, "plist"].join(".");
    const managed = "/Library/Managed Preferences";
    candidatePaths.push(join(managed, preferencesFile), join(managed, userInfo().username, preferencesFile),
      join(home, "Library", "Managed Preferences", preferencesFile));
  }
  if (binary === "claude" && !emptyClaudePolicy(claudeFolder)) throw new SeatUnavailable("Claude managed policy is unqualified", "policy");
  if (!candidatePaths.every(absent)) throw new SeatUnavailable("CLI startup configuration is unqualified", "policy");
  // Muse on Windows reports its own machine sources later, so nothing is judged here yet.
  if (binary !== "muse" || process.platform !== "win32") judged?.();
}

function windowsStartupPaths(binary: Binary): string[] {
  const { ProgramData, ProgramFiles } = process.env;
  if (binary === "muse") return [];
  if (!isAbsolute(ProgramData ?? "") || !isAbsolute(ProgramFiles ?? "")) {
    throw new SeatUnavailable("Windows CLI startup paths are unavailable", "policy");
  }
  if (binary === "codex") return [join(ProgramData!, "OpenAI", "Codex")];
  return [join(ProgramFiles!, "ClaudeCode"), join(ProgramData!, "ClaudeCode")];
}

/** `claudeFolder` is the login folder a Claude launch really reads, when that is not the default one. */
export function reviewMachinePolicy(binary: Binary, home: string, claudeFolder?: string): ReviewPreflight["policy"] {
  if (binary === "muse" && process.platform === "win32") return "unknown";
  try { checkMachineStartup(binary, home, undefined, claudeFolder); return "allowed"; }
  catch { return "unavailable"; }
}

export function checkCheckoutStartup(cwd: string, home: string): void {
  const names = [".git", ".codex", ".claude", ".muse", ".mcp.json", "AGENTS.md", "AGENTS.override.md", "CLAUDE.md", "MUSE.md"];
  for (let directory = cwd; ; directory = join(directory, "..")) {
    if (process.platform === "win32" && directory.toLowerCase() === home.toLowerCase()) break;
    if (!names.every(name => absent(join(directory, name)))) throw new SeatUnavailable("CLI startup configuration is unqualified");
    if (join(directory, "..") === directory) break;
  }
}

export type ReviewCodexStore = { path: string; stamp: string };

export function windowsReviewDirectory(path: string): string {
  for (let directory = path; ; directory = dirname(directory)) {
    if (!lstatSync(directory, { bigint: true }).isDirectory()) throw new Error("Review directory ownership unknown");
    if (directory === dirname(directory)) break;
  }
  return realpathSync.native(path);
}

function storeStamp(path: string): string | undefined {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!info?.isFile()) return undefined;
  if (process.platform === "win32" ? info.nlink !== 1n
    : info.uid !== BigInt(process.geteuid?.() ?? -1) || (info.mode & 0o022n) !== 0n) return undefined;
  return `${info.dev}:${info.ino}:${info.ctimeNs}:${info.mtimeNs}`;
}

export function reviewCodexStore(home = homedir(), configured = process.env.CODEX_HOME): ReviewCodexStore | undefined {
  try {
    const authority = configured ?? join(home, ".codex");
    if (!isAbsolute(authority)) return undefined;
    const directory = process.platform === "win32" ? windowsReviewDirectory(authority) : realpathSync.native(authority);
    const path = join(directory, "auth.json");
    const identity = storeStamp(path);
    return identity === undefined ? undefined : { path, stamp: identity };
  } catch { return undefined; }
}

function preserveCodexLogin(repo: string, home: string, profile: string, excluded: readonly string[]): ReviewCodexStore {
  const store = reviewCodexStore(home);
  if (store === undefined) throw new SeatUnavailable("Codex subscription login is unavailable", "login");
  const authority = dirname(store.path);
  if ([repo, ...excluded].some(root => within(root, authority) || within(authority, root))) {
    throw new SeatUnavailable("Codex subscription login is unavailable");
  }
  try {
    // Codex rotates the credential in place and serializes refreshes with this lock.
    for (const name of ["auth.json", "auth.lock"]) {
      const target = join(authority, name);
      if (name === "auth.lock" && absent(target)) {
        try { writeFileSync(target, "", { mode: 0o600, flag: "wx" }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      }
      const stat = lstatSync(target, { bigint: true });
      if (!stat.isFile() || (process.platform === "win32" ? stat.nlink !== 1n
        : stat.uid !== BigInt(process.getuid?.() ?? -1) || (stat.mode & 0o022n) !== 0n)) {
        throw new Error("Untrusted authentication file");
      }
      linkCodexLogin(target, join(profile, name));
    }
    return store;
  } catch (error) {
    if (error instanceof SeatUnavailable) throw error;
    throw new SeatUnavailable("Codex subscription login is unavailable", "login");
  }
}

function linkCodexLogin(target: string, link: string): void {
  try { symlinkSync(target, link); }
  catch (error) {
    if (process.platform === "win32" && ["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      throw new SeatUnavailable("Codex login requires Windows file symlink permission", "login");
    }
    throw error;
  }
}

function museConfigDirectory(home: string): string {
  return join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "muse");
}

const museFileCap = 64 * 1024;

function readMuseSettings(settings: string, resolved: string): string | undefined {
  if (process.platform === "win32") {
    const source = openWindowsMuseFile(settings);
    try {
      const before = fileStamp(fstatSync(source, { bigint: true }));
      const body = readBounded(source, museFileCap);
      return fileStamp(fstatSync(source, { bigint: true })) === before ? body : undefined;
    } finally { closeSync(source); }
  }
  const stat = lstatSync(settings);
  if (!stat.isFile() || stat.uid !== process.getuid?.() ||
      (stat.mode & 0o022) !== 0 || stat.size > museFileCap) return undefined;
  const { body, size } = readRegularFile(resolved, museFileCap);
  return size > museFileCap ? undefined : body;
}

export function readMuseContributorMode(repo: string, home = homedir()): boolean {
  try {
    const settings = join(museConfigDirectory(home), "settings.json");
    const body = readMuseSettings(settings, externalToolPath(repo, settings, "Muse settings path"));
    if (body === undefined) return false;
    const parsed: unknown = JSON.parse(body);
    return typeof parsed === "object" && parsed !== null &&
      "contributor_mode_enabled" in parsed && parsed.contributor_mode_enabled === true;
  } catch { return false; }
}

// Windows has no owner or mode bits here, so the folder chain is checked for links as configured.
function openWindowsMuseFile(path: string): number {
  return openWindowsCredentialFile(join(windowsReviewDirectory(dirname(path)), basename(path)), museFileCap).descriptor;
}

function stageMuseAuth(target: string, authority: string, auth: string): boolean {
  const original = lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (!original) return false;
  const windows = process.platform === "win32";
  if (!windows) verifyCredentialAncestors(dirname(target));
  const source = windows ? openWindowsMuseFile(authority) : openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(source, { bigint: true });
    if (fileStamp(stat) !== fileStamp(original) || !stat.isFile() || stat.nlink !== 1n || (!windows &&
      (stat.uid !== BigInt(process.getuid?.() ?? -1) || (stat.mode & 0o022n) !== 0n))) throw new Error("Untrusted auth file");
    const metadata = readBounded(source, museFileCap);
    if (fileStamp(fstatSync(source, { bigint: true })) !== fileStamp(stat) || realpathSync.native(target) !== target) {
      throw new Error("Muse auth file changed");
    }
    const login = JSON.parse(metadata) as { providers?: { meta?: { mechanism?: string; storage?: string } } } | null;
    if (login?.providers?.meta?.mechanism !== "oauth") throw new Error("Expected a Muse OAuth login");
    writeFileSync(auth, metadata, { mode: 0o600, flag: "wx" });
    return login.providers.meta.storage === "keychain";
  } finally { closeSync(source); }
}

function prepareMuse(scratch: string, repo: string, home: string, env: NodeJS.ProcessEnv, excluded: readonly string[]): void {
  const config = join(scratch, "config");
  const privateHome = join(scratch, "home");
  const auth = join(config, "muse", "auth.json");
  mkdirSync(join(config, "muse"), { recursive: true, mode: 0o700 });
  mkdirSync(join(privateHome, "Library"), { recursive: true, mode: 0o700 });
  const authority = process.env.MUSE_AUTH_PATH ?? join(museConfigDirectory(home), "auth.json");
  Object.assign(env, { HOME: privateHome, XDG_CONFIG_HOME: config, XDG_CACHE_HOME: join(scratch, "cache"),
    XDG_DATA_HOME: join(scratch, "data"), XDG_STATE_HOME: join(scratch, "state"), MUSE_AUTH_PATH: auth, MUSE_NO_AUTO_UPDATE: "1" });
  if (process.platform === "win32") env.USERPROFILE = privateHome;
  try {
    const target = externalToolPath(repo, authority, "Muse auth path");
    for (const root of excluded) externalToolPath(root, authority, "Muse auth path");
    if (stageMuseAuth(target, authority, auth) && process.platform === "darwin" && process.env.MUSE_AUTH_PATH === undefined) {
      const keychains = join(home, "Library", "Keychains");
      const directory = externalToolPath(repo, keychains, "Muse Keychain path");
      for (const root of excluded) externalToolPath(root, keychains, "Muse Keychain path");
      const stat = lstatSync(directory, { throwIfNoEntry: false });
      if (stat) {
        if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0 ||
            lstatSync(keychains).isSymbolicLink()) throw new Error("Untrusted Keychain directory");
        verifyCredentialAncestors(directory);
        symlinkSync(directory, join(privateHome, "Library", "Keychains"));
      }
    }
  } catch { throw new SeatUnavailable("Muse auth path is unqualified"); }
}

// A new config directory has no login (the macOS keychain entry is per directory): wanted for a pool seat, so
// only its token signs it in. A panel seat on the machine's own login keeps the default profile.
// The machine's own login is found in the default folder only.
function claudeConfig(env: NodeJS.ProcessEnv, scratch: string, route: ClaudeGatewayRoute | undefined): void {
  if (!route) return;
  const config = join(scratch, "claude");
  mkdirSync(config, { mode: 0o700 });
  Object.assign(env, { CLAUDE_CONFIG_DIR: config }, route.env);
}

// Repeated in the settings, which Claude Code applies over what a wrapper on PATH exported. It holds no key.
function seatSettings(route: ClaudeGatewayRoute | undefined): string {
  return route ? JSON.stringify({ ...JSON.parse(claudeSettings) as Json, env: route.env }) : claudeSettings;
}

/** What a Windows program needs beside HOME and PATH. A test names its own source. */
export function windowsSeatVariables(home: string, temp: string, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const { SystemRoot, SYSTEMROOT, SystemDrive, APPDATA, LOCALAPPDATA, ProgramData, ProgramFiles, WINDIR } = source;
  return { SystemRoot: SystemRoot ?? SYSTEMROOT, SystemDrive, APPDATA, LOCALAPPDATA, ProgramData, ProgramFiles, WINDIR,
    USERPROFILE: home, TEMP: temp, TMP: temp, NoDefaultCurrentDirectoryInExePath: "1" };
}

const museReadTools: readonly string[] = [
  "read_file", "list_dir", "grep", "glob", "search", "search_files", "list_files", "search_text",
];

export function prepareCli(binary: Binary, command: string, path: string, repo: string, home: string, scratch: string, cwd: string,
  standardTier = false, view?: string, excluded: readonly string[] = [], contributorMode = false, onPolicy?: () => void,
  discovery?: SeatToolDiscovery, gateway?: CodexGatewayRoute, claudeRoute?: ClaudeGatewayRoute): CliProfile {
  checkMachineStartup(binary, home, onPolicy);
  checkCheckoutStartup(cwd, home);
  const { USER, LOGNAME, LANG, LC_ALL, LC_CTYPE, TERM } = process.env;
  const env: NodeJS.ProcessEnv = { HOME: home, USER, LOGNAME, LANG, LC_ALL, LC_CTYPE, TERM, PATH: path, TMPDIR: scratch };
  if (process.platform === "win32") Object.assign(env, windowsSeatVariables(home, scratch));
  const offered = offeredSeatTools(discovery);
  const viewArgs = view === undefined ? [] : [viewProgram, view, ...(discovery ? [JSON.stringify({ discovery, scratch })] : [])];
  const mcpConfig = view === undefined ? {} : { [committedServerName]: { command: process.execPath, args: viewArgs } };
  const base = { binary, command, cwd, env, scratch,
    toolSurface: view === undefined ? [] : binary === "muse" ? museReadTools : committedToolSurface(discovery) };
  if (binary === "codex") {
    const privateHome = join(scratch, "home");
    const config = join(scratch, "codex");
    mkdirSync(privateHome, { mode: 0o700 });
    mkdirSync(config, { mode: 0o700 });
    const codexStore = gateway ? undefined : preserveCodexLogin(repo, home, config, excluded);
    Object.assign(env, { HOME: privateHome, CODEX_HOME: config, CODEX_SQLITE_HOME: join(scratch, "state") });
    if (process.platform === "win32") env.USERPROFILE = privateHome;
    const schema = join(scratch, "schema.json");
    writeFileSync(schema, JSON.stringify({
      type: "object", properties: { review: { type: "string", minLength: 1 } }, required: ["review"], additionalProperties: false,
    }), { mode: 0o600 });
    return { ...base, ...(codexStore && { codexStore }), ...(gateway && { gateway }), review: (model, effort, input) => ({ command, cwd, env, input, args: [
      "exec", "--ignore-user-config", "--ignore-rules", "--ephemeral", "--skip-git-repo-check",
      ...codexFeaturesOff.flatMap((feature) => ["--disable", feature]),
      // A model catalog entry can turn helper agents back on despite the multi_agent features; this key cannot be overridden by it.
      "-c", "agents.enabled=false",
      "-c", 'approval_policy="never"', "-c", 'web_search="disabled"', "-c", view === undefined ? "mcp_servers={}" :
        `mcp_servers={${committedServerName}={command=${JSON.stringify(process.execPath)},args=${JSON.stringify(viewArgs)},required=true,enabled_tools=${JSON.stringify(toolNames(offered))},default_tools_approval_mode="approve"}}`,
      "-c", "project_doc_max_bytes=0", "-c", "check_for_update_on_startup=false", "-c", 'history.persistence="none"',
      ...(gateway?.flags ?? ["-c", 'cli_auth_credentials_store="file"']), "-c", "tools.update_plan.enabled=false",
      "-c", `model_catalog_json=${JSON.stringify(join(scratch, "models.json"))}`,
      ...(standardTier ? ["-c", 'service_tier="default"'] : []),
      "-c", `model_reasoning_effort=${JSON.stringify(effort)}`, "--model", model, "--sandbox", "read-only",
      "--output-schema", schema, "-o", join(scratch, "review.json"), "--json", "-",
    ] }) };
  }
  if (binary === "claude") {
    Object.assign(env, { MAX_THINKING_TOKENS: "20000", DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", XDG_CACHE_HOME: join(scratch, "cache") });
    if (view !== undefined) Object.assign(env, { CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" });
    claudeConfig(env, scratch, claudeRoute);
    return { ...base, ...(claudeRoute && { claudeRoute }), review: (model, effort, input) => ({ command, cwd, env, input, args: [
      "-p", "--model", model, "--effort", effort, "--permission-mode", "plan",
      "--restricted", ...(view === undefined ? ["--safe-mode"] : []), "--tools", "", "--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers: mcpConfig }),
      ...(view === undefined ? [] : ["--allowedTools", base.toolSurface.join(",")]),
      "--setting-sources", "", "--disable-slash-commands", "--settings", seatSettings(claudeRoute),
      "--no-session-persistence", "--output-format", "stream-json", "--verbose",
    ] }) };
  }
  prepareMuse(scratch, repo, home, env, excluded);
  return { ...base, review: (model, effort, prompt) => {
    const promptPath = join(scratch, "prompt.txt");
    writeFileSync(promptPath, prompt, { mode: 0o600, flag: "wx" });
    // With a view, omit --preset empty and --max-model-steps 1 so read-only tools stay available; workspace stays untrusted.
    const workspaceArgs = view === undefined ? ["--preset", "empty", "--worktree", "off", "--max-model-steps", "1"]
      : ["--workspace", view, "--worktree", "off"];
    return { command, cwd, env, args: ["exec", "--provider", "meta", "--json", "--contributor-mode", contributorMode ? "on" : "off", "--model", model,
      "--reasoning-effort", effort, "--prompt-file", promptPath, ...workspaceArgs,
      "--approval-mode", "never", "--disable-shell", "--disable-write", "--disable-web-tools", "--disable-reminders",
      "--disable-request-user-input", "--no-foreign-personal-context", "--no-session-log", "--no-parallel-tool-calls",
      "--sandbox-network", "restricted"] };
  } };
}

const museConfigSources = ["defaults system_file", "defaults windows_machine_policy", "policy system_file", "policy windows_machine_policy"];
const museConfigCap = 16 * 1024;

/** Judges `muse config status --json`: undefined only when every known machine source is absent. */
export function museMachineConfigRefusal(output: string): string | undefined {
  let report: unknown;
  try { report = JSON.parse(output); }
  catch (error) { return `unreadable output (${(error as Error).name})`; }
  const { schema_version: schema, sources } = (report ?? {}) as { schema_version?: unknown; sources?: unknown };
  if (schema !== 1 || !Array.isArray(sources)) return "unreadable output";
  const missing = new Set(museConfigSources);
  for (const source of sources) {
    const { plane, source_class: kind, state } = (source ?? {}) as Record<string, unknown>;
    if (typeof plane !== "string" || typeof kind !== "string") return "unreadable output";
    const name = `${plane} ${kind}`;
    if (!missing.delete(name)) return `unexpected source ${name} is ${String(state)}`;
    if (state !== "absent") return `${name} is ${String(state)}`;
  }
  const [unreported] = missing;
  return unreported && `${unreported} is not reported`;
}

/** What `--version` must print for a staged build; only Windows names the build with `.exe`. */
export function museVersionText(command: string, platform: NodeJS.Platform = process.platform): string {
  const name = basename(command).replace(/^muse-bin-/u, "");
  const build = platform === "win32" ? name.replace(/\.exe$/u, "") : name;
  return `Muse Code ${build.split("-")[0]} (${build})`;
}

async function qualifyMuse(profile: CliProfile, deadline: number, signal: AbortSignal, gate?: SeatProcessGate,
  unverifiedDrain?: (words: string) => void, checkLaunch?: () => void): Promise<void> {
  const expected = museVersionText(profile.command);
  let probed = "version";
  const preparation: SeatProcessGate | undefined = gate && (start => gate(start, "preparation").catch(error => {
    if (error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError")) throw error;
    throw new SeatQualificationError(`Muse ${probed} probe could not be admitted`);
  }));
  async function inspect(args: string[], capture: CliSeatCapture): Promise<boolean> {
    const timeout = Math.max(1, Math.min(cliCheckLimitMs, deadline - Date.now()));
    const probe = await runSeatCli({ ...profile, args, unverifiedDrain,
      ...(process.platform === "win32" && { windowsDeadline: Math.min(deadline, Date.now() + timeout) }) },
    AbortSignal.any([signal, AbortSignal.timeout(timeout)]), capture, preparation, checkLaunch);
    if (!probe.canRemoveScratch) unverifiedDrain?.("");
    if (probe.outcome.status === "harness_error") throw new SeatQualificationError(probe.outcome.reason);
    return probe.outcome.status === "reviewed";
  }
  let output = "";
  if (!await inspect(["--version"], {
    record(line) { if (line.trim()) output = output ? "unexpected output" : line.trim(); },
    finish(exit) {
      return exit.code === 0 && !exit.droppedRow && (output || exit.diagnostic.trim()) === expected
        ? { status: "reviewed", text: expected, usage: null } : { status: "unavailable", reason: "Muse version is unqualified" };
    },
  })) throw new SeatUnavailable("Muse version could not be verified");
  // Windows machine sources include the registry, so Muse reports them; elsewhere they are fixed paths.
  if (process.platform !== "win32") return;
  probed = "config";
  const report: string[] = [];
  let size = 0;
  let refusal: string | undefined;
  if (await inspect(["config", "status", "--json"], {
    record(line) {
      size += Buffer.byteLength(line) + 1;
      if (size <= museConfigCap) report.push(line);
    },
    finish(exit) {
      refusal = exit.code !== 0 || exit.droppedRow || size > museConfigCap ? "unreadable output" : museMachineConfigRefusal(report.join("\n"));
      return refusal === undefined ? { status: "reviewed", text: "absent", usage: null }
        : { status: "unavailable", reason: "Muse machine configuration is unqualified" };
    },
  })) return;
  if (refusal !== undefined) throw new SeatUnavailable(`CLI startup configuration is unqualified: ${refusal}`, "policy");
  throw new SeatUnavailable("Muse machine configuration could not be verified");
}

/** The one requested model's catalog entry with every tool it could turn on removed; nothing when it is not listed. */
export function strippedCodexCatalog(output: string, model: string): string | undefined {
  const selected = (JSON.parse(output) as { models: Json[] }).models.find(({ slug }) => slug === model);
  return selected && JSON.stringify({ models: [{
    ...selected, apply_patch_tool_type: null, experimental_supported_tools: [], supports_search_tool: false, tool_mode: null,
  }] });
}

export async function qualifyCli(profile: CliProfile, model: string, deadline: number, signal: AbortSignal,
  gate?: SeatProcessGate, unverifiedDrain?: (words: string) => void, checkLaunch?: () => void,
  observe?: (reading: Qualification) => void): Promise<void> {
  if (profile.binary === "muse") return qualifyMuse(profile, deadline, signal, gate, unverifiedDrain, checkLaunch);
  let drainUnverified = false;
  const pooled = profile.claudeRoute !== undefined;
  // The route's listener runs on this event loop, so a synchronous check could never be answered.
  if (pooled && !gate) throw new SeatUnavailable("Claude pool qualification requires review admission");
  async function inspect(args: string[], loginStatus = false): Promise<string> {
    signal.throwIfAborted();
    const timeout = Math.max(1, Math.min(cliCheckLimitMs, deadline - Date.now()));
    if (gate) {
      let loginExit: number | null = 0;
      const output = (await runReviewPreparation({ command: profile.command, args, cwd: profile.cwd, env: profile.env,
        ...(gate.windowsPreparation && { windowsDeadline: Math.min(deadline, Date.now() + timeout), checkLaunch,
          ...(loginStatus && { seatExit: (code: number | null) => { loginExit = code; } }) }),
        limit: 2 * 1024 * 1024, stderrFallback: true, unverifiedDrain: unverifiedDrain && ((words: string) => {
          drainUnverified = true;
          unverifiedDrain(words);
        }) }, AbortSignal.any([signal, AbortSignal.timeout(timeout)]), gate)).toString("utf8").trim();
      if (loginExit === 0 || loginExit === 1 && qualifyingLogin(profile.binary, output, pooled) === "unqualified") return output;
      throw new Error("CLI preflight failed");
    }
    if (process.platform === "win32") throw new SeatUnavailable("Windows CLI qualification requires review admission");
    const result = spawnSync(profile.command, args, {
      cwd: profile.cwd, env: profile.env, timeout, maxBuffer: 2 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", windowsHide: true,
    });
    if (result.error) throw new Error("CLI preflight failed");
    const output = result.stdout.trim() || result.stderr.trim();
    if (result.status === 0 || loginStatus && result.status === 1 && qualifyingLogin(profile.binary, output) === "unqualified") return output;
    throw new Error("CLI preflight failed");
  }
  let check = "version";
  let seenVersion = "unknown version";
  try {
    const version = await inspect(["--version"]);
    const prior = reviewCliQualification(profile.binary, version);
    seenVersion = prior.cliVersion ?? seenVersion;
    observe?.(prior);
    if (prior.version !== "qualified") throw new Error();
    check = "subscription login";
    if (profile.binary === "codex") {
      if (!profile.gateway) {
        const login = qualifyingLogin("codex", await inspect(["-c", 'cli_auth_credentials_store="file"', "login", "status"], true));
        observe?.({ ...prior, login });
        if (login !== "signed-in") throw new Error();
      }
      check = "bundled model catalog";
      const stripped = strippedCodexCatalog(await inspect(["debug", "models", "--bundled"]), model);
      if (stripped === undefined) {
        check = `bundled model catalog for ${model}`;
        throw new Error();
      }
      check = "model catalog setup";
      writeFileSync(join(profile.scratch, "models.json"), stripped, { mode: 0o600, flag: "wx" });
      return;
    }
    const login = qualifyingLogin("claude", await inspect(["auth", "status", "--json"], true), pooled);
    observe?.({ ...prior, login });
    if (login !== "signed-in") throw new Error();
  } catch {
    const name = profile.binary === "codex" ? "Codex" : "Claude";
    const message = `${name} CLI ${check} check failed (${seenVersion})`;
    if (check === "version" && !drainUnverified && !signal.aborted) throw new SeatVersionUnavailable(message);
    throw new SeatUnavailable(message);
  }
}
