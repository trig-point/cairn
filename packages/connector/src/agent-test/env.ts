import { chmod, mkdir } from "node:fs/promises";
import { posix, win32 } from "node:path";
import { pinnedMcpFolders } from "../mcp-registration.ts";

export type AgentTestDirectories = Readonly<{
  root: string;
  home: string;
  config: string;
  cache: string;
  data: string;
  state: string;
  tmp: string;
  work: string;
  claudeConfig: string;
  codexHome: string;
  codexSqlite: string;
  museDir: string;
  museAuth: string;
  appData?: string;
  localAppData?: string;
}>;

const POSIX_ALLOW = [
  "PATH", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "COLORTERM", "SHELL",
  "USER", "LOGNAME", "TZ", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
] as const;

const WINDOWS_ALLOW = [
  "PATH", "PATHEXT", "COMSPEC", "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "OS",
  "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "PROGRAMFILES", "PROGRAMFILES(X86)",
  "COMMONPROGRAMFILES", "PROGRAMDATA", "TERM", "TZ", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
] as const;

const ISOLATED_KEYS = new Set([
  "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
  "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME",
  "TMPDIR", "TMP", "TEMP", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "CODEX_SQLITE_HOME", "MUSE_AUTH_PATH",
]);

const STATIC_TEST_ENV: readonly (readonly [string, string])[] = [
  ["DISABLE_AUTOUPDATER", "1"],
  ["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1"],
  ["CLAUDE_CODE_DISABLE_AUTO_MEMORY", "1"],
  ["MUSE_NO_AUTO_UPDATE", "1"],
  ["NO_PROXY", "localhost,127.0.0.1,::1"],
  ["no_proxy", "localhost,127.0.0.1,::1"],
];

function readEnv(env: NodeJS.ProcessEnv, name: string, caseInsensitive: boolean): string | undefined {
  if (!caseInsensitive) return env[name];
  const upper = name.toUpperCase();
  return Object.entries(env).find(([key]) => key.toUpperCase() === upper)?.[1];
}

function insideRoot(root: string, target: string, paths: typeof posix): boolean {
  const offset = paths.relative(root, target);
  return offset !== "" && !offset.startsWith("..") && !paths.isAbsolute(offset);
}

function requireNonEmpty(key: string, value: string): string {
  if (value.trim() === "") throw new Error(`Empty environment value refused: ${key}`);
  return value;
}

export function agentTestDirectories(runDir: string, platform: NodeJS.Platform = process.platform): AgentTestDirectories {
  const paths = platform === "win32" ? win32 : posix;
  if (runDir.trim() === "" || !paths.isAbsolute(runDir)) throw new Error("Agent test run folder must be an absolute path");
  const root = paths.normalize(runDir);
  const museDir = paths.join(root, "muse");
  return {
    root,
    home: paths.join(root, "home"),
    config: paths.join(root, "config"),
    cache: paths.join(root, "cache"),
    data: paths.join(root, "data"),
    state: paths.join(root, "state"),
    tmp: paths.join(root, "tmp"),
    work: paths.join(root, "work"),
    claudeConfig: paths.join(root, "claude"),
    codexHome: paths.join(root, "codex"),
    codexSqlite: paths.join(root, "codex-sqlite"),
    museDir,
    museAuth: paths.join(museDir, "auth.json"),
    ...(platform === "win32"
      ? { appData: paths.join(root, "appdata", "roaming"), localAppData: paths.join(root, "appdata", "local") }
      : {}),
  };
}

function buildRealMcpEnv(realEnv: NodeJS.ProcessEnv, isWin: boolean, paths: typeof posix): Record<string, string> {
  const realHome = isWin
    ? (readEnv(realEnv, "USERPROFILE", true) ?? readEnv(realEnv, "HOME", true))
    : readEnv(realEnv, "HOME", false);
  if (realHome === undefined || realHome.trim() === "" || !paths.isAbsolute(realHome)) {
    throw new Error("Real home environment variable is missing or empty");
  }
  const entries = new Map<string, string>([["HOME", realHome]]);
  if (isWin) {
    entries.set("USERPROFILE", realHome);
    for (const winVar of ["APPDATA", "LOCALAPPDATA"] as const) {
      const value = readEnv(realEnv, winVar, true);
      if (value !== undefined) entries.set(winVar, requireNonEmpty(winVar, value));
    }
  }
  for (const [key, value] of Object.entries(pinnedMcpFolders(realEnv))) {
    entries.set(key, requireNonEmpty(key, value));
  }
  return Object.fromEntries(entries);
}

function isolatedEnvEntries(dirs: AgentTestDirectories, isWin: boolean, paths: typeof posix): Map<string, string> {
  const entries = new Map<string, string>([
    ["HOME", dirs.home],
    ["USERPROFILE", dirs.home],
    ["XDG_CONFIG_HOME", dirs.config],
    ["XDG_CACHE_HOME", dirs.cache],
    ["XDG_DATA_HOME", dirs.data],
    ["XDG_STATE_HOME", dirs.state],
    ["TMPDIR", dirs.tmp],
    ["TMP", dirs.tmp],
    ["TEMP", dirs.tmp],
    ["CLAUDE_CONFIG_DIR", dirs.claudeConfig],
    ["CODEX_HOME", dirs.codexHome],
    ["CODEX_SQLITE_HOME", dirs.codexSqlite],
    ["MUSE_AUTH_PATH", dirs.museAuth],
  ]);
  if (isWin) {
    entries.set("APPDATA", dirs.appData!);
    entries.set("LOCALAPPDATA", dirs.localAppData!);
    const rootPrefix = win32.parse(dirs.home).root;
    if (/^[A-Za-z]:\\$/u.test(rootPrefix)) {
      entries.set("HOMEDRIVE", rootPrefix.slice(0, 2));
      entries.set("HOMEPATH", dirs.home.slice(2));
    }
  }
  for (const [key, value] of entries) {
    requireNonEmpty(key, value);
    if (key !== "HOMEDRIVE" && key !== "HOMEPATH" && !insideRoot(dirs.root, value, paths)) {
      throw new Error(`Isolated variable escapes run folder: ${key}`);
    }
  }
  return entries;
}

/** Builds an allow-listed agent env inside runDir and a separate MCP env carrying real Cairn home vars. */
export function buildAgentTestEnvironment(options: Readonly<{
  runDir: string;
  realEnv: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  extra?: Readonly<Record<string, string>>;
}>): Readonly<{ dirs: AgentTestDirectories; agentEnv: Record<string, string>; mcpEnv: Record<string, string> }> {
  const platform = options.platform ?? process.platform;
  const isWin = platform === "win32";
  const paths = isWin ? win32 : posix;
  const dirs = agentTestDirectories(options.runDir, platform);
  const mcpEnv = buildRealMcpEnv(options.realEnv, isWin, paths);
  const agent = new Map<string, string>(STATIC_TEST_ENV);
  for (const key of isWin ? WINDOWS_ALLOW : POSIX_ALLOW) {
    const value = readEnv(options.realEnv, key, isWin);
    if (value !== undefined && value.length > 0) agent.set(key, value);
  }
  for (const [key, value] of isolatedEnvEntries(dirs, isWin, paths)) agent.set(key, value);
  for (const [key, value] of Object.entries(options.extra ?? {})) {
    if (ISOLATED_KEYS.has(key.toUpperCase())) throw new Error(`Cannot override isolated variable: ${key}`);
    agent.set(key, requireNonEmpty(key, value));
  }
  return { dirs, agentEnv: Object.fromEntries(agent), mcpEnv };
}

/** Creates the isolated run folder tree and a repo boundary in work/ so parent instructions are never read. */
export async function prepareAgentTestDirs(dirs: AgentTestDirectories, platform: NodeJS.Platform = process.platform): Promise<void> {
  const paths = platform === "win32" ? win32 : posix;
  const folders = [
    dirs.root, dirs.home, dirs.config, dirs.cache, dirs.data, dirs.state, dirs.tmp,
    dirs.work, paths.join(dirs.work, ".git"), dirs.claudeConfig, dirs.codexHome, dirs.codexSqlite, dirs.museDir,
    ...(dirs.appData === undefined ? [] : [dirs.appData]),
    ...(dirs.localAppData === undefined ? [] : [dirs.localAppData]),
  ];
  for (const folder of folders) await mkdir(folder, { recursive: true, mode: 0o700 });
  if (platform !== "win32") await chmod(dirs.root, 0o700);
}
