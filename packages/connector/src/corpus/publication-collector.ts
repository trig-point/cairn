/*
 * One stateless reading of the canonical authoring checkout against the corpus remote (CAI-2069).
 * Nothing persists between collections: the pending set and its age are read fresh from git each
 * time, and each age is an estimate from commit and file times, labelled with its source.
 */
import { execFile } from "node:child_process";
import { lstat as fsLstat, readFile as fsReadFile, realpath as fsRealpath, stat as fsStat, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import type {
  CorpusCommitCheck,
  CorpusCommitGraphLabel,
  CorpusPublicationFailureReason,
  CorpusPublicationResult,
  CorpusSyncJob,
} from "@cairn/contract";
import { corpusConfigPath, parseCorpusConfig, shortHostname } from "@cairn/corpus-core/corpus-write-guard";
import { KNOWLEDGE_DIRECTORY } from "@cairn/corpus-core/knowledge-path";
import { validateCorpusAuthFile, corpusSshCommand, type CorpusSshIdentity } from "@cairn/corpus-core/publication";
import { inspectNativeFile } from "@cairn/host-service";

import { corpusSyncReadRefusalReason } from "./publication-job.ts";

const PUBLICATION_COLLECTION_TIMEOUT_MILLISECONDS = 45_000;
const PUBLICATION_GIT_CALL_TIMEOUT_MILLISECONDS = 20_000;
const DOCUMENT_PATHSPEC = [".", ":(exclude)_inbox", `:(top,icase,exclude)${KNOWLEDGE_DIRECTORY}`];
const REMOTE_BRANCH = "main";

type GitOutcome =
  | Readonly<{ ok: true; stdout: Buffer }>
  | Readonly<{ ok: false; detail: string }>;

/** Runs one git command in `cwd`; must stop when `signal` aborts. */
export type GitRunner = (cwd: string, args: readonly string[], signal: AbortSignal) => Promise<GitOutcome>;

export type CollectorTimers = Readonly<{
  setTimeout(callback: () => void, delayMilliseconds: number): unknown;
  clearTimeout(handle: unknown): void;
}>;

type FileTimes = Readonly<{
  lstat(path: string): Promise<{ mtimeMs: number }>;
  stat(path: string): Promise<{ mtimeMs: number }>;
}>;

export type CollectorDependencies = Readonly<{
  git: GitRunner;
  readCorpusConfig(): Promise<string>;
  hostname(): string;
  realpath(path: string): Promise<string>;
  fileTimes: FileTimes;
  wallNowMilliseconds(): number;
  monotonicNowMilliseconds(): number;
  timers: CollectorTimers;
}>;

type CollectionIdentity = Readonly<{
  host: string;
  workTreeRoot: string | null;
  remoteUrl: string | null;
}>;

export type Collection = Readonly<{
  result: CorpusPublicationResult;
  identity: CollectionIdentity;
  /** Wall time, read only on this machine. */
  sampledAtMilliseconds: number;
  sampledAtMonotonicMilliseconds: number;
  committedPaths: readonly string[];
  uncommittedPaths: readonly string[];
}>;

// ignoreBOM keeps a leading EF BB BF: in a git name list it is part of the first filename.
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

class CollectionFailure extends Error {
  public readonly reason: CorpusPublicationFailureReason;

  public constructor(reason: CorpusPublicationFailureReason) {
    super(reason);
    this.name = "CollectionFailure";
    this.reason = reason;
  }
}

type CommitCheckFailure = Exclude<CorpusCommitCheck, CorpusCommitGraphLabel>;
const COMMIT_CHECK_FAILURES: ReadonlySet<string> = new Set<CommitCheckFailure>([
  "remote-unreachable",
  "remote-timeout",
  "remote-main-missing",
  "remote-tip-not-local",
  "history-failed",
]);

function isCommitCheckFailure(reason: CorpusPublicationFailureReason): reason is CommitCheckFailure {
  return COMMIT_CHECK_FAILURES.has(reason);
}

type CallFailureNames = Readonly<{ failed: CorpusPublicationFailureReason; timeout: CorpusPublicationFailureReason }>;

type CommitHalf =
  | Readonly<{
    ok: true;
    commitCheck: CorpusCommitGraphLabel;
    unpublishedCommits: number;
    remoteOnlyCommits: number;
    committedPaths: readonly string[];
    oldestCommitMilliseconds: number | null;
  }>
  | Readonly<{ ok: false; reason: CommitCheckFailure }>;

export async function collectPublication(dependencies: CollectorDependencies): Promise<Collection> {
  const collectionAbort = new AbortController();
  const startedAt = { wall: dependencies.wallNowMilliseconds(), monotonic: dependencies.monotonicNowMilliseconds() };
  const identity: { host: string; workTreeRoot: string | null; remoteUrl: string | null } = {
    host: dependencies.hostname(),
    workTreeRoot: null,
    remoteUrl: null,
  };
  const sample = { wall: startedAt.wall, monotonic: startedAt.monotonic };
  let deadlineHandle: unknown;
  const deadline = new Promise<"deadline">((resolve) => {
    deadlineHandle = dependencies.timers.setTimeout(() => {
      collectionAbort.abort();
      resolve("deadline");
    }, PUBLICATION_COLLECTION_TIMEOUT_MILLISECONDS);
  });
  const reading = readCheckout(dependencies, collectionAbort.signal, identity, sample).then(
    (value) => ({ kind: "read", value }) as const,
    (error: unknown) => ({ kind: "error", error }) as const,
  );
  const outcome = await Promise.race([reading, deadline]);
  dependencies.timers.clearTimeout(deadlineHandle);
  const base = { identity: { ...identity }, sampledAtMilliseconds: sample.wall, sampledAtMonotonicMilliseconds: sample.monotonic };
  if (outcome === "deadline") {
    return { ...base, result: { kind: "failed", reason: "collection-timeout" }, committedPaths: [], uncommittedPaths: [] };
  }
  if (outcome.kind === "error") {
    if (!(outcome.error instanceof CollectionFailure)) throw outcome.error;
    return { ...base, result: { kind: "failed", reason: outcome.error.reason }, committedPaths: [], uncommittedPaths: [] };
  }
  return { ...base, ...outcome.value };
}

type Reading = Readonly<{
  result: CorpusPublicationResult;
  committedPaths: readonly string[];
  uncommittedPaths: readonly string[];
}>;

async function readCheckout(
  dependencies: CollectorDependencies,
  signal: AbortSignal,
  identity: { host: string; workTreeRoot: string | null; remoteUrl: string | null },
  sample: { wall: number; monotonic: number },
): Promise<Reading> {
  let rawConfig: string;
  try {
    rawConfig = await dependencies.readCorpusConfig();
  } catch (error: unknown) {
    throw new CollectionFailure(isMissing(error) ? "corpus-config-missing" : "corpus-config-invalid");
  }
  const config = parseCorpusConfig(rawConfig);
  if (config === null) throw new CollectionFailure("corpus-config-invalid");
  if (identity.host !== config.canonical.host) throw new CollectionFailure("not-canonical-host");

  let root: string;
  try {
    root = await dependencies.realpath(config.canonical.authoringRoot);
  } catch {
    throw new CollectionFailure("authoring-root-missing");
  }
  const preconditionCall = { failed: "authoring-root-not-git", timeout: "collection-timeout" } as const;
  const topLevel = await runGit(dependencies, root, ["rev-parse", "--show-toplevel"], signal, preconditionCall)
    .catch(() => undefined);
  const realTopLevel = topLevel === undefined ? undefined : await dependencies.realpath(topLevel.toString("utf8").trim()).catch(() => undefined);
  if (realTopLevel !== root) throw new CollectionFailure("authoring-root-not-git");
  identity.workTreeRoot = root;
  await runGit(dependencies, root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], signal, { failed: "head-unborn", timeout: "collection-timeout" });
  const branch = await runGit(dependencies, root, ["symbolic-ref", "--quiet", "--short", "HEAD"], signal, { failed: "unexpected-branch", timeout: "collection-timeout" });
  if (branch.toString("utf8").trim() !== REMOTE_BRANCH) throw new CollectionFailure("unexpected-branch");
  const originUrl = (await runGit(dependencies, root, ["remote", "get-url", "origin"], signal, { failed: "checkout-remote-mismatch", timeout: "collection-timeout" }))
    .toString("utf8")
    .trim();
  identity.remoteUrl = originUrl;
  if (originUrl !== config.remoteUrl) throw new CollectionFailure("checkout-remote-mismatch");

  sample.wall = dependencies.wallNowMilliseconds();
  sample.monotonic = dependencies.monotonicNowMilliseconds();
  const uncommitted = await readUncommitted(dependencies, root, signal);
  const commits = await readCommitHalf(dependencies, root, signal);
  return assemble(sample.wall, uncommitted, commits);
}

async function readUncommitted(
  dependencies: CollectorDependencies,
  root: string,
  signal: AbortSignal,
): Promise<{ paths: readonly string[]; oldestMilliseconds: number | null }> {
  const output = await runGit(
    dependencies,
    root,
    ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...DOCUMENT_PATHSPEC],
    signal,
    { failed: "status-failed", timeout: "status-timeout" },
  );
  const entries = parseStatusEntries(output);
  let oldestMilliseconds: number | null = null;
  for (const entry of entries) {
    const modified = await pendingPathTime(dependencies.fileTimes, root, entry);
    oldestMilliseconds = oldestMilliseconds === null ? modified : Math.min(oldestMilliseconds, modified);
  }
  return { paths: entries.map((entry) => entry.path), oldestMilliseconds };
}

type StatusEntry = Readonly<{ path: string; deleted: boolean }>;

/** `XY path\0`, and for a rename or copy `XY new\0old\0`: the new path is counted once. */
// A lossy decode merges byte-distinct paths and names files that do not exist, so it fails by name.
function decodePathList(output: Buffer, failure: CorpusPublicationFailureReason): string[] {
  try {
    return STRICT_UTF8.decode(output).split("\0");
  } catch {
    throw new CollectionFailure(failure);
  }
}

export function parseStatusEntries(output: Buffer): StatusEntry[] {
  const fields = decodePathList(output, "status-failed");
  const entries: StatusEntry[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    if (field === undefined || field.length < 4) continue;
    const status = field.slice(0, 2);
    const path = field.slice(3);
    if (status.includes("R") || status.includes("C")) index += 1;
    entries.push({ path, deleted: status.includes("D") });
  }
  return entries;
}

// A deletion has no time of its own; its nearest existing parent directory's time stands in for it.
async function pendingPathTime(fileTimes: FileTimes, root: string, entry: StatusEntry): Promise<number> {
  if (!entry.deleted) {
    try {
      return (await fileTimes.lstat(join(root, entry.path))).mtimeMs;
    } catch (error: unknown) {
      if (!isMissing(error)) throw new CollectionFailure("stat-failed");
    }
  }
  let directory = dirname(join(root, entry.path));
  for (;;) {
    try {
      return (await fileTimes.stat(directory)).mtimeMs;
    } catch (error: unknown) {
      if (!isMissing(error) || directory === root) throw new CollectionFailure("stat-failed");
      directory = dirname(directory);
    }
  }
}

async function readCommitHalf(dependencies: CollectorDependencies, root: string, signal: AbortSignal): Promise<CommitHalf> {
  try {
    const listing = await runGit(
      dependencies,
      root,
      ["ls-remote", "origin", `refs/heads/${REMOTE_BRANCH}`],
      signal,
      { failed: "remote-unreachable", timeout: "remote-timeout" },
    );
    const tip = listing.toString("utf8").split("\n").map((line) => line.split("\t")).find((parts) => parts[1] === `refs/heads/${REMOTE_BRANCH}`)?.[0];
    if (tip === undefined || !/^[0-9a-f]{40,64}$/u.test(tip)) return { ok: false, reason: "remote-main-missing" };
    await runGit(dependencies, root, ["cat-file", "-e", `${tip}^{commit}`], signal, { failed: "remote-tip-not-local", timeout: "remote-timeout" });
    const history = { failed: "history-failed", timeout: "history-failed" } as const;
    const unpublishedCommits = countOf(await runGit(dependencies, root, ["rev-list", "--count", `${tip}..HEAD`], signal, history));
    const remoteOnlyCommits = countOf(await runGit(dependencies, root, ["rev-list", "--count", `HEAD..${tip}`], signal, history));
    const commitCheck = graphLabel(unpublishedCommits, remoteOnlyCommits);
    if (unpublishedCommits === 0) {
      return { ok: true, commitCheck, unpublishedCommits, remoteOnlyCommits, committedPaths: [], oldestCommitMilliseconds: null };
    }
    const bases = (await runGit(dependencies, root, ["merge-base", "--all", tip, "HEAD"], signal, history))
      .toString("utf8")
      .split("\n")
      .filter((line) => line.length > 0);
    if (bases.length === 0) throw new CollectionFailure("history-failed");
    // A three-dot diff from the one merge base; with several, the union over each, so none can hide content.
    const revisionSets = bases.length === 1 ? [[`${tip}...HEAD`]] : bases.map((base) => [base, "HEAD"]);
    const committed = new Set<string>();
    for (const revisions of revisionSets) {
      const args = ["diff", "--name-only", "-z", ...revisions, "--", ...DOCUMENT_PATHSPEC];
      for (const path of decodePathList(await runGit(dependencies, root, args, signal, history), "history-failed")) {
        if (path.length > 0) committed.add(path);
      }
    }
    let oldestCommitMilliseconds: number | null = null;
    if (committed.size > 0) {
      const times = (await runGit(dependencies, root, ["log", "--format=%ct", `${tip}..HEAD`], signal, history))
        .toString("utf8")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => Number.parseInt(line, 10) * 1_000);
      if (times.length === 0 || times.some((time) => !Number.isFinite(time))) throw new CollectionFailure("history-failed");
      oldestCommitMilliseconds = Math.min(...times);
    }
    return { ok: true, commitCheck, unpublishedCommits, remoteOnlyCommits, committedPaths: [...committed], oldestCommitMilliseconds };
  } catch (error: unknown) {
    if (error instanceof CollectionFailure && isCommitCheckFailure(error.reason)) return { ok: false, reason: error.reason };
    throw error;
  }
}

function countOf(output: Buffer): number {
  const count = Number.parseInt(output.toString("utf8").trim(), 10);
  if (!Number.isInteger(count) || count < 0) throw new CollectionFailure("history-failed");
  return count;
}

function graphLabel(unpublishedCommits: number, remoteOnlyCommits: number): CorpusCommitGraphLabel {
  if (unpublishedCommits === 0) return remoteOnlyCommits === 0 ? "equal" : "behind";
  return remoteOnlyCommits === 0 ? "ahead" : "diverged";
}

function assemble(
  sampledAt: number,
  uncommitted: { paths: readonly string[]; oldestMilliseconds: number | null },
  commits: CommitHalf,
): Reading {
  const committedPaths = commits.ok ? commits.committedPaths : [];
  if (!commits.ok && uncommitted.paths.length === 0) {
    return { result: { kind: "failed", reason: commits.reason }, committedPaths, uncommittedPaths: [] };
  }
  const pending = new Set([...committedPaths, ...uncommitted.paths]);
  if (commits.ok && pending.size === 0) {
    return {
      result: {
        kind: "clean",
        commitCheck: commits.commitCheck,
        unpublishedCommits: commits.unpublishedCommits,
        remoteOnlyCommits: commits.remoteOnlyCommits,
      },
      committedPaths,
      uncommittedPaths: [],
    };
  }
  let clockSkew = false;
  const ageFrom = (time: number | null): number | null => {
    if (time === null) return null;
    if (time > sampledAt) {
      clockSkew = true;
      return 0;
    }
    return Math.round(sampledAt - time);
  };
  const commitAge = committedPaths.length > 0 && commits.ok ? ageFrom(commits.oldestCommitMilliseconds) : null;
  const fileAge = uncommitted.paths.length > 0 ? ageFrom(uncommitted.oldestMilliseconds) : null;
  const commitLeads = commitAge !== null && (fileAge === null || commitAge >= fileAge);
  return {
    result: {
      kind: "lag",
      lagMilliseconds: (commitLeads ? commitAge : fileAge) ?? 0,
      basis: commitLeads ? "commit-time" : "file-time",
      clockSkew,
      pendingPaths: pending.size,
      uncommittedPaths: uncommitted.paths.length,
      committedPaths: commits.ok ? committedPaths.length : null,
      unpublishedCommits: commits.ok ? commits.unpublishedCommits : null,
      remoteOnlyCommits: commits.ok ? commits.remoteOnlyCommits : null,
      commitCheck: commits.ok ? commits.commitCheck : commits.reason,
    },
    committedPaths,
    uncommittedPaths: uncommitted.paths,
  };
}

async function runGit(
  dependencies: CollectorDependencies,
  cwd: string,
  args: readonly string[],
  collectionSignal: AbortSignal,
  names: CallFailureNames,
): Promise<Buffer> {
  if (collectionSignal.aborted) throw new CollectionFailure("collection-timeout");
  const callAbort = new AbortController();
  const forwardAbort = (): void => callAbort.abort();
  collectionSignal.addEventListener("abort", forwardAbort, { once: true });
  // Recorded before the abort, because an aborted call can settle first and must not read as a failure.
  let callTimedOut = false;
  let timerHandle: unknown;
  const timedOut = new Promise<"timeout">((resolve) => {
    timerHandle = dependencies.timers.setTimeout(() => {
      callTimedOut = true;
      resolve("timeout");
      callAbort.abort();
    }, PUBLICATION_GIT_CALL_TIMEOUT_MILLISECONDS);
  });
  try {
    const outcome = await Promise.race([dependencies.git(cwd, args, callAbort.signal), timedOut]);
    if (collectionSignal.aborted) throw new CollectionFailure("collection-timeout");
    if (callTimedOut) throw new CollectionFailure(names.timeout);
    if (outcome === "timeout") throw new CollectionFailure(names.timeout);
    if (!outcome.ok) throw new CollectionFailure(names.failed);
    return outcome.stdout;
  } finally {
    dependencies.timers.clearTimeout(timerHandle);
    collectionSignal.removeEventListener("abort", forwardAbort);
  }
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** The real git, bounded and non-interactive: no optional locks, no prompt, ssh in batch mode. */
export function systemGitRunner(environment: NodeJS.ProcessEnv = process.env, gitProgram = "git"): GitRunner {
  // SSH would otherwise append host keys that setup never recorded.
  const sshCommand = `${environment.GIT_SSH_COMMAND?.trim() || "ssh"} -o BatchMode=yes -o UpdateHostKeys=no`;
  const gitEnvironment = {
    ...environment,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: sshCommand,
  };
  return (cwd, args, signal) =>
    new Promise((resolve) => {
      execFile(
        gitProgram,
        [...args],
        { cwd, env: gitEnvironment, signal, killSignal: "SIGKILL", encoding: "buffer", maxBuffer: 64 * 1024 * 1024, windowsHide: true },
        (error, stdout, stderr) => {
          if (error === null) {
            resolve({ ok: true, stdout });
            return;
          }
          resolve({ ok: false, detail: `${error.message}: ${stderr.toString("utf8").trim()}` });
        },
      );
    });
}

type PublicationSyncJob = CorpusSshIdentity & Pick<CorpusSyncJob, "gitProgram" | "home" | "pathEnvironment" | "scratch"> & {
  identity: Pick<CorpusSyncJob["identity"], "root" | "remote">;
};

function systemErrorCode(error: unknown): string | undefined {
  if (error instanceof Error && "code" in error && typeof error.code === "string" && /^E[A-Z0-9_]+$/u.test(error.code)) {
    return error.code;
  }
  return undefined;
}

function publicationGitRunner(
  environment: NodeJS.ProcessEnv, readSyncJob: () => Promise<PublicationSyncJob>, platform: NodeJS.Platform,
  onDiagnostic?: (detail: string) => void,
): GitRunner {
  const localGit = systemGitRunner(environment);
  return async (cwd, args, signal) => {
    if (signal.aborted) return { ok: false, detail: "collection-aborted" };
    if (args[0] !== "ls-remote") return await localGit(cwd, args, signal);
    let scratch: string | undefined;
    try {
      // CAI-2785: services without a default SSH identity need the sync job's pinned identity.
      const job = await readSyncJob().catch((error: unknown) => {
        throw new Error(`sync-job-unreadable: ${corpusSyncReadRefusalReason(error) ?? systemErrorCode(error) ?? "unreadable"}`);
      });
      if (job.identity.root !== cwd) throw new Error("sync-root-mismatch");
      await validateCorpusAuthFile(job.keyPath, "key", inspectNativeFile, platform);
      await validateCorpusAuthFile(job.knownHostsPath, "known-hosts", inspectNativeFile, platform);
      scratch = await mkdtemp(join(tmpdir(), "cairn-publication-"));
      const emptyConfig = join(scratch, "empty-config");
      await writeFile(emptyConfig, "", { mode: 0o600, flag: "wx" });
      const gitEnvironment: NodeJS.ProcessEnv = {
        HOME: job.home, PATH: job.pathEnvironment, LC_ALL: "C",
        GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: emptyConfig, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1",
        GIT_SSH_COMMAND: corpusSshCommand(job, emptyConfig, platform), GIT_SSH_VARIANT: "ssh", GIT_ALLOW_PROTOCOL: job.scratch === null ? "ssh" : "file", GIT_PROTOCOL_FROM_USER: "0",
      };
      if (platform === "win32") {
        gitEnvironment.USERPROFILE = job.home;
        for (const name of ["SystemRoot", "WINDIR", "ProgramData", "COMSPEC", "PATHEXT"]) {
          const entry = Object.entries(environment).find(([key]) => key.toLowerCase() === name.toLowerCase());
          if (entry?.[1] === undefined || entry[1] === "") throw new Error("sync-environment-missing");
          gitEnvironment[name] = entry[1];
        }
      }
      if (signal.aborted) throw new Error("collection-aborted");
      return await systemGitRunner(gitEnvironment, job.gitProgram)(scratch, ["ls-remote", job.scratch?.remote ?? job.identity.remote, ...args.slice(2)], signal);
    } catch (error: unknown) {
      return { ok: false, detail: error instanceof Error ? error.message : "sync-job-unreadable" };
    } finally {
      if (scratch !== undefined) await rm(scratch, { recursive: true, force: true }).catch((error: unknown) => {
        try { onDiagnostic?.(`scratch-cleanup-failed: ${systemErrorCode(error) ?? "unknown"}`); } catch { return undefined; }
      });
    }
  };
}

export const systemCollectorTimers: CollectorTimers = {
  setTimeout: (callback, delayMilliseconds) => setTimeout(callback, delayMilliseconds),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function systemCollectorDependencies(
  environment: NodeJS.ProcessEnv = process.env,
  readSyncJob: () => Promise<PublicationSyncJob> = () => Promise.reject(new Error("sync-job-missing")),
  options: Readonly<{ onDiagnostic?: (detail: string) => void; platform?: NodeJS.Platform }> = {},
): CollectorDependencies {
  const runner = publicationGitRunner(environment, readSyncJob, options.platform ?? process.platform, options.onDiagnostic);
  return {
    git: async (cwd, args, signal) => {
      const outcome = await runner(cwd, args, signal);
      if (!outcome.ok) {
        try { options.onDiagnostic?.(outcome.detail); } catch { return outcome; }
      }
      return outcome;
    },
    readCorpusConfig: async () => await fsReadFile(corpusConfigPath(environment), "utf8"),
    hostname: () => shortHostname(),
    realpath: async (path) => await fsRealpath(path),
    fileTimes: { lstat: async (path) => await fsLstat(path), stat: async (path) => await fsStat(path) },
    wallNowMilliseconds: () => Date.now(),
    monotonicNowMilliseconds: () => performance.now(),
    timers: systemCollectorTimers,
  };
}
