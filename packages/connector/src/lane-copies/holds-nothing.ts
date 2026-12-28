import { lstat, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CopyGit } from "./git.ts";

const OPERATIONS = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD", "rebase-merge", "rebase-apply", "sequencer", "BISECT_LOG"];

/** Ignored files in these can be made again. */
const REBUILDABLE = new Set(["node_modules", "dist", "build", ".turbo", ".next", "coverage", "__pycache__"]);
/** Files the system drops into any folder. */
const SYSTEM_JUNK = new Set([".DS_Store", "Thumbs.db"]);

const HOLDS_CHANGES = "It holds changes or files.";
const HOLDS_CHECKOUT = "It holds another checkout or repository.";
const NO_HISTORY = "Its history cannot be read.";

/** Anything but a plain "not there" counts as under way. */
async function underWay(gitDirectory: string): Promise<boolean> {
  for (const name of OPERATIONS) {
    const absent = await stat(join(gitDirectory, name)).then(() => false, (error: NodeJS.ErrnoException) => error.code === "ENOENT");
    if (!absent) return true;
  }
  return false;
}

/**
 * A clean status hides a merge stopped before its commit, and a commit made on a detached HEAD.
 * A checkout cut off before Git wrote its HEAD log has no history to lose.
 */
export async function keptForHistory(gitDirectory: string, commit: string, halfMade: boolean): Promise<string | undefined> {
  if (await underWay(gitDirectory)) return HOLDS_CHANGES;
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

const forgiven = (path: string): boolean => {
  const parts = path.split("/").filter(part => part !== "");
  const last = parts.at(-1)!;
  const folders = path.endsWith("/") ? parts : parts.slice(0, -1);
  return folders.some(part => REBUILDABLE.has(part)) || (!path.endsWith("/") && SYSTEM_JUNK.has(last));
};

/** A checkout inside an ignored folder is invisible to Git here. Links are not followed. */
async function holdsCheckout(folder: string, signal: AbortSignal | undefined): Promise<boolean> {
  signal?.throwIfAborted();
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (entry.name.toLowerCase() === ".git") return true;
    if (entry.isDirectory() && await holdsCheckout(join(folder, entry.name), signal)) return true;
  }
  return false;
}

/**
 * Git's own removal destroys ignored files and changes it was told to assume unchanged, so the folder
 * is compared with a commit through a fresh index that carries none of those flags.
 */
async function lostFiles(git: CopyGit, root: string, gitDirectory: string, commit: string, look: Look): Promise<string | undefined> {
  const scratch = await mkdtemp(join(tmpdir(), "cairn-copy-index-"));
  try {
    const env = { GIT_INDEX_FILE: join(scratch, "index") };
    await git(root, ["read-tree", commit], { env });
    const found = await git(root, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignored=matching"], { env });
    for (const entry of found.split("\0").filter(line => line !== "")) {
      // A half-made copy may miss files: its checkout was cut off and nothing was started in it.
      if (look.halfMade && entry.startsWith(" D ")) continue;
      if (look.halfMade && entry.startsWith(" M ") && await cutShort(git, root, commit, entry.slice(3), env)) continue;
      const path = entry.slice(3);
      if (!look.used || !entry.startsWith("!! ") || !forgiven(path)) return HOLDS_CHANGES;
      if (path.endsWith("/") && await holdsCheckout(join(root, path), look.signal)) return HOLDS_CHECKOUT;
    }
    // Status does not look inside a submodule that was never checked out.
    const tree = await git(root, ["ls-tree", "-r", "-z", commit]);
    for (const entry of tree.split("\0").filter(line => line.startsWith("160000 "))) {
      if (await filled(join(root, entry.slice(entry.indexOf("\t") + 1)))) return HOLDS_CHECKOUT;
    }
    // A submodule taken out of the tree again leaves its history here.
    if (await filled(join(gitDirectory, "modules"))) return HOLDS_CHECKOUT;
    // Something staged and then undone in the folder still sits in the copy's own index.
    const staged = await git(root, ["diff", "--cached", "--name-only", "-z", ...(look.halfMade ? ["--diff-filter=d"] : []), commit]);
    return staged === "" ? undefined : HOLDS_CHANGES;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

const filled = async (folder: string): Promise<boolean> => readdir(folder).then(inside => inside.length > 0, (error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT") return false;
  throw error;
});

/** The commits somebody was on and left with a checkout while detached. Amended ones are not among them. */
const leftDetached = (log: string): readonly string[] => log.split("\n").flatMap(line => {
  const [move = "", message = ""] = line.split("\t");
  const old = move.split(" ")[0]!;
  return message.startsWith(`checkout: moving from ${old} to `) ? [old] : [];
});

/** Held by a branch other than the copy's own, a tag or a remote ref, all of which outlive the copy. */
async function heldElsewhere(git: CopyGit, root: string, commit: string, branch: string): Promise<boolean> {
  const refs = await git(root, ["for-each-ref", "--contains", commit, "--format=%(refname)", "refs/heads", "refs/tags", "refs/remotes"]);
  return refs.split(/\r?\n/u).some(ref => ref !== "" && ref !== `refs/heads/${branch}`);
}

export type Look = Readonly<{
  commit: string;
  branch: string;
  halfMade: boolean;
  /** An agent had it. Without one, nothing but the starting checkout may be there. */
  used: boolean;
  signal?: AbortSignal | undefined;
}>;

/**
 * `why` is a loss that no merge can undo. Otherwise `unsaved` are the commits that no other ref holds,
 * and `needed` those a merged pull request has to hold to count as this copy's.
 */
export type Loss = Readonly<{ why: string } | { why?: undefined; unsaved: readonly string[]; needed: readonly string[] }>;

/** What would be lost if the copy's folder and its branch went away. A failed read throws, which keeps the copy. */
export async function whatWouldBeLost(git: CopyGit, root: string, look: Look): Promise<Loss> {
  const { commit, branch, halfMade, used } = look;
  const [head = "", on = ""] = (await git(root, ["rev-parse", "HEAD", "--abbrev-ref", "HEAD"])).trim().split(/\r?\n/u);
  if (!used && (head !== commit || on !== branch)) return { why: HOLDS_CHANGES };
  const gitDirectory = (await git(root, ["rev-parse", "--absolute-git-dir"])).trim();
  // Refs of this worktree alone go with it.
  if ((await git(root, ["for-each-ref", "--count=1", "refs/worktree", "refs/bisect"])).trim() !== "") return { why: HOLDS_CHANGES };
  if (!used) {
    const why = await keptForHistory(gitDirectory, commit, halfMade) ?? await lostFiles(git, root, gitDirectory, commit, look);
    return why === undefined ? { unsaved: [], needed: [] } : { why };
  }
  if (await underWay(gitDirectory)) return { why: HOLDS_CHANGES };
  const log = await readFile(join(gitDirectory, "logs", "HEAD"), "utf8").catch(() => undefined);
  if (log === undefined || log === "") return { why: NO_HISTORY };
  const why = await lostFiles(git, root, gitDirectory, head, look);
  if (why !== undefined) return { why };
  const tip = (await git(root, ["for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`])).trim();
  const own = [head, ...(tip === "" ? [] : [tip])];
  const unsaved: string[] = [];
  for (const candidate of new Set([...own, ...leftDetached(log)])) {
    if (!await heldElsewhere(git, root, candidate, branch)) unsaved.push(candidate);
  }
  return { unsaved, needed: [...new Set([commit, ...own])] };
}
