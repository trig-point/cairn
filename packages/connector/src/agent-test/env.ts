import { chmod, mkdir, writeFile } from "node:fs/promises";
import { posix, win32 } from "node:path";
import { CONFIG_HOME_FALLBACK_SEGMENTS, STATE_HOME_FALLBACK_SEGMENTS } from "@cairn/contract/config";
import { pinnedMcpFolders } from "../mcp-registration.ts";

export type AgentTestDirectories = ReturnType<typeof agentTestDirectories>;

const POSIX_ALLOW = ["LANG", "LC_ALL", "LC_CTYPE", "TERM", "COLORTERM", "USER", "LOGNAME", "TZ"] as const;
const WINDOWS_ALLOW = [
  "PATHEXT", "COMSPEC", "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "OS",
  "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "PROGRAMFILES", "PROGRAMFILES(X86)",
  "COMMONPROGRAMFILES", "PROGRAMDATA", "TERM", "TZ",
] as const;
const POSIX_SYSTEM_PATH = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"] as const;

const ISOLATED_KEYS = new Set([
  "PATH", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
  "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME",
  "TMPDIR", "TMP", "TEMP", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "CODEX_SQLITE_HOME", "MUSE_AUTH_PATH",
]);

const STATIC_TEST_ENV: readonly (readonly [string, string])[] = [
  ["DISABLE_AUTOUPDATER", "1"], ["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1"],
  ["CLAUDE_CODE_DISABLE_AUTO_MEMORY", "1"], ["MUSE_NO_AUTO_UPDATE", "1"],
  ["NO_PROXY", "localhost,127.0.0.1,::1"], ["no_proxy", "localhost,127.0.0.1,::1"],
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

function agentTestDirectories(runDir: string, nodeExecutable: string, platform: NodeJS.Platform = process.platform) {
  const paths = platform === "win32" ? win32 : posix;
  if (runDir.trim() === "" || !paths.isAbsolute(runDir)) throw new Error("Agent test run folder must be an absolute path");
  const root = paths.normalize(runDir);
  const museDir = paths.join(root, "muse");
  return {
    root, bin: paths.join(root, "bin"), home: paths.join(root, "home"), config: paths.join(root, "config"),
    cache: paths.join(root, "cache"), data: paths.join(root, "data"), state: paths.join(root, "state"),
    tmp: paths.join(root, "tmp"), work: paths.join(root, "work"), claudeConfig: paths.join(root, "claude"),
    codexHome: paths.join(root, "codex"), codexSqlite: paths.join(root, "codex-sqlite"), museDir,
    museAuth: paths.join(museDir, "auth.json"), nodeExecutable: paths.normalize(nodeExecutable),
    ...(platform === "win32"
      ? { appData: paths.join(root, "appdata", "roaming"), localAppData: paths.join(root, "appdata", "local") }
      : {}),
  } as const;
}

function buildRealMcpEnv(realEnv: NodeJS.ProcessEnv, isWin: boolean, paths: typeof posix): Record<string, string> {
  const realHome = isWin
    ? (readEnv(realEnv, "HOME", true) ?? readEnv(realEnv, "USERPROFILE", true))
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
  const pinned = pinnedMcpFolders(realEnv);
  entries.set("XDG_CONFIG_HOME", pinned.XDG_CONFIG_HOME !== undefined
    ? requireNonEmpty("XDG_CONFIG_HOME", pinned.XDG_CONFIG_HOME)
    : paths.join(realHome, ...CONFIG_HOME_FALLBACK_SEGMENTS));
  entries.set("XDG_STATE_HOME", pinned.XDG_STATE_HOME !== undefined
    ? requireNonEmpty("XDG_STATE_HOME", pinned.XDG_STATE_HOME)
    : paths.join(realHome, ...STATE_HOME_FALLBACK_SEGMENTS));
  return Object.fromEntries(entries);
}

function buildAgentPath(
  isWin: boolean,
  paths: typeof posix,
  realEnv: NodeJS.ProcessEnv,
  binDir: string,
  agentExecutable: string,
  nodeExecutable: string,
): string {
  for (const [label, candidate] of [["agentExecutable", agentExecutable], ["nodeExecutable", nodeExecutable]] as const) {
    const value = requireNonEmpty(label, typeof candidate === "string" ? candidate : "");
    if (!paths.isAbsolute(value)) throw new Error(`${label} must be an absolute path`);
    if ((isWin ? /["%!\r\n\0]/u : /[\r\n\0]/u).test(value)) throw new Error(`${label} contains unsupported characters`);
  }
  const directories: string[] = [binDir];
  if (isWin) {
    const systemRoot = readEnv(realEnv, "SYSTEMROOT", true) ?? readEnv(realEnv, "WINDIR", true);
    if (systemRoot !== undefined && systemRoot.trim() !== "" && win32.isAbsolute(systemRoot)) {
      const normalized = win32.normalize(systemRoot);
      directories.push(win32.join(normalized, "System32"), normalized);
    }
  } else {
    directories.push(...POSIX_SYSTEM_PATH);
  }
  return [...new Set(directories)].join(paths.delimiter);
}

function isolatedEnvEntries(dirs: AgentTestDirectories, isWin: boolean, paths: typeof posix): Map<string, string> {
  const entries = new Map<string, string>([
    ["HOME", dirs.home], ["USERPROFILE", dirs.home], ["XDG_CONFIG_HOME", dirs.config],
    ["XDG_CACHE_HOME", dirs.cache], ["XDG_DATA_HOME", dirs.data], ["XDG_STATE_HOME", dirs.state],
    ["TMPDIR", dirs.tmp], ["TMP", dirs.tmp], ["TEMP", dirs.tmp], ["CLAUDE_CONFIG_DIR", dirs.claudeConfig],
    ["CODEX_HOME", dirs.codexHome], ["CODEX_SQLITE_HOME", dirs.codexSqlite], ["MUSE_AUTH_PATH", dirs.museAuth],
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
  agentExecutable: string;
  nodeExecutable: string;
  extra?: Readonly<Record<string, string>>;
}>): Readonly<{ dirs: AgentTestDirectories; agentEnv: Record<string, string>; mcpEnv: Record<string, string> }> {
  const platform = options.platform ?? process.platform;
  const isWin = platform === "win32";
  const paths = isWin ? win32 : posix;
  const dirs = agentTestDirectories(options.runDir, typeof options.nodeExecutable === "string" ? options.nodeExecutable : "", platform);
  const mcpEnv = buildRealMcpEnv(options.realEnv, isWin, paths);
  const agent = new Map<string, string>(STATIC_TEST_ENV);
  for (const key of isWin ? WINDOWS_ALLOW : POSIX_ALLOW) {
    const value = readEnv(options.realEnv, key, isWin);
    if (value !== undefined && value.length > 0) agent.set(key, value);
  }
  const agentPath = buildAgentPath(isWin, paths, options.realEnv, dirs.bin, options.agentExecutable, options.nodeExecutable);
  if (agentPath.length > 0) agent.set("PATH", agentPath);
  for (const [key, value] of isolatedEnvEntries(dirs, isWin, paths)) agent.set(key, value);
  for (const [key, value] of Object.entries(options.extra ?? {})) {
    if (ISOLATED_KEYS.has(key.toUpperCase())) throw new Error(`Cannot override isolated variable: ${key}`);
    agent.set(key, requireNonEmpty(key, value));
  }
  return { dirs, agentEnv: Object.fromEntries(agent), mcpEnv };
}

/** Creates the isolated run folder tree, a repo boundary in work/, and the node shim in bin/. */
export async function prepareAgentTestDirs(dirs: AgentTestDirectories, platform: NodeJS.Platform = process.platform): Promise<void> {
  const paths = platform === "win32" ? win32 : posix;
  const folders = [
    dirs.root, dirs.bin, dirs.home, dirs.config, dirs.cache, dirs.data, dirs.state, dirs.tmp,
    dirs.work, paths.join(dirs.work, ".git"), dirs.claudeConfig, dirs.codexHome, dirs.codexSqlite, dirs.museDir,
    ...(dirs.appData === undefined ? [] : [dirs.appData]),
    ...(dirs.localAppData === undefined ? [] : [dirs.localAppData]),
  ];
  for (const folder of folders) await mkdir(folder, { recursive: true, mode: 0o700 });
  if (platform === "win32") {
    // Plain .cmd wrapper forwards to the pinned node.exe without requiring Windows symlink rights.
    await writeFile(paths.join(dirs.bin, "node.cmd"), `@echo off\r\n"${dirs.nodeExecutable}" %*\r\n`, "utf8");
    return;
  }
  const nodeShim = paths.join(dirs.bin, "node");
  await writeFile(nodeShim, `#!/bin/sh\nexec '${dirs.nodeExecutable.replaceAll("'", "'\\''")}' "$@"\n`, { mode: 0o700 });
  await chmod(nodeShim, 0o700);
  await chmod(dirs.root, 0o700);
}
