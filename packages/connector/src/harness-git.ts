import { spawn } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { devNull } from "node:os";
import { resolve } from "node:path";

import type { HarnessReading, HarnessRevision } from "@cairn/contract/fleet";

import { killWindowsTree } from "./launch-models.ts";
import type { UplinkTimer } from "./uplink/socket.ts";

export const GIT_DEADLINE_MS = 10_000;
/** How long a git that ignored SIGTERM gets before SIGKILL. */
export const GIT_KILL_GRACE_MS = 2_000;
const GIT_MAX_BYTES = 1024 * 1024;

const COMMIT_PATTERN = /^[0-9a-f]{40}$/u;
const REVISION_PATTERN = /^[0-9a-f]{7,40}$/u;

/** The only git commands the report runs. Each maps to a fixed argument list. */
type GitCommand =
  | Readonly<{ kind: "head" }>
  | Readonly<{ kind: "status" }>
  | Readonly<{ kind: "count"; revision: "HEAD" | Readonly<{ commit: string }> }>;

/**
 * The settings background status readers use. Without them git can start an fsmonitor daemon or a
 * hook, and a descendant like that outlives the command and the deadline's kill.
 */
const GIT_READER_SETTINGS: readonly string[] = [
  "-c", "core.fsmonitor=false",
  "-c", `core.hooksPath=${devNull}`,
  "--no-pager",
];

/** Undefined for a count of anything but HEAD or a commit id, so no other input reaches argv. */
function gitArguments(command: GitCommand): readonly string[] | undefined {
  switch (command.kind) {
    case "head": return [...GIT_READER_SETTINGS, "rev-parse", "--show-toplevel", "HEAD"];
    case "status": return [...GIT_READER_SETTINGS, "status", "--porcelain", "--untracked-files=no"];
    case "count": {
      if (command.revision === "HEAD") return [...GIT_READER_SETTINGS, "rev-list", "--count", "HEAD", "--"];
      return REVISION_PATTERN.test(command.revision.commit)
        ? [...GIT_READER_SETTINGS, "rev-list", "--count", command.revision.commit, "--"]
        : undefined;
    }
  }
}

type GitRun =
  | Readonly<{ kind: "output"; stdout: string }>
  | Readonly<{ kind: "exited"; code: number }>
  | Readonly<{ kind: "missing" }>
  | Readonly<{ kind: "timed-out" }>
  | Readonly<{ kind: "overflow" }>
  | Readonly<{ kind: "failed" }>;
export type RunGit = (directory: string, command: GitCommand, abort?: AbortSignal) => Promise<GitRun>;

export type RunGitOptions = Readonly<{
  /** Tests start a stand-in for git; production runs `git` from PATH. */
  command?: string;
  prefixArgs?: readonly string[];
  timer?: UplinkTimer;
  platform?: NodeJS.Platform;
  onSpawned?: (pid: number) => void;
}>;

const systemTimer: UplinkTimer = {
  setTimeout: (callback, delayMilliseconds) => setTimeout(callback, delayMilliseconds).unref(),
  clearTimeout: (handle) => { clearTimeout(handle as ReturnType<typeof setTimeout>); },
};

/**
 * A git runner whose promise settles by its deadline whatever the child does. The deadline sends
 * SIGTERM to the child's process group and settles timed out; SIGKILL follows to the whole group
 * after the grace, whether or not git itself has exited. On Windows the tree is terminated instead.
 * An aborted run is terminated the same way but settles only once git has exited, because git's
 * working directory stays held until then.
 */
export function createRunGit(options: RunGitOptions = {}): RunGit {
  const program = options.command ?? "git";
  const timer = options.timer ?? systemTimer;
  const platform = options.platform ?? process.platform;
  return (directory, command, abort) => new Promise((settle) => {
    const args = gitArguments(command);
    if (args === undefined || abort?.aborted === true) {
      settle({ kind: "failed" });
      return;
    }
    let settled = false;
    const finish = (run: GitRun): void => {
      if (settled) return;
      settled = true;
      timer.clearTimeout(deadline);
      abort?.removeEventListener("abort", terminate);
      settle(run);
    };
    const child = spawn(program, [...(options.prefixArgs ?? []), ...args], {
      cwd: directory,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      detached: platform !== "win32",
      // A status read must never take the index lock a running agent's git may want.
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
    });
    const signal = (name: NodeJS.Signals): void => {
      if (child.pid === undefined) return;
      if (platform === "win32") {
        void killWindowsTree(child.pid);
        return;
      }
      try { process.kill(-child.pid, name); } catch { /* the group is already gone */ }
    };
    const terminate = (): void => {
      signal("SIGTERM");
      timer.setTimeout(() => { signal("SIGKILL"); }, GIT_KILL_GRACE_MS);
    };
    abort?.addEventListener("abort", terminate, { once: true });
    const deadline = timer.setTimeout(() => {
      finish({ kind: "timed-out" });
      signal("SIGTERM");
      timer.setTimeout(() => { signal("SIGKILL"); }, GIT_KILL_GRACE_MS);
    }, GIT_DEADLINE_MS);
    if (child.pid !== undefined) options.onSpawned?.(child.pid);
    const chunks: Buffer[] = [];
    let byteCount = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      byteCount += chunk.length;
      if (byteCount > GIT_MAX_BYTES) {
        finish({ kind: "overflow" });
        signal("SIGKILL");
        return;
      }
      chunks.push(chunk);
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      finish(error.code === "ENOENT" ? { kind: "missing" } : { kind: "failed" });
    });
    child.on("close", (code) => {
      if (code === 0) finish({ kind: "output", stdout: Buffer.concat(chunks).toString("utf8") });
      else finish(code === null ? { kind: "failed" } : { kind: "exited", code });
    });
  });
}

export const systemRunGit: RunGit = createRunGit();

function exists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

function unknownFromGit(run: GitRun): HarnessReading<never> {
  switch (run.kind) {
    case "missing": return { status: "unknown", reason: "git-missing" };
    case "timed-out": return { status: "unknown", reason: "timed-out" };
    case "exited": return { status: "unknown", reason: run.code === 128 ? "not-a-checkout" : "command-failed" };
    case "overflow": return { status: "unknown", reason: "unparsed" };
    case "output":
    case "failed": return { status: "unknown", reason: "command-failed" };
  }
}

function sameDirectory(left: string, right: string, platform: NodeJS.Platform): boolean {
  const normalise = (path: string) => {
    let real = path;
    try { real = realpathSync.native(path); } catch { /* compared as given */ }
    const absolute = resolve(real);
    return platform === "win32" ? absolute.toLowerCase() : absolute;
  };
  return normalise(left) === normalise(right);
}

/** A commit count, or null when git could not count. */
export function generationOf(run: GitRun): number | null {
  if (run.kind !== "output") return null;
  const text = run.stdout.trim();
  return /^\d{1,12}$/u.test(text) ? Number(text) : null;
}

/**
 * HEAD, commit count and local changes of the checkout at `directory`. With `ownRoot`, the directory
 * must be the checkout's root, so a home directory that is itself a repository is not mistaken for it.
 */
export async function readCheckout(
  directory: string,
  runGit: RunGit,
  options: Readonly<{ ownRoot: boolean; platform: NodeJS.Platform }>,
): Promise<HarnessReading<HarnessRevision>> {
  if (!exists(directory)) return { status: "unknown", reason: "not-installed" };
  const head = await runGit(directory, { kind: "head" });
  if (head.kind !== "output") return unknownFromGit(head);
  const [topLevel, commit] = head.stdout.split(/\r?\n/u);
  if (topLevel === undefined || commit === undefined || !COMMIT_PATTERN.test(commit)) {
    return { status: "unknown", reason: "unparsed" };
  }
  if (options.ownRoot && !sameDirectory(topLevel, directory, options.platform)) {
    return { status: "unknown", reason: "not-a-checkout" };
  }
  const status = await runGit(directory, { kind: "status" });
  // Output too long to hold is certainly not clean; any other failure proves nothing either way.
  if (status.kind !== "output" && status.kind !== "overflow") return unknownFromGit(status);
  const count = await runGit(directory, { kind: "count", revision: "HEAD" });
  return {
    status: "read",
    value: { commit, generation: generationOf(count), dirty: status.kind === "overflow" || status.stdout.trim() !== "" },
  };
}
