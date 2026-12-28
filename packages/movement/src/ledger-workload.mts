import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, posix, win32 } from "node:path";

function taskLedgerCandidates(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  cwd: string,
): readonly string[] {
  const variable = (name: string): string | undefined => {
    const key = Object.keys(environment).find((entry) => entry.toUpperCase() === name);
    return key === undefined ? undefined : environment[key];
  };
  const paths = platform === "win32" ? win32 : posix;
  const extensions = platform === "win32"
    ? (variable("PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";").filter((entry) => entry.startsWith(".") && entry.length > 1)
    : [""];
  return (variable("PATH") ?? "").split(paths.delimiter).filter((entry) => entry.length > 0)
    .map((entry) => platform === "win32" && entry.startsWith('"') && entry.endsWith('"') ? entry.slice(1, -1) : entry)
    .filter((entry) => entry.length > 0)
    .flatMap((directory) => extensions.map((extension) => paths.resolve(cwd, directory, `task-ledger${extension}`)));
}

export function installedTaskLedger(inherited: NodeJS.ProcessEnv, cwd: string): string | undefined {
  // A shell without the user's local bin folder on PATH must still wait in line.
  const pathName = Object.keys(inherited).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  const fallback = join(inherited.HOME || homedir(), ".local", "bin");
  const environment = { ...inherited, [pathName]: [inherited[pathName], fallback].filter(Boolean).join(delimiter) };
  return taskLedgerCandidates(environment, process.platform, cwd).find((candidate) => {
    try { accessSync(candidate, fsConstants.X_OK); return statSync(candidate).isFile(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "EACCES" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return false;
      throw error;
    }
  });
}
