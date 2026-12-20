import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Where the shared Turbo cache lives.
 *
 * Turbo caches per checkout, so worktrees would otherwise start cold and rebuild everything before
 * their first push. Keys are content-addressed rather than path-addressed, so checkouts safely
 * share a single directory. A caller-supplied value wins, letting CI opt out.
 */
export function resolveCacheDir(environment: NodeJS.ProcessEnv = process.env): string {
  const alreadyChosen = environment["TURBO_CACHE_DIR"]?.trim();
  if (alreadyChosen !== undefined && alreadyChosen.length > 0) {
    return alreadyChosen;
  }
  const xdgCacheHome = environment["XDG_CACHE_HOME"]?.trim();
  const base =
    xdgCacheHome !== undefined && xdgCacheHome.length > 0 ? xdgCacheHome : join(homedir(), ".cache");
  return join(base, "cairn-turbo");
}

export type CacheDirOutcome = Readonly<{
  cacheDir: string | undefined;
  warning: string | undefined;
}>;

/**
 * Prepare the cache directory, returning undefined when it is unavailable.
 *
 * The cache is an optimisation and the gate is not, so a read-only HOME or a stale file sitting on
 * the path must not decide whether anything gets tested. Letting mkdir throw would abort the hook
 * before the gate ran, which reads as a gate failure and teaches the next person to skip the hook.
 * The caller runs the gate without the override instead, and says so rather than degrading quietly.
 */
function prepareCacheDir(cacheDir: string): void {
  mkdirSync(cacheDir, { recursive: true });
  // mkdir on an existing directory succeeds regardless of permissions, so it does not prove turbo
  // can write there. The probe is a real write because that is what turbo does; otherwise an
  // existing but unwritable cache passes this guard and fails inside the gate.
  const probePath = join(cacheDir, `.write-probe-${process.pid}`);
  writeFileSync(probePath, "");
  rmSync(probePath, { force: true });
}

export function ensureCacheDir(
  cacheDir: string,
  prepare: (path: string) => void = prepareCacheDir,
): CacheDirOutcome {
  try {
    prepare(cacheDir);
    return { cacheDir, warning: undefined };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      cacheDir: undefined,
      warning: `shared cache unavailable at ${cacheDir} (${reason}); running the gate without it`,
    };
  }
}

/**
 * The environment the gate runs under.
 *
 * Unsetting matters more than setting: the unusable path usually arrived through TURBO_CACHE_DIR in
 * the first place, so merely declining to set it hands turbo the same broken value by inheritance and
 * turbo fails on it exactly as mkdir did. Caught by a smoke run, where the gate never executed while
 * the hook reported that it was continuing without the cache.
 */
export function gateEnvironment(
  baseEnvironment: NodeJS.ProcessEnv,
  cacheDir: string | undefined,
): NodeJS.ProcessEnv {
  const gateEnv = { ...baseEnvironment };
  if (cacheDir === undefined) {
    delete gateEnv["TURBO_CACHE_DIR"];
    return gateEnv;
  }
  gateEnv["TURBO_CACHE_DIR"] = cacheDir;
  return gateEnv;
}
