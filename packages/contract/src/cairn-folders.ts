import * as hostPath from "node:path";
import { join } from "node:path";

// Imports nothing outside Node: the installer package takes this file and no dependency (scripts/archive-bootstrap.mts).
export const CONFIG_DIRECTORY_NAME = "cairn";
const WINDOWS_DIRECTORY_NAME = "Cairn";
export const CONFIG_HOME_FALLBACK_SEGMENTS = [".config"] as const;
export const STATE_HOME_FALLBACK_SEGMENTS = [".local", "state"] as const;
export const WINDOWS_PNPM_SHIM_FOLDER_NAME = ".cairn-corepack-pnpm";
/** Cairn's own folder inside a Codex home. */
export const CODEX_PROFILE_FOLDER_NAME = ".cairn-profile";
export const CORPUS_STAGING_FOLDER_PREFIX = ".cairn-corpus-";
export const SESSION_MOVE_JOURNAL_FOLDER_NAME = ".cairn-move";
export const SESSION_CLAIM_LOCK_FOLDER_NAME = ".cairn-claim-locks";
export const SESSION_MOVE_STAGING_FOLDER_NAME = ".cairn-staging";

/** Cairn's folder inside a config or state home that the caller has already chosen. */
export function cairnFolder(parentHome: string): string {
  return join(parentHome, CONFIG_DIRECTORY_NAME);
}

/** Cairn's config folder under a home directory; XDG_CONFIG_HOME does not move it. */
export function accountConfigFolder(home: string): string {
  return cairnFolder(join(home, ...CONFIG_HOME_FALLBACK_SEGMENTS));
}

/** Cairn's state folder under a home directory; XDG_STATE_HOME does not move it. */
export function accountStateFolder(home: string): string {
  return cairnFolder(join(home, ...STATE_HOME_FALLBACK_SEGMENTS));
}

/** Cairn's cache folder under a home directory; XDG_CACHE_HOME does not move it. */
export function accountCacheFolder(home: string): string {
  return cairnFolder(join(home, ".cache"));
}

/** Where the bootstrap installs on macOS and Linux. */
export function accountDataFolder(home: string): string {
  return cairnFolder(join(home, ".local", "share"));
}

/** Cairn's folder under LOCALAPPDATA. Callers that simulate Windows pass `win32`. */
export function windowsDataFolder(localAppData: string, paths: Pick<typeof hostPath, "join"> = hostPath): string {
  return paths.join(localAppData, WINDOWS_DIRECTORY_NAME);
}

// Not in the research evidence store: every promotion would then depend on that store being writable.
export function corpusWriteLockPath(home: string): string {
  return join(accountStateFolder(home), "corpus-write-lock.db");
}
