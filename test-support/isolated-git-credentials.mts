import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function isolatedGitCredentials(root: string, inherited: NodeJS.ProcessEnv = process.env): Promise<NodeJS.ProcessEnv> {
  const home = join(root, "home");
  const xdg = join(root, "xdg");
  const gh = join(root, "gh");
  const global = join(root, "empty-global");
  const system = join(root, "empty-system");
  await Promise.all([home, xdg, gh].map(path => mkdir(path, { mode: 0o700 })));
  await Promise.all([global, system].map(path => writeFile(path, "", { mode: 0o600 })));
  const moduleCache = inherited.PSModuleAnalysisCachePath;
  return { PATH: inherited.PATH, ...(process.platform === "win32" ? {
    SystemRoot: inherited.SystemRoot, TMP: root, TEMP: root, USERPROFILE: home,
    APPDATA: home, LOCALAPPDATA: home,
    // Same rule as isolatedWindowsVariables in scripts/test-process-guard.mts, which cannot be imported without installing the guard.
    ...(moduleCache === undefined || moduleCache === "" ? {} : { PSModuleAnalysisCachePath: moduleCache }),
  } : {}), HOME: home, XDG_CONFIG_HOME: xdg, GH_CONFIG_DIR: gh,
    GIT_CONFIG_GLOBAL: global, GIT_CONFIG_SYSTEM: system, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
}
