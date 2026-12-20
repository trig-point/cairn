import { realpathSync } from "node:fs";
import { dirname, posix, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * A configured path inside `<releases>/current` names whichever release that link points at now. A running service
 * reads its own release instead, so a later switch never changes what it serves before it restarts. The path is
 * normalized first, so no other spelling reaches the link. Every path outside the link, including a relative one,
 * which can never name the absolute link, is returned unchanged for its own validation to judge.
 */
export function ownReleasePath(configured: string, ownRelease: string, platform: NodeJS.Platform = process.platform): string {
  const paths = platform === "win32" ? win32 : posix;
  const normalized = paths.normalize(configured);
  const same = (left: string, right: string) => platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
  const link = paths.join(paths.dirname(ownRelease), "current");
  if (same(normalized, link)) return ownRelease;
  const prefix = `${link}${paths.sep}`;
  return same(normalized.slice(0, prefix.length), prefix) ? paths.join(ownRelease, normalized.slice(prefix.length)) : configured;
}

/**
 * The real folder `levels` folders above the module at `moduleUrl`: for a package's dist module, its release. The
 * native realpath resolves junctions the way Windows reports them, as the launcher's final-path check does.
 */
export function runningRelease(moduleUrl: string, levels: number): string {
  return realpathSync.native(resolve(dirname(fileURLToPath(moduleUrl)), ...Array.from({ length: levels }, () => "..")));
}
