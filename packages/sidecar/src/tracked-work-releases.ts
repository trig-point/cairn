import type { SourceSnapshot } from "@cairn/contract/tracked-work";
import type { GitHubRestReply } from "./github-rest.ts";
import { record, REVISION, type GitHubMergeReader, type RepositoryRelease } from "./tracked-work-github.ts";
import type { StoredRelease, TrackedWorkStore } from "./tracked-work-store.ts";

export const RELEASE_COMPARE_MAX_PAGES = 10;
const COMPARE_PAGE_SIZE = 100, COMPARE_STATUSES = new Set(["ahead", "behind", "diverged", "identical"]);
const isOid = (value: unknown): value is string => typeof value === "string" && REVISION.test(value.toLowerCase());
type PostMerge = NonNullable<SourceSnapshot<"workflow">["postMerge"]>;
export const releaseDeployActive = (postMerge: PostMerge | undefined): boolean =>
  postMerge?.deploySource?.kind === "release" && postMerge.onDeploy !== undefined && postMerge.onDeploy !== postMerge.onMerge;
export type ReleaseReader = Pick<GitHubMergeReader, "readRepositoryReleases" | "compareCommits">;
type RangeResult = Readonly<{ kind: "noop" | "unknown-base" | "over-cap" | "incomplete" }> | Readonly<{ kind: "commits"; status: string; commits: string[] }>;
type SyncContext = Readonly<{ store: TrackedWorkStore; github: ReleaseReader; firstRepository: string; presentRepository: string; defaultOid: string | null; readAt: string; maxPages: number; signal: AbortSignal }>;

function parseCompare(reply: GitHubRestReply) {
  if ("failure" in reply) return null;
  const body = record(reply.body), status = body?.status, totalCommits = body?.total_commits;
  if (typeof status !== "string" || !COMPARE_STATUSES.has(status) || typeof totalCommits !== "number" || !Number.isSafeInteger(totalCommits) || totalCommits < 0 || !Array.isArray(body?.commits)) return null;
  const commits = body.commits.map((entry) => record(entry)?.sha);
  if (!commits.every(isOid)) return null;
  const rawBase = record(body.merge_base_commit)?.sha;
  return { status, totalCommits, mergeBase: isOid(rawBase) ? rawBase.toLowerCase() : null, commits: commits.map((sha) => sha.toLowerCase()) };
}
async function compareRange(github: ReleaseReader, repository: string, base: string, head: string, maxPages: number, signal: AbortSignal): Promise<RangeResult> {
  const firstReply = await github.compareCommits(repository, base, head, 1, COMPARE_PAGE_SIZE, signal);
  if ("failure" in firstReply) return { kind: firstReply.failure === "http-404" ? "unknown-base" : "incomplete" };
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
const mergeBaseOf = async (github: ReleaseReader, repository: string, defaultOid: string | null, commitOid: string, signal: AbortSignal): Promise<string | null> =>
  defaultOid === null ? null : commitOid === defaultOid ? commitOid
    : parseCompare(await github.compareCommits(repository, defaultOid, commitOid, 1, 1, signal))?.mergeBase ?? null;
async function resolveNextBase(github: ReleaseReader, repository: string, base: string, head: string, status: string, defaultOid: string | null, signal: AbortSignal): Promise<string | null> {
  const candidate = await mergeBaseOf(github, repository, defaultOid, head, signal);
  if (candidate === null || candidate === base || (candidate === head && status === "ahead")) return candidate;
  const ahead = parseCompare(await github.compareCommits(repository, base, candidate, 1, 1, signal));
  return ahead === null ? null : ahead.status === "ahead" ? candidate : base;
}
async function seedInitial(context: SyncContext, counting: readonly StoredRelease[], hasNextPage: boolean): Promise<void> {
  const { store, github, firstRepository, presentRepository, defaultOid, readAt, signal } = context;
  if (counting.length === 0) { if (hasNextPage) store.recordReleaseProblem(firstRepository, readAt, "releases-truncated"); else store.seedRepositoryReleases(firstRepository, null, [], readAt, null); return; }
  const base = await mergeBaseOf(github, presentRepository, defaultOid, counting.at(-1)!.commitOid, signal);
  if (!signal.aborted) { if (base === null) store.recordReleaseProblem(firstRepository, readAt, "releases-compare-incomplete"); else store.seedRepositoryReleases(firstRepository, base, counting, readAt, null); }
}
async function applyRelease(context: SyncContext, state: { base: string | null; problem: string | null }, release: StoredRelease): Promise<boolean> {
  const { store, github, firstRepository, presentRepository, defaultOid, readAt, maxPages, signal } = context;
  const fail = (problem: string) => { if (!signal.aborted) store.recordReleaseProblem(firstRepository, readAt, problem); return false; };
  const save = (commits: readonly string[], nextBase: string | null): boolean =>
    store.recordHandledRelease(firstRepository, state.base, release, commits, nextBase, readAt, state.problem) === "saved" && ((state.base = nextBase), true);
  const reset = async (reason: string | null): Promise<boolean> => {
    const nextBase = await mergeBaseOf(github, presentRepository, defaultOid, release.commitOid, signal);
    if (nextBase === null) return fail("releases-compare-incomplete");
    if (reason !== null) state.problem = reason;
    return save([], nextBase);
  };
  if (state.base === null) return reset(null);
  if (state.base === release.commitOid) return save([], state.base);
  const range = await compareRange(github, presentRepository, state.base, release.commitOid, maxPages, signal);
  if (signal.aborted) return false;
  if (range.kind !== "commits") return range.kind === "noop" ? save([], state.base) : range.kind === "unknown-base" ? reset("releases-base-unknown") : range.kind === "over-cap" ? reset("releases-range-too-large") : fail("releases-compare-incomplete");
  const nextBase = await resolveNextBase(github, presentRepository, state.base, release.commitOid, range.status, defaultOid, signal);
  return nextBase === null ? fail("releases-compare-incomplete") : save(range.commits, nextBase);
}
export async function syncRepositoryReleases({ store, github, repository, firstRepository, signal, maxPages = RELEASE_COMPARE_MAX_PAGES }: Readonly<{
  store: TrackedWorkStore; github: ReleaseReader; repository: string; firstRepository: string; signal: AbortSignal; maxPages?: number;
}>): Promise<void> {
  const read = await github.readRepositoryReleases(repository, signal);
  if (signal.aborted) return;
  if (read.outcome === "failed") { if (read.failure !== "aborted") store.recordReleaseProblem(firstRepository, read.readAt, read.failure); return; }
  const { presentRepository, defaultOid, hasNextPage, readAt } = read, stored = store.releaseRepository(firstRepository);
  const counting = read.releases.filter((rel): rel is StoredRelease & RepositoryRelease => !rel.isDraft && !rel.isPrerelease && rel.publishedAt !== null && rel.commitOid !== null)
    .sort((left, right) => Date.parse(left.publishedAt) - Date.parse(right.publishedAt) || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  const context: SyncContext = { store, github, firstRepository, presentRepository, defaultOid, readAt, maxPages, signal };
  if (stored === undefined || !stored.seeded) { await seedInitial(context, counting, hasNextPage); return; }
  const state = { base: stored.baseCommit, problem: hasNextPage && !counting.some((release) => stored.handledIds.has(release.id)) ? "releases-truncated" : null };
  const unhandled = counting.filter((release) => !stored.handledIds.has(release.id));
  if (unhandled.length === 0) { store.recordReleaseProblem(firstRepository, readAt, state.problem); return; }
  for (const release of unhandled) if (signal.aborted || !await applyRelease(context, state, release)) return;
}
