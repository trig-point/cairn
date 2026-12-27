import { constants, realpath } from "node:fs";
import { open, chmod, lstat, readdir, readlink, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

export function contains(parent: string, child: string): boolean {
  const tail = relative(parent, child);
  return tail === "" || (!isAbsolute(tail) && tail !== ".." && !tail.startsWith(`..${sep}`));
}

export function overlaps(first: string, second: string): boolean {
  return contains(first, second) || contains(second, first);
}

export async function entryAt(path: string) {
  try { return await lstat(path); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

/** `path` with the links above and at it resolved as far as it exists. The native call would also turn a mapped Windows drive into its server path. */
export async function withoutLinks(path: string): Promise<string> {
  const parent = dirname(path);
  return promisify(realpath)(path).catch(async () => parent === path ? path : join(await withoutLinks(parent), basename(path)));
}

export async function qualifyPath(path: string, protectedRoots: readonly string[], pointerRoot?: string): Promise<void> {
  if (!isAbsolute(path) || resolve(path) !== path || protectedRoots.some((root) => overlaps(root, path))) throw new Error(`unsafe uninstall path ${path}`);
  for (let current = path; ; current = dirname(current)) {
    const entry = await entryAt(current);
    if (entry?.isSymbolicLink()) {
      if (current !== path || pointerRoot === undefined || !overlaps(pointerRoot, resolve(dirname(path), await readlink(path)))) throw new Error(`symlinked uninstall path ${current}`);
    }
    if (entry?.isDirectory() && await isGitCheckout(current)) throw new Error(`Git checkout or worktree retained: ${current}`);
    if (current === dirname(current)) break;
  }
}

/** A working tree or worktree (a `.git` entry) or a bare repository (HEAD beside objects). */
export async function isGitCheckout(directory: string): Promise<boolean> {
  return await entryAt(join(directory, ".git")) !== undefined
    || (await entryAt(join(directory, "HEAD")) !== undefined && await entryAt(join(directory, "objects")) !== undefined);
}

const SYNC_SCRATCH_NAME = /^\.cairn-corpus-sync-[A-Za-z0-9._-]+$/u;
const SYNC_RUN_NAME = /^run-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-[A-Za-z0-9]{6}$/u;
/** The bare repositories the retired corpus sync job made in a run folder; any other checkout there is still kept. */
export const SYNC_RUN_REPOSITORIES: readonly string[] = ["private.git", "readback.git"];

/**
 * A corpus sync run's own scratch folder: `mkdtemp("run-<runId>-")` directly in a `.cairn-corpus-sync-<nodeId>` folder, owned
 * by this user. Its SYNC_RUN_REPOSITORIES are Cairn's, so they are removed rather than kept as checkouts (CAI-3738).
 */
export async function isSyncRunScratch(directory: string): Promise<boolean> {
  if (!SYNC_RUN_NAME.test(basename(directory)) || !SYNC_SCRATCH_NAME.test(basename(dirname(directory)))) return false;
  const entry = await entryAt(directory);
  return entry?.isDirectory() === true && (process.getuid === undefined || entry.uid === process.getuid());
}

async function qualifyTree(path: string, protectedRoots: readonly string[]): Promise<void> {
  await qualifyPath(path, protectedRoots);
  const entry = await entryAt(path);
  if (entry?.isDirectory()) for (const name of await readdir(path)) await qualifyTree(join(path, name), protectedRoots);
}

export type ArtifactKind = "file" | "tree" | "pointer";

export async function checkArtifactKind(path: string, kind: ArtifactKind) {
  const entry = await entryAt(path);
  if (entry !== undefined && kind === "file" && !entry.isFile()) throw new Error(`uninstall artifact is not a regular file: ${path}`);
  if (kind === "pointer" && entry?.isDirectory()) throw new Error(`${path} is a real directory, not a pointer`);
  return entry;
}

/** The corpus cache's `current` is a pointer into its snapshots; every other cache entry is a tree. */
export function cacheKind(corpusHome: string, path: string): ArtifactKind {
  return path === join(corpusHome, "current") ? "pointer" : "tree";
}

export async function qualifyCache(cache: readonly string[], corpusHome: string, protectedRoots: readonly string[]): Promise<void> {
  for (const path of cache) {
    if (cacheKind(corpusHome, path) === "pointer") {
      await qualifyPath(path, protectedRoots, join(corpusHome, "snapshots"));
      await checkArtifactKind(path, "pointer");
    }
    else await qualifyTree(path, protectedRoots);
  }
}

export async function qualifyFile(path: string, protectedRoots: readonly string[]): Promise<void> {
  await qualifyPath(path, protectedRoots);
  await checkArtifactKind(path, "file");
}

/** Nonblocking open closes the race between file qualification and replacement with a FIFO. */
export async function readUninstallConfig(path: string, protectedRoots: readonly string[]): Promise<string | undefined> {
  await qualifyFile(path, protectedRoots);
  const flags = constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const handle = await open(path, flags).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (handle === undefined) return undefined;
  try {
    if (!(await handle.stat()).isFile()) throw new Error(`uninstall artifact is not a regular file: ${path}`);
    return await handle.readFile("utf8");
  } finally { await handle.close(); }
}

export async function removeArtifact(path: string, print: (line: string) => void, kind: ArtifactKind = "tree"): Promise<void> {
  const entry = await checkArtifactKind(path, kind);
  if (entry === undefined) { print(`Already absent: ${path}.`); return; }
  // Snapshot archives are read-only; change only directories already qualified for deletion.
  if (entry.isDirectory()) {
    await chmod(path, entry.mode | 0o700);
    for (const name of await readdir(path)) await removeArtifact(join(path, name), print);
  }
  await rm(path, { recursive: entry.isDirectory() });
  if (await entryAt(path) !== undefined) throw new Error(`removal unconfirmed ${path}`);
  print(`Removed ${path}.`);
}

export async function directoryNames(path: string): Promise<string[]> {
  try { return await readdir(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}

/** Bytes under a path, counting links as themselves. */
export async function treeBytes(path: string): Promise<number> {
  const entry = await entryAt(path);
  if (entry === undefined) return 0;
  if (!entry.isDirectory()) return entry.size;
  let total = 0;
  for (const name of await directoryNames(path)) total += await treeBytes(join(path, name));
  return total;
}
