import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, open, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createBootstrapTemplate } from "@cairn/corpus-core";

type CorpusFile = Readonly<{ size: number; modified: Date; executable: boolean }>;
/** Every folder and file below a corpus root except the desktop's own, by path with forward slashes; a folder comes after its parent. */
export type CorpusTree = Readonly<{ folders: readonly string[]; files: ReadonlyMap<string, CorpusFile> }>;
export type CorpusDigests = ReadonlyMap<string, string>;

const PARALLEL_FILES = 16;
// Only the owner's bits: a backup tool can widen the modes, and Cairn refuses a profile or log others can open.
const PRIVATE_FOLDER = 0o700;
const privateMode = (file: CorpusFile): number => file.executable ? 0o700 : 0o600;
/** Written by the desktop into any folder a person opens, even while the folder is being copied. */
const DESKTOP_FILES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

export async function readCorpusTree(root: string): Promise<CorpusTree> {
  const folders: string[] = [];
  const files = new Map<string, CorpusFile>();
  async function walk(folder: string): Promise<void> {
    for (const entry of await readdir(join(root, folder), { withFileTypes: true })) {
      const path = folder === "" ? entry.name : `${folder}/${entry.name}`;
      if (DESKTOP_FILES.has(entry.name)) continue;
      if (entry.isDirectory()) { folders.push(path); await walk(path); }
      else if (entry.isFile()) {
        const { size, mtime, mode } = await lstat(join(root, path));
        files.set(path, { size, modified: mtime, executable: (mode & 0o100) !== 0 });
      } else throw new Error(`${join(root, path)} is ${entry.isSymbolicLink() ? "a link" : "not a file or folder"}, and a corpus can't hold one.`);
    }
  }
  await walk("");
  return { folders, files };
}

/** The files a person or an agent wrote: all but an unchanged template file. */
export async function corpusDocuments(root: string, tree: CorpusTree): Promise<string[]> {
  const template = createBootstrapTemplate();
  const documents: string[] = [];
  for (const path of tree.files.keys()) {
    const expected = template.files.find(file => file.path === path);
    if (expected === undefined || await readFile(join(root, path), "utf8") !== expected.text) documents.push(path);
  }
  return documents;
}

/** Copies the tree into the empty folder `target` and returns the digest of what was read from each file. */
export async function copyCorpusTree(source: string, target: string, tree: CorpusTree): Promise<CorpusDigests> {
  for (const folder of tree.folders) await mkdir(join(target, folder), { mode: PRIVATE_FOLDER });
  return eachFile(tree, async (path, file) => {
    const bytes = await readFile(join(source, path));
    const handle = await open(join(target, path), "wx", privateMode(file));
    try {
      await handle.writeFile(bytes);
      await handle.utimes(file.modified, file.modified);
      await handle.sync();
    } finally { await handle.close(); }
    return sha256(bytes);
  });
}

/** Gives every folder and file the modes a copy gets. */
export async function keepFromOthers(root: string, tree: CorpusTree): Promise<void> {
  for (const folder of tree.folders) await chmod(join(root, folder), PRIVATE_FOLDER);
  for (const [path, file] of tree.files) await chmod(join(root, path), privateMode(file));
}

export function digestCorpusTree(root: string, tree: CorpusTree): Promise<CorpusDigests> {
  return eachFile(tree, async path => sha256(await readFile(join(root, path))));
}

/** The first path whose file in `actual` is missing or differs, or undefined when it holds everything in `expected`. */
export function firstDifference(expected: CorpusDigests, actual: CorpusDigests): string | undefined {
  for (const [path, digest] of expected) if (actual.get(path) !== digest) return path;
  return undefined;
}

/** The first path added, removed or rewritten between two readings of one folder. */
export function firstChange(before: CorpusTree, after: CorpusTree): string | undefined {
  const stamps = ({ files }: CorpusTree) => new Map([...files].map(([path, file]) => [path, `${file.size}:${file.modified.getTime()}`]));
  const [earlier, later] = [stamps(before), stamps(after)];
  return firstDifference(earlier, later) ?? firstDifference(later, earlier);
}

async function eachFile(tree: CorpusTree, run: (path: string, file: CorpusFile) => Promise<string>): Promise<CorpusDigests> {
  const digests = new Map<string, string>();
  const waiting = tree.files.entries();
  const failures: unknown[] = [];
  // Every worker has stopped before a failure is thrown, so the caller can remove what was copied.
  await Promise.all(Array.from({ length: PARALLEL_FILES }, async () => {
    for (const [path, file] of waiting) {
      if (failures.length > 0) return;
      try { digests.set(path, await run(path, file)); }
      catch (error) { failures.push(error); }
    }
  }));
  if (failures.length > 0) throw failures[0];
  return digests;
}

const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
