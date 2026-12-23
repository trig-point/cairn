import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export function inside(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

/** Resolves symlinks through the deepest existing ancestor, so a path that does not exist yet still compares physically. */
export function physicalPath(path: string, failure: string): string {
  let ancestor = resolve(path);
  const missing: string[] = [];
  while (true) {
    try { return join(realpathSync(ancestor), ...missing.reverse()); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(failure, { cause: error });
      const parent = dirname(ancestor);
      if (parent === ancestor) throw new Error(failure, { cause: error });
      missing.push(basename(ancestor)); ancestor = parent;
    }
  }
}
