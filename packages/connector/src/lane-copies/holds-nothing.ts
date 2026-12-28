import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CopyGit } from "./git.ts";

const OPERATIONS = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD", "rebase-merge", "rebase-apply", "sequencer", "BISECT_LOG"];

/** A clean status hides a merge stopped before its commit, and a commit made on a detached HEAD. */
async function historyUntouched(git: CopyGit, root: string, commit: string): Promise<boolean> {
  const gitDirectory = (await git(root, ["rev-parse", "--absolute-git-dir"])).trim();
  for (const name of OPERATIONS) {
    const absent = await stat(join(gitDirectory, name)).then(() => false, (error: NodeJS.ErrnoException) => error.code === "ENOENT");
    if (!absent) return false;
  }
  const log = await readFile(join(gitDirectory, "logs", "HEAD"), "utf8").catch((error: NodeJS.ErrnoException) => ({ unreadable: error.code }));
  if (typeof log !== "string") return false;
  const moves = log.split("\n").filter(line => line !== "");
  return moves.length > 0 && moves.every(line => line.split(" ")[1] === commit);
}

/**
 * Git's own removal destroys ignored files and changes it was told to assume unchanged, so the folder
 * is compared with the starting commit through a fresh index that carries none of those flags.
 * A half-made copy may miss files: its checkout was cut off and nothing was started in it.
 */
export async function holdsNothing(git: CopyGit, root: string, commit: string, branch: string, halfMade: boolean): Promise<boolean> {
  const head = await git(root, ["rev-parse", "HEAD", "--abbrev-ref", "HEAD"]);
  if (head.trim().split(/\r?\n/u).join(" ") !== `${commit} ${branch}`) return false;
  if (!await historyUntouched(git, root, commit)) return false;
  const scratch = await mkdtemp(join(tmpdir(), "cairn-copy-index-"));
  try {
    const env = { GIT_INDEX_FILE: join(scratch, "index") };
    await git(root, ["read-tree", commit], { env });
    const found = await git(root, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignored"], { env });
    if (found.split("\0").some(entry => entry !== "" && !(halfMade && entry.startsWith(" D ")))) return false;
    // Status does not look inside a submodule that was never checked out.
    const tree = await git(root, ["ls-tree", "-r", "-z", commit]);
    for (const entry of tree.split("\0").filter(line => line.startsWith("160000 "))) {
      const inside = await readdir(join(root, entry.slice(entry.indexOf("\t") + 1))).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      if (inside.length > 0) return false;
    }
    // Something staged and then undone in the folder still sits in the copy's own index.
    const staged = await git(root, ["diff", "--cached", "--name-only", "-z", ...(halfMade ? ["--diff-filter=d"] : []), commit]);
    return staged === "";
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
