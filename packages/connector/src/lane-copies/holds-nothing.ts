import { lstat, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CopyGit } from "./git.ts";

const OPERATIONS = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD", "rebase-merge", "rebase-apply", "sequencer", "BISECT_LOG"];

const HOLDS_CHANGES = "It holds changes or files.";
const NO_HISTORY = "Its history cannot be read.";

/**
 * A clean status hides a merge stopped before its commit, and a commit made on a detached HEAD.
 * A checkout cut off before Git wrote its HEAD log has no history to lose.
 */
export async function keptForHistory(gitDirectory: string, commit: string, halfMade: boolean): Promise<string | undefined> {
  for (const name of OPERATIONS) {
    const absent = await stat(join(gitDirectory, name)).then(() => false, (error: NodeJS.ErrnoException) => error.code === "ENOENT");
    if (!absent) return HOLDS_CHANGES;
  }
  const log = await readFile(join(gitDirectory, "logs", "HEAD"), "utf8").catch((error: NodeJS.ErrnoException) => ({ unreadable: error.code }));
  if (typeof log !== "string") return halfMade && log.unreadable === "ENOENT" ? undefined : NO_HISTORY;
  const moves = log.split("\n").filter(line => line !== "");
  if (moves.length === 0) return NO_HISTORY;
  return moves.every(line => line.split(" ")[1] === commit) ? undefined : HOLDS_CHANGES;
}

/** A checkout cut off mid-file leaves it empty or short of the committed content, with nothing of the person's in it. */
async function cutShort(git: CopyGit, root: string, commit: string, path: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const found = await lstat(join(root, path));
  if (!found.isFile()) return false;
  // Latin-1 carries every byte through unchanged.
  const committed = Buffer.from(await git(root, ["cat-file", "--filters", `${commit}:${path}`], { env, encoding: "latin1" }), "latin1");
  // Only a shorter file was cut off: all its bytes with another mode is a change somebody made.
  return found.size < committed.length && committed.subarray(0, found.size).equals(await readFile(join(root, path)));
}

/**
 * Git's own removal destroys ignored files and changes it was told to assume unchanged, so the folder
 * is compared with the starting commit through a fresh index that carries none of those flags.
 * A half-made copy may miss files: its checkout was cut off and nothing was started in it.
 * Answers why the folder stays, or nothing when it holds nothing.
 */
export async function keptForContents(git: CopyGit, root: string, commit: string, branch: string, halfMade: boolean): Promise<string | undefined> {
  const head = await git(root, ["rev-parse", "HEAD", "--abbrev-ref", "HEAD"]);
  if (head.trim().split(/\r?\n/u).join(" ") !== `${commit} ${branch}`) return HOLDS_CHANGES;
  const history = await keptForHistory((await git(root, ["rev-parse", "--absolute-git-dir"])).trim(), commit, halfMade);
  if (history !== undefined) return history;
  const scratch = await mkdtemp(join(tmpdir(), "cairn-copy-index-"));
  try {
    const env = { GIT_INDEX_FILE: join(scratch, "index") };
    await git(root, ["read-tree", commit], { env });
    const found = await git(root, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignored"], { env });
    for (const entry of found.split("\0").filter(line => line !== "")) {
      if (halfMade && entry.startsWith(" D ")) continue;
      if (halfMade && entry.startsWith(" M ") && await cutShort(git, root, commit, entry.slice(3), env)) continue;
      return HOLDS_CHANGES;
    }
    // Status does not look inside a submodule that was never checked out.
    const tree = await git(root, ["ls-tree", "-r", "-z", commit]);
    for (const entry of tree.split("\0").filter(line => line.startsWith("160000 "))) {
      const inside = await readdir(join(root, entry.slice(entry.indexOf("\t") + 1))).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      if (inside.length > 0) return HOLDS_CHANGES;
    }
    // Something staged and then undone in the folder still sits in the copy's own index.
    const staged = await git(root, ["diff", "--cached", "--name-only", "-z", ...(halfMade ? ["--diff-filter=d"] : []), commit]);
    return staged === "" ? undefined : HOLDS_CHANGES;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
