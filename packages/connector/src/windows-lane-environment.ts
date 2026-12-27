import { execFile } from "node:child_process";
import { lstat, mkdtemp, readFile, rename, rm, stat } from "node:fs/promises";
import { win32 } from "node:path";
import { promisify } from "node:util";

import { WINDOWS_PNPM_SHIM_FOLDER_NAME, windowsDataFolder } from "@cairn/contract/config";

const execute = promisify(execFile);

type LaneEnvironment =
  | Readonly<{ kind: "ready"; warning?: string; environment?: Readonly<Record<string, string>> }>
  | Readonly<{ kind: "refused"; requiredNodeVersion?: string; reason?: string }>;

type WindowsLaneRuntime = Readonly<{
  platform: NodeJS.Platform;
  environment: NodeJS.ProcessEnv;
  readPin(path: string): Promise<string>;
  ensurePnpm(program: string, signal: AbortSignal): Promise<string | undefined>;
  readVersion(program: string, signal: AbortSignal, workingDirectory?: string): Promise<string | undefined>;
}>;

/** readFile answers ENOENT for a dangling link; an entry lstat can see is an unreadable pin, not an absent one. */
export async function readRepositoryPinFile(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    try {
      await lstat(path);
    } catch (lstatError: unknown) {
      if ((lstatError as NodeJS.ErrnoException).code === "ENOENT") throw error;
    }
    throw Object.assign(new Error("the repository pin exists but cannot be read"), { code: "EPINUNREADABLE" });
  }
}

async function hasPnpmShim(directory: string): Promise<boolean> {
  try {
    return (await lstat(win32.join(directory, "pnpm.cmd"))).isFile();
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function nodeFromLanePath(program: string, workingDirectory: string, signal: AbortSignal): Promise<string | undefined> {
  // An unqualified execFile probe can find node.exe in the connector's directory before PATH.
  for (const directory of variable(process.env, "PATH")?.split(";") ?? []) {
    signal.throwIfAborted();
    const entry = directory.replace(/^"|"$/gu, "");
    if (entry === "") continue;
    const candidate = win32.resolve(workingDirectory, entry, program);
    if ((await stat(candidate).catch(() => undefined))?.isFile()) return candidate;
  }
  return undefined;
}

const nativeRuntime: WindowsLaneRuntime = {
  platform: process.platform,
  environment: process.env,
  readPin: readRepositoryPinFile,
  ensurePnpm: async (program, signal) => {
    const directory = win32.dirname(program);
    const published = win32.join(directory, WINDOWS_PNPM_SHIM_FOLDER_NAME);
    let staging: string | undefined;
    try {
      if (await hasPnpmShim(directory)) return directory;
      if (await hasPnpmShim(published)) return published;
      // Corepack deletes shims before writing them. Publish a complete directory at the same depth to keep its relative paths valid.
      staging = await mkdtemp(published + "-");
      const corepack = win32.join(directory, "node_modules", "corepack", "dist", "corepack.js");
      await execute(program, [corepack, "enable", "--install-directory", staging, "pnpm"], { signal, timeout: 5_000, windowsHide: true });
      signal.throwIfAborted();
      if (!(await hasPnpmShim(staging))) return undefined;
      try {
        await rename(staging, published);
        staging = undefined;
      } catch (error: unknown) {
        if (!(await hasPnpmShim(published))) throw error;
      }
      return published;
    } catch {
      return undefined;
    } finally {
      if (staging !== undefined) await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
  },
  readVersion: async (program, signal, workingDirectory) => {
    try {
      const executable = workingDirectory === undefined ? program : await nodeFromLanePath(program, workingDirectory, signal);
      if (executable === undefined) return undefined;
      const result = await execute(executable, ["--version"], { cwd: workingDirectory, signal, timeout: 5_000, windowsHide: true });
      return result.stdout.trim();
    } catch {
      return undefined;
    }
  },
};

function variable(environment: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(environment).find((candidate) => candidate.toUpperCase() === name);
  return key === undefined ? undefined : environment[key];
}

// "none" (no .nvmrc up to the drive root) must stay apart from "invalid" (one exists but cannot be used or read):
// a folder outside a pinned repository starts as it always did, while a broken pin is refused.
type RepositoryPin =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "invalid" }>
  | Readonly<{ kind: "pinned"; version: string }>;

async function repositoryPin(directory: string, runtime: WindowsLaneRuntime): Promise<RepositoryPin> {
  if (!win32.isAbsolute(directory)) return { kind: "invalid" };
  for (let current = win32.resolve(directory);;) {
    try {
      const text = (await runtime.readPin(win32.join(current, ".nvmrc"))).trim();
      const version = text.replace(/^v/u, "");
      return /^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})$/u.test(version)
        && version.split(".").every((component) => Number(component) <= 65535) ? { kind: "pinned", version } : { kind: "invalid" };
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { kind: "invalid" };
    }
    const parent = win32.dirname(current);
    if (parent === current) return { kind: "none" };
    current = parent;
  }
}

export async function prepareWindowsLaneEnvironment(
  workingDirectory: string,
  signal: AbortSignal,
  runtime: WindowsLaneRuntime = nativeRuntime,
): Promise<LaneEnvironment> {
  if (runtime.platform !== "win32") return { kind: "ready" };
  const repository = await repositoryPin(workingDirectory, runtime);
  if (repository.kind === "none") {
    const version = await runtime.readVersion("node.exe", signal, workingDirectory);
    if (signal.aborted) return { kind: "refused", reason: `Node version probe aborted in ${workingDirectory}.` };
    return { kind: "ready", warning: `No .nvmrc in ${workingDirectory}. Using Node ${version ?? "(version unavailable)"} from PATH.` };
  }
  if (repository.kind === "invalid") return { kind: "refused" };
  const pin = repository.version;
  const local = variable(runtime.environment, "LOCALAPPDATA");
  const profile = variable(runtime.environment, "USERPROFILE");
  const candidates = [
    ...(local !== undefined && win32.isAbsolute(local)
      ? [win32.join(windowsDataFolder(local, win32), "tools", `node-v${pin}`, "node.exe")] : []),
    ...(profile !== undefined && win32.isAbsolute(profile)
      ? [win32.join(profile, ".local", `node-v${pin}-win-x64`, "node.exe")] : []),
  ];
  let shimFailed = false;
  for (const candidate of candidates) {
    signal.throwIfAborted();
    if (await runtime.readVersion(candidate, signal) !== `v${pin}`) continue;
    const path = variable(runtime.environment, "PATH");
    if (path === undefined || path.trim() === "") return { kind: "refused", requiredNodeVersion: pin };
    const pnpmDirectory = await runtime.ensurePnpm(candidate, signal);
    signal.throwIfAborted();
    if (pnpmDirectory === undefined) {
      shimFailed = true;
      continue;
    }
    const nodeDirectory = win32.dirname(candidate);
    const prefix = pnpmDirectory === nodeDirectory ? nodeDirectory : `${pnpmDirectory};${nodeDirectory}`;
    return { kind: "ready", environment: { PATH: `${prefix};${path}` } };
  }
  return shimFailed
    ? { kind: "refused", reason: `Could not enable pnpm for Node v${pin}` }
    : { kind: "refused", requiredNodeVersion: pin };
}
