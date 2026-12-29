import { execFile } from "node:child_process";
import { lstat, realpath, rename } from "node:fs/promises";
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

export async function outsideTerminal(root: string, signal: AbortSignal): Promise<boolean> {
  // Windows holds a process's cwd open against directory moves.
  if (process.platform === "win32") return false;
  const program = process.platform === "darwin" ? "/usr/sbin/lsof" : "lsof";
  const { stdout, stderr } = await run(program, ["-n", "-P", "-d", "cwd", "-F0n"], {
    windowsHide: true, signal, timeout: 5_000, maxBuffer: 8 * 1024 * 1024,
  });
  const folders = stdout.split("\0").flatMap(field => field.startsWith("n/") ? [field.slice(1)] : []);
  if (stderr !== "" || folders.length === 0) throw new Error("Process folders could not be read.");
  return folders.some(folder => isInsideRoot(root, folder));
}


export async function terminalInCopy(root: string, panes: readonly unknown[]): Promise<string | undefined> {
  for (const pane of panes) {
    if (typeof pane !== "object" || pane === null) return "A terminal's folder is unknown.";
    const { cwd, foreground_cwd: foreground } = pane as { cwd?: unknown; foreground_cwd?: unknown };
    if (typeof cwd !== "string" || cwd === "") return "A terminal's folder is unknown.";
    for (const path of [cwd, foreground]) {
      if (typeof path !== "string" || path === "") continue;
      if (isInsideRoot(root, path)) return "A terminal is still open there.";
      const resolved = await realpath(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return path;
        throw error;
      });
      if (isInsideRoot(root, resolved)) return "A terminal is still open there.";
    }
  }
  return undefined;
}
