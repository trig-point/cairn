import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { devNull, loadavg } from "node:os";
import { join } from "node:path";
import { errorText } from "../durable-write.ts";
import { killWindowsTree, type TreeKillOutcome } from "../launch-models.ts";
import { during, type BenchmarkWorkspaces } from "./benchmark.ts";
import { managedLaneProfile, type BenchmarkSample } from "./evidence.ts";

const commandEnvironmentKeys = new Set([
  "PATH", "HOME", "USERPROFILE", "SHELL", "LANG", "LC_ALL", "TMP", "TEMP", "TMPDIR",
  "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA",
  "XDG_CACHE_HOME", "XDG_DATA_HOME", "PNPM_HOME",
]);

class UnverifiedProcessTermination extends Error {}

function processGroupGone(pid: number): boolean {
  try { process.kill(-pid, 0); return false; }
  catch (error: unknown) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

type CommandResult = Readonly<{ code: number | null; output: string; outputHash: string }>;

export function runBenchmarkCommand(
  directory: string, program: string, args: readonly string[], signal: AbortSignal, capture = false,
): Promise<CommandResult> {
  signal.throwIfAborted();
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => commandEnvironmentKeys.has(key.toUpperCase())));
  const shell = program === "pnpm" && process.platform === "win32";
  return new Promise((resolve, reject) => {
    const child = spawn(shell ? [program, ...args].join(" ") : program, shell ? [] : args, {
      cwd: directory, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"],
      shell,
      env: {
        ...environment, CI: "true", GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0", TURBO_TELEMETRY_DISABLED: "1", NoDefaultCurrentDirectoryInExePath: "1",
      },
      windowsHide: true,
    });
    const digest = createHash("sha256");
    let output = "";
    let windowsStop: Promise<TreeKillOutcome> | undefined;
    let exited = false;
    const onData = (chunk: Buffer): void => {
      digest.update(chunk);
      if (capture) output = (output + chunk.toString("utf8")).slice(-16_384);
    };
    const abort = (): void => {
      if (child.pid === undefined) return;
      if (process.platform === "win32") windowsStop = exited ? Promise.resolve("failed") : killWindowsTree(child.pid);
      else {
        try { process.kill(-child.pid, "SIGKILL"); } catch { if (!exited) child.kill("SIGKILL"); }
      }
      child.stdout.destroy();
      child.stderr.destroy();
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("exit", () => { exited = true; });
    child.once("error", error => { signal.removeEventListener("abort", abort); reject(error); });
    child.once("close", code => {
      signal.removeEventListener("abort", abort);
      if (signal.aborted && process.platform !== "win32" && child.pid !== undefined && !processGroupGone(child.pid)) {
        reject(new UnverifiedProcessTermination(`${program} process group termination was not verified`));
        return;
      }
      const result = { code, output, outputHash: digest.digest("hex") };
      void Promise.resolve(windowsStop).then(outcome => {
        if (outcome !== undefined && outcome !== "killed") {
          reject(new UnverifiedProcessTermination(`${program} process tree termination was not verified (${outcome})`));
        } else resolve(result);
      }, reject);
    });
  });
}

async function checked(directory: string, program: string, args: readonly string[], signal: AbortSignal): Promise<string> {
  const result = await runBenchmarkCommand(directory, program, args, signal, true);
  signal.throwIfAborted();
  if (result.code !== 0) throw new Error(`${program} ${args[0]} exited ${result.code}: ${result.output.trim()}`);
  return result.output.trim();
}

export function laneBenchmarkWorkspaces(source: string, spawnRoot: string, commit: string): BenchmarkWorkspaces {
  let root: string | undefined;
  let repository: string | undefined;
  let pendingSetup: Promise<readonly string[]> | undefined;
  const worktrees: string[] = [];
  async function removeWorktrees(signal: AbortSignal): Promise<void> {
    while (worktrees.length > 0) {
      await checked(repository!, "git", ["worktree", "remove", "--force", worktrees.at(-1)!], signal);
      worktrees.pop();
    }
  }
  async function prepare(level: number, signal: AbortSignal): Promise<readonly string[]> {
    await removeWorktrees(signal);
    if (repository === undefined) {
      const parent = await realpath(spawnRoot);
      root = await mkdtemp(join(parent, "cairn-lane-bench-"));
      const destination = join(root, "repository");
      await checked(root, "git", ["clone", "--no-checkout", "--no-hardlinks", "--", await realpath(source), destination], signal);
      repository = destination;
    }
    const result: string[] = [];
    for (let slot = 0; slot < level; slot += 1) {
      const directory = join(root!, `level-${level}-copy-${slot + 1}`);
      await checked(repository, "git", ["worktree", "add", "--detach", directory, commit], signal);
      worktrees.push(directory);
      await checked(directory, "pnpm", ["install", "--frozen-lockfile", "--offline"], signal);
      result.push(await realpath(directory));
    }
    return result;
  }
  return {
    prepare(level, signal) {
      pendingSetup = prepare(level, signal);
      return pendingSetup;
    },
    async remove(signal) {
      try {
        await during(signal, () => Promise.resolve(pendingSetup).catch((error: unknown) => {
          if (error instanceof UnverifiedProcessTermination) throw error;
        }));
      } catch (error: unknown) {
        if (root === undefined) throw error;
        throw new Error(`Retained benchmark workspace ${root}: ${errorText(error)}`, { cause: error });
      }
      if (root === undefined) return true;
      signal.throwIfAborted();
      await rm(root, { recursive: true, force: true });
      try { await lstat(root); return false; }
      catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") { root = undefined; return true; }
        throw error;
      }
    },
  };
}

async function readSwapBytes(signal: AbortSignal): Promise<number> {
  if (process.platform === "linux") {
    const info = await readFile("/proc/meminfo", { encoding: "utf8", signal });
    const total = Number(/^SwapTotal:\s+(\d+) kB$/mu.exec(info)?.[1]);
    const free = Number(/^SwapFree:\s+(\d+) kB$/mu.exec(info)?.[1]);
    return (total - free) * 1024;
  }
  if (process.platform === "darwin") {
    const swap = await checked(process.cwd(), "sysctl", ["-n", "vm.swapusage"], signal);
    const used = /\bused\s*=\s*(\d+(?:\.\d+)?)([KMG])\b/u.exec(swap);
    const unit = used?.[2];
    return Number(used?.[1]) * 1024 ** (unit === "G" ? 3 : unit === "M" ? 2 : 1);
  }
  return Number.NaN;
}

export async function sampleLaneBenchmarkOs(signal: AbortSignal): Promise<Omit<BenchmarkSample, "at">> {
  if (process.platform === "win32") throw new Error("Benchmark OS load reading unavailable");
  const load = loadavg()[0]!;
  const freeBytes = process.availableMemory();
  const swapSignal = AbortSignal.any([signal, AbortSignal.timeout(managedLaneProfile.sampleMs / 2)]);
  const swap = await readSwapBytes(swapSignal).catch(() => Number.NaN);
  signal.throwIfAborted();
  return { load, freeBytes, swapBytes: Number.isFinite(swap) && swap >= 0 ? swap : null };
}
