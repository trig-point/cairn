import { normalizeRepositoryKey } from "@cairn/contract";
import { GITHUB_GRAPHQL_ENDPOINT } from "@cairn/contract/config";
import { readKeel as parseKeel } from "@cairn/contract/keel";
import { isFinalMergeSnapshot, KEEL_CHANGES_PATH, KEEL_NOT_FOUND, KEEL_REF_NOT_FOUND, REPOSITORY_WORKFLOW_PATH, repositoryWorkflowSchema, sourceSnapshotSchemas, type ExternalRef, type KeelSource, type RefreshResult } from "@cairn/contract/tracked-work";
import type { OwnerAccess } from "./github-access.ts";
import { addContexts, CHECK_ROLLUP_FIELDS, headChecksOf, isQueueCheck, queueStateOf } from "./github-check-runs.ts";
import { GitHubRest, type GitHubRestReply, type GitHubRestResource } from "./github-rest.ts";
import { runsTime, WorkflowRunReads, type RunsTime } from "./github-workflow-runs.ts";
import { LOOKUP_POINTS_SHARE, MAP_POINTS_SHARE, namesRateLimit, readGitHubBody, PR_STATUS_INTERVAL_MS, READINESS_BACKGROUND_POINTS_PERCENT, READINESS_POINTS_PERCENT, REQUEST_TIMEOUT_MS, SECONDARY_LIMIT_MINIMUM_MS, SendGate, STATUS_POINTS_SHARE, type GatedRead } from "./tracked-work-limits.ts";
import { GITHUB_NO_ACCESS } from "@cairn/contract/tracked-work-page";
import { PULL_REQUEST_REF } from "./tracked-work-page.ts";
import { refKey } from "./tracked-work-state.ts";
import { readUnjoined, repositoryNames, type RepositoryNames } from "./repository-names.ts";

/** Every bound not derived from a reply or the caller. One call costs one point at 10 and at 50 aliases, measured Dec 7 2026. */
export const MERGE_READ_CAPS = {
  aliasesPerCall: 50,
  /** The share of a token's own hourly GraphQL limit, as each reply reports it, that this reader may spend. */
  pointsSharePercent: 10,
  /** A send that leaves fewer points than this share of that limit starts the cooldown. */
  reservePercent: 20,
} as const;
export type MergeReadCaps = { -readonly [Name in keyof typeof MERGE_READ_CAPS]: number };

const UNREADABLE = "repository-unreadable";
const MISMATCH = "repository-mismatch";
/** A limit GitHub answered; the gate's own refusal is plain "rate-limited", so only this one counts as an attempt on the PR. */
export const RATE_LIMITED_SENT = "rate-limited-sent";
/** The documented minimum cost of one call, used to guess a send's cost until a reply measures it. */
const MINIMUM_CALL_POINTS = 1;
/** The largest value of GraphQL's 32-bit signed `Int`, the type of `pullRequest(number:)`. */
const GRAPHQL_INT_MAX = 2 ** 31 - 1;
export const READINESS_HEAD_QUERY = `query ReadinessHead($owner: String!, $name: String!, $number: Int!) {
  rateLimit { cost limit remaining resetAt }
  repository(owner: $owner, name: $name) { nameWithOwner pullRequest(number: $number) { headRefOid baseRefName baseRefOid state } }
}`;
export const REVISION =/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const GITHUB_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/u;

export type SendReport = Readonly<{ owner: string; aliases: number; cost: number | null; remaining: number | null; limit: number | null; resetsAt: number | null }>;
type PrRole = "merge" | "pr-status";
/**
 * `terminal` means this role needs no further read while its evidence stays current.
 * `sent` is false when no GitHub call carried the PR, so a failure with it unset says nothing about GitHub.
 */
type PrRead<Role extends PrRole> = Readonly<{ result: RefreshResult<Role>; terminal: boolean; sent: boolean }>;
/** `reads` has one entry per asked PR, keyed by `refKey`; a PR that was not sent comes back failed, never missing. */
type PrReads<Role extends PrRole> = Readonly<{ reads: ReadonlyMap<string, PrRead<Role>>; sends: readonly SendReport[] }>;
export type MergeReads = PrReads<"merge">;
type PrQuery<Role extends PrRole> = Readonly<{
  role: Role;
  parse: (pull: Fields, repositoryRef: ExternalRef, errors: readonly Fields[], readAt: Date) => RefreshResult<Role>;
  terminal: (result: RefreshResult<Role>) => boolean;
}>;

/** The request timeout bounds the number of sends per read. Merge and keel use refreshIntervalMs, and PR status uses its own polling interval. */
export type GitHubMergeReaderOptions = Readonly<{
  access: (owner: string) => Promise<OwnerAccess>;
  /** Owners whose tokens are ready, tried when a URL owner's token cannot see a repository; otherwise, a moved repository stays unreadable. */
  readyOwners?: () => Promise<readonly string[]>;
  refreshIntervalMs: number;
  fetchRequest?: typeof fetch;
  now?: () => Date;
  caps?: Partial<MergeReadCaps>;
  diagnostics?: (message: string) => void;
}>;

/** `record` is false when the failure says nothing about the file: a deferred credential, the budget, a cooldown or an abort. */
type KeelFileRead = Readonly<{ result: RefreshResult<"keel">; record: boolean }>;
type KeelAndWorkflowRead = KeelFileRead & Readonly<{ workflow?: RefreshResult<"workflow"> }>;

/** `owner` reads it now; `origin` is the URL owner every read queries by, so GitHub follows a transfer; `tried` are the owners already asked. */
type Target = Readonly<{ ref: ExternalRef; owner: string; origin: string; tried: readonly string[]; repository: string; number: number; priority: number; linked?: Linked | undefined }>;
/** A renamed repository: GitHub's answer has to carry this number, and is filed under `first`. */
type Linked = Readonly<{ githubId: number; first: string }>;
/** `resetsAt` names the hourly window the spend belongs to, as its reply reports it. */
type Spend = { points: number; resetsAt: number | null; share: PointsShare | undefined };
/** Reads held to their own part of the reader's points share, or to the readiness ledger's own share outside it. */
type BoardPointsShare = "status" | "map" | "lookup";
type ReadinessPointsShare = "readiness" | "readiness-background";
type FreshSlot = boolean | "background";
type PointsShare = BoardPointsShare | ReadinessPointsShare;
const SUB_SHARES: Readonly<Record<BoardPointsShare, number>> = { status: STATUS_POINTS_SHARE, map: MAP_POINTS_SHARE, lookup: LOOKUP_POINTS_SHARE };
const isReadinessShare = (share: PointsShare | undefined): share is ReadinessPointsShare =>
  share === "readiness" || share === "readiness-background";
/** `refused` is terminal (no access, or a rejected credential generation); `deferred` is temporary (an unchecked row or an unreadable vault). */
type Resolved = Readonly<{ kind: "ready"; token: string; generation: string }> | Readonly<{ kind: "refused" | "deferred"; reason: string }>;
/** One owner's key as read from the vault, with the generation it was saved under. */
export type ReadKey = Extract<Resolved, { kind: "ready" }>;
export type AccessDecision = Readonly<{ kind: "allowed" }> | Exclude<Resolved, { kind: "ready" }>;
type Fields = Record<string, unknown>;
type OwnerState = Readonly<{ gated: GatedRead; access: Resolved }>;
/** Vault answers for one read: each owner's access and the ready owners are queried once, since each query can launch a Keychain process. */
type Lookup = Readonly<{ access: (owner: string) => Promise<Resolved>; readyOwners: () => Promise<readonly string[]> }>;
type Failure = Extract<RefreshResult<"merge">, { outcome: "failed" }>;
/** One query of a single alias. */
export type SingleCall = Readonly<{ query: string; variables: Fields }>;
/** `record` is false when the failure says nothing about what was asked, as for `KeelFileRead`. */
export type SingleReply = Readonly<{ failure: string; record: boolean }> | Readonly<{ data: Fields; errors: Fields[]; readAt: Date }>;
export type RepositoryRelease = Readonly<{ id: string; isDraft: boolean; isPrerelease: boolean; publishedAt: string | null; commitOid: string | null }>;
export type RepositoryReleasesRead = Readonly<{ outcome: "read"; presentRepository: string; defaultOid: string | null; hasNextPage: boolean; releases: readonly RepositoryRelease[]; readAt: string }>
  | Readonly<{ outcome: "failed"; failure: string; readAt: string; record: boolean }>;

/**
 * Reads the merge state of pull requests through GitHub's GraphQL API, one alias per PR and one owner per call.
 * Each owner has a board send slot and a separate slot for fresh reads. Every failure comes back as a `failed` result for each PR it touched, and a PR is only `absent` when GitHub reports it missing inside a visible repository.
 */
export class GitHubMergeReader {
  readonly #access: GitHubMergeReaderOptions["access"];
  readonly #readyOwners: () => Promise<readonly string[]>;
  readonly #fetch: typeof fetch;
  readonly #now: () => Date;
  readonly #caps: MergeReadCaps;
  readonly #unknownQueueTitles = new Set<string>();
  readonly #diagnostics: (message: string) => void;
  #requestBudgetIntervalMs: () => number;
  readonly #gates = new Map<string, SendGate>();
  readonly #deniedGeneration = new Map<string, string>();
  readonly #rest: GitHubRest;
  readonly #workflowRuns: WorkflowRunReads;
  readonly #readableRepositories = new Map<string, Readonly<{ generation: string; repositories: Set<string> }>>();
  /** `origin/repository` to the owner whose token read it, for that token's credential generation. */
  readonly #moves = new Map<string, Readonly<{ owner: string; generation: string }>>();
  readonly #spent = new Map<string, Spend[]>();
  readonly #hourlyPoints = new Map<string, Readonly<{ limit: number; resetsAt: number }>>();
  #tail: Promise<unknown> = Promise.resolve();
  #names: () => RepositoryNames = () => repositoryNames();
  /** Per owner, settles once every send in line so far has freed the slot. */
  readonly #slots = new Map<string, Promise<unknown>>();

  readonly #freshSlots = new Map<string, Promise<unknown>>();
  readonly #backgroundSlots = new Map<string, Promise<unknown>>();

  constructor(options: GitHubMergeReaderOptions) {
    this.#access = options.access;
    this.#readyOwners = options.readyOwners ?? (() => Promise.resolve([]));
    this.#fetch = options.fetchRequest ?? fetch;
    this.#now = options.now ?? (() => new Date());
    this.#rest = new GitHubRest(this.#fetch, this.#now);
    this.#workflowRuns = new WorkflowRunReads(this.#rest, this.#now);
    this.#caps = { ...MERGE_READ_CAPS, ...options.caps };
    this.#diagnostics = options.diagnostics ?? (() => undefined);
    const first = options.refreshIntervalMs;
    this.#requestBudgetIntervalMs = () => first;
    if (!Number.isFinite(first) || first <= 0) throw new RangeError("The poll interval must be a positive number");
  }

  /** Apply the budget floor so faster local Settings polls do not squeeze GitHub's reads. */
  followRefreshInterval(intervalMs: () => number, budgetFloorMs = 0): void {
    this.#requestBudgetIntervalMs = () => Math.max(intervalMs(), budgetFloorMs);
  }

  /** The links are stored with Tracked work, which may open after this reader. */
  followRepositoryNames(names: () => RepositoryNames): void {
    this.#names = names;
  }

  names(): RepositoryNames {
    return this.#names();
  }

  async hasReadyOwner(): Promise<boolean> {
    return (await this.#readyOwners()).length > 0;
  }

  /** The number of the repository that answers to exactly this name, asked with the present owner's key; undefined when GitHub cannot say. */
  async repositoryNumber(repository: string, presentRepository: string, signal: AbortSignal): Promise<number | undefined> {
    const [owner, name] = repository.toLowerCase().split("/") as [string, string];
    const reply = await this.sendCall(presentRepository.toLowerCase().split("/")[0]!, { query: NUMBER_QUERY, variables: { owner, name } }, signal, "lookup");
    if ("failure" in reply || reply.errors.length > 0) return undefined;
    const number = record(reply.data.repository)?.databaseId;
    return Number.isSafeInteger(number) ? number as number : undefined;
  }

  /**
   * `refs` are in priority order, highest first: the points share goes to the earlier PRs and the later ones fail as over budget.
   * A `knownWindowOnly` read never sends the call that learns an owner's points window, checked when each chunk is about to go.
   */
  readMerges(refs: readonly ExternalRef[], signal: AbortSignal, knownWindowOnly = false): Promise<MergeReads> {
    return this.#readPrs({ role: "merge", parse: interpretMerge, terminal: isTerminal }, refs, signal, knownWindowOnly);
  }

  readPrStatuses(refs: readonly ExternalRef[], signal: AbortSignal): Promise<PrReads<"pr-status">> {
    return this.#readPrs({ role: "pr-status", parse: (pull, repository, errors, readAt) => interpretStatus(pull, repository, errors, readAt, (title) => {
      if (this.#unknownQueueTitles.has(title)) return;
      this.#unknownQueueTitles.add(title);
      this.#diagnostics(`Unknown merge queue check title: ${title}`);
    }), terminal: (result) => result.outcome === "read" && result.snapshot.state === "merged" }, refs, signal, false);
  }

  #readPrs<Role extends PrRole>(query: PrQuery<Role>, refs: readonly ExternalRef[], signal: AbortSignal, knownWindowOnly: boolean): Promise<PrReads<Role>> {
    const run = this.#tail.then(() => this.#run(query, refs, signal, knownWindowOnly));
    this.#tail = run.catch(() => undefined);
    return settledOnAbort(run, signal, () => ({ reads: new Map(refs.map((ref) => [refKey(ref), { result: failed("aborted", this.#now()), terminal: false, sent: false }])), sends: [] }));
  }

  /** An owner's access, from its Settings vault row and any credential generation GitHub rejected; a sweep also rechecks the latter before it sends. */
  async accessDecision(owner: string): Promise<AccessDecision> {
    const access = await this.#resolveAccess(owner);
    return access.kind === "ready" ? { kind: "allowed" } : access;
  }

  /** The owner's key for one `sendCall`, or why there is none. */
  keyFor(owner: string): Promise<Resolved> {
    return this.#resolveAccess(owner.toLowerCase());
  }

  /**
   * A repository's present name, asked with each other ready owner's key until one answers. GitHub follows a move only
   * for a key that may see the repository, and nothing but the name is read with those keys.
   */
  async readNameThroughOtherOwners(repository: string, signal: AbortSignal): Promise<string | undefined> {
    const [owner, name] = repository.toLowerCase().split("/") as [string, string];
    for (const candidate of await this.#readyOwners()) {
      if (signal.aborted) break;
      if (candidate.toLowerCase() === owner) continue;
      const reply = await this.sendCall(candidate, { query: NAME_QUERY, variables: { owner, name } }, signal, "map");
      if ("failure" in reply || reply.errors.length > 0) continue;
      const found = normalizeRepositoryKey(String(record(reply.data.repository)?.nameWithOwner));
      // The same name means it has not moved; the owner's key only cannot see it.
      if (found !== undefined) return found === `${owner}/${name}` ? undefined : found;
    }
    return undefined;
  }

  readKeelAndWorkflow(source: KeelSource, signal: AbortSignal): Promise<KeelAndWorkflowRead> {
    const run = this.#tail.then(() => this.#readKeelFile(source, signal));
    this.#tail = run.catch(() => undefined);
    return settledOnAbort(run, signal, () => ({ result: failed("aborted", this.#now()), record: false }));
  }

  async #readKeelFile(source: KeelSource, signal: AbortSignal): Promise<KeelAndWorkflowRead> {
    const asked = this.#presentSource(source);
    const [owner, name] = asked.source.repository.toLowerCase().split("/") as [string, string];
    const reply = await this.sendCall(owner, { query: KEEL_QUERY, variables: { owner, name, expression: keelExpression(source), revision: keelRevision(source) } }, signal);
    if ("failure" in reply) return { result: failed(reply.failure, this.#now()), workflow: failed(reply.failure, this.#now()), record: reply.record };
    const errorsOf = (field: string, revision: string) => reply.errors.filter((error) => !Array.isArray(error.path) || error.path.length < 2 || error.path[1] === field || error.path[1] === revision);
    return { result: interpretKeel(asked.source, reply.data.repository, errorsOf("object", "revision"), reply.readAt, asked.githubId),
      workflow: interpretWorkflow(asked.source.repository, reply.data.repository, errorsOf("workflow", "defaultRevision"), reply.readAt, asked.githubId), record: true };
  }

  async readRepositoryWorkflow(repository: string, signal: AbortSignal): Promise<Readonly<{ result: RefreshResult<"workflow">; record: boolean }>> {
    const link = this.#names().linkOf(repository);
    const present = link?.present ?? repository;
    const [owner, name] = present.toLowerCase().split("/") as [string, string];
    const reply = await this.sendCall(owner, { query: WORKFLOW_QUERY, variables: { owner, name } }, signal);
    return "failure" in reply ? { result: failed(reply.failure, this.#now()), record: reply.record }
      : { result: interpretWorkflow(present, reply.data.repository, reply.errors, reply.readAt, link?.githubId), record: true };
  }

  async readRepositoryReleases(repository: string, signal: AbortSignal): Promise<RepositoryReleasesRead> {
    const link = this.#names().linkOf(repository), present = (link?.present ?? repository).toLowerCase(), [owner, name] = present.split("/") as [string, string];
    const reply = await this.sendCall(owner, { query: RELEASES_QUERY, variables: { owner, name } }, signal);
    return "failure" in reply ? { outcome: "failed", failure: reply.failure, readAt: this.#now().toISOString(), record: reply.record }
      : interpretReleases(present, reply.data.repository, reply.errors, reply.readAt, link?.githubId);
  }
  compareCommits(repository: string, base: string, head: string, page: number, perPage: number, signal: AbortSignal): Promise<GitHubRestReply> {
    const present = this.#names().present(repository).toLowerCase();
    return !REVISION.test(base) || !REVISION.test(head) ? Promise.resolve({ failure: "invalid-commit" })
      : this.#readRest(present.split("/")[0]!, "contents", `/repos/${present}/compare/${base}...${head}?per_page=${perPage}&page=${page}`, signal, false);
  }

  /**
   * Several plans as they are now, in one call per repository owner that waits for no queued read. Each answer is
   * parsed when it is called, so the caller can time that work.
   */
  async readPlansNow(sources: readonly KeelSource[], signal: AbortSignal): Promise<readonly (() => RefreshResult<"keel">)[]> {
    const plans = new Map<KeelSource, () => RefreshResult<"keel">>();
    const present = sources.map((given) => ({ given, ...this.#presentSource(given) }));
    await Promise.all([...Map.groupBy(present, ({ source }) => source.repository.toLowerCase().split("/")[0]!)].map(async ([owner, asked]) => {
      const reply = await this.sendCall(owner, plansCall(owner, asked.map(({ source }) => source)), signal);
      for (const [index, { given, source, githubId }] of asked.entries()) {
        plans.set(given, () => "failure" in reply ? failed(reply.failure, this.#now())
          : interpretKeel(source, reply.data[`plan${index}`], reply.errors.filter((error) => Array.isArray(error.path) && error.path[0] === `plan${index}`), reply.readAt, githubId));
      }
    }));
    return sources.map((source) => plans.get(source)!);
  }

  #presentSource(source: KeelSource): Readonly<{ source: KeelSource; githubId: number | undefined }> {
    const link = this.#names().linkOf(source.repository);
    return { source: link === undefined ? source : { ...source, repository: link.present }, githubId: link?.githubId };
  }

  /**
   * One call for one owner that waits only for the owner's send slot, not for queued reads. It has its own gated read,
   * so a repository refusal fails here and never latches the owner's merge reads. A rate limit or a rejected credential
   * still reaches the owner's shared gate.
   */
  sendCall(owner: string, call: SingleCall, signal: AbortSignal, share?: PointsShare, held?: ReadKey, fresh: FreshSlot | "verify" = false): Promise<SingleReply> {
    const key = owner.toLowerCase();
    const send = async (): Promise<SingleReply> => {
      // Resolved inside the slot, so a credential rejected by the send ahead is not sent again.
      const access = held ?? await this.#resolveAccess(key);
      if (held !== undefined && this.#deniedGeneration.get(key) === held.generation) return { failure: GITHUB_NO_ACCESS, record: true };
      if (access.kind !== "ready") return { failure: access.reason, record: access.kind === "refused" };
      const gated: GatedRead = { refusal: null };
      const refusal = this.#gateFor(key).admit(gated, () => signal.aborted ? "aborted" : this.#overBudget(key, 0, 0, share));
      if (refusal !== null) return { failure: refusal, record: false };
      const posted = await this.#metered(key, async () => {
        const reply = await this.#post(key, access, gated, { ...call, aliases: 1 }, signal);
        return { reply, report: "failure" in reply ? null : reply.report };
      }, share);
      return "failure" in posted.reply ? { failure: posted.reply.failure, record: posted.reply.failure !== "aborted" } : posted.reply;
    };
    const aborted = (): SingleReply => ({ failure: "aborted", record: false });
    return fresh === "verify" ? send() : this.#inSlot(key, signal, send, aborted, this.#slotsFor(fresh));
  }

  /** GitHub's REST answer for one branch, sent in the owner's send slot. */
  readBranch(repository: string, branch: string, signal: AbortSignal): Promise<GitHubRestReply> {
    return this.#readRest(repository.split("/")[0]!, "branches", `/repos/${repository}/branches/${encodeURIComponent(branch)}`, signal, false);
  }

  /** Final verification uses the readiness share and skips the queues to preserve its deadline. */
  verifyPullHead(owner: string, call: SingleCall, signal: AbortSignal, share: ReadinessPointsShare = "readiness"): Promise<SingleReply> {
    return this.sendCall(owner, call, signal, share, undefined, "verify");
  }

  /** Live source reads use the readiness share, share cooldown with the board, and use a separate slot. */
  freshSource(owner: string, signal: AbortSignal, share: ReadinessPointsShare = "readiness") {
    const slot = share === "readiness-background" ? "background" : true;
    return {
      readBranch: (repository: string, branch: string) =>
        this.#readRest(owner, "branches", `/repos/${repository}/branches/${encodeURIComponent(branch)}`, signal, slot),
      query: (call: SingleCall) => this.sendCall(owner, call, signal, share, undefined, slot),
      readRulesets: (repository: string) => this.#readRest(owner, "rulesets", `/repos/${repository}/rulesets`, signal, slot),
      rest: (path: string) => this.#readRest(owner, path.includes("/compare/") || path.includes("/contents/") ? "contents" : "actions", path, signal, slot),
    };
  }

  #slotsFor(fresh: FreshSlot) {
    if (fresh === "background") return this.#backgroundSlots;
    return fresh ? this.#freshSlots : this.#slots;
  }

  #readRest(owner: string, resource: GitHubRestResource, path: string, signal: AbortSignal, fresh: FreshSlot): Promise<GitHubRestReply> {
    owner = owner.toLowerCase();
    return this.#inSlot<GitHubRestReply>(owner, signal, async () => {
      const access = await this.#resolveAccess(owner);
      if (access.kind !== "ready") return { failure: access.reason };
      if (signal.aborted) return { failure: "aborted" };
      const held = this.#rest.held(owner, resource);
      if (held !== undefined) return { failure: held };
      return this.#rest.get(owner, access.token, resource, path, AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]));
    }, () => ({ failure: "aborted" }), this.#slotsFor(fresh));
  }

  /**
   * Runs `send` when the owner's slot is free, first come first served, and frees it however `send` ends.
   * An abort while waiting returns `aborted` immediately, and the senders behind still wait for the one holding the slot.
   */
  async #inSlot<Result>(owner: string, signal: AbortSignal, send: () => Promise<Result>, aborted: () => Result, slots = this.#slots): Promise<Result> {
    const ahead = slots.get(owner) ?? Promise.resolve();
    const held = Promise.withResolvers<void>();
    slots.set(owner, ahead.then(() => held.promise));
    const run = async () => {
      try {
        await settledOnAbort(ahead, signal, () => undefined);
        return signal.aborted ? aborted() : await send();
      } finally {
        held.resolve();
      }
    };
    const sending = run();
    return slots === this.#slots ? sending : settledOnAbort(sending, signal, aborted);
  }

  async #run<Role extends PrRole>(query: PrQuery<Role>, refs: readonly ExternalRef[], signal: AbortSignal, knownWindowOnly: boolean): Promise<PrReads<Role>> {
    const reads = new Map<string, PrRead<Role>>();
    const sends: SendReport[] = [];
    const fail = (ref: ExternalRef, reason: string, sent = false): void => void reads.set(refKey(ref), { result: failed(reason, this.#now()), terminal: false, sent });
    const lookup = this.#lookup();
    const queues = await this.#queueTargets(refs, fail, lookup, signal);
    const owners = new Map<string, OwnerState>();
    const sentToOwner = new Map<string, number>();
    let sent = 0;
    const time = runsTime();
    for (let next = takeChunk(queues, this.#caps.aliasesPerCall); next !== undefined; next = takeChunk(queues, this.#caps.aliasesPerCall)) {
      const { owner, chunk } = next;
      const state = owners.get(owner) ?? await this.#ownerState(owner, lookup, signal);
      if (state === null) {
        for (const target of chunk) fail(target.ref, "aborted");
        continue;
      }
      owners.set(owner, state);
      const { gated, access } = state;
      const refusal = await this.#inSlot(owner, signal, async () => {
        // Since this read looked up its access, a single call may have had the credential rejected.
        const refused = this.#gateFor(owner).admit(gated, () => signal.aborted ? "aborted" : access.kind === "ready" && this.#deniedGeneration.get(owner) === access.generation ? GITHUB_NO_ACCESS : knownWindowOnly && !this.#windowKnown(owner) ? "points-window-unknown" : this.#overBudget(owner, sent, sentToOwner.get(owner) ?? 0, query.role === "pr-status" ? "status" : undefined));
        if (refused !== null || access.kind !== "ready") return refused ?? GITHUB_NO_ACCESS;
        sent++;
        sentToOwner.set(owner, (sentToOwner.get(owner) ?? 0) + 1);
        const report = await this.#sendChunk(query, owner, access, gated, chunk, signal, reads, time);
        if (report !== null) sends.push(report);
        return null;
      }, () => "aborted");
      if (refusal !== null) {
        // A retry that could not proceed leaves the first read's failure.
        for (const target of chunk) if (!reads.has(refKey(target.ref))) fail(target.ref, refusal);
        await this.#queueRetries(queues, chunk, reads, lookup, signal, refusal);
        continue;
      }
      await this.#queueRetries(queues, chunk, reads, lookup, signal, null);
    }
    return { reads, sends };
  }

  #lookup(): Lookup {
    const accesses = new Map<string, Promise<Resolved>>();
    let ready: Promise<readonly string[]> | undefined;
    return {
      access: (owner) => accesses.get(owner) ?? (accesses.set(owner, this.#resolveAccess(owner)), accesses.get(owner)!),
      readyOwners: () => ready ??= this.#readyOwners(),
    };
  }

  /** Each parsed ref waiting under the owner whose token reads it first; a ref that does not parse fails at once. */
  async #queueTargets(refs: readonly ExternalRef[], fail: (ref: ExternalRef, reason: string, sent?: boolean) => void, lookup: Lookup, signal: AbortSignal): Promise<Map<string, Target[]>> {
    const queues = new Map<string, Target[]>();
    // Reading the names parses the stored review answer, so once for all of them.
    const names = this.#names();
    for (const [priority, ref] of refs.entries()) {
      const unjoined = readUnjoined(ref.externalId);
      const parsed = parseTarget(ref, priority, names);
      // A refused number counts as read, so its row says why.
      if (unjoined?.why === "mismatch") fail(ref, MISMATCH, true);
      else if (unjoined !== undefined) fail(ref, "repository-unconfirmed");
      else if (parsed === null) fail(ref, "ref-unreadable");
      else enqueue(queues, await this.#withLearnedMove(parsed, lookup, signal));
    }
    return queues;
  }

  /** The owner's access and gate state for one read, or null if the read is aborted before the owner is asked. */
  async #ownerState(owner: string, lookup: Lookup, signal: AbortSignal): Promise<OwnerState | null> {
    if (signal.aborted) return null;
    const access = await lookup.access(owner);
    return { gated: { refusal: access.kind === "ready" ? null : access.reason }, access };
  }

  /** Sends one chunk, records its points, and stores each PR's outcome in `reads`. */
  async #sendChunk<Role extends PrRole>(query: PrQuery<Role>, owner: string, access: Extract<Resolved, { kind: "ready" }>, gated: GatedRead, chunk: readonly Target[], signal: AbortSignal, reads: Map<string, PrRead<Role>>, time: RunsTime): Promise<SendReport | null> {
    const outcome = await this.#metered(owner, () => this.#send(query, owner, access, gated, chunk, signal, time), query.role === "pr-status" ? "status" : undefined);
    for (const target of chunk) {
      const result = outcome.results.get(refKey(target.ref)) ?? failed("no-outcome", this.#now());
      this.#learnMove(target, result, access.generation);
      if (reads.has(refKey(target.ref)) && !supersedes(result)) continue;
      reads.set(refKey(target.ref), { result, terminal: query.terminal(result), sent: true });
    }
    return outcome.report;
  }

  /** A target whose repository moved reads under the owner that last saw it, as long as that owner still uses the credential that saw it. */
  async #withLearnedMove(target: Target, lookup: Lookup, signal: AbortSignal): Promise<Target> {
    const key = `${target.origin}/${target.repository}`;
    const move = this.#moves.get(key);
    // A renamed repository is read by its present owner only.
    if (move === undefined || target.linked !== undefined || signal.aborted) return target;
    const access = await lookup.access(move.owner);
    if (access.kind === "ready" && access.generation === move.generation) return { ...target, owner: move.owner, tried: [move.owner] };
    this.#moves.delete(key);
    return target;
  }

  #learnMove(target: Target, result: RefreshResult<PrRole>, generation: string): void {
    const key = `${target.origin}/${target.repository}`;
    if (target.owner !== target.origin && (result.outcome === "read" || result.outcome === "absent")) this.#moves.set(key, { owner: target.owner, generation });
    // Only a failure under the learned owner means the move is gone; the move already accounts for the URL owner failing.
    else if (result.outcome === "failed" && (result.failure === UNREADABLE || result.failure === MISMATCH) && this.#moves.get(key)?.owner === target.owner) this.#moves.delete(key);
  }

  /** A refusal stops only its owner; retries continue to the next ready owner unless the whole read is stopped. */
  async #queueRetries(queues: Map<string, Target[]>, chunk: readonly Target[], reads: ReadonlyMap<string, PrRead<PrRole>>, lookup: Lookup, signal: AbortSignal, refusal: string | null): Promise<void> {
    if (refusal === "aborted" || refusal === "request-budget") return;
    for (const retry of await this.#retries(chunk, reads, lookup, signal)) enqueue(queues, retry);
  }

  /** For each PR whose repository its owner's token could not see, the same PR aimed at the next ready owner not yet asked. */
  async #retries(chunk: readonly Target[], reads: ReadonlyMap<string, PrRead<PrRole>>, lookup: Lookup, signal: AbortSignal): Promise<Target[]> {
    const retries: Target[] = [];
    if (signal.aborted) return retries;
    for (const target of chunk) {
      const result = reads.get(refKey(target.ref))?.result;
      if (result?.outcome !== "failed" || result.failure !== UNREADABLE || target.linked !== undefined) continue;
      for (const candidate of await lookup.readyOwners()) {
        const owner = candidate.toLowerCase();
        if (target.tried.includes(owner) || (await lookup.access(owner)).kind !== "ready") continue;
        retries.push({ ...target, owner, tried: [...target.tried, owner] });
        break;
      }
    }
    return retries;
  }

  /** Runs one send and books its points against the owner's budget: the estimate while it runs, the measured cost after. */
  async #metered<Outcome extends Readonly<{ report: SendReport | null }>>(owner: string, send: () => Promise<Outcome>, share?: PointsShare): Promise<Outcome> {
    const spend: Spend = { points: this.#estimate(owner, share), resetsAt: this.#hourlyPoints.get(owner)?.resetsAt ?? null, share };
    this.#spent.set(owner, [...this.#spent.get(owner) ?? [], spend]);
    const outcome = await send();
    if (outcome.report !== null) {
      const { cost, limit, resetsAt } = outcome.report;
      spend.points = cost ?? spend.points;
      spend.resetsAt = resetsAt ?? spend.resetsAt;
      if (limit !== null && resetsAt !== null) {
        this.#hourlyPoints.set(owner, { limit, resetsAt });
      }
    }
    return outcome;
  }

  /** The credential and its vault generation, or why this owner is refused with no GitHub call. */
  async #resolveAccess(owner: string): Promise<Resolved> {
    const access = await this.#access(owner);
    if (access.kind === "unreadable") return { kind: "deferred", reason: "access-unreadable" };
    if (access.kind === "unchecked") return { kind: "deferred", reason: "access-unchecked" };
    if (access.kind !== "ready") return { kind: "refused", reason: GITHUB_NO_ACCESS };
    const denied = this.#deniedGeneration.get(owner);
    if (denied === access.generation) return { kind: "refused", reason: GITHUB_NO_ACCESS };
    if (denied !== undefined) this.#deniedGeneration.delete(owner);
    return { kind: "ready", token: access.token, generation: access.generation };
  }

  /** The costliest call this pool has measured in the last hour, or the documented minimum. */
  #estimate(owner: string, share?: PointsShare): number {
    const recent = this.#recent(owner);
    const matching = isReadinessShare(share)
      ? recent.filter((spend) => spend.share === share)
      : recent.filter((spend) => !isReadinessShare(spend.share));
    return estimateCost(matching);
  }

  /** What this owner's token spent in the window the latest reply named, until that window's reset passes. */
  #recent(owner: string): Spend[] {
    const window = this.#hourlyPoints.get(owner);
    const current = window !== undefined && this.#now().getTime() < window.resetsAt ? window.resetsAt : null;
    const recent = current === null ? [] : (this.#spent.get(owner) ?? []).filter((spend) => spend.resetsAt === current);
    this.#spent.set(owner, recent);
    return recent;
  }

  #gateFor(owner: string): SendGate {
    const gate = this.#gates.get(owner) ?? new SendGate(this.#now);
    this.#gates.set(owner, gate);
    return gate;
  }

  /** The PR repositories this owner's credential generation has been seen to read, which absence needs first. */
  #readable(owner: string, generation: string): Set<string> {
    const known = this.#readableRepositories.get(owner);
    if (known?.generation === generation) return known.repositories;
    const repositories = new Set<string>();
    this.#readableRepositories.set(owner, { generation, repositories });
    return repositories;
  }

  /** True while a reply has reported this owner's hourly window and it has not reset. */
  #windowKnown(owner: string): boolean {
    const window = this.#hourlyPoints.get(owner);
    return window !== undefined && this.#now().getTime() < window.resetsAt;
  }

  #overBudget(owner: string, sent: number, sentToOwner: number, held?: PointsShare): string | null {
    const interval = held === "status" ? PR_STATUS_INTERVAL_MS : this.#requestBudgetIntervalMs();
    if (sent >= Math.max(1, Math.floor(interval / REQUEST_TIMEOUT_MS))) return "request-budget";
    const window = this.#hourlyPoints.get(owner);
    // A token's limit is known only from a reply, so a read sends one call per owner to learn it before it spends a share.
    if (window === undefined || this.#now().getTime() >= window.resetsAt) return sentToOwner === 0 ? null : "points-budget";
    return overPointsBudget(window.limit, this.#caps.pointsSharePercent, this.#recent(owner), held) ? "points-budget" : null;
  }

  async #send<Role extends PrRole>(query: PrQuery<Role>, owner: string, access: Extract<Resolved, { kind: "ready" }>, gated: GatedRead, chunk: readonly Target[], signal: AbortSignal, time: RunsTime): Promise<Readonly<{ results: ReadonlyMap<string, RefreshResult<Role>>; report: SendReport | null }>> {
    const posted = await this.#post(owner, access, gated, { query: queryFor(chunk.length, query.role), variables: variablesFor(chunk[0]!.origin, chunk), aliases: chunk.length }, signal, time);
    if ("failure" in posted) return { results: new Map(chunk.map((target) => [refKey(target.ref), failed(posted.failure, this.#now())])), report: null };
    const { data, errors, report, readAt } = posted;
    const answered = chunk.map((target, index) => [target, interpret(query, target, data[`pr${index}`], errors.filter((error) => Array.isArray(error.path) && error.path[0] === `pr${index}`), readAt)] as const);
    const readable = this.#readable(owner, access.generation);
    for (const [target, result] of answered) if (result.outcome === "read") readable.add(`${target.owner}/${target.repository}`);
    const results = new Map(answered.map(([target, result]) => [refKey(target.ref),
      result.outcome === "absent" && !readable.has(`${target.owner}/${target.repository}`) ? failed("absence-unconfirmed", readAt) : result]));
    return { results, report };
  }

  /**
   * One GraphQL call through the owner's gate. Rate limits start the owner's cooldown and a 401 rejects the owner's
   * credential generation; every other refusal comes back as a failure and changes no gate, so one repository's refusal
   * never stops reads of another.
   */
  async #post(owner: string, access: Extract<Resolved, { kind: "ready" }>, gated: GatedRead, request: Readonly<{ query: string; variables: Fields; aliases: number }>, signal: AbortSignal, time: RunsTime = runsTime()): Promise<Readonly<{ failure: string }> | Readonly<{ data: Fields; errors: Fields[]; report: SendReport; readAt: Date }>> {
    const gate = this.#gateFor(owner);
    let response: Response;
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
    try {
      response = await this.#fetch(GITHUB_GRAPHQL_ENDPOINT, {
        method: "POST",
        headers: { authorization: `Bearer ${access.token}`, accept: "application/vnd.github+json", "content-type": "application/json" },
        body: JSON.stringify({ query: request.query, variables: request.variables }),
        redirect: "error",
        signal: requestSignal,
      });
    } catch {
      return { failure: signal.aborted ? "aborted" : "unreachable" };
    }
    // GitHub's order: an exhausted primary limit waits for its reset; any other limit waits Retry-After, at least the minimum.
    if (response.headers.get("x-ratelimit-remaining") === "0") {
      const reset = Number(response.headers.get("x-ratelimit-reset"));
      gate.coolDown(gated, reset > 0 ? reset * 1000 : null);
      return { failure: RATE_LIMITED_SENT };
    }
    const retryAfter = Number(response.headers.get("retry-after"));
    const secondaryUntil = this.#now().getTime() + Math.max(retryAfter > 0 ? retryAfter * 1000 : 0, SECONDARY_LIMIT_MINIMUM_MS);
    // Read before the body so an interrupted body cannot let the next chunk send; 401 and 5xx keep their own paths.
    if (response.status === 429 || (retryAfter > 0 && (response.status === 200 || response.status === 403))) {
      gate.coolDown(gated, secondaryUntil);
      return { failure: RATE_LIMITED_SENT };
    }
    const decoded = await readGraphqlBody(response, requestSignal, () => gate.coolDown(gated, secondaryUntil));
    const body = "body" in decoded ? decoded.body : undefined;
    const reply = record(body) ?? {};
    const errors = Array.isArray(reply.errors) ? reply.errors.map((error) => record(error) ?? {}) : [];
    const data = record(reply.data);
    const limit = record(data?.rateLimit);
    if (response.status === 401) {
      this.#deniedGeneration.set(owner, access.generation);
      gate.latch(gated, GITHUB_NO_ACCESS);
      return { failure: GITHUB_NO_ACCESS };
    }
    const limited = response.status === 403 && ("error" in decoded || ("text" in decoded && namesRateLimit(decoded.text)))
      || [reply, ...errors].some((error) => error.type === "RATE_LIMITED" || namesRateLimit(error.message));
    if (limited) {
      gate.coolDown(gated, secondaryUntil);
      return { failure: RATE_LIMITED_SENT };
    }
    if (!response.ok) return { failure: `http-${response.status}` };
    if (data === undefined) return { failure: "malformed-response" };
    const readAt = this.#now();
    const report: SendReport = { owner, aliases: request.aliases, cost: count(limit?.cost), remaining: count(limit?.remaining), limit: count(limit?.limit),
      resetsAt: resetTime(limit?.resetAt) };
    if (report.remaining !== null && report.limit !== null && report.remaining < report.limit * this.#caps.reservePercent / 100) {
      gate.coolDown(gated, report.resetsAt);
    }
    await this.#workflowRuns.addTo(owner, access.token, data, errors, time, signal);
    return { data, errors, report, readAt };
  }
}

function estimateCost(spends: readonly Spend[]): number {
  return Math.max(MINIMUM_CALL_POINTS, ...spends.map((spend) => spend.points));
}

function overPointsBudget(limit: number, sharePercent: number, recent: readonly Spend[], held: PointsShare | undefined): boolean {
  if (isReadinessShare(held)) {
    const spends = recent.filter((spend) => isReadinessShare(spend.share));
    const cost = estimateCost(spends.filter((spend) => spend.share === held));
    if (spends.reduce((total, spend) => total + spend.points, cost) > limit * READINESS_POINTS_PERCENT / 100) return true;
    return held === "readiness-background"
      && spends.reduce((total, spend) => total + (spend.share === "readiness-background" ? spend.points : 0), cost) > limit * READINESS_BACKGROUND_POINTS_PERCENT / 100;
  }
  const spends = recent.filter((spend) => !isReadinessShare(spend.share));
  const cost = estimateCost(spends);
  const share = limit * sharePercent / 100;
  // Every other read leaves the lookups' part free, spent or not.
  if (held !== "lookup" && spends.reduce((total, spend) => total + (spend.share === "lookup" ? 0 : spend.points), cost) > share * (1 - LOOKUP_POINTS_SHARE)) return true;
  return held !== undefined && spends.reduce((total, spend) => total + (spend.share === held ? spend.points : 0), cost) > share * SUB_SHARES[held];
}

async function readGraphqlBody(response: Response, signal: AbortSignal, assumeLimit: () => void) {
  const forbidden = response.status === 403;
  if (forbidden && signal.aborted) {
    assumeLimit();
    return { error: signal.reason as unknown };
  }
  if (forbidden) signal.addEventListener("abort", assumeLimit, { once: true });
  try {
    return await readGitHubBody(response);
  } finally {
    if (forbidden) signal.removeEventListener("abort", assumeLimit);
  }
}

/** A retry's answer replaces the first read's failure only when it settles the PR or names another owner for the repository. */
function supersedes(result: RefreshResult<PrRole>): boolean {
  return result.outcome !== "failed" || result.failure === MISMATCH;
}

function isTerminal(result: RefreshResult<"merge">): boolean {
  return result.outcome === "read" && isFinalMergeSnapshot(result.snapshot);
}

/** Keeps each queue in priority order; `takeChunk` reads from the first entry. */
function enqueue(queues: Map<string, Target[]>, target: Target): void {
  const waiting = queues.get(target.owner) ?? [];
  const at = waiting.findIndex((other) => other.priority > target.priority);
  queues.set(target.owner, at === -1 ? [...waiting, target] : [...waiting.slice(0, at), target, ...waiting.slice(at)]);
}

/** The next chunk of the owner whose first waiting PR has the highest priority, so priority holds across owners; one call queries one `origin`. */
function takeChunk(queues: ReadonlyMap<string, Target[]>, size: number): Readonly<{ owner: string; chunk: Target[] }> | undefined {
  const waiting = [...queues].filter(([, targets]) => targets.length > 0).sort(([, left], [, right]) => left[0]!.priority - right[0]!.priority)[0];
  if (waiting === undefined) return undefined;
  const [owner, targets] = waiting;
  const origin = targets[0]!.origin;
  const chunk: Target[] = [];
  for (let index = 0; index < targets.length && chunk.length < size;) {
    if (targets[index]!.origin === origin) chunk.push(...targets.splice(index, 1));
    else index++;
  }
  return { owner, chunk };
}

/** A read queued behind another settles as soon as its own signal aborts; the queued run then sends nothing. */
function settledOnAbort<Result>(run: Promise<Result>, signal: AbortSignal, aborted: () => Result): Promise<Result> {
  if (signal.aborted) return Promise.resolve(aborted());
  return new Promise((resolve, reject) => {
    const settle = () => resolve(aborted());
    signal.addEventListener("abort", settle, { once: true });
    run.then(resolve, reject).finally(() => signal.removeEventListener("abort", settle));
  });
}

function failed(failure: string, at: Date): Failure {
  return { outcome: "failed", failure, readAt: at.toISOString() };
}

function parseTarget(ref: ExternalRef, priority: number, names: RepositoryNames): Target | null {
  const match = PULL_REQUEST_REF.exec(ref.externalId);
  if (match === null) return null;
  const filed = `${match[1]!}/${match[2]!}`;
  const link = names.linkOf(filed);
  const [owner, repository] = names.present(filed).toLowerCase().split("/") as [string, string];
  const number = Number(match[3]);
  return number > GRAPHQL_INT_MAX ? null : { ref, owner, origin: owner, tried: [owner], repository, number, priority,
    linked: link === undefined ? undefined : { githubId: link.githubId, first: names.first(filed) } };
}

function queryFor(count: number, role: PrRole): string {
  const indexes = Array.from({ length: count }, (_, index) => index);
  const parameters = ["$owner: String!", ...indexes.flatMap((index) => [`$name${index}: String!`, `$number${index}: Int!`])];
  const status = role === "pr-status";
  const fields = status
    ? `createdAt mergedAt isDraft headRefOid baseRefName mergeQueueEntry { state } commits(last: 1) { nodes { commit { oid statusCheckRollup { ${CHECK_ROLLUP_FIELDS} } } } }`
    : "title createdAt merged mergedAt closedAt mergeCommit { oid } headRefOid";
  const aliases = indexes.map((index) => `pr${index}: repository(owner: $owner, name: $name${index}) {
      nameWithOwner databaseId isArchived
      pullRequest(number: $number${index}) { number state ${fields} }
    }`);
  return `query ${status ? "PullRequestStatuses" : "MergeReads"}(${parameters.join(", ")}) {
    rateLimit { cost limit remaining resetAt }
    ${aliases.join("\n    ")}
  }`;
}

const NUMBER_QUERY = `query RepositoryNumber($owner: String!, $name: String!) {
    rateLimit { cost limit remaining resetAt }
    repository(owner: $owner, name: $name) { databaseId }
  }`;

const NAME_QUERY = `query RepositoryName($owner: String!, $name: String!) {
    rateLimit { cost limit remaining resetAt }
    repository(owner: $owner, name: $name) { nameWithOwner }
  }`;

const KEEL_QUERY = `query KeelRead($owner: String!, $name: String!, $expression: String!, $revision: String!) {
    rateLimit { cost limit remaining resetAt }
    repository(owner: $owner, name: $name) {
      nameWithOwner databaseId
      revision: object(expression: $revision) { oid }
      object(expression: $expression) { ... on Blob { text isTruncated } }
      defaultRevision: object(expression: "HEAD") { oid }
      workflow: object(expression: "HEAD:${REPOSITORY_WORKFLOW_PATH}") { ... on Blob { text isTruncated } }
    }
  }`;

const WORKFLOW_QUERY = `query RepositoryWorkflow($owner: String!, $name: String!) {
    rateLimit { cost limit remaining resetAt }
    repository(owner: $owner, name: $name) {
      nameWithOwner databaseId
      defaultRevision: object(expression: "HEAD") { oid }
      workflow: object(expression: "HEAD:${REPOSITORY_WORKFLOW_PATH}") { ... on Blob { text isTruncated } }
    }
  }`;

const RELEASES_QUERY = `query RepositoryReleases($owner: String!, $name: String!) { rateLimit { cost limit remaining resetAt }
  repository(owner: $owner, name: $name) { nameWithOwner databaseId defaultRevision: object(expression: "HEAD") { oid }
    releases(first: 100, orderBy: { field: CREATED_AT, direction: DESC }) { pageInfo { hasNextPage } nodes { id isDraft isPrerelease publishedAt tagCommit { oid } } } } }`;

export const keelFilePath = (source: KeelSource): string => `${KEEL_CHANGES_PATH}/${source.changeId}/tasks.md`;
const keelRevision = (source: KeelSource): string => source.ref ?? "HEAD";
const keelExpression = (source: KeelSource): string => `${keelRevision(source)}:${keelFilePath(source)}`;

function plansCall(owner: string, sources: readonly KeelSource[]): SingleCall {
  const parameters = sources.map((_source, index) => `, $name${index}: String!, $expression${index}: String!, $revision${index}: String!`);
  const aliases = sources.map((_source, index) => `plan${index}: repository(owner: $owner, name: $name${index}) {
      nameWithOwner databaseId
      revision: object(expression: $revision${index}) { oid }
      object(expression: $expression${index}) { ... on Blob { text isTruncated } }
    }`);
  const variables = sources.flatMap((source, index) => [[`name${index}`, source.repository.toLowerCase().split("/")[1]], [`expression${index}`, keelExpression(source)], [`revision${index}`, keelRevision(source)]]);
  return { query: `query KeelPlans($owner: String!${parameters.join("")}) {
    rateLimit { cost limit remaining resetAt }
    ${aliases.join("\n    ")}
  }`, variables: { owner, ...Object.fromEntries(variables) as Fields } };
}

function variablesFor(queryOwner: string, chunk: readonly Target[]): Fields {
  const variables: Fields = { owner: queryOwner };
  chunk.forEach((target, index) => {
    variables[`name${index}`] = target.repository;
    variables[`number${index}`] = target.number;
  });
  return variables;
}

/** One alias's answer against its own request: repository, number, state and revision must all agree or the read fails. */
function interpret<Role extends PrRole>(query: PrQuery<Role>, target: Target, entry: unknown, errors: readonly Fields[], readAt: Date): RefreshResult<Role> {
  const read = readAt.toISOString();
  const fail = (reason: string): Failure => failed(reason, readAt);
  const repository = record(entry);
  if (repository === undefined) return fail(errors.some(isForbidden) ? "forbidden" : UNREADABLE);
  const name = typeof repository.nameWithOwner === "string" ? repository.nameWithOwner.toLowerCase() : "";
  if (name !== `${target.owner}/${target.repository}` || (target.linked !== undefined && repository.databaseId !== target.linked.githubId)) return fail(MISMATCH);
  if (repository.pullRequest === null) {
    const missing = errors.length === 1 && errors[0]!.type === "NOT_FOUND" && isPullRequestPath(errors[0]!);
    return missing ? { outcome: "absent", readAt: read, sourceChangedAt: null } : fail(errors.some(isForbidden) ? "forbidden" : "malformed-response");
  }
  const pull = record(repository.pullRequest);
  if (pull === undefined || (query.role === "merge" && errors.length > 0)) return fail("read-error");
  if (pull.number !== target.number) return fail("number-mismatch");
  const archived: { archived?: true } = repository.isArchived === true && pull.state === "OPEN" ? { archived: true } : {};
  return query.parse({ ...pull, ...archived }, { connectionId: target.ref.connectionId, externalId: target.linked?.first ?? name }, errors, readAt);
}

function interpretMerge(pull: Fields, repositoryRef: ExternalRef, errors: readonly Fields[], readAt: Date): RefreshResult<"merge"> {
  if (errors.length > 0) return failed("read-error", readAt);
  const state = pullState(pull, repositoryRef);
  if (typeof state === "string") return failed(state, readAt);
  // The title, the opening time and the head are not merge evidence: one that fails validation is left out and the evidence stands.
  // A merged PR stores its head, as null when GitHub gives none.
  const head = typeof pull.headRefOid === "string" && REVISION.test(pull.headRefOid) ? pull.headRefOid : null;
  const snapshot = { ...state.snapshot as object, ...pull.archived === true ? { archived: true } : {}, ...timeField("openedAt", pull.createdAt), ...pull.state === "MERGED" ? { headOid: head } : {} };
  const titled = sourceSnapshotSchemas.merge.safeParse({ ...snapshot, ...pull.title === undefined ? {} : { title: pull.title } });
  const parsed = titled.success ? titled : sourceSnapshotSchemas.merge.safeParse(snapshot);
  return parsed.success ? { outcome: "read", snapshot: parsed.data, readAt: readAt.toISOString(), sourceChangedAt: state.changedAt } : failed("malformed-response", readAt);
}

const rollupError = (error: Fields) => Array.isArray(error.path) && error.path[1] === "pullRequest" &&
  error.path[2] === "commits" && error.path[6] === "statusCheckRollup";
const queueError = (error: Fields) => Array.isArray(error.path) && error.path[1] === "pullRequest" && error.path[2] === "mergeQueueEntry";

function interpretStatus(pull: Fields, repositoryRef: ExternalRef, errors: readonly Fields[], readAt: Date, unknownTitle: (title: string) => void): RefreshResult<"pr-status"> {
  if (errors.some((error) => !rollupError(error) && !queueError(error))) return failed(errors.some(isForbidden) ? "forbidden" : "read-error", readAt);
  const nodes = record(pull.commits)?.nodes;
  const head = Array.isArray(nodes) && nodes.length === 1 ? record(record(nodes[0])?.commit) : undefined;
  if (pull.state === "OPEN" && head === undefined) return failed("malformed-response", readAt);
  const rollup = head?.statusCheckRollup;
  const read = head?.oid === pull.headRefOid ? headChecksOf(rollup, errors.filter(rollupError)) : undefined;
  const queue = queueStepFromRollup(pull, rollup, read !== undefined && !errors.some(rollupError), !errors.some(queueError), unknownTitle);
  const checks = read === undefined ? "unknown" : read.state === "running" ? "pending" : read.state;
  const state = typeof pull.state === "string" && ["OPEN", "CLOSED", "MERGED"].includes(pull.state) ? pull.state.toLowerCase() : null;
  const parsed = sourceSnapshotSchemas["pr-status"].safeParse({ repositoryRef, state, draft: pull.isDraft, headOid: pull.headRefOid, checks, ...pull.archived === true ? { archived: true } : {},
    ...queue,
    ...typeof pull.baseRefName === "string" && pull.baseRefName.length > 0 ? { baseBranch: pull.baseRefName } : {},
    ...read !== undefined && "runsUnread" in read ? { checksUnread: `workflow runs ${read.runsUnread}` } : {},
    ...timeField("openedAt", pull.createdAt), ...timeField("mergedAt", pull.mergedAt) });
  return parsed.success ? { outcome: "read", snapshot: parsed.data, readAt: readAt.toISOString(), sourceChangedAt: null } : failed("malformed-response", readAt);
}

function queueStepFromRollup(pull: Fields, rollup: unknown, headRead: boolean, queueRead: boolean, unknownTitle: (title: string) => void) {
  const contexts = record(record(rollup)?.contexts);
  const checkNodes = contexts?.nodes;
  const runs: Parameters<typeof addContexts>[1] = [];
  const complete = headRead && Array.isArray(checkNodes) && contexts?.totalCount === checkNodes.length;
  const queueNodes = complete ? checkNodes.filter((node: unknown) => {
    const item = record(node);
    return item?.__typename === "CheckRun" && isQueueCheck(item.name, record(record(item.checkSuite)?.app)?.databaseId);
  }) : [];
  const valid = addContexts(queueNodes, runs, []);
  const step = complete && valid ? queueStateOf(queueRead ? pull : {}, runs, unknownTitle).step : undefined;
  return step === undefined ? {} : { queueStep: step };
}

/** The snapshot and GitHub's own time for it, or the failure reason when the fields disagree or the revision is missing. */
function pullState(pull: Fields, repositoryRef: ExternalRef): Readonly<{ snapshot: unknown; changedAt: string | null }> | string {
  if (pull.state === "OPEN" && pull.merged === false) return { snapshot: { repositoryRef, state: "open" }, changedAt: null };
  const closedAt = githubTime(pull.closedAt);
  if (pull.state === "CLOSED" && pull.merged === false) return closedAt === null ? "malformed-response" : { snapshot: { repositoryRef, state: "closed-unmerged" }, changedAt: closedAt };
  const mergedAt = githubTime(pull.mergedAt);
  if (pull.state !== "MERGED" || pull.merged !== true || mergedAt === null) return "malformed-response";
  const revision = record(pull.mergeCommit)?.oid;
  if (typeof revision !== "string" || !REVISION.test(revision)) return "no-delivered-revision";
  return { snapshot: { repositoryRef, state: "merged", deliveredRevision: revision }, changedAt: mergedAt };
}

/** The file's facts, or the failure: a missing file, a truncated or unreadable blob, or a keel the reader rejects keeps the last accepted keel. */
function interpretKeel(source: KeelSource, entry: unknown, errors: readonly Fields[], readAt: Date, githubId: number | undefined): RefreshResult<"keel"> {
  const fail = (reason: string): RefreshResult<"keel"> => failed(reason, readAt);
  const repository = record(entry);
  if (repository === undefined) return fail(errors.some(isForbidden) ? "forbidden" : "repository-unreadable");
  if (String(repository.nameWithOwner).toLowerCase() !== source.repository.toLowerCase() || (githubId !== undefined && repository.databaseId !== githubId)) return fail(MISMATCH);
  const file = record(repository.object);
  if (file === undefined || !("isTruncated" in file)) {
    // A file counts as missing only when GitHub answered without an error for a ref that exists.
    if (errors.length > 0) return fail(errors.some(isForbidden) ? "forbidden" : "read-error");
    return fail(record(repository.revision) === undefined ? KEEL_REF_NOT_FOUND : KEEL_NOT_FOUND);
  }
  if (file.isTruncated !== false || typeof file.text !== "string") return fail("keel-truncated");
  const read = parseKeel(file.text, null);
  // The reader's reason reaches the page, so a ticket in two tasks reads as keel-rejected:duplicate-ticket.
  if (read.status !== "read") return fail(read.status === "rejected" ? `keel-rejected:${read.reason}` : `keel-${read.status}`);
  const parsed = sourceSnapshotSchemas.keel.safeParse({
    sections: read.sections,
    tasks: read.tasks.map(({ task, section, title, text, checked, ticket, noPr, dependsOn, complexity, waitsFor }) => ({
      task, section, title, text, checked, ticket, noPr, dependsOn, complexity, ...(waitsFor === undefined ? {} : { waitsFor }),
    })),
    ...(read.next.length === 0 ? {} : { next: read.next }),
  });
  return parsed.success ? { outcome: "read", snapshot: parsed.data, readAt: readAt.toISOString(), sourceChangedAt: null } : fail("keel-out-of-limits");
}

function interpretWorkflow(repositoryName: string, entry: unknown, errors: readonly Fields[], readAt: Date, githubId: number | undefined): RefreshResult<"workflow"> {
  const fail = (reason: string): RefreshResult<"workflow"> => failed(reason, readAt);
  const repository = record(entry);
  if (repository === undefined) return fail(errors.some(isForbidden) ? "forbidden" : UNREADABLE);
  if (String(repository.nameWithOwner).toLowerCase() !== repositoryName.toLowerCase() || (githubId !== undefined && repository.databaseId !== githubId)) return fail(MISMATCH);
  if (errors.length > 0 || record(repository.defaultRevision) === undefined) return fail(errors.some(isForbidden) ? "forbidden" : "workflow-read-error");
  if (repository.workflow === null) return { outcome: "absent", readAt: readAt.toISOString(), sourceChangedAt: null };
  const file = record(repository.workflow);
  if (file?.isTruncated !== false || typeof file.text !== "string") return fail("workflow-unreadable");
  let value: unknown;
  try { value = JSON.parse(file.text); } catch (error) { if (error instanceof SyntaxError) return fail("workflow-not-json"); throw error; }
  const parsed = repositoryWorkflowSchema.safeParse(value);
  return parsed.success ? { outcome: "read", snapshot: parsed.data, readAt: readAt.toISOString(), sourceChangedAt: null } : fail("workflow-invalid");
}

function interpretReleases(repositoryName: string, entry: unknown, errors: readonly Fields[], readAt: Date, githubId: number | undefined): RepositoryReleasesRead {
  const fail = (failure: string): RepositoryReleasesRead => ({ outcome: "failed", failure, readAt: readAt.toISOString(), record: true });
  const oidOf = (value: unknown): string | null => typeof value === "string" && REVISION.test(value.toLowerCase()) ? value.toLowerCase() : null;
  const repository = record(entry);
  if (repository === undefined) return fail(errors.some(isForbidden) ? "forbidden" : UNREADABLE);
  if (String(repository.nameWithOwner).toLowerCase() !== repositoryName.toLowerCase() || (githubId !== undefined && repository.databaseId !== githubId)) return fail(MISMATCH);
  if (errors.length > 0) return fail(errors.some(isForbidden) ? "forbidden" : "read-error");
  const list = record(repository.releases), hasNextPage = record(list?.pageInfo)?.hasNextPage;
  if (typeof hasNextPage !== "boolean" || !Array.isArray(list?.nodes)) return fail("malformed-response");
  const releases = list.nodes.map((raw): RepositoryRelease | null => {
    const node = record(raw);
    return node === undefined || typeof node.id !== "string" || node.id === "" || typeof node.isDraft !== "boolean" || typeof node.isPrerelease !== "boolean" ? null
      : { id: node.id, isDraft: node.isDraft, isPrerelease: node.isPrerelease, publishedAt: githubTime(node.publishedAt), commitOid: oidOf(record(node.tagCommit)?.oid) };
  });
  return releases.includes(null) ? fail("malformed-response")
    : { outcome: "read", presentRepository: repositoryName.toLowerCase(), defaultOid: oidOf(record(repository.defaultRevision)?.oid), hasNextPage, releases: releases as RepositoryRelease[], readAt: readAt.toISOString() };
}

const isPullRequestPath = (error: Fields): boolean => Array.isArray(error.path) && error.path.length === 2 && error.path[1] === "pullRequest";
const isForbidden = (error: Fields): boolean => error.type === "FORBIDDEN" || /not accessible/iu.test(String(error.message));

function githubTime(value: unknown): string | null {
  return typeof value === "string" && GITHUB_TIME.test(value) && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
}

/** The field with GitHub's time, or nothing when the time is missing or unusable. */
function timeField(name: "openedAt" | "mergedAt", value: unknown): Fields {
  const time = githubTime(value);
  return time === null ? {} : { [name]: time };
}

export function record(value: unknown): Fields | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Fields : undefined;
}

function resetTime(value: unknown): number | null {
  const time = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(time) ? time : null;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}
