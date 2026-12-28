import { readdir, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { isSameDirectory } from "../trust/shared.ts";
import type { CopyGit } from "./git.ts";
import type { LaneCopy } from "./store.ts";

// Both end in a colon: the folder follows. Only a removal that was refused knows that the folder is held.
export const EMPTIED_HELD = "The copy is gone; its empty folder is still open in a program:";
export const EMPTIED_LEFT = "The copy is gone; its empty folder is left:";

/** Whether Git still has a worktree entry for the copy's folder. */
export async function listedByGit(copy: LaneCopy, git: CopyGit): Promise<boolean> {
  const listed = await git(copy.mainCheckout, ["worktree", "list", "--porcelain", "-z"]);
  return listed.split("\0").some(field => field.startsWith("worktree ") && isSameDirectory(field.slice("worktree ".length), copy.root));
}

/** Nothing but folders at any depth: a link or junction is not one, and a folder that cannot be read throws. */
export async function holdsNoFile(folder: string): Promise<boolean> {
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (!entry.isDirectory() || !await holdsNoFile(join(folder, entry.name))) return false;
  }
  return true;
}

/** rmdir only, from the inside, so anything that appears meanwhile makes it fail and stay. */
export async function removeEmptyFolders(folder: string): Promise<void> {
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (entry.isDirectory()) await removeEmptyFolders(join(folder, entry.name));
  }
  await rmdir(folder);
}

/** True only when proved: the folder holds no file at any depth and Git has no entry for it. */
export async function onlyEmptied(copy: LaneCopy, git: CopyGit): Promise<boolean> {
  const nothing = await holdsNoFile(copy.root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  });
  return nothing && !await listedByGit(copy, git);
}
