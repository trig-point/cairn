import { createHash } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse, TomlError } from "smol-toml";
import { isResumeSessionId } from "@cairn/contract";
import { CODEX_PROFILE_FOLDER_NAME } from "@cairn/contract/config";
import { agentProfileIdentitySchema, type AgentProfileIdentity } from "@cairn/contract/fleet";
import { profileDigest } from "./agent-profile.ts";
import { readVerifiedAgentProfile } from "./agent-profile-store.ts";
import type { CodexProfileOptions, manageCodexProfile } from "./codex-profile.ts";
import { SYSTEM_DURABLE_WRITE_OPERATIONS, writeFileDurably } from "./durable-write.ts";
import { isRecord, type CodexAppServerClient } from "./transcript/codex/app-server.ts";
import { CODEX_CONFIG_MAX_BYTES } from "./trust/codex-trust.ts";

type Readiness = Pick<Awaited<ReturnType<typeof manageCodexProfile>>, "identity" | "snapshot">;
const DIRECTORIES = ["sessions", "archived_sessions", "thread-writer-locks"];
const FILES = ["config.toml", "auth.json"];
const MANAGED = ["AGENTS.md", "skills/orchestrator", "workflows/managed-lane-launch.md"];
const CONFIG_KEYS = new Set(["approval_policy", "check_for_update_on_startup", "cli_auth_credentials_store",
  "model", "model_provider", "model_providers", "model_reasoning_effort", "projects", "sandbox_mode", "service_tier", "mcp_servers"]);
const ROUTE_KEY = /^(?:model_provider|model_providers(?:\.[\w-]+)*|model_reasoning_effort|service_tier|check_for_update_on_startup)$/u;
const SYSTEM_CONFIGS = ["/etc/codex/config.toml", "/etc/codex/managed_config.toml"];
const SERVER_NAME = /^[A-Za-z0-9_-]+$/u;
const HOME_KEY = "HOME";

export type CodexProfileLaunch = Readonly<{
  identity: AgentProfileIdentity;
  environment: Record<string, string> & { CODEX_HOME: string; CODEX_SQLITE_HOME: string };
  executable: string;
  configArgs: readonly string[];
  probeDigest: string;
  resumeFlags?: readonly string[];
  processHome: string;
  pinFlags(launchFlags: readonly string[]): string[];
  verify(): void;
  journal(sessionId: string, attempt: string, invocationFlags: readonly string[]): string;
}>;

function stat(path: string) {
  try { return lstatSync(path); }
  catch (error) { if (isRecord(error) && error.code === "ENOENT") return undefined; throw error; }
}

/** The one read failure whose message is safe to log: it holds a path and two sizes, nothing from the file. */
export class CodexProfileFileTooLargeError extends Error {
  public constructor(path: string, size: number, limit: number) {
    super(`Codex profile file ${JSON.stringify(path)} is ${size} bytes, over the limit of ${limit}.`);
  }
}

function read(path: string, limit: number): Buffer {
  const info = stat(path);
  if (info === undefined || !info.isFile()) throw new Error("Codex profile file is unavailable.");
  if (info.size > limit) throw new CodexProfileFileTooLargeError(path, info.size, limit);
  const bytes = readFileSync(path);
  if (bytes.length > limit || realpathSync(path) !== path) throw new Error("Codex profile file changed.");
  return bytes;
}

function hash(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function ensureDirectory(path: string): void {
  mkdirSync(path, { mode: 0o700, recursive: true });
  if (realpathSync(path) !== path || !stat(path)?.isDirectory()) throw new Error("Codex profile directory changed.");
}

function assertLink(path: string, target: string): void {
  if (readlinkSync(path) !== target) throw new Error("Codex profile link changed.");
}

function ensureLink(path: string, target: string): void {
  ensureDirectory(dirname(path));
  try { symlinkSync(target, path); }
  catch (error) { if (!isRecord(error) || error.code !== "EEXIST") throw error; }
  assertLink(path, target);
}

function createOnce(path: string, contents: string): void {
  const saved = writeFileDurably(path, contents, 0o400, {
    ...SYSTEM_DURABLE_WRITE_OPERATIONS,
    rename(from, to) {
      try { linkSync(from, to); }
      catch (error) {
        if (!isRecord(error) || error.code !== "EEXIST" || !read(to, 65_536).equals(Buffer.from(contents))) throw error;
      }
      unlinkSync(from);
    },
  });
  if (!saved.written) throw new Error("Codex session pin could not be recorded.");
  SYSTEM_DURABLE_WRITE_OPERATIONS.syncDirectory(dirname(dirname(path)));
}

function journalRoot(stateRoot: string, nodeId: string): string {
  return join(stateRoot, "codex-profile-sessions", profileDigest(nodeId));
}

function parseConfig(path: string, text: string, linesBefore = 0): Record<string, unknown> {
  try { return parse(text); }
  catch (error) {
    if (!(error instanceof TomlError)) throw error;
    // eslint-disable-next-line preserve-caught-error -- the parser's message quotes the file, which can hold a key.
    throw new Error(`Codex config file ${JSON.stringify(path)} is not valid TOML at line ${linesBefore + error.line}.`);
  }
}

/** Codex appends these UI counters through the shared config link on first use. */
function isUiCounters(tui: unknown): boolean {
  if (!isRecord(tui)) return false;
  const { screen_reader_detection_done, model_availability_nux, ...settings } = tui;
  return Object.keys(settings).length === 0
    && (screen_reader_detection_done === undefined || typeof screen_reader_detection_done === "boolean")
    && (model_availability_nux === undefined || (isRecord(model_availability_nux)
      && Object.values(model_availability_nux).every(count => Number.isSafeInteger(count) && Number(count) >= 0)));
}

// Only pins saved before the digest was taken from the parsed document still depend on these bytes.
function launchConfigBytes(path: string, config: Buffer): Buffer {
  const text = config.toString("utf8");
  const offset = text.lastIndexOf("\n[tui]\n");
  if (offset < 0) return config;
  const { tui, ...other } = parseConfig(path, text.slice(offset), text.slice(0, offset).split("\n").length - 1);
  if (Object.keys(other).length !== 0 || !isUiCounters(tui)) return config;
  return Buffer.from(text.slice(0, offset));
}

// Codex adds a trust table for every folder it is used in, so only the start's own table is hashed.
function launchDigest(document: Record<string, unknown>, cwd: string, project: unknown): string {
  return hash(Buffer.from(JSON.stringify({ ...document, projects: { [cwd]: project } },
    (_key, value: unknown) => isRecord(value) ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : 1)) : value)));
}

function tomlString(value: string): string {
  return `"${[...value].map(char => {
    const code = char.charCodeAt(0);
    if (char === "\\" || char === '"') return `\\${char}`;
    return code < 0x20 || code === 0x7f ? `\\u${code.toString(16).padStart(4, "0")}` : char;
  }).join("")}"`;
}

function overrides(flags: readonly string[]): unknown[] {
  const documents: unknown[] = [];
  for (let index = 0; index < flags.length; index += 1) {
    const flag = flags[index];
    const value = flag === "-c" || flag === "--config" ? flags[++index] : flag?.startsWith("--config=") ? flag.slice(9) : undefined;
    if (value === undefined) continue;
    // Codex reads a value that does not parse as TOML as a plain string.
    const separator = value.indexOf("=");
    const asString = `${value.slice(0, Math.max(separator, 0))}=${tomlString(value.slice(separator + 1).trim())}`;
    try { documents.push(parse(value)); }
    catch {
      try { documents.push(parse(asString)); }
      catch { if (/^\s*["']?(?:mcp_servers|model_providers)\b/u.test(value)) throw new Error("Codex launch flag could not be read."); }
    }
  }
  return documents;
}

/** Stdio MCP servers that need the user's HOME back; refuses inputs the swapped HOME cannot serve. */
export function codexHomeServers(documents: readonly unknown[]): string[] {
  const servers = new Map<string, { command: boolean; url: boolean; home: boolean; enabled: boolean }>();
  for (const document of documents) {
    if (!isRecord(document)) continue;
    if (isRecord(document.model_providers) && Object.values(document.model_providers).some(provider => isRecord(provider)
      && ["auth", "gateway_oauth", "aws"].some(key => provider[key] !== undefined))) {
      throw new Error("Codex command-backed provider auth is unqualified for pinned launches.");
    }
    if (!isRecord(document.mcp_servers)) continue;
    for (const [name, server] of Object.entries(document.mcp_servers)) {
      if (!SERVER_NAME.test(name) || !isRecord(server)) throw new Error(`Codex MCP server name ${JSON.stringify(name)} is unqualified.`);
      const entry = servers.get(name) ?? { command: false, url: false, home: false, enabled: true };
      entry.command ||= server.command !== undefined;
      entry.url ||= server.url !== undefined;
      entry.home ||= isRecord(server.env) && server.env.HOME !== undefined;
      if (typeof server.enabled === "boolean") entry.enabled = server.enabled;
      servers.set(name, entry);
    }
  }
  const http = [...servers].find(([, server]) => server.url && server.enabled);
  // Keyring-held OAuth tokens are out of reach once HOME moves off the login keychain.
  if (http !== undefined) throw new Error(`Codex HTTP MCP server ${http[0]} is unqualified for pinned launches.`);
  return [...servers].filter(([, server]) => server.command && !server.home).map(([name]) => name);
}

function assertHomeOffProjectChain(cwd: string, userHome: string): void {
  const home = realpathSync(userHome);
  let root = cwd;
  for (let directory = cwd; directory !== dirname(directory); directory = dirname(directory)) {
    if (stat(join(directory, ".git")) !== undefined) { root = directory; break; }
  }
  for (let directory = cwd; ; directory = dirname(directory)) {
    // Codex would scan the user's own skill folder as a project skill root.
    if (directory === home) throw new Error("Codex project folder contains the user home.");
    if (directory === root || directory === dirname(directory)) return;
  }
}

function captureConfig(home: string, cwd: string, flags: readonly string[], userHome: string) {
  const configPath = join(home, "config.toml");
  const config = read(configPath, CODEX_CONFIG_MAX_BYTES);
  const parsed = parseConfig(configPath, config.toString("utf8"));
  const { tui, ...withoutTui } = parsed;
  const document = isUiCounters(tui) ? withoutTui : parsed;
  const project = isRecord(document.projects) ? document.projects[cwd] : undefined;
  if (Object.keys(document).some(key => !CONFIG_KEYS.has(key))
    || (document.cli_auth_credentials_store !== undefined && document.cli_auth_credentials_store !== "file")
    || !isRecord(project) || project.trust_level !== "trusted"
    || flags.length % 2 !== 0 || flags.some((flag, index) => index % 2 === 0
      ? flag !== "-c" && flag !== "--config" : !ROUTE_KEY.test(flag.split("=", 1)[0] ?? ""))) {
    throw new Error("Codex profile launch configuration is unqualified.");
  }
  for (let directory = cwd; ; directory = dirname(directory)) {
    const candidate = join(directory, ".codex");
    if (candidate !== home && stat(candidate) !== undefined) throw new Error("Project Codex overrides are unqualified.");
    if (directory === dirname(directory)) break;
  }
  if (stat(join(home, "hooks.json")) !== undefined || stat(join(home, "rules")) !== undefined) {
    throw new Error("Codex local hooks or command rules are unqualified.");
  }
  assertHomeOffProjectChain(cwd, userHome);
  for (const path of SYSTEM_CONFIGS.filter(candidate => stat(candidate) !== undefined)) {
    const layer = parseConfig(path, read(realpathSync(path), 65_536).toString("utf8"));
    if (layer.mcp_servers !== undefined) throw new Error("System Codex MCP servers are unqualified for pinned launches.");
    codexHomeServers([layer]);
  }
  codexHomeServers([document, ...overrides(flags)]);
  return { configuration: { digest: launchDigest(document, cwd, project), trust: "trusted" }, document,
    wholeFileDigest: hash(launchConfigBytes(configPath, config)) };
}

export function assertCodexLaunchConfig(options: CodexProfileOptions): void {
  captureConfig(realpathSync(options.codexHome), realpathSync(options.cwd), options.configArgs ?? [], options.environment.HOME ?? "");
}

export function prepareCodexProfileLaunch(options: CodexProfileOptions, ready: Readiness,
  saved?: { path: string; digest: string; sessionId: string; attempt: string; invocationFlags: string[] }): CodexProfileLaunch {
  const { key, executableDigest, hookless, files } = ready.snapshot;
  if (!hookless || files.length === 0 || files.length > 64 || options.environment.CODEX_SQLITE_HOME !== undefined) {
    throw new Error("Codex profile launch is unqualified.");
  }
  const ordinary = realpathSync(options.codexHome);
  const executable = realpathSync(options.executable);
  const cwd = realpathSync(options.cwd);
  const flags = options.configArgs ?? [];
  const owner = join(ordinary, CODEX_PROFILE_FOLDER_NAME);
  const snapshot = join(owner, key);
  const view = join(owner, "homes", key);
  const root = journalRoot(options.stateRoot, options.nodeId);
  const cutoff = join(root, "cutover");
  const providedHome = options.environment.HOME;
  if (providedHome === undefined || providedHome.length === 0) throw new Error("Codex user home is unavailable.");
  const userHome: string = providedHome;
  const { configuration, document, wholeFileDigest } = captureConfig(ordinary, cwd, flags, userHome);
  const processHome = join(owner, "user-home");
  const descriptor = { identity: ready.identity, key, executable, executableDigest, cwd, flags, configuration, files };
  if (saved !== undefined) {
    const { sessionId, attempt, invocationFlags } = saved;
    // A pin saved by an earlier release holds the digest of the whole file.
    if (![configuration.digest, wholeFileDigest].some(digest => saved.digest === profileDigest(JSON.stringify({ sessionId, attempt,
      descriptor: { ...descriptor, configuration: { ...configuration, digest }, invocationFlags } })))) {
      throw new Error("Codex resume configuration changed.");
    }
  }
  const links = [
    ...MANAGED.map(name => [join(view, name), join(snapshot, name)] as const),
    ...[...DIRECTORIES, ...FILES].map(name => [join(view, name), join(ordinary, name)] as const),
  ];
  ensureDirectory(root);
  if (stat(cutoff) === undefined) {
    if (stat(join(owner, "homes")) !== undefined) throw new Error("Codex profile cutoff is missing.");
    createOnce(cutoff, String(Math.floor(Date.now() / 1000)));
  }
  ensureDirectory(view);
  for (const directory of DIRECTORIES) ensureDirectory(join(ordinary, directory));
  for (const [path, target] of links) ensureLink(path, target);
  const environment = { HOME: userHome, CODEX_HOME: view, CODEX_SQLITE_HOME: ordinary,
    ...(options.environment.PATH === undefined ? {} : { PATH: options.environment.PATH }),
    ...(options.environment.SHELL === undefined ? {} : { SHELL: options.environment.SHELL }) };
  const probeDigest = profileDigest(JSON.stringify([userHome, view, ordinary, cwd, options.executable]));
  function verify(): void {
    if ((saved !== undefined && hash(read(saved.path, 65_536)) !== saved.digest)
      || JSON.stringify(captureConfig(ordinary, cwd, flags, userHome).configuration) !== JSON.stringify(configuration)
      || realpathSync(options.executable) !== executable || hash(readFileSync(executable)) !== executableDigest
      || realpathSync(view) !== view || realpathSync(snapshot) !== snapshot
      || ["AGENTS.override.md", "hooks.json", "rules"].some(name => stat(join(view, name)) !== undefined)
      || files.some(file => hash(read(join(snapshot, file.path), 65_536)) !== file.sha256)) {
      throw new Error("Codex launch pin changed.");
    }
    for (const [path, target] of links) assertLink(path, target);
    for (const directory of DIRECTORIES) {
      const path = join(ordinary, directory);
      if (!stat(path)?.isDirectory() || realpathSync(path) !== path) throw new Error("Shared Codex storage changed.");
    }
    const auth = join(ordinary, "auth.json");
    if (stat(auth) !== undefined && (!stat(auth)?.isFile() || realpathSync(auth) !== auth)) throw new Error("Codex auth path changed.");
    const homeInfo = stat(processHome);
    if (homeInfo === undefined || !homeInfo.isDirectory() || (homeInfo.mode & 0o077) !== 0
      || homeInfo.uid !== process.getuid?.() || realpathSync(processHome) !== processHome) throw new Error("Codex process home changed.");
    if (stat(join(processHome, ".agents")) !== undefined) throw new Error(`Codex process home holds user skills: ${join(processHome, ".agents")}`);
  }
  try { mkdirSync(processHome, { mode: 0o700 }); }
  catch (error) { if (!isRecord(error) || error.code !== "EEXIST") throw error; }
  verify();
  const pinFlags = (launchFlags: readonly string[]) => [
    "-c", `shell_environment_policy.set.HOME=${tomlString(userHome)}`,
    // V2 captures startup with the tool HOME and restores functions in the command shell.
    "-c", "features.shell_snapshot_v2=true",
    "-c", "suppress_unstable_features_warning=true",
    ...codexHomeServers([document, ...overrides(launchFlags)]).flatMap(name => ["-c", `mcp_servers.${name}.env.${HOME_KEY}=${tomlString(userHome)}`])];
  return { identity: ready.identity, environment, executable, configArgs: flags, probeDigest, verify, processHome, pinFlags,
    ...(saved === undefined ? {} : { resumeFlags: saved.invocationFlags }),
    journal(sessionId, attempt, invocationFlags) {
      if (!isResumeSessionId(sessionId)) throw new Error("Codex session ID is invalid.");
      verify();
      const text = JSON.stringify({ sessionId, attempt, descriptor: { ...descriptor,
        invocationFlags: ["--no-daemon", "resume", sessionId, ...invocationFlags] } });
      if (Buffer.byteLength(text) > 65_536) throw new Error("Codex session pin exceeds its size limit.");
      createOnce(join(root, sessionId), text);
      return profileDigest(text);
    } };
}

export function prepareCodexProfileResume(options: CodexProfileOptions, sessionId: string, digest: string): CodexProfileLaunch {
  if (!isResumeSessionId(sessionId)) throw new Error("Codex session ID is invalid.");
  const path = join(journalRoot(options.stateRoot, options.nodeId), sessionId);
  const bytes = read(path, 65_536);
  const record: unknown = JSON.parse(bytes.toString("utf8"));
  if (hash(bytes) !== digest || !isRecord(record) || record.sessionId !== sessionId || typeof record.attempt !== "string"
    || !isRecord(record.descriptor)) throw new Error("Codex session pin changed.");
  const { key, executableDigest, files, invocationFlags } = record.descriptor;
  if (typeof key !== "string" || !/^[a-f0-9]{64}\.[a-f0-9]{64}$/u.test(key) || typeof executableDigest !== "string"
    || !Array.isArray(files) || !files.every(validPinFile) || !Array.isArray(invocationFlags)
    || !invocationFlags.every(flag => typeof flag === "string")) throw new Error("Codex session pin is invalid.");
  return prepareCodexProfileLaunch(options, {
    identity: agentProfileIdentitySchema.parse(record.descriptor.identity), snapshot: { key, executableDigest, files, hookless: true },
  }, { path, digest, sessionId, attempt: record.attempt, invocationFlags });
}

function validPinFile(file: unknown): file is { path: string; sha256: string } {
  return isRecord(file) && typeof file.sha256 === "string" && /^[a-f0-9]{64}$/u.test(file.sha256)
    && typeof file.path === "string" && /^(?:AGENTS\.md|skills\/orchestrator\/(?:SKILL\.md|references\/[a-z0-9-]+\.md)|workflows\/managed-lane-launch\.md)$/u.test(file.path);
}

export async function codexResumeIsLegacy(options: Readonly<{
  stateRoot: string; nodeId: string; home: string; server: CodexAppServerClient;
  sessionId: string; signal: AbortSignal; remainingMs: () => number;
}>): Promise<boolean> {
  const root = journalRoot(options.stateRoot, options.nodeId);
  if (stat(join(root, options.sessionId)) !== undefined) return false;
  const cutoff = join(root, "cutover");
  if (stat(cutoff) === undefined) return stat(join(options.home, CODEX_PROFILE_FOLDER_NAME)) === undefined && stat(root) === undefined
    && readVerifiedAgentProfile(options.stateRoot, options.nodeId).status === "absent";
  const value = read(cutoff, 16).toString("utf8");
  if (!/^\d{10}$/u.test(value)) return false;
  const reply = await options.server.call({ method: "thread/read", params: { threadId: options.sessionId, includeTurns: false },
    signal: options.signal, remainingMs: options.remainingMs });
  return isRecord(reply) && isRecord(reply.thread) && Number.isSafeInteger(reply.thread.createdAt)
    && Number(reply.thread.createdAt) < Number(value);
}

export function codexPaneProbe(nonce: string, expectedDigest: string): string {
  const command = 'const { HOME, CODEX_HOME, CODEX_SQLITE_HOME } = process.env; '
    + 'const values = JSON.stringify([HOME, CODEX_HOME, CODEX_SQLITE_HOME, process.cwd(), process.argv[1]]); '
    + 'const digest = require("node:crypto").createHash("sha256").update(values).digest("hex"); '
    + 'process.stdout.write(process.argv[2] + (digest === process.argv[3] ? ":verified\\n" : ":refused\\n"));';
  return `set +x; NODE_OPTIONS= NODE_PATH= command node -e '${command}' "$(command -v codex 2>&-)" '${nonce}' '${expectedDigest}' 2>&-`
    + ` || printf '%s%s\\n' '${nonce}' ':refused'`;
}
