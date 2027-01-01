/** Periodically reads each watched repository's open pull requests and tracks what changed on each one. */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { normalizeRepositoryKey, pullRequestReasonText, READINESS_CHECK_NAMES, type MayMergeAnswer, type OpenPullRequests } from "@cairn/contract";
import { MAX_REVIEW_HISTORY_FRAME_BYTES } from "@cairn/contract/fleet";
import { MAX_REVIEWS_PULL_REQUESTS, type MergeReview, type MergeReviewsInput } from "@cairn/contract/review-history-tools";
import { readMergeReviews, readReviewedRepositories, type HostReviewRead } from "./host-review-reads.ts";
import type { LeaseCancel, LeaseScheduler } from "./lease/index.ts";
import { readinessWait, type PrSizeReading } from "./may-merge.ts";
import { addContexts } from "./github-check-runs.ts";
import { CONTEXTS } from "./readiness-checks-reader.ts";
import type { CommitCheckRun, CommitStatus } from "./readiness-checks.ts";
import type {
  OpenPullCheck,
  OpenPullCheckCounts,
  OpenPullConflict,
  OpenPullStateCount,
  ReadinessOpenPullsStore,
  StoredOpenPull,
} from "./readiness-open-pulls-store.ts";
import { record, REVISION, type GitHubMergeReader } from "./tracked-work-github.ts";
import { PR_STATUS_INTERVAL_MS, REQUIRED_CHECKS_INTERVAL_MS } from "./tracked-work-limits.ts";
import { BACKGROUND_PULL_DISPLACED, prSizeReading, pullDiff, readPrLineLimit, type ReadPullNow } from "./tracked-work-read-pull.ts";
import { readRequiredBranch } from "./tracked-work-required-checks.ts";
import type { BranchChecks } from "./tracked-work-store.ts";

const MERGE_QUEUE_BUNDLE_PREFIX = "mergify/merge-queue/";
const MAX_INLINE_CHECKS = 100;
const MAX_PULL_PAGES = 20;
const REPOSITORIES_PER_OWNER = 6;
const COMPARES_PER_BATCH = 4;
const MAX_REVIEWS_REQUEST_BYTES = MAX_REVIEW_HISTORY_FRAME_BYTES / 4;

const OPEN_PULLS_QUERY = `query ReadinessOpenPulls($owner: String!, $name: String!, $after: String) {
  rateLimit { cost limit remaining resetAt }
  repository(owner: $owner, name: $name) {
    nameWithOwner
    defaultBranchRef { name }
    pullRequests(states: OPEN, first: 50, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        headRefName
        headRefOid
        baseRefName
        baseRefOid
        mergeable
        commits(last: 1) {
          nodes {
            commit {
              oid
              statusCheckRollup {
                state
                contexts(first: 100) {
                  checkRunCountsByState { state count }
                  statusContextCountsByState { state count }
                  ${CONTEXTS}
                }
              }
            }
          }
        }
      }
    }
  }
}`;

type ReadOpenPullConflict = OpenPullConflict | "unknown";

export type ReadOpenPull = Readonly<{
  number: number;
  branch: string;
  head: string;
  base: string;
  baseTip?: string;
  conflict: ReadOpenPullConflict;
  checks: readonly OpenPullCheck[];
  checksComplete: boolean;
  checkCounts: OpenPullCheckCounts | null;
  bundle: boolean;
}>;

type Fields = Record<string, unknown>;
type PageResult =
  | Readonly<{ defaultBranch: string | null; pulls: readonly ReadOpenPull[]; next: string | null }>
  | Readonly<{ failure: string }>;

const defaultSchedule: LeaseScheduler = (delayMs, callback) => {
  const timer = setTimeout(callback, delayMs).unref();
  return () => clearTimeout(timer);
};

function compareText(left: string, right: string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

function compareChecks(left: OpenPullCheck, right: OpenPullCheck): number {
  return compareText(left.name, right.name)
    || (left.app ?? -1) - (right.app ?? -1)
    || (left.run ?? -1) - (right.run ?? -1)
    || (left.attempt ?? -1) - (right.attempt ?? -1)
    || compareText(left.result, right.result);
}

function canonicalChecks(checks: readonly OpenPullCheck[], ownApp: number | null): readonly OpenPullCheck[] {
  return checks
    .filter((check) => !(ownApp !== null && check.app === ownApp && (READINESS_CHECK_NAMES as readonly string[]).includes(check.name)))
    .toSorted(compareChecks);
}

function sameChecks(left: readonly OpenPullCheck[], right: readonly OpenPullCheck[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((check, index) => {
    const other = right[index]!;
    return check.name === other.name
      && check.app === other.app
      && check.run === other.run
      && check.attempt === other.attempt
      && check.result === other.result;
  });
}

function canonicalStateCounts(counts: readonly OpenPullStateCount[]): readonly OpenPullStateCount[] {
  return counts.toSorted((left, right) => compareText(left.state, right.state) || left.count - right.count);
}

function canonicalCheckCounts(counts: OpenPullCheckCounts | null): OpenPullCheckCounts | null {
  return counts === null
    ? null
    : { state: counts.state, checkRuns: canonicalStateCounts(counts.checkRuns), statuses: canonicalStateCounts(counts.statuses) };
}

function sameStateCounts(left: readonly OpenPullStateCount[], right: readonly OpenPullStateCount[]): boolean {
  return left.length === right.length
    && left.every((entry, index) => entry.state === right[index]!.state && entry.count === right[index]!.count);
}

function sameCheckCounts(left: OpenPullCheckCounts | null, right: OpenPullCheckCounts | null): boolean {
  if (left === null || right === null) return left === right;
  return left.state === right.state
    && sameStateCounts(left.checkRuns, right.checkRuns)
    && sameStateCounts(left.statuses, right.statuses);
}

/**
 * Pure comparison of a stored open pull request row and a fresh read. Unknown keeps the last known
 * conflict state and is never a change; resolving from no known state yet (null) to none or conflict
 * is a change because the state is known for the first time. Own-app ledger checks do not count, and
 * check counts trigger a change only while checksComplete is false on the stored or new row.
 */
export function compareOpenPull(
  stored: StoredOpenPull | undefined,
  read: ReadOpenPull,
  repository: string,
  readAt: string,
  ownApp: number | null,
): Readonly<{ row: StoredOpenPull; changed: boolean }> {
  const checks = canonicalChecks(read.checks, ownApp);
  const checkCounts = canonicalCheckCounts(read.checkCounts);
  const conflict: OpenPullConflict | null = read.conflict === "unknown" ? (stored?.conflict ?? null) : read.conflict;
  const countsChanged = stored !== undefined
    && (!stored.checksComplete || !read.checksComplete)
    && !sameCheckCounts(canonicalCheckCounts(stored.checkCounts), checkCounts);
  const changed = stored === undefined
    || stored.head !== read.head
    || stored.base !== read.base
    || stored.baseTip !== read.baseTip
    || stored.conflict !== conflict
    || stored.checksComplete !== read.checksComplete
    || countsChanged
    || !sameChecks(canonicalChecks(stored.checks, ownApp), checks);
  return {
    changed,
    row: {
      repository,
      number: read.number,
      branch: read.branch,
      head: read.head,
      base: read.base,
      ...(read.baseTip && { baseTip: read.baseTip }),
      conflict,
      checks,
      checksComplete: read.checksComplete,
      checkCounts,
      bundle: read.bundle,
      changedAt: changed || stored === undefined ? readAt : stored.changedAt,
    },
  };
}

function parseConflict(mergeable: unknown): ReadOpenPullConflict | undefined {
  if (mergeable === "MERGEABLE") return "none";
  if (mergeable === "CONFLICTING") return "conflict";
  if (mergeable === "UNKNOWN") return "unknown";
  return undefined;
}

function parseStateCounts(value: unknown): readonly OpenPullStateCount[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const parsed: OpenPullStateCount[] = [];
  for (const item of value) {
    const entry = record(item);
    if (typeof entry?.state !== "string" || typeof entry.count !== "number" || !Number.isSafeInteger(entry.count) || entry.count < 0) {
      return undefined;
    }
    parsed.push({ state: entry.state, count: entry.count });
  }
  return canonicalStateCounts(parsed);
}

type ParsedChecks = Readonly<{ checks: readonly OpenPullCheck[]; checksComplete: boolean; checkCounts: OpenPullCheckCounts | null }>;

function parseCheckContexts(rollupValue: unknown, refused: boolean): ParsedChecks | undefined {
  if (rollupValue === null) return { checks: [], checksComplete: !refused, checkCounts: null };
  const rollup = record(rollupValue);
  if (refused && rollup !== undefined && rollup.contexts === null) {
    return { checks: [], checksComplete: false, checkCounts: null };
  }
  const contexts = record(rollup?.contexts);
  const pageInfo = record(contexts?.pageInfo);
  if (typeof rollup?.state !== "string" || !Array.isArray(contexts?.nodes)
    || typeof contexts.totalCount !== "number" || typeof pageInfo?.hasNextPage !== "boolean") {
    return undefined;
  }
  const checkRuns = parseStateCounts(contexts.checkRunCountsByState);
  const statusCounts = parseStateCounts(contexts.statusContextCountsByState);
  if (checkRuns === undefined || statusCounts === undefined) return undefined;
  const readableNodes = refused ? contexts.nodes.filter((node) => node !== null) : contexts.nodes;
  const runs: CommitCheckRun[] = [];
  const statuses: CommitStatus[] = [];
  if (!addContexts(readableNodes, runs, statuses)) return undefined;
  const checks: OpenPullCheck[] = [
    ...runs.map((check): OpenPullCheck => ({
      name: check.name,
      app: check.app,
      run: check.run?.id ?? check.id,
      attempt: check.run?.attempt ?? null,
      result: check.answer,
    })),
    ...statuses.map((status): OpenPullCheck => ({
      name: status.name,
      app: null,
      run: null,
      attempt: null,
      result: status.answer,
    })),
  ];
  const checksComplete = !refused
    && contexts.totalCount <= MAX_INLINE_CHECKS
    && !pageInfo.hasNextPage
    && runs.length + statuses.length === contexts.totalCount;
  return { checks, checksComplete, checkCounts: { state: rollup.state, checkRuns, statuses: statusCounts } };
}

function parsePullNode(
  node: unknown,
  defaultBranch: string | null,
  refused: boolean,
): Readonly<{ kind: "pull"; pull: ReadOpenPull }> | Readonly<{ kind: "skip" | "malformed" }> {
  const pull = record(node);
  if (pull === undefined) return { kind: "malformed" };
  const { number, headRefName, headRefOid, baseRefName, mergeable } = pull;
  const conflict = parseConflict(mergeable);
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0
    || typeof headRefName !== "string" || typeof headRefOid !== "string" || headRefOid.length === 0
    || typeof baseRefName !== "string" || conflict === undefined) {
    return { kind: "malformed" };
  }
  if (defaultBranch === null || baseRefName !== defaultBranch) return { kind: "skip" };
  const commitNodes = record(pull.commits)?.nodes;
  const commit = Array.isArray(commitNodes) && commitNodes.length === 1 ? record(record(commitNodes[0])?.commit) : undefined;
  if (commit === undefined) return { kind: "malformed" };
  const parsedChecks: ParsedChecks | undefined = commit.oid === headRefOid
    ? parseCheckContexts(commit.statusCheckRollup, refused)
    : { checks: [], checksComplete: false, checkCounts: null };
  if (parsedChecks === undefined) return { kind: "malformed" };
  return {
    kind: "pull",
    pull: {
      number,
      branch: headRefName,
      head: headRefOid,
      base: baseRefName,
      ...(typeof pull.baseRefOid === "string" && REVISION.test(pull.baseRefOid) && { baseTip: pull.baseRefOid }),
      conflict,
      checks: parsedChecks.checks,
      checksComplete: parsedChecks.checksComplete,
      checkCounts: parsedChecks.checkCounts,
      bundle: headRefName.startsWith(MERGE_QUEUE_BUNDLE_PREFIX),
    },
  };
}

function parsePullList(
  nodes: readonly unknown[],
  defaultBranch: string | null,
  refusedPulls: ReadonlySet<number>,
): readonly ReadOpenPull[] | undefined {
  const pulls: ReadOpenPull[] = [];
  for (const [index, node] of nodes.entries()) {
    const parsed = parsePullNode(node, defaultBranch, refusedPulls.has(index));
    if (parsed.kind === "malformed") return undefined;
    if (parsed.kind === "pull") pulls.push(parsed.pull);
  }
  return pulls;
}

function refusedPullIndexes(errors: readonly Fields[]): ReadonlySet<number> | undefined {
  const indexes = new Set<number>();
  for (const error of errors) {
    if (error.type !== "FORBIDDEN" || !Array.isArray(error.path)) return undefined;
    const path: readonly unknown[] = error.path;
    const pullIndex = path[3];
    if (path[0] !== "repository" || path[1] !== "pullRequests" || path[2] !== "nodes" || typeof pullIndex !== "number"
      || path[4] !== "commits" || path[5] !== "nodes" || path[6] !== 0 || path[7] !== "commit" || path[8] !== "statusCheckRollup") {
      return undefined;
    }
    indexes.add(pullIndex);
  }
  return indexes;
}

function parsePage(data: Fields, errors: readonly Fields[], repository: string): PageResult {
  const repo = record(data.repository);
  if (repo === undefined) {
    return { failure: errors.some((error) => error.type === "FORBIDDEN") ? "forbidden" : "repository-unreadable" };
  }
  if (String(repo.nameWithOwner).toLowerCase() !== repository) return { failure: "repository-mismatch" };
  const refusedPulls = refusedPullIndexes(errors);
  if (refusedPulls === undefined) return { failure: "read-error" };
  const defaultBranch = repo.defaultBranchRef === null ? null : record(repo.defaultBranchRef)?.name;
  if (defaultBranch !== null && (typeof defaultBranch !== "string" || defaultBranch.length === 0)) {
    return { failure: "malformed-response" };
  }
  const list = record(repo.pullRequests);
  const pageInfo = record(list?.pageInfo);
  const next = pageInfo?.hasNextPage === true ? pageInfo.endCursor : pageInfo?.hasNextPage === false ? null : undefined;
  if (!Array.isArray(list?.nodes) || (next !== null && typeof next !== "string")) {
    return { failure: "malformed-response" };
  }
  const pulls = parsePullList(list.nodes, defaultBranch, refusedPulls);
  return pulls === undefined ? { failure: "malformed-response" } : { defaultBranch, pulls, next };
}

function nextCursor(cursor: string | null, seen: Set<string>): string | null | undefined {
  if (cursor === null) return null;
  if (seen.has(cursor)) return undefined;
  seen.add(cursor);
  return cursor;
}

async function readRepositoryOpenPulls(
  github: Pick<GitHubMergeReader, "sendCall">,
  repository: string,
  signal: AbortSignal,
): Promise<Readonly<{ pulls: readonly ReadOpenPull[] }> | Readonly<{ failure: string }>> {
  const parts = repository.split("/");
  if (parts.length !== 2 || parts[0]!.length === 0 || parts[1]!.length === 0) return { failure: "invalid-repository" };
  const [owner, name] = parts as [string, string];
  const pulls = new Map<number, ReadOpenPull>();
  const cursors = new Set<string>();
  let after: string | null = null;
  let pages = 0;
  let defaultBranch: string | null | undefined;
  do {
    if (signal.aborted) return { failure: "aborted" };
    if (++pages > MAX_PULL_PAGES) return { failure: "too-many-pages" };
    const reply = await github.sendCall(owner, { query: OPEN_PULLS_QUERY, variables: { owner, name, after } }, signal, "readiness-background");
    if ("failure" in reply) return { failure: reply.failure };
    const page = parsePage(reply.data, reply.errors, repository);
    if ("failure" in page) return page;
    if (defaultBranch !== undefined && page.defaultBranch !== defaultBranch) return { failure: "default-branch-changed" };
    defaultBranch = page.defaultBranch;
    for (const pull of page.pulls) pulls.set(pull.number, pull);
    const next = nextCursor(page.next, cursors);
    if (next === undefined) return { failure: "malformed-response" };
    after = next;
  } while (after !== null);
  return { pulls: [...pulls.values()] };
}

type OpenPullsLoopOptions = Readonly<{
  github: Pick<GitHubMergeReader, "sendCall">;
  store: ReadinessOpenPullsStore;
  repositories?: () => readonly string[];
  readiness?: Readonly<{
    github: Pick<GitHubMergeReader, "freshSource">;
    reviews: HostReviewRead | undefined;
    installed: (signal: AbortSignal) => Promise<{ repositories: ReadonlyMap<string, number>; incomplete: boolean }>;
    present: (name: string) => string;
    readPull: ReadPullNow;
    decisionsHash?: () => string;
  }>;
  ownApp?: number | null;
  intervalMs?: number;
  now?: () => number;
  schedule?: LeaseScheduler;
  onDiagnostic?: (message: string, error?: unknown) => void;
}>;

type BranchReading = { value: BranchChecks; readAt: string };
type PullInput = { pull: StoredOpenPull; review: { value: MergeReview; readAt: string }; prSize: PrSizeReading; required: BranchReading; ownApp: number | null };
type PullDiff = NonNullable<Awaited<ReturnType<typeof pullDiff>>>;
type ReviewRequest = { pull: StoredOpenPull; request: MergeReviewsInput["pullRequests"][number] };
const diffKey = ({ repository, number, head, base, baseTip }: StoredOpenPull) => JSON.stringify([repository, number, head, base, baseTip]);
const configKey = ({ repository, baseTip }: StoredOpenPull) => JSON.stringify([repository, baseTip]);
const reviewFingerprint = (review: MergeReview) =>
  createHash("sha256").update(JSON.stringify({ ...review, baseTip: undefined, headFiles: undefined })).digest("hex");

function* reviewBatches(pulls: readonly StoredOpenPull[], diffs: ReadonlyMap<string, PullDiff>): Generator<ReviewRequest[]> {
  const envelopeBytes = Buffer.byteLength(JSON.stringify({ pullRequests: [] }));
  let chunk: ReviewRequest[] = [];
  let bytes = envelopeBytes;
  for (const pull of pulls) {
    const { repository, number, head, base, baseTip } = pull;
    const diff = diffs.get(diffKey(pull));
    const address = { repository, number, head, targetBranch: base, ...(baseTip && { baseTip }) };
    let request = { ...address, ...(diff && { mergeBase: diff.mergeBase }), ...(diff?.headFiles && { headFiles: diff.headFiles }) };
    let size = Buffer.byteLength(JSON.stringify(request));
    if (size + envelopeBytes > MAX_REVIEWS_REQUEST_BYTES) {
      request = { ...address, ...(diff && { mergeBase: diff.mergeBase }) };
      size = Buffer.byteLength(JSON.stringify(request));
    }
    const separator = chunk.length === 0 ? 0 : 1;
    if (chunk.length >= MAX_REVIEWS_PULL_REQUESTS || bytes + size + separator > MAX_REVIEWS_REQUEST_BYTES) {
      yield chunk;
      chunk = [];
      bytes = envelopeBytes;
    }
    bytes += size + (chunk.length === 0 ? 0 : 1);
    chunk.push({ pull, request });
  }
  if (chunk.length > 0) yield chunk;
}

function retryAnswer({ reasons }: MayMergeAnswer, review: MergeReview): boolean {
  if (review.headCount.result === "not-read" || review.repair.result === "not-read") return true;
  const unknown = ({ kind, check }: MayMergeAnswer["reasons"][number]) =>
    kind === "mergeable-unknown" || check?.reason === "mergeable-unknown";
  return reasons.some((reason) => reason.kind === "checks-not-read" || reason.kind === "pr-size-not-read"
    || reason.kind === "design-decision-not-read" || (reason.check?.answer === "not-read" && !unknown(reason)))
    || (reasons.length > 0 && reasons.every(unknown));
}

/** Polls each watched repository's open pull requests every two minutes, one call at a time per repository. */
export class ReadinessOpenPullsLoop {
  readonly #options: OpenPullsLoopOptions;
  readonly #stopping = new AbortController();
  readonly #inFlight = new Map<string, Promise<void>>();
  #cancelTimer: LeaseCancel | undefined;
  #started = false;
  #stopped = false;
  #cycle: Promise<void> | undefined;
  #refreshing: Promise<void> | undefined;
  #covered = new Map<string, number | null>();
  #reviewed: readonly string[] = [];
  #installed: ReadonlyMap<string, number> = new Map();
  #nextInstallations = Number.NEGATIVE_INFINITY;
  #installationFailures = 0;
  readonly #ownerOffset = new Map<string, number>();
  readonly #mismatched = new Set<string>();
  readonly #rules = new Map<string, BranchReading>();
  #inputs: PullInput[] = [];
  readonly #diffs = new Map<string, PullDiff>();
  readonly #limits = new Map<string, ReturnType<typeof readPrLineLimit>>();
  #compareOffset = 0;

  public constructor(options: OpenPullsLoopOptions) {
    this.#options = options;
  }

  public start(): void {
    if (this.#started || this.#stopped) return;
    this.#started = true;
    this.#tick();
  }

  public stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#cancelTimer?.();
    this.#cancelTimer = undefined;
    this.#stopping.abort();
  }

  /** Resolves once every repository read currently in flight has finished. */
  public async settled(): Promise<void> {
    await Promise.allSettled([...this.#inFlight.values()]);
    await this.#cycle;
    await this.#refreshing;
  }

  public answers(repository: string): OpenPullRequests | undefined {
    const present = normalizeRepositoryKey(this.#options.readiness?.present(repository) ?? repository);
    return present !== undefined && this.#covered.has(present) && !this.#mismatched.has(present)
      ? this.#options.store.answers(present, this.#now()) : undefined;
  }

  #now(): number { return this.#options.now?.() ?? Date.now(); }

  #tick(): void {
    if (this.#stopped) return;
    if (this.#options.readiness !== undefined) {
      this.#cycle ??= this.#pollReadiness(this.#options.readiness).catch((error: unknown) => {
        if (!this.#stopped) this.#options.onDiagnostic?.("Merge readiness poll failed", error);
      }).finally(() => { this.#cycle = undefined; });
    } else this.#pollWatched();
    const schedule = this.#options.schedule ?? defaultSchedule;
    this.#cancelTimer = schedule(this.#options.intervalMs ?? PR_STATUS_INTERVAL_MS, () => {
      this.#cancelTimer = undefined;
      this.#tick();
    });
  }

  #pollWatched(): void {
    let list: readonly string[] = [];
    try {
      list = this.#options.repositories?.() ?? [];
    } catch (error: unknown) {
      this.#options.onDiagnostic?.("Open pull request repositories could not be read", error);
    }
    for (const repository of new Set(list.map((entry) => entry.toLowerCase()))) {
      if (this.#inFlight.has(repository)) continue;
      const run = this.#pollRepository(repository).finally(() => {
        this.#inFlight.delete(repository);
      });
      this.#inFlight.set(repository, run);
    }
  }

  async #pollReadiness(readiness: NonNullable<OpenPullsLoopOptions["readiness"]>): Promise<void> {
    this.#inputs = [];
    if (readiness.decisionsHash !== undefined && this.#options.store.observeDecisions(readiness.decisionsHash()) !== "saved") return;
    const signal = this.#stopping.signal;
    const reviews = readiness.reviews;
    const readCoverage = reviews === undefined ? undefined : readReviewedRepositories(reviews, signal).then((names) => { this.#reviewed = names; });
    for (const result of await Promise.allSettled([readCoverage, this.#readInstallations(readiness.installed, signal)])) {
      if (result.status === "rejected") this.#options.onDiagnostic?.("Merge readiness coverage could not be read", result.reason);
    }
    if (signal.aborted) return;
    const covered = new Map<string, number | null>();
    for (const [name, app] of [...this.#reviewed.map((name) => [name, null] as const), ...this.#installed]) {
      const present = normalizeRepositoryKey(readiness.present(name));
      if (present !== undefined) covered.set(present, app ?? covered.get(present) ?? null);
    }
    this.#covered = covered;
    await this.#pollCovered(covered);
    const stored = this.#options.store.list();
    if (stored === undefined || reviews === undefined || signal.aborted) return;
    const pulls = stored.filter(({ repository, bundle }) => covered.has(repository) && !this.#mismatched.has(repository) && !bundle);
    await this.#comparePulls(readiness.github, pulls, signal);
    const prepared: Promise<PullInput[]>[] = [];
    for (const group of Map.groupBy(pulls, (pull) => pull.repository).values()) {
      if (signal.aborted) break;
      const inputs = await this.#readReviews(reviews, group, signal);
      prepared.push(this.#prepareInputs(readiness.github, group[0]!.repository, inputs).catch((error: unknown) => {
        this.#options.onDiagnostic?.("Merge readiness branch rules could not be read", error);
        return [];
      }));
    }
    this.#inputs = (await Promise.all(prepared)).flat();
    if (this.#refreshing === undefined) this.#refreshing = this.#refresh(readiness.readPull)
      .catch((error: unknown) => { this.#options.onDiagnostic?.("Merge readiness refresh failed", error); })
      .finally(() => { this.#refreshing = undefined; });
  }

  async #pollCovered(covered: ReadonlyMap<string, number | null>): Promise<void> {
    const reads = [];
    for (const [owner, names] of Map.groupBy([...covered.keys()].sort(), (name) => name.split("/")[0]!)) {
      const offset = (this.#ownerOffset.get(owner) ?? 0) % names.length;
      const count = Math.min(REPOSITORIES_PER_OWNER, names.length);
      for (let index = 0; index < count; index++) {
        const repo = names[(offset + index) % names.length]!;
        reads.push(this.#pollRepository(repo, covered.get(repo) ?? null));
      }
      this.#ownerOffset.set(owner, offset + count);
    }
    await Promise.all(reads);
  }

  async #readInstallations(read: NonNullable<OpenPullsLoopOptions["readiness"]>["installed"], signal: AbortSignal): Promise<void> {
    if (this.#now() < this.#nextInstallations) return;
    let incomplete = true;
    try {
      const result = await read(signal);
      this.#installed = result.repositories;
      incomplete = result.incomplete;
    } finally {
      this.#installationFailures = incomplete ? this.#installationFailures + 1 : 0;
      const delay = incomplete ? PR_STATUS_INTERVAL_MS * 2 ** this.#installationFailures : REQUIRED_CHECKS_INTERVAL_MS;
      this.#nextInstallations = this.#now() + Math.min(delay, REQUIRED_CHECKS_INTERVAL_MS);
    }
  }

  async #comparePulls(github: Pick<GitHubMergeReader, "freshSource">, pulls: readonly StoredOpenPull[], signal: AbortSignal): Promise<void> {
    const active = new Set(pulls.map(diffKey));
    for (const key of this.#diffs.keys()) {
      if (!active.has(key)) this.#diffs.delete(key);
    }
    const activeConfigs = new Set(pulls.map(configKey));
    for (const [key, reading] of this.#limits) {
      if (!activeConfigs.has(key) || (await reading).kind === "not-read") this.#limits.delete(key);
    }
    const candidates = pulls.filter((pull) => pull.baseTip !== undefined
      && (!this.#diffs.has(diffKey(pull)) || !this.#limits.has(configKey(pull))));
    if (candidates.length === 0) return;
    const offset = this.#compareOffset % candidates.length;
    const ordered = [...candidates.slice(offset), ...candidates.slice(0, offset)];
    const budget = Math.min(PR_STATUS_INTERVAL_MS / 4, Math.max(1_000, this.#options.intervalMs ?? PR_STATUS_INTERVAL_MS));
    const compareSignal = AbortSignal.any([signal, AbortSignal.timeout(budget)]);
    for (let start = 0; start < ordered.length && !compareSignal.aborted; start += COMPARES_PER_BATCH) {
      const batch = ordered.slice(start, start + COMPARES_PER_BATCH);
      this.#compareOffset = offset + start + batch.length;
      const results = await Promise.allSettled(batch.map(async (pull) => {
        const source = github.freshSource(pull.repository.split("/")[0]!, compareSignal, "readiness-background");
        const key = diffKey(pull);
        const diff = this.#diffs.get(key) ?? await pullDiff(source, pull.repository, pull.head, pull.baseTip);
        if (diff === undefined) throw new Error(`No verified diff for ${pull.repository}#${pull.number}`);
        if (compareSignal.aborted) return;
        this.#diffs.set(key, diff);
        const config = configKey(pull);
        if (pull.baseTip !== undefined && !this.#limits.has(config)) {
          this.#limits.set(config, readPrLineLimit(source, pull.repository, pull.baseTip).catch((error: unknown) => {
            this.#options.onDiagnostic?.("Readiness configuration could not be read", error);
            return { kind: "not-read", reason: "Repository readiness configuration could not be read" };
          }));
        }
        await this.#limits.get(config);
      }));
      for (const result of results) {
        if (result.status === "rejected") this.#options.onDiagnostic?.("Pull request comparison failed", result.reason);
      }
    }
  }

  async #readReviews(read: HostReviewRead, pulls: readonly StoredOpenPull[], signal: AbortSignal) {
    const inputs: Pick<PullInput, "pull" | "review" | "prSize">[] = [];
    for (const chunk of reviewBatches(pulls, this.#diffs)) {
      if (signal.aborted) break;
      try {
        const answer = await readMergeReviews(read, chunk.map(({ request }) => request), signal);
        if ("reason" in answer) throw new Error(answer.reason);
        const readAt = new Date(this.#now()).toISOString();
        for (const [index, { pull }] of chunk.entries()) {
          const prSize = prSizeReading(this.#diffs.get(diffKey(pull)), await this.#limits.get(configKey(pull)));
          inputs.push({ pull, prSize, review: { value: answer.value[index]!, readAt } });
        }
      } catch (error) {
        if (!signal.aborted) this.#options.onDiagnostic?.(`Merge readiness reviews for ${chunk[0]!.pull.repository} could not be read`, error);
      }
    }
    return inputs;
  }

  async #prepareInputs(github: Pick<GitHubMergeReader, "freshSource">, repo: string, inputs: Pick<PullInput, "pull" | "review" | "prSize">[]): Promise<PullInput[]> {
    if (this.#stopping.signal.aborted || inputs.length === 0) return [];
    const store = this.#options.store;
    const fingerprints = inputs.map(({ pull, review }) =>
      ({ number: pull.number, fingerprint: reviewFingerprint(review.value) }));
    if (store.observeReviews(repo, fingerprints, Date.parse(inputs[0]!.review.readAt)) !== "saved"
      || store.repositoryStatus(repo)?.failure !== null) return [];
    const result: PullInput[] = [];
    for (const branch of Map.groupBy(inputs, ({ pull }) => pull.base).values()) {
      const required = await this.#branchRules(github, branch[0]!.pull);
      if (required !== undefined) result.push(...branch.map((input) => ({ ...input, required, ownApp: this.#covered.get(repo) ?? null })));
    }
    return result;
  }

  async #branchRules(github: Pick<GitHubMergeReader, "freshSource">, pull: StoredOpenPull): Promise<BranchReading | undefined> {
    const { repository, base, number } = pull;
    const key = JSON.stringify([repository, base]);
    const previous = this.#rules.get(key);
    const interval = previous !== undefined && "failure" in previous.value ? PR_STATUS_INTERVAL_MS : REQUIRED_CHECKS_INTERVAL_MS;
    if (previous !== undefined && this.#now() - Date.parse(previous.readAt) < interval) return previous;
    const signal = this.#stopping.signal;
    const value = await readRequiredBranch(github.freshSource(repository.split("/")[0]!, signal, "readiness-background"), repository, number, base);
    if (signal.aborted) return undefined;
    const store = this.#options.store;
    if (!isDeepStrictEqual(previous?.value, value)) {
      for (const row of store.list(repository) ?? []) {
        if (row.base === base && !row.bundle && store.invalidate(repository, row.number) !== "saved") return undefined;
      }
    }
    const reading = { value, readAt: new Date(this.#now()).toISOString() };
    this.#rules.set(key, reading);
    return reading;
  }

  async #refresh(readPull: ReadPullNow): Promise<void> {
    const store = this.#options.store;
    const signal = this.#stopping.signal;
    const attempted = new Set<string>();
    while (!signal.aborted) {
      const input = this.#inputs.find(({ pull }) => !attempted.has(JSON.stringify([pull.repository, pull.number]))
        && this.#covered.has(pull.repository) && store.due(pull.repository, pull.number, this.#now()));
      if (input === undefined) return;
      const { pull: { repository, number, head, base, baseTip, changedAt }, ...facts } = input;
      attempted.add(JSON.stringify([repository, number]));
      const generation = store.beginAnswer(repository, number);
      if (generation === undefined) continue;
      const result = await readPull(repository, number, undefined, { ...facts, signal });
      if (signal.aborted || !this.#covered.has(repository) || this.#mismatched.has(repository)) continue;
      if (result.kind === "not-read" && (result.reason === "busy" || result.reason === BACKGROUND_PULL_DISPLACED)) continue;
      const matching = result.kind === "reading" && result.commit === head && result.branch === base && result.baseTip === baseTip;
      const answer = matching ? result.mayMerge : readinessWait(result.kind === "not-read" ? pullRequestReasonText(result.reason) : "Pull request changed", changedAt);
      const retry = !matching || result.required.kind === "not-read" || result.checks.kind === "not-read"
        || result.verification?.kind === "storage-unreadable"
        || retryAnswer(answer, facts.review.value);
      store.saveAnswer(repository, number, generation, answer, retry, this.#now(), { baseTip });
    }
  }

  async #pollRepository(repository: string, ownApp = this.#options.ownApp ?? null): Promise<void> {
    try {
      const read = await readRepositoryOpenPulls(this.#options.github, repository, this.#stopping.signal);
      if (this.#stopped || this.#stopping.signal.aborted) return;
      const readAt = new Date(this.#now()).toISOString();
      if ("failure" in read) {
        if (read.failure === "repository-mismatch") this.#mismatched.add(repository);
        const saved = this.#options.store.recordFailure(repository, read.failure, readAt);
        if (saved.kind === "saved" && saved.changed) {
          this.#options.onDiagnostic?.(`Open pull requests for ${repository} could not be read: ${read.failure}`);
        }
        return;
      }
      const saved = this.#options.store.saveRepository(repository, readAt, (existing) =>
        read.pulls.map((pull) => compareOpenPull(existing.get(pull.number), pull, repository, readAt, ownApp).row));
      if (saved === "saved") this.#mismatched.delete(repository);
    } catch (error: unknown) {
      if (!this.#stopped) this.#options.onDiagnostic?.(`Open pull requests for ${repository} failed unexpectedly`, error);
    }
  }
}
