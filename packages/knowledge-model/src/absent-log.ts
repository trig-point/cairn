import {stat} from "node:fs/promises";
import {dirname} from "node:path";

/**
 * Checks whether a log path that read as ENOENT is truly absent. Windows also reports ENOENT
 * for a path under a regular file, so the nearest existing ancestor must be a directory.
 */
export async function isAbsentLog(filePath: string): Promise<boolean> {
  let ancestor = dirname(filePath);
  for (;;) {
    try {
      return (await stat(ancestor)).isDirectory();
    } catch (error: unknown) {
      const parent = dirname(ancestor);
      if (!isNotFound(error) || parent === ancestor) return false;
      ancestor = parent;
    }
  }
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
