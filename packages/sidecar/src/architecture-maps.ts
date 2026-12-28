import { isDeepStrictEqual } from "node:util";
import { architectureModelSchema, type RepositoryLayout, type RepositoryList, type RepositoryMapResponse, type RepositoryRow } from "@cairn/contract";
import { architecturePointerPaths, checkArchitectureModel, judgeArchitectureModel, MAP_FILE_LIMITS, REPOSITORY_MAP_FILE, type OutdatedLink } from "@cairn/contract/architecture";
import { CAIRN_SOURCE_REPOSITORY, isCairnSourceRepository } from "@cairn/contract/config-values";
import { redactSecrets } from "@cairn/corpus-core/redact";
import type { ArchitectureStore, StoredMap } from "./architecture-store.ts";
import type { RepositoryNames } from "./repository-names.ts";

export { REPOSITORY_MAP_FILE };

export const MAP_READ_CAPS = {
  ...MAP_FILE_LIMITS,
  problems: 5,
  problemLength: 300,
} as const;

/** A stored map older than this is read again when the repository is opened. */
export const MAP_STALE_MS = 15 * 60_000;
/** Doubled for each further failed read, up to the maximum. */
export const MAP_RETRY_MS = 60_000;
const MAP_RETRY_MAX_MS = 60 * 60_000;
/** A repository with an open pull request or a current lane is looked up again this soon; other repositories wait MAP_STALE_MS. */
export const MAP_OPEN_PULL_MS = 5 * 60_000;
export const MAP_PULLS_PER_CALL = 50;

/** `overLimit` says the map is the cause, not the read. */
type CouldNotRead = Readonly<{ kind: "could-not-check"; reason: string; overLimit?: true }>;

/** The newest open and newest finished pull request on the map's branch. `merged` or `closed` says how the finished one ended. */
export type PullRequestLookup =
  | Readonly<{ kind: "read"; open: string | undefined; merged: string | undefined; closed: string | undefined }>
  | Readonly<{ kind: "moved"; repository: string }>
  /** `unseen` says GitHub answered the owner's key with no repository. */
  | (CouldNotRead & Readonly<{ unseen?: true }>);

/** What the lookups of one host run have learned about a repository. */
type Looked = {
  checkedAt: number;
  failures: number;
  found?: Extract<PullRequestLookup, { kind: "read" }>;
  /** The last merge seen, kept when a later answer leaves it out, so it is read once. */
  seenMerge?: string;
  /** A merged pull request whose map read has not finished. */
  unreadMerge?: string | undefined;
};

/** A repository's pull requests on the map's branch, and its files at one commit. A path with no file is left out; a file that cannot be read in full fails the read. */
export type RepositoryMapSource = Readonly<{
  /** One answer for each repository, in order; all of them belong to `owner`. */
  pulls(owner: string, repositories: readonly string[], signal: AbortSignal): Promise<readonly PullRequestLookup[]>;
  /** The present name of a repository its owner's key cannot see, from another owner's key. */
  movedName(repository: string, signal: AbortSignal): Promise<string | undefined>;
  head(repository: string, signal: AbortSignal): Promise<Readonly<{ kind: "commit"; commit: string }> | CouldNotRead>;
  files(repository: string, commit: string, paths: readonly string[], signal: AbortSignal): Promise<Readonly<{ kind: "read"; files: ReadonlyMap<string, string> }> | CouldNotRead>;
}>;

/** The onboarding starts of this host, as a row needs them. */
export type OnboardingView = Readonly<{
  isStarting(names: readonly string[]): boolean;
  /** The step of the unfinished start that carries this pull request number, under any of the repository's names. */
  laneStep(names: readonly string[], newestPullRequest: number | null): string | undefined;
  lastFailure(repository: string): RepositoryRow["startFailure"];
  forgetFailures(isFormer: (repository: string) => boolean): void;
}>;

export type StartRefusal = "onboarding-unavailable" | "repository-unlisted" | "ships-with-cairn" | "map-accepted" | "pull-request-open"
  | "github-not-ready" | "pull-requests-unread" | "map-unread";
export type StartCheck =
  | Readonly<{ kind: "refused"; code: StartRefusal }>
  /** `invalidMap` is why the default branch's map, which has no accepted copy, is refused. */
  | Readonly<{ kind: "ready"; newestPullRequest: number | null; invalidMap?: string }>;

type View = Readonly<{
  row: Pick<RepositoryRow, "onboarding" | "map" | "lastReadAt" | "closedPullRequest" | "outdatedLinks" | "startFailure">;
  copy: Readonly<{ model: NonNullable<RepositoryMapResponse["model"]>; commit: string; outdated?: OutdatedLink[] }> | typeof NO_COPY;
  refreshable: boolean;
}>;

export type OpenedMap =
  | Readonly<{ kind: "map"; response: RepositoryMapResponse }>
  | Readonly<{ kind: "unknown" | "unreadable" }>;

const NO_COPY = { model: null, commit: null } as const;

/** The host holds only a marker for its bundled map; the page draws its own copy. */
const BUNDLED_VIEW: View = {
  row: { onboarding: { state: "onboarded" }, map: { state: "accepted" }, lastReadAt: null },
  copy: NO_COPY,
  refreshable: false,
};

const byteLength = (text: string): number => Buffer.byteLength(text, "utf8");

function reasonFrom(problems: readonly string[]): string {
  return problems.slice(0, MAP_READ_CAPS.problems).map(line => line.slice(0, MAP_READ_CAPS.problemLength)).join("; ");
}

/** Pointers were checked against their files when the copy was accepted, so each file is answered with its own symbols. */
function storedCopy(model: unknown): Readonly<{ model: RepositoryMapResponse["model"]; problem?: string }> {
  const parsed = architectureModelSchema.safeParse(model);
  if (!parsed.success) return { model: null, problem: "the stored copy has an unknown shape" };
  const pointers = [...parsed.data.boxes, ...parsed.data.connections].flatMap(item => item.pointers);
  const problems = checkArchitectureModel(parsed.data,
    path => pointers.filter(pointer => pointer.path === path).map(pointer => pointer.symbol).join("\n"));
  return problems.length === 0 ? { model: parsed.data } : { model: null, problem: reasonFrom(problems) };
}

/** A reason may quote a failed call, so secrets and addresses are taken out before it is shown or reported. */
function safeText(reason: string): string {
  return redactSecrets(reason.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/giu, "<address>")).text;
}

/** The stored list is unchecked on load; anything but a list of links counts as none. */
function storedOutdated(value: unknown): OutdatedLink[] {
  if (!Array.isArray(value)) return [];
  return (value as Partial<OutdatedLink>[]).flatMap(link =>
    typeof link?.path === "string" && typeof link.symbol === "string" ? [{ path: link.path, symbol: link.symbol }] : []);
}

function mapStatus(problem: string | undefined, { decided, failure }: StoredMap): RepositoryRow["map"] {
  // A later decision says more than the fault in the copy it replaced.
  if (problem !== undefined && decided?.outcome === "accepted") return { state: "invalid", reason: problem };
  if (failure !== undefined) return { state: "could-not-check", reason: safeText(String(failure.reason ?? "")) || "no reason was saved" };
  if (decided === undefined) return { state: "unread" };
  return decided.outcome === "invalid" ? { state: "invalid", reason: decided.reason } : { state: decided.outcome };
}

function storedView(stored: StoredMap | undefined): View {
  if (stored === undefined) return { row: { onboarding: { state: "unread" }, map: { state: "unread" }, lastReadAt: null }, copy: NO_COPY, refreshable: true };
  const { accepted, decided } = stored;
  const held = accepted === undefined ? undefined : storedCopy(accepted.model);
  const usable = accepted !== undefined && held?.model != null ? { model: held.model, commit: accepted.commit, readAt: accepted.readAt } : undefined;
  const map = mapStatus(held?.problem, stored);
  const onboarding: RepositoryRow["onboarding"] = decided?.outcome === "no-map" ? { state: "not-onboarded" }
    : usable !== undefined ? { state: "onboarded" }
      : decided === undefined ? { state: "unread" } : { state: "not-onboarded" };
  const links = usable === undefined ? [] : storedOutdated(accepted?.outdated);
  const outdated = links.length === 0 ? {} : { outdated: links };
  return {
    row: { onboarding, map, lastReadAt: usable?.readAt ?? null, ...(links.length === 0 ? {} : { outdatedLinks: links.length }) },
    copy: usable === undefined ? NO_COPY : { model: usable.model, commit: usable.commit, ...outdated },
    refreshable: true,
  };
}

const retryWait = (failures: number): number => Math.min(MAP_RETRY_MS * 2 ** (failures - 1), MAP_RETRY_MAX_MS);

/** The recorded renames, as one pass over the repositories reads them. */
type Renames = Readonly<{ linked: (name: string) => boolean; target: (name: string) => string; names: (repository: string) => readonly string[] }>;

/** A repository's present name first, then the old names that lead to it. */
function namesOf(repository: string, moved: ReadonlyMap<string, string>, renames: Renames): [string, ...string[]] {
  const old = [...moved].flatMap(([from, name]) => name === repository ? [from] : []);
  return [repository, ...new Set([...old, ...renames.names(repository)].filter(name => name !== repository))];
}

/** The one place that orders a row's state; the first that applies wins. */
function onboardingRow(names: readonly [string, ...string[]], view: View["row"], looked: Looked | undefined, starts: OnboardingView | undefined): View["row"] {
  if (view.onboarding.state === "onboarded") return view;
  const startFailure = starts?.lastFailure(names[0]);
  const row = startFailure === undefined ? view : { ...view, startFailure };
  if (starts?.isStarting(names)) return { ...row, onboarding: { state: "onboarding", step: "Starting lane" } };
  const open = looked?.found?.open;
  if (open !== undefined) return { ...row, onboarding: { state: "onboarding", step: "Pull request open", pullRequest: open } };
  if (looked?.unreadMerge !== undefined) return { ...row, onboarding: { state: "onboarding", step: "Reading map" } };
  const step = looked?.found === undefined ? undefined : starts?.laneStep(names, newestPullRequest(looked.found));
  if (step !== undefined) return { ...row, onboarding: { state: "onboarding", step } };
  const closed = looked?.found?.closed;
  if (closed !== undefined) return { ...row, onboarding: { state: "not-onboarded" }, closedPullRequest: closed };
  return row;
}

/** The highest number among the pull requests a lookup found, which names the current attempt. */
function newestPullRequest({ open, merged, closed }: NonNullable<Looked["found"]>): number | null {
  const numbers = [open, merged, closed].flatMap(url => url === undefined ? [] : [Number(url.slice(url.lastIndexOf("/") + 1))]);
  return numbers.length === 0 ? null : Math.max(...numbers);
}

function isLookupDue(looked: Looked | undefined, now: number, hasLane = false): boolean {
  if (looked === undefined) return true;
  const retry = looked.failures > 0 ? retryWait(looked.failures) : undefined;
  // A failure must not bring an open pull request's next lookup closer.
  const wait = hasLane || looked.found?.open !== undefined ? Math.max(MAP_OPEN_PULL_MS, retry ?? 0) : retry ?? MAP_STALE_MS;
  return now - looked.checkedAt >= wait;
}

function isDue(stored: StoredMap | undefined, now: number): boolean {
  if (stored === undefined) return true;
  const wait = stored.failure === undefined ? MAP_STALE_MS : retryWait(stored.failure.count);
  return now - Date.parse(stored.checkedAt) >= wait;
}

/** What one finished read of a commit found; a read that cannot finish returns the reason. */
async function readAt(source: RepositoryMapSource, repository: string, commit: string, signal: AbortSignal): Promise<
  Readonly<{ kind: "no-map" }> | Readonly<{ kind: "invalid"; reason: string }> | Readonly<{ kind: "accepted"; model: unknown; outdated: OutdatedLink[] }> | CouldNotRead
> {
  const overLimit = (reason: string): CouldNotRead => ({ kind: "could-not-check", reason, overLimit: true });
  const mapRead = await source.files(repository, commit, [REPOSITORY_MAP_FILE], signal);
  if (mapRead.kind !== "read") return mapRead;
  const text = mapRead.files.get(REPOSITORY_MAP_FILE);
  if (text === undefined) return { kind: "no-map" };
  if (byteLength(text) > MAP_READ_CAPS.mapBytes) return overLimit("the map is over the byte limit");
  let model: unknown;
  try {
    model = JSON.parse(text);
  } catch (error: unknown) {
    return { kind: "invalid", reason: reasonFrom([`the map is not JSON: ${String(error)}`]) };
  }
  const paths = architecturePointerPaths(model);
  if (paths.length > MAP_READ_CAPS.pointerFiles) return overLimit("the map points at too many files");
  const pointed = paths.length === 0 ? { kind: "read" as const, files: new Map<string, string>() } : await source.files(repository, commit, paths, signal);
  if (pointed.kind !== "read") return pointed;
  const sizes = [...pointed.files.values()].map(byteLength);
  if (sizes.some(size => size > MAP_READ_CAPS.fileBytes) || sizes.reduce((sum, size) => sum + size, 0) > MAP_READ_CAPS.totalBytes) {
    return overLimit("the pointed-to files are over the byte limit");
  }
  const { faults, outdated } = judgeArchitectureModel(model, path => pointed.files.get(path));
  if (faults.length > 0) return { kind: "invalid", reason: reasonFrom(faults) };
  return { kind: "accepted", model: architectureModelSchema.parse(model), outdated };
}

/** A limit is the map's own fault, so it is decided for the commit and not retried as a failed read. */
function limitAsFault(read: Awaited<ReturnType<typeof readAt>>) {
  return read.kind === "could-not-check" && read.overLimit ? { kind: "invalid" as const, reason: read.reason } : read;
}

/** Every recorded repository's stored map, the one refresh each may have running, and the one pull request lookup. */
export class RepositoryMaps {
  readonly #options: RepositoryMapsOptions;
  readonly #running = new Map<string, Promise<boolean>>();
  readonly #looked = new Map<string, Looked>();
  #lookup: Promise<void> | undefined;
  #starts: OnboardingView | undefined;
  #links: RepositoryNames["links"] = [];
  /** Raised when the recorded links differ; what a read under way found then may be filed under a lost name. */
  #linkChanges = 0;
  readonly #stop = new AbortController();

  public constructor(options: RepositoryMapsOptions) {
    this.#options = options;
  }

  public useOnboardingStarts(starts: OnboardingView): void { this.#starts = starts; }

  /** Files what is stored under the links of the review answer the host has just stored. */
  public refile(): void {
    if (!this.#stop.signal.aborted) this.#renames();
  }

  /** Answers from what is known and leaves a due pull request lookup running in the background. */
  public async list(): Promise<(RepositoryList & Readonly<{ kind: "read" }>) | Readonly<{ kind: "unreadable" }>> {
    const renames = this.#renames();
    const listing = await this.#options.store.list();
    const maps = await this.#options.store.maps();
    if (listing.kind !== "read" || maps === undefined) return { kind: "unreadable" };
    const now = this.#now().getTime();
    const due: string[] = [];
    let reading = false;
    // An old name is still asked about, so that its move is dropped once a repository of that name exists.
    for (const repository of listing.moved.keys()) if (isLookupDue(this.#looked.get(repository), now)) due.push(repository);
    const repositories = listing.repositories.map(({ repository, lastSeenAt }) => {
      const names = namesOf(repository, listing.moved, renames);
      const { row } = this.#load(repository, maps.get(repository));
      const looked = this.#looked.get(repository);
      if (!this.#hasMap(repository, maps.get(repository))) {
        const hasLane = looked?.found !== undefined && this.#starts?.laneStep(names, newestPullRequest(looked.found)) !== undefined;
        if (isLookupDue(looked, now, hasLane)) due.push(repository);
        if (looked?.unreadMerge !== undefined) {
          this.#readAfterMerge(repository, maps.get(repository));
          reading ||= this.#running.has(repository);
        }
      }
      return { repository, lastSeenAt, ...onboardingRow(names, row, looked, this.#starts) };
    });
    const { source } = this.#options;
    if (source !== undefined && this.#lookup === undefined && due.length > 0 && !this.#stop.signal.aborted) void this.#startLookup(source, due, new Set(listing.moved.keys()));
    return { kind: "read", repositories, refreshing: this.#lookup !== undefined || reading };
  }

  /** Every name of the asked repository, its present one first. Undefined when the store cannot be read. */
  public async names(asked: string): Promise<[string, ...string[]] | undefined> {
    const renames = this.#renames();
    const listing = await this.#options.store.list();
    if (listing.kind !== "read") return undefined;
    const target = renames.target(asked);
    return namesOf(listing.moved.get(target) ?? target, listing.moved, renames);
  }

  /** Reads the map and the pull requests now, and says whether an onboarding lane may start. */
  public async checkForStart(repository: string): Promise<StartCheck> {
    const refused = (code: StartRefusal): StartCheck => ({ kind: "refused", code });
    const { known } = await this.#known(repository);
    if (known === undefined) return refused("onboarding-unavailable");
    if (!known) return refused("repository-unlisted");
    if (!this.#load(repository, undefined).refreshable) return refused("ships-with-cairn");
    const { source, accessReady } = this.#options;
    if (source === undefined || await accessReady?.(repository.split("/")[0]!) === false) return refused("github-not-ready");
    let row = await this.#readNow(repository);
    if (row === undefined) return refused("map-unread");
    if (row.onboarding.state === "onboarded") return refused("map-accepted");
    const looked = await this.#lookUpNow(source, repository);
    if (looked?.found === undefined) return refused("pull-requests-unread");
    if (looked.found.open !== undefined) return refused("pull-request-open");
    // A pull request merged since the read above may have brought the map.
    if (looked.unreadMerge !== undefined) row = await this.#readNow(repository);
    if (row === undefined) return refused("map-unread");
    if (row.onboarding.state === "onboarded") return refused("map-accepted");
    return { kind: "ready", newestPullRequest: newestPullRequest(looked.found), ...(row.map.state === "invalid" ? { invalidMap: row.map.reason } : {}) };
  }

  /** Answers from the stored copy and leaves any refresh running in the background. */
  public async open(asked: string): Promise<OpenedMap> {
    const { repository, known } = await this.#known(asked);
    const maps = await this.#options.store.maps();
    const layouts = await this.#options.store.layouts();
    if (known === undefined || maps === undefined || layouts === undefined) return { kind: "unreadable" };
    if (!known) return { kind: "unknown" };
    const stored = maps.get(repository);
    const view = this.#load(repository, stored);
    if (view.refreshable && isDue(stored, this.#now().getTime())) this.#startRefresh(repository);
    const renamed = repository === asked ? {} : { repository };
    return { kind: "map", response: { ...view.copy, ...renamed, refreshing: this.#running.has(repository), layout: layouts.get(repository) ?? "layered" } };
  }

  public async setLayout(asked: string, layout: RepositoryLayout): Promise<"saved" | "unknown" | "unreadable" | "unwritten"> {
    const { repository, known } = await this.#known(asked);
    if (known === undefined) return "unreadable";
    if (!known) return "unknown";
    return await this.#options.store.saveLayout(this.#renames().target(repository), layout) ? "saved" : "unwritten";
  }

  /** Resolves once no lookup or refresh is running. */
  public async settled(): Promise<void> {
    while (this.#lookup !== undefined || this.#running.size > 0) await Promise.all([this.#lookup, ...this.#running.values()]);
  }

  public async stop(): Promise<void> {
    this.#stop.abort();
    await this.settled();
  }

  /** The present name of an asked one. The bundled repository is known even without a sighting; `known` is undefined when the store cannot be read. */
  async #known(asked: string): Promise<Readonly<{ repository: string; known: boolean | undefined }>> {
    const target = this.#renames().target(asked);
    const listing = await this.#options.store.list();
    if (listing.kind !== "read") return { repository: asked, known: undefined };
    const repository = listing.moved.get(target) ?? target;
    return { repository, known: this.#isBundled(repository) || listing.repositories.some(row => row.repository === repository) };
  }

  #bundled(): string | undefined {
    return "bundled" in this.#options ? this.#options.bundled : CAIRN_SOURCE_REPOSITORY;
  }

  /** Cairn's next address counts before its rename is recorded, or its page would show an empty map. */
  #isBundled(repository: string): boolean {
    const bundled = this.#bundled();
    return bundled !== undefined && (repository === bundled || (isCairnSourceRepository(bundled) && isCairnSourceRepository(repository)));
  }

  /**
   * Reads the recorded renames and files everything under each repository's present name. Cairn's own keeps the
   * bundled name, which is the one its page knows.
   */
  #renames(): Renames {
    const names = this.#options.repositoryNames?.();
    if (names !== undefined && !isDeepStrictEqual(names.links, this.#links)) {
      this.#links = names.links;
      this.#linkChanges += 1;
    }
    const bundled = this.#bundled();
    const own = bundled === undefined ? undefined : names?.linkOf(bundled);
    const target = (name: string): string => {
      const link = names?.linkOf(name);
      if (link === undefined) return name;
      return link.githubId === own?.githubId ? bundled! : link.present.toLowerCase();
    };
    const linked = (name: string): boolean => names?.linkOf(name) !== undefined;
    if (names !== undefined) {
      const isFormer = (name: string): boolean => target(name) !== name;
      this.#options.store.refile({ target, linked });
      // Waiting times and failures of a former name must not reach whoever has it next.
      for (const name of this.#looked.keys()) if (isFormer(name)) this.#looked.delete(name);
      this.#starts?.forgetFailures(isFormer);
    }
    return {
      target,
      linked,
      names: repository => names?.linkOf(repository)?.names.map(name => name.toLowerCase()) ?? [],
    };
  }

  /** The one place that decides which repository is served from the bundle instead of read from GitHub. */
  #load(repository: string, stored: StoredMap | undefined): View {
    return this.#isBundled(repository) ? BUNDLED_VIEW : storedView(stored);
  }

  /** A repository with an accepted map is never looked up. */
  #hasMap(repository: string, stored: StoredMap | undefined): boolean {
    return this.#load(repository, stored).row.onboarding.state === "onboarded";
  }

  #now(): Date { return this.#options.now?.() ?? new Date(); }

  /** The row after a read that began now, or undefined when that read did not finish. */
  async #readNow(repository: string): Promise<View["row"] | undefined> {
    // One that runs already may have asked for an older commit.
    await this.#running.get(repository);
    this.#startRefresh(repository);
    if (await this.#running.get(repository) !== true) return undefined;
    const maps = await this.#options.store.maps();
    return maps === undefined ? undefined : this.#load(repository, maps.get(repository)).row;
  }

  /** What a lookup that began now learned, or undefined when it did not finish. */
  async #lookUpNow(source: RepositoryMapSource, repository: string): Promise<Looked | undefined> {
    while (this.#lookup !== undefined) await this.#lookup;
    const before = this.#looked.get(repository);
    await this.#startLookup(source, [repository], new Set());
    const looked = this.#looked.get(repository);
    return looked === before || looked?.failures !== 0 ? undefined : looked;
  }

  #startLookup(source: RepositoryMapSource, due: readonly string[], moved: ReadonlySet<string>): Promise<void> {
    return this.#lookup = this.#lookUp(source, due, moved)
      .catch((error: unknown) => this.#options.diagnostics(`Repository pull request lookup failed: ${String(error)}`))
      .finally(() => { this.#lookup = undefined; });
  }

  /** At most one refresh runs per repository. */
  #startRefresh(repository: string): void {
    const { source } = this.#options;
    // A name that was lost to a rename since it was listed is not read.
    if (source === undefined || this.#stop.signal.aborted || this.#running.has(repository) || this.#renames().target(repository) !== repository) return;
    // Only a read that starts after a merge was seen can end its wait.
    const merge = this.#looked.get(repository)?.unreadMerge;
    this.#running.set(repository, this.#refresh(source, repository)
      .catch((error: unknown) => {
        this.#options.diagnostics(`Repository map refresh failed for ${repository}: ${String(error)}`);
        return false;
      })
      .then(async finished => {
        this.#running.delete(repository);
        // A discarded read ends no wait and starts no other; the next request reads again.
        if (finished === "discarded") return false;
        const looked = this.#looked.get(repository);
        if (looked?.unreadMerge === undefined) return finished;
        if (looked.unreadMerge === merge) looked.unreadMerge = undefined;
        else this.#readAfterMerge(repository, (await this.#options.store.maps())?.get(repository));
        return finished;
      }));
  }

  /** A merge does not wait for the copy to go stale, only for the back-off of a failed read. */
  #readAfterMerge(repository: string, stored: StoredMap | undefined): void {
    if (stored?.failure === undefined || isDue(stored, this.#now().getTime())) this.#startRefresh(repository);
  }

  async #lookUp(source: RepositoryMapSource, due: readonly string[], moved: ReadonlySet<string>): Promise<void> {
    const signal = this.#stop.signal;
    for (const [owner, repositories] of Map.groupBy(due, repository => repository.split("/")[0]!)) {
      for (let start = 0; start < repositories.length && !signal.aborted; start += MAP_PULLS_PER_CALL) {
        const maps = await this.#options.store.maps();
        if (maps === undefined) return;
        const renames = this.#renames();
        const seen = this.#linkChanges;
        // A map may have been accepted, or a name lost, since the lookup began.
        const batch = repositories.slice(start, start + MAP_PULLS_PER_CALL)
          .filter(repository => renames.target(repository) === repository && (moved.has(repository) || !this.#hasMap(repository, maps.get(repository))));
        if (batch.length === 0) continue;
        const answers = await source.pulls(owner, batch, signal)
          .catch((error: unknown) => batch.map(() => ({ kind: "could-not-check" as const, reason: String(error) })));
        await this.#learnBatch(source, batch, answers, moved, { renames, seen });
      }
    }
  }

  async #learnBatch(
    source: RepositoryMapSource, batch: readonly string[], answers: readonly PullRequestLookup[], moved: ReadonlySet<string>,
    { renames, seen }: Readonly<{ renames: Renames; seen: number }>,
  ): Promise<void> {
    for (const [index, repository] of batch.entries()) {
      // Before other owners are asked about a batch that would be thrown away.
      if (this.#discards(seen)) return;
      const wasMoved = moved.has(repository);
      // GitHub's own redirect teaches nothing about a repository whose rename is recorded.
      const answer = wasMoved || renames.linked(repository) ? answers[index]! : await this.#followed(source, repository, answers[index]!);
      const stored = await this.#options.store.maps();
      if (this.#discards(seen)) return;
      this.#learn(repository, answer, stored?.get(repository), wasMoved);
    }
  }

  /** An answer for a repository its owner's key cannot see, as a move when another key can name it. */
  async #followed(source: RepositoryMapSource, repository: string, answer: PullRequestLookup): Promise<PullRequestLookup> {
    if (answer.kind !== "could-not-check" || !answer.unseen) return answer;
    try {
      const name = await source.movedName(repository, this.#stop.signal);
      return name === undefined ? answer : { kind: "moved", repository: name };
    } catch (error: unknown) {
      this.#report(repository, String(error));
      return answer;
    }
  }

  #learn(repository: string, answer: PullRequestLookup, stored: StoredMap | undefined, wasMoved: boolean): void {
    const before = this.#looked.get(repository);
    const checkedAt = this.#now().getTime();
    if (answer.kind === "moved") {
      this.#options.store.saveMove(repository, answer.repository);
      this.#looked.set(repository, { checkedAt, failures: 0 });
      return;
    }
    // The owner's own key read it under this very name, so it exists again.
    if (answer.kind === "read" && wasMoved) this.#options.store.saveMove(repository, undefined);
    if (answer.kind !== "read" && wasMoved) {
      // Expected of an old name, and never a reason to forget the move.
      this.#looked.set(repository, { checkedAt, failures: 0 });
      return;
    }
    if (answer.kind !== "read") {
      // Once per run of failures: it repeats while the page is open.
      if (!before?.failures) this.#report(repository, answer.reason);
      // What was known stays: a lookup that did not finish says nothing.
      this.#looked.set(repository, { ...before, checkedAt, failures: (before?.failures ?? 0) + 1 });
      return;
    }
    const isNewMerge = answer.merged !== undefined && answer.merged !== before?.seenMerge;
    const unreadMerge = isNewMerge ? answer.merged : before?.unreadMerge;
    const seenMerge = answer.merged ?? before?.seenMerge;
    this.#looked.set(repository, { checkedAt, failures: 0, found: answer, unreadMerge, ...(seenMerge === undefined ? {} : { seenMerge }) });
    if (unreadMerge !== undefined) this.#readAfterMerge(repository, stored);
  }

  #report(repository: string, reason: string): void {
    this.#options.diagnostics(`Repository pull request lookup could not check ${repository}: ${safeText(reason)}`);
  }

  /** True for what a read found that the host stopped, or changed the links, under. */
  #discards(seen: number): boolean { return this.#stop.signal.aborted || this.#linkChanges !== seen; }

  /** Whether the read reached a decision; "discarded" when the links changed under it. */
  async #refresh(source: RepositoryMapSource, repository: string): Promise<boolean | "discarded"> {
    const { store } = this.#options;
    const seen = this.#linkChanges;
    const before = (await store.maps())?.get(repository);
    const signal = this.#stop.signal;
    // A source that throws is a read that could not finish, so it backs off like any other.
    const thrown = (error: unknown): CouldNotRead => {
      if (!signal.aborted) this.#options.diagnostics(`Repository map refresh failed for ${repository}: ${String(error)}`);
      return { kind: "could-not-check", reason: String(error) };
    };
    const head = await source.head(repository, signal).catch(thrown);
    // A commit decided as accepted is read again when the current check refuses its stored copy.
    // A refusal saved before outdated links were accepted is decided again.
    const unchanged = head.kind === "commit" && before?.decided?.commit === head.commit
      && (before.decided.outcome !== "invalid" || before.decided.linksAllowed === true)
      && (before.decided.outcome !== "accepted" || before.accepted === undefined || storedCopy(before.accepted.model).problem === undefined);
    const read = head.kind !== "commit" ? head : unchanged ? undefined : await readAt(source, repository, head.commit, signal).catch(thrown);
    const found = read === undefined ? undefined : limitAsFault(read);
    if (this.#discards(seen)) return "discarded";
    const at = this.#now().toISOString();
    const { failure, ...kept } = before ?? { checkedAt: at };
    if (found?.kind === "could-not-check") {
      store.saveMap(repository, { ...kept, checkedAt: at, failure: { reason: reasonFrom([found.reason]), count: (failure?.count ?? 0) + 1 } });
    } else if (found === undefined) {
      const confirmed = kept.decided?.outcome === "accepted" && kept.accepted !== undefined ? { accepted: { ...kept.accepted, readAt: at } } : {};
      store.saveMap(repository, { ...kept, ...confirmed, checkedAt: at });
    } else if (head.kind === "commit") {
      const { commit } = head;
      store.saveMap(repository, {
        ...kept,
        checkedAt: at,
        decided: found.kind === "invalid" ? { commit, outcome: found.kind, reason: found.reason, linksAllowed: true } : { commit, outcome: found.kind },
        ...(found.kind === "accepted" ? { accepted: { model: found.model, commit, readAt: at, ...(found.outdated.length === 0 ? {} : { outdated: found.outdated }) } } : {}),
      });
    }
    await store.written();
    return found?.kind !== "could-not-check";
  }
}

export type RepositoryMapsOptions = Readonly<{
  store: ArchitectureStore;
  /** Without one, stored copies are served and nothing is read. */
  source?: RepositoryMapSource | undefined;
  /** Whether the host holds a working GitHub key for this owner. */
  accessReady?: (owner: string) => Promise<boolean>;
  /** The repository served from the bundle; when it is set to undefined, every repository is read. */
  bundled?: string | undefined;
  diagnostics: (message: string) => void;
  now?: () => Date;
  /** The recorded renames; a host without Tracked work has none. */
  repositoryNames?: () => RepositoryNames | undefined;
}>;
