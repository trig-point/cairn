import { execFile } from "node:child_process";
import { devNull } from "node:os";
import { killWindowsTree } from "../launch-models.ts";


/** Settles only once the process has ended, so a step past its limit never overlaps the next one. */
export function runGit(program: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal,
  platform: NodeJS.Platform = process.platform, killTree: typeof killWindowsTree = killWindowsTree,
  encoding: BufferEncoding = "utf8", rejectStderr = false): Promise<string> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = execFile(program, [...args], { cwd, env, encoding, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      signal?.removeEventListener("abort", end);
      if (error === null && rejectStderr && stderr !== "") reject(Object.assign(new Error(stderr.trimEnd() || "Git wrote to stderr."), { stderr }));
      else if (error === null) resolve(stdout);
      else reject(Object.assign(error as Error, { stderr }));
    });
    const end = (): void => {
      // Git for Windows starts the real program from a small one, which a plain kill would leave running.
      if (platform !== "win32" || child.pid === undefined) child.kill();
      else void killTree(child.pid).then(outcome => { if (outcome === "failed") child.kill(); });
      // A helper Git started can hold the pipes open after Git itself is gone.
      child.once("exit", () => { child.stdout?.destroy(); child.stderr?.destroy(); });
    };
    signal?.addEventListener("abort", end, { once: true });
  });
}
const REPOSITORY_OVERRIDES = /^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|NAMESPACE|CONFIG_PARAMETERS|CONFIG_COUNT)$/iu;

export type CopyGit = (cwd: string, args: readonly string[], options?: Readonly<{ signal?: AbortSignal; env?: NodeJS.ProcessEnv; encoding?: BufferEncoding; rejectStderr?: boolean }>) => Promise<string>;

/** Git for a copy: no prompt, window or hook, and nothing inherited may point it at another repository. */
export function copyGit(program: string, environment: NodeJS.ProcessEnv): CopyGit {
  const clean = Object.fromEntries(Object.entries(environment).filter(([name]) => !REPOSITORY_OVERRIDES.test(name)));
  const base = { ...clean, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", SSH_ASKPASS_REQUIRE: "never" };
  return (cwd, args, options = {}) => runGit(program, ["-c", `core.hooksPath=${devNull}`, "-c", "core.fsmonitor=false", ...args],
    cwd, { ...base, ...options.env }, options.signal, undefined, undefined, options.encoding, options.rejectStderr);
}
