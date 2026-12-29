import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { GITHUB_HOST } from "@cairn/contract/config";
import { isInsideRoot } from "@cairn/herdr-client";
import { GIT_IDENTITY_UNSET_CAUSE, GIT_LONG_PATHS_OFF_CAUSE, LANE_COPY_REFUSALS, type LaneCopyListed, type MergedPullRequest } from "@cairn/contract/fleet";
import { githubRepositoryOwner } from "../github-git-relay.ts";
import { originUrlKey } from "../github-lane-environment.ts";
import { requireLaneGitIdentity, requireWindowsGitLongPaths } from "../lane-git-prerequisites.ts";
import { syncDirectory } from "../sqlite-durability.ts";
import { isSameDirectory } from "../trust/shared.ts";
import type { FetchBase } from "./fetch-base.ts";
import { EMPTIED_HELD, holdsNoFile, listedByGit, onlyEmptied, removeEmptyFolders } from "./emptied.ts";
import type { CopyGit } from "./git.ts";
import { FILE_OPEN, keptForHistory, whatWouldBeLost } from "./holds-nothing.ts";
import { BRANCHES_PER_QUESTION, MERGE_QUESTION_MILLISECONDS, OTHER_BRANCH, within, describeCopies, type ListLimits, type Merges, type PaneFolder } from "./list.ts";
import { mergedPullHolding } from "./merge-proof.ts";
import type { LaneCopy, LaneCopyRemoval, LaneCopyStore } from "./store.ts";

const COPIES_FOLDER = "cairn-copies";
export const LANE_COPY_SWEEP_INTERVAL_MS = 60 * 60 * 1_000;
const COPY_CHECK_MS = 60_000;
const WAITING_FOR_GRACE = "Waiting an hour after its last agent ended.";

type Cleanup = Readonly<{
  inUse: (copy: LaneCopy, folder: string, signal: AbortSignal) => Promise<string | undefined>;
  move: (from: string, to: string) => Promise<void>;
  log: (line: string) => void;
}>;

const AWAY = "Its folder is away.";
const MARKER = "cairn-copy.json";
const digest = (text: string): string => createHash("sha256").update(text).digest("hex");
const fetchRef = (id: string): string => `refs/cairn-copies/${id}`;

export class LaneCopyRefusal extends Error {}

export type MakeCopyRequest = Readonly<{ attemptId: string; lane: string; ticket: string; folder: string }>;
export type MakeCopyResult = Readonly<{ kind: "copy"; copy: LaneCopy } | { kind: "as-today"; line: string }>;
export type RemoveCopyResult = Readonly<{ removed: true } | { removed: false; kept: string; root: string }>;
/** Why a folder may not be taken away just now; asked right before it would be. */
type InUse = (root: string) => Promise<string | undefined>;
type Options = Readonly<{
  git: CopyGit; store: LaneCopyStore; spawnRoot: string | undefined; windows: boolean; fetchBase: FetchBase;
  merges: Merges;
  report?: (line: string, error: unknown) => void;
}>;

const exists = async (path: string): Promise<boolean> => lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
  throw error;
});

export async function folderIdentity(path: string): Promise<string> {
  const metadata = await lstat(path, { bigint: true });
  if (!metadata.isDirectory()) throw new Error("The recorded copy is not a directory.");
  return `${metadata.dev}:${metadata.ino}`;
}

function keptError(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EBUSY" || (error instanceof Error && (error.cause as NodeJS.ErrnoException | undefined)?.code === "EBUSY")) return FILE_OPEN;
  return error instanceof Error && error.message === "The moved folder could not be deleted."
    ? error.message : "The cleanup check or removal could not finish.";
}

function githubRepository(origin: string): string | undefined {
  const host = GITHUB_HOST.replaceAll(".", "[.]");
  const found = new RegExp(`^(?:https://${host}/|ssh://git@${host}/|git@${host}:)([^?#]+?)(?:[.]git)?/?$`, "iu").exec(origin)?.[1];
  return githubRepositoryOwner(found) === undefined ? undefined : found;
}

function copyLeaf({ lane, ticket, attemptId }: MakeCopyRequest): string {
  const slug = (text: string): string => text.toLowerCase().replaceAll(/[^a-z0-9]+/gu, "-").replaceAll(/^-|-$/gu, "");
  const name = slug(lane).slice(0, 40);
  const key = slug(ticket);
  const unique = digest(attemptId).slice(0, 6);
  return [name, ...(`-${name}-`.includes(`-${key}-`) ? [] : [key]), unique].filter(part => part !== "").join("-");
}

export class LaneCopies {
  /** One Git operation at a time per repository, and one call at a time per attempt. */
  private readonly turns = new Map<string, Promise<unknown>>();

  private readonly options: Options;

  public constructor(options: Options) {
    this.options = options;
  }

  /** Every Git call given a signal ends with the action that asked for it. */
  private limited(signal: AbortSignal): CopyGit {
    return (cwd, args, options) => this.options.git(cwd, args, { signal, ...options });
  }

  private async inTurn<Result>(checkout: string, run: () => Promise<Result>, git = this.options.git): Promise<Result> {
    const common = await realpath((await git(checkout, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim());
    const key = this.options.windows ? common.toLowerCase() : common;
    return await this.queued(`repository ${key}`, run);
  }

  private async queued<Result>(key: string, run: () => Promise<Result>): Promise<Result> {
    const turn = (this.turns.get(key) ?? Promise.resolve()).then(run);
    this.turns.set(key, turn.catch((error: unknown) => error));
    return await turn;
  }

  /** Where the other copies made for this copy's ticket are started. */
  public async others({ attemptId, ticket }: LaneCopy, signal: AbortSignal, report: (line: string, error: unknown) => void): Promise<readonly string[]> {
    const rest = this.options.store.list().filter(copy => copy.ticket === ticket && copy.attemptId !== attemptId && (copy.phase === "ready" || copy.kept !== undefined));
    // A record can outlive its worktree, and nothing can be started in what is left of one.
    const there = await Promise.all(rest.map(async copy => {
      // Only a proved "gone" leaves a copy out, so one that cannot be read stays named.
      try { return await exists(join(copy.root, ".git")) && await listedByGit(copy, this.limited(signal)); }
      catch (error) {
        report(`Could not check another copy: ${copy.root}`, error);
        return true;
      }
    }));
    return rest.filter((_copy, index) => there[index]).map(copy => copy.startFolder);
  }

  /** A checkout that already holds GitHub's branches is not what failed, and the person should know. */
  private async fetchFailure(checkout: string, cause: unknown): Promise<LaneCopyRefusal> {
    const plain = "Could not fetch the main branch from GitHub.";
    try {
      const held = await this.options.git(checkout, ["for-each-ref", "--count=1", "refs/remotes/origin"]);
      return new LaneCopyRefusal(held.trim() === "" ? plain : "Could not fetch from GitHub; your checkout itself is fine.", { cause });
    } catch (error) {
      return new LaneCopyRefusal(plain, { cause: new AggregateError([cause, error]) });
    }
  }

  public async make(request: MakeCopyRequest, signal: AbortSignal, inUse: InUse): Promise<MakeCopyResult> {
    return await this.queued(`attempt ${request.attemptId}`, () => this.makeNow(request, signal, inUse));
  }

  private async makeNow(request: MakeCopyRequest, signal: AbortSignal, inUse: InUse): Promise<MakeCopyResult> {
    const { git, store } = this.options;
    const saved = store.read(request.attemptId);
    if (saved !== undefined) {
      return await this.inTurn(saved.mainCheckout, async () => ({ kind: "copy", copy: await this.again(saved.attemptId, signal, inUse) }));
    }
    const asToday = (line: string) => ({ kind: "as-today" as const, line });
    if (this.options.spawnRoot === undefined) return asToday("No own copy: paths.spawnRoot is not set.");
    const folder = await realpath(request.folder);
    const [checkout, gitDir, commonDir] = await git(folder, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"], { signal })
      .then(found => found.trim().split(/\r?\n/u), (error: unknown) => {
        if (error instanceof Error && "stderr" in error && String(error.stderr).includes("not a git repository")) return [];
        throw error;
      });
    if (checkout === undefined || gitDir !== commonDir) return asToday("No own copy: not a main checkout.");
    const mainCheckout = await realpath(checkout);
    const origin = await git(mainCheckout, ["config", "--get", originUrlKey], { signal }).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === 1) return "";
      throw error;
    });
    const repository = githubRepository(origin.trim());
    if (repository === undefined) return asToday("No own copy: origin is not on GitHub.");
    return await this.inTurn(mainCheckout, async () => {
      await this.requirePrerequisites(mainCheckout, signal);
      const leaf = copyLeaf(request);
      const root = await this.placeFor(repository, leaf);
      // Derived from the attempt, so a repeat after a crash finds the ref the earlier try left.
      const id = digest(request.attemptId).slice(0, 32);
      try {
      const { base, commit } = await this.options.fetchBase(mainCheckout, repository, fetchRef(id), signal).catch(async (error: unknown) => {
        throw signal.aborted ? new LaneCopyRefusal("Fetch ran out of time. Run git fetch there, then repeat.", { cause: error })
          : await this.fetchFailure(mainCheckout, error);
      });
      const subfolder = relative(mainCheckout, folder);
      if (subfolder !== "") {
        const type = await git(mainCheckout, ["ls-tree", "-d", "--name-only", commit, "--", subfolder.replaceAll("\\", "/")], { signal });
        if (type === "") throw new LaneCopyRefusal("That folder is not on the fetched main branch.");
      }
      const record: LaneCopy = {
        id, attemptId: request.attemptId, phase: "adding", root, startFolder: join(root, subfolder), mainCheckout,
        repository, branch: `agent/${leaf}`, base, commit, createdAt: new Date().toISOString(), lane: request.lane, ticket: request.ticket, used: false,
      };
      await this.requireFree(record);
      store.write(record);
      return { kind: "copy", copy: await this.add(record, signal) };
      } finally { await this.dropFetchRef(mainCheckout, id); }
    });
  }

  private async dropFetchRef(checkout: string, id: string): Promise<void> {
    await this.options.git(checkout, ["update-ref", "-d", fetchRef(id)]);
  }

  private async requirePrerequisites(checkout: string, signal: AbortSignal): Promise<void> {
    const started: Promise<unknown>[] = [];
    const read = (args: readonly string[]) => {
      const value = this.options.git(checkout, args, { signal }).catch((error: unknown) => {
        if (error instanceof Error && "code" in error && error.code === 1) return undefined;
        throw error;
      });
      started.push(value);
      return value;
    };
    try {
      await requireLaneGitIdentity(read);
      if (this.options.windows) await requireWindowsGitLongPaths(read);
    } catch (error) {
      // The checks stop at the first failure; a Git process still running would hold the folder.
      await Promise.allSettled(started);
      const ours = error instanceof Error && [GIT_IDENTITY_UNSET_CAUSE, GIT_LONG_PATHS_OFF_CAUSE].some(cause => cause === error.message);
      throw new LaneCopyRefusal(ours ? error.message : "Could not check Git config.", { cause: error });
    }
  }

  private async placeFor(repository: string, leaf: string): Promise<string> {
    const spawnRoot = await realpath(this.options.spawnRoot!);
    const parent = join(spawnRoot, COPIES_FOLDER, ...repository.toLowerCase().split("/"));
    for (let above = parent; ; above = dirname(above)) {
      if (await exists(join(above, ".git"))) throw new LaneCopyRefusal("Set paths.spawnRoot to a folder outside any checkout.");
      if (dirname(above) === above) break;
    }
    await mkdir(parent, { recursive: true });
    const real = await realpath(parent);
    if (!isInsideRoot(spawnRoot, real)) throw new LaneCopyRefusal("The copies folder links outside paths.spawnRoot.");
    return join(real, leaf);
  }

  /** Looked at before the record says this attempt makes them, so a clean-up never takes someone else's. */
  private async requireFree(record: LaneCopy): Promise<void> {
    if (await exists(record.root)) throw new LaneCopyRefusal("The copy's folder is already taken.");
    if (await this.branchCommit(record) !== "") throw new LaneCopyRefusal("The copy's branch name is already taken.");
  }

  private async branchCommit(record: LaneCopy, git = this.options.git): Promise<string> {
    return (await git(record.mainCheckout, ["for-each-ref", "--format=%(objectname)", `refs/heads/${record.branch}`])).trim();
  }

  private async add(record: LaneCopy, signal: AbortSignal): Promise<LaneCopy> {
    const { git, store } = this.options;
    try {
      await git(record.mainCheckout, ["worktree", "add", "--no-track", "-b", record.branch, record.root, record.commit], { signal });
    } catch (error) {
      // Git takes the folder back when a checkout filter fails, but leaves the new branch.
      if (!await exists(record.root)) await this.deleteBranch(record, this.options.git);
      throw new LaneCopyRefusal("Git could not check out the copy.", { cause: error });
    }
    const ready: LaneCopy = { ...record, phase: "ready" };
    await writeFile(join(await this.gitDirectory(record.root), MARKER), JSON.stringify(ready), { mode: 0o600 });
    store.write(ready);
    return ready;
  }

  private async gitDirectory(root: string, git = this.options.git): Promise<string> {
    return (await git(root, ["rev-parse", "--path-format=absolute", "--git-dir"])).trim();
  }

  /** The same start asking again gets the same copy; a half-made one is taken away and made new. */
  private async again(attemptId: string, signal: AbortSignal, inUse: InUse): Promise<LaneCopy> {
    const record = this.options.store.read(attemptId)!;
    if (record.removedAfterMerge === true || record.removal !== undefined) throw new LaneCopyRefusal(record.phase === "removed" ? LANE_COPY_REFUSALS.removed : LANE_COPY_REFUSALS.removing);
    await this.dropFetchRef(record.mainCheckout, record.id);
    if (record.phase === "ready") {
      if (await this.markedId(record.root) !== record.id) throw new LaneCopyRefusal("The copy made for this start is gone.");
      return record;
    }
    if (record.phase === "adding") {
      const discarded = await this.discard(record, inUse, this.limited(signal));
      if (!discarded.removed) throw new LaneCopyRefusal(`A half-made copy for this start cannot be taken away: ${discarded.kept} ${record.root}`);
    }
    const next: LaneCopy = { ...record, phase: "adding", used: false };
    await this.requireFree(next);
    this.options.store.write(next);
    return await this.add(next, signal);
  }

  private async markedId(root: string, git = this.options.git): Promise<unknown> {
    if (!await exists(join(root, ".git"))) return undefined;
    const text = await readFile(join(await this.gitDirectory(root, git), MARKER), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    return text === undefined ? undefined : (JSON.parse(text) as { id?: unknown }).id;
  }

  /** Takes a failed start's copy away, after any call still making it. */
  public async remove(attemptId: string, inUse: InUse, signal: AbortSignal): Promise<RemoveCopyResult> {
    const git = this.limited(signal);
    return await this.queued(`attempt ${attemptId}`, async () => {
      const record = this.options.store.read(attemptId);
      if (record === undefined || record.phase === "removed") return { removed: true };
      if (record.removal !== undefined) return { removed: false, kept: LANE_COPY_REFUSALS.removing, root: record.root };
      return await this.inTurn(record.mainCheckout, () => this.discard(record, inUse, git), git);
    });
  }

  public markUsed(folder: string): void {
    for (const copy of this.options.store.list()) {
      if (copy.phase === "ready" && copy.removal === undefined && isInsideRoot(copy.root, folder) && (copy.used !== true || copy.lastAgentEndedAt !== undefined)) {
        this.writeActive(copy);
      }
    }
  }

  private writeActive(copy: LaneCopy): void {
    this.options.store.write({ ...copy, kept: undefined, lastAgentEndedAt: undefined, used: true });
  }

  public startRefusal(folder: string): string | undefined {
    return this.options.store.removalAt(resolve(this.options.spawnRoot ?? ".", folder));
  }

  public recordAgentEnds(active: readonly string[], now: number, unresolved: (copy: LaneCopy) => string | undefined): void {
    for (const copy of this.options.store.list()) {
      if (copy.phase !== "ready" || copy.removal !== undefined) continue;
      if (active.some(folder => isInsideRoot(copy.root, folder))) {
        if (copy.used !== true || copy.lastAgentEndedAt !== undefined || copy.kept !== undefined) this.writeActive(copy);
      } else if (copy.lastAgentEndedAt === undefined) {
        const hold = unresolved(copy);
        const ended = hold === undefined && copy.used === true;
        const kept = hold ?? (ended ? WAITING_FOR_GRACE : "No agent start has been confirmed.");
        if (copy.kept !== kept || ended) this.options.store.write({ ...copy, kept, lastAgentEndedAt: ended ? now : undefined });
      }
    }
  }

  private async eligible(copy: LaneCopy, path: string, cleanup: Cleanup, git: CopyGit, signal: AbortSignal) {
    if (!await exists(path)) return this.noteKept(copy, "Its folder is away.");
    if (!isSameDirectory(await realpath(path), path) || this.options.spawnRoot === undefined
      || !isInsideRoot(join(await realpath(this.options.spawnRoot), COPIES_FOLDER), path)) {
      return this.noteKept(copy, "Its folder is not where it was made.");
    }
    if (await this.markedId(path, git) !== copy.id) return this.noteKept(copy, "Its Cairn copy marker is missing or changed.");
    const [tip, branch] = (await git(path, ["rev-parse", "HEAD", "--abbrev-ref", "HEAD"])).trim().split(/\r?\n/u);
    if (branch !== copy.branch || tip === undefined || tip !== await this.branchCommit(copy, git)) return this.noteKept(copy, OTHER_BRANCH);
    const reason = await cleanup.inUse(copy, path, signal);
    if (reason !== undefined) return this.noteKept(copy, reason);
    const loss = await whatWouldBeLost(git, path, { commit: copy.commit, branch: copy.branch, halfMade: false, used: true,
      limits: { read: run => run(), walk: run => run(signal) } });
    if (loss.why !== undefined) return this.noteKept(copy, loss.why);
    return { loss, tip };
  }

  public claimSweep(now: number): boolean {
    return this.options.store.claimSweep(now, LANE_COPY_SWEEP_INTERVAL_MS);
  }

  public async sweepAfterMerge(cleanup: Cleanup, now: number, signal: AbortSignal): Promise<void> {
    const { store, report } = this.options;
    const attempt = async (copy: LaneCopy, run: (git: CopyGit, check: AbortSignal) => Promise<void>) => {
      signal.throwIfAborted();
      try {
        await this.queued(`attempt ${copy.attemptId}`, () => {
          const check = AbortSignal.any([signal, AbortSignal.timeout(COPY_CHECK_MS)]);
          const git = this.limited(check);
          return this.inTurn(copy.mainCheckout, () => run(git, check), git);
        });
      } catch (error) {
        const reason = keptError(error);
        this.writeCleanupKept(copy, reason);
        if (store.read(copy.attemptId)?.removal !== undefined) cleanup.log(`Kept ${copy.repository} ${copy.branch}: ${reason}`);
        report?.(`Could not clean up lane copy ${copy.root}`, error);
      }
    };
    const ready = store.list().filter(copy => copy.phase === "ready");
    for (const copy of ready.filter(copy => copy.removal !== undefined)) {
      await attempt(copy, (_git, check) => this.resumeRemoval(copy, cleanup, this.limited(signal), check));
    }
    const candidates = ready.filter(copy => copy.removal === undefined && copy.lastAgentEndedAt !== undefined
      && now - copy.lastAgentEndedAt >= LANE_COPY_SWEEP_INTERVAL_MS);
    for (const copy of candidates) {
      if (copy.kept === WAITING_FOR_GRACE) this.writeCleanupKept(copy, "Waiting for the merge check.");
    }
    for (const group of Map.groupBy(candidates, copy => copy.repository.toLowerCase()).values()) {
      signal.throwIfAborted();
      const answers = await this.readSweepMerges(group, signal);
      for (const [copy, pulls] of answers) {
        signal.throwIfAborted();
        if (pulls.length === 0) this.writeCleanupKept(copy, "No merged pull request was found for its branch.");
        else await attempt(copy, (git, check) => this.removeMerged(copy, pulls, cleanup, git, check, signal));
      }
    }
  }

  private async readSweepMerges(group: readonly LaneCopy[], signal: AbortSignal): Promise<ReadonlyMap<LaneCopy, readonly MergedPullRequest[]>> {
    const { merges, report } = this.options;
    const repository = group[0]!.repository;
    const answers = new Map<LaneCopy, readonly MergedPullRequest[]>();
    try {
      for (let start = 0; start < group.length; start += BRANCHES_PER_QUESTION) {
        const batch = group.slice(start, start + BRANCHES_PER_QUESTION);
        const ends = AbortSignal.any([signal, AbortSignal.timeout(MERGE_QUESTION_MILLISECONDS)]);
        const answer = await within(ends, () => merges.pulls(repository, batch.map(copy => copy.branch), ends));
        if (answer.kind !== "read") throw new Error("Host returned unread merge evidence.");
        for (const copy of batch) {
          if (answer.truncatedBranches.includes(copy.branch)) this.writeCleanupKept(copy, "The merge lookup was incomplete.");
          else answers.set(copy, answer.pulls.filter(pull => pull.branch === copy.branch));
        }
      }
    } catch (error) {
      signal.throwIfAborted();
      for (const copy of group) this.writeCleanupKept(copy, "The repository's merges could not be read.");
      report?.(`Lane copy merges could not be read for ${repository}`, error);
      return new Map();
    }
    return answers;
  }

  private async removeMerged(copy: LaneCopy, pulls: readonly MergedPullRequest[], cleanup: Cleanup, git: CopyGit, signal: AbortSignal, sweep: AbortSignal): Promise<void> {
    const current = this.options.store.read(copy.attemptId);
    if (current?.phase !== "ready" || current.removal !== undefined || current.lastAgentEndedAt !== copy.lastAgentEndedAt) return;
    const prove = async (path: string) => {
      const found = await this.eligible(copy, path, cleanup, git, signal);
      if (found === undefined) return undefined;
      const proof = await mergedPullHolding(git, this.options.git, copy, pulls, [...found.loss.needed, ...found.loss.unsaved],
        this.options.merges.fetchPull, signal, this.options.report);
      return proof === undefined ? this.noteKept(copy, "The merge does not prove that its work is saved.") : { tip: found.tip, pull: proof.pull.number };
    };
    const proof = await prove(copy.root);
    if (proof === undefined) return;
    const identity = await folderIdentity(copy.root);
    const hold = await cleanup.inUse(copy, copy.root, signal);
    if (hold !== undefined) {
      this.writeCleanupKept(copy, hold);
      return;
    }
    signal.throwIfAborted();
    const aside = this.asidePath(copy);
    if (await exists(aside)) return this.noteKept(copy, "The folder reserved for moving the copy is occupied.");
    const removal: LaneCopyRemoval = { ...proof, identity, aside, step: "moving" };
    const moving = { ...copy, kept: undefined, removal };
    this.options.store.write(moving);
    try {
      await cleanup.move(copy.root, aside);
    } catch (error) {
      if (!await exists(copy.root) || await folderIdentity(copy.root) !== identity || await exists(aside)) throw error;
      this.options.store.write({ ...copy, kept: "Its folder could not be moved. A program may have it open." });
      if (!this.options.windows) this.options.report?.(`Could not move lane copy ${copy.root}`, error);
      return;
    }
    try {
      const again = await folderIdentity(aside) === identity ? await prove(aside) : undefined;
      const reason = await cleanup.inUse(copy, aside, signal) ?? await cleanup.inUse(copy, copy.root, signal);
      signal.throwIfAborted();
      if (again?.tip !== proof.tip || again.pull !== proof.pull || reason !== undefined) {
        await this.restoreMoved(moving, cleanup, reason ?? this.options.store.read(copy.attemptId)?.kept ?? "The second check could not prove the copy safe.");
        return;
      }
    } catch (error) {
      this.options.report?.(`The moved lane copy could not be checked: ${aside}`, error);
      await this.restoreMoved(moving, cleanup, keptError(error));
      return;
    }
    syncDirectory(dirname(aside), process.platform);
    const approved = { ...moving, removal: { ...removal, step: "deleting" as const } };
    this.options.store.write(approved);
    await this.resumeRemoval(approved, cleanup, this.limited(sweep), sweep);
  }

  private asidePath(copy: LaneCopy): string {
    return join(dirname(copy.root), `.cairn-removing-${copy.id}`);
  }

  private async restoreMoved(copy: LaneCopy, cleanup: Cleanup, reason: string): Promise<void> {
    const { removal, ...restored } = copy;
    if (removal === undefined) return;
    const { aside } = removal;
    const suffix = ` Could not put it back. Its copy is at ${aside}.`;
    const original = reason.endsWith(suffix) ? reason.slice(0, -suffix.length) : reason;
    if (await exists(aside)) {
      try {
        if (await folderIdentity(aside) !== removal.identity) throw new Error("The moved folder's identity changed.");
        await cleanup.move(aside, copy.root);
        syncDirectory(dirname(aside), process.platform);
      } catch (error) {
        const kept = `${original}${suffix}`;
        this.writeCleanupKept(copy, kept);
        cleanup.log(`Kept ${copy.repository} ${copy.branch}: ${kept}`);
        this.options.report?.(`Could not restore moved lane copy ${aside}`, error);
        return;
      }
    } else if (!await exists(copy.root) || await folderIdentity(copy.root) !== removal.identity) {
      return this.noteKept(copy, "The folder to restore could not be found.");
    }
    this.options.store.write({ ...restored, kept: original });
    cleanup.log(`Kept ${copy.repository} ${copy.branch}: ${original}`);
  }

  private async resumeRemoval(copy: LaneCopy, cleanup: Cleanup, git: CopyGit, signal: AbortSignal): Promise<void> {
    const { store } = this.options;
    const removal = copy.removal;
    if (removal === undefined) return;
    if (!/^[a-f0-9]{32}$/u.test(copy.id) || removal.aside !== this.asidePath(copy)) {
      return this.noteKept(copy, "The saved removal path could not be verified.");
    }
    if (removal.step === "moving") {
      await this.restoreMoved(copy, cleanup, copy.kept ?? "The connector stopped before it could approve deletion.");
      return;
    }
    const save = (step: LaneCopyRemoval["step"]) => store.write({ ...copy, kept: undefined, removal: { ...removal, step } });
    if (removal.step === "deleting") {
      const reason = await this.deleteAside(copy, removal, cleanup, signal);
      if (reason !== undefined) return this.noteKept(copy, reason);
      save("unregistering");
    }
    if (removal.step !== "branch") {
      const reason = await this.unregister(copy, git);
      if (reason !== undefined) return this.noteKept(copy, reason);
      save("branch");
    }
    const removedBranch = await this.deleteBranch(copy, git, removal.tip, false);
    store.write({ ...copy, removal: undefined, kept: undefined, phase: "removed", removedAfterMerge: true,
      ...(removedBranch ? {} : { kept: "Its branch changed or is in another worktree." }) });
    cleanup.log(`Removed ${copy.repository} ${copy.branch} ${removal.tip} (pull request #${removal.pull})${removedBranch ? "" : "; branch kept"}`);
  }

  private async deleteAside(copy: LaneCopy, removal: LaneCopyRemoval, cleanup: Cleanup, signal: AbortSignal): Promise<string | undefined> {
    if (!await exists(removal.aside)) return undefined;
    if (await folderIdentity(removal.aside) !== removal.identity || !isSameDirectory(await realpath(removal.aside), removal.aside)) {
      return "The moved folder's identity changed.";
    }
    const hold = await cleanup.inUse(copy, removal.aside, signal);
    if (hold !== undefined) return hold;
    signal.throwIfAborted();
    await rm(removal.aside, { recursive: true }).catch((error: unknown) => {
      throw new Error("The moved folder could not be deleted.", { cause: error });
    });
    syncDirectory(dirname(removal.aside), process.platform);
    return undefined;
  }

  private async unregister(copy: LaneCopy, git: CopyGit): Promise<string | undefined> {
    if (await exists(copy.root)) return "The original folder is occupied.";
    if (await listedByGit(copy, git)) {
      if (await exists(copy.root)) return "The original folder is occupied.";
      await git(copy.mainCheckout, ["worktree", "remove", copy.root]);
    }
    return undefined;
  }

  /** Every copy this machine still has, and why each is there. Removes nothing; a merged head Git lacks is fetched. */
  public async list(panes: readonly PaneFolder[] | undefined, signal: AbortSignal, limits: ListLimits = {}): Promise<readonly LaneCopyListed[]> {
    return await describeCopies(this.options.store.list(), this.limited(signal), { ...limits, panes, signal, windows: this.options.windows, merges: this.options.merges });
  }

  private noteKept(copy: LaneCopy, reason: string): undefined {
    this.writeCleanupKept(copy, reason);
    return undefined;
  }

  private writeCleanupKept(record: LaneCopy, kept: string): void {
    const { store } = this.options;
    const current = store.read(record.attemptId);
    if (current?.phase === "ready") store.write({ ...current, kept });
  }

  private writeKept(record: LaneCopy, kept: string): void {
    const { store } = this.options;
    store.write({ ...(store.read(record.attemptId) ?? record), kept });
  }

  private keep(record: LaneCopy, kept: string): RemoveCopyResult {
    this.writeKept(record, kept);
    return { removed: false, kept, root: record.root };
  }

  /**
   * A folder that isn't there may sit on a volume that isn't mounted, so the history Git still holds
   * for it in the main repository decides.
   */
  private async keptWhileAway(record: LaneCopy, git: CopyGit): Promise<string | undefined> {
    const common = (await git(record.mainCheckout, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
    try {
      const entries = await readdir(join(common, "worktrees")).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      for (const name of entries) {
        const gitDirectory = join(common, "worktrees", name);
        const pointer = await readFile(join(gitDirectory, "gitdir"), "utf8");
        if (!isSameDirectory(dirname(resolve(gitDirectory, pointer.trim())), record.root)) continue;
        return await keptForHistory(gitDirectory, record.commit, false) === undefined ? undefined : AWAY;
      }
    } catch (error) {
      this.writeKept(record, AWAY);
      throw new LaneCopyRefusal(AWAY, { cause: error });
    }
    return undefined;
  }

  /** How the folder goes, or why it stays. */
  private async folderRemoval(record: LaneCopy, git: CopyGit): Promise<string | (() => Promise<unknown>)> {
    const halfMade = record.phase === "adding";
    if (!await exists(record.root)) {
      const away = halfMade ? undefined : await this.keptWhileAway(record, git);
      return away ?? (() => Promise.resolve());
    }
    const copies = join(await realpath(this.options.spawnRoot!), COPIES_FOLDER);
    const real = await realpath(record.root);
    if (!isSameDirectory(real, record.root) || !isInsideRoot(copies, real)) return "Its folder is not where it was made.";
    if (!await exists(join(real, ".git"))) {
      // Git here would answer for a repository above it, so only an empty folder goes.
      const empty = halfMade ? await holdsNoFile(real) : await onlyEmptied(record, git);
      if (!empty) return "Its folder is no longer a checkout.";
      return () => removeEmptyFolders(real);
    }
    // A cut-off add can end before the marker is written.
    if (!halfMade && await this.markedId(real, git) !== record.id) return "Its folder holds another checkout.";
    const lost = await whatWouldBeLost(git, real, { commit: record.commit, branch: record.branch, halfMade, used: false });
    if (lost.why !== undefined) return lost.why;
    const force = halfMade ? ["--force", "--force"] : [];
    return () => git(record.mainCheckout, ["worktree", "remove", ...force, real]);
  }

  private async discard(record: LaneCopy, inUse: InUse, git: CopyGit): Promise<RemoveCopyResult> {
    const { store } = this.options;
    try {
      const takeFolder = await this.folderRemoval(record, git);
      if (typeof takeFolder === "string") return this.keep(record, takeFolder);
      // Asked last: everything above takes time, in which an agent can arrive or the host can give up.
      const reason = await inUse(record.root);
      if (reason !== undefined) return this.keep(record, reason);
      const failure = await takeFolder().then(() => undefined, (error: unknown) => ({ error }));
      if (failure !== undefined) {
        // Windows keeps a folder that a program has open, after Git has taken everything in it.
        const emptied = await onlyEmptied(record, git).catch((error: unknown) => {
          throw new AggregateError([failure.error, error]);
        });
        if (!emptied) throw failure.error;
        this.options.report?.(`A lane copy's empty folder could not be taken away: ${record.root}`, failure.error);
        this.writeKept(record, "Its empty folder could not be taken away.");
        return { removed: false, kept: EMPTIED_HELD, root: record.root };
      }
      await this.deleteBranch(record, git);
    } catch (error) {
      if (error instanceof LaneCopyRefusal) throw error;
      this.writeKept(record, "Git could not take it away.");
      throw new LaneCopyRefusal("Could not take the copy away.", { cause: error });
    }
    store.write({ ...record, phase: "removed" });
    return { removed: true };
  }

  /**
   * Deletes the branch only while it still points at the starting commit and no other folder holds it.
   * Git's prune would also drop the person's own worktrees whose folder is away, so only ours is named.
   */
  private async deleteBranch(record: LaneCopy, git: CopyGit, expected = record.commit, failedStart = true): Promise<boolean> {
    const ref = `refs/heads/${record.branch}`;
    const listed = await git(record.mainCheckout, ["worktree", "list", "--porcelain", "-z"]);
    for (const entry of listed.split("\0\0")) {
      const [first = "", ...fields] = entry.split("\0");
      if (!fields.includes(`branch ${ref}`)) continue;
      const folder = first.slice("worktree ".length);
      if (!failedStart || !isSameDirectory(folder, record.root) || await exists(record.root)) return false;
      await git(record.mainCheckout, ["worktree", "remove", "--force", "--force", folder]);
    }
    const tip = await this.branchCommit(record, git);
    if (tip !== "" && tip !== expected) return false;
    if (tip === expected) {
      try { await git(record.mainCheckout, ["update-ref", "-d", ref, expected]); }
      catch (error) {
        if (await this.branchCommit(record, git) !== expected) return false;
        throw error;
      }
    }
    if (!failedStart && await this.branchCommit(record, git) === "") {
      const section = `branch.${record.branch}`;
      const keys = await git(record.mainCheckout, ["config", "--local", "--null", "--name-only", "--list"]);
      if (keys.split("\0").some(key => key.startsWith(`${section}.`))) {
        await git(record.mainCheckout, ["config", "--local", "--remove-section", section]);
      }
    }
    return true;
  }
}
