import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdtemp, open, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { resolveReviewExecutable } from "./review-launcher.ts";
import { runReviewPreparation, type SeatProcessGate, type ReviewPreparation } from "./seat-cli-process.ts";
import { snapshotGitEnvironment } from "./seat-snapshot.ts";
import { trustedSeatPath } from "./seat-tools.ts";

const metadataLimit = 32 * 1024;
const statusLimit = 8 * 1024 * 1024;
const indexLimit = 32 * 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export const fullEvidenceRevision = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
export type EvidenceGit = (args: string[], limit: number, input?: string) => Promise<Buffer>;

export interface EvidenceCheckout {
  readonly git: EvidenceGit;
  readonly signal: AbortSignal;
  verify(): Promise<void>;
}

export interface EvidenceCheckoutContext extends EvidenceCheckout {
  readonly root: string;
  readonly scratch: string;
  retainScratch(reason: string): void;
}

interface CheckoutPaths {
  readonly root: string;
  readonly gitDir: string;
  readonly commonDir: string;
  readonly index: string;
  readonly objects: string;
}

function indexStamp(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

async function indexStat(path: string) {
  return lstat(path, { bigint: true });
}

async function copyIndex(source: string, target: string): Promise<string> {
  const original = await indexStat(source);
  if (!original.isFile() || original.size > indexLimit) throw new Error("Review checkout index is unavailable or oversized");
  const handle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stamp = indexStamp(original);
    if (indexStamp(await handle.stat({ bigint: true })) !== stamp) throw new Error("Review checkout index changed");
    const bytes = Buffer.alloc(Number(original.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) throw new Error("Review checkout index changed");
      offset += bytesRead;
    }
    if (indexStamp(await handle.stat({ bigint: true })) !== stamp) throw new Error("Review checkout index changed");
    await writeFile(target, bytes, { mode: 0o600 });
    // A newer index timestamp can make Git trust worktree stats it would otherwise recheck.
    const timestamp = Number(original.mtimeNs / 1_000_000n) / 1_000;
    await utimes(target, timestamp, timestamp);
    return stamp;
  } finally {
    await handle.close();
  }
}

export function verifyEvidenceIndex(bytes: Buffer): void {
  const entries = decoder.decode(bytes).split("\0");
  if (entries.pop() !== "") throw new Error("Review checkout index listing is incomplete");
  for (const entry of entries) {
    if (!/^H (?:100644|100755|120000) [a-f0-9]{40}(?:[a-f0-9]{24})? 0\t.+$/su.test(entry)) {
      throw new Error("Review checkout contains an unsupported index entry");
    }
  }
}

async function checkoutPaths(run: EvidenceGit, root: string, revision: string): Promise<CheckoutPaths> {
  const lines = decoder.decode(await run(["rev-parse", "--path-format=absolute", "--show-toplevel",
    "--absolute-git-dir", "--git-common-dir", "--git-path", "index", "--show-object-format", "HEAD"], metadataLimit)).split(/\r?\n/u);
  const [top, gitDir, commonDir, index, format, head, end] = lines;
  if (lines.length !== 7 || end !== "" || !top || !gitDir || !commonDir || !index ||
      ![top, gitDir, commonDir, index].every(isAbsolute) || await realpath(top) !== root) {
    throw new Error("Expected the review checkout root and Git metadata");
  }
  if (head !== revision || format !== (revision.length === 64 ? "sha256" : "sha1")) {
    throw new Error("Repository revision does not match the recorded revision");
  }
  const canonicalGitDir = await realpath(gitDir);
  const canonicalCommon = await realpath(commonDir);
  const expectedIndex = join(canonicalGitDir, "index");
  if (await realpath(index) !== expectedIndex || !(await indexStat(index)).isFile()) {
    throw new Error("Review checkout index path is unavailable");
  }
  const objects = await realpath(join(canonicalCommon, "objects"));
  const alternates = await lstat(join(objects, "info", "alternates")).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (alternates) throw new Error("Review checkout uses object alternates");
  return { root, gitDir: canonicalGitDir, commonDir: canonicalCommon, index: expectedIndex, objects };
}

function assertSameCheckout(before: CheckoutPaths, after: CheckoutPaths): void {
  if (before.root !== after.root || before.gitDir !== after.gitDir || before.commonDir !== after.commonDir ||
      before.index !== after.index || before.objects !== after.objects) throw new Error("Review checkout metadata changed");
}

export async function withEvidenceCheckout<Result>(
  repoRoot: string, revision: string, cancellation: AbortSignal, gate: SeatProcessGate,
  unverifiedDrain: (retainedScratch?: string) => void,
  use: (checkout: EvidenceCheckoutContext) => Promise<Result>,
  supervise?: (options: ReviewPreparation, signal: AbortSignal) => Promise<Buffer>,
  makeScratch?: (prefix: string) => string,
): Promise<Result> {
  const drain = new AbortController();
  const signal = AbortSignal.any(supervise ? [cancellation, drain.signal]
    : [cancellation, drain.signal, AbortSignal.timeout(60_000)]);
  signal.throwIfAborted();
  const root = await realpath(repoRoot);
  const paths = trustedSeatPath(root, process.env.PATH);
  const command = resolveReviewExecutable(root, paths, "git");
  if (!command) throw new Error("Git is unavailable");
  const env = snapshotGitEnvironment({ ...process.env, PATH: paths.join(delimiter) });
  const lifecycle: { scratch?: string } = {};
  const retainScratch = (reason: string) => {
    drain.abort(new Error(lifecycle.scratch ? `${reason}, evidence scratch retained` : reason));
    unverifiedDrain(lifecycle.scratch);
  };
  const markUnverified = () => retainScratch("Git process exit unverified");
  const launch = (cwd: string, environment: NodeJS.ProcessEnv, args: string[], limit: number, input?: string) =>
    run({ command, args: ["--no-pager", ...args], cwd, env: environment, limit,
      rejectStderr: true, unverifiedDrain: markUnverified, ...(input === undefined ? {} : { input }) }, signal);
  const run = supervise ?? ((options: ReviewPreparation, signal: AbortSignal) => runReviewPreparation(options, signal, gate));
  const live: EvidenceGit = (args, limit) => launch(root, env, args, limit);
  const source = await checkoutPaths(live, root, revision);
  const scratch = makeScratch ? makeScratch("cairn-judge-evidence-") : await mkdtemp(join(tmpdir(), "cairn-judge-evidence-"));
  lifecycle.scratch = scratch;
  let result: Result;
  try {
    const isolated = join(scratch, "objects.git");
    const privateIndex = join(scratch, "index");
    await launch(scratch, env, ["init", "--bare", "--template=", "--initial-branch=judge-evidence",
      `--object-format=${revision.length === 64 ? "sha256" : "sha1"}`, isolated], metadataLimit);
    const settings = ["--git-dir", isolated, "--literal-pathspecs", "-c", "core.commitGraph=false",
      "-c", "core.ignorecase=false", "-c", "core.precomposeunicode=false",
      "-c", `core.filemode=${process.platform !== "win32"}`, "-c", "core.symlinks=true",
      "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "-c", "core.splitIndex=false",
      "-c", `core.attributesFile=${devNull}`, "-c", `core.excludesFile=${devNull}`];
    const objectEnv = { ...env, GIT_OBJECT_DIRECTORY: source.objects };
    const git: EvidenceGit = (args, limit, input) => launch(scratch, objectEnv, [...settings, ...args], limit, input);
    if (decoder.decode(await git(["cat-file", "-t", revision], 128)) !== "commit\n") {
      throw new Error("Recorded evidence revision is not a commit");
    }
    await git(["update-ref", "HEAD", revision], metadataLimit);
    result = await use({ root, scratch, git, signal, retainScratch, async verify() {
      assertSameCheckout(source, await checkoutPaths(live, root, revision));
      // Split-index lookups can freshen shared indexes even with optional locks disabled.
      const stamp = await copyIndex(source.index, privateIndex);
      const indexGit: EvidenceGit = (args, limit) => launch(scratch, { ...objectEnv, GIT_INDEX_FILE: privateIndex },
        [...settings, "--work-tree", root, "-c", "core.bare=false", ...args], limit);
      verifyEvidenceIndex(await indexGit(["ls-files", "--stage", "--sparse", "-v", "-z"], statusLimit));
      const staged = await indexGit(["diff-index", "--cached", "--name-only", "-z", "--no-renames",
        "--ignore-submodules=none", revision, "--"], statusLimit);
      const status = await indexGit(["status", "--porcelain=v1", "-z", "--untracked-files=all",
        "--no-renames", "--ignore-submodules=all"], statusLimit);
      assertSameCheckout(source, await checkoutPaths(live, root, revision));
      if (indexStamp(await indexStat(source.index)) !== stamp) throw new Error("Review checkout index changed");
      if (staged.length || status.length) throw new Error("Repository worktree is dirty; evidence requires a clean revision");
    } });
  } finally {
    if (!makeScratch && !drain.signal.aborted) await rm(scratch, { recursive: true, force: true });
  }
  drain.signal.throwIfAborted();
  signal.throwIfAborted();
  return result;
}
