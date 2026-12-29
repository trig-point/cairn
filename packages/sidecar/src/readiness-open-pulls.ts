/** Periodically reads each watched repository's open pull requests and tracks what changed on each one. */
import { READINESS_CHECK_NAMES } from "@cairn/contract";
import type { LeaseCancel, LeaseScheduler } from "./lease/index.ts";
import { addContexts, CONTEXTS, refusesChecks } from "./readiness-checks-reader.ts";
import type { CommitCheckRun, CommitStatus } from "./readiness-checks.ts";
import type { OpenPullCheck, OpenPullConflict, ReadinessOpenPullsStore, StoredOpenPull } from "./readiness-open-pulls-store.ts";
import { record, type GitHubMergeReader } from "./tracked-work-github.ts";
import { OPEN_PULLS_INTERVAL_MS } from "./tracked-work-limits.ts";

const MERGE_QUEUE_BUNDLE_PREFIX = "mergify/merge-queue/";
const MAX_INLINE_CHECKS = 100;
const MAX_PULL_PAGES = 20;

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
        mergeable
        commits(last: 1) {
          nodes {
            commit {
              oid
              statusCheckRollup {
                contexts(first: 100) { ${CONTEXTS} }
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
  conflict: ReadOpenPullConflict;
  checks: readonly OpenPullCheck[];
  checksComplete: boolean;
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

/**
 * Pure comparison of a stored open pull request row and a fresh read. Unknown keeps the last known
 * conflict state and is never a change; the ledger's own checks from its own app do not count.
 */
export function compareOpenPull(
  stored: StoredOpenPull | undefined,
  read: ReadOpenPull,
  repository: string,
  readAt: string,
  ownApp: number | null,
): Readonly<{ row: StoredOpenPull; changed: boolean }> {
  const checks = canonicalChecks(read.checks, ownApp);
  const conflict: OpenPullConflict | null = read.conflict === "unknown" ? (stored?.conflict ?? null) : read.conflict;
  const changed = stored === undefined
    || stored.head !== read.head
    || stored.base !== read.base
    || stored.conflict !== conflict
    || stored.checksComplete !== read.checksComplete
    || !sameChecks(canonicalChecks(stored.checks, ownApp), checks);
  return {
    changed,
    row: {
      repository,
      number: read.number,
      branch: read.branch,
      head: read.head,
      base: read.base,
      conflict,
      checks,
      checksComplete: read.checksComplete,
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

function parseCheckContexts(rollup: unknown): Readonly<{ checks: readonly OpenPullCheck[]; checksComplete: boolean }> | undefined {
  if (rollup === null) return { checks: [], checksComplete: true };
  const contexts = record(record(rollup)?.contexts);
  const pageInfo = record(contexts?.pageInfo);
  if (!Array.isArray(contexts?.nodes) || typeof contexts.totalCount !== "number" || typeof pageInfo?.hasNextPage !== "boolean") {
    return undefined;
  }
  const runs: CommitCheckRun[] = [];
  const statuses: CommitStatus[] = [];
  if (!addContexts(contexts.nodes, runs, statuses)) return undefined;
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
  const checksComplete = contexts.totalCount <= MAX_INLINE_CHECKS
    && !pageInfo.hasNextPage
    && runs.length + statuses.length === contexts.totalCount;
  return { checks, checksComplete };
}

function parsePullNode(
  node: unknown,
  defaultBranch: string | null,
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
  const parsedChecks = commit !== undefined && commit.oid === headRefOid ? parseCheckContexts(commit.statusCheckRollup) : undefined;
  if (parsedChecks === undefined) return { kind: "malformed" };
  return {
    kind: "pull",
    pull: {
      number,
      branch: headRefName,
      head: headRefOid,
      base: baseRefName,
      conflict,
      checks: parsedChecks.checks,
      checksComplete: parsedChecks.checksComplete,
      bundle: headRefName.startsWith(MERGE_QUEUE_BUNDLE_PREFIX),
    },
  };
}

function parsePullList(nodes: readonly unknown[], defaultBranch: string | null): readonly ReadOpenPull[] | undefined {
  const pulls: ReadOpenPull[] = [];
  for (const node of nodes) {
    const parsed = parsePullNode(node, defaultBranch);
    if (parsed.kind === "malformed") return undefined;
    if (parsed.kind === "pull") pulls.push(parsed.pull);
  }
  return pulls;
}

function parsePage(data: Fields, errors: readonly Fields[], repository: string): PageResult {
  if (errors.some(refusesChecks)) return { failure: "checks-refused" };
  const repo = record(data.repository);
  if (repo === undefined) {
    return { failure: errors.some((error) => error.type === "FORBIDDEN") ? "forbidden" : "repository-unreadable" };
  }
  if (String(repo.nameWithOwner).toLowerCase() !== repository) return { failure: "repository-mismatch" };
  if (errors.length > 0) return { failure: "read-error" };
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
  const pulls = parsePullList(list.nodes, defaultBranch);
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
  repositories: () => readonly string[];
  ownApp?: number | null;
  intervalMs?: number;
  now?: () => number;
  schedule?: LeaseScheduler;
  onDiagnostic?: (message: string, error?: unknown) => void;
}>;

/** Polls each watched repository's open pull requests every two minutes, one call at a time per repository. */
export class ReadinessOpenPullsLoop {
  readonly #options: OpenPullsLoopOptions;
  readonly #stopping = new AbortController();
  readonly #inFlight = new Map<string, Promise<void>>();
  #cancelTimer: LeaseCancel | undefined;
  #started = false;
  #stopped = false;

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
  }

  #tick(): void {
    if (this.#stopped) return;
    let list: readonly string[] = [];
    try {
      list = this.#options.repositories();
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
    if (!this.#stopped) {
      const schedule = this.#options.schedule ?? defaultSchedule;
      this.#cancelTimer = schedule(this.#options.intervalMs ?? OPEN_PULLS_INTERVAL_MS, () => {
        this.#cancelTimer = undefined;
        this.#tick();
      });
    }
  }

  async #pollRepository(repository: string): Promise<void> {
    try {
      const read = await readRepositoryOpenPulls(this.#options.github, repository, this.#stopping.signal);
      if (this.#stopped || this.#stopping.signal.aborted) return;
      const readAt = new Date((this.#options.now ?? (() => Date.now()))()).toISOString();
      if ("failure" in read) {
        this.#options.store.recordFailure(repository, read.failure, readAt);
        return;
      }
      const ownApp = this.#options.ownApp ?? null;
      this.#options.store.saveRepository(repository, readAt, (existing) =>
        read.pulls.map((pull) => compareOpenPull(existing.get(pull.number), pull, repository, readAt, ownApp).row));
    } catch (error: unknown) {
      if (!this.#stopped) this.#options.onDiagnostic?.(`Open pull requests for ${repository} failed unexpectedly`, error);
    }
  }
}
