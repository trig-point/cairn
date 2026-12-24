import { spawn, spawnSync, type ChildProcessWithoutNullStreams, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { realpathSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ConfigEnvironment } from "@cairn/contract/config";

function physicalPath(path: string): string {
  let ancestor = resolve(path);
  const missing: string[] = [];
  for (;;) {
    try { return join(realpathSync.native(ancestor), ...missing); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      missing.unshift(relative(dirname(ancestor), ancestor));
      ancestor = dirname(ancestor);
    }
  }
}

function contains(parent: string, child: string): boolean {
  const tail = relative(parent, child);
  return tail === "" || (!isAbsolute(tail) && tail !== ".." && !tail.startsWith(`..${sep}`));
}

const operatorHome = physicalPath(userInfo().homedir);
const temporaryRoot = physicalPath(tmpdir());

export function requireIsolatedInstallHome(environment: ConfigEnvironment): void {
  for (const name of ["HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME"] as const) {
    const value = environment[name];
    if (value === undefined || value.length === 0) throw new Error(`installation test guard refused: ${name} must be explicit; no child or install operation started`);
    const path = physicalPath(value);
    if (path === operatorHome || (contains(operatorHome, path) && !contains(temporaryRoot, path))) {
      throw new Error(`installation test guard refused: ${name} resolves inside the operator HOME; no child or install operation started`);
    }
  }
}

export function spawnCairnBin(executable: string, argumentsList: readonly string[], options: SpawnSyncOptionsWithStringEncoding) {
  requireIsolatedInstallHome(options.env ?? process.env);
  return spawnSync(executable, argumentsList, { ...options, windowsHide: true });
}

/** Node arguments that fail the start when it loads a module whose URL matches. */
const refuseModules = (pattern: RegExp) => ["--import", `data:text/javascript,${encodeURIComponent(`
  import { registerHooks } from "node:module";
  registerHooks({ load(url, context, next) {
    if (${String(pattern)}.test(url)) throw new Error("this command must start without " + url);
    return next(url, context);
  } });`)}`];
export const REFUSE_CLI_MAIN = refuseModules(/\/cli-main\.[jt]s$/u);
/** The shared CLI modules and the whole connector, which together were most of a lane parent start. */
export const REFUSE_SHARED_MODULES = refuseModules(/\/(?:cli-main|lane-start)\.[jt]s$|\/connector\/(?:src|dist)\/index\.[jt]s$/u);

/** Starts the CLI with piped stdio the caller controls; `exited` settles once the child exits and its output has drained. */
export function launchCairnBin(executable: string, argumentsList: readonly string[], environment: NodeJS.ProcessEnv) {
  requireIsolatedInstallHome(environment);
  const child: ChildProcessWithoutNullStreams = spawn(executable, argumentsList, { env: environment, stdio: "pipe", windowsHide: true });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => { resolve({ code, signal }); });
  });
  return { child, exited };
}
