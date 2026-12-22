import { constants } from "node:fs";
import { access, lstat, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, win32 } from "node:path";

const CORPUS_HOME_LOCK_DB_ENV = "CAIRN_CORPUS_WRITE_LOCK_DB";
const CORPUS_HOME_LOCK_RELATIVE_PATH = ".local/state/cairn/corpus-write-lock.db";

export type CorpusHomePolicyCode =
  | "HOME_INVALID"
  | "HOME_UNAVAILABLE"
  | "HOME_USERPROFILE_MISMATCH"
  | "CORPUS_WRITE_LOCK_OVERRIDE";

export class CorpusHomePolicyError extends Error {
  public readonly code: CorpusHomePolicyCode;

  public constructor(code: CorpusHomePolicyCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = "CorpusHomePolicyError";
    this.code = code;
  }
}

type HomeIdentity = Readonly<{ path: string; device: bigint; inode: bigint }>;

export async function preflightCorpusHome(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  const home = platform === "win32" ? await windowsHome(environment) : undefined;
  const override = environment[CORPUS_HOME_LOCK_DB_ENV];
  const canonicalDefault = override === undefined ? undefined : await validateLockOverride(environment, home, override);

  // Platform simulations share this process with work that uses the host environment.
  if (platform === "win32" && home !== undefined) {
    environment.HOME = home.path;
    environment.USERPROFILE = home.path;
    if (platform === process.platform) {
      process.env.HOME = home.path;
      process.env.USERPROFILE = home.path;
    }
  }
  if (canonicalDefault !== undefined) {
    environment[CORPUS_HOME_LOCK_DB_ENV] = canonicalDefault;
    if (platform === process.platform) process.env[CORPUS_HOME_LOCK_DB_ENV] = canonicalDefault;
  }
}

/**
 * A Windows desktop session sets USERPROFILE but not HOME (CAI-3260). With HOME unset, HOME takes
 * USERPROFILE when it names an existing absolute directory. A set HOME is never changed, and an
 * unusable profile leaves HOME unset so the command's own home error still reports it.
 */
export async function settleWindowsHome(environment: NodeJS.ProcessEnv, platform: NodeJS.Platform): Promise<void> {
  if (platform !== "win32" || (environment.HOME !== undefined && environment.HOME !== "")) return;
  const profile = environment.USERPROFILE;
  try {
    await usableHome(profile, "USERPROFILE");
  } catch {
    return;
  }
  environment.HOME = profile;
}

async function windowsHome(environment: NodeJS.ProcessEnv): Promise<HomeIdentity> {
  const homeIdentity = environment.HOME === undefined ? undefined : await usableHome(environment.HOME, "HOME");
  const profileIdentity = environment.USERPROFILE === undefined ? undefined : await usableHome(environment.USERPROFILE, "USERPROFILE");
  if (homeIdentity !== undefined && profileIdentity !== undefined && !sameHome(homeIdentity, profileIdentity)) {
    throw new CorpusHomePolicyError("HOME_USERPROFILE_MISMATCH", "HOME and USERPROFILE must identify the same existing directory; nothing was written");
  }
  const home = homeIdentity ?? profileIdentity;
  if (home === undefined) throw new CorpusHomePolicyError("HOME_UNAVAILABLE", "set HOME or USERPROFILE to an existing absolute directory; nothing was written");
  return home;
}

async function validateLockOverride(environment: NodeJS.ProcessEnv, home: HomeIdentity | undefined, override: string): Promise<string> {
  try {
    const selectedHome = home ?? await usableHome(environment.HOME, "HOME");
    if (!usableAbsolutePath(override)) throw new Error("the override is not a usable absolute path");
    const canonicalDefault = await canonicalLockPath(join(selectedHome.path, ...CORPUS_HOME_LOCK_RELATIVE_PATH.split("/")));
    const canonicalOverride = await canonicalLockPath(override);
    if (canonicalOverride !== canonicalDefault) throw new Error("the override names a different coordinator database");
    return canonicalDefault;
  } catch (error) {
    if (error instanceof CorpusHomePolicyError) throw error;
    throw new CorpusHomePolicyError("CORPUS_WRITE_LOCK_OVERRIDE", `unset ${CORPUS_HOME_LOCK_DB_ENV}: ${error instanceof Error ? error.message : String(error)}; nothing was written`);
  }
}

function usableAbsolutePath(value: string): boolean {
  if (value.trim() === "" || value.includes("\0") || !isAbsolute(value)) return false;
  if (process.platform !== "win32") return true;
  const root = win32.parse(win32.normalize(value)).root;
  return /^[A-Za-z]:\\$/u.test(root) || /^\\\\[^\\]+\\[^\\]+\\$/u.test(root);
}

async function usableHome(value: string | undefined, key: string): Promise<HomeIdentity> {
  if (value === undefined) throw new CorpusHomePolicyError("HOME_UNAVAILABLE", `${key} is unavailable; nothing was written`);
  if (!usableAbsolutePath(value)) throw new CorpusHomePolicyError("HOME_INVALID", `${key} must name an accessible existing absolute directory; nothing was written`);
  try {
    const path = await realpath(value);
    // ReFS file IDs can exceed the safe integer range.
    const reading = await stat(path, { bigint: true });
    if (!reading.isDirectory()) throw new Error("not a directory");
    await access(path, constants.R_OK | constants.X_OK);
    return { path, device: reading.dev, inode: reading.ino };
  } catch {
    throw new CorpusHomePolicyError("HOME_INVALID", `${key} must name an accessible existing absolute directory; nothing was written`);
  }
}

function sameHome(home: HomeIdentity, profile: HomeIdentity): boolean {
  return home.device === profile.device && home.inode === profile.inode
    && (home.path === profile.path || home.inode !== 0n);
}

async function canonicalLockPath(path: string): Promise<string> {
  const missing: string[] = [];
  let cursor = path;
  for (;;) {
    let reading;
    try {
      reading = await lstat(cursor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(cursor);
      if (parent === cursor) throw new Error("no accessible existing parent", { cause: error });
      missing.unshift(basename(cursor));
      cursor = parent;
      continue;
    }
    if (missing.length === 0 && (reading.isSymbolicLink() || !reading.isFile())) {
      throw new Error("the coordinator database must be a regular file, never a symlink");
    }
    const canonical = await realpath(cursor);
    const target = await stat(canonical);
    if (missing.length > 0 && !target.isDirectory()) throw new Error("the coordinator parent is not a directory");
    await access(canonical, constants.R_OK | constants.W_OK | (missing.length > 0 ? constants.X_OK : 0));
    return join(canonical, ...missing);
  }
}
