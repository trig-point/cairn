import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const REVIEW_ROUND_TOKEN_DIRECTORY_RULE = "Review round token directory must resolve beneath the canonical home directory";

export function validLocalDirectoryPath(path: string): boolean {
  return isAbsolute(path) && !path.includes("\0") && !path.split(/[\\/]/u).includes("..");
}

export function absentPathIdentity(path: string): string {
  if (!validLocalDirectoryPath(path)) throw new Error("CORPUS_PATH_INVALID");
  const tail: string[] = [];
  let ancestor = resolve(path);
  for (;;) {
    try {
      const metadata = lstatSync(ancestor);
      if (metadata.isSymbolicLink() || !metadata.isDirectory()) throw new Error("CORPUS_PATH_UNSAFE");
      return join(realpathSync.native(ancestor), ...tail);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(ancestor);
      if (parent === ancestor) throw new Error("CORPUS_PATH_UNRESOLVABLE", { cause: error });
      tail.unshift(basename(ancestor));
      ancestor = parent;
    }
  }
}

export function reviewRoundTokenHome(directory: string, home: string): string | undefined {
  const canonicalHome = realpathSync.native(home);
  const offset = relative(canonicalHome, directory);
  if (offset === "" || offset === ".." || offset.startsWith(`..${sep}`) || isAbsolute(offset)) return undefined;
  return canonicalHome;
}

export function reviewRoundTokenDirectoryAllowed(path: string, home = homedir()): boolean {
  try {
    return reviewRoundTokenHome(absentPathIdentity(path), home) !== undefined;
  } catch {
    return false;
  }
}
