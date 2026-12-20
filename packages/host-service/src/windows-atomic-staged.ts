import { realpathSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { win32 } from "node:path";

export type StagedDirectory = Readonly<{ path: string; parent: string }>;

const PREFIX = /^\\\\\?\\/u;
const plain = (path: string): string => path.replace(PREFIX, "");
const sameWindowsPath = (left: string, right: string): boolean => win32.normalize(plain(left)).toLowerCase() === win32.normalize(plain(right)).toLowerCase();

/** The guardian's staged frame: the run directory and its parent, each as a 4-byte length and UTF-8 text. */
export function decodeStaged(payload: Buffer): StagedDirectory {
  const fields: string[] = [];
  let offset = 0;
  for (let index = 0; index < 2; index++) {
    if (offset + 4 > payload.byteLength) throw new Error("staged frame is truncated");
    const length = payload.readUInt32LE(offset);
    offset += 4;
    if (length < 1 || offset + length > payload.byteLength) throw new Error("staged frame field is out of range");
    fields.push(new TextDecoder("utf-8", { fatal: true }).decode(payload.subarray(offset, offset + length)));
    offset += length;
  }
  if (offset !== payload.byteLength) throw new Error("staged frame has trailing bytes");
  const [path, parent] = fields;
  if (path === undefined || parent === undefined) throw new Error("staged frame is incomplete");
  return { path, parent };
}

/** Refuses a directory that is a link, is not the named path once resolved, or is not directly under the named parent. */
export async function verifyStaged(staged: StagedDirectory): Promise<void> {
  const status = await lstat(plain(staged.path));
  if (status.isSymbolicLink() || !status.isDirectory()) throw new Error("staged path is not a plain directory");
  if (!sameWindowsPath(realpathSync.native(plain(staged.path)), staged.path)) throw new Error("staged path resolves elsewhere");
  if (!sameWindowsPath(win32.dirname(plain(staged.path)), staged.parent)) throw new Error("staged path is not under its parent");
}

/** True only when the path does not exist; any other failure to look throws. */
export async function directoryAbsent(path: string): Promise<boolean> {
  try {
    await lstat(plain(path));
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}
