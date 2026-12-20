import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Whether `entryPath` (pass `process.argv[1]`) is the file at `moduleUrl` (pass `import.meta.url`).
 * argv[1] keeps a symlinked path such as /tmp on macOS while the module URL is resolved, and on
 * Windows the two can differ in letter case, so both sides go through the native realpath.
 */
export function isMainModule(entryPath: string | undefined, moduleUrl: string): boolean {
  if (entryPath === undefined || entryPath === "") return false;
  const modulePath = realpathSync.native(fileURLToPath(moduleUrl));
  try {
    return realpathSync.native(entryPath) === modulePath;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}
