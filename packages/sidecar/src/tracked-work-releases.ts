import type { SourceSnapshot } from "@cairn/contract/tracked-work";
import type { GitHubRestReply } from "./github-rest.ts";
import { record, REVISION, type GitHubMergeReader, type RepositoryRelease } from "./tracked-work-github.ts";
import type { StoredRelease, TrackedWorkStore } from "./tracked-work-store.ts";

export const RELEASE_COMPARE_MAX_PAGES = 10;
export const RELEASE_PASS_CAP = 5;
const COMPARE_PAGE_SIZE = 100;
const COMPARE_STATUSES = new Set(["ahead", "behind", "diverged", "identical"]);
const MISSING_COMMIT_PROBLEMS = new Set(["releases-base-unknown", "releases-range-too-large", "releases-uncomparable"]);
const isOid = (value: unknown): value is string => typeof value === "string" && REVISION.test(value.toLowerCase());
const isUncomparable = (failure: string): boolean => failure === "http-404" || failure === "http-422";
const stickyProblems = (problem: string | null | undefined): string[] =>
  (problem?.split(",") ?? []).filter((entry) => MISSING_COMMIT_PROBLEMS.has(entry));
const mergeProblems = (sticky: readonly string[], current: string | null): string | null => {
  const all = [...new Set([...sticky, ...(current === null ? [] : [current])])];
  return all.length === 0 ? null : all.join(",");
};
type PostMerge = NonNullable<SourceSnapshot<"workflow">["postMerge"]>;
export const releaseDeployActive = (postMerge: PostMerge | undefined): boolean =>
  postMerge?.deploySource?.kind === "release" && postMerge.onDeploy !== undefined && postMerge.onDeploy !== postMerge.onMerge;
export type ReleaseReader = Pick<GitHubMergeReader, "readRepositoryReleases" | "compareCommits">;
type RangeResult = Readonly<{ kind: "noop" }> | Readonly<{ kind: "uncomparable" }> | Readonly<{ kind: "over-cap" }> | Readonly<{ kind: "incomplete" }> | Readonly<{ kind: "commits"; status: string; commits: string[] }>;
type BaseLookup = Readonly<{ kind: "ok"; oid: string }> | Readonly<{ kind: "uncomparable" }> | Readonly<{ kind: "transient" }>;
type StatusLookup = Readonly<{ kind: "ok"; status: string }> | Readonly<{ kind: "uncomparable" }> | Readonly<{ kind: "transient" }>;
type SyncContext = Readonly<{ store: TrackedWorkStore; github: ReleaseReader; firstRepository: string; presentRepository: string; defaultOid: string | null; readAt: string; maxPages: number; signal: AbortSignal }>;

function parseCompare(reply: GitHubRestReply) {
  if ("failure" in reply) return null;
  const body = record(reply.body);
  const status = body?.status;
  const totalCommits = body?.total_commits;
  if (typeof status !== "string" || !COMPARE_STATUSES.has(status) || typeof totalCommits !== "number" || !Number.isSafeInteger(totalCommits) || totalCommits < 0 || !Array.isArray(body?.commits)) return null;
  const commits = body.commits.map((entry) => record(entry)?.sha);
  if (!commits.every(isOid)) return null;
  const rawBase = record(body.merge_base_commit)?.sha;
  return { status, totalCommits, mergeBase: isOid(rawBase) ? rawBase.toLowerCase() : null, commits: commits.map((sha) => sha.toLowerCase()) };
}

async function compareRange(github: ReleaseReader, repository: string, base: string, head: string, maxPages: number, signal: AbortSignal): Promise<RangeResult> {
  const firstReply = await github.compareCommits(repository, base, head, 1, COMPARE_PAGE_SIZE, signal);
  if ("failure" in firstReply) return { kind: isUncomparable(firstReply.failure) ? "uncomparable" : "incomplete" };
  const firstPage = parseCompare(firstReply);
  if (firstPage === null) return { kind: "incomplete" };
  if (firstPage.status === "behind" || firstPage.status === "identical") return { kind: "noop" };
  if (firstPage.totalCommits > maxPages * COMPARE_PAGE_SIZE) return { kind: "over-cap" };
  const commits = new Set<string>(firstPage.commits);
  for (let page = 2, lastCount = firstPage.commits.length; commits.size < firstPage.totalCommits && lastCount > 0 && page <= maxPages; page += 1) {
    const nextPage = parseCompare(await github.compareCommits(repository, base, head, page, COMPARE_PAGE_SIZE, signal));
    if (nextPage === null || nextPage.totalCommits !== firstPage.totalCommits) return { kind: "incomplete" };
    for (const sha of nextPage.commits) commits.add(sha);
    lastCount = nextPage.commits.length;
  }
  return commits.size === firstPage.totalCommits ? { kind: "commits", status: firstPage.status, commits: [...commits] } : { kind: "incomplete" };
}

async function mergeBaseOf(github: ReleaseReader, repository: string, defaultOid: string | null, commitOid: string, signal: AbortSignal): Promise<BaseLookup> {
  if (defaultOid === null) return { kind: "uncomparable" };
  if (commitOid === defaultOid) return { kind: "ok", oid: commitOid };
  const reply = await github.compareCommits(repository, defaultOid, commitOid, 1, 1, signal);
  if ("failure" in reply) return { kind: isUncomparable(reply.failure) ? "uncomparable" : "transient" };
  const parsed = parseCompare(reply);
  if (parsed === null) return { kind: "transient" };
  return parsed.mergeBase === null ? { kind: "uncomparable" } : { kind: "ok", oid: parsed.mergeBase };
}

async function compareStatus(github: ReleaseReader, repository: string, base: string, head: string, signal: AbortSignal): Promise<StatusLookup> {
  if (base === head) return { kind: "ok", status: "identical" };
  const reply = await github.compareCommits(repository, base, head, 1, 1, signal);
  if ("failure" in reply) return { kind: isUncomparable(reply.failure) ? "uncomparable" : "transient" };
  const parsed = parseCompare(reply);
  return parsed === null ? { kind: "transient" } : { kind: "ok", status: parsed.status };
}

async function furthestDefaultBase(context: SyncContext, counting: readonly StoredRelease[]): Promise<Readonly<{ kind: "ok"; oid: string | null } | { kind: "transient" }>> {
  const { github, presentRepository, defaultOid, signal } = context;
  if (counting.length === 0 || defaultOid === null || counting.some((release) => release.commitOid === defaultOid)) return { kind: "ok", oid: defaultOid };
  let best: string | null = null;
  const seenCommits = new Set<string>();
  const seenBases = new Set<string>();
  for (const release of [...counting].reverse()) {
    if (seenCommits.has(release.commitOid)) continue;
    seenCommits.add(release.commitOid);
    const found = await mergeBaseOf(github, presentRepository, defaultOid, release.commitOid, signal);
    if (signal.aborted || found.kind === "transient") return { kind: "transient" };
    if (found.kind === "uncomparable" || seenBases.has(found.oid)) continue;
    seenBases.add(found.oid);
    if (found.oid === defaultOid) return { kind: "ok", oid: defaultOid };
    if (best === null) {
      best = found.oid;
      continue;
    }
    const order = await compareStatus(github, presentRepository, best, found.oid, signal);
    if (signal.aborted || order.kind === "transient") return { kind: "transient" };
    if (order.kind === "ok" && order.status === "ahead") best = found.oid;
  }
  return { kind: "ok", oid: best ?? defaultOid };
}

async function resolveNextBase(context: SyncContext, base: string, head: string, status: string): Promise<BaseLookup> {
  const { github, presentRepository, defaultOid, signal } = context;
  const candidate = await mergeBaseOf(github, presentRepository, defaultOid, head, signal);
  if (candidate.kind !== "ok" || candidate.oid === base || (candidate.oid === head && status === "ahead")) return candidate;
  const vsBase = await compareStatus(github, presentRepository, base, candidate.oid, signal);
  if (vsBase.kind === "transient") return { kind: "transient" };
  if (vsBase.kind === "ok" && vsBase.status === "ahead") return candidate;
  const onDefault = defaultOid === null ? { kind: "uncomparable" as const }
    : candidate.oid === defaultOid ? vsBase : await compareStatus(github, presentRepository, base, defaultOid, signal);
  if (onDefault.kind === "transient") return { kind: "transient" };
  return onDefault.kind === "ok" && (onDefault.status === "ahead" || onDefault.status === "identical") ? { kind: "ok", oid: base } : candidate;
}

async function seedInitial(context: SyncContext, counting: readonly StoredRelease[], hasNextPage: boolean, sticky: readonly string[]): Promise<boolean> {
  const { store, firstRepository, readAt, signal } = context;
  if (hasNextPage) return store.recordReleaseProblem(firstRepository, readAt, mergeProblems(sticky, "releases-truncated"));
  const base = await furthestDefaultBase(context, counting);
  if (signal.aborted) return false;
  if (base.kind === "transient") return store.recordReleaseProblem(firstRepository, readAt, mergeProblems(sticky, "releases-compare-incomplete"));
  return store.seedRepositoryReleases(firstRepository, base.oid, counting, readAt, mergeProblems(sticky, null)) !== "busy";
}

async function noopNextBase(context: SyncContext, base: string, commitOid: string): Promise<BaseLookup> {
  const { github, presentRepository, defaultOid, signal } = context;
  if (base === defaultOid || defaultOid === null) return { kind: "ok", oid: base };
  const onDefault = await compareStatus(github, presentRepository, base, defaultOid, signal);
  if (onDefault.kind === "transient") return { kind: "transient" };
  if (onDefault.kind === "ok" && (onDefault.status === "ahead" || onDefault.status === "identical")) return { kind: "ok", oid: base };
  return mergeBaseOf(github, presentRepository, defaultOid, commitOid, signal);
}

async function applyRelease(context: SyncContext, state: { base: string | null; sticky: string[] }, release: StoredRelease): Promise<"continue" | "stop" | "busy"> {
  const { store, github, firstRepository, presentRepository, defaultOid, readAt, maxPages, signal } = context;
  const fail = (problem: string) => signal.aborted ? "busy" as const
    : store.recordReleaseProblem(firstRepository, readAt, mergeProblems(state.sticky, problem)) ? "stop" as const : "busy" as const;
  const save = (commits: readonly string[], nextBase: string | null, problem: string | null): "continue" | "stop" | "busy" => {
    if (problem !== null && MISSING_COMMIT_PROBLEMS.has(problem) && !state.sticky.includes(problem)) state.sticky.push(problem);
    const outcome = store.recordHandledRelease(firstRepository, state.base, release, commits, nextBase, readAt, mergeProblems(state.sticky, problem));
    if (outcome !== "saved") return outcome === "busy" ? "busy" : "stop";
    state.base = nextBase;
    return "continue";
  };
  const resetOrSkip = async (reason: "releases-base-unknown" | "releases-range-too-large" | null) => {
    const nextBase = await mergeBaseOf(github, presentRepository, defaultOid, release.commitOid, signal);
    if (signal.aborted || nextBase.kind === "transient") return fail("releases-compare-incomplete");
    return nextBase.kind === "uncomparable" ? save([], state.base, "releases-uncomparable") : save([], nextBase.oid, reason);
  };
  if (state.base === null) return resetOrSkip(null);
  if (state.base === release.commitOid) return save([], state.base, null);
  const range = await compareRange(github, presentRepository, state.base, release.commitOid, maxPages, signal);
  if (signal.aborted) return "busy";
  if (range.kind === "incomplete") return fail("releases-compare-incomplete");
  if (range.kind === "uncomparable") return resetOrSkip("releases-base-unknown");
  if (range.kind === "over-cap") return resetOrSkip("releases-range-too-large");
  const nextBase = range.kind === "noop"
    ? await noopNextBase(context, state.base, release.commitOid)
    : await resolveNextBase(context, state.base, release.commitOid, range.status);
  if (signal.aborted || nextBase.kind === "transient") return fail("releases-compare-incomplete");
  const commits = range.kind === "commits" ? range.commits : [];
  return nextBase.kind === "uncomparable" ? save(commits, state.base, "releases-uncomparable") : save(commits, nextBase.oid, null);
}

export async function syncRepositoryReleases({ store, github, repository, firstRepository, signal, maxPages = RELEASE_COMPARE_MAX_PAGES, maxReleases = RELEASE_PASS_CAP }: Readonly<{
  store: TrackedWorkStore; github: ReleaseReader; repository: string; firstRepository: string; signal: AbortSignal; maxPages?: number; maxReleases?: number;
}>): Promise<boolean> {
  const read = await github.readRepositoryReleases(repository, signal);
  if (signal.aborted) return false;
  const stored = store.releaseRepository(firstRepository);
  const sticky = stickyProblems(stored?.problem);
  if (read.outcome === "failed") {
    return read.failure === "aborted" ? false : store.recordReleaseProblem(firstRepository, read.readAt, mergeProblems(sticky, read.failure));
  }
  const { presentRepository, defaultOid, hasNextPage, readAt } = read;
  const counting = read.releases
    .filter((rel): rel is StoredRelease & RepositoryRelease => !rel.isDraft && !rel.isPrerelease && rel.publishedAt !== null && rel.commitOid !== null)
    .sort((left, right) => Date.parse(left.publishedAt) - Date.parse(right.publishedAt) || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  const context: SyncContext = { store, github, firstRepository, presentRepository, defaultOid, readAt, maxPages, signal };
  if (stored === undefined || !stored.seeded) return seedInitial(context, counting, hasNextPage, sticky);
  if (hasNextPage && !counting.some((release) => stored.handledIds.has(release.id))) {
    return store.recordReleaseProblem(firstRepository, readAt, mergeProblems(sticky, "releases-truncated"));
  }
  const unhandled = counting.filter((release) => !stored.handledIds.has(release.id));
  if (unhandled.length === 0) return store.recordReleaseProblem(firstRepository, readAt, mergeProblems(sticky, null));
  const state = { base: stored.baseCommit, sticky };
  for (const release of unhandled.slice(0, maxReleases)) {
    if (signal.aborted) return false;
    const step = await applyRelease(context, state, release);
    if (step !== "continue") return step === "stop";
  }
  return true;
}
