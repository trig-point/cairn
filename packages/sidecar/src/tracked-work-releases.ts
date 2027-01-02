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

function parseCompare(reply: GitHubRestReply) {
  if ("failure" in reply) return null;
  const body = record(reply.body), status = body?.status, totalCommits = body?.total_commits;
  if (typeof status !== "string" || !COMPARE_STATUSES.has(status) || typeof totalCommits !== "number" || !Number.isSafeInteger(totalCommits) || totalCommits < 0 || !Array.isArray(body?.commits)) return null;
  const commits = body.commits.map((entry) => record(entry)?.sha);
  if (!commits.every(isOid)) return null;
  const rawBase = record(body.merge_base_commit)?.sha;
  return { status, totalCommits, mergeBase: isOid(rawBase) ? rawBase.toLowerCase() : null, commits: commits.map((sha) => sha.toLowerCase()) };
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
  const fail = (problem: string | null) => { store.recordReleaseProblem(firstRepository, readAt, problem); };
  const mergeBaseOf = async (commitOid: string): Promise<string | null> => defaultOid === null ? null : commitOid === defaultOid ? commitOid
    : parseCompare(await github.compareCommits(presentRepository, defaultOid, commitOid, 1, 1, signal))?.mergeBase ?? null;
  if (stored === undefined || !stored.seeded) {
    if (counting.length === 0) { if (hasNextPage) fail("releases-truncated"); else store.seedRepositoryReleases(firstRepository, null, [], readAt, null); return; }
    const base = await mergeBaseOf(counting.at(-1)!.commitOid);
    if (!signal.aborted) { if (base === null) fail("releases-compare-incomplete"); else store.seedRepositoryReleases(firstRepository, base, counting, readAt, null); }
    return;
  }
  let passProblem: string | null = hasNextPage && !counting.some((release) => stored.handledIds.has(release.id)) ? "releases-truncated" : null;
  const unhandled = counting.filter((release) => !stored.handledIds.has(release.id));
  if (unhandled.length === 0) { fail(passProblem); return; }
  let base = stored.baseCommit;
  const save = (release: StoredRelease, commits: readonly string[], nextBase: string | null): boolean =>
    store.recordHandledRelease(firstRepository, base, release, commits, nextBase, readAt, passProblem) === "saved" && ((base = nextBase), true);
  const resetBase = async (release: StoredRelease, reason: string | null): Promise<boolean> => {
    const nextBase = await mergeBaseOf(release.commitOid);
    if (signal.aborted || nextBase === null) { if (!signal.aborted) fail("releases-compare-incomplete"); return false; }
    if (reason !== null) passProblem = reason;
    return save(release, [], nextBase);
  };
  for (const release of unhandled) {
    if (signal.aborted) return;
    if (base === null) { if (!await resetBase(release, null)) return; continue; }
    if (base === release.commitOid) { if (!save(release, [], base)) return; continue; }
    const firstReply = await github.compareCommits(presentRepository, base, release.commitOid, 1, COMPARE_PAGE_SIZE, signal);
    if (signal.aborted) return;
    if ("failure" in firstReply) {
      if (firstReply.failure === "http-404" && await resetBase(release, "releases-base-unknown")) continue;
      if (!signal.aborted && firstReply.failure !== "http-404") fail("releases-compare-incomplete");
      return;
    }
    const firstPage = parseCompare(firstReply);
    if (firstPage === null) { fail("releases-compare-incomplete"); return; }
    if (firstPage.status === "behind" || firstPage.status === "identical") { if (!save(release, [], base)) return; continue; }
    if (firstPage.totalCommits > maxPages * COMPARE_PAGE_SIZE) { if (!await resetBase(release, "releases-range-too-large")) return; continue; }
    const commits = new Set<string>(firstPage.commits);
    for (let page = 2, lastCount = firstPage.commits.length; commits.size < firstPage.totalCommits && lastCount > 0 && page <= maxPages; page += 1) {
      const nextPage = parseCompare(await github.compareCommits(presentRepository, base, release.commitOid, page, COMPARE_PAGE_SIZE, signal));
      if (signal.aborted || nextPage === null || nextPage.totalCommits !== firstPage.totalCommits) { if (!signal.aborted) fail("releases-compare-incomplete"); return; }
      for (const sha of nextPage.commits) commits.add(sha);
      lastCount = nextPage.commits.length;
    }
    const candidate = commits.size === firstPage.totalCommits ? await mergeBaseOf(release.commitOid) : null;
    if (signal.aborted || candidate === null) { if (!signal.aborted) fail("releases-compare-incomplete"); return; }
    let nextBase = base;
    if (candidate !== base && candidate === release.commitOid && firstPage.status === "ahead") nextBase = candidate;
    else if (candidate !== base) {
      const ahead = parseCompare(await github.compareCommits(presentRepository, base, candidate, 1, 1, signal));
      if (signal.aborted || ahead === null) { if (!signal.aborted) fail("releases-compare-incomplete"); return; }
      if (ahead.status === "ahead") nextBase = candidate;
    }
    if (!save(release, [...commits], nextBase)) return;
  }
}
