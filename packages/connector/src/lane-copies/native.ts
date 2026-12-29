import { execFile } from "node:child_process";
import { lstat, readdir, readlink, realpath, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { HERDR_SIGNING_OSASCRIPT_PROGRAM } from "@cairn/contract/config";
import { isInsideRoot } from "@cairn/herdr-client";
import { COPY_LOOK_MILLISECONDS, within } from "./list.ts";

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
  } else if (process.platform === "linux" || process.platform === "win32") {
    if (dirname(from) !== dirname(to)) throw new Error("Move crosses parent folders.");
    await lstat(to).then(() => { throw new Error("Destination exists."); }, (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    await rename(from, to);
  } else throw new Error("Exclusive directory moves are unavailable.");
  const moved = await lstat(to, { bigint: true });
  if (moved.ino !== source.ino || moved.dev !== source.dev) throw new Error("The move could not be confirmed.");
}

export async function linuxProcessFolders(signal: AbortSignal, proc = "/proc", owner = process.getuid?.(), cwdOf: (path: string) => Promise<string> = readlink): Promise<string[]> {
  if (owner === undefined) throw new Error("Process ownership could not be read.");
  const folders: string[] = [];
  for (const pid of await readdir(proc)) {
    if (!/^\d+$/u.test(pid)) continue;
    signal.throwIfAborted();
    const path = join(proc, pid);
    try {
      if ((await lstat(path)).uid === owner) folders.push(await cwdOf(join(path, "cwd")));
    } catch (error) {
      if (!["ENOENT", "ESRCH", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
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

export async function terminalInCopy(root: string, panes: readonly unknown[], signal: AbortSignal,
  resolveFolder = realpath): Promise<{ kind: "unread" | "held"; reason: string; error?: unknown } | undefined> {
  const folders = new Map<string, boolean>();
  let unread = false;
  for (const pane of panes) {
    const entry = pane as { cwd?: unknown; foreground_cwd?: unknown; agent?: unknown } | null | undefined;
    const paths = [entry?.cwd, entry?.foreground_cwd].filter((path): path is string => typeof path === "string" && path !== "");
    if (paths.length === 0) unread = true;
    for (const path of paths) {
      if (isInsideRoot(root, path)) return { kind: "held", reason: "A terminal is still open there." };
      folders.set(path, folders.get(path) === true || (typeof entry?.agent === "string" && entry.agent !== ""));
    }
  }
  const ends = AbortSignal.any([signal, AbortSignal.timeout(COPY_LOOK_MILLISECONDS)]);
  const resolved = await Promise.all([...folders].map(async ([path, agent]) => {
    try { return await within(ends, () => resolveFolder(path)); }
    catch (error) {
      signal.throwIfAborted();
      return { path, unread: (error as NodeJS.ErrnoException).code !== "ENOENT" && agent, error };
    }
  }));
  if (resolved.some(result => isInsideRoot(root, typeof result === "string" ? result : result.path))) return { kind: "held", reason: "A terminal is still open there." };
  const failure = resolved.find(result => typeof result !== "string" && result.unread);
  return unread || typeof failure === "object"
    ? { kind: "unread", reason: "A terminal's folder is unknown.", error: typeof failure === "object" ? failure.error : undefined } : undefined;
}
