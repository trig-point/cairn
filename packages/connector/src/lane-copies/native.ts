import { execFile } from "node:child_process";
import { lstat, readdir, readlink, realpath, rename } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { HERDR_SIGNING_OSASCRIPT_PROGRAM } from "@cairn/contract/config";
import { isInsideRoot } from "@cairn/herdr-client";

const run = promisify(execFile);
const RENAME_EXCLUSIVE = [
  'ObjC.bindFunction("renamex_np", ["int", ["char *", "char *", "unsigned int"]]);',
  'function run(argv) { if ($.renamex_np(argv[0], argv[1], 4) !== 0) throw Error("Move refused"); }',
].join("\n");

export async function moveCopy(from: string, to: string): Promise<void> {
  const source = await lstat(from, { bigint: true });
  if (!source.isDirectory()) throw new Error("The copy is not a directory.");
  const options = { windowsHide: true, timeout: 5_000 };
  if (process.platform === "darwin") {
    await run(HERDR_SIGNING_OSASCRIPT_PROGRAM, ["-l", "JavaScript", "-e", RENAME_EXCLUSIVE, from, to], options);
  } else if (process.platform === "linux") {
    await run("mv", ["--no-copy", "--no-clobber", "--no-target-directory", "--", from, to], options);
  } else if (process.platform === "win32") {
    await rename(from, to);
  } else throw new Error("Exclusive directory moves are unavailable.");
  const moved = await lstat(to, { bigint: true });
  if (moved.ino !== source.ino || moved.dev !== source.dev) throw new Error("The move could not be confirmed.");
}

async function linuxProcessFolders(signal: AbortSignal): Promise<string[]> {
  const owner = process.getuid?.();
  if (owner === undefined) throw new Error("Process ownership could not be read.");
  const folders: string[] = [];
  for (const pid of await readdir("/proc")) {
    if (!/^\d+$/u.test(pid)) continue;
    signal.throwIfAborted();
    const path = join("/proc", pid);
    try {
      if ((await lstat(path)).uid === owner) folders.push(await readlink(join(path, "cwd")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return folders;
}

function readDarwinFolders(signal: AbortSignal) {
  return run("/usr/sbin/lsof", ["-n", "-P", "-d", "cwd", "-F0n"], {
    windowsHide: true, signal, timeout: 5_000, maxBuffer: 8 * 1024 * 1024,
  });
}

export async function outsideTerminal(root: string, signal: AbortSignal, platform = process.platform, lsof: (signal: AbortSignal) => Promise<{ stdout: string }> = readDarwinFolders): Promise<boolean> {
  if (platform === "win32") return false;
  if (platform === "linux") return (await linuxProcessFolders(signal)).some(folder => isInsideRoot(root, folder));
  if (platform !== "darwin") throw new Error("Process folder checks are unavailable.");
  const { stdout } = await lsof(signal);
  const folders = stdout.split("\0").flatMap(field => field.startsWith("n/") ? [field.slice(1)] : []);
  if (folders.length === 0) throw new Error("Process folders could not be read.");
  return folders.some(folder => isInsideRoot(root, folder));
}

export async function terminalInCopy(root: string, panes: readonly unknown[]): Promise<{ kind: "unread" | "held"; reason: string } | undefined> {
  for (const pane of panes) {
    if (typeof pane !== "object" || pane === null) return { kind: "unread", reason: "A terminal's folder is unknown." };
    const { cwd, foreground_cwd: foreground } = pane as { cwd?: unknown; foreground_cwd?: unknown };
    if (typeof cwd !== "string" || cwd === "") return { kind: "unread", reason: "A terminal's folder is unknown." };
    for (const path of [cwd, foreground]) {
      if (typeof path !== "string" || path === "") continue;
      if (isInsideRoot(root, path)) return { kind: "held", reason: "A terminal is still open there." };
      const resolved = await realpath(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return path;
        throw error;
      });
      if (isInsideRoot(root, resolved)) return { kind: "held", reason: "A terminal is still open there." };
    }
  }
  return undefined;
}
