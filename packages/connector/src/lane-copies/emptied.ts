import { readdir } from "node:fs/promises";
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

/** True only when proved: the folder holds nothing at all and Git has no entry for it. */
export async function onlyEmptied(copy: LaneCopy, git: CopyGit): Promise<boolean> {
  const inside = await readdir(copy.root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  });
  return inside?.length === 0 && !await listedByGit(copy, git);
}
