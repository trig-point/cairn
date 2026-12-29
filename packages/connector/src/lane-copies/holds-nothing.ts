import { lstat, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CopyGit } from "./git.ts";

const OPERATIONS = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD", "rebase-merge", "rebase-apply", "sequencer", "BISECT_LOG"];

/** Ignored files in these can be made again. */
const REBUILDABLE = new Set(["node_modules", "dist", "build", ".turbo", ".next", "coverage", "__pycache__"]);
/** Files the system drops into any folder. */
const SYSTEM_JUNK = new Set([".DS_Store", "Thumbs.db"]);

/** One folder after the other takes over a second on an installed repository. */
const FOLDERS_AT_ONCE = 16;

export const FILE_OPEN = "A program has a file open.";
const HOLDS_CHANGES = "It holds changes or files.";
const HOLDS_CHECKOUT = "It holds another checkout or repository.";
const NO_HISTORY = "Its history cannot be read.";

async function underWay(gitDirectory: string): Promise<boolean> {
  for (const name of OPERATIONS) {
    try {
      await stat(join(gitDirectory, name));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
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

/** Every folder the commit holds a file in. */
const foldersOf = (paths: readonly string[]): ReadonlySet<string> => new Set(paths.flatMap(path => {
  const parts = path.split("/");
  return parts.slice(1).map((_, index) => parts.slice(0, index + 1).join("/"));
}));

/** A folder of the project may be called `build` too, so only one the commit holds nothing in counts. */
const forgiven = (path: string, held: ReadonlySet<string>): boolean => {
  const parts = path.split("/").filter(part => part !== "");
  const folder = path.endsWith("/");
  return (folder ? parts : parts.slice(0, -1)).some((part, index) => REBUILDABLE.has(part) && !held.has(parts.slice(0, index + 1).join("/")))
    || (!folder && SYSTEM_JUNK.has(parts.at(-1)!));
};

/** A checkout inside an ignored folder is invisible to Git here. Links are not followed. */
async function holdsCheckout(folders: readonly string[], signal: AbortSignal | undefined): Promise<boolean> {
  const waiting = [...folders];
  while (waiting.length > 0) {
    signal?.throwIfAborted();
    const found = await Promise.all(waiting.splice(-FOLDERS_AT_ONCE).map(async folder => {
      const entries = await readdir(folder, { withFileTypes: true });
      const names = new Set(entries.map(entry => entry.name.toLowerCase()));
      if (names.has("head") && names.has("objects") && names.has("refs")) return true;
      for (const entry of entries) {
        if (entry.name.toLowerCase() === ".git") return true;
        if (entry.isDirectory()) waiting.push(join(folder, entry.name));
      }
      return false;
    }));
    if (found.includes(true)) return true;
  }
  return false;
}

/**
 * Git's own removal destroys ignored files and changes it was told to assume unchanged, so the folder
 * is compared with a commit through a fresh index that carries none of those flags.
 * `ignored` are the forgiven folders, which still have to be looked into.
 */
async function lostFiles(git: CopyGit, root: string, gitDirectory: string, commit: string, look: Look):
  Promise<Readonly<{ why: string } | { why?: undefined; ignored: readonly string[] }>> {
  const scratch = await mkdtemp(join(tmpdir(), "cairn-copy-index-"));
  try {
    const env = { GIT_INDEX_FILE: join(scratch, "index") };
    await git(root, ["read-tree", commit], { env });
    const tree = (await git(root, ["ls-tree", "-r", "-z", commit])).split("\0").filter(line => line !== "");
    const pathOf = (entry: string): string => entry.slice(entry.indexOf("\t") + 1);
    const held = foldersOf(tree.map(pathOf));
    const ignored: string[] = [];
    const found = await git(root, ["-c", "core.safecrlf=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignored=matching"], { env, rejectStderr: true });
    for (const entry of found.split("\0").filter(line => line !== "")) {
      // A half-made copy may miss files: its checkout was cut off and nothing was started in it.
      if (look.halfMade && entry.startsWith(" D ")) continue;
      if (look.halfMade && entry.startsWith(" M ") && await cutShort(git, root, commit, entry.slice(3), env)) continue;
      const path = entry.slice(3);
      if (!look.used || !entry.startsWith("!! ") || !forgiven(path, held)) return { why: HOLDS_CHANGES };
      if (path.endsWith("/")) ignored.push(join(root, path));
    }
    // Status does not look inside a submodule that was never checked out.
    for (const entry of tree.filter(line => line.startsWith("160000 "))) {
      if (await filled(join(root, pathOf(entry)))) return { why: HOLDS_CHECKOUT };
    }
    // A submodule taken out of the tree again leaves its history here.
    if (await filled(join(gitDirectory, "modules"))) return { why: HOLDS_CHECKOUT };
    // Something staged and then undone in the folder still sits in the copy's own index.
    const staged = await git(root, ["diff", "--cached", "--name-only", "-z", ...(look.halfMade ? ["--diff-filter=d"] : []), commit]);
    return staged === "" ? { ignored } : { why: HOLDS_CHANGES };
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string };
    if (failure.code === "EBUSY" || /device or resource busy|sharing violation|being used by another process/iu.test(failure.stderr ?? "")) {
      return { why: FILE_OPEN };
    }
    throw error;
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
  limits?: Limits | undefined;
}>;

/** The folder walk has a limit of its own: it takes far longer than any read by Git. */
export type Limits = Readonly<{
  read: <Result>(run: () => Promise<Result>) => Promise<Result>;
  walk: <Result>(run: (signal: AbortSignal) => Promise<Result>) => Promise<Result>;
}>;

const unlimited: Limits = { read: run => run(), walk: run => run(new AbortController().signal) };

/**
 * `why` is a loss that no merge can undo. Otherwise `unsaved` are the commits that no other ref holds,
 * and `needed` those a merged pull request has to hold to count as this copy's.
 */
export type Loss = Readonly<{ why: string } | { why?: undefined; unsaved: readonly string[]; needed: readonly string[] }>;

/** What would be lost if the copy's folder and its branch went away. A failed read throws, which keeps the copy. */
export async function whatWouldBeLost(git: CopyGit, root: string, look: Look): Promise<Loss> {
  const { read, walk } = look.limits ?? unlimited;
  const { loss, ignored } = await read(() => readLoss(git, root, look));
  if (loss.why !== undefined || ignored.length === 0) return loss;
  return await walk(signal => holdsCheckout(ignored, signal)) ? { why: HOLDS_CHECKOUT } : loss;
}

/** All that Git and a few files can say, and the ignored folders that are left to walk. */
async function readLoss(git: CopyGit, root: string, look: Look): Promise<Readonly<{ loss: Loss; ignored: readonly string[] }>> {
  const done = (loss: Loss) => ({ loss, ignored: [] });
  const { commit, branch, halfMade, used } = look;
  const [head = "", on = ""] = (await git(root, ["rev-parse", "HEAD", "--abbrev-ref", "HEAD"])).trim().split(/\r?\n/u);
  if (!used && (head !== commit || on !== branch)) return done({ why: HOLDS_CHANGES });
  const gitDirectory = (await git(root, ["rev-parse", "--absolute-git-dir"])).trim();
  // Refs of this worktree alone go with it.
  if ((await git(root, ["for-each-ref", "--count=1", "refs/worktree", "refs/bisect"])).trim() !== "") return done({ why: HOLDS_CHANGES });
  if (!used) {
    const why = await keptForHistory(gitDirectory, commit, halfMade) ?? (await lostFiles(git, root, gitDirectory, commit, look)).why;
    return done(why === undefined ? { unsaved: [], needed: [] } : { why });
  }
  if (await underWay(gitDirectory)) return done({ why: HOLDS_CHANGES });
  const log = await readFile(join(gitDirectory, "logs", "HEAD"), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (log === undefined || log === "") return done({ why: NO_HISTORY });
  const files = await lostFiles(git, root, gitDirectory, head, look);
  if (files.why !== undefined) return done({ why: files.why });
  const tip = (await git(root, ["for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`])).trim();
  const own = [head, ...(tip === "" ? [] : [tip])];
  const unsaved: string[] = [];
  for (const candidate of new Set([...own, ...leftDetached(log)])) {
    if (!await heldElsewhere(git, root, candidate, branch)) unsaved.push(candidate);
  }
  return { loss: { unsaved, needed: [...new Set([commit, ...own])] }, ignored: files.ignored };
}
